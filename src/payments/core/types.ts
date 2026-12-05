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

/** Payment methods a hosted checkout may offer. Providers ignore methods they do not support. */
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

/** The payer. Tap needs a first name plus an email or phone. */
export interface PaymentCustomer {
	firstName?: string;
	lastName?: string;
	email?: string;
	/** E.164, e.g. `+966500000000`. */
	phone?: string;
}

export interface PaymentOrderItem {
	name: string;
	quantity: number;
	unitPrice: PaymentMoney;
	sku?: string;
	description?: string;
}

/** Provider destinations. The plugin re-fetches on return: neither Moyasar nor Tap signs its redirects. */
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
	/** Trusted, server-resolved data the selected adapter interprets and validates. */
	providerData?: unknown;
	urls: PaymentProviderUrls;
}

export interface PaymentCheckoutResult {
	/** The provider object the order follows: a Moyasar invoice ID or a Tap charge ID. */
	providerOrderId: string;
	providerCheckoutId: string;
	/** The hosted payment page, present only while the checkout can be paid. Never a plugin route. */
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

/** An order an adapter read during an operation, under the `fetchOrder` contract. `raw` must hold no PII. */
export type PaymentObservedOrder = PaymentOrderState;

export interface PaymentRefundArgs {
	totalAmount: PaymentMoney;
	/** Under 250 characters. Tap requires one; its adapter defaults to `requested_by_customer`. */
	reason?: string;
	merchantRefundId?: string;
	idempotencyKey: string;
	/** Per-request notification URL, for providers that only notify per request (Tap). */
	notificationUrl?: AbsoluteUrl;
}

/** Lifecycle of one native refund. `pending` and `unknown` money stays reserved until settled. */
export type PaymentRefundState = "pending" | "succeeded" | "failed" | "unknown";

export interface PaymentRefundResult {
	/**
	 * Native ID of the operation this request produced. Moyasar derives `<paymentId>:refund`, or
	 * `<paymentId>:refund-attempt:<requestKey>` for a failed or unknown request.
	 */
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
	/** Native ID of the money movement and the ledger key. Never reuse it for another operation. */
	id: string;
	kind: "captured" | "refunded" | "voided";
	amountMinor: number;
	currency: PaymentCurrency;
	reference?: string;
	/** The idempotency key the provider recorded. When present it decides which request this is. */
	requestKey?: string;
	/** Only a `confirmed` key (the default) completes a pending command. */
	requestKeyAttribution?: "confirmed" | "observed";
	/** Refunds only, default `succeeded`. A `failed` refund reports 0 or the full requested amount. */
	state?: PaymentRefundState;
	/** When the provider recorded it (ISO 8601). Informational: the engine decides nothing on it. */
	createdAt?: string;
	/**
	 * Refunds in an order snapshot only: copies showed opposite final states. Report it `pending` at
	 * the largest claimed success and mark the snapshot a `"gap"`.
	 */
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
	/** Money captured, including any capture later reversed by a void. */
	capturedAmountMinor: number;
	refundedAmountMinor: number;
	canceledAmountMinor?: number;
	/** Money reversed by a void. Net is captured minus voided. */
	voidedAmountMinor?: number;
	operations?: PaymentMoneyOperation[];
	/** The provider payment the money moved on: Moyasar's settled payment, or the Tap charge itself. */
	providerPaymentId?: string;
	paymentMethod?: PaymentMethodDetails;
	failureReason?: string;
	/** Attempts, oldest first. A failed attempt does not close a still-payable checkout. */
	attempts?: PaymentAttempt[];
	/** False when the payment's method cannot be refunded at all (e.g. a SADAD bill). */
	refundable?: boolean;
	/** False when the payment's method refuses partial refunds (e.g. Tap error 504 methods). */
	partialRefundable?: boolean;
	closed?: boolean;
	requestKey?: string;
	checkoutUrl?: AbsoluteUrl;
	expiresAt?: string;
	/**
	 * Why this snapshot may be missing money; absent means complete. A complete snapshot omits no
	 * money, and its states may lag toward pending but never run ahead.
	 */
	incomplete?: string;
	/** What kind of incompleteness `incomplete` describes. Treated as `"gap"` when unset. */
	incompleteKind?: PaymentIncompleteKind;
	incompleteKinds?: readonly PaymentIncompleteKind[];
	corroboratedCaptures?: readonly string[];
	/** Diagnostics only. Never persisted. */
	raw: unknown;
}

export type PaymentIncompleteKind = "scope" | "limit" | "gap";

/** An order's booked money in minor units, as callbacks report it after the write that owed it. */
export interface PaymentOrderTotals {
	capturedAmountMinor: number;
	refundedAmountMinor: number;
	voidedAmountMinor: number;
}

/** A refund's own read, with the order when the adapter read the whole order to answer. */
export interface PaymentRefundDetail extends PaymentMoneyOperation {
	order?: PaymentObservedOrder | undefined;
}

/** Outcome of looking up one refund request, with the order the search read. */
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

/** An order as the plugin's endpoints return it. Dates are `Date` objects. */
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
	/** Refund money reserved by open refunds, not counted in `refundedAmountMinor`. */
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

/** A refund, void or cancel the engine has not settled. Resolve it by `id`, not by its reference. */
export interface PaymentOrderCommand {
	id: string;
	operation: "refund" | "void" | "cancel";
	/** The refund's `merchantRefundId`, or the provider order for a void or cancel. */
	reference: string;
	/** `pending`: outcome unknown. `awaiting_reconciliation`: completed, money not proven yet. */
	state: "pending" | "awaiting_reconciliation";
	amountMinor?: number;
	currency?: PaymentCurrency | (string & {});
	reservedAt: Date | null;
	/** A dispatch may still be running. A resolution is refused until it clears. */
	inFlight: boolean;
}

/** A provider refund whose money the order still reserves, or one that needs an operator decision. */
export interface PaymentOrderOpenRefund {
	refundId: string;
	state: "pending" | "unknown" | "succeeded";
	requestedMinor: number;
	/** What the order books settled for it: the floor, which never goes down. */
	settledMinor: number;
	reservedMinor: number;
	/** Opaque token `resolveRefund` must send back verbatim. It changes with the claim or floor. */
	generation?: string;
	/** The provider's evidence contradicted itself. The money is frozen until an operator decides. */
	disputed?: {
		claimedMinor: number;
		generation: string;
		settledBeforeMinor: number;
		decidable: { fromMinor: number; toMinor: number };
	};
	coveredMinor?: number;
	uncoveredMinor?: number;
	/** When a complete provider pass no longer showed this open refund. Releases nothing on its own. */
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

/** A rejected provider read whose money did not add up. Refunds and voids are refused while it stands. */
export interface PaymentOrderDiscrepancy {
	reason: string;
	/** When the block was last raised. Informational: no clock decides when it clears. */
	observedAt: Date;
	/** Changes on every raise. A reconciliation clears the block only if this generation still stands. */
	generation: string;
	/** Refunds the rejected observations need explained. A clearing reconciliation reads each again. */
	refundIds: string[];
	voidIds: string[];
	/** Money the rejected observations saw for each required refund, by source. */
	refundEvidence?: Record<string, PaymentOrderRetainedRefund>;
	voidEvidence?: Record<string, number>;
	/** Money reads reported beyond the operations they listed. Only an operator lift clears it. */
	unexplained?: PaymentOrderUnexplainedMoney;
	/** Settled refunds the order books that a complete read no longer shows. */
	unshown?: PaymentOrderUnshownRefunds;
	/** Payments whose copies disagreed on the gross capture, by native capture ID. */
	captures?: Record<string, PaymentOrderDisputedCapture>;
}

export interface PaymentOrderDisputedCapture {
	/** The gross capture every copy supported: what refundable money counts. */
	provenMinor: number;
	claimedMinor: number;
	/** What the order books for the payment: the proven amount, or more if booked before the dispute. */
	bookedMinor: number;
	/** `admin.resolveCapture` must name it. It changes when observed values or the booking change. */
	generation: string;
	observedMinor?: number[];
	/** The gross capture booked refunds and refund reservations still need. No decision may book less. */
	refundFloorMinor: number;
	/** The most this payment can book beside the order's other captures. */
	ceilingMinor: number;
	/** Amounts `admin.resolveCapture` accepts, or `null` when no supported amount can be booked. */
	decidable: { fromMinor: number; toMinor: number } | null;
	/** With `decidable: null`: how much must be released before any decision fits. */
	shortfallMinor?: number;
	releasableMinor?: number;
	awaitingProviderMinor?: number;
	/** When no capture can be booked: the one amount `resolveCapture` accepts as a rejection. */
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
	/** The decision rejected provider evidence the order could not fit. */
	rejectedEvidence?: true;
	rejectedMinor?: number[];
	/** An `admin.amendCapture` amendment: the decision ID it superseded. */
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
	/** What the order must account for in this kind of money. It only rises. */
	requiredMinor: number;
	unexplainedMinor: number;
	/** The requirement exceeds what the order can ever hold. Only an operator lift answers it. */
	exceedsCeiling?: true;
	raisedAt: Date;
}

export interface PaymentOrderRetainedMoney {
	state: "succeeded" | "pending" | "unknown";
	amountMinor: number;
	requestedMinor?: number;
}

export interface PaymentOrderRetainedRefund {
	/** From the provider's own record of the refund. */
	detail?: PaymentOrderRetainedMoney;
	/** From an order snapshot entry, a refund list or a lookup. */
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
	/** True when the fresh read covered everything the block required, with nothing waived. */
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
	/** Disputed captures the block still held. A lift never decides a capture. */
	captures?: Record<string, { provenMinor: number; claimedMinor: number }>;
}

export interface PaymentOrderRefundVerification {
	id: string;
	actor: string;
	verifiedAt: Date;
	reason?: string;
	refunds: Array<{
		refundId: string;
		/** `inconclusive`: no money, no failure. `foreign`: another refund, order, currency or account. */
		outcome: "booked" | "inconclusive" | "unreadable" | "foreign";
		state?: PaymentRefundState;
		amountMinor?: number;
	}>;
}

/** An order as admin endpoints return it, with what an operator may have to resolve. */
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

/** An operator's audited decision on which refund command, if any, owns native refunds. */
export interface PaymentOrderRefundOwnership {
	id: string;
	actor: string;
	decidedAt: Date;
	refundIds: string[];
	commandId: string | null;
	overruledKeys: string[];
	reason?: string;
}

/** A provider snapshot as admin endpoints return it: no raw payload, URL or request key. */
export type PaymentAdminRemoteOrder = Omit<PaymentOrderState, "raw" | "checkoutUrl" | "requestKey">;

/** A provider snapshot as buyer endpoints return it, without the `incomplete` reason. */
export type PaymentRemoteOrder = Omit<PaymentAdminRemoteOrder, "incomplete">;

export interface PaymentPersistedOrderWithRemote extends PaymentPersistedOrder {
	remote?: PaymentRemoteOrder;
}

export interface PaymentAdminOrderWithRemote extends PaymentAdminOrder {
	remote?: PaymentAdminRemoteOrder;
}

export type PaymentWebhookEvent =
	| {
			/** The payment was authorized (the canonical status stays `authorised`). */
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
			/** Adapter: the reported void amount. `onVoided`: the signed change in the booked total. */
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
			/** A state change the adapter cannot express as a money event. The plugin re-fetches. */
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
			/** The verified payload without credentials, handshake codes or page tokens: it is stored. */
			payload: Record<string, unknown>;
			/** Identity of this delivery, for inbox dedupe only. Never a ledger key. */
			deliveryId: string;
			eventType?: string;
			/** Secret protocol data a handshake needs, kept out of `payload`. Never persisted or logged. */
			handshake?: Record<string, unknown>;
	  }
	| {
			ok: false;
			reason: string;
	  };
