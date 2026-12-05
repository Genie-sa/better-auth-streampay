/**
 * An operator's decision on a disputed capture (`resolve-capture`, round 21: freeze and decide).
 *
 * When the provider's sources disagree on a payment's gross capture, the order books the smaller,
 * proven amount and the block holds the difference (`Discrepancy.captures`). No provider read raises
 * the booking while the block stands, and only two fresh sources agreeing on the proven amount clear
 * it on their own. Anything else is the operator's: they check the provider and state the gross
 * capture, from the proven amount up to the claim, naming the generation they reviewed. A stated
 * amount below what the order already booked is an audited correction: the order's captured total
 * goes down and the capture callback it owes carries `correction: true`.
 *
 * Round 25 (engine blocker 3): the range stops at what the order can capture (`captureCeiling`: its
 * amount less what its other captures book). Round 26 (engine blockers 1, 3 and important 5): when no
 * copy's capture can be booked, because every copy claims more than the order can capture or because
 * settled refunds already need more than any copy claims, the decision may reject that evidence. A
 * rejection has one narrow meaning: it books only what the books need, the refund floor (within the
 * order's capacity), never an amount the operator chooses, and it covers exactly the observations it
 * rejected, by value: a repeat of them stays final, and any other amount a provider reports later
 * reaches the books or disputes the capture again. A positive gross capture other than the floor,
 * from a verified statement, is a separate reasoned instruction: `amend-capture`, which requires a
 * reason. Every block therefore keeps a valid decision. Round 25 (engine important 6): a decided
 * capture that nothing disputes can be amended (`amend-capture`), naming the latest decision.
 */
import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import { PAYMENT_ERROR_CODES, type PaymentErrorCode } from "../core/errors";
import { ledgerKey } from "../core/ledger";
import type { PaymentProvider } from "../core/provider";
import type { PaymentEngine } from "../plugin-types";
import { fixedClaimedRefundMinor } from "./attribution";
import { rederivePatch } from "./commit";
import { readCommands } from "./journals";
import {
	bookedCaptureMinor,
	type CaptureDecision,
	captureGeneration,
	type DisputedCapture,
	deriveMoney,
	type Ledger,
	type Money,
	observedOf,
	providerHeldRefundMinor,
	readLedger,
	rejectionLineage,
	writeLedger,
} from "./ledger";
import { amendCaptureState, decideCaptureState } from "./money-state";
import { type OrderRecord, refundReservedMinor } from "./order";
import { mutateOrder, type OrderWhere } from "./order-store";

function badRequest(code: PaymentErrorCode, message?: string): APIError {
	return new APIError("BAD_REQUEST", {
		code,
		message: message ?? PAYMENT_ERROR_CODES[code].message,
	});
}

/** Who decides, and the generation they reviewed (`discrepancy.captures[id].generation`). */
export interface CaptureDecisionInput {
	actor: string;
	generation?: string | undefined;
	/**
	 * The gross capture the order's booked refunds and refund reservations still need from this
	 * payment (`captureRefundFloor`, round 22, Neon review important 1): no decision books less.
	 */
	refundFloorMinor?: number | undefined;
	/**
	 * The most this payment can book beside the order's other captures (`captureCeiling`, round 25):
	 * no decision books more. Absent: unbounded.
	 */
	ceilingMinor?: number | undefined;
	/**
	 * The part of `refundFloorMinor` no operator can release (`captureFixedFloor`, round 26, engine
	 * blocker 3; round 27, engine blocker 6): settled refunds, and refunds the provider still shows open
	 * that no `resolve-refund` decision can release. Absent: the whole floor counts as fixed.
	 */
	fixedFloorMinor?: number | undefined;
	/** Why the operator decided so, as they state it (audited; round 25). */
	reason?: string | undefined;
}

/** The scope a capture decision must name (`DECISION_STALE`, `CAPTURE_BELOW_REFUNDS`). */
export interface CaptureDecisionScope {
	captureId: string;
	/**
	 * The dispute's generation. It changes exactly when a field the operator sees here changes (round 28,
	 * Neon R27 I2): the observed values (`observedMinor`), the range (`provenMinor`, `claimedMinor`) or
	 * what the order books (`bookedMinor`). A `DECISION_STALE` scope therefore always shows what moved.
	 */
	generation: string;
	provenMinor: number;
	claimedMinor: number;
	/**
	 * Every distinct gross capture the dispute observed, ascending (round 27; in the scope since round 28,
	 * Neon R27 I2): a new value inside the range changes the generation, and this is where it shows.
	 */
	observedMinor: number[];
	bookedMinor: number;
	/** What the order's refunds still need from this payment (round 22). */
	refundFloorMinor: number;
	/**
	 * The most this payment can book beside the order's other captures (round 25, engine blocker 3):
	 * the order's amount less what they book.
	 */
	ceilingMinor: number;
	/**
	 * The amounts a decision may state: from the larger of the proven amount and the refund floor up to
	 * the smaller of the claim and the ceiling. `null` when no amount the evidence supports can be
	 * booked: refund reservations an operator can release need more than any copy claims
	 * (`shortfallMinor`), or no copy's capture can be booked at all (`rejectable`).
	 */
	decidable: { fromMinor: number; toMinor: number } | null;
	/** With `decidable: null`: how much of the floor must be released before any decision fits. */
	shortfallMinor?: number;
	/**
	 * With `shortfallMinor` (round 26, engine blocker 3; round 27, engine blocker 6; round 28, engine
	 * blocker 3): the part of the floor an operator can actually release under the current resolution
	 * rules, which is what the shortfall must come out of: unresolved refund commands no confirmed
	 * provider record ties to them (`resolve-command` `not_applied`, with `disownRefundIds` for an
	 * observed-only carrier), a disputed or omitted refund and the unsettled rest of a partial success
	 * (`resolve-refund`), and unexplained-refund holds (`resolve-discrepancy`). Not counted: settled
	 * refunds and refunds the provider still shows open (only the provider moves them), an operator
	 * hold on a command marked applied that waits for its receipt, and a claim a confirmed key carrier
	 * pins (`fixedClaimedRefundMinor`).
	 */
	releasableMinor?: number;
	/**
	 * With `shortfallMinor` (round 27): the part of the shortfall no release can clear, because refunds
	 * no operator can release (settled, or still open at the provider, or verified as applied and
	 * awaiting the provider's receipt) already need more than the order can capture for this payment.
	 * Only the provider's settlement or failure of those refunds, or an amendment of another capture of
	 * the order, clears it. Absent when releasing is enough.
	 */
	awaitingProviderMinor?: number;
	/**
	 * With `decidable: null` because no copy's capture can be booked whatever is released (round 25,
	 * engine blocker 3; round 26, engine blockers 1 and 3; round 27, engine blocker 6): every copy claims
	 * more than `ceilingMinor`, or refunds no operator can release need more than any copy claims. A
	 * decision rejecting that evidence books exactly the refund floor (`fromMinor` equals `toMinor`),
	 * preserving every reservation, audited as `rejectedEvidence`.
	 */
	rejectable?: { fromMinor: number; toMinor: number };
}

/** The amounts a decision on a disputed capture may state (`decidableCapture`). */
export interface DecidableCapture {
	decidable: { fromMinor: number; toMinor: number } | null;
	shortfallMinor?: number;
	releasableMinor?: number;
	awaitingProviderMinor?: number;
	rejectable?: { fromMinor: number; toMinor: number };
}

/**
 * The amounts a decision on `disputed` may state (round 22, Neon review important 1; round 25, engine
 * blocker 3; round 26, engine blockers 1 and 3; round 27, engine blocker 6 and Neon review important
 * 1): from the larger of the proven amount and the refund floor up to the smaller of the claim and the
 * ceiling (what the order can capture for this payment).
 *
 * The floor splits in two (`fixedFloorMinor`): what no operator can release (settled refunds, and
 * refunds the provider still shows open that no decision can release), and the rest, which an operator
 * can release (`releasableMinor`). When the range is empty:
 *
 * - No copy's capture can be booked whatever is released: even the proven amount exceeds the ceiling,
 *   or the fixed part alone needs more than any copy claims. A decision rejecting the evidence books
 *   exactly the refund floor (`rejectable`), preserving every reservation, when the order can capture
 *   that much. When the floor itself is above the ceiling, releasing at least `shortfallMinor` (floor
 *   less ceiling) comes first; if even the fixed part is above the ceiling, `awaitingProviderMinor` is
 *   what no release can clear.
 * - Otherwise releasable reservations are what keeps the floor above the claims: `shortfallMinor` says
 *   how much must be released (it never exceeds `releasableMinor`), after which a decision fits.
 *
 * Every state therefore names a valid next step: a range, a rejection, or a release no larger than
 * what can be released (plus, only in a state the ledger's own invariant rules out, what waits for the
 * provider). Without `fixedFloorMinor` the whole floor counts as fixed.
 */
export function decidableCapture(
	disputed: Pick<DisputedCapture, "provenMinor" | "claimedMinor">,
	refundFloorMinor: number,
	ceilingMinor = Number.POSITIVE_INFINITY,
	fixedFloorMinor = refundFloorMinor,
): DecidableCapture {
	const fromMinor = Math.max(disputed.provenMinor, refundFloorMinor);
	const toMinor = Math.min(disputed.claimedMinor, ceilingMinor);
	if (fromMinor <= toMinor) return { decidable: { fromMinor, toMinor } };
	const fixed = Math.max(0, Math.min(fixedFloorMinor, refundFloorMinor));
	const releasableMinor = refundFloorMinor - fixed;
	const impossible = disputed.provenMinor > ceilingMinor || fixed > toMinor;
	if (!impossible) return { decidable: null, shortfallMinor: fromMinor - toMinor, releasableMinor };
	if (refundFloorMinor <= ceilingMinor)
		return {
			decidable: null,
			rejectable: { fromMinor: refundFloorMinor, toMinor: refundFloorMinor },
		};
	return {
		decidable: null,
		shortfallMinor: refundFloorMinor - ceilingMinor,
		releasableMinor,
		...(fixed > ceilingMinor ? { awaitingProviderMinor: fixed - ceilingMinor } : {}),
	};
}

/**
 * The `409 CAPTURE_BELOW_REFUNDS` message for `scope` (round 27, Neon review important 1): every number
 * it states is a field of the scope, and the release it asks for never exceeds `releasableMinor`.
 */
export function captureBelowRefundsMessage(scope: CaptureDecisionScope): string {
	const floor = scope.refundFloorMinor;
	const short = scope.shortfallMinor ?? 0;
	const releasable = scope.releasableMinor ?? 0;
	const waiting = scope.awaitingProviderMinor ?? 0;
	const release = Math.min(short, releasable);
	const head = `the refunds need ${floor} minor units of capture ${scope.captureId}, ${short} more than the ${floor - short} a decision can book now (the order can capture ${scope.ceilingMinor} for it, and its copies claim ${scope.provenMinor} to ${scope.claimedMinor})`;
	const ask =
		release > 0
			? `; ${releasable} of that floor is held by refund reservations an operator can release (unresolved refund commands no confirmed provider record ties to them: resolve-command not_applied, with disownRefundIds for a refund that carries the command's key only as observed; disputed or omitted refunds and the unsettled rest of a partial success: resolve-refund; unexplained-refund holds: resolve-discrepancy): release at least ${release} of them, then decide again`
			: "; nothing of that floor can be released by an operator";
	const rest =
		waiting > 0
			? `; the other ${waiting} is held by refunds no operator can release (settled, or still open at the provider, or verified as applied and awaiting the provider's receipt): only the provider's settlement or failure of them, or an amendment of another capture of the order, clears it`
			: "";
	return `${PAYMENT_ERROR_CODES.CAPTURE_BELOW_REFUNDS.message}: ${head}${ask}${rest}`;
}

/**
 * The most capture `captureId` can book beside the order's other captures (round 25, engine blocker
 * 3; round 26, engine blocker 2): the order's amount less what every other capture books. A decision
 * above it could never be written (`BALANCE_INVARIANT`), so the admin view and the decision's own
 * guarded write both bound the decidable range by it.
 *
 * Computed against the candidate booking: the money a reversal releases (`Money.canceled`) is derived
 * from the gross capture itself (the order's amount less what is captured), so the candidate's own
 * release is recomputed from the candidate and always fits beside it. Subtracting today's derived
 * release would make today's booking tomorrow's ceiling, and a decision once lowered after a void could
 * never be restored. The ledger records no cancellation established apart from that derivation, so
 * there is nothing else to subtract (`establishedCancellationMinor`).
 */
export function captureCeiling(
	order: OrderRecord,
	ledger: Ledger,
	provider: Pick<PaymentProvider, "id">,
	captureId: string,
): number {
	const money = deriveMoney(order, ledger, readCommands(order.moneyCommands));
	const entry = ledger.entries[ledgerKey(provider, { kind: "captured", id: captureId })];
	const booked = entry?.kind === "captured" ? bookedCaptureMinor(entry) : 0;
	return Math.max(
		0,
		order.amountMinor - establishedCancellationMinor(money) - (money.captured - booked),
	);
}

/**
 * Cancellation established apart from the gross capture, irrevocably, that bounds every capture
 * (round 26, engine blocker 2). The ledger derives the money a reversal releases from the gross
 * capture (`deriveMoney`: the order's amount less what is captured), so it is recomputed with each
 * candidate booking and bounds nothing beyond the order's amount; no other cancellation is recorded.
 */
function establishedCancellationMinor(money: Pick<Money, "canceled" | "reversed">): number {
	return money.reversed ? 0 : money.canceled;
}

/**
 * The part of the refund floor no operator can release from capture `captureId` (round 26, engine
 * blocker 3; round 27, engine blocker 6; round 28, engine blocker 3): settled refunds, refunds the
 * provider still shows open that no `resolve-refund` decision can release (`providerHeldRefundMinor`),
 * and command claims no `resolve-command` can release (`fixedClaimedRefundMinor`: an operator hold on a
 * command marked applied that waits for its receipt, and a claim a confirmed key carrier pins), beyond
 * every other capture the order books. When it alone exceeds every claim, the evidence is impossible
 * and the decision that rejects it preserves the floor (`decidableCapture`).
 */
export function captureFixedFloor(
	order: OrderRecord,
	ledger: Ledger,
	provider: Pick<PaymentProvider, "id">,
	captureId: string,
): number {
	const journal = readCommands(order.moneyCommands);
	const money = deriveMoney(order, ledger, journal);
	const entry = ledger.entries[ledgerKey(provider, { kind: "captured", id: captureId })];
	const booked = entry?.kind === "captured" ? bookedCaptureMinor(entry) : 0;
	return Math.max(
		0,
		money.refunded +
			providerHeldRefundMinor(ledger) +
			fixedClaimedRefundMinor(journal, ledger) -
			(money.captured - booked),
	);
}

/**
 * The gross capture the order's booked refunds and refund reservations still need from capture
 * `captureId` (round 22, Neon review important 1): what they come to beyond every other capture the
 * order books. A decision below it would leave refunds above the captured money. Round 23 (engine
 * blocker 1): the reservations are the ones that hold the refundable balance (`refundReservedMinor`),
 * so a refund dispatched but not yet confirmed, an unresolved command, an operator's hold and a lost
 * attribution all count, and a later success for them still fits. The admin view and the decision's
 * own guarded write both use this.
 */
export function captureRefundFloor(
	order: OrderRecord,
	ledger: Ledger,
	provider: Pick<PaymentProvider, "id">,
	captureId: string,
): number {
	const money = deriveMoney(order, ledger, readCommands(order.moneyCommands));
	const entry = ledger.entries[ledgerKey(provider, { kind: "captured", id: captureId })];
	const booked = entry?.kind === "captured" ? bookedCaptureMinor(entry) : 0;
	return Math.max(0, refundReservedMinor(ledger, money) - (money.captured - booked));
}

/** What a capture decision did. */
export interface CaptureDecisionOutcome {
	/** `updated` (first decision), `unchanged` (a retry of the same decision). */
	resolution: "updated" | "unchanged";
	capturedMinor: number;
	/** The gross capture the order booked for the payment before the decision. */
	previousBookedMinor: number;
	/** The decision booked less than before: the capture callback carries `correction: true`. */
	correction: boolean;
	/** The audit entry this call recorded (`order.captureDecisions`); absent on `unchanged`. */
	decisionId?: string;
	/** The decision rejected evidence the order could not fit (round 25, engine blocker 3). */
	rejectedEvidence?: true;
}

export interface CaptureDecisionResult {
	outcome: CaptureDecisionOutcome;
	/** The ledger with the decision applied; absent when nothing changed (`unchanged`). */
	ledger?: Ledger;
}

/**
 * The decision `resolveCapture` records, applied to `ledger` in memory: pure, so the write path and
 * the model checks share one implementation. Throws the API error a refused decision answers. In
 * this order: the amount's form (400), the capture (404 `CAPTURE_NOT_FOUND`), a retry of the decision
 * already made on the generation it names (`unchanged`, or 409 `MONEY_COMMAND_CONFLICT` for another
 * amount), a capture nothing disputes (409 `NOTHING_TO_RESOLVE`), the generation (409
 * `DECISION_STALE` with the current scope), refunds that need more than any copy claims (409
 * `CAPTURE_BELOW_REFUNDS` with the scope and the shortfall), and the range (400 `INVALID_AMOUNT`
 * outside `decidable`: from the larger of the proven amount and the refund floor up to the claim;
 * round 22, engine blocker 6: `0` is a valid decision when the range holds it).
 */
export function decideCapture(
	ledger: Ledger,
	provider: Pick<PaymentProvider, "id">,
	captureId: string,
	capturedMinor: number,
	input: CaptureDecisionInput,
	mint: () => string = randomUUID,
	now: Date = new Date(),
): CaptureDecisionResult {
	if (!Number.isSafeInteger(capturedMinor) || capturedMinor < 0)
		throw badRequest("INVALID_AMOUNT", "A gross capture must be a non-negative amount");
	const key = ledgerKey(provider, { kind: "captured", id: captureId });
	const current = ledger.entries[key];
	const entry = current?.kind === "captured" ? current : undefined;
	const block = ledger.discrepancy;
	const disputed = block?.captures?.[captureId];
	if (!entry && !disputed)
		throw new APIError("NOT_FOUND", {
			code: "CAPTURE_NOT_FOUND",
			message: `${PAYMENT_ERROR_CODES.CAPTURE_NOT_FOUND.message}: ${captureId}`,
		});
	const booked = entry ? bookedCaptureMinor(entry) : 0;
	const prior = entry?.decision;
	if (prior && input.generation !== undefined && input.generation === prior.generation) {
		// A retry of the instruction made on this generation (round 25, engine important 6): judged
		// against the decision as first recorded, so it stays idempotent after an amendment changed the
		// booking (`amend-capture`), and never reverts that amendment.
		const original = ledger.captureDecisions?.find(
			(decision) =>
				decision.captureId === captureId &&
				decision.generation === prior.generation &&
				decision.amends === undefined,
		);
		const decidedMinor = original?.capturedMinor ?? prior.amountMinor;
		if (decidedMinor !== capturedMinor)
			throw new APIError("CONFLICT", {
				code: "MONEY_COMMAND_CONFLICT",
				message: `Capture ${captureId} was already decided at ${decidedMinor} minor units for generation ${prior.generation}${prior.amountMinor !== decidedMinor ? ` (amended to ${prior.amountMinor} since: amend it again with amend-capture)` : ""}`,
			});
		return {
			outcome: {
				resolution: "unchanged",
				capturedMinor,
				previousBookedMinor: booked,
				correction: false,
			},
		};
	}
	if (!block || !disputed)
		throw new APIError("CONFLICT", {
			code: "NOTHING_TO_RESOLVE",
			message: `${PAYMENT_ERROR_CODES.NOTHING_TO_RESOLVE.message}: capture ${captureId} holds no dispute`,
		});
	const generation = captureGeneration(block, disputed);
	const refundFloorMinor = input.refundFloorMinor ?? 0;
	const ceilingMinor = input.ceilingMinor ?? Number.POSITIVE_INFINITY;
	const range = decidableCapture(
		disputed,
		refundFloorMinor,
		ceilingMinor,
		input.fixedFloorMinor ?? refundFloorMinor,
	);
	const scope: CaptureDecisionScope = {
		captureId,
		generation,
		provenMinor: disputed.provenMinor,
		claimedMinor: disputed.claimedMinor,
		observedMinor: observedOf(disputed),
		bookedMinor: booked,
		refundFloorMinor,
		ceilingMinor: Number.isFinite(ceilingMinor) ? ceilingMinor : disputed.claimedMinor,
		...range,
	};
	if (input.generation !== generation)
		throw new APIError("CONFLICT", {
			code: "DECISION_STALE",
			message: `${PAYMENT_ERROR_CODES.DECISION_STALE.message}: capture ${captureId} is disputed under generation ${generation}${input.generation === undefined ? "" : `, not ${input.generation}`}; read the order again and decide again`,
			scope,
		});
	// No copy's capture can be booked (round 25, engine blocker 3; round 26, engine blockers 1 and 3):
	// every copy claims more than the order can capture, or settled refunds already need more than any
	// copy claims. The decision that rejects that evidence books exactly the refund floor, never an
	// amount the operator chooses (round 26, engine important 5); another gross capture from a verified
	// statement is a separate reasoned instruction (`amend-capture`).
	const rejecting = range.decidable === null && range.rejectable !== undefined;
	if (range.rejectable !== undefined) {
		if (capturedMinor !== range.rejectable.fromMinor)
			throw badRequest(
				"INVALID_AMOUNT",
				`No copy of capture ${captureId} can be booked (${disputed.provenMinor > ceilingMinor ? `every copy claims more than the ${ceilingMinor} minor units the order can capture for it` : `refunds no operator can release (settled, or still open at the provider, or verified as applied and awaiting the provider's receipt) already need more than the ${disputed.claimedMinor} minor units any copy claims`}): a decision rejecting that evidence books exactly the ${range.rejectable.fromMinor} minor units the order's refunds need. To book another gross capture from a verified statement, reject first, then amend-capture with a reason`,
			);
	} else if (range.decidable === null)
		throw new APIError("CONFLICT", {
			code: "CAPTURE_BELOW_REFUNDS",
			// Only reservations an operator can actually release are named (round 26, engine blocker 3;
			// round 27, engine blocker 6 and Neon review important 1).
			message: captureBelowRefundsMessage(scope),
			scope,
		});
	else if (capturedMinor < range.decidable.fromMinor || capturedMinor > range.decidable.toMinor)
		throw badRequest(
			"INVALID_AMOUNT",
			range.decidable.fromMinor > disputed.provenMinor && capturedMinor < range.decidable.fromMinor
				? `A disputed capture's gross amount must be at least the ${range.decidable.fromMinor} minor units the order's booked and reserved refunds need from capture ${captureId}, up to ${range.decidable.toMinor}`
				: range.decidable.toMinor < disputed.claimedMinor && capturedMinor > range.decidable.toMinor
					? `A disputed capture's gross amount must be at most the ${range.decidable.toMinor} minor units the order can capture for capture ${captureId}`
					: `A disputed capture's gross amount must be from the ${disputed.provenMinor} minor units both sources proved up to the ${disputed.claimedMinor} minor units claimed for capture ${captureId}`,
		);
	const previous = decideCaptureState(
		ledger,
		key,
		captureId,
		capturedMinor,
		disputed,
		{ now, mint },
		// A rejection covers exactly the values it rejected (round 26, engine blocker 1): every distinct
		// value the dispute observed (round 27, engine blocker 4), never two endpoints.
		rejecting ? observedOf(disputed) : undefined,
	);
	const correction = capturedMinor < previous;
	// The rejected values the decision now covers: this dispute's, and those of an earlier rejection
	// lineage it carries forward (round 28, engine important 5).
	const decidedEntry = ledger.entries[key];
	const rejectedMinor =
		(decidedEntry?.kind === "captured" ? decidedEntry.decision?.rejectedMinor : undefined) ??
		observedOf(disputed);
	const decision: CaptureDecision = {
		id: mint(),
		actor: input.actor,
		decidedAt: now.toISOString(),
		captureId,
		capturedMinor,
		provenMinor: disputed.provenMinor,
		claimedMinor: disputed.claimedMinor,
		generation,
		previousBookedMinor: previous,
		...(correction ? { correction: true as const } : {}),
		...(rejecting
			? {
					rejectedEvidence: true as const,
					rejectedMinor,
					refundFloorMinor,
					...(Number.isFinite(ceilingMinor) ? { ceilingMinor } : {}),
				}
			: {}),
		...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
	};
	ledger.captureDecisions = [...(ledger.captureDecisions ?? []), decision];
	return {
		outcome: {
			resolution: "updated",
			capturedMinor,
			previousBookedMinor: previous,
			correction,
			decisionId: decision.id,
			...(rejecting ? { rejectedEvidence: true as const } : {}),
		},
		ledger,
	};
}

/**
 * Records an operator's decision on a disputed capture in one guarded write, with the balances and
 * the callbacks it owes derived in the same write (a correction's signed capture callback included).
 */
export async function resolveCapture(
	ctx: GenericEndpointContext,
	deps: { engine: PaymentEngine; provider: PaymentProvider },
	where: OrderWhere,
	captureId: string,
	capturedMinor: number,
	input: CaptureDecisionInput,
): Promise<CaptureDecisionOutcome> {
	let outcome: CaptureDecisionOutcome | undefined;
	await mutateOrder<OrderRecord>(ctx, where, (row) => {
		const ledger = readLedger(row.appliedOperations);
		const result = decideCapture(ledger, deps.provider, captureId, capturedMinor, {
			...input,
			refundFloorMinor: captureRefundFloor(row, ledger, deps.provider, captureId),
			ceilingMinor: captureCeiling(row, ledger, deps.provider, captureId),
			fixedFloorMinor: captureFixedFloor(row, ledger, deps.provider, captureId),
		});
		outcome = result.outcome;
		if (!result.ledger) return null;
		const appliedOperations = writeLedger(result.ledger);
		// An operator's decision re-derives the order; it consumes no provider evidence (round 24).
		const patch = rederivePatch(ctx, deps.engine, deps.provider, { ...row, appliedOperations });
		return { updatedAt: new Date(), appliedOperations, ...patch };
	});
	if (!outcome) throw new Error("gcc-payments: capture decision produced no outcome");
	const done: CaptureDecisionOutcome = outcome;
	if (done.resolution === "updated")
		ctx.context.logger.warn(
			`gcc-payments: an operator (${input.actor}) recorded that capture ${captureId} captured ${capturedMinor} minor units gross (it booked ${done.previousBookedMinor})${done.rejectedEvidence ? ", rejecting provider evidence the order could not fit" : ""}${done.correction ? "; the captured total went down and the capture callback carries correction: true" : ""}; see order.captureDecisions`,
		);
	return done;
}

/** Who amends a decided capture, the latest decision they reviewed, and why (`amend-capture`). */
export interface CaptureAmendmentInput {
	actor: string;
	/** The latest audited decision for the capture (`order.captureDecisions[].id`). */
	decisionId: string;
	reason: string;
	/** What the order's refunds need from the capture (`captureRefundFloor`). */
	refundFloorMinor: number;
	/** The most the capture can book beside the order's others (`captureCeiling`). */
	ceilingMinor: number;
}

/**
 * The amendment `amendCapture` records (round 25, engine important 6), applied to `ledger` in memory:
 * pure, like `decideCapture`. Provider reports inside a decision's reviewed range stay final; this is
 * the operator's separate, audited way to correct a decision they made by mistake. In this order: the
 * amount's form (400), the capture (404 `CAPTURE_NOT_FOUND`), a capture with no decision (409
 * `NOTHING_TO_RESOLVE`), a retry of this very amendment (`unchanged`), a decision that is not the
 * latest, or a capture disputed again (409 `DECISION_STALE`), and the bounds (400 `INVALID_AMOUNT`:
 * from the refund floor up to the ceiling). An amount equal to the booking is `unchanged`. Otherwise
 * the order books exactly the amount, the decision keeps the range it reviewed (provider reports
 * inside it stay final), and a superseding audit entry (`amends`, `reason`) is appended. The signed
 * difference is owed once, by the capture callbacks the re-derivation emits (a decrease is a
 * `correction` with its own number, an increase a movement).
 */
export function amendCapture(
	ledger: Ledger,
	provider: Pick<PaymentProvider, "id">,
	captureId: string,
	capturedMinor: number,
	input: CaptureAmendmentInput,
	mint: () => string = randomUUID,
	now: Date = new Date(),
): CaptureDecisionResult {
	if (!Number.isSafeInteger(capturedMinor) || capturedMinor < 0)
		throw badRequest("INVALID_AMOUNT", "A gross capture must be a non-negative amount");
	const reason = input.reason.trim();
	if (reason === "")
		throw new APIError("BAD_REQUEST", { message: "A capture amendment needs a reason" });
	const key = ledgerKey(provider, { kind: "captured", id: captureId });
	const current = ledger.entries[key];
	const entry = current?.kind === "captured" ? current : undefined;
	if (!entry)
		throw new APIError("NOT_FOUND", {
			code: "CAPTURE_NOT_FOUND",
			message: `${PAYMENT_ERROR_CODES.CAPTURE_NOT_FOUND.message}: ${captureId}`,
		});
	const decided = entry.decision;
	const latest = (ledger.captureDecisions ?? [])
		.filter((decision) => decision.captureId === captureId)
		.at(-1);
	if (!decided || !latest)
		throw new APIError("CONFLICT", {
			code: "NOTHING_TO_RESOLVE",
			message: `${PAYMENT_ERROR_CODES.NOTHING_TO_RESOLVE.message}: capture ${captureId} has no operator decision to amend; a disputed capture is decided with resolve-capture`,
		});
	const booked = bookedCaptureMinor(entry);
	const unchanged = (): CaptureDecisionResult => ({
		outcome: {
			resolution: "unchanged",
			capturedMinor,
			previousBookedMinor: booked,
			correction: false,
		},
	});
	// A retry of the amendment that superseded the decision it names: the same amount answers as before.
	if (latest.amends === input.decisionId && latest.capturedMinor === capturedMinor)
		return unchanged();
	const disputed = ledger.discrepancy?.captures?.[captureId];
	if (latest.id !== input.decisionId || disputed)
		throw new APIError("CONFLICT", {
			code: "DECISION_STALE",
			message: `${PAYMENT_ERROR_CODES.DECISION_STALE.message}: ${
				disputed
					? `capture ${captureId} is disputed again; decide it with resolve-capture`
					: `the latest decision for capture ${captureId} is ${latest.id}${input.decisionId === latest.amends ? ", which already amended the one named" : ""}`
			}; read the order again`,
		});
	if (capturedMinor < input.refundFloorMinor || capturedMinor > input.ceilingMinor)
		throw badRequest(
			"INVALID_AMOUNT",
			capturedMinor < input.refundFloorMinor
				? `An amended capture must be at least the ${input.refundFloorMinor} minor units the order's booked and reserved refunds need from capture ${captureId}`
				: `An amended capture must be at most the ${input.ceilingMinor} minor units the order can capture for capture ${captureId}`,
		);
	if (capturedMinor === booked) return unchanged();
	// A rejection lineage keeps what it rejected, a legacy rejection's recovered values included (round
	// 27, engine blocker 3): the amendment then covers only its own amount beside them.
	const rejected = rejectionLineage(decided, ledger.captureDecisions, captureId);
	const previous = amendCaptureState(
		ledger,
		key,
		captureId,
		capturedMinor,
		{ now, mint },
		rejected,
	);
	if (previous === undefined) throw new Error("gcc-payments: the capture amendment did not apply");
	const correction = capturedMinor < previous;
	const decision: CaptureDecision = {
		id: mint(),
		actor: input.actor,
		decidedAt: now.toISOString(),
		captureId,
		capturedMinor,
		provenMinor: decided.reviewedMinor ?? decided.amountMinor,
		claimedMinor: decided.coveredMinor,
		generation: decided.generation,
		previousBookedMinor: previous,
		...(correction ? { correction: true as const } : {}),
		amends: latest.id,
		reason,
		refundFloorMinor: input.refundFloorMinor,
		ceilingMinor: input.ceilingMinor,
	};
	ledger.captureDecisions = [...(ledger.captureDecisions ?? []), decision];
	return {
		outcome: {
			resolution: "updated",
			capturedMinor,
			previousBookedMinor: previous,
			correction,
			decisionId: decision.id,
		},
		ledger,
	};
}

/**
 * Records an operator's amendment of a decided capture (`amendCapture`) in one guarded write, with the
 * balances and the signed capture callback it owes derived in the same write.
 */
export async function amendCaptureDecision(
	ctx: GenericEndpointContext,
	deps: { engine: PaymentEngine; provider: PaymentProvider },
	where: OrderWhere,
	captureId: string,
	capturedMinor: number,
	input: Pick<CaptureAmendmentInput, "actor" | "decisionId" | "reason">,
): Promise<CaptureDecisionOutcome> {
	let outcome: CaptureDecisionOutcome | undefined;
	await mutateOrder<OrderRecord>(ctx, where, (row) => {
		const ledger = readLedger(row.appliedOperations);
		const result = amendCapture(ledger, deps.provider, captureId, capturedMinor, {
			...input,
			refundFloorMinor: captureRefundFloor(row, ledger, deps.provider, captureId),
			ceilingMinor: captureCeiling(row, ledger, deps.provider, captureId),
		});
		outcome = result.outcome;
		if (!result.ledger) return null;
		const appliedOperations = writeLedger(result.ledger);
		// An operator's amendment re-derives the order; it consumes no provider evidence.
		const patch = rederivePatch(ctx, deps.engine, deps.provider, { ...row, appliedOperations });
		return { updatedAt: new Date(), appliedOperations, ...patch };
	});
	if (!outcome) throw new Error("gcc-payments: capture amendment produced no outcome");
	const done: CaptureDecisionOutcome = outcome;
	if (done.resolution === "updated")
		ctx.context.logger.warn(
			`gcc-payments: an operator (${input.actor}) amended capture ${captureId} to ${capturedMinor} minor units gross (it booked ${done.previousBookedMinor}), superseding decision ${input.decisionId}: ${input.reason}${done.correction ? "; the captured total went down and the capture callback carries correction: true" : ""}; see order.captureDecisions`,
		);
	return done;
}
