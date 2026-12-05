import { randomUUID } from "node:crypto";
import type { GenericEndpointContext, Session, User, Where } from "better-auth";
import {
	APIError,
	createAuthEndpoint,
	getSessionFromCtx,
	sessionMiddleware,
} from "better-auth/api";
import { z } from "zod";
import {
	isDefinitiveRejection,
	observedOrderOf,
	PAYMENT_ERROR_CODES,
	type PaymentErrorCode,
	PaymentPluginError,
	PaymentProviderError,
} from "../core/errors";
import { ledgerKey } from "../core/ledger";
import { parseAmount } from "../core/money";
import type { PaymentProvider } from "../core/provider";
import type { PublicSchema } from "../core/schema";
import type { CanonicalStatus } from "../core/status";
import type {
	PaymentAdminOrder,
	PaymentAdminOrderWithRemote,
	PaymentMoney,
	PaymentOrderCaptureDecision,
	PaymentOrderCommand,
	PaymentOrderDiscrepancy,
	PaymentOrderDiscrepancyResolution,
	PaymentOrderOpenRefund,
	PaymentOrderRefundDecision,
	PaymentOrderRefundOwnership,
	PaymentOrderRefundVerification,
	PaymentOrderRetainedMoney,
	PaymentOrderRetainedRefund,
	PaymentOrderState,
	PaymentOrderUnexplainedMoney,
	PaymentRefundResult,
} from "../core/types";
import type { PaymentEngine, PaymentOptions } from "../plugin-types";
import { heldRefundIds, MAX_NAMED_REFUNDS } from "./attribution";
import {
	amendCaptureDecision,
	captureCeiling,
	captureFixedFloor,
	captureRefundFloor,
	decidableCapture,
	resolveCapture,
} from "./capture-command";
import { commandInputHash, deriveIdempotencyKey } from "./command-input";
import {
	blockingDiscrepancies,
	commitBlock,
	type EvidencePlan,
	evidencePatch,
	evidencePlan,
	rederivePatch,
} from "./commit";
import { providerDiscrepancy, snapshotEvidence, standingDiscrepancy } from "./discrepancy";
import { awaitingCommands, type JournalOperation, readCommands } from "./journals";
import {
	bookedCaptureMinor,
	type CaptureDecision,
	captureGeneration,
	type DiscrepancyResolution,
	hasOpenMoney,
	observedOf,
	type RefundDecision,
	type RefundOwnershipDecision,
	type RefundVerification,
	type ResolvedRefund,
	type RetainedRefundMoney,
	readLedger,
	refundView,
	type UnexplainedMoney,
} from "./ledger";
import {
	dispatchMayBeActive,
	factsPatch,
	type MoneyCommand,
	type MoneyCommandSpec,
	type OperatorOutcome,
	type OperatorResolution,
	type OutcomeUnknownCode,
	refundResponse,
	reportsAlreadyCanceled,
	reportsAlreadyVoided,
	resolveByOperator,
	resolveRefundOwner,
	runMoneyCommand,
	snapshotDiscovery,
} from "./money-command";
import { applyObservedOrder, observedPatch } from "./observation";
import { isBalanceFailure, type OrderFact, type OrderRecord, orderById, orderMoney } from "./order";
import { ORDER_MODEL, WEBHOOK_EVENT_MODEL } from "./order-store";
import { refreshOrder } from "./orders";
import { adminRemote, publicOrder } from "./public-order";
import {
	deliverCallbacksQuietly,
	isProviderReadFailure,
	MAX_HELD_REFUND_READS,
	readRefundDetail,
	reconcileOrder,
	refundReadShowsNoMoney,
	snapshotFacts,
} from "./reconcile";
import {
	type AdminRefundResponse,
	assertConsistent,
	assumedIdentity,
	checkRefund,
	confirmObservedCommands,
	partialExtensionToken,
	type RefundDeps,
	type RefundTarget,
	recordSettlementDiscrepancy,
	recoverOperatorHold,
	recoverRefundCommand,
	refundArgs,
	refundDecisionEntry,
	refundSettlement,
	replyExtra,
	resolveRefundRemainder,
	resultOperations,
	settleThrownReply,
} from "./refund-command";
import {
	bookVerifiedRefunds,
	MAX_VERIFIED_REFUNDS,
	readNamedRefunds,
	type VerifiedRefundAnswer,
	VerifiedRefundsRejected,
} from "./refund-verification";
import { needsReconcile } from "./schedule";
import {
	compact,
	merchantIdentifier,
	moneySchema,
	type PaginationQuery,
	type PaginationQueryInput,
	paginationQuery,
	refreshQuerySchema,
} from "./shared";
import { isDiscrepancy, voidAmountProblem } from "./validate";
import type { StoredWebhookEvent } from "./webhook-events";
import { redeliverDelivery } from "./webhooks";

export type { AdminRefundResponse } from "./refund-command";

/** Tap caps refund references at 50 characters; the plugin applies the strictest provider limit. */
export const MERCHANT_REFUND_ID_MAX_LENGTH = 50;

export interface AdminRefundBody {
	totalAmount: PaymentMoney;
	merchantRefundId: string;
	reason?: string | undefined;
}

/** The refund amount as sent: a decimal string, or a number the plugin turns into one. */
export interface AdminRefundBodyInput extends Omit<AdminRefundBody, "totalAmount"> {
	totalAmount: { amount: string | number; currency: PaymentMoney["currency"] };
}

const refundBodySchema: PublicSchema<AdminRefundBodyInput, AdminRefundBody> = z.object({
	totalAmount: moneySchema,
	/**
	 * The merchant's reference for this refund: one refund per reference, replayed on retry. Padded
	 * values are refused rather than trimmed, because a provider that trims (Tap) would otherwise let
	 * one refund satisfy two references.
	 */
	merchantRefundId: merchantIdentifier(MERCHANT_REFUND_ID_MAX_LENGTH),
	reason: z.string().min(1).max(249).optional(),
});

export interface AdminReasonBody {
	reason?: string | undefined;
}

const reasonBodySchema: PublicSchema<AdminReasonBody | undefined> = z
	.object({ reason: z.string().min(1).max(249).optional() })
	.optional();

export interface AdminListOrdersQuery {
	provider?: string | undefined;
	status?: string | undefined;
	userId?: string | undefined;
	orderReferenceId?: string | undefined;
	providerPaymentId?: string | undefined;
}

const listOrdersQuerySchema: PublicSchema<
	(PaginationQueryInput & AdminListOrdersQuery) | undefined,
	(PaginationQuery & AdminListOrdersQuery) | undefined
> = z
	.object({
		...paginationQuery,
		provider: z.string().optional(),
		status: z.string().optional(),
		userId: z.string().optional(),
		orderReferenceId: z.string().optional(),
		providerPaymentId: z.string().optional(),
	})
	.optional();

export interface AdminListWebhookEventsQuery {
	status?: string | undefined;
	provider?: string | undefined;
	providerOrderId?: string | undefined;
}

const listWebhookEventsQuerySchema: PublicSchema<
	(PaginationQueryInput & AdminListWebhookEventsQuery) | undefined,
	(PaginationQuery & AdminListWebhookEventsQuery) | undefined
> = z
	.object({
		...paginationQuery,
		status: z.string().optional(),
		provider: z.string().optional(),
		providerOrderId: z.string().optional(),
	})
	.optional();

export type AdminAuthorizer = (args: {
	session: { user: User; session: Session };
	endpointContext: GenericEndpointContext;
}) => boolean | Promise<boolean>;

export interface AdminSubpluginOptions {
	isAuthorized: AdminAuthorizer;
}

export interface AdminVoidResponse {
	/** The provider order that was voided. */
	providerOrderId: string;
	status: CanonicalStatus;
	voidId?: string;
	/** Set when an operator resolved the command after verifying it on the provider dashboard. */
	resolvedByOperator?: true;
	/**
	 * A discrepancy block standing on the order when the void settled (live sandbox F12-1): the void
	 * is done, and the block still refuses new refunds and voids until it clears or is lifted.
	 */
	discrepancy?: PaymentOrderDiscrepancy;
}

export interface AdminCancelResponse {
	/** The provider order that was canceled. */
	providerOrderId: string;
	/** `canceled`, or the status a payment that won the race moved the order to. */
	status: CanonicalStatus;
	/** Set when an operator resolved the command after verifying it on the provider dashboard. */
	resolvedByOperator?: true;
	/**
	 * A discrepancy block standing on the order when the cancel settled (live sandbox F12-1): the
	 * cancel is done, and the block still refuses refunds and voids until it clears or is lifted.
	 */
	discrepancy?: PaymentOrderDiscrepancy;
}

interface AdminResolveCommandBase {
	/**
	 * The stuck command's ID: `commands[].id` on the admin order, or `commandId` on the 409 that
	 * reported it. A resolution acts on that command only, never on a newer one that reuses its
	 * reference.
	 */
	commandId: string;
}

/**
 * What the operator verified on the provider dashboard. `not_applied` releases the command and its
 * reservation, and frees its reference; `applied` completes it, so its reference stays used. Only
 * `applied` takes a `refundId`: `not_applied` with one answers 400. Only `not_applied` takes
 * `disownRefundIds` (round 28).
 */
export type AdminResolveCommandBody =
	| (AdminResolveCommandBase & {
			outcome: "applied";
			/**
			 * For a refund: the provider's refund ID, when its record does not carry the request's key
			 * or merchant reference (say, a refund made on the dashboard). The refund stays reserved
			 * until a provider read records it. It must be an ID money can land under: Moyasar's is
			 * `<paymentId>:refund`, never a request's `<paymentId>:refund-attempt:<requestKey>`.
			 */
			refundId?: string | undefined;
			/**
			 * For a refund the provider split into several native operations, none carrying the
			 * request's identity: every part's ID. The parts must be owned by no other command, name no
			 * other request, and together carry the command's amount; each must be an ID money can land
			 * under. Combined with `refundId` when both are sent.
			 */
			refundIds?: string[] | undefined;
			disownRefundIds?: undefined;
	  })
	| (AdminResolveCommandBase & {
			outcome: "not_applied";
			refundId?: undefined;
			refundIds?: undefined;
			/**
			 * For a refund command (round 28): refunds the order books that carry the command's request
			 * key only as observed (a provider copy labelled a dashboard refund with it, and nothing
			 * confirmed it), which you verified on the provider dashboard are not this command's refund,
			 * while its own request never landed. Without them, such a refund answers 409: it may be the
			 * command's. Each ID must be an observed-only carrier when the release is written; a refund
			 * whose key a read confirmed is never disowned (409). The disowned refunds stay booked under
			 * their native IDs, with their callbacks; the released journal record keeps them for audit,
			 * and the response repeats them (`disownedRefundIds`).
			 */
			disownRefundIds?: string[] | undefined;
	  });

const commandIdSchema = z.string().min(1).max(64);
const resolveCommandBodySchema: PublicSchema<AdminResolveCommandBody> = z.discriminatedUnion(
	"outcome",
	[
		z.object({
			commandId: commandIdSchema,
			outcome: z.literal("applied"),
			refundId: z.string().min(1).max(255).optional(),
			refundIds: z.array(z.string().min(1).max(255)).min(1).max(MAX_NAMED_REFUNDS).optional(),
			// Declared so that sending one is refused, not silently stripped.
			disownRefundIds: z
				.custom<undefined>((value) => value === undefined, {
					message: 'disownRefundIds applies only to outcome "not_applied"',
				})
				.optional(),
		}),
		z.object({
			commandId: commandIdSchema,
			outcome: z.literal("not_applied"),
			disownRefundIds: z.array(z.string().min(1).max(255)).min(1).max(MAX_NAMED_REFUNDS).optional(),
			// Declared so that sending one is refused, not silently stripped.
			refundId: z
				.custom<undefined>((value) => value === undefined, {
					message: 'refundId applies only to outcome "applied"',
				})
				.optional(),
			refundIds: z
				.custom<undefined>((value) => value === undefined, {
					message: 'refundIds applies only to outcome "applied"',
				})
				.optional(),
		}),
	],
);

/**
 * What the operator verified on the provider dashboard about a refund the provider settled for part
 * of what it asked and treats as final (`openRefunds` on the admin order lists the candidates).
 */
export interface AdminResolveRefundBody {
	/** The provider's refund ID. */
	refundId: string;
	/**
	 * What the provider settled for it, in the order's currency. For a disputed refund: from the
	 * amount settled before the dispute up to the claim (`openRefunds[].disputed.decidable`). For a
	 * pending or unknown refund the latest complete provider read no longer shows
	 * (`openRefunds[].omittedAt`): exactly what it settled before (usually 0). For a partial
	 * settlement the provider treats as final: more than 0 and less than the refund asked for; the
	 * rest is released once a provider read reports exactly this amount settled.
	 */
	settledAmount: PaymentMoney;
	/**
	 * The generation the operator reviewed (`openRefunds[].generation`; the same value as
	 * `openRefunds[].disputed.generation` for a dispute). Required for a disputed or omitted refund
	 * (round 21): a dispute or omission raised, enlarged or decided since the operator looked answers
	 * 409 `DECISION_STALE` with the current scope instead of being settled by mistake. Also how a
	 * partial decision is extended to a larger claim (round 22): the same amount without it is a
	 * retry that answers `unchanged`; for a decision held on the block, name `discrepancy.generation`.
	 * Refused for a refund with nothing to decide (409 `NOTHING_TO_RESOLVE`).
	 */
	generation?: string | undefined;
	/** The earlier name of `generation` (round 19), still accepted; send one of the two. */
	disputeGeneration?: string | undefined;
}

/** The settled amount as sent: a decimal string, or a number the plugin turns into one. */
export interface AdminResolveRefundBodyInput extends Omit<AdminResolveRefundBody, "settledAmount"> {
	settledAmount: { amount: string | number; currency: PaymentMoney["currency"] };
}

const resolveRefundBodySchema: PublicSchema<AdminResolveRefundBodyInput, AdminResolveRefundBody> =
	z.object({
		refundId: z.string().min(1).max(255),
		settledAmount: moneySchema,
		generation: z.string().min(1).max(64).optional(),
		disputeGeneration: z.string().min(1).max(64).optional(),
	});

export interface AdminResolveRefundResponse {
	resolved: true;
	refundId: string;
	settledAmountMinor: number;
	/**
	 * What the order released for this refund as committed when the call answers: the unsettled rest,
	 * once a recorded success reports exactly `settledAmountMinor` (or a provider failure report
	 * released it). 0 while the provider has not reported that success: the rest stays reserved.
	 */
	releasedAmountMinor: number;
	/**
	 * What the order still reserves for this refund and will release once a provider read reports
	 * exactly `settledAmountMinor` settled. 0 once the release took effect.
	 */
	pendingReleaseAmountMinor: number;
	/**
	 * `updated` when this call recorded the decision; `corrected` when it replaced an earlier final
	 * amount that newer provider money invalidated (`previousSettledAmountMinor`); `unchanged` when
	 * the order already had it.
	 */
	refund: "updated" | "corrected" | "unchanged";
	/**
	 * What the decision rested on: `partial` (a final partial settlement), `dispute` (a disputed
	 * refund's stated settlement) or `omitted` (0 settled for a reservation the latest complete read no
	 * longer shows). Every decision this call recorded is in `order.refundDecisions`.
	 */
	basis: "partial" | "dispute" | "omitted";
	/** The earlier final amount a `corrected` decision replaced. */
	previousSettledAmountMinor?: number;
	order: PaymentAdminOrder;
}

/**
 * An operator's decision on a disputed capture (`resolve-capture`, round 21): the gross capture the
 * provider holds for it, as checked on the provider's dashboard.
 */
export interface AdminResolveCaptureBody {
	/** The provider's capture (payment) ID, as `discrepancy.captures` names it. */
	captureId: string;
	/**
	 * The gross capture, in the order's currency: an amount in `discrepancy.captures[id].decidable`,
	 * or in its `rejectable` range when no copy's capture fits the order (a decision that rejects that
	 * evidence). Below what the order booked is an audited correction.
	 */
	capturedAmount: PaymentMoney;
	/** The dispute's generation you reviewed (`discrepancy.captures[id].generation`). */
	generation: string;
	/**
	 * Why you decided so (round 25), recorded in `order.captureDecisions`. Optional; worth giving when
	 * the decision rejects evidence the order cannot fit (`discrepancy.captures[id].rejectable`).
	 */
	reason?: string | undefined;
}

/** The capture amount as sent: a decimal string, or a number the plugin turns into one. */
export interface AdminResolveCaptureBodyInput
	extends Omit<AdminResolveCaptureBody, "capturedAmount"> {
	capturedAmount: { amount: string | number; currency: PaymentMoney["currency"] };
}

const resolveCaptureBodySchema: PublicSchema<
	AdminResolveCaptureBodyInput,
	AdminResolveCaptureBody
> = z.object({
	captureId: z.string().min(1).max(255),
	capturedAmount: moneySchema,
	generation: z.string().min(1).max(64),
	reason: z.string().trim().min(1).max(500).optional(),
});

/**
 * An operator's amendment of a decided capture (`amend-capture`, round 25): a correction of their own
 * earlier decision after checking the provider's final statement. Provider reports inside the range a
 * decision reviewed stay final; only this audited call changes the booking.
 */
export interface AdminAmendCaptureBody {
	/** The provider's capture (payment) ID, as `order.captureDecisions[].captureId` names it. */
	captureId: string;
	/** The latest decision for the capture you reviewed (`order.captureDecisions[].id`). */
	decisionId: string;
	/**
	 * The gross capture, in the order's currency: from what the order's refunds need from the capture
	 * up to what the order can capture for it.
	 */
	capturedAmount: PaymentMoney;
	/** Why the decision is amended, as recorded in `order.captureDecisions`. */
	reason: string;
}

/** The amendment as sent: the amount as a decimal string, or a number the plugin turns into one. */
export interface AdminAmendCaptureBodyInput extends Omit<AdminAmendCaptureBody, "capturedAmount"> {
	capturedAmount: { amount: string | number; currency: PaymentMoney["currency"] };
}

const amendCaptureBodySchema: PublicSchema<AdminAmendCaptureBodyInput, AdminAmendCaptureBody> =
	z.object({
		captureId: z.string().min(1).max(255),
		decisionId: z.string().min(1).max(64),
		capturedAmount: moneySchema,
		reason: z.string().trim().min(1).max(500),
	});

export interface AdminAmendCaptureResponse {
	amended: true;
	captureId: string;
	capturedAmountMinor: number;
	/** What the order booked for the capture before this amendment. */
	previousCapturedAmountMinor: number;
	/** `updated` when this call recorded the amendment; `unchanged` on a retry or the same amount. */
	capture: "updated" | "unchanged";
	/** The amendment booked less than before: the capture callback carries `correction: true`. */
	correction: boolean;
	/** The audit entry this call recorded (`order.captureDecisions`); absent on `unchanged`. */
	decisionId?: string;
	order: PaymentAdminOrder;
}

export interface AdminResolveCaptureResponse {
	resolved: true;
	captureId: string;
	capturedAmountMinor: number;
	/** What the order booked for the capture before this decision. */
	previousCapturedAmountMinor: number;
	/** `updated` when this call recorded the decision; `unchanged` on a retry of the same one. */
	capture: "updated" | "unchanged";
	/**
	 * The decision booked less than before: the order's captured total went down, and the capture
	 * callback it owed carries `correction: true` with the signed change.
	 */
	correction: boolean;
	order: PaymentAdminOrder;
}

export interface AdminResolveCommandResponse {
	resolved: true;
	commandId: string;
	operation: JournalOperation;
	reference: string;
	outcome: OperatorOutcome;
	/** `unchanged` when the journal already said this: the endpoint is idempotent. */
	command: OperatorResolution;
	/**
	 * Round 28: the observed-only refunds the release disowned (`disownRefundIds`), as the released
	 * record keeps them; a repeat of the release answers them again.
	 */
	disownedRefundIds?: string[];
	/**
	 * Round 29: the competing confirmed request keys an `applied` call overruled on the refunds it
	 * named. Naming such a refund is an ownership decision, kept in `order.refundOwnership`.
	 */
	overruledKeys?: string[];
	order: PaymentAdminOrder;
}

/**
 * Who owns recorded native refunds (round 29): one refund command, or none. Use it when a provider
 * report confirmed two requests' keys on one refund, or confirmed a command's key on a refund you
 * verified on the provider dashboard is not that command's. The decision outranks every key report:
 * only the named command may take the refunds (a pending one whose amount they carry completes in the
 * same write), and every other command stops counting them, so it can be released with
 * `resolveCommand` `not_applied` once its other carriers are checked. Audited in
 * `order.refundOwnership`.
 */
export interface AdminResolveRefundOwnerBody {
	/** The recorded native refund IDs (`refundId` and `refundIds` combine). */
	refundId?: string | undefined;
	refundIds?: string[] | undefined;
	/** The owning refund command (`commands[].id`), or null when the refunds belong to no command. */
	commandId: string | null;
	/** Why: what the provider dashboard showed. Kept in the audit. */
	reason: string;
}

const resolveRefundOwnerBodySchema: PublicSchema<AdminResolveRefundOwnerBody> = z
	.object({
		refundId: z.string().min(1).max(255).optional(),
		refundIds: z.array(z.string().min(1).max(255)).min(1).max(MAX_NAMED_REFUNDS).optional(),
		commandId: commandIdSchema.nullable(),
		reason: z.string().trim().min(1).max(500),
	})
	.refine((body) => body.refundId !== undefined || body.refundIds !== undefined, {
		message: "name at least one refund (refundId or refundIds)",
	});

export interface AdminResolveRefundOwnerResponse {
	resolved: true;
	refundIds: string[];
	commandId: string | null;
	/** `updated` when this call recorded the decision; `unchanged` when the ledger already said it. */
	ownership: "updated" | "unchanged";
	/**
	 * Other request keys a report had confirmed on the refunds, which the decision overruled. Empty on
	 * an `unchanged` repeat: the first call already overruled them.
	 */
	overruledKeys: string[];
	order: PaymentAdminOrder;
}

/**
 * An operator's decision to lift a discrepancy block whose provider reads are complete and
 * consistent but fall short of the money the block retained, after the provider confirmed the real
 * amounts (`resolve-discrepancy`).
 */
export interface AdminResolveDiscrepancyBody {
	/** The block's `generation` as the admin order shows it: a newer block is never lifted by mistake. */
	generation: string;
	/** Why: what the provider's support confirmed. Kept in the order's audit. */
	reason: string;
}

const resolveDiscrepancyBodySchema: PublicSchema<AdminResolveDiscrepancyBody> = z.object({
	generation: z.string().min(1).max(64),
	reason: z.string().trim().min(1).max(500),
});

export interface AdminResolveDiscrepancyResponse {
	resolved: true;
	generation: string;
	/**
	 * `lifted`: the read fell short of what the block required and this call waived it (the audit
	 * lists what). `covered`: the read covered everything by ordinary proof, so the block cleared as
	 * any reconciliation would have cleared it; the audit records the call with `covered: true` and
	 * nothing waived.
	 */
	outcome: "lifted" | "covered";
	/** The audit entry this call recorded (also in `order.discrepancyResolutions`). */
	resolution: PaymentOrderDiscrepancyResolution;
	order: PaymentAdminOrder;
}

/**
 * Native refunds an operator asks the engine to read and book one by one (`verify-refunds`, round
 * 17): refunds the provider's order read cannot reach (a history past the adapter's documented
 * bound, a refund the list does not show yet). IDs as the provider names them, at most
 * `MAX_VERIFIED_REFUNDS` items per call as submitted (duplicates are removed afterwards).
 */
export interface AdminVerifyRefundsBody {
	refundIds: string[];
	/** Why, when there is something to say (a support ticket, the provider's confirmation). */
	reason?: string | undefined;
}

const verifyRefundsBodySchema: PublicSchema<AdminVerifyRefundsBody> = z.object({
	refundIds: z.array(z.string().trim().min(1).max(255)).min(1).max(MAX_VERIFIED_REFUNDS),
	reason: z.string().trim().min(1).max(500).optional(),
});

export interface AdminVerifyRefundsResponse {
	/**
	 * Each distinct ID named, in the order named, by `refundId`: `booked` (its own provider read passed
	 * every check and the call's write recorded it, with the state and amount it showed),
	 * `inconclusive` (the read passed the checks but showed no money and no failure, so nothing was
	 * recorded), `unreadable` (the read failed, an adapter's refusal that is not about identity
	 * included) or `foreign` (it answered for another refund, order, currency or merchant account),
	 * with `reason` for all but `booked`. Only `booked` refunds changed the order.
	 */
	refunds: VerifiedRefundAnswer[];
	/** The audit entry this call recorded (also in `order.refundVerifications`). */
	verification: PaymentOrderRefundVerification;
	order: PaymentAdminOrder;
}

function badRequest(code: PaymentErrorCode, message?: string): APIError {
	return new APIError("BAD_REQUEST", {
		code,
		message: message ?? PAYMENT_ERROR_CODES[code].message,
	});
}

/** A 409 for an unresolved command, naming it so an operator can resolve it by its ID. */
function uncertain(code: PaymentErrorCode, message: string, commandId?: string): APIError {
	return new APIError("CONFLICT", { code, message, ...(commandId ? { commandId } : {}) });
}

/** The operation's unknown-outcome 409, with why the outcome could not be verified. */
function outcomeUnknown(code: OutcomeUnknownCode, why: string, commandId: string | undefined) {
	return uncertain(code, `${PAYMENT_ERROR_CODES[code].message} (${why})`, commandId);
}

export async function assertAdmin(
	isAuthorized: AdminAuthorizer,
	ctx: GenericEndpointContext,
): Promise<{ user: User; session: Session }> {
	const session = await getSessionFromCtx(ctx);
	if (!session?.user)
		throw new APIError("UNAUTHORIZED", {
			message: PAYMENT_ERROR_CODES.AUTH_REQUIRED.message,
			code: "AUTH_REQUIRED",
		});
	if (!(await isAuthorized({ session, endpointContext: ctx })))
		throw new APIError("FORBIDDEN", {
			message: PAYMENT_ERROR_CODES.ADMIN_FORBIDDEN.message,
			code: "ADMIN_FORBIDDEN",
		});
	return session;
}

/**
 * Maps a failed provider command to a response. Only what the error itself says is reported: a
 * plugin error's code, `PROVIDER_RATE_LIMITED` for throttling, the operation's failure code for a
 * definitive refusal, and `uncertainCode` for everything else (the command then stays unresolved,
 * because `send` frees a reservation only for a definitive refusal).
 *
 * An unknown outcome (`REFUND_OUTCOME_UNKNOWN`, `VOID_OUTCOME_UNKNOWN`, `CANCEL_OUTCOME_UNKNOWN`) is
 * always 409 with the command's `commandId`, whatever made it unknown (a timeout, a 5xx, a thrown
 * error), and the same status the recovery of that command answers: the request conflicts with an
 * unresolved command on the order, and retrying the same request (or the sweeper, for a refund)
 * resolves it. A 5xx would tell clients the engine failed, and some retry those blindly. An
 * unknown outcome is logged as a warning that says so; only a real failure is an error.
 *
 * For a money command, a typed money discrepancy (P8) answers 409 `PROVIDER_DISCREPANCY`: `send`
 * already persisted the block. It names the command unless a refusal before dispatch released it
 * (`releasedOnRejection`: the send was the command's first dispatch).
 */
function mapProviderFailure(
	ctx: GenericEndpointContext,
	error: unknown,
	operation: string,
	code: PaymentErrorCode,
	uncertainCode: PaymentErrorCode = code,
	commandId?: string,
	releasedOnRejection = true,
	/** The order as stored after the block was recorded (round 25): the 409 names its disputes. */
	latest?: OrderRecord,
): never {
	if (error instanceof APIError) throw error;
	const outcomeUnknown = uncertainCode !== code;
	if (outcomeUnknown && isDiscrepancy(error)) {
		ctx.context.logger.warn(
			`gcc-payments: the ${operation} met provider money that does not add up: ${error.message}`,
		);
		const released = releasedOnRejection && isDefinitiveRejection(error);
		throw providerDiscrepancy(latest, {
			reason: error.message,
			commandId: released ? undefined : commandId,
		});
	}
	// A read that met money which does not add up recorded a block; repeating it cannot help, so it
	// answers 409 whether the engine or the adapter (a typed `PaymentProviderError`) rejected the
	// money. 502 stays for transport and provider failures a retry may fix.
	if (isDiscrepancy(error)) {
		ctx.context.logger.warn(
			`gcc-payments: the ${operation} met provider money that does not add up: ${error.message}`,
		);
		throw uncertain(code, `${PAYMENT_ERROR_CODES[code].message}: ${error.message}`);
	}
	const detail = error instanceof Error ? error.message : String(error);
	if (error instanceof PaymentProviderError && error.rateLimited)
		ctx.context.logger.warn(`gcc-payments: the provider throttled the ${operation}: ${detail}`);
	else if (outcomeUnknown && !isDefinitiveRejection(error))
		logUnknownOutcome(ctx, operation, detail);
	else ctx.context.logger.error(`gcc-payments: ${operation} failed: ${detail}`);
	if (error instanceof PaymentPluginError) {
		if (error.rejected) throw badRequest(error.code, error.message);
		throw uncertain(
			uncertainCode,
			`${PAYMENT_ERROR_CODES[uncertainCode].message}: ${error.message}`,
			commandId,
		);
	}
	if (error instanceof PaymentProviderError) {
		if (error.rateLimited)
			throw new APIError("TOO_MANY_REQUESTS", {
				message: PAYMENT_ERROR_CODES.PROVIDER_RATE_LIMITED.message,
				code: "PROVIDER_RATE_LIMITED",
			});
		if (isDefinitiveRejection(error) || !outcomeUnknown)
			throw new APIError("BAD_GATEWAY", {
				message: error.message,
				code: isDefinitiveRejection(error) ? code : uncertainCode,
			});
		throw uncertain(
			uncertainCode,
			`${PAYMENT_ERROR_CODES[uncertainCode].message}: ${error.message}`,
			commandId,
		);
	}
	if (outcomeUnknown)
		throw uncertain(uncertainCode, PAYMENT_ERROR_CODES[uncertainCode].message, commandId);
	throw new APIError("INTERNAL_SERVER_ERROR", {
		message: PAYMENT_ERROR_CODES[uncertainCode].message,
		code: uncertainCode,
	});
}

/** The one log line for a money command whose outcome is not known: a warning, never an error. */
function logUnknownOutcome(ctx: GenericEndpointContext, operation: string, detail: string): void {
	ctx.context.logger.warn(
		`gcc-payments: the ${operation} outcome is unknown; the command stays pending until it is verified: ${detail}`,
	);
}

/**
 * The void a reply verified on its own: the provider named the reversal (`voidId`), and any amount
 * it reported is one the payment can hold (`bound`). Undefined otherwise; the caller then verifies
 * the void from a read.
 */
function verifiedVoid(
	voided: { id: string; amountMinor?: number } | undefined,
	bound: number,
): { id: string; amountMinor?: number } | undefined {
	if (!voided || voidAmountProblem(voided.amountMinor, bound)) return undefined;
	return voided;
}

/** Facts for a snapshot plus the void the provider just confirmed, without counting it twice. */
function voidFacts(
	order: OrderRecord,
	remote: PaymentOrderState,
	voided: { id: string; amountMinor?: number } | undefined,
): OrderFact[] {
	const facts = snapshotFacts(order, remote);
	if (!voided || remote.operations?.some((operation) => operation.kind === "voided")) return facts;
	// The snapshot reports the void only through its status: use the provider's own void ID and
	// amount, already validated, instead of the synthetic fact `snapshotFacts` derives from the
	// payment ID.
	const synthetic = facts.findIndex((fact) => fact.kind === "voided");
	if (synthetic >= 0) facts.splice(synthetic, 1);
	facts.push({
		kind: "voided",
		id: voided.id,
		...(voided.amountMinor !== undefined ? { amountMinor: voided.amountMinor } : {}),
	});
	return facts;
}

/**
 * A payment can be voided while it is authorised or captured and untouched by refunds, including a
 * refund an operator confirmed that no provider read has recorded yet.
 */
function checkVoid(order: OrderRecord): { already: boolean } {
	if (order.status === "voided") return { already: true };
	assertConsistent(order);
	if (!["authorised", "partially_captured", "fully_captured"].includes(order.status))
		throw badRequest("OPERATION_NOT_SUPPORTED", `A ${order.status} order cannot be voided`);
	const money = orderMoney(order);
	// Unexplained refunded money (round 10 I4) is held by the discrepancy block, refused above.
	if (money.refunded > 0 || money.pendingRefund > 0 || money.claimed > 0)
		throw badRequest(
			"OPERATION_NOT_SUPPORTED",
			"A refunded payment cannot be voided; refund the remainder instead",
		);
	return { already: false };
}

function checkCancel(order: OrderRecord): { already: boolean } {
	if (order.status === "canceled") return { already: true };
	if (!["new", "approved"].includes(order.status) || order.capturedAmountMinor > 0)
		throw badRequest(
			"OPERATION_NOT_SUPPORTED",
			"Only an unpaid checkout can be canceled; void or refund a paid one",
		);
	return { already: false };
}

/**
 * The commands an operator may have to resolve: pending ones, confirmed ones awaiting a read, and
 * completed refunds whose reference-only attribution is no longer unique (reserved again until the
 * reference is unique or an operator confirms their refund IDs).
 */
function unresolvedCommands(order: OrderRecord): PaymentOrderCommand[] {
	return readCommands(order.moneyCommands).flatMap((entry): PaymentOrderCommand[] => {
		// A refund a read matched by its merchant reference alone keeps its dispatch fields while its
		// own request may still be landing (round 10 I6): its reservation time and in-flight state are
		// the ones an operator decision waits on (round 11 N1). Round 31 (engine important 1): so does
		// a result a read saved during the dispatch, and its reopened hold.
		const dispatch = entry.state === "released" ? undefined : entry;
		const target =
			entry.state === "pending"
				? entry
				: entry.state === "completed"
					? (entry.awaiting ??
						(entry.unproven && entry.binding
							? { ...entry.binding, operation: "refund" as const, reservedAt: entry.reservedAt }
							: undefined))
					: undefined;
		if (!target?.operation || target.reference === undefined || !entry.id) return [];
		return [
			{
				id: entry.id,
				operation: target.operation,
				reference: target.reference,
				state: entry.state === "pending" ? "pending" : "awaiting_reconciliation",
				...(target.amountMinor !== undefined ? { amountMinor: target.amountMinor } : {}),
				...(target.currency !== undefined ? { currency: target.currency } : {}),
				reservedAt: target.reservedAt !== undefined ? new Date(target.reservedAt) : null,
				inFlight: dispatch !== undefined && dispatchMayBeActive(dispatch),
			},
		];
	});
}

/**
 * Round 31 (engine important 4): the refund IDs a command's operator hold names that the order has
 * not recorded and whose own provider read, made now for a `not_applied` decision, shows no money
 * (`refundReadShowsNoMoney`): the adapter answers that the refund does not exist (round 32: its typed
 * `refundNotFound`, never a bare 404, which may be about the invoice it read), the read is refused as
 * another order's refund (another charge, invoice or account; not an answer under another refund ID
 * that shows money), or the provider reports nothing under it (no money, not succeeded). A hold whose every named refund is recorded failed or is one of these can be
 * released (`releasableHold`): a typo, a refund of another charge, or Moyasar's `<paymentId>:refund`
 * named for a request that failed under its attempt ID. Nothing read here is booked: the decision's
 * follow-up read records what the provider shows. A read that fails another way, or more unrecorded
 * IDs than `MAX_HELD_REFUND_READS`, proves nothing, and the hold stays.
 */
async function unshownHeldRefunds(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	row: OrderRecord,
	providerOrderId: string,
	commandId: string,
): Promise<string[]> {
	const entry = readCommands(row.moneyCommands).find((candidate) => candidate.id === commandId);
	if (entry?.state !== "completed" || entry.awaiting?.operation !== "refund") return [];
	if (!provider.fetchRefund) return [];
	const recorded = new Set(
		Object.values(readLedger(row.appliedOperations).entries).flatMap((ledgerEntry) =>
			ledgerEntry.kind === "refunded" ? [ledgerEntry.id] : [],
		),
	);
	const unrecorded = heldRefundIds(entry.awaiting).filter((id) => !recorded.has(id));
	if (unrecorded.length === 0 || unrecorded.length > MAX_HELD_REFUND_READS) return [];
	const unshown: string[] = [];
	for (const refundId of unrecorded) {
		try {
			const { operation } = await readRefundDetail(ctx, provider, row, providerOrderId, refundId);
			if (operation.amountMinor === 0 && (operation.state ?? "succeeded") !== "succeeded")
				unshown.push(refundId);
		} catch (error) {
			if (refundReadShowsNoMoney(error)) unshown.push(refundId);
		}
	}
	return unshown;
}

/**
 * Runs an operator decision's write (round 22, Neon review important 1): a balance invariant the
 * decision would break (`isBalanceFailure`: refunds above the captured money) answers
 * `409 BALANCE_INVARIANT` with nothing changed, never an unhandled 500.
 */
async function operatorDecision<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (isBalanceFailure(error))
			throw new APIError("CONFLICT", {
				code: "BALANCE_INVARIANT",
				message: `${PAYMENT_ERROR_CODES.BALANCE_INVARIANT.message}: ${error.message}`,
			});
		throw error;
	}
}

/**
 * Refunds whose money the order still reserves (open, or the unsettled rest of a partial success),
 * and refunds an operator must decide: a standing dispute or omission, or a partial decision a larger
 * effective claim outgrew (round 24, engine w5: also one the standing block holds while the ledger
 * books the refund settled, which reserves nothing).
 */
function openRefunds(order: OrderRecord): PaymentOrderOpenRefund[] {
	const ledger = readLedger(order.appliedOperations);
	return Object.values(ledger.entries).flatMap((entry): PaymentOrderOpenRefund[] => {
		if (entry.kind !== "refunded") return [];
		const view = refundView(entry);
		const state = entry.money;
		// Every standing dispute or omission is listed with its generation, also one that reserves
		// nothing (round 22, engine important 7: a frozen refund whose floor is its claim still blocks
		// money commands and needs a decision).
		const standing =
			state?.disputed === true ||
			(state?.omitted !== undefined && state.omitted.generation === state.generation);
		const open = hasOpenMoney(view) && view.state !== "failed";
		// The refund as a decision sees it (round 24, engine w5): the ledger's entry joined with what a
		// standing block retained for it, and the decision whichever of them owns it holds
		// (`refundDecisionEntry`). Outside a dispute, its claim is the one a partial decision covers.
		const joined = refundDecisionEntry(ledger, { id: order.provider }, entry.id);
		const effectiveClaimMinor =
			joined && !state?.disputed
				? refundView(joined.resolvable).requestedMinor
				: view.requestedMinor;
		const decision = state?.disputed ? undefined : joined?.entry.money?.decision;
		const partial = decision?.basis === "partial" ? decision : undefined;
		// The token follows the decision's owner and is bound to the effective claim (round 23, engine
		// blocker 2; round 24, engine blocker 3: `partialExtensionToken`).
		const extensionToken =
			partial && effectiveClaimMinor > partial.coveredMinor
				? partialExtensionToken(entry, effectiveClaimMinor, ledger.discrepancy)
				: undefined;
		if (!open && !standing && extensionToken === undefined) return [];
		const settledMinor = view.state === "succeeded" ? view.amountMinor : 0;
		// What the order actually reserves: the booked entry only, never a block's retained evidence.
		const reservedMinor = !open
			? 0
			: view.state === "succeeded"
				? view.remainderMinor
				: view.amountMinor;
		// The refund's money state (round 20): a standing dispute with the range an operator may decide
		// (from the floor to the claim), and, after an earlier decision, the claim it covered and the
		// uncovered part still reserved (round 21: also while a later claim disputes it again).
		const covered = state?.resolvedMinor ?? decision?.coveredMinor;
		const omitted =
			state?.omitted && state.omitted.generation === state.generation ? state.omitted : undefined;
		return [
			{
				refundId: entry.id,
				// A standing dispute over a failure the evidence also contradicts is held open: pending.
				state: view.state === "failed" ? "pending" : view.state,
				requestedMinor: effectiveClaimMinor,
				settledMinor,
				reservedMinor,
				// A partial decision a larger claim outgrew names the generation an extension must state
				// (round 22, engine blocker 1).
				...(state && (state.disputed || omitted)
					? { generation: state.generation }
					: extensionToken !== undefined
						? { generation: extensionToken }
						: {}),
				...(state?.disputed
					? {
							disputed: {
								claimedMinor: view.requestedMinor,
								generation: state.generation,
								settledBeforeMinor: state.floorMinor,
								decidable: { fromMinor: state.floorMinor, toMinor: view.requestedMinor },
							},
						}
					: {}),
				...(covered !== undefined && (reservedMinor > 0 || extensionToken !== undefined)
					? {
							coveredMinor: Math.min(covered, effectiveClaimMinor),
							uncoveredMinor: reservedMinor,
						}
					: {}),
				...(omitted
					? { omittedAt: new Date(omitted.observedAt), omittedClaimMinor: omitted.claimMinor }
					: {}),
			},
		];
	});
}

/** One source's retained money as admin endpoints report it. */
function retainedMoneyOf(money: RetainedRefundMoney): PaymentOrderRetainedMoney {
	return {
		state: money.state,
		amountMinor: money.amountMinor,
		...(money.open ? { requestedMinor: money.open.amountMinor } : {}),
	};
}

/** The standing discrepancy block as admin endpoints report it, with its support diagnostics. */
function discrepancyOf(order: OrderRecord): PaymentOrderDiscrepancy | null {
	const ledger = readLedger(order.appliedOperations);
	const blocked = ledger.discrepancy;
	if (!blocked) return null;
	const refundEvidence: Record<string, PaymentOrderRetainedRefund> = {};
	for (const [id, retained] of Object.entries(blocked.refundEvidence ?? {}))
		refundEvidence[id] = {
			...(retained.detail ? { detail: retainedMoneyOf(retained.detail) } : {}),
			...(retained.list ? { list: retainedMoneyOf(retained.list) } : {}),
			...(retained.finalSettled !== undefined ? { finalSettledMinor: retained.finalSettled } : {}),
		};
	const unexplained = unexplainedOf(blocked.unexplained);
	return {
		reason: blocked.reason,
		observedAt: new Date(blocked.observedAt),
		generation: blocked.generation,
		refundIds: blocked.refundIds ?? [],
		voidIds: blocked.voidIds ?? [],
		...(Object.keys(refundEvidence).length > 0 ? { refundEvidence } : {}),
		...(blocked.voidEvidence && Object.keys(blocked.voidEvidence).length > 0
			? { voidEvidence: { ...blocked.voidEvidence } }
			: {}),
		...(unexplained ? { unexplained } : {}),
		...(blocked.unshown
			? {
					unshown: {
						refundIds: [...blocked.unshown.refundIds],
						shortfallMinor: blocked.unshown.shortfallMinor,
						raisedAt: new Date(blocked.unshown.raisedAt),
					},
				}
			: {}),
		...(blocked.captures && Object.keys(blocked.captures).length > 0
			? {
					captures: Object.fromEntries(
						Object.entries(blocked.captures).map(([id, capture]) => {
							const provider = { id: order.provider };
							const entry = ledger.entries[ledgerKey(provider, { kind: "captured", id })];
							// What the ledger actually books (round 22, engine important 6): never the proven
							// amount standing in for a booking that did not happen.
							const booked = entry?.kind === "captured" ? bookedCaptureMinor(entry) : 0;
							const refundFloorMinor = captureRefundFloor(order, ledger, provider, id);
							// The range stops at what the order can capture (round 25, engine blocker 3): it
							// never advertises an amount the decision's write must refuse.
							const ceilingMinor = captureCeiling(order, ledger, provider, id);
							// What no operator can release (round 26, engine blocker 3; round 27, engine blocker 6):
							// settled refunds and refunds still open at the provider. When they alone exceed every
							// claim, the view offers the floor-preserving rejection.
							const fixedFloorMinor = captureFixedFloor(order, ledger, provider, id);
							return [
								id,
								{
									provenMinor: capture.provenMinor,
									claimedMinor: capture.claimedMinor,
									bookedMinor: booked,
									generation: captureGeneration(blocked, capture),
									refundFloorMinor,
									ceilingMinor,
									observedMinor: observedOf(capture),
									...decidableCapture(capture, refundFloorMinor, ceilingMinor, fixedFloorMinor),
								},
							];
						}),
					),
				}
			: {}),
	};
}

/** A block's unexplained-money hold as admin endpoints report it (round 13). */
function unexplainedOf(
	held: UnexplainedMoney | undefined,
): PaymentOrderUnexplainedMoney | undefined {
	if (!held?.refunds && !held?.voids) return undefined;
	const part = (hold: NonNullable<UnexplainedMoney["refunds"]>) => ({
		requiredMinor: hold.requiredMinor,
		unexplainedMinor: hold.unexplainedMinor,
		...(hold.exceedsCeiling ? { exceedsCeiling: true as const } : {}),
		raisedAt: new Date(hold.raisedAt),
	});
	return {
		...(held.refunds ? { refunds: part(held.refunds) } : {}),
		...(held.voids ? { voids: part(held.voids) } : {}),
	};
}

/** One required refund's comparison as admin endpoints report it. */
function resolvedRefundOf(refund: ResolvedRefund) {
	return {
		refundId: refund.id,
		retained: {
			...(refund.retained.detail ? { detail: retainedMoneyOf(refund.retained.detail) } : {}),
			...(refund.retained.list ? { list: retainedMoneyOf(refund.retained.list) } : {}),
		},
		read: { state: refund.read.state, amountMinor: refund.read.amountMinor },
	};
}

/** One audited `verify-refunds` call as admin endpoints report it. */
function verificationOf(verification: RefundVerification): PaymentOrderRefundVerification {
	return {
		id: verification.id,
		actor: verification.actor,
		verifiedAt: new Date(verification.verifiedAt),
		...(verification.reason !== undefined ? { reason: verification.reason } : {}),
		refunds: verification.refunds.map((refund) => ({
			refundId: refund.id,
			outcome: refund.outcome,
			...(refund.state !== undefined ? { state: refund.state } : {}),
			...(refund.amountMinor !== undefined ? { amountMinor: refund.amountMinor } : {}),
		})),
	};
}

/** One audited `resolve-refund` decision as admin endpoints report it. */
function decisionOf(decision: RefundDecision): PaymentOrderRefundDecision {
	return {
		id: decision.id,
		actor: decision.actor,
		decidedAt: new Date(decision.decidedAt),
		refundId: decision.refundId,
		settledMinor: decision.settledMinor,
		requestedMinor: decision.requestedMinor,
		basis: decision.basis,
		...(decision.dispute !== undefined ? { disputeGeneration: decision.dispute } : {}),
		...(decision.omission !== undefined ? { omissionGeneration: decision.omission } : {}),
		...(decision.previousSettledMinor !== undefined
			? { previousSettledMinor: decision.previousSettledMinor }
			: {}),
	};
}

/** One audited block resolution as admin endpoints report it. */
function resolutionOf(resolution: DiscrepancyResolution): PaymentOrderDiscrepancyResolution {
	return {
		id: resolution.id,
		generation: resolution.generation,
		blockReason: resolution.blockReason,
		reason: resolution.reason,
		actor: resolution.actor,
		resolvedAt: new Date(resolution.resolvedAt),
		covered: resolution.covered === true,
		refunds: (resolution.refunds ?? []).map(resolvedRefundOf),
		voids: (resolution.voids ?? []).map((entry) => ({
			voidId: entry.id,
			retainedMinor: entry.retainedMinor,
			readMinor: entry.readMinor,
		})),
		capped: (resolution.capped ?? []).map((refund) => ({
			...resolvedRefundOf(refund),
			capacityMinor: refund.capacityMinor,
		})),
		unexplained: {
			...(resolution.unexplained?.refunds
				? { refunds: { ...resolution.unexplained.refunds } }
				: {}),
			...(resolution.unexplained?.voids ? { voids: { ...resolution.unexplained.voids } } : {}),
		},
		...(resolution.partialRead ? { partialRead: resolution.partialRead } : {}),
		...(resolution.unshown
			? {
					unshown: {
						refundIds: [...resolution.unshown.refundIds],
						shortfallMinor: resolution.unshown.shortfallMinor,
					},
				}
			: {}),
		...(resolution.captures && Object.keys(resolution.captures).length > 0
			? {
					captures: Object.fromEntries(
						Object.entries(resolution.captures).map(([id, capture]) => [
							id,
							{ provenMinor: capture.provenMinor, claimedMinor: capture.claimedMinor },
						]),
					),
				}
			: {}),
	};
}

/** One audited `resolve-capture` decision as admin endpoints report it (round 21). */
function captureDecisionOf(decision: CaptureDecision): PaymentOrderCaptureDecision {
	return {
		id: decision.id,
		actor: decision.actor,
		decidedAt: new Date(decision.decidedAt),
		captureId: decision.captureId,
		capturedMinor: decision.capturedMinor,
		provenMinor: decision.provenMinor,
		claimedMinor: decision.claimedMinor,
		generation: decision.generation,
		previousBookedMinor: decision.previousBookedMinor,
		...(decision.correction ? { correction: true as const } : {}),
		...(decision.rejectedEvidence ? { rejectedEvidence: true as const } : {}),
		...(decision.rejectedMinor !== undefined ? { rejectedMinor: [...decision.rejectedMinor] } : {}),
		...(decision.amends !== undefined ? { amends: decision.amends } : {}),
		...(decision.reason !== undefined ? { reason: decision.reason } : {}),
		...(decision.refundFloorMinor !== undefined
			? { refundFloorMinor: decision.refundFloorMinor }
			: {}),
		...(decision.ceilingMinor !== undefined ? { ceilingMinor: decision.ceilingMinor } : {}),
	};
}

/**
 * The order as admin endpoints return it, with what an operator may have to resolve: unresolved
 * commands, refunds whose money is still reserved, a standing discrepancy block (with any
 * unexplained money it holds), and the blocks an operator resolved.
 */
function adminOrder(order: OrderRecord): PaymentAdminOrder {
	return {
		...publicOrder(order),
		commands: unresolvedCommands(order),
		openRefunds: openRefunds(order),
		discrepancy: discrepancyOf(order),
		discrepancyResolutions: (readLedger(order.appliedOperations).discrepancyResolutions ?? []).map(
			resolutionOf,
		),
		refundVerifications: (readLedger(order.appliedOperations).refundVerifications ?? []).map(
			verificationOf,
		),
		refundDecisions: (readLedger(order.appliedOperations).refundDecisions ?? []).map(decisionOf),
		captureDecisions: (readLedger(order.appliedOperations).captureDecisions ?? []).map(
			captureDecisionOf,
		),
		refundOwnership: (readLedger(order.appliedOperations).refundOwnership ?? []).map(ownershipOf),
	};
}

/** An ownership decision as the admin order shows it (round 29). */
function ownershipOf(decision: RefundOwnershipDecision): PaymentOrderRefundOwnership {
	return {
		id: decision.id,
		actor: decision.actor,
		decidedAt: new Date(decision.decidedAt),
		refundIds: [...decision.refundIds],
		commandId: decision.commandId,
		overruledKeys: [...decision.overruledKeys],
		...(decision.reason !== undefined ? { reason: decision.reason } : {}),
	};
}

/** The order a provider order ID belongs to. An ID shared by two orders is ambiguous. */
async function findAdminOrder(
	ctx: GenericEndpointContext,
	providerOrderId: string,
): Promise<OrderRecord> {
	const matches = await ctx.context.adapter.findMany<OrderRecord>({
		model: ORDER_MODEL,
		where: [{ field: "providerOrderId", value: providerOrderId }],
		limit: 2,
	});
	if (matches.length > 1)
		throw new APIError("CONFLICT", {
			message: PAYMENT_ERROR_CODES.ORDER_AMBIGUOUS.message,
			code: "ORDER_AMBIGUOUS",
		});
	const [row] = matches;
	if (!row)
		throw new APIError("NOT_FOUND", {
			message: PAYMENT_ERROR_CODES.ORDER_NOT_FOUND.message,
			code: "ORDER_NOT_FOUND",
		});
	return row;
}

export const admin = (adminOptions: AdminSubpluginOptions) => {
	if (typeof adminOptions?.isAuthorized !== "function")
		throw new PaymentPluginError("ADMIN_AUTHORIZATION_REQUIRED");
	return (
		providers: Record<string, PaymentProvider>,
		options: PaymentOptions,
		engine: PaymentEngine,
	) => {
		/** The order behind the `:providerOrderId` path parameter, its provider, and the admin. */
		async function loadAdminOrder(ctx: GenericEndpointContext) {
			const session = await assertAdmin(adminOptions.isAuthorized, ctx);
			const providerOrderId = ctx.params?.providerOrderId;
			if (!providerOrderId) throw badRequest("INVALID_RESOURCE_ID");
			const row = await findAdminOrder(ctx, providerOrderId);
			const provider = Object.hasOwn(providers, row.provider) ? providers[row.provider] : undefined;
			if (!provider)
				throw new APIError("BAD_REQUEST", {
					message: `${PAYMENT_ERROR_CODES.PROVIDER_NOT_CONFIGURED.message}: \`${row.provider}\``,
					code: "PROVIDER_NOT_CONFIGURED",
				});
			return { providerOrderId, row, provider, where: orderById(row.id), actor: session.user.id };
		}

		/**
		 * Re-derives an order whose journal changed, owing whatever callbacks that books. It consumes no
		 * provider evidence (round 24: `rederivePatch`).
		 */
		function rederive(ctx: GenericEndpointContext, provider: PaymentProvider) {
			return (order: OrderRecord) => rederivePatch(ctx, engine, provider, order);
		}

		/**
		 * A command answers a retry with exactly the response its first completion saved. Whatever the
		 * outcome, a refusal included, the callbacks its writes owed are delivered before the request
		 * answers: releasing a claim can book the rest of a reversal.
		 */
		async function runAdminCommand<Response extends object, Checked = undefined>(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			spec: Omit<MoneyCommandSpec<Checked>, "block" | "rederive" | "observe">,
			execute: (command: MoneyCommand<Checked>) => Promise<Response>,
			order: OrderRecord,
		) {
			const replay = (saved: Record<string, unknown>) => saved as Response;
			// What every write of this command planned against, captured before its provider call
			// (round 23, engine blocker 3): the guarded commit drops capture money read under an older
			// revision.
			const plan = evidencePlan(order);
			try {
				const response = await runMoneyCommand<Response, Checked>(
					ctx,
					{
						...spec,
						rederive: rederive(ctx, provider),
						// An order the adapter read while failing is booked with the failure's outcome
						// (round 14): the release of a refused first dispatch, or a write of its own.
						observe: (row, observed) =>
							observedPatch(ctx, engine, provider, row, observed, [], { plan }),
						// A typed provider error's block books its proven captures in the same write (round 23,
						// engine important 10).
						block: async (error) => {
							await commitBlock(ctx, { engine, provider }, spec.where, error, {}, plan);
						},
						replay,
					},
					execute,
				);
				// A settled void or cancel answers its outcome, and names a block that still stands on the
				// order beside it (live sandbox F12-1), a replayed answer included.
				if (spec.operation !== "refund") {
					const blocked = discrepancyOf(await reload(ctx, order));
					if (blocked) return ctx.json({ ...response, discrepancy: blocked });
				}
				return ctx.json(response);
			} finally {
				await deliverCallbacksQuietly(ctx, engine, order);
			}
		}

		/**
		 * The saved answer of a void or cancel the provider's own reply already settled (live sandbox
		 * F12-1): the observation the reply carried completed the command in its write. A follow-up read
		 * then only adds what else the provider reports; its failure is logged (the order stays scheduled
		 * when it still has money work, and an incomplete observation kept its discovery due) and never
		 * turns the settled outcome into an unknown one. Undefined while the command is still pending:
		 * only then does the verifying read decide (`readAfter`).
		 */
		async function settledByReply<Response>(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			providerOrderId: string,
			commandId: string,
			operation: "void" | "cancel",
		): Promise<Response | undefined> {
			const settled = readCommands((await reload(ctx, row)).moneyCommands).find(
				(entry) => entry.id === commandId,
			);
			if (settled?.state !== "completed") return undefined;
			try {
				await reconcileOrder(ctx, engine, provider, await reload(ctx, row), providerOrderId);
			} catch (error) {
				const scheduled = needsReconcile(await reload(ctx, row));
				ctx.context.logger.warn(
					`gcc-payments: the ${operation} of order ${row.id} (${providerOrderId}) is settled by the provider's reply; the follow-up read failed and ${scheduled ? "the order stays scheduled for another read" : "no further read is scheduled (the order has no open money work)"}: ${error instanceof Error ? error.message : error}`,
				);
			}
			return settled.result as Response;
		}

		/**
		 * The saved result of command `commandId` when the row as stored now records it completed (round
		 * 22, engine important 4 and 5): an attachment applied after an uncertain reply or a failed read
		 * may have settled it. Undefined while it is pending (or unknown).
		 */
		async function completedResult(
			ctx: GenericEndpointContext,
			row: OrderRecord,
			commandId: string | undefined,
		): Promise<Record<string, unknown> | undefined> {
			if (commandId === undefined) return undefined;
			const saved = readCommands((await reload(ctx, row)).moneyCommands).find(
				(entry) => entry.id === commandId,
			);
			return saved?.state === "completed" ? saved.result : undefined;
		}

		/**
		 * Verifies a void or cancel from a fresh read; without proof the command stays unresolved and
		 * the request answers the operation's unknown-outcome code (`unknownCode`) with its
		 * `commandId`. A read that throws a typed money discrepancy leaves a block (P8) and answers
		 * `PROVIDER_DISCREPANCY` instead, since the block is what keeps the command unresolved; so
		 * does any other failed read while a block stands on the order (round 10 N1).
		 */
		async function readAfter(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			providerOrderId: string,
			unknownCode: OutcomeUnknownCode,
			commandId: string | undefined,
		): Promise<
			{ remote: PaymentOrderState; plan: EvidencePlan } | { settled: Record<string, unknown> }
		> {
			// Taken before the verifying read, from the order as stored now (round 24, engine blocker 1):
			// the read's evidence, the cancel's status projection and the final write all commit under it,
			// so a capture confirmed or decided while the read was in flight is never restored by it.
			const plan = evidencePlan(await reload(ctx, row));
			try {
				return {
					remote: await provider.fetchOrder(providerOrderId, { logger: ctx.context.logger }),
					plan,
				};
			} catch (error) {
				// What the failed read attached is still an observation of this order (round 16, engine
				// item 6): booked, checked like any other, before the error is translated. A command that
				// booking completed answers its saved result (round 22, engine important 5), on the
				// typed-error branch too; only a command still pending answers unknown.
				const attached = observedOrderOf(error);
				if (isDiscrepancy(error)) {
					await commitBlock(ctx, { engine, provider }, orderById(row.id), error, {}, plan);
					if (attached)
						await applyObservedOrder(
							ctx,
							engine,
							provider,
							orderById(row.id),
							attached,
							false,
							plan,
						);
					const done = await completedResult(ctx, row, commandId);
					if (done) return { settled: done };
					throw providerDiscrepancy(await reload(ctx, row), { reason: error.message, commandId });
				}
				if (attached)
					await applyObservedOrder(ctx, engine, provider, orderById(row.id), attached, false, plan);
				const done = await completedResult(ctx, row, commandId);
				if (done) return { settled: done };
				logUnknownOutcome(
					ctx,
					unknownCode === "VOID_OUTCOME_UNKNOWN" ? "void" : "cancel",
					`the provider read that verifies it failed: ${error instanceof Error ? error.message : error}`,
				);
				// A standing block answers first, whatever made this read fail (the same precedence as
				// a lagging read that cannot settle the command).
				const latest = await reload(ctx, row);
				if (standingDiscrepancy(latest)) throw providerDiscrepancy(latest, { commandId });
				throw outcomeUnknown(unknownCode, "the provider read that verifies it failed", commandId);
			}
		}

		/**
		 * Settles a void or cancel from a verified read. A write that finds the read's money does not
		 * add up leaves a block (P8) naming the read's refunds and voids, and answers
		 * `PROVIDER_DISCREPANCY` with the command's ID: the command stays pending until a consistent
		 * read or an operator resolves it.
		 */
		async function settleVerified<Response>(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			commandId: string,
			read: { remote: PaymentOrderState; plan: EvidencePlan },
			settle: () => Promise<Response>,
		): Promise<Response> {
			// The read's unexplained money and its incompleteness join the block too (round 13 B2), which
			// commits under the read's plan (round 24).
			const { remote, plan } = read;
			const evidence = snapshotEvidence(row, remote, snapshotDiscovery(remote).incompleteRead);
			try {
				return await blockingDiscrepancies(
					ctx,
					{ engine, provider },
					orderById(row.id),
					plan,
					settle,
					evidence,
				);
			} catch (error) {
				if (isDiscrepancy(error))
					throw providerDiscrepancy(await reload(ctx, row), { reason: error.message, commandId });
				throw error;
			}
		}

		/**
		 * Answers a void or cancel its read could not settle. The read is first recorded through the
		 * shared reconciliation path: a verified fact is never dropped because the command it was read
		 * for stays unresolved (P-A), and a failure to record is logged. Then a discrepancy block on
		 * the order, whether this read raised it or it already stood, answers `PROVIDER_DISCREPANCY`
		 * with the command's ID (P8); otherwise the operation's unknown-outcome code does.
		 */
		async function unresolvedAfterRead(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			providerOrderId: string,
			read: { remote: PaymentOrderState; plan: EvidencePlan },
			unknown: { code: OutcomeUnknownCode; why: string; commandId: string },
		): Promise<never> {
			try {
				await reconcileOrder(ctx, engine, provider, row, providerOrderId, {
					remote: { snapshot: read.remote, plan: read.plan },
				});
			} catch (error) {
				ctx.context.logger.warn(
					`gcc-payments: could not record the provider read of order ${row.id} (${providerOrderId}): ${error instanceof Error ? error.message : error}`,
				);
			}
			const latest = await reload(ctx, row);
			if (standingDiscrepancy(latest))
				throw providerDiscrepancy(latest, { commandId: unknown.commandId });
			throw outcomeUnknown(unknown.code, unknown.why, unknown.commandId);
		}

		/** The order as stored now, after writes this request made. */
		async function reload(ctx: GenericEndpointContext, order: OrderRecord): Promise<OrderRecord> {
			return (
				(await ctx.context.adapter.findOne<OrderRecord>({
					model: ORDER_MODEL,
					where: [{ field: "id", value: order.id }],
				})) ?? order
			);
		}

		/**
		 * What follows every resolution, a repeated one included: a provider read records what really
		 * happened and, in the same write, clears an operator hold whose operation it records; a
		 * refund the read cannot attribute is then looked up by identity. Whatever stays unrecorded
		 * keeps its hold, and the order stays scheduled, so a failed or lagging read loses nothing.
		 */
		async function followUpResolution(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			providerOrderId: string,
		): Promise<OrderRecord> {
			const unverified = (error: unknown) =>
				ctx.context.logger.warn(
					`gcc-payments: could not verify order ${row.id} (${providerOrderId}) after an operator resolution; it stays scheduled: ${error instanceof Error ? error.message : error}`,
				);
			// Read with the resolution applied, so a hold's named ID gets its own refund read.
			const resolved = await reload(ctx, row);
			await reconcileOrder(ctx, engine, provider, resolved, providerOrderId).catch(unverified);
			const refundDeps: RefundDeps = { engine, provider, options };
			const latest = await reload(ctx, row);
			for (const entry of awaitingCommands(latest.moneyCommands))
				if (entry.awaiting.operation === "refund")
					await recoverOperatorHold(ctx, refundDeps, orderById(row.id), entry, latest).catch(
						unverified,
					);
			const order = await reload(ctx, row);
			await deliverCallbacksQuietly(ctx, engine, order);
			return order;
		}

		return {
			gccPaymentsAdminListOrders: createAuthEndpoint(
				"/gcc-payments/admin/orders",
				{ method: "GET", query: listOrdersQuerySchema, use: [sessionMiddleware] },
				async (ctx) => {
					await assertAdmin(adminOptions.isAuthorized, ctx);
					const where: Where[] = [];
					for (const field of [
						"provider",
						"status",
						"userId",
						"orderReferenceId",
						"providerPaymentId",
					] as const) {
						const value = ctx.query?.[field];
						if (value) where.push({ field, value });
					}
					const orders = await ctx.context.adapter.findMany<OrderRecord>({
						model: ORDER_MODEL,
						...(where.length > 0 ? { where } : {}),
						limit: ctx.query?.limit ?? 20,
						offset: ctx.query?.offset ?? 0,
						sortBy: { field: "createdAt", direction: "desc" },
					});
					return ctx.json({ orders: orders.map(adminOrder) });
				},
			),
			gccPaymentsAdminGetOrder: createAuthEndpoint(
				"/gcc-payments/admin/orders/:providerOrderId",
				{
					method: "GET",
					query: refreshQuerySchema,
					use: [sessionMiddleware],
				},
				async (ctx): Promise<PaymentAdminOrderWithRemote> => {
					const { row } = await loadAdminOrder(ctx);
					if (ctx.query?.refresh !== true) return ctx.json(adminOrder(row));
					const refreshed = await refreshOrder(ctx, engine, providers, row, options);
					return ctx.json({
						...adminOrder(refreshed.order),
						...(refreshed.remote ? { remote: adminRemote(refreshed.remote) } : {}),
					});
				},
			),
			gccPaymentsAdminGetOrderByReferenceId: createAuthEndpoint(
				"/gcc-payments/admin/orders/reference-id/:referenceId",
				{
					method: "GET",
					query: refreshQuerySchema,
					use: [sessionMiddleware],
				},
				async (ctx) => {
					await assertAdmin(adminOptions.isAuthorized, ctx);
					const referenceId = ctx.params?.referenceId;
					const row = referenceId
						? await ctx.context.adapter.findOne<OrderRecord>({
								model: ORDER_MODEL,
								where: [{ field: "orderReferenceId", value: referenceId }],
							})
						: null;
					if (!row)
						throw new APIError("NOT_FOUND", {
							message: PAYMENT_ERROR_CODES.ORDER_NOT_FOUND.message,
							code: "ORDER_NOT_FOUND",
						});
					if (ctx.query?.refresh !== true) return ctx.json(adminOrder(row));
					const refreshed = await refreshOrder(ctx, engine, providers, row, options);
					return ctx.json({
						...adminOrder(refreshed.order),
						...(refreshed.remote ? { remote: adminRemote(refreshed.remote) } : {}),
					});
				},
			),
			gccPaymentsAdminRefund: createAuthEndpoint(
				"/gcc-payments/admin/orders/:providerOrderId/refund",
				{ method: "POST", body: refundBodySchema, use: [sessionMiddleware] },
				async (ctx) => {
					const { providerOrderId, provider, row, where } = await loadAdminOrder(ctx);
					if (ctx.body.totalAmount.currency !== row.currency)
						throw badRequest(
							"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
							`refund currency ${ctx.body.totalAmount.currency} does not match order currency ${row.currency}`,
						);
					const amountMinor = parseAmount(ctx.body.totalAmount);
					if (amountMinor <= 0) throw badRequest("INVALID_AMOUNT");
					// The target is part of the command's identity: the same reference and body sent to
					// another provider order is another command.
					const input = { ...compact(ctx.body), providerOrderId };
					const requestKey = deriveIdempotencyKey(
						"refund",
						row.orderReferenceId,
						commandInputHash(input),
					);
					const target: RefundTarget = {
						providerOrderId,
						requestKey,
						reference: ctx.body.merchantRefundId,
						amountMinor,
						currency: row.currency,
						...(ctx.body.reason !== undefined ? { reason: ctx.body.reason } : {}),
					};
					const deps: RefundDeps = { engine, provider, options };
					const { reference: _reference, ...persisted } = target;
					return runAdminCommand<AdminRefundResponse>(
						ctx,
						provider,
						{
							where,
							operation: "refund",
							reference: target.reference,
							input,
							target: persisted,
							check: (order) => void checkRefund(provider, order, amountMinor),
						},
						async (command) => {
							if (command.state === "pending") {
								// An earlier dispatch's outcome is unknown: the shared recovery decides from
								// identity evidence, and re-sends only when that cannot refund twice.
								const recovered = await recoverRefundCommand(ctx, deps, where, command.entry, row);
								if (recovered.kind === "settled") return recovered.response;
								// A standing discrepancy answers with its own code (P8), whatever else
								// keeps the command unresolved.
								if (recovered.blocked)
									throw providerDiscrepancy(await reload(ctx, row), {
										reason: recovered.reason,
										commandId: command.entry.id,
									});
								const code = "REFUND_OUTCOME_UNKNOWN";
								throw uncertain(
									code,
									`${PAYMENT_ERROR_CODES[code].message} (${recovered.reason})`,
									command.entry.id,
								);
							}
							// The reply's plan, taken before the request leaves (round 25, engine review nit).
							const plan = evidencePlan(row);
							let result: PaymentRefundResult;
							try {
								result = await command.send(() =>
									provider.refund(providerOrderId, refundArgs(ctx, deps, target), {
										logger: ctx.context.logger,
									}),
								);
							} catch (error) {
								// The failure's attachment was booked in the command runner's write (round 14).
								// It may have proven this very request (round 23, engine important 11): a command
								// it completed answers its saved result; only a pending one stays uncertain.
								const done = await completedResult(ctx, row, command.entry.id);
								if (done) return done as unknown as AdminRefundResponse;
								// An attachment that booked the refund without naming this request (a provider
								// whose refunds carry no request key): the sweep's lookup, run now, settles the
								// command when the provider's records prove it, never re-sending (live run N14-1).
								if (isDiscrepancy(error) && observedOrderOf(error) !== undefined) {
									const proven = await settleThrownReply(ctx, deps, where, command.entry, row);
									if (proven) return proven.response;
								}
								mapProviderFailure(
									ctx,
									error,
									"refund",
									"REFUND_FAILED",
									"REFUND_OUTCOME_UNKNOWN",
									command.entry.id,
									true,
									await reload(ctx, row),
								);
							}
							const operations = resultOperations(result, target);
							if (!operations) {
								// What the adapter read is booked although the outcome is unknown (round 14).
								await applyObservedOrder(ctx, engine, provider, where, result.order, false, plan);
								// That observation may have proven this very request (round 22, engine important
								// 4): a command it completed answers its saved result, never an unknown outcome.
								const done = await completedResult(ctx, row, command.entry.id);
								if (done) return done as unknown as AdminRefundResponse;
								logUnknownOutcome(
									ctx,
									"refund",
									`the provider answered ${result.state} without establishing the refund`,
								);
								throw uncertain(
									"REFUND_OUTCOME_UNKNOWN",
									`${PAYMENT_ERROR_CODES.REFUND_OUTCOME_UNKNOWN.message} (the provider answered without establishing the refund)`,
									command.entry.id,
								);
							}
							// The order the adapter read while refunding (a preflight, or the search that
							// recovered a lost response) lands in the settle write (round 14, blocker 1).
							const extra = await replyExtra(ctx, deps, where, target, result.order, row, plan);
							try {
								return await command.settle(
									refundSettlement(
										ctx,
										deps,
										command.entry,
										target,
										operations,
										result.refundId,
										"reply",
										assumedIdentity(result),
										extra,
									),
								);
							} catch (error) {
								// P8 (round 10 I1): the reply is verified for this request, but the stored
								// money cannot take it (a stale local reservation). The block keeps the
								// reply's native IDs and money; the command stays pending and reserved.
								if (!isDiscrepancy(error)) throw error;
								ctx.context.logger.warn(
									`gcc-payments: the refund reply met stored money it does not fit; the command stays reserved until a consistent provider read: ${error.message}`,
								);
								await recordSettlementDiscrepancy(ctx, deps, where, error, operations, "detail", {
									...extra,
									order: row,
								});
								throw providerDiscrepancy(await reload(ctx, row), {
									reason: error.message,
									commandId: command.entry.id,
								});
							}
						},
						row,
					);
				},
			),
			gccPaymentsAdminVoid: createAuthEndpoint(
				"/gcc-payments/admin/orders/:providerOrderId/void",
				{ method: "POST", body: reasonBodySchema, use: [sessionMiddleware] },
				async (ctx) => {
					const { providerOrderId, provider, row, where } = await loadAdminOrder(ctx);
					const voidPayment = provider.voidPayment?.bind(provider);
					if (!provider.capabilities.void || !voidPayment)
						throw badRequest(
							"OPERATION_NOT_SUPPORTED",
							`${PAYMENT_ERROR_CODES.OPERATION_NOT_SUPPORTED.message}: ${provider.id} cannot void payments`,
						);
					const reason = ctx.body?.reason;
					const input = compact({ reason, providerOrderId });
					const requestKey = deriveIdempotencyKey(
						"void",
						row.orderReferenceId,
						commandInputHash(input),
					);
					return runAdminCommand<AdminVoidResponse, { already: boolean }>(
						ctx,
						provider,
						{
							where,
							operation: "void",
							reference: providerOrderId,
							input,
							target: { providerOrderId, requestKey },
							check: checkVoid,
							unknownCode: "VOID_OUTCOME_UNKNOWN",
						},
						async (command) => {
							// The reply's plan, taken before the void leaves (round 25, engine review nit).
							const replyPlan = evidencePlan(row);
							let voided: { id: string; amountMinor?: number } | undefined;
							/** The reply itself reports the payment voided. */
							let confirmed = false;
							/** The order the adapter read while voiding (round 14), booked with the outcome. */
							let observed: PaymentOrderState | undefined;
							if (!command.checked?.already) {
								try {
									// A void is safe to repeat: a pending one is sent again rather than guessed.
									const result = await command.send(
										() =>
											voidPayment(
												providerOrderId,
												compact({ reason, idempotencyKey: requestKey }),
												{
													logger: ctx.context.logger,
												},
											),
										{ recoverable: reportsAlreadyVoided, idempotent: true },
									);
									if (result && result.providerOrderId !== providerOrderId)
										throw new Error("gcc-payments: void returned another provider order");
									observed = result?.order;
									confirmed = result?.status === "voided";
									if (result?.voidId)
										voided = {
											id: result.voidId,
											...(result.amountMinor !== undefined
												? { amountMinor: result.amountMinor }
												: {}),
										};
								} catch (error) {
									// The failure's attachment was booked in the command runner's write (round 14):
									// a command it completed answers its saved result (round 24, engine important 8).
									const done = await completedResult(ctx, row, command.entry.id);
									if (done) return done as unknown as AdminVoidResponse;
									// A void that may have landed keeps its command pending: the 409 names it, so a
									// retry of the same void or an operator can resolve it.
									if (!reportsAlreadyVoided(error))
										mapProviderFailure(
											ctx,
											error,
											"void",
											"VOID_FAILED",
											"VOID_OUTCOME_UNKNOWN",
											command.entry.id,
											command.state === "reserved",
											await reload(ctx, row),
										);
								}
							}
							const commandId = command.entry.id;
							// P7: a void the provider's own reply verified (its ID, and an amount the payment
							// can hold) is a fact on its own. It is recorded, and the command completes, in
							// a write that needs no further read; the follow-up read only adds what else the
							// provider reports, so its failure loses nothing.
							const direct = confirmed
								? verifiedVoid(voided, orderMoney(row).captured || row.amountMinor)
								: undefined;
							if (direct) {
								// A block the void's observation raises lands in the settle write (round 15).
								const response = await command.settle(() => ({
									response: { providerOrderId, status: "voided" as const, voidId: direct.id },
									record: (completed) =>
										observedPatch(
											ctx,
											engine,
											provider,
											completed,
											observed,
											[{ kind: "voided", ...direct }],
											{ plan: replyPlan },
										).patch,
								}));
								try {
									await reconcileOrder(
										ctx,
										engine,
										provider,
										await reload(ctx, row),
										providerOrderId,
									);
								} catch (error) {
									// Whether a later read is due depends on what the void left: completing the
									// last pending command can leave a terminal order with no money work.
									const scheduled = needsReconcile(await reload(ctx, row));
									ctx.context.logger.warn(
										`gcc-payments: the void of order ${row.id} (${providerOrderId}) is recorded; the follow-up read failed and ${scheduled ? "the order stays scheduled for another read" : "no further read is scheduled (the order has no open money work)"}: ${error instanceof Error ? error.message : error}`,
									);
								}
								return response;
							}
							// The void's own observation is booked before the verifying read decides anything.
							await applyObservedOrder(ctx, engine, provider, where, observed, false, replyPlan);
							// That observation may have settled the command (F12-1): its outcome is the answer.
							const settled = await settledByReply<AdminVoidResponse>(
								ctx,
								provider,
								row,
								providerOrderId,
								commandId,
								"void",
							);
							if (settled) return settled;
							const read = await readAfter(
								ctx,
								provider,
								row,
								providerOrderId,
								"VOID_OUTCOME_UNKNOWN",
								commandId,
							);
							if ("settled" in read) return read.settled as unknown as AdminVoidResponse;
							const { remote, plan } = read;
							// The reply is checked before anything is built from it: a reversal of nothing,
							// a negative one or one larger than the payment leaves the command unresolved.
							const bound = Math.max(remote.capturedAmountMinor, orderMoney(row).captured);
							const problem = voidAmountProblem(voided?.amountMinor, bound || row.amountMinor);
							if (problem)
								return unresolvedAfterRead(ctx, provider, row, providerOrderId, read, {
									code: "VOID_OUTCOME_UNKNOWN",
									why: `the void's reply cannot be verified: ${problem}`,
									commandId,
								});
							// Without a confirmed void the command stays unresolved: releasing it on a stale
							// read would let another command race a void that is still landing.
							if (remote.status !== "voided")
								return unresolvedAfterRead(ctx, provider, row, providerOrderId, read, {
									code: "VOID_OUTCOME_UNKNOWN",
									why: "the provider does not report the payment as voided yet",
									commandId,
								});
							const voidId =
								voided?.id ??
								remote.operations?.find((operation) => operation.kind === "voided")?.id;
							// An incomplete verifying read keeps discovery open (round 12 I2).
							const discovery = snapshotDiscovery(remote);
							// A read whose money does not add up blocks new refunds and voids (P8). The final write
							// commits under the plan taken before the verifying read (round 24, engine blocker 1),
							// also when another worker completed the command first: the verified reversal books,
							// and capture money the read saw under an older revision is dropped.
							return settleVerified(ctx, provider, row, commandId, read, () =>
								command.settle(() => ({
									response: {
										providerOrderId,
										status: "voided" as const,
										...(voidId ? { voidId } : {}),
									},
									record: (completed) =>
										factsPatch(
											ctx,
											engine,
											provider,
											completed,
											voidFacts(completed, remote, voided),
											discovery,
											plan,
										),
								})),
							);
						},
						row,
					);
				},
			),
			gccPaymentsAdminCancel: createAuthEndpoint(
				"/gcc-payments/admin/orders/:providerOrderId/cancel",
				{ method: "POST", body: reasonBodySchema, use: [sessionMiddleware] },
				async (ctx) => {
					const { providerOrderId, provider, row, where } = await loadAdminOrder(ctx);
					const cancelCheckout = provider.cancelCheckout?.bind(provider);
					if (!provider.capabilities.cancelPendingCheckout || !cancelCheckout)
						throw badRequest(
							"OPERATION_NOT_SUPPORTED",
							`${PAYMENT_ERROR_CODES.OPERATION_NOT_SUPPORTED.message}: ${provider.id} cannot cancel checkouts`,
						);
					const input = compact({ reason: ctx.body?.reason, providerOrderId });
					return runAdminCommand<AdminCancelResponse, { already: boolean }>(
						ctx,
						provider,
						{
							where,
							operation: "cancel",
							reference: providerOrderId,
							input,
							target: {
								providerOrderId,
								requestKey: deriveIdempotencyKey(
									"cancel",
									row.orderReferenceId,
									commandInputHash(input),
								),
							},
							check: checkCancel,
							unknownCode: "CANCEL_OUTCOME_UNKNOWN",
						},
						async (command) => {
							// The reply's plan, taken before the cancel leaves (round 25, engine review nit).
							const replyPlan = evidencePlan(row);
							if (!command.checked?.already) {
								try {
									// Cancelling is safe to repeat: a pending cancel is sent again, never guessed.
									const result = await command.send(
										() => cancelCheckout(providerOrderId, { logger: ctx.context.logger }),
										{ recoverable: reportsAlreadyCanceled, idempotent: true },
									);
									if (result && result.providerOrderId !== providerOrderId)
										throw new Error("gcc-payments: cancel returned another provider order");
									// What the adapter read while cancelling is booked before the verifying read.
									await applyObservedOrder(
										ctx,
										engine,
										provider,
										where,
										result?.order,
										false,
										replyPlan,
									);
								} catch (error) {
									// The failure's attachment was booked in the command runner's write (round 14):
									// a command it completed answers its saved result (round 24, engine important 8).
									const done = await completedResult(ctx, row, command.entry.id);
									if (done) return done as unknown as AdminCancelResponse;
									if (!reportsAlreadyCanceled(error))
										mapProviderFailure(
											ctx,
											error,
											"cancel",
											"CANCEL_FAILED",
											"CANCEL_OUTCOME_UNKNOWN",
											command.entry.id,
											command.state === "reserved",
											await reload(ctx, row),
										);
								}
							}
							const commandId = command.entry.id;
							// The reply's observation may have settled the command (live sandbox F12-1: Moyasar
							// answers the cancel with the canceled invoice): its outcome is the answer, whatever
							// the follow-up read does.
							const settled = await settledByReply<AdminCancelResponse>(
								ctx,
								provider,
								row,
								providerOrderId,
								commandId,
								"cancel",
							);
							if (settled) return settled;
							const read = await readAfter(
								ctx,
								provider,
								row,
								providerOrderId,
								"CANCEL_OUTCOME_UNKNOWN",
								commandId,
							);
							if ("settled" in read) return read.settled as unknown as AdminCancelResponse;
							const { remote, plan } = read;
							// A payment that won the race is a definite outcome too: record it and report it.
							// A checkout still payable after the cancel was sent leaves the command unresolved;
							// a retry sends the cancel again and reconciliation settles it.
							if (
								["new", "approved", "updated"].includes(remote.status) &&
								remote.capturedAmountMinor === 0
							)
								return unresolvedAfterRead(ctx, provider, row, providerOrderId, read, {
									code: "CANCEL_OUTCOME_UNKNOWN",
									why: "the provider still reports the checkout as payable",
									commandId,
								});
							// An incomplete verifying read keeps discovery open (round 12 I2): a payment that won
							// the race may leave a terminal order with no other money work to read it again.
							const discovery = snapshotDiscovery(remote);
							// The status projection and the final write both commit under the plan taken before
							// the verifying read (round 24, engine blocker 1).
							return settleVerified(ctx, provider, row, commandId, read, () =>
								command.settle((order) => {
									const patch = evidencePatch(ctx, engine, provider, order, {
										facts: snapshotFacts(order, remote),
										plan,
									});
									const status = (
										typeof patch?.status === "string" ? patch.status : order.status
									) as CanonicalStatus;
									return {
										response: { providerOrderId, status },
										record: (completed) =>
											factsPatch(
												ctx,
												engine,
												provider,
												completed,
												snapshotFacts(completed, remote),
												discovery,
												plan,
											),
									};
								}),
							);
						},
						row,
					);
				},
			),
			gccPaymentsAdminResolveCommand: createAuthEndpoint(
				"/gcc-payments/admin/orders/:providerOrderId/resolve-command",
				{ method: "POST", body: resolveCommandBodySchema, use: [sessionMiddleware] },
				async (ctx): Promise<AdminResolveCommandResponse> => {
					const { providerOrderId, provider, row, where, actor } = await loadAdminOrder(ctx);
					const { commandId, outcome } = ctx.body;
					const refundIds = [
						...new Set([
							...(ctx.body.refundId !== undefined ? [ctx.body.refundId] : []),
							...(ctx.body.refundIds ?? []),
						]),
					];
					// `refundId` and `refundIds` combine under one limit (round 29, engine blocker 2).
					if (refundIds.length > MAX_NAMED_REFUNDS)
						throw badRequest(
							"INVALID_RESOURCE_ID",
							`A resolution names at most ${MAX_NAMED_REFUNDS} refunds`,
						);
					// An ID the adapter says never carries money (a Moyasar request's attempt ID) would
					// leave a hold waiting on a record that can only ever report 0, read forever.
					for (const refundId of refundIds)
						if (provider.refundIdCarriesMoney?.(refundId) === false)
							throw badRequest(
								"INVALID_RESOURCE_ID",
								`Refund ${refundId} names a failed or unknown ${provider.id} refund request, which never carries money; name the refund the provider recorded instead`,
							);
					// Round 31 (engine important 4): a hold naming refunds the order never recorded is released
					// only when each one's own read, made now, shows no money.
					const unshownRefundIds =
						outcome === "not_applied"
							? await unshownHeldRefunds(ctx, provider, row, providerOrderId, commandId)
							: [];
					const resolved = await operatorDecision(() =>
						resolveByOperator(ctx, where, {
							commandId,
							outcome,
							refundIds,
							unshownRefundIds,
							...(ctx.body.outcome === "not_applied" && ctx.body.disownRefundIds
								? { disownRefundIds: ctx.body.disownRefundIds }
								: {}),
							rederive: rederive(ctx, provider),
							actor,
							appliedResult: (entry) =>
								entry.operation === "refund"
									? {
											...refundResponse(providerOrderId, entry.amountMinor ?? 0, [], refundIds[0]),
											resolvedByOperator: true,
										}
									: {
											providerOrderId,
											status: entry.operation === "void" ? "voided" : "canceled",
											resolvedByOperator: true,
										},
						}),
					);
					// The operator's word moves no money: the follow-up read records what happened.
					const order = await followUpResolution(ctx, provider, row, providerOrderId);
					return ctx.json({
						resolved: true,
						commandId,
						...resolved,
						outcome,
						order: adminOrder(order),
					});
				},
			),
			gccPaymentsAdminResolveRefundOwner: createAuthEndpoint(
				"/gcc-payments/admin/orders/:providerOrderId/resolve-refund-owner",
				{ method: "POST", body: resolveRefundOwnerBodySchema, use: [sessionMiddleware] },
				async (ctx): Promise<AdminResolveRefundOwnerResponse> => {
					const { provider, row, where, actor } = await loadAdminOrder(ctx);
					const refundIds = [
						...new Set([
							...(ctx.body.refundId !== undefined ? [ctx.body.refundId] : []),
							...(ctx.body.refundIds ?? []),
						]),
					];
					if (refundIds.length > MAX_NAMED_REFUNDS)
						throw badRequest(
							"INVALID_RESOURCE_ID",
							`An ownership decision names at most ${MAX_NAMED_REFUNDS} refunds`,
						);
					const outcome = await operatorDecision(() =>
						resolveRefundOwner(ctx, where, {
							refundIds,
							commandId: ctx.body.commandId,
							actor,
							reason: ctx.body.reason,
							rederive: rederive(ctx, provider),
						}),
					);
					const order = await reload(ctx, row);
					await deliverCallbacksQuietly(ctx, engine, order);
					return ctx.json({
						resolved: true as const,
						refundIds,
						commandId: ctx.body.commandId,
						ownership: outcome.decided ? ("updated" as const) : ("unchanged" as const),
						overruledKeys: outcome.overruledKeys,
						order: adminOrder(order),
					});
				},
			),
			gccPaymentsAdminResolveRefund: createAuthEndpoint(
				"/gcc-payments/admin/orders/:providerOrderId/resolve-refund",
				{ method: "POST", body: resolveRefundBodySchema, use: [sessionMiddleware] },
				async (ctx): Promise<AdminResolveRefundResponse> => {
					const { providerOrderId, provider, row, where, actor } = await loadAdminOrder(ctx);
					const { refundId, settledAmount, generation, disputeGeneration } = ctx.body;
					if (settledAmount.currency !== row.currency)
						throw badRequest(
							"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
							`settled currency ${settledAmount.currency} does not match order currency ${row.currency}`,
						);
					const settledMinor = parseAmount(settledAmount);
					const outcome = await operatorDecision(() =>
						resolveRefundRemainder(ctx, { engine, provider }, where, refundId, settledMinor, {
							actor,
							generation,
							disputeGeneration,
						}),
					);
					// The operator's word moves no money: the rest is released in the write that shows
					// exactly this amount settled, which is the decision's own write when the success is
					// already recorded, otherwise the follow-up read or a later one.
					const order = await followUpResolution(ctx, provider, row, providerOrderId);
					const after = readLedger(order.appliedOperations);
					// Judged against the refund as the ledger and a standing block together describe it
					// (round 11 I5, round 12 I1). What the block still holds is not committed: a decision
					// on it releases nothing until the write that clears the block records it.
					const decision = refundDecisionEntry(after, provider, refundId);
					const entry = decision?.entry;
					const heldEvidence = after.discrepancy?.refundEvidence?.[refundId];
					// The open request beside booked money: a disputed block-only success never inflates
					// what the decision can release (Neon round 13, I1).
					const view = decision ? refundView(decision.resolvable) : undefined;
					const releasedAmountMinor = decision?.recorded
						? refundView(decision.recorded).releasedMinor
						: 0;
					// What the decision can still release, from the refund as it stands now (round 10
					// I8): nothing once a newer decision replaced it, or once the recorded success,
					// which only grows, has passed it; never more than the refund still reserves.
					// Judged against the success the ledger books: a success only the block's rejected
					// evidence reported does not stop the decision (round 13 B6).
					const booked = decision?.recorded?.succeeded?.amountMinor ?? 0;
					const achievable =
						entry !== undefined &&
						entry.money?.decision?.basis === "partial" &&
						entry.money.decision.settledMinor === settledMinor &&
						(booked < settledMinor || (heldEvidence !== undefined && booked === settledMinor));
					const reservedMinor = view
						? heldEvidence
							? Math.max(0, view.requestedMinor - booked)
							: view.state === "succeeded"
								? view.remainderMinor
								: hasOpenMoney(view)
									? view.amountMinor
									: 0
						: 0;
					const pendingReleaseAmountMinor =
						view && achievable
							? Math.min(reservedMinor, Math.max(0, view.requestedMinor - settledMinor))
							: 0;
					return ctx.json({
						resolved: true as const,
						refundId,
						settledAmountMinor: settledMinor,
						releasedAmountMinor,
						pendingReleaseAmountMinor,
						refund: outcome.resolution,
						basis: outcome.basis,
						...(outcome.previousSettledMinor !== undefined
							? { previousSettledAmountMinor: outcome.previousSettledMinor }
							: {}),
						order: adminOrder(order),
					});
				},
			),
			gccPaymentsAdminResolveCapture: createAuthEndpoint(
				"/gcc-payments/admin/orders/:providerOrderId/resolve-capture",
				{ method: "POST", body: resolveCaptureBodySchema, use: [sessionMiddleware] },
				async (ctx): Promise<AdminResolveCaptureResponse> => {
					const { provider, row, where, actor } = await loadAdminOrder(ctx);
					const { captureId, capturedAmount, generation, reason } = ctx.body;
					if (capturedAmount.currency !== row.currency)
						throw badRequest(
							"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
							`capture currency ${capturedAmount.currency} does not match order currency ${row.currency}`,
						);
					const capturedMinor = parseAmount(capturedAmount);
					const outcome = await operatorDecision(() =>
						resolveCapture(ctx, { engine, provider }, where, captureId, capturedMinor, {
							actor,
							generation,
							...(reason !== undefined ? { reason } : {}),
						}),
					);
					// The operator's word books the capture in its own write; no provider read follows (a
					// read cannot raise a decided capture, and one above the decided claim disputes it again).
					const order = await reload(ctx, row);
					await deliverCallbacksQuietly(ctx, engine, order);
					return ctx.json({
						resolved: true as const,
						captureId,
						capturedAmountMinor: capturedMinor,
						previousCapturedAmountMinor: outcome.previousBookedMinor,
						capture: outcome.resolution,
						correction: outcome.correction,
						order: adminOrder(order),
					});
				},
			),
			gccPaymentsAdminAmendCapture: createAuthEndpoint(
				"/gcc-payments/admin/orders/:providerOrderId/amend-capture",
				{ method: "POST", body: amendCaptureBodySchema, use: [sessionMiddleware] },
				async (ctx): Promise<AdminAmendCaptureResponse> => {
					const { provider, row, where, actor } = await loadAdminOrder(ctx);
					const { captureId, capturedAmount, decisionId, reason } = ctx.body;
					if (capturedAmount.currency !== row.currency)
						throw badRequest(
							"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
							`capture currency ${capturedAmount.currency} does not match order currency ${row.currency}`,
						);
					const capturedMinor = parseAmount(capturedAmount);
					const outcome = await operatorDecision(() =>
						amendCaptureDecision(ctx, { engine, provider }, where, captureId, capturedMinor, {
							actor,
							decisionId,
							reason,
						}),
					);
					// The operator's amendment books the capture in its own write, with the signed capture
					// callback it owes; no provider read follows.
					const order = await reload(ctx, row);
					await deliverCallbacksQuietly(ctx, engine, order);
					return ctx.json({
						amended: true as const,
						captureId,
						capturedAmountMinor: capturedMinor,
						previousCapturedAmountMinor: outcome.previousBookedMinor,
						capture: outcome.resolution,
						correction: outcome.correction,
						...(outcome.decisionId !== undefined ? { decisionId: outcome.decisionId } : {}),
						order: adminOrder(order),
					});
				},
			),
			gccPaymentsAdminResolveDiscrepancy: createAuthEndpoint(
				"/gcc-payments/admin/orders/:providerOrderId/resolve-discrepancy",
				{ method: "POST", body: resolveDiscrepancyBodySchema, use: [sessionMiddleware] },
				async (ctx): Promise<AdminResolveDiscrepancyResponse> => {
					const { providerOrderId, provider, row, actor } = await loadAdminOrder(ctx);
					const { generation, reason } = ctx.body;
					const notFound = () =>
						new APIError("NOT_FOUND", {
							code: "DISCREPANCY_NOT_FOUND",
							message: PAYMENT_ERROR_CODES.DISCREPANCY_NOT_FOUND.message,
						});
					const changed = (why: string) =>
						new APIError("CONFLICT", {
							code: "DISCREPANCY_CHANGED",
							message: `${PAYMENT_ERROR_CODES.DISCREPANCY_CHANGED.message} (${why})`,
						});
					const unresolvedBlock = (why: string) =>
						new APIError("CONFLICT", {
							code: "DISCREPANCY_UNRESOLVED",
							message: `${PAYMENT_ERROR_CODES.DISCREPANCY_UNRESOLVED.message} (${why})`,
						});
					const blocked = standingDiscrepancy(row);
					if (!blocked) throw notFound();
					if (blocked.generation !== generation)
						throw changed(`the order's block is generation ${blocked.generation}`);
					// This call's own audit ID: only the call whose write landed answers success (round 13 I6).
					const id = randomUUID();
					// A fresh pass in this call: the write lifts the block only if its order read is complete
					// or stopped at the adapter's documented bound, no read of the pass reports a gap, its
					// reads are consistent, and everything but the money's coverage holds (round 17).
					let reconciled: Awaited<ReturnType<typeof reconcileOrder>>;
					try {
						reconciled = await reconcileOrder(ctx, engine, provider, row, providerOrderId, {
							resolveDiscrepancy: { generation, reason, actor, id },
						});
					} catch (error) {
						if (isDiscrepancy(error)) {
							ctx.context.logger.warn(
								`gcc-payments: a discrepancy resolution met provider money that does not add up: ${error.message}`,
							);
							throw unresolvedBlock(`the provider's money still does not add up: ${error.message}`);
						}
						if (isProviderReadFailure(error)) {
							const detail = error instanceof Error ? error.message : String(error);
							ctx.context.logger.error(
								`gcc-payments: discrepancy resolution read failed: ${detail}`,
							);
							throw new APIError("BAD_GATEWAY", {
								message: `${PAYMENT_ERROR_CODES.RECONCILE_FAILED.message}: ${detail}`,
								code: "RECONCILE_FAILED",
							});
						}
						mapProviderFailure(ctx, error, "discrepancy resolution", "RECONCILE_FAILED");
					}
					await deliverCallbacksQuietly(ctx, engine, reconciled.order);
					const ledger = readLedger(reconciled.order.appliedOperations);
					const resolutions = ledger.discrepancyResolutions ?? [];
					const own = resolutions.find((entry) => entry.id === id);
					if (!own) {
						// Each concurrent outcome has one code (round 13 I5, I6; Neon round 12): another
						// operator's resolution of this generation landed first; a newer block replaced it
						// (its own pass decides it); an ordinary reconciliation cleared it meanwhile; or this
						// read could not reach it.
						const other = [...resolutions]
							.reverse()
							.find((entry) => entry.generation === generation);
						if (other) {
							ctx.context.logger.warn(
								`gcc-payments: discrepancy block ${generation} on order ${row.id} (${providerOrderId}) was already resolved by ${other.actor} (${other.reason}); this call recorded nothing`,
							);
							throw changed(
								`another operator resolved generation ${generation} first; see order.discrepancyResolutions`,
							);
						}
						if (ledger.discrepancy && ledger.discrepancy.generation !== generation)
							throw changed(`the order's block is now generation ${ledger.discrepancy.generation}`);
						if (!ledger.discrepancy) throw notFound();
						const verdict = reconciled.verdict;
						throw unresolvedBlock(
							verdict?.gap !== undefined
								? `a read in this pass reports money it does not list (${verdict.gap})`
								: !verdict?.complete
									? "the order read was incomplete for a reason other than the provider's documented bound, or a refund read failed"
									: verdict.unread.length > 0
										? `the read could not verify ${verdict.unread.join(", ")}`
										: "the read did not reach the block",
						);
					}
					// What the lift waived, by kind: required refunds and voids read below what the block
					// retained, and unexplained-money holds (never covered by a read, round 14).
					const belowRead = (own.refunds?.length ?? 0) + (own.voids?.length ?? 0);
					const holds = (own.unexplained?.refunds ? 1 : 0) + (own.unexplained?.voids ? 1 : 0);
					const waived = [
						...(belowRead > 0
							? [`${belowRead} required item(s) read below what the block held`]
							: []),
						...(holds > 0 ? [`${holds} unexplained-money hold(s) lifted`] : []),
						...(own.partialRead ? [`on a bounded read (${own.partialRead})`] : []),
						...(own.unshown
							? [`${own.unshown.refundIds.length} unshown refund(s) acknowledged`]
							: []),
					];
					ctx.context.logger.warn(
						own.covered
							? `gcc-payments: an operator's reconciliation (${actor}) cleared discrepancy block ${generation} on order ${row.id} (${providerOrderId}) by ordinary proof; nothing was waived: ${reason}`
							: `gcc-payments: an operator (${actor}) lifted discrepancy block ${generation} on order ${row.id} (${providerOrderId}); ${waived.length > 0 ? waived.join(", ") : "nothing was waived"}: ${reason}`,
					);
					return ctx.json({
						resolved: true as const,
						generation,
						outcome: own.covered ? ("covered" as const) : ("lifted" as const),
						resolution: resolutionOf(own),
						order: adminOrder(reconciled.order),
					});
				},
			),
			gccPaymentsAdminVerifyRefunds: createAuthEndpoint(
				"/gcc-payments/admin/orders/:providerOrderId/verify-refunds",
				{ method: "POST", body: verifyRefundsBodySchema, use: [sessionMiddleware] },
				async (ctx): Promise<AdminVerifyRefundsResponse> => {
					const { providerOrderId, provider, row, where, actor } = await loadAdminOrder(ctx);
					if (!provider.fetchRefund)
						throw badRequest(
							"OPERATION_NOT_SUPPORTED",
							`${PAYMENT_ERROR_CODES.OPERATION_NOT_SUPPORTED.message}: the provider cannot read a refund on its own (fetchRefund)`,
						);
					// The schema caps the submitted list at `MAX_VERIFIED_REFUNDS` items, before duplicates
					// are removed here.
					const refundIds = [...new Set(ctx.body.refundIds.map((id) => id.trim()))];
					// Each refund's own provider read, checked against this order, with the orders the reads
					// returned or attached; nothing is booked yet.
					const reads = await readNamedRefunds(ctx, provider, row, providerOrderId, refundIds);
					const { outcomes } = reads;
					const audit: RefundVerification = {
						id: randomUUID(),
						actor,
						verifiedAt: new Date().toISOString(),
						...(ctx.body.reason !== undefined ? { reason: ctx.body.reason } : {}),
						refunds: outcomes.map(({ refundId, reason: _why, ...outcome }) => ({
							id: refundId,
							...outcome,
						})),
					};
					let applied: Awaited<ReturnType<typeof bookVerifiedRefunds>>;
					try {
						// One guarded write: the verified refunds and the orders the reads returned,
						// idempotently, any block or discovery marker the reads raised, and the audit. No
						// money moves.
						applied = await bookVerifiedRefunds(
							ctx,
							engine,
							provider,
							where,
							providerOrderId,
							reads,
							audit,
						);
					} catch (error) {
						if (error instanceof VerifiedRefundsRejected) {
							// The audit is appended only by a successful batch write; this one booked none of the
							// named refunds. The block's own write may have booked what a typed conflict proved
							// (round 24, engine blocker 4): its callbacks are delivered before the answer.
							await deliverCallbacksQuietly(ctx, engine, await reload(ctx, row));
							const recorded = error.recorded
								? "the block records them"
								: "recording the block failed, so the next read that sees it records it again";
							ctx.context.logger.warn(
								`gcc-payments: refunds named for verification on order ${row.id} (${providerOrderId}) do not add up with the order; none was booked, and ${recorded}: ${error.message}`,
							);
							// Built from the row as stored after the block was recorded (round 25, engine
							// important 7 and Neon review I1), reloaded once the callbacks were delivered (round
							// 26 nit): a reconciliation meanwhile may have frozen another refund, and the answer
							// names every refund disputed when it is sent.
							throw providerDiscrepancy(await reload(ctx, row), {
								reason: error.message,
								note: `none of the named refunds was booked, and ${error.recorded ? "a discrepancy block now records the reads" : "the discrepancy block could not be recorded"}`,
							});
						}
						throw error;
					}
					await deliverCallbacksQuietly(ctx, engine, applied.order);
					const booked = outcomes.filter((outcome) => outcome.outcome === "booked").length;
					ctx.context.logger.info(
						`gcc-payments: an operator (${actor}) verified ${refundIds.length} refund(s) on order ${row.id} (${providerOrderId}); ${booked} booked from their own provider reads`,
					);
					return ctx.json({
						refunds: outcomes,
						verification: verificationOf(audit),
						order: adminOrder(applied.order),
					});
				},
			),
			gccPaymentsAdminReconcile: createAuthEndpoint(
				"/gcc-payments/admin/orders/:providerOrderId/reconcile",
				{ method: "POST", use: [sessionMiddleware] },
				async (ctx) => {
					const { providerOrderId, provider, row } = await loadAdminOrder(ctx);
					try {
						const reconciled = await reconcileOrder(ctx, engine, provider, row, providerOrderId);
						// Round 27 (engine blocker 1): a pending command whose key the read only observed is
						// confirmed by the sweep's own lookup before it settles.
						const confirmed = await confirmObservedCommands(
							ctx,
							{ engine, provider, options },
							orderById(row.id),
							reconciled.order,
						);
						await deliverCallbacksQuietly(ctx, engine, confirmed);
						return ctx.json({
							synced: true as const,
							order: adminOrder(confirmed),
							remote: adminRemote(reconciled.remote),
						});
					} catch (error) {
						// A provider read that failed without a typed error (a network exception) is a
						// gateway failure a retry may fix, like a typed provider failure (round 11 N2).
						if (isProviderReadFailure(error)) {
							const detail = error instanceof Error ? error.message : String(error);
							ctx.context.logger.error(`gcc-payments: reconcile failed: ${detail}`);
							throw new APIError("BAD_GATEWAY", {
								message: `${PAYMENT_ERROR_CODES.RECONCILE_FAILED.message}: ${detail}`,
								code: "RECONCILE_FAILED",
							});
						}
						mapProviderFailure(ctx, error, "reconcile", "RECONCILE_FAILED");
					}
				},
			),
			gccPaymentsAdminListWebhookEvents: createAuthEndpoint(
				"/gcc-payments/admin/webhook-events",
				{ method: "GET", query: listWebhookEventsQuerySchema, use: [sessionMiddleware] },
				async (ctx) => {
					await assertAdmin(adminOptions.isAuthorized, ctx);
					const where: Where[] = [];
					for (const field of ["status", "provider", "providerOrderId"] as const) {
						const value = ctx.query?.[field];
						if (value) where.push({ field, value });
					}
					const events = await ctx.context.adapter.findMany<StoredWebhookEvent>({
						model: WEBHOOK_EVENT_MODEL,
						...(where.length > 0 ? { where } : {}),
						limit: ctx.query?.limit ?? 20,
						offset: ctx.query?.offset ?? 0,
						sortBy: { field: "receivedAt", direction: "desc" },
					});
					return ctx.json({
						events: events.map(
							({ payload: _payload, processingToken: _token, deliveryState: _state, ...event }) =>
								event,
						),
					});
				},
			),
			gccPaymentsAdminRedeliverWebhookEvent: createAuthEndpoint(
				"/gcc-payments/admin/webhook-events/:id/redeliver",
				{ method: "POST", use: [sessionMiddleware] },
				async (ctx) => {
					await assertAdmin(adminOptions.isAuthorized, ctx);
					const id = ctx.params?.id;
					const row = id
						? await ctx.context.adapter.findOne<StoredWebhookEvent>({
								model: WEBHOOK_EVENT_MODEL,
								where: [{ field: "id", value: id }],
							})
						: null;
					if (!row)
						throw new APIError("NOT_FOUND", {
							message: PAYMENT_ERROR_CODES.WEBHOOK_EVENT_NOT_FOUND.message,
							code: "WEBHOOK_EVENT_NOT_FOUND",
						});
					const ack = await redeliverDelivery(ctx, { providers, engine, options }, row);
					return ctx.json({ redelivered: true as const, ...ack });
				},
			),
		};
	};
};
