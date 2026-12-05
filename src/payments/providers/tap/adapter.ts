import { z } from "zod";
import {
	type ObservedMoneyOperation,
	PaymentPluginError,
	PaymentProviderError,
	type UnexplainedMoneyReport,
} from "../../core/errors";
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
	isForeignTapMerchant,
	isTapForeignMarked,
	isTapNativeId,
	TAP_RESERVED_METADATA_PREFIX,
	tapDiagnosticPayload,
	tapObjectFromId,
	tapPlainDecimal,
	tapSignedObject,
	tapWebhookProjection,
} from "./webhook";

export { TAP_RESERVED_METADATA_PREFIX };

export const TAP_PROVIDER_ID = "tap";

/** Every core currency is accepted by Tap (sandbox-verified); the merchant account decides the rest. */
export const TAP_CURRENCIES = PAYMENT_CURRENCIES;
export type TapCurrency = (typeof TAP_CURRENCIES)[number];

/**
 * Tap's documented minimum, 0.100 in the charge currency. The sandbox accepted 0.01 at creation
 * (and refused 0.001 KWD with 1117), but whether an acquirer settles such amounts is not known, so
 * the documented floor is used.
 */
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

/**
 * Hosted-page sources that show exactly one method (sandbox-verified: each page offered only that
 * method). `src_card` shows Visa, Mastercard and Amex, and takes co-branded mada cards as their
 * international scheme. STC Pay has no hosted source: `src_sa.stcpay` needs a source phone (1263)
 * and `src_stcpay` is refused (1125), so a checkout restricted to `stcpay` cannot be built.
 */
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

/**
 * Local rails settle only in their home currency, and Apple Pay only in the currencies Tap lists
 * for it. Tap would decline these at creation or show an empty page, so they are refused locally.
 */
export const TAP_METHOD_CURRENCIES = {
	mada: ["SAR"],
	knet: ["KWD"],
	benefit: ["BHD"],
	qpay: ["QAR"],
	omannet: ["OMR"],
	applepay: ["AED", "SAR", "KWD", "QAR", "BHD", "OMR", "USD"],
} as const satisfies Partial<Record<TapSourceMethod, readonly PaymentCurrency[]>>;

/**
 * Fawry, Egypt's cash-at-store method. It is not one of the plugin's payment methods, so no
 * `allowedMethods` value selects it, but a merchant can name it as `defaultSourceId`.
 */
export const TAP_FAWRY_SOURCE_ID = "src_eg.fawry";

/**
 * BenefitPay, Bahrain's wallet (QR code or the BenefitPay app). Tap's Charges reference lists
 * `src_benefitpay` as a redirect source that always returns a `transaction.url`. It is not the
 * BENEFIT debit-card switch (`src_bh.benefit`, the plugin's `benefit` method) and no
 * `allowedMethods` value selects it, but a merchant can name it as `defaultSourceId`.
 */
export const TAP_BENEFITPAY_SOURCE_ID = "src_benefitpay";

/**
 * Sources a hosted checkout cannot be built on, refused as `defaultSourceId` when the provider is
 * created: the checkout request sends `source: { id }` alone, and these need more than that.
 * `src_sa.stcpay` needs a source phone (Tap refused the sandbox create with 1263 "Source phone number
 * is required", tests/fixtures/tap/error-1263-source-phone-required.json); a customer phone is sent
 * under `customer`, not on the source. `src_stcpay` is refused outright (1125). Tap's Charges
 * reference lists no other hosted source that needs fields besides `redirect.url`, which every
 * request sends (developers.tap.company/reference/charges, read 2026-12-03); token and
 * authorization sources are not `src_` IDs and are refused by the format check.
 */
export const TAP_UNSUPPORTED_DEFAULT_SOURCES: Readonly<Record<string, string>> = {
	"src_sa.stcpay":
		"STC Pay needs the payer's phone on the source (Tap 1263), which a hosted checkout cannot send",
	src_stcpay: "Tap refuses this source (1125)",
};

/**
 * Currencies of sources that are not one of `TAP_METHOD_SOURCES` but that a merchant can configure
 * as `defaultSourceId`. Fawry settles only in EGP (developers.tap.company/docs/fawry); BenefitPay
 * "accepts the BHD currency only" (developers.tap.company/docs/benefitpay).
 */
export const TAP_SOURCE_CURRENCIES = {
	[TAP_FAWRY_SOURCE_ID]: ["EGP"],
	[TAP_BENEFITPAY_SOURCE_ID]: ["BHD"],
} as const satisfies Record<string, readonly PaymentCurrency[]>;

/**
 * The currencies a hosted-page source settles in, or undefined when it takes any (`src_all`,
 * `src_card`, unknown sources): its method's currencies, or the source's own entry.
 */
export function tapSourceCurrencies(source: string): readonly PaymentCurrency[] | undefined {
	const method = tapMethodOfSource(source);
	if (method !== undefined && Object.hasOwn(TAP_METHOD_CURRENCIES, method)) {
		return TAP_METHOD_CURRENCIES[method as keyof typeof TAP_METHOD_CURRENCIES];
	}
	return Object.hasOwn(TAP_SOURCE_CURRENCIES, source)
		? TAP_SOURCE_CURRENCIES[source as keyof typeof TAP_SOURCE_CURRENCIES]
		: undefined;
}

/**
 * Tap's documented charge statuses, plus the single-L `CANCELED` and `EXPIRED` some APIs send.
 * `PENDING` is the initial status Tap's card-payments guide gives a 3-D Secure charge
 * (developers.tap.company/docs/card-payments); the Charges reference and the recordings use
 * `INITIATED` instead.
 */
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

/** Refund response codes that mean the payment method refuses refunds (503) or partial ones (504). */
export const TAP_REFUND_METHOD_REFUSAL_CODES: ReadonlySet<string> = new Set(["503", "504"]);

const TAP_HOSTED_EXPIRY_MINUTES = { min: 5, max: 60 } as const;
/** Tap's documented hosted-page lifetime when a charge request omits `transaction.expiry`. */
export const TAP_DEFAULT_EXPIRY_MINUTES = 30;
/**
 * The page lifetime the create request asked for, in minutes (after clamping to 5-60), recorded on
 * the charge's metadata. Tap echoes metadata on every read, so a later read whose response omits
 * `transaction.expiry` still knows the merchant's deadline instead of assuming Tap's default.
 */
export const TAP_EXPIRY_METADATA_KEY = "gcc_expiry_minutes";
/**
 * `INITIATED` is the status whose `transaction.url` completes the payment, for every method. Two
 * other statuses have an actionable page for one source each:
 *
 * - `PENDING` on a card charge (`src_card`, or a token-funded card: a card token whose payment
 *   method is a card scheme or mada, `isTapTokenFundedCard`): Tap's card-payments guide starts a
 *   3-D Secure charge in `PENDING`, names mada among its cards, funds charges from tokens, and has
 *   the merchant redirect the payer to `transaction.url` to authenticate
 *   (developers.tap.company/docs/card-payments). Without that page the payer cannot advance the
 *   charge (review round 11, important 1; review round 12, card case; review round 13, important
 *   2). Whether that card answers the merchant's requested method is a separate identity check
 *   (`tapTokenMethod`, used by the provider's checkout). The recordings of this adapter's hosted
 *   creates report `INITIATED`; `PENDING` on any other source keeps its page withheld, as the guide
 *   covers cards.
 * - `IN_PROGRESS` on Fawry (asynchronous cash), whose page shows the order details to pay at a
 *   store. Synchronous methods (cards, KNET, Benefit, wallets) redirect at initiation and settle on
 *   return, so an `IN_PROGRESS` URL there is a result page at best and is never handed out.
 *
 * Every other `new` status (`DEFERRED`, undocumented; `TIMEDOUT` and `UNKNOWN`, which Tap lists
 * among failed outcomes) leaves the money open for reconciliation but hands out no page. The URL,
 * the hosted source and the page's lifetime are checked the same way whichever status allows it.
 */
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
 * Messages quote values Tap sent (a status, an ID, an amount), so they get the same credential and
 * URL scrubbing as error bodies: an error message reaches logs, `cause` chains and merchant code.
 * The body is the diagnostic copy (`tapDiagnosticPayload`), references included.
 */
function providerError(message: string, body?: unknown, cause?: unknown): PaymentProviderError {
	return new PaymentProviderError(TAP_PROVIDER_ID, `tap: ${scrubDiagnosticText(message)}`, {
		...(body === undefined ? {} : { body: tapDiagnosticPayload(body) }),
		...(cause === undefined ? {} : { cause }),
	});
}

/**
 * Tap answered, and the charge's money does not add up (refunds on a charge that captured nothing,
 * refunds beyond the capture, a refund listed twice). Marked `discrepancy`, so the engine blocks
 * refunds and voids on the order until a consistent read (P8). Unknown statuses, unsupported
 * currencies, invalid amounts, foreign identities and malformed payloads stay ordinary errors.
 *
 * `refundIds` names every refund of this charge whose money makes up the inconsistency (embedded
 * entries, listed rows and individually read refunds alike), so the engine's block requires each to
 * be read again on its own: a later list that omits one cannot clear it (review round 10, blocker).
 * `evidence` is the live refund money the rejected observation established, siblings of the
 * trigger included, each with its source (`refundEvidence`): the engine keeps it like the operations
 * of a snapshot it rejected itself, so a later read must account for that money, not just the ID
 * (review round 11, blockers 1 and 2). `unexplained` is the success refunds with an unreadable ID
 * claim (`UnreadableRefunds.claimedMinor`): they can be neither named nor carried as evidence, so the
 * engine's block holds that much until an operator lifts it (`admin.resolveDiscrepancy`); no later
 * read releases it (review round 13, finding C; round 14).
 */
function discrepancyError(
	message: string,
	body: unknown,
	refundIds: readonly string[],
	evidence: readonly ObservedMoneyOperation[] = [],
	voidIds: readonly string[] = [],
	unexplained: UnexplainedMoneyReport = {},
): PaymentProviderError {
	return new PaymentProviderError(TAP_PROVIDER_ID, `tap: ${scrubDiagnosticText(message)}`, {
		...(body === undefined ? {} : { body: tapDiagnosticPayload(body) }),
		discrepancy: true,
		refundIds,
		voidIds,
		evidence,
		unexplained,
	});
}

function rejectedInput(
	code: ConstructorParameters<typeof PaymentPluginError>[0],
	message: string,
	cause?: unknown,
): PaymentPluginError {
	return new PaymentPluginError(code, `tap: ${message}`, cause, { rejected: true });
}

// ---------------------------------------------------------------------------------------------
// Statuses
// ---------------------------------------------------------------------------------------------

/**
 * Canonical status of a charge or authorization, before refunds are applied.
 *
 * - `INITIATED`, `PENDING`, `IN_PROGRESS`, `DEFERRED`: unpaid or still processing → `new`. `PENDING`
 *   is the card guide's initial 3-D Secure status: the charge ID is kept and nothing is captured. A
 *   card charge (`src_card`) in `PENDING` hands out its authentication page; other sources do not
 *   (see `PAYABLE_NATIVE_STATUS`).
 * - `TIMEDOUT`, `TIMED_OUT`, `UNKNOWN`: outcome not known yet → `new`, never terminal. Mapping
 *   them to `declined` would make a later capture an impossible transition and lose the money.
 *   `fromTapCharge` still reports Tap's response text (e.g. `Timed Out (801)`) as the failure reason.
 * - `FAILED`, `DECLINED`, `RESTRICTED` → `declined`. A Tap charge is a single attempt: retrying
 *   on its hosted page after `FAILED` fails again (sandbox-verified), so it is not still payable.
 * - `ABANDONED`/`EXPIRED` (page expired, 301) → `expired`; `CANCELLED`/`CANCELED` (payer closed
 *   the page, 302) → `canceled`; `VOID` (authorization voided) → `voided`. A charge-level VOID
 *   is a failed charge, which `fromTapCharge` reads as `declined` (see `chargeOutcome`).
 *
 * Any other status throws: an order state cannot be derived safely from it. Webhooks carrying one
 * still map to `updated` (see `toTapCanonicalEvents`).
 */
export function tapChargeStatusToCanonical(status: string): CanonicalStatus {
	const normalized = normalizeTapStatus(status);
	if (!isOneOf(normalized, TAP_CHARGE_STATUSES)) {
		throw providerError(`unknown charge status "${status}"`);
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

// ---------------------------------------------------------------------------------------------
// Amounts
// ---------------------------------------------------------------------------------------------

export function requireTapCurrency(currency: string): TapCurrency {
	if (!isPaymentCurrency(currency) || !isOneOf(currency, TAP_CURRENCIES)) {
		throw providerError(`unsupported currency "${currency}"`);
	}
	return currency;
}

/**
 * The exact decimal text of an amount Tap sent: a plain numeric string, or a JSON number written
 * out digit for digit from its shortest round-trip form. Exponent notation is expanded exactly, so
 * `1e-21` reads as `0.000000000000000000001` and is refused as excess precision instead of rounding
 * to zero. The webhook signer keeps its own formatting (`tapPlainDecimal`): it must reproduce the
 * text Tap signed, not judge it.
 */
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

/**
 * Converts an amount Tap returned (a JSON number in major units such as `10.5` or `1.234`) to
 * integer minor units. Extra decimals are accepted only when they are zeros; any other digit past
 * the currency's minor unit is refused, in exponent notation too (see `tapExactDecimal`).
 */
export function tapAmountToMinor(amount: number | string, currency: PaymentCurrency): number {
	const text = tapExactDecimal(amount);
	if (text === null) throw providerError(`invalid amount ${JSON.stringify(amount)}`);
	const exponent = CURRENCY_MINOR_UNIT_EXPONENT[currency];
	const [whole = "0", fraction = ""] = text.split(".");
	if (fraction.length > exponent && /[^0]/.test(fraction.slice(exponent))) {
		throw providerError(`amount ${text} has more decimals than ${currency} allows`);
	}
	const kept = fraction.slice(0, exponent);
	try {
		return parseAmount({ amount: kept ? `${whole}.${kept}` : whole, currency });
	} catch (cause) {
		throw providerError(`invalid amount ${text} ${currency}`, undefined, cause);
	}
}

/**
 * The JSON number Tap expects for an integer minor amount, formatted at the currency's exponent
 * (`1050` SAR → `10.5`, `1234` KWD → `1.234`). Refuses amounts a double cannot carry exactly.
 */
export function minorToTapAmount(minor: number, currency: PaymentCurrency): number {
	const major = Number(formatAmount(minor, currency).amount);
	if (tapAmountToMinor(major, currency) !== minor) {
		throw rejectedInput(
			"INVALID_AMOUNT",
			`amount ${minor} ${currency} is too large to send exactly`,
		);
	}
	return major;
}

/**
 * The decimal places Tap's Create a Refund reference accepts for a refund `amount`, by currency (round
 * 28, adapter important 4): three only for BHD, KWD and OMR, two for every other currency. JOD's third
 * decimal is its ISO 4217 exponent and what Tap's webhook signing formats (`hashstring`), not a
 * documented refund-request precision, so a JOD refund must be whole fils of ten (two decimals).
 * https://developers.tap.company/reference/create-a-refund
 * https://developers.tap.company/docs/webhook
 */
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

/**
 * Refuses a request amount Tap cannot represent at `decimals` places (round 28, adapter important 4),
 * locally and before any request: the merchant's amount is never rounded (Tap was observed to round
 * excess decimals silently, which would refund another amount than the one booked).
 */
export function assertTapRequestPrecision(
	minor: number,
	currency: TapCurrency,
	decimals: number,
	what: string,
): void {
	const exponent = CURRENCY_MINOR_UNIT_EXPONENT[currency];
	if (decimals >= exponent) return;
	if (minor % 10 ** (exponent - decimals) === 0) return;
	throw rejectedInput(
		"INVALID_AMOUNT",
		`${what} amount in ${currency} takes at most ${decimals} decimal places at Tap; the amount is not rounded`,
	);
}

/** Parses request money into minor units, rejecting excess precision and non-positive amounts. */
export function parseTapRequestMoney(money: PaymentMoney, what: string): number {
	if (!isOneOf(money.currency, TAP_CURRENCIES)) {
		throw rejectedInput(
			"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
			`currency ${requestCurrencyLabel(money.currency)} is not supported`,
		);
	}
	let minor: number;
	try {
		minor = parseAmount(money);
	} catch (cause) {
		// The parser quotes the refused value, which can be anything a merchant passed by mistake: the
		// message and cause carry the parse code only (review round 12, important 1).
		throw rejectedInput(
			"INVALID_AMOUNT",
			`${what} amount is invalid: ${amountParseReason(cause)}`,
			amountParseCause(cause),
		);
	}
	if (minor <= 0) throw rejectedInput("INVALID_AMOUNT", `${what} amount must be positive`);
	return minor;
}

// ---------------------------------------------------------------------------------------------
// Customer
// ---------------------------------------------------------------------------------------------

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

/**
 * Splits an E.164 number into Tap's `{ country_code, number }` (`+966500000001` →
 * `{ country_code: "966", number: "500000001" }`). ITU calling codes are prefix-free: `1` and `7`
 * are the only one-digit codes, the two-digit codes are listed above, and every other code has
 * three digits. Spaces, dashes, dots, and parentheses are ignored and a leading `00` reads as `+`.
 * Returns null for anything that is not a plausible E.164 number.
 */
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

/**
 * Cuts `value` to at most `max` UTF-16 code units, which is what the request schema's `.max`
 * counts, without leaving half of a surrogate pair at the end.
 */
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

/**
 * Tap's inline customer: `first_name` plus an email or a phone (errors 1130 / 1139). An invalid
 * email or phone is dropped with a warning when the other contact is usable.
 */
export function toTapCustomer(
	customer: PaymentCustomer | undefined,
	onWarning: (message: string) => void = () => {},
): TapCustomerRequest {
	const firstName = truncateName(customer?.firstName);
	if (!firstName) {
		throw rejectedInput("CUSTOMER_CONTACT_REQUIRED", "Tap needs the customer's first name");
	}
	const rawEmail = customer?.email?.trim();
	const email = rawEmail && EMAIL_PATTERN.test(rawEmail) ? rawEmail : undefined;
	if (rawEmail && !email) onWarning("tap: ignoring a customer email that is not a valid address");
	const phone = customer?.phone ? splitE164Phone(customer.phone) : null;
	if (customer?.phone && !phone) onWarning("tap: ignoring a customer phone that is not E.164");
	if (!email && !phone) {
		throw rejectedInput(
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

// ---------------------------------------------------------------------------------------------
// Checkout request
// ---------------------------------------------------------------------------------------------

/**
 * Tap takes a single `source.id`. No restriction uses `defaultSourceId` (`src_all`: every method
 * enabled on the merchant). Exactly one method maps to its own source. Anything else cannot be
 * enforced and is refused with `ALLOWED_METHODS_NOT_ENFORCEABLE` rather than silently widened.
 */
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
	throw rejectedInput(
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

/**
 * Refuses a checkout whose source settles in other currencies: a single allowed method, or a
 * merchant's `defaultSourceId` such as `src_kw.knet` or `src_eg.fawry`. Both resolve to the same
 * source here, so the refusal comes before any request.
 */
function assertSourceCurrency(source: string, currency: PaymentCurrency): void {
	const currencies = tapSourceCurrencies(source);
	if (currencies === undefined || currencies.includes(currency)) return;
	const name = tapMethodOfSource(source) ?? source;
	throw rejectedInput(
		"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
		`${name} on Tap takes ${currencies.join(", ")}, not ${currency}`,
	);
}

/** Refuses a URL Tap would post to or redirect through unless it is absolute http(s). */
export function assertTapUrl(url: string, what: string): AbsoluteUrl {
	if (typeof url !== "string" || !isAbsoluteUrl(url)) {
		throw rejectedInput("INVALID_URL", `${what} must be an absolute http(s) URL`);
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

/**
 * The page lifetime, in minutes, that the create request for `input` sends (clamped to Tap's
 * 5-60), or undefined when the merchant set none and Tap's 30-minute default applies.
 */
export function tapRequestedExpiryMinutes(
	input: Pick<PaymentCheckoutInput, "expiresInMinutes">,
): number | undefined {
	return clampExpiry(input.expiresInMinutes);
}

/** Clamps a positive lifetime to Tap's 5-60 minutes; anything else is a caller bug, refused. */
function clampExpiry(minutes: number | undefined): number | undefined {
	if (minutes === undefined) return undefined;
	if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
		throw rejectedInput("CHECKOUT_REJECTED", "expiresInMinutes must be a positive number");
	}
	return Math.min(
		TAP_HOSTED_EXPIRY_MINUTES.max,
		Math.max(TAP_HOSTED_EXPIRY_MINUTES.min, Math.round(minutes)),
	);
}

/**
 * Builds `POST /v2/charges` for a hosted checkout. Line items are not sent: Tap charges have no
 * item list. `urls.cancel` is unused because Tap sends cancelled payers to `redirect.url` too.
 * Invalid input throws a rejected `PaymentPluginError`, which the plugin reports as a 400.
 */
export function toTapChargeRequest(
	input: PaymentCheckoutInput,
	options: TapChargeRequestOptions = {},
): TapCreateChargeRequest {
	const minor = parseTapRequestMoney(input.totalAmount, "checkout");
	const currency = input.totalAmount.currency;
	// The plugin's checkout enforces this too; direct `./payments/server-client` calls rely on it here.
	const minimum = TAP_MINIMUM_AMOUNT_MINOR[currency as TapCurrency];
	if (minor < minimum) {
		throw rejectedInput(
			"AMOUNT_BELOW_MINIMUM",
			`checkouts need at least ${minimum} minor units of ${currency}`,
		);
	}
	const reference = input.orderReferenceId?.trim();
	if (!reference) throw rejectedInput("REFERENCE_ID_REQUIRED", "orderReferenceId is required");
	if (reference !== input.orderReferenceId || reference.length > MAX_REFERENCE_LENGTH) {
		throw rejectedInput(
			"REFERENCE_ID_REQUIRED",
			`orderReferenceId must be trimmed and at most ${MAX_REFERENCE_LENGTH} characters (Tap's reference.order limit)`,
		);
	}
	// Tap trims `reference.idempotent`, so an untrimmed key could never match its own echo.
	if (!input.idempotencyKey?.trim() || input.idempotencyKey !== input.idempotencyKey.trim()) {
		throw rejectedInput(
			"CHECKOUT_CREATION_FAILED",
			"idempotencyKey is required and must be trimmed",
		);
	}
	const metadata =
		input.metadata === undefined ? undefined : tapMetadataSchema.safeParse(input.metadata);
	if (metadata && !metadata.success) {
		throw rejectedInput(
			"CHECKOUT_REJECTED",
			"metadata keys must be 1-249 characters and values at most 999",
			validationCause(metadata.error),
		);
	}
	const reserved = Object.keys(metadata?.data ?? {}).find((key) =>
		key.startsWith(TAP_RESERVED_METADATA_PREFIX),
	);
	// The key is merchant input and can hold anything (a URL, a credential): the message names the
	// prefix only (review round 11, important 3).
	if (reserved !== undefined) {
		throw rejectedInput(
			"CHECKOUT_REJECTED",
			`a metadata key uses the reserved prefix ${TAP_RESERVED_METADATA_PREFIX}`,
		);
	}
	const providerData =
		input.providerData === undefined
			? undefined
			: tapCheckoutDataSchema.safeParse(input.providerData);
	if (providerData && !providerData.success) {
		throw rejectedInput(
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

/**
 * The lifetime the create request asked for, read back from the charge's metadata (see
 * `TAP_EXPIRY_METADATA_KEY`): `null` when the charge records none, `undefined` when the record is
 * unreadable (the deadline is then unknown).
 */
function recordedExpiryMinutes(charge: TapCharge): number | null | undefined {
	const recorded = charge.metadata?.[TAP_EXPIRY_METADATA_KEY];
	if (recorded === undefined || recorded === null) return null;
	const minutes =
		typeof recorded === "string" && /^\d{1,2}$/.test(recorded) ? Number(recorded) : NaN;
	return minutes >= TAP_HOSTED_EXPIRY_MINUTES.min && minutes <= TAP_HOSTED_EXPIRY_MINUTES.max
		? minutes
		: undefined;
}

/** `transaction.expiry` in milliseconds: `null` when absent, `undefined` when unreadable. */
function responseExpiryMs(charge: TapCharge): number | null | undefined {
	const expiry = charge.transaction?.expiry;
	if (expiry == null) return null;
	const period = expiry.period;
	if (typeof period !== "number" || !Number.isFinite(period) || period <= 0) return undefined;
	const unit = expiry.type?.toUpperCase() ?? "MINUTE";
	const unitMs = unit === "MINUTE" ? 60_000 : unit === "HOUR" ? 3_600_000 : undefined;
	return unitMs === undefined ? undefined : period * unitMs;
}

/**
 * When the hosted page stops accepting payment: `transaction.created` plus the shortest lifetime
 * known for the charge. Every trusted source counts and the earliest wins, so no source can extend
 * a deadline another one set:
 *
 * - `requestedMinutes`, the lifetime the create request just sent (only `createCheckout` knows it).
 *   A replay asking for longer than the original charge recorded never lengthens it.
 * - The lifetime the original create request recorded on the charge's metadata
 *   (`TAP_EXPIRY_METADATA_KEY`). It applies even when Tap's response omits `transaction.expiry`.
 * - `transaction.expiry` from the response.
 * - Tap's documented 30-minute default, only when none of the above is known.
 *
 * A later read that lost both the record and the response expiry (Tap lets merchants edit charge
 * metadata) falls back to the default, which can be later than a deadline an earlier read reported.
 * The plugin keeps the earliest deadline any read reported for the order (`earlierExpiry`) and
 * gates the page on it, so such a read never extends the deadline it holds.
 *
 * Undefined when the deadline is not known: no usable creation time, an expiry that is present but
 * unreadable (an unknown unit, a non-positive period), an unreadable record, or a deadline outside
 * the range of a JavaScript date.
 */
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

// ---------------------------------------------------------------------------------------------
// Charge → order state
// ---------------------------------------------------------------------------------------------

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

/**
 * Method, brand, and last four digits from `source.payment_method` and `card`. Spaces and hyphens
 * read as underscores, so `Benefit Pay` and `APPLE-PAY` map like `BENEFIT_PAY` and `APPLE_PAY`.
 */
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

/** Tap's result message and code, e.g. `Failed, Unspecified Failure (408)`. */
export function tapResponseText(
	response:
		| { code?: string | number | null | undefined; message?: string | null | undefined }
		| null
		| undefined,
): string | undefined {
	// Free text from the gateway: it reaches the persisted `failureReason`, attempts, logs and
	// error messages, so URLs and credential patterns (`Bearer …`, `sk_live_…`) are scrubbed.
	const message = response?.message ? scrubDiagnosticText(response.message).trim() : undefined;
	// A code that is not a short plain one (a key, a URL from a malformed answer) is left out rather
	// than appended verbatim (review round 12, nit 2).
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

/** The earliest and latest creation times read as sane: from 2000 to 2100, in epoch milliseconds. */
const TAP_CREATED_MIN_MS = Date.UTC(2000, 0, 1);
const TAP_CREATED_MAX_MS = Date.UTC(2100, 0, 1);

/**
 * A Tap refund's top-level `created` (epoch milliseconds, a string or a number) as ISO 8601, for
 * `PaymentMoneyOperation.createdAt`. Undefined when absent or when it does not read as a sane epoch
 * in milliseconds (a value in seconds reads as 1970 and is refused). Detail reads, create replies,
 * replays, webhooks and embedded copies carry it; list rows are documented to, but no fixture shows
 * it, and the schemas allow it to be missing.
 */
export function tapCreatedAt(value: TapTimestamp | null | undefined): string | undefined {
	if (value === null || value === undefined) return undefined;
	const ms = typeof value === "number" ? value : Number(value);
	if (!Number.isSafeInteger(ms) || ms < TAP_CREATED_MIN_MS || ms >= TAP_CREATED_MAX_MS)
		return undefined;
	return new Date(ms).toISOString();
}

/**
 * The creation time the copies of one refund agree on, as an operation spread. Copies that state
 * no `created` are left out; when the ones that state it disagree (or one is not a sane epoch), the
 * time is absent: no copy can be preferred.
 */
function agreedCreatedAt(
	copies: ReadonlyArray<{ created?: TapTimestamp | null | undefined }>,
): Pick<PaymentMoneyOperation, "createdAt"> {
	const stated = copies.filter((copy) => copy.created !== null && copy.created !== undefined);
	const values = new Set(stated.map((copy) => tapCreatedAt(copy.created)));
	const [createdAt] = values;
	return values.size === 1 && createdAt !== undefined ? { createdAt } : {};
}

/**
 * One refund as a money operation. `reference` and `requestKey` (the refund's
 * `reference.idempotent`) are present only on full refund objects: embedded ones carry neither. The
 * whole ID must be a well-formed Tap refund ID (`isTapNativeId`): it becomes the operation's native
 * ID, at every entry point (reads, mutation replies, webhooks; review round 13, important 5).
 *
 * A `requestKey` read from refund data is marked `requestKeyAttribution: "observed"`: a copy states
 * the key, but nothing confirmed it. Promote it to `"confirmed"` only at a verified boundary, such as
 * `findRefund`'s `found` answer or the direct reply to the request that carried the key.
 */
export function fromTapRefund(
	refund: TapRefund,
	expectedCurrency?: PaymentCurrency,
): PaymentMoneyOperation {
	if (!isTapNativeId(refund.id, "refund")) {
		throw providerError("the refund's ID is not a Tap refund ID");
	}
	if (tapSignedObject(refund) !== "refund") {
		throw providerError(
			`${String(refund.id)} is not a refund (object ${JSON.stringify(refund.object)})`,
			refund,
		);
	}
	const currency = requireTapCurrency(refund.currency);
	if (expectedCurrency !== undefined && currency !== expectedCurrency) {
		throw providerError(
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

/**
 * The merchant reference and idempotency key a full refund object recorded. Round 28 (adapter
 * important 3): a key read from data is only observed (`PaymentMoneyOperation.requestKeyAttribution`):
 * a refund object, a list row or a charge's summary on its own cannot rule out another claimant of the
 * key, so the public mappers never hand an adapter author a key the engine would read as confirmed.
 * The built-in provider promotes a key explicitly where it verified its owner (the refund POST's own
 * reply, a lookup's confirmed owner, a sibling discovery positively identified).
 */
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

/**
 * Whether a copy of a refund agrees with `read`'s keys (`reference.idempotent`, `reference.merchant`;
 * round 21, adapter blocker 4): a key the copy does not state is no disagreement, so a summary entry
 * that omits its references is neutral; a key it states must be the read's. Round 22 (adapter
 * blockers 3 and 4): every copy that supplies a booked final state is compared this way before a key
 * is attributed, in the mapping as in the provider's discovery.
 */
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

/**
 * `operation` without the keys a disputed copy contradicts (`reference`, `requestKey`), and without
 * the key's attribution, which means nothing once the key is gone.
 */
function withoutIdentity(operation: PaymentMoneyOperation): PaymentMoneyOperation {
	const {
		reference: _reference,
		requestKey: _requestKey,
		requestKeyAttribution: _attribution,
		...rest
	} = operation;
	return rest;
}

/** The mode `charge`'s objects must state: the key's when known, else the charge's own. */
function expectedLiveMode(charge: TapCharge, liveMode: boolean | undefined): boolean | undefined {
	return liveMode ?? (typeof charge.live_mode === "boolean" ? charge.live_mode : undefined);
}

/**
 * Why an entry of `charge.refunds.refund[]` cannot be booked on its own word: it names another
 * parent (`charge_id`), or states a `live_mode` that contradicts the key's (`liveMode`; the
 * charge's own when that is not known). Undefined when nothing it states contradicts the charge.
 * The provider resolves such an entry through the refund's own `GET /v2/refunds/:id`; without a
 * consistent read it is withheld.
 */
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

/**
 * Whether a charge's own entry of a refund is individually credible as that charge's refund in its
 * currency (rounds 18 to 23): it names no other parent or mode (`tapEmbeddedRefundConflict`), its
 * summary agrees with its refund ID and the charge's currency (`tapEmbeddedRefundContradiction`), and
 * it reports no other merchant. The provider's discovery and refund search and the mapping's key
 * comparison all use this one test (round 23, adapter important 1 and blocker 3), so an entry in
 * another currency or of another object never disputes, or claims, a key on one path while another
 * path ignores it.
 */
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

/** `full`, when it is a refund of `charge` in `currency` and the expected mode, else undefined. */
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
	/** The configured sub-merchant (`FromTapChargeOptions.merchantId`). */
	merchantId: string | undefined;
	/** Opposite final states the provider's discovery found (`opposedRefundClaims`). */
	opposed: ReadonlyMap<string, number>;
}

// The ownership rule lives beside the webhook projection, which applies it before it discards the
// merchant (round 20, adapter important 3); the mapping and the provider reuse it from here.
export { isForeignTapMerchant, reportedTapMerchant } from "./webhook";

/** What the charge's refunds come to, before the charge's own money is checked against them. */
interface RefundMapping {
	operations: PaymentMoneyOperation[];
	/** IDs left out on the evidence (see `embeddedRefundOperations`). */
	withheld: string[];
	/**
	 * IDs whose embedded entry and listed copy agree on the amount but not on a state that is not
	 * final (`pending` beside `unknown`), with no individual read to settle it: booked in the state
	 * that keeps the money reserved (`reservedRefundState`), and the snapshot is incomplete
	 * (`"scope"`). A final state beside a pending one is not here: states only move forward, so the
	 * final one is booked (round 16, engine item 4).
	 */
	unsettled: string[];
	/**
	 * IDs whose embedded entry and listed copy show opposite final states (settled in one, failed in
	 * the other: round 16, adapter important 8), with no individual read to settle it: booked as
	 * `pending`, keeping the money reserved, and the snapshot is a `"gap"`: either the money is missing
	 * or it is wrongly reserved.
	 */
	contradicted: string[];
	/**
	 * IDs booked without their keys because a charge entry states another key than the full copy
	 * (round 22, adapter blockers 3 and 4: `tapEntryKeysAgree`): the amount and state stand under the
	 * native ID, no request is credited with them, and the snapshot is a `"gap"`.
	 */
	keysDisputed: string[];
	/**
	 * Unsettled or contradicted IDs where either copy says the refund succeeded, with that amount:
	 * the money the provider claims moved, which the capture must still cover.
	 */
	claimedMinor: Map<string, number>;
	/** IDs of operations built from the refund's own read (`verifiedRefundIds`), not a list copy. */
	detailIds: Set<string>;
	/**
	 * IDs that entries of this charge list more than once: a money discrepancy, raised once the
	 * whole observation is mapped so it carries every sibling's money (review round 11, blocker 1).
	 */
	duplicates: string[];
	/** The money the duplicated entries (and a verified read of the same ID) report. */
	duplicateEvidence: ObservedMoneyOperation[];
	/**
	 * Refund IDs this charge's ownership is established for, whatever else is contested about them:
	 * an embedded entry that names no other parent or mode (`tapEmbeddedRefundConflict`), withheld
	 * or not, and a withheld listed row that names this charge. Booked operations are attributable
	 * on their own. An ID whose every copy names another charge or mode is not: the refund was
	 * never shown to be this charge's (review round 12, blocker 1).
	 */
	attributable: Set<string>;
	/** Refund records whose ID is not a Tap refund ID (`isTapNativeId`): never booked or named. */
	unreadable: UnreadableRefunds;
	/**
	 * The successes new refunds nothing identifies claim (`FromTapChargeOptions.unidentifiedRefundClaims`,
	 * round 20, adapter blocker 1), by ID: money Tap says moved with no operation behind it. Counted in
	 * the refunded total and reported as unexplained money, never booked or carried as evidence.
	 */
	unidentified: Map<string, number>;
}

/**
 * Refund records of this charge whose ID is not a well-formed Tap refund ID (review round 12,
 * nit 3). Their IDs are never booked, named in a discrepancy or quoted in a reason; what they claim
 * is still kept: the snapshot is incomplete, a success an embedded entry or a listed row claims
 * counts in the refunded total and the excess check (review round 13, important 4), and a repeated
 * entry is a duplicate.
 */
interface UnreadableRefunds {
	/** Distinct embedded IDs of this charge (no other parent or mode) that are unreadable. */
	embedded: number;
	/**
	 * Distinct listed IDs naming this charge whose ID is unreadable and that no entry of this charge
	 * carries (such an entry decides for it).
	 */
	listed: number;
	/**
	 * The successes those embedded entries and listed rows claim, each distinct ID once: money Tap
	 * says moved without an operation this snapshot can name.
	 */
	claimedMinor: number;
	/**
	 * The largest valid success any copy of each unreadable ID claims, embedded and listed copies
	 * together (review round 14, adapter important 4): `claimedMinor` is their sum, so one claim
	 * counts once whatever the order or location of its copies.
	 */
	claims: Map<string, number>;
	/** Whether this charge lists one of those IDs more than once. */
	duplicated: boolean;
	/**
	 * Distinct listed IDs naming this charge whose ID is unreadable and whose every copy reports another
	 * merchant (round 20, adapter important 2): another merchant's money, never counted or claimed. The
	 * snapshot names them as a gap only.
	 */
	foreign: number;
}

/**
 * The live refund money an observation established (`PaymentProviderError.evidence`): every mapped
 * refund operation with a positive amount that did not fail, from its own read (`detail`) or a list
 * or embedded copy (`list`); the success one copy claims for a refund kept reserved on copies that
 * disagree; and the copies of a duplicated ID. A withheld entry established nothing and is left out.
 */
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

/**
 * The refund IDs a money discrepancy of this observation names (`PaymentProviderError.refundIds`):
 * every refund operation it maps, in any state, every duplicated or unsettled ID, and every
 * attributable ID (`RefundMapping.attributable`), withheld ones included. The engine's block then
 * needs each of them read again before it clears: a later read of the triggering refund alone
 * cannot clear a block while a withheld sibling of this charge still holds money (review round 12,
 * blocker 1). All three exits use it, so they name the same refunds. Evidence stays narrower
 * (`refundEvidence`): a withheld amount is disputed, so it is named but carries no money.
 */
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

/** Whether a refund state is final: the refund settled or failed. */
function isFinalRefundState(state: PaymentRefundState): boolean {
	return state === "succeeded" || state === "failed";
}

/**
 * The state of a refund whose two copies disagree, keeping its money reserved: `unknown` when either
 * copy says so, otherwise `pending`. Used for opposite final states (one would finalize money a
 * fresher read may still fail, the other would release it) and for two states that are not final.
 */
function reservedRefundState(a: PaymentRefundState, b: PaymentRefundState): PaymentRefundState {
	if (a === b) return a;
	return a === "unknown" || b === "unknown" ? "unknown" : "pending";
}

/**
 * The state to book for a refund whose embedded entry and listed copy may disagree (round 16,
 * engine item 4): the same state when they agree; the final one when only one is final (a refund's
 * state only moves forward, so a copy still pending lags the one that settled or failed); otherwise
 * the reserving state (`reservedRefundState`).
 */
function copiedRefundState(a: PaymentRefundState, b: PaymentRefundState): PaymentRefundState {
	if (a === b) return a;
	if (isFinalRefundState(a) !== isFinalRefundState(b)) return isFinalRefundState(a) ? a : b;
	return reservedRefundState(a, b);
}

/**
 * The live money each copy of a duplicated ID reports, as list evidence. A copy that would be
 * withheld on its own (its `object` contradicts its refund ID, or it is in another currency:
 * `tapEmbeddedRefundContradiction`) establishes nothing because another copy exists, and a copy
 * whose amount cannot be read reports nothing (review round 13, important 6).
 */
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

/**
 * `charge.refunds.refund[]` as operations. An embedded entry has no references, so its money is
 * associated with a request only through the full object of the same refund, and only when both
 * describe the same refund. Entries are grouped by ID first, and ownership is decided before
 * anything else (review round 10, important 6):
 *
 * - An entry that names another parent or contradicts the mode (`tapEmbeddedRefundConflict`) is
 *   never an entry of this charge: it is never counted and never makes a duplicate, whatever else
 *   is known about the ID (review round 11, important 4).
 * - A full object the provider read with the refund's own `GET /v2/refunds/:id` and checked against
 *   this charge (`verified`) is authoritative: it stands for the ID once, amount, state and keys,
 *   whatever an embedded copy says about its parent, mode, currency or amount.
 * - Otherwise an ID with both an entry that contradicts the charge and one of this charge is
 *   withheld: its copies contradict each other.
 * - The same ID listed twice by entries of this charge (with or without a verified read) is a money
 *   discrepancy, carrying that ID. It is raised after every other ID is mapped, so it carries their
 *   money too (`duplicates`).
 * - An entry the provider found contested (`withheld`: the refund list showed the ID under another
 *   parent, in another currency, with an object that contradicts it, or as copies that disagree)
 *   is withheld without such a read, whatever else is known about it.
 * - A listed full object of the same amount lends the entry its merchant reference and request key.
 *   When the two disagree on the state, the provider tries the refund's own read first. Without one,
 *   a final state beside a pending one is booked as final (a refund that settled between the two
 *   reads: states only move forward, round 16); opposite final states keep the money reserved
 *   (`reservedRefundState`) and are reported `contradicted`, a gap; two states that are not final
 *   keep it reserved too and are reported `unsettled`, a scope.
 *   One that disagrees on amount, currency, parent or mode contradicts the entry, so the entry is
 *   withheld rather than credited to either version: an embedded amount is never combined with
 *   another refund's key.
 * - An entry of this charge whose summary contradicts its refund ID or the charge (its `object`,
 *   its currency: `tapEmbeddedRefundContradiction`) is withheld without a verified read, never a
 *   mapping error that makes the whole charge unreadable (review round 12, contradictory summaries).
 *   An entry whose ID is not a refund ID at all (the charge's own ID, say) still throws.
 * - An entry with no full object counts on its own, without keys.
 *
 * A withheld entry reports nothing, not even a reservation; the refund it describes is booked once
 * a consistent read shows it. Its ID is returned in `withheld`, so the snapshot says it is
 * incomplete. Every ID of this charge, withheld or not, is `attributable`: the marked exits of
 * `fromTapCharge` name it (review round 12, blocker 1).
 *
 * An entry whose ID has the refund prefix but is not a well-formed Tap refund ID (`isTapNativeId`)
 * is never booked or named (`unreadable`): the snapshot is incomplete, a success it claims counts in
 * the refunded total and the excess check, and a repeated one is a duplicate (review round 12,
 * nit 3).
 */
function embeddedRefundOperations(
	charge: TapCharge,
	currency: TapCurrency,
	evidence: RefundEvidence,
): RefundMapping {
	const groups = new Map<string, TapEmbeddedRefund[]>();
	const unreadable = new Map<string, TapEmbeddedRefund[]>();
	for (const refund of charge.refunds?.refund ?? []) {
		// Positive refund identity, as for a capture: a refund ID. An entry carrying the charge's own
		// ID (or another object's) is not a refund to count. One whose summary contradicts that ID
		// (its `object`, its currency) is a refund of this charge whose copy cannot be booked: it is
		// withheld below unless its own read settles it (review round 12, contradictory summaries).
		if (tapObjectFromId(refund.id) !== "refund") {
			throw providerError(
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
	// An entry naming another parent or mode, or another merchant (round 19, adapter blocker 2: on
	// every mapping, the checkout's create response and replay included), is not this charge's own:
	// its ID is withheld below, and the engine's next read settles it through the refund's own read.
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
		// The charge lists it as its own: every marked exit names it, withheld or not.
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
		// Opposite final states among the attributable copies (round 19, adapter blocker 5): one pending,
		// `disputed` operation at the largest individually attributable success, built before the
		// ordinary copy matching below can withhold it on an amount the claim does not share.
		// Only the charge's own entry counts (round 20, adapter blocker 2): an entry reporting another
		// merchant or parent is excluded from the claim, never a reason to drop it.
		// A charge entry that supplies the booked state at the booked amount and states another key than
		// the full copy disputes the attribution (round 22, adapter blockers 3 and 4), whichever copy the
		// state came from: the money stands under its native ID without the keys, and the snapshot is a
		// gap. An entry that states no key is neutral, and one in another state or amount supplies
		// nothing the operation books. Only a credible entry compares (round 23, adapter important 1:
		// `tapCredibleEntry`, discovery's test): a summary of another object or currency supplies
		// nothing, so it never vetoes a key the refund's own copies verified.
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
			// The refund's own read stands for it; its creation time only where the copies agree.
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
			// Neither copy's state is booked: opposite final states, or two states that are not final.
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
		// Every copy names another charge or mode: no evidence about this charge, as above.
		if (owned.length === 0) continue;
		mapping.unreadable.embedded += 1;
		// The repeat stays a duplicate (a discrepancy); its money is the largest valid success once.
		if (owned.length > 1) mapping.unreadable.duplicated = true;
		mapping.unreadable.claims.set(id, largestClaim(owned, currency));
	}
	return mapping;
}

/**
 * The largest success any of `copies` claims in `currency`, or 0: a copy counts only when it
 * succeeded, its summary does not contradict its refund ID or the currency, and its amount reads. An
 * unreadable refund ID cannot be read on its own, so copies that disagree are never settled; the
 * largest claim keeps the refunded total from falling short of what Tap says moved, once.
 */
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

/**
 * Why an embedded entry's summary cannot be booked although it names this charge: its `object`
 * contradicts its refund ID, or it states another currency than the charge's. Undefined when
 * neither applies. The provider settles such an entry through the refund's own read (review round
 * 12, contradictory summaries); without a consistent read it is withheld, never booked or dropped.
 */
export function tapEmbeddedRefundContradiction(
	entry: TapEmbeddedRefund,
	chargeCurrency: string,
): string | undefined {
	if (tapSignedObject(entry) !== "refund") return "its summary's object contradicts its refund ID";
	if (entry.currency && entry.currency !== chargeCurrency)
		return "its summary is in another currency";
	return undefined;
}

/**
 * The success the listed copies of one unreadable refund ID claim for this charge (review round 13,
 * important 4). A copy counts only when nothing it states contradicts the charge: a refund
 * `object`, this charge as parent, no other mode, the charge's currency. Identical copies are one
 * record; copies that disagree cannot be settled by a read (the ID cannot be read), so the largest
 * success any of them claims is kept: the refunded total then never falls short of what Tap says
 * moved, and an excess still raises a discrepancy. A copy whose amount cannot be read claims nothing.
 */
function unreadableListedClaim(
	rows: readonly TapRefund[],
	charge: TapCharge,
	currency: TapCurrency,
	liveMode: boolean | undefined,
): number {
	const expected = expectedLiveMode(charge, liveMode);
	let claimed = 0;
	for (const row of rows) {
		// A refund `object`: agreeing with a refund-prefixed ID, or stated outright beside an ID with
		// no recognisable prefix at all (round 16, adapter important 4); never an ID naming another
		// kind of object.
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

/**
 * Refund operations from `charge.refunds.refund[]` (see `embeddedRefundOperations`), plus refunds
 * found through the refund API that the charge does not list yet. Discovery only adds: a refund
 * the charge lists is decided by its entry, and nothing is ever removed. `discovered` holds one
 * body per ID; should it hold two, a verified body wins over any other copy, wherever it sits.
 * `withheld` lists every ID left out on the evidence (embedded entries withheld, and discovered
 * refunds named in `withheldRefundIds`).
 *
 * A discovered row whose ID is not a Tap refund ID is never booked or named. Every copy of such an
 * ID is judged together: when one names this charge and no entry of this charge carries the ID, it
 * is counted as an unreadable listed refund (the snapshot is incomplete) and its claimed success
 * counts like an embedded one (`unreadableListedClaim`, review round 13, important 4). When an
 * entry of this charge carries the ID too, the ID's claim is the largest valid success across the
 * embedded and listed copies, once (review round 14, adapter important 4).
 *
 * `attributableRefundIds` (discovery's refunds listed on this charge, whatever else is contested
 * about them) join `attributable`, so every marked exit names them even when discovery left them
 * out (review round 13, blocker 2).
 */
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
	/** Copies whose ID is not a Tap refund ID, every copy of an ID together. */
	const unreadableRows = new Map<string, TapRefund[]>();
	/** Unreadable IDs naming this charge whose copies all report another merchant. */
	const foreignUnreadable = new Set<string>();
	for (const refund of discovered) {
		if (!isTapNativeId(refund.id, "refund")) {
			// Ownership before grouping (round 20, adapter important 2): a copy reporting another merchant
			// is that merchant's money, so it claims nothing here and never enters the refunded total.
			if (isForeignTapMerchant(refund, options.merchantId)) {
				if (refund.charge_id === charge.id) foreignUnreadable.add(refund.id);
				continue;
			}
			const rows = unreadableRows.get(refund.id);
			if (rows) rows.push(refund);
			else unreadableRows.set(refund.id, [refund]);
			continue;
		}
		// The first copy of an ID stays unless a later one is the verified read and the first is not.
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
	/** IDs an entry of this charge carries (no other parent or mode): the entry decides for them. */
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
		// An entry of this charge carries the ID: the entry counts it, and the listed copies join
		// its claim (the largest valid success once, wherever the copies sit: important 4).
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
			throw providerError(`refund ${refund.id} belongs to ${refund.charge_id}, not ${charge.id}`);
		}
		known.add(refund.id);
		mapping.operations.push(fromTapRefund(refund, currency));
		if (verified.has(refund.id)) mapping.detailIds.add(refund.id);
	}
	// Copies that showed opposite final states (round 17, engine blocker 3 and adapter blocker 3),
	// whichever sources they came from: the booked operation stays pending, its claimed success is
	// money the capture must still cover, and the snapshot is a gap. A withheld or duplicated ID books
	// nothing to keep pending.
	for (const [id, claim] of options.opposedRefundClaims ?? []) {
		const index = mapping.operations.findIndex(
			(operation) => operation.kind === "refunded" && operation.id === id,
		);
		const operation = mapping.operations[index];
		if (operation === undefined) continue;
		// Marked `disputed` (round 18, engine blocker 1): the engine keeps the claimed success reserved
		// and holds terminal callbacks until consistent evidence lifts the marker.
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
	// New refunds nothing identifies (round 20, adapter blocker 1): their claimed success is money with
	// no operation behind it, never an ID booked from contradictory list rows alone. An ID the mapping
	// books after all claims through its operation instead; an entry the mapping discarded or withheld
	// (another merchant's, another currency's: round 21, adapter blockers 5 and 6) books nothing, so
	// the claim stays unexplained.
	const booked = new Set(
		mapping.operations.filter((operation) => operation.kind === "refunded").map((op) => op.id),
	);
	for (const [id, claim] of options.unidentifiedRefundClaims ?? []) {
		if (claim <= 0 || !isTapNativeId(id, "refund") || booked.has(id)) continue;
		mapping.unidentified.set(id, Math.max(mapping.unidentified.get(id) ?? 0, claim));
		if (refundsNameCharge(discovered, id, charge.id)) mapping.attributable.add(id);
	}
	// Copies that disagree on the creation time leave it absent (review round 14, important 7).
	const undated = options.undatedRefundIds;
	if (undated !== undefined && undated.size > 0)
		mapping.operations = mapping.operations.map((operation) => {
			if (!undated.has(operation.id)) return operation;
			const { createdAt: _disputed, ...rest } = operation;
			return rest;
		});
	return mapping;
}

/**
 * The money refunds with an unreadable ID claim, for a marked exit's `unexplained`. Never counted
 * twice: such IDs are never booked, named or carried as evidence, and each distinct ID claims once.
 */
function unreadableMoney(mapping: RefundMapping): UnexplainedMoneyReport {
	const minor = unexplainedRefundMinor(mapping);
	return minor > 0 ? { refundMinor: minor } : {};
}

/**
 * The refunded money no operation of this snapshot names: unreadable IDs' claims and the claims of
 * new refunds nothing identifies (round 20, adapter blocker 1), each ID once.
 */
function unexplainedRefundMinor(mapping: RefundMapping): number {
	let minor = mapping.unreadable.claimedMinor;
	for (const claim of mapping.unidentified.values()) minor += claim;
	return minor;
}

/** Whether a discovered row of `id` names `chargeId`. */
function refundsNameCharge(rows: readonly TapRefund[], id: string, chargeId: string): boolean {
	return rows.some((row) => row.id === id && row.charge_id === chargeId);
}

/** At most this many refund IDs are named in an `incomplete` reason; the rest are counted. */
export const TAP_MAX_NAMED_REFUNDS = 5;

/**
 * `refund re_1` or `refunds re_1, …, re_5 and 20 more`: a short list for an `incomplete` reason or
 * a log line, naming at most `TAP_MAX_NAMED_REFUNDS` IDs.
 */
export function tapRefundIdPreview(ids: readonly string[]): string {
	const named = ids.slice(0, TAP_MAX_NAMED_REFUNDS).join(", ");
	const more =
		ids.length > TAP_MAX_NAMED_REFUNDS ? ` and ${ids.length - TAP_MAX_NAMED_REFUNDS} more` : "";
	return `${ids.length === 1 ? "refund" : "refunds"} ${named}${more}`;
}

/** Why a snapshot that withholds `ids` may be missing refunds. */
function withheldReason(ids: readonly string[]): string {
	return `${tapRefundIdPreview(ids)} withheld until a consistent read`;
}

/** Why a snapshot with unreadable refund IDs may be missing money; the IDs are never quoted. */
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

/** Why a snapshot that keeps `ids` reserved on contradicting states may be missing money. */
function unsettledReason(ids: readonly string[]): string {
	return `${tapRefundIdPreview(ids)} kept reserved: the charge and the refund list disagree on the state, and no individual read settled it`;
}

/** Why a snapshot that books `ids` without their keys may credit the wrong request. */
function keysDisputedReason(ids: readonly string[]): string {
	return `${tapRefundIdPreview(ids)} booked without ${ids.length === 1 ? "its" : "their"} request key: the charge's entry states another key than the full copy`;
}

/** Why a snapshot that keeps `ids` reserved on opposite final states may be missing money. */
function contradictedReason(ids: readonly string[]): string {
	return `${tapRefundIdPreview(ids)} kept reserved: copies of ${ids.length === 1 ? "it" : "them"} (the charge, the refund list, ${ids.length === 1 ? "its" : "their"} own read) show opposite final states`;
}

export interface FromTapChargeOptions {
	/** Clock for the hosted page's expiry check. */
	now?: () => Date;
	/**
	 * The page lifetime the create request sent, in minutes (see `tapRequestedExpiryMinutes`).
	 * Only `createCheckout` knows it first-hand; later reads use the charge's recorded copy. The
	 * earliest known lifetime wins (see `tapCheckoutExpiresAt`).
	 */
	requestedExpiryMinutes?: number | undefined;
	/**
	 * The secret key's mode (`live_mode`). An embedded refund stating the other mode is withheld.
	 * Without it, the charge's own `live_mode` is the reference.
	 */
	liveMode?: boolean | undefined;
	/**
	 * The configured sub-merchant (`TapOptions.merchantId`, round 19, adapter blocker 2). An embedded
	 * refund reporting another merchant is not this charge's own: it is withheld (the snapshot is a
	 * `"gap"`, so the engine reads again and settles it through the refund's own read), never booked
	 * or carried as evidence. Every mapping applies it, a checkout's create response or replay
	 * included. Without it, nothing is foreign.
	 */
	merchantId?: string | undefined;
	/**
	 * IDs of `discoveredRefunds` that are the refund's own `GET /v2/refunds/:id` copy, checked
	 * against this charge. Such a copy stands for the embedded entry of the same ID, even one that
	 * contradicts it (see `embeddedRefundOperations`).
	 */
	verifiedRefundIds?: ReadonlySet<string> | undefined;
	/**
	 * IDs the refund API contradicted (another parent, another currency, an object that contradicts
	 * the ID, or listed copies that disagree) and no consistent individual read resolved. Their
	 * embedded entries are withheld and nothing is booked for them until a later read settles them.
	 * A verified ID is never withheld. A snapshot that withholds anything is `incomplete`.
	 */
	withheldRefundIds?: ReadonlySet<string> | undefined;
	/**
	 * Refund IDs the provider's discovery saw listed on this charge (a row naming it, with a
	 * well-formed refund ID), whatever else is contested about them: copies that disagree, a read
	 * that failed, an embedded copy naming another parent. Every money discrepancy names them, so
	 * the engine's block needs each read again, even when discovery left the refund out of the
	 * snapshot; their disputed amounts carry no evidence (review round 13, blocker 2). An ID only
	 * another charge claims is never among them.
	 */
	attributableRefundIds?: ReadonlySet<string> | undefined;
	/**
	 * Refund IDs whose copies the provider read (listed rows, embedded entries, the refund's own
	 * read) state different creation times: their operations carry no `createdAt` (review round 14,
	 * adapter important 7).
	 */
	undatedRefundIds?: ReadonlySet<string> | undefined;
	/**
	 * Refund IDs whose copies the provider read (the charge's entry, list pages, the refund's own
	 * read) show opposite final states, with the success one of them claims, in minor units (round
	 * 17). Their operations are booked `pending`, keeping the money reserved, the claim counts against
	 * the capture, and the snapshot is a `"gap"`: no copy outranks another until a read settles it.
	 */
	opposedRefundClaims?: ReadonlyMap<string, number> | undefined;
	/**
	 * New refund IDs only the refund list shows whose listed copies show opposite final states, with
	 * the success they claim, in minor units, when nothing identifies the refund (round 20, adapter
	 * blocker 1): no entry of the charge carries the ID, the engine books no refund of that ID, and its
	 * own read was not made or did not confirm it. Nothing is booked under the ID: the claim counts in
	 * the refunded total with no operation behind it (unexplained money, which the engine holds as
	 * `discrepancy.unexplained`) and against the capture, and the provider reports the gap. An ID the
	 * charge embeds is booked through its entry instead.
	 */
	unidentifiedRefundClaims?: ReadonlyMap<string, number> | undefined;
	/**
	 * Why the provider's refund discovery may have missed refunds (a refund list that failed or
	 * stopped early, a refund it left out, a search's scope), each with its kind. Reported as the
	 * snapshot's `incomplete` and `incompleteKind`, together with this mapping's own reasons (a
	 * withheld entry, an unreadable ID, a refund summary above what it identifies, states the copies
	 * disagree on).
	 */
	incomplete?: readonly IncompleteNote[] | undefined;
	/**
	 * Why the refund list was not read to its end although nothing went wrong: more refunds than the
	 * provider reads in one call (round 15). Reported as `incompleteKind: "limit"`, unless the settled
	 * refunds this read identifies already add up to the capture: then no other refund can carry
	 * money (Tap refunds at most what was captured, and a settled refund never un-settles), so no money
	 * is omitted and the snapshot is complete.
	 */
	historyLimit?: string | undefined;
}

/**
 * The refunded total the charge's own refund summary states (`refunds.summary.refund_amount`), in
 * minor units, or undefined when there is none or it does not read as this charge's: an amount that
 * is not an exact decimal in the charge's currency, more than the charge's amount (round 15: an
 * impossible aggregate is corrupt data, not a sign of refunds still to read, whether or not a
 * remaining amount is stated), a `charge_amount` other than the charge's, a `refunded_count` that is
 * not a non-negative integer, or a remaining amount that does not equal the charge's amount less the
 * refunded one. Tap documents the shape (it misspells `remaing_amount`); no recording shows a
 * positive one.
 */
export function chargeRefundSummaryMinor(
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

/**
 * Why a snapshot is incomplete when the charge's refund summary (`chargeRefundSummaryMinor`) states
 * more refunded than the refunds this read identifies, or undefined. The summary is an aggregate
 * with no operation behind it: it never adds money, never becomes unexplained money (it would count
 * again the refunds it sums once they are identified), and only says that the refunds behind the
 * difference have not been read yet (review round 14, adapter important 1).
 */
function summaryReason(
	summaryMinor: number | undefined,
	identifiedMinor: number,
): string | undefined {
	if (summaryMinor === undefined || summaryMinor <= identifiedMinor) return undefined;
	return "the charge's refund summary reports more refunded than the refunds this read identifies";
}

/**
 * The diagnostic copy of a charge kept on an order snapshot's `raw` (round 14, adapter important
 * 2): its IDs, object, status, amounts, currency and mode, and each embedded refund's ID, status,
 * amount and currency. Nothing about the payer (contact details, name, card) or the merchant's
 * references: the engine never stores or returns `raw`, and nothing reads it but a developer.
 */
function tapObservedRaw(charge: TapCharge, liveMode: boolean | undefined): Record<string, unknown> {
	// Only this charge's own entries (round 15): an entry naming another parent or the other mode,
	// or contradicting the charge, is withheld from the snapshot and is not copied here either.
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

/**
 * The diagnostic copy of a refund a refund result (or its refusal) carries as `raw` (round 16,
 * adapter important 2): its ID, object, parent charge, amount, currency, status and mode. Never its
 * `reason` (free text a merchant or an operator wrote), its references, metadata, or the nested
 * charge Tap's create response embeds with the customer's and the cardholder's identity.
 */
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

/** Whether the charge is a Fawry payment: its source, or the method Tap reports. */
function isFawryCharge(charge: TapCharge): boolean {
	const method = charge.source?.payment_method?.trim().toUpperCase();
	return charge.source?.id === TAP_FAWRY_SOURCE_ID || method === "FAWRY";
}

/**
 * The canonical status of a charge or authorization's own outcome. VOID means two things on Tap.
 * On an authorization it is the documented successful release of the hold ("The authorized amount
 * is successfully voided", authorize response code 601): `voided`. On a charge it is listed among
 * failed payments ("ABANDONED, CANCELLED, FAILED, DECLINED, RESTRICTED, VOID, TIMEDOUT, UNKNOWN -
 * Payment failed", developers.tap.company/reference/charges), the charge response codes have no
 * VOID entry, and no charge void endpoint or CAPTURED → VOID transition is documented. A
 * charge-level VOID therefore proves a failed charge with no money moved: `declined`, with no void
 * operation. (A `voided` status without a void operation would make the plugin synthesize one
 * under the payment ID, the ID the capture uses.) A captured charge is reversed with a refund.
 */
function chargeOutcome(native: CanonicalStatus, object: "charge" | "authorize"): CanonicalStatus {
	return native === "voided" && object === "charge" ? "declined" : native;
}

/** Native statuses whose outcome Tap reports as failed but this adapter keeps open (`new`). */
const UNRESOLVED_OUTCOME_STATUSES: ReadonlySet<string> = new Set([
	"TIMEDOUT",
	"TIMED_OUT",
	"UNKNOWN",
]);

/** Whether the charge's outcome timed out or is unknown (`UNRESOLVED_OUTCOME_STATUSES`). */
function isUnresolvedOutcome(charge: TapCharge): boolean {
	return UNRESOLVED_OUTCOME_STATUSES.has(normalizeTapStatus(charge.status));
}

/**
 * The method a token-funded charge's source names, from `source.payment_method`: `card` for a card
 * scheme (`CARD_SCHEMES`, e.g. `MASTERCARD`), `mada` for mada, undefined for anything else (a
 * wallet, an unknown method) and for a source that is not a token (`object: "token"`, a `tok_` ID).
 * Tap's card guide funds 3-D Secure charges from tokens as well as from the hosted card source, and
 * the recorded hosted card charges report the payer's card token once the card is entered.
 */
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

/**
 * Whether the charge's source positively identifies a card-scheme card: a card token whose
 * `payment_method` is a card scheme (`tapTokenMethod` is `card`). A mada token is a card for the
 * page (`isTapTokenFundedCard`) but answers the mada method, not `card` (review round 12, card case;
 * review round 13, important 2).
 */
export function isTapCardTokenSource(charge: Pick<TapCharge, "source">): boolean {
	return tapTokenMethod(charge) === "card";
}

/**
 * Whether the charge is funded by a card token, card scheme or mada (`tapTokenMethod`): a payer's
 * card already selected, whose `PENDING` 3-D Secure page is actionable. This says nothing about
 * which method the merchant asked for (review round 13, important 2).
 */
export function isTapTokenFundedCard(charge: Pick<TapCharge, "source">): boolean {
	return tapTokenMethod(charge) !== undefined;
}

/**
 * Whether the charge is a card charge whose 3-D Secure page starts `PENDING`: on the hosted card
 * source, or on a token-funded card (`isTapTokenFundedCard`, mada included). Any other `PENDING`
 * source keeps its page withheld.
 */
function isCardSourceCharge(charge: TapCharge): boolean {
	return charge.source?.id?.trim() === TAP_METHOD_SOURCES.card || isTapTokenFundedCard(charge);
}

/** Whether the charge's native status has an actionable page (see `PAYABLE_NATIVE_STATUS`). */
function hasActionablePage(charge: TapCharge): boolean {
	const native = normalizeTapStatus(charge.status);
	if (native === PAYABLE_NATIVE_STATUS) return true;
	if (native === CARD_PENDING_STATUS) return isCardSourceCharge(charge);
	return native === IN_PROGRESS_STATUS && isFawryCharge(charge);
}

/**
 * The hosted page while the payer can still act on it: a status with an actionable page (see
 * `PAYABLE_NATIVE_STATUS`), and a known lifetime that has not run out. A charge without a usable
 * creation time or expiry has no known lifetime, so it gets no page. Tap flips an unpaid charge to
 * `ABANDONED` on its own, but the clock check keeps a lagging read from handing out a dead link.
 */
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

/**
 * Order state from a charge (`GET /v2/charges/:id`) or an authorization. A charge is one attempt,
 * so `providerOrderId` is the charge ID and a capture is the charge itself. Refunds come from
 * `charge.refunds.refund[]` and `discoveredRefunds` (full refund objects the charge may not list
 * yet); only `succeeded` ones count as refunded, while `pending` and `unknown` ones are reported
 * as operations for the plugin to reserve. `expiresAt` comes from `transaction.expiry` whatever
 * the status; `checkoutUrl` only while the page is still payable.
 *
 * Only refunds of this charge are evidence about its money: an embedded entry that names another
 * charge or the other mode (`tapEmbeddedRefundConflict`) is withheld, unmarked, and never turns an
 * uncaptured charge into a discrepancy (review round 9, important 8), nor two copies of it into a
 * duplicate (review round 10, important 6). The snapshot is `incomplete` when anything was withheld,
 * a refund was kept reserved on copies that disagree on its state, or the provider says its
 * discovery was partial (`FromTapChargeOptions.incomplete`).
 *
 * A money discrepancy (refunds on a charge that captured nothing, refunds beyond the capture, a
 * refund listed twice) names every refund attributable to this charge (`markedRefundIds`: booked,
 * duplicated, unsettled, and withheld ones of this charge, never a foreign-only ID), on all three
 * exits alike (`PaymentProviderError.refundIds`), so the engine's block requires each to be read
 * again (review round 10, blocker; review round 12, blocker 1), and carries the live money of every
 * refund the observation established, with its source (`evidence`), so a later read must account
 * for that money and a sibling pending refund is not forgotten (review round 11, blockers 1 and 2).
 * A withheld amount is disputed, so it is named without money. The duplicate check runs after the
 * whole observation is mapped.
 * `raw` is a minimal diagnostic copy (`tapObservedRaw`: IDs, statuses, amounts); `orderReferenceId`
 * and `requestKey` are read from the response itself.
 *
 * Each refund's `requestKey` is marked `requestKeyAttribution: "observed"` (`fromTapRefund`): the
 * charge's copies state the key, but nothing confirmed it. Promote it to `"confirmed"` only at a
 * verified boundary, such as `findRefund`'s `found` answer or the direct reply to the request that
 * carried the key.
 */
export function fromTapCharge(
	charge: TapCharge,
	discoveredRefunds: readonly TapRefund[] = [],
	options: FromTapChargeOptions = {},
): PaymentOrderState {
	const object = tapSignedObject(charge);
	// The same check the webhook verifier makes: the ID prefix names the object, and an `object`
	// that contradicts it (or a refund) is not a charge whose capture can be credited. The whole ID
	// must be well-formed: it becomes the capture's operation ID (review round 12, nit 3).
	if ((object !== "charge" && object !== "authorize") || !isTapNativeId(charge.id)) {
		throw providerError(
			`${String(charge.id)} is not a charge or authorization (object ${JSON.stringify(charge.object)})`,
			charge,
		);
	}
	const currency = requireTapCurrency(charge.currency);
	const totalMinor = tapAmountToMinor(charge.amount, currency);
	const reported = tapChargeStatusToCanonical(charge.status);
	const native = chargeOutcome(reported, object);
	// Positive charge identity: a captured authorization is not a capture (its capture is a new
	// `chg_` object), and nothing else may emit one.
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
	// Every exit below carries all the live money this observation established, not only the
	// operation that triggered it (review round 11, blockers 1 and 2), and names every refund
	// attributable to this charge, withheld ones included (review round 12, blocker 1).
	// Only an authorization's release is a void (see `chargeOutcome`): the observation saw that
	// money, so a marked exit names it with its amount like a refund sibling (review round 12,
	// blocker 1). A charge-level VOID is a failed charge and releases nothing.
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
	const [duplicate] = mapping.duplicates;
	if (duplicate !== undefined || unreadable.duplicated) {
		throw discrepancyError(
			duplicate !== undefined
				? `charge ${charge.id} lists refund ${duplicate} twice`
				: `charge ${charge.id} lists a refund twice`,
			charge,
			marked,
			evidence,
			voidIds,
			unreadableMoney(mapping),
		);
	}
	// An entry naming another charge or the other mode is no evidence that this charge was refunded;
	// an entry of this charge is, even when it is withheld for a contested copy.
	if ((marked.length > 0 || unreadable.embedded > 0) && !isCapturedCharge) {
		// Every refund of this charge is the inconsistency: the engine must read each one again.
		throw discrepancyError(
			`charge ${charge.id} has refunds but is ${charge.status}`,
			charge,
			marked,
			evidence,
			voidIds,
			unreadableMoney(mapping),
		);
	}
	// The successes entries with an unreadable ID claim are money Tap says moved: they count in the
	// total, which the snapshot's operations then fall short of (it is incomplete).
	let refundedMinor = unexplainedRefundMinor(mapping);
	for (const refund of refunds)
		if (refund.state === "succeeded") refundedMinor += refund.amountMinor;
	// A refund one copy reports succeeded is money Tap says moved, even while it is kept reserved.
	let claimedTotal = refundedMinor;
	for (const amount of claimedMinor.values()) claimedTotal += amount;
	if (claimedTotal > capturedMinor) {
		throw discrepancyError(
			`charge ${charge.id} refunds exceed the captured amount`,
			charge,
			marked,
			evidence,
			voidIds,
			unreadableMoney(mapping),
		);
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
	// Only an authorization's release is a void (see `chargeOutcome`); its `auth_` ID never names a
	// capture, since capturing an authorization creates a new `chg_` charge.
	if (native === "voided") {
		operations.push({ id: charge.id, kind: "voided", amountMinor: totalMinor, currency });
	}
	operations.push(...refunds);
	// A timed-out or unknown outcome stays `new` (see `tapChargeStatusToCanonical`), but Tap lists it
	// among failed payments with its own response code (801, 901), so the reason is kept: the merchant
	// sees why the charge has not settled, without a lifecycle change (review round 12, important 3).
	const failureReason =
		FAILURE_STATUSES.has(native) || isUnresolvedOutcome(charge)
			? tapResponseText(charge.response)
			: undefined;
	const orderReferenceId = charge.reference?.order?.trim();
	const expiresAt = tapCheckoutExpiresAt(charge, options.requestedExpiryMinutes);
	const checkoutUrl = payableCheckoutUrl(charge, status, expiresAt, options.now?.() ?? new Date());
	const paymentMethod = tapPaymentMethodDetails(charge);
	// On Tap the charge is the payment: once money moved or is held on it (captured, authorised, or
	// an authorization's hold released, like Moyasar's settled payment), it is reported as
	// `providerPaymentId` too. A charge-level VOID is a failed charge (see `chargeOutcome`): no money
	// moved, so like DECLINED it reports none, and a lookup by payment ID never finds it.
	const providerPaymentId =
		isCapturedCharge || native === "authorised" || native === "voided" ? charge.id : undefined;
	// What kind each reason is (round 15, `PaymentOrderState.incompleteKind`): an entry withheld, an
	// unreadable ID's claim, opposite final states and a summary above what the read identifies are
	// signs of money it does not list (`gap`); states that are not final and that the copies disagree
	// on keep the money reserved and omit none (`scope`); a history longer than the provider reads is
	// `limit`, unless the settled refunds identified already add up to the capture, so no other refund
	// can carry money. A summary above what a read cut at that bound identifies is explained by the
	// unread tail: `limit` too (round 16, engine item 3), never a gap that would refuse the audited
	// operator lift. The provider reports the bound only once its second read of the first page
	// confirmed the head; any change it saw is a gap of its own.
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
		// Diagnostics only: the routing fields above come from the response itself, so `raw` is a
		// minimal copy without the payer's identity or the merchant's references (`tapObservedRaw`).
		raw: tapObservedRaw(charge, options.liveMode),
	};
}

// ---------------------------------------------------------------------------------------------
// Webhook payload → canonical events
// ---------------------------------------------------------------------------------------------

function parseOrThrow<T>(schema: z.ZodType<T>, payload: unknown, what: string): T {
	const result = schema.safeParse(payload);
	if (!result.success)
		throw providerError(
			`malformed ${what} webhook payload`,
			undefined,
			validationCause(result.error),
		);
	return result.data;
}

/**
 * Maps a verified webhook payload (a charge, authorization, or refund object) to canonical events.
 * The plugin re-fetches before acting, because `hashstring` does not sign `charge_id`, metadata,
 * `reference.order`, or the embedded refunds. A refund's `orderId` is its unsigned `charge_id`, a
 * routing hint only: `resolveWebhookTarget` reads the authoritative parent charge.
 *
 * - Refund → one `refunded` event (any state) with `orderId` = the refund's `charge_id`.
 * - Captured charge → `captured` (capture ID = the charge ID) plus one `refunded` per listed refund.
 * - Unpaid or unresolved charge → `updated` with status `new`.
 * - Failed, abandoned/expired, cancelled/canceled, voided, authorized → the lifecycle event. A
 *   charge-level VOID is a failed charge → `declined`; only an authorization's VOID is `voided`.
 * - A charge status this adapter does not know → `updated` without a status, so the plugin
 *   re-fetches instead of refusing the delivery.
 * - Other Tap objects (invoices, …) → `unknown`. Malformed charges or refunds throw.
 */
export function toTapCanonicalEvents(
	delivery: Record<string, unknown>,
	/**
	 * The configured sub-merchant (`TapOptions.merchantId`, round 20, adapter important 3): the
	 * projection drops every embedded refund reporting another merchant, and a charge or refund that
	 * reports another merchant maps to `updated` alone, so no event carries another merchant's money.
	 */
	merchantId?: string,
): PaymentWebhookEvent[] {
	// Every event carries the minimal projection as `raw` (round 16, adapter important 1), whatever
	// copy the caller passed: never the payer's identity.
	const payload = tapWebhookProjection(delivery, merchantId);
	const object = tapSignedObject(payload);
	// Another merchant's charge or refund (round 20, adapter important 3): no money event. A re-fetch
	// of the order it names decides (the provider refuses another merchant's charge, and books no
	// refund of another merchant).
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
			// A charge-level VOID is a failed charge, not a reversal (see `chargeOutcome`).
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
