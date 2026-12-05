import type { BetterAuthClientPlugin } from "better-auth";
import type { BetterFetchOption } from "better-auth/client";
import { PAYMENT_ERROR_CODES, type PaymentErrorCode } from "./core/errors";
import type { PaymentProvider } from "./core/provider";
import type { CanonicalStatus } from "./core/status";
import type {
	PaymentAdminOrder,
	PaymentAdminOrderWithRemote,
	PaymentAdminRemoteOrder,
	PaymentMoney,
	PaymentPersistedOrder,
	PaymentPersistedOrderWithRemote,
	PaymentWebhookEventKind,
} from "./core/types";
import type { gccPayments } from "./plugin";
import type {
	AdminAmendCaptureBodyInput,
	AdminAmendCaptureResponse,
	AdminCancelResponse,
	AdminRefundResponse,
	AdminResolveCaptureBodyInput,
	AdminResolveCaptureResponse,
	AdminResolveCommandBody,
	AdminResolveCommandResponse,
	AdminResolveDiscrepancyBody,
	AdminResolveDiscrepancyResponse,
	AdminResolveRefundBodyInput,
	AdminResolveRefundOwnerBody,
	AdminResolveRefundOwnerResponse,
	AdminResolveRefundResponse,
	AdminVerifyRefundsBody,
	AdminVerifyRefundsResponse,
	AdminVoidResponse,
} from "./plugins/admin";
import type { CaptureDecisionScope } from "./plugins/capture-command";
import type { CheckoutBodyInput, CheckoutResponse } from "./plugins/checkout";
import type { PaymentListProvidersQuery, PaymentListProvidersResult } from "./plugins/providers";
import type { RefundDecisionScope } from "./plugins/refund-command";
import type { StoredWebhookEvent, WebhookEventStatus } from "./plugins/webhook-events";

// Browser-safe constants and types, so client code never imports the server entry.
export { PAYMENT_ERROR_CODES, type PaymentErrorCode } from "./core/errors";
export { PAYMENT_CURRENCIES, type PaymentCurrency } from "./core/money";
export { CANONICAL_STATUSES, type CanonicalStatus } from "./core/status";
export {
	PAYMENT_METHODS,
	type PaymentAdminOrder,
	type PaymentAdminOrderWithRemote,
	type PaymentAdminRemoteOrder,
	type PaymentCustomer,
	type PaymentMethod,
	type PaymentMoney,
	type PaymentOrderCaptureDecision,
	type PaymentOrderCommand,
	type PaymentOrderDiscrepancy,
	type PaymentOrderDiscrepancyResolution,
	type PaymentOrderDisputedCapture,
	type PaymentOrderOpenRefund,
	type PaymentOrderRefundDecision,
	type PaymentOrderRefundOwnership,
	type PaymentOrderRefundVerification,
	type PaymentOrderRetainedMoney,
	type PaymentOrderRetainedRefund,
	type PaymentOrderUnexplainedMoney,
	type PaymentOrderUnexplainedPart,
	type PaymentOrderUnshownRefunds,
	type PaymentPersistedOrder,
	type PaymentPersistedOrderWithRemote,
	type PaymentRemoteOrder,
} from "./core/types";
export type {
	AdminAmendCaptureBodyInput,
	AdminAmendCaptureResponse,
	AdminCancelResponse,
	AdminRefundResponse,
	AdminResolveCaptureBodyInput,
	AdminResolveCaptureResponse,
	AdminResolveCommandBody,
	AdminResolveCommandResponse,
	AdminResolveDiscrepancyBody,
	AdminResolveDiscrepancyResponse,
	AdminResolveRefundBodyInput,
	AdminResolveRefundOwnerBody,
	AdminResolveRefundOwnerResponse,
	AdminResolveRefundResponse,
	AdminVerifyRefundsBody,
	AdminVerifyRefundsResponse,
	AdminVoidResponse,
} from "./plugins/admin";
export type { CaptureDecisionScope } from "./plugins/capture-command";
export type { CheckoutResponse, ClosedCheckoutStatus } from "./plugins/checkout";
export type {
	PaymentListProvidersQuery,
	PaymentListProvidersResult,
	PaymentProviderOption,
	PaymentProviderOptionCapabilities,
	PaymentProviderUnavailableReason,
} from "./plugins/providers";
export type { RefundDecisionScope } from "./plugins/refund-command";
export type { VerifiedRefundAnswer } from "./plugins/refund-verification";
export type { WebhookEventStatus } from "./plugins/webhook-events";

export type PaymentStartCheckoutBody<Provider extends string = string> = Omit<
	CheckoutBodyInput,
	"provider"
> & { provider: Provider };

/**
 * The checkout answer. Branch on `outcome`: only `payable` carries a `checkoutUrl`. `paid` means the
 * checkout already took the payment; `pending` means poll the order by `orderReferenceId`; `closed`
 * means it ended unpaid and a new purchase needs a new `orderReferenceId`.
 */
export type PaymentStartCheckoutResult<Provider extends string = string> = CheckoutResponse & {
	provider: Provider;
};

/**
 * A webhook inbox row as the admin endpoint returns it: no payload, lease token or delivery state.
 * Dates are `Date` objects (JSON carries them as ISO strings and the Better Auth client revives them).
 */
export type PaymentStoredWebhookEvent = Omit<
	StoredWebhookEvent,
	"payload" | "processingToken" | "deliveryState" | "processingUntil" | "processedAt"
> & {
	processingUntil: Date | null;
	processedAt: Date | null;
};

export interface PaymentListOrdersQuery<Provider extends string = string> {
	limit?: number;
	offset?: number;
	provider?: Provider;
	status?: CanonicalStatus;
}

export interface PaymentListOrdersResult<T = PaymentPersistedOrder> {
	orders: T[];
}

export interface PaymentAdminListOrdersQuery<Provider extends string = string>
	extends PaymentListOrdersQuery<Provider> {
	userId?: string;
	orderReferenceId?: string;
	providerPaymentId?: string;
}

export interface PaymentAdminListWebhookEventsQuery<Provider extends string = string> {
	status?: WebhookEventStatus;
	provider?: Provider;
	providerOrderId?: string;
	limit?: number;
	offset?: number;
}

export interface PaymentAdminRedeliverResult {
	redelivered: true;
	received: true;
	kind?: PaymentWebhookEventKind;
	ignored?: true;
}

export interface PaymentAdminRefundInput {
	totalAmount: PaymentMoney;
	merchantRefundId: string;
	reason?: string;
}

export interface PaymentAdminReconcileResult {
	synced: true;
	order: PaymentAdminOrder;
	remote: PaymentAdminRemoteOrder;
}

export interface PaymentClientError {
	code?: PaymentErrorCode | (string & {});
	message?: string;
	status: number;
	statusText: string;
	/**
	 * The unresolved money command a 409 names. These codes carry it:
	 * - `REFUND_OUTCOME_UNKNOWN`, `VOID_OUTCOME_UNKNOWN`, `CANCEL_OUTCOME_UNKNOWN`: the command's own
	 *   outcome is unknown (a lost reply, a failed or lagging read, a retry while it may be in flight).
	 * - `MONEY_COMMAND_CONFLICT` caused by a command: another pending command blocks this one, the
	 *   provider's answer belongs to another command, or an operator resolution contradicts it.
	 * - `PROVIDER_DISCREPANCY` when a discrepancy block keeps the command unresolved.
	 *
	 * A `MONEY_COMMAND_CONFLICT` with no command behind it (a reference reused with other input, a
	 * refund resolution that conflicts) and a `PROVIDER_DISCREPANCY` that refused a new command carry
	 * none. Pass it to `admin.resolveCommand` once the provider's dashboard shows what happened.
	 */
	commandId?: string;
	/**
	 * What an operator decision must name, on `DECISION_STALE` and `CAPTURE_BELOW_REFUNDS` (rounds 21
	 * and 22). `RefundDecisionScope` (it has `refundId`) for `admin.resolveRefund`: the refund's
	 * current `generation`, its `basis` (`dispute`, `omitted`, or `partial` for extending a partial
	 * decision to a larger claim) and the amounts it accepts (`decidable`). `CaptureDecisionScope` (it
	 * has `captureId`) for `admin.resolveCapture`: the capture's current `generation`, its proven,
	 * claimed and booked amounts and every value it observed (`observedMinor`, round 28: the generation
	 * changes exactly when one of these changes, so a stale scope shows what moved), what the order's
	 * refunds need from it (`refundFloorMinor`), the most the order can capture for it (`ceilingMinor`)
	 * and `decidable`, which is `null` with `shortfallMinor` (and `releasableMinor`, plus
	 * `awaitingProviderMinor` when only the provider can clear part of it) when refund reservations an
	 * operator can release need more than any copy claims, or with `rejectable` when no copy's capture
	 * can be booked (refunds no operator can release, settled or still open at the provider or, round
	 * 28, verified as applied and awaiting the provider's receipt, count toward `rejectable`).
	 * Absent on every other error, on a `DECISION_STALE` for a refund that is no longer disputed,
	 * omitted or partially decided, and on `admin.amendCapture`.
	 */
	scope?: RefundDecisionScope | CaptureDecisionScope;
	/**
	 * On `PROVIDER_DISCREPANCY` (round 24): every refund on the order frozen as a dispute, with the
	 * `generation` `admin.resolveRefund` must name. Present whenever a dispute stands, also beside a
	 * discrepancy block, and also when the order's `discrepancy` is null (a dispute alone blocks new
	 * refunds and voids). The order's `openRefunds[].disputed` holds the decidable range. Absent when
	 * no refund is disputed.
	 */
	disputedRefunds?: Array<{ refundId: string; generation: string }>;
}

export type PaymentClientResponse<T> =
	| { data: T; error: null }
	| { data: null; error: PaymentClientError };

export type PaymentClientFetch = <T>(
	url: string,
	opts?: object,
) => Promise<PaymentClientResponse<T>>;

type CheckoutOptions = { redirect?: boolean; fetchOptions?: BetterFetchOption };
type RequestOptions = { fetchOptions?: BetterFetchOption };
type ReadOptions = { refresh?: boolean; fetchOptions?: BetterFetchOption };

export interface ProviderNamespacedClient<Provider extends string> {
	startCheckout: (
		data: Omit<PaymentStartCheckoutBody<Provider>, "provider">,
		options?: CheckoutOptions,
	) => Promise<PaymentClientResponse<PaymentStartCheckoutResult<Provider>>>;
}

/**
 * Admin operations. Each order operation takes the order's `providerOrderId` (a Moyasar invoice ID
 * or a Tap charge ID); an order reference has exactly one.
 */
export interface PaymentAdminClient<ConfiguredProvider extends string = string> {
	listOrders: (
		query?: PaymentAdminListOrdersQuery<ConfiguredProvider>,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<PaymentListOrdersResult<PaymentAdminOrder>>>;
	/**
	 * The order a provider order belongs to, with what may need an operator: unresolved `commands`,
	 * `openRefunds` (refunds still holding money, and every standing dispute or omission, or a partial
	 * decision a larger claim outgrew, also one with `reservedMinor: 0`), `discrepancy` (a block on new refunds and voids;
	 * `discrepancy.unexplained` is money a provider read reported beyond the operations it listed)
	 * and `discrepancyResolutions` (blocks an operator resolved). `refresh` re-reads the provider first and returns its snapshot as `remote`;
	 * `remote.incomplete` says why that read was partial.
	 */
	getOrder: (
		providerOrderId: string,
		options?: ReadOptions,
	) => Promise<PaymentClientResponse<PaymentAdminOrderWithRemote>>;
	/** Any user's order by its `orderReferenceId`; `refresh` re-reads the provider first. */
	getOrderByReferenceId: (
		orderReferenceId: string,
		options?: ReadOptions,
	) => Promise<PaymentClientResponse<PaymentAdminOrderWithRemote>>;
	/**
	 * Refunds money captured on this provider order. A lost provider reply answers 409
	 * `REFUND_OUTCOME_UNKNOWN` with the `commandId`; retry the same call or let the sweeper settle it.
	 * When the provider's error already carries a read that booked the refund (a Moyasar capture
	 * conflict after a lost reply, say), the call looks the request up at once without re-sending:
	 * `200` with the saved result when the lookup proves the refund (a capture conflict stays on
	 * `order.discrepancy`; this response has no `discrepancy` field), 409 `PROVIDER_DISCREPANCY` with
	 * the `commandId` otherwise. If the sweeper settles the same command while that lookup runs, the
	 * call answers `200` with the saved result, and any block the lookup recorded stays on the order.
	 */
	refund: (
		providerOrderId: string,
		data: PaymentAdminRefundInput,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminRefundResponse>>;
	/** Reverses the payment on this provider order before settlement. */
	void: (
		providerOrderId: string,
		data?: { reason?: string },
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminVoidResponse>>;
	/** Cancels the order's unpaid checkout. */
	cancel: (
		providerOrderId: string,
		data?: { reason?: string },
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminCancelResponse>>;
	/** Re-reads this provider order and applies what it reports. */
	reconcile: (
		providerOrderId: string,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<PaymentAdminReconcileResult>>;
	/**
	 * Resolves a stuck refund, void or cancel whose outcome the engine cannot establish, after you
	 * verified it on the provider dashboard, by its `commandId` (`commands[].id` on the admin order).
	 * `not_applied` releases its reservation and frees its reference; `applied` completes it, and a
	 * refund stays reserved until a provider read records it. Repeating the same call changes nothing.
	 * A live refund carrying the command's request key refuses `not_applied` (409). When a provider copy
	 * only observed the key on it (round 28) and you verified that the request never landed and that
	 * refund is not its, send `not_applied` with `disownRefundIds` naming it: the refund stays booked,
	 * and a refund whose key a read confirmed is never disowned.
	 *
	 * Round 29: `applied` takes every native part of a refund the provider split, failed parts
	 * included (`refundId` and `refundIds` combine, up to 1000 IDs); together they must carry the
	 * command's amount, and the command settles at its live parts. Naming a refund that another
	 * request's confirmed key is also on records an ownership decision (`overruledKeys`).
	 */
	resolveCommand: (
		providerOrderId: string,
		data: AdminResolveCommandBody,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminResolveCommandResponse>>;
	/**
	 * Decides who owns recorded native refunds (round 29): one refund command (`commandId`), or none
	 * (`commandId: null`). Use it when reports confirmed two requests' keys on one refund, or a
	 * command's confirmed key is on a refund you verified is not its. Only the owner may take the
	 * refunds; every other command stops counting them, so it can be released with `resolveCommand`
	 * `not_applied` once its other carriers are checked. 409 when a refund is not recorded or another
	 * command's verified result names it. Audited in `order.refundOwnership`.
	 */
	resolveRefundOwner: (
		providerOrderId: string,
		data: AdminResolveRefundOwnerBody,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminResolveRefundOwnerResponse>>;
	/**
	 * Resolves a refund the provider settled for part of what it asked and treats as final, after
	 * you verified the settled amount on the provider dashboard, by its `refundId` (`openRefunds` on
	 * the admin order, or a refund a standing block retains in `discrepancy.refundEvidence`). The
	 * decision is judged against the refund as the order and the block together know it. The
	 * unsettled rest is released once a provider read reports exactly that amount settled; a
	 * different settlement keeps it reserved. A decision on a refund only the block knows is held on
	 * the block and applies in the write that clears it. `releasedAmountMinor` is what the order
	 * released when the call answered; `pendingReleaseAmountMinor` is what the decision can still
	 * release (0 once it can no longer fire), not available money. A repeat answers
	 * `refund: "unchanged"`; a new amount once the recorded success no longer matches the earlier
	 * one answers `refund: "corrected"` with `previousSettledAmountMinor`. A repeat with no
	 * `generation` is a retry of the first call (round 22): it keeps covering the claim that call
	 * reviewed, however far the claim grew since. To extend the decision to a larger claim, send the
	 * same amount with `openRefunds[].generation`, present once the claim outgrew the decision (for a
	 * refund only the block knows, `discrepancy.generation`). The token is opaque: send it back
	 * verbatim. It comes from whichever record holds the decision (the order's, or the block's while
	 * the block holds it) and names the claim reviewed. An exact retry, the same amount with the same
	 * token, answers `refund: "unchanged"`; a claim that grew since answers 409 `DECISION_STALE` with
	 * a `partial` scope carrying the new token.
	 *
	 * Two more decisions (rounds 19 to 21), each answered with its `basis` and each naming the
	 * refund's current `generation` (`openRefunds[].generation`). A disputed refund
	 * (`openRefunds[].disputed`: the provider's evidence contradicted itself, so its money is frozen
	 * and refunds and voids answer 409 `PROVIDER_DISCREPANCY`) is settled at any amount in
	 * `disputed.decidable` (from `settledBeforeMinor` to `claimedMinor`): it books at once, on your
	 * word, and the rest of the claim is released (`basis: "dispute"`). No provider read resolves a
	 * dispute (round 21: freeze and decide); a read may only raise its claim, under a new generation.
	 * A pending refund that a provider pass complete as a whole no longer shows
	 * (`openRefunds[].omittedAt`) takes what it settled before (usually 0), which releases only the
	 * claim that pass confirmed missing (`omittedClaimMinor`, `basis: "omitted"`). The same decision
	 * repeated with the same generation answers `refund: "unchanged"`; a generation that no longer
	 * stands, or none, answers 409 `DECISION_STALE` with the current `scope`; another amount for a
	 * generation already decided answers 409 `MONEY_COMMAND_CONFLICT`. A claim that later grows
	 * beyond a decision (`openRefunds[].uncoveredMinor`) is disputed again under a new generation, and
	 * you decide the whole claim. A refund with nothing to decide (no dispute, omission or reserved
	 * rest; a closed one included) answers 409 `NOTHING_TO_RESOLVE`. Every decision is audited in
	 * `order.refundDecisions` (with `disputeGeneration` or `omissionGeneration`), and covers the
	 * claim it was made for. `disputeGeneration` is the earlier name of `generation`.
	 */
	resolveRefund: (
		providerOrderId: string,
		data: AdminResolveRefundBodyInput,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminResolveRefundResponse>>;
	/**
	 * Records the gross capture of a disputed capture (`discrepancy.captures`, round 21: freeze and
	 * decide) after you checked it with the provider. While the dispute stands the order counts the
	 * proven amount for refundable money and callbacks, and no provider read raises the booking. Pass
	 * the capture's `generation` and an amount within its `decidable` range: from the larger of
	 * `provenMinor` and `refundFloorMinor` (what the order's booked and reserved refunds need from
	 * this capture) up to the smaller of `claimedMinor` and `ceilingMinor` (the most the order can
	 * capture for it). `0` is a valid decision when the range holds it. When no copy's capture can be
	 * booked (every copy claims more than `ceilingMinor`, or refunds no operator can release, settled,
	 * still open at the provider, or verified as applied and awaiting the provider's receipt, need
	 * more than any copy claims), `decidable` is `null` and `rejectable` holds exactly `refundFloorMinor`: deciding
	 * that amount rejects the evidence, audited with `rejectedEvidence: true` (round 26: a rejection
	 * books only the refund floor; book a verified gross capture afterwards with `amendCapture`). An
	 * optional `reason` is recorded with the decision. The order books exactly that amount; the capture leaves
	 * the block, and the block
	 * goes once nothing else holds it. A stated amount below what the order booked is a correction: the
	 * captured total goes down and the capture callback carries `correction: true` with the signed
	 * change. Audited in `order.captureDecisions`; a retry of the same decision answers
	 * `capture: "unchanged"`.
	 *
	 * Errors: 409 `DECISION_STALE` (with `scope`) when the generation is not the current one; 409
	 * `NOTHING_TO_RESOLVE` when nothing disputes the capture; 409 `MONEY_COMMAND_CONFLICT` for another
	 * amount on a generation already decided; 409 `CAPTURE_BELOW_REFUNDS` (with `scope`, whose
	 * `decidable` is `null`, `shortfallMinor` says by how much and `releasableMinor` how much of the
	 * floor an operator can release; the message states the same numbers) when releasable refund
	 * reservations need more than any copy claims: release at least `shortfallMinor` of them
	 * (unresolved refund commands no confirmed provider record ties to them: `admin.resolveCommand`
	 * with `not_applied`, plus `disownRefundIds` for a refund that carries the key only as observed;
	 * disputed or omitted refunds and the unsettled rest of a partial success: `admin.resolveRefund`;
	 * unexplained-refund holds: `admin.resolveDiscrepancy`) first; 400
	 * `INVALID_AMOUNT` outside the range (or, for a rejection, any amount but `refundFloorMinor`);
	 * 404 `CAPTURE_NOT_FOUND`. The operator decisions `resolveCommand`, `resolveRefund`,
	 * `resolveCapture` and `amendCapture` answer 409 `BALANCE_INVARIANT` instead of applying a decision that would leave
	 * refunds above the captured money; nothing is changed.
	 */
	resolveCapture: (
		providerOrderId: string,
		data: AdminResolveCaptureBodyInput,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminResolveCaptureResponse>>;
	/**
	 * Amends your own earlier capture decision after checking the provider's final statement (round
	 * 25). Provider reads inside the range a decision reviewed never change it; this audited call does.
	 * Name the latest decision for the capture (`order.captureDecisions[].id`), the gross amount (from
	 * what the order's refunds need from the capture up to what the order can capture for it) and a
	 * `reason`. The order books exactly that amount, and the decision keeps the range it reviewed. A
	 * superseding entry (`amends`, `reason`) is appended to `order.captureDecisions`, and the signed
	 * difference is owed once as a capture callback: a decrease carries `correction: true`. A retry of
	 * the same amendment, or the amount already booked, answers `capture: "unchanged"`. A retry of the
	 * original `resolveCapture` decision still answers `unchanged` and never reverts the amendment.
	 *
	 * Errors: 409 `DECISION_STALE` when `decisionId` is not the latest decision for the capture, or the
	 * capture is disputed again (decide it with `resolveCapture`); 409 `NOTHING_TO_RESOLVE` when the
	 * capture has no decision; 400 `INVALID_AMOUNT` outside the bounds; 404 `CAPTURE_NOT_FOUND`; 409
	 * `BALANCE_INVARIANT` when the amendment would leave refunds above the captured money.
	 */
	amendCapture: (
		providerOrderId: string,
		data: AdminAmendCaptureBodyInput,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminAmendCaptureResponse>>;
	/**
	 * Lifts a discrepancy block after you confirmed the real amounts with the provider. Three kinds of
	 * block need it: one the provider's reads can no longer clear on their own (a read once reported
	 * money no consistent read can repeat, such as a refund above the capture), any block holding
	 * unexplained money (`discrepancy.unexplained`: money a read reported without an operation the
	 * order can name), and an unshown-refund hold (`discrepancy.unshown`: settled refunds the order
	 * books that a complete read no longer showed). The lift never decides a disputed refund
	 * (`resolveRefund` does) or a disputed capture (`resolveCapture` does): a block holding one stays
	 * on it after the lift, and `resolution.captures` lists the disputed captures it left standing. Unexplained holds are lifted only by this call,
	 * never by a later read (round 14); an unshown hold also drops when a later complete read,
	 * planned after the order booked those refunds, shows every one of them again. Pass the block's
	 * `generation` from `discrepancy.generation` and a reason.
	 *
	 * The call re-reads the provider and lifts the block only if the order read (`fetchOrder`) is
	 * complete or stopped at the adapter's documented bound (`incompleteKind: "limit"`), no read of
	 * the pass reports a gap (the order read, an order a refund read or lookup returned), the reads
	 * are consistent, they read every required refund and void, and they fall short only of the money
	 * the block retained. Every bound a read of the pass stopped at is audited as
	 * `resolution.partialRead` (rounds 16 and 17). Ordinary reconciliation clears a block only when
	 * every read of the pass is complete (a lookup's routine `"scope"` aside), and a refund is re-sent
	 * unattended only after such a verifying pass: a bounded read allows this audited lift only, and
	 * `verifyRefunds` books the refunds past the bound.
	 *
	 * It books what the reads show, keeps every open request and command reservation,
	 * applies the decisions `resolveRefund` held on the block, moves no money on your word, and
	 * records an audit entry (`resolution`, also in `order.discrepancyResolutions`): the call's own
	 * `id`, the `actor`, your `reason`, the block's reason and generation, the required refunds and
	 * voids the read did not account for (waived), those the capacity cap covered, every
	 * unexplained hold lifted with what the block required against what the read counted
	 * (`unexplained.refunds` / `unexplained.voids`: `requiredMinor`, `countedMinor`), and the
	 * unshown-refund hold it acknowledged (`resolution.unshown`: `refundIds`, `shortfallMinor`). An
	 * acknowledged refund stays booked; the acknowledgement covers at most the settled amount the hold
	 * reviewed, so a later read that omits it raises nothing, unless the order books more settled
	 * money for it.
	 *
	 * `outcome` is `lifted` when the read fell short and this call waived it (the audit lists what),
	 * or `covered` when the read covered everything by ordinary proof (`resolution.covered`, nothing
	 * waived). A block holding unexplained money or an unshown-refund hold is always `lifted`.
	 *
	 * Errors: 404 `DISCREPANCY_NOT_FOUND` when the order has no block, which is also the answer
	 * after another call or a reconciliation cleared it meanwhile, and on a retry after a lost
	 * response whose lift already landed (read the order's `discrepancyResolutions` to confirm). 409
	 * `DISCREPANCY_CHANGED` when the generation is not the order's current one: another admin's lift
	 * won and a newer block stands, or the block changed under the call; read the order again before
	 * deciding. 409 `DISCREPANCY_UNRESOLVED` when the fresh read cannot lift it (a read of the pass
	 * reported a gap, the order read was incomplete for another reason than the documented bound, or
	 * it is missing a required refund or void).
	 */
	resolveDiscrepancy: (
		providerOrderId: string,
		data: AdminResolveDiscrepancyBody,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminResolveDiscrepancyResponse>>;
	/**
	 * Books named native refunds the provider's order read cannot reach (round 17): a refund history
	 * past the adapter's documented bound (Tap reads at most 1,000 refunds of a charge), or a refund
	 * the provider's list does not show yet. Pass the provider's refund IDs (at most 50 items as
	 * submitted, before duplicates are removed) and, optionally, a reason. Needs the adapter's
	 * `fetchRefund`; 400 `OPERATION_NOT_SUPPORTED` otherwise. Mostly for Tap: Moyasar's refund IDs
	 * are synthetic (`<paymentId>:refund`).
	 *
	 * Each ID is read on its own (`fetchRefund`) and checked against this order: the refund ID, the
	 * provider order, the order's currency. Every one that passes is booked, idempotently, in one
	 * guarded write with an audit entry (`verification`, also in `order.refundVerifications`: the
	 * call's `id`, the `actor`, your `reason`, each refund's outcome). Each answer names its
	 * `refundId`: `booked`; `inconclusive` (checked, but no money and no failure, so nothing to book);
	 * `unreadable` (the read failed, an adapter refusal that is not about identity included);
	 * `foreign` (another refund, order, currency or merchant account, the adapter's identity refusal
	 * included). The order an adapter read to answer is booked in the same write; one that does not
	 * add up blocks the order in that write. The call never sends money and never lifts a discrepancy
	 * block: what it books counts like any provider read, so the next reconciliation (or
	 * `resolveDiscrepancy`) decides with it. A refund the order already records in the same state
	 * books nothing new.
	 *
	 * Errors: 409 `PROVIDER_DISCREPANCY` when the verified refunds do not add up with the order (more
	 * refunded than captured, say): nothing is booked and no audit is written; the message says
	 * whether the block that records the reads was written.
	 */
	verifyRefunds: (
		providerOrderId: string,
		data: AdminVerifyRefundsBody,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<AdminVerifyRefundsResponse>>;
	listWebhookEvents: (
		query?: PaymentAdminListWebhookEventsQuery<ConfiguredProvider>,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<{ events: PaymentStoredWebhookEvent[] }>>;
	/** Processes a stored webhook delivery again from its recorded, sanitized payload. */
	redeliverWebhookEvent: (
		id: string,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<PaymentAdminRedeliverResult>>;
}

export interface PaymentClientApi<ConfiguredProvider extends string> {
	/** Starts a server-priced checkout and, in a browser, follows the checkout URL. */
	startCheckout: (
		data: PaymentStartCheckoutBody<ConfiguredProvider>,
		options?: CheckoutOptions,
	) => Promise<PaymentClientResponse<PaymentStartCheckoutResult<ConfiguredProvider>>>;
	getOrder: (
		providerOrderId: string,
		options?: ReadOptions,
	) => Promise<PaymentClientResponse<PaymentPersistedOrderWithRemote>>;
	getOrderByReferenceId: (
		orderReferenceId: string,
		options?: ReadOptions,
	) => Promise<PaymentClientResponse<PaymentPersistedOrderWithRemote>>;
	listOrders: (
		query?: PaymentListOrdersQuery<ConfiguredProvider>,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<PaymentListOrdersResult<PaymentPersistedOrder>>>;
	/**
	 * The configured providers for a checkout picker: display, currencies, methods, minimums and
	 * capabilities. With `currency` (and `amount`), each says whether it can take that amount.
	 */
	listProviders: (
		query?: PaymentListProvidersQuery,
		options?: RequestOptions,
	) => Promise<PaymentClientResponse<PaymentListProvidersResult<ConfiguredProvider>>>;
	admin: PaymentAdminClient<ConfiguredProvider>;
	provider: <Id extends ConfiguredProvider>(id: Id) => ProviderNamespacedClient<Id>;
}

type BuiltInProviderId = "moyasar" | "tap";
type BuiltInShortcutIds<ConfiguredProvider extends string> = string extends ConfiguredProvider
	? BuiltInProviderId
	: Extract<ConfiguredProvider, BuiltInProviderId>;
type BuiltInProviderShortcuts<ConfiguredProvider extends string> = {
	[Id in BuiltInShortcutIds<ConfiguredProvider>]: ProviderNamespacedClient<Id>;
};

export type PaymentClientActions<ConfiguredProvider extends string> = {
	gccPayments: PaymentClientApi<ConfiguredProvider> & BuiltInProviderShortcuts<ConfiguredProvider>;
};

export type PaymentClientProviderInput = Record<string, PaymentProvider> | string;
export type PaymentClientProviderIds<Input extends PaymentClientProviderInput> =
	Input extends string ? Input : keyof Input & string;

/** The server plugin as the client sees it: path-derived actions would collide with `gccPayments`. */
type InferredServerPlugin = Pick<
	ReturnType<typeof gccPayments>,
	"id" | "schema" | "$Infer" | "$ERROR_CODES"
>;

export type GccPaymentsClientPlugin<Providers extends PaymentClientProviderInput> = Omit<
	BetterAuthClientPlugin,
	"$InferServerPlugin" | "$ERROR_CODES"
> & {
	id: "gcc-payments-client";
	$InferServerPlugin: InferredServerPlugin;
	$ERROR_CODES: typeof PAYMENT_ERROR_CODES;
	getActions: (
		$fetch: PaymentClientFetch,
	) => PaymentClientActions<PaymentClientProviderIds<Providers>>;
};

function redirectIfBrowser(checkoutUrl: string | undefined, redirect: boolean | undefined): void {
	const shouldRedirect = redirect ?? typeof window !== "undefined";
	if (shouldRedirect && typeof window !== "undefined" && checkoutUrl) {
		window.location.href = checkoutUrl;
	}
}

function checkoutUrlOf(result: CheckoutResponse): string | undefined {
	return result.outcome === "payable" ? result.checkoutUrl : undefined;
}

function readQuery(options?: ReadOptions): { query?: { refresh: "true" } } {
	return options?.refresh ? { query: { refresh: "true" } } : {};
}

function makeProviderNamespace<Id extends string>(
	providerId: Id,
	$fetch: PaymentClientFetch,
): ProviderNamespacedClient<Id> {
	return {
		startCheckout: async (data, options) => {
			const res = await $fetch<PaymentStartCheckoutResult<Id>>("/gcc-payments/checkout", {
				method: "POST",
				body: { ...data, provider: providerId },
				...options?.fetchOptions,
			});
			if (res.data) redirectIfBrowser(checkoutUrlOf(res.data), options?.redirect);
			return res;
		},
	};
}

// IDs travel as better-fetch `params`, which encodes each path segment once; encoding them here
// as well would double-encode, and a raw `/` would change the route.
type Route = readonly [path: string, init: { params: Record<string, string> }];

function makeAdminClient($fetch: PaymentClientFetch): PaymentAdminClient {
	const order = (providerOrderId: string, operation?: string): Route => [
		`/gcc-payments/admin/orders/:providerOrderId${operation ? `/${operation}` : ""}`,
		{ params: { providerOrderId } },
	];
	const post = <T>([path, init]: Route, body?: object, options?: RequestOptions) =>
		$fetch<T>(path, {
			method: "POST",
			...init,
			...(body ? { body } : {}),
			...options?.fetchOptions,
		});
	return {
		listOrders: (query, options) =>
			$fetch("/gcc-payments/admin/orders", { method: "GET", query, ...options?.fetchOptions }),
		getOrder: (providerOrderId, options) => {
			const [path, init] = order(providerOrderId);
			return $fetch(path, {
				method: "GET",
				...init,
				...readQuery(options),
				...options?.fetchOptions,
			});
		},
		getOrderByReferenceId: (referenceId, options) =>
			$fetch("/gcc-payments/admin/orders/reference-id/:referenceId", {
				method: "GET",
				params: { referenceId },
				...readQuery(options),
				...options?.fetchOptions,
			}),
		refund: (providerOrderId, data, options) =>
			post(order(providerOrderId, "refund"), data, options),
		void: (providerOrderId, data, options) =>
			post(order(providerOrderId, "void"), data ?? {}, options),
		cancel: (providerOrderId, data, options) =>
			post(order(providerOrderId, "cancel"), data ?? {}, options),
		reconcile: (providerOrderId, options) =>
			post(order(providerOrderId, "reconcile"), undefined, options),
		resolveCommand: (providerOrderId, data, options) =>
			post(order(providerOrderId, "resolve-command"), data, options),
		resolveRefundOwner: (providerOrderId, data, options) =>
			post(order(providerOrderId, "resolve-refund-owner"), data, options),
		resolveRefund: (providerOrderId, data, options) =>
			post(order(providerOrderId, "resolve-refund"), data, options),
		resolveCapture: (providerOrderId, data, options) =>
			post(order(providerOrderId, "resolve-capture"), data, options),
		amendCapture: (providerOrderId, data, options) =>
			post(order(providerOrderId, "amend-capture"), data, options),
		resolveDiscrepancy: (providerOrderId, data, options) =>
			post(order(providerOrderId, "resolve-discrepancy"), data, options),
		verifyRefunds: (providerOrderId, data, options) =>
			post(order(providerOrderId, "verify-refunds"), data, options),
		listWebhookEvents: (query, options) =>
			$fetch("/gcc-payments/admin/webhook-events", {
				method: "GET",
				query,
				...options?.fetchOptions,
			}),
		redeliverWebhookEvent: (id, options) =>
			post(
				["/gcc-payments/admin/webhook-events/:id/redeliver", { params: { id } }],
				undefined,
				options,
			),
	};
}

export function gccPaymentsClient<
	Providers extends PaymentClientProviderInput = string,
>(): GccPaymentsClientPlugin<Providers>;
export function gccPaymentsClient() {
	return {
		id: "gcc-payments-client",
		$InferServerPlugin: {} as InferredServerPlugin,
		$ERROR_CODES: PAYMENT_ERROR_CODES,
		getActions: ($fetch: PaymentClientFetch) => {
			const actions = {
				startCheckout: async (data, options) => {
					const res = await $fetch<PaymentStartCheckoutResult>("/gcc-payments/checkout", {
						method: "POST",
						body: data,
						...options?.fetchOptions,
					});
					if (res.data) redirectIfBrowser(checkoutUrlOf(res.data), options?.redirect);
					return res;
				},
				getOrder: (providerOrderId, options) =>
					$fetch("/gcc-payments/orders/:providerOrderId", {
						method: "GET",
						params: { providerOrderId },
						...readQuery(options),
						...options?.fetchOptions,
					}),
				getOrderByReferenceId: (referenceId, options) =>
					$fetch("/gcc-payments/orders/reference-id/:referenceId", {
						method: "GET",
						params: { referenceId },
						...readQuery(options),
						...options?.fetchOptions,
					}),
				listOrders: (query, options) =>
					$fetch("/gcc-payments/orders", { method: "GET", query, ...options?.fetchOptions }),
				listProviders: (query, options) =>
					$fetch("/gcc-payments/providers", { method: "GET", query, ...options?.fetchOptions }),
				admin: makeAdminClient($fetch),
				provider: <Id extends string>(id: Id) => makeProviderNamespace(id, $fetch),
				moyasar: makeProviderNamespace("moyasar", $fetch),
				tap: makeProviderNamespace("tap", $fetch),
			} satisfies PaymentClientApi<string> & {
				moyasar: ProviderNamespacedClient<"moyasar">;
				tap: ProviderNamespacedClient<"tap">;
			};
			return { gccPayments: actions };
		},
	} satisfies BetterAuthClientPlugin;
}
