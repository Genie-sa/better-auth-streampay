import { randomUUID } from "node:crypto";
import type { GenericEndpointContext, Session, User, Where } from "better-auth";
import {
	APIError,
	createAuthEndpoint,
	getSessionFromCtx,
	sessionMiddleware,
} from "better-auth/api";
import { z } from "zod";
import { errorMessage, PAYMENT_ERROR_CODES, PaymentPluginError } from "../core/errors";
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
	PaymentOrderUnexplainedMoney,
} from "../core/types";
import type { PaymentEngine, PaymentOptions } from "../plugin-types";
import { heldRefundIds, MAX_NAMED_REFUNDS, refundResponse } from "./attribution";
import {
	amendCaptureDecision,
	captureCeiling,
	captureFixedFloor,
	captureRefundFloor,
	decidableCapture,
	resolveCapture,
} from "./capture-command";
import { commandInputHash, deriveIdempotencyKey } from "./command-input";
import { commitBlock, evidencePlan, rederivePatch } from "./commit";
import { providerDiscrepancy, standingDiscrepancy } from "./discrepancy";
import {
	awaitingCommands,
	dispatchMayBeActive,
	type JournalOperation,
	readCommands,
} from "./journals";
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
	type MoneyCommand,
	type MoneyCommandSpec,
	type OperatorOutcome,
	type OperatorResolution,
	resolveByOperator,
	resolveRefundOwner,
	runMoneyCommand,
} from "./money-command";
import { observedPatch } from "./observation";
import { isBalanceFailure, type OrderRecord, orderById } from "./order";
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
} from "./reconcile";
import {
	type AdminRefundResponse,
	checkRefund,
	confirmObservedCommands,
	dispatchRefund,
	partialExtensionToken,
	type RefundDeps,
	type RefundTarget,
	recoverOperatorHold,
	recoverRefundCommand,
	refundDecisionEntry,
	resolveRefundRemainder,
} from "./refund-command";
import {
	bookVerifiedRefunds,
	MAX_VERIFIED_REFUNDS,
	readNamedRefunds,
	type VerifiedRefundAnswer,
	VerifiedRefundsRejected,
} from "./refund-verification";
import {
	checkCancel,
	checkVoid,
	mapProviderFailure,
	outcomeUnknown,
	reload,
	runCancel,
	runVoid,
} from "./reversal-command";
import {
	badRequest,
	compact,
	merchantIdentifier,
	moneySchema,
	type PaginationQuery,
	type PaginationQueryInput,
	paginationQuery,
	refreshQuerySchema,
} from "./shared";
import { isDiscrepancy } from "./validate";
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
	// Padded values are refused, not trimmed: Tap trims, so one refund could satisfy two references.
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
	providerOrderId: string;
	status: CanonicalStatus;
	voidId?: string;
	resolvedByOperator?: true;
	/** A discrepancy block still standing when the void settled; it refuses refunds and voids until it clears. */
	discrepancy?: PaymentOrderDiscrepancy;
}

export interface AdminCancelResponse {
	providerOrderId: string;
	/** `canceled`, or the status a payment that won the race moved the order to. */
	status: CanonicalStatus;
	resolvedByOperator?: true;
	/** A discrepancy block still standing when the cancel settled; it refuses refunds and voids until it clears. */
	discrepancy?: PaymentOrderDiscrepancy;
}

interface AdminResolveCommandBase {
	/** The stuck command's ID (`commands[].id`). A resolution acts on that command only. */
	commandId: string;
}

/** What the operator verified on the provider dashboard: `applied` completes the command, `not_applied` releases it. */
export type AdminResolveCommandBody =
	| (AdminResolveCommandBase & {
			outcome: "applied";
			/** For a refund whose record carries neither the request key nor the merchant reference: its provider refund ID. */
			refundId?: string | undefined;
			/** For a refund the provider split into several operations: every part's ID. Combines with `refundId`. */
			refundIds?: string[] | undefined;
			disownRefundIds?: undefined;
	  })
	| (AdminResolveCommandBase & {
			outcome: "not_applied";
			refundId?: undefined;
			refundIds?: undefined;
			/** For a refund command: observed-only refunds carrying its key that you verified are not its refund. */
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

/** What the operator verified on the provider dashboard about a refund the provider settled only in part. */
export interface AdminResolveRefundBody {
	refundId: string;
	/** What the provider settled for the refund, in the order's currency. */
	settledAmount: PaymentMoney;
	/** The generation the operator reviewed (`openRefunds[].generation`). A newer one answers 409 `DECISION_STALE`. */
	generation?: string | undefined;
	/** The earlier name of `generation`, still accepted; send one of the two. */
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
	/** What the order released for this refund when the call answered. */
	releasedAmountMinor: number;
	/** What the order still reserves for this refund until a read reports `settledAmountMinor` settled. */
	pendingReleaseAmountMinor: number;
	/** `updated` recorded the decision, `corrected` replaced an earlier final amount, `unchanged` changed nothing. */
	refund: "updated" | "corrected" | "unchanged";
	/** What the decision rested on: a final partial settlement, a dispute, or a refund the latest read omits. */
	basis: "partial" | "dispute" | "omitted";
	/** The earlier final amount a `corrected` decision replaced. */
	previousSettledAmountMinor?: number;
	order: PaymentAdminOrder;
}

/** An operator's decision on a disputed capture: the gross capture the provider holds for it. */
export interface AdminResolveCaptureBody {
	captureId: string;
	/** The gross capture, within `discrepancy.captures[id].decidable` or its `rejectable` range. */
	capturedAmount: PaymentMoney;
	/** The dispute's generation you reviewed (`discrepancy.captures[id].generation`). */
	generation: string;
	/** Why you decided so, recorded in `order.captureDecisions`. */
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

/** An operator's audited correction of their own earlier capture decision. */
export interface AdminAmendCaptureBody {
	/** The provider's capture (payment) ID, as `order.captureDecisions[].captureId` names it. */
	captureId: string;
	/** The latest decision for the capture you reviewed (`order.captureDecisions[].id`). */
	decisionId: string;
	capturedAmount: PaymentMoney;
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
	previousCapturedAmountMinor: number;
	/** `updated` when this call recorded the amendment; `unchanged` on a retry or the same amount. */
	capture: "updated" | "unchanged";
	/** The amendment booked less than before: the capture callback carries `correction: true`. */
	correction: boolean;
	decisionId?: string;
	order: PaymentAdminOrder;
}

export interface AdminResolveCaptureResponse {
	resolved: true;
	captureId: string;
	capturedAmountMinor: number;
	previousCapturedAmountMinor: number;
	/** `updated` when this call recorded the decision; `unchanged` on a retry of the same one. */
	capture: "updated" | "unchanged";
	/** The decision booked less than before: the capture callback carries `correction: true`. */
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
	/** The observed-only refunds the release disowned; a repeat of the release answers them again. */
	disownedRefundIds?: string[];
	/** Competing confirmed request keys an `applied` call overruled on the refunds it named. */
	overruledKeys?: string[];
	order: PaymentAdminOrder;
}

/** Who owns recorded native refunds: one refund command, or none. The decision outranks every key report. */
export interface AdminResolveRefundOwnerBody {
	refundId?: string | undefined;
	refundIds?: string[] | undefined;
	/** The owning refund command (`commands[].id`), or null when the refunds belong to no command. */
	commandId: string | null;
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
	ownership: "updated" | "unchanged";
	/** Other request keys a report had confirmed on the refunds, which the decision overruled. */
	overruledKeys: string[];
	order: PaymentAdminOrder;
}

/** An operator's decision to lift a discrepancy block whose complete reads fall short of the money it retained. */
export interface AdminResolveDiscrepancyBody {
	/** The block's `generation` as the admin order shows it: a newer block is never lifted by mistake. */
	generation: string;
	reason: string;
}

const resolveDiscrepancyBodySchema: PublicSchema<AdminResolveDiscrepancyBody> = z.object({
	generation: z.string().min(1).max(64),
	reason: z.string().trim().min(1).max(500),
});

export interface AdminResolveDiscrepancyResponse {
	resolved: true;
	generation: string;
	/** `lifted`: this call waived what the read fell short of. `covered`: the read covered everything. */
	outcome: "lifted" | "covered";
	resolution: PaymentOrderDiscrepancyResolution;
	order: PaymentAdminOrder;
}

/** Native refunds the provider's order read cannot reach, for the engine to read and book one by one. */
export interface AdminVerifyRefundsBody {
	refundIds: string[];
	reason?: string | undefined;
}

const verifyRefundsBodySchema: PublicSchema<AdminVerifyRefundsBody> = z.object({
	refundIds: z.array(z.string().trim().min(1).max(255)).min(1).max(MAX_VERIFIED_REFUNDS),
	reason: z.string().trim().min(1).max(500).optional(),
});

export interface AdminVerifyRefundsResponse {
	/** Each distinct ID named, in order: `booked`, `inconclusive`, `unreadable` or `foreign` (with `reason`). */
	refunds: VerifiedRefundAnswer[];
	verification: PaymentOrderRefundVerification;
	order: PaymentAdminOrder;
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

function unresolvedCommands(order: OrderRecord): PaymentOrderCommand[] {
	return readCommands(order.moneyCommands).flatMap((entry): PaymentOrderCommand[] => {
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

function openRefunds(order: OrderRecord): PaymentOrderOpenRefund[] {
	const ledger = readLedger(order.appliedOperations);
	return Object.values(ledger.entries).flatMap((entry): PaymentOrderOpenRefund[] => {
		if (entry.kind !== "refunded") return [];
		const view = refundView(entry);
		const state = entry.money;
		const standing =
			state?.disputed === true ||
			(state?.omitted !== undefined && state.omitted.generation === state.generation);
		const open = hasOpenMoney(view) && view.state !== "failed";
		const joined = refundDecisionEntry(ledger, { id: order.provider }, entry.id);
		const effectiveClaimMinor =
			joined && !state?.disputed
				? refundView(joined.resolvable).requestedMinor
				: view.requestedMinor;
		const decision = state?.disputed ? undefined : joined?.entry.money?.decision;
		const partial = decision?.basis === "partial" ? decision : undefined;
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

function retainedMoneyOf(money: RetainedRefundMoney): PaymentOrderRetainedMoney {
	return {
		state: money.state,
		amountMinor: money.amountMinor,
		...(money.open ? { requestedMinor: money.open.amountMinor } : {}),
	};
}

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
							// What the ledger books, never the proven amount standing in for a booking that did not happen.
							const booked = entry?.kind === "captured" ? bookedCaptureMinor(entry) : 0;
							const refundFloorMinor = captureRefundFloor(order, ledger, provider, id);
							const ceilingMinor = captureCeiling(order, ledger, provider, id);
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

		function rederive(ctx: GenericEndpointContext, provider: PaymentProvider) {
			return (order: OrderRecord) => rederivePatch(ctx, engine, provider, order);
		}

		// Owed callbacks are delivered before the answer, a refusal included: releasing a claim can book a reversal.
		async function runAdminCommand<Response extends object, Checked = undefined>(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			spec: Omit<MoneyCommandSpec<Checked>, "block" | "rederive" | "observe">,
			execute: (command: MoneyCommand<Checked>) => Promise<Response>,
			order: OrderRecord,
		) {
			const replay = (saved: Record<string, unknown>) => saved as Response;
			// Taken before the provider call: the guarded commit drops capture money read under an older revision.
			const plan = evidencePlan(order);
			try {
				const response = await runMoneyCommand<Response, Checked>(
					ctx,
					{
						...spec,
						rederive: rederive(ctx, provider),
						observe: (row, observed) =>
							observedPatch(ctx, engine, provider, row, observed, [], { plan }),
						block: async (error) => {
							await commitBlock(ctx, { engine, provider }, spec.where, error, {}, plan);
						},
						replay,
					},
					execute,
				);
				if (spec.operation !== "refund") {
					const blocked = discrepancyOf(await reload(ctx, order));
					if (blocked) return ctx.json({ ...response, discrepancy: blocked });
				}
				return ctx.json(response);
			} finally {
				await deliverCallbacksQuietly(ctx, engine, order);
			}
		}

		async function followUpResolution(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			providerOrderId: string,
		): Promise<OrderRecord> {
			const unverified = (error: unknown) =>
				ctx.context.logger.warn(
					`gcc-payments: could not verify order ${row.id} (${providerOrderId}) after an operator resolution; it stays scheduled: ${errorMessage(error)}`,
				);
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
							const outcome =
								command.state === "pending"
									? // An earlier dispatch's outcome is unknown: recovery re-sends only when that cannot refund twice.
										await recoverRefundCommand(ctx, deps, where, command.entry, row)
									: await dispatchRefund(ctx, deps, where, command.entry, target, row, { command });
							if (outcome.kind === "settled") return outcome.response;
							if (outcome.kind === "failed")
								mapProviderFailure(
									ctx,
									outcome.error,
									"refund",
									"REFUND_FAILED",
									"REFUND_OUTCOME_UNKNOWN",
									command.entry.id,
									true,
									await reload(ctx, row),
								);
							if (outcome.blocked)
								throw providerDiscrepancy(await reload(ctx, row), {
									reason: outcome.reason,
									commandId: command.entry.id,
								});
							throw outcomeUnknown("REFUND_OUTCOME_UNKNOWN", outcome.reason, command.entry.id);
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
						(command) =>
							runVoid(ctx, { engine, provider }, command, row, providerOrderId, () =>
								voidPayment(providerOrderId, compact({ reason, idempotencyKey: requestKey }), {
									logger: ctx.context.logger,
								}),
							),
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
						(command) =>
							runCancel(ctx, { engine, provider }, command, row, providerOrderId, () =>
								cancelCheckout(providerOrderId, { logger: ctx.context.logger }),
							),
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
					if (refundIds.length > MAX_NAMED_REFUNDS)
						throw badRequest(
							"INVALID_RESOURCE_ID",
							`A resolution names at most ${MAX_NAMED_REFUNDS} refunds`,
						);
					// An ID that never carries money (a Moyasar request's attempt ID) would leave a hold read forever.
					for (const refundId of refundIds)
						if (provider.refundIdCarriesMoney?.(refundId) === false)
							throw badRequest(
								"INVALID_RESOURCE_ID",
								`Refund ${refundId} names a failed or unknown ${provider.id} refund request, which never carries money; name the refund the provider recorded instead`,
							);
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
					const order = await followUpResolution(ctx, provider, row, providerOrderId);
					const after = readLedger(order.appliedOperations);
					// What the block still holds is not committed: the decision releases nothing until the block clears.
					const decision = refundDecisionEntry(after, provider, refundId);
					const entry = decision?.entry;
					const heldEvidence = after.discrepancy?.refundEvidence?.[refundId];
					const view = decision ? refundView(decision.resolvable) : undefined;
					const releasedAmountMinor = decision?.recorded
						? refundView(decision.recorded).releasedMinor
						: 0;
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
					// No provider read follows: a read cannot raise a decided capture.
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
					const id = randomUUID();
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
							const detail = errorMessage(error);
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
					const refundIds = [...new Set(ctx.body.refundIds.map((id) => id.trim()))];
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
							await deliverCallbacksQuietly(ctx, engine, await reload(ctx, row));
							const recorded = error.recorded
								? "the block records them"
								: "recording the block failed, so the next read that sees it records it again";
							ctx.context.logger.warn(
								`gcc-payments: refunds named for verification on order ${row.id} (${providerOrderId}) do not add up with the order; none was booked, and ${recorded}: ${error.message}`,
							);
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
						// A pending command whose key the read only observed is confirmed by the lookup before it settles.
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
						if (isProviderReadFailure(error)) {
							const detail = errorMessage(error);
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
