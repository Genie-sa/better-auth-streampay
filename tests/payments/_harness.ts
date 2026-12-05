import { webcrypto } from "node:crypto";
import {
	type BetterAuthOptions,
	type BetterAuthPlugin,
	betterAuth,
	type GenericEndpointContext,
} from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { PaymentProviderError, refundNotFound } from "../../src/payments/core/errors";
import { formatAmount, type PaymentCurrency } from "../../src/payments/core/money";
import type {
	PaymentProvider,
	ProviderCapabilities,
	ProviderContext,
} from "../../src/payments/core/provider";
import type { CanonicalStatus } from "../../src/payments/core/status";
import type {
	PaymentAttempt,
	PaymentCheckoutInput,
	PaymentMoneyOperation,
	PaymentOrderState,
	PaymentRefundArgs,
	PaymentRefundResult,
	PaymentRefundState,
	PaymentWebhookEvent,
} from "../../src/payments/core/types";
import type { AbsoluteUrl } from "../../src/payments/core/url";
import { gccPayments } from "../../src/payments/plugin";
import { admin } from "../../src/payments/plugins/admin";
import type { PaymentCallbacks } from "../../src/payments/plugins/callbacks";
import { type CheckoutSubpluginOptions, checkout } from "../../src/payments/plugins/checkout";
import {
	type LedgerEntry,
	type RefundEntry,
	type RefundView,
	readLedger,
	refundView,
	writeLedger,
} from "../../src/payments/plugins/ledger";
import { orders } from "../../src/payments/plugins/orders";
import { type WebhooksSubpluginOptions, webhooks } from "../../src/payments/plugins/webhooks";

if (!globalThis.crypto) {
	Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
}

export const silentLogger = {
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	debug: () => undefined,
} satisfies ProviderContext["logger"];

/** One provider-side checkout in the fake gateway. */
export interface FakeOrder {
	providerOrderId: string;
	orderReferenceId: string;
	amountMinor: number;
	currency: PaymentCurrency;
	status: CanonicalStatus;
	operations: PaymentMoneyOperation[];
	attempts: PaymentAttempt[];
	paymentId?: string;
	failureReason?: string;
	refundable?: boolean;
	partialRefundable?: boolean;
	input: PaymentCheckoutInput;
	/** The request key each refund was created with, by refund ID. */
	refundKeys: Map<string, string>;
}

/**
 * `lost`: the refund is created, then the response is lost. `dropped`: the request is lost before
 * the provider sees it, so nothing is created. `rateLimited`: the provider throttles and refuses.
 */
export type RefundMode = "succeeded" | "pending" | "lost" | "dropped" | "reject" | "rateLimited";

/**
 * An in-memory payment gateway with the semantics the engine must handle: hosted checkouts that can
 * fail and be retried, captures, pending refunds, voids that keep the capture, and snapshots that
 * may be stale. Tests drive it directly and read `calls` to see what the engine asked for.
 */
export class FakeGateway {
	readonly orders = new Map<string, FakeOrder>();
	readonly calls: Array<{ method: string; args: unknown[] }> = [];
	readonly handshakes: Array<Record<string, unknown> | undefined> = [];
	refundMode: RefundMode = "succeeded";
	/** Snapshots report the attempt's request key (`requestKey`), as the real adapters do. */
	reportRequestKeys = true;
	/** Snapshots of open checkouts report their hosted URL. */
	reportCheckoutUrls = true;
	/** A create with a request key the gateway has seen returns that checkout (Tap semantics). */
	idempotentCreates = false;
	/** `findRefund` answers `inconclusive` instead of searching. */
	refundLookup: "complete" | "inconclusive" = "complete";
	/**
	 * Moyasar names a payment's refund after the payment; Tap issues `re_` IDs. Either way a native ID
	 * is never reused for another refund (the `PaymentMoneyOperation.id` contract).
	 */
	refundIds: "moyasar" | "tap" = "tap";
	/** Refuse a second refund of the same amount: a definitive provider refusal of the request. */
	rejectsRepeatedRefundAmount = false;
	createFailure: "reject" | "lost" | null = null;
	/** Runs after the provider object exists and before the create response returns. */
	onCreated?: (order: FakeOrder) => Promise<void> | void;
	/** Replaces the next `fetchOrder` answers, oldest first (stale or tampered snapshots). */
	readonly snapshotOverrides: Array<(state: PaymentOrderState) => PaymentOrderState> = [];
	fetchFailure: Error | null = null;
	private sequence = 0;

	next(prefix: string): string {
		this.sequence += 1;
		return `${prefix}_${this.sequence}`;
	}

	order(providerOrderId: string): FakeOrder {
		const order = this.orders.get(providerOrderId);
		if (!order) throw new Error(`fake gateway has no order ${providerOrderId}`);
		return order;
	}

	byReference(orderReferenceId: string): FakeOrder[] {
		return [...this.orders.values()].filter((o) => o.orderReferenceId === orderReferenceId);
	}

	last(): FakeOrder {
		const all = [...this.orders.values()];
		const order = all[all.length - 1];
		if (!order) throw new Error("fake gateway has no orders");
		return order;
	}

	callsOf(method: string) {
		return this.calls.filter((call) => call.method === method);
	}

	/** A captured payment (auto-capture card flow). */
	pay(providerOrderId: string, amountMinor?: number): FakeOrder {
		const order = this.order(providerOrderId);
		const paymentId = `pay_${providerOrderId}`;
		const amount = amountMinor ?? order.amountMinor;
		order.paymentId = paymentId;
		order.attempts.push({ id: paymentId, status: "paid" });
		order.operations.push({
			id: paymentId,
			kind: "captured",
			amountMinor: amount,
			currency: order.currency,
		});
		order.status = amount === order.amountMinor ? "fully_captured" : "partially_captured";
		return order;
	}

	/** A failed attempt; the hosted checkout stays payable. */
	failAttempt(providerOrderId: string, reason = "insufficient funds"): FakeOrder {
		const order = this.order(providerOrderId);
		order.attempts.push({ id: this.next("att"), status: "failed", failureReason: reason });
		order.failureReason = reason;
		return order;
	}

	setStatus(providerOrderId: string, status: CanonicalStatus): FakeOrder {
		const order = this.order(providerOrderId);
		order.status = status;
		return order;
	}

	/** Moyasar's shape: the capture stays and a `<paymentId>:void` operation reverses it. */
	voidPayment(providerOrderId: string): FakeOrder {
		const order = this.order(providerOrderId);
		const captured = sum(order.operations, "captured");
		const refunded = sumRefunds(order.operations);
		order.operations.push({
			id: `${order.paymentId ?? providerOrderId}:void`,
			kind: "voided",
			amountMinor: captured - refunded,
			currency: order.currency,
		});
		order.status = "voided";
		return order;
	}

	settleRefund(providerOrderId: string, refundId: string, state: PaymentRefundState): void {
		const order = this.order(providerOrderId);
		const refund = order.operations.find((op) => op.kind === "refunded" && op.id === refundId);
		if (!refund) throw new Error(`fake gateway has no refund ${refundId}`);
		refund.state = state;
		if (state === "failed") refund.amountMinor = 0;
		order.status = statusFromOperations(order);
	}

	snapshot(providerOrderId: string): PaymentOrderState {
		const order = this.order(providerOrderId);
		const captured = sum(order.operations, "captured");
		const voided = sum(order.operations, "voided");
		const paid = captured > 0;
		return {
			providerOrderId: order.providerOrderId,
			orderReferenceId: order.orderReferenceId,
			status: order.status,
			totalAmount: formatAmount(order.amountMinor, order.currency),
			capturedAmountMinor: captured,
			refundedAmountMinor: sumRefunds(order.operations),
			...(voided > 0 ? { voidedAmountMinor: voided } : {}),
			operations: order.operations.map((op) => ({ ...op })),
			...(order.paymentId ? { providerPaymentId: order.paymentId } : {}),
			...(paid ? { paymentMethod: { method: "card", brand: "visa", last4: "4242" } } : {}),
			...(order.failureReason ? { failureReason: order.failureReason } : {}),
			attempts: order.attempts.map((attempt) => ({ ...attempt })),
			...(this.reportRequestKeys ? { requestKey: order.input.idempotencyKey } : {}),
			...(this.reportCheckoutUrls && ["new", "approved", "updated"].includes(order.status)
				? { checkoutUrl: `https://pay.example.com/${order.providerOrderId}` as AbsoluteUrl }
				: {}),
			...(order.refundable !== undefined ? { refundable: order.refundable } : {}),
			...(order.partialRefundable !== undefined
				? { partialRefundable: order.partialRefundable }
				: {}),
			raw: { id: order.providerOrderId },
		};
	}
}

function sum(operations: readonly PaymentMoneyOperation[], kind: PaymentMoneyOperation["kind"]) {
	return operations.filter((op) => op.kind === kind).reduce((n, op) => n + op.amountMinor, 0);
}

function sumRefunds(operations: readonly PaymentMoneyOperation[]) {
	return operations
		.filter((op) => op.kind === "refunded" && (op.state ?? "succeeded") === "succeeded")
		.reduce((n, op) => n + op.amountMinor, 0);
}

function statusFromOperations(order: FakeOrder): CanonicalStatus {
	if (order.status === "voided") return "voided";
	const captured = sum(order.operations, "captured");
	const refunded = sumRefunds(order.operations);
	if (refunded > 0) return refunded >= captured ? "fully_refunded" : "partially_refunded";
	return order.status;
}

export const FULL_CAPABILITIES: ProviderCapabilities = {
	partialRefund: true,
	multipleRefunds: true,
	manualCapture: false,
	partialCapture: false,
	void: true,
	cancelPendingCheckout: true,
	enforcesAllowedMethods: true,
	refundNotificationUrl: false,
};

export interface FakeProviderOptions {
	capabilities?: Partial<ProviderCapabilities>;
	/** Drops optional methods to model a thinner adapter. */
	without?: Array<
		"fetchRefund" | "findCheckoutsByReference" | "voidPayment" | "cancelCheckout" | "findRefund"
	>;
}

export function fakeProvider<Id extends string>(
	id: Id,
	gateway: FakeGateway,
	options: FakeProviderOptions = {},
): PaymentProvider<Id> {
	const log = (method: string, ...args: unknown[]) => gateway.calls.push({ method, args });
	const provider: PaymentProvider<Id> = {
		id,
		display: { displayName: id },
		capabilities: { ...FULL_CAPABILITIES, ...options.capabilities },
		supportedCurrencies: ["SAR", "AED", "KWD", "USD"],
		supportedMethods: ["card", "mada", "applepay", "stcpay"],
		minimumAmountMinor: { SAR: 100 },
		async createCheckout(input) {
			log("createCheckout", input);
			if (gateway.createFailure === "reject")
				throw new PaymentProviderError(id, "rejected", { status: 400, rejected: true });
			const replayed = gateway.idempotentCreates
				? [...gateway.orders.values()].find(
						(order) => order.input.idempotencyKey === input.idempotencyKey,
					)
				: undefined;
			if (replayed) {
				if (gateway.createFailure === "lost") throw new Error("socket hang up");
				return {
					providerOrderId: replayed.providerOrderId,
					providerCheckoutId: replayed.providerOrderId,
					checkoutUrl: `https://pay.example.com/${replayed.providerOrderId}` as AbsoluteUrl,
					status: replayed.status,
					raw: { id: replayed.providerOrderId },
				};
			}
			const providerOrderId = gateway.next("ord");
			const order: FakeOrder = {
				providerOrderId,
				orderReferenceId: input.orderReferenceId,
				amountMinor: Number(input.totalAmount.amount.replace(".", "")),
				currency: input.totalAmount.currency,
				status: "new",
				operations: [],
				attempts: [],
				input,
				refundKeys: new Map(),
			};
			gateway.orders.set(providerOrderId, order);
			await gateway.onCreated?.(order);
			if (gateway.createFailure === "lost") throw new Error("socket hang up");
			return {
				providerOrderId,
				providerCheckoutId: providerOrderId,
				checkoutUrl: `https://pay.example.com/${providerOrderId}` as AbsoluteUrl,
				status: "new",
				raw: { id: providerOrderId },
			};
		},
		async fetchOrder(providerOrderId) {
			log("fetchOrder", providerOrderId);
			if (gateway.fetchFailure) throw gateway.fetchFailure;
			const state = gateway.snapshot(providerOrderId);
			const override = gateway.snapshotOverrides.shift();
			return override ? override(state) : state;
		},
		async refund(providerOrderId, args: PaymentRefundArgs): Promise<PaymentRefundResult> {
			log("refund", providerOrderId, args);
			const order = gateway.order(providerOrderId);
			const amountMinor = Number(args.totalAmount.amount.replace(".", ""));
			if (gateway.refundMode === "reject")
				throw new PaymentProviderError(id, "refund refused", { status: 400, rejected: true });
			if (gateway.refundMode === "rateLimited")
				throw new PaymentProviderError(id, "slow down", {
					status: 429,
					rejected: true,
					rateLimited: true,
				});
			if (gateway.refundMode === "dropped") throw new Error("socket hang up before dispatch");
			// Inside its replay window the provider answers a known request key with that refund (Tap).
			const replayed = provider.capabilities.replayableRefundWindowMs
				? order.operations.find(
						(op) => op.kind === "refunded" && order.refundKeys.get(op.id) === args.idempotencyKey,
					)
				: undefined;
			if (replayed) {
				if (gateway.refundMode === "lost") throw new Error("socket hang up");
				return {
					refundId: replayed.id,
					providerOrderId,
					amountMinor: replayed.amountMinor,
					state: replayed.state ?? "succeeded",
					raw: { refundId: replayed.id, replayed: true },
				};
			}
			if (
				gateway.rejectsRepeatedRefundAmount &&
				order.operations.some(
					(op) => op.kind === "refunded" && op.state !== "failed" && op.amountMinor === amountMinor,
				)
			)
				throw new PaymentProviderError(id, "duplicate refund amount", {
					status: 400,
					rejected: true,
				});
			// A native ID names one operation forever: a refund after a failed one gets its own ID,
			// even in Moyasar's naming.
			const moyasarId = `${order.paymentId ?? providerOrderId}:refund`;
			const refundId =
				gateway.refundIds === "moyasar"
					? order.operations.some((op) => op.id === moyasarId)
						? `${moyasarId}:${gateway.next("attempt")}`
						: moyasarId
					: gateway.next("re");
			const state: PaymentRefundState = gateway.refundMode === "pending" ? "pending" : "succeeded";
			order.operations.push({
				id: refundId,
				kind: "refunded",
				amountMinor,
				currency: order.currency,
				state,
				...(args.merchantRefundId ? { reference: args.merchantRefundId } : {}),
			});
			order.refundKeys.set(refundId, args.idempotencyKey);
			order.status = statusFromOperations(order);
			if (gateway.refundMode === "lost") throw new Error("socket hang up");
			return { refundId, providerOrderId, amountMinor, state, raw: { refundId } };
		},
		async voidPayment(providerOrderId, args) {
			log("voidPayment", providerOrderId, args);
			const order = gateway.voidPayment(providerOrderId);
			const voidOp = order.operations[order.operations.length - 1];
			return {
				providerOrderId,
				status: "voided",
				...(voidOp ? { voidId: voidOp.id, amountMinor: voidOp.amountMinor } : {}),
				raw: {},
			};
		},
		async cancelCheckout(providerOrderId) {
			log("cancelCheckout", providerOrderId);
			gateway.setStatus(providerOrderId, "canceled");
			return { providerOrderId, status: "canceled", raw: {} };
		},
		async fetchRefund(providerOrderId, refundId) {
			log("fetchRefund", providerOrderId, refundId);
			const op = gateway
				.order(providerOrderId)
				.operations.find((o) => o.kind === "refunded" && o.id === refundId);
			// Round 32 (adapter important 1): "no such refund" is the typed signal of the `fetchRefund`
			// contract (`refundNotFound`), not a bare 404.
			if (!op) throw refundNotFound(id, `no refund ${refundId}`);
			return { ...op };
		},
		async findRefund(providerOrderId, request) {
			log("findRefund", providerOrderId, request);
			if (gateway.refundLookup === "inconclusive")
				return { status: "inconclusive", reason: "lookup disabled" };
			const order = gateway.order(providerOrderId);
			const match = order.operations.find(
				(op) => op.kind === "refunded" && order.refundKeys.get(op.id) === request.idempotencyKey,
			);
			return match ? { status: "found", operation: { ...match } } : { status: "absent" };
		},
		async findCheckoutsByReference(orderReferenceId, _ctx, filter) {
			log("findCheckoutsByReference", orderReferenceId, filter);
			return gateway
				.byReference(orderReferenceId)
				.map((order) => gateway.snapshot(order.providerOrderId));
		},
		async verifyWebhook(req) {
			log("verifyWebhook", req.url);
			if (req.headers.get("x-fake-signature") !== "valid") return { ok: false, reason: "bad sig" };
			const body = JSON.parse(req.rawBody) as Record<string, unknown>;
			const { secret: _secret, verificationCode, ...payload } = body;
			return {
				ok: true,
				payload,
				deliveryId: String(body.id),
				...(typeof verificationCode === "string" ? { handshake: { code: verificationCode } } : {}),
			};
		},
		async handleWebhookHandshake(payload, _ctx, handshake) {
			if (payload.type !== "verify") return { handled: false };
			gateway.handshakes.push(handshake);
			return { handled: true, detail: "verified" };
		},
		toCanonicalEvents(payload): PaymentWebhookEvent[] {
			const orderId = typeof payload.orderId === "string" ? payload.orderId : "";
			const base = {
				provider: id,
				orderId,
				...(typeof payload.orderReferenceId === "string"
					? { orderReferenceId: payload.orderReferenceId }
					: {}),
				raw: payload,
			};
			switch (payload.type) {
				case "paid":
					return [
						{
							...base,
							kind: "captured",
							captureId: `pay_${orderId}`,
							// Deliberately untrusted: the engine re-reads the provider instead.
							amountMinor: Number(payload.amountMinor ?? 1),
							currency: "SAR",
						},
					];
				case "refund":
					return [
						{
							...base,
							kind: "refunded",
							refundId: String(payload.refundId),
							amountMinor: Number(payload.amountMinor ?? 0),
							currency: "SAR",
							state: "succeeded",
						},
					];
				case "authorized":
					return [{ ...base, kind: "authorized" }];
				case "voided":
					return [{ ...base, kind: "voided", voidId: `${orderId}:void` }];
				case "updated":
					return [{ ...base, kind: "updated" }];
				case "garbage":
					throw new Error("unrecognised");
				default:
					return [{ kind: "unknown", provider: id, eventType: String(payload.type), raw: payload }];
			}
		},
	};
	for (const method of options.without ?? [])
		delete (provider as unknown as Record<string, unknown>)[method];
	return provider;
}

export const BASE_URL = "http://localhost:3000";
const SECRET = "better-auth-secret-that-is-long-enough-for-validation-test";
const MODELS = [
	"user",
	"session",
	"account",
	"verification",
	"gccPaymentOrder",
	"gccPaymentWebhookEvent",
	"rateLimit",
] as const;

export const CATALOG: Record<string, string> = { basic: "100.00", pro: "250.00" };
export const ADMIN_EMAIL = "admin@test.com";

export interface CallbackRecord {
	type: keyof PaymentCallbacks;
	ctx: Record<string, unknown>;
}

export interface InstanceOptions {
	/** The gateway behind custom `providers`, so helpers drive the same one. */
	gateway?: FakeGateway;
	providers?: Record<string, PaymentProvider>;
	checkout?: Partial<CheckoutSubpluginOptions>;
	webhooks?: Partial<WebhooksSubpluginOptions>;
	auth?: Partial<BetterAuthOptions>;
	extraPlugins?: BetterAuthPlugin[];
}

const CALLBACK_NAMES = [
	"onAuthorized",
	"onCaptured",
	"onRefunded",
	"onRefundPending",
	"onRefundFailed",
	"onVoided",
	"onCanceled",
	"onExpired",
	"onDeclined",
	"onStatusChange",
] as const;

export interface HttpResult<T = Record<string, unknown>> {
	status: number;
	body: T;
	location: string | null;
	headers: Headers;
}

/** A Better Auth instance with the payments plugin, a fake gateway and real HTTP round trips. */
export async function makeInstance(options: InstanceOptions = {}) {
	const gateway = options.gateway ?? new FakeGateway();
	const providers = options.providers ?? { fake: fakeProvider("fake", gateway) };
	const db: Record<string, Record<string, unknown>[]> = {};
	for (const model of MODELS) db[model] = [];
	const callbacks: CallbackRecord[] = [];
	const recorded: Partial<PaymentCallbacks> = {};
	for (const name of CALLBACK_NAMES)
		Object.assign(recorded, {
			[name]: (ctx: Record<string, unknown>) => {
				callbacks.push({ type: name, ctx });
			},
		});
	const plugin = gccPayments({
		providers,
		use: [
			checkout({
				resolveCheckout: ({ input }) => {
					const sku =
						typeof input.additionalData?.sku === "string" ? input.additionalData.sku : "basic";
					const amount = CATALOG[sku];
					if (!amount) throw new Error(`unknown sku ${sku}`);
					return { totalAmount: { amount, currency: "SAR" }, description: `Plan ${sku}` };
				},
				...options.checkout,
			}),
			webhooks({ ...recorded, ...options.webhooks }),
			orders(),
			admin({ isAuthorized: ({ session }) => session.user.email === ADMIN_EMAIL }),
		],
	});
	const auth = betterAuth({
		baseURL: BASE_URL,
		secret: SECRET,
		database: memoryAdapter(db),
		emailAndPassword: { enabled: true },
		rateLimit: { enabled: false },
		logger: { disabled: true },
		...options.auth,
		plugins: [plugin, ...(options.extraPlugins ?? [])],
	});

	async function http<T = Record<string, unknown>>(
		method: string,
		route: string,
		init: { body?: unknown; headers?: Headers | Record<string, string>; raw?: string } = {},
	): Promise<HttpResult<T>> {
		const headers = new Headers(init.headers);
		if (init.body !== undefined || init.raw !== undefined)
			headers.set("content-type", "application/json");
		const url = route.startsWith("http") ? route : `${BASE_URL}/api/auth${route}`;
		const response = await auth.handler(
			new Request(url, {
				method,
				headers,
				...(init.raw !== undefined
					? { body: init.raw }
					: init.body !== undefined
						? { body: JSON.stringify(init.body) }
						: {}),
			}),
		);
		const text = await response.text();
		let body: unknown = {};
		try {
			body = text ? JSON.parse(text) : {};
		} catch {
			body = { text };
		}
		return {
			status: response.status,
			body: body as T,
			location: response.headers.get("location"),
			headers: response.headers,
		};
	}

	async function signUp(email: string, name = "Test User"): Promise<Headers> {
		const res = await auth.handler(
			new Request(`${BASE_URL}/api/auth/sign-up/email`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ email, password: "test123456", name }),
			}),
		);
		const cookie = res.headers.get("set-cookie") ?? "";
		const token = /better-auth\.session_token=([^;]+)/.exec(cookie)?.[1];
		if (!token) throw new Error(`sign-up failed for ${email}: ${res.status}`);
		return new Headers({ cookie: `better-auth.session_token=${token}` });
	}

	const user = await signUp("buyer@test.com", "Sara Ahmed");
	const adminHeaders = await signUp(ADMIN_EMAIL, "Admin");

	async function startCheckout(
		body: Record<string, unknown> = {},
		headers: Headers = user,
	): Promise<HttpResult> {
		return http("POST", "/gcc-payments/checkout", { body: { provider: "fake", ...body }, headers });
	}

	/** The return URL the engine gave the provider for its most recent checkout. */
	function returnUrl(order: FakeOrder = gateway.last()): string {
		return order.input.urls.return;
	}

	async function webhook(body: Record<string, unknown>, provider = "fake", signature = "valid") {
		return http("POST", `/gcc-payments/webhooks/${provider}`, {
			raw: JSON.stringify({ id: gateway.next("evt"), ...body }),
			headers: { "x-fake-signature": signature },
		});
	}

	function rows(model: (typeof MODELS)[number]) {
		return db[model] as Record<string, unknown>[];
	}

	function orderRow(orderReferenceId?: string): Record<string, unknown> {
		const all = rows("gccPaymentOrder");
		const row = orderReferenceId
			? all.find((r) => r.orderReferenceId === orderReferenceId)
			: all[all.length - 1];
		if (!row) throw new Error("no order row");
		return row;
	}

	function callbacksOf(type: keyof PaymentCallbacks) {
		return callbacks.filter((callback) => callback.type === type);
	}

	/** The scheduled pass, through the bound server action. */
	function sweep(body: { limit?: number; staleAfterMinutes?: number; maxAgeDays?: number } = {}) {
		return auth.api.gccPaymentsReconcilePending({ body: { staleAfterMinutes: 0, ...body } });
	}

	/** An endpoint-shaped context for calling engine internals directly. */
	async function context(): Promise<GenericEndpointContext> {
		return { context: await auth.$context } as unknown as GenericEndpointContext;
	}

	/** Lets the in-flight claim of a reference's checkout lapse, as if its owner died. */
	function lapseClaim(orderReferenceId?: string) {
		const row = orderRow(orderReferenceId);
		const attempt = JSON.parse(String(row.checkoutAttempt));
		row.checkoutAttempt = JSON.stringify({ ...attempt, processingUntil: 0 });
	}

	/**
	 * Moves every pending money command's reservation and last dispatch `ms` into the past, beyond
	 * the in-flight grace (by default), as if the request had been lost that long ago.
	 */
	/**
	 * Moves the order's dispatch clocks `ms` into the past: every pending command, and every command a
	 * read completed provisionally while its dispatch fields were still kept.
	 */
	function ageCommands(orderReferenceId?: string, ms = 5 * 60_000) {
		const row = orderRow(orderReferenceId);
		const entries = JSON.parse(String(row.moneyCommands ?? "[]")) as Array<Record<string, unknown>>;
		row.moneyCommands = JSON.stringify(
			entries.map((entry) =>
				entry.state === "pending" ||
				entry.reservedAt !== undefined ||
				entry.leaseUntil !== undefined
					? {
							...entry,
							...(entry.reservedAt !== undefined
								? { reservedAt: Number(entry.reservedAt) - ms }
								: {}),
							...(entry.leaseUntil !== undefined
								? { leaseUntil: Number(entry.leaseUntil) - ms }
								: {}),
						}
					: entry,
			),
		);
	}

	return {
		auth,
		db,
		gateway,
		providers,
		callbacks,
		callbacksOf,
		http,
		signUp,
		user,
		adminHeaders,
		startCheckout,
		returnUrl,
		webhook,
		rows,
		orderRow,
		sweep,
		context,
		lapseClaim,
		ageCommands,
	};
}

export type Instance = Awaited<ReturnType<typeof makeInstance>>;

/** Creates a checkout and pays it on the provider; the engine has not heard about the payment yet. */
export async function paidCheckout(instance: Instance, body: Record<string, unknown> = {}) {
	const res = await instance.startCheckout(body);
	if (res.status !== 200) throw new Error(`checkout failed: ${JSON.stringify(res.body)}`);
	const providerOrderId = String(res.body.providerOrderId);
	instance.gateway.pay(providerOrderId);
	return { providerOrderId, orderReferenceId: String(res.body.orderReferenceId), response: res };
}

/** A promise the test resolves by hand, for holding one side of a race at a chosen point. */
export function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** Creates a checkout, pays it, and lets the engine learn it through the return redirect. */
export async function settledCheckout(instance: Instance, body: Record<string, unknown> = {}) {
	const paid = await paidCheckout(instance, body);
	const ret = await instance.http("GET", instance.returnUrl());
	if (ret.status !== 302) throw new Error(`return failed: ${ret.status}`);
	return paid;
}

/** The order's money ledger (`appliedOperations`): each provider operation's entry, by ledger key. */
export function ledgerOf(row: { appliedOperations?: unknown }): Record<string, LedgerEntry> {
	return readLedger((row.appliedOperations as string | null | undefined) ?? null).entries;
}

/** The order's refund entries, each with its derived state, amount and identity. */
export function refundEntries(row: {
	appliedOperations?: unknown;
}): Array<RefundEntry & RefundView> {
	return Object.values(ledgerOf(row))
		.filter((entry): entry is RefundEntry => entry.kind === "refunded")
		.map((entry) => ({ ...entry, ...refundView(entry) }));
}

/** A row's `appliedOperations` holding these entries, keyed for `provider`. */
export function ledgerJson(provider: string, entries: LedgerEntry[]): string | null {
	return writeLedger({
		entries: Object.fromEntries(
			entries.map((entry) => [`${provider}:${entry.kind}:${entry.id}`, entry]),
		),
	});
}
