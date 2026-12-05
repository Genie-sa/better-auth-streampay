import { describe, expect, it } from "vitest";
import { makeInstance, paidCheckout, settledCheckout } from "./_harness";

const PRIVATE_FIELDS = [
	"rawData",
	"appliedOperations",
	"moneyCommands",
	"checkoutAttempt",
	"refunds",
	"callbacks",
	"redirectUrls",
	"returnTokenHash",
	"version",
];

describe("order reads", () => {
	it("serves stored state without a provider read unless refresh=true", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "od-1" });
		const stored = await t.http("GET", `/gcc-payments/orders/${providerOrderId}`, {
			headers: t.user,
		});
		expect(stored.status).toBe(200);
		expect(stored.body).toMatchObject({ orderReferenceId: "od-1", status: "new" });
		expect(t.gateway.callsOf("fetchOrder")).toHaveLength(0);

		const fresh = await t.http("GET", `/gcc-payments/orders/${providerOrderId}?refresh=true`, {
			headers: t.user,
		});
		expect(fresh.body).toMatchObject({
			status: "fully_captured",
			remote: { capturedAmountMinor: 10000 },
		});
		expect(fresh.body.remote).not.toHaveProperty("raw");
		for (const field of PRIVATE_FIELDS) expect(fresh.body).not.toHaveProperty(field);
	});

	it("finds orders by reference and lists only the caller's own", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "mine-1" });
		await t.startCheckout({ orderReferenceId: "mine-2" });
		const other = await t.signUp("other@test.com");
		await t.startCheckout({ orderReferenceId: "theirs" }, other);

		const byRef = await t.http("GET", "/gcc-payments/orders/reference-id/mine-1", {
			headers: t.user,
		});
		expect(byRef.body).toMatchObject({ orderReferenceId: "mine-1" });
		const list = await t.http<{ orders: Array<Record<string, unknown>> }>(
			"GET",
			"/gcc-payments/orders?limit=1",
			{ headers: t.user },
		);
		expect(list.body.orders).toHaveLength(1);
		const all = await t.http<{ orders: Array<Record<string, unknown>> }>(
			"GET",
			"/gcc-payments/orders",
			{
				headers: t.user,
			},
		);
		expect(all.body.orders.map((o) => o.orderReferenceId).sort()).toEqual(["mine-1", "mine-2"]);
		for (const order of all.body.orders)
			for (const field of PRIVATE_FIELDS) expect(order).not.toHaveProperty(field);
	});

	it("answers 404 for another user's order", async () => {
		const t = await makeInstance();
		const other = await t.signUp("other@test.com");
		const res = await t.startCheckout({ orderReferenceId: "foreign" }, other);
		const byId = await t.http("GET", `/gcc-payments/orders/${String(res.body.providerOrderId)}`, {
			headers: t.user,
		});
		expect(byId.status).toBe(404);
		const byRef = await t.http("GET", "/gcc-payments/orders/reference-id/foreign", {
			headers: t.user,
		});
		expect(byRef.status).toBe(404);
	});

	it("requires a session", async () => {
		const t = await makeInstance();
		expect((await t.http("GET", "/gcc-payments/orders")).status).toBe(401);
	});

	it("lets admins filter by providerPaymentId", async () => {
		const t = await makeInstance();
		await settledCheckout(t, { orderReferenceId: "adm-1" });
		await t.startCheckout({ orderReferenceId: "adm-2" });
		const res = await t.http<{ orders: Array<Record<string, unknown>> }>(
			"GET",
			"/gcc-payments/admin/orders?providerPaymentId=pay_ord_1",
			{ headers: t.adminHeaders },
		);
		expect(res.body.orders.map((o) => o.orderReferenceId)).toEqual(["adm-1"]);
	});
});

describe("payment lifecycle", () => {
	it("records a paid attempt after a failed one on the same checkout", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "lc-retry" });
		const providerOrderId = String(res.body.providerOrderId);
		t.gateway.failAttempt(providerOrderId);
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(t.orderRow("lc-retry").status).toBe("new");
		expect(t.callbacksOf("onDeclined")).toHaveLength(0);
		t.gateway.pay(providerOrderId);
		await t.webhook({ type: "paid", orderId: providerOrderId });
		expect(t.orderRow("lc-retry")).toMatchObject({
			status: "fully_captured",
			capturedAmountMinor: 10000,
		});
	});

	it("lets verified money outrank an earlier expiry", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "lc-exp" });
		const providerOrderId = String(res.body.providerOrderId);
		t.gateway.setStatus(providerOrderId, "expired");
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(t.orderRow("lc-exp").status).toBe("expired");
		t.gateway.pay(providerOrderId);
		await t.webhook({ type: "paid", orderId: providerOrderId });
		expect(t.orderRow("lc-exp").status).toBe("fully_captured");
	});

	it("delivers callbacks with stable IDs and retries a callback that threw", async () => {
		let fail = true;
		const seen: string[] = [];
		const t = await makeInstance({
			webhooks: {
				onCaptured: ({ callbackId }) => {
					seen.push(callbackId);
					if (fail) throw new Error("merchant down");
				},
			},
		});
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "lc-cb" });
		await t.http("GET", t.returnUrl());
		// Delivery is ordered: the status change stays queued behind the capture that threw.
		const owed = JSON.parse(String(t.orderRow("lc-cb").callbacks)).owed as Array<{ id: string }>;
		expect(owed.map((callback) => callback.id)).toEqual([
			"fake:captured:pay_ord_1",
			expect.stringMatching(/^fake:lc-cb:v\d+:status$/),
		]);
		fail = false;
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(seen).toEqual(["fake:captured:pay_ord_1", "fake:captured:pay_ord_1"]);
		expect(t.orderRow("lc-cb").callbacks ?? null).toBeNull();
	});
});
