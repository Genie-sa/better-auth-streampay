import { randomUUID } from "node:crypto";
import type { GenericEndpointContext, User } from "better-auth";
import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { z } from "zod";
import {
	isDefinitiveRejection,
	observedOrderOf,
	PAYMENT_ERROR_CODES,
	PaymentPluginError,
	PaymentProviderError,
} from "../core/errors";
import { isRecord } from "../core/guards";
import { type PaymentCurrency, parseAmount } from "../core/money";
import type { PaymentProvider } from "../core/provider";
import type { PublicSchema } from "../core/schema";
import { type CanonicalStatus, isCanonicalStatus } from "../core/status";
import type {
	PaymentCheckoutInput,
	PaymentCheckoutResult,
	PaymentCustomer,
	PaymentLocale,
	PaymentMethod,
	PaymentMoney,
	PaymentOrderItem,
	PaymentOrderState,
	PaymentPersistedOrder,
} from "../core/types";
import { type AbsoluteUrl, isAbsoluteUrl } from "../core/url";
import type { MapUserToCustomer, PaymentEngine, PaymentOptions } from "../plugin-types";
import {
	type CheckoutAttempt,
	claimUncertainCheckout,
	createTimeFacts,
	discardRejectedCheckout,
	finishHook,
	type ReservedCheckout,
	recordCheckoutResult,
	releaseCheckoutClaim,
	reserveCheckoutOrder,
	type SavedCheckoutResult,
	whileHoldingCheckoutClaim,
} from "./checkout-attempt";
import {
	checkoutRequestKey,
	commandInputHash,
	createReturnToken,
	deriveIdempotencyKey,
	hashReturnToken,
	RETURN_TOKEN_PATTERN,
	returnTokenFor,
} from "./command-input";
import { commitBlock, type EvidencePlan, evidencePlan } from "./commit";
import { applyObservedOrder } from "./observation";
import {
	balances,
	isDeadCheckout,
	isPaidOrder,
	isSettledStatus,
	type OrderRecord,
	orderById,
} from "./order";
import { ORDER_MODEL } from "./order-store";
import { publicOrder } from "./public-order";
import { deliverCallbacksQuietly, reconcileOrder } from "./reconcile";
import { replayWindowOpen } from "./replay";
import { OPEN_STATUSES } from "./schedule";
import {
	checkoutDataSchema,
	compact,
	customerSchema,
	defaultNotificationUrl,
	invalidUrl,
	localeSchema,
	merchantIdentifier,
	metadataSchema,
	moneySchema,
	orderItemSchema,
	paymentMethodSchema,
} from "./shared";
import { isDiscrepancy } from "./validate";

/** Fields only `resolveCheckout` may set: the browser never chooses the price or destinations. */
const SERVER_ONLY_FIELDS = [
	"totalAmount",
	"amount",
	"currency",
	"items",
	"description",
	"metadata",
	"expiresInMinutes",
	"successUrl",
	"failureUrl",
	"cancelUrl",
	"pendingUrl",
	"providerData",
] as const;

const checkoutBodySchema: PublicSchema<CheckoutBodyInput, ParsedCheckoutBody> = z.object({
	provider: z.string().min(1),
	orderReferenceId: merchantIdentifier(255).optional(),
	customer: customerSchema.optional(),
	locale: localeSchema.optional(),
	allowedMethods: z.array(paymentMethodSchema).min(1).optional(),
	/** Opaque input for `resolveCheckout`, such as a cart or plan ID. */
	additionalData: checkoutDataSchema.optional(),
	...Object.fromEntries(SERVER_ONLY_FIELDS.map((field) => [field, z.unknown().optional()])),
});

/** What the browser may send. Everything that sets the price or destinations comes from `resolveCheckout`. */
export interface CheckoutBody {
	provider: string;
	orderReferenceId?: string;
	customer?: PaymentCustomer;
	locale?: PaymentLocale;
	allowedMethods?: PaymentMethod[];
	/** Opaque input for `resolveCheckout`, such as a cart or plan ID. */
	additionalData?: Record<string, unknown>;
}

/** The request body as sent: `CheckoutBody`, where an optional field may also be `undefined`. */
export interface CheckoutBodyInput {
	provider: string;
	orderReferenceId?: string | undefined;
	customer?: { [K in keyof PaymentCustomer]?: string | undefined } | undefined;
	locale?: PaymentLocale | undefined;
	allowedMethods?: PaymentMethod[] | undefined;
	additionalData?: Record<string, unknown> | undefined;
}

/** The parsed body. A server-only field the browser sent is kept so it can be refused by name. */
export interface ParsedCheckoutBody extends CheckoutBodyInput {
	[field: string]: unknown;
}

/** The return redirect's query: Tap's charge ID, plus whatever else a provider appends. */
export interface CheckoutReturnQuery {
	tap_id?: string | undefined;
	[parameter: string]: unknown;
}

const redirectTargetSchema = z.string().min(1).max(1024);

const resolvedCheckoutSchema = z.object({
	totalAmount: moneySchema,
	description: z.string().min(1).max(256),
	items: z.array(orderItemSchema).optional(),
	metadata: metadataSchema.optional(),
	orderReferenceId: merchantIdentifier(255).optional(),
	customer: customerSchema.optional(),
	locale: localeSchema.optional(),
	allowedMethods: z.array(paymentMethodSchema).min(1).optional(),
	expiresInMinutes: z
		.number()
		.int()
		.min(5)
		.max(30 * 24 * 60)
		.optional(),
	successUrl: redirectTargetSchema.optional(),
	failureUrl: redirectTargetSchema.optional(),
	cancelUrl: redirectTargetSchema.optional(),
	pendingUrl: redirectTargetSchema.optional(),
	providerData: z.unknown().optional(),
});

/** What `resolveCheckout` returns. URLs may be relative; they resolve against `baseURL`. */
export interface ResolvedCheckout {
	totalAmount: PaymentMoney;
	description: string;
	items?: PaymentOrderItem[];
	metadata?: Record<string, string>;
	orderReferenceId?: string;
	/** Server-trusted payer details; they override both `mapUserToCustomer` and the browser's. */
	customer?: PaymentCustomer;
	locale?: PaymentLocale;
	allowedMethods?: PaymentMethod[];
	expiresInMinutes?: number;
	successUrl?: string;
	failureUrl?: string;
	cancelUrl?: string;
	pendingUrl?: string;
	/** Trusted data the selected adapter interprets. Never echoed to the browser. */
	providerData?: unknown;
}

export interface ResolveCheckoutContext {
	input: CheckoutBody;
	provider: PaymentProvider;
	user: User;
	request: Request | undefined;
	endpointContext: GenericEndpointContext;
}

export interface CheckoutRedirectUrls {
	success: AbsoluteUrl;
	failure: AbsoluteUrl;
	cancel: AbsoluteUrl;
	pending: AbsoluteUrl;
}

export interface CheckoutCreatedContext {
	input: CheckoutBody;
	provider: PaymentProvider;
	/** The checkout as sent to the provider, without `providerData`, URLs and the request key. */
	canonicalRequest: Omit<PaymentCheckoutInput, "providerData" | "idempotencyKey" | "urls">;
	checkoutResult: {
		providerOrderId: string;
		providerCheckoutId: string;
		/** The hosted page, when the checkout is payable and the provider reported one. */
		checkoutUrl?: AbsoluteUrl;
		status: CanonicalStatus;
		expiresAt?: Date;
	};
	/** The provider checkout was found again after its create response was lost. */
	recovered: boolean;
	user: User;
	orderReferenceId: string;
	record: {
		userId: string;
		provider: string;
		orderReferenceId: string;
		providerOrderId: string;
		providerCheckoutId: string;
		status: CanonicalStatus;
		amountMinor: number;
		currency: PaymentCurrency;
	};
	endpointContext: GenericEndpointContext;
}

export interface AcceptPartialPaymentContext {
	order: PaymentPersistedOrder;
	/** The money the payment still holds: captured, minus any amount a void reversed. */
	capturedAmountMinor: number;
	amountMinor: number;
	endpointContext: GenericEndpointContext;
}

export interface CheckoutSubpluginOptions {
	/**
	 * Required. Prices the checkout on the server from the browser's input (`additionalData`, the
	 * user, the provider) and returns the amount, description and every other server-owned field.
	 */
	resolveCheckout: (ctx: ResolveCheckoutContext) => Promise<ResolvedCheckout> | ResolvedCheckout;
	/** Default destinations after the verified return. Relative paths resolve against `baseURL`. */
	successUrl?: string;
	failureUrl?: string;
	cancelUrl?: string;
	/** Where a payer goes while the payment is still payable or in progress. */
	pendingUrl?: string;
	/** Extra exact origins (beyond `baseURL` and the configured URLs) redirects may target. */
	trustedRedirectOrigins?: string[];
	/**
	 * Lets users of the Better Auth anonymous plugin check out. A session is always required:
	 * orders are owner-scoped.
	 */
	allowAnonymousUsers?: boolean;
	generateOrderReferenceId?: () => string;
	/**
	 * Runs once after the provider checkout is recorded, including a checkout recovered after its
	 * create response was lost; retried until it returns.
	 */
	onCheckoutCreated?: (ctx: CheckoutCreatedContext) => Promise<void> | void;
	/**
	 * A payment that captured less than the server-priced amount is recorded as
	 * `partially_captured` either way. By default its payer is sent to the failure page with
	 * `code=UNDERPAID`; return true (or set `true`) to treat it as a completed checkout instead.
	 */
	acceptPartialPayment?:
		| boolean
		| ((ctx: AcceptPartialPaymentContext) => boolean | Promise<boolean>);
}

const DEFAULT_PATHS = {
	success: "/payment/success",
	failure: "/payment/failure",
	cancel: "/payment/cancel",
	pending: "/payment/pending",
} as const;

type Destination = keyof typeof DEFAULT_PATHS;

function originOf(url: string): string | undefined {
	try {
		return new URL(url).origin;
	} catch {
		return undefined;
	}
}

class RedirectPolicy {
	constructor(
		private readonly options: Omit<CheckoutSubpluginOptions, "resolveCheckout">,
		private readonly baseURL: string,
	) {}

	/** Exact origins a Location header may point at. Never derived from the request's Host. */
	allowedOrigins(): Set<string> {
		const origins = new Set<string>();
		const candidates = [
			this.baseURL,
			...(this.options.trustedRedirectOrigins ?? []),
			...Object.keys(DEFAULT_PATHS).map((key) => this.options[`${key as Destination}Url`]),
		];
		for (const candidate of candidates) {
			if (!candidate) continue;
			const origin = originOf(new URL(candidate, this.baseURL).toString());
			if (origin) origins.add(origin);
		}
		return origins;
	}

	resolve(value: string | undefined, destination: Destination): AbsoluteUrl {
		let url: string;
		try {
			url = new URL(
				value ?? this.options[`${destination}Url`] ?? DEFAULT_PATHS[destination],
				this.baseURL,
			).toString();
		} catch {
			throw invalidUrl(`${destination}Url`);
		}
		if (!isAbsoluteUrl(url)) throw invalidUrl(`${destination}Url`);
		const origin = originOf(url);
		if (!origin || !this.allowedOrigins().has(origin))
			throw invalidUrl(`${destination}Url origin is not an allowed redirect origin`);
		return url;
	}

	isAllowed(url: string): url is AbsoluteUrl {
		const origin = originOf(url);
		return isAbsoluteUrl(url) && origin !== undefined && this.allowedOrigins().has(origin);
	}
}

function requireSessionUser(
	session: { user?: User } | null,
	options: Pick<CheckoutSubpluginOptions, "allowAnonymousUsers">,
): User {
	if (!session?.user?.id) {
		throw new APIError("UNAUTHORIZED", {
			message: PAYMENT_ERROR_CODES.AUTH_REQUIRED.message,
			code: "AUTH_REQUIRED",
		});
	}
	if (
		options.allowAnonymousUsers !== true &&
		"isAnonymous" in session.user &&
		session.user.isAnonymous === true
	) {
		throw new APIError("UNAUTHORIZED", {
			message: PAYMENT_ERROR_CODES.ANONYMOUS_USER_NOT_ALLOWED.message,
			code: "ANONYMOUS_USER_NOT_ALLOWED",
		});
	}
	return session.user;
}

export function requireProvider(
	providers: Record<string, PaymentProvider>,
	providerId: string,
): PaymentProvider {
	const provider = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
	if (!provider) {
		throw new APIError("BAD_REQUEST", {
			message: `${PAYMENT_ERROR_CODES.PROVIDER_NOT_CONFIGURED.message}: \`${providerId}\``,
			code: "PROVIDER_NOT_CONFIGURED",
		});
	}
	return provider;
}

function rejectUntrustedClientFields(body: Record<string, unknown>): void {
	const supplied = SERVER_ONLY_FIELDS.filter((field) => body[field] !== undefined);
	if (supplied.length === 0) return;
	throw new APIError("BAD_REQUEST", {
		code: "CHECKOUT_CLIENT_FIELDS_FORBIDDEN",
		message: `${PAYMENT_ERROR_CODES.CHECKOUT_CLIENT_FIELDS_FORBIDDEN.message}: ${supplied.join(", ")}`,
	});
}

/** `{ firstName, lastName, email }` from the Better Auth user. */
export function defaultCustomer(user: User): PaymentCustomer {
	const [firstName, ...rest] = (user.name ?? "").trim().split(/\s+/).filter(Boolean);
	const lastName = rest.join(" ");
	return compact({
		firstName: firstName || undefined,
		lastName: lastName || undefined,
		email: user.email || undefined,
	});
}

/**
 * The payer sent to the provider. Later sources override earlier ones field by field:
 * `mapUserToCustomer` (or the user's name and email), then the browser's `customer`, then the
 * server-resolved `customer`, so the browser can fill gaps but never override what the server set.
 */
async function resolveCustomer(
	mapUserToCustomer: MapUserToCustomer | undefined,
	user: User,
	ctx: GenericEndpointContext,
	...overrides: Array<PaymentCustomer | undefined>
): Promise<PaymentCustomer | undefined> {
	const mapped = mapUserToCustomer
		? await mapUserToCustomer({ user, request: ctx.request, endpointContext: ctx })
		: defaultCustomer(user);
	const merged = compact(Object.assign({}, mapped, ...overrides) as PaymentCustomer);
	return Object.keys(merged).length > 0 ? merged : undefined;
}

async function runResolver(
	options: CheckoutSubpluginOptions,
	resolveCtx: ResolveCheckoutContext,
): Promise<ResolvedCheckout> {
	let output: unknown;
	try {
		output = await options.resolveCheckout(resolveCtx);
	} catch (error) {
		if (error instanceof APIError) throw error;
		resolveCtx.endpointContext.context.logger.error(
			`gcc-payments: resolveCheckout failed: ${error instanceof Error ? error.message : error}`,
		);
		throw new APIError("INTERNAL_SERVER_ERROR", {
			message: "Checkout resolution failed",
			code: "RESOLVE_CHECKOUT_INCOMPLETE",
		});
	}
	const parsed = resolvedCheckoutSchema.safeParse(output);
	if (!parsed.success) {
		resolveCtx.endpointContext.context.logger.error(
			`gcc-payments: resolveCheckout returned an invalid checkout: ${parsed.error.message}`,
		);
		throw new APIError("INTERNAL_SERVER_ERROR", {
			message: PAYMENT_ERROR_CODES.RESOLVE_CHECKOUT_INCOMPLETE.message,
			code: "RESOLVE_CHECKOUT_INCOMPLETE",
		});
	}
	const data = parsed.data;
	return compact({
		...data,
		items: data.items?.map((item) => compact(item)),
		customer: data.customer ? compact(data.customer) : undefined,
	});
}

function badRequest(code: keyof typeof PAYMENT_ERROR_CODES, message?: string): APIError {
	return new APIError("BAD_REQUEST", {
		code,
		message: message ?? PAYMENT_ERROR_CODES[code].message,
	});
}

function validateAgainstProvider(provider: PaymentProvider, resolved: ResolvedCheckout): number {
	const { totalAmount } = resolved;
	if (!provider.supportedCurrencies.includes(totalAmount.currency))
		throw badRequest(
			"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
			`${PAYMENT_ERROR_CODES.CURRENCY_NOT_SUPPORTED_BY_PROVIDER.message}: ${provider.id} does not support ${totalAmount.currency}`,
		);
	const amountMinor = parseAmount(totalAmount);
	if (amountMinor <= 0) throw badRequest("INVALID_AMOUNT");
	const minimum = provider.minimumAmountMinor?.[totalAmount.currency];
	if (minimum !== undefined && amountMinor < minimum) throw badRequest("AMOUNT_BELOW_MINIMUM");
	if (resolved.items?.some((item) => item.unitPrice.currency !== totalAmount.currency))
		throw badRequest("INVALID_AMOUNT", "Every item must be priced in the checkout currency");
	const methods = resolved.allowedMethods;
	if (
		methods &&
		(!provider.capabilities.enforcesAllowedMethods ||
			methods.some((method) => !provider.supportedMethods.includes(method)))
	)
		throw badRequest("ALLOWED_METHODS_NOT_ENFORCEABLE");
	return amountMinor;
}

function readRedirectUrls(order: Pick<OrderRecord, "redirectUrls">): CheckoutRedirectUrls | null {
	if (!order.redirectUrls) return null;
	try {
		const parsed: unknown = JSON.parse(order.redirectUrls);
		if (
			isRecord(parsed) &&
			(["success", "failure", "cancel", "pending"] as const).every(
				(key) => typeof parsed[key] === "string",
			)
		)
			return parsed as unknown as CheckoutRedirectUrls;
	} catch {
		// Fall through to the configured defaults.
	}
	return null;
}

interface CheckoutResponseBase {
	provider: string;
	providerOrderId: string;
	providerCheckoutId: string;
	status: CanonicalStatus;
	orderReferenceId: string;
	/** When the hosted checkout stops accepting payment. */
	expiresAt?: Date;
}

/** Statuses of a checkout that took no payment and can never take one. */
export type ClosedCheckoutStatus = "declined" | "expired" | "canceled" | "voided" | "closed";

const CLOSED_STATUSES: ReadonlySet<string> = new Set<ClosedCheckoutStatus>([
	"declined",
	"expired",
	"canceled",
	"voided",
	"closed",
]);

/**
 * What a checkout request answers, always about the order reference's one provider checkout.
 * `payable`: send the payer to `checkoutUrl`. `paid`: the checkout took the payment (see `status`);
 * `underpaid` says it holds less than the order total (after any partial void) and
 * `acceptPartialPayment` does not accept that, which the return reports as `code=UNDERPAID`.
 * `pending`: the checkout exists but its hosted page cannot be handed out right now (it was
 * recovered without one, the provider could not be read, the page expired, or the payment is in
 * progress); poll the order by `orderReferenceId`. `closed`: the checkout ended unpaid (`status`
 * says how); it is never reopened, so start a new purchase with a new `orderReferenceId`.
 */
export type CheckoutResponse =
	| (CheckoutResponseBase & { outcome: "payable"; checkoutUrl: AbsoluteUrl })
	| (CheckoutResponseBase & { outcome: "paid"; underpaid?: true })
	| (CheckoutResponseBase & { outcome: "pending" })
	| (Omit<CheckoutResponseBase, "status"> & { outcome: "closed"; status: ClosedCheckoutStatus });

function canonicalStatus(status: string): CanonicalStatus {
	if (!isCanonicalStatus(status)) throw new Error(`gcc-payments: unknown order status ${status}`);
	return status;
}

function isClosedStatus(status: string): status is ClosedCheckoutStatus {
	return CLOSED_STATUSES.has(status);
}

/**
 * The answer for the order's checkout, classified from the current row, never from its create
 * result. A page whose expiry passed while the request waited (on a merchant hook, or callbacks) is
 * not handed out.
 */
function checkoutResponse(
	provider: PaymentProvider,
	row: OrderRecord,
	checkoutUrl: AbsoluteUrl | undefined,
	underpaid: boolean,
): CheckoutResponse {
	if (!row.providerOrderId) throw new Error("gcc-payments: the checkout has no provider order");
	const expiresAt = row.expiresAt ? new Date(row.expiresAt) : undefined;
	const base = {
		provider: provider.id,
		providerOrderId: row.providerOrderId,
		providerCheckoutId: row.providerCheckoutId ?? row.providerOrderId,
		orderReferenceId: row.orderReferenceId,
		...(expiresAt && Number.isFinite(expiresAt.getTime()) ? { expiresAt } : {}),
	};
	// A fully voided payment keeps its capture on record but is not paid.
	if (isPaidOrder(row))
		return {
			...base,
			status: canonicalStatus(row.status),
			outcome: "paid",
			...(underpaid ? { underpaid: true as const } : {}),
		};
	if (OPEN_STATUSES.has(row.status)) {
		const status = canonicalStatus(row.status);
		return checkoutUrl && !hasExpired(row)
			? { ...base, status, outcome: "payable", checkoutUrl }
			: { ...base, status, outcome: "pending" };
	}
	if (isClosedStatus(row.status)) return { ...base, status: row.status, outcome: "closed" };
	throw new Error(`gcc-payments: checkout status ${row.status} has no checkout outcome`);
}

function hasExpired(order: OrderRecord): boolean {
	if (!order.expiresAt) return false;
	const at = new Date(order.expiresAt).getTime();
	return Number.isFinite(at) && at <= Date.now();
}

function uncertainConflict(message: string): APIError {
	return new APIError("CONFLICT", { code: "CHECKOUT_CONFLICT", message });
}

/**
 * A hosted page the payer may be sent to: absolute, for a checkout the provider reports open,
 * before the effective expiry, and never the plugin's own return route (an adapter that has no page
 * for a settled checkout must not leak the return token as one). The effective expiry is the one
 * the order holds, the earliest any read reported (`earlierExpiry`): a later report never extends it.
 */
function payableUrl(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	source: { status: CanonicalStatus; checkoutUrl?: AbsoluteUrl | undefined },
	expiresAt: Date | string | null | undefined,
): AbsoluteUrl | undefined {
	const url = source.checkoutUrl;
	if (!url || !isAbsoluteUrl(url) || !OPEN_STATUSES.has(source.status)) return undefined;
	const returnRoute = `${ctx.context.baseURL.replace(/\/+$/, "")}/gcc-payments/return/${encodeURIComponent(provider.id)}/`;
	if (url.startsWith(returnRoute)) return undefined;
	if (expiresAt != null && !(new Date(expiresAt).getTime() > Date.now())) return undefined;
	return url;
}

/** The order after this request recorded or read its checkout, and its page when one can be handed out. */
interface CheckoutState {
	row: OrderRecord;
	checkoutUrl?: AbsoluteUrl;
}

type CheckoutRequest = Omit<PaymentCheckoutInput, "idempotencyKey" | "urls">;

/** Search results that could be this order's checkout: same reference, amount and currency. */
function sameOrderCandidates(
	row: OrderRecord,
	found: readonly PaymentOrderState[],
): PaymentOrderState[] {
	return found.filter((item) => {
		try {
			return (
				item.orderReferenceId === row.orderReferenceId &&
				item.totalAmount.currency === row.currency &&
				parseAmount(item.totalAmount) === row.amountMinor
			);
		} catch {
			return false;
		}
	});
}

export const checkout = (checkoutOptions: CheckoutSubpluginOptions) => {
	if (typeof checkoutOptions?.resolveCheckout !== "function")
		throw new PaymentPluginError("CHECKOUT_RESOLVER_REQUIRED");
	return (
		providers: Record<string, PaymentProvider>,
		options: PaymentOptions,
		engine: PaymentEngine,
	) => {
		function providerInput(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			attempt: CheckoutAttempt,
			request: CheckoutRequest,
		): PaymentCheckoutInput {
			if (!attempt.tokenNonce) throw new Error("gcc-payments: the checkout has no return token");
			const token = returnTokenFor(ctx.context.secret, attempt.tokenNonce).token;
			const baseURL = ctx.context.baseURL.replace(/\/+$/, "");
			const returnBase = `${baseURL}/gcc-payments/return/${encodeURIComponent(provider.id)}/${token}`;
			const requestKey = checkoutRequestKey(row);
			if (!requestKey) throw new Error("gcc-payments: the checkout has no request key");
			// The provider carries the order reference and request key from `orderReferenceId` and
			// `idempotencyKey` (in its own reference fields or metadata, within its limits), so the
			// plugin adds no metadata keys of its own.
			return {
				...request,
				idempotencyKey: requestKey,
				urls: {
					return: returnBase as AbsoluteUrl,
					cancel: `${returnBase}/cancel` as AbsoluteUrl,
					notification: defaultNotificationUrl(options, provider.id, baseURL),
				},
			};
		}

		function savedFromResult(result: PaymentCheckoutResult): SavedCheckoutResult {
			if (typeof result?.providerOrderId !== "string" || result.providerOrderId.length === 0)
				throw new APIError("BAD_GATEWAY", {
					message: "Provider returned an invalid checkout",
					code: "CHECKOUT_CREATION_FAILED",
				});
			return {
				providerOrderId: result.providerOrderId,
				providerCheckoutId: result.providerCheckoutId || result.providerOrderId,
				status: result.status,
				...(result.expiresAt ? { expiresAt: result.expiresAt } : {}),
			};
		}

		/**
		 * Sends the checkout's create request. Only a refused initial create discards the reservation:
		 * a refused replay (say, a 401 on the same-key retry) says nothing about the original request,
		 * which may have created a checkout, so its key, nonce and order are kept.
		 */
		async function sendCreate(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			attempt: CheckoutAttempt,
			hash: string,
			request: CheckoutRequest,
			mode: "initial" | "replay",
		): Promise<PaymentCheckoutResult> {
			try {
				return await provider.createCheckout(providerInput(ctx, provider, row, attempt, request), {
					logger: ctx.context.logger,
				});
			} catch (error) {
				ctx.context.logger.error(
					`gcc-payments: ${provider.id} checkout ${mode === "replay" ? "replay" : "creation"} failed: ${error instanceof Error ? error.message : error}`,
				);
				if (mode === "initial" && isDefinitiveRejection(error)) {
					try {
						await discardRejectedCheckout(ctx, row, hash, attempt);
					} catch (discardError) {
						ctx.context.logger.error(
							`gcc-payments: failed to discard a rejected checkout reservation: ${discardError instanceof Error ? discardError.message : discardError}`,
						);
					}
				}
				if (error instanceof APIError) throw error;
				if (error instanceof PaymentPluginError)
					throw new APIError("BAD_REQUEST", { message: error.message, code: error.code });
				if (error instanceof PaymentProviderError)
					throw new APIError(error.rateLimited ? "TOO_MANY_REQUESTS" : "BAD_GATEWAY", {
						message: error.message,
						code: error.rateLimited ? "PROVIDER_RATE_LIMITED" : "CHECKOUT_CREATION_FAILED",
					});
				throw new APIError("INTERNAL_SERVER_ERROR", {
					message: PAYMENT_ERROR_CODES.CHECKOUT_CREATION_FAILED.message,
					code: "CHECKOUT_CREATION_FAILED",
				});
			}
		}

		/**
		 * Re-reads the checkout and applies the answer, so a replay reports its current outcome and,
		 * for an open checkout, a fresh hosted page. A failed read keeps the stored state.
		 */
		async function readCheckout(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			providerOrderId: string,
			/** A snapshot the caller already read, with the plan taken before that read (round 24). */
			remote?: { snapshot: PaymentOrderState; plan: EvidencePlan },
		): Promise<CheckoutState & { verified: boolean }> {
			try {
				const reconciled = await reconcileOrder(ctx, engine, provider, row, providerOrderId, {
					...(remote ? { remote } : {}),
				});
				const order = reconciled.order;
				const checkoutUrl = payableUrl(ctx, provider, reconciled.remote, order.expiresAt);
				return { row: order, verified: true, ...(checkoutUrl ? { checkoutUrl } : {}) };
			} catch (error) {
				ctx.context.logger.warn(
					`gcc-payments: could not verify the checkout of order ${row.id}: ${error instanceof Error ? error.message : error}`,
				);
				return { row, verified: false };
			}
		}

		/**
		 * Records a create (or same-key replay) response under the claim. A response that is not plainly
		 * payable (a charge captured or declined at create, a replay reporting the charge's current
		 * state, a missing page) is verified through the shared reconciliation path before anyone acts
		 * on it, so the payer gets the real outcome and its money is recorded.
		 *
		 * The order the response showed (`PaymentCheckoutResult.order`, round 15: a same-key replay of a
		 * charge already captured and refunded) is booked in the same write that binds the checkout,
		 * with its completeness, so a verification read that lags it cannot lose its refunds. The
		 * verification read then joins what was booked, as every later observation does.
		 */
		async function recordCreated(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			hash: string,
			owned: CheckoutAttempt,
			result: PaymentCheckoutResult,
			recovered: boolean,
			/** The plan taken from `row` before the create (or replay) was sent (round 24). */
			plan: EvidencePlan,
		): Promise<CheckoutState & { attempt: CheckoutAttempt }> {
			const saved = savedFromResult(result);
			const recorded = await recordCheckoutResult(ctx, engine, provider, row, hash, owned, {
				result: recovered ? { ...saved, recovered: true } : saved,
				facts: createTimeFacts(result.status),
				// What the create (or its same-key replay) showed is booked in the binding write
				// (round 15): its refunds are not lost to a later read that lags them. Under the plan taken
				// before the request (round 24, engine blocker 2): a capture a webhook confirmed or a
				// decision settled meanwhile is never restored by the older response.
				observed: result.order,
				plan,
			});
			const url =
				result.status === "new" ? payableUrl(ctx, provider, result, result.expiresAt) : undefined;
			if (url) return { ...recorded, checkoutUrl: url };
			const read = await readCheckout(ctx, provider, recorded.row, saved.providerOrderId);
			return { ...read, attempt: recorded.attempt };
		}

		/**
		 * Recovers a checkout whose create response was lost, without ever creating a second checkout
		 * outside the provider's own idempotency: from the provider order already bound to it (a webhook
		 * adopted it), from `findCheckoutsByReference` matched on the exact request key, or by re-sending
		 * the identical create (same key, same return URL) while the provider's replay window, measured
		 * from the first create, is open. That also covers a search that failed or was capped. The
		 * recovered checkout then follows the normal path: its snapshot is applied, the created hook
		 * runs, and the payer gets its real outcome.
		 */
		async function recoverCheckout(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			uncertain: OrderRecord,
			hash: string,
			request: CheckoutRequest,
		): Promise<CheckoutState & { attempt: CheckoutAttempt }> {
			const { row, attempt: owned } = await claimUncertainCheckout(ctx, uncertain, hash);
			try {
				const found = await findLostCheckout(ctx, provider, row, owned.startedAt);
				// Checked after the last awaited step: the replay is sent right after, synchronously.
				if (
					found.kind === "unresolved" &&
					replayWindowOpen(provider.capabilities.replayableCreateWindowMs, owned.startedAt)
				) {
					// The identical request with the same key: the provider answers with the checkout it
					// already created, or creates it now if the first request never arrived.
					const plan = evidencePlan(row);
					const result = await sendCreate(ctx, provider, row, owned, hash, request, "replay");
					return await recordCreated(ctx, provider, row, hash, owned, result, true, plan);
				}
				if (found.kind === "unresolved")
					throw uncertainConflict(`Checkout outcome is uncertain: ${found.reason}`);
				const candidate = found.remote;
				const recorded = await recordCheckoutResult(ctx, engine, provider, row, hash, owned, {
					result: {
						providerOrderId: candidate.providerOrderId,
						providerCheckoutId: candidate.providerOrderId,
						status: candidate.status,
						...(candidate.expiresAt ? { expiresAt: candidate.expiresAt } : {}),
						recovered: true,
					},
					plan: found.plan,
				});
				// The recovered snapshot is applied under the plan taken before its read (round 24, engine
				// blocker 2), never under the post-binding row's.
				const read = await readCheckout(ctx, provider, recorded.row, candidate.providerOrderId, {
					snapshot: candidate,
					plan: found.plan,
				});
				return { ...read, attempt: recorded.attempt };
			} catch (error) {
				try {
					await releaseCheckoutClaim(ctx, row, hash, owned);
				} catch {
					ctx.context.logger.error("gcc-payments: failed to release the checkout recovery claim");
				}
				throw error;
			}
		}

		/**
		 * The provider checkout a lost create produced, by identity only: the provider order a webhook
		 * already bound (read again with the secret key), or the one search result carrying exactly the
		 * request key the engine sent. Every result shares the order's reference, amount and currency
		 * with anything else made for it, so those alone prove nothing.
		 */
		async function findLostCheckout(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			/** Epoch ms of the first create request, which bounds a provider's date-ranged search. */
			startedAt: number | undefined,
		): Promise<
			| { kind: "found"; remote: PaymentOrderState; plan: EvidencePlan }
			| { kind: "unresolved"; reason: string }
		> {
			const logger = ctx.context.logger;
			const requestKey = checkoutRequestKey(row);
			// Taken before the read or search, from the row the recovery claimed (round 24, engine
			// blocker 2): whatever the recovery books from them commits under it.
			const plan = evidencePlan(row);
			if (row.providerOrderId) {
				let remote: PaymentOrderState;
				try {
					remote = await provider.fetchOrder(row.providerOrderId, { logger });
				} catch (error) {
					// The provider order is bound: a typed money discrepancy its read raised is this order's,
					// so its evidence and unexplained money hold a block before the conflict answers
					// (round 14, important 4). What the failed read attached is still an observation of the
					// bound order, booked after its checks (round 16, engine item 6).
					if (isDiscrepancy(error))
						await commitBlock(ctx, { engine, provider }, orderById(row.id), error, {}, plan);
					const attached = observedOrderOf(error);
					if (attached)
						await applyObservedOrder(
							ctx,
							engine,
							provider,
							orderById(row.id),
							attached,
							false,
							plan,
						);
					throw uncertainConflict(
						`Checkout outcome is uncertain and could not be verified yet; retry later (${error instanceof Error ? error.message : error})`,
					);
				}
				if (
					remote.providerOrderId !== row.providerOrderId ||
					(remote.requestKey && requestKey && remote.requestKey !== requestKey)
				)
					throw uncertainConflict(
						"The provider checkout bound to this order does not match its request; an operator must resolve it",
					);
				return { kind: "found", remote, plan };
			}
			if (!provider.findCheckoutsByReference)
				return { kind: "unresolved", reason: "no provider checkout was found yet; retry later" };
			let found: PaymentOrderState[];
			try {
				found = await provider.findCheckoutsByReference(
					row.orderReferenceId,
					{ logger },
					{
						...(requestKey ? { idempotencyKey: requestKey } : {}),
						...(startedAt !== undefined
							? { firstRequestedAt: new Date(startedAt).toISOString() }
							: {}),
					},
				);
			} catch (error) {
				return {
					kind: "unresolved",
					reason: `the provider search could not be completed; retry later (${error instanceof Error ? error.message : error})`,
				};
			}
			const matches = sameOrderCandidates(row, found);
			const exact = matches.filter((item) => requestKey && item.requestKey === requestKey);
			if (exact.length > 1)
				throw uncertainConflict(
					"Several provider checkouts carry this order's request key; an operator must resolve it",
				);
			const [remote] = exact;
			if (remote) return { kind: "found", remote, plan };
			return {
				kind: "unresolved",
				reason:
					matches.length > 0
						? "provider checkouts carry this reference, but none carries this order's request key; an operator must resolve it"
						: "no provider checkout was found yet; retry later",
			};
		}

		async function deliverCreatedHook(
			ctx: GenericEndpointContext,
			hookContext: Omit<CheckoutCreatedContext, "checkoutResult" | "record" | "recovered">,
			provider: PaymentProvider,
			row: OrderRecord,
			attempt: CheckoutAttempt,
			hash: string,
			checkoutUrl: AbsoluteUrl | undefined,
		): Promise<OrderRecord> {
			const result = attempt.result;
			if (!result || attempt.hooked || !attempt.processingToken) return row;
			try {
				// A declined or dead checkout has nothing to integrate; the claim just ends.
				if (
					checkoutOptions.onCheckoutCreated &&
					result.status !== "declined" &&
					!isDeadCheckout(row)
				) {
					const hook = checkoutOptions.onCheckoutCreated;
					await whileHoldingCheckoutClaim(ctx, row, hash, attempt, async () =>
						hook({
							...hookContext,
							recovered: result.recovered === true,
							checkoutResult: {
								providerOrderId: result.providerOrderId,
								providerCheckoutId: result.providerCheckoutId,
								status: result.status,
								...(checkoutUrl ? { checkoutUrl } : {}),
								...(result.expiresAt ? { expiresAt: new Date(result.expiresAt) } : {}),
							},
							record: {
								userId: hookContext.user.id,
								provider: provider.id,
								orderReferenceId: row.orderReferenceId,
								providerOrderId: result.providerOrderId,
								providerCheckoutId: result.providerCheckoutId,
								// Written by the engine: canonical, and a currency checked at reservation.
								status: row.status as CanonicalStatus,
								amountMinor: row.amountMinor,
								currency: row.currency as PaymentCurrency,
							},
						}),
					);
				}
				return await finishHook(ctx, row, hash, attempt);
			} catch (error) {
				try {
					await releaseCheckoutClaim(ctx, row, hash, attempt);
				} catch {
					ctx.context.logger.error("gcc-payments: failed to release the checkout hook claim");
				}
				throw error;
			}
		}

		/**
		 * Answers the request from the order's checkout. A replay reads the provider again: the hosted
		 * page is a bearer link and is never stored, and the fresh read also reports money or an end the
		 * order has not heard of yet. An open checkout that cannot be read is answered `pending`, and
		 * one already past its expiry is refused, so an overdue page is never handed out unverified.
		 */
		async function answerExisting(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			reservation: Extract<ReservedCheckout, { kind: "replay" | "resume" }>,
			hookContext: Omit<CheckoutCreatedContext, "checkoutResult" | "record" | "recovered">,
			hash: string,
		): Promise<CheckoutState> {
			let { row } = reservation;
			let checkoutUrl: AbsoluteUrl | undefined;
			if (row.providerOrderId) {
				const read = await readCheckout(ctx, provider, row, row.providerOrderId);
				if (!read.verified && OPEN_STATUSES.has(row.status) && hasExpired(row))
					throw uncertainConflict(
						"The checkout is past its expiry and could not be verified; retry shortly",
					);
				row = read.row;
				checkoutUrl = read.checkoutUrl;
			}
			if (reservation.kind === "resume")
				row = await deliverCreatedHook(
					ctx,
					hookContext,
					provider,
					row,
					reservation.attempt,
					hash,
					checkoutUrl,
				);
			return { row, ...(checkoutUrl ? { checkoutUrl } : {}) };
		}

		/** The order as stored now. */
		async function reloadOrder(ctx: GenericEndpointContext, order: OrderRecord) {
			return (
				(await ctx.context.adapter.findOne<OrderRecord>({
					model: ORDER_MODEL,
					where: [{ field: "id", value: order.id }],
				})) ?? order
			);
		}

		async function acceptsPartial(
			ctx: GenericEndpointContext,
			order: OrderRecord,
			retainedMinor: number,
		) {
			const accept = checkoutOptions.acceptPartialPayment;
			if (typeof accept !== "function") return accept === true;
			try {
				return (
					(await accept({
						order: publicOrder(order),
						capturedAmountMinor: retainedMinor,
						amountMinor: order.amountMinor,
						endpointContext: ctx,
					})) === true
				);
			} catch (error) {
				ctx.context.logger.error(
					`gcc-payments: acceptPartialPayment failed; treating the payment as underpaid: ${error instanceof Error ? error.message : error}`,
				);
				return false;
			}
		}

		/** A merchant decision is re-checked against the order this many times before it is refused. */
		const PARTIAL_DECISIONS = 3;

		/**
		 * Whether the order is paid and, if so, whether it falls short of what completes the checkout:
		 * the money it still holds (captured, minus a partial void) is below the server-priced total
		 * and the merchant's partial-payment policy does not accept it. The checkout answer and the
		 * return both use it, so they agree. An authorisation completes it before any capture.
		 *
		 * An asynchronous policy decides about the order it was shown. Money can move while it runs
		 * (a reversal committed by a webhook), so the row is read again afterwards and, when it
		 * changed, the decision is taken again on the new row. The answer always describes the row it
		 * returns.
		 */
		async function decidePayment(
			ctx: GenericEndpointContext,
			initial: OrderRecord,
		): Promise<{ order: OrderRecord; paid: boolean; underpaid: boolean }> {
			let order = initial;
			for (let decision = 1; ; decision++) {
				// Money decides, never a status alone: an unpaid `closed` checkout is not paid.
				const paid = isPaidOrder(order);
				if (!paid || order.status === "authorised") return { order, paid, underpaid: false };
				const { captured, voided } = balances(order);
				const retained = captured - voided;
				if (retained >= order.amountMinor) return { order, paid, underpaid: false };
				if (decision > PARTIAL_DECISIONS) return { order, paid, underpaid: true };
				const accepted = await acceptsPartial(ctx, order, retained);
				if (typeof checkoutOptions.acceptPartialPayment !== "function")
					return { order, paid, underpaid: !accepted };
				const latest = await reloadOrder(ctx, order);
				if ((latest.version ?? 0) === (order.version ?? 0))
					return { order: latest, paid, underpaid: !accepted };
				order = latest;
			}
		}

		const returnHandler = async (ctx: GenericEndpointContext, intent: "return" | "cancel") => {
			const policy = new RedirectPolicy(checkoutOptions, ctx.context.baseURL);
			const fallback = policy.resolve(undefined, "pending");
			let destination: AbsoluteUrl = fallback;
			try {
				destination = await resolveReturnDestination(ctx, policy, intent);
			} catch (error) {
				ctx.context.logger.error(
					`gcc-payments: return redirect fell back to the pending page: ${error instanceof Error ? error.message : error}`,
				);
			}
			throw ctx.redirect(policy.isAllowed(destination) ? destination : fallback);
		};

		async function resolveReturnDestination(
			ctx: GenericEndpointContext,
			policy: RedirectPolicy,
			intent: "return" | "cancel",
		): Promise<AbsoluteUrl> {
			const providerId = String(ctx.params?.provider ?? "");
			const token = String(ctx.params?.token ?? "");
			const fallback = policy.resolve(undefined, "pending");
			if (!RETURN_TOKEN_PATTERN.test(token)) return fallback;
			const found = await ctx.context.adapter.findOne<OrderRecord>({
				model: ORDER_MODEL,
				where: [{ field: "returnTokenHash", value: hashReturnToken(token) }],
			});
			if (!found || found.provider !== providerId) return fallback;
			let order = found;
			const provider = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
			const urls = readRedirectUrls(order);
			const target = (destination: Destination, code?: string): AbsoluteUrl => {
				const stored = urls?.[destination];
				const url = new URL(stored ?? policy.resolve(undefined, destination));
				url.searchParams.set("orderReferenceId", order.orderReferenceId);
				if (code) url.searchParams.set("code", code);
				return url.toString() as AbsoluteUrl;
			};
			const hinted = ctx.query?.tap_id;
			if (
				typeof hinted === "string" &&
				hinted.length > 0 &&
				order.providerOrderId &&
				hinted !== order.providerOrderId
			) {
				// A mismatched provider hint learns nothing about the order, not even its reference.
				ctx.context.logger.warn("gcc-payments: a return named another provider order; ignoring it");
				return fallback;
			}
			// A settled order skips the read; its owed callbacks are still delivered below. A checkout
			// that ended unpaid is read anyway: a capture the payer just made supersedes the end.
			if (
				provider &&
				order.providerOrderId &&
				(!isSettledStatus(order.status) || isDeadCheckout(order))
			) {
				try {
					const reconciled = await reconcileOrder(
						ctx,
						engine,
						provider,
						order,
						order.providerOrderId,
					);
					order = reconciled.order;
				} catch (error) {
					ctx.context.logger.error(
						`gcc-payments: return verification for order ${order.id} failed: ${error instanceof Error ? error.message : error}`,
					);
					await deliverCallbacksQuietly(ctx, engine, order);
					if (error instanceof PaymentPluginError && error.code === "AMOUNT_MISMATCH")
						return target("failure", "AMOUNT_MISMATCH");
					return target("pending");
				}
			}
			await deliverCallbacksQuietly(ctx, engine, order);
			// Merchant callbacks can run for a while; a reversal committed meanwhile decides the answer,
			// and so does one committed while the merchant's partial-payment policy runs.
			const decided = await decidePayment(ctx, await reloadOrder(ctx, order));
			order = decided.order;
			const status = order.status;
			// A partially voided payment still holds money: it is paid, by what it retains.
			if (decided.paid)
				return decided.underpaid ? target("failure", "UNDERPAID") : target("success");
			if (status === "canceled") return target("cancel");
			if (["declined", "expired", "voided", "closed"].includes(status)) return target("failure");
			return target(intent === "cancel" ? "cancel" : "pending");
		}

		// Providers append their own parameters to the return URL; only Tap's charge ID is read.
		const returnQuery: PublicSchema<CheckoutReturnQuery | undefined> = z
			.object({ tap_id: z.string().max(255).optional() })
			.passthrough()
			.optional();

		return {
			gccPaymentsCheckout: createAuthEndpoint(
				"/gcc-payments/checkout",
				{ method: "POST", body: checkoutBodySchema },
				async (ctx) => {
					const user = requireSessionUser(await getSessionFromCtx(ctx), checkoutOptions);
					rejectUntrustedClientFields(ctx.body);
					const input: CheckoutBody = compact({
						provider: ctx.body.provider,
						orderReferenceId: ctx.body.orderReferenceId,
						customer: ctx.body.customer ? compact(ctx.body.customer) : undefined,
						locale: ctx.body.locale,
						allowedMethods: ctx.body.allowedMethods,
						additionalData: ctx.body.additionalData,
					});
					const provider = requireProvider(providers, input.provider);
					const resolved = await runResolver(checkoutOptions, {
						input,
						provider,
						user,
						request: ctx.request,
						endpointContext: ctx,
					});
					const allowedMethods = resolved.allowedMethods ?? input.allowedMethods;
					const amountMinor = validateAgainstProvider(provider, {
						...resolved,
						...(allowedMethods ? { allowedMethods } : {}),
					});
					const customer = await resolveCustomer(
						options.mapUserToCustomer,
						user,
						ctx,
						input.customer,
						resolved.customer,
					);
					const orderReferenceId =
						resolved.orderReferenceId ??
						input.orderReferenceId ??
						checkoutOptions.generateOrderReferenceId?.() ??
						`gccp_${randomUUID()}`;
					const policy = new RedirectPolicy(checkoutOptions, ctx.context.baseURL);
					const redirects: CheckoutRedirectUrls = {
						success: policy.resolve(resolved.successUrl, "success"),
						failure: policy.resolve(resolved.failureUrl, "failure"),
						cancel: policy.resolve(resolved.cancelUrl, "cancel"),
						pending: policy.resolve(resolved.pendingUrl, "pending"),
					};
					const metadata = { ...(resolved.metadata ?? {}) };
					const request: CheckoutRequest = compact({
						orderReferenceId,
						description: resolved.description,
						totalAmount: resolved.totalAmount,
						items: resolved.items,
						customer,
						locale: resolved.locale ?? input.locale,
						expiresInMinutes: resolved.expiresInMinutes,
						allowedMethods,
						metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
						providerData: resolved.providerData,
					});
					const hash = commandInputHash({
						...request,
						provider: provider.id,
						userId: user.id,
						redirects,
					});
					const issued = createReturnToken(ctx.context.secret);
					const reservation = await reserveCheckoutOrder(
						ctx,
						{
							userId: user.id,
							provider: provider.id,
							orderReferenceId,
							amountMinor,
							currency: resolved.totalAmount.currency,
							...(Object.keys(metadata).length > 0 ? { metadata: JSON.stringify(metadata) } : {}),
							redirectUrls: JSON.stringify(redirects),
							returnTokenHash: issued.hash,
						},
						hash,
						{
							requestKey: deriveIdempotencyKey("checkout", orderReferenceId, hash),
							tokenNonce: issued.nonce,
						},
					);
					const { providerData: _providerData, ...canonicalRequest } = request;
					const hookContext = {
						input,
						provider,
						canonicalRequest,
						user,
						orderReferenceId,
						endpointContext: ctx,
					};
					let answer: CheckoutState;
					if (reservation.kind === "replay" || reservation.kind === "resume") {
						answer = await answerExisting(ctx, provider, reservation, hookContext, hash);
					} else {
						// The plan is taken before the create is sent (round 24, engine blocker 2), in its own
						// statement ahead of the call (round 25, engine review nit).
						const recorded =
							reservation.kind === "created"
								? await (async () => {
										const plan = evidencePlan(reservation.row);
										const created = await sendCreate(
											ctx,
											provider,
											reservation.row,
											reservation.attempt,
											hash,
											request,
											"initial",
										);
										return recordCreated(
											ctx,
											provider,
											reservation.row,
											hash,
											reservation.attempt,
											created,
											false,
											plan,
										);
									})()
								: await recoverCheckout(ctx, provider, reservation.row, hash, request);
						const row = await deliverCreatedHook(
							ctx,
							hookContext,
							provider,
							recorded.row,
							recorded.attempt,
							hash,
							recorded.checkoutUrl,
						);
						answer = {
							row,
							...(recorded.checkoutUrl ? { checkoutUrl: recorded.checkoutUrl } : {}),
						};
					}
					await deliverCallbacksQuietly(ctx, engine, answer.row);
					// The answer reflects what callback delivery and the partial-payment policy left: a
					// reversal may have landed meanwhile.
					const decided = await decidePayment(ctx, await reloadOrder(ctx, answer.row));
					return ctx.json(
						checkoutResponse(
							provider,
							decided.order,
							answer.checkoutUrl,
							decided.paid && decided.underpaid,
						),
					);
				},
			),
			gccPaymentsReturn: createAuthEndpoint(
				"/gcc-payments/return/:provider/:token",
				{ method: "GET", query: returnQuery, metadata: { isAction: false } },
				async (ctx) => returnHandler(ctx, "return"),
			),
			gccPaymentsReturnCancel: createAuthEndpoint(
				"/gcc-payments/return/:provider/:token/cancel",
				{ method: "GET", query: returnQuery, metadata: { isAction: false } },
				async (ctx) => returnHandler(ctx, "cancel"),
			),
		};
	};
};
