import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import { PAYMENT_ERROR_CODES } from "../core/errors";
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
	writeLedger,
} from "./ledger";
import { amendCaptureState, decideCaptureState } from "./money-state";
import { type OrderRecord, refundReservedMinor } from "./order";
import { mutateOrder, type OrderWhere } from "./order-store";
import { badRequest } from "./shared";

export interface CaptureDecisionInput {
	actor: string;
	generation?: string | undefined;
	/** What the order's refunds still need from this payment: no decision books less. */
	refundFloorMinor?: number | undefined;
	/** The most this payment can book beside the order's other captures: no decision books more. */
	ceilingMinor?: number | undefined;
	/** The part of `refundFloorMinor` no operator can release. Absent: the whole floor counts as fixed. */
	fixedFloorMinor?: number | undefined;
	reason?: string | undefined;
}

/** The scope a capture decision must name (`DECISION_STALE`, `CAPTURE_BELOW_REFUNDS`). */
export interface CaptureDecisionScope {
	captureId: string;
	/** The dispute's generation. It changes exactly when a field shown here changes. */
	generation: string;
	provenMinor: number;
	claimedMinor: number;
	/** Every distinct gross capture the dispute observed, ascending. */
	observedMinor: number[];
	bookedMinor: number;
	/** What the order's refunds still need from this payment. */
	refundFloorMinor: number;
	/** The most this payment can book beside the order's other captures. */
	ceilingMinor: number;
	/** The amounts a decision may state, or `null` when no amount the evidence supports can be booked. */
	decidable: { fromMinor: number; toMinor: number } | null;
	/** With `decidable: null`: how much of the floor must be released before any decision fits. */
	shortfallMinor?: number;
	/** With `shortfallMinor`: the part of the floor an operator can release; the shortfall comes out of it. */
	releasableMinor?: number;
	/** With `shortfallMinor`: the part of the shortfall no release can clear. Absent when releasing is enough. */
	awaitingProviderMinor?: number;
	/** With `decidable: null` because no copy's capture fits: a rejection books exactly the refund floor. */
	rejectable?: { fromMinor: number; toMinor: number };
}

export interface DecidableCapture {
	decidable: { fromMinor: number; toMinor: number } | null;
	shortfallMinor?: number;
	releasableMinor?: number;
	awaitingProviderMinor?: number;
	rejectable?: { fromMinor: number; toMinor: number };
}

// Every state names a valid next step: a range, a rejection, or a release no larger than what can be released.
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

// Every number it states is a scope field, and the release it asks for never exceeds `releasableMinor`.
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

// The candidate's own release is recomputed from the candidate: subtracting today's derived release would
// make today's booking tomorrow's ceiling.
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

// The ledger derives reversal money from the gross capture, so no other cancellation bounds a capture.
function establishedCancellationMinor(money: Pick<Money, "canceled" | "reversed">): number {
	return money.reversed ? 0 : money.canceled;
}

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

// A decision below this would leave refunds above the captured money.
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

export interface CaptureDecisionOutcome {
	resolution: "updated" | "unchanged";
	capturedMinor: number;
	previousBookedMinor: number;
	correction: boolean;
	decisionId?: string;
	rejectedEvidence?: true;
}

export interface CaptureDecisionResult {
	outcome: CaptureDecisionOutcome;
	ledger?: Ledger;
}

// Pure, so the write path and the model checks share one implementation.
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
		// Judged against the decision as first recorded, so it stays idempotent after an amendment and never reverts it.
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
	// The rejecting decision books exactly the refund floor, never an amount the operator chooses.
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
		// A rejection covers exactly the values it rejected: every distinct observed value, never two endpoints.
		rejecting ? observedOf(disputed) : undefined,
	);
	const correction = capturedMinor < previous;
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

export interface CaptureAmendmentInput {
	actor: string;
	decisionId: string;
	reason: string;
	refundFloorMinor: number;
	ceilingMinor: number;
}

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
	const rejected = decided.rejectedMinor;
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
