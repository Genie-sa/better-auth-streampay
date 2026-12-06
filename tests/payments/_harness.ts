import { webcrypto } from "node:crypto";
import {
	type BetterAuthOptions,
	type BetterAuthPlugin,
	betterAuth,
	type GenericEndpointContext,
} from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { vi } from "vitest";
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
	PaymentCustomer,
	PaymentMoneyOperation,
	PaymentOrderDisputedCapture,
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
import { type JournalEntry, readCommands } from "../../src/payments/plugins/journals";
import {
	type Ledger,
	type LedgerEntry,
	type RefundEntry,
	type RefundView,
	readLedger,
	refundView,
	writeLedger,
} from "../../src/payments/plugins/ledger";
import { type OrderFact, type OrderRecord, reduceFacts } from "../../src/payments/plugins/order";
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
	refundKeys: Map<string, string>;
}

/**
 * `lost`: the refund is created, then the response is lost. `dropped`: the request is lost before
 * the provider sees it, so nothing is created.
 */
export type RefundMode = "succeeded" | "pending" | "lost" | "dropped" | "reject" | "rateLimited";

/** An in-memory gateway. Tests drive it and read `calls` to see what the engine asked for. */
export class FakeGateway {
	readonly orders = new Map<string, FakeOrder>();
	readonly calls: Array<{ method: string; args: unknown[] }> = [];
	readonly handshakes: Array<Record<string, unknown> | undefined> = [];
	refundMode: RefundMode = "succeeded";
	reportRequestKeys = true;
	reportCheckoutUrls = true;
	/** A create with a request key the gateway has seen returns that checkout (Tap semantics). */
	idempotentCreates = false;
	refundLookup: "complete" | "inconclusive" = "complete";
	/** Moyasar names a refund after its payment; Tap issues `re_` IDs. */
	refundIds: "moyasar" | "tap" = "tap";
	/** Refuses a second refund of the same amount, as a definitive provider refusal. */
	rejectsRepeatedRefundAmount = false;
	createFailure: "reject" | "lost" | null = null;
	/** Runs after the provider object exists and before the create response returns. */
	onCreated?: (order: FakeOrder) => Promise<void> | void;
	/** Replaces the next `fetchOrder` answers, oldest first. */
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
			// A native ID names one operation forever, so a refund after a failed one gets a new ID.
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
	/** Ignored when `providers` is given. */
	fake?: FakeProviderOptions;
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

export type AdminAction =
	| "refund"
	| "void"
	| "cancel"
	| "reconcile"
	| "verify-refunds"
	| "resolve-command"
	| "resolve-refund-owner"
	| "resolve-refund"
	| "resolve-capture"
	| "amend-capture"
	| "resolve-discrepancy";

/** A Better Auth instance with the payments plugin, a fake gateway and real HTTP round trips. */
export async function makeInstance(options: InstanceOptions = {}) {
	const gateway = options.gateway ?? new FakeGateway();
	const providers = options.providers ?? { fake: fakeProvider("fake", gateway, options.fake) };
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
		emailAndPassword: {
			enabled: true,
			// Password hashing is Better Auth's concern; the slow default hash dominated setup time.
			password: {
				hash: async (password) => password,
				verify: async ({ hash, password }) => hash === password,
			},
		},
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

	function sweep(body: { limit?: number; staleAfterMinutes?: number; maxAgeDays?: number } = {}) {
		return auth.api.gccPaymentsReconcilePending({ body: { staleAfterMinutes: 0, ...body } });
	}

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
	 * Moves the order's dispatch clocks `ms` into the past, beyond the in-flight grace by default:
	 * every pending command, and every command a read completed while it kept its dispatch fields.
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

	/** GET the admin view of an order without `action`; POST the action with one. */
	function adminRequest(
		providerOrderId: string,
		action?: AdminAction,
		body: Record<string, unknown> = {},
	) {
		const route = `/gcc-payments/admin/orders/${providerOrderId}`;
		return action
			? http("POST", `${route}/${action}`, { headers: adminHeaders, body })
			: http("GET", route, { headers: adminHeaders });
	}

	function commands(orderReferenceId?: string): JournalEntry[] {
		return readCommands(orderRow(orderReferenceId).moneyCommands as string | null | undefined);
	}

	function ledger(orderReferenceId?: string): Ledger {
		return readLedger(orderRow(orderReferenceId).appliedOperations as string | null | undefined);
	}

	function record(orderReferenceId?: string): OrderRecord {
		return orderRow(orderReferenceId) as unknown as OrderRecord;
	}

	function refresh(providerOrderId: string, headers: Headers = user) {
		return http("GET", `/gcc-payments/orders/${providerOrderId}?refresh=true`, { headers });
	}

	return {
		auth,
		db,
		gateway,
		providers,
		/** The default fake provider, the object the plugin calls. */
		get fake(): PaymentProvider<"fake"> {
			const provider = providers.fake;
			if (!provider) throw new Error("instance has no fake provider");
			return provider as PaymentProvider<"fake">;
		},
		admin: adminRequest,
		commands,
		ledger,
		record,
		refresh,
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

/** Creates a checkout and pays it on the provider; the engine has not heard about it yet. */
export async function paidCheckout(instance: Instance, body: Record<string, unknown> = {}) {
	const res = await instance.startCheckout(body);
	if (res.status !== 200) throw new Error(`checkout failed: ${JSON.stringify(res.body)}`);
	const providerOrderId = String(res.body.providerOrderId);
	instance.gateway.pay(providerOrderId);
	return { providerOrderId, orderReferenceId: String(res.body.orderReferenceId), response: res };
}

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

/** The order's ledger entries (`appliedOperations`), by ledger key. */
export function ledgerOf(row: { appliedOperations?: unknown }): Record<string, LedgerEntry> {
	return readLedger((row.appliedOperations as string | null | undefined) ?? null).entries;
}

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

/** A SAR amount: a number is minor units (400 is "4.00"), a string is the major-unit amount. */
export function sar(amount: number | string): { currency: "SAR"; amount: string } {
	return {
		currency: "SAR",
		amount: typeof amount === "string" ? amount : (amount / 100).toFixed(2),
	};
}

/** A succeeded SAR refund operation. */
export function refundOp(
	id: string,
	amountMinor: number,
	extra: Partial<PaymentMoneyOperation> = {},
): PaymentMoneyOperation {
	return { id, kind: "refunded", currency: "SAR", state: "succeeded", amountMinor, ...extra };
}

/** Reduces facts onto a stored row the way the store does, owing every callback. */
export function writeFacts(row: OrderRecord, ...facts: OrderFact[]): OrderRecord {
	const { patch } = reduceFacts(row, { id: "fake" }, facts, {
		owes: () => true,
		logger: silentLogger,
	});
	return patch ? { ...row, ...patch, version: (row.version ?? 0) + 1 } : row;
}

/** A refund command on a stored row: pending, or with `named` a completed hold awaiting that refund. */
export function refundClaim(id: string, amountMinor = 3000, named?: string, reference = id) {
	const target = {
		operation: "refund",
		providerOrderId: "payment",
		amountMinor,
		currency: "SAR",
		reference,
		requestKey: id,
		reservedAt: 1,
	};
	const common = { id, key: JSON.stringify(["refund", id]), hash: `hash-${id}` };
	return named
		? { ...common, state: "completed", result: {}, awaiting: { ...target, refundId: named } }
		: { ...common, state: "pending", ...target };
}

/** A stored 100.00 order "payment", captured in full under `captureId`, holding these commands. */
export function capturedRow(
	captureId: string,
	...claims: ReturnType<typeof refundClaim>[]
): OrderRecord {
	const fresh: OrderRecord = {
		id: "local",
		provider: "fake",
		providerOrderId: "payment",
		orderReferenceId: "order",
		status: "new",
		currency: "SAR",
		amountMinor: 10000,
		capturedAmountMinor: 0,
		refundedAmountMinor: 0,
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};
	const captured = writeFacts(fresh, {
		kind: "captured",
		currency: "SAR",
		id: captureId,
		amountMinor: 10000,
	});
	return { ...captured, moneyCommands: JSON.stringify(claims) };
}

type InstanceExtras = Omit<InstanceOptions, "gateway" | "providers" | "fake">;

export interface PaidOrderOptions extends FakeProviderOptions {
	/** Default "review". */
	ref?: string;
	/** Default the order amount. */
	paidMinor?: number;
	instance?: InstanceExtras;
}

export interface PaidOrder {
	t: Instance;
	gateway: FakeGateway;
	fake: PaymentProvider<"fake">;
	id: string;
	ref: string;
	capture: string;
	admin(action?: AdminAction, body?: Record<string, unknown>): Promise<HttpResult>;
}

/** A fake-provider checkout, paid on the gateway and reconciled. */
export async function paidOrder(options: PaidOrderOptions = {}): Promise<PaidOrder> {
	const { ref = "review", paidMinor, instance, ...fake } = options;
	const t = await makeInstance({ ...instance, fake });
	const started = await t.startCheckout({ orderReferenceId: ref });
	if (started.status !== 200) throw new Error(`checkout failed: ${JSON.stringify(started.body)}`);
	const id = String(started.body.providerOrderId);
	t.gateway.pay(id, paidMinor);
	const admin = (action?: AdminAction, body?: Record<string, unknown>) => t.admin(id, action, body);
	const reconciled = await admin("reconcile");
	if (reconciled.status !== 200) throw new Error(`reconcile failed: ${reconciled.status}`);
	return { t, gateway: t.gateway, fake: t.fake, id, ref, capture: `pay_${id}`, admin };
}

export interface LostRefundOptions extends PaidOrderOptions {
	/** The gateway's refund mode for the dispatch; default "dropped". */
	mode?: "dropped" | "lost";
	/** Default 400. */
	refundMinor?: number;
	/** Default "lost". */
	merchantRefundId?: string;
	lookup?: "inconclusive";
	/** Ages the command past the in-flight grace; default true. */
	age?: boolean;
}

export interface LostRefund extends PaidOrder {
	commandId: string;
	key: string;
	resolve(outcome: "applied" | "not_applied", extra?: Record<string, unknown>): Promise<HttpResult>;
	assign(refundIds: string[], commandId?: string | null, reason?: string): Promise<HttpResult>;
	/** Adds a refund to the gateway order and returns it, so the test can change it later. */
	receipt(
		id: string,
		amountMinor: number,
		options?: {
			state?: PaymentRefundState;
			/** Default the command's request key; `null` sends none. */
			key?: string | null;
			attribution?: "observed" | "confirmed";
		},
	): PaymentMoneyOperation;
}

/** A paid order whose refund command answered 409 because the reply never arrived. */
export async function lostRefundCommand(options: LostRefundOptions = {}): Promise<LostRefund> {
	const {
		mode = "dropped",
		refundMinor = 400,
		merchantRefundId = "lost",
		lookup,
		age = true,
		...paid
	} = options;
	const order = await paidOrder(paid);
	order.gateway.refundMode = mode;
	const sent = await order.admin("refund", { merchantRefundId, totalAmount: sar(refundMinor) });
	if (sent.status !== 409) throw new Error(`lost refund answered ${sent.status}, not 409`);
	const command = order.t.commands(order.ref)[0];
	if (command?.state !== "pending" || !command.requestKey) throw new Error("no pending command");
	const commandId = command.id;
	const key = command.requestKey;
	if (lookup) order.gateway.refundLookup = lookup;
	if (age) order.t.ageCommands(order.ref);
	return {
		...order,
		commandId,
		key,
		resolve: (outcome, extra = {}) =>
			order.admin("resolve-command", { commandId, outcome, ...extra }),
		assign: (refundIds, owner = commandId, reason = "Dashboard checked") =>
			order.admin("resolve-refund-owner", { commandId: owner, reason, refundIds }),
		receipt(id, amountMinor, { state = "succeeded", key: requestKey = key, attribution } = {}) {
			const op: PaymentMoneyOperation = {
				id,
				kind: "refunded",
				currency: "SAR",
				state,
				amountMinor,
				...(requestKey === null ? {} : { requestKey }),
				...(attribution ? { requestKeyAttribution: attribution } : {}),
			};
			order.gateway.order(order.id).operations.push(op);
			return op;
		},
	};
}

/** A read failure whose copies of one SAR capture disagree; the first amount is the detail copy. */
export function captureConflict(
	captureId: string,
	capturedMinor: readonly number[],
	scope?: "order",
): PaymentProviderError {
	return new PaymentProviderError("fake", "capture copies disagree", {
		...(scope ? { scope } : {}),
		captures: [
			{
				id: captureId,
				currency: "SAR",
				observations: capturedMinor.map((amount, i) => ({
					source: i ? ("list" as const) : ("detail" as const),
					status: "paid",
					capturedMinor: amount,
				})),
			},
		],
	});
}

/** Fails the next read with `captureConflict`, reconciles, and returns the dispute's admin view. */
export async function disputeCapture(
	order: PaidOrder,
	capturedMinor: readonly number[],
	scope?: "order",
): Promise<PaymentOrderDisputedCapture> {
	vi.spyOn(order.fake, "fetchOrder").mockRejectedValueOnce(
		captureConflict(order.capture, capturedMinor, scope),
	);
	await order.admin("reconcile");
	const view = (await order.admin()).body.discrepancy as
		| { captures?: Record<string, PaymentOrderDisputedCapture> }
		| undefined;
	const disputed = view?.captures?.[order.capture];
	if (!disputed) throw new Error("capture dispute missing");
	return disputed;
}

export interface AdapterInstanceOptions {
	/** Every checkout's amount; default 1000. */
	amountMinor?: number | undefined;
	currency?: PaymentCurrency | undefined;
	customer?: PaymentCustomer | undefined;
	instance?: InstanceExtras | undefined;
}

/** An instance whose only provider is a real adapter; every checkout resolves to the same order. */
export function adapterInstance(
	provider: PaymentProvider,
	options: AdapterInstanceOptions = {},
): Promise<Instance> {
	const { amountMinor = 1000, currency = "SAR", customer, instance } = options;
	return makeInstance({
		...instance,
		providers: { [provider.id]: provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: formatAmount(amountMinor, currency),
				description: "Fixture order",
				...(customer ? { customer } : {}),
			}),
			...instance?.checkout,
		},
	});
}
