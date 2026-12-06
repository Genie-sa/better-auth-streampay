import { randomUUID } from "node:crypto";
import { APIError } from "better-auth/api";
import {
	type CaptureConflict,
	captureConflictRange,
	discrepancyObservation,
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

interface DiscrepancyRefusal {
	reason?: string | undefined;
	commandId?: string | undefined;
	note?: string | undefined;
}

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

interface DisputedRefundRef {
	refundId: string;
	generation: string;
}

interface OrderBlock {
	reason: string;
	disputedRefunds?: readonly DisputedRefundRef[] | undefined;
}

export function orderBlock(order: { appliedOperations?: string | null }): OrderBlock | undefined {
	const ledger = readLedger(order.appliedOperations);
	const disputed = Object.values(ledger.entries)
		.flatMap((entry): DisputedRefundRef[] =>
			entry.kind === "refunded" && entry.money?.disputed
				? [{ refundId: entry.id, generation: entry.money.generation }]
				: [],
		)
		.sort((a, b) => (a.refundId < b.refundId ? -1 : a.refundId > b.refundId ? 1 : 0));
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
	unexplained?: ObservedUnexplained | undefined;
	incompleteRead?: IncompleteReport | undefined;
	captures?: readonly CaptureConflict[] | undefined;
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

interface ObservedRefund {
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

function mergeRefundEvidence(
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
						...(decided.supersededFinalSettled
							? { supersededFinalSettled: [...decided.supersededFinalSettled] }
							: {}),
						...(decided.finalSettledScope !== undefined
							? { finalSettledScope: decided.finalSettledScope }
							: {}),
					}
				: {}),
		};
	}
	return merged;
}

function retainedRefundEntry(id: string, retained: RetainedRefundEvidence): RefundEntry {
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

function mergeVoidEvidence(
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
	return {
		refundedMinor: Math.max(0, ...present.map((report) => report.refundedMinor)) || 0,
		voidedMinor: Math.max(0, ...present.map((report) => report.voidedMinor)) || 0,
		reason: [...new Set(present.map((report) => report.reason))].join("; "),
		listed: present.flatMap((report) => report.listed),
	};
}

export function observationEvidence(
	remote: Pick<PaymentOrderState, "operations"> | undefined,
	reads: readonly ObservedRefund[] = [],
	typedRefundIds: readonly string[] = [],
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
		const { id, kind, amountMinor } = operation;
		if (currency !== undefined && operation.currency !== currency) {
			if (kind === "voided") voidIds.add(id);
			if (kind === "refunded") refundIds.add(id);
			continue;
		}
		if (kind === "voided") {
			voidIds.add(id);
			if (amountMinor > 0) voidEvidence[id] = Math.max(voidEvidence[id] ?? 0, amountMinor);
		}
		const state = operation.state ?? "succeeded";
		if (kind !== "refunded" || state === "failed" || amountMinor <= 0) continue;
		refundIds.add(id);
		refundEvidence = mergeRefundEvidence(refundEvidence, {
			[id]: { [source]: { state, amountMinor } },
		});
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
	details: ReadonlyMap<string, PaymentMoneyOperation>;
	snapshot?: Pick<PaymentOrderState, "operations" | "corroboratedCaptures"> | undefined;
	readsRefunds: boolean;
	capturedMinor?: number | undefined;
	booked?: ReadonlyMap<string, number> | undefined;
	captures?: ReadonlyMap<string, number> | undefined;
	observedCaptures?: ReadonlyMap<string, ReadonlySet<number>> | undefined;
}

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
		const counts =
			kind === "refunds"
				? operation.kind === "refunded" && (operation.state ?? "succeeded") === "succeeded"
				: operation.kind === "voided";
		if (!counts || operation.amountMinor <= 0) continue;
		amounts.set(operation.id, Math.max(amounts.get(operation.id) ?? 0, operation.amountMinor));
	}
	let total = 0;
	for (const amount of amounts.values()) total += amount;
	return total;
}

function unexplainedComparison(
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

// A list may lag in membership, state or amount: the refund's own read covers it when the provider has one.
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
	// Covered only when both sources corroborate exactly the proven amount and the write books exactly that.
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

interface RetainedFacts {
	operations: PaymentMoneyOperation[];
	finals: Array<{
		id: string;
		amountMinor: number;
		requestedMinor: number;
		superseded?: number[];
		scope?: string;
	}>;
}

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

export function blockPatch(
	row: OrderRecord,
	error: Error,
	evidence: DiscrepancyEvidence,
	generation: string,
	reason: string = error.message,
): { appliedOperations: string | null; raised: boolean; now: Date } {
	const ledger = readLedger(row.appliedOperations);
	const now = new Date();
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
	const voidEvidence = mergeVoidEvidence(
		current?.voidEvidence,
		evidence.voidEvidence,
		typed.voidEvidence,
	);
	const captures: Record<string, DisputedCapture> = { ...current?.captures };
	const captureKey = (id: string) => ledgerKey({ id: row.provider }, { kind: "captured", id });
	const conflicts = [...(typed.captures ?? []), ...(evidence.captures ?? [])].filter(
		(conflict) => conflict.currency === row.currency,
	);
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
	const material = conflicts.filter((conflict) => {
		const entry = ledger.entries[captureKey(conflict.id)];
		const planned = evidence.capturePlan?.get(conflict.id) ?? 0;
		if (evidence.capturePlan && planned !== captureRevision(entry)) return false;
		const decided = entry?.kind === "captured" ? entry.decision : undefined;
		return (
			captures[conflict.id] !== undefined ||
			!decided ||
			!decisionCoversConflict(decided, values(conflict))
		);
	});
	if (conflicts.length > 0 && material.length === 0 && !carriesMore)
		return { appliedOperations: writeLedger(ledger), raised: false, now };
	for (const conflict of material) {
		const { provenMinor, claimedMinor } = captureConflictRange(conflict);
		transitionCapture(
			{ entries: ledger.entries, captures },
			captureKey(conflict.id),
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
		...(current?.unshown ? { unshown: current.unshown } : {}),
		...(Object.keys(captures).length > 0 ? { captures } : {}),
	};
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
	return { appliedOperations: writeLedger(ledger), raised: true, now };
}

function projectedBooking(
	row: OrderRecord,
	ledger: Ledger,
	report: ObservedUnexplained,
): { refunded: number; voided: number } {
	const projected = cloneLedger(ledger);
	const provider = { id: row.provider };
	for (const operation of report.listed) {
		const { kind, id, amountMinor } = operation;
		if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) continue;
		if (kind === "captured" || kind === "voided")
			recordFact(projected, ledgerKey(provider, operation), { kind, id, amountMinor });
		else if (kind === "refunded" && amountMinor > 0)
			recordFact(projected, ledgerKey(provider, operation), {
				kind: "refund",
				id,
				amountMinor,
				state: operation.state ?? "succeeded",
			});
	}
	return bookedForRequirement(
		projected,
		deriveMoney(row, projected, readCommands(row.moneyCommands)),
	);
}
