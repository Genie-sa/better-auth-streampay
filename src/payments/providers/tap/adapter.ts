import { z } from "zod";
import type { ObservedMoneyOperation, UnexplainedMoneyReport } from "../../core/errors";
import { isOneOf } from "../../core/guards";
import { type IncompleteNote, incompleteFields } from "../../core/incomplete";
import {
	CURRENCY_MINOR_UNIT_EXPONENT,
	formatAmount,
	isPaymentCurrency,
	PAYMENT_CURRENCIES,
	type PaymentCurrency,
	parseAmount,
} from "../../core/money";
import { type CanonicalStatus, statusFromBalances } from "../../core/status";
import type {
	PaymentAttempt,
	PaymentCheckoutInput,
	PaymentCustomer,
	PaymentMethod,
	PaymentMethodDetails,
	PaymentMoney,
	PaymentMoneyOperation,
	PaymentOrderState,
	PaymentRefundState,
	PaymentWebhookEvent,
} from "../../core/types";
import { type AbsoluteUrl, isAbsoluteUrl } from "../../core/url";
import {
	amountParseCause,
	amountParseReason,
	requestCurrencyLabel,
	safeProviderCode,
	scrubDiagnosticDeep,
	scrubDiagnosticText,
	validationCause,
} from "../http";
import { isLoopbackUrl } from "./client";
import { tapChargeSchema, tapMetadataSchema, tapRefundSchema } from "./schemas";
import type {
	TapCharge,
	TapCheckoutData,
	TapCreateChargeRequest,
	TapCustomerRequest,
	TapEmbeddedRefund,
	TapPhone,
	TapRefund,
	TapTimestamp,
} from "./types";
import {
	errors,
	isForeignTapMerchant,
	isTapForeignMarked,
	isTapNativeId,
	TAP_PROVIDER_ID,
	TAP_RESERVED_METADATA_PREFIX,
	tapObjectFromId,
	tapPlainDecimal,
	tapSignedObject,
	tapWebhookProjection,
} from "./webhook";

export { TAP_PROVIDER_ID, TAP_RESERVED_METADATA_PREFIX };

/** Every core currency is accepted by Tap (sandbox-verified); the merchant account decides. */
export const TAP_CURRENCIES = PAYMENT_CURRENCIES;
export type TapCurrency = (typeof TAP_CURRENCIES)[number];

/** Tap's documented minimum charge, 0.100 in the charge currency, in minor units. */
export const TAP_MINIMUM_AMOUNT_MINOR = {
	SAR: 10,
	AED: 10,
	QAR: 10,
	USD: 10,
	EGP: 10,
	EUR: 10,
	GBP: 10,
	KWD: 100,
	BHD: 100,
	OMR: 100,
	JOD: 100,
} as const satisfies Record<TapCurrency, number>;

export const TAP_DEFAULT_SOURCE_ID = "src_all";

/** Hosted-page sources that show exactly one method (sandbox-verified). */
export const TAP_METHOD_SOURCES = {
	card: "src_card",
	mada: "src_sa.mada",
	applepay: "src_apple_pay",
	googlepay: "src_google_pay",
	samsungpay: "src_samsung_pay",
	knet: "src_kw.knet",
	benefit: "src_bh.benefit",
	qpay: "src_qa.qpay",
	omannet: "src_omannet",
} as const satisfies Partial<Record<PaymentMethod, string>>;
export type TapSourceMethod = keyof typeof TAP_METHOD_SOURCES;
export const TAP_SUPPORTED_METHODS = Object.keys(TAP_METHOD_SOURCES) as TapSourceMethod[];

/** Currencies each method settles in; Tap declines others, so they are refused locally. */
export const TAP_METHOD_CURRENCIES = {
	mada: ["SAR"],
	knet: ["KWD"],
	benefit: ["BHD"],
	qpay: ["QAR"],
	omannet: ["OMR"],
	applepay: ["AED", "SAR", "KWD", "QAR", "BHD", "OMR", "USD"],
} as const satisfies Partial<Record<TapSourceMethod, readonly PaymentCurrency[]>>;

/** Fawry (Egypt, cash at a store), usable only as `defaultSourceId`. */
export const TAP_FAWRY_SOURCE_ID = "src_eg.fawry";

/** BenefitPay (Bahrain's wallet), not the BENEFIT card switch: usable only as `defaultSourceId`. */
export const TAP_BENEFITPAY_SOURCE_ID = "src_benefitpay";

/** Sources no hosted checkout can use: STC Pay needs a source phone (1263) or fails (1125). */
export const TAP_UNSUPPORTED_DEFAULT_SOURCES: Readonly<Record<string, string>> = {
	"src_sa.stcpay":
		"STC Pay needs the payer's phone on the source (Tap 1263), which a hosted checkout cannot send",
	src_stcpay: "Tap refuses this source (1125)",
};

/** Currencies of the `defaultSourceId`-only sources: Fawry in EGP, BenefitPay in BHD. */
export const TAP_SOURCE_CURRENCIES = {
	[TAP_FAWRY_SOURCE_ID]: ["EGP"],
	[TAP_BENEFITPAY_SOURCE_ID]: ["BHD"],
} as const satisfies Record<string, readonly PaymentCurrency[]>;

export function tapSourceCurrencies(source: string): readonly PaymentCurrency[] | undefined {
	const method = tapMethodOfSource(source);
	if (method !== undefined && Object.hasOwn(TAP_METHOD_CURRENCIES, method)) {
		return TAP_METHOD_CURRENCIES[method as keyof typeof TAP_METHOD_CURRENCIES];
	}
	return Object.hasOwn(TAP_SOURCE_CURRENCIES, source)
		? TAP_SOURCE_CURRENCIES[source as keyof typeof TAP_SOURCE_CURRENCIES]
		: undefined;
}

/** Tap's charge statuses, plus the single-L `CANCELED`, `EXPIRED` and 3-D Secure `PENDING`. */
export const TAP_CHARGE_STATUSES = [
	"INITIATED",
	"PENDING",
	"IN_PROGRESS",
	"DEFERRED",
	"ABANDONED",
	"EXPIRED",
	"CANCELLED",
	"CANCELED",
	"FAILED",
	"DECLINED",
	"RESTRICTED",
	"CAPTURED",
	"AUTHORIZED",
	"VOID",
	"TIMEDOUT",
	"TIMED_OUT",
	"UNKNOWN",
] as const;
export type TapChargeStatus = (typeof TAP_CHARGE_STATUSES)[number];

/** Tap refund statuses, including Refund Logic V2 (`ACCEPTED`, `REJECTED`). */
export const TAP_REFUND_STATES = {
	REFUNDED: "succeeded",
	PENDING: "pending",
	IN_PROGRESS: "pending",
	ACCEPTED: "pending",
	DECLINED: "failed",
	FAILED: "failed",
	RESTRICTED: "failed",
	CANCELLED: "failed",
	CANCELED: "failed",
	REJECTED: "failed",
	TIMED_OUT: "unknown",
	TIMEDOUT: "unknown",
	UNKNOWN: "unknown",
} as const satisfies Record<string, PaymentRefundState>;

/** Refund response codes: the method refuses refunds (503) or partial refunds (504). */
export const TAP_REFUND_METHOD_REFUSAL_CODES: ReadonlySet<string> = new Set(["503", "504"]);

const TAP_HOSTED_EXPIRY_MINUTES = { min: 5, max: 60 } as const;
/** Tap's documented hosted-page lifetime when a charge request omits `transaction.expiry`. */
const TAP_DEFAULT_EXPIRY_MINUTES = 30;
/** Metadata key recording the requested page lifetime, read back when Tap omits the expiry. */
export const TAP_EXPIRY_METADATA_KEY = "gcc_expiry_minutes";
// Only `INITIATED` pages complete payment for every method. `PENDING` pages are actionable only on
// card charges (3-D Secure) and `IN_PROGRESS` only on Fawry; other `new` statuses get no page.
const PAYABLE_NATIVE_STATUS = "INITIATED";
const CARD_PENDING_STATUS = "PENDING";
const IN_PROGRESS_STATUS = "IN_PROGRESS";
const MAX_REFERENCE_LENGTH = 99;
const MAX_DESCRIPTION_LENGTH = 999;
const MAX_NAME_LENGTH = 149;

export function normalizeTapStatus(status: string): string {
	return status.trim().toUpperCase();
}

export function isTapChargeStatus(status: string): status is TapChargeStatus {
	return isOneOf(normalizeTapStatus(status), TAP_CHARGE_STATUSES);
}

/**
 * Canonical status of a charge or authorization; unknown statuses throw. `TIMEDOUT` and `UNKNOWN`
 * stay `new`: `declined` would make a later capture impossible and lose the money.
 */
export function tapChargeStatusToCanonical(status: string): CanonicalStatus {
	const normalized = normalizeTapStatus(status);
	if (!isOneOf(normalized, TAP_CHARGE_STATUSES)) {
		throw errors.provider(`unknown charge status "${status}"`);
	}
	switch (normalized) {
		case "INITIATED":
		case "PENDING":
		case "IN_PROGRESS":
		case "DEFERRED":
		case "TIMEDOUT":
		case "TIMED_OUT":
		case "UNKNOWN":
			return "new";
		case "AUTHORIZED":
			return "authorised";
		case "CAPTURED":
			return "fully_captured";
		case "FAILED":
		case "DECLINED":
		case "RESTRICTED":
			return "declined";
		case "ABANDONED":
		case "EXPIRED":
			return "expired";
		case "CANCELLED":
		case "CANCELED":
			return "canceled";
		case "VOID":
			return "voided";
	}
}

/** Refund lifecycle state. Unrecognized statuses are `unknown`, which keeps the amount reserved. */
export function tapRefundState(status: string): PaymentRefundState {
	const normalized = normalizeTapStatus(status);
	return Object.hasOwn(TAP_REFUND_STATES, normalized)
		? TAP_REFUND_STATES[normalized as keyof typeof TAP_REFUND_STATES]
		: "unknown";
}

function requireTapCurrency(currency: string): TapCurrency {
	if (!isPaymentCurrency(currency) || !isOneOf(currency, TAP_CURRENCIES)) {
		throw errors.provider(`unsupported currency "${currency}"`);
	}
	return currency;
}

// Exact expansion: `1e-21` is refused as excess precision instead of rounding to zero.
function tapExactDecimal(amount: unknown): string | null {
	if (typeof amount !== "number") return tapPlainDecimal(amount);
	if (!Number.isFinite(amount) || amount < 0) return null;
	const exponential = /^(\d+)(?:\.(\d+))?e([+-]\d+)$/i.exec(String(amount));
	if (!exponential) return tapPlainDecimal(amount);
	const [, int = "", fraction = "", exponent = "0"] = exponential;
	const digits = `${int}${fraction}`;
	const point = int.length + Number(exponent);
	const whole =
		point <= 0 ? "0" : point >= digits.length ? digits.padEnd(point, "0") : digits.slice(0, point);
	const decimals = point <= 0 ? `${"0".repeat(-point)}${digits}` : digits.slice(point);
	const trimmed = decimals.replace(/0+$/, "");
	const integer = whole.replace(/^0+(?=\d)/, "");
	return trimmed ? `${integer}.${trimmed}` : integer;
}

/** Converts a Tap major-unit amount to minor units, refusing digits past the exponent. */
export function tapAmountToMinor(amount: number | string, currency: PaymentCurrency): number {
	const text = tapExactDecimal(amount);
	if (text === null) throw errors.provider(`invalid amount ${JSON.stringify(amount)}`);
	const exponent = CURRENCY_MINOR_UNIT_EXPONENT[currency];
	const [whole = "0", fraction = ""] = text.split(".");
	if (fraction.length > exponent && /[^0]/.test(fraction.slice(exponent))) {
		throw errors.provider(`amount ${text} has more decimals than ${currency} allows`);
	}
	const kept = fraction.slice(0, exponent);
	try {
		return parseAmount({ amount: kept ? `${whole}.${kept}` : whole, currency });
	} catch (cause) {
		throw errors.provider(`invalid amount ${text} ${currency}`, undefined, cause);
	}
}

/** The JSON number Tap expects for an integer minor amount (`1050` SAR is `10.5`). */
export function minorToTapAmount(minor: number, currency: PaymentCurrency): number {
	const major = Number(formatAmount(minor, currency).amount);
	if (tapAmountToMinor(major, currency) !== minor) {
		throw errors.rejected(
			"INVALID_AMOUNT",
			`amount ${minor} ${currency} is too large to send exactly`,
		);
	}
	return major;
}

// Tap refunds take three decimals only in BHD, KWD and OMR, so a JOD refund takes two.
export const TAP_REFUND_DECIMALS = {
	SAR: 2,
	AED: 2,
	QAR: 2,
	USD: 2,
	EGP: 2,
	EUR: 2,
	GBP: 2,
	KWD: 3,
	BHD: 3,
	OMR: 3,
	JOD: 2,
} as const satisfies Record<TapCurrency, number>;

// Tap silently rounds excess decimals, which would refund another amount than the booked one.
export function assertTapRequestPrecision(
	minor: number,
	currency: TapCurrency,
	decimals: number,
	what: string,
): void {
	const exponent = CURRENCY_MINOR_UNIT_EXPONENT[currency];
	if (decimals >= exponent) return;
	if (minor % 10 ** (exponent - decimals) === 0) return;
	throw errors.rejected(
		"INVALID_AMOUNT",
		`${what} amount in ${currency} takes at most ${decimals} decimal places at Tap; the amount is not rounded`,
	);
}

export function parseTapRequestMoney(money: PaymentMoney, what: string): number {
	if (!isOneOf(money.currency, TAP_CURRENCIES)) {
		throw errors.rejected(
			"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
			`currency ${requestCurrencyLabel(money.currency)} is not supported`,
		);
	}
	let minor: number;
	try {
		minor = parseAmount(money);
	} catch (cause) {
		// The parser quotes the refused value, so the message carries the parse code only.
		throw errors.rejected(
			"INVALID_AMOUNT",
			`${what} amount is invalid: ${amountParseReason(cause)}`,
			amountParseCause(cause),
		);
	}
	if (minor <= 0) throw errors.rejected("INVALID_AMOUNT", `${what} amount must be positive`);
	return minor;
}

const SINGLE_DIGIT_CALLING_CODES: ReadonlySet<string> = new Set(["1", "7"]);
const TWO_DIGIT_CALLING_CODES: ReadonlySet<string> = new Set([
	"20",
	"27",
	"30",
	"31",
	"32",
	"33",
	"34",
	"36",
	"39",
	"40",
	"41",
	"43",
	"44",
	"45",
	"46",
	"47",
	"48",
	"49",
	"51",
	"52",
	"53",
	"54",
	"55",
	"56",
	"57",
	"58",
	"60",
	"61",
	"62",
	"63",
	"64",
	"65",
	"66",
	"81",
	"82",
	"84",
	"86",
	"90",
	"91",
	"92",
	"93",
	"94",
	"95",
	"98",
]);

/** Splits an E.164 number into Tap's `{ country_code, number }`, or null if implausible. */
export function splitE164Phone(phone: string): TapPhone | null {
	const compact = phone.trim().replace(/[\s\-.()]/g, "");
	const e164 = compact.startsWith("00") ? `+${compact.slice(2)}` : compact;
	if (!/^\+[1-9]\d{7,14}$/.test(e164)) return null;
	const digits = e164.slice(1);
	const length = SINGLE_DIGIT_CALLING_CODES.has(digits.slice(0, 1))
		? 1
		: TWO_DIGIT_CALLING_CODES.has(digits.slice(0, 2))
			? 2
			: 3;
	const number = digits.slice(length);
	if (number.length < 4) return null;
	return { country_code: digits.slice(0, length), number };
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Cuts `value` to at most `max` UTF-16 code units without splitting a surrogate pair. */
export function truncateUtf16(value: string, max: number): string {
	if (value.length <= max) return value;
	const last = value.charCodeAt(max - 1);
	const splitsPair = last >= 0xd800 && last <= 0xdbff;
	return value.slice(0, splitsPair ? max - 1 : max);
}

function truncateName(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	return truncateUtf16(trimmed, MAX_NAME_LENGTH);
}

/** Tap's inline customer: a first name plus an email or a phone (errors 1130 / 1139). */
export function toTapCustomer(
	customer: PaymentCustomer | undefined,
	onWarning: (message: string) => void = () => {},
): TapCustomerRequest {
	const firstName = truncateName(customer?.firstName);
	if (!firstName) {
		throw errors.rejected("CUSTOMER_CONTACT_REQUIRED", "Tap needs the customer's first name");
	}
	const rawEmail = customer?.email?.trim();
	const email = rawEmail && EMAIL_PATTERN.test(rawEmail) ? rawEmail : undefined;
	if (rawEmail && !email) onWarning("tap: ignoring a customer email that is not a valid address");
	const phone = customer?.phone ? splitE164Phone(customer.phone) : null;
	if (customer?.phone && !phone) onWarning("tap: ignoring a customer phone that is not E.164");
	if (!email && !phone) {
		throw errors.rejected(
			"CUSTOMER_CONTACT_REQUIRED",
			"Tap needs a valid customer email or E.164 phone number",
		);
	}
	const lastName = truncateName(customer?.lastName);
	return {
		first_name: firstName,
		...(lastName ? { last_name: lastName } : {}),
		...(email ? { email } : {}),
		...(phone ? { phone } : {}),
	};
}

/** The single `source.id` for `allowedMethods`; several methods cannot be enforced. */
export function tapSourceForMethods(
	allowedMethods: readonly PaymentMethod[] | undefined,
	defaultSourceId: string = TAP_DEFAULT_SOURCE_ID,
): string {
	const methods = [...new Set(allowedMethods ?? [])];
	if (methods.length === 0) return defaultSourceId;
	const [method] = methods;
	if (methods.length === 1 && method !== undefined && isOneOf(method, TAP_SUPPORTED_METHODS)) {
		return TAP_METHOD_SOURCES[method];
	}
	throw errors.rejected(
		"ALLOWED_METHODS_NOT_ENFORCEABLE",
		methods.length === 1
			? `Tap has no hosted checkout limited to "${String(method)}"`
			: `Tap's hosted checkout can be limited to one method, not ${methods.join(", ")}`,
	);
}

/** The one method a hosted-page source shows, or undefined for `src_all` and unknown sources. */
export function tapMethodOfSource(source: string): TapSourceMethod | undefined {
	return TAP_SUPPORTED_METHODS.find((method) => TAP_METHOD_SOURCES[method] === source);
}

function assertSourceCurrency(source: string, currency: PaymentCurrency): void {
	const currencies = tapSourceCurrencies(source);
	if (currencies === undefined || currencies.includes(currency)) return;
	const name = tapMethodOfSource(source) ?? source;
	throw errors.rejected(
		"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
		`${name} on Tap takes ${currencies.join(", ")}, not ${currency}`,
	);
}

export function assertTapUrl(url: string, what: string): AbsoluteUrl {
	if (typeof url !== "string" || !isAbsoluteUrl(url)) {
		throw errors.rejected("INVALID_URL", `${what} must be an absolute http(s) URL`);
	}
	return url;
}

const tapCheckoutDataSchema = z
	.object({ statementDescriptor: z.string().trim().min(1).max(59).optional() })
	.strict() satisfies z.ZodType<TapCheckoutData>;

export interface TapChargeRequestOptions {
	merchantId?: string | undefined;
	defaultSourceId?: string | undefined;
	onWarning?: ((message: string) => void) | undefined;
}

export function tapRequestedExpiryMinutes(
	input: Pick<PaymentCheckoutInput, "expiresInMinutes">,
): number | undefined {
	return clampExpiry(input.expiresInMinutes);
}

function clampExpiry(minutes: number | undefined): number | undefined {
	if (minutes === undefined) return undefined;
	if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
		throw errors.rejected("CHECKOUT_REJECTED", "expiresInMinutes must be a positive number");
	}
	return Math.min(
		TAP_HOSTED_EXPIRY_MINUTES.max,
		Math.max(TAP_HOSTED_EXPIRY_MINUTES.min, Math.round(minutes)),
	);
}

/** Builds the `POST /v2/charges` body; Tap sends cancelled payers to `redirect.url` too. */
export function toTapChargeRequest(
	input: PaymentCheckoutInput,
	options: TapChargeRequestOptions = {},
): TapCreateChargeRequest {
	const minor = parseTapRequestMoney(input.totalAmount, "checkout");
	const currency = input.totalAmount.currency;
	// The plugin's checkout checks this too; direct server-client calls rely on it here.
	const minimum = TAP_MINIMUM_AMOUNT_MINOR[currency as TapCurrency];
	if (minor < minimum) {
		throw errors.rejected(
			"AMOUNT_BELOW_MINIMUM",
			`checkouts need at least ${minimum} minor units of ${currency}`,
		);
	}
	const reference = input.orderReferenceId?.trim();
	if (!reference) throw errors.rejected("REFERENCE_ID_REQUIRED", "orderReferenceId is required");
	if (reference !== input.orderReferenceId || reference.length > MAX_REFERENCE_LENGTH) {
		throw errors.rejected(
			"REFERENCE_ID_REQUIRED",
			`orderReferenceId must be trimmed and at most ${MAX_REFERENCE_LENGTH} characters (Tap's reference.order limit)`,
		);
	}
	// Tap trims `reference.idempotent`, so an untrimmed key could never match its own echo.
	if (!input.idempotencyKey?.trim() || input.idempotencyKey !== input.idempotencyKey.trim()) {
		throw errors.rejected(
			"CHECKOUT_CREATION_FAILED",
			"idempotencyKey is required and must be trimmed",
		);
	}
	const metadata =
		input.metadata === undefined ? undefined : tapMetadataSchema.safeParse(input.metadata);
	if (metadata && !metadata.success) {
		throw errors.rejected(
			"CHECKOUT_REJECTED",
			"metadata keys must be 1-249 characters and values at most 999",
			validationCause(metadata.error),
		);
	}
	const reserved = Object.keys(metadata?.data ?? {}).find((key) =>
		key.startsWith(TAP_RESERVED_METADATA_PREFIX),
	);
	// The key is merchant input, so the message names the prefix only.
	if (reserved !== undefined) {
		throw errors.rejected(
			"CHECKOUT_REJECTED",
			`a metadata key uses the reserved prefix ${TAP_RESERVED_METADATA_PREFIX}`,
		);
	}
	const providerData =
		input.providerData === undefined
			? undefined
			: tapCheckoutDataSchema.safeParse(input.providerData);
	if (providerData && !providerData.success) {
		throw errors.rejected(
			"CHECKOUT_REJECTED",
			"checkout providerData is invalid (statementDescriptor must be 1-59 characters)",
			validationCause(providerData.error),
		);
	}
	const source = tapSourceForMethods(input.allowedMethods, options.defaultSourceId);
	assertSourceCurrency(source, currency);
	const returnUrl = assertTapUrl(input.urls.return, "the return URL");
	const notificationUrl = assertTapUrl(input.urls.notification, "the notification URL");
	if (isLoopbackUrl(notificationUrl)) {
		options.onWarning?.(
			"tap: the notification URL points at localhost; Tap cannot deliver webhooks there",
		);
	}
	const description = truncateUtf16(input.description?.trim() ?? "", MAX_DESCRIPTION_LENGTH);
	const expiry = tapRequestedExpiryMinutes(input);
	const merchantId = options.merchantId?.trim();
	const chargeMetadata = {
		...metadata?.data,
		...(expiry === undefined ? {} : { [TAP_EXPIRY_METADATA_KEY]: String(expiry) }),
	};
	return {
		amount: minorToTapAmount(minor, currency),
		currency,
		customer: toTapCustomer(input.customer, options.onWarning),
		source: { id: source },
		redirect: { url: returnUrl },
		post: { url: notificationUrl },
		reference: { order: reference, idempotent: input.idempotencyKey },
		...(description ? { description } : {}),
		...(providerData?.data.statementDescriptor
			? { statement_descriptor: providerData.data.statementDescriptor }
			: {}),
		...(Object.keys(chargeMetadata).length > 0 ? { metadata: chargeMetadata } : {}),
		threeDSecure: true,
		customer_initiated: true,
		save_card: false,
		...(merchantId ? { merchant: { id: merchantId } } : {}),
		...(expiry === undefined
			? {}
			: { transaction: { expiry: { period: expiry, type: "MINUTE" } } }),
	};
}

function recordedExpiryMinutes(charge: TapCharge): number | null | undefined {
	const recorded = charge.metadata?.[TAP_EXPIRY_METADATA_KEY];
	if (recorded === undefined || recorded === null) return null;
	const minutes =
		typeof recorded === "string" && /^\d{1,2}$/.test(recorded) ? Number(recorded) : NaN;
	return minutes >= TAP_HOSTED_EXPIRY_MINUTES.min && minutes <= TAP_HOSTED_EXPIRY_MINUTES.max
		? minutes
		: undefined;
}

function responseExpiryMs(charge: TapCharge): number | null | undefined {
	const expiry = charge.transaction?.expiry;
	if (expiry == null) return null;
	const period = expiry.period;
	if (typeof period !== "number" || !Number.isFinite(period) || period <= 0) return undefined;
	const unit = expiry.type?.toUpperCase() ?? "MINUTE";
	const unitMs = unit === "MINUTE" ? 60_000 : unit === "HOUR" ? 3_600_000 : undefined;
	return unitMs === undefined ? undefined : period * unitMs;
}

// The earliest known lifetime wins. Tap lets merchants edit the metadata that records it, so the
// plugin also keeps the earliest deadline any read reported.
export function tapCheckoutExpiresAt(
	charge: TapCharge,
	requestedMinutes?: number,
): string | undefined {
	const created = Number(charge.transaction?.created);
	if (!Number.isSafeInteger(created) || created <= 0) return undefined;
	const recorded = recordedExpiryMinutes(charge);
	const response = responseExpiryMs(charge);
	if (recorded === undefined || response === undefined) return undefined;
	const lifetimes = [
		...(requestedMinutes === undefined ? [] : [requestedMinutes * 60_000]),
		...(recorded === null ? [] : [recorded * 60_000]),
		...(response === null ? [] : [response]),
	];
	const lifetimeMs =
		lifetimes.length > 0 ? Math.min(...lifetimes) : TAP_DEFAULT_EXPIRY_MINUTES * 60_000;
	const deadline = new Date(created + lifetimeMs);
	return Number.isFinite(deadline.getTime()) ? deadline.toISOString() : undefined;
}

const CARD_SCHEMES: ReadonlySet<string> = new Set([
	"VISA",
	"MASTERCARD",
	"AMERICAN_EXPRESS",
	"AMEX",
	"DINERS",
	"DISCOVER",
	"JCB",
	"UNIONPAY",
	"MEEZA",
	"JAYWAN",
]);
const TAP_PAYMENT_METHODS: Readonly<Record<string, PaymentMethod>> = {
	MADA: "mada",
	APPLE_PAY: "applepay",
	APPLEPAY: "applepay",
	GOOGLE_PAY: "googlepay",
	GOOGLEPAY: "googlepay",
	SAMSUNG_PAY: "samsungpay",
	SAMSUNGPAY: "samsungpay",
	STC_PAY: "stcpay",
	STCPAY: "stcpay",
	KNET: "knet",
	BENEFIT: "benefit",
	BENEFITPAY: "benefit",
	BENEFIT_PAY: "benefit",
	NAPS: "qpay",
	QPAY: "qpay",
	OMANNET: "omannet",
};

/** Method, brand and last four digits from `source.payment_method` and `card`. */
export function tapPaymentMethodDetails(charge: TapCharge): PaymentMethodDetails | undefined {
	const raw = charge.source?.payment_method
		?.trim()
		.toUpperCase()
		.replace(/[\s-]+/g, "_");
	if (!raw) return undefined;
	const method: PaymentMethodDetails["method"] = Object.hasOwn(TAP_PAYMENT_METHODS, raw)
		? (TAP_PAYMENT_METHODS[raw] as PaymentMethod)
		: CARD_SCHEMES.has(raw)
			? "card"
			: raw.toLowerCase();
	const brand = (charge.card?.brand ?? charge.card?.scheme ?? (method === "card" ? raw : undefined))
		?.trim()
		.toLowerCase();
	const last4 = charge.card?.last_four?.trim();
	return {
		method,
		...(brand ? { brand } : {}),
		...(last4 && /^\d{4}$/.test(last4) ? { last4 } : {}),
	};
}

export function tapResponseText(
	response:
		| { code?: string | number | null | undefined; message?: string | null | undefined }
		| null
		| undefined,
): string | undefined {
	// Gateway free text reaches `failureReason` and logs, so URLs and credentials are scrubbed.
	const message = response?.message ? scrubDiagnosticText(response.message).trim() : undefined;
	const code = safeProviderCode(response?.code) ?? "";
	if (message && code) return `${message} (${code})`;
	return message || code || undefined;
}

const FAILURE_STATUSES: ReadonlySet<CanonicalStatus> = new Set([
	"declined",
	"expired",
	"canceled",
	"voided",
]);

function attemptStatus(status: string, orderStatus: CanonicalStatus): PaymentAttempt["status"] {
	switch (normalizeTapStatus(status)) {
		case "CAPTURED":
			return orderStatus === "fully_refunded" ? "refunded" : "paid";
		case "AUTHORIZED":
			return "authorized";
		case "VOID":
			return "voided";
		case "FAILED":
		case "DECLINED":
		case "RESTRICTED":
		case "ABANDONED":
		case "EXPIRED":
		case "CANCELLED":
		case "CANCELED":
			return "failed";
		default:
			return "initiated";
	}
}

const TAP_CREATED_MIN_MS = Date.UTC(2000, 0, 1);
const TAP_CREATED_MAX_MS = Date.UTC(2100, 0, 1);

export function tapCreatedAt(value: TapTimestamp | null | undefined): string | undefined {
	if (value === null || value === undefined) return undefined;
	const ms = typeof value === "number" ? value : Number(value);
	if (!Number.isSafeInteger(ms) || ms < TAP_CREATED_MIN_MS || ms >= TAP_CREATED_MAX_MS)
		return undefined;
	return new Date(ms).toISOString();
}

function agreedCreatedAt(
	copies: ReadonlyArray<{ created?: TapTimestamp | null | undefined }>,
): Pick<PaymentMoneyOperation, "createdAt"> {
	const stated = copies.filter((copy) => copy.created !== null && copy.created !== undefined);
	const values = new Set(stated.map((copy) => tapCreatedAt(copy.created)));
	const [createdAt] = values;
	return values.size === 1 && createdAt !== undefined ? { createdAt } : {};
}

/** One Tap refund as a money operation; its `requestKey` is only `observed`, never `confirmed`. */
export function fromTapRefund(
	refund: TapRefund,
	expectedCurrency?: PaymentCurrency,
): PaymentMoneyOperation {
	if (!isTapNativeId(refund.id, "refund")) {
		throw errors.provider("the refund's ID is not a Tap refund ID");
	}
	if (tapSignedObject(refund) !== "refund") {
		throw errors.provider(
			`${String(refund.id)} is not a refund (object ${JSON.stringify(refund.object)})`,
			refund,
		);
	}
	const currency = requireTapCurrency(refund.currency);
	if (expectedCurrency !== undefined && currency !== expectedCurrency) {
		throw errors.provider(
			`refund ${refund.id} currency ${currency} differs from ${expectedCurrency}`,
		);
	}
	return {
		id: refund.id,
		kind: "refunded",
		amountMinor: tapAmountToMinor(refund.amount, currency),
		currency,
		state: tapRefundState(refund.status),
		...refundIdentity(refund),
		...agreedCreatedAt([refund]),
	};
}

function refundIdentity(
	refund: TapRefund,
): Pick<PaymentMoneyOperation, "reference" | "requestKey" | "requestKeyAttribution"> {
	const reference = refund.reference?.merchant?.trim();
	const requestKey = refund.reference?.idempotent?.trim();
	return {
		...(reference ? { reference } : {}),
		...(requestKey ? { requestKey, requestKeyAttribution: "observed" as const } : {}),
	};
}

export function tapEntryKeysAgree(
	entry: TapRefund | TapEmbeddedRefund,
	read: Pick<TapRefund, "reference">,
): boolean {
	const reference = entry.reference;
	if (typeof reference !== "object" || reference === null) return true;
	const stated = reference as { idempotent?: unknown; merchant?: unknown };
	const same = (value: unknown, other: string | null | undefined) =>
		typeof value !== "string" || value.trim() === "" || value.trim() === (other?.trim() ?? "");
	return (
		same(stated.idempotent, read.reference?.idempotent) &&
		same(stated.merchant, read.reference?.merchant)
	);
}

function withoutIdentity(operation: PaymentMoneyOperation): PaymentMoneyOperation {
	const {
		reference: _reference,
		requestKey: _requestKey,
		requestKeyAttribution: _attribution,
		...rest
	} = operation;
	return rest;
}

function expectedLiveMode(charge: TapCharge, liveMode: boolean | undefined): boolean | undefined {
	return liveMode ?? (typeof charge.live_mode === "boolean" ? charge.live_mode : undefined);
}

export function tapEmbeddedRefundConflict(
	entry: TapEmbeddedRefund,
	charge: TapCharge,
	liveMode?: boolean,
): string | undefined {
	const parent = entry.charge_id;
	if (parent !== undefined && parent !== null && parent !== charge.id) {
		return `it names ${typeof parent === "string" ? parent : JSON.stringify(parent)} as its charge`;
	}
	const expected = expectedLiveMode(charge, liveMode);
	const mode = entry.live_mode;
	if (typeof mode === "boolean" && expected !== undefined && mode !== expected) {
		return `it states live_mode ${String(mode)}`;
	}
	return undefined;
}

// Discovery, refund search and the mapping share this test, so no path ignores an entry.
export function tapCredibleEntry(
	entry: TapEmbeddedRefund,
	charge: TapCharge,
	liveMode: boolean | undefined,
	merchantId: string | undefined,
): boolean {
	return (
		tapEmbeddedRefundConflict(entry, charge, liveMode) === undefined &&
		tapEmbeddedRefundContradiction(entry, charge.currency) === undefined &&
		!isForeignTapMerchant(entry, merchantId)
	);
}

function fullRefundOf(
	full: TapRefund | undefined,
	charge: TapCharge,
	currency: TapCurrency,
	liveMode: boolean | undefined,
): TapRefund | undefined {
	if (full === undefined || tapSignedObject(full) !== "refund") return undefined;
	if (full.charge_id !== charge.id || full.currency !== currency) return undefined;
	const expected = expectedLiveMode(charge, liveMode);
	if (
		typeof full.live_mode === "boolean" &&
		expected !== undefined &&
		full.live_mode !== expected
	) {
		return undefined;
	}
	return full;
}

interface RefundEvidence {
	discovered: ReadonlyMap<string, TapRefund>;
	verified: ReadonlySet<string>;
	withheld: ReadonlySet<string>;
	liveMode: boolean | undefined;
	merchantId: string | undefined;
	opposed: ReadonlyMap<string, number>;
}

interface RefundMapping {
	operations: PaymentMoneyOperation[];
	withheld: string[];
	/** IDs whose copies disagree on two non-final states: kept reserved, the snapshot a `scope`. */
	unsettled: string[];
	/** IDs whose copies show opposite final states: booked `pending`, the snapshot a `gap`. */
	contradicted: string[];
	/** IDs booked without keys because a charge entry states another key: a `gap`. */
	keysDisputed: string[];
	claimedMinor: Map<string, number>;
	detailIds: Set<string>;
	duplicates: string[];
	duplicateEvidence: ObservedMoneyOperation[];
	/** IDs this charge's ownership is established for, withheld ones included. */
	attributable: Set<string>;
	unreadable: UnreadableRefunds;
	unidentified: Map<string, number>;
}

interface UnreadableRefunds {
	embedded: number;
	listed: number;
	claimedMinor: number;
	claims: Map<string, number>;
	duplicated: boolean;
	foreign: number;
}

function refundEvidence(mapping: RefundMapping, currency: TapCurrency): ObservedMoneyOperation[] {
	const evidence: ObservedMoneyOperation[] = [];
	for (const operation of mapping.operations) {
		if (operation.kind !== "refunded" || operation.amountMinor <= 0) continue;
		if ((operation.state ?? "succeeded") === "failed") continue;
		evidence.push({ operation, source: mapping.detailIds.has(operation.id) ? "detail" : "list" });
	}
	for (const [id, amountMinor] of mapping.claimedMinor)
		if (amountMinor > 0)
			evidence.push({
				operation: { id, kind: "refunded", amountMinor, currency, state: "succeeded" },
				source: "list",
			});
	evidence.push(...mapping.duplicateEvidence);
	return evidence;
}

// Withheld IDs are named too, so the block holds while a withheld sibling may hold money.
// Evidence stays narrower: a withheld amount carries no money.
function markedRefundIds(mapping: RefundMapping): string[] {
	return [
		...new Set([
			...mapping.operations
				.filter((operation) => operation.kind === "refunded")
				.map((operation) => operation.id),
			...mapping.duplicates,
			...mapping.claimedMinor.keys(),
			...mapping.attributable,
		]),
	];
}

function isFinalRefundState(state: PaymentRefundState): boolean {
	return state === "succeeded" || state === "failed";
}

function reservedRefundState(a: PaymentRefundState, b: PaymentRefundState): PaymentRefundState {
	if (a === b) return a;
	return a === "unknown" || b === "unknown" ? "unknown" : "pending";
}

// States only move forward, so a pending copy lags a final one; opposite finals stay reserved.
function copiedRefundState(a: PaymentRefundState, b: PaymentRefundState): PaymentRefundState {
	if (a === b) return a;
	if (isFinalRefundState(a) !== isFinalRefundState(b)) return isFinalRefundState(a) ? a : b;
	return reservedRefundState(a, b);
}

function duplicateMoney(
	copies: readonly TapEmbeddedRefund[],
	currency: TapCurrency,
): ObservedMoneyOperation[] {
	const money: ObservedMoneyOperation[] = [];
	for (const copy of copies) {
		if (tapEmbeddedRefundContradiction(copy, currency) !== undefined) continue;
		let amountMinor: number;
		try {
			amountMinor = tapAmountToMinor(copy.amount, currency);
		} catch {
			continue;
		}
		const state = tapRefundState(copy.status);
		if (state === "failed" || amountMinor <= 0) continue;
		money.push({
			operation: { id: copy.id, kind: "refunded", amountMinor, currency, state },
			source: "list",
		});
	}
	return money;
}

// An embedded entry has no references: it borrows keys only from a full copy that agrees with it.
// A verified own read stands for the ID; contradicting copies are withheld.
function embeddedRefundOperations(
	charge: TapCharge,
	currency: TapCurrency,
	evidence: RefundEvidence,
): RefundMapping {
	const groups = new Map<string, TapEmbeddedRefund[]>();
	const unreadable = new Map<string, TapEmbeddedRefund[]>();
	for (const refund of charge.refunds?.refund ?? []) {
		if (tapObjectFromId(refund.id) !== "refund") {
			throw errors.provider(
				`charge ${charge.id} lists ${JSON.stringify(refund.id)} as a refund, but it is not one`,
				charge,
			);
		}
		const target = isTapNativeId(refund.id, "refund") ? groups : unreadable;
		const group = target.get(refund.id);
		if (group) group.push(refund);
		else target.set(refund.id, [refund]);
	}
	const mapping: RefundMapping = {
		operations: [],
		withheld: [],
		unsettled: [],
		contradicted: [],
		keysDisputed: [],
		claimedMinor: new Map(),
		detailIds: new Set(),
		duplicates: [],
		duplicateEvidence: [],
		attributable: new Set(),
		unreadable: {
			embedded: 0,
			listed: 0,
			foreign: 0,
			claimedMinor: 0,
			claims: new Map(),
			duplicated: false,
		},
		unidentified: new Map(),
	};
	const ownedOf = (entries: readonly TapEmbeddedRefund[]) =>
		entries.filter(
			(entry) =>
				tapEmbeddedRefundConflict(entry, charge, evidence.liveMode) === undefined &&
				!isForeignTapMerchant(entry, evidence.merchantId),
		);
	for (const [id, entries] of groups) {
		const listed = evidence.discovered.get(id);
		const full = fullRefundOf(listed, charge, currency, evidence.liveMode);
		const verified = full !== undefined && evidence.verified.has(id);
		const owned = ownedOf(entries);
		if (owned.length > 0) mapping.attributable.add(id);
		if (owned.length > 1) {
			mapping.duplicates.push(id);
			mapping.duplicateEvidence.push(...duplicateMoney(owned, currency));
			if (verified)
				mapping.duplicateEvidence.push({
					operation: fromTapRefund(full, currency),
					source: "detail",
				});
			continue;
		}
		// Opposite finals book one pending `disputed` operation at the largest credible success. An
		// entry that states another key than the full copy keeps the money but drops the keys.
		const credible = owned.filter((entry) =>
			tapCredibleEntry(entry, charge, evidence.liveMode, evidence.merchantId),
		);
		const attributed = (operation: PaymentMoneyOperation): PaymentMoneyOperation => {
			if (full === undefined) return operation;
			const supplied = operation.disputed === true ? "succeeded" : (operation.state ?? "succeeded");
			const disputes = credible.some((entry) => {
				if (tapRefundState(entry.status) !== supplied) return false;
				try {
					if (tapAmountToMinor(entry.amount, currency) !== operation.amountMinor) return false;
				} catch {
					return false;
				}
				return !tapEntryKeysAgree(entry, full);
			});
			if (!disputes) return operation;
			if (!mapping.keysDisputed.includes(id)) mapping.keysDisputed.push(id);
			return withoutIdentity(operation);
		};
		const claim = evidence.opposed.get(id);
		if (claim !== undefined && full !== undefined && owned.length > 0) {
			const { createdAt: _disputed, ...operation } = fromTapRefund(full, currency);
			mapping.operations.push(
				attributed({
					...operation,
					state: "pending",
					amountMinor: Math.max(operation.amountMinor, claim),
					disputed: true,
				}),
			);
			if (verified) mapping.detailIds.add(id);
			continue;
		}
		if (verified) {
			const { createdAt: _read, ...operation } = fromTapRefund(full, currency);
			mapping.operations.push(attributed({ ...operation, ...agreedCreatedAt([full, ...owned]) }));
			mapping.detailIds.add(id);
			continue;
		}
		const [refund] = owned;
		if (
			refund === undefined ||
			owned.length !== entries.length ||
			evidence.withheld.has(id) ||
			tapEmbeddedRefundContradiction(refund, currency) !== undefined
		) {
			mapping.withheld.push(id);
			continue;
		}
		const amountMinor = tapAmountToMinor(refund.amount, currency);
		const embeddedState = tapRefundState(refund.status);
		if (listed === undefined) {
			mapping.operations.push({
				id,
				kind: "refunded",
				amountMinor,
				currency,
				state: embeddedState,
				...agreedCreatedAt([refund]),
			});
			continue;
		}
		if (full === undefined || tapAmountToMinor(full.amount, currency) !== amountMinor) {
			mapping.withheld.push(id);
			continue;
		}
		const listedState = tapRefundState(full.status);
		const state = copiedRefundState(embeddedState, listedState);
		if (state !== embeddedState && state !== listedState) {
			if (isFinalRefundState(embeddedState) && isFinalRefundState(listedState))
				mapping.contradicted.push(id);
			else mapping.unsettled.push(id);
			if (embeddedState === "succeeded" || listedState === "succeeded")
				mapping.claimedMinor.set(id, amountMinor);
		}
		mapping.operations.push(
			attributed({
				id,
				kind: "refunded",
				amountMinor,
				currency,
				state,
				...refundIdentity(full),
				...agreedCreatedAt([full, refund]),
			}),
		);
	}
	for (const [id, entries] of unreadable) {
		const owned = ownedOf(entries);
		if (owned.length === 0) continue;
		mapping.unreadable.embedded += 1;
		if (owned.length > 1) mapping.unreadable.duplicated = true;
		mapping.unreadable.claims.set(id, largestClaim(owned, currency));
	}
	return mapping;
}

// An unreadable ID cannot be settled by a read, so its largest claim counts once.
function largestClaim(copies: readonly TapEmbeddedRefund[], currency: TapCurrency): number {
	let claimed = 0;
	for (const copy of copies) {
		if (tapEmbeddedRefundContradiction(copy, currency) !== undefined) continue;
		if (tapRefundState(copy.status) !== "succeeded") continue;
		try {
			claimed = Math.max(claimed, tapAmountToMinor(copy.amount, currency));
		} catch {}
	}
	return claimed;
}

export function tapEmbeddedRefundContradiction(
	entry: TapEmbeddedRefund,
	chargeCurrency: string,
): string | undefined {
	if (tapSignedObject(entry) !== "refund") return "its summary's object contradicts its refund ID";
	if (entry.currency && entry.currency !== chargeCurrency)
		return "its summary is in another currency";
	return undefined;
}

function unreadableListedClaim(
	rows: readonly TapRefund[],
	charge: TapCharge,
	currency: TapCurrency,
	liveMode: boolean | undefined,
): number {
	const expected = expectedLiveMode(charge, liveMode);
	let claimed = 0;
	for (const row of rows) {
		const refund =
			tapSignedObject(row) === "refund" ||
			(tapObjectFromId(row.id) === null && row.object === "refund");
		if (!refund || row.charge_id !== charge.id) continue;
		if (row.currency !== currency) continue;
		if (typeof row.live_mode === "boolean" && expected !== undefined && row.live_mode !== expected)
			continue;
		if (tapRefundState(row.status) !== "succeeded") continue;
		let amountMinor: number;
		try {
			amountMinor = tapAmountToMinor(row.amount, currency);
		} catch {
			continue;
		}
		claimed = Math.max(claimed, amountMinor);
	}
	return claimed;
}

// Discovery only adds: a refund the charge lists is decided by its entry; nothing is removed.
function refundOperations(
	charge: TapCharge,
	currency: TapCurrency,
	discovered: readonly TapRefund[],
	options: Pick<
		FromTapChargeOptions,
		| "liveMode"
		| "merchantId"
		| "verifiedRefundIds"
		| "withheldRefundIds"
		| "attributableRefundIds"
		| "undatedRefundIds"
		| "opposedRefundClaims"
		| "unidentifiedRefundClaims"
	>,
): RefundMapping {
	const verified = options.verifiedRefundIds ?? new Set<string>();
	const withheld = options.withheldRefundIds ?? new Set<string>();
	const byId = new Map<string, TapRefund>();
	const unreadableRows = new Map<string, TapRefund[]>();
	const foreignUnreadable = new Set<string>();
	for (const refund of discovered) {
		if (!isTapNativeId(refund.id, "refund")) {
			// Ownership first: another merchant's copy never enters the refunded total.
			if (isForeignTapMerchant(refund, options.merchantId)) {
				if (refund.charge_id === charge.id) foreignUnreadable.add(refund.id);
				continue;
			}
			const rows = unreadableRows.get(refund.id);
			if (rows) rows.push(refund);
			else unreadableRows.set(refund.id, [refund]);
			continue;
		}
		if (!byId.has(refund.id) || verified.has(refund.id)) byId.set(refund.id, refund);
	}
	const mapping = embeddedRefundOperations(charge, currency, {
		discovered: byId,
		verified,
		withheld,
		liveMode: options.liveMode,
		merchantId: options.merchantId,
		opposed: options.opposedRefundClaims ?? new Map(),
	});
	for (const id of options.attributableRefundIds ?? []) {
		if (isTapNativeId(id, "refund")) mapping.attributable.add(id);
	}
	const entries = charge.refunds?.refund ?? [];
	const known = new Set(entries.map((refund) => refund.id));
	const ownedEntryIds = new Set(
		entries
			.filter(
				(entry) =>
					tapEmbeddedRefundConflict(entry, charge, options.liveMode) === undefined &&
					!isForeignTapMerchant(entry, options.merchantId),
			)
			.map((entry) => entry.id),
	);
	for (const [id, rows] of unreadableRows) {
		if (!rows.some((row) => row.charge_id === charge.id)) continue;
		if (!ownedEntryIds.has(id)) mapping.unreadable.listed += 1;
		const listed = unreadableListedClaim(rows, charge, currency, options.liveMode);
		mapping.unreadable.claims.set(id, Math.max(mapping.unreadable.claims.get(id) ?? 0, listed));
	}
	for (const id of foreignUnreadable)
		if (!unreadableRows.has(id) && !ownedEntryIds.has(id)) mapping.unreadable.foreign += 1;
	for (const claimed of mapping.unreadable.claims.values())
		mapping.unreadable.claimedMinor += claimed;
	for (const refund of byId.values()) {
		if (known.has(refund.id)) continue;
		if (withheld.has(refund.id)) {
			mapping.withheld.push(refund.id);
			if (refund.charge_id === charge.id) mapping.attributable.add(refund.id);
			continue;
		}
		if (refund.charge_id !== charge.id) {
			throw errors.provider(`refund ${refund.id} belongs to ${refund.charge_id}, not ${charge.id}`);
		}
		known.add(refund.id);
		mapping.operations.push(fromTapRefund(refund, currency));
		if (verified.has(refund.id)) mapping.detailIds.add(refund.id);
	}
	for (const [id, claim] of options.opposedRefundClaims ?? []) {
		const index = mapping.operations.findIndex(
			(operation) => operation.kind === "refunded" && operation.id === id,
		);
		const operation = mapping.operations[index];
		if (operation === undefined) continue;
		// `disputed` makes the engine keep the claimed success reserved and hold terminal callbacks.
		mapping.operations[index] = {
			...operation,
			state: "pending",
			...(claim > 0 ? { amountMinor: Math.max(operation.amountMinor, claim) } : {}),
			disputed: true,
		};
		mapping.unsettled = mapping.unsettled.filter((other) => other !== id);
		if (!mapping.contradicted.includes(id)) mapping.contradicted.push(id);
		if (claim > 0) mapping.claimedMinor.set(id, Math.max(mapping.claimedMinor.get(id) ?? 0, claim));
	}
	// Unidentified refunds claim money with no operation; contradictory rows alone book no ID.
	const booked = new Set(
		mapping.operations.filter((operation) => operation.kind === "refunded").map((op) => op.id),
	);
	for (const [id, claim] of options.unidentifiedRefundClaims ?? []) {
		if (claim <= 0 || !isTapNativeId(id, "refund") || booked.has(id)) continue;
		mapping.unidentified.set(id, Math.max(mapping.unidentified.get(id) ?? 0, claim));
		if (refundsNameCharge(discovered, id, charge.id)) mapping.attributable.add(id);
	}
	const undated = options.undatedRefundIds;
	if (undated !== undefined && undated.size > 0)
		mapping.operations = mapping.operations.map((operation) => {
			if (!undated.has(operation.id)) return operation;
			const { createdAt: _disputed, ...rest } = operation;
			return rest;
		});
	return mapping;
}

function unreadableMoney(mapping: RefundMapping): UnexplainedMoneyReport {
	const minor = unexplainedRefundMinor(mapping);
	return minor > 0 ? { refundMinor: minor } : {};
}

function unexplainedRefundMinor(mapping: RefundMapping): number {
	let minor = mapping.unreadable.claimedMinor;
	for (const claim of mapping.unidentified.values()) minor += claim;
	return minor;
}

function refundsNameCharge(rows: readonly TapRefund[], id: string, chargeId: string): boolean {
	return rows.some((row) => row.id === id && row.charge_id === chargeId);
}

const TAP_MAX_NAMED_REFUNDS = 5;

export function tapRefundIdPreview(ids: readonly string[]): string {
	const named = ids.slice(0, TAP_MAX_NAMED_REFUNDS).join(", ");
	const more =
		ids.length > TAP_MAX_NAMED_REFUNDS ? ` and ${ids.length - TAP_MAX_NAMED_REFUNDS} more` : "";
	return `${ids.length === 1 ? "refund" : "refunds"} ${named}${more}`;
}

function withheldReason(ids: readonly string[]): string {
	return `${tapRefundIdPreview(ids)} withheld until a consistent read`;
}

function unreadableReason(unreadable: UnreadableRefunds): string | undefined {
	const parts = [
		unreadable.embedded > 0
			? `${unreadable.embedded} embedded ${unreadable.embedded === 1 ? "refund" : "refunds"} withheld`
			: undefined,
		unreadable.listed > 0
			? `${unreadable.listed} listed ${unreadable.listed === 1 ? "refund" : "refunds"} not named`
			: undefined,
	].filter((part): part is string => part !== undefined);
	const foreign =
		unreadable.foreign > 0
			? `${unreadable.foreign} listed ${unreadable.foreign === 1 ? "refund reports" : "refunds report"} another merchant and ${unreadable.foreign === 1 ? "has" : "have"} an ID that is not a Tap refund ID: left out`
			: undefined;
	const own =
		parts.length > 0 ? `${parts.join(" and ")}: the ID is not a Tap refund ID` : undefined;
	return [own, foreign].filter((part) => part !== undefined).join("; ") || undefined;
}

function unsettledReason(ids: readonly string[]): string {
	return `${tapRefundIdPreview(ids)} kept reserved: the charge and the refund list disagree on the state, and no individual read settled it`;
}

function keysDisputedReason(ids: readonly string[]): string {
	return `${tapRefundIdPreview(ids)} booked without ${ids.length === 1 ? "its" : "their"} request key: the charge's entry states another key than the full copy`;
}

function contradictedReason(ids: readonly string[]): string {
	return `${tapRefundIdPreview(ids)} kept reserved: copies of ${ids.length === 1 ? "it" : "them"} (the charge, the refund list, ${ids.length === 1 ? "its" : "their"} own read) show opposite final states`;
}

export interface FromTapChargeOptions {
	/** Clock for the hosted page's expiry check. */
	now?: () => Date;
	/** The page lifetime the create request sent, in minutes; the earliest known lifetime wins. */
	requestedExpiryMinutes?: number | undefined;
	/** The secret key's mode; an embedded refund stating the other mode is withheld. */
	liveMode?: boolean | undefined;
	/** The configured sub-merchant; a refund reporting another merchant is withheld, never booked. */
	merchantId?: string | undefined;
	/** IDs of `discoveredRefunds` read with `GET /v2/refunds/:id` and checked against this charge. */
	verifiedRefundIds?: ReadonlySet<string> | undefined;
	/** IDs the refund API contradicted and no read resolved; their entries are withheld. */
	withheldRefundIds?: ReadonlySet<string> | undefined;
	/** Refund IDs discovery saw listed on this charge; every money discrepancy names them. */
	attributableRefundIds?: ReadonlySet<string> | undefined;
	/** Refund IDs whose copies disagree on the creation time: no `createdAt`. */
	undatedRefundIds?: ReadonlySet<string> | undefined;
	/** Refund IDs whose copies show opposite final states, with the claimed success. */
	opposedRefundClaims?: ReadonlyMap<string, number> | undefined;
	/** New list-only refund IDs with opposite final states: counted as unexplained money. */
	unidentifiedRefundClaims?: ReadonlyMap<string, number> | undefined;
	/** Why the provider's refund discovery may have missed refunds, each with its kind. */
	incomplete?: readonly IncompleteNote[] | undefined;
	/** Why the refund list stopped early although nothing failed (`incompleteKind: "limit"`). */
	historyLimit?: string | undefined;
}

// Tap documents this shape (misspelling `remaing_amount`); an impossible aggregate is corrupt.
function chargeRefundSummaryMinor(
	charge: TapCharge,
	currency: TapCurrency,
	totalMinor: number,
): number | undefined {
	const summary = charge.refunds?.summary;
	if (summary === null || typeof summary !== "object" || Array.isArray(summary)) return undefined;
	const field = (key: string): unknown => (summary as Record<string, unknown>)[key];
	const minor = (value: unknown): number | undefined => {
		if (typeof value !== "number" && typeof value !== "string") return undefined;
		try {
			return tapAmountToMinor(value, currency);
		} catch {
			return undefined;
		}
	};
	const refunded = minor(field("refund_amount"));
	if (refunded === undefined || refunded < 0 || refunded > totalMinor) return undefined;
	const stated = field("charge_amount");
	if (stated !== undefined && stated !== null && minor(stated) !== totalMinor) return undefined;
	const count = field("refunded_count");
	if (count !== undefined && count !== null && !(Number.isSafeInteger(count) && Number(count) >= 0))
		return undefined;
	const remaining = field("remaing_amount") ?? field("remaining_amount");
	if (remaining !== undefined && remaining !== null && minor(remaining) !== totalMinor - refunded)
		return undefined;
	return refunded;
}

// An aggregate with no operation behind it: it never adds money or becomes unexplained money.
function summaryReason(
	summaryMinor: number | undefined,
	identifiedMinor: number,
): string | undefined {
	if (summaryMinor === undefined || summaryMinor <= identifiedMinor) return undefined;
	return "the charge's refund summary reports more refunded than the refunds this read identifies";
}

// Diagnostics only: nothing about the payer or the merchant's references.
function tapObservedRaw(charge: TapCharge, liveMode: boolean | undefined): Record<string, unknown> {
	const own = (charge.refunds?.refund ?? []).filter(
		(refund) =>
			tapEmbeddedRefundConflict(refund, charge, liveMode) === undefined &&
			tapEmbeddedRefundContradiction(refund, charge.currency) === undefined,
	);
	const refunds = own.map((refund) => ({
		id: refund.id,
		...(refund.object === undefined ? {} : { object: refund.object }),
		status: refund.status,
		amount: refund.amount,
		...(refund.currency === undefined ? {} : { currency: refund.currency }),
	}));
	return scrubDiagnosticDeep({
		id: charge.id,
		object: charge.object,
		status: charge.status,
		amount: charge.amount,
		currency: charge.currency,
		...(typeof charge.live_mode === "boolean" ? { live_mode: charge.live_mode } : {}),
		...(refunds.length > 0 ? { refunds } : {}),
	}) as Record<string, unknown>;
}

// Diagnostics only: never the `reason`, references, metadata or the payer's identity.
export function tapRefundRaw(refund: TapRefund): Record<string, unknown> {
	return scrubDiagnosticDeep({
		id: refund.id,
		...(refund.object === undefined || refund.object === null ? {} : { object: refund.object }),
		charge_id: refund.charge_id,
		amount: refund.amount,
		currency: refund.currency,
		status: refund.status,
		...(typeof refund.live_mode === "boolean" ? { live_mode: refund.live_mode } : {}),
	}) as Record<string, unknown>;
}

function isFawryCharge(charge: TapCharge): boolean {
	const method = charge.source?.payment_method?.trim().toUpperCase();
	return charge.source?.id === TAP_FAWRY_SOURCE_ID || method === "FAWRY";
}

// An authorization's VOID is a documented release. Tap lists a charge's VOID as a failed payment,
// so it is `declined`: a synthesized void would reuse the capture's payment ID.
function chargeOutcome(native: CanonicalStatus, object: "charge" | "authorize"): CanonicalStatus {
	return native === "voided" && object === "charge" ? "declined" : native;
}

const UNRESOLVED_OUTCOME_STATUSES: ReadonlySet<string> = new Set([
	"TIMEDOUT",
	"TIMED_OUT",
	"UNKNOWN",
]);

function isUnresolvedOutcome(charge: TapCharge): boolean {
	return UNRESOLVED_OUTCOME_STATUSES.has(normalizeTapStatus(charge.status));
}

/** The method a card token funding the charge names (`card` or `mada`), else undefined. */
export function tapTokenMethod(charge: Pick<TapCharge, "source">): "card" | "mada" | undefined {
	const source = charge.source;
	const id = source?.id?.trim();
	if (source?.object?.trim().toLowerCase() !== "token" || !id?.startsWith("tok_")) return undefined;
	const method = source.payment_method
		?.trim()
		.toUpperCase()
		.replace(/[\s-]+/g, "_");
	if (method === undefined) return undefined;
	if (CARD_SCHEMES.has(method)) return "card";
	return method === "MADA" ? "mada" : undefined;
}

function isTapTokenFundedCard(charge: Pick<TapCharge, "source">): boolean {
	return tapTokenMethod(charge) !== undefined;
}

function isCardSourceCharge(charge: TapCharge): boolean {
	return charge.source?.id?.trim() === TAP_METHOD_SOURCES.card || isTapTokenFundedCard(charge);
}

function hasActionablePage(charge: TapCharge): boolean {
	const native = normalizeTapStatus(charge.status);
	if (native === PAYABLE_NATIVE_STATUS) return true;
	if (native === CARD_PENDING_STATUS) return isCardSourceCharge(charge);
	return native === IN_PROGRESS_STATUS && isFawryCharge(charge);
}

// The clock check keeps a lagging read from handing out a dead link.
function payableCheckoutUrl(
	charge: TapCharge,
	status: CanonicalStatus,
	expiresAt: string | undefined,
	now: Date,
): AbsoluteUrl | undefined {
	const hostedUrl = charge.transaction?.url;
	if (status !== "new" || !hasActionablePage(charge)) return undefined;
	if (!hostedUrl || !isAbsoluteUrl(hostedUrl)) return undefined;
	if (expiresAt === undefined || !(Date.parse(expiresAt) > now.getTime())) return undefined;
	return hostedUrl;
}

/** Maps a Tap charge or authorization, plus refunds the refund API found, to order state. */
export function fromTapCharge(
	charge: TapCharge,
	discoveredRefunds: readonly TapRefund[] = [],
	options: FromTapChargeOptions = {},
): PaymentOrderState {
	const object = tapSignedObject(charge);
	// The whole ID becomes the capture's operation ID, so it must be well-formed.
	if ((object !== "charge" && object !== "authorize") || !isTapNativeId(charge.id)) {
		throw errors.provider(
			`${String(charge.id)} is not a charge or authorization (object ${JSON.stringify(charge.object)})`,
			charge,
		);
	}
	const currency = requireTapCurrency(charge.currency);
	const totalMinor = tapAmountToMinor(charge.amount, currency);
	const reported = tapChargeStatusToCanonical(charge.status);
	const native = chargeOutcome(reported, object);
	// A captured authorization is not a capture: capturing one creates a new `chg_` charge.
	const isCapturedCharge = native === "fully_captured" && object === "charge";
	const capturedMinor = isCapturedCharge ? totalMinor : 0;
	const mapping = refundOperations(charge, currency, discoveredRefunds, options);
	const {
		operations: refunds,
		withheld,
		unsettled,
		contradicted,
		claimedMinor,
		unreadable,
	} = mapping;
	const releasedMinor = native === "voided" ? totalMinor : 0;
	const voidIds = releasedMinor > 0 ? [charge.id] : [];
	const evidence: ObservedMoneyOperation[] = [
		...refundEvidence(mapping, currency),
		...(releasedMinor > 0
			? [
					{
						operation: { id: charge.id, kind: "voided", amountMinor: releasedMinor, currency },
						source: "list",
					} satisfies ObservedMoneyOperation,
				]
			: []),
	];
	const marked = markedRefundIds(mapping);
	// Blocks refunds and voids until every named refund is read again and its evidence accounted for.
	const discrepancy = (message: string) =>
		errors.discrepancy(message, {
			body: charge,
			refundIds: marked,
			evidence,
			voidIds,
			unexplained: unreadableMoney(mapping),
		});
	const [duplicate] = mapping.duplicates;
	if (duplicate !== undefined || unreadable.duplicated) {
		throw discrepancy(
			duplicate !== undefined
				? `charge ${charge.id} lists refund ${duplicate} twice`
				: `charge ${charge.id} lists a refund twice`,
		);
	}
	if ((marked.length > 0 || unreadable.embedded > 0) && !isCapturedCharge) {
		throw discrepancy(`charge ${charge.id} has refunds but is ${charge.status}`);
	}
	let refundedMinor = unexplainedRefundMinor(mapping);
	for (const refund of refunds)
		if (refund.state === "succeeded") refundedMinor += refund.amountMinor;
	// A refund one copy reports succeeded is money Tap says moved, even while it is kept reserved.
	let claimedTotal = refundedMinor;
	for (const amount of claimedMinor.values()) claimedTotal += amount;
	if (claimedTotal > capturedMinor) {
		throw discrepancy(`charge ${charge.id} refunds exceed the captured amount`);
	}
	const summary = isCapturedCharge
		? summaryReason(chargeRefundSummaryMinor(charge, currency, totalMinor), claimedTotal)
		: undefined;
	const status = isCapturedCharge
		? statusFromBalances("fully_captured", {
				amountMinor: totalMinor,
				captured: capturedMinor,
				refunded: refundedMinor,
				canceled: 0,
			})
		: native === "fully_captured"
			? "updated"
			: native;
	const requestKey = charge.reference?.idempotent?.trim();
	const operations: PaymentMoneyOperation[] = [];
	if (isCapturedCharge) {
		// The capture is the charge itself, so it belongs to the request that created the charge.
		operations.push({
			id: charge.id,
			kind: "captured",
			amountMinor: totalMinor,
			currency,
			...(requestKey ? { requestKey } : {}),
		});
	}
	if (native === "voided") {
		operations.push({ id: charge.id, kind: "voided", amountMinor: totalMinor, currency });
	}
	operations.push(...refunds);
	// Timed-out and unknown outcomes stay `new`, but the reason (801, 901) is kept.
	const failureReason =
		FAILURE_STATUSES.has(native) || isUnresolvedOutcome(charge)
			? tapResponseText(charge.response)
			: undefined;
	const orderReferenceId = charge.reference?.order?.trim();
	const expiresAt = tapCheckoutExpiresAt(charge, options.requestedExpiryMinutes);
	const checkoutUrl = payableCheckoutUrl(charge, status, expiresAt, options.now?.() ?? new Date());
	const paymentMethod = tapPaymentMethodDetails(charge);
	// The charge is the payment once money moved or is held; a charge-level VOID moved nothing.
	const providerPaymentId =
		isCapturedCharge || native === "authorised" || native === "voided" ? charge.id : undefined;
	// Withheld entries, unreadable claims, opposite finals and an unexplained summary are a `gap`;
	// disagreeing pending states are `scope`; a capped history is `limit`.
	let settledIdentified = 0;
	for (const refund of refunds)
		if (refund.state === "succeeded") settledIdentified += refund.amountMinor;
	const limited =
		options.historyLimit !== undefined &&
		!(isCapturedCharge && capturedMinor > 0 && settledIdentified >= capturedMinor);
	const unreadableWhy = unreadableReason(unreadable);
	const notes: IncompleteNote[] = [
		...(options.incomplete ?? []),
		...(limited && options.historyLimit
			? [{ reason: options.historyLimit, kind: "limit" as const }]
			: []),
		...(withheld.length > 0 ? [{ reason: withheldReason(withheld), kind: "gap" as const }] : []),
		...(unsettled.length > 0
			? [{ reason: unsettledReason(unsettled), kind: "scope" as const }]
			: []),
		...(contradicted.length > 0
			? [{ reason: contradictedReason(contradicted), kind: "gap" as const }]
			: []),
		...(mapping.keysDisputed.length > 0
			? [{ reason: keysDisputedReason(mapping.keysDisputed), kind: "gap" as const }]
			: []),
		...(unreadableWhy ? [{ reason: unreadableWhy, kind: "gap" as const }] : []),
		...(summary
			? [{ reason: summary, kind: limited ? ("limit" as const) : ("gap" as const) }]
			: []),
	];
	const { incomplete, incompleteKind, incompleteKinds } = incompleteFields(notes);
	return {
		providerOrderId: charge.id,
		...(orderReferenceId ? { orderReferenceId } : {}),
		...(requestKey ? { requestKey } : {}),
		...(checkoutUrl ? { checkoutUrl } : {}),
		...(expiresAt ? { expiresAt } : {}),
		status,
		totalAmount: formatAmount(totalMinor, currency),
		capturedAmountMinor: capturedMinor,
		refundedAmountMinor: refundedMinor,
		operations,
		...(providerPaymentId ? { providerPaymentId } : {}),
		...(paymentMethod ? { paymentMethod } : {}),
		...(failureReason ? { failureReason } : {}),
		attempts: [
			{
				id: charge.id,
				status: native !== reported ? "failed" : attemptStatus(charge.status, status),
				...(failureReason ? { failureReason } : {}),
			},
		],
		...(incomplete && incompleteKind
			? {
					incomplete: scrubDiagnosticText(incomplete),
					incompleteKind,
					...(incompleteKinds ? { incompleteKinds } : {}),
				}
			: {}),
		raw: tapObservedRaw(charge, options.liveMode),
	};
}

function parseOrThrow<T>(schema: z.ZodType<T>, payload: unknown, what: string): T {
	const result = schema.safeParse(payload);
	if (!result.success)
		throw errors.provider(
			`malformed ${what} webhook payload`,
			undefined,
			validationCause(result.error),
		);
	return result.data;
}

/** Maps a verified Tap webhook payload to canonical events; re-fetch the object before acting. */
export function toTapCanonicalEvents(
	delivery: Record<string, unknown>,
	merchantId?: string,
): PaymentWebhookEvent[] {
	const payload = tapWebhookProjection(delivery, merchantId);
	const object = tapSignedObject(payload);
	// Another merchant's charge or refund emits no money event; a re-fetch of the order decides.
	if (object !== null && isTapForeignMarked(payload)) {
		const orderId = object === "refund" ? payload.charge_id : payload.id;
		return isTapNativeId(orderId, "charge") || isTapNativeId(orderId, "authorize")
			? [{ kind: "updated", provider: TAP_PROVIDER_ID, orderId, raw: payload }]
			: [
					{
						kind: "unknown",
						provider: TAP_PROVIDER_ID,
						eventType: `${object}.foreign`,
						raw: payload,
					},
				];
	}
	if (object === null) {
		const id = typeof payload.id === "string" ? payload.id : undefined;
		const type = typeof payload.object === "string" ? payload.object : "unrecognized";
		const status = typeof payload.status === "string" ? payload.status : "unknown";
		return [
			{
				kind: "unknown",
				provider: TAP_PROVIDER_ID,
				...(id ? { orderId: id } : {}),
				eventType: `${type}.${status}`,
				raw: payload,
			},
		];
	}
	if (object === "refund") {
		const refund = parseOrThrow(tapRefundSchema, payload, "refund");
		const operation = fromTapRefund(refund);
		return [
			{
				kind: "refunded",
				provider: TAP_PROVIDER_ID,
				orderId: refund.charge_id,
				refundId: operation.id,
				amountMinor: operation.amountMinor,
				currency: operation.currency,
				state: operation.state ?? "succeeded",
				raw: payload,
			},
		];
	}
	const charge = parseOrThrow(tapChargeSchema, payload, object);
	if (!isTapChargeStatus(charge.status)) {
		return [{ kind: "updated", provider: TAP_PROVIDER_ID, orderId: charge.id, raw: payload }];
	}
	const state = fromTapCharge(charge, [], merchantId === undefined ? {} : { merchantId });
	const common = {
		provider: TAP_PROVIDER_ID,
		orderId: charge.id,
		...(state.orderReferenceId ? { orderReferenceId: state.orderReferenceId } : {}),
		raw: payload,
	};
	const status = normalizeTapStatus(charge.status);
	switch (status) {
		case "CAPTURED": {
			if (object === "authorize") return [{ kind: "updated", ...common }];
			const currency = state.totalAmount.currency;
			const events: PaymentWebhookEvent[] = [
				{
					kind: "captured",
					...common,
					captureId: charge.id,
					amountMinor: state.capturedAmountMinor,
					currency,
				},
			];
			for (const operation of state.operations ?? []) {
				if (operation.kind !== "refunded") continue;
				events.push({
					kind: "refunded",
					...common,
					refundId: operation.id,
					amountMinor: operation.amountMinor,
					currency,
					state: operation.state ?? "succeeded",
				});
			}
			return events;
		}
		case "AUTHORIZED":
			return [{ kind: "authorized", ...common }];
		case "FAILED":
		case "DECLINED":
		case "RESTRICTED":
			return [
				{
					kind: "declined",
					...common,
					...(state.failureReason ? { reason: state.failureReason } : {}),
				},
			];
		case "ABANDONED":
		case "EXPIRED":
			return [{ kind: "expired", ...common }];
		case "CANCELLED":
		case "CANCELED":
			return [{ kind: "canceled", ...common }];
		case "VOID":
			// A charge-level VOID is a failed charge, not a reversal.
			if (object === "charge") {
				return [
					{
						kind: "declined",
						...common,
						...(state.failureReason ? { reason: state.failureReason } : {}),
					},
				];
			}
			return [
				{
					kind: "voided",
					...common,
					voidId: charge.id,
					amountMinor: tapAmountToMinor(charge.amount, state.totalAmount.currency),
				},
			];
		default:
			return [{ kind: "updated", ...common, status: state.status }];
	}
}
