/**
 * The discrepancy block (money rule P8). A block stands on the ledger (`Ledger.discrepancy`) from
 * the write that rejected a provider read until a reconciliation clears it (`reduceFacts`). While it
 * stands, every refund or void dispatch that may be effective is refused: a new command's reserving
 * write, the guarded claim of a re-send (`claimDispatch`), and the recovery of a refund command that
 * cannot settle from evidence. A command a block keeps unresolved answers `PROVIDER_DISCREPANCY`
 * with its `commandId`, whatever else (an in-flight grace, a lagging read, a verification read that
 * failed) also keeps it open.
 *
 * Clearing is structural, never a clock comparison. Each raise mints a new `generation` and adds the
 * native IDs the rejected observation needs explained, with the money it saw for each refund and
 * where it saw it (`refundEvidence`). A reconciliation may clear the block only when (a) it planned
 * its reads from a row that already carried that generation, (b) it verified every required ID in
 * that pass with evidence that accounts for the retained money (`coversDiscrepancy`, a retained
 * success capped at the refund's capacity in that pass, `refundCapacity`), and nothing it read was
 * incomplete or contradictory, and (c) its guarded write still finds the same generation.
 *
 * A block also holds **unexplained money** (round 13, `Discrepancy.unexplained`): refunded or voided
 * money a read reported beyond the operations it listed. Every read whose totals reach the engine
 * raises it (an accepted snapshot in its own write, a rejected one or a typed error's `unexplained`
 * in the block's write), per kind, as a requirement that only rises: the money of that kind the
 * ledger books once the read's listed operations are applied, plus the unexplained amount. No read
 * clears it on its own (round 14): neither amounts nor creation times can tell which money a later
 * read explains (a complete historical read listing an older unbooked refund would cover a hold
 * raised for a younger one). A pass that covers everything else the block requires drops those
 * requirements in its write and leaves the block standing on its unexplained money alone.
 *
 * The operator exit (`admin.resolveDiscrepancy`, rounds 12 to 14) is the same pass with the money
 * coverage waived: (a), (c), a complete pass and a read of every required ID still hold
 * (`passVerdict` with nothing `unread`). It books the read, the retained open requests and the
 * operator decisions the block holds, releases nothing on the operator's word, and appends an audit
 * entry (`Ledger.discrepancyResolutions`) with what it waived, what the capacity cap covered, every
 * unexplained hold it lifted (required against what the read counted), and who made the call. It is
 * the only way a block that holds unexplained money ever clears.
 */
import { randomUUID } from "node:crypto";
import { APIError } from "better-auth/api";
import {
	type CaptureConflict,
	captureConflictRange,
	discrepancyObservation,
	joinUnexplained,
	PAYMENT_ERROR_CODES,
} from "../core/errors";
import { ledgerKey } from "../core/ledger";
import type { PaymentMoneyOperation, PaymentOrderState } from "../core/types";
import { readCommands } from "./journals";
import {
	bookedForRequirement,
	type CappedRefund,
	captureRevision,
	cloneLedger,
	type Discrepancy,
	type DisputedCapture,
	decisionCoversConflict,
	deriveMoney,
	type Ledger,
	type RefundEntry,
	type ResolvedRefund,
	type ResolvedVoid,
	type RetainedRefundEvidence,
	type RetainedRefundMoney,
	raiseUnexplained,
	readLedger,
	recordFact,
	rejectionLineage,
	type UnexplainedMoney,
	type UnexplainedShortfall,
	writeLedger,
} from "./ledger";
import { transitionCapture } from "./money-state";
import { type IncompleteReport, type OrderRecord, raiseIncompleteRead } from "./order";
import { type ObservedUnexplained, observedUnexplained } from "./snapshot";

/** The block standing on an order, if any. */
export function standingDiscrepancy(order: {
	appliedOperations?: string | null;
}): Discrepancy | undefined {
	return readLedger(order.appliedOperations).discrepancy;
}

/** What a 409 `PROVIDER_DISCREPANCY` says beside the row it is built from (`providerDiscrepancy`). */
export interface DiscrepancyRefusal {
	/** What refused, when it says more than the order's own block (a rejected write, a typed error). */
	reason?: string | undefined;
	/** The unresolved command the refusal keeps pending (`PaymentClientError.commandId`). */
	commandId?: string | undefined;
	/** A sentence appended after the reason (what was and was not recorded). */
	note?: string | undefined;
}

/**
 * The one 409 `PROVIDER_DISCREPANCY` (round 25, Neon review I1 and engine review important 7). Every
 * refusal on a discrepancy block, a rejected provider write or a disputed refund is built here, from
 * `latest`: the freshest row the caller holds after recording the block or applying what the call
 * read. So every such 409 names every refund frozen as a dispute with its current generation
 * (`disputedRefunds`), whichever path refused, also when the order's `discrepancy` is null. The
 * message carries `refusal.reason`, else the order's own block (`orderBlock`). A source test keeps
 * every construction of the code in this function.
 */
export function providerDiscrepancy(
	latest: { appliedOperations?: string | null } | undefined,
	refusal: DiscrepancyRefusal = {},
): APIError {
	const blocked = latest ? orderBlock(latest) : undefined;
	const reason =
		refusal.reason ?? blocked?.reason ?? "the provider's evidence for this order is inconsistent";
	const disputed = blocked?.disputedRefunds ?? [];
	return new APIError("CONFLICT", {
		code: "PROVIDER_DISCREPANCY",
		message: `${PAYMENT_ERROR_CODES.PROVIDER_DISCREPANCY.message} (${reason})${refusal.note ? `; ${refusal.note}` : ""}`,
		...(refusal.commandId ? { commandId: refusal.commandId } : {}),
		...(disputed.length > 0
			? {
					disputedRefunds: disputed.map(({ refundId, generation }) => ({ refundId, generation })),
				}
			: {}),
	});
}

/** Whether an error is the 409 `PROVIDER_DISCREPANCY` a block raises. */
export function isDiscrepancyBlock(error: unknown): error is APIError {
	return (
		error instanceof APIError &&
		typeof error.body === "object" &&
		error.body !== null &&
		Reflect.get(error.body, "code") === "PROVIDER_DISCREPANCY"
	);
}

/** A refund frozen as a dispute, as a 409 `PROVIDER_DISCREPANCY` names it (round 24, N13-3). */
export interface DisputedRefundRef {
	refundId: string;
	/** The generation `resolve-refund` must name (`RefundMoney.generation`). */
	generation: string;
}

/** What blocks new refunds and voids on an order (`orderBlock`). */
export interface OrderBlock {
	reason: string;
	/**
	 * Every refund frozen as a dispute on the order, by ID (round 24, N13-3): also beside a standing
	 * discrepancy block, so a client explaining the 409 finds them without reading the order.
	 */
	disputedRefunds?: readonly DisputedRefundRef[] | undefined;
}

/** The order's refunds frozen as disputes, with their current generations, by ID. */
export function disputedRefundsOf(ledger: Ledger): DisputedRefundRef[] {
	return Object.values(ledger.entries)
		.flatMap((entry): DisputedRefundRef[] =>
			entry.kind === "refunded" && entry.money?.disputed
				? [{ refundId: entry.id, generation: entry.money.generation }]
				: [],
		)
		.sort((a, b) => (a.refundId < b.refundId ? -1 : a.refundId > b.refundId ? 1 : 0));
}

/**
 * What blocks new refunds and voids on an order (P8, round 21): its discrepancy block, or else a
 * refund frozen as a dispute (`RefundMoney.disputed`: its evidence contradicted itself, and only an
 * operator decides it, `resolve-refund`). Either way it names every disputed refund (round 24,
 * N13-3). Undefined when nothing does.
 */
export function orderBlock(order: { appliedOperations?: string | null }): OrderBlock | undefined {
	const ledger = readLedger(order.appliedOperations);
	const disputed = disputedRefundsOf(ledger);
	const named = disputed.length > 0 ? { disputedRefunds: disputed } : {};
	if (ledger.discrepancy) return { reason: ledger.discrepancy.reason, ...named };
	if (disputed.length === 0) return undefined;
	return {
		reason: `gcc-payments: refund ${disputed.map((refund) => refund.refundId).join(", ")} is disputed (its provider copies contradict each other); an operator decides it with resolve-refund`,
		...named,
	};
}

/**
 * Refuses new money movement while the order's provider evidence is inconsistent (P8): the stored
 * balance may be the one the provider contradicts. A disputed refund blocks the same way (round 21).
 */
export function assertConsistent(order: { appliedOperations?: string | null }): void {
	if (orderBlock(order)) throw providerDiscrepancy(order);
}

/** The native IDs a rejected observation needs explained, and the refund money it saw. */
export interface DiscrepancyEvidence {
	/** Refunds that reported live money in it, and refunds whose own read threw the discrepancy. */
	refundIds?: readonly string[] | undefined;
	/** Reversals it reported. */
	voidIds?: readonly string[] | undefined;
	/** The live money it saw for each refund, by source (`RetainedRefundEvidence`). */
	refundEvidence?: Readonly<Record<string, RetainedRefundEvidence>> | undefined;
	/** The largest amount it reported for each reversal (`Discrepancy.voidEvidence`). */
	voidEvidence?: Readonly<Record<string, number>> | undefined;
	/**
	 * Money it reported beyond the operations it listed (round 13, `observedUnexplained`), and those
	 * operations: the write that records the block raises the unexplained-money hold with them
	 * (`raiseUnexplained`), so money a rejected read reported stays held although the write that would
	 * have recorded the read failed on other evidence.
	 */
	unexplained?: ObservedUnexplained | undefined;
	/**
	 * The observation was marked incomplete: the block's write records the incomplete-discovery
	 * marker too, withdrawing an earlier confirmation (round 13 B2), so a later complete read cannot
	 * end discovery before it has been confirmed.
	 */
	incompleteRead?: IncompleteReport | undefined;
	/**
	 * Captures whose copies disagreed (`PaymentProviderError.captures`), from every typed error the
	 * observation carried (round 21, engine important 1): the block joins each range by capture ID, so
	 * a batch of errors, and the fallback write that records the block alone, keep them all.
	 */
	captures?: readonly CaptureConflict[] | undefined;
	/**
	 * The capture revisions the read planned against (round 22, engine blocker 2 and important 2:
	 * `CaptureEntry.revision`), by capture ID: a capture conflict it reports for a capture whose revision
	 * moved on since (a confirmation, a decision, another dispute change) is dropped, and the next read
	 * replans. Absent: no plan (a command's reply), and every conflict joins.
	 */
	capturePlan?: ReadonlyMap<string, number> | undefined;
}

/**
 * The evidence a provider snapshot carries for a block raised on it: its operations
 * (`observationEvidence`), its unexplained money when it describes this order
 * (`observedUnexplained`), and the incomplete-discovery marker when the adapter marked it incomplete.
 */
export function snapshotEvidence(
	order: OrderRecord,
	remote: PaymentOrderState,
	incompleteRead?: IncompleteReport,
): DiscrepancyEvidence {
	const unexplained = observedUnexplained(order, remote);
	return {
		...observationEvidence(remote, [], [], order.currency),
		...(unexplained ? { unexplained } : {}),
		...(incompleteRead ? { incompleteRead } : {}),
	};
}

/**
 * One refund operation an observation carried, and where it came from: `detail` for the provider's
 * own record of the refund (`fetchRefund`, a command's reply), `list` for an order snapshot's entry or
 * an identity lookup (`findRefund`).
 */
export interface ObservedRefund {
	operation: PaymentMoneyOperation;
	source: RefundSource;
}

export type RefundSource = "detail" | "list";

type OpenMoney = NonNullable<RetainedRefundMoney["open"]>;

/** The open request one source's report carries: its own open state, or the one beside a success. */
function openPart(money: RetainedRefundMoney | undefined): OpenMoney | undefined {
	if (!money) return undefined;
	return money.state === "succeeded"
		? money.open
		: { state: money.state, amountMinor: money.amountMinor };
}

/** Two open requests joined as the ledger joins them: the larger amount, unknown once any said so. */
function joinOpen(a: OpenMoney | undefined, b: OpenMoney | undefined): OpenMoney | undefined {
	if (!a) return b;
	if (!b) return a;
	return {
		state: a.state === "unknown" || b.state === "unknown" ? "unknown" : "pending",
		amountMinor: Math.max(a.amountMinor, b.amountMinor),
	};
}

/**
 * Two reports from one source joined as the ledger joins reports (round 11 B3): the largest success
 * and the largest open request are kept independently, whatever their amounts (round 13 B4), so
 * neither a partial success nor a larger success that later proves disputed ever drops a request.
 * The result is the success with the open request beside it, or the open request alone.
 */
function joinMoney(
	a: RetainedRefundMoney | undefined,
	b: RetainedRefundMoney | undefined,
): RetainedRefundMoney | undefined {
	if (!a) return b;
	if (!b) return a;
	const successes = [a, b].filter((money) => money.state === "succeeded");
	const open = joinOpen(openPart(a), openPart(b));
	if (successes.length === 0) return open;
	const settled = Math.max(...successes.map((money) => money.amountMinor));
	return { state: "succeeded", amountMinor: settled, ...(open ? { open } : {}) };
}

/**
 * Retained evidence joined per source, so a raise never weakens what an earlier one kept. An
 * operator's block-held final decision (`finalSettled`) is not evidence: the first side's stands.
 */
export function mergeRefundEvidence(
	a: Readonly<Record<string, RetainedRefundEvidence>> | undefined,
	b: Readonly<Record<string, RetainedRefundEvidence>> | undefined,
): Record<string, RetainedRefundEvidence> {
	const merged: Record<string, RetainedRefundEvidence> = {};
	for (const id of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) {
		const detail = joinMoney(a?.[id]?.detail, b?.[id]?.detail);
		const list = joinMoney(a?.[id]?.list, b?.[id]?.list);
		const decided = a?.[id]?.finalSettled !== undefined ? a[id] : b?.[id];
		merged[id] = {
			...(detail ? { detail } : {}),
			...(list ? { list } : {}),
			...(decided?.finalSettled !== undefined
				? {
						finalSettled: decided.finalSettled,
						finalSettledRequestedMinor: decided.finalSettledRequestedMinor ?? 0,
					}
				: {}),
			...(decided?.finalSettled !== undefined && decided.supersededFinalSettled
				? { supersededFinalSettled: [...decided.supersededFinalSettled] }
				: {}),
			...(decided?.finalSettled !== undefined && decided.finalSettledScope !== undefined
				? { finalSettledScope: decided.finalSettledScope }
				: {}),
		};
	}
	return merged;
}

/**
 * A refund only a block knows, as the ledger entry its retained evidence would make if accepted: the
 * largest open request and the largest success any source reported, and the operator decision the
 * block holds for it (round 11 I5). For checking an operator's decision against; never booked.
 */
export function retainedRefundEntry(id: string, retained: RetainedRefundEvidence): RefundEntry {
	const open = joinOpen(openPart(retained.detail), openPart(retained.list));
	const successes = [retained.detail, retained.list].flatMap((money) =>
		money?.state === "succeeded" ? [money.amountMinor] : [],
	);
	const succeeded = successes.length > 0 ? Math.max(...successes) : 0;
	const claimMinor = Math.max(open?.amountMinor ?? 0, succeeded);
	return {
		kind: "refunded",
		id,
		...(open ? { open: { state: open.state, amountMinor: open.amountMinor } } : {}),
		...(succeeded > 0 ? { succeeded: { amountMinor: succeeded } } : {}),
		...(retained.finalSettled !== undefined
			? {
					money: {
						floorMinor: 0,
						claimMinor,
						generation: "retained",
						decision: {
							settledMinor: retained.finalSettled,
							coveredMinor: retained.finalSettledRequestedMinor ?? 0,
							basis: "partial" as const,
							// The token it was last made under (round 24, engine blocker 3), so an exact
							// retry is recognized.
							generation: retained.finalSettledScope ?? "retained",
							...(retained.supersededFinalSettled
								? { superseded: [...retained.supersededFinalSettled] }
								: {}),
						},
					},
				}
			: {}),
	};
}

/**
 * A refund as an operator decision sees it (round 12 I1): the ledger's entry joined with what the
 * standing block retained for it, so a larger request or success only the block knows counts. The
 * ledger's own decision (`RefundMoney.decision`) wins; the block's applies when the ledger has none.
 * Undefined when neither knows the refund. For checking a decision against; never booked.
 */
export function joinedRefundEntry(
	id: string,
	recorded: RefundEntry | undefined,
	retained: RetainedRefundEvidence | undefined,
): RefundEntry | undefined {
	if (!retained) return recorded;
	const block = retainedRefundEntry(id, retained);
	if (!recorded) return block;
	const open = joinOpen(recorded.open, block.open);
	const succeeded = Math.max(
		recorded.succeeded?.amountMinor ?? 0,
		block.succeeded?.amountMinor ?? 0,
	);
	const decision = recorded.money?.decision ?? block.money?.decision;
	const claimMinor = Math.max(recorded.money?.claimMinor ?? 0, open?.amountMinor ?? 0, succeeded);
	const money = recorded.money
		? { ...recorded.money, claimMinor, ...(decision ? { decision } : {}) }
		: decision
			? { floorMinor: 0, claimMinor, generation: "retained", decision }
			: undefined;
	return {
		...recorded,
		...(open
			? { open: { ...recorded.open, state: open.state, amountMinor: open.amountMinor } }
			: {}),
		...(succeeded > 0 ? { succeeded: { ...recorded.succeeded, amountMinor: succeeded } } : {}),
		...(money ? { money } : {}),
	};
}

/** Retained reversal amounts joined by ID: the largest amount any observation reported. */
export function mergeVoidEvidence(
	...sides: Array<Readonly<Record<string, number>> | undefined>
): Record<string, number> {
	const merged: Record<string, number> = {};
	for (const side of sides)
		for (const [id, amount] of Object.entries(side ?? {}))
			if (amount > 0) merged[id] = Math.max(merged[id] ?? 0, amount);
	return merged;
}

/**
 * Several observations' evidence as one (round 11 I2): every ID any of them names, and their money
 * joined per refund and source. A pass that met several typed errors records all of their
 * attachments, whichever write throws first.
 */
export function joinEvidence(...sides: readonly DiscrepancyEvidence[]): DiscrepancyEvidence {
	const ids = (pick: (side: DiscrepancyEvidence) => readonly string[] | undefined) => [
		...new Set(sides.flatMap((side) => pick(side) ?? [])),
	];
	let refundEvidence: Record<string, RetainedRefundEvidence> = {};
	for (const side of sides)
		refundEvidence = mergeRefundEvidence(refundEvidence, side.refundEvidence);
	const unexplained = joinObservedUnexplained(sides.map((side) => side.unexplained));
	const incompleteRead = sides.find((side) => side.incompleteRead)?.incompleteRead;
	const captures = sides.flatMap((side) => side.captures ?? []);
	const capturePlan = sides.find((side) => side.capturePlan)?.capturePlan;
	return {
		...(capturePlan ? { capturePlan } : {}),
		refundIds: ids((side) => side.refundIds),
		voidIds: ids((side) => side.voidIds),
		refundEvidence,
		voidEvidence: mergeVoidEvidence(...sides.map((side) => side.voidEvidence)),
		...(unexplained ? { unexplained } : {}),
		...(incompleteRead ? { incompleteRead } : {}),
		...(captures.length > 0 ? { captures } : {}),
	};
}

/**
 * Several observations' unexplained money as one: the largest amount per kind (two reads of the same
 * order may report the same unexplained money; the requirement only rises, it never adds them up),
 * every operation any of them listed, and their reasons.
 */
function joinObservedUnexplained(
	reports: ReadonlyArray<ObservedUnexplained | undefined>,
): ObservedUnexplained | undefined {
	const present = reports.filter((report): report is ObservedUnexplained => report !== undefined);
	if (present.length === 0) return undefined;
	const joined = joinUnexplained(
		...present.map((report) => ({
			refundMinor: report.refundedMinor,
			voidMinor: report.voidedMinor,
		})),
	);
	return {
		refundedMinor: joined.refundMinor ?? 0,
		voidedMinor: joined.voidMinor ?? 0,
		reason: [...new Set(present.map((report) => report.reason))].join("; "),
		listed: present.flatMap((report) => report.listed),
	};
}

/** A refund report's live money, or undefined when it reports a failure or nothing. */
function liveMoney(operation: PaymentMoneyOperation): RetainedRefundMoney | undefined {
	const state = operation.state ?? "succeeded";
	if (state === "failed" || operation.amountMinor <= 0) return undefined;
	return { state, amountMinor: operation.amountMinor };
}

/**
 * The evidence of an observation: every refund in it that reports live money (from the snapshot,
 * a refund's own read, a command's reply or a lookup), with that money by source; every void in it;
 * and the refunds whose own read threw a typed discrepancy. A failure is left out: forgetting one
 * keeps money reserved, never releases it. Operations the engine already recorded stay in the ledger
 * whatever a later read omits; these are the ones a rejected write would otherwise forget.
 */
export function observationEvidence(
	remote: Pick<PaymentOrderState, "operations"> | undefined,
	reads: readonly ObservedRefund[] = [],
	typedRefundIds: readonly string[] = [],
	/**
	 * The order's currency, when known: an operation in another currency is not money of this order
	 * (its minor units are another currency's), so it adds no amount (round 15). Its ID is still
	 * required, so the block needs it read again.
	 */
	currency?: string,
): DiscrepancyEvidence {
	const refundIds = new Set(typedRefundIds);
	const voidIds = new Set<string>();
	let refundEvidence: Record<string, RetainedRefundEvidence> = {};
	const voidEvidence: Record<string, number> = {};
	const observed: ObservedRefund[] = [
		...(remote?.operations ?? []).map((operation) => ({ operation, source: "list" as const })),
		...reads,
	];
	for (const { operation, source } of observed) {
		const foreign = currency !== undefined && operation.currency !== currency;
		if (foreign) {
			if (operation.kind === "voided") voidIds.add(operation.id);
			if (operation.kind === "refunded") refundIds.add(operation.id);
			continue;
		}
		if (operation.kind === "voided") {
			voidIds.add(operation.id);
			if (operation.amountMinor > 0)
				voidEvidence[operation.id] = Math.max(
					voidEvidence[operation.id] ?? 0,
					operation.amountMinor,
				);
		}
		if (operation.kind !== "refunded") continue;
		const money = liveMoney(operation);
		if (!money) continue;
		refundIds.add(operation.id);
		refundEvidence = mergeRefundEvidence(refundEvidence, { [operation.id]: { [source]: money } });
	}
	return { refundIds: [...refundIds], voidIds: [...voidIds], refundEvidence, voidEvidence };
}

/**
 * The evidence a typed adapter discrepancy carries (`PaymentProviderError`): the IDs it names, and
 * the money its rejected observation established (`evidence`), which joins the block through the
 * same rule as the operations of a snapshot the engine rejected itself (`observationEvidence`).
 * Empty for any other error.
 */
export function typedEvidence(error: unknown, currency?: string): DiscrepancyEvidence {
	const typed = discrepancyObservation(error);
	const observed = observationEvidence(undefined, typed.evidence, typed.refundIds, currency);
	const refundedMinor = typed.unexplained.refundMinor ?? 0;
	const voidedMinor = typed.unexplained.voidMinor ?? 0;
	return {
		...observed,
		voidIds: [...new Set([...(observed.voidIds ?? []), ...typed.voidIds])],
		...(typed.captures.length > 0 ? { captures: typed.captures } : {}),
		// Money the adapter saw without an identifiable operation (round 13). The operations it did
		// establish count as listed, so they are booked in the requirement, not mistaken for it.
		...(refundedMinor > 0 || voidedMinor > 0
			? {
					unexplained: {
						refundedMinor,
						voidedMinor,
						reason: error instanceof Error ? error.message : "a provider discrepancy",
						listed: typed.evidence
							.map((entry) => entry.operation)
							.filter((operation) => currency === undefined || operation.currency === currency),
					},
				}
			: {}),
	};
}

/** What one reconciliation pass verified, to decide whether it may answer a block. */
export interface PassCoverage {
	/**
	 * This pass's own refund reads (`fetchRefund`), by native ID: the provider's record of each
	 * refund. An identity lookup (`findRefund`) is not one: it may answer from a collection.
	 */
	details: ReadonlyMap<string, PaymentMoneyOperation>;
	/** The pass's snapshot, when it is complete (the adapter did not mark it incomplete). */
	snapshot?: Pick<PaymentOrderState, "operations" | "corroboratedCaptures"> | undefined;
	/** The provider reads refunds on their own (`fetchRefund`). */
	readsRefunds: boolean;
	/**
	 * The capture the clearing write books (the larger of the stored capture and the pass's, per
	 * capture ID), for the capacity cap (`refundCapacity`). Absent: no cap applies.
	 */
	capturedMinor?: number | undefined;
	/**
	 * The settled (succeeded) amount the stored ledger books for each refund, by native ID: money the
	 * capacity cap counts as irrevocably spent by other refunds (`refundCapacity`).
	 */
	booked?: ReadonlyMap<string, number> | undefined;
	/**
	 * The gross capture the clearing write books for each capture, by native ID (round 21): a disputed
	 * capture clears only when it books exactly the proven amount, so the clear changes no booking.
	 */
	captures?: ReadonlyMap<string, number> | undefined;
	/**
	 * Every gross capture an accepted observation of the pass reported, by capture ID (round 22, engine
	 * blocker 9): the snapshot, the orders refund reads and lookups returned. A disputed capture clears
	 * only when every one of them is the proven amount: a capped booking never hides a disagreement.
	 */
	observedCaptures?: ReadonlyMap<string, ReadonlySet<number>> | undefined;
}

/**
 * Whether `read` accounts for what one source retained. Money never regresses: a retained success
 * is accounted for only by a success of at least its amount (a smaller retained open request beside
 * it is kept by the clearing write, `retainedRequestFacts`), capped at what the capture can still
 * hold for the refund (`capacity`, round 12); retained open money by live money of at least its
 * amount, by a smaller success (a partial settlement), or by a failure. The clearing write records
 * the retained request beside such a read, so the ledger's own rules decide what it releases: the
 * unsettled rest of a partial settlement stays reserved, and a failure releases the request only when
 * one report suffices (0, the whole request, or the rest after a success; round 11 I3).
 *
 * A failure accounts for a retained success only where `failureExplainsSuccess`: for a list entry,
 * which the provider's own record of the refund outranks, never for a success that record itself
 * reported. Like a failure the ledger accepts, it must settle the request on its own: report 0 or the
 * whole request (round 11, fixer decision 1).
 */
function accountsFor(
	read: PaymentMoneyOperation,
	retained: RetainedRefundMoney | undefined,
	failureExplainsSuccess: boolean,
	capacity: number,
): boolean {
	if (!retained) return true;
	const state = read.state ?? "succeeded";
	if (state === "failed") {
		if (retained.state !== "succeeded") return true;
		if (!failureExplainsSuccess) return false;
		const requested = Math.max(retained.amountMinor, retained.open?.amountMinor ?? 0);
		return read.amountMinor === 0 || read.amountMinor === requested;
	}
	if (retained.state === "succeeded")
		return (
			state === "succeeded" &&
			read.amountMinor >= Math.min(retained.amountMinor, Math.max(0, capacity))
		);
	return read.amountMinor >= retained.amountMinor || state === "succeeded";
}

/**
 * Whether one read covers a required refund: it carries money evidence (a failure, or live money; a
 * readable `unknown` or `pending` of 0 says nothing about the refund), and it accounts for the money
 * the rejected observations retained for it from each source. `capacity`: the most the clearing
 * pass's capture leaves for this refund beside everything else it verified (`refundCapacity`); a
 * retained success above it needs a read of the capacity, not of the impossible amount (round 12,
 * live finding F9-1).
 */
export function readCoversRefund(
	read: PaymentMoneyOperation,
	retained: RetainedRefundEvidence | undefined,
	capacity = Number.POSITIVE_INFINITY,
): boolean {
	const state = read.state ?? "succeeded";
	if (state !== "failed" && read.amountMinor <= 0) return false;
	return (
		accountsFor(read, retained?.detail, false, capacity) &&
		accountsFor(read, retained?.list, true, capacity)
	);
}

/** A refund report's settled money: its amount when it reports a success, otherwise nothing. */
function settledMoney(operation: PaymentMoneyOperation): number {
	return operation.kind === "refunded" && (operation.state ?? "succeeded") === "succeeded"
		? operation.amountMinor
		: 0;
}

/**
 * The most refund `id` can hold beside the money other refunds have irrevocably spent (rounds 12 and
 * 13, live findings F9-1 and F72P, round 13 B5): the capture the write books, less every other
 * refund's settled money as the write books it (`PassCoverage.booked`, the ledger the write's own
 * reducer produces). Round 22 (engine blocker 4): a success a read reported counts only once the
 * write books it; a sibling the write freezes counts as its floor, so a read can never waive a
 * retained success with money the ledger does not book. A retained success above the capacity is an
 * amount no consistent read can repeat (it would put the refunds above the capture), so coverage asks
 * for the capacity instead.
 *
 * Only booked spending counts. A pending or unknown request, a request known to have failed and a
 * reversal do not: a request can still fail or be released, and the reducer books a reversal only
 * from what remains after refunds (`deriveMoney`), so a reversal never limits what a refund can be
 * (a gross void of the whole capture would otherwise let any read cover any success). Sound for a
 * pass that is complete, whose write the reducer accepts, and whose capture is current. Infinite when
 * the pass carries no capture.
 */
export function refundCapacity(pass: PassCoverage, id: string): number {
	if (pass.capturedMinor === undefined) return Number.POSITIVE_INFINITY;
	let spent = 0;
	for (const [other, amount] of pass.booked ?? []) if (other !== id && amount > 0) spent += amount;
	return pass.capturedMinor - spent;
}

/**
 * The money of one kind a snapshot lists (round 13): succeeded refunds, or reversals, each ID once at
 * its largest amount. For the operator's audit of an unexplained-money hold: no count clears a hold on
 * its own (round 14).
 */
export function countedMoney(
	operations: readonly PaymentMoneyOperation[],
	kind: "refunds" | "voids",
): number {
	const amounts = new Map<string, number>();
	for (const operation of operations) {
		const money =
			kind === "refunds"
				? settledMoney(operation)
				: operation.kind === "voided"
					? operation.amountMinor
					: 0;
		if (money <= 0) continue;
		amounts.set(operation.id, Math.max(amounts.get(operation.id) ?? 0, money));
	}
	let total = 0;
	for (const amount of amounts.values()) total += amount;
	return total;
}

/**
 * Every unexplained-money hold a block carries, per kind, against what the pass's snapshot lists of
 * that kind of money (`countedMoney`; a pass without a snapshot counts nothing). Round 14: a hold is
 * never covered by a count, so every held kind appears, whatever the count; the operator's lift
 * records them in its audit.
 */
export function unexplainedComparison(
	held: UnexplainedMoney | undefined,
	pass: Pick<PassCoverage, "snapshot">,
): { refunds?: UnexplainedShortfall; voids?: UnexplainedShortfall } {
	const compared: { refunds?: UnexplainedShortfall; voids?: UnexplainedShortfall } = {};
	for (const kind of ["refunds", "voids"] as const) {
		const hold = held?.[kind];
		if (!hold) continue;
		compared[kind] = {
			requiredMinor: hold.requiredMinor,
			countedMinor: countedMoney(pass.snapshot?.operations ?? [], kind),
		};
	}
	return compared;
}

/**
 * The read that may cover a required refund in a pass: its own `fetchRefund` whenever the provider
 * can read refunds individually (a list may lag in membership, state or amount, and an identity
 * lookup may answer from that list), otherwise its entry in a complete snapshot.
 */
function coveringRead(pass: PassCoverage, id: string): PaymentMoneyOperation | undefined {
	if (pass.readsRefunds) return pass.details.get(id);
	return pass.snapshot?.operations?.find(
		(operation) => operation.kind === "refunded" && operation.id === id,
	);
}

/**
 * How a pass stands against what a block requires: the IDs it could not read at all (a required
 * refund with no covering read, a required void its complete snapshot does not list), those it read
 * without accounting for the money the block retained (`ResolvedRefund`, `ResolvedVoid`: what was
 * retained against what was read), every unexplained-money hold against what the pass listed
 * (`unexplained`: never covered by a read, round 14), and the required refunds it covered only
 * through the capacity cap (`capped`; covered, kept for the audit).
 */
export interface PassVerdict {
	unread: string[];
	refunds: ResolvedRefund[];
	voids: ResolvedVoid[];
	unexplained: { refunds?: UnexplainedShortfall; voids?: UnexplainedShortfall };
	capped: CappedRefund[];
	/**
	 * Disputed captures (`Discrepancy.captures`, round 20) the pass did not cover: only a complete read
	 * whose sources agree on exactly the proven amount, with the order booking exactly that, covers one
	 * (round 21). An operator's lift leaves them standing; `resolve-capture` decides each.
	 */
	captures?: string[];
}

/**
 * Whether a verdict covers every required refund, void and disputed capture (`capped` refunds are
 * covered). The block's unexplained-money holds are not part of it: only an operator lifts them
 * (round 14).
 */
export function verdictCovers(verdict: PassVerdict): boolean {
	return (
		verdict.unread.length === 0 &&
		verdict.refunds.length === 0 &&
		verdict.voids.length === 0 &&
		(verdict.captures?.length ?? 0) === 0
	);
}

/** Whether a verdict carries an unexplained-money hold (which only an operator lifts). */
export function verdictHoldsUnexplained(verdict: PassVerdict): boolean {
	return verdict.unexplained.refunds !== undefined || verdict.unexplained.voids !== undefined;
}

/** The verdict of a pass on a block (`coversDiscrepancy`, the operator exit's audit). */
export function passVerdict(blocked: Discrepancy, pass: PassCoverage): PassVerdict {
	const verdict: PassVerdict = {
		unread: [],
		refunds: [],
		voids: [],
		unexplained: unexplainedComparison(blocked.unexplained, pass),
		capped: [],
	};
	for (const id of blocked.refundIds ?? []) {
		const read = coveringRead(pass, id);
		if (!read) {
			verdict.unread.push(id);
			continue;
		}
		const retained = blocked.refundEvidence?.[id];
		const resolved: ResolvedRefund = {
			id,
			retained: {
				...(retained?.detail ? { detail: retained.detail } : {}),
				...(retained?.list ? { list: retained.list } : {}),
			},
			read: { state: read.state ?? "succeeded", amountMinor: read.amountMinor },
		};
		const capacity = refundCapacity(pass, id);
		if (readCoversRefund(read, retained, capacity)) {
			// Covered only because the retained success is more than the capture can hold: recorded in
			// an operator's audit as a comparison the cap covered (round 13 I6).
			const success = Math.max(
				...[retained?.detail, retained?.list].map((money) =>
					money?.state === "succeeded" ? money.amountMinor : 0,
				),
			);
			if (success > capacity && read.amountMinor < success)
				verdict.capped.push({ ...resolved, capacityMinor: Math.max(0, capacity) });
			continue;
		}
		verdict.refunds.push(resolved);
	}
	for (const id of blocked.voidIds ?? []) {
		const listed = pass.snapshot?.operations?.find(
			(operation) => operation.kind === "voided" && operation.id === id,
		);
		if (!listed) {
			verdict.unread.push(id);
			continue;
		}
		const retainedMinor = blocked.voidEvidence?.[id] ?? 0;
		if (listed.amountMinor < retainedMinor)
			verdict.voids.push({ id, retainedMinor, readMinor: listed.amountMinor });
	}
	// A disputed capture is covered only when the pass's snapshot reports it corroborated by both of
	// the provider's sources (`corroboratedCaptures`: the adapter read the payment's own record and the
	// order, and they agree on identity, currency and gross amount) at exactly the proven amount, and
	// the write books exactly that (round 21: freeze and decide). Two sources agreeing on a larger
	// amount still need an operator (`resolve-capture`), and so does a capture booked higher before the
	// dispute.
	const corroborated = new Set(pass.snapshot?.corroboratedCaptures ?? []);
	const uncovered = Object.entries(blocked.captures ?? {})
		.filter(([id, range]) => {
			const listed = pass.snapshot?.operations?.find(
				(operation) => operation.kind === "captured" && operation.id === id,
			);
			const observed = pass.observedCaptures?.get(id);
			return !(
				listed !== undefined &&
				corroborated.has(id) &&
				listed.amountMinor === range.provenMinor &&
				(pass.captures?.get(id) ?? listed.amountMinor) === range.provenMinor &&
				(observed === undefined || [...observed].every((amount) => amount === range.provenMinor))
			);
		})
		.map(([id]) => id);
	if (uncovered.length > 0) verdict.captures = uncovered.sort();
	return verdict;
}

/**
 * Whether a pass verified every refund and void a block requires (P8, condition b): each required
 * refund by a read that covers it (`readCoversRefund`, with the refund's capacity), and each void by
 * its entry in a complete snapshot, with at least the amount the rejected observations reported for
 * it (round 11 I6). Unexplained money is never covered by a read (round 14): such a pass drops the
 * block's other requirements and the block stands on its unexplained money until an operator lifts
 * it.
 */
export function coversDiscrepancy(blocked: Discrepancy, pass: PassCoverage): boolean {
	return verdictCovers(passVerdict(blocked, pass));
}

/** What a clearing pass records beside its reads from the block it clears (`retainedRequestFacts`). */
export interface RetainedFacts {
	/** The largest open request retained for each required refund, as an open report. */
	operations: PaymentMoneyOperation[];
	/** Operator decisions the block held for refunds the ledger did not record (round 11 I5). */
	finals: Array<{
		id: string;
		amountMinor: number;
		requestedMinor: number;
		superseded?: number[];
		scope?: string;
	}>;
}

/**
 * What a clearing pass records beside its reads, so the rejected observations count exactly as if
 * they had been accepted (P-E, round 11 B3, I3): for each required refund with a covering read, the
 * largest open request any source retained (the ledger joins it with the read: a smaller success
 * leaves the rest reserved, a failure releases it only when one report suffices), and an operator's
 * final-settlement decision the block held for it. A retained success needs no fact: a read that
 * covers it reported at least as much, or rebutted a list-only report with a sufficient failure.
 */
export function retainedRequestFacts(blocked: Discrepancy, pass: PassCoverage): RetainedFacts {
	const facts: RetainedFacts = { operations: [], finals: [] };
	for (const id of blocked.refundIds ?? []) {
		const read = coveringRead(pass, id);
		const retained = blocked.refundEvidence?.[id];
		if (!read || !retained) continue;
		const open = joinOpen(openPart(retained.detail), openPart(retained.list));
		if (open && open.amountMinor > 0)
			facts.operations.push({
				kind: "refunded",
				id,
				amountMinor: open.amountMinor,
				currency: read.currency,
				state: open.state,
			});
		if (retained.finalSettled !== undefined)
			facts.finals.push({
				id,
				amountMinor: retained.finalSettled,
				requestedMinor: retained.finalSettledRequestedMinor ?? 0,
				...(retained.supersededFinalSettled
					? { superseded: [...retained.supersededFinalSettled] }
					: {}),
				...(retained.finalSettledScope !== undefined ? { scope: retained.finalSettledScope } : {}),
			});
	}
	return facts;
}

/**
 * Raises the block a rejected observation needs on `ledger` (the ledger of `row`, possibly already
 * changed by the write it joins): a new generation, the evidence's IDs and money added to what the
 * standing block requires, its unexplained money raised as a hold, and the incomplete-discovery
 * marker when the observation was incomplete. A typed adapter error's own attachments join it
 * (`typedEvidence`). Pure: the caller writes the ledger.
 *
 * Returns false, with the ledger unchanged, when the rejection carries nothing but capture conflicts
 * and every one of them is consumed (round 22, engine blocker 2 and important 2): read under an older
 * capture revision than the row's, or inside the range an operator's decision already reviewed.
 */
export function raiseDiscrepancy(
	row: OrderRecord,
	ledger: Ledger,
	error: Error,
	evidence: DiscrepancyEvidence,
	now: Date,
	generation: string,
	/** The block's reason, when it says more than the error (round 24: a proof that could not book). */
	reason: string = error.message,
): boolean {
	// A typed adapter error names the refunds and voids in the money it rejected, and the money its
	// observation established: required beside whatever the caller observed, on every path that
	// records the error, with that money joined like a rejected snapshot's (review round 11, B1/B2).
	// Only money in the order's currency is evidence (round 15).
	const typed = typedEvidence(error, row.currency);
	const current = ledger.discrepancy;
	const union = (...lists: Array<readonly string[] | undefined>) => [
		...new Set(lists.flatMap((list) => list ?? [])),
	];
	const refundIds = union(current?.refundIds, evidence.refundIds, typed.refundIds);
	const voidIds = union(current?.voidIds, evidence.voidIds, typed.voidIds);
	const refundEvidence = mergeRefundEvidence(
		mergeRefundEvidence(current?.refundEvidence, evidence.refundEvidence),
		typed.refundEvidence,
	);
	// Reversal amounts, so a later sighting of the ID must explain the money too (round 11 I6).
	const voidEvidence = mergeVoidEvidence(
		current?.voidEvidence,
		evidence.voidEvidence,
		typed.voidEvidence,
	);
	// Captures whose copies disagreed (round 20, engine blocker 1): what every copy proved and the
	// largest claim, joined by capture ID with what the standing block already disputes and with every
	// range the observation's evidence carries (round 21, important 1: every error of a batch). Only
	// ranges in the order's currency are kept: another currency's minor units are not the order's. A
	// range that widens gets a new generation, so an operator's decision on the narrower one is stale.
	// Round 22: every range joins through the capture's one transition (`transitionCapture`), which
	// moves the capture's revision; a conflict read under an older plan revision is dropped (engine
	// blocker 2 and important 2: the next read replans), and one inside the range an operator's
	// decision reviewed reopens nothing.
	const captures: Record<string, DisputedCapture> = { ...current?.captures };
	const provider = { id: row.provider };
	const conflicts = [
		...discrepancyObservation(error).captures,
		...(evidence.captures ?? []),
	].filter((conflict) => conflict.currency === row.currency);
	const fresh = conflicts.filter((conflict) => {
		const key = ledgerKey(provider, { kind: "captured", id: conflict.id });
		return (
			!evidence.capturePlan ||
			(evidence.capturePlan.get(conflict.id) ?? 0) === captureRevision(ledger.entries[key])
		);
	});
	const carriesMore =
		[typed, evidence].some(
			(side) =>
				(side.refundIds?.length ?? 0) > 0 ||
				(side.voidIds?.length ?? 0) > 0 ||
				Object.keys(side.refundEvidence ?? {}).length > 0 ||
				Object.keys(side.voidEvidence ?? {}).length > 0 ||
				side.unexplained !== undefined,
		) || evidence.incompleteRead !== undefined;
	const values = (conflict: (typeof conflicts)[number]) =>
		conflict.observations.map((observation) => observation.capturedMinor);
	const material = fresh.filter((conflict) => {
		const key = ledgerKey(provider, { kind: "captured", id: conflict.id });
		const entry = ledger.entries[key];
		const decided = entry?.kind === "captured" ? entry.decision : undefined;
		// A decision covers what it reviewed, or for a rejection lineage exactly the values it rejected
		// and the current booking (round 26, engine blocker 1; round 27, engine blockers 3 and 4: every
		// copy is compared, and a legacy rejection is recognized by its audited ancestry).
		return (
			captures[conflict.id] !== undefined ||
			!decided ||
			!decisionCoversConflict(
				decided,
				rejectionLineage(decided, ledger.captureDecisions, conflict.id),
				values(conflict),
			)
		);
	});
	if (conflicts.length > 0 && material.length === 0 && !carriesMore) return false;
	for (const conflict of material) {
		const { provenMinor, claimedMinor } = captureConflictRange(conflict);
		transitionCapture(
			{ entries: ledger.entries, captures, decisions: ledger.captureDecisions },
			ledgerKey(provider, { kind: "captured", id: conflict.id }),
			conflict.id,
			{ kind: "conflict", provenMinor, claimedMinor, generation, observed: values(conflict) },
			{ now, mint: randomUUID },
		);
	}
	ledger.discrepancy = {
		reason,
		observedAt: now.toISOString(),
		generation,
		...(refundIds.length > 0 ? { refundIds } : {}),
		...(voidIds.length > 0 ? { voidIds } : {}),
		...(Object.keys(refundEvidence).length > 0 ? { refundEvidence } : {}),
		...(Object.keys(voidEvidence).length > 0 ? { voidEvidence } : {}),
		...(current?.unexplained ? { unexplained: current.unexplained } : {}),
		// A standing unshown-refund hold (F11-1) survives a new raise, like unexplained money.
		...(current?.unshown ? { unshown: current.unshown } : {}),
		...(Object.keys(captures).length > 0 ? { captures } : {}),
	};
	// Money the rejected reads reported beyond what they listed (round 13): the requirement is
	// what the ledger would book with their listed operations, plus the unexplained part.
	for (const report of [evidence.unexplained, typed.unexplained])
		if (report)
			raiseUnexplained(
				ledger,
				projectedBooking(row, ledger, report),
				report,
				now,
				generation,
				row.amountMinor,
			);
	// The rejection is the block's reason; the unexplained amounts are on the hold itself.
	ledger.discrepancy.reason = reason;
	// An incomplete observation keeps discovery open in this same write (round 13 B2).
	if (evidence.incompleteRead)
		ledger.incompleteRead = raiseIncompleteRead(
			ledger.incompleteRead,
			evidence.incompleteRead,
			now,
		);
	return true;
}

/**
 * The ledger of `row` with the block a rejected observation raises (round 15), and whether it was
 * raised. Pure: only the one guarded commit applies it (`commitEvidence`, round 24). `raised` is
 * false, with the ledger unchanged, when every capture conflict the rejection carries is consumed
 * (`raiseDiscrepancy`, round 24 w3): the write then changes nothing for it.
 */
export function blockPatch(
	row: OrderRecord,
	error: Error,
	evidence: DiscrepancyEvidence,
	generation: string,
	reason?: string,
): { appliedOperations: string | null; raised: boolean; now: Date } {
	const ledger = readLedger(row.appliedOperations);
	const now = new Date();
	const raised = raiseDiscrepancy(row, ledger, error, evidence, now, generation, reason);
	return { appliedOperations: writeLedger(ledger), raised, now };
}

/**
 * `patch`, a write on `row`, with the block a rejected observation raises folded into it (round 15).
 * Pure (`blockPatch`); kept for the model tests, which reduce rows without a database.
 */
export function withDiscrepancy(
	row: OrderRecord,
	patch: Record<string, unknown> | undefined,
	error: Error,
	evidence: DiscrepancyEvidence,
): Record<string, unknown> {
	const merged = { ...row, ...patch } as OrderRecord;
	const { appliedOperations, now } = blockPatch(merged, error, evidence, randomUUID());
	return { updatedAt: now, ...patch, appliedOperations };
}

/**
 * The refunded and voided money the ledger would book with an observation's listed operations
 * recorded (round 13): the base of an unexplained-money requirement for a read whose own write was
 * rejected. The ledger joins reports, so an operation it already knows counts once, at its largest
 * amount; an operation it cannot record is left out.
 */
function projectedBooking(
	row: OrderRecord,
	ledger: Ledger,
	report: ObservedUnexplained,
): { refunded: number; voided: number } {
	const projected = cloneLedger(ledger);
	const provider = { id: row.provider };
	for (const operation of report.listed) {
		if (!Number.isSafeInteger(operation.amountMinor) || operation.amountMinor < 0) continue;
		if (operation.kind === "captured")
			recordFact(projected, ledgerKey(provider, operation), {
				kind: "captured",
				id: operation.id,
				amountMinor: operation.amountMinor,
			});
		else if (operation.kind === "voided")
			recordFact(projected, ledgerKey(provider, operation), {
				kind: "voided",
				id: operation.id,
				amountMinor: operation.amountMinor,
			});
		else if (operation.kind === "refunded" && operation.amountMinor > 0)
			recordFact(projected, ledgerKey(provider, operation), {
				kind: "refund",
				id: operation.id,
				amountMinor: operation.amountMinor,
				state: operation.state ?? "succeeded",
			});
	}
	return bookedForRequirement(
		projected,
		deriveMoney(row, projected, readCommands(row.moneyCommands)),
	);
}
