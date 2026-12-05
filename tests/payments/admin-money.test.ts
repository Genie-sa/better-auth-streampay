import { describe, expect, it } from "vitest";
import {
	FakeGateway,
	fakeProvider,
	type Instance,
	makeInstance,
	settledCheckout,
} from "./_harness";

function refund(t: Instance, orderId: string, amount: string, merchantRefundId: string) {
	return t.http("POST", `/gcc-payments/admin/orders/${orderId}/refund`, {
		body: { totalAmount: { amount, currency: "SAR" }, merchantRefundId },
		headers: t.adminHeaders,
	});
}

function reconcile(t: Instance, orderId: string) {
	return t.http("POST", `/gcc-payments/admin/orders/${orderId}/reconcile`, {
		headers: t.adminHeaders,
	});
}

describe("admin refunds", () => {
	it("refunds, replays a retry without a second provider call, and notifies once", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "rf-1" });
		const first = await refund(t, providerOrderId, "100.00", "r-1");
		expect(first.status).toBe(200);
		expect(first.body).toMatchObject({ amountMinor: 10000, state: "succeeded" });
		const retry = await refund(t, providerOrderId, "100.00", "r-1");
		expect(retry.body).toEqual(first.body);
		expect(t.gateway.callsOf("refund")).toHaveLength(1);
		expect(t.orderRow("rf-1")).toMatchObject({
			status: "fully_refunded",
			refundedAmountMinor: 10000,
			pendingRefundAmountMinor: 0,
		});
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		const key = (t.gateway.callsOf("refund")[0]?.args[1] as { idempotencyKey: string })
			.idempotencyKey;
		expect(key).toMatch(/^gccp-[0-9a-f]{48}$/);
	});

	it("is admin-only", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		const res = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/refund`, {
			body: { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId: "x" },
			headers: t.user,
		});
		expect(res.status).toBe(403);
		expect(res.body.code).toBe("ADMIN_FORBIDDEN");
	});

	it("refuses more than the refundable balance", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		await refund(t, providerOrderId, "60.00", "r-a");
		const over = await refund(t, providerOrderId, "50.00", "r-b");
		expect(over.status).toBe(400);
		expect(over.body.code).toBe("REFUND_EXCEEDS_CAPTURED");
	});

	it("lets a Moyasar-style partial refund use up the single-refund allowance", async () => {
		const gateway = new FakeGateway();
		gateway.refundIds = "moyasar";
		const t = await makeInstance({
			gateway,
			providers: {
				fake: fakeProvider("fake", gateway, { capabilities: { multipleRefunds: false } }),
			},
		});
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "rf-m" });
		const partial = await refund(t, providerOrderId, "30.00", "r-1");
		expect(partial.body).toMatchObject({ refundId: "pay_ord_1:refund", state: "succeeded" });
		const second = await refund(t, providerOrderId, "10.00", "r-2");
		expect(second.status).toBe(400);
		expect(second.body.code).toBe("REFUND_LIMIT_REACHED");
		expect(gateway.callsOf("refund")).toHaveLength(1);
	});

	it("maps a definitive provider refusal to REFUND_FAILED and frees the reference", async () => {
		const t = await makeInstance();
		t.gateway.rejectsRepeatedRefundAmount = true;
		const { providerOrderId } = await settledCheckout(t);
		expect((await refund(t, providerOrderId, "20.00", "r-1")).status).toBe(200);
		const repeat = await refund(t, providerOrderId, "20.00", "r-2");
		expect(repeat.status).toBe(502);
		expect(repeat.body.code).toBe("REFUND_FAILED");
		// The refused request created nothing, so its reference is free for a different request.
		expect((await refund(t, providerOrderId, "20.01", "r-2")).status).toBe(200);
	});

	it("respects non-refundable and full-refund-only methods", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "rf-meth" });
		t.gateway.order(providerOrderId).partialRefundable = false;
		await reconcile(t, providerOrderId);
		const partial = await refund(t, providerOrderId, "10.00", "r-p");
		expect(partial.body.code).toBe("REFUND_NOT_SUPPORTED_FOR_METHOD");
		t.gateway.order(providerOrderId).refundable = false;
		await reconcile(t, providerOrderId);
		const full = await refund(t, providerOrderId, "100.00", "r-f");
		expect(full.body.code).toBe("REFUND_NOT_SUPPORTED_FOR_METHOD");
		expect(t.gateway.callsOf("refund")).toHaveLength(0);
	});

	it("reserves a pending refund and settles it once", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "rf-pend" });
		t.gateway.refundMode = "pending";
		const res = await refund(t, providerOrderId, "40.00", "r-1");
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ state: "pending" });
		expect(t.orderRow("rf-pend")).toMatchObject({
			pendingRefundAmountMinor: 4000,
			refundedAmountMinor: 0,
			status: "fully_captured",
		});
		// Reserved money is not refundable twice.
		const over = await refund(t, providerOrderId, "70.00", "r-2");
		expect(over.body.code).toBe("REFUND_EXCEEDS_CAPTURED");

		const refundId = String(res.body.refundId);
		t.gateway.settleRefund(providerOrderId, refundId, "succeeded");
		await reconcile(t, providerOrderId);
		await reconcile(t, providerOrderId);
		expect(t.orderRow("rf-pend")).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 4000,
			status: "partially_refunded",
		});
		expect(t.callbacksOf("onRefundPending")).toHaveLength(1);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("releases a pending refund that failed, using the reserved amount", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "rf-fail" });
		t.gateway.refundMode = "pending";
		const res = await refund(t, providerOrderId, "40.00", "r-1");
		// The provider reports the refund failed with amount 0 (it never happened).
		t.gateway.settleRefund(providerOrderId, String(res.body.refundId), "failed");
		await reconcile(t, providerOrderId);
		expect(t.orderRow("rf-fail")).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 0,
			status: "fully_captured",
		});
		const [failed] = t.callbacksOf("onRefundFailed");
		expect(failed?.ctx.event).toMatchObject({ amountMinor: 4000, state: "failed" });
		t.gateway.refundMode = "succeeded";
		expect((await refund(t, providerOrderId, "100.00", "r-2")).status).toBe(200);
	});

	it("settles pending refunds from the sweeper", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "rf-sweep" });
		t.gateway.refundMode = "pending";
		const res = await refund(t, providerOrderId, "25.00", "r-1");
		t.gateway.settleRefund(providerOrderId, String(res.body.refundId), "succeeded");
		t.orderRow("rf-sweep").nextReconcileAt = new Date(Date.now() - 1000);
		const result = await t.sweep();
		expect(result).toMatchObject({ checked: 1, changed: 1, failed: [] });
		expect(t.orderRow("rf-sweep")).toMatchObject({
			refundedAmountMinor: 2500,
			pendingRefundAmountMinor: 0,
		});
	});

	it("keeps an uncertain refund reserved and proves it from provider history on retry", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "rf-lost" });
		t.gateway.refundMode = "lost";
		const lost = await refund(t, providerOrderId, "30.00", "r-1");
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		// Another refund cannot slip in while this one is unresolved.
		t.gateway.refundMode = "succeeded";
		const other = await refund(t, providerOrderId, "10.00", "r-2");
		expect(other.status).toBe(409);
		// Identity evidence settles it at once, even while the lost dispatch is within its grace.
		const retry = await refund(t, providerOrderId, "30.00", "r-1");
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({ amountMinor: 3000, state: "succeeded" });
		expect(t.gateway.callsOf("refund")).toHaveLength(1);
		expect(t.orderRow("rf-lost")).toMatchObject({ refundedAmountMinor: 3000 });
	});
});

describe("admin voids and cancels", () => {
	it("records a void after capture, keeps the capture, and leaves nothing refundable", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "vd-1" });
		const res = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/void`, {
			body: {},
			headers: t.adminHeaders,
		});
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ providerOrderId, status: "voided", voidId: expect.any(String) });
		expect(t.orderRow("vd-1")).toMatchObject({
			status: "voided",
			capturedAmountMinor: 10000,
			voidedAmountMinor: 10000,
		});
		expect(t.callbacksOf("onVoided")).toHaveLength(1);
		const after = await refund(t, providerOrderId, "1.00", "r-1");
		expect(after.body.code).toBe("REFUND_EXCEEDS_CAPTURED");
		// Re-reading the voided payment neither throws nor treats the order as behind.
		const again = await reconcile(t, providerOrderId);
		expect(again.status).toBe(200);
		expect(t.orderRow("vd-1").status).toBe("voided");
		expect(t.callbacksOf("onVoided")).toHaveLength(1);
	});

	it("learns a provider-side void of a captured payment from a webhook", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "vd-wh" });
		t.gateway.voidPayment(providerOrderId);
		const res = await t.webhook({ type: "voided", orderId: providerOrderId });
		expect(res.status).toBe(200);
		expect(t.orderRow("vd-wh")).toMatchObject({ status: "voided", voidedAmountMinor: 10000 });
	});

	it("records a capture and its void arriving in the same first snapshot", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "vd-late" });
		const providerOrderId = String(res.body.providerOrderId);
		t.gateway.pay(providerOrderId);
		t.gateway.voidPayment(providerOrderId);
		await t.http("GET", t.returnUrl());
		expect(t.orderRow("vd-late")).toMatchObject({
			status: "voided",
			capturedAmountMinor: 10000,
			voidedAmountMinor: 10000,
		});
	});

	it("cancels an unpaid checkout", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "cn-1" });
		const cancel = await t.http(
			"POST",
			`/gcc-payments/admin/orders/${String(res.body.providerOrderId)}/cancel`,
			{ body: {}, headers: t.adminHeaders },
		);
		expect(cancel.status).toBe(200);
		expect(cancel.body).toEqual({ providerOrderId: res.body.providerOrderId, status: "canceled" });
		expect(t.orderRow("cn-1").status).toBe("canceled");
		expect(t.callbacksOf("onCanceled")).toHaveLength(1);
	});
});

describe("admin order lookup by reference", () => {
	it("finds any user's order by its reference, admin-only, and refreshes on request", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "by-ref" });
		const providerOrderId = String(res.body.providerOrderId);
		const path = "/gcc-payments/admin/orders/reference-id/by-ref";
		const stored = await t.http("GET", path, { headers: t.adminHeaders });
		expect(stored.status).toBe(200);
		expect(stored.body).toMatchObject({
			orderReferenceId: "by-ref",
			providerOrderId,
			status: "new",
		});
		expect(stored.body).not.toHaveProperty("remote");
		t.gateway.pay(providerOrderId);
		const refreshed = await t.http("GET", `${path}?refresh=true`, { headers: t.adminHeaders });
		expect(refreshed.body).toMatchObject({ status: "fully_captured", remote: expect.any(Object) });
		expect((await t.http("GET", path, { headers: t.user })).status).toBe(403);
		const missing = await t.http("GET", "/gcc-payments/admin/orders/reference-id/nope", {
			headers: t.adminHeaders,
		});
		expect(missing.status).toBe(404);
		expect(missing.body.code).toBe("ORDER_NOT_FOUND");
	});
});
