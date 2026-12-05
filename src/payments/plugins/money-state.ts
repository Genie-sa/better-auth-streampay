// The one transition of every refund's and capture's money state. The first contradiction freezes the
// money as a dispute that only an operator decision on the current generation resolves.
import { randomUUID } from "node:crypto";
import type { PaymentRefundState } from "../core/types";
import {
	type CaptureEntry,
	captureGeneration,
	type DisputedCapture,
	decisionCoversConflict,
	decisionCoversReport,
	distinctMinor,
	ensureRefundMoney,
	type FailureReport,
	type Ledger,
	liveClaim,
	liveIdentityOf,
	observedOf,
	type PlannedRefund,
	pruneRefundMoney,
	type RefundEntry,
	type RefundMoney,
	recordFact,
	refundView,
	sameRequest,
	settledMinor,
} from "./ledger";

export interface RefundCopies {
	states: ReadonlySet<PaymentRefundState>;
	succeeded: ReadonlySet<number>;
}

export type RefundOperatorDecision =
	| {
			basis: "dispute" | "omitted";
			settledMinor: number;
			coveredMinor: number;
	  }
	| {
			// The provider treats a partial success as final. The evidence releases the rest.
			basis: "partial";
			settledMinor: number;
			coveredMinor: number;
			superseded?: readonly number[];
			// Recorded as the decision's generation, so an exact retry is recognized.
			scope?: string | undefined;
	  };

export interface RefundTransitionInput {
	before?: RefundEntry | undefined;
	copies?: RefundCopies | undefined;
	raise?: number | undefined;
	evidenced?: boolean;
	omittedBy?: PlannedRefund | undefined;
	acknowledge?: { resolution: string; reviewedMinor?: number | undefined } | undefined;
	heldPartial?: {
		settledMinor: number;
		coveredMinor: number;
		superseded?: readonly number[];
		scope?: string;
	};
	decision?: RefundOperatorDecision | undefined;
	now: Date;
	mint: () => string;
}

export interface RefundTransitionResult {
	changed: boolean;
	disputed: boolean;
	unacknowledgedMinor?: number;
}

// With nothing settled, a failure of 0 (the whole-failure sentinel) or exactly the claim is consistent.
// Beside a settlement, a failure of 0 or exactly the unsettled rest is. Any other failure contradicts.
function failureConsistent(
	report: FailureReport,
	settled: number,
	claim: number,
	identity: ReturnType<typeof liveIdentityOf>,
): boolean {
	if (!sameRequest(report, identity)) return false;
	if (settled <= 0) return report.amountMinor === 0 || report.amountMinor === claim;
	const rest = claim - settled;
	return report.amountMinor === 0 || (rest > 0 && report.amountMinor === rest);
}

function failureKey(report: FailureReport): string {
	return JSON.stringify([report.amountMinor, report.requestKey ?? null, report.reference ?? null]);
}

// Judged only on what changed in this write, so evidence an operator reviewed never contradicts again.
export function contradictsEvidence(
	entry: RefundEntry,
	before: RefundEntry | undefined,
	copies: RefundCopies | undefined,
): boolean {
	const money = entry.money;
	const succeeded = entry.succeeded?.amountMinor ?? 0;
	const open = entry.open?.amountMinor ?? 0;
	const grewSuccess = succeeded > (before?.succeeded?.amountMinor ?? 0);
	const grewOpen = open > (before?.open?.amountMinor ?? 0);
	const known = new Set((before?.failed ?? []).map(failureKey));
	const failures = entry.failed ?? [];
	const fresh = failures.filter((report) => !known.has(failureKey(report)));
	const inWrite = copies?.states.has("succeeded") === true && copies.states.has("failed");
	if (!grewSuccess && !grewOpen && fresh.length === 0 && !inWrite) return false;
	const identity = liveIdentityOf(entry);
	const floor = money?.floorMinor ?? 0;
	const resolved = money?.resolvedMinor;
	if (resolved !== undefined) {
		const covered = Math.max(resolved, floor);
		if (grewSuccess && succeeded > floor) return true;
		if (grewOpen && open > covered) return true;
		// The decision consumed the evidence it reviewed: only a failure report not recorded before is judged.
		return fresh.some((report) => !failureConsistent(report, floor, covered, identity));
	}
	const settled = Math.max(succeeded, floor);
	const claim = Math.max(succeeded, open, floor);
	// A refund only failure reports describe asked for what they say.
	if (claim === 0) return false;
	const checked = grewSuccess || grewOpen || inWrite ? failures : fresh;
	return checked.some((report) => !failureConsistent(report, settled, claim, identity));
}

// The floor stays what the row booked settled before this write. An earlier operator decision stays
// decided: only money claimed above it is reserved.
function raiseDispute(
	entry: RefundEntry,
	before: RefundEntry | undefined,
	amountMinor: number,
	mint: () => string,
): void {
	const live = liveClaim(entry);
	const state = entry.money;
	if (!state) {
		const floorMinor = before ? settledMinor(refundView(before)) : 0;
		entry.money = {
			floorMinor,
			claimMinor: Math.max(floorMinor, amountMinor, live),
			generation: mint(),
			disputed: true,
		};
		return;
	}
	state.disputed = true;
	state.claimMinor = Math.max(state.claimMinor, state.floorMinor, amountMinor, live);
	delete state.omitted;
	state.generation = mint();
}

function advance(state: RefundMoney, entry: RefundEntry, mint: () => string): boolean {
	const succeeded = entry.succeeded?.amountMinor ?? 0;
	let changed = false;
	if (state.resolvedMinor === undefined && succeeded > state.floorMinor) {
		state.floorMinor = succeeded;
		changed = true;
	}
	const claim = Math.max(liveClaim(entry), state.floorMinor);
	if (claim > state.claimMinor) {
		state.claimMinor = claim;
		changed = true;
	}
	if (changed) state.generation = mint();
	return changed;
}

// The provider may keep showing copies the operator reviewed. Those never dispute the refund again.
function markedAgain(entry: RefundEntry, raise: number | undefined): boolean {
	if (raise === undefined) return false;
	const state = entry.money;
	if (state?.resolvedMinor === undefined) return true;
	const covered = Math.max(state.claimMinor, state.resolvedMinor, state.floorMinor);
	return Math.max(raise, liveClaim(entry)) > covered;
}

// In order: an operator decision, then evidence, then omission, then a held `partial` decision, then
// an operator's lift.
export function transitionRefund(
	entry: RefundEntry,
	input: RefundTransitionInput,
): RefundTransitionResult {
	const { mint, now } = input;
	const result: RefundTransitionResult = { changed: false, disputed: false };
	const decision = input.decision;
	if (decision) {
		const money = ensureRefundMoney(entry, mint);
		const decidedOn = money.generation;
		if (decision.basis === "partial") {
			money.decision = {
				settledMinor: decision.settledMinor,
				coveredMinor: decision.coveredMinor,
				basis: "partial",
				generation: decision.scope ?? decidedOn,
				...(decision.superseded && decision.superseded.length > 0
					? { superseded: [...decision.superseded] }
					: {}),
			};
		} else {
			money.decision = {
				settledMinor: decision.settledMinor,
				coveredMinor: decision.coveredMinor,
				basis: decision.basis,
				generation: decidedOn,
			};
			money.floorMinor = Math.max(money.floorMinor, decision.settledMinor);
			money.resolvedMinor = Math.max(money.resolvedMinor ?? 0, decision.coveredMinor);
			money.claimMinor = Math.max(money.claimMinor, money.floorMinor, money.resolvedMinor);
			delete money.disputed;
			delete money.omitted;
			money.generation = mint();
		}
		result.changed = true;
	}
	const before = input.before;
	if (entry.money?.disputed) {
		// Frozen: a read may only raise the claim.
		const claim = Math.max(liveClaim(entry), input.raise ?? 0);
		if (claim > entry.money.claimMinor) {
			entry.money.claimMinor = claim;
			entry.money.generation = mint();
			result.changed = true;
			result.disputed = true;
		}
	} else if (
		!decision &&
		(markedAgain(entry, input.raise) || contradictsEvidence(entry, before, input.copies))
	) {
		raiseDispute(entry, before, input.raise ?? 0, mint);
		result.changed = true;
		result.disputed = true;
	} else if (entry.money && !decision) {
		if (advance(entry.money, entry, mint)) result.changed = true;
	}
	if (input.evidenced && entry.money?.omitted) {
		delete entry.money.omitted;
		result.changed = true;
	}
	const planned = input.omittedBy;
	if (planned && !input.evidenced && !entry.money?.disputed && !entry.money?.omitted) {
		const view = refundView(entry);
		if (
			(view.state === "pending" || view.state === "unknown") &&
			planned.state === view.state &&
			planned.claimMinor === view.requestedMinor &&
			planned.generation === entry.money?.generation
		) {
			const state = ensureRefundMoney(entry, mint);
			state.omitted = {
				observedAt: now.toISOString(),
				claimMinor: view.requestedMinor,
				generation: state.generation,
			};
			result.changed = true;
		}
	}
	const held = input.heldPartial;
	if (held && !entry.money?.decision) {
		const state = ensureRefundMoney(entry, mint);
		state.decision = {
			settledMinor: held.settledMinor,
			coveredMinor: held.coveredMinor,
			basis: "partial",
			generation: held.scope ?? state.generation,
			...(held.superseded && held.superseded.length > 0
				? { superseded: [...held.superseded] }
				: {}),
		};
		result.changed = true;
	}
	const acknowledge = input.acknowledge;
	if (acknowledge) {
		const settled = settledMinor(refundView(entry));
		const reviewed = acknowledge.reviewedMinor;
		const amountMinor = reviewed === undefined ? settled : Math.min(settled, reviewed);
		ensureRefundMoney(entry, mint).acknowledged = {
			resolution: acknowledge.resolution,
			amountMinor,
		};
		if (settled > amountMinor) result.unacknowledgedMinor = settled - amountMinor;
		result.changed = true;
	}
	pruneRefundMoney(entry);
	return result;
}

export type CaptureEvent =
	| { kind: "report"; amountMinor: number }
	| {
			kind: "conflict";
			provenMinor: number;
			claimedMinor: number;
			generation: string;
			observed?: readonly number[];
	  }
	| { kind: "confirm" }
	| { kind: "lower"; amountMinor: number }
	| {
			kind: "reopen";
			provenMinor: number;
			claimedMinor: number;
			observed?: readonly number[];
	  }
	| {
			kind: "decide";
			amountMinor: number;
			rejected?: readonly number[];
	  }
	| {
			kind: "amend";
			amountMinor: number;
			rejected?: readonly number[];
	  };

export interface CaptureState {
	entries: Ledger["entries"];
	captures: Record<string, DisputedCapture>;
}

export interface CaptureTransitionResult {
	changed: boolean;
	reopened?: { provenMinor: number; claimedMinor: number; observedMinor: number[] };
	previousBookedMinor?: number;
	ignored?: true;
}

// Every change to the range, decision or confirmation moves the capture's revision, so a read planned
// before it cannot book or dispute on stale evidence. While disputed, nothing books more than the
// larger of the proven amount and the existing booking.
export function transitionCapture(
	state: CaptureState,
	key: string,
	id: string,
	event: CaptureEvent,
	context: { now: Date; mint: () => string },
): CaptureTransitionResult {
	const current = state.entries[key];
	const existing: CaptureEntry | undefined = current?.kind === "captured" ? current : undefined;
	const entry = (): CaptureEntry => {
		const found = state.entries[key];
		if (found?.kind === "captured") return found;
		const created: CaptureEntry = { kind: "captured", id, amountMinor: 0 };
		state.entries[key] = created;
		return created;
	};
	const bump = (): number => {
		const target = entry();
		target.revision = (target.revision ?? 0) + 1;
		return target.revision;
	};
	const held = state.captures[id];
	switch (event.kind) {
		case "report": {
			const booked = existing?.amountMinor ?? 0;
			if (held) {
				// A new value, a wider claim or a changed booking mints a new generation, so a decision prepared on
				// earlier evidence is stale.
				const observed = observedOf(held);
				const fresh = !observed.includes(event.amountMinor);
				const widened = event.amountMinor > held.claimedMinor;
				if (widened) held.claimedMinor = event.amountMinor;
				if (fresh) held.observedMinor = distinctMinor([...observed, event.amountMinor]);
				const capped = Math.min(event.amountMinor, Math.max(held.provenMinor, booked));
				const books = capped > booked;
				if (books)
					recordFact({ entries: state.entries } as Ledger, key, {
						kind: "captured",
						id,
						amountMinor: capped,
					});
				if (!fresh && !widened && !books) return { changed: false };
				held.generation = context.mint();
				bump();
				return { changed: true };
			}
			const decided = existing?.decision;
			if (decided) {
				// A rejection lineage covers exactly the values it rejected and the current booking, never a historical high.
				if (decisionCoversReport(decided, decided.rejectedMinor, event.amountMinor))
					return { changed: false };
				return {
					changed: false,
					reopened: {
						provenMinor: Math.min(decided.amountMinor, event.amountMinor),
						claimedMinor: Math.max(decided.amountMinor, event.amountMinor),
						observedMinor: [event.amountMinor],
					},
				};
			}
			if (event.amountMinor <= booked) return { changed: false };
			recordFact({ entries: state.entries } as Ledger, key, {
				kind: "captured",
				id,
				amountMinor: event.amountMinor,
			});
			return { changed: true };
		}
		case "conflict": {
			const decided = existing?.decision;
			const values = event.observed ?? [event.provenMinor, event.claimedMinor];
			if (!held && decided && decisionCoversConflict(decided, decided.rejectedMinor, values))
				return { changed: false, ignored: true };
			const proven = Math.min(event.provenMinor, held?.provenMinor ?? event.provenMinor);
			const claimed = Math.max(event.claimedMinor, held?.claimedMinor ?? event.claimedMinor);
			const before = held ? observedOf(held) : [];
			const observed = distinctMinor([...before, ...values]);
			const widened =
				!held ||
				proven < held.provenMinor ||
				claimed > held.claimedMinor ||
				observed.length > before.length;
			state.captures[id] = {
				provenMinor: proven,
				claimedMinor: claimed,
				generation: widened ? context.mint() : (held.generation ?? event.generation),
				observedMinor: observed,
			};
			if (widened) bump();
			return { changed: widened };
		}
		case "confirm": {
			if (!held) return { changed: false };
			delete state.captures[id];
			const revision = bump();
			entry().confirmation = {
				amountMinor: held.provenMinor,
				revision,
				confirmedAt: context.now.toISOString(),
			};
			return { changed: true };
		}
		case "lower": {
			if (!held || event.amountMinor >= held.provenMinor) return { changed: false };
			held.provenMinor = event.amountMinor;
			held.generation = context.mint();
			bump();
			return { changed: true };
		}
		case "reopen": {
			state.captures[id] = {
				provenMinor: Math.min(event.provenMinor, held?.provenMinor ?? event.provenMinor),
				claimedMinor: Math.max(event.claimedMinor, held?.claimedMinor ?? event.claimedMinor),
				generation: context.mint(),
				observedMinor: distinctMinor([
					...(held ? observedOf(held) : []),
					...(event.observed ?? [event.provenMinor, event.claimedMinor]),
				]),
			};
			bump();
			return { changed: true };
		}
		case "decide": {
			const target = entry();
			const previous = target.decision ? target.decision.amountMinor : target.amountMinor;
			target.amountMinor = Math.max(target.amountMinor, event.amountMinor);
			const generation = held?.generation ?? target.decision?.generation ?? context.mint();
			// A rejection covers the values it rejected and its own amount, never the range between them. A
			// rejection on top of a rejection lineage carries the earlier values forward.
			const carried = target.decision?.rejectedMinor;
			target.decision =
				event.rejected !== undefined
					? {
							amountMinor: event.amountMinor,
							coveredMinor: event.amountMinor,
							generation,
							reviewedMinor: event.amountMinor,
							rejectedMinor: distinctMinor([...(carried ?? []), ...event.rejected]),
						}
					: {
							amountMinor: event.amountMinor,
							coveredMinor: Math.max(held?.claimedMinor ?? event.amountMinor, event.amountMinor),
							generation,
							reviewedMinor: Math.min(held?.provenMinor ?? event.amountMinor, event.amountMinor),
						};
			delete state.captures[id];
			bump();
			return { changed: true, previousBookedMinor: previous };
		}
		case "amend": {
			const decided = existing?.decision;
			if (!existing || !decided || held) return { changed: false };
			const previous = decided.amountMinor;
			existing.amountMinor = Math.max(existing.amountMinor, event.amountMinor);
			const rejected = event.rejected ?? decided.rejectedMinor;
			// A decision on evidence keeps the range it reviewed, widened to the new amount, so reports inside it
			// stay final.
			existing.decision =
				rejected !== undefined
					? {
							amountMinor: event.amountMinor,
							coveredMinor: event.amountMinor,
							generation: decided.generation,
							reviewedMinor: event.amountMinor,
							rejectedMinor: distinctMinor(rejected),
						}
					: {
							amountMinor: event.amountMinor,
							coveredMinor: Math.max(decided.coveredMinor, event.amountMinor),
							generation: decided.generation,
							reviewedMinor: Math.min(
								decided.reviewedMinor ?? decided.amountMinor,
								event.amountMinor,
							),
						};
			bump();
			return { changed: true, previousBookedMinor: previous };
		}
	}
}

export function amendCaptureState(
	ledger: Ledger,
	key: string,
	id: string,
	amountMinor: number,
	context: { now: Date; mint: () => string } = { now: new Date(), mint: randomUUID },
	rejected?: readonly number[],
): number | undefined {
	const result = transitionCapture(
		{
			entries: ledger.entries,
			captures: ledger.discrepancy?.captures ?? {},
		},
		key,
		id,
		{ kind: "amend", amountMinor, ...(rejected !== undefined ? { rejected } : {}) },
		context,
	);
	return result.changed ? result.previousBookedMinor : undefined;
}

export function bookCapture(
	ledger: Ledger,
	key: string,
	id: string,
	amountMinor: number,
	context: { now: Date; mint: () => string } = { now: new Date(), mint: randomUUID },
): DisputedCapture | undefined {
	const result = transitionCapture(
		{
			entries: ledger.entries,
			captures: ledger.discrepancy?.captures ?? {},
		},
		key,
		id,
		{ kind: "report", amountMinor },
		context,
	);
	return result.reopened;
}

export function decideCaptureState(
	ledger: Ledger,
	key: string,
	id: string,
	amountMinor: number,
	disputed: DisputedCapture,
	context: { now: Date; mint: () => string } = { now: new Date(), mint: randomUUID },
	rejected?: readonly number[],
): number {
	const block = ledger.discrepancy;
	const captures: Record<string, DisputedCapture> = { ...block?.captures };
	captures[id] = {
		...disputed,
		generation: block ? captureGeneration(block, disputed) : (disputed.generation ?? ""),
	};
	const result = transitionCapture(
		{ entries: ledger.entries, captures },
		key,
		id,
		{ kind: "decide", amountMinor, ...(rejected !== undefined ? { rejected } : {}) },
		context,
	);
	if (block) {
		if (Object.keys(captures).length > 0) block.captures = captures;
		else delete block.captures;
		if (!blockHoldsAnything(block)) delete ledger.discrepancy;
	}
	return result.previousBookedMinor ?? 0;
}

export function blockHoldsAnything(block: NonNullable<Ledger["discrepancy"]>): boolean {
	return (
		(block.refundIds?.length ?? 0) > 0 ||
		(block.voidIds?.length ?? 0) > 0 ||
		Object.keys(block.refundEvidence ?? {}).length > 0 ||
		Object.keys(block.voidEvidence ?? {}).length > 0 ||
		Object.keys(block.captures ?? {}).length > 0 ||
		block.unexplained !== undefined ||
		block.unshown !== undefined
	);
}
