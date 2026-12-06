import { randomUUID } from "node:crypto";
import type { GenericEndpointContext, User } from "better-auth";
import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { z } from "zod";
import {
	errorMessage,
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
	claimUncertainCheckout,
	createTimeFacts,
	discardRejectedCheckout,
	finishHook,
	type ReservedCheckout,
	recordCheckoutResult,
	releaseCheckoutClaim,
	reserveCheckoutOrder,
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
import { type EvidencePlan, type EvidenceWriter, openEvidence } from "./commit";
import type { CheckoutAttempt, SavedCheckoutResult } from "./journals";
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
	badRequest,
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
	requireProvider,
} from "./shared";
import { isDiscrepancy } from "./validate";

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
	additionalData: checkoutDataSchema.optional(),
	...Object.fromEntries(SERVER_ONLY_FIELDS.map((field) => [field, z.unknown().optional()])),
});

/** What the browser may send; `resolveCheckout` sets the price and destinations. */
export interface CheckoutBody {
	provider: string;
	orderReferenceId?: string;
	customer?: PaymentCustomer;
	locale?: PaymentLocale;
	allowedMethods?: PaymentMethod[];
	additionalData?: Record<string, unknown>;
}

export interface CheckoutBodyInput {
	provider: string;
	orderReferenceId?: string | undefined;
	customer?: { [K in keyof PaymentCustomer]?: string | undefined } | undefined;
	locale?: PaymentLocale | undefined;
	allowedMethods?: PaymentMethod[] | undefined;
	additionalData?: Record<string, unknown> | undefined;
}

export interface ParsedCheckoutBody extends CheckoutBodyInput {
	[field: string]: unknown;
}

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
	/** Overrides `mapUserToCustomer` and the browser's payer details. */
	customer?: PaymentCustomer;
	locale?: PaymentLocale;
	allowedMethods?: PaymentMethod[];
	expiresInMinutes?: number;
	successUrl?: string;
	failureUrl?: string;
	cancelUrl?: string;
	pendingUrl?: string;
	/** Trusted data the selected adapter interprets; never echoed to the browser. */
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
	canonicalRequest: Omit<PaymentCheckoutInput, "providerData" | "idempotencyKey" | "urls">;
	checkoutResult: {
		providerOrderId: string;
		providerCheckoutId: string;
		checkoutUrl?: AbsoluteUrl;
		status: CanonicalStatus;
		expiresAt?: Date;
	};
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
	/** Captured money minus any amount a void reversed. */
	capturedAmountMinor: number;
	amountMinor: number;
	endpointContext: GenericEndpointContext;
}

export interface CheckoutSubpluginOptions {
	resolveCheckout: (ctx: ResolveCheckoutContext) => Promise<ResolvedCheckout> | ResolvedCheckout;
	/** Default destinations after the verified return, relative to `baseURL`. */
	successUrl?: string;
	failureUrl?: string;
	cancelUrl?: string;
	pendingUrl?: string;
	trustedRedirectOrigins?: string[];
	/** Lets anonymous-plugin users check out; a session is still required. */
	allowAnonymousUsers?: boolean;
	generateOrderReferenceId?: () => string;
	/** Runs once per recorded checkout, recovered ones included, and is retried until it returns. */
	onCheckoutCreated?: (ctx: CheckoutCreatedContext) => Promise<void> | void;
	/** Treats an underpaid payment as completed; by default the payer gets `code=UNDERPAID`. */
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

	/** Never derived from the request's Host. */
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

function rejectUntrustedClientFields(body: Record<string, unknown>): void {
	const supplied = SERVER_ONLY_FIELDS.filter((field) => body[field] !== undefined);
	if (supplied.length === 0) return;
	throw badRequest(
		"CHECKOUT_CLIENT_FIELDS_FORBIDDEN",
		`${PAYMENT_ERROR_CODES.CHECKOUT_CLIENT_FIELDS_FORBIDDEN.message}: ${supplied.join(", ")}`,
	);
}

export function defaultCustomer(user: User): PaymentCustomer {
	const [firstName, ...rest] = (user.name ?? "").trim().split(/\s+/).filter(Boolean);
	const lastName = rest.join(" ");
	return compact({
		firstName: firstName || undefined,
		lastName: lastName || undefined,
		email: user.email || undefined,
	});
}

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
			`gcc-payments: resolveCheckout failed: ${errorMessage(error)}`,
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
	} catch {}
	return null;
}

interface CheckoutResponseBase {
	provider: string;
	providerOrderId: string;
	providerCheckoutId: string;
	status: CanonicalStatus;
	orderReferenceId: string;
	expiresAt?: Date;
}

export type ClosedCheckoutStatus = "declined" | "expired" | "canceled" | "voided" | "closed";

const CLOSED_STATUSES: ReadonlySet<string> = new Set<ClosedCheckoutStatus>([
	"declined",
	"expired",
	"canceled",
	"voided",
	"closed",
]);

/** `payable` has a `checkoutUrl`; `pending` means poll; `closed` needs a new reference. */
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

interface CheckoutState {
	row: OrderRecord;
	checkoutUrl?: AbsoluteUrl;
}

type CheckoutRequest = Omit<PaymentCheckoutInput, "idempotencyKey" | "urls">;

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

		/** Only a refused initial create discards the reservation; a refused replay proves nothing. */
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
					`gcc-payments: ${provider.id} checkout ${mode === "replay" ? "replay" : "creation"} failed: ${errorMessage(error)}`,
				);
				if (mode === "initial" && isDefinitiveRejection(error)) {
					try {
						await discardRejectedCheckout(ctx, row, hash, attempt);
					} catch (discardError) {
						ctx.context.logger.error(
							`gcc-payments: failed to discard a rejected checkout reservation: ${errorMessage(discardError)}`,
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

		async function readCheckout(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			providerOrderId: string,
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
					`gcc-payments: could not verify the checkout of order ${row.id}: ${errorMessage(error)}`,
				);
				return { row, verified: false };
			}
		}

		async function recordCreated(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			hash: string,
			owned: CheckoutAttempt,
			result: PaymentCheckoutResult,
			recovered: boolean,
			writer: EvidenceWriter,
		): Promise<CheckoutState & { attempt: CheckoutAttempt }> {
			const saved = savedFromResult(result);
			const recorded = await recordCheckoutResult(ctx, row, hash, owned, {
				result: recovered ? { ...saved, recovered: true } : saved,
				facts: createTimeFacts(result.status),
				observed: result.order,
				writer,
			});
			const url =
				result.status === "new" ? payableUrl(ctx, provider, result, result.expiresAt) : undefined;
			if (url) return { ...recorded, checkoutUrl: url };
			const read = await readCheckout(ctx, provider, recorded.row, saved.providerOrderId);
			return { ...read, attempt: recorded.attempt };
		}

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
				if (found.kind === "unresolved") {
					// Checked after the last await: the replay is sent right after, synchronously.
					if (!replayWindowOpen(provider.capabilities.replayableCreateWindowMs, owned.startedAt))
						throw uncertainConflict(`Checkout outcome is uncertain: ${found.reason}`);
					const writer = openEvidence(ctx, { engine, provider }, orderById(row.id), row);
					const result = await sendCreate(ctx, provider, row, owned, hash, request, "replay");
					return await recordCreated(ctx, provider, row, hash, owned, result, true, writer);
				}
				const candidate = found.remote;
				const recorded = await recordCheckoutResult(ctx, row, hash, owned, {
					result: {
						providerOrderId: candidate.providerOrderId,
						providerCheckoutId: candidate.providerOrderId,
						status: candidate.status,
						...(candidate.expiresAt ? { expiresAt: candidate.expiresAt } : {}),
						recovered: true,
					},
					writer: found.writer,
				});
				const read = await readCheckout(ctx, provider, recorded.row, candidate.providerOrderId, {
					snapshot: candidate,
					plan: found.writer.plan,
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

		async function findLostCheckout(
			ctx: GenericEndpointContext,
			provider: PaymentProvider,
			row: OrderRecord,
			startedAt: number | undefined,
		): Promise<
			| { kind: "found"; remote: PaymentOrderState; writer: EvidenceWriter }
			| { kind: "unresolved"; reason: string }
		> {
			const logger = ctx.context.logger;
			const requestKey = checkoutRequestKey(row);
			const writer = openEvidence(ctx, { engine, provider }, orderById(row.id), row);
			if (row.providerOrderId) {
				let remote: PaymentOrderState;
				try {
					remote = await provider.fetchOrder(row.providerOrderId, { logger });
				} catch (error) {
					if (isDiscrepancy(error)) await writer.block(error);
					const attached = observedOrderOf(error);
					if (attached) await writer.apply(attached);
					throw uncertainConflict(
						`Checkout outcome is uncertain and could not be verified yet; retry later (${errorMessage(error)})`,
					);
				}
				if (
					remote.providerOrderId !== row.providerOrderId ||
					(remote.requestKey && requestKey && remote.requestKey !== requestKey)
				)
					throw uncertainConflict(
						"The provider checkout bound to this order does not match its request; an operator must resolve it",
					);
				return { kind: "found", remote, writer };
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
					reason: `the provider search could not be completed; retry later (${errorMessage(error)})`,
				};
			}
			const matches = sameOrderCandidates(row, found);
			const exact = matches.filter((item) => requestKey && item.requestKey === requestKey);
			if (exact.length > 1)
				throw uncertainConflict(
					"Several provider checkouts carry this order's request key; an operator must resolve it",
				);
			const [remote] = exact;
			if (remote) return { kind: "found", remote, writer };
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
				const hook = checkoutOptions.onCheckoutCreated;
				if (hook && result.status !== "declined" && !isDeadCheckout(row)) {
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
					`gcc-payments: acceptPartialPayment failed; treating the payment as underpaid: ${errorMessage(error)}`,
				);
				return false;
			}
		}

		const PARTIAL_DECISIONS = 3;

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
					`gcc-payments: return redirect fell back to the pending page: ${errorMessage(error)}`,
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
			// A checkout that ended unpaid is read anyway: a capture the payer just made supersedes it.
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
						`gcc-payments: return verification for order ${order.id} failed: ${errorMessage(error)}`,
					);
					await deliverCallbacksQuietly(ctx, engine, order);
					if (error instanceof PaymentPluginError && error.code === "AMOUNT_MISMATCH")
						return target("failure", "AMOUNT_MISMATCH");
					return target("pending");
				}
			}
			await deliverCallbacksQuietly(ctx, engine, order);
			const decided = await decidePayment(ctx, await reloadOrder(ctx, order));
			order = decided.order;
			const status = order.status;
			if (decided.paid)
				return decided.underpaid ? target("failure", "UNDERPAID") : target("success");
			if (status === "canceled") return target("cancel");
			if (["declined", "expired", "voided", "closed"].includes(status)) return target("failure");
			return target(intent === "cancel" ? "cancel" : "pending");
		}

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
						let recorded: CheckoutState & { attempt: CheckoutAttempt };
						if (reservation.kind === "created") {
							const writer = openEvidence(
								ctx,
								{ engine, provider },
								orderById(reservation.row.id),
								reservation.row,
							);
							const created = await sendCreate(
								ctx,
								provider,
								reservation.row,
								reservation.attempt,
								hash,
								request,
								"initial",
							);
							recorded = await recordCreated(
								ctx,
								provider,
								reservation.row,
								hash,
								reservation.attempt,
								created,
								false,
								writer,
							);
						} else recorded = await recoverCheckout(ctx, provider, reservation.row, hash, request);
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
