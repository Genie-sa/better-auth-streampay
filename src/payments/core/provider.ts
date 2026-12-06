import type { PaymentCurrency } from "./money";
import type {
	OptionalProviderResult,
	PaymentCancelCheckoutResult,
	PaymentCaptureArgs,
	PaymentCaptureResult,
	PaymentCheckoutInput,
	PaymentCheckoutLookupFilter,
	PaymentCheckoutResult,
	PaymentMethod,
	PaymentMoneyOperation,
	PaymentOrderState,
	PaymentRefundArgs,
	PaymentRefundDetail,
	PaymentRefundLookup,
	PaymentRefundLookupRequest,
	PaymentRefundResult,
	PaymentRefundState,
	PaymentVerifyWebhookResult,
	PaymentVoidArgs,
	PaymentVoidResult,
	PaymentWebhookEvent,
} from "./types";
import type { AbsoluteUrl } from "./url";

export interface ProviderLogger {
	info: (msg: string) => void;
	warn: (msg: string) => void;
	error: (msg: string) => void;
	debug?: (msg: string) => void;
}

export interface ProviderContext {
	logger: ProviderLogger;
	/** Recorded refunds by native ID: a hint for ordering or skipping reads, never evidence. */
	knownRefunds?: ReadonlyMap<string, ProviderKnownRefund> | undefined;
	disputedCaptures?: ReadonlySet<string> | undefined;
}

export interface PaymentWebhookTarget {
	providerOrderId: string;
	/** The delivery's refund as `fetchRefund` would return it, when routing read it. */
	refund?: PaymentMoneyOperation;
}

export interface ProviderKnownRefund {
	state: PaymentRefundState;
	amountMinor: number;
}

export type ProviderFetch = typeof globalThis.fetch;

export interface WebhookRequest {
	url: string;
	headers: Headers;
	rawBody: string;
}

export interface ProviderCapabilities {
	partialRefund: boolean;
	/** Moyasar allows exactly one refund per payment. */
	multipleRefunds: boolean;
	manualCapture: boolean;
	partialCapture: boolean;
	void: boolean;
	cancelPendingCheckout: boolean;
	/** When false, an `allowedMethods` restriction is rejected. */
	enforcesAllowedMethods: boolean;
	refundNotificationUrl: boolean;
	operationReferences?: boolean;
	/** Refunds carry the `idempotencyKey`, and refund reads report it as `requestKey` (Tap: true). */
	refundsCarryRequestKey?: boolean;
	/** Window in which a same-key `createCheckout` returns the original checkout (Tap: 24 hours). */
	replayableCreateWindowMs?: number;
	replayableRefundWindowMs?: number;
}

export interface ProviderDisplay {
	displayName: string;
	logoUrl?: AbsoluteUrl;
	tagline?: string;
}

export interface WebhookHandshakeResult {
	/** The delivery was a handshake and must not be processed as a payment event. */
	handled: boolean;
	/** Note for logs, never the secret itself. */
	detail?: string;
}

export interface PaymentProvider<Id extends string = string> {
	readonly id: Id;
	readonly display: ProviderDisplay;
	readonly capabilities: ProviderCapabilities;
	readonly supportedCurrencies: readonly PaymentCurrency[];
	readonly supportedMethods: readonly PaymentMethod[];
	readonly minimumAmountMinor?: Partial<Record<PaymentCurrency, number>>;

	createCheckout(input: PaymentCheckoutInput, ctx: ProviderContext): Promise<PaymentCheckoutResult>;
	/** Mark the snapshot `incomplete` whenever it may omit money. */
	fetchOrder(providerOrderId: string, ctx: ProviderContext): Promise<PaymentOrderState>;
	/** Report `failed` only with 0 or the full requested amount. */
	refund(
		providerOrderId: string,
		args: PaymentRefundArgs,
		ctx: ProviderContext,
	): Promise<PaymentRefundResult>;
	voidPayment?(
		providerOrderId: string,
		args: PaymentVoidArgs,
		ctx: ProviderContext,
	): Promise<OptionalProviderResult<PaymentVoidResult>>;
	cancelCheckout?(
		providerOrderId: string,
		ctx: ProviderContext,
	): Promise<OptionalProviderResult<PaymentCancelCheckoutResult>>;
	/** Answer `failed` only on affirmative evidence; throw `identityRefusal` for another order's refund. */
	fetchRefund?(
		providerOrderId: string,
		refundId: string,
		ctx: ProviderContext,
	): Promise<PaymentRefundDetail>;
	/** Whether money can ever land under this refund ID (false for Moyasar's refund-attempt IDs). */
	refundIdCarriesMoney?(refundId: string): boolean;
	/** Recovery after an uncertain create: checkouts carrying this order reference. */
	findCheckoutsByReference?(
		orderReferenceId: string,
		ctx: ProviderContext,
		filter?: PaymentCheckoutLookupFilter,
	): Promise<PaymentOrderState[]>;
	/** `absent` means a complete search found none now, not that the request failed. */
	findRefund?(
		providerOrderId: string,
		request: PaymentRefundLookupRequest,
		ctx: ProviderContext,
	): Promise<PaymentRefundLookup>;
	capture?(
		providerOrderId: string,
		args: PaymentCaptureArgs,
		ctx: ProviderContext,
	): Promise<PaymentCaptureResult>;

	verifyWebhook(req: WebhookRequest, ctx: ProviderContext): Promise<PaymentVerifyWebhookResult>;
	/** Answers protocol messages after verification, such as Moyasar's `webhook_verification` event. */
	handleWebhookHandshake?(
		payload: Record<string, unknown>,
		ctx: ProviderContext,
		handshake?: Record<string, unknown>,
	): Promise<WebhookHandshakeResult>;
	/** Minimal projection of a verified payload, also applied to stored ones. Must be idempotent. */
	projectWebhookPayload?(payload: Record<string, unknown>): Record<string, unknown>;
	/** A failed attempt on a payable checkout maps to `updated`. */
	toCanonicalEvents(payload: Record<string, unknown>): PaymentWebhookEvent[];
	/** Finds a delivery's order by an authoritative read (Tap does not sign a refund's `charge_id`). */
	resolveWebhookTarget?(
		payload: Record<string, unknown>,
		ctx: ProviderContext,
	): Promise<PaymentWebhookTarget | null>;
}

export type ProviderIds<P extends Record<string, PaymentProvider>> = keyof P & string;
