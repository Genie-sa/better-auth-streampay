import { APIError } from "better-auth/api";
import { z } from "zod";
import { PAYMENT_ERROR_CODES } from "../core/errors";
import {
	DECIMAL_PATTERN,
	moneyParseMessage,
	PAYMENT_CURRENCIES,
	PaymentMoneyParseError,
	parseAmount,
} from "../core/money";
import type { PublicSchema } from "../core/schema";
import { PAYMENT_METHODS } from "../core/types";
import { type AbsoluteUrl, isAbsoluteUrl } from "../core/url";
import type { PaymentOptions } from "../plugin-types";

/** `T` with every `undefined`-accepting key made optional, as `exactOptionalPropertyTypes` expects. */
export type Defined<T> = {
	[K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
	[K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/** Drops `undefined` fields so parsed input can flow into contract types with optional keys. */
export function compact<T extends object>(value: T): Defined<T> {
	return Object.fromEntries(
		Object.entries(value).filter(([, item]) => item !== undefined),
	) as Defined<T>;
}

export const moneySchema = z
	.object({
		amount: z
			.union([z.string(), z.number()])
			.transform((v) => (typeof v === "number" ? String(v) : v))
			.refine((v) => DECIMAL_PATTERN.test(v), {
				message:
					'amount must be a canonical decimal string (e.g. "100.00"): no separators, sign, or scientific notation',
			}),
		currency: z.enum(PAYMENT_CURRENCIES),
	})
	.superRefine((money, ctx) => {
		// The format refinement above already failed: one issue is enough, and a second would only
		// repeat it.
		if (!DECIMAL_PATTERN.test(money.amount)) return;
		try {
			parseAmount(money);
		} catch (error) {
			// Fixed wording by parse code, never the refused value (live sandbox round 10, F10-2).
			ctx.addIssue({
				code: "custom",
				path: ["amount"],
				message:
					error instanceof PaymentMoneyParseError
						? moneyParseMessage(error.code)
						: "amount is invalid for its currency",
			});
		}
	});

/**
 * A merchant identifier (an order reference, a refund reference). Surrounding whitespace is refused
 * rather than trimmed: a provider that trims would map two distinct local values to one.
 */
export function merchantIdentifier(maxLength: number) {
	return z
		.string()
		.min(1)
		.max(maxLength)
		.refine((value) => value.trim() === value, {
			message: "must not start or end with whitespace",
		});
}

export const localeSchema = z.enum(["en", "ar"]);
export const paymentMethodSchema = z.enum(PAYMENT_METHODS);

export const customerSchema = z.object({
	firstName: z.string().min(1).max(100).optional(),
	lastName: z.string().min(1).max(100).optional(),
	email: z.string().email().max(254).optional(),
	phone: z.string().min(4).max(32).optional(),
});

export const orderItemSchema = z.object({
	name: z.string().min(1).max(255),
	quantity: z.number().int().positive(),
	unitPrice: moneySchema,
	sku: z.string().max(128).optional(),
	description: z.string().max(1024).optional(),
});

const MAX_JSON_BYTES = 8 * 1024;

/** Generic over the schema itself: `ZodType`'s type parameters differ between Zod 3 and Zod 4. */
function boundedJson<S extends z.ZodTypeAny>(schema: S, field: string): S {
	return schema.superRefine((value, ctx) => {
		const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
		if (bytes > MAX_JSON_BYTES) {
			ctx.addIssue({
				code: "custom",
				message: `${field} must be at most ${MAX_JSON_BYTES} bytes when JSON-encoded (received ${bytes})`,
			});
		}
	}) as unknown as S;
}

/** Flat string metadata within the limits both providers accept (Tap: key < 250, value < 1000). */
export const metadataSchema = boundedJson(
	z.record(z.string().min(1).max(249), z.string().max(999)),
	"metadata",
);

/** Opaque merchant input the browser may send for `resolveCheckout` to interpret (a cart ID, a plan). */
export const checkoutDataSchema = boundedJson(z.record(z.string(), z.unknown()), "additionalData");

/** Query strings carry numbers as text; the server API may pass numbers. */
export interface PaginationQueryInput {
	limit?: number | string | undefined;
	offset?: number | string | undefined;
}

export interface PaginationQuery {
	limit?: number | undefined;
	offset?: number | undefined;
}

/**
 * Each coerced number is typed as a plain number schema, which Zod 3 and Zod 4 both accept. The
 * endpoints' `PublicSchema` annotations declare the `number | string` input.
 */
export const paginationQuery = {
	limit: (z.coerce.number() as unknown as z.ZodNumber).int().min(1).max(100).optional(),
	offset: (z.coerce.number() as unknown as z.ZodNumber)
		.int()
		.min(0)
		.max(Number.MAX_SAFE_INTEGER)
		.optional(),
};

/** `?refresh=true` re-reads the provider before answering; the server API may pass a boolean. */
export interface RefreshQueryInput {
	refresh?: "true" | "false" | boolean | undefined;
}

export interface RefreshQuery {
	refresh: boolean;
}

export const refreshQuerySchema: PublicSchema<
	RefreshQueryInput | undefined,
	RefreshQuery | undefined
> = z
	.object({
		refresh: z
			.union([z.literal("true"), z.literal("false"), z.boolean()])
			.optional()
			.transform((value) => value === true || value === "true"),
	})
	.optional();

export function invalidUrl(label: string): APIError {
	return new APIError("BAD_REQUEST", {
		message: `${PAYMENT_ERROR_CODES.INVALID_URL.message}: ${label}`,
		code: "INVALID_URL",
	});
}

/** Where providers send notifications: `notificationUrlBuilder`, or the plugin's webhook route. */
export function defaultNotificationUrl(
	options: Pick<PaymentOptions, "notificationUrlBuilder">,
	providerId: string,
	baseURL: string,
): AbsoluteUrl {
	const built = options.notificationUrlBuilder
		? options.notificationUrlBuilder(providerId, baseURL)
		: `${baseURL.replace(/\/+$/, "")}/gcc-payments/webhooks/${encodeURIComponent(providerId)}`;
	if (!isAbsoluteUrl(built)) throw invalidUrl("notificationUrlBuilder");
	return built;
}
