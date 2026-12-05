/**
 * The one transition function of every refund's and capture's money state (round 21, engine review:
 * freeze and decide).
 *
 * Automatic paths handle only consistent evidence: a refund moves forward through pending,
 * succeeded and failed, and a cumulative refund or capture grows, exactly as its provider evidence
 * says. The first contradiction freezes the money as a dispute and blocks the order for refunds and
 * voids; while it stands a read may only raise the claim (under a new generation) and never releases
 * money, raises the floor or resolves the dispute. Only an operator decision naming the current
 * generation resolves it. Contradictory provider data is rare and always modeled, never ordinary, so
 * no automatic path needs to settle it.
 *
 * Every write applies `transitionRefund` to every refund entry once its reports are recorded
 * (`reduceFacts`), and every operator decision goes through it too (`decideRefund`): no other code
 * changes `RefundEntry.money`. Captures go through `bookCapture` (every captured fact) and
 * `decideCaptureState` (an operator's `resolve-capture`).
 *
 * Pure: the callers write the ledger.
 */
import { randomUUID } from "node:crypto";
import type { PaymentRefundState } from "../core/types";
import {
	type CaptureDecision,
	type CaptureDecisionState,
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
	type RefundDecisionBasis,
	type RefundEntry,
	type RefundMoney,
	recordFact,
	refundView,
	rejectionLineage,
	sameRequest,
	settledMinor,
} from "./ledger";

/** What one write's own reads said of a refund (not a clearing block's retained requests). */
export interface RefundCopies {
	states: ReadonlySet<PaymentRefundState>;
	succeeded: ReadonlySet<number>;
}

/** An operator's validated decision on a refund (`decideRefund`), as the transition applies it. */
export type RefundOperatorDecision =
	| {
			/**
			 * `dispute` or `omitted`: the refund settled exactly `settledMinor` (from the floor up to the
			 * claim); the floor becomes it and `coveredMinor` is decided, the rest released.
			 */
			basis: "dispute" | "omitted";
			settledMinor: number;
			coveredMinor: number;
	  }
	| {
			/**
			 * `partial` (P6): the provider treats a partial success as final. Records the decision only;
			 * the evidence releases the rest while a success of exactly `settledMinor` stands.
			 */
			basis: "partial";
			settledMinor: number;
			coveredMinor: number;
			superseded?: readonly number[];
			/**
			 * The extension token the decision was made under (round 23, engine blocker 2:
			 * `partialExtensionToken`), recorded as the decision's generation so an exact retry is
			 * recognized. Absent: the refund's money generation.
			 */
			scope?: string | undefined;
	  };

/** Everything a write knows about one refund that may change its money state. */
export interface RefundTransitionInput {
	/** The refund as the committing row booked it before this write; absent for a new refund. */
	before?: RefundEntry | undefined;
	/** What this write's own reads reported (copies inside one write are compared too). */
	copies?: RefundCopies | undefined;
	/** A snapshot of this write marked the refund disputed: the largest claim it saw. */
	raise?: number | undefined;
	/** A report in this write gave evidence of the refund (an inconclusive zero is none). */
	evidenced?: boolean;
	/**
	 * A reconciliation pass complete as a whole (every read of it, round 21 blocker 7), planned with
	 * this refund known (`PlannedRefund`), did not show it.
	 */
	omittedBy?: PlannedRefund | undefined;
	/** An operator's lift acknowledged the refund as unshown, up to what the hold reviewed. */
	acknowledge?: { resolution: string; reviewedMinor?: number | undefined } | undefined;
	/** A `partial` decision a clearing block held for the refund (round 11 I5). */
	heldPartial?: {
		settledMinor: number;
		coveredMinor: number;
		superseded?: readonly number[];
		/** The extension token it was last made under: the landed decision's generation. */
		scope?: string;
	};
	/** An operator decision, already validated against the entry by the caller. */
	decision?: RefundOperatorDecision | undefined;
	now: Date;
	mint: () => string;
}

/** What a transition did that the write must act on beyond the entry. */
export interface RefundTransitionResult {
	/** The refund's money changed (floor, claim, dispute, decision, omission or acknowledgement). */
	changed: boolean;
	/** A dispute was raised or extended in this transition. */
	disputed: boolean;
	/**
	 * With `acknowledge`: the settled money the acknowledgement could not cover (booked above what the
	 * hold reviewed while the lift ran, round 21 blocker 11). The write keeps it on a fresh hold.
	 */
	unacknowledgedMinor?: number;
}

/**
 * Whether a failure report is consistent with a refund that settled `settledMinor` of a claim of
 * `claimMinor` under `identity`: with nothing settled, a whole failure (0, the provider's whole-
 * failure sentinel, or exactly the claim); beside a settlement, a failure of the unsettled rest (0,
 * the sentinel, which states no amount and so releases only what is unsettled, or exactly a positive
 * rest). Any other failure contradicts the refund: opposite final states (a failure of money the
 * refund settled), or a failure whose amount does not account for the claim. A success first seen
 * before a larger claim (P-E: a partial success, its rest failed, then the fuller pending report)
 * keeps the sentinel consistent on every write order.
 */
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

/** A failure report's identity key (`FailureReport`), to tell this write's new reports apart. */
function failureKey(report: FailureReport): string {
	return JSON.stringify([report.amountMinor, report.requestKey ?? null, report.reference ?? null]);
}

/**
 * Whether this write's evidence contradicts the refund (round 21): judged only on what changed in
 * this write (a new failure report, a larger success or a larger open claim), so evidence an operator
 * already reviewed never contradicts again.
 *
 * - Opposite final states on any path: a success and a failure that cannot both be true, whether the
 *   two arrived in one write (`copies`) or one was recorded before.
 * - A failure whose amount does not account for the claim (neither the whole claim nor the unsettled
 *   rest), or that names another request.
 * - After an operator's decision (`resolvedMinor`): a success above the decided floor, a claim above
 *   the decided claim, or a failure contradicting a settled floor.
 */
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
		// The decision consumed the evidence it reviewed (round 22, engine important 1): the same success
		// and failure arriving again, even together in one write, are not new. Only a failure report not
		// recorded before is judged.
		return fresh.some((report) => !failureConsistent(report, floor, covered, identity));
	}
	const settled = Math.max(succeeded, floor);
	const claim = Math.max(succeeded, open, floor);
	// A refund only failure reports describe (nothing live, nothing settled) asked for what they say.
	if (claim === 0) return false;
	const checked = grewSuccess || grewOpen || inWrite ? failures : fresh;
	return checked.some((report) => !failureConsistent(report, settled, claim, identity));
}

/**
 * Freezes a refund as a dispute (round 21), or extends a standing one: the floor stays what the
 * committing row booked settled before this write (a success first seen in the contradiction counts
 * toward the claim only), the claim takes the largest credible amount, and a new generation is
 * minted. An operator's earlier decision stays decided: only money claimed above it is reserved.
 */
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

/** Outside a dispute and any decision, consistent evidence moves the floor and the claim forward. */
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

/**
 * Whether a snapshot's `disputed` mark (the largest claim it saw, `raise`) disputes the refund: always
 * before any operator decision; after one, only for a claim above the one the decision covered. The
 * provider may keep showing the opposite copies the operator reviewed, and that reviewed evidence
 * never disputes the refund again (round 21: judged only on what is new).
 */
function markedAgain(entry: RefundEntry, raise: number | undefined): boolean {
	if (raise === undefined) return false;
	const state = entry.money;
	if (state?.resolvedMinor === undefined) return true;
	const covered = Math.max(state.claimMinor, state.resolvedMinor, state.floorMinor);
	return Math.max(raise, liveClaim(entry)) > covered;
}

/**
 * The one transition of a refund's money state (round 21). In this order:
 *
 * 1. An operator decision (validated by `decideRefund`): `dispute` and `omitted` set the floor to
 *    the stated amount, decide the covered claim (the rest released) and end the dispute or omission
 *    under a new generation; `partial` records the decision for the evidence's exact-match release.
 * 2. Evidence. A standing dispute is frozen: a read may only raise its claim (new generation). Outside
 *    one, a snapshot's `disputed` mark or a contradiction in this write (`contradictsEvidence`) raises
 *    a dispute; otherwise consistent evidence moves the floor and claim forward.
 * 3. Omission: evidence in this write removes the mark; a whole-pass complete read planned with the
 *    open refund at its current claim and generation, that did not show it, marks it.
 * 4. A held `partial` decision lands, unless the refund carries one.
 * 5. An operator's lift acknowledges it as unshown, at most at what the hold reviewed; the excess is
 *    reported so the write keeps it on a fresh hold.
 */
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

/** The basis an operator decision on `entry` would take, for messages and audits. */
export function decisionBasisOf(entry: RefundEntry | undefined): RefundDecisionBasis | undefined {
	const money = entry?.money;
	if (money?.disputed) return "dispute";
	if (money?.omitted && money.omitted.generation === money.generation) return "omitted";
	return undefined;
}

// ---------------------------------------------------------------------------------------------
// Captures

/**
 * What may change a capture's money state (round 22, engine review: captures get the plan identity
 * and decision bookkeeping refunds have). The state is the entry (`CaptureEntry`: the booked amount,
 * its revision, decision and confirmation) and the block's range for it (`DisputedCapture`: proven,
 * claim and generation).
 *
 * - `report`: one captured fact of an accepted observation.
 * - `conflict`: a typed capture conflict joins the block (`raiseDiscrepancy`).
 * - `confirm`: a complete pass planned against the block saw both sources agree on exactly the proven
 *   amount, and every observation of the pass agreed (the dispute clears).
 * - `lower`: both newer sources agree on less than the proven amount (the range's lower bound moves).
 * - `reopen`: a report above what a decision covered disputes it again.
 * - `decide`: an operator's validated decision (`resolve-capture`).
 * - `amend`: an operator's audited amendment of the standing decision (`amend-capture`, round 25).
 */
export type CaptureEvent =
	| { kind: "report"; amountMinor: number }
	| {
			kind: "conflict";
			provenMinor: number;
			claimedMinor: number;
			generation: string;
			/** Every copy's gross capture (round 27, engine blocker 4). Absent: the two ends. */
			observed?: readonly number[];
	  }
	| { kind: "confirm" }
	| { kind: "lower"; amountMinor: number }
	| {
			kind: "reopen";
			provenMinor: number;
			claimedMinor: number;
			/** The reports that reopened it (round 27). Absent: the two ends. */
			observed?: readonly number[];
	  }
	| {
			kind: "decide";
			amountMinor: number;
			/**
			 * The values a rejecting decision rejected (round 26, engine blocker 1; round 27, engine blocker
			 * 4: every distinct value the dispute observed).
			 */
			rejected?: readonly number[];
	  }
	| {
			kind: "amend";
			amountMinor: number;
			/**
			 * The decision's rejection lineage (`rejectionLineage`, round 27, engine blocker 3), when it has
			 * one: the amendment keeps it, a legacy rejection's recovered values included.
			 */
			rejected?: readonly number[];
	  };

/** The capture state one transition reads and writes: the ledger's entries and the block's ranges. */
export interface CaptureState {
	entries: Ledger["entries"];
	/** The block's disputed captures (`Discrepancy.captures`), changed in place. */
	captures: Record<string, DisputedCapture>;
	/**
	 * The audited capture decisions (`Ledger.captureDecisions`), to recognize a legacy rejection by its
	 * ancestry (`rejectionLineage`, round 27).
	 */
	decisions?: readonly CaptureDecision[] | undefined;
}

/** What a capture transition did. */
export interface CaptureTransitionResult {
	/** The capture's state changed (its booking, range, decision or confirmation). */
	changed: boolean;
	/** `report` outside what a decision covered: the range to dispute again (`reopen`). */
	reopened?: { provenMinor: number; claimedMinor: number; observedMinor: number[] };
	/** `decide`: the gross capture the order booked before. */
	previousBookedMinor?: number;
	/** `conflict`: inside the range a decision reviewed, so no material change (nothing joined). */
	ignored?: true;
}

/**
 * The one transition of a capture's money state (round 22; see `CaptureEvent`). Every change to the
 * range, the decision or the confirmation moves the capture's revision (`CaptureEntry.revision`), so a
 * read planned before it cannot book or dispute on stale evidence (checked at commit by the callers).
 *
 * - `report`: while the block disputes the capture, nothing books more than the proven amount or what
 *   the row already booked, whichever is larger (round 21, blocker 2), and a report above the claim
 *   widens it under a new generation (round 22, engine blocker 7: the booking is kept). A decided
 *   capture books the decision; a report above what it covered is returned as `reopened`. Otherwise the
 *   largest report is booked.
 * - `conflict`: joins the range (the smaller proven, the larger claim); a wider range gets a new
 *   generation. A decided capture is reopened only by a material change: a conflict outside the range
 *   the decision reviewed (round 22, engine important 2).
 * - `confirm`: clears the range and records the confirmation with its revision.
 * - `lower`: moves the proven amount down under a new generation.
 * - `reopen`: disputes a decided capture again, from the decided amount up to the report.
 * - `decide`: books exactly the decision (a decision below the booking is a correction), records the
 *   range it reviewed, and clears the range.
 * - `amend`: replaces the standing decision's amount (round 25, engine important 6), keeping the range
 *   it reviewed and covered (widened to the new amount), so provider reports inside that range stay
 *   final. Only a decided capture that no dispute holds can be amended.
 */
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
	const lineage = (decided: CaptureDecisionState) => rejectionLineage(decided, state.decisions, id);
	switch (event.kind) {
		case "report": {
			const booked = existing?.amountMinor ?? 0;
			if (held) {
				// Round 27 (engine blocker 2): the report joins the dispute's observed values, and a new value,
				// a wider claim or a change to what the order books mints a new generation, so a decision an
				// operator prepared on the earlier evidence is stale.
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
				// A rejected value repeated, or a report the decision covered, stays final (round 26, engine
				// blocker 1; round 27, engine blocker 3: a rejection lineage covers exactly the values it
				// rejected and the current booking, never a historical high).
				if (decisionCoversReport(decided, lineage(decided), event.amountMinor))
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
			if (!held && decided && decisionCoversConflict(decided, lineage(decided), values))
				return { changed: false, ignored: true };
			const proven = Math.min(event.provenMinor, held?.provenMinor ?? event.provenMinor);
			const claimed = Math.max(event.claimedMinor, held?.claimedMinor ?? event.claimedMinor);
			const before = held ? observedOf(held) : [];
			const observed = distinctMinor([...before, ...values]);
			// A new observed value is a material change like a wider range (round 27, engine blocker 4).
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
			// A rejection (round 26, engine blocker 1) covers the observations it rejected and its own
			// amount, never the range between them: any other amount reported later is new evidence.
			// Round 28 (engine important 5): a rejection of a capture whose standing decision is itself a
			// rejection lineage keeps that disposition, so it carries the earlier rejected values forward
			// (the lineage's union). A decision that accepts evidence has no lineage: it is the boundary
			// after which a rejection starts afresh.
			const carried = target.decision ? lineage(target.decision) : undefined;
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
			const rejected = event.rejected ?? lineage(decided);
			// A rejection lineage (round 27, engine blocker 3) keeps what it rejected and covers only the new
			// booking beside it, never a historical high. A decision on evidence keeps the range it reviewed,
			// widened to the new amount, so provider reports inside that range stay final.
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

/**
 * An operator's amendment of a decided capture (`amend-capture`, round 25, through `transitionCapture`
 * `amend`): the order books exactly `amountMinor` from now on. Returns the amount booked before, or
 * undefined when the capture holds no decision or is disputed again.
 */
export function amendCaptureState(
	ledger: Ledger,
	key: string,
	id: string,
	amountMinor: number,
	context: { now: Date; mint: () => string } = { now: new Date(), mint: randomUUID },
	/** The decision's rejection lineage (`rejectionLineage`, round 27), when it has one. */
	rejected?: readonly number[],
): number | undefined {
	const result = transitionCapture(
		{
			entries: ledger.entries,
			captures: ledger.discrepancy?.captures ?? {},
			decisions: ledger.captureDecisions,
		},
		key,
		id,
		{ kind: "amend", amountMinor, ...(rejected !== undefined ? { rejected } : {}) },
		context,
	);
	return result.changed ? result.previousBookedMinor : undefined;
}

/**
 * Books one captured report (round 21; round 22: through `transitionCapture`). While the committing
 * row's block disputes the capture (`Discrepancy.captures`), nothing books more of it than what every
 * copy proved or what the row already booked, whichever is larger, and a report above the claim widens
 * it. A capture an operator decided books the decision; a report above the claim the decision covered
 * contradicts it and disputes the capture again (the returned range joins the block in the same write).
 */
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
			decisions: ledger.captureDecisions,
		},
		key,
		id,
		{ kind: "report", amountMinor },
		context,
	);
	return result.reopened;
}

/**
 * An operator's decision on a disputed capture (`resolve-capture`, round 21; round 22: through
 * `transitionCapture`), applied to the capture entry and the block: the order books exactly
 * `amountMinor` (a decision below the booked amount is an audited correction), the decision covers
 * the disputed range and records the range it reviewed, and the capture leaves the block (the block
 * goes once nothing else holds it). Returns the amount booked before.
 */
export function decideCaptureState(
	ledger: Ledger,
	key: string,
	id: string,
	amountMinor: number,
	disputed: DisputedCapture,
	context: { now: Date; mint: () => string } = { now: new Date(), mint: randomUUID },
	/** The observations a decision rejecting evidence rejects (round 26, engine blocker 1). */
	rejected?: readonly number[],
): number {
	const block = ledger.discrepancy;
	const captures: Record<string, DisputedCapture> = { ...block?.captures };
	captures[id] = {
		...disputed,
		generation: block ? captureGeneration(block, disputed) : (disputed.generation ?? ""),
	};
	const result = transitionCapture(
		{ entries: ledger.entries, captures, decisions: ledger.captureDecisions },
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

/** Whether a block still requires or holds anything once a part of it was settled. */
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
