import { createAuthClient } from "better-auth/client";
import { describe, expect, expectTypeOf, it } from "vitest";
import * as browser from "../../src/payments/client";
import { gccPaymentsClient } from "../../src/payments/client";
import { PAYMENT_ERROR_CODES, PaymentPluginError } from "../../src/payments/core/errors";
import type { PaymentProvider } from "../../src/payments/core/provider";
import type {
	OptionalProviderResult,
	PaymentCancelCheckoutResult,
	PaymentVoidArgs,
	PaymentVoidResult,
} from "../../src/payments/core/types";
import { moyasar } from "../../src/payments/providers/moyasar";
import { tap } from "../../src/payments/providers/tap";
import * as serverClient from "../../src/payments/server-client";
import {
	createPaymentClient,
	type PaymentOptionalOperations,
} from "../../src/payments/server-client";
import { FakeGateway, fakeProvider, makeInstance, settledCheckout } from "./_harness";

interface Recorded {
	method: string;
	url: string;
	body: unknown;
}

function recordingClient<P extends Record<string, PaymentProvider> | string = string>() {
	const requests: Recorded[] = [];
	const client = createAuthClient({
		baseURL: "http://localhost:3000/api/auth",
		plugins: [gccPaymentsClient<P>()],
		fetchOptions: {
			customFetchImpl: async (input, init) => {
				const request = new Request(input, init);
				const text = await request.text();
				requests.push({
					method: request.method,
					url: request.url,
					body: text ? JSON.parse(text) : undefined,
				});
				return new Response(
					JSON.stringify({ checkoutUrl: "https://pay.example.com/x", orders: [] }),
					{ headers: { "content-type": "application/json" } },
				);
			},
		},
	});
	return { client, requests };
}

describe("gccPaymentsClient", () => {
	it("types the commandId a 409 names, so callers can resolve the stuck command", () => {
		expectTypeOf<browser.PaymentClientError["commandId"]>().toEqualTypeOf<string | undefined>();
	});

	it("has its own id and maps actions to plugin routes", async () => {
		expect(gccPaymentsClient().id).toBe("gcc-payments-client");
		const { client, requests } = recordingClient();
		await client.gccPayments.startCheckout(
			{ provider: "tap", additionalData: { sku: "pro" } },
			{ redirect: false },
		);
		await client.gccPayments.moyasar.startCheckout({ orderReferenceId: "r" }, { redirect: false });
		await client.gccPayments.getOrder("chg_1", { refresh: true });
		await client.gccPayments.getOrderByReferenceId("ref/1");
		await client.gccPayments.listOrders({ limit: 5 });
		await client.gccPayments.admin.refund("chg_1", {
			totalAmount: { amount: "1.00", currency: "SAR" },
			merchantRefundId: "m1",
		});
		await client.gccPayments.admin.void("chg_1");
		await client.gccPayments.admin.resolveCommand("chg_1", {
			commandId: "cmd_1",
			outcome: "not_applied",
		});
		await client.gccPayments.admin.redeliverWebhookEvent("evt_1");
		await client.gccPayments.listProviders({ currency: "SAR", amount: "10.00" });
		await client.gccPayments.admin.getOrderByReferenceId("ref/2", { refresh: true });
		const paths = requests.map(
			(r) => `${r.method} ${new URL(r.url).pathname}${new URL(r.url).search}`,
		);
		expect(paths).toEqual([
			"POST /api/auth/gcc-payments/checkout",
			"POST /api/auth/gcc-payments/checkout",
			"GET /api/auth/gcc-payments/orders/chg_1?refresh=true",
			"GET /api/auth/gcc-payments/orders/reference-id/ref%2F1",
			"GET /api/auth/gcc-payments/orders?limit=5",
			"POST /api/auth/gcc-payments/admin/orders/chg_1/refund",
			"POST /api/auth/gcc-payments/admin/orders/chg_1/void",
			"POST /api/auth/gcc-payments/admin/orders/chg_1/resolve-command",
			"POST /api/auth/gcc-payments/admin/webhook-events/evt_1/redeliver",
			"GET /api/auth/gcc-payments/providers?currency=SAR&amount=10.00",
			"GET /api/auth/gcc-payments/admin/orders/reference-id/ref%2F2?refresh=true",
		]);
		expect(requests[7]?.body).toEqual({ commandId: "cmd_1", outcome: "not_applied" });
		expect(requests[0]?.body).toEqual({ provider: "tap", additionalData: { sku: "pro" } });
		expect(requests[1]?.body).toEqual({ orderReferenceId: "r", provider: "moyasar" });
	});

	it("C3: carries the error codes and the browser-safe constants", () => {
		expect(gccPaymentsClient().$ERROR_CODES).toBe(PAYMENT_ERROR_CODES);
		expect(browser.PAYMENT_ERROR_CODES).toBe(PAYMENT_ERROR_CODES);
		expect(browser.PAYMENT_CURRENCIES).toContain("SAR");
		expect(browser.CANONICAL_STATUSES).toContain("fully_captured");
		expect(browser.PAYMENT_METHODS).toContain("mada");
		const { client } = recordingClient();
		expectTypeOf(client.$ERROR_CODES).toHaveProperty("ORDER_NOT_FOUND");
	});

	it("narrows provider ids to the configured map", () => {
		const gateway = new FakeGateway();
		const providers = { tap: fakeProvider("tap", gateway) };
		const { client } = recordingClient<typeof providers>();
		expectTypeOf(client.gccPayments.tap.startCheckout).toBeFunction();
		expectTypeOf(client.gccPayments.startCheckout)
			.parameter(0)
			.toHaveProperty("provider")
			.toEqualTypeOf<"tap">();
		// @ts-expect-error moyasar is not configured
		void client.gccPayments.moyasar;
		type Listed = NonNullable<
			Awaited<ReturnType<typeof client.gccPayments.listProviders>>["data"]
		>["providers"][number];
		expectTypeOf<Listed["id"]>().toEqualTypeOf<"tap">();
		type OrderFilter = NonNullable<Parameters<typeof client.gccPayments.listOrders>[0]>;
		expectTypeOf<OrderFilter["provider"]>().toEqualTypeOf<"tap" | undefined>();
		expectTypeOf<OrderFilter["status"]>().toEqualTypeOf<browser.CanonicalStatus | undefined>();
		type EventFilter = NonNullable<
			Parameters<typeof client.gccPayments.admin.listWebhookEvents>[0]
		>;
		expectTypeOf<EventFilter["status"]>().toEqualTypeOf<browser.WebhookEventStatus | undefined>();
		// @ts-expect-error not a canonical status
		void client.gccPayments.listOrders({ status: "paid" });
	});

	it("lists the configured providers for a checkout picker, with availability for an amount", async () => {
		const gateway = new FakeGateway();
		const t = await makeInstance({
			gateway,
			providers: {
				fake: fakeProvider("fake", gateway),
				lean: fakeProvider("lean", gateway, {
					capabilities: { void: false, cancelPendingCheckout: false, multipleRefunds: false },
				}),
			},
		});
		const all = await t.http("GET", "/gcc-payments/providers");
		expect(all.status).toBe(200);
		const listed = all.body.providers as Array<Record<string, unknown>>;
		expect(listed.map((p) => p.id)).toEqual(["fake", "lean"]);
		expect(listed[0]).toEqual({
			id: "fake",
			display: { displayName: "fake" },
			supportedCurrencies: ["SAR", "AED", "KWD", "USD"],
			supportedMethods: ["card", "mada", "applepay", "stcpay"],
			minimumAmountMinor: { SAR: 100 },
			capabilities: {
				partialRefund: true,
				multipleRefunds: true,
				manualCapture: false,
				void: true,
				cancelPendingCheckout: true,
				enforcesAllowedMethods: true,
			},
			available: true,
		});
		expect(listed[1]).toMatchObject({
			capabilities: { void: false, cancelPendingCheckout: false, multipleRefunds: false },
		});
		const small = await t.http("GET", "/gcc-payments/providers?currency=SAR&amount=0.50");
		expect((small.body.providers as Array<Record<string, unknown>>)[0]).toMatchObject({
			available: false,
			reason: "amount_below_minimum",
		});
		const euro = await t.http("GET", "/gcc-payments/providers?currency=EUR");
		expect((euro.body.providers as Array<Record<string, unknown>>)[0]).toMatchObject({
			available: false,
			reason: "currency_not_supported",
		});
		const ok = await t.http("GET", "/gcc-payments/providers?currency=SAR&amount=10.00");
		expect((ok.body.providers as Array<Record<string, unknown>>)[0]).toMatchObject({
			available: true,
		});
		expect(ok.body.providers).not.toHaveProperty("0.reason");
		expect((await t.http("GET", "/gcc-payments/providers?amount=10.00")).status).toBe(400);
	});

	it("does not accept server-owned fields", () => {
		const { client } = recordingClient();
		type Body = Parameters<typeof client.gccPayments.startCheckout>[0];
		expectTypeOf<Body>().not.toHaveProperty("totalAmount");
		expectTypeOf<Body>().not.toHaveProperty("successUrl");
	});

	it("works end to end against the plugin", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "e2e" });
		const client = createAuthClient({
			baseURL: "http://localhost:3000/api/auth",
			plugins: [gccPaymentsClient()],
			fetchOptions: {
				customFetchImpl: (input, init) => t.auth.handler(new Request(input, init)),
				headers: { cookie: t.user.get("cookie") ?? "" },
			},
		});
		const { data, error } = await client.gccPayments.getOrder(providerOrderId);
		expect(error).toBeNull();
		expect(data).toMatchObject({ orderReferenceId: "e2e", status: "fully_captured" });
	});
});

describe("createPaymentClient", () => {
	it("calls providers directly, generically and by namespace", async () => {
		const gateway = new FakeGateway();
		const client = createPaymentClient({ providers: { fake: fakeProvider("fake", gateway) } });
		const created = await client.fake.createCheckout({
			orderReferenceId: "srv",
			description: "x",
			totalAmount: { amount: "10.00", currency: "SAR" },
			idempotencyKey: "k",
			urls: {
				return: "https://x.example.com/r",
				cancel: "https://x.example.com/c",
				notification: "https://x.example.com/n",
			},
		});
		gateway.pay(created.providerOrderId);
		const state = await client.fetchOrder("fake", created.providerOrderId);
		expect(state.capturedAmountMinor).toBe(1000);
		expect((await client.provider("fake").fetchOrder(created.providerOrderId)).status).toBe(
			"fully_captured",
		);
	});

	it("leaves out optional methods the provider lacks; the generic call rejects them", async () => {
		const gateway = new FakeGateway();
		const client = createPaymentClient({
			providers: {
				fake: fakeProvider("fake", gateway, {
					capabilities: { void: false, cancelPendingCheckout: false },
					without: [
						"voidPayment",
						"cancelCheckout",
						"fetchRefund",
						"findRefund",
						"findCheckoutsByReference",
					],
				}),
			},
		});
		expect(client.fake.voidPayment).toBeUndefined();
		expect(client.fake.cancelCheckout).toBeUndefined();
		expect(client.fake.fetchRefund).toBeUndefined();
		expect(client.fake.findRefund).toBeUndefined();
		expect(client.fake.findCheckoutsByReference).toBeUndefined();
		expect(client.fake.capture).toBeUndefined();
		for (const call of [
			() => client.voidPayment("fake", "o", { idempotencyKey: "k" }),
			() => client.cancelCheckout("fake", "o"),
			() => client.fetchRefund("fake", "o", "r"),
			() =>
				client.findRefund("fake", "o", {
					idempotencyKey: "k",
					amountMinor: 100,
					currency: "SAR",
				}),
			() => client.findCheckoutsByReference("fake", "r"),
			() =>
				client.capture("fake", "o", {
					totalAmount: { amount: "1.00", currency: "SAR" },
					idempotencyKey: "k",
				}),
		]) {
			const error = await call().catch((e: unknown) => e);
			expect(error).toBeInstanceOf(PaymentPluginError);
			expect((error as PaymentPluginError).code).toBe("OPERATION_NOT_SUPPORTED");
			expect((error as PaymentPluginError).rejected).toBe(true);
		}
	});

	it("forwards the checkout lookup filter and refund lookups to the provider", async () => {
		const gateway = new FakeGateway();
		const client = createPaymentClient({ providers: { fake: fakeProvider("fake", gateway) } });
		await client.fake.findCheckoutsByReference?.("ref-1", { idempotencyKey: "gccp-k" });
		await client.findCheckoutsByReference("fake", "ref-2", { idempotencyKey: "gccp-j" });
		expect(gateway.callsOf("findCheckoutsByReference").map((call) => call.args)).toEqual([
			["ref-1", { idempotencyKey: "gccp-k" }],
			["ref-2", { idempotencyKey: "gccp-j" }],
		]);
		const created = await client.fake.createCheckout({
			orderReferenceId: "srv",
			description: "x",
			totalAmount: { amount: "10.00", currency: "SAR" },
			idempotencyKey: "k",
			urls: {
				return: "https://x.example.com/r",
				cancel: "https://x.example.com/c",
				notification: "https://x.example.com/n",
			},
		});
		const lookup = await client.findRefund("fake", created.providerOrderId, {
			idempotencyKey: "gccp-r",
			amountMinor: 100,
			currency: "SAR",
		});
		expect(lookup).toEqual({ status: "absent" });
		expect(gateway.callsOf("findRefund")).toHaveLength(1);
	});

	it("refuses a provider map whose key differs from the provider's id", () => {
		const gateway = new FakeGateway();
		expect(() =>
			createPaymentClient({
				providers: { moyasar: fakeProvider("tap", gateway) as unknown as PaymentProvider },
			}),
		).toThrow(/must match provider.id/);
	});

	it("types optional methods by what the provider's type declares", () => {
		const providers = {
			moyasar: moyasar({ secretKey: "sk_test_abcdefghijklmnop", webhookSecret: "secret" }),
			tap: tap({ secretKey: "sk_test_abcdefghijklmnop" }),
		};
		const client = createPaymentClient({ providers });
		// Tap's type declares its refund and checkout lookups; nothing else is guaranteed.
		expectTypeOf(client.tap.fetchRefund).toBeFunction();
		expectTypeOf(client.tap.findRefund).toBeFunction();
		expectTypeOf(client.tap.findCheckoutsByReference).toBeFunction();
		expectTypeOf(client.tap)
			.toHaveProperty("voidPayment")
			.toEqualTypeOf<PaymentOptionalOperations["voidPayment"] | undefined>();
		// An optional method the provider's type leaves optional keeps the contract's result.
		expectTypeOf<NonNullable<typeof client.tap.voidPayment>>().returns.toEqualTypeOf<
			Promise<OptionalProviderResult<PaymentVoidResult>>
		>();
		expectTypeOf<NonNullable<typeof client.tap.cancelCheckout>>().returns.toEqualTypeOf<
			Promise<OptionalProviderResult<PaymentCancelCheckoutResult>>
		>();
		// Moyasar's type declares every optional method it always implements, as Tap's does, with
		// its own result: a void or cancel always answers, so no `| void` widening.
		expectTypeOf(client.moyasar.voidPayment).toEqualTypeOf<
			(providerOrderId: string, args: PaymentVoidArgs) => Promise<PaymentVoidResult>
		>();
		expectTypeOf(client.moyasar.cancelCheckout).toEqualTypeOf<
			(providerOrderId: string) => Promise<PaymentCancelCheckoutResult>
		>();
		expectTypeOf(client.provider("moyasar").voidPayment).returns.toEqualTypeOf<
			Promise<PaymentVoidResult>
		>();
		// The generic call takes any configured provider ID, so it keeps the contract's result.
		expectTypeOf(client.voidPayment).returns.toEqualTypeOf<
			Promise<OptionalProviderResult<PaymentVoidResult>>
		>();
		expectTypeOf(client.moyasar.fetchRefund).toEqualTypeOf<
			PaymentOptionalOperations["fetchRefund"]
		>();
		expectTypeOf(client.moyasar.findRefund).toEqualTypeOf<
			PaymentOptionalOperations["findRefund"]
		>();
		expectTypeOf(client.moyasar.findCheckoutsByReference).toEqualTypeOf<
			PaymentOptionalOperations["findCheckoutsByReference"]
		>();
		expectTypeOf(client.moyasar)
			.toHaveProperty("capture")
			.toEqualTypeOf<PaymentOptionalOperations["capture"] | undefined>();
		expectTypeOf(client.provider("tap").fetchRefund).toBeFunction();
		expectTypeOf(client.provider("moyasar").voidPayment).toBeFunction();
		// Moyasar implements void and cancel; Tap does not.
		expect(client.moyasar.voidPayment).toBeTypeOf("function");
		expect(client.moyasar.cancelCheckout).toBeTypeOf("function");
		expect(client.tap.voidPayment).toBeUndefined();
	});

	it("exports errors, guards, money helpers and PaymentProviders without Better Auth", () => {
		expect(serverClient.PAYMENT_ERROR_CODES).toBe(PAYMENT_ERROR_CODES);
		expect(serverClient.PaymentPluginError).toBe(PaymentPluginError);
		expect(serverClient.isPaymentPluginError(new PaymentPluginError("INVALID_AMOUNT"))).toBe(true);
		expect(
			serverClient.isPaymentProviderError(new serverClient.PaymentProviderError("x", "y")),
		).toBe(true);
		expect(serverClient.parseAmount({ amount: "1.500", currency: "KWD" })).toBe(1500);
		expect(serverClient.formatAmount(1500, "KWD")).toEqual({ amount: "1.500", currency: "KWD" });
		const gateway = new FakeGateway();
		const map = serverClient.PaymentProviders({ fake: fakeProvider("fake", gateway) });
		expect(Object.keys(map)).toEqual(["fake"]);
	});

	it("rejects reserved provider ids and unknown providers", async () => {
		const gateway = new FakeGateway();
		expect(() =>
			createPaymentClient({ providers: { refund: fakeProvider("refund", gateway) } }),
		).toThrow(/reserved/);
		const client = createPaymentClient({ providers: { fake: fakeProvider("fake", gateway) } });
		expect(() =>
			(client.fetchOrder as (id: string, order: string) => unknown)("nope", "o"),
		).toThrow(/not configured/);
	});
});
