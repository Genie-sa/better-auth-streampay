import type { PaymentCurrency } from "./money";
import type { CanonicalStatus } from "./status";
import type { AbsoluteUrl } from "./url";

export type NonEmptyArray<T> = [T, ...T[]];

/** A decimal amount in major units, e.g. `{ amount: "10.50", currency: "SAR" }`. */
export interface PaymentMoney {
	amount: string;
	currency: PaymentCurrency;
}

export type PaymentLocale = "en" | "ar";

export const PAYMENT_METHODS = [
	"card",
	"mada",
	"applepay",
	"stcpay",
	"samsungpay",
	"googlepay",
	"knet",
	"benefit",
	"qpay",
	"omannet",
	"sadad",
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** Tap needs a first name plus an email or phone. */
export interface PaymentCustomer {
	firstName?: string;
	lastName?: string;
	email?: string;
	phone?: string;
}

export interface PaymentOrderItem {
	name: string;
	quantity: number;
	unitPrice: PaymentMoney;
	sku?: string;
	description?: string;
}

/** Neither Moyasar nor Tap signs its redirects, so the plugin re-fetches on return. */
export interface PaymentProviderUrls {
	return: AbsoluteUrl;
	cancel: AbsoluteUrl;
	notification: AbsoluteUrl;
}

export interface PaymentCheckoutInput {
	orderReferenceId: string;
	description: string;
	totalAmount: PaymentMoney;
	items?: PaymentOrderItem[];
	customer?: PaymentCustomer;
	locale?: PaymentLocale;
	expiresInMinutes?: number;
	allowedMethods?: readonly PaymentMethod[];
	metadata?: Record<string, string>;
	idempotencyKey: string;
	providerData?: unknown;
	urls: PaymentProviderUrls;
}

export interface PaymentCheckoutResult {
	providerOrderId: string;
	providerCheckoutId: string;
	/** The hosted payment page, present only while the checkout can be paid. */
	checkoutUrl?: AbsoluteUrl;
	status: CanonicalStatus;
	expiresAt?: string;
	order?: PaymentObservedOrder;
	raw: unknown;
}

export interface PaymentCaptureArgs {
	totalAmount: PaymentMoney;
	idempotencyKey: string;
	merchantReferenceId?: string;
}

export interface PaymentCaptureResult {
	captureId: string;
	providerOrderId: string;
	amountMinor: number;
	order?: PaymentObservedOrder;
	raw: unknown;
}

/** An order an adapter read during an operation; `raw` must hold no PII. */
export type PaymentObservedOrder = PaymentOrderState;

export interface PaymentRefundArgs {
	totalAmount: PaymentMoney;
	/** Under 250 characters; Tap's adapter defaults to `requested_by_customer`. */
	reason?: string;
	merchantRefundId?: string;
	idempotencyKey: string;
	notificationUrl?: AbsoluteUrl;
}

/** `pending` and `unknown` money stays reserved until settled. */
export type PaymentRefundState = "pending" | "succeeded" | "failed" | "unknown";

export interface PaymentRefundResult {
	refundId: string;
	providerOrderId: string;
	amountMinor: number;
	state: PaymentRefundState;
	operations?: PaymentMoneyOperation[];
	order?: PaymentObservedOrder;
	raw: unknown;
}

export interface PaymentVoidArgs {
	reason?: string;
	idempotencyKey: string;
}

export interface PaymentVoidResult {
	providerOrderId: string;
	status: CanonicalStatus;
	voidId?: string;
	amountMinor?: number;
	order?: PaymentObservedOrder;
	raw: unknown;
}

export interface PaymentCancelCheckoutResult {
	providerOrderId: string;
	status: CanonicalStatus;
	order?: PaymentObservedOrder;
	raw: unknown;
}

// biome-ignore lint/suspicious/noConfusingVoidType: custom providers may return Promise<void>.
export type OptionalProviderResult<Result> = Result | void;

export interface PaymentMoneyOperation {
	/** Native ID and ledger key; never reuse it for another operation. */
	id: string;
	kind: "captured" | "refunded" | "voided";
	amountMinor: number;
	currency: PaymentCurrency;
	reference?: string;
	/** The idempotency key the provider recorded; when present it decides which request this is. */
	requestKey?: string;
	/** Only a `confirmed` key (the default) completes a pending command. */
	requestKeyAttribution?: "confirmed" | "observed";
	/** Refunds only (default `succeeded`); a `failed` refund reports 0 or the full requested amount. */
	state?: PaymentRefundState;
	createdAt?: string;
	/** Snapshot refunds whose copies disagree: report `pending` at the largest claim, snapshot a `"gap"`. */
	disputed?: true;
}

export interface PaymentAttempt {
	id: string;
	status: "initiated" | "paid" | "authorized" | "failed" | "voided" | "refunded" | (string & {});
	failureReason?: string;
}

export interface PaymentMethodDetails {
	method: PaymentMethod | (string & {});
	brand?: string;
	last4?: string;
}

export interface PaymentOrderState {
	providerOrderId: string;
	orderReferenceId?: string;
	status: CanonicalStatus;
	totalAmount: PaymentMoney;
	/** Includes any capture later reversed by a void. */
	capturedAmountMinor: number;
	refundedAmountMinor: number;
	canceledAmountMinor?: number;
	/** Money reversed by a void; net is captured minus voided. */
	voidedAmountMinor?: number;
	operations?: PaymentMoneyOperation[];
	providerPaymentId?: string;
	paymentMethod?: PaymentMethodDetails;
	failureReason?: string;
	/** Oldest first; a failed attempt does not close a still-payable checkout. */
	attempts?: PaymentAttempt[];
	refundable?: boolean;
	/** False when the payment's method refuses partial refunds (e.g. Tap error 504 methods). */
	partialRefundable?: boolean;
	closed?: boolean;
	requestKey?: string;
	checkoutUrl?: AbsoluteUrl;
	expiresAt?: string;
	/** Why this snapshot may be missing money; absent means it omits none. */
	incomplete?: string;
	/** Treated as `"gap"` when unset. */
	incompleteKind?: PaymentIncompleteKind;
	incompleteKinds?: readonly PaymentIncompleteKind[];
	corroboratedCaptures?: readonly string[];
	/** Diagnostics only; never persisted. */
	raw: unknown;
}

export type PaymentIncompleteKind = "scope" | "limit" | "gap";

export interface PaymentOrderTotals {
	capturedAmountMinor: number;
	refundedAmountMinor: number;
	voidedAmountMinor: number;
}

export interface PaymentRefundDetail extends PaymentMoneyOperation {
	order?: PaymentObservedOrder | undefined;
}

export type PaymentRefundLookup =
	| { status: "found"; operation: PaymentMoneyOperation; order?: PaymentOrderState }
	| { status: "absent"; order?: PaymentOrderState }
	| { status: "inconclusive"; reason: string; order?: PaymentOrderState };

export interface PaymentCheckoutLookupFilter {
	idempotencyKey?: string;
	firstRequestedAt?: string;
}

export interface PaymentRefundLookupRequest {
	idempotencyKey: string;
	merchantRefundId?: string;
	amountMinor: number;
	currency: PaymentCurrency;
}

export interface PaymentPersistedOrder {
	id: string;
	userId: string | null;
	provider: string;
	orderReferenceId: string;
	providerOrderId: string | null;
	providerCheckoutId: string | null;
	providerPaymentId: string | null;
	status: CanonicalStatus | (string & {});
	amountMinor: number;
	currency: PaymentCurrency | (string & {});
	paymentMethod: string | null;
	paymentBrand: string | null;
	paymentLast4: string | null;
	failureReason: string | null;
	expiresAt: Date | null;
	capturedAmountMinor: number;
	refundedAmountMinor: number;
	/** Reserved by open refunds, not counted in `refundedAmountMinor`. */
	pendingRefundAmountMinor: number;
	voidedAmountMinor: number;
	canceledAmountMinor: number;
	refundable: boolean | null;
	partialRefundable: boolean | null;
	authorisedAt: Date | null;
	capturedAt: Date | null;
	canceledAt: Date | null;
	metadata: string | null;
	createdAt: Date;
	updatedAt: Date;
}

/** A refund, void or cancel the engine has not settled; resolve it by `id`. */
export interface PaymentOrderCommand {
	id: string;
	operation: "refund" | "void" | "cancel";
	reference: string;
	state: "pending" | "awaiting_reconciliation";
	amountMinor?: number;
	currency?: PaymentCurrency | (string & {});
	reservedAt: Date | null;
	inFlight: boolean;
}

export interface PaymentOrderOpenRefund {
	refundId: string;
	state: "pending" | "unknown" | "succeeded";
	requestedMinor: number;
	/** The settled floor the order books for it; it never goes down. */
	settledMinor: number;
	reservedMinor: number;
	/** Opaque token `resolveRefund` must send back verbatim. */
	generation?: string;
	disputed?: {
		claimedMinor: number;
		generation: string;
		settledBeforeMinor: number;
		decidable: { fromMinor: number; toMinor: number };
	};
	coveredMinor?: number;
	uncoveredMinor?: number;
	omittedAt?: Date;
	omittedClaimMinor?: number;
}

export interface PaymentOrderRefundDecision {
	id: string;
	actor: string;
	decidedAt: Date;
	refundId: string;
	settledMinor: number;
	requestedMinor: number;
	basis: "partial" | "dispute" | "omitted";
	disputeGeneration?: string;
	omissionGeneration?: string;
	previousSettledMinor?: number;
}

/** A rejected provider read whose money did not add up; refunds and voids are refused while it stands. */
export interface PaymentOrderDiscrepancy {
	reason: string;
	observedAt: Date;
	generation: string;
	refundIds: string[];
	voidIds: string[];
	refundEvidence?: Record<string, PaymentOrderRetainedRefund>;
	voidEvidence?: Record<string, number>;
	unexplained?: PaymentOrderUnexplainedMoney;
	unshown?: PaymentOrderUnshownRefunds;
	captures?: Record<string, PaymentOrderDisputedCapture>;
}

export interface PaymentOrderDisputedCapture {
	provenMinor: number;
	claimedMinor: number;
	bookedMinor: number;
	generation: string;
	observedMinor?: number[];
	refundFloorMinor: number;
	ceilingMinor: number;
	decidable: { fromMinor: number; toMinor: number } | null;
	shortfallMinor?: number;
	releasableMinor?: number;
	awaitingProviderMinor?: number;
	rejectable?: { fromMinor: number; toMinor: number };
}

export interface PaymentOrderCaptureDecision {
	id: string;
	actor: string;
	decidedAt: Date;
	captureId: string;
	capturedMinor: number;
	provenMinor: number;
	claimedMinor: number;
	generation: string;
	previousBookedMinor: number;
	correction?: true;
	rejectedEvidence?: true;
	rejectedMinor?: number[];
	amends?: string;
	reason?: string;
	refundFloorMinor?: number;
	ceilingMinor?: number;
}

export interface PaymentOrderUnshownRefunds {
	refundIds: string[];
	shortfallMinor: number;
	raisedAt: Date;
}

export interface PaymentOrderUnexplainedMoney {
	refunds?: PaymentOrderUnexplainedPart;
	voids?: PaymentOrderUnexplainedPart;
}

export interface PaymentOrderUnexplainedPart {
	requiredMinor: number;
	unexplainedMinor: number;
	exceedsCeiling?: true;
	raisedAt: Date;
}

export interface PaymentOrderRetainedMoney {
	state: "succeeded" | "pending" | "unknown";
	amountMinor: number;
	requestedMinor?: number;
}

export interface PaymentOrderRetainedRefund {
	detail?: PaymentOrderRetainedMoney;
	list?: PaymentOrderRetainedMoney;
	finalSettledMinor?: number;
}

export interface PaymentOrderDiscrepancyResolution {
	id: string;
	generation: string;
	blockReason: string;
	reason: string;
	actor: string;
	resolvedAt: Date;
	covered: boolean;
	refunds: Array<{
		refundId: string;
		retained: Pick<PaymentOrderRetainedRefund, "detail" | "list">;
		read: { state: PaymentRefundState; amountMinor: number };
	}>;
	voids: Array<{ voidId: string; retainedMinor: number; readMinor: number }>;
	capped: Array<{
		refundId: string;
		retained: Pick<PaymentOrderRetainedRefund, "detail" | "list">;
		read: { state: PaymentRefundState; amountMinor: number };
		capacityMinor: number;
	}>;
	unexplained: {
		refunds?: { requiredMinor: number; countedMinor: number };
		voids?: { requiredMinor: number; countedMinor: number };
	};
	partialRead?: string;
	unshown?: { refundIds: string[]; shortfallMinor: number };
	captures?: Record<string, { provenMinor: number; claimedMinor: number }>;
}

export interface PaymentOrderRefundVerification {
	id: string;
	actor: string;
	verifiedAt: Date;
	reason?: string;
	refunds: Array<{
		refundId: string;
		outcome: "booked" | "inconclusive" | "unreadable" | "foreign";
		state?: PaymentRefundState;
		amountMinor?: number;
	}>;
}

export interface PaymentAdminOrder extends PaymentPersistedOrder {
	commands: PaymentOrderCommand[];
	openRefunds: PaymentOrderOpenRefund[];
	discrepancy: PaymentOrderDiscrepancy | null;
	discrepancyResolutions: PaymentOrderDiscrepancyResolution[];
	refundVerifications: PaymentOrderRefundVerification[];
	refundDecisions: PaymentOrderRefundDecision[];
	captureDecisions: PaymentOrderCaptureDecision[];
	refundOwnership: PaymentOrderRefundOwnership[];
}

export interface PaymentOrderRefundOwnership {
	id: string;
	actor: string;
	decidedAt: Date;
	refundIds: string[];
	commandId: string | null;
	overruledKeys: string[];
	reason?: string;
}

/** A provider snapshot without its raw payload, URL or request key. */
export type PaymentAdminRemoteOrder = Omit<PaymentOrderState, "raw" | "checkoutUrl" | "requestKey">;

export type PaymentRemoteOrder = Omit<PaymentAdminRemoteOrder, "incomplete">;

export interface PaymentPersistedOrderWithRemote extends PaymentPersistedOrder {
	remote?: PaymentRemoteOrder;
}

export interface PaymentAdminOrderWithRemote extends PaymentAdminOrder {
	remote?: PaymentAdminRemoteOrder;
}

export type PaymentWebhookEvent =
	| {
			kind: "authorized";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			raw: unknown;
	  }
	| {
			kind: "declined";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			reason?: string;
			raw: unknown;
	  }
	| {
			kind: "captured";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			captureId: string;
			amountMinor: number;
			currency: PaymentCurrency;
			raw: unknown;
	  }
	| {
			kind: "refunded";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			refundId: string;
			amountMinor: number;
			currency: PaymentCurrency;
			state: PaymentRefundState;
			raw: unknown;
	  }
	| {
			kind: "canceled";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			raw: unknown;
	  }
	| {
			kind: "voided";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			voidId: string;
			/** Adapter: the reported void amount; `onVoided`: the signed change in the booked total. */
			amountMinor?: number;
			raw: unknown;
	  }
	| {
			kind: "expired";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			raw: unknown;
	  }
	| {
			/** A state change with no money event; the plugin re-fetches. */
			kind: "updated";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			status?: CanonicalStatus;
			raw: unknown;
	  }
	| {
			kind: "unknown";
			provider: string;
			orderId?: string;
			eventType: string;
			raw: unknown;
	  };

export type PaymentWebhookEventKind = PaymentWebhookEvent["kind"];

export type PaymentVerifyWebhookResult =
	| {
			ok: true;
			/** Stored, so it carries no credentials, handshake codes or page tokens. */
			payload: Record<string, unknown>;
			/** For inbox dedupe only, never a ledger key. */
			deliveryId: string;
			eventType?: string;
			/** Secret handshake data, kept out of `payload`; never persisted or logged. */
			handshake?: Record<string, unknown>;
	  }
	| {
			ok: false;
			reason: string;
	  };
