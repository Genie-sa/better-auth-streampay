import { describe, expect, it } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { ledgerOf, makeInstance, paidCheckout, settledCheckout } from "./_harness";

describe("webhooks", () => {
	it("rejects an unverified delivery", async () => {
		const t = await makeInstance();
		const res = await t.webhook({ type: "paid", orderId: "ord_1" }, "fake", "forged");
		expect(res.status).toBe(401);
		expect(t.rows("gccPaymentWebhookEvent")).toHaveLength(0);
	});

	it("answers a handshake with its secret data and records nothing", async () => {
		const t = await makeInstance();
		const res = await t.webhook({ type: "verify", verificationCode: "s3cret" });
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ received: true, handshake: true });
		expect(t.gateway.handshakes).toEqual([{ code: "s3cret" }]);
		expect(t.rows("gccPaymentWebhookEvent")).toHaveLength(0);
	});

	it("treats events as triggers and applies the provider's own snapshot", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "wh-1" });
		// The event's amount is ignored; the re-read says 100.00 was captured.
		const res = await t.webhook({ type: "paid", orderId: providerOrderId, amountMinor: 1 });
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ received: true, kind: "captured" });
		expect(t.orderRow("wh-1")).toMatchObject({
			status: "fully_captured",
			capturedAmountMinor: 10000,
		});
		expect(t.gateway.callsOf("fetchOrder").length).toBeGreaterThan(0);
	});

	it("changes nothing for a forged 'paid' event the provider does not confirm", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "wh-forged" });
		await t.webhook({
			type: "paid",
			orderId: String(res.body.providerOrderId),
			amountMinor: 10000,
		});
		expect(t.orderRow("wh-forged")).toMatchObject({ status: "new", capturedAmountMinor: 0 });
		expect(t.callbacksOf("onCaptured")).toHaveLength(0);
	});

	it("acknowledges a verified delivery for an unknown order as ignored", async () => {
		const t = await makeInstance();
		const res = await t.webhook({ type: "paid", orderId: "ord_unknown" });
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ received: true, ignored: true });
		expect(t.rows("gccPaymentWebhookEvent")[0]).toMatchObject({ status: "ignored" });
	});

	it("stores only the sanitized payload", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await paidCheckout(t);
		await t.webhook({ type: "paid", orderId: providerOrderId, secret: "whsec_leak" });
		const [event] = t.rows("gccPaymentWebhookEvent");
		expect(String(event?.payload)).not.toContain("whsec_leak");
	});

	it("dedupes a redelivery and fires callbacks once", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await paidCheckout(t);
		const raw = JSON.stringify({ id: "evt_same", type: "paid", orderId: providerOrderId });
		const send = () =>
			t.http("POST", "/gcc-payments/webhooks/fake", {
				raw,
				headers: { "x-fake-signature": "valid" },
			});
		expect((await send()).body).toMatchObject({ received: true });
		expect((await send()).body).toMatchObject({ received: true, duplicate: true });
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
		const [captured] = t.callbacksOf("onCaptured");
		expect(captured?.ctx).toMatchObject({
			callbackId: "fake:captured:pay_ord_1",
			orderId: providerOrderId,
		});
	});

	it("leaves a failed delivery retryable and runs onPayload once across retries", async () => {
		let payloads = 0;
		const t = await makeInstance({ webhooks: { onPayload: () => void payloads++ } });
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "wh-retry" });
		const raw = JSON.stringify({ id: "evt_retry", type: "paid", orderId: providerOrderId });
		const send = () =>
			t.http("POST", "/gcc-payments/webhooks/fake", {
				raw,
				headers: { "x-fake-signature": "valid" },
			});
		t.gateway.fetchFailure = new Error("provider down");
		expect((await send()).status).toBe(500);
		expect(t.rows("gccPaymentWebhookEvent")[0]).toMatchObject({ status: "failed" });
		t.gateway.fetchFailure = null;
		const retry = await send();
		expect(retry.status).toBe(200);
		expect(retry.body.duplicate).toBeUndefined();
		expect(t.orderRow("wh-retry").status).toBe("fully_captured");
		expect(t.rows("gccPaymentWebhookEvent")[0]).toMatchObject({ status: "processed" });
		expect(payloads).toBe(1);
	});

	it("answers 503 with a warning when the provider throttles the re-read, and processes the redelivery", async () => {
		const logs: Array<[string, string]> = [];
		const t = await makeInstance({
			auth: {
				logger: { level: "debug", log: (level, message) => void logs.push([level, message]) },
			},
		});
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "wh-throttled" });
		const raw = JSON.stringify({ id: "evt_throttled", type: "paid", orderId: providerOrderId });
		const send = () =>
			t.http("POST", "/gcc-payments/webhooks/fake", {
				raw,
				headers: { "x-fake-signature": "valid" },
			});
		t.gateway.fetchFailure = new PaymentProviderError("fake", "fake: rate limited", {
			status: 429,
			rateLimited: true,
		});
		const throttled = await send();
		expect(throttled.status).toBe(503);
		expect(throttled.body).toMatchObject({ code: "PROVIDER_RATE_LIMITED" });
		expect(t.rows("gccPaymentWebhookEvent")[0]).toMatchObject({ status: "failed" });
		const failures = logs.filter(([, message]) => message.includes("webhook processing failed"));
		expect(failures.map(([level]) => level)).toEqual(["warn"]);
		t.gateway.fetchFailure = null;
		expect((await send()).status).toBe(200);
		expect(t.orderRow("wh-throttled").status).toBe("fully_captured");
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("adopts a webhook that beats the create response, verified by reference", async () => {
		const t = await makeInstance();
		t.gateway.onCreated = async (order) => {
			t.gateway.pay(order.providerOrderId);
			const res = await t.webhook({
				type: "paid",
				orderId: order.providerOrderId,
				orderReferenceId: order.orderReferenceId,
			});
			expect(res.status).toBe(200);
		};
		const res = await t.startCheckout({ orderReferenceId: "wh-early" });
		expect(res.status).toBe(200);
		// The create response landing later must not step the paid order back to `new`.
		expect(t.orderRow("wh-early")).toMatchObject({
			providerOrderId: res.body.providerOrderId,
			status: "fully_captured",
		});
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("does not adopt by a reference the provider does not confirm", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "wh-real" });
		t.orderRow("wh-real").providerOrderId = null;
		const res = await t.webhook({ type: "paid", orderId: "ord_1", orderReferenceId: "wh-other" });
		expect(res.body).toMatchObject({ ignored: true });
	});

	it("records a paid order once when the return and the webhook race", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "wh-race" });
		const results = await Promise.all([
			t.http("GET", t.returnUrl()),
			t.webhook({ type: "paid", orderId: providerOrderId }),
			t.http("GET", t.returnUrl()),
			t.webhook({ type: "updated", orderId: providerOrderId }),
		]);
		expect(results.map((r) => r.status)).toEqual([302, 200, 302, 200]);
		expect(t.orderRow("wh-race")).toMatchObject({
			status: "fully_captured",
			capturedAmountMinor: 10000,
		});
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
		expect(Object.keys(ledgerOf(t.orderRow("wh-race")))).toEqual(["fake:captured:pay_ord_1"]);
	});

	it("never regresses an order from a stale snapshot", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "wh-stale" });
		t.gateway.snapshotOverrides.push((state) => ({
			...state,
			status: "new",
			capturedAmountMinor: 0,
			refundedAmountMinor: 0,
			operations: [],
		}));
		const res = await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(res.status).toBe(200);
		expect(t.orderRow("wh-stale")).toMatchObject({
			status: "fully_captured",
			capturedAmountMinor: 10000,
		});
	});

	it("rejects an unrecognised payload shape", async () => {
		const t = await makeInstance();
		const res = await t.webhook({ type: "garbage" });
		expect(res.status).toBe(400);
		expect(res.body.code).toBe("WEBHOOK_UNKNOWN_SHAPE");
	});

	it("applies no per-IP rate limit to webhooks", async () => {
		const t = await makeInstance({ auth: { rateLimit: { enabled: true, storage: "memory" } } });
		const statuses: number[] = [];
		for (let i = 0; i < 120; i++)
			statuses.push((await t.webhook({ type: "paid", orderId: `ord_x${i}` })).status);
		expect(statuses.every((status) => status === 200)).toBe(true);
	});

	it("A5: never adopts an unrelated checkout that does not carry the attempt's key", async () => {
		const t = await makeInstance();
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		t.gateway.onCreated = async (order) => {
			delete t.gateway.onCreated;
			// Another checkout with the same reference, made outside this attempt and paid first.
			const other = await provider.createCheckout(
				{ ...order.input, idempotencyKey: "unrelated" },
				{ logger: console },
			);
			t.gateway.reportRequestKeys = false;
			t.gateway.pay(other.providerOrderId);
			const res = await t.webhook({
				type: "paid",
				orderId: other.providerOrderId,
				orderReferenceId: order.orderReferenceId,
			});
			expect(res.body).toMatchObject({ received: true, ignored: true });
		};
		const res = await t.startCheckout({ orderReferenceId: "wh-unkeyed" });
		expect(res.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
		expect(t.orderRow("wh-unkeyed")).toMatchObject({
			providerOrderId: "ord_1",
			capturedAmountMinor: 0,
		});
	});

	it("A17: records the provider's approved status", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "wh-approved" });
		const providerOrderId = String(res.body.providerOrderId);
		t.gateway.setStatus(providerOrderId, "approved");
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(t.orderRow("wh-approved").status).toBe("approved");
		expect(t.callbacksOf("onStatusChange").map((c) => c.ctx.to)).toEqual(["approved"]);
	});

	it("fires onAuthorized for an authorized event", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "wh-authorized" });
		const providerOrderId = String(res.body.providerOrderId);
		t.gateway.setStatus(providerOrderId, "authorised");
		const delivered = await t.webhook({ type: "authorized", orderId: providerOrderId });
		expect(delivered.status).toBe(200);
		expect(t.orderRow("wh-authorized").status).toBe("authorised");
		expect(t.callbacksOf("onAuthorized")).toHaveLength(1);
	});
});
