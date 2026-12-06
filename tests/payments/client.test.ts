import { createAuthClient } from "better-auth/client";
import { describe, expect, it } from "vitest";
import { gccPaymentsClient } from "../../src/payments/client";
import { PaymentPluginError } from "../../src/payments/core/errors";
import type { PaymentProvider } from "../../src/payments/core/provider";
import type { PaymentCheckoutInput } from "../../src/payments/core/types";
import { createPaymentClient } from "../../src/payments/server-client";
import { FakeGateway, fakeProvider, makeInstance } from "./_harness";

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

const SERVER_CHECKOUT: PaymentCheckoutInput = {
	orderReferenceId: "srv",
	description: "x",
	totalAmount: { amount: "10.00", currency: "SAR" },
	idempotencyKey: "k",
	urls: {
		return: "https://x.example.com/r",
		cancel: "https://x.example.com/c",
		notification: "https://x.example.com/n",
	},
};

describe("gccPaymentsClient", () => {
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
		const first = async (query: string) =>
			((await t.http("GET", `/gcc-payments/providers?${query}`)).body.providers as unknown[])[0];
		expect(await first("currency=SAR&amount=0.50")).toMatchObject({
			available: false,
			reason: "amount_below_minimum",
		});
		expect(await first("currency=EUR")).toMatchObject({
			available: false,
			reason: "currency_not_supported",
		});
		const ok = await first("currency=SAR&amount=10.00");
		expect(ok).toMatchObject({ available: true });
		expect(ok).not.toHaveProperty("reason");
		expect((await t.http("GET", "/gcc-payments/providers?amount=10.00")).status).toBe(400);
	});
});

describe("createPaymentClient", () => {
	it("calls providers directly, generically and by namespace", async () => {
		const gateway = new FakeGateway();
		const client = createPaymentClient({ providers: { fake: fakeProvider("fake", gateway) } });
		const created = await client.fake.createCheckout(SERVER_CHECKOUT);
		gateway.pay(created.providerOrderId);
		const state = await client.fetchOrder("fake", created.providerOrderId);
		expect(state.capturedAmountMinor).toBe(1000);
		expect((await client.provider("fake").fetchOrder(created.providerOrderId)).status).toBe(
			"fully_captured",
		);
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
		const created = await client.fake.createCheckout(SERVER_CHECKOUT);
		const lookup = await client.findRefund("fake", created.providerOrderId, {
			idempotencyKey: "gccp-r",
			amountMinor: 100,
			currency: "SAR",
		});
		expect(lookup).toEqual({ status: "absent" });
		expect(gateway.callsOf("findRefund")).toHaveLength(1);
	});

	it("leaves out optional methods the provider lacks; the generic call rejects them", async () => {
		const client = createPaymentClient({
			providers: {
				fake: fakeProvider("fake", new FakeGateway(), {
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
			expect(error).toMatchObject({ code: "OPERATION_NOT_SUPPORTED", rejected: true });
		}
	});
});
