import { describe, expect, expectTypeOf, it } from "vitest";
import { PaymentPluginError } from "../../src/payments/core/errors";
import type { CanonicalStatus } from "../../src/payments/core/status";
import type {
	CheckoutResponse,
	CheckoutSubpluginOptions,
} from "../../src/payments/plugins/checkout";
import { checkout } from "../../src/payments/plugins/checkout";
import { hashReturnToken } from "../../src/payments/plugins/command-input";
import {
	BASE_URL,
	FakeGateway,
	type FakeOrder,
	fakeProvider,
	makeInstance,
	settledCheckout,
} from "./_harness";

function tokenOf(order: FakeOrder): string {
	const match = /\/return\/fake\/([^/]+)$/.exec(order.input.urls.return);
	if (!match?.[1]) throw new Error("no return token");
	return match[1];
}

describe("checkout", () => {
	it("prices on the server and hands the provider plugin-built URLs and keys", async () => {
		const t = await makeInstance({
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "250.00", currency: "SAR" },
					description: "Pro plan",
					// A resolver must not be able to overwrite the plugin's reference keys.
					metadata: { cart: "c1", gccp_order_ref: "forged" },
				}),
			},
		});
		const res = await t.startCheckout({
			orderReferenceId: "ref-1",
			additionalData: { sku: "pro" },
		});
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({
			outcome: "payable",
			provider: "fake",
			orderReferenceId: "ref-1",
			checkoutUrl: expect.stringMatching(/^https:\/\/pay\.example\.com\//),
		});
		expect(res.body).not.toHaveProperty("attempt");
		const sent = t.gateway.last().input;
		expect(sent.totalAmount).toEqual({ amount: "250.00", currency: "SAR" });
		// The plugin adds no metadata keys: adapters carry the reference and request key from
		// `orderReferenceId` and `idempotencyKey`, within their providers' metadata limits.
		expect(sent.metadata).toEqual({ cart: "c1", gccp_order_ref: "forged" });
		expect(sent.orderReferenceId).toBe("ref-1");
		expect(sent.idempotencyKey).toMatch(/^gccp-[0-9a-f]{48}$/);
		expect(sent.urls.return).toMatch(
			new RegExp(`^${BASE_URL}/api/auth/gcc-payments/return/fake/[A-Za-z0-9_-]{22}$`),
		);
		expect(sent.urls.cancel).toBe(`${sent.urls.return}/cancel`);
		expect(sent.urls.notification).toBe(`${BASE_URL}/api/auth/gcc-payments/webhooks/fake`);
		expect(sent.customer).toMatchObject({ firstName: "Sara", lastName: "Ahmed" });

		const row = t.orderRow("ref-1");
		expect(row).toMatchObject({ amountMinor: 25000, currency: "SAR", status: "new" });
		// The return token is a bearer secret: only its hash is stored.
		const token = tokenOf(t.gateway.last());
		expect(row.returnTokenHash).toBe(hashReturnToken(token));
		expect(JSON.stringify(row)).not.toContain(token);
		expect(res.body).not.toHaveProperty("returnTokenHash");
	});

	it("rejects price, metadata, expiry and redirect fields sent by the browser", async () => {
		const t = await makeInstance();
		for (const field of [
			{ totalAmount: { amount: "1.00", currency: "SAR" } },
			{ amount: 1 },
			{ description: "cheap" },
			{ metadata: { a: "b" } },
			{ expiresInMinutes: 5 },
			{ successUrl: "https://evil.example.com" },
		]) {
			const res = await t.startCheckout(field);
			expect(res.status, JSON.stringify(field)).toBe(400);
			expect(res.body.code).toBe("CHECKOUT_CLIENT_FIELDS_FORBIDDEN");
		}
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(0);
	});

	it("names additionalData when the browser's input is too large", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ additionalData: { blob: "x".repeat(9000) } });
		expect(res.status).toBe(400);
		expect(String(res.body.message)).toMatch(/additionalData must be at most 8192 bytes/);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(0);
	});

	it("requires a session", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({}, new Headers());
		expect(res.status).toBe(401);
		expect(res.body.code).toBe("AUTH_REQUIRED");
	});

	it("refuses to build without resolveCheckout", () => {
		expect(() => checkout({} as unknown as CheckoutSubpluginOptions)).toThrow(PaymentPluginError);
		try {
			checkout({} as unknown as CheckoutSubpluginOptions);
		} catch (error) {
			expect((error as PaymentPluginError).code).toBe("CHECKOUT_RESOLVER_REQUIRED");
		}
	});

	it("rejects a method restriction the provider cannot enforce", async () => {
		const gateway = new FakeGateway();
		const t = await makeInstance({
			gateway,
			providers: {
				fake: fakeProvider("fake", gateway, { capabilities: { enforcesAllowedMethods: false } }),
			},
		});
		const res = await t.startCheckout({ allowedMethods: ["mada"] });
		expect(res.status).toBe(400);
		expect(res.body.code).toBe("ALLOWED_METHODS_NOT_ENFORCEABLE");
		expect(gateway.callsOf("createCheckout")).toHaveLength(0);
	});

	it("rejects a resolver redirect to an untrusted origin", async () => {
		const t = await makeInstance({
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "100.00", currency: "SAR" },
					description: "x",
					successUrl: "https://evil.example.com/ok",
				}),
			},
		});
		const res = await t.startCheckout();
		expect(res.status).toBe(400);
		expect(res.body.code).toBe("INVALID_URL");
	});

	it("replays the same checkout for the same reference and input", async () => {
		const t = await makeInstance();
		const first = await t.startCheckout({ orderReferenceId: "ref-r" });
		const second = await t.startCheckout({ orderReferenceId: "ref-r" });
		expect(second.status).toBe(200);
		expect(second.body).toEqual(first.body);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("keeps CHECKOUT_CONFLICT for the same reference with different input or another owner", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "ref-c" });
		const changed = await t.startCheckout({
			orderReferenceId: "ref-c",
			additionalData: { sku: "pro" },
		});
		expect(changed.status).toBe(409);
		expect(changed.body.code).toBe("CHECKOUT_CONFLICT");
		const other = await t.signUp("other@test.com");
		const foreign = await t.startCheckout({ orderReferenceId: "ref-c" }, other);
		expect(foreign.status).toBe(409);
		expect(foreign.body.code).toBe("CHECKOUT_CONFLICT");
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("recovers an uncertain create read-only and hands out its verified payment page", async () => {
		const t = await makeInstance();
		t.gateway.createFailure = "lost";
		const lost = await t.startCheckout({ orderReferenceId: "ref-u" });
		expect(lost.status).toBe(500);
		t.gateway.createFailure = null;
		// Let the in-flight claim lapse so the retry sees an uncertain attempt.
		const row = t.orderRow("ref-u");
		const attempt = JSON.parse(String(row.checkoutAttempt));
		row.checkoutAttempt = JSON.stringify({ ...attempt, processingUntil: 0 });

		const retry = await t.startCheckout({ orderReferenceId: "ref-u" });
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({
			outcome: "payable",
			providerOrderId: "ord_1",
			checkoutUrl: "https://pay.example.com/ord_1",
		});
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
		expect(t.gateway.callsOf("findCheckoutsByReference")).toHaveLength(1);
		// The provider was asked for the create request's own key, and when it was first sent.
		expect(t.gateway.callsOf("findCheckoutsByReference")[0]?.args[1]).toEqual({
			idempotencyKey: t.gateway.last().input.idempotencyKey,
			firstRequestedAt: new Date(attempt.startedAt).toISOString(),
		});
		expect(t.orderRow("ref-u").providerOrderId).toBe("ord_1");
	});

	it("releases a definitively rejected reservation so the reference can be retried", async () => {
		const t = await makeInstance();
		t.gateway.createFailure = "reject";
		const rejected = await t.startCheckout({ orderReferenceId: "ref-x" });
		expect(rejected.status).toBe(502);
		expect(t.rows("gccPaymentOrder")).toHaveLength(0);
		t.gateway.createFailure = null;
		const retry = await t.startCheckout({ orderReferenceId: "ref-x" });
		expect(retry.status).toBe(200);
	});

	it("answers a verifiably dead checkout as closed and keeps its return token working", async () => {
		const t = await makeInstance();
		const first = await t.startCheckout({ orderReferenceId: "ref-d" });
		const firstOrder = t.gateway.last();
		t.gateway.setStatus(String(first.body.providerOrderId), "expired");
		// The engine learns the expiry through a verified read.
		await t.http("GET", firstOrder.input.urls.return);
		expect(t.orderRow("ref-d").status).toBe("expired");

		const second = await t.startCheckout({ orderReferenceId: "ref-d" });
		expect(second.status).toBe(200);
		expect(second.body).toMatchObject({
			outcome: "closed",
			status: "expired",
			providerOrderId: first.body.providerOrderId,
		});
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
		const back = await t.http("GET", firstOrder.input.urls.return);
		expect(back.location).toMatch(new RegExp(`^${BASE_URL}/payment/failure\\?`));
	});

	it("hands out the same page while the provider still reports the checkout payable", async () => {
		const t = await makeInstance();
		const first = await t.startCheckout({ orderReferenceId: "ref-live" });
		const again = await t.startCheckout({ orderReferenceId: "ref-live" });
		expect(again.body).toMatchObject({
			outcome: "payable",
			providerOrderId: first.body.providerOrderId,
			checkoutUrl: first.body.checkoutUrl,
		});
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("rate-limits checkout creation", async () => {
		const t = await makeInstance({ auth: { rateLimit: { enabled: true, storage: "memory" } } });
		const statuses: number[] = [];
		for (let i = 0; i < 11; i++)
			statuses.push((await t.startCheckout({ orderReferenceId: `rl-${i}` })).status);
		expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
		expect(statuses[10]).toBe(429);
	});

	it("runs onCheckoutCreated once per order reference", async () => {
		const seen: string[] = [];
		const t = await makeInstance({
			checkout: {
				onCheckoutCreated: ({ orderReferenceId, recovered }) => {
					expect(recovered).toBe(false);
					seen.push(orderReferenceId);
				},
			},
		});
		await t.startCheckout({ orderReferenceId: "ref-h" });
		await t.startCheckout({ orderReferenceId: "ref-h" });
		expect(seen).toEqual(["ref-h"]);
	});
});

describe("checkout input and answers (round 2)", () => {
	it("A9: answers a retry on a fully voided payment as closed, not paid", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "void-retry" });
		t.gateway.voidPayment(providerOrderId);
		await t.webhook({ type: "voided", orderId: providerOrderId });
		expect(t.orderRow("void-retry")).toMatchObject({ status: "voided", voidedAmountMinor: 10000 });
		const retry = await t.startCheckout({ orderReferenceId: "void-retry" });
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({ outcome: "closed", status: "voided" });
		expect(retry.body.checkoutUrl).toBeUndefined();
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("C1: layers the customer as user, then browser, then server", async () => {
		const t = await makeInstance({
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "10.00", currency: "SAR" },
					description: "Test",
					customer: { firstName: "Server" },
				}),
			},
		});
		const res = await t.startCheckout({
			orderReferenceId: "customer",
			customer: { firstName: "Browser", lastName: "Browser", phone: "+966500000000" },
		});
		expect(res.status).toBe(200);
		expect(t.gateway.last().input.customer).toEqual({
			firstName: "Server",
			lastName: "Browser",
			email: "buyer@test.com",
			phone: "+966500000000",
		});
	});

	it("rejects an order reference with surrounding whitespace", async () => {
		const t = await makeInstance();
		for (const orderReferenceId of [" ref", "ref ", "ref\n"]) {
			const res = await t.startCheckout({ orderReferenceId });
			expect(res.status, JSON.stringify(orderReferenceId)).toBe(400);
		}
		const resolved = await makeInstance({
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "10.00", currency: "SAR" },
					description: "Test",
					orderReferenceId: "padded ",
				}),
			},
		});
		expect((await resolved.startCheckout()).status).toBe(500);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(0);
		expect(resolved.gateway.callsOf("createCheckout")).toHaveLength(0);
	});

	it("C2, C9: returns the provider's expiry as a Date and the status as a canonical status", async () => {
		const gateway = new FakeGateway();
		const provider = fakeProvider("fake", gateway);
		const create = provider.createCheckout.bind(provider);
		const expiresAt = new Date(Date.now() + 30 * 60_000);
		provider.createCheckout = async (...args) => ({
			...(await create(...args)),
			expiresAt: expiresAt.toISOString(),
		});
		const t = await makeInstance({ gateway, providers: { fake: provider } });
		const response = await t.auth.api.gccPaymentsCheckout({
			body: { provider: "fake", orderReferenceId: "expiry" },
			headers: t.user,
		});
		expectTypeOf(response.status).toEqualTypeOf<CanonicalStatus>();
		expectTypeOf<CheckoutResponse["expiresAt"]>().toEqualTypeOf<Date | undefined>();
		expect(response).toMatchObject({ outcome: "payable", status: "new" });
		expect(response.expiresAt).toBeInstanceOf(Date);
		expect(response.expiresAt?.getTime()).toBe(expiresAt.getTime());
		expect(t.orderRow("expiry").expiresAt).toEqual(expiresAt);
	});

	it("hands out no page the provider reports past its expiry", async () => {
		const gateway = new FakeGateway();
		const provider = fakeProvider("fake", gateway);
		const t = await makeInstance({ gateway, providers: { fake: provider } });
		await t.startCheckout({ orderReferenceId: "overdue-page" });
		// The provider still calls the checkout new, but its own clock says the page has lapsed.
		const read = provider.fetchOrder.bind(provider);
		provider.fetchOrder = async (...args) => ({
			...(await read(...args)),
			expiresAt: new Date(Date.now() - 1000).toISOString(),
		});
		const retry = await t.startCheckout({ orderReferenceId: "overdue-page" });
		expect(retry.status).toBe(200);
		expect(retry.body.outcome).toBe("pending");
		expect(retry.body.checkoutUrl).toBeUndefined();
	});
});
