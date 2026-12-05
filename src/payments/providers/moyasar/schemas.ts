import { z } from "zod";
import { isAbsoluteUrl } from "../../core/url";

/**
 * Zod schemas for the Moyasar API. Internal: the public types live in `./types`, so the published
 * declarations never depend on zod's own types. They are strict on the fields the adapter relies
 * on and tolerant of everything else (`z.object` strips unknown keys from the parsed value; the adapter
 * keeps the untouched response as `raw`). Only APIs shared by zod 3 and 4 are used, because zod is
 * a `^3 || ^4` peer dependency. Shapes were recorded from the test entity on 2026-12-02;
 * see `docs/providers/moyasar.md`.
 */

/** Moyasar object IDs (invoices, payments, webhooks) are UUIDs. */
export const MOYASAR_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether `id` has the shape of a Moyasar object ID (`MOYASAR_ID_PATTERN`). Only such an ID becomes a
 * native operation ID or discrepancy evidence: a malformed response can put anything in `id` (a
 * private URL), and those IDs are stored and shown (review round 12, nit 3).
 */
export function isMoyasarId(id: unknown): id is string {
	return typeof id === "string" && MOYASAR_ID_PATTERN.test(id);
}

const minorAmount = z.number().int().nonnegative();
const nullableString = z.string().nullable().optional();
/** Moyasar metadata is a flat string map, or `null` when none was set. */
const metadataSchema = z.record(z.string(), z.string()).nullable().optional();

/**
 * Payment statuses the adapter knows. Anything newer is rejected explicitly, because an unknown
 * status could be money the adapter cannot see. `abandoned` and `canceled` are attempts the payer
 * left or cancelled on the hosted page (the `payment_abandoned` / `payment_canceled` events): no
 * money moved, and the invoice stays payable.
 */
export const MOYASAR_PAYMENT_STATUSES = [
	"initiated",
	"paid",
	"failed",
	"authorized",
	"captured",
	"refunded",
	"voided",
	"verified",
	"expired",
	"abandoned",
	"canceled",
] as const;
export type MoyasarPaymentStatus = (typeof MOYASAR_PAYMENT_STATUSES)[number];

/**
 * Invoice statuses. Sandbox-verified: `on_hold` also covers a card payment that is still in 3DS,
 * not only a pending SADAD bill, and an invoice stays `initiated` while its payment is merely
 * `authorized` or `captured` (manual capture), so the payment, not the invoice, carries the money.
 */
export const MOYASAR_INVOICE_STATUSES = [
	"initiated",
	"on_hold",
	"paid",
	"failed",
	"refunded",
	"canceled",
	"expired",
	"voided",
] as const;
export type MoyasarInvoiceStatus = (typeof MOYASAR_INVOICE_STATUSES)[number];

export const moyasarPaymentSourceSchema = z.object({
	type: z.string().min(1),
	company: nullableString,
	name: nullableString,
	number: nullableString,
	message: nullableString,
	response_code: nullableString,
	transaction_url: nullableString,
	token: nullableString,
	reference_number: nullableString,
	refund_reference: nullableString,
	void_reference: nullableString,
	capture_reference: nullableString,
});

export const moyasarPaymentSchema = z.object({
	id: z.string().min(1),
	status: z.string().min(1),
	amount: minorAmount,
	currency: z.string().min(1),
	refunded: minorAmount,
	captured: minorAmount,
	refunded_at: nullableString,
	captured_at: nullableString,
	voided_at: nullableString,
	invoice_id: nullableString,
	description: nullableString,
	created_at: z.string().min(1),
	updated_at: nullableString,
	metadata: metadataSchema,
	source: moyasarPaymentSourceSchema.nullable().optional(),
});

export const moyasarInvoiceSchema = z.object({
	id: z.string().min(1),
	status: z.string().min(1),
	amount: minorAmount,
	currency: z.string().min(1),
	description: nullableString,
	url: z.string().min(1),
	callback_url: nullableString,
	success_url: nullableString,
	back_url: nullableString,
	expired_at: nullableString,
	created_at: z.string().min(1),
	updated_at: nullableString,
	metadata: metadataSchema,
	/** Present on create, fetch and cancel; absent on list items. */
	payments: z.array(moyasarPaymentSchema).optional(),
});

/**
 * The create response (`POST /v1/invoices`). A Moyasar invoice ID is a UUID; the create response's
 * ID is checked as one because the adapter writes it to its checkout log, and a malformed response
 * must not put whatever it holds there (review round 11, nit 1). Reads keep the plain check: their
 * IDs are compared with the requested one before anything else uses them.
 */
export const moyasarCreatedInvoiceSchema = moyasarInvoiceSchema.extend({
	id: z.string().regex(MOYASAR_ID_PATTERN),
});

export const moyasarPaginationMetaSchema = z.object({
	current_page: z.number().int(),
	next_page: z.number().int().nullable(),
	prev_page: z.number().int().nullable().optional(),
	total_pages: z.number().int().optional(),
	total_count: z.number().int().optional(),
});

export const moyasarInvoiceListSchema = z.object({
	invoices: z.array(moyasarInvoiceSchema),
	meta: moyasarPaginationMetaSchema,
});

export const moyasarPaymentListSchema = z.object({
	payments: z.array(moyasarPaymentSchema),
	meta: moyasarPaginationMetaSchema,
});

export const moyasarWebhookSchema = z.object({
	id: z.string().min(1),
	http_method: z.string().min(1),
	url: z.string().min(1),
	events: z.array(z.string()),
	verified: z.boolean().optional(),
	verified_at: nullableString,
	created_at: nullableString,
});

export const moyasarWebhookListSchema = z.object({
	webhooks: z.array(moyasarWebhookSchema),
	meta: moyasarPaginationMetaSchema.optional(),
});

export const moyasarAvailableEventsSchema = z.object({
	events: z.array(z.string()),
});

export const moyasarMessageSchema = z.object({ message: z.string().optional() });

// Request bodies. Validated before dispatch, so a bad request is a definitive rejection.

const metadataKey = z.string().min(1).max(40);
const metadataValue = z.string().max(500);
export const moyasarMetadataRequestSchema = z
	.record(metadataKey, metadataValue)
	.refine((value) => Object.keys(value).length <= 30, "Moyasar allows at most 30 metadata keys");

const absoluteUrl = z
	.string()
	.refine((value) => isAbsoluteUrl(value), "Expected an absolute HTTP(S) URL");

export const moyasarCreateInvoiceRequestSchema = z
	.object({
		amount: z.number().int().min(100),
		currency: z.string().regex(/^[A-Z]{3}$/),
		description: z.string().min(1),
		success_url: absoluteUrl.optional(),
		back_url: absoluteUrl.optional(),
		callback_url: absoluteUrl.optional(),
		expired_at: z
			.string()
			.refine((value) => Number.isFinite(Date.parse(value)), "Expected an ISO-8601 timestamp")
			.optional(),
		metadata: moyasarMetadataRequestSchema.optional(),
	})
	.strict();

export const moyasarAmountRequestSchema = z
	.object({
		amount: z.number().int().min(1).optional(),
	})
	.strict();

/** Moyasar refuses refunds below 100 minor units with a validation error (sandbox-verified). */
export const moyasarRefundRequestSchema = z
	.object({
		amount: z.number().int().min(100).optional(),
	})
	.strict();

export const moyasarCreateWebhookRequestSchema = z
	.object({
		http_method: z.enum(["post", "put", "patch"]),
		url: absoluteUrl,
		shared_secret: z.string().min(1),
		/** Omit (or send `[]`) for a global webhook that receives every current and future event. */
		events: z.array(z.string().min(1)).optional(),
	})
	.strict();

/**
 * A webhook verification code, the same rule inbound (the `webhook_verification` event) and
 * outbound (`POST /v1/webhooks/:id/verify`). Moyasar documents 6 digits, but it owns the format and
 * checks the code itself; a stricter local pattern could only reject a genuine code, and the
 * verification event is sent once and never retried. The delivery is already authenticated by the
 * shared secret, so only emptiness and a sane length are checked.
 */
const verificationCodeSchema = z.string().min(1).max(64);

export const moyasarVerifyWebhookRequestSchema = z
	.object({
		code: verificationCodeSchema,
	})
	.strict();

/**
 * What an `invoice_canceled` / `invoice_expired` event needs from its invoice. The sanitized
 * payload the plugin stores and replays has no `url`, so the full invoice schema would refuse it.
 */
export const moyasarInvoiceEventSchema = z.object({
	id: z.string().min(1),
	metadata: metadataSchema,
});

/** Envelope of every account webhook delivery: `{ id, type, created_at, secret_token, live, data }`. */
export const moyasarWebhookEnvelopeSchema = z.object({
	id: z.string().min(1),
	type: z.string().min(1),
	created_at: nullableString,
	live: z.boolean().optional(),
	data: z.unknown(),
});

export const moyasarWebhookVerificationDataSchema = z.object({
	webhook_id: z.string().min(1),
	verification_code: verificationCodeSchema,
});
