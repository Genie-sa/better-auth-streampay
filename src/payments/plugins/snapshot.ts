/**
 * Provider snapshots as facts. Pure: the reconciliation path and the fallback recovery of a refund
 * command check a snapshot the same way before taking anything from it (P-F).
 */
import { PaymentPluginError } from "../core/errors";
import { incompleteKindOf } from "../core/incomplete";
import { ledgerKey } from "../core/ledger";
import { parseAmount } from "../core/money";
import type { PaymentMoneyOperation, PaymentOrderState } from "../core/types";
import { expectedOfRead, type Ledger, type RefundPlan, refundPlan } from "./ledger";
import type { OrderFact, OrderRecord } from "./order";
import { discrepancy, operationFact, validOperation } from "./validate";

/**
 * The reason an adapter marked a snapshot incomplete (`PaymentOrderState.incomplete`), if it did:
 * part of what it reports could not be read (a failed or capped refund list, a withheld entry). Its
 * operations are still facts, but it never answers a discrepancy block, never covers an ID a block
 * requires, and never shows that a refund is absent.
 */
export function snapshotIncomplete(
	remote: Pick<PaymentOrderState, "incomplete">,
): string | undefined {
	const reason = remote.incomplete;
	if (reason === undefined) return undefined;
	return reason.length > 0 ? reason : "the adapter marked it incomplete";
}

/**
 * Why a snapshot reports that money may be missing from what it lists (round 15), or undefined: it
 * is incomplete with the kind `"gap"`, or with no kind (`incompleteKindOf`). A search's routine
 * partial scope (`"scope"`) and a bounded history (`"limit"`) are not gaps. A refund re-send is not
 * dispatched against a balance a gap may hide, and an operator's lift is refused while a read of its
 * pass reports one.
 */
export function snapshotGap(
	remote: Pick<PaymentOrderState, "incomplete" | "incompleteKind">,
): string | undefined {
	return incompleteKindOf(remote) === "gap" ? snapshotIncomplete(remote) : undefined;
}

/**
 * Checks that a snapshot's native operations account for every unit of money its totals report,
 * with no operation repeated or malformed. Throws a discrepancy otherwise. A snapshot the adapter
 * marked incomplete (`snapshotIncomplete`) may list fewer operations than its totals report, never
 * more: what it could not read is not evidence that money is missing.
 */
export function assertSnapshotTotals(
	order: Pick<OrderRecord, "currency">,
	remote: PaymentOrderState,
): void {
	const partial = snapshotIncomplete(remote) !== undefined;
	const accounts = (listed: number, total: number) =>
		partial ? listed <= total : listed === total;
	try {
		const operations = remote.operations;
		if (operations) {
			const seen = new Set<string>();
			const sums = { captured: 0, refunded: 0, voided: 0 };
			for (const operation of operations) {
				validOperation(order, operation);
				const key = ledgerKey({ id: "remote" }, operation);
				if (seen.has(key)) throw new Error("gcc-payments: provider snapshot repeats an operation");
				seen.add(key);
				if (operation.kind === "captured") sums.captured += operation.amountMinor;
				if (operation.kind === "refunded" && (operation.state ?? "succeeded") === "succeeded")
					sums.refunded += operation.amountMinor;
				if (operation.kind === "voided") sums.voided += operation.amountMinor;
			}
			if (
				!accounts(sums.captured, remote.capturedAmountMinor) ||
				!accounts(sums.refunded, remote.refundedAmountMinor) ||
				(remote.voidedAmountMinor !== undefined && !accounts(sums.voided, remote.voidedAmountMinor))
			)
				throw new Error("gcc-payments: provider snapshot totals disagree with its operations");
		} else if (
			!partial &&
			(remote.capturedAmountMinor > 0 ||
				remote.refundedAmountMinor > 0 ||
				(remote.voidedAmountMinor ?? 0) > 0)
		) {
			throw new Error("gcc-payments: provider snapshot reports money without native operation IDs");
		}
	} catch (error) {
		throw error instanceof Error ? discrepancy(error) : error;
	}
}

/**
 * What a snapshot reports about refunded and voided money against what it lists (round 13): each
 * total, the part of it the snapshot's own operations account for (succeeded refunds; reversals), and
 * the rest, the **unexplained** money. An operation listed twice counts once, with its largest
 * amount. Complete snapshots that pass `assertSnapshotTotals` explain everything.
 *
 * `statusVoid`: the snapshot reports `voided` and lists no reversal, so the engine books a reversal of
 * whatever the payment still holds from the status alone. That booking is never counted as booked
 * money in a requirement (it would make the requirement unreachable), but it does not explain a
 * voided total either: an explicit, smaller reversal later supersedes it (`deriveMoney`), and the
 * total the read reported must still be held then (round 12 B6). Only an incomplete read can report
 * such a total; a complete one must list the reversals behind it.
 */
export interface SnapshotMoney {
	complete: boolean;
	refundedMinor: number;
	listedRefundedMinor: number;
	voidedMinor: number;
	listedVoidedMinor: number;
	statusVoid: boolean;
	unexplainedRefundedMinor: number;
	unexplainedVoidedMinor: number;
}

export function snapshotMoney(remote: PaymentOrderState): SnapshotMoney {
	const refunds = new Map<string, number>();
	const voids = new Map<string, number>();
	for (const operation of remote.operations ?? []) {
		if (operation.kind === "refunded" && (operation.state ?? "succeeded") === "succeeded")
			refunds.set(operation.id, Math.max(refunds.get(operation.id) ?? 0, operation.amountMinor));
		if (operation.kind === "voided")
			voids.set(operation.id, Math.max(voids.get(operation.id) ?? 0, operation.amountMinor));
	}
	const sum = (amounts: Map<string, number>) => [...amounts.values()].reduce((a, b) => a + b, 0);
	const listedRefundedMinor = sum(refunds);
	const listedVoidedMinor = sum(voids);
	const voidedMinor = remote.voidedAmountMinor ?? 0;
	const statusVoid = remote.status === "voided" && voids.size === 0;
	return {
		complete: snapshotIncomplete(remote) === undefined,
		refundedMinor: remote.refundedAmountMinor,
		listedRefundedMinor,
		voidedMinor,
		listedVoidedMinor,
		statusVoid,
		unexplainedRefundedMinor: Math.max(0, remote.refundedAmountMinor - listedRefundedMinor),
		unexplainedVoidedMinor: Math.max(0, voidedMinor - listedVoidedMinor),
	};
}

/** The reason a block carries for a snapshot's unexplained money. */
function unexplainedReason(remote: PaymentOrderState, money: SnapshotMoney): string {
	const parts = [
		...(money.unexplainedRefundedMinor > 0
			? [`${money.unexplainedRefundedMinor} minor units refunded`]
			: []),
		...(money.unexplainedVoidedMinor > 0
			? [`${money.unexplainedVoidedMinor} minor units voided`]
			: []),
	];
	const why = snapshotIncomplete(remote);
	return `gcc-payments: provider order ${remote.providerOrderId} reported ${parts.join(" and ")} beyond the operations it listed${why ? ` (${why})` : ""}`;
}

/** The `unexplained` fact for a snapshot that reports money beyond what it lists, if any. */
function unexplainedFact(remote: PaymentOrderState): OrderFact[] {
	const money = snapshotMoney(remote);
	if (money.unexplainedRefundedMinor === 0 && money.unexplainedVoidedMinor === 0) return [];
	return [
		{
			kind: "unexplained",
			refundedMinor: money.unexplainedRefundedMinor,
			voidedMinor: money.unexplainedVoidedMinor,
			reason: unexplainedReason(remote, money),
		},
	];
}

/**
 * What a read reported beyond the operations it listed, for a block raised on a rejected read
 * (round 13): the unexplained amounts, the reason, and the operations it listed (the block's write
 * books them in a copy of the ledger to compute the requirement, `raiseUnexplained`, so money the
 * read did list is never mistaken for the unexplained part).
 */
export interface ObservedUnexplained {
	refundedMinor: number;
	voidedMinor: number;
	reason: string;
	listed: readonly PaymentMoneyOperation[];
}

/**
 * The unexplained money of a snapshot the engine rejected or could not apply, or undefined when it
 * reports none or fails the checks it must pass on its own: it describes this order (provider order,
 * amount, currency) and its operations account for its totals (`assertSnapshotTotals`: no repeated or
 * malformed operation, and a complete snapshot lists exactly its totals). Such a snapshot can still be
 * rejected against the stored ledger, and the money it reported beyond its list is then evidence of
 * money spent. One that fails its own checks reports nothing trustworthy about money it did not list
 * (a complete snapshot whose total exceeds its list contradicts itself); its listed operations are
 * still block evidence (`observationEvidence`).
 */
export function observedUnexplained(
	order: OrderRecord,
	remote: PaymentOrderState,
): ObservedUnexplained | undefined {
	try {
		if (order.providerOrderId && remote.providerOrderId !== order.providerOrderId) return undefined;
		if (remote.totalAmount.currency !== order.currency) return undefined;
		if (parseAmount(remote.totalAmount) !== order.amountMinor) return undefined;
		assertSnapshotTotals(order, remote);
	} catch {
		return undefined;
	}
	const money = snapshotMoney(remote);
	if (money.unexplainedRefundedMinor === 0 && money.unexplainedVoidedMinor === 0) return undefined;
	return {
		refundedMinor: money.unexplainedRefundedMinor,
		voidedMinor: money.unexplainedVoidedMinor,
		reason: unexplainedReason(remote, money),
		listed: remote.operations ?? [],
	};
}

/**
 * Turns an authoritative provider snapshot into facts after checking it describes this order: the
 * amount and currency fixed at checkout (`AMOUNT_MISMATCH` otherwise, so a replayed or tampered
 * provider object is never treated as payment), no more captured than that amount, and native
 * operations that account for every reported unit of money. Each operation keeps the identity the
 * provider recorded; which command it answers is decided against the whole ledger when it is
 * recorded (`attribution.ts`). A snapshot whose money does not add up throws a discrepancy
 * (`isDiscrepancy`), which reconciliation turns into a block on new refunds and voids (P-F). Money
 * its totals report beyond what it lists comes along as an `unexplained` fact, so every path that
 * applies a snapshot (reconciliation, a webhook, a void or cancel verification, a refund recovery)
 * raises the block's unexplained-money hold in the write that applies it (`snapshotMoney`).
 *
 * `planned` (F11-1, round 19): the ledger a reconciliation planned its own read against (the
 * `knownRefunds` hint came from it). Its plan identity (`refundPlan`) rides on what a complete snapshot
 * reports it showed of the order's refunds (`shown`): the write raises the unshown-refund hold when a
 * settled refund the plan booked is missing from it (`unshownRefunds`). `complete` (round 21, blocker
 * 7): every read of that pass was complete (no gap, no documented bound, no partial scope, no failed
 * read, no discrepancy); only then does the `shown` report mark omissions or drop a standing hold
 * (`ShownRefunds.whole`). Round 21 (freeze and decide): no read resolves a dispute or books a disputed
 * capture beyond what every copy proved, whatever its plan, so neither option grants that any more.
 * Other paths read without a plan.
 */
export function snapshotFacts(
	order: OrderRecord,
	remote: PaymentOrderState,
	options: { planned?: Ledger; complete?: boolean } = {},
): OrderFact[] {
	if (order.providerOrderId && remote.providerOrderId !== order.providerOrderId)
		throw new Error("gcc-payments: provider snapshot belongs to another provider order");
	let remoteAmount: number;
	try {
		remoteAmount = parseAmount(remote.totalAmount);
	} catch {
		remoteAmount = Number.NaN;
	}
	// A snapshot of another amount or currency describes something else, not this order's money.
	if (remote.totalAmount.currency !== order.currency || remoteAmount !== order.amountMinor)
		throw new PaymentPluginError(
			"AMOUNT_MISMATCH",
			`gcc-payments: provider order ${remote.providerOrderId} is ${remote.totalAmount.amount} ${remote.totalAmount.currency}, expected ${order.amountMinor} minor ${order.currency}`,
		);
	if (remote.capturedAmountMinor > order.amountMinor)
		throw discrepancy(
			new PaymentPluginError(
				"AMOUNT_MISMATCH",
				`gcc-payments: provider order ${remote.providerOrderId} reports ${remote.capturedAmountMinor} minor captured on a ${order.amountMinor} minor order`,
			),
		);
	assertSnapshotTotals(order, remote);
	const operations = remote.operations;
	// Disputes (round 18, engine blocker 1): a refund the snapshot reports `disputed` freezes as a
	// dispute. No snapshot resolves one (round 21): only an operator does.
	const plan = options.planned ? refundPlan(options.planned) : undefined;
	const money = (operations ?? []).map((operation): OrderFact => {
		const fact = operationFact(order, operation);
		if (fact.kind === "refund" && operation.disputed === true)
			return { ...fact, dispute: "raise" as const };
		return fact;
	});
	// A snapshot that reports the void only through its status reverses the payment all the same;
	// an explicit amount the ledger already knows for a void wins over this status-only report.
	// Its ID gets a suffix: the bare payment ID is often the capture's own operation ID, and one ID
	// never names two operations.
	if (remote.status === "voided" && !operations?.some((operation) => operation.kind === "voided"))
		money.push({
			kind: "voided",
			id: statusVoidId(remote.providerPaymentId ?? remote.providerOrderId),
		});
	const facts: OrderFact[] = [
		{
			kind: "details",
			...(remote.providerPaymentId !== undefined
				? { providerPaymentId: remote.providerPaymentId }
				: {}),
			...(remote.paymentMethod?.method !== undefined
				? { paymentMethod: remote.paymentMethod.method }
				: {}),
			...(remote.paymentMethod?.brand !== undefined
				? { paymentBrand: remote.paymentMethod.brand }
				: {}),
			...(remote.paymentMethod?.last4 !== undefined
				? { paymentLast4: remote.paymentMethod.last4 }
				: {}),
			...(remote.failureReason !== undefined ? { failureReason: remote.failureReason } : {}),
			...(remote.refundable !== undefined ? { refundable: remote.refundable } : {}),
			...(remote.partialRefundable !== undefined
				? { partialRefundable: remote.partialRefundable }
				: {}),
			...(remote.expiresAt !== undefined ? { expiresAt: remote.expiresAt } : {}),
		},
	];
	switch (remote.status) {
		case "approved":
		case "authorised":
		case "expired":
		case "canceled":
		case "closed":
			facts.push({ kind: "status", status: remote.status });
			break;
		case "declined":
			facts.push({
				kind: "status",
				status: "declined",
				...(remote.failureReason ? { reason: remote.failureReason } : {}),
			});
			break;
		default:
			break;
	}
	facts.push(...money);
	// Totals beyond what the snapshot lists are held by a block that only the operator lift clears
	// (round 14: no later read releases unexplained money).
	facts.push(...unexplainedFact(remote));
	if (plan !== undefined && snapshotIncomplete(remote) === undefined)
		facts.push(shownFact(remote, plan, options.complete === true));
	return facts;
}

/**
 * The settled refunds a ledger books that a complete read is expected to show (F11-1): every refund
 * entry that reads as settled with money (`refundView`), not acknowledged by an operator at that
 * amount or more (round 19, important 3).
 */
export function expectedRefundIds(ledger: Ledger): string[] {
	const ids: string[] = [];
	for (const [id, planned] of refundPlan(ledger)) if (expectedOfRead(planned)) ids.push(id);
	return ids.sort();
}

/** What a complete snapshot showed of the order's refunds (F11-1), as a `shown` fact. */
function shownFact(remote: PaymentOrderState, planned: RefundPlan, whole: boolean): OrderFact {
	return {
		kind: "shown",
		...(whole ? { whole: true as const } : {}),
		refunds: (remote.operations ?? [])
			.filter((operation) => operation.kind === "refunded")
			.map((operation) => ({
				id: operation.id,
				state: operation.state ?? "succeeded",
				amountMinor: operation.amountMinor,
			})),
		refundedMinor: remote.refundedAmountMinor,
		planned,
		providerOrderId: remote.providerOrderId,
	};
}

/** The operation ID of a void a snapshot reports only through its `voided` status. */
export function statusVoidId(paymentId: string): string {
	return `${paymentId}:status-void`;
}
