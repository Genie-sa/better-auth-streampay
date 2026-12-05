import { z } from "zod";
import { tapCurrencyDecimals, tapPlainDecimal } from "./webhook";

// Response schemas pass unknown fields through: Tap adds fields often.

const tapAmountSchema = z.union([
	z.number().finite().nonnegative(),
	z.string().regex(/^\d+(\.\d+)?$/),
]);

const tapTimestampSchema = z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]);

const tapCodeSchema = z.union([z.string(), z.number()]);

const tapResponseCodeSchema = z
	.object({
		code: tapCodeSchema.nullish(),
		message: z.string().nullish(),
	})
	.passthrough();

const tapReferenceSchema = z
	.object({
		order: z.string().nullish(),
		transaction: z.string().nullish(),
		idempotent: z.string().nullish(),
		merchant: z.string().nullish(),
		gateway: tapCodeSchema.nullish(),
		payment: tapCodeSchema.nullish(),
		track: z.string().nullish(),
	})
	.passthrough();

const tapSourceSchema = z
	.object({
		id: z.string().nullish(),
		object: z.string().nullish(),
		type: z.string().nullish(),
		payment_type: z.string().nullish(),
		payment_method: z.string().nullish(),
		channel: z.string().nullish(),
	})
	.passthrough();

const tapCardSchema = z
	.object({
		brand: z.string().nullish(),
		scheme: z.string().nullish(),
		last_four: z.string().nullish(),
		first_six: z.string().nullish(),
	})
	.passthrough();

const tapTransactionSchema = z
	.object({
		created: tapTimestampSchema.nullish(),
		url: z.string().nullish(),
		expiry: z
			.object({
				period: z.number().nullish(),
				type: z.string().nullish(),
			})
			.passthrough()
			.nullish(),
	})
	.passthrough();

const tapEmbeddedRefundSchema = z
	.object({
		id: z.string().min(1),
		amount: tapAmountSchema,
		currency: z.string().nullish(),
		status: z.string().min(1),
		created: tapTimestampSchema.nullish(),
	})
	.passthrough();

export const tapChargeSchema = z
	.object({
		id: z.string().min(1),
		object: z.string().nullish(),
		live_mode: z.boolean().nullish(),
		status: z.string().min(1),
		amount: tapAmountSchema,
		currency: z.string().min(1),
		description: z.string().nullish(),
		metadata: z.record(z.string(), z.unknown()).nullish(),
		transaction: tapTransactionSchema.nullish(),
		reference: tapReferenceSchema.nullish(),
		response: tapResponseCodeSchema.nullish(),
		source: tapSourceSchema.nullish(),
		card: tapCardSchema.nullish(),
		customer: z.object({ id: z.string().nullish() }).passthrough().nullish(),
		redirect: z.object({ url: z.string().nullish() }).passthrough().nullish(),
		post: z.object({ url: z.string().nullish() }).passthrough().nullish(),
		refunds: z
			.object({
				refund: z.array(tapEmbeddedRefundSchema).nullish(),
			})
			.passthrough()
			.nullish(),
	})
	.passthrough();

export const tapRefundSchema = z
	.object({
		id: z.string().min(1),
		object: z.string().nullish(),
		live_mode: z.boolean().nullish(),
		charge_id: z.string().min(1),
		amount: tapAmountSchema,
		currency: z.string().min(1),
		status: z.string().min(1),
		created: tapTimestampSchema.nullish(),
		reason: z.string().nullish(),
		reference: tapReferenceSchema.nullish(),
		response: tapResponseCodeSchema.nullish(),
		metadata: z.record(z.string(), z.unknown()).nullish(),
	})
	.passthrough();

const listEnvelope = {
	object: z.string().nullish(),
	live_mode: z.boolean().nullish(),
	count: z.number().nullish(),
	total_count: z.number().nullish(),
	has_more: z.boolean().nullish(),
};

// No rows come back as Tap errors 1249-1251, so a 200 without the array is malformed, not empty.
export const tapChargeListSchema = z
	.object({ ...listEnvelope, charges: z.array(tapChargeSchema) })
	.passthrough();

export const tapRefundListSchema = z
	.object({ ...listEnvelope, refunds: z.array(tapRefundSchema) })
	.passthrough();

export const tapAuthorizeListSchema = z
	.object({ ...listEnvelope, authorizes: z.array(tapChargeSchema) })
	.passthrough();

const urlField = z.object({
	url: z
		.string()
		.url()
		.refine((url) => /^https?:\/\//i.test(url), "must be an http(s) URL"),
});

const tapPhoneSchema = z.object({
	country_code: z.string().regex(/^[1-9]\d{0,2}$/),
	number: z.string().regex(/^\d{4,14}$/),
});

const tapCustomerRequestSchema = z.union([
	z.object({ id: z.string().min(1) }),
	z.object({
		first_name: z.string().min(1).max(149),
		middle_name: z.string().max(149).optional(),
		last_name: z.string().max(149).optional(),
		email: z.string().min(3).optional(),
		phone: tapPhoneSchema.optional(),
	}),
]);

/** Tap rejects metadata keys of 250+ characters and values of 1000+ (errors 1127 / 1128). */
export const tapMetadataSchema = z.record(z.string().min(1).max(249), z.string().max(999));

// Tap refunds take three decimals only in BHD, KWD and OMR; other currencies take at most two.
const THREE_DECIMAL_REFUND_CURRENCIES: ReadonlySet<string> = new Set(["BHD", "KWD", "OMR"]);

/** The decimal places a charge request amount may carry in `currency` (its ISO 4217 exponent). */
export function tapChargeRequestDecimals(currency: string): number {
	return tapCurrencyDecimals(currency);
}

/** The decimal places a refund amount may carry: three for BHD, KWD and OMR, else at most two. */
export function tapRefundRequestDecimals(currency: string): number {
	const exponent = tapCurrencyDecimals(currency);
	return THREE_DECIMAL_REFUND_CURRENCIES.has(currency.trim().toUpperCase())
		? exponent
		: Math.min(exponent, 2);
}

function decimalPlaces(amount: number): number | undefined {
	const text = tapPlainDecimal(amount);
	if (text === null) return undefined;
	const fraction = text.split(".")[1] ?? "";
	return fraction.replace(/0+$/, "").length;
}

// Tap would round an amount finer than the currency allows, so it is refused here, never rounded.
function exactAmount(decimals: (currency: string) => number, what: string) {
	return (body: { amount: number; currency: string }, ctx: z.RefinementCtx): void => {
		const places = decimalPlaces(body.amount);
		const allowed = decimals(body.currency);
		if (places === undefined || places > allowed)
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["amount"],
				message: `a ${what} amount in ${body.currency} takes at most ${allowed} decimal places at Tap; the amount is not rounded`,
			});
	};
}

const chargePrecision = exactAmount(tapChargeRequestDecimals, "charge");

const tapChargeRequestObject = z.object({
	amount: z.number().finite().positive(),
	currency: z.string().regex(/^[A-Z]{3}$/),
	customer: tapCustomerRequestSchema,
	source: z.object({ id: z.string().min(1) }),
	redirect: urlField,
	post: urlField.optional(),
	reference: z
		.object({
			order: z.string().min(1).max(99).optional(),
			transaction: z.string().min(1).max(99).optional(),
			idempotent: z.string().min(1).optional(),
		})
		.optional(),
	description: z.string().max(999).optional(),
	statement_descriptor: z.string().min(1).max(59).optional(),
	metadata: tapMetadataSchema.optional(),
	threeDSecure: z.boolean().optional(),
	customer_initiated: z.boolean().optional(),
	save_card: z.boolean().optional(),
	merchant: z.object({ id: z.string().min(1) }).optional(),
	transaction: z
		.object({
			expiry: z.object({
				period: z.number().int().min(5).max(60),
				type: z.literal("MINUTE"),
			}),
		})
		.optional(),
});

export const tapCreateChargeRequestSchema = tapChargeRequestObject.superRefine(chargePrecision);

export const tapCaptureChargeRequestSchema = tapChargeRequestObject
	.extend({
		redirect: urlField.optional(),
	})
	.superRefine(chargePrecision);

const TAP_AUTHORIZE_AUTO_HOURS = { min: 1, max: 168 } as const;

export const tapCreateAuthorizeRequestSchema = tapChargeRequestObject
	.extend({
		auto: z
			.object({
				type: z.enum(["VOID", "CAPTURE", "AUTO"]),
				time: z.number().int().min(TAP_AUTHORIZE_AUTO_HOURS.min).max(TAP_AUTHORIZE_AUTO_HOURS.max),
			})
			.optional(),
	})
	.superRefine(chargePrecision);

export const tapCreateRefundRequestSchema = z
	.object({
		charge_id: z.string().min(1),
		amount: z.number().finite().positive(),
		currency: z.string().regex(/^[A-Z]{3}$/),
		/** Mandatory on Tap: missing → 1156, 250+ characters → 1157. */
		reason: z.string().min(1).max(249),
		description: z.string().max(999).optional(),
		reference: z
			.object({
				/** Sandbox-verified: more than 50 characters fails with an opaque 9999. */
				merchant: z.string().min(1).max(50).optional(),
				idempotent: z.string().min(1).optional(),
			})
			.optional(),
		metadata: tapMetadataSchema.optional(),
		post: urlField.optional(),
	})
	.superRefine(exactAmount(tapRefundRequestDecimals, "refund"));

export const tapListRequestSchema = z
	.object({
		/** Unix milliseconds, at most 31 days apart (Tap error 1174). */
		period: z
			.object({
				date: z.object({ from: z.number().int(), to: z.number().int() }),
			})
			.optional(),
		limit: z.number().int().min(1).max(50).optional(),
		starting_after: z.string().min(1).optional(),
	})
	.passthrough();
