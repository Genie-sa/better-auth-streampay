import { PaymentPluginError } from "../core/errors";
import { incompleteKindOf } from "../core/incomplete";
import { ledgerKey } from "../core/ledger";
import { parseAmount } from "../core/money";
import type { PaymentMoneyOperation, PaymentOrderState } from "../core/types";
import { type Ledger, type RefundPlan, refundPlan } from "./ledger";
import type { OrderFact, OrderRecord } from "./order";
import { discrepancy, operationFact, validOperation } from "./validate";

// An incomplete snapshot's operations are still facts, but it never answers a block, covers a
// required ID or shows that a refund is absent.
export function snapshotIncomplete(
	remote: Pick<PaymentOrderState, "incomplete">,
): string | undefined {
	const reason = remote.incomplete;
	if (reason === undefined) return undefined;
	return reason.length > 0 ? reason : "the adapter marked it incomplete";
}

// Only a gap (or an unknown kind) may hide money. A partial scope or a bounded history does not.
export function snapshotGap(
	remote: Pick<PaymentOrderState, "incomplete" | "incompleteKind">,
): string | undefined {
	return incompleteKindOf(remote) === "gap" ? snapshotIncomplete(remote) : undefined;
}

// An incomplete snapshot may list fewer operations than its totals report, never more.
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

// `statusVoid`: a reversal booked from the `voided` status alone. It never counts as booked money
// in a requirement, but it does not explain a voided total either.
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

export interface ObservedUnexplained {
	refundedMinor: number;
	voidedMinor: number;
	reason: string;
	listed: readonly PaymentMoneyOperation[];
}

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
	// No snapshot resolves a dispute: only an operator does.
	const plan = options.planned ? refundPlan(options.planned) : undefined;
	const money = (operations ?? []).map((operation): OrderFact => {
		const fact = operationFact(order, operation);
		if (fact.kind === "refund" && operation.disputed === true)
			return { ...fact, dispute: "raise" as const };
		return fact;
	});
	// A status-only void gets a suffixed ID: the bare payment ID is often the capture's own operation ID.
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
	// Unexplained totals are held by a block that only the operator lift clears.
	facts.push(...unexplainedFact(remote));
	if (plan !== undefined && snapshotIncomplete(remote) === undefined)
		facts.push(shownFact(remote, plan, options.complete === true));
	return facts;
}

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

export function statusVoidId(paymentId: string): string {
	return `${paymentId}:status-void`;
}
