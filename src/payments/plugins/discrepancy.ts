// The discrepancy block (money rule P8). A pass clears it only when it planned from a row carrying the
// block's generation, verified every required ID against the retained money, and its guarded write
// still finds that generation. No read clears unexplained money: only the operator lift does.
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
	type UnexplainedMoney,
	type UnexplainedShortfall,
	writeLedger,
} from "./ledger";
import { transitionCapture } from "./money-state";
import { type IncompleteReport, type OrderRecord, raiseIncompleteRead } from "./order";
import { type ObservedUnexplained, observedUnexplained } from "./snapshot";

export function standingDiscrepancy(order: {
	appliedOperations?: string | null;
}): Discrepancy | undefined {
	return readLedger(order.appliedOperations).discrepancy;
}

export interface DiscrepancyRefusal {
	reason?: string | undefined;
	commandId?: string | undefined;
	note?: string | undefined;
}

// Every 409 `PROVIDER_DISCREPANCY` is built here, from the freshest row the caller holds. A source test
// keeps every construction of the code in this function.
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

export function isDiscrepancyBlock(error: unknown): error is APIError {
	return (
		error instanceof APIError &&
		typeof error.body === "object" &&
		error.body !== null &&
		Reflect.get(error.body, "code") === "PROVIDER_DISCREPANCY"
	);
}

export interface DisputedRefundRef {
	refundId: string;
	generation: string;
}

export interface OrderBlock {
	reason: string;
	disputedRefunds?: readonly DisputedRefundRef[] | undefined;
}

export function disputedRefundsOf(ledger: Ledger): DisputedRefundRef[] {
	return Object.values(ledger.entries)
		.flatMap((entry): DisputedRefundRef[] =>
			entry.kind === "refunded" && entry.money?.disputed
				? [{ refundId: entry.id, generation: entry.money.generation }]
				: [],
		)
		.sort((a, b) => (a.refundId < b.refundId ? -1 : a.refundId > b.refundId ? 1 : 0));
}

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

export function assertConsistent(order: { appliedOperations?: string | null }): void {
	if (orderBlock(order)) throw providerDiscrepancy(order);
}

export interface DiscrepancyEvidence {
	refundIds?: readonly string[] | undefined;
	voidIds?: readonly string[] | undefined;
	refundEvidence?: Readonly<Record<string, RetainedRefundEvidence>> | undefined;
	voidEvidence?: Readonly<Record<string, number>> | undefined;
	// Money a rejected read reported stays held although the write that would have recorded it failed.
	unexplained?: ObservedUnexplained | undefined;
	// Withdraws an earlier confirmation, so a later complete read cannot end discovery before it is confirmed.
	incompleteRead?: IncompleteReport | undefined;
	captures?: readonly CaptureConflict[] | undefined;
	// A conflict for a capture whose revision moved on since is dropped and the next read replans.
	// Absent: every conflict joins.
	capturePlan?: ReadonlyMap<string, number> | undefined;
}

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

export interface ObservedRefund {
	operation: PaymentMoneyOperation;
	source: RefundSource;
}

export type RefundSource = "detail" | "list";

type OpenMoney = NonNullable<RetainedRefundMoney["open"]>;

function openPart(money: RetainedRefundMoney | undefined): OpenMoney | undefined {
	if (!money) return undefined;
	return money.state === "succeeded"
		? money.open
		: { state: money.state, amountMinor: money.amountMinor };
}

function joinOpen(a: OpenMoney | undefined, b: OpenMoney | undefined): OpenMoney | undefined {
	if (!a) return b;
	if (!b) return a;
	return {
		state: a.state === "unknown" || b.state === "unknown" ? "unknown" : "pending",
		amountMinor: Math.max(a.amountMinor, b.amountMinor),
	};
}

// The largest success and the largest open request are kept independently, so neither ever drops a request.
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

// An operator's block-held final decision is not evidence: the first side's stands.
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
							// So an exact retry is recognized.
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

// The ledger's own decision wins. The block's applies when the ledger has none.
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

export function mergeVoidEvidence(
	...sides: Array<Readonly<Record<string, number>> | undefined>
): Record<string, number> {
	const merged: Record<string, number> = {};
	for (const side of sides)
		for (const [id, amount] of Object.entries(side ?? {}))
			if (amount > 0) merged[id] = Math.max(merged[id] ?? 0, amount);
	return merged;
}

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

// Two reads may report the same unexplained money: the requirement only rises, never adds them up.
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

function liveMoney(operation: PaymentMoneyOperation): RetainedRefundMoney | undefined {
	const state = operation.state ?? "succeeded";
	if (state === "failed" || operation.amountMinor <= 0) return undefined;
	return { state, amountMinor: operation.amountMinor };
}

// A failure is left out: forgetting one keeps money reserved, never releases it.
export function observationEvidence(
	remote: Pick<PaymentOrderState, "operations"> | undefined,
	reads: readonly ObservedRefund[] = [],
	typedRefundIds: readonly string[] = [],
	// An operation in another currency adds no amount, but its ID is still required.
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

export function typedEvidence(error: unknown, currency?: string): DiscrepancyEvidence {
	const typed = discrepancyObservation(error);
	const observed = observationEvidence(undefined, typed.evidence, typed.refundIds, currency);
	const refundedMinor = typed.unexplained.refundMinor ?? 0;
	const voidedMinor = typed.unexplained.voidMinor ?? 0;
	return {
		...observed,
		voidIds: [...new Set([...(observed.voidIds ?? []), ...typed.voidIds])],
		...(typed.captures.length > 0 ? { captures: typed.captures } : {}),
		// The operations it did establish count as listed, so they are booked in the requirement, not
		// mistaken for it.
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

export interface PassCoverage {
	// An identity lookup (`findRefund`) is not one: it may answer from a collection.
	details: ReadonlyMap<string, PaymentMoneyOperation>;
	snapshot?: Pick<PaymentOrderState, "operations" | "corroboratedCaptures"> | undefined;
	readsRefunds: boolean;
	capturedMinor?: number | undefined;
	booked?: ReadonlyMap<string, number> | undefined;
	captures?: ReadonlyMap<string, number> | undefined;
	// A capped booking never hides a disagreement: every observation must show the proven amount.
	observedCaptures?: ReadonlyMap<string, ReadonlySet<number>> | undefined;
}

// Money never regresses. A retained success is accounted for only by a success at least as large
// (capped at `capacity`); retained open money by live money at least as large, a smaller success or a
// failure. A failure accounts for a retained success only for a list entry, and only when it settles
// the request on its own (0 or the whole request).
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

// A readable `unknown` or `pending` of 0 says nothing about the refund.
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

function settledMoney(operation: PaymentMoneyOperation): number {
	return operation.kind === "refunded" && (operation.state ?? "succeeded") === "succeeded"
		? operation.amountMinor
		: 0;
}

// The capture the write books, less every other refund's settled money as the write books it. Only
// booked spending counts: the reducer books a reversal only from what remains after refunds. A retained
// success above this is an amount no consistent read can repeat, so coverage asks for the capacity
// instead. Infinite when the pass carries no capture.
export function refundCapacity(pass: PassCoverage, id: string): number {
	if (pass.capturedMinor === undefined) return Number.POSITIVE_INFINITY;
	let spent = 0;
	for (const [other, amount] of pass.booked ?? []) if (other !== id && amount > 0) spent += amount;
	return pass.capturedMinor - spent;
}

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

// A list may lag in membership, state or amount, so the refund's own read covers it whenever the
// provider can read refunds individually.
function coveringRead(pass: PassCoverage, id: string): PaymentMoneyOperation | undefined {
	if (pass.readsRefunds) return pass.details.get(id);
	return pass.snapshot?.operations?.find(
		(operation) => operation.kind === "refunded" && operation.id === id,
	);
}

export interface PassVerdict {
	unread: string[];
	refunds: ResolvedRefund[];
	voids: ResolvedVoid[];
	unexplained: { refunds?: UnexplainedShortfall; voids?: UnexplainedShortfall };
	capped: CappedRefund[];
	captures?: string[];
}

// Unexplained-money holds are not part of it: only an operator lifts them.
export function verdictCovers(verdict: PassVerdict): boolean {
	return (
		verdict.unread.length === 0 &&
		verdict.refunds.length === 0 &&
		verdict.voids.length === 0 &&
		(verdict.captures?.length ?? 0) === 0
	);
}

export function verdictHoldsUnexplained(verdict: PassVerdict): boolean {
	return verdict.unexplained.refunds !== undefined || verdict.unexplained.voids !== undefined;
}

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
	// A disputed capture is covered only when both provider sources corroborate it at exactly the proven
	// amount and the write books exactly that. Two sources agreeing on more still need an operator.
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

export interface RetainedFacts {
	operations: PaymentMoneyOperation[];
	finals: Array<{
		id: string;
		amountMinor: number;
		requestedMinor: number;
		superseded?: number[];
		scope?: string;
	}>;
}

// The largest open request retained for each covered refund is recorded beside its read, so the
// rejected observations count as if accepted. A retained success needs no fact.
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

// Returns false, with the ledger unchanged, when the rejection carries only capture conflicts and
// every one of them is consumed.
export function raiseDiscrepancy(
	row: OrderRecord,
	ledger: Ledger,
	error: Error,
	evidence: DiscrepancyEvidence,
	now: Date,
	generation: string,
	reason: string = error.message,
): boolean {
	// Only money in the order's currency is evidence.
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
	// Reversal amounts, so a later sighting of the ID must explain the money too.
	const voidEvidence = mergeVoidEvidence(
		current?.voidEvidence,
		evidence.voidEvidence,
		typed.voidEvidence,
	);
	// Only ranges in the order's currency are kept. A range that widens gets a new generation, so a
	// decision on the narrower one is stale.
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
		// A decision covers what it reviewed. A rejection lineage covers exactly the values it rejected and
		// the current booking.
		return (
			captures[conflict.id] !== undefined ||
			!decided ||
			!decisionCoversConflict(decided, decided.rejectedMinor, values(conflict))
		);
	});
	if (conflicts.length > 0 && material.length === 0 && !carriesMore) return false;
	for (const conflict of material) {
		const { provenMinor, claimedMinor } = captureConflictRange(conflict);
		transitionCapture(
			{ entries: ledger.entries, captures },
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
		// A standing unshown-refund hold survives a new raise, like unexplained money.
		...(current?.unshown ? { unshown: current.unshown } : {}),
		...(Object.keys(captures).length > 0 ? { captures } : {}),
	};
	// The requirement is what the ledger would book with the reads' listed operations, plus the
	// unexplained part.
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
	ledger.discrepancy.reason = reason;
	if (evidence.incompleteRead)
		ledger.incompleteRead = raiseIncompleteRead(
			ledger.incompleteRead,
			evidence.incompleteRead,
			now,
		);
	return true;
}

// Only the guarded commit (`commitEvidence`) applies it.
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

// The ledger joins reports, so an operation it already knows counts once, at its largest amount.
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
