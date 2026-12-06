import { describe, expect, it } from "vitest";
import type { WebhookPayloadContext } from "../../../src/payments/plugins/webhooks";
import { adapterInstance, sar } from "../_harness";
import { type TapApiOptions, tapApi } from "../_tap-api";
import { fixture } from "../providers/tap/helpers";

async function tapEngine(
	options: TapApiOptions & {
		amountMinor?: number;
		currency?: "SAR" | "KWD";
		onPayload?: (ctx: WebhookPayloadContext) => void;
	} = {},
) {
	const { amountMinor = 1050, currency, onPayload, ...apiOptions } = options;
	const api = tapApi(apiOptions);
	const t = await adapterInstance(api.provider, {
		amountMinor,
		currency,
		instance: onPayload ? { webhooks: { onPayload } } : undefined,
	});
	const start = (orderReferenceId = "gccpay-fx-1") =>
		t.startCheckout({ provider: "tap", orderReferenceId });
	const refresh = () =>
		t.http("GET", `/gcc-payments/orders/${api.lastId()}?refresh=true`, { headers: t.user });
	const deliver = (delivery: { raw: string; headers: Record<string, string> }) =>
		t.http("POST", "/gcc-payments/webhooks/tap", delivery);
	const refund = (amount: string, merchantRefundId: string) =>
		t.admin(api.lastId(), "refund", { totalAmount: sar(amount), merchantRefundId });
	return { api, t, start, refresh, deliver, refund, commands: () => t.commands() };
}

describe("Tap through the engine", () => {
	it("records a capture and four refunds from the charge exactly once", async () => {
		const { api, t, start, refresh } = await tapEngine();
		expect((await start()).status).toBe(200);
		api.show("charge-partially-refunded-sar");
		expect((await refresh()).status).toBe(200);
		await refresh();
		expect(t.orderRow()).toMatchObject({
			capturedAmountMinor: 1050,
			refundedAmountMinor: 750,
			pendingRefundAmountMinor: 0,
		});
		expect(t.callbacksOf("onRefunded")).toHaveLength(4);
	});

	it("records a captured charge from its signed webhook", async () => {
		const { api, t, start, deliver } = await tapEngine();
		await start();
		api.show("charge-captured-sar");
		const res = await deliver(api.webhook("charge-captured-sar"));
		expect(res.status).toBe(200);
		expect(t.orderRow()).toMatchObject({ status: "fully_captured", capturedAmountMinor: 1050 });
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("recovers a lost create without a second charge", async () => {
		const { api, t, start } = await tapEngine();
		api.createFailure = "lost";
		const lost = await start();
		expect(lost.status).toBeGreaterThanOrEqual(500);
		t.lapseClaim();
		const recovered = await start();
		expect(recovered.status, JSON.stringify(recovered.body)).toBe(200);
		expect(recovered.body).toMatchObject({ outcome: "payable", providerOrderId: api.lastId() });
		expect(api.charges.size).toBe(1);
	});

	it("reports Tap's request limit as throttling, not as a duplicate amount", async () => {
		const { api, start, refresh, refund } = await tapEngine();
		await start();
		api.show("charge-captured-sar");
		await refresh();
		expect((await refund("2.00", "first")).status).toBe(200);
		api.onRefund = () =>
			api.json({ errors: [{ code: "1225", description: "API Request limit exceeded" }] }, 400);
		const limited = await refund("2.00", "second");
		expect(limited.body.code).toBe("PROVIDER_RATE_LIMITED");
	});

	it("keeps the return token and hosted page out of every persisted row", async () => {
		const { api, t, start } = await tapEngine();
		const started = await start();
		expect(started.status).toBe(200);
		const sent = api.requests.find((r) => r.path === "/v2/charges")?.body as {
			redirect: { url: string };
		};
		const persisted = JSON.stringify(t.db.gccPaymentOrder);
		expect(persisted).not.toContain(new URL(sent.redirect.url).pathname);
		expect(persisted).not.toContain(String(started.body.checkoutUrl));
		expect(persisted).not.toContain("checkout.tap.company");
	});

	it("discovers a refund only the refund API lists, after a missed notification", async () => {
		const { api, t, start, refresh } = await tapEngine();
		await start();
		api.show("charge-captured-sar");
		await refresh();
		api.refundOnProvider(2, { merchant: "dashboard" });
		// The charge's own list misses it.
		api.patch((charge) => {
			delete charge.refunds;
		});
		expect((await refresh()).status).toBe(200);
		expect(t.orderRow().refundedAmountMinor).toBe(200);
	});

	it("answers a cancelled charge as closed, even when its webhook races the retry", async () => {
		const cancelled = fixture<{ id: string; reference: { order: string } }>("charge-cancelled");
		const {
			api,
			t,
			start: startRef,
			refresh,
			deliver,
		} = await tapEngine({
			amountMinor: 100,
			firstId: cancelled.id,
			createPatch: (charge) => {
				charge.amount = 1;
				(charge.transaction as Record<string, unknown>).amount = 1;
			},
		});
		const start = () => startRef(cancelled.reference.order);
		expect((await start()).status).toBe(200);
		// Tap cancels attempt one; the engine learns it from a read, before any webhook.
		api.show("charge-cancelled", cancelled.id);
		await refresh();
		expect(t.orderRow().status).toBe("canceled");
		const recorded = api.webhook("charge-cancelled");
		const [second, delivered] = await Promise.all([start(), deliver(recorded)]);
		expect(delivered.status).toBe(200);
		expect(second.status, JSON.stringify(second.body)).toBe(200);
		expect(second.body).toMatchObject({
			outcome: "closed",
			status: "canceled",
			providerOrderId: cancelled.id,
		});
		expect(api.charges.size).toBe(1);
		expect(t.callbacksOf("onCanceled")).toHaveLength(1);
	});
});

describe("Tap webhook targets come from authoritative reads", () => {
	it("records and reports the refund's real charge when its unsigned charge_id was altered", async () => {
		const payloads: WebhookPayloadContext[] = [];
		const { api, t, start, refresh, deliver } = await tapEngine({
			onPayload: (ctx) => void payloads.push(ctx),
		});
		await start();
		api.show("charge-captured-sar");
		await refresh();
		const charge = api.lastId();
		api.refundOnProvider(2, { merchant: "gccpay-fx-1-rf-a", idempotent: "gccpay-fx-1-rf-a-idem" });
		// `charge_id` is outside Tap's hashstring, so the altered delivery still verifies.
		const recorded = api.webhook("refund-sar");
		const body = JSON.parse(recorded.raw) as Record<string, unknown>;
		expect(body.charge_id).toBe(charge);
		body.charge_id = "chg_TS_FORGED_0000000000000000";
		const res = await deliver({ raw: JSON.stringify(body), headers: recorded.headers });
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body).not.toHaveProperty("ignored");
		expect(t.rows("gccPaymentWebhookEvent")).toEqual([
			expect.objectContaining({
				providerOrderId: charge,
				providerOrderReferenceId: "gccpay-fx-1",
				status: "processed",
			}),
		]);
		expect(payloads).toHaveLength(1);
		expect(payloads[0]?.payload.charge_id).toBe("chg_TS_FORGED_0000000000000000");
		expect(payloads[0]?.events).toEqual([
			expect.objectContaining({
				kind: "refunded",
				orderId: charge,
				orderReferenceId: "gccpay-fx-1",
			}),
		]);
		expect(t.orderRow()).toMatchObject({ refundedAmountMinor: 200 });
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});
});

describe("Tap create results with no payer page", () => {
	it("answers a charge declined at creation as declined and fires onDeclined once", async () => {
		const { api, t, start, refresh } = await tapEngine({
			create: "charge-declined-at-create-knet",
			amountMinor: 1000,
			currency: "KWD",
		});
		const res = await start("gccpay-src-src_kw.knet");
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body).toMatchObject({ outcome: "closed", status: "declined" });
		expect(res.body).not.toHaveProperty("checkoutUrl");
		expect((await start("gccpay-src-src_kw.knet")).body).toMatchObject({ outcome: "closed" });
		expect(t.orderRow()).toMatchObject({ status: "declined" });
		expect(t.callbacksOf("onDeclined")).toHaveLength(1);
		expect((await refresh()).status).toBe(200);
		expect(t.callbacksOf("onDeclined")).toHaveLength(1);
		expect(api.charges.size).toBe(1);
	});
});
