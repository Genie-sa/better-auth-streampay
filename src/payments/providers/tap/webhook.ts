import { createHmac, timingSafeEqual } from "node:crypto";
import { isRecord } from "../../core/guards";
import { parseJsonObject } from "../../core/json";
import { CURRENCY_MINOR_UNIT_EXPONENT, isPaymentCurrency } from "../../core/money";
import type { WebhookRequest } from "../../core/provider";
import type { PaymentVerifyWebhookResult } from "../../core/types";
import {
	isCredentialFieldName,
	isUrlValued,
	JWT_PATTERN,
	scrubDiagnosticDeep,
	scrubDiagnosticText,
} from "../http";
import {
	type FieldRule,
	INVALID_ID_MARKER,
	isBooleanValue,
	isCodeValue,
	isCurrencyCode,
	isDecimalAmount,
	isEpochMillis,
	isMinorUnits,
	isToken,
	marked,
	projectEntry,
	projectFields,
	routingText,
	textMatching,
} from "../projection";

/** Header carrying Tap's HMAC-SHA256 (hex) of the signed fields. */
export const TAP_HASHSTRING_HEADER = "hashstring";

/** Objects whose `hashstring` uses the charge/refund formula. Invoices use a different one. */
export const TAP_SIGNED_OBJECTS = ["charge", "authorize", "refund"] as const;
export type TapSignedObject = (typeof TAP_SIGNED_OBJECTS)[number];

/** The mode a secret key works in: true for `sk_live_…`, false for `sk_test_…`, else unknown. */
export function tapKeyLiveMode(secretKey: string): boolean | undefined {
	const key = secretKey.trim();
	if (key.startsWith("sk_live_")) return true;
	if (key.startsWith("sk_test_")) return false;
	return undefined;
}

/** ISO 4217 currencies with three decimal places. */
const THREE_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
	"BHD",
	"IQD",
	"JOD",
	"KWD",
	"LYD",
	"OMR",
	"TND",
]);
/** ISO 4217 currencies with no minor unit. */
const ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
	"BIF",
	"CLP",
	"DJF",
	"GNF",
	"ISK",
	"JPY",
	"KMF",
	"KRW",
	"PYG",
	"RWF",
	"UGX",
	"UYI",
	"VND",
	"VUV",
	"XAF",
	"XOF",
	"XPF",
]);

/**
 * Decimal places Tap uses when formatting amounts: the core currency table first, then the ISO 4217
 * three- and zero-decimal sets; anything else uses 2. The lookup ignores case, but the signed
 * message keeps the currency exactly as Tap sent it.
 */
export function tapCurrencyDecimals(currency: string): number {
	const code = currency.trim().toUpperCase();
	if (isPaymentCurrency(code)) return CURRENCY_MINOR_UNIT_EXPONENT[code];
	if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
	return ZERO_DECIMAL_CURRENCIES.has(code) ? 0 : 2;
}

/** Plain decimal text for a JSON number or numeric string, or null when it is not one. */
export function tapPlainDecimal(value: unknown): string | null {
	if (typeof value === "string") return /^\d+(\.\d+)?$/.test(value.trim()) ? value.trim() : null;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
	let text = String(value);
	// Exponent notation only appears for amounts no currency uses; fall back to fixed notation.
	if (/e/i.test(text)) text = value.toFixed(20).replace(/0+$/, "").replace(/\.$/, "");
	return /^\d+(\.\d+)?$/.test(text) ? text : null;
}

/**
 * Formats an amount with exactly `decimals` places using decimal arithmetic, rounding half up.
 * Tap stores amounts at the currency's precision, so rounding only matters for malformed input.
 */
export function formatTapDecimal(value: unknown, decimals: number): string | null {
	const text = tapPlainDecimal(value);
	if (text === null) return null;
	const [whole = "0", fraction = ""] = text.split(".");
	let digits = BigInt(`${whole}${fraction.slice(0, decimals).padEnd(decimals, "0")}`);
	if (fraction.length > decimals && Number(fraction[decimals]) >= 5) digits += 1n;
	const padded = digits.toString().padStart(decimals + 1, "0");
	if (decimals === 0) return padded;
	return `${padded.slice(0, -decimals)}.${padded.slice(-decimals)}`;
}

function signedText(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return null;
}

function optionalSignedText(value: unknown): string {
	return signedText(value) ?? "";
}

/** The object type a Tap ID names by its prefix (`chg_`, `auth_`, `re_`), or null. */
export function tapObjectFromId(id: unknown): TapSignedObject | null {
	if (typeof id !== "string") return null;
	if (id.startsWith("chg_")) return "charge";
	if (id.startsWith("auth_")) return "authorize";
	if (id.startsWith("re_")) return "refund";
	return null;
}

/**
 * A Tap object ID as this adapter admits it into operation IDs, evidence and log lines: a `chg_`,
 * `auth_` or `re_` prefix and a plain body of letters, digits, `_` and `-` (recorded IDs look like
 * `re_TS05A1620261941Fi990212576`). The prefix alone is not enough: a malformed answer or a caller
 * can put a private URL after it (review round 12, nits 1 and 3).
 */
const TAP_NATIVE_ID = /^(?:chg|auth|re)_[A-Za-z0-9_-]{1,124}$/;

/** Whether `id` is a well-formed Tap object ID (`TAP_NATIVE_ID`), of `object` when given. */
export function isTapNativeId(id: unknown, object?: TapSignedObject): id is string {
	if (typeof id !== "string" || !TAP_NATIVE_ID.test(id)) return false;
	return object === undefined || tapObjectFromId(id) === object;
}

/**
 * The signed object type, taken from the signed ID's prefix. `object` is not signed, and it picks
 * which `created` the hash covers, so a payload whose `object` disagrees with its ID is refused:
 * otherwise a signed refund body relabelled as a charge could verify against a forged
 * `transaction.created`.
 */
export function tapSignedObject(payload: Record<string, unknown>): TapSignedObject | null {
	const object = tapObjectFromId(payload.id);
	if (object === null) return null;
	if (payload.object !== undefined && payload.object !== null && payload.object !== object) {
		return null;
	}
	return object;
}

/** The `created` value Tap signs: `transaction.created` for charges, top-level `created` for refunds. */
function signedCreated(payload: Record<string, unknown>, object: TapSignedObject): string | null {
	if (object === "refund") return signedText(payload.created);
	return isRecord(payload.transaction) ? signedText(payload.transaction.created) : null;
}

/**
 * Builds the exact message Tap signs (sandbox-verified for charges and refunds):
 * `x_id{id}x_amount{amount}x_currency{currency}x_gateway_reference{reference.gateway}`
 * `x_payment_reference{reference.payment}x_status{status}x_created{created}`.
 * Missing references sign as empty strings. Returns null when a required field is absent.
 */
export function tapHashStringMessage(payload: Record<string, unknown>): string | null {
	const object = tapSignedObject(payload);
	if (object === null) return null;
	const id = signedText(payload.id);
	const currency = signedText(payload.currency);
	const status = signedText(payload.status);
	const created = signedCreated(payload, object);
	if (!id || !currency || !status || !created) return null;
	const amount = formatTapDecimal(payload.amount, tapCurrencyDecimals(currency));
	if (amount === null) return null;
	const reference = isRecord(payload.reference) ? payload.reference : {};
	return [
		`x_id${id}`,
		`x_amount${amount}`,
		`x_currency${currency}`,
		`x_gateway_reference${optionalSignedText(reference.gateway)}`,
		`x_payment_reference${optionalSignedText(reference.payment)}`,
		`x_status${status}`,
		`x_created${created}`,
	].join("");
}

/** Lowercase hex HMAC-SHA256 of the signed message, or null when the payload cannot be signed. */
export function computeTapHashString(
	payload: Record<string, unknown>,
	secretKey: string,
): string | null {
	const message = tapHashStringMessage(payload);
	if (message === null) return null;
	return createHmac("sha256", secretKey).update(message, "utf8").digest("hex");
}

export type TapHashStringVerification = { ok: true } | { ok: false; reason: string };

/** Constant-time check of a `hashstring` header against the payload. */
export function verifyTapHashString(
	payload: Record<string, unknown>,
	hashstring: string | null | undefined,
	secretKey: string,
): TapHashStringVerification {
	if (!secretKey.trim()) return { ok: false, reason: "no secret key to verify with" };
	if (!hashstring) return { ok: false, reason: `missing \`${TAP_HASHSTRING_HEADER}\` header` };
	const received = hashstring.trim().toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(received)) {
		return { ok: false, reason: `\`${TAP_HASHSTRING_HEADER}\` is not a SHA-256 hex digest` };
	}
	if (tapSignedObject(payload) === null) {
		return { ok: false, reason: "payload is not a signed Tap charge, authorize, or refund" };
	}
	const expected = computeTapHashString(payload, secretKey);
	if (expected === null) return { ok: false, reason: "payload is missing a field Tap signs" };
	if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(received, "hex"))) {
		return { ok: false, reason: `\`${TAP_HASHSTRING_HEADER}\` does not match the payload` };
	}
	return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// Payload hygiene
// ---------------------------------------------------------------------------------------------

const REDACTED = "[redacted]";
/**
 * Keys whose values are credentials, 3DS cryptograms, or tokens; dropped wherever they appear,
 * whatever their case.
 */
const SECRET_KEYS: ReadonlySet<string> = new Set([
	"authentication_token",
	"authentication_value",
	"cavv",
	"xid",
	"cryptogram",
	"token",
	"secret",
	"password",
	"api_key",
	"first_eight",
]);
/**
 * Whether a field's value is dropped as a secret: one of Tap's own (`SECRET_KEYS`) or an ordinary
 * credential or card-data name in any spelling (`isCredentialFieldName`: `Password`, `apiKey`,
 * `card_number`, …), which merchant metadata can carry by mistake (review round 12, important 4).
 */
function isSecretKey(key: string): boolean {
	return SECRET_KEYS.has(key.toLowerCase()) || isCredentialFieldName(key);
}
/**
 * URL fields, dropped at any depth whatever they hold (a string, an array, an object): any key
 * that is `url` or ends in `_url`. That covers the hosted payment page (`transaction.url`,
 * authorized by an embedded token), the plugin's return and notification routes (`redirect.url`,
 * `post.url`), whose opaque token sits in the path, and merchant metadata such as a signed
 * `receipt_url`, or a list of them. Matching the name rather than a list keeps a new bearer URL out
 * by default. Nothing reads them after sanitizing, so they are dropped, not trimmed. The one
 * exception is a field-error map (see `sanitizeFieldErrors`), where the key names a request field.
 */
const URL_FIELD = /(^|_)url$/i;
/** Metadata keys with this prefix are reserved for the plugin (see `TAP_EXPIRY_METADATA_KEY`). */
export const TAP_RESERVED_METADATA_PREFIX = "gcc_";

/**
 * Fields kept verbatim because routing and matching read them from a stored copy: object IDs (`id`,
 * `charge_id`, any `*_id`), Tap's `reference` identifiers (`order`, `idempotent`, `merchant`, …),
 * and the plugin's own `gcc_*` metadata. Every other string has its URLs redacted by value, whatever
 * its key: a merchant's `metadata.receipt` can hold a link whose opaque path is the credential.
 */
function isRoutingField(key: string, parentKey: string | undefined): boolean {
	if (key === "id" || key.endsWith("_id") || parentKey === "reference") return true;
	return parentKey === "metadata" && key.startsWith(TAP_RESERVED_METADATA_PREFIX);
}

/**
 * A field-error map: `errors` as an object at the top level of an error body, mapping request
 * fields to message lists (`{ "errors": { "url": ["is invalid"] } }`). Tap's own errors are an
 * array of `{ code, description }`, which the general rules cover; a map is kept for the gateways
 * and proxies that answer in this shape. Its keys name fields, so a URL-named key stays, but any
 * message that is a URL is dropped and a URL inside a message is redacted.
 */
function sanitizeFieldErrors(errors: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [field, messages] of Object.entries(errors)) {
		if (isSecretKey(field)) continue;
		const kept = fieldErrorMessages(messages);
		if (kept !== undefined) out[field] = kept;
	}
	return out;
}

function fieldErrorMessages(messages: unknown): unknown {
	if (typeof messages === "string") {
		return isUrlValued(messages)
			? undefined
			: scrubDiagnosticText(messages).replace(JWT_PATTERN, REDACTED);
	}
	if (Array.isArray(messages)) {
		return messages.flatMap((message) => {
			const kept = fieldErrorMessages(message);
			return kept === undefined ? [] : [kept];
		});
	}
	if (isRecord(messages)) return sanitizeFieldErrors(messages);
	return messages;
}

function sanitizeValue(
	value: unknown,
	parentKey: string | undefined,
	root = false,
	verbatim = false,
): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeValue(item, parentKey, false, verbatim));
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const [key, child] of Object.entries(value)) {
			if (isSecretKey(key)) continue;
			if (root && key === "errors" && isRecord(child)) {
				out[key] = sanitizeFieldErrors(child);
				continue;
			}
			if (URL_FIELD.test(key)) continue;
			// Single-use card tokens (`tok_…`) are spent, but never worth keeping.
			if (parentKey === "source" && key === "id" && typeof child === "string") {
				out[key] = child.startsWith("tok_") ? "tok_[redacted]" : child;
				continue;
			}
			out[key] = sanitizeValue(child, key, false, isRoutingField(key, parentKey));
		}
		return out;
	}
	if (typeof value === "string") {
		const text = value.replace(JWT_PATTERN, REDACTED);
		return verbatim ? text : scrubDiagnosticText(text);
	}
	return value;
}

/**
 * A copy of a Tap object that is safe to persist: no hosted-page, redirect or notification URL
 * (they carry bearer tokens), no 3DS authentication token or value, no card token, no 8-digit BIN,
 * no JWT-looking strings anywhere, and no URL or credential pattern (`Bearer …`, `sk_test_…`,
 * `password=…`) in any other string: a gateway's result message is free text (see `isRoutingField`
 * for the identifiers kept verbatim). Fields the adapter maps structurally are untouched.
 */
export function sanitizeTapPayload<T>(payload: T): T {
	return sanitizeValue(payload, undefined, true) as T;
}

/**
 * The copy of a Tap object an exception carries (its `body`). Nothing routes on it, so the fields
 * `sanitizeTapPayload` keeps verbatim for routing (`reference.order` and the other references,
 * `gcc_*` metadata) get the same URL and credential scrubbing as every other string: a merchant
 * can use a URL as its order reference. Routing and matching read the original response.
 */
export function tapDiagnosticPayload(payload: unknown): unknown {
	return scrubDiagnosticDeep(sanitizeTapPayload(payload));
}

/**
 * The metadata keys the plugin reads back from a charge: the requested page lifetime alone. Any other
 * key, the reserved prefix included, is left out (round 17, adapter important 4: an account webhook
 * also sees charges created outside the plugin, whose `gcc_*` keys are anyone's). Its value is kept
 * only in the domain the adapter reads (`tapRecordedExpiryMinutes`: one or two digits, as a string).
 */
const CONSUMED_METADATA: Readonly<Record<string, FieldRule>> = {
	gcc_expiry_minutes: textMatching(/^\d{1,2}$/),
};

/** A Tap object kind (`charge`, `refund`, `authorize`). */
const isObjectKind: FieldRule = textMatching(/^[a-z_]{1,32}$/);

/**
 * The ID of a Tap object the plugin does not sign or map (an invoice, a customer): a lower-case
 * prefix, `_`, and a body of letters, digits, `_` and `-`. No dot: a name or an email never passes.
 */
const OTHER_TAP_OBJECT_ID = /^[a-z]{2,10}_[A-Za-z0-9_-]{1,124}$/;

/**
 * A Tap object ID as a projection keeps it (round 19, adapter important 6; round 20, adapter
 * important 8): a signed object's ID (`chg_…`, `auth_…`, `re_…`) only in the native grammar the
 * mapping admits (`isTapNativeId`), and any other object's in `OTHER_TAP_OBJECT_ID`. Anything else (an
 * email, a name such as `re_Jane.Doe`) is stored as the invalid-ID marker, behind the object prefix it
 * started with when that is a signed object's (`re_[invalid id]`): the delivery is still recognized as
 * that object, and the mapping refuses its malformed ID as it refused the original.
 */
const isTapObjectId: FieldRule = marked(
	(value) =>
		typeof value === "string" &&
		(tapObjectFromId(value) === null ? OTHER_TAP_OBJECT_ID.test(value) : isTapNativeId(value)),
	(value) =>
		`${(typeof value === "string" && /^(?:chg|auth|re)_/.exec(value)?.[0]) || ""}${INVALID_ID_MARKER}`,
);

/** The `src_` and spent-token forms of a source ID (`isSourceId`). */
const SOURCE_ID = /^(?:src_[a-z0-9]{1,32}(?:[._][a-z0-9]{1,32}){0,4}|tok_\[redacted\])$/;

/**
 * A source ID in the forms Tap documents and the recordings show (round 20, adapter important 8): a
 * `src_` source whose name is lower-case letters and digits in segments joined by `.` or `_`
 * (`src_all`, `src_card`, `src_sa.mada`, `src_kw.knet`, `src_eg.fawry`, `src_apple_pay`), a spent
 * card token as the sanitizer redacts it (`tok_[redacted]`), or an authorization ID in the native
 * grammar (`auth_TS015320221616g5FJ0906442`; round 21, adapter nit 1: Tap's capture of authorized
 * funds names the authorization as the charge's source). Anything else (`customer_Jane.Doe`, an
 * `auth_` prefix with a dotted body) is the invalid-ID marker.
 */
const isSourceId: FieldRule = marked(
	(value) =>
		typeof value === "string" && (SOURCE_ID.test(value) || isTapNativeId(value, "authorize")),
	INVALID_ID_MARKER,
);

/**
 * What a projection keeps as the merchant of a charge or refund that reports another merchant than
 * the configured one (round 20, adapter important 3): a fixed marker, never the other merchant's ID.
 */
export const TAP_FOREIGN_MERCHANT_MARKER = "[another merchant]";

/**
 * The merchant a Tap object reports (`merchant.id`, a string or a number), trimmed, or undefined when
 * it states none. Tap's examples tell this account ID apart from the merchant's own refund reference
 * (`reference.merchant`), which never decides ownership.
 */
export function reportedTapMerchant(value: { [key: string]: unknown }): string | undefined {
	const merchant = value.merchant;
	if (typeof merchant !== "object" || merchant === null || Array.isArray(merchant))
		return undefined;
	const id = (merchant as { id?: unknown }).id;
	if (typeof id === "string") return id.trim() === "" ? undefined : id.trim();
	if (typeof id === "number" && Number.isFinite(id)) return String(id);
	return undefined;
}

/**
 * Whether a Tap object reports a merchant other than the configured one (round 18, adapter blocker 2;
 * round 19, adapter blocker 2: checked on every charge-to-order mapping; round 20, adapter important
 * 3: on every webhook projection too). Nothing is foreign when no merchant is configured, or when the
 * object states none.
 */
export function isForeignTapMerchant(
	value: { [key: string]: unknown },
	merchantId: string | undefined,
): boolean {
	if (merchantId === undefined) return false;
	const reported = reportedTapMerchant(value);
	return reported !== undefined && reported !== merchantId;
}

/** A merchant account ID as a projection keeps it (`merchantField`). */
const TAP_MERCHANT_ID = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The ownership a projection keeps (round 20, adapter important 3: the minimal ownership result, so a
 * stored or re-projected delivery is still judged against the configured merchant): `{ id }` with the
 * merchant the object reports, trimmed (`reportedTapMerchant`), when it is a plain account ID; the
 * invalid-ID marker for any other stated value (it never equals a configured merchant, so the object
 * counts as another merchant's); undefined when the object states none.
 */
function merchantField(value: unknown): Record<string, unknown> | undefined {
	if (!isRecord(value)) return undefined;
	if (isTapForeignMarked(value)) return { id: TAP_FOREIGN_MERCHANT_MARKER };
	const reported = reportedTapMerchant(value);
	if (reported === undefined) return undefined;
	return { id: TAP_MERCHANT_ID.test(reported) ? reported : INVALID_ID_MARKER };
}

/** One refund's money fields (`REFUND_RULES`) and its ownership (`merchantField`). */
function refundProjection(value: unknown): Record<string, unknown> | undefined {
	const fields = projectFields(value, REFUND_RULES);
	const merchant = merchantField(value);
	return fields === undefined && merchant === undefined
		? undefined
		: { ...fields, ...present("merchant", merchant) };
}

/** Whether a projection is another merchant's charge or refund (`TAP_FOREIGN_MERCHANT_MARKER`). */
export function isTapForeignMarked(payload: Record<string, unknown>): boolean {
	return isRecord(payload.merchant) && payload.merchant.id === TAP_FOREIGN_MERCHANT_MARKER;
}

/** The scalar fields of a charge's refund summary the mapping reads (`chargeRefundSummaryMinor`). */
const SUMMARY_RULES: Readonly<Record<string, FieldRule>> = {
	refund_amount: isDecimalAmount,
	charge_amount: isDecimalAmount,
	refunded_count: isMinorUnits,
	remaing_amount: isDecimalAmount,
	remaining_amount: isDecimalAmount,
};

/** The response's code alone, or undefined without a valid one (a provider message is free text). */
function responseCode(value: unknown): Record<string, unknown> | undefined {
	return projectFields(value, { code: isCodeValue });
}

/**
 * What the projection keeps in place of an expiry unit the adapter does not read (round 19, adapter
 * important 10): the reader treats it as unreadable, like the unit it replaces, so no deadline is
 * derived from a unit nobody understood, and the original text is never stored.
 */
const UNREAD_EXPIRY_UNIT = "unrecognized";

/**
 * `transaction.expiry` built from the two fields the adapter reads (`responseExpiryMs`): a positive
 * finite `period` and a unit `type` of `MINUTE` or `HOUR` (any case; another unit is kept as
 * `UNREAD_EXPIRY_UNIT`). Anything else in the object is never copied (round 18, adapter important 2).
 */
function expiryFields(value: unknown): Record<string, unknown> | undefined {
	return projectFields(value, {
		period: (period) => typeof period === "number" && Number.isFinite(period) && period > 0,
		type: marked(textMatching(/^(?:minute|hour)$/i), UNREAD_EXPIRY_UNIT),
	});
}

/** `transaction`: its creation time and its expiry (`expiryFields`), nothing else. */
function transactionFields(value: unknown): Record<string, unknown> | undefined {
	if (!isRecord(value)) return undefined;
	const out: Record<string, unknown> = {
		...(projectFields(value, { created: isEpochMillis }) ?? {}),
		...present("expiry", expiryFields(value.expiry)),
	};
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Spreads `{ [key]: value }` when `value` is present. */
function present(key: string, value: unknown): Record<string, unknown> {
	return value === undefined ? {} : { [key]: value };
}

/** The money fields of one refund (a refund delivery, or an entry a charge embeds). */
const REFUND_RULES: Readonly<Record<string, FieldRule>> = {
	id: isTapObjectId,
	object: isObjectKind,
	live_mode: isBooleanValue,
	charge_id: isTapObjectId,
	amount: isDecimalAmount,
	currency: isCurrencyCode,
	status: isToken,
	created: isEpochMillis,
};

/** The identity fields every projection keeps: ID, object, mode and status. */
const BASE_RULES: Readonly<Record<string, FieldRule>> = {
	id: isTapObjectId,
	object: isObjectKind,
	live_mode: isBooleanValue,
	status: isToken,
};

/**
 * The copy of a verified delivery the plugin persists, maps and hands to `onPayload` (round 16,
 * adapter important 1): what routing and the event mapping read, and nothing about the payer.
 *
 * - A refund: its ID, object, mode, parent charge, amount, currency, status, creation time, request
 *   key and merchant reference (`reference.idempotent`, `reference.merchant`), and response code.
 *   Never its `reason` (free text), metadata, or a nested charge.
 * - A charge or authorization: its ID, object, mode, status, amount, currency, the order reference
 *   and request key (`reference.order`, `reference.idempotent`), `transaction.created` and `expiry`,
 *   the response code, the source's type and method (a card token's ID redacted), the one metadata
 *   key the plugin reads back (`gcc_expiry_minutes`), each embedded refund's money fields, and the
 *   refund summary's scalar money fields (`refund_amount`, `charge_amount`, `refunded_count`, the
 *   remaining amount). Never the customer, the card, any other metadata (the merchant's, or another
 *   `gcc_*` key), the response message or any other provider free text, the description, or any URL
 *   (round 17, adapter important 4).
 * - Anything else: its ID, object and status.
 *
 * Each value is built from the fields the plugin consumes, and each scalar is checked for its type
 * and domain before it is copied (round 18, adapter important 2): `transaction.expiry` keeps only its
 * `period` (a positive number) and unit `type`; IDs, statuses and codes are short tokens; amounts are
 * numbers or decimal strings; references are routing strings with no control characters; the expiry
 * metadata key is one or two digits. A value that fails its rule is dropped, never copied as it came,
 * and an object with nothing left is left out. A `response` is present only when it carries a valid
 * code. The projection is idempotent: the plugin applies it again to every stored payload it reads
 * back (`projectWebhookPayload`).
 *
 * It is built from the sanitized payload (`sanitizeTapPayload`), so every string it keeps had its
 * credentials and bearer URLs removed. The delivery ID is computed from the signed fields before
 * this copy is made.
 */
export function tapWebhookProjection(
	payload: Record<string, unknown>,
	/**
	 * The configured sub-merchant (`TapOptions.merchantId`, round 20, adapter important 3). Ownership is
	 * applied before the merchant is discarded: an embedded refund reporting another merchant is left
	 * out, and a charge or refund that reports another merchant keeps only its identity, its parent
	 * (a refund's `charge_id`) and `merchant: { id: TAP_FOREIGN_MERCHANT_MARKER }`, with no money and
	 * no embedded refunds, status or mode (round 21, adapter nit 2). The marker survives every later
	 * projection, with or without a merchant.
	 */
	merchantId?: string,
): Record<string, unknown> {
	const clean = sanitizeTapPayload(payload);
	const object = tapSignedObject(clean);
	const base = projectFields(clean, BASE_RULES) ?? {};
	if (object === null) return base;
	if (isTapForeignMarked(clean) || isForeignTapMerchant(clean, merchantId)) {
		// Only the routing fields, picked one by one (round 21, adapter nit 2): the ID and object kind,
		// a refund's parent, and the marker. Never the other transaction's status, mode or money.
		return {
			...projectFields(clean, {
				id: isTapObjectId,
				object: isObjectKind,
				...(object === "refund" ? { charge_id: isTapObjectId } : {}),
			}),
			merchant: { id: TAP_FOREIGN_MERCHANT_MARKER },
		};
	}
	const response = responseCode(clean.response);
	if (object === "refund") {
		return {
			...refundProjection(clean),
			...present(
				"reference",
				projectFields(clean.reference, { idempotent: routingText(), merchant: routingText() }),
			),
			...present("response", response),
		};
	}
	const refunds = isRecord(clean.refunds) ? clean.refunds : undefined;
	const embedded = Array.isArray(refunds?.refund)
		? refunds.refund
				// Another merchant's entry is left out before its merchant is discarded (round 20, adapter
				// important 3): neither the mapping nor `onPayload` ever sees it.
				.filter((entry) => !(isRecord(entry) && isForeignTapMerchant(entry, merchantId)))
				.map((entry) => projectEntry(entry, refundProjection))
		: undefined;
	const refundFields = refunds && {
		...present("refund", embedded),
		...present("summary", projectFields(refunds.summary, SUMMARY_RULES)),
	};
	return {
		...projectFields(clean, {
			...BASE_RULES,
			amount: isDecimalAmount,
			currency: isCurrencyCode,
		}),
		...present(
			"reference",
			projectFields(clean.reference, { order: routingText(), idempotent: routingText() }),
		),
		...present("transaction", transactionFields(clean.transaction)),
		...present("response", response),
		...present(
			"source",
			projectFields(clean.source, {
				id: isSourceId,
				object: isObjectKind,
				type: isToken,
				payment_type: isToken,
				payment_method: isToken,
			}),
		),
		...present("metadata", projectFields(clean.metadata, CONSUMED_METADATA)),
		...present("merchant", merchantField(clean)),
		...present(
			"refunds",
			refundFields && Object.keys(refundFields).length > 0 ? refundFields : undefined,
		),
	};
}

/**
 * Inbox identity of a delivery: `tap:{object}:{id}:{status}:{created}`.
 *
 * Built from the signed payload, not from headers. In the sandbox Tap's `x-event-id` equals the
 * object ID (so two status changes of one charge would collide), refund deliveries carry no
 * `x-event-id` or `idempotency-key` at all, and the same ABANDONED event arrived twice from two
 * notifiers, once with and once without those headers, with identical signed fields.
 */
export function tapWebhookDeliveryId(payload: Record<string, unknown>): string {
	const object = tapSignedObject(payload) ?? "unknown";
	const created = object === "unknown" ? null : signedCreated(payload, object);
	return [
		"tap",
		object,
		optionalSignedText(payload.id),
		optionalSignedText(payload.status),
		created ?? "",
	].join(":");
}

/**
 * Verifies a Tap webhook delivery. Returns the payload's minimal projection
 * (`tapWebhookProjection`: what routing and mapping read, nothing about the payer, round 16) and a
 * delivery ID derived from the signed fields.
 * `hashstring` signs only id, amount, currency, references, status, and created: the plugin must
 * re-fetch the object before trusting anything else in it (`charge_id`, metadata, refunds).
 * `live_mode` is not signed either, but a delivery that contradicts the key's mode is refused.
 */
export function verifyTapWebhook(
	req: Pick<WebhookRequest, "headers" | "rawBody">,
	secretKey: string,
	/** The configured sub-merchant, applied by the projection (`tapWebhookProjection`). */
	merchantId?: string,
): PaymentVerifyWebhookResult {
	const hashstring = req.headers.get(TAP_HASHSTRING_HEADER);
	if (!hashstring) return { ok: false, reason: `missing \`${TAP_HASHSTRING_HEADER}\` header` };
	const parsed = parseJsonObject(req.rawBody);
	if (!parsed.ok) return parsed;
	const verified = verifyTapHashString(parsed.data, hashstring, secretKey);
	if (!verified.ok) return verified;
	const keyLiveMode = tapKeyLiveMode(secretKey);
	const liveMode = parsed.data.live_mode;
	if (keyLiveMode !== undefined && typeof liveMode === "boolean" && liveMode !== keyLiveMode) {
		return { ok: false, reason: `\`live_mode: ${liveMode}\` does not match the secret key's mode` };
	}
	const object = tapSignedObject(parsed.data);
	const status = optionalSignedText(parsed.data.status);
	return {
		ok: true,
		payload: tapWebhookProjection(parsed.data, merchantId),
		deliveryId: tapWebhookDeliveryId(parsed.data),
		...(object && status ? { eventType: `${object}.${status}` } : {}),
	};
}
