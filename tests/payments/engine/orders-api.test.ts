import { describe, expect, it } from "vitest";
import * as payments from "../../../src/payments";
import {
	PAYMENT_ERROR_CODES,
	PaymentPluginError,
	withObservedOrder,
} from "../../../src/payments/core/errors";
import { type AdminSubpluginOptions, admin } from "../../../src/payments/plugins/admin";
import { gccPaymentsSchema } from "../../../src/payments/schema";
import {
	type Instance,
	makeInstance,
	type PaidOrder,
	paidCheckout,
	paidOrder,
	sar,
	settledCheckout,
} from "../_harness";
import { moyasarOrder } from "../_moyasar-api";
import { tapOrder } from "../_tap-api";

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

describe("API surface", () => {
	it("keeps the sweeper a bound server action, out of the public exports and off HTTP", async () => {
		expect(payments).not.toHaveProperty("reconcilePending");
		expect(payments).not.toHaveProperty("PLUGIN_METADATA_KEYS");
		const t = await makeInstance();
		const overHttp = await t.http("POST", "/gcc-payments/reconcile-pending", {
			body: {},
			headers: t.adminHeaders,
		});
		expect(overHttp.status).toBe(404);
		expect(await t.sweep()).toMatchObject({ checked: 0, changed: 0, failed: [] });
	});

	it("publishes each error code under its own name", () => {
		for (const code of [
			"ORDER_AMBIGUOUS",
			"WEBHOOK_PROCESSING",
			"PROVIDER_RATE_LIMITED",
			"UNDERPAID",
			"WEBHOOK_EVENT_NOT_REDELIVERABLE",
		] as const)
			expect(PAYMENT_ERROR_CODES[code].code).toBe(code);
		expect(PAYMENT_ERROR_CODES.RESOLVE_CHECKOUT_INCOMPLETE.message).toMatch(
			/totalAmount and description/,
		);
	});

	it("keeps private columns out of responses and indexes the lookup columns", () => {
		const order = gccPaymentsSchema.gccPaymentOrder.fields as Record<
			string,
			{ returned?: boolean; unique?: boolean; index?: boolean }
		>;
		for (const field of ["returnTokenHash", "providerSummary", "checkoutAttempt", "moneyCommands"])
			expect(order[field]?.returned, field).toBe(false);
		expect(order.orderReferenceId?.unique).toBe(true);
		expect(order.returnTokenHash?.unique).toBe(true);
		expect(order.nextReconcileAt?.index).toBe(true);
		expect(order.callbacksDueAt?.index).toBe(true);
	});

	const refundAs = (admin: PaidOrder["admin"], merchantRefundId: string) =>
		admin("refund", { totalAmount: sar(100), merchantRefundId });

	it("limits merchantRefundId to 50 characters, like the providers", async () => {
		expect(payments.MERCHANT_REFUND_ID_MAX_LENGTH).toBe(50);
		const { t, admin } = await paidOrder();
		expect((await refundAs(admin, "x".repeat(51))).status).toBe(400);
		expect(t.gateway.callsOf("refund")).toHaveLength(0);
		expect((await refundAs(admin, "x".repeat(50))).status).toBe(200);
	});

	it("refuses a merchantRefundId with surrounding whitespace instead of trimming it", async () => {
		const { t, admin } = await paidOrder();
		for (const padded of ["r-1 ", " r-1", "r-1\t"])
			expect((await refundAs(admin, padded)).status, JSON.stringify(padded)).toBe(400);
		expect(t.gateway.callsOf("refund")).toHaveLength(0);
		expect((await refundAs(admin, "r-1")).status).toBe(200);
	});

	it("returns Date objects from the server API", async () => {
		const { t, id: providerOrderId } = await paidOrder({ ref: "dates" });
		await t.webhook({ type: "paid", orderId: providerOrderId });
		const own = await t.auth.api.gccPaymentsGetOrder({
			params: { providerOrderId },
			query: {},
			headers: t.user,
		});
		const byReference = await t.auth.api.gccPaymentsGetOrderByReferenceId({
			params: { referenceId: "dates" },
			query: {},
			headers: t.user,
		});
		const listed = await t.auth.api.gccPaymentsListOrders({ query: {}, headers: t.user });
		const asAdmin = await t.auth.api.gccPaymentsAdminGetOrder({
			params: { providerOrderId },
			headers: t.adminHeaders,
		});
		for (const order of [own, byReference, listed.orders[0], asAdmin]) {
			expect(order?.createdAt).toBeInstanceOf(Date);
			expect(order?.updatedAt).toBeInstanceOf(Date);
			expect(order?.capturedAt).toBeInstanceOf(Date);
		}
		const events = await t.auth.api.gccPaymentsAdminListWebhookEvents({
			query: {},
			headers: t.adminHeaders,
		});
		expect(events.events[0]?.receivedAt).toBeInstanceOf(Date);
	});

	it("finds an admin order by its provider order ID and reports a missing one", async () => {
		const t = await makeInstance();
		const providerOrderId = String(
			(await t.startCheckout({ orderReferenceId: "one-id" })).body.providerOrderId,
		);
		const order = await t.auth.api.gccPaymentsAdminGetOrder({
			params: { providerOrderId },
			headers: t.adminHeaders,
		});
		expect(order).toMatchObject({ orderReferenceId: "one-id", providerOrderId });
		expect((await t.admin("ord_missing")).body.code).toBe("ORDER_NOT_FOUND");
	});

	it("reports a missing admin authorizer as a PaymentPluginError", () => {
		const build = () => admin({} as AdminSubpluginOptions);
		expect(build).toThrow(PaymentPluginError);
		expect(build).toThrow(expect.objectContaining({ code: "ADMIN_AUTHORIZATION_REQUIRED" }));
	});

	it("serves orders as DTOs: ISO dates, no journals or raw data", async () => {
		const { t, id, admin } = await paidOrder({ ref: "dto" });
		const responses = [
			(await t.http("GET", `/gcc-payments/orders/${id}`, { headers: t.user })).body,
			(await t.http("GET", "/gcc-payments/orders", { headers: t.user })).body.orders as Record<
				string,
				unknown
			>[],
		].flat();
		const {
			commands,
			openRefunds,
			discrepancy,
			discrepancyResolutions,
			refundVerifications,
			refundDecisions,
			captureDecisions,
			refundOwnership,
			...adminRead
		} = (await admin()).body;
		expect([
			commands,
			openRefunds,
			discrepancy,
			discrepancyResolutions,
			refundVerifications,
			refundDecisions,
			captureDecisions,
			refundOwnership,
		]).toEqual([[], [], null, [], [], [], [], []]);
		for (const order of [...responses, adminRead]) {
			expect(Object.keys(order).sort()).toEqual(
				[
					"amountMinor",
					"authorisedAt",
					"canceledAmountMinor",
					"canceledAt",
					"capturedAmountMinor",
					"capturedAt",
					"createdAt",
					"currency",
					"expiresAt",
					"failureReason",
					"id",
					"metadata",
					"orderReferenceId",
					"partialRefundable",
					"paymentBrand",
					"paymentLast4",
					"paymentMethod",
					"pendingRefundAmountMinor",
					"provider",
					"providerCheckoutId",
					"providerOrderId",
					"providerPaymentId",
					"refundable",
					"refundedAmountMinor",
					"status",
					"updatedAt",
					"userId",
					"voidedAmountMinor",
				].sort(),
			);
			for (const field of ["createdAt", "updatedAt", "capturedAt"])
				expect(String(order[field])).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
		}
	});

	it("hands the hosted page only to the checkout's owner, in the checkout response", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "owner" });
		expect(res.body).toMatchObject({
			outcome: "payable",
			checkoutUrl: expect.stringMatching(/^https:/),
		});
		const other = await t.signUp("other@test.com");
		const stolen = await t.startCheckout({ orderReferenceId: "owner" }, other);
		expect(stolen.status).toBeGreaterThanOrEqual(400);
		expect(stolen.body.checkoutUrl).toBeUndefined();
	});
});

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
		const fresh = await t.refresh(providerOrderId);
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
			{ headers: t.user },
		);
		expect(all.body.orders.map((o) => o.orderReferenceId).sort()).toEqual(["mine-1", "mine-2"]);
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

describe("admin order lookup by reference", () => {
	it("finds any user's order by its reference, admin-only, and refreshes on request", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "by-ref" });
		const providerOrderId = String(res.body.providerOrderId);
		const route = "/gcc-payments/admin/orders/reference-id/by-ref";
		const stored = await t.http("GET", route, { headers: t.adminHeaders });
		expect(stored.status).toBe(200);
		expect(stored.body).toMatchObject({
			orderReferenceId: "by-ref",
			providerOrderId,
			status: "new",
		});
		expect(stored.body).not.toHaveProperty("remote");
		t.gateway.pay(providerOrderId);
		const refreshed = await t.http("GET", `${route}?refresh=true`, { headers: t.adminHeaders });
		expect(refreshed.body).toMatchObject({ status: "fully_captured", remote: expect.any(Object) });
		expect((await t.http("GET", route, { headers: t.user })).status).toBe(403);
		const missing = await t.http("GET", "/gcc-payments/admin/orders/reference-id/nope", {
			headers: t.adminHeaders,
		});
		expect(missing.status).toBe(404);
		expect(missing.body.code).toBe("ORDER_NOT_FOUND");
	});
});

describe("admin reconcile errors", () => {
	it.each<[string, (order: PaidOrder) => unknown]>([
		["an ordinary adapter network exception", () => new TypeError("fetch failed")],
		[
			"a wrapped transport error",
			(order) =>
				withObservedOrder("fake", new TypeError("transport"), order.gateway.snapshot(order.id)),
		],
	])("answers 502 RECONCILE_FAILED for %s", async (_name, failure) => {
		const order = await paidOrder();
		order.gateway.fetchFailure = failure(order) as Error;
		const reply = await order.admin("reconcile");
		expect([reply.status, reply.body.code]).toEqual([502, "RECONCILE_FAILED"]);
	});
});

describe("persisted and served data", () => {
	const RETURN_PATH = "/gcc-payments/return/";

	function persisted(t: Instance): string {
		return JSON.stringify(
			Object.fromEntries(Object.entries(t.db).filter(([model]) => model.startsWith("gccPayment"))),
		);
	}

	async function publicResponses(t: Instance, orderId: string) {
		const user = await t.refresh(orderId);
		const list = await t.http("GET", "/gcc-payments/orders", { headers: t.user });
		const admin = await t.http("GET", `/gcc-payments/admin/orders/${orderId}?refresh=true`, {
			headers: t.adminHeaders,
		});
		const adminList = await t.http("GET", "/gcc-payments/admin/orders", {
			headers: t.adminHeaders,
		});
		const events = await t.http("GET", "/gcc-payments/admin/webhook-events", {
			headers: t.adminHeaders,
		});
		return JSON.stringify([user.body, list.body, admin.body, adminList.body, events.body]);
	}

	it("hands out the hosted page of a payable checkout without storing it", async () => {
		const t = await makeInstance();
		const result = await t.startCheckout({ orderReferenceId: "sd-payable" });
		expect(result.body.checkoutUrl).toMatch(/^https:/);
		expect(persisted(t)).not.toContain(String(result.body.checkoutUrl));
		expect(t.orderRow("sd-payable")).not.toHaveProperty("checkoutUrl");
		const replay = await t.startCheckout({ orderReferenceId: "sd-payable" });
		expect(replay.body.checkoutUrl).toBe(result.body.checkoutUrl);
		expect(persisted(t)).not.toContain(String(result.body.checkoutUrl));
	});

	it("fake provider: no return token, return path or hosted URL in any row", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "sd-fake" });
		const token = t.returnUrl().split("/").at(-1) ?? "";
		await t.webhook({ type: "paid", orderId: providerOrderId });
		const dump = persisted(t);
		expect(token.length).toBeGreaterThan(10);
		expect(dump).not.toContain(token);
		expect(dump).not.toContain(RETURN_PATH);
		expect(dump).not.toContain("pay.example.com");
		const row = t.orderRow("sd-fake");
		expect(row).not.toHaveProperty("rawData");
		expect(String(row.providerSummary ?? "")).not.toContain("http");
		const served = await publicResponses(t, providerOrderId);
		expect(served).not.toContain("pay.example.com");
		expect(served).not.toContain(token);
		expect(served).not.toMatch(/"(rawData|raw|checkoutUrl|returnTokenHash|attemptHistory)"/);
	});

	it("Moyasar: no return URL, card token or 3DS URL in any persisted row or response", async () => {
		const { api, t, id, admin } = await moyasarOrder({ reconcile: false });
		api.patch((invoice) => {
			for (const payment of invoice.payments as Array<Record<string, Record<string, unknown>>>) {
				if (!payment.source) continue;
				payment.source.token = "tok_moyasar_CARD_SECRET";
				payment.source.transaction_url = "https://acs.moyasar.test/3ds/ACS_SECRET";
			}
		});
		const successUrl = String(api.render(id).success_url);
		await t.http("GET", successUrl);
		await t.http("POST", "/gcc-payments/webhooks/moyasar", api.webhook("payment-paid"));
		const refund = await admin("refund", { totalAmount: sar(300), merchantRefundId: "r-1" });
		expect(refund.status, JSON.stringify(refund.body)).toBe(200);
		const dump = persisted(t);
		for (const secret of [
			new URL(successUrl).pathname,
			RETURN_PATH,
			"tok_moyasar_CARD_SECRET",
			"ACS_SECRET",
			"whsec_fixture_moyasar_0001",
			"checkout.moyasar.com",
		])
			expect(dump, secret).not.toContain(secret);
		const served = await publicResponses(t, id);
		for (const secret of [
			"checkout.moyasar.com",
			"tok_moyasar_CARD_SECRET",
			"ACS_SECRET",
			RETURN_PATH,
		])
			expect(served, secret).not.toContain(secret);
	});

	it("Tap: no return URL, card token, hosted page or 3DS data in any persisted row or response", async () => {
		const { api, t, id, admin } = await tapOrder({ ref: "gccpay-fx-1", show: null });
		const sent = api.requests.find((r) => r.path === "/v2/charges")?.body as {
			redirect: { url: string };
		};
		api.show("charge-captured-sar");
		await t.http("POST", "/gcc-payments/webhooks/tap", api.webhook("charge-captured-sar"));
		await t.http("GET", sent.redirect.url);
		const refund = await admin("refund", { totalAmount: sar(200), merchantRefundId: "r-1" });
		expect(refund.status, JSON.stringify(refund.body)).toBe(200);
		const dump = persisted(t);
		for (const secret of [
			new URL(sent.redirect.url).pathname,
			RETURN_PATH,
			"tok_TS57A53261939f44G2DD114337",
			"threeds_server_transaction_id",
			"e0aad26d-b78d-47e7-a726-4f6134e37870",
			"51234500",
			"checkout.tap.company",
			"REDACTED_HOSTED_PAGE_TOKEN",
		])
			expect(dump, secret).not.toContain(secret);
		const served = await publicResponses(t, id);
		for (const secret of ["checkout.tap.company", "tok_TS57A53261939f44G2DD114337", RETURN_PATH])
			expect(served, secret).not.toContain(secret);
	});
});
