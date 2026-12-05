import { createHmac, timingSafeEqual } from "node:crypto";
import { isRecord } from "../../core/guards";
import { parseJsonObject } from "../../core/json";
import { CURRENCY_MINOR_UNIT_EXPONENT, isPaymentCurrency } from "../../core/money";
import type { WebhookRequest } from "../../core/provider";
import type { PaymentVerifyWebhookResult } from "../../core/types";
import { providerErrors, type ScrubPolicy } from "../errors";
import { JWT_PATTERN } from "../http";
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

const TAP_SIGNED_OBJECTS = ["charge", "authorize", "refund"] as const;
type TapSignedObject = (typeof TAP_SIGNED_OBJECTS)[number];

/** The mode a secret key works in: true for `sk_live_…`, false for `sk_test_…`, else unknown. */
export function tapKeyLiveMode(secretKey: string): boolean | undefined {
	const key = secretKey.trim();
	if (key.startsWith("sk_live_")) return true;
	if (key.startsWith("sk_test_")) return false;
	return undefined;
}

const THREE_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
	"BHD",
	"IQD",
	"JOD",
	"KWD",
	"LYD",
	"OMR",
	"TND",
]);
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

/** Decimal places Tap uses when formatting amounts in `currency` (2 when unknown). */
export function tapCurrencyDecimals(currency: string): number {
	const code = currency.trim().toUpperCase();
	if (isPaymentCurrency(code)) return CURRENCY_MINOR_UNIT_EXPONENT[code];
	if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
	return ZERO_DECIMAL_CURRENCIES.has(code) ? 0 : 2;
}

export function tapPlainDecimal(value: unknown): string | null {
	if (typeof value === "string") return /^\d+(\.\d+)?$/.test(value.trim()) ? value.trim() : null;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
	let text = String(value);
	if (/e/i.test(text)) text = value.toFixed(20).replace(/0+$/, "").replace(/\.$/, "");
	return /^\d+(\.\d+)?$/.test(text) ? text : null;
}

/** Formats an amount with exactly `decimals` places using decimal arithmetic, rounding half up. */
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

// The prefix alone is not enough: a malformed answer or a caller can put a private URL after it.
const TAP_NATIVE_ID = /^(?:chg|auth|re)_[A-Za-z0-9_-]{1,124}$/;

export function isTapNativeId(id: unknown, object?: TapSignedObject): id is string {
	if (typeof id !== "string" || !TAP_NATIVE_ID.test(id)) return false;
	return object === undefined || tapObjectFromId(id) === object;
}

// `object` is not signed but picks the hashed `created`, so it must agree with the ID.
export function tapSignedObject(payload: Record<string, unknown>): TapSignedObject | null {
	const object = tapObjectFromId(payload.id);
	if (object === null) return null;
	if (payload.object !== undefined && payload.object !== null && payload.object !== object) {
		return null;
	}
	return object;
}

/** The `created` Tap signs: `transaction.created` for charges, top-level for refunds. */
function signedCreated(payload: Record<string, unknown>, object: TapSignedObject): string | null {
	if (object === "refund") return signedText(payload.created);
	return isRecord(payload.transaction) ? signedText(payload.transaction.created) : null;
}

/** The exact message Tap signs for a charge or refund, or null without a required field. */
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

export const TAP_PROVIDER_ID = "tap";
/** Metadata keys with this prefix are reserved for the plugin. */
export const TAP_RESERVED_METADATA_PREFIX = "gcc_";

const TAP_SCRUB: ScrubPolicy = {
	// Routing reads these from stored copies, so they stay verbatim; other strings lose URLs.
	routing: (key, parentKey) =>
		key === "id" ||
		key.endsWith("_id") ||
		parentKey === "reference" ||
		(parentKey === "metadata" && key.startsWith(TAP_RESERVED_METADATA_PREFIX)),
	keep: (key, child, parentKey) => {
		if (parentKey !== "source" || key !== "id" || typeof child !== "string") return undefined;
		return child.startsWith("tok_") ? "tok_[redacted]" : child;
	},
	text: (value) => value.replace(JWT_PATTERN, "[redacted]"),
};

export const errors = providerErrors(TAP_PROVIDER_ID, TAP_SCRUB);

/** A copy of a Tap object safe to persist: bearer URLs, tokens and credentials removed. */
export function sanitizeTapPayload<T>(payload: T): T {
	return errors.scrub(payload) as T;
}

// Nothing routes on an exception body, so routing fields are scrubbed too.
export const tapDiagnosticPayload = errors.diagnostic;

// Only the page lifetime is read back: account webhooks also see charges made outside the plugin.
const CONSUMED_METADATA: Readonly<Record<string, FieldRule>> = {
	gcc_expiry_minutes: textMatching(/^\d{1,2}$/),
};

const isObjectKind: FieldRule = textMatching(/^[a-z_]{1,32}$/);

const OTHER_TAP_OBJECT_ID = /^[a-z]{2,10}_[A-Za-z0-9_-]{1,124}$/;

// A malformed ID becomes the invalid-ID marker behind its signed prefix.
const isTapObjectId: FieldRule = marked(
	(value) =>
		typeof value === "string" &&
		(tapObjectFromId(value) === null ? OTHER_TAP_OBJECT_ID.test(value) : isTapNativeId(value)),
	(value) =>
		`${(typeof value === "string" && /^(?:chg|auth|re)_/.exec(value)?.[0]) || ""}${INVALID_ID_MARKER}`,
);

const SOURCE_ID = /^(?:src_[a-z0-9]{1,32}(?:[._][a-z0-9]{1,32}){0,4}|tok_\[redacted\])$/;

// Tap's capture of an authorization names the `auth_…` ID as the charge's source.
const isSourceId: FieldRule = marked(
	(value) =>
		typeof value === "string" && (SOURCE_ID.test(value) || isTapNativeId(value, "authorize")),
	INVALID_ID_MARKER,
);

const TAP_FOREIGN_MERCHANT_MARKER = "[another merchant]";

// `reference.merchant` is the merchant's own refund reference and never decides ownership.
export function reportedTapMerchant(value: { [key: string]: unknown }): string | undefined {
	const merchant = value.merchant;
	if (typeof merchant !== "object" || merchant === null || Array.isArray(merchant))
		return undefined;
	const id = (merchant as { id?: unknown }).id;
	if (typeof id === "string") return id.trim() === "" ? undefined : id.trim();
	if (typeof id === "number" && Number.isFinite(id)) return String(id);
	return undefined;
}

export function isForeignTapMerchant(
	value: { [key: string]: unknown },
	merchantId: string | undefined,
): boolean {
	if (merchantId === undefined) return false;
	const reported = reportedTapMerchant(value);
	return reported !== undefined && reported !== merchantId;
}

const TAP_MERCHANT_ID = /^[A-Za-z0-9_.-]{1,64}$/;

// Other values become the invalid-ID marker, which never equals a configured merchant.
function merchantField(value: unknown): Record<string, unknown> | undefined {
	if (!isRecord(value)) return undefined;
	if (isTapForeignMarked(value)) return { id: TAP_FOREIGN_MERCHANT_MARKER };
	const reported = reportedTapMerchant(value);
	if (reported === undefined) return undefined;
	return { id: TAP_MERCHANT_ID.test(reported) ? reported : INVALID_ID_MARKER };
}

function refundProjection(value: unknown): Record<string, unknown> | undefined {
	const fields = projectFields(value, REFUND_RULES);
	const merchant = merchantField(value);
	return fields === undefined && merchant === undefined
		? undefined
		: { ...fields, ...present("merchant", merchant) };
}

export function isTapForeignMarked(payload: Record<string, unknown>): boolean {
	return isRecord(payload.merchant) && payload.merchant.id === TAP_FOREIGN_MERCHANT_MARKER;
}

const SUMMARY_RULES: Readonly<Record<string, FieldRule>> = {
	refund_amount: isDecimalAmount,
	charge_amount: isDecimalAmount,
	refunded_count: isMinorUnits,
	remaing_amount: isDecimalAmount,
	remaining_amount: isDecimalAmount,
};

function responseCode(value: unknown): Record<string, unknown> | undefined {
	return projectFields(value, { code: isCodeValue });
}

// Kept in place of an unread unit, so no deadline is derived from it.
const UNREAD_EXPIRY_UNIT = "unrecognized";

function expiryFields(value: unknown): Record<string, unknown> | undefined {
	return projectFields(value, {
		period: (period) => typeof period === "number" && Number.isFinite(period) && period > 0,
		type: marked(textMatching(/^(?:minute|hour)$/i), UNREAD_EXPIRY_UNIT),
	});
}

function transactionFields(value: unknown): Record<string, unknown> | undefined {
	if (!isRecord(value)) return undefined;
	const out: Record<string, unknown> = {
		...(projectFields(value, { created: isEpochMillis }) ?? {}),
		...present("expiry", expiryFields(value.expiry)),
	};
	return Object.keys(out).length > 0 ? out : undefined;
}

function present(key: string, value: unknown): Record<string, unknown> {
	return value === undefined ? {} : { [key]: value };
}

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

const BASE_RULES: Readonly<Record<string, FieldRule>> = {
	id: isTapObjectId,
	object: isObjectKind,
	live_mode: isBooleanValue,
	status: isToken,
};

// The persisted copy of a verified delivery: only fields routing and mapping read, each checked,
// nothing about the payer. Idempotent: stored payloads are projected again on read.
export function tapWebhookProjection(
	payload: Record<string, unknown>,
	// Another merchant's charge or refund keeps only its identity, its parent and the foreign marker.
	merchantId?: string,
): Record<string, unknown> {
	const clean = sanitizeTapPayload(payload);
	const object = tapSignedObject(clean);
	const base = projectFields(clean, BASE_RULES) ?? {};
	if (object === null) return base;
	if (isTapForeignMarked(clean) || isForeignTapMerchant(clean, merchantId)) {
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
 * Inbox identity `tap:{object}:{id}:{status}:{created}`, from signed fields: Tap's `x-event-id`
 * equals the object ID, refunds carry none, and two notifiers repeat events.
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
 * Verifies a Tap webhook delivery. `hashstring` signs only id, amount, currency, references,
 * status and created, so re-fetch the object before trusting anything else.
 */
export function verifyTapWebhook(
	req: Pick<WebhookRequest, "headers" | "rawBody">,
	secretKey: string,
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
