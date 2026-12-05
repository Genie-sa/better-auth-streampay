/**
 * The order's money ledger, persisted in `gccPaymentOrder.appliedOperations`: the latest known
 * state of every native provider operation, keyed by its native ID, plus the provider's latest
 * non-money status, whether it closed the payment, an unresolved discrepancy in its reports, and
 * what the merchant was told about reversals.
 *
 * A `PaymentMoneyOperation.id` names exactly one provider operation forever (the contract in
 * `core/types.ts`), so every report of an ID is evidence about that one operation. Recording a
 * report is a merge that is commutative, associative and idempotent: the same reports, delivered
 * in any order and any number of times, leave the same evidence. Balances, status and the
 * callbacks owed are derived from the ledger and the money commands (`deriveMoney`,
 * `deriveStatus`), never booked against what happened to be left when a report arrived.
 *
 * Several parts of the ledger are not provider evidence. A refund's `request` may be `inferred` from
 * a unique merchant reference (P5), which every write re-derives and withdraws once the reference
 * stops being unique; a refund's `money` (round 20) is its one money state: the settled floor, the
 * largest credible claim, and how the claim above the floor stands (disputed, resolved, decided by an
 * operator, omitted from a complete read, acknowledged as unshown); and `announced` /
 * `announcedVoid` record what callbacks were already owed. The discrepancy block is not evidence either: it is the
 * engine's refusal of a read, with the native IDs a later read must verify (P8).
 *
 * Only the current format is read. Rows written by pre-release builds (an older failure or
 * callback shape, a discrepancy block without a generation, a removed pre-release field that held
 * money, an audit entry without its actor) are refused as invalid stored data, never migrated:
 * nothing was released with them, a migration could not restore the identity-to-amount pairing they
 * lost, and dropping a field that held money would release it.
 *
 * This module is pure. It imports only the journal types, so the reducer, the scheduler and the
 * attribution rules can all use it without import cycles.
 */
import { isRecord } from "../core/guards";
import {
	type CanonicalStatus,
	deriveCapturedStatus,
	deriveRefundedStatus,
	isCanonicalStatus,
} from "../core/status";
import type { PaymentRefundState } from "../core/types";
import type { JournalEntry } from "./journals";

// ---------------------------------------------------------------------------------------------
// Persisted shape

/**
 * Who the provider says an operation belongs to. `undefined`: no report named it. `null`: reports
 * named different values, so the operation belongs to no request the engine can prove; it is never
 * treated as anonymous, and never as anyone's.
 */
export interface Identity {
	requestKey?: string | null;
	reference?: string | null;
	/**
	 * Round 27: every report that stated `requestKey` only observed it
	 * (`PaymentMoneyOperation.requestKeyAttribution: "observed"`). The key still names the operation's
	 * request against every other and is merged like any key, but it completes no command and proves no
	 * failure (`carriesKey`, `failureProves`). One confirmed report of the same key clears it. Only
	 * beside a string `requestKey`; absent on every row written before round 27, which therefore reads
	 * as confirmed, as those builds treated every key.
	 */
	keyObserved?: true;
	/**
	 * Round 28 (engine blocker 1): every request key the reports stated, with its strength, once they
	 * disagree (`requestKey` is then `null`). A disagreement never erases what was reported: a key a
	 * read confirmed stays confirmed beside the keys others only observed, so the confirmed carrier
	 * still refuses an operator's `not_applied` (`keyCarriers`), and ownership stays adjudicable. Exactly
	 * one confirmed key among them is the owner the provider contract names (`confirmedOwnerKey`); with
	 * none or several, only an operator decides (naming the refund for one of the claimants). Sorted by
	 * key, distinct keys, only beside `requestKey: null`. Absent on rows written before round 28, whose
	 * disagreement therefore names no key.
	 */
	requestKeys?: ReportedKey[];
}

/** One request key a report stated, and whether every report of it only observed it (round 28). */
export interface ReportedKey {
	key: string;
	observed?: true;
}

/**
 * The single owner disagreeing key reports name (round 28, engine blocker 1): the one key a read
 * confirmed while the others were only observed. Per the provider contract a confirmed key positively
 * identifies its one owner and an observed one does not, so that key answers its command and the
 * observed ones count against every other request. Undefined when the keys agree (`requestKey` is the
 * key), or when none or several were confirmed (an operator adjudicates).
 */
export function confirmedOwnerKey(identity: Identity): string | undefined {
	if (identity.requestKey !== null || !identity.requestKeys || identity.requestKeys.length < 2)
		return undefined;
	const confirmed = identity.requestKeys.filter((reported) => reported.observed !== true);
	return confirmed.length === 1 ? confirmed[0]?.key : undefined;
}

/**
 * How strongly an identity's reports stated `key` (round 28): `confirmed` when a read confirmed it,
 * `observed` when every report of it only observed it, undefined when no report stated it.
 */
export function keyStrength(identity: Identity, key: string): "confirmed" | "observed" | undefined {
	for (const reported of reportedKeys(identity))
		if (reported.key === key) return reported.observed ? "observed" : "confirmed";
	return undefined;
}

/** Every key an identity's reports stated, with its strength (`Identity.requestKeys`). */
export function reportedKeys(identity: Identity): ReportedKey[] {
	if (identity.requestKeys) return identity.requestKeys;
	if (typeof identity.requestKey !== "string") return [];
	return [
		{ key: identity.requestKey, ...(identity.keyObserved ? { observed: true as const } : {}) },
	];
}

/** The engine request a refund operation is attributed to: the command's key and reference. */
export interface RefundRequest {
	/** The provider request key (`PaymentRefundArgs.idempotencyKey`). */
	key: string;
	/** The merchant reference sent (`merchantRefundId`). */
	reference?: string;
	/**
	 * Set when the attribution rests on a merchant reference alone (P5): derived, not evidence. Every
	 * write recomputes it from the whole ledger and removes it once the reference stops being unique.
	 * It never counts as carrying the command's request key.
	 */
	inferred?: true;
}

export interface CaptureEntry {
	kind: "captured";
	id: string;
	/** The largest gross capture any report established (provider evidence; only grows). */
	amountMinor: number;
	/** Money already announced to the merchant (`onCaptured`). */
	announced?: number;
	/**
	 * An operator's decision on a disputed capture (round 21, `resolve-capture`): the gross capture
	 * the order books from now on, whatever larger amount the evidence holds, and the largest claim the
	 * decision covered. A later report above `coveredMinor` contradicts it and disputes the capture
	 * again. Not evidence.
	 */
	decision?: CaptureDecisionState;
	/**
	 * How many correction callbacks the capture owed: each decrease (a decision below what was
	 * announced) takes the next number in its `…:corrected:<n>` callback ID.
	 */
	corrections?: number;
	/**
	 * The capture's plan revision (round 22, engine blocker 2): it moves on every change to the
	 * capture's dispute state (`transitionCapture`: a dispute raised, widened, lowered or cleared by a
	 * confirmation, an operator decision). Every read records the revision it planned against; capture
	 * evidence a read collected under an older revision is dropped at commit (the next read replans).
	 * Absent: 0.
	 */
	revision?: number;
	/**
	 * The last clean two-source confirmation that cleared a dispute (round 22, engine blocker 2): the
	 * amount both sources agreed on, the revision it set, and when.
	 */
	confirmation?: CaptureConfirmation;
	/**
	 * How many increases the capture owed after its first correction (round 22, engine blocker 3; round
	 * 23 nit): each such increase takes the next number in its `…:moved:<n>` callback ID. Decreases are
	 * counted by `corrections`. The two ID forms never collide, so a merchant who deduplicates by ID
	 * never drops a real movement.
	 */
	movements?: number;
}

/** A clean two-source confirmation of a disputed capture (`CaptureEntry.confirmation`). */
export interface CaptureConfirmation {
	amountMinor: number;
	revision: number;
	/** ISO 8601. */
	confirmedAt: string;
}

/** An operator's decision as a capture entry keeps it (`CaptureEntry.decision`). */
export interface CaptureDecisionState {
	amountMinor: number;
	coveredMinor: number;
	/** The dispute generation it decided (`DisputedCapture.generation`). */
	generation: string;
	/**
	 * The proven amount of the range the operator reviewed (round 22, engine important 2): with
	 * `coveredMinor`, the evidence the decision consumed. A later conflict inside it is no material
	 * change and never reopens the decision. Absent on a round-21 decision: its own amount stands for it.
	 */
	reviewedMinor?: number;
	/**
	 * The gross captures a decision rejecting evidence rejected (round 26, engine blocker 1; round 27,
	 * engine blockers 3 and 4: every distinct value the dispute observed, `DisputedCapture.observedMinor`,
	 * never two endpoints). Such a decision books only what the books need (the refund floor), and it
	 * and every amendment after it cover exactly these values and the current booking: a repeat of any
	 * of them stays final, and any other amount a provider reports later reaches the books or disputes
	 * the capture again. Absent on any other decision, and on a rejection recorded before round 26
	 * (`rejectionLineage` recovers those from the audit).
	 */
	rejectedMinor?: number[];
}

/**
 * The values a rejection lineage covers for decision `decided` of capture `captureId` (round 27, engine
 * blocker 3), or undefined when the decision rests on evidence (a decision within the reviewed range,
 * and amendments of it). A rejection and every amendment after it keep `rejectedMinor`. A rejection a
 * build before round 26 recorded carries none and an old coverage limit: it is identified by its
 * audited decision ancestry (the decision that made this generation was `rejectedEvidence`), and since
 * the exact copies it rejected are not on record, only the two values the audit kept (the rejected
 * range's ends) count as rejected. Any other amount, a copy between them included, reopens.
 */
export function rejectionLineage(
	decided: CaptureDecisionState,
	decisions: readonly CaptureDecision[] | undefined,
	captureId: string,
): readonly number[] | undefined {
	if (decided.rejectedMinor !== undefined) return decided.rejectedMinor;
	const origin = (decisions ?? [])
		.filter(
			(decision) =>
				decision.captureId === captureId &&
				decision.generation === decided.generation &&
				decision.amends === undefined,
		)
		.at(-1);
	if (!origin?.rejectedEvidence) return undefined;
	return origin.rejectedMinor ?? [origin.provenMinor, origin.claimedMinor];
}

/**
 * Whether decision `decided` already covers a later report of `amountMinor` gross. A rejection lineage
 * (`rejected`, from `rejectionLineage`; round 27) covers exactly the values it rejected and the current
 * booking. A decision on evidence covers every amount up to the claim it covered (its reviewed range,
 * round 22). Anything else contradicts the decision and disputes the capture again (`transitionCapture`
 * `report`).
 */
export function decisionCoversReport(
	decided: CaptureDecisionState,
	rejected: readonly number[] | undefined,
	amountMinor: number,
): boolean {
	if (rejected !== undefined)
		return amountMinor === decided.amountMinor || rejected.includes(amountMinor);
	return amountMinor <= decided.coveredMinor;
}

/**
 * Whether decision `decided` already covers a later conflict whose copies show `values` (round 22,
 * engine important 2; round 27, engine blocker 4: every copy, never only the two ends). A decision on
 * evidence covers the range it reviewed: a conflict inside it is no material change. A rejection
 * lineage covers only the values it rejected and the current booking: a repeat of any subset stays
 * final, while a conflict that shows any other amount is new evidence.
 */
export function decisionCoversConflict(
	decided: CaptureDecisionState,
	rejected: readonly number[] | undefined,
	values: readonly number[],
): boolean {
	if (values.length === 0) return true;
	if (rejected !== undefined)
		return values.every((amount) => amount === decided.amountMinor || rejected.includes(amount));
	return (
		Math.min(...values) >= (decided.reviewedMinor ?? decided.amountMinor) &&
		Math.max(...values) <= decided.coveredMinor
	);
}

/** The distinct values in `values`, ascending (`DisputedCapture.observedMinor`). */
export function distinctMinor(values: Iterable<number>): number[] {
	return [...new Set(values)].sort((a, b) => a - b);
}

/** The plan revision of a capture entry (`CaptureEntry.revision`). */
export function captureRevision(entry: LedgerEntry | undefined): number {
	return entry?.kind === "captured" ? (entry.revision ?? 0) : 0;
}

/** The gross capture an entry books: the operator's decision when one stands, else its evidence. */
export function bookedCaptureMinor(entry: CaptureEntry): number {
	return entry.decision ? entry.decision.amountMinor : entry.amountMinor;
}

/** What live reports in one state said about a refund: the largest amount and the merged identity. */
export interface RefundEvidence extends Identity {
	amountMinor: number;
}

export interface OpenRefundEvidence extends RefundEvidence {
	/**
	 * `unknown` once any open report said unknown, `pending` while every open report said pending.
	 * The join is order-independent and conservative: a refund some read could not classify stays
	 * unknown (and is looked up by its request identity) until a terminal report arrives.
	 */
	state: "pending" | "unknown";
}

/**
 * One failure report, kept whole: its amount with the identity that came with it. A failure
 * releases money only when one report is sufficient on its own, so the amount of one report is
 * never combined with the identity of another.
 */
export interface FailureReport {
	amountMinor: number;
	requestKey?: string;
	reference?: string;
	/** The report only observed `requestKey` (`Identity.keyObserved`, round 27). */
	keyObserved?: true;
}

/** What the merchant has been told about one refund. */
export interface RefundAnnouncement {
	pending?: true;
	succeeded?: number;
	failed?: number;
}

export interface RefundEntry {
	kind: "refunded";
	id: string;
	open?: OpenRefundEvidence;
	succeeded?: RefundEvidence;
	/** Every distinct failure report, in canonical order. */
	failed?: FailureReport[];
	/**
	 * The command this refund answers. Evidence when the provider answered that command's own
	 * request with it, a lookup by the command's identity found it, it carries the command's key,
	 * or an operator named it; `inferred` when a unique merchant reference alone ties it. `null`:
	 * two commands were reported for it, a dispute that books the money once and is never anyone's
	 * proof.
	 */
	request?: RefundRequest | null;
	/**
	 * The refund's money state (round 20, `RefundMoney`): the settled floor, the largest credible
	 * claim, and how the claim above the floor stands. Not provider evidence. Absent while the
	 * provider's evidence alone decides the refund, which is the ordinary case: the first dispute,
	 * operator decision, omission or acknowledgement creates it, and `refundView` reads it.
	 */
	money?: RefundMoney;
	announced?: RefundAnnouncement;
	/**
	 * Round 29 (engine blockers 3 and 4): an operator's ownership decision on this native refund, the
	 * latest one (`Ledger.refundOwnership` keeps every decision for audit). It outranks every key report
	 * and every automatic attribution: the refund belongs to the named command (`commandId`, with the
	 * request key it was sent with) or, with `commandId: null`, to no command at all. Every claim reads
	 * it (`attribution.ts`): the winner may take the refund, no other claim counts it as a carrier, and
	 * no automatic path assigns it elsewhere. Not provider evidence: the key reports stay as reported.
	 */
	owner?: RefundOwner;
}

/** The command an operator decided owns a native refund (`RefundEntry.owner`), or none. */
export interface RefundOwner {
	/** The owning command's reservation ID, or null: the refund belongs to no command. */
	commandId: string | null;
	/** The owning command's request key, when it has one. */
	requestKey?: string;
	/** ISO 8601. */
	decidedAt: string;
}

/**
 * An operator's audited ownership decision (round 29, `resolve-command` `applied` overruling a
 * competing confirmed key, or `resolve-refund-owner`): the native refunds, the command they belong to
 * (or none), the request keys the decision overruled, who and when.
 */
export interface RefundOwnershipDecision {
	/** Unique per decision (a UUID). */
	id: string;
	actor: string;
	/** ISO 8601. */
	decidedAt: string;
	refundIds: string[];
	commandId: string | null;
	requestKey?: string;
	/** The other request keys that a report confirmed on these refunds, which the decision overruled. */
	overruledKeys: string[];
	/** The operator's stated reason, when one was given. */
	reason?: string;
}

/** What an operator decision rested on (`RefundMoneyDecision.basis`, `RefundDecision.basis`). */
export type RefundDecisionBasis = "partial" | "dispute" | "omitted";

/**
 * The one money state of a refund ID (round 20, engine review: it replaces the separate dispute,
 * decision, contested-failure, omission and acknowledgement fields that each path patched in part).
 * Every path reads a refund through `refundView`, which applies this state to the provider's
 * evidence, and changes it in one place: the reducer (`reduceFacts`, with `transitionRefund` in `money-state.ts`, round 21) for
 * provider reads, attached orders, webhooks and `verify-refunds`, and the operator paths
 * (`resolve-refund`, and the acknowledgement of a lift) through the same helpers.
 *
 * Round 21 (freeze and decide): automatic paths handle only consistent evidence. The first
 * contradiction on the refund (`contradictsEvidence` in `money-state.ts`: opposite final states on
 * any path, copies inside one write included; a failure whose amount does not account for the claim;
 * evidence beyond what an operator decided) freezes it as a dispute, and only an operator decides it.
 *
 * - `floorMinor`: money durably settled, what the refund callbacks announced. It never decreases. It
 *   rises with a success consistent evidence books (outside a dispute, and never past an operator's
 *   decision), or with an operator decision. Never with a read during a dispute.
 * - `claimMinor`: the largest credible claim, at least the floor: the most any live report asked for
 *   or reported settled, a success first seen during a dispute included. What lies above the floor
 *   and above any decided claim is reserved while unresolved.
 * - `generation`: changes whenever the claim grows, the floor changes, a dispute is raised or
 *   decided. An operator decision names the generation it decided (`resolve-refund`); an omission is
 *   bound to the generation it saw.
 */
export interface RefundMoney {
	floorMinor: number;
	claimMinor: number;
	generation: string;
	/**
	 * The refund's evidence contradicted itself (round 21): the order is blocked for refunds and voids
	 * (`orderBlock`), the floor stays settled and the rest of the claim above the decided claim is
	 * reserved. Nothing is released, no terminal callback is owed and no success counts toward the
	 * floor, whatever reads arrive; a read may only raise the claim (a new generation). Only an
	 * operator decides it (`resolve-refund` naming this generation). A lift of a discrepancy block
	 * never resolves it.
	 */
	disputed?: true;
	/**
	 * The claim an operator's decision covered (on a dispute or an omitted reservation). The floor
	 * settles it and the rest of it is released. Evidence beyond it (a success above the floor, a claim
	 * above it, a failure contradicting a settled floor) disputes the refund again; the decided part
	 * stays decided, so only money claimed above it is reserved.
	 */
	resolvedMinor?: number;
	/** The latest operator decision on this refund (`RefundMoneyDecision`). */
	decision?: RefundMoneyDecision;
	/** A complete read planned with this open refund known no longer showed it (`RefundOmission`). */
	omitted?: RefundOmission;
	/** An operator acknowledged this settled refund as unshown (`RefundAcknowledgement`). */
	acknowledged?: RefundAcknowledgement;
}

/**
 * An operator's decision on a refund (`resolve-refund`), as the money state applies it. `partial`
 * (P6): the provider treats a partial success as final; it releases the rest of the claim it covered
 * only while the recorded success is exactly `settledMinor`, and never moves the floor. `dispute` and
 * `omitted`: the operator states what a disputed or omitted refund settled; the floor becomes that
 * amount and the claim it covered is resolved. Repeating a decision for the same covered claim
 * changes nothing; a decision covering a larger claim extends it, audited (round 22: a `partial`
 * extension names the larger claim's generation; repeated without one it is a retry).
 */
export interface RefundMoneyDecision {
	settledMinor: number;
	/** The claim the decision covered, in minor units. */
	coveredMinor: number;
	basis: RefundDecisionBasis;
	/** The money generation the operator decided on. */
	generation: string;
	/** Earlier `partial` amounts this one corrected, oldest first. Kept for audit; release nothing. */
	superseded?: number[];
}

/**
 * A reconciliation pass complete as a whole (every read of it, round 21 blocker 7), planned with this
 * open refund known at this claim and generation, did not show it (round 19, important 2; round 20,
 * blocker 8). Releases nothing on its own: it lets an operator record that the confirmed claim settled
 * the floor (`resolve-refund`, basis `omitted`, naming this generation), and only while the claim and
 * generation are still the ones the read saw.
 */
export interface RefundOmission {
	/** ISO 8601. */
	observedAt: string;
	claimMinor: number;
	generation: string;
}

/**
 * An operator's lift acknowledged this settled refund as unshown (F11-1): the lift
 * (`DiscrepancyResolution.id`) and the settled amount it covered, capped at the amount the hold
 * reviewed for this ID (round 20, blocker 7). Money booked above it is expected of complete reads
 * again.
 */
export interface RefundAcknowledgement {
	resolution: string;
	amountMinor: number;
}

/**
 * An operator's audited `resolve-refund` decision (round 19): the call's `id`, who (`actor`), when,
 * the refund, the settled amount stated, the claim it covered (`requestedMinor`), its basis, and the
 * money generation of a disputed refund it settled. Not evidence: the money state's rules decide what
 * it releases.
 */
export interface RefundDecision {
	/** Unique per call (a UUID). */
	id: string;
	actor: string;
	/** ISO 8601. */
	decidedAt: string;
	refundId: string;
	settledMinor: number;
	requestedMinor: number;
	basis: RefundDecisionBasis;
	/** With basis `dispute`: the dispute generation decided. */
	dispute?: string;
	/** With basis `omitted` (round 21): the omission's generation decided. */
	omission?: string;
	/** The earlier final amount this decision corrected. */
	previousSettledMinor?: number;
}

/**
 * An operator's audited `resolve-capture` decision (round 21): the call's `id`, who, when, the
 * capture, the gross capture stated, the disputed range and generation it decided, and the amount the
 * order booked before (a decision below it is a `correction`: the order's captured total goes down,
 * and the capture callback it owes carries `correction: true`).
 */
export interface CaptureDecision {
	id: string;
	actor: string;
	/** ISO 8601. */
	decidedAt: string;
	captureId: string;
	capturedMinor: number;
	provenMinor: number;
	claimedMinor: number;
	generation: string;
	previousBookedMinor: number;
	correction?: true;
	/**
	 * The decision rejected the provider's evidence (round 25, engine blocker 3): every copy claimed
	 * more than the order can capture (`ceilingMinor`), or (round 26, engine blocker 3) settled refunds
	 * alone needed more than any copy claimed. Since round 26 a rejection books exactly the refund floor;
	 * a verified gross capture is a later amendment. `provenMinor` and `claimedMinor` keep the rejected
	 * range.
	 */
	rejectedEvidence?: true;
	/**
	 * On a rejection (round 27, engine blocker 4): every distinct value it rejected
	 * (`CaptureDecisionState.rejectedMinor`). Absent on rejections recorded before round 27, whose
	 * rejected range's ends stand for it (`rejectionLineage`).
	 */
	rejectedMinor?: number[];
	/** The decision this amendment superseded (`amend-capture`, round 25, engine important 6). */
	amends?: string;
	/** Why the operator amended the capture or rejected the evidence, as they stated it. */
	reason?: string;
	/** On an amendment or a rejection: what the order's refunds needed from the capture then. */
	refundFloorMinor?: number;
	/** On an amendment or a rejection: the most the capture could book beside the order's others. */
	ceilingMinor?: number;
}

export interface VoidEntry {
	kind: "voided";
	id: string;
	/** The reversal's explicit amount. Absent: only status-only reports, a reversal of the rest. */
	amountMinor?: number;
}

export type LedgerEntry = CaptureEntry | RefundEntry | VoidEntry;

/** What the merchant has been told about the order's reversals, as one booked total. */
export interface VoidAnnouncement {
	/** The booked void total the last `voided` callback reported. */
	total: number;
	/** How many `voided` callbacks the order owed so far; each callback ID carries its number. */
	count: number;
}

/**
 * A provider read the engine rejected because its money did not add up (operations beyond the
 * capture, totals that contradict the operations, an adapter's typed discrepancy). While it stands
 * no refund or void is dispatched (P8).
 *
 * Clearing is bound to the block's identity, never to a clock. Every raise mints a new `generation`
 * and adds the native IDs the rejected observation needs explained (`refundIds`, `voidIds`). A
 * reconciliation clears the block only when it planned its reads from a row that already carried
 * this generation, verified every required ID in that pass, read nothing incomplete or
 * contradictory, and finds the same generation still standing at its guarded write
 * (`reduceFacts`, `clearsDiscrepancy`).
 */
export interface Discrepancy {
	reason: string;
	/** When the block was last raised (ISO 8601). Informational: no clock decides when it clears. */
	observedAt: string;
	/**
	 * Unique per raise. A read clears the block only if it planned against this generation and the
	 * same generation still stands when it writes; a newer raise (or the first one) never matches a
	 * read planned without it.
	 */
	generation: string;
	/**
	 * Refunds the rejected observations need explained: every refund that reported live money in
	 * them (from the snapshot or from a refund's own read), and every refund whose own read threw the
	 * discrepancy. A clearing pass reads each again on its own (or, for a provider that cannot read
	 * refunds individually, finds it in a complete snapshot), so a lagging list never clears what an
	 * earlier observation saw.
	 */
	refundIds?: string[];
	/**
	 * Reversals the rejected observations reported. No provider reads a void on its own, so a
	 * clearing pass must find each in a complete snapshot.
	 */
	voidIds?: string[];
	/**
	 * The money the rejected observations saw for each required refund, by native ID and by source
	 * (the refund's own read, or a list entry or identity lookup). A required refund is covered only
	 * by evidence that accounts for this money (`coversDiscrepancy`): a readable ID alone is not
	 * enough, since an older version of the record may answer `unknown` with nothing in it. A refund
	 * required without money (its own read threw the discrepancy) has no entry here.
	 */
	refundEvidence?: Record<string, RetainedRefundEvidence>;
	/**
	 * The largest explicit amount the rejected observations reported for each required reversal
	 * (round 11 I6). A clearing pass's complete snapshot must list the reversal with at least this
	 * amount: an ID alone does not account for the money a rejected read saw.
	 */
	voidEvidence?: Record<string, number>;
	/**
	 * Money provider reads reported refunded or voided beyond the operations they listed (round 13),
	 * per kind (`UnexplainedHold`). Only an operator's lift clears a block that holds any (round 14):
	 * a pass that covers everything else drops the other requirements and leaves this standing.
	 */
	unexplained?: UnexplainedMoney;
	/**
	 * Settled refunds the ledger books that a complete order read no longer shows (F11-1,
	 * `UnshownHold`). Like unexplained money, an ordinary clearing pass leaves it standing; it goes
	 * when a complete read shows every refund it expected again, or with an operator's lift, which
	 * acknowledges the refunds it names.
	 */
	unshown?: UnshownHold;
	/**
	 * Captures whose copies disagreed on the gross amount (round 20, engine blocker 1:
	 * `PaymentProviderError.captures`), by native capture ID (`DisputedCapture`). Round 21 (freeze and
	 * decide): while the capture stands here, no path books more of it than what every copy proved
	 * (checked against the committing row), refundable money counts no more than that (a capture booked
	 * higher before the dispute keeps its booking, but not its capacity), and capture callbacks never
	 * announce more. It clears automatically only when a complete pass planned against the block
	 * reports the capture corroborated by both of the provider's sources at exactly `provenMinor`
	 * (`PaymentOrderState.corroboratedCaptures`) and the order books exactly that amount; otherwise an
	 * operator states the gross capture (`resolve-capture`). A lift never clears it.
	 */
	captures?: Record<string, DisputedCapture>;
}

/**
 * A capture whose copies disagreed (`Discrepancy.captures`): the gross amount every copy supports
 * (`provenMinor`, the smallest) and the largest any copy claimed (`claimedMinor`).
 */
export interface DisputedCapture {
	provenMinor: number;
	claimedMinor: number;
	/**
	 * Changes whenever the range widens (round 21), the observed values change, or what the order books
	 * for the capture changes while it is disputed (round 27, engine blocker 2). `resolve-capture` names
	 * it. Absent on a capture a round-20 block recorded: the block's own generation stands for it
	 * (`captureGeneration`).
	 */
	generation?: string;
	/**
	 * Every distinct gross capture the dispute observed, ascending (round 27, engine blocker 4): each copy
	 * of every typed conflict that joined it, and every report that arrived while it stood. Kept through
	 * to the decision: a rejection rejects exactly these values. Absent on a dispute recorded before
	 * round 27, which stands for its two ends (`observedOf`).
	 */
	observedMinor?: number[];
}

/** The distinct values dispute `capture` observed (`DisputedCapture.observedMinor`). */
export function observedOf(
	capture: Pick<DisputedCapture, "provenMinor" | "claimedMinor" | "observedMinor">,
): number[] {
	return capture.observedMinor ?? distinctMinor([capture.provenMinor, capture.claimedMinor]);
}

/** The generation an operator decision on a disputed capture names (`DisputedCapture.generation`). */
export function captureGeneration(
	block: Pick<Discrepancy, "generation">,
	capture: DisputedCapture,
): string {
	return capture.generation ?? block.generation;
}

/**
 * Settled refunds the ledger books that a complete provider read did not show (live sandbox round 11,
 * F11-1): an ID the read omits, or shows with less settled money (a smaller success, a failure), and
 * the shortfall of the read's settled refunded total against what the ledger books.
 *
 * - `refundIds`: the settled refunds a complete read omitted or showed short, every raise joined.
 * - `shortfallMinor`: the largest shortfall a raising read showed: the settled refund money the
 *   ledger books for the refunds the read was expected to show, less the money the read accounted
 *   for (its settled refunds, and a booked success it still shows pending at the same amount, which a
 *   lagging read may do).
 * - `raisedAt`: when it was last raised. Informational.
 *
 * Booked facts are never retracted: overstated refunds only understate what may still be refunded.
 * The operator checks the provider (`verify-refunds` reports each ID's own read, a refund the provider
 * does not know as `unreadable`) and lifts the block (`resolve-discrepancy`); the lift acknowledges
 * the refunds it names (`RefundMoney.acknowledged`, capped at the amount the hold reviewed for each:
 * `amountsMinor`), so a later read that omits them at that amount raises nothing.
 */
export interface UnshownHold {
	refundIds: string[];
	shortfallMinor: number;
	/** ISO 8601. */
	raisedAt: string;
	/**
	 * The settled amount the raising reads expected of each named refund (round 20, blocker 7), the
	 * largest of every raise: what an operator's lift reviewed for it. The lift acknowledges at most
	 * this much; money a refund booked beyond it while the lift ran is expected of reads again.
	 */
	amountsMinor?: Record<string, number>;
}

/** Unexplained money a block holds (`Discrepancy.unexplained`), per kind. */
export interface UnexplainedMoney {
	refunds?: UnexplainedHold;
	voids?: UnexplainedHold;
}

/**
 * One kind of money provider reads reported beyond the operations they listed (round 13). Raised by
 * every read whose totals reach the engine (an accepted snapshot in its own write, a rejected one in
 * the block's write, a typed error's `unexplained`), and only ever raised:
 *
 * - `requiredMinor`: the money of this kind the ledger had booked once the raising read's listed
 *   operations were applied, plus the amount that read could not explain: what the operator checks
 *   the provider's record against. A read cannot say which booked refund (if any) its unexplained
 *   total includes, so the hold assumes none. Capped at `Number.MAX_SAFE_INTEGER`, so an impossible
 *   report always persists (round 14).
 * - `unexplainedMinor`: the amount the raising read could not explain. Held against new refunds and
 *   voids while the block stands (`heldUnexplained`).
 * - `exceedsCeiling`: the exact requirement is more than the order can ever hold (above its amount,
 *   or beyond exact integer range): an impossible provider total.
 * - `raisedAt`: when `requiredMinor` last rose. Informational.
 *
 * No read clears it on its own (round 14): neither amounts nor creation times can tell which money a
 * later read explains, so only the operator's audited lift (`resolve-discrepancy`) does.
 */
export interface UnexplainedHold {
	requiredMinor: number;
	unexplainedMinor: number;
	exceedsCeiling?: true;
	/** ISO 8601. */
	raisedAt: string;
}

/**
 * What one source reported for a required refund (P8), joined like the ledger joins reports: the
 * strongest report (a success over an open state, then the larger amount), and, beside a success,
 * the largest open request from the same source (round 11 B3). Both are kept independently, whatever
 * their amounts (round 13 B4): a success that later proves disputed (an operator settles the refund
 * below it) never erases the request it appeared to cover.
 */
export interface RetainedRefundMoney {
	state: "succeeded" | "pending" | "unknown";
	amountMinor: number;
	/**
	 * Only beside a `succeeded` state: the largest open report from this source, whatever its amount.
	 * `unknown` once any open report from this source said unknown.
	 */
	open?: { state: "pending" | "unknown"; amountMinor: number };
}

/**
 * What a rejected observation saw for one required refund. `detail`: the provider's own record of
 * the refund (`fetchRefund`, or a command's reply). `list`: an order snapshot's entry or an identity
 * lookup (`findRefund`), which can lag the record in membership, state and amount.
 */
export interface RetainedRefundEvidence {
	detail?: RetainedRefundMoney;
	list?: RetainedRefundMoney;
	/**
	 * An operator's `resolve-refund` decision for a refund only this block knows (round 11 I5): the
	 * provider treats it as final once it settled exactly this amount. Not evidence. The write that
	 * clears the block carries it onto the refund's money state (`RefundMoney.decision`, basis
	 * `partial`), where the ledger's exact-match rule decides whether it releases anything.
	 */
	finalSettled?: number;
	/** With `finalSettled`: the request the decision covered (round 19, `FinalDecisionScope`). */
	finalSettledRequestedMinor?: number;
	/** Earlier block-held decisions this one corrected, oldest first; carried for audit like it. */
	supersededFinalSettled?: number[];
	/**
	 * With `finalSettled`: the extension token the decision was last made under (round 24, engine
	 * blocker 3: `partialExtensionToken`). The write that clears the block records it as the landed
	 * decision's generation, so an exact retry of that call still answers `unchanged`.
	 */
	finalSettledScope?: string;
}

/**
 * The order's provider discovery was incomplete (`PaymentOrderState.incomplete`): a refund the
 * provider records may be missing from the ledger, so the order stays scheduled (`needsReconcile`).
 * Not provider evidence, and it limits no spending (unexplained money is held by a discrepancy block,
 * `Discrepancy.unexplained`). Every write that records an incomplete observation records it, the
 * block's write for a rejected one included (round 13 B2), and so does a refund recovery whose lookup
 * did not return the order it searched (round 13 B1).
 *
 * One complete read is not enough to drop it (round 11 I1): a list that recovers from an outage can
 * still lag, and answer an empty final page before a new refund appears. The first complete pass
 * planned against the marker's generation records `confirmedAt`; a later complete pass planned
 * against the same generation, with this very `confirmedAt` on the row it planned from and a provider
 * read that started at least `DISCOVERY_CONFIRM_MS` after it, clears the marker (round 12 B2: the
 * start of the read, not the commit of the write, so a stale pass that commits late cannot). An
 * incomplete pass mints a new generation when it raises the marker or withdraws a confirmation, so a
 * complete read planned before it can neither confirm nor clear; otherwise it changes nothing, so
 * repeated incomplete reads write nothing and the sweeper backs off. A void or cancel command's
 * verifying read raises it too when its snapshot is incomplete (round 12 I2).
 */
export interface IncompleteRead {
	generation: string;
	/** When the marker was raised (ISO 8601). Informational. */
	observedAt: string;
	/** When a complete read planned against this generation first came back (ISO 8601). */
	confirmedAt?: string;
}

/** What one required refund's clearing read said, beside what the block retained for it. */
export interface ResolvedRefund {
	id: string;
	/** The money the block retained for the refund, by source (`RetainedRefundEvidence`). */
	retained: Pick<RetainedRefundEvidence, "detail" | "list">;
	/** The read the operator accepted instead: the refund's own read, or its complete-snapshot entry. */
	read: { state: PaymentRefundState; amountMinor: number };
}

/** What one required reversal's clearing snapshot listed, beside the amount the block retained. */
export interface ResolvedVoid {
	id: string;
	retainedMinor: number;
	readMinor: number;
}

/** A required refund the capacity cap covered: its read reached the capacity, not the retained success. */
export interface CappedRefund extends ResolvedRefund {
	capacityMinor: number;
}

/** Unexplained money a clearing read did not account for, per kind: required against counted. */
export interface UnexplainedShortfall {
	requiredMinor: number;
	countedMinor: number;
}

/**
 * An operator's audited resolution of a discrepancy block (`resolve-discrepancy`, rounds 12 and 13):
 * the call's own `id`, the authenticated admin (`actor`), the block's generation and reason, the
 * operator's reason, when, every required ID whose fresh read did not account for the money the block
 * retained (`refunds`, `voids`), the unexplained money it did not list (`unexplained`), and the
 * required refunds the capacity cap covered (`capped`). `covered`: the read covered everything by
 * ordinary proof, so nothing was waived. Not evidence: it records why a block whose reads were complete
 * and consistent was lifted. It moved no money on the operator's word: the same write booked the fresh
 * read, kept every open request the block retained, and applied the operator decisions it held.
 */
export interface DiscrepancyResolution {
	/** Unique per call (a UUID), so concurrent callers can tell whose write landed. */
	id: string;
	generation: string;
	blockReason: string;
	reason: string;
	/** The authenticated admin user's ID. */
	actor: string;
	/** ISO 8601. */
	resolvedAt: string;
	covered?: true;
	refunds?: ResolvedRefund[];
	voids?: ResolvedVoid[];
	capped?: CappedRefund[];
	unexplained?: { refunds?: UnexplainedShortfall; voids?: UnexplainedShortfall };
	/** The adapter's reason when the operator's fresh read was bounded (`incompleteKind: "limit"`). */
	partialRead?: string;
	/**
	 * The unshown-refund hold the lift acknowledged (F11-1, `Discrepancy.unshown`): the refunds it
	 * named, now acknowledged on each refund's money state (`RefundMoney.acknowledged`), and its
	 * shortfall.
	 */
	unshown?: { refundIds: string[]; shortfallMinor: number };
	/**
	 * Disputed captures the lift left standing (round 21): a lift never decides a capture, so the block
	 * stays on them until `resolve-capture` (or a corroborated read) settles each.
	 */
	captures?: Record<string, DisputedCapture>;
}

/**
 * What one refund ID an operator's `verify-refunds` call named came to (round 17): `booked`, its own
 * provider read (`fetchRefund`) was checked against this order and recorded in the call's write, with
 * the state and amount it showed; `inconclusive` (round 18), the read passed the checks but showed no
 * money and no failure, so nothing was recorded (`state` and `amountMinor` say what it showed);
 * `unreadable`, the read failed (an adapter's refusal that is not about identity included);
 * `foreign`, the read answered for another refund, order, currency or merchant account (the engine's
 * checks or the adapter's identity refusal). Only `booked` moved anything into the ledger.
 */
export interface VerifiedRefund {
	id: string;
	outcome: "booked" | "inconclusive" | "unreadable" | "foreign";
	state?: PaymentRefundState;
	amountMinor?: number;
}

/**
 * An operator's audited `verify-refunds` call (round 17): the call's own `id`, the authenticated admin
 * (`actor`), when, the operator's optional reason, and each named refund's outcome. Not evidence on
 * its own: the provider's own reads it lists as `booked` are, and the same write recorded them as any
 * reconciliation would. It moved no money: nothing is dispatched.
 */
export interface RefundVerification {
	/** Unique per call (a UUID). */
	id: string;
	/** The authenticated admin user's ID. */
	actor: string;
	/** ISO 8601. */
	verifiedAt: string;
	reason?: string;
	refunds: VerifiedRefund[];
}

export interface Ledger {
	/** The provider's latest accepted non-money status (`authorised`, `declined`...). */
	status?: CanonicalStatus;
	/** The provider closed the payment. Durable: once reported, it holds whatever arrives later. */
	closed?: true;
	/** By ledger key (`core/ledger.ts`): provider, kind and native ID. */
	entries: Record<string, LedgerEntry>;
	announcedVoid?: VoidAnnouncement;
	discrepancy?: Discrepancy;
	incompleteRead?: IncompleteRead;
	/** Blocks an operator resolved (`DiscrepancyResolution`), oldest first. Append-only audit. */
	discrepancyResolutions?: DiscrepancyResolution[];
	/** Operators' `verify-refunds` calls (`RefundVerification`), oldest first. Append-only audit. */
	refundVerifications?: RefundVerification[];
	/** Operators' `resolve-refund` decisions (`RefundDecision`), oldest first. Append-only audit. */
	refundDecisions?: RefundDecision[];
	/** Operators' `resolve-capture` decisions (`CaptureDecision`), oldest first. Append-only audit. */
	captureDecisions?: CaptureDecision[];
	/**
	 * Operators' refund ownership decisions (`RefundOwnershipDecision`, round 29), oldest first.
	 * Append-only audit; each refund's latest decision is also on its entry (`RefundEntry.owner`).
	 */
	refundOwnership?: RefundOwnershipDecision[];
}

// ---------------------------------------------------------------------------------------------
// Parsing

function optionalIdentityField(value: unknown): boolean {
	return value === undefined || value === null || (typeof value === "string" && value.length > 0);
}

function validIdentity(value: Record<string, unknown>): boolean {
	return (
		optionalIdentityField(value.requestKey) &&
		optionalIdentityField(value.reference) &&
		validKeyObserved(value) &&
		validRequestKeys(value)
	);
}

/**
 * `Identity.requestKeys` (round 28): absent, or beside `requestKey: null`, a list of distinct
 * non-empty keys in ascending order, each with `observed` absent or `true`.
 */
function validRequestKeys(value: Record<string, unknown>): boolean {
	const keys = value.requestKeys;
	if (keys === undefined) return true;
	if (value.requestKey !== null || !Array.isArray(keys) || keys.length === 0) return false;
	let previous: string | undefined;
	for (const reported of keys) {
		if (!isRecord(reported) || typeof reported.key !== "string" || reported.key.length === 0)
			return false;
		if (reported.observed !== undefined && reported.observed !== true) return false;
		if (Object.keys(reported).some((field) => field !== "key" && field !== "observed"))
			return false;
		if (previous !== undefined && reported.key <= previous) return false;
		previous = reported.key;
	}
	return true;
}

/** `Identity.keyObserved`: absent, or `true` beside a string request key (round 27). */
function validKeyObserved(value: Record<string, unknown>): boolean {
	return (
		value.keyObserved === undefined ||
		(value.keyObserved === true && typeof value.requestKey === "string")
	);
}

function optionalString(value: unknown): boolean {
	return value === undefined || (typeof value === "string" && value.length > 0);
}

function money(value: unknown): value is number {
	return Number.isSafeInteger(value) && Number(value) >= 0;
}

function optionalMoney(value: unknown): boolean {
	return value === undefined || money(value);
}

function validEvidence(value: unknown): boolean {
	return (
		value === undefined || (isRecord(value) && money(value.amountMinor) && validIdentity(value))
	);
}

/**
 * The provider's own success report of a refund whose stored `succeeded` is the settled figure
 * (round 24, N13-4: `StoredRefundEntry.reported`). Only beside a money state, which is what can make
 * the two differ.
 */
function validReported(value: unknown, state: unknown): boolean {
	if (value === undefined) return true;
	return (
		isRecord(value) &&
		state !== undefined &&
		Object.keys(value).every((key) => key === "succeeded") &&
		validEvidence(value.succeeded)
	);
}

function validReport(value: unknown): boolean {
	return (
		isRecord(value) &&
		money(value.amountMinor) &&
		optionalString(value.requestKey) &&
		optionalString(value.reference) &&
		validKeyObserved(value)
	);
}

/** `RefundEntry.owner` (round 29): absent, or a command ID or null, an optional key and a time. */
function validOwner(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			(value.commandId === null || nonEmptyString(value.commandId)) &&
			(value.requestKey === undefined || nonEmptyString(value.requestKey)) &&
			nonEmptyString(value.decidedAt))
	);
}

/** One `Ledger.refundOwnership` record (round 29). */
function validOwnership(value: unknown): boolean {
	return (
		isRecord(value) &&
		nonEmptyString(value.id) &&
		nonEmptyString(value.actor) &&
		nonEmptyString(value.decidedAt) &&
		Array.isArray(value.refundIds) &&
		value.refundIds.length > 0 &&
		value.refundIds.every(nonEmptyString) &&
		(value.commandId === null || nonEmptyString(value.commandId)) &&
		(value.requestKey === undefined || nonEmptyString(value.requestKey)) &&
		Array.isArray(value.overruledKeys) &&
		value.overruledKeys.every(nonEmptyString) &&
		(value.reason === undefined || typeof value.reason === "string")
	);
}

function validRequest(value: unknown): boolean {
	return (
		value === undefined ||
		value === null ||
		(isRecord(value) &&
			typeof value.key === "string" &&
			value.key.length > 0 &&
			(value.reference === undefined || typeof value.reference === "string") &&
			(value.inferred === undefined || value.inferred === true))
	);
}

const DECISION_BASES: ReadonlySet<unknown> = new Set(["partial", "dispute", "omitted"]);

function nonEmptyString(value: unknown): boolean {
	return typeof value === "string" && value.length > 0;
}

/** An operator decision as the money state keeps it (`RefundMoneyDecision`). */
function validMoneyDecision(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			money(value.settledMinor) &&
			money(value.coveredMinor) &&
			DECISION_BASES.has(value.basis) &&
			(value.basis !== "partial" || Number(value.settledMinor) > 0) &&
			nonEmptyString(value.generation) &&
			(value.superseded === undefined ||
				(Array.isArray(value.superseded) &&
					value.superseded.length > 0 &&
					value.superseded.every((amount) => money(amount)))))
	);
}

/** A refund's money state (`RefundMoney`), as stored: the floor never above the claim. */
function validRefundMoney(value: unknown): boolean {
	if (value === undefined) return true;
	if (!isRecord(value)) return false;
	const { omitted, acknowledged } = value;
	return (
		money(value.floorMinor) &&
		money(value.claimMinor) &&
		Number(value.floorMinor) <= Number(value.claimMinor) &&
		nonEmptyString(value.generation) &&
		(value.disputed === undefined || value.disputed === true) &&
		optionalMoney(value.resolvedMinor) &&
		validMoneyDecision(value.decision) &&
		// Round 20's recorded contradiction is refused, never dropped: round 21 freezes such a refund as
		// a dispute instead, and dropping the record could release what it held for review.
		value.contradiction === undefined &&
		(omitted === undefined ||
			(isRecord(omitted) &&
				nonEmptyString(omitted.observedAt) &&
				money(omitted.claimMinor) &&
				nonEmptyString(omitted.generation))) &&
		(acknowledged === undefined ||
			(isRecord(acknowledged) &&
				nonEmptyString(acknowledged.resolution) &&
				money(acknowledged.amountMinor)))
	);
}

function validEntry(key: string, entry: unknown): boolean {
	if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) return false;
	if (!key.endsWith(`:${entry.kind}:${entry.id}`)) return false;
	switch (entry.kind) {
		case "captured":
			return (
				money(entry.amountMinor) &&
				optionalMoney(entry.announced) &&
				(entry.decision === undefined ||
					(isRecord(entry.decision) &&
						money(entry.decision.amountMinor) &&
						money(entry.decision.coveredMinor) &&
						Number(entry.decision.amountMinor) <= Number(entry.decision.coveredMinor) &&
						nonEmptyString(entry.decision.generation) &&
						optionalMoney(entry.decision.reviewedMinor) &&
						(entry.decision.rejectedMinor === undefined ||
							(Array.isArray(entry.decision.rejectedMinor) &&
								entry.decision.rejectedMinor.every(money))))) &&
				(entry.corrections === undefined ||
					(Number.isSafeInteger(entry.corrections) && Number(entry.corrections) > 0)) &&
				(entry.revision === undefined ||
					(Number.isSafeInteger(entry.revision) && Number(entry.revision) > 0)) &&
				(entry.movements === undefined ||
					(Number.isSafeInteger(entry.movements) && Number(entry.movements) > 0)) &&
				(entry.confirmation === undefined ||
					(isRecord(entry.confirmation) &&
						money(entry.confirmation.amountMinor) &&
						Number.isSafeInteger(entry.confirmation.revision) &&
						Number(entry.confirmation.revision) > 0 &&
						nonEmptyString(entry.confirmation.confirmedAt)))
			);
		case "voided":
			return optionalMoney(entry.amountMinor);
		case "refunded": {
			const { open, failed, announced } = entry;
			return (
				validEvidence(open) &&
				(open === undefined ||
					(isRecord(open) && (open.state === "pending" || open.state === "unknown"))) &&
				validEvidence(entry.succeeded) &&
				validReported(entry.reported, entry.money) &&
				(failed === undefined ||
					(Array.isArray(failed) && failed.length > 0 && failed.every(validReport))) &&
				validRequest(entry.request) &&
				validOwner(entry.owner) &&
				validRefundMoney(entry.money) &&
				// Round 19's separate dispute, decision, omission and acknowledgement fields are refused,
				// never migrated (round 20 replaced them with `money`): dropping one could release money.
				entry.finalSettled === undefined &&
				entry.finalSettledFor === undefined &&
				entry.supersededFinalSettled === undefined &&
				entry.disputed === undefined &&
				entry.contestedFailed === undefined &&
				entry.unshownAcknowledged === undefined &&
				entry.omittedAt === undefined &&
				(announced === undefined ||
					(isRecord(announced) &&
						(announced.pending === undefined || announced.pending === true) &&
						optionalMoney(announced.succeeded) &&
						optionalMoney(announced.failed)))
			);
		}
		default:
			return false;
	}
}

function validIds(value: unknown): boolean {
	return (
		value === undefined ||
		(Array.isArray(value) && value.every((id) => typeof id === "string" && id.length > 0))
	);
}

function positiveMoney(value: unknown): boolean {
	return money(value) && Number(value) > 0;
}

function validRetainedMoney(value: unknown): boolean {
	if (value === undefined) return true;
	if (!isRecord(value)) return false;
	const { state, amountMinor, open } = value;
	return (
		(state === "succeeded" || state === "pending" || state === "unknown") &&
		positiveMoney(amountMinor) &&
		(open === undefined ||
			(state === "succeeded" &&
				isRecord(open) &&
				(open.state === "pending" || open.state === "unknown") &&
				positiveMoney(open.amountMinor)))
	);
}

function validRefundEvidence(value: unknown, refundIds: unknown): boolean {
	if (value === undefined) return true;
	if (!isRecord(value) || !Array.isArray(refundIds)) return false;
	return Object.entries(value).every(
		([id, evidence]) =>
			refundIds.includes(id) &&
			isRecord(evidence) &&
			(evidence.detail !== undefined || evidence.list !== undefined) &&
			validRetainedMoney(evidence.detail) &&
			validRetainedMoney(evidence.list) &&
			(evidence.finalSettled === undefined
				? evidence.finalSettledRequestedMinor === undefined
				: positiveMoney(evidence.finalSettled) && money(evidence.finalSettledRequestedMinor)) &&
			(evidence.supersededFinalSettled === undefined ||
				(evidence.finalSettled !== undefined &&
					Array.isArray(evidence.supersededFinalSettled) &&
					evidence.supersededFinalSettled.length > 0 &&
					evidence.supersededFinalSettled.every(positiveMoney))) &&
			(evidence.finalSettledScope === undefined ||
				(evidence.finalSettled !== undefined && nonEmptyString(evidence.finalSettledScope))),
	);
}

function validVoidEvidence(value: unknown, voidIds: unknown): boolean {
	if (value === undefined) return true;
	if (!isRecord(value) || !Array.isArray(voidIds)) return false;
	return Object.entries(value).every(
		([id, amount]) => voidIds.includes(id) && positiveMoney(amount),
	);
}

function validIncompleteRead(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			typeof value.generation === "string" &&
			value.generation.length > 0 &&
			typeof value.observedAt === "string" &&
			(value.confirmedAt === undefined || typeof value.confirmedAt === "string") &&
			// A pre-release marker kept spending amounts here: refused, never silently dropped
			// (dropping them would release reserved money).
			value.unexplainedRefundedMinor === undefined &&
			value.unexplainedVoidedMinor === undefined)
	);
}

function validHold(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			positiveMoney(value.requiredMinor) &&
			positiveMoney(value.unexplainedMinor) &&
			Number(value.unexplainedMinor) <= Number(value.requiredMinor) &&
			(value.exceedsCeiling === undefined || value.exceedsCeiling === true) &&
			typeof value.raisedAt === "string" &&
			value.raisedAt.length > 0)
	);
}

function validUnexplained(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			(value.refunds !== undefined || value.voids !== undefined) &&
			validHold(value.refunds) &&
			validHold(value.voids))
	);
}

/** A list of distinct-or-not non-empty refund IDs (possibly empty). */
function refundIdList(value: unknown): boolean {
	return Array.isArray(value) && value.every((id) => typeof id === "string" && id.length > 0);
}

function validUnshown(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			refundIdList(value.refundIds) &&
			positiveMoney(value.shortfallMinor) &&
			typeof value.raisedAt === "string" &&
			value.raisedAt.length > 0 &&
			(value.amountsMinor === undefined ||
				(isRecord(value.amountsMinor) &&
					Object.values(value.amountsMinor).every((amount) => money(amount)))))
	);
}

/** A block's disputed captures (`Discrepancy.captures`): the proven amount never above the claim. */
function validCaptures(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			Object.keys(value).length > 0 &&
			Object.values(value).every(
				(capture) =>
					isRecord(capture) &&
					money(capture.provenMinor) &&
					positiveMoney(capture.claimedMinor) &&
					Number(capture.provenMinor) < Number(capture.claimedMinor) &&
					(capture.generation === undefined || nonEmptyString(capture.generation)) &&
					(capture.observedMinor === undefined ||
						(Array.isArray(capture.observedMinor) && capture.observedMinor.every(money))),
			))
	);
}

/** An operator's audited capture decision (`CaptureDecision`). */
function validCaptureDecision(value: unknown): boolean {
	return (
		isRecord(value) &&
		nonEmptyString(value.id) &&
		nonEmptyString(value.actor) &&
		typeof value.decidedAt === "string" &&
		nonEmptyString(value.captureId) &&
		money(value.capturedMinor) &&
		money(value.provenMinor) &&
		money(value.claimedMinor) &&
		nonEmptyString(value.generation) &&
		money(value.previousBookedMinor) &&
		(value.correction === undefined || value.correction === true) &&
		(value.rejectedEvidence === undefined || value.rejectedEvidence === true) &&
		(value.rejectedMinor === undefined ||
			(Array.isArray(value.rejectedMinor) && value.rejectedMinor.every(money))) &&
		(value.amends === undefined || nonEmptyString(value.amends)) &&
		(value.reason === undefined || nonEmptyString(value.reason)) &&
		(value.refundFloorMinor === undefined || money(value.refundFloorMinor)) &&
		(value.ceilingMinor === undefined || money(value.ceilingMinor))
	);
}

function validShortfall(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) && money(value.requiredMinor) && money(value.countedMinor))
	);
}

const REFUND_STATES: ReadonlySet<unknown> = new Set(["pending", "succeeded", "failed", "unknown"]);

function validResolution(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const {
		id,
		actor,
		covered,
		generation,
		blockReason,
		reason,
		resolvedAt,
		refunds,
		voids,
		capped,
		unexplained,
		partialRead,
		unshown,
		captures,
	} = value;
	const validRefund = (refund: unknown) =>
		isRecord(refund) &&
		typeof refund.id === "string" &&
		refund.id.length > 0 &&
		isRecord(refund.retained) &&
		validRetainedMoney(refund.retained.detail) &&
		validRetainedMoney(refund.retained.list) &&
		isRecord(refund.read) &&
		REFUND_STATES.has(refund.read.state) &&
		money(refund.read.amountMinor);
	const validCapped = (refund: unknown) =>
		validRefund(refund) && isRecord(refund) && money(refund.capacityMinor);
	const validVoid = (entry: unknown) =>
		isRecord(entry) &&
		typeof entry.id === "string" &&
		entry.id.length > 0 &&
		money(entry.retainedMinor) &&
		money(entry.readMinor);
	return (
		typeof id === "string" &&
		id.length > 0 &&
		typeof actor === "string" &&
		actor.length > 0 &&
		(covered === undefined || covered === true) &&
		typeof generation === "string" &&
		generation.length > 0 &&
		typeof blockReason === "string" &&
		typeof reason === "string" &&
		reason.length > 0 &&
		typeof resolvedAt === "string" &&
		(refunds === undefined || (Array.isArray(refunds) && refunds.every(validRefund))) &&
		(voids === undefined || (Array.isArray(voids) && voids.every(validVoid))) &&
		(capped === undefined || (Array.isArray(capped) && capped.every(validCapped))) &&
		(unexplained === undefined ||
			(isRecord(unexplained) &&
				validShortfall(unexplained.refunds) &&
				validShortfall(unexplained.voids))) &&
		(partialRead === undefined || (typeof partialRead === "string" && partialRead.length > 0)) &&
		(unshown === undefined ||
			(isRecord(unshown) && refundIdList(unshown.refundIds) && money(unshown.shortfallMinor))) &&
		validCaptures(captures)
	);
}

const VERIFIED_OUTCOMES: ReadonlySet<unknown> = new Set([
	"booked",
	"inconclusive",
	"unreadable",
	"foreign",
]);

function validVerification(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const { id, actor, verifiedAt, reason, refunds } = value;
	const validRefund = (refund: unknown) =>
		isRecord(refund) &&
		typeof refund.id === "string" &&
		refund.id.length > 0 &&
		VERIFIED_OUTCOMES.has(refund.outcome) &&
		(refund.state === undefined || REFUND_STATES.has(refund.state)) &&
		(refund.amountMinor === undefined || money(refund.amountMinor));
	return (
		typeof id === "string" &&
		id.length > 0 &&
		typeof actor === "string" &&
		actor.length > 0 &&
		typeof verifiedAt === "string" &&
		(reason === undefined || (typeof reason === "string" && reason.length > 0)) &&
		Array.isArray(refunds) &&
		refunds.length > 0 &&
		refunds.every(validRefund)
	);
}

function validDecision(value: unknown): boolean {
	if (!isRecord(value)) return false;
	return (
		typeof value.id === "string" &&
		value.id.length > 0 &&
		typeof value.actor === "string" &&
		value.actor.length > 0 &&
		typeof value.decidedAt === "string" &&
		typeof value.refundId === "string" &&
		value.refundId.length > 0 &&
		money(value.settledMinor) &&
		money(value.requestedMinor) &&
		DECISION_BASES.has(value.basis) &&
		(value.dispute === undefined ||
			(typeof value.dispute === "string" && value.dispute.length > 0)) &&
		(value.omission === undefined || nonEmptyString(value.omission)) &&
		optionalMoney(value.previousSettledMinor)
	);
}

function validLedger(parsed: Record<string, unknown>): boolean {
	const {
		status,
		closed,
		announcedVoid,
		discrepancy,
		incompleteRead,
		discrepancyResolutions,
		refundVerifications,
		refundDecisions,
		captureDecisions,
		refundOwnership,
	} = parsed;
	return (
		isRecord(parsed.entries) &&
		(status === undefined || (typeof status === "string" && isCanonicalStatus(status))) &&
		(closed === undefined || closed === true) &&
		(announcedVoid === undefined ||
			(isRecord(announcedVoid) &&
				Number.isSafeInteger(announcedVoid.total) &&
				Number.isSafeInteger(announcedVoid.count) &&
				Number(announcedVoid.count) > 0)) &&
		(discrepancy === undefined ||
			(isRecord(discrepancy) &&
				typeof discrepancy.reason === "string" &&
				typeof discrepancy.observedAt === "string" &&
				typeof discrepancy.generation === "string" &&
				discrepancy.generation.length > 0 &&
				validIds(discrepancy.refundIds) &&
				validIds(discrepancy.voidIds) &&
				validRefundEvidence(discrepancy.refundEvidence, discrepancy.refundIds) &&
				validVoidEvidence(discrepancy.voidEvidence, discrepancy.voidIds) &&
				validUnexplained(discrepancy.unexplained) &&
				validUnshown(discrepancy.unshown) &&
				validCaptures(discrepancy.captures))) &&
		validIncompleteRead(incompleteRead) &&
		// A pre-release spending bound is refused, never dropped: dropping it would release the money
		// it held (round 13 moved unexplained money onto the discrepancy block).
		parsed.spendingBound === undefined &&
		(discrepancyResolutions === undefined ||
			(Array.isArray(discrepancyResolutions) &&
				discrepancyResolutions.length > 0 &&
				discrepancyResolutions.every(validResolution))) &&
		(refundVerifications === undefined ||
			(Array.isArray(refundVerifications) &&
				refundVerifications.length > 0 &&
				refundVerifications.every(validVerification))) &&
		(refundDecisions === undefined ||
			(Array.isArray(refundDecisions) &&
				refundDecisions.length > 0 &&
				refundDecisions.every(validDecision))) &&
		(captureDecisions === undefined ||
			(Array.isArray(captureDecisions) &&
				captureDecisions.length > 0 &&
				captureDecisions.every(validCaptureDecision))) &&
		(refundOwnership === undefined ||
			(Array.isArray(refundOwnership) &&
				refundOwnership.length > 0 &&
				refundOwnership.every(validOwnership))) &&
		Object.entries(parsed.entries).every(([key, entry]) => validEntry(key, entry))
	);
}

/**
 * Reads the ledger. A ledger the engine cannot read must stop money from moving, never be treated
 * as empty, so any other shape throws, including a row a pre-release build wrote (see the module
 * header).
 */
export function readLedger(value?: string | null): Ledger {
	if (!value) return { entries: {} };
	const parsed: unknown = JSON.parse(value);
	if (!isRecord(parsed) || !validLedger(parsed))
		throw new Error(
			"gcc-payments: invalid money ledger (rows written by a pre-release build are not supported)",
		);
	const ledger = parsed as unknown as Ledger;
	for (const entry of Object.values(ledger.entries))
		if (entry.kind === "refunded") restoreReported(entry as StoredRefundEntry);
	return ledger;
}

/**
 * A refund entry as stored (round 24, N13-4): `succeeded` is what the order books settled for the
 * refund (`refundView`), so a tool that sums the stored entries' `succeeded` agrees with the order's
 * columns. When the provider's own success report differs (a frozen dispute holds its floor below
 * a reported success; an operator's decision settled other than the provider reported), the report
 * itself is kept under `reported` (`reported: {}` when the provider reported no success). Reading
 * the ledger restores the report as the entry's `succeeded`, so every rule sees the provider's
 * evidence exactly as before. Rows written before round 24 carry the report in `succeeded` and no
 * `reported`; they read the same and take this shape on their next write.
 */
interface StoredRefundEntry extends RefundEntry {
	reported?: { succeeded?: RefundEvidence };
}

/** The provider's success report back in `succeeded` (`StoredRefundEntry`). */
function restoreReported(entry: StoredRefundEntry): void {
	const reported = entry.reported;
	if (!reported) return;
	delete entry.reported;
	if (reported.succeeded) entry.succeeded = reported.succeeded;
	else delete entry.succeeded;
}

function identityFields(value: Identity) {
	return {
		...(value.requestKey !== undefined ? { requestKey: value.requestKey } : {}),
		...(value.reference !== undefined ? { reference: value.reference } : {}),
		...(value.keyObserved && typeof value.requestKey === "string"
			? { keyObserved: true as const }
			: {}),
		...(value.requestKey === null && value.requestKeys && value.requestKeys.length > 0
			? {
					requestKeys: value.requestKeys.map((reported) => ({
						key: reported.key,
						...(reported.observed ? { observed: true as const } : {}),
					})),
				}
			: {}),
	};
}

function reportKey(report: FailureReport): string {
	return JSON.stringify([report.amountMinor, report.requestKey ?? null, report.reference ?? null]);
}

/**
 * Failure reports deduplicated and in canonical order, so equal evidence serializes identically. Two
 * reports of the same amount and identity are one report, confirmed when either confirmed its key
 * (round 27: a join, so order and repetition never matter).
 */
function canonicalReports(reports: readonly FailureReport[]): FailureReport[] {
	const unique = new Map<string, FailureReport>();
	for (const report of reports) {
		const key = reportKey(report);
		const prior = unique.get(key);
		const observed =
			report.keyObserved === true &&
			report.requestKey !== undefined &&
			(prior === undefined || prior.keyObserved === true);
		unique.set(key, {
			amountMinor: report.amountMinor,
			...(report.requestKey !== undefined ? { requestKey: report.requestKey } : {}),
			...(report.reference !== undefined ? { reference: report.reference } : {}),
			...(observed ? { keyObserved: true as const } : {}),
		});
	}
	return [...unique.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, report]) => report);
}

/** A refund's money state with a fixed field order (`RefundMoney`). */
function canonicalMoney(value: RefundMoney): RefundMoney {
	const { decision, omitted, acknowledged } = value;
	return {
		floorMinor: value.floorMinor,
		claimMinor: value.claimMinor,
		generation: value.generation,
		...(value.disputed ? { disputed: true as const } : {}),
		...(value.resolvedMinor !== undefined ? { resolvedMinor: value.resolvedMinor } : {}),
		...(decision
			? {
					decision: {
						settledMinor: decision.settledMinor,
						coveredMinor: decision.coveredMinor,
						basis: decision.basis,
						generation: decision.generation,
						...(decision.superseded && decision.superseded.length > 0
							? { superseded: [...decision.superseded] }
							: {}),
					},
				}
			: {}),
		...(omitted
			? {
					omitted: {
						observedAt: omitted.observedAt,
						claimMinor: omitted.claimMinor,
						generation: omitted.generation,
					},
				}
			: {}),
		...(acknowledged
			? {
					acknowledged: {
						resolution: acknowledged.resolution,
						amountMinor: acknowledged.amountMinor,
					},
				}
			: {}),
	};
}

/** Rebuilds each entry with a fixed field order, so equal ledgers serialize identically. */
function canonical(entry: LedgerEntry): LedgerEntry {
	switch (entry.kind) {
		case "captured":
			return {
				kind: "captured",
				id: entry.id,
				amountMinor: entry.amountMinor,
				...(entry.announced !== undefined ? { announced: entry.announced } : {}),
				...(entry.decision
					? {
							decision: {
								amountMinor: entry.decision.amountMinor,
								coveredMinor: entry.decision.coveredMinor,
								generation: entry.decision.generation,
								...(entry.decision.reviewedMinor !== undefined
									? { reviewedMinor: entry.decision.reviewedMinor }
									: {}),
								...(entry.decision.rejectedMinor !== undefined
									? { rejectedMinor: [...entry.decision.rejectedMinor] }
									: {}),
							},
						}
					: {}),
				...(entry.corrections ? { corrections: entry.corrections } : {}),
				...(entry.revision ? { revision: entry.revision } : {}),
				...(entry.confirmation
					? {
							confirmation: {
								amountMinor: entry.confirmation.amountMinor,
								revision: entry.confirmation.revision,
								confirmedAt: entry.confirmation.confirmedAt,
							},
						}
					: {}),
				...(entry.movements ? { movements: entry.movements } : {}),
			};
		case "voided":
			return {
				kind: "voided",
				id: entry.id,
				...(entry.amountMinor !== undefined ? { amountMinor: entry.amountMinor } : {}),
			};
		case "refunded": {
			const { open, succeeded, failed, request, announced } = entry;
			// The stored `succeeded` is the settled figure; a differing provider report is kept beside it
			// (round 24, N13-4: `StoredRefundEntry`).
			const reportedMinor = succeeded?.amountMinor ?? 0;
			const settled = entry.money ? settledMinor(refundView(entry)) : reportedMinor;
			const stored: StoredRefundEntry = {
				kind: "refunded",
				id: entry.id,
				...(open
					? { open: { state: open.state, amountMinor: open.amountMinor, ...identityFields(open) } }
					: {}),
				...(settled > 0
					? {
							succeeded: {
								amountMinor: settled,
								...(succeeded ? identityFields(succeeded) : {}),
							},
						}
					: {}),
				...(settled !== reportedMinor
					? {
							reported: succeeded
								? {
										succeeded: {
											amountMinor: succeeded.amountMinor,
											...identityFields(succeeded),
										},
									}
								: {},
						}
					: {}),
				...(failed && failed.length > 0 ? { failed: canonicalReports(failed) } : {}),
				...(entry.money ? { money: canonicalMoney(entry.money) } : {}),
				...(request === null
					? { request: null }
					: request
						? {
								request: {
									key: request.key,
									...(request.reference !== undefined ? { reference: request.reference } : {}),
									...(request.inferred ? { inferred: true as const } : {}),
								},
							}
						: {}),
				...(announced
					? {
							announced: {
								...(announced.pending ? { pending: true as const } : {}),
								...(announced.succeeded !== undefined ? { succeeded: announced.succeeded } : {}),
								...(announced.failed !== undefined ? { failed: announced.failed } : {}),
							},
						}
					: {}),
				...(entry.owner
					? {
							owner: {
								commandId: entry.owner.commandId,
								...(entry.owner.requestKey !== undefined
									? { requestKey: entry.owner.requestKey }
									: {}),
								decidedAt: entry.owner.decidedAt,
							},
						}
					: {}),
			};
			return stored;
		}
	}
}

export function writeLedger(ledger: Ledger): string | null {
	const keys = Object.keys(ledger.entries).sort();
	if (
		keys.length === 0 &&
		ledger.status === undefined &&
		!ledger.closed &&
		!ledger.announcedVoid &&
		!ledger.discrepancy &&
		!ledger.incompleteRead &&
		!ledger.discrepancyResolutions?.length &&
		!ledger.refundVerifications?.length &&
		!ledger.refundDecisions?.length &&
		!ledger.captureDecisions?.length &&
		!ledger.refundOwnership?.length
	)
		return null;
	const entries: Record<string, LedgerEntry> = {};
	for (const key of keys) {
		const entry = ledger.entries[key];
		if (entry) entries[key] = canonical(entry);
	}
	return JSON.stringify({
		...(ledger.status !== undefined ? { status: ledger.status } : {}),
		...(ledger.closed ? { closed: true } : {}),
		entries,
		...(ledger.announcedVoid
			? { announcedVoid: { total: ledger.announcedVoid.total, count: ledger.announcedVoid.count } }
			: {}),
		...(ledger.discrepancy
			? {
					discrepancy: {
						reason: ledger.discrepancy.reason,
						observedAt: ledger.discrepancy.observedAt,
						generation: ledger.discrepancy.generation,
						...(ledger.discrepancy.refundIds && ledger.discrepancy.refundIds.length > 0
							? { refundIds: [...new Set(ledger.discrepancy.refundIds)].sort() }
							: {}),
						...(ledger.discrepancy.voidIds && ledger.discrepancy.voidIds.length > 0
							? { voidIds: [...new Set(ledger.discrepancy.voidIds)].sort() }
							: {}),
						...canonicalRefundEvidence(ledger.discrepancy.refundEvidence),
						...canonicalVoidEvidence(ledger.discrepancy.voidEvidence),
						...canonicalUnexplained(ledger.discrepancy.unexplained),
						...(ledger.discrepancy.unshown
							? {
									unshown: {
										refundIds: [...new Set(ledger.discrepancy.unshown.refundIds)].sort(),
										shortfallMinor: ledger.discrepancy.unshown.shortfallMinor,
										raisedAt: ledger.discrepancy.unshown.raisedAt,
										...canonicalAmounts(ledger.discrepancy.unshown.amountsMinor),
									},
								}
							: {}),
						...canonicalCaptures(ledger.discrepancy.captures),
					},
				}
			: {}),
		...(ledger.incompleteRead
			? {
					incompleteRead: {
						generation: ledger.incompleteRead.generation,
						observedAt: ledger.incompleteRead.observedAt,
						...(ledger.incompleteRead.confirmedAt !== undefined
							? { confirmedAt: ledger.incompleteRead.confirmedAt }
							: {}),
					},
				}
			: {}),
		...(ledger.discrepancyResolutions?.length
			? { discrepancyResolutions: ledger.discrepancyResolutions.map(canonicalResolution) }
			: {}),
		...(ledger.refundVerifications?.length
			? { refundVerifications: ledger.refundVerifications.map(canonicalVerification) }
			: {}),
		...(ledger.refundDecisions?.length
			? { refundDecisions: ledger.refundDecisions.map(canonicalDecision) }
			: {}),
		...(ledger.captureDecisions?.length
			? { captureDecisions: ledger.captureDecisions.map(canonicalCaptureDecision) }
			: {}),
		...(ledger.refundOwnership?.length
			? { refundOwnership: ledger.refundOwnership.map(canonicalOwnership) }
			: {}),
	});
}

function canonicalOwnership(decision: RefundOwnershipDecision): RefundOwnershipDecision {
	return {
		id: decision.id,
		actor: decision.actor,
		decidedAt: decision.decidedAt,
		refundIds: [...decision.refundIds],
		commandId: decision.commandId,
		...(decision.requestKey !== undefined ? { requestKey: decision.requestKey } : {}),
		overruledKeys: [...decision.overruledKeys],
		...(decision.reason !== undefined ? { reason: decision.reason } : {}),
	};
}

function canonicalCaptureDecision(decision: CaptureDecision): CaptureDecision {
	return {
		id: decision.id,
		actor: decision.actor,
		decidedAt: decision.decidedAt,
		captureId: decision.captureId,
		capturedMinor: decision.capturedMinor,
		provenMinor: decision.provenMinor,
		claimedMinor: decision.claimedMinor,
		generation: decision.generation,
		previousBookedMinor: decision.previousBookedMinor,
		...(decision.correction ? { correction: true as const } : {}),
		...(decision.rejectedEvidence ? { rejectedEvidence: true as const } : {}),
		...(decision.rejectedMinor !== undefined
			? { rejectedMinor: distinctMinor(decision.rejectedMinor) }
			: {}),
		...(decision.amends !== undefined ? { amends: decision.amends } : {}),
		...(decision.reason !== undefined ? { reason: decision.reason } : {}),
		...(decision.refundFloorMinor !== undefined
			? { refundFloorMinor: decision.refundFloorMinor }
			: {}),
		...(decision.ceilingMinor !== undefined ? { ceilingMinor: decision.ceilingMinor } : {}),
	};
}

function canonicalDecision(decision: RefundDecision): RefundDecision {
	return {
		id: decision.id,
		actor: decision.actor,
		decidedAt: decision.decidedAt,
		refundId: decision.refundId,
		settledMinor: decision.settledMinor,
		requestedMinor: decision.requestedMinor,
		basis: decision.basis,
		...(decision.dispute !== undefined ? { dispute: decision.dispute } : {}),
		...(decision.omission !== undefined ? { omission: decision.omission } : {}),
		...(decision.previousSettledMinor !== undefined
			? { previousSettledMinor: decision.previousSettledMinor }
			: {}),
	};
}

function canonicalVerification(verification: RefundVerification): RefundVerification {
	return {
		id: verification.id,
		actor: verification.actor,
		verifiedAt: verification.verifiedAt,
		...(verification.reason !== undefined ? { reason: verification.reason } : {}),
		refunds: verification.refunds.map((refund) => ({
			id: refund.id,
			outcome: refund.outcome,
			...(refund.state !== undefined ? { state: refund.state } : {}),
			...(refund.amountMinor !== undefined ? { amountMinor: refund.amountMinor } : {}),
		})),
	};
}

function canonicalRetainedMoney(value: RetainedRefundMoney): RetainedRefundMoney {
	return {
		state: value.state,
		amountMinor: value.amountMinor,
		...(value.state === "succeeded" && value.open && value.open.amountMinor > 0
			? { open: { state: value.open.state, amountMinor: value.open.amountMinor } }
			: {}),
	};
}

function canonicalResolvedRefund(refund: ResolvedRefund): ResolvedRefund {
	return {
		id: refund.id,
		retained: {
			...(refund.retained.detail ? { detail: canonicalRetainedMoney(refund.retained.detail) } : {}),
			...(refund.retained.list ? { list: canonicalRetainedMoney(refund.retained.list) } : {}),
		},
		read: { state: refund.read.state, amountMinor: refund.read.amountMinor },
	};
}

function canonicalResolution(resolution: DiscrepancyResolution): DiscrepancyResolution {
	const shortfall = (part: UnexplainedShortfall | undefined) =>
		part ? { requiredMinor: part.requiredMinor, countedMinor: part.countedMinor } : undefined;
	const refundsShort = shortfall(resolution.unexplained?.refunds);
	const voidsShort = shortfall(resolution.unexplained?.voids);
	return {
		id: resolution.id,
		generation: resolution.generation,
		blockReason: resolution.blockReason,
		reason: resolution.reason,
		actor: resolution.actor,
		resolvedAt: resolution.resolvedAt,
		...(resolution.covered ? { covered: true as const } : {}),
		...(resolution.refunds?.length
			? { refunds: resolution.refunds.map(canonicalResolvedRefund) }
			: {}),
		...(resolution.voids?.length
			? {
					voids: resolution.voids.map((entry) => ({
						id: entry.id,
						retainedMinor: entry.retainedMinor,
						readMinor: entry.readMinor,
					})),
				}
			: {}),
		...(resolution.capped?.length
			? {
					capped: resolution.capped.map((refund) => ({
						...canonicalResolvedRefund(refund),
						capacityMinor: refund.capacityMinor,
					})),
				}
			: {}),
		...(refundsShort || voidsShort
			? {
					unexplained: {
						...(refundsShort ? { refunds: refundsShort } : {}),
						...(voidsShort ? { voids: voidsShort } : {}),
					},
				}
			: {}),
		...(resolution.partialRead ? { partialRead: resolution.partialRead } : {}),
		...(resolution.unshown
			? {
					unshown: {
						refundIds: [...new Set(resolution.unshown.refundIds)].sort(),
						shortfallMinor: resolution.unshown.shortfallMinor,
					},
				}
			: {}),
		...canonicalCaptures(resolution.captures),
	};
}

/** A block's unexplained money with a fixed field order; parts without a requirement are dropped. */
function canonicalUnexplained(value: UnexplainedMoney | undefined): {
	unexplained?: UnexplainedMoney;
} {
	const hold = (part: UnexplainedHold | undefined): UnexplainedHold | undefined =>
		part && part.requiredMinor > 0 && part.unexplainedMinor > 0
			? {
					requiredMinor: part.requiredMinor,
					unexplainedMinor: part.unexplainedMinor,
					...(part.exceedsCeiling ? { exceedsCeiling: true as const } : {}),
					raisedAt: part.raisedAt,
				}
			: undefined;
	const refunds = hold(value?.refunds);
	const voids = hold(value?.voids);
	if (!refunds && !voids) return {};
	return { unexplained: { ...(refunds ? { refunds } : {}), ...(voids ? { voids } : {}) } };
}

/** Retained refund evidence with a fixed key and field order, so equal blocks serialize identically. */
function canonicalRefundEvidence(evidence: Record<string, RetainedRefundEvidence> | undefined): {
	refundEvidence?: Record<string, RetainedRefundEvidence>;
} {
	const ids = Object.keys(evidence ?? {}).sort();
	if (!evidence || ids.length === 0) return {};
	const money = canonicalRetainedMoney;
	const refundEvidence: Record<string, RetainedRefundEvidence> = {};
	for (const id of ids) {
		const {
			detail,
			list,
			finalSettled,
			finalSettledRequestedMinor,
			supersededFinalSettled,
			finalSettledScope,
		} = evidence[id] ?? {};
		const kept: RetainedRefundEvidence = {
			...(detail ? { detail: money(detail) } : {}),
			...(list ? { list: money(list) } : {}),
			...(finalSettled !== undefined
				? { finalSettled, finalSettledRequestedMinor: finalSettledRequestedMinor ?? 0 }
				: {}),
			...(finalSettled !== undefined && supersededFinalSettled && supersededFinalSettled.length > 0
				? { supersededFinalSettled: [...supersededFinalSettled] }
				: {}),
			...(finalSettled !== undefined && finalSettledScope !== undefined
				? { finalSettledScope }
				: {}),
		};
		if (kept.detail || kept.list) refundEvidence[id] = kept;
	}
	return Object.keys(refundEvidence).length > 0 ? { refundEvidence } : {};
}

/** An unshown hold's per-refund amounts by sorted ID (`UnshownHold.amountsMinor`). */
function canonicalAmounts(amounts: Record<string, number> | undefined): {
	amountsMinor?: Record<string, number>;
} {
	const ids = Object.keys(amounts ?? {}).sort();
	if (!amounts || ids.length === 0) return {};
	const amountsMinor: Record<string, number> = {};
	for (const id of ids) {
		const amount = amounts[id];
		if (amount !== undefined) amountsMinor[id] = amount;
	}
	return { amountsMinor };
}

/** A block's disputed captures by sorted ID (`Discrepancy.captures`). */
function canonicalCaptures(captures: Record<string, DisputedCapture> | undefined): {
	captures?: Record<string, DisputedCapture>;
} {
	const ids = Object.keys(captures ?? {}).sort();
	if (!captures || ids.length === 0) return {};
	const kept: Record<string, DisputedCapture> = {};
	for (const id of ids) {
		const capture = captures[id];
		if (capture && capture.provenMinor < capture.claimedMinor)
			kept[id] = {
				provenMinor: capture.provenMinor,
				claimedMinor: capture.claimedMinor,
				...(capture.generation !== undefined ? { generation: capture.generation } : {}),
				...(capture.observedMinor !== undefined
					? { observedMinor: distinctMinor(capture.observedMinor) }
					: {}),
			};
	}
	return Object.keys(kept).length > 0 ? { captures: kept } : {};
}

/** Retained void amounts by sorted ID. */
function canonicalVoidEvidence(evidence: Record<string, number> | undefined): {
	voidEvidence?: Record<string, number>;
} {
	const ids = Object.keys(evidence ?? {}).sort();
	if (!evidence || ids.length === 0) return {};
	const voidEvidence: Record<string, number> = {};
	for (const id of ids) {
		const amount = evidence[id];
		if (amount !== undefined && amount > 0) voidEvidence[id] = amount;
	}
	return Object.keys(voidEvidence).length > 0 ? { voidEvidence } : {};
}

/**
 * Money one observation reported beyond the operations it listed (round 13), per kind, with the
 * reason the block will carry.
 */
export interface UnexplainedReport {
	refundedMinor: number;
	voidedMinor: number;
	reason: string;
}

/**
 * Raises or extends the block's unexplained-money hold (`UnexplainedHold`) with one report, given the
 * money the ledger books once the report's own listed operations are applied (`booked`). Per kind
 * with unexplained money, the requirement becomes the booked money plus the unexplained amount, and
 * only ever rises. A requirement beyond the order's amount (`ceiling`) or beyond exact integer range
 * is stored capped at `Number.MAX_SAFE_INTEGER` with `exceedsCeiling` (round 14, important 5), so an
 * impossible report always leaves a block the operator can resolve. When a part rises the block takes
 * this report's reason and a new generation (a pass planned before can never clear it), keeping every
 * ID and evidence it already required; a standing block is created if none stands. Returns whether
 * anything rose; otherwise the ledger is unchanged, so repeated identical reads write nothing.
 */
export function raiseUnexplained(
	ledger: Ledger,
	booked: { refunded: number; voided: number },
	report: UnexplainedReport,
	now: Date,
	generation: string,
	ceiling = Number.POSITIVE_INFINITY,
): boolean {
	const current = ledger.discrepancy?.unexplained;
	const next: UnexplainedMoney = { ...current };
	let rose = false;
	const part = (key: keyof UnexplainedMoney, bookedMinor: number, reported: number) => {
		if (!(reported > 0)) return;
		const unexplainedMinor = Math.min(reported, Number.MAX_SAFE_INTEGER);
		const exact = bookedMinor + unexplainedMinor;
		const requiredMinor = Math.min(exact, Number.MAX_SAFE_INTEGER);
		const exceeds = exact > ceiling || !Number.isSafeInteger(exact);
		const held = current?.[key];
		if ((held?.requiredMinor ?? 0) >= requiredMinor && (!exceeds || held?.exceedsCeiling)) return;
		next[key] = {
			requiredMinor: Math.max(requiredMinor, held?.requiredMinor ?? 0),
			unexplainedMinor,
			...(exceeds || held?.exceedsCeiling ? { exceedsCeiling: true as const } : {}),
			raisedAt: now.toISOString(),
		};
		rose = true;
	};
	part("refunds", booked.refunded, report.refundedMinor);
	part("voids", booked.voided, report.voidedMinor);
	if (!rose) return false;
	ledger.discrepancy = {
		...ledger.discrepancy,
		reason: report.reason,
		observedAt: now.toISOString(),
		generation,
		unexplained: next,
	};
	return true;
}

export function cloneLedger(ledger: Ledger): Ledger {
	return readLedger(writeLedger(ledger));
}

// ---------------------------------------------------------------------------------------------
// Recording reports

/** One provider report about one operation, already validated at its read boundary. */
export type LedgerFact =
	| { kind: "captured"; id: string; amountMinor: number }
	| {
			kind: "refund";
			id: string;
			amountMinor: number;
			state: PaymentRefundState;
			requestKey?: string;
			/** The report only observed `requestKey` (`Identity.keyObserved`, round 27). */
			keyObserved?: true;
			reference?: string;
			/** The engine request this report was attributed to (a command's own reply). */
			request?: RefundRequest;
	  }
	| { kind: "voided"; id: string; amountMinor?: number };

/** Merges two reports of one identity field: equal values agree, different values conflict. */
function mergeField(
	a: string | null | undefined,
	b: string | null | undefined,
): string | null | undefined {
	if (a === undefined) return b;
	if (b === undefined || a === b) return a;
	return null;
}

/**
 * The union of two key report sets (`Identity.requestKeys`): a key is confirmed once any report
 * confirmed it. Sorted by key, so equal evidence serializes identically.
 */
function joinKeys(a: readonly ReportedKey[], b: readonly ReportedKey[]): ReportedKey[] {
	const observed = new Map<string, boolean>();
	for (const reported of [...a, ...b])
		observed.set(reported.key, (observed.get(reported.key) ?? true) && reported.observed === true);
	return [...observed]
		.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
		.map(([key, only]) => ({ key, ...(only ? { observed: true as const } : {}) }));
}

/**
 * Merges two identities. References agree or conflict (`mergeField`). Request keys are the set every
 * report stated (round 28, engine blocker 1): one key is the identity's key, observed
 * (`Identity.keyObserved`, round 27) while no report confirmed it; two or more disagree, so the key is
 * `null` and every key is kept with its strength (`Identity.requestKeys`), never erased. A side
 * already `null` without a recorded key set (a row written before round 28) keeps the key `null`.
 * A join over sets, so the order and repetition of reports never change the result.
 */
export function mergeIdentity(a: Identity, b: Identity): Identity {
	const reference = mergeField(a.reference, b.reference);
	const keys = joinKeys(reportedKeys(a), reportedKeys(b));
	const lost = a.requestKey === null || b.requestKey === null;
	const single = keys.length === 1 && !lost ? keys[0] : undefined;
	return {
		...(single
			? { requestKey: single.key, ...(single.observed ? { keyObserved: true as const } : {}) }
			: keys.length > 0 || lost
				? { requestKey: null, ...(keys.length > 0 ? { requestKeys: keys } : {}) }
				: {}),
		...(reference !== undefined ? { reference } : {}),
	};
}

function mergeEvidence(
	current: RefundEvidence | undefined,
	amountMinor: number,
	identity: Identity,
): RefundEvidence {
	if (!current) return { amountMinor, ...mergeIdentity({}, identity) };
	return {
		amountMinor: Math.max(current.amountMinor, amountMinor),
		...mergeIdentity(current, identity),
	};
}

/**
 * Merges an attribution that evidence reports. Equal keys agree. A derived (`inferred`) one gives
 * way to evidence. Two different commands reported for one operation are a dispute (`null`): the
 * money is booked once, and neither command may use the operation as proof, whichever arrived
 * first.
 */
export function mergeRequest(
	current: RefundRequest | null | undefined,
	reported: RefundRequest,
): RefundRequest | null {
	if (current === null) return null;
	if (current === undefined || current.inferred) {
		const { inferred: _inferred, ...evidence } = reported;
		return evidence;
	}
	return current.key === reported.key ? current : null;
}

/**
 * Records one report in the ledger. Every merge is a join: amounts take the largest report, an
 * explicit void amount wins over a status-only report, identities agree or conflict, and failure
 * reports are kept whole. So the order and repetition of reports never change the result.
 */
export function recordFact(ledger: Ledger, key: string, fact: LedgerFact): void {
	const existing = ledger.entries[key];
	switch (fact.kind) {
		case "captured": {
			const current = existing?.kind === "captured" ? existing : undefined;
			ledger.entries[key] = {
				...current,
				kind: "captured",
				id: fact.id,
				amountMinor: Math.max(current?.amountMinor ?? 0, fact.amountMinor),
			};
			return;
		}
		case "voided": {
			const current = existing?.kind === "voided" ? existing : undefined;
			const amounts = [current?.amountMinor, fact.amountMinor].filter(
				(amount): amount is number => amount !== undefined,
			);
			ledger.entries[key] = {
				kind: "voided",
				id: fact.id,
				...(amounts.length > 0 ? { amountMinor: Math.max(...amounts) } : {}),
			};
			return;
		}
		case "refund": {
			const current: RefundEntry =
				existing?.kind === "refunded" ? { ...existing } : { kind: "refunded", id: fact.id };
			const observed = fact.keyObserved === true && fact.requestKey !== undefined;
			const identity: Identity = {
				...(fact.requestKey !== undefined ? { requestKey: fact.requestKey } : {}),
				...(fact.reference !== undefined ? { reference: fact.reference } : {}),
				...(observed ? { keyObserved: true as const } : {}),
			};
			if (fact.state === "succeeded")
				current.succeeded = mergeEvidence(current.succeeded, fact.amountMinor, identity);
			else if (fact.state === "failed")
				current.failed = canonicalReports([
					...(current.failed ?? []),
					{
						amountMinor: fact.amountMinor,
						...(fact.requestKey !== undefined ? { requestKey: fact.requestKey } : {}),
						...(fact.reference !== undefined ? { reference: fact.reference } : {}),
						...(observed ? { keyObserved: true as const } : {}),
					},
				]);
			else {
				const merged = mergeEvidence(current.open, fact.amountMinor, identity);
				current.open = {
					...merged,
					state:
						fact.state === "unknown" || current.open?.state === "unknown" ? "unknown" : "pending",
				};
			}
			if (fact.request) current.request = mergeRequest(current.request, fact.request);
			ledger.entries[key] = current;
			return;
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Derived refund state

export interface RefundView {
	state: PaymentRefundState;
	/** Settled (succeeded) or reserved (pending, unknown) money; 0 for a failure. */
	amountMinor: number;
	/**
	 * The largest amount any live report gave (or, with none, any failure report), or the claim its
	 * money state holds when larger: what the refund asked to move. For a live refund this is what it
	 * settles, reserves or released in all.
	 */
	requestedMinor: number;
	/**
	 * Part of a refund that succeeded for less than it claims, still reserved: the provider may yet
	 * report the rest settled (a more complete report), and nothing proved the rest failed (P-E).
	 */
	remainderMinor: number;
	/** What a failure or a resolution released: the whole request, or the unsettled rest of it. */
	releasedMinor: number;
	/** The identity the provider reported for the evidence that decides the state. */
	identity: Identity;
}

/** The identity an attribution stands for: the command's key and reference; a dispute conflicts. */
export function requestIdentity(request: RefundRequest | null | undefined): Identity {
	if (request === undefined) return {};
	if (request === null) return { requestKey: null };
	return {
		requestKey: request.key,
		...(request.reference !== undefined ? { reference: request.reference } : {}),
	};
}

/**
 * Whether two reports may describe the same request: their request keys agree when both carry one,
 * otherwise their references agree when both carry one. A conflicted (`null`) field agrees with
 * nothing.
 */
export function sameRequest(a: Identity, b: Identity): boolean {
	if (a.requestKey !== undefined && b.requestKey !== undefined)
		return a.requestKey !== null && a.requestKey === b.requestKey;
	if (a.reference !== undefined && b.reference !== undefined)
		return a.reference !== null && a.reference === b.reference;
	return true;
}

/**
 * A refund's state: its provider evidence (`evidenceView`) under its money state (`RefundMoney`,
 * round 20). Without a money state the evidence decides alone, as it always did: money outranks a
 * failure report, and a failure releases only when one report suffices on its own (consistent
 * evidence: a contradiction freezes the refund first, `money-state.ts`). With one:
 *
 * - disputed (round 21, frozen): the floor is settled and the rest of the claim above what an
 *   operator already decided is reserved, whatever terminal reports the entry holds;
 * - decided (`resolvedMinor`): the floor is settled and the rest of the decided claim is released;
 *   evidence beyond it disputes the refund again before it is read here;
 * - otherwise the evidence decides, with a `partial` decision's exact-match release (P6), and never
 *   below the floor.
 */
export function refundView(entry: RefundEntry): RefundView {
	const state = entry.money;
	if (!state) return evidenceView(entry);
	const succeeded = entry.succeeded?.amountMinor ?? 0;
	const claimMinor = Math.max(state.claimMinor, liveClaim(entry), state.floorMinor);
	if (state.disputed)
		return disputedView(entry, state.floorMinor, claimMinor, state.resolvedMinor ?? 0);
	const resolved = state.resolvedMinor;
	if (resolved === undefined || succeeded > resolved) {
		const partial =
			resolved === undefined && state.decision?.basis === "partial" ? state.decision : undefined;
		return withFloor(evidenceView(entry, partial), state.floorMinor);
	}
	return resolvedView(entry, state.floorMinor, claimMinor, resolved);
}

/** The most any live report (open or settled) of the refund claimed. */
export function liveClaim(entry: Pick<RefundEntry, "open" | "succeeded">): number {
	return Math.max(entry.open?.amountMinor ?? 0, entry.succeeded?.amountMinor ?? 0);
}

/**
 * A disputed claim (round 21, frozen): the floor settled, and the claim above both the floor and the
 * claim an earlier operator decision covered (`decided`) reserved; nothing released.
 */
function disputedView(
	entry: RefundEntry,
	floor: number,
	claimMinor: number,
	decided: number,
): RefundView {
	const { failed: _withheld, ...uncontested } = entry;
	const identity = evidenceView(uncontested).identity;
	const floorMinor = Math.min(floor, claimMinor);
	const reserved = Math.max(0, claimMinor - Math.max(floorMinor, decided));
	const releasedMinor = Math.max(0, claimMinor - floorMinor - reserved);
	if (floorMinor > 0)
		return {
			state: "succeeded",
			amountMinor: floorMinor,
			requestedMinor: claimMinor,
			remainderMinor: reserved,
			releasedMinor,
			identity,
		};
	return {
		state: "pending",
		amountMinor: reserved,
		requestedMinor: claimMinor,
		remainderMinor: 0,
		releasedMinor,
		identity,
	};
}

/**
 * A decided claim (`RefundMoney.resolvedMinor`): the floor settled and the rest of the decided claim
 * released. Round 21: evidence beyond the decision disputes the refund again (`money-state.ts`), so a
 * claim above the decided one is only ever reserved, never released by a failure report here (a
 * failure first seen before the decision cannot release newer money).
 */
function resolvedView(
	entry: RefundEntry,
	floor: number,
	claimMinor: number,
	resolved: number,
): RefundView {
	const evidence = evidenceView(entry);
	const uncovered = Math.max(0, claimMinor - Math.max(resolved, floor));
	const releasedMinor = Math.max(0, claimMinor - floor - uncovered);
	const identity = evidence.identity;
	if (floor > 0)
		return {
			state: "succeeded",
			amountMinor: floor,
			requestedMinor: claimMinor,
			remainderMinor: uncovered,
			releasedMinor,
			identity,
		};
	if (uncovered > 0)
		return {
			state: entry.open?.state ?? "pending",
			amountMinor: uncovered,
			requestedMinor: claimMinor,
			remainderMinor: 0,
			releasedMinor,
			identity,
		};
	return {
		state: "failed",
		amountMinor: 0,
		requestedMinor: claimMinor,
		remainderMinor: 0,
		releasedMinor,
		identity,
	};
}

/** `view` never settling less than `floor` (`RefundMoney.floorMinor`): settled money never goes down. */
function withFloor(view: RefundView, floor: number): RefundView {
	const settled = view.state === "succeeded" ? view.amountMinor : 0;
	if (settled >= floor) return view;
	const reserved =
		view.state === "succeeded" ? view.remainderMinor : isOpenRefund(view) ? view.amountMinor : 0;
	const requestedMinor = Math.max(view.requestedMinor, floor);
	const remainderMinor = Math.max(0, Math.min(reserved, requestedMinor - floor));
	return {
		state: "succeeded",
		amountMinor: floor,
		requestedMinor,
		remainderMinor,
		releasedMinor: Math.max(0, requestedMinor - floor - remainderMinor),
		identity: view.identity,
	};
}

// ---------------------------------------------------------------------------------------------
// The money state's helpers (round 20; its transitions live in `money-state.ts`, round 21)

/**
 * The refund's money state, created from what it books now when it has none (round 20): the floor is
 * what it settles, the claim what it asks for in all, under a new generation.
 */
export function ensureRefundMoney(entry: RefundEntry, mint: () => string): RefundMoney {
	if (entry.money) return entry.money;
	const view = refundView(entry);
	const floorMinor = settledMinor(view);
	entry.money = {
		floorMinor,
		claimMinor: Math.max(view.requestedMinor, floorMinor),
		generation: mint(),
	};
	return entry.money;
}

/**
 * Drops a money state that carries nothing the evidence does not already say (round 20): no dispute,
 * resolution, decision, contradiction, omission or acknowledgement, and a floor the evidence books
 * anyway. The stored shape of an ordinary refund stays its evidence alone.
 */
export function pruneRefundMoney(entry: RefundEntry): void {
	const state = entry.money;
	if (!state) return;
	if (
		state.disputed ||
		state.resolvedMinor !== undefined ||
		state.decision ||
		state.omitted ||
		state.acknowledged
	)
		return;
	const { money: _state, ...plain } = entry;
	if (settledMinor(evidenceView(plain)) >= state.floorMinor) delete entry.money;
}

/** The settled money a refund view books. */
export function settledMinor(view: Pick<RefundView, "state" | "amountMinor">): number {
	return view.state === "succeeded" ? view.amountMinor : 0;
}

// ---------------------------------------------------------------------------------------------
// Plan identity (round 19, engine blockers 1 and 6, important 4; round 20, blockers 5 and 8)

/**
 * One refund as the ledger a read planned against booked it: the identity a directive of that read
 * (a dispute resolution, an omission, an unshown-refund raise or clear) carries, so the guarded write
 * can tell whether newer state arrived after the read was planned.
 */
export interface PlannedRefund {
	/** Its state (`refundView`). */
	state: PaymentRefundState;
	/** The settled money it booked (0 unless the view is `succeeded`). */
	settledMinor: number;
	/** What it claimed in all (`RefundView.requestedMinor`). */
	claimMinor: number;
	/** Its money generation (`RefundMoney.generation`), when it had a money state. */
	generation?: string;
	/** Its claim was disputed (`RefundMoney.disputed`). */
	disputed?: true;
	/** The settled amount an operator acknowledged as unshown (`RefundAcknowledgement`), if any. */
	acknowledgedMinor?: number;
}

/** Every refund a planned ledger records, by native ID (`PlannedRefund`). */
export type RefundPlan = ReadonlyMap<string, PlannedRefund>;

/** The plan identity of every refund `ledger` records. */
export function refundPlan(ledger: Ledger): Map<string, PlannedRefund> {
	const plan = new Map<string, PlannedRefund>();
	for (const entry of Object.values(ledger.entries)) {
		if (entry.kind !== "refunded") continue;
		plan.set(entry.id, plannedRefund(entry));
	}
	return plan;
}

function plannedRefund(entry: RefundEntry): PlannedRefund {
	const view = refundView(entry);
	const state = entry.money;
	return {
		state: view.state,
		settledMinor: settledMinor(view),
		claimMinor: view.requestedMinor,
		...(state ? { generation: state.generation } : {}),
		...(state?.disputed ? { disputed: true as const } : {}),
		...(state?.acknowledged ? { acknowledgedMinor: state.acknowledged.amountMinor } : {}),
	};
}

/**
 * Whether a refund the planned ledger booked settled (`PlannedRefund.settledMinor`) is still expected
 * of a complete read: not acknowledged by an operator, or booked above what was acknowledged (round
 * 19, important 3: a cumulative refund ID that grew is checked again).
 */
export function expectedOfRead(planned: PlannedRefund): boolean {
	return planned.settledMinor > (planned.acknowledgedMinor ?? 0);
}

/** Whether an entry's unshown acknowledgement still covers everything it books settled. */
export function acknowledgementCovers(entry: RefundEntry): boolean {
	const acknowledged = entry.money?.acknowledged;
	if (!acknowledged) return false;
	return settledMinor(refundView(entry)) <= acknowledged.amountMinor;
}

/**
 * What a complete order read showed of the order's refunds (F11-1), for the reducer's unshown-refund
 * check (`unshownRefunds`). Only a reconciliation's own complete read reports it, with the plan
 * identity of the ledger it planned against (`planned`, round 19): the read was planned against those
 * refunds (the adapter had them as its `knownRefunds` hint), so a refund booked after the read started
 * is never expected of it, and a refund that grew after it started is expected only at the amount the
 * plan booked.
 */
export interface ShownRefunds {
	/** Every refund operation the read listed, in any state. */
	refunds: ReadonlyArray<{ id: string; state: PaymentRefundState; amountMinor: number }>;
	/** The read's settled refunded total. */
	refundedMinor: number;
	/** Every refund the planned ledger recorded (`refundPlan`). */
	planned: RefundPlan;
	/** The provider order the read describes, for the hold's reason. */
	providerOrderId: string;
	/**
	 * Every read of the pass was complete (round 21, blocker 7: no gap, no bound, no failed read, no
	 * discrepancy anywhere in it, not just in the order read). Only such a read marks an omission or
	 * drops a standing unshown-refund hold; any complete order read may raise one.
	 */
	whole?: true;
}

/** The settled refunds complete reads did not show, and their shortfall (`UnshownHold`). */
export interface UnshownReport {
	refundIds: string[];
	shortfallMinor: number;
}

/**
 * Which settled refunds complete reads did not show (F11-1), or undefined when no read reports what
 * it showed. Judged against the plan the reads carry (round 19, important 4), or against `plan` when
 * given (the guarded write checks the ledger it found too, before it drops a standing hold). A refund
 * the plan booked settled (`PlannedRefund.settledMinor`) and still expects (`expectedOfRead`), not
 * acknowledged since in `ledger` or in the same write, is short when no read shows that settled money:
 * it omits the refund, or shows a smaller success, a failure, or an open state below the planned
 * amount. A read that still shows the planned amount pending is lagging, not short (states may lag
 * toward pending). An acknowledged part (`UnshownAcknowledgement`) counts as shown. `shortfallMinor` is
 * the larger of the per-refund shortfall and the amount by which the expected settled money exceeds
 * the largest settled total a read reported (with the lagging refunds counted as shown). An empty
 * report (no ID, no shortfall) means the reads showed every refund they were expected to.
 */
export function unshownRefunds(
	ledger: Ledger,
	reads: readonly ShownRefunds[],
	/** Refunds acknowledged in the same write (an operator's lift), treated as acknowledged. */
	acknowledged: ReadonlySet<string> = new Set(),
	plan?: RefundPlan,
): UnshownReport | undefined {
	if (reads.length === 0) return undefined;
	const expected = new Map<string, PlannedRefund>();
	for (const planned of plan ? [plan] : reads.map((read) => read.planned))
		for (const [id, refund] of planned) {
			const known = expected.get(id);
			if (!known || refund.settledMinor > known.settledMinor) expected.set(id, refund);
		}
	const shown = new Map<string, { settled: number; open: number }>();
	for (const read of reads)
		for (const operation of read.refunds) {
			const best = shown.get(operation.id) ?? { settled: 0, open: 0 };
			if (operation.state === "succeeded")
				best.settled = Math.max(best.settled, operation.amountMinor);
			else if (operation.state === "pending" || operation.state === "unknown")
				best.open = Math.max(best.open, operation.amountMinor);
			shown.set(operation.id, best);
		}
	const readTotal = Math.max(...reads.map((read) => read.refundedMinor));
	const refundIds: string[] = [];
	let booked = 0;
	let lagging = 0;
	let perRefund = 0;
	for (const [id, planned] of expected) {
		if (!expectedOfRead(planned) || acknowledged.has(id)) continue;
		const entry = Object.values(ledger.entries).find(
			(candidate): candidate is RefundEntry => candidate.kind === "refunded" && candidate.id === id,
		);
		// An operator acknowledged it since the read was planned, at least at the planned amount.
		const floor = Math.max(
			planned.acknowledgedMinor ?? 0,
			entry?.money?.acknowledged?.amountMinor ?? 0,
		);
		const settled = planned.settledMinor;
		if (settled <= floor) continue;
		booked += settled - floor;
		const copy = shown.get(id);
		const lags = copy !== undefined && copy.settled < settled && copy.open >= settled;
		if (lags) lagging += settled - floor;
		const covered = lags ? settled : Math.max(copy?.settled ?? 0, floor);
		if (covered < settled) {
			refundIds.push(id);
			perRefund += settled - covered;
		}
	}
	const aggregate = Math.max(0, booked - lagging - readTotal);
	return { refundIds: refundIds.sort(), shortfallMinor: Math.max(perRefund, aggregate) };
}

/** The identity a refund's live reports and its attributed request stand for together. */
export function liveIdentityOf(entry: RefundEntry): Identity {
	const { open, succeeded } = entry;
	return mergeIdentity(
		mergeIdentity(
			open ? mergeIdentity({}, open) : {},
			succeeded ? mergeIdentity({}, succeeded) : {},
		),
		requestIdentity(entry.request),
	);
}

/**
 * A refund's state from its evidence alone (`refundView` without the money state), with an operator's
 * `partial` decision (P6) when one applies: it releases the unsettled rest only while the recorded
 * success is exactly the amount the operator verified, and only up to the claim it covered.
 */
export function evidenceView(entry: RefundEntry, partial?: RefundMoneyDecision): RefundView {
	const { open, succeeded, failed } = entry;
	const live = open || succeeded;
	// What was asked for: the live reports' amount. A failure report never raises it, so a failure
	// larger than the open refund is not evidence about it.
	const requestedMinor = live
		? Math.max(open?.amountMinor ?? 0, succeeded?.amountMinor ?? 0)
		: Math.max(0, ...(failed ?? []).map((report) => report.amountMinor));
	const liveIdentity = liveIdentityOf(entry);
	const rest = succeeded ? requestedMinor - succeeded.amountMinor : 0;
	const failureSuffices = (failed ?? []).some(
		(report) =>
			(report.amountMinor === 0 ||
				report.amountMinor === requestedMinor ||
				(rest > 0 && report.amountMinor === rest)) &&
			sameRequest(report, liveIdentity),
	);
	// An operator's word that the partial success is final releases the rest only while the recorded
	// success is exactly the amount they verified (P6), and only up to the request the decision covered
	// (round 19, engine blocker 3): a later, larger request keeps the uncovered part reserved.
	const decided = partial?.settledMinor;
	const covered = Math.min(requestedMinor, partial?.coveredMinor ?? 0);
	if (succeeded) {
		const final = rest > 0 && decided !== undefined && succeeded.amountMinor === decided;
		const releasedMinor =
			rest <= 0 ? 0 : failureSuffices ? rest : final ? Math.max(0, covered - decided) : 0;
		return {
			state: "succeeded",
			amountMinor: succeeded.amountMinor,
			requestedMinor,
			remainderMinor: Math.max(0, rest - releasedMinor),
			releasedMinor,
			identity: open ? mergeIdentity(succeeded, open) : mergeIdentity({}, succeeded),
		};
	}
	if (failureSuffices || !open) {
		const reported = (failed ?? []).reduce<Identity>(
			(identity, report) => mergeIdentity(identity, report),
			{},
		);
		return {
			state: "failed",
			amountMinor: 0,
			requestedMinor,
			remainderMinor: 0,
			releasedMinor: requestedMinor,
			identity: open ? mergeIdentity(mergeIdentity({}, open), reported) : reported,
		};
	}
	return {
		state: open.state,
		amountMinor: open.amountMinor,
		requestedMinor,
		remainderMinor: 0,
		releasedMinor: 0,
		identity: mergeIdentity({}, open),
	};
}

export function isOpenRefund(view: Pick<RefundView, "state">): boolean {
	return view.state === "pending" || view.state === "unknown";
}

/** Whether a refund still reserves money a read could settle: open, or a partial success's rest. */
export function hasOpenMoney(view: Pick<RefundView, "state" | "remainderMinor">): boolean {
	return isOpenRefund(view) || view.remainderMinor > 0;
}

/** Whether a refund settles or reserves money (anything but a failure). */
export function isLiveRefund(view: Pick<RefundView, "state">): boolean {
	return view.state !== "failed";
}

// ---------------------------------------------------------------------------------------------
// Derived balances and status

/**
 * Refund money engine commands claim: unresolved refund commands, operator refund holds, and
 * completed refund commands whose attribution by merchant reference is no longer unique (`unproven`,
 * recomputed on every write), which are reserved again beside the money their operations book.
 */
export function claimedRefundMinor(journal: readonly JournalEntry[]): number {
	let claimed = 0;
	for (const entry of journal) {
		if (entry.state === "pending") {
			if (entry.operation === "refund") claimed += entry.amountMinor ?? 0;
		} else if (entry.state === "completed") {
			if (entry.awaiting?.operation === "refund") claimed += entry.awaiting.amountMinor ?? 0;
			else if (entry.unproven && entry.binding) claimed += entry.binding.amountMinor ?? 0;
		}
	}
	return claimed;
}

export interface Money {
	captured: number;
	/**
	 * Booked capture a standing capture dispute does not prove (round 21, `Discrepancy.captures`): per
	 * disputed capture, what the order books above `provenMinor` (booked before the dispute was known).
	 * It stays booked, but is not refundable while the dispute stands.
	 */
	unprovenCaptured: number;
	/** Succeeded refunds. */
	refunded: number;
	/** Refunds the provider reports pending or unknown, and the unproven rest of partial successes. */
	pendingRefund: number;
	/** Reversals booked: what the voids asked for, up to what the payment still held. */
	voided: number;
	/** An authorisation released by a void, beyond what was captured. */
	canceled: number;
	/** Refund money engine commands claim (`claimedRefundMinor`). */
	claimed: number;
	/** What the voids ask to reverse; `Infinity` for a reversal reported only through status. */
	voidRequested: number;
	/** The money booked to each void, by ledger key. */
	voidShares: Map<string, number>;
	/** The provider reported a reversal. */
	reversed: boolean;
}

/**
 * The order's money from its ledger and commands. Succeeded refunds, open refunds and engine claims
 * count first; voids are booked up to what remains, explicit amounts in ledger-key order. A
 * status-only void reverses the rest, unless an explicit void amount is known, which wins. While
 * an open refund or a claim keeps part of a void unbooked, that reservation keeps the order
 * scheduled; once it fails or is released, the void books the rest with no new report.
 */
/**
 * Refund money reserved for refunds the provider still shows open (pending or unknown) that no
 * operator decision can release today (round 27, engine blocker 6). `resolve-refund` releases a
 * disputed refund, an omitted one (a complete pass no longer showed it at its claim), and the unsettled
 * rest of a partial success; it never releases an open refund the provider still shows open and
 * nothing disputes. Only the provider's settlement or failure moves that money, so a capture decision
 * treats it like settled refunds (`captureFixedFloor`).
 */
export function providerHeldRefundMinor(ledger: Ledger): number {
	let held = 0;
	for (const entry of Object.values(ledger.entries)) {
		if (entry.kind !== "refunded") continue;
		const money = entry.money;
		if (money?.disputed) continue;
		if (money?.omitted && money.omitted.generation === money.generation) continue;
		const view = refundView(entry);
		if (isOpenRefund(view)) held += view.amountMinor;
	}
	return held;
}

export function deriveMoney(
	order: { amountMinor: number },
	ledger: Ledger,
	journal: readonly JournalEntry[],
): Money {
	let captured = 0;
	let unprovenCaptured = 0;
	let refunded = 0;
	let pendingRefund = 0;
	const explicit: Array<[string, number]> = [];
	const statusOnly: string[] = [];
	const disputed = ledger.discrepancy?.captures;
	for (const [key, entry] of Object.entries(ledger.entries)) {
		if (entry.kind === "captured") {
			const booked = bookedCaptureMinor(entry);
			captured += booked;
			const range = disputed?.[entry.id];
			if (range) unprovenCaptured += Math.max(0, booked - range.provenMinor);
		} else if (entry.kind === "voided") {
			if (entry.amountMinor !== undefined) explicit.push([key, entry.amountMinor]);
			else statusOnly.push(key);
		} else {
			const view = refundView(entry);
			if (view.state === "succeeded") {
				refunded += view.amountMinor;
				pendingRefund += view.remainderMinor;
			} else if (isOpenRefund(view)) pendingRefund += view.amountMinor;
		}
	}
	const claimed = claimedRefundMinor(journal);
	let remaining = Math.max(0, captured - refunded - pendingRefund - claimed);
	const voidShares = new Map<string, number>();
	let voidRequested = 0;
	const byKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
	if (explicit.length > 0) {
		for (const [key, amount] of explicit.sort(([a], [b]) => byKey(a, b))) {
			const share = Math.min(amount, remaining);
			remaining -= share;
			voidRequested += amount;
			voidShares.set(key, share);
		}
		for (const key of statusOnly) voidShares.set(key, 0);
	} else if (statusOnly.length > 0) {
		voidRequested = Number.POSITIVE_INFINITY;
		statusOnly.sort(byKey).forEach((key, index) => {
			voidShares.set(key, index === 0 ? remaining : 0);
		});
	}
	let voided = 0;
	for (const share of voidShares.values()) voided += share;
	const reversed = voidShares.size > 0;
	return {
		captured,
		unprovenCaptured,
		refunded,
		pendingRefund,
		voided,
		// A reversal releases whatever was never captured. It implies the payment was authorised, so
		// this does not wait for an authorised status report, which may arrive late or never.
		canceled: reversed ? Math.max(0, order.amountMinor - captured) : 0,
		claimed,
		voidRequested,
		voidShares,
		reversed,
	};
}

/**
 * The money an unexplained-money requirement counts as booked (round 13): succeeded refunds, and the
 * reversals booked from explicit amounts. A reversal booked from a `voided` status alone books
 * whatever remains, so counting it would put the requirement beyond reach; it is left out.
 */
export function bookedForRequirement(
	ledger: Ledger,
	money: Pick<Money, "refunded" | "voidShares">,
): { refunded: number; voided: number } {
	let voided = 0;
	for (const [key, share] of money.voidShares) {
		const entry = ledger.entries[key];
		if (entry?.kind === "voided" && entry.amountMinor !== undefined) voided += share;
	}
	return { refunded: money.refunded, voided };
}

/** Statuses money never implies: the provider reports them, and the ledger keeps the latest. */
const PROVIDER_STATUSES: ReadonlySet<string> = new Set([
	"new",
	"approved",
	"authorised",
	"declined",
	"expired",
	"canceled",
	"updated",
	"closed",
]);

export function isProviderStatus(status: string): boolean {
	return PROVIDER_STATUSES.has(status);
}

/**
 * The order's status: a pure function of its facts, whatever order they arrived in. Precedence,
 * first match wins: a reversal makes it `voided`, whatever was refunded beside it; a provider
 * `closed` report (durable) makes it `closed`; then refunds, then captures decide; with no money
 * the provider's latest status stands.
 */
export function deriveStatus(
	order: { amountMinor: number; status: string },
	ledger: Ledger,
	money: Pick<Money, "captured" | "refunded" | "canceled" | "reversed">,
): string {
	if (money.reversed) return "voided";
	if (ledger.closed) return "closed";
	if (money.refunded > 0)
		return deriveRefundedStatus({
			totalAmountMinor: money.captured > 0 ? money.captured : order.amountMinor - money.canceled,
			cumulativeMinor: money.refunded,
		});
	if (money.captured > 0)
		return deriveCapturedStatus({
			totalAmountMinor: order.amountMinor - money.canceled,
			cumulativeMinor: money.captured,
		});
	return ledger.status ?? (isProviderStatus(order.status) ? order.status : "new");
}

// ---------------------------------------------------------------------------------------------
// Callback IDs

/**
 * A callback ID for a money operation: `<provider>:<kind>:<native ID>[:<event>][:<n>]`, every
 * variable segment percent-encoded, so no segment contains `:`. For a capture or a refund the first
 * announcement of a booking has no last segment and each follow-up carries the cumulative total it
 * brings the booking to, which only grows. A `voided` callback reports the order's booked void
 * total, which can fall as well as rise, so its follow-ups carry their sequence number instead.
 * Either way every ID is unique. Order callbacks (`orderCallbackId`) have their own shape, and no
 * native ID or order reference can make one collide with another.
 */
export function operationCallbackId(
	providerId: string,
	kind: LedgerEntry["kind"],
	id: string,
	event?: "pending" | "succeeded" | "failed" | "corrected" | "moved",
	total?: number,
): string {
	return [
		encodeURIComponent(providerId),
		kind,
		encodeURIComponent(id),
		...(event ? [event] : []),
		...(total !== undefined ? [String(total)] : []),
	].join(":");
}

/**
 * `<provider>:<order reference>:v<version>:<status|"status">`, for the status callbacks one order
 * version owes. Its last segment is a word, never an amount or a refund event, so it cannot equal
 * an operation's callback ID.
 */
export function orderCallbackId(
	providerId: string,
	orderReferenceId: string,
	version: number,
	type: CanonicalStatus | "status",
): string {
	return `${encodeURIComponent(providerId)}:${encodeURIComponent(orderReferenceId)}:v${version}:${type}`;
}
