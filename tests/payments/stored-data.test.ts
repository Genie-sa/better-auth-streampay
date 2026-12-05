import { describe, expect, it } from "vitest";
import { type Instance, makeInstance, settledCheckout } from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { tapApi } from "./_tap-api";

/**
 * Finding 14: nothing the engine persists may let someone holding a database dump act as a payer
 * or a card holder. Every row of every payments model is serialized and searched.
 */
function persisted(t: Instance): string {
	return JSON.stringify(
		Object.fromEntries(Object.entries(t.db).filter(([model]) => model.startsWith("gccPayment"))),
	);
}

const RETURN_PATH = "/gcc-payments/return/";

async function publicResponses(t: Instance, orderId: string) {
	const user = await t.http("GET", `/gcc-payments/orders/${orderId}?refresh=true`, {
		headers: t.user,
	});
	const list = await t.http("GET", "/gcc-payments/orders", { headers: t.user });
	const admin = await t.http("GET", `/gcc-payments/admin/orders/${orderId}?refresh=true`, {
		headers: t.adminHeaders,
	});
	const adminList = await t.http("GET", "/gcc-payments/admin/orders", { headers: t.adminHeaders });
	const events = await t.http("GET", "/gcc-payments/admin/webhook-events", {
		headers: t.adminHeaders,
	});
	return JSON.stringify([user.body, list.body, admin.body, adminList.body, events.body]);
}

describe("persisted and served data (finding 14)", () => {
	it("A15: hands out the hosted page of a payable checkout without storing it", async () => {
		const t = await makeInstance();
		const result = await t.startCheckout({ orderReferenceId: "sd-payable" });
		expect(result.body.checkoutUrl).toMatch(/^https:/);
		expect(persisted(t)).not.toContain(String(result.body.checkoutUrl));
		expect(t.orderRow("sd-payable")).not.toHaveProperty("checkoutUrl");
		// A replay reads the page fresh from the provider.
		const replay = await t.startCheckout({ orderReferenceId: "sd-payable" });
		expect(replay.body.checkoutUrl).toBe(result.body.checkoutUrl);
		expect(persisted(t)).not.toContain(String(result.body.checkoutUrl));
	});

	it("fake provider: no return token, return path or hosted URL in any row", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "sd-fake" });
		const returnUrl = t.returnUrl();
		const token = returnUrl.split("/").at(-1) ?? "";
		await t.webhook({ type: "paid", orderId: providerOrderId });
		const dump = persisted(t);
		expect(token.length).toBeGreaterThan(10);
		expect(dump).not.toContain(token);
		expect(dump).not.toContain(RETURN_PATH);
		expect(persisted(t)).not.toContain("pay.example.com");
		const row = t.orderRow("sd-fake");
		expect(row).not.toHaveProperty("rawData");
		expect(String(row.providerSummary ?? "")).not.toContain("http");
		const served = await publicResponses(t, providerOrderId);
		expect(served).not.toContain("pay.example.com");
		expect(served).not.toContain(token);
		expect(served).not.toMatch(/"(rawData|raw|checkoutUrl|returnTokenHash|attemptHistory)"/);
	});

	it("serves dates as ISO strings on every order path", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "sd-dates" });
		const order = await t.http("GET", `/gcc-payments/orders/${providerOrderId}`, {
			headers: t.user,
		});
		for (const field of ["createdAt", "updatedAt", "capturedAt"])
			expect(String(order.body[field])).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
		expect(order.body).not.toHaveProperty("attempt");
	});

	it("Moyasar: no return URL, card token or 3DS URL in any persisted row or response", async () => {
		const api = moyasarApi();
		const t = await makeInstance({
			providers: { moyasar: api.provider },
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "10.00", currency: "SAR" },
					description: "Fixture order",
				}),
			},
		});
		const started = await t.http("POST", "/gcc-payments/checkout", {
			body: { provider: "moyasar", orderReferenceId: "sd-moyasar" },
			headers: t.user,
		});
		expect(started.status, JSON.stringify(started.body)).toBe(200);
		api.show("invoice-paid");
		api.patch((invoice) => {
			for (const payment of invoice.payments as Array<Record<string, Record<string, unknown>>>) {
				if (!payment.source) continue;
				payment.source.token = "tok_moyasar_CARD_SECRET";
				payment.source.transaction_url = "https://acs.moyasar.test/3ds/ACS_SECRET";
			}
		});
		const successUrl = String(api.render(api.lastId()).success_url);
		await t.http("GET", successUrl);
		await t.http("POST", "/gcc-payments/webhooks/moyasar", api.webhook("payment-paid"));
		const refund = await t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/refund`, {
			body: { totalAmount: { amount: "3.00", currency: "SAR" }, merchantRefundId: "r-1" },
			headers: t.adminHeaders,
		});
		expect(refund.status, JSON.stringify(refund.body)).toBe(200);
		const dump = persisted(t);
		for (const secret of [
			new URL(successUrl).pathname,
			RETURN_PATH,
			"tok_moyasar_CARD_SECRET",
			"ACS_SECRET",
			"whsec_fixture_moyasar_0001",
		])
			expect(dump, secret).not.toContain(secret);
		expect(persisted(t)).not.toContain("checkout.moyasar.com");
		const served = await publicResponses(t, api.lastId());
		for (const secret of [
			"checkout.moyasar.com",
			"tok_moyasar_CARD_SECRET",
			"ACS_SECRET",
			RETURN_PATH,
		])
			expect(served, secret).not.toContain(secret);
	});

	it("Tap: no return URL, card token, hosted page or 3DS data in any persisted row or response", async () => {
		const api = tapApi();
		const t = await makeInstance({
			providers: { tap: api.provider },
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "10.50", currency: "SAR" },
					description: "Fixture order",
					customer: { email: "buyer@test.com", name: "Sara Ahmed" },
				}),
			},
		});
		const started = await t.http("POST", "/gcc-payments/checkout", {
			body: { provider: "tap", orderReferenceId: "gccpay-fx-1" },
			headers: t.user,
		});
		expect(started.status, JSON.stringify(started.body)).toBe(200);
		const sent = api.requests.find((r) => r.path === "/v2/charges")?.body as {
			redirect: { url: string };
		};
		api.show("charge-captured-sar");
		await t.http("POST", "/gcc-payments/webhooks/tap", api.webhook("charge-captured-sar"));
		await t.http("GET", sent.redirect.url);
		const refund = await t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/refund`, {
			body: { totalAmount: { amount: "2.00", currency: "SAR" }, merchantRefundId: "r-1" },
			headers: t.adminHeaders,
		});
		expect(refund.status, JSON.stringify(refund.body)).toBe(200);
		const dump = persisted(t);
		for (const secret of [
			new URL(sent.redirect.url).pathname,
			RETURN_PATH,
			"tok_TS57A53261939f44G2DD114337",
			"threeds_server_transaction_id",
			"e0aad26d-b78d-47e7-a726-4f6134e37870",
			"51234500",
		])
			expect(dump, secret).not.toContain(secret);
		// The hosted page is a bearer URL: it is handed to the payer and never stored.
		expect(persisted(t)).not.toContain("checkout.tap.company");
		expect(persisted(t)).not.toContain("REDACTED_HOSTED_PAGE_TOKEN");
		const served = await publicResponses(t, api.lastId());
		for (const secret of ["checkout.tap.company", "tok_TS57A53261939f44G2DD114337", RETURN_PATH])
			expect(served, secret).not.toContain(secret);
	});
});
