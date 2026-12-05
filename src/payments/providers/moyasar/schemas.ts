import { z } from "zod";
import { isAbsoluteUrl } from "../../core/url";

export const MOYASAR_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only an ID of this shape is stored: a malformed response can put anything in `id`. */
export function isMoyasarId(id: unknown): id is string {
	return typeof id === "string" && MOYASAR_ID_PATTERN.test(id);
}

const minorAmount = z.number().int().nonnegative();
const nullableString = z.string().nullable().optional();
const metadataSchema = z.record(z.string(), z.string()).nullable().optional();

/** An unknown status is rejected: it could be money the adapter cannot see. */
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

/** `on_hold` also covers 3DS; a manually captured payment leaves its invoice `initiated`. */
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
		/** Omit or send `[]` for a global webhook that gets every event. */
		events: z.array(z.string().min(1)).optional(),
	})
	.strict();

/** Moyasar owns the code format and never resends it, so only length is checked. */
const verificationCodeSchema = z.string().min(1).max(64);

export const moyasarVerifyWebhookRequestSchema = z
	.object({
		code: verificationCodeSchema,
	})
	.strict();

/** The stored sanitized payload has no `url`, so the full invoice schema would refuse it. */
export const moyasarInvoiceEventSchema = z.object({
	id: z.string().min(1),
	metadata: metadataSchema,
});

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
