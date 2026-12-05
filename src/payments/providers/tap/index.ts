import { createTapProvider, type TapOptions, type TapProvider } from "./provider";

/**
 * Tap Payments provider. Checkout is a charge on Tap's hosted page (`source.id` `src_all`, or one
 * method's source); `providerOrderId` is the `chg_…` ID; capture is automatic. Refunds are
 * `POST /v2/refunds` with a per-request `post.url`. Webhooks are verified by `hashstring`.
 */
export function tap(options: TapOptions): TapProvider {
	return createTapProvider(options);
}

export type {
	FromTapChargeOptions,
	TapChargeRequestOptions,
	TapChargeStatus,
	TapCurrency,
	TapSourceMethod,
} from "./adapter";
export {
	fromTapCharge,
	fromTapRefund,
	isTapChargeStatus,
	minorToTapAmount,
	splitE164Phone,
	TAP_BENEFITPAY_SOURCE_ID,
	TAP_CHARGE_STATUSES,
	TAP_CURRENCIES,
	TAP_DEFAULT_SOURCE_ID,
	TAP_EXPIRY_METADATA_KEY,
	TAP_FAWRY_SOURCE_ID,
	TAP_METHOD_CURRENCIES,
	TAP_METHOD_SOURCES,
	TAP_PROVIDER_ID,
	TAP_REFUND_STATES,
	TAP_RESERVED_METADATA_PREFIX,
	TAP_SOURCE_CURRENCIES,
	TAP_SUPPORTED_METHODS,
	TAP_UNSUPPORTED_DEFAULT_SOURCES,
	tapAmountToMinor,
	tapChargeStatusToCanonical,
	tapMethodOfSource,
	tapPaymentMethodDetails,
	tapRefundState,
	tapSourceForMethods,
	toTapCanonicalEvents,
	toTapChargeRequest,
	toTapCustomer,
	truncateUtf16,
} from "./adapter";
export type { TapClientConfig, TapLanguage, TapRequestOptions } from "./client";
export {
	assertTapResourceId,
	isLoopbackUrl,
	TAP_DEFAULT_BASE_URL,
	TAP_DUPLICATE_REQUEST_CODE,
	TAP_INTERNAL_ERROR_CODE,
	TAP_NO_AUTHORIZES_CODE,
	TAP_NO_CHARGES_CODE,
	TAP_NO_REFUNDS_CODE,
	TAP_RATE_LIMIT_CODE,
	TapClient,
} from "./client";
export type { TapOptions, TapProvider } from "./provider";
export {
	TAP_CAPABILITIES,
	TAP_DEFAULT_REFUND_REASON,
	TAP_MAX_MERCHANT_REFUND_ID_LENGTH,
	TAP_MINIMUM_AMOUNT_MINOR,
	TAP_REPLAY_WINDOW_MS,
} from "./provider";
export { tapChargeRequestDecimals, tapRefundRequestDecimals } from "./schemas";
export type {
	TapAmount,
	TapAuthorize,
	TapAuthorizeList,
	TapCaptureChargeRequest,
	TapCard,
	TapCharge,
	TapChargeList,
	TapCheckoutData,
	TapCode,
	TapCreateAuthorizeRequest,
	TapCreateChargeRequest,
	TapCreateRefundRequest,
	TapCustomerRequest,
	TapEmbeddedRefund,
	TapListEnvelope,
	TapListRequest,
	TapPhone,
	TapReference,
	TapRefund,
	TapRefundList,
	TapResponseCode,
	TapSource,
	TapTimestamp,
	TapTransaction,
	TapUrl,
} from "./types";
export type { TapHashStringVerification } from "./webhook";
export {
	computeTapHashString,
	formatTapDecimal,
	sanitizeTapPayload,
	TAP_HASHSTRING_HEADER,
	tapCurrencyDecimals,
	tapHashStringMessage,
	tapKeyLiveMode,
	tapObjectFromId,
	tapWebhookDeliveryId,
	verifyTapHashString,
	verifyTapWebhook,
} from "./webhook";
