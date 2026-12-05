import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IN_FLIGHT_GRACE_MS } from "../../src/payments/plugins/money-command";
import { type OrderRecord, reduceFacts, refundableMinor } from "../../src/payments/plugins/order";
import { snapshotFacts } from "../../src/payments/plugins/reconcile";
import type { WebhookPayloadContext } from "../../src/payments/plugins/webhooks";
import { moyasar } from "../../src/payments/providers/moyasar";
import { ledgerJson, ledgerOf, makeInstance } from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { webhookFixture } from "./providers/moyasar/helpers";

const FIXTURES = fileURLToPath(new URL("../fixtures/moyasar/api", import.meta.url));

function body(name: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")).body;
}

/** A Moyasar adapter whose API answers come from the recorded fixtures. */
function adapterServing(routes: () => Record<string, string>) {
	const fetchImpl: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		const key = `${request.method} ${new URL(request.url).pathname}`;
		const fixture = Object.entries(routes()).find(([route]) => key.startsWith(route))?.[1];
		if (!fixture) return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
		return new Response(JSON.stringify(body(fixture)), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
	return moyasar({
		secretKey: "sk_test_abcdefghijklmnopqrstuvwxyz0123456789ABCDEF",
		webhookSecret: "whsec_fixture_moyasar_0001",
		baseUrl: "https://api.moyasar.test",
		fetch: fetchImpl,
	});
}

const logger = { warn: () => undefined };

function orderFor(
	invoice: Record<string, unknown>,
	overrides: Partial<OrderRecord> = {},
): OrderRecord {
	return {
		id: "o1",
		provider: "moyasar",
		orderReferenceId: "ref",
		providerOrderId: String(invoice.id),
		status: "new",
		amountMinor: Number(invoice.amount),
		currency: String(invoice.currency),
		capturedAmountMinor: 0,
		refundedAmountMinor: 0,
		pendingRefundAmountMinor: 0,
		voidedAmountMinor: 0,
		canceledAmountMinor: 0,
		version: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	};
}

const CASES: Array<[fixture: string, status: string, refundable: number]> = [
	["invoice-created", "new", 0],
	["invoice-after-failed-attempt", "new", 0],
	["invoice-paid", "fully_captured", 1000],
	["invoice-paid-after-retry", "fully_captured", 2500],
	["invoice-race", "fully_captured", 1200],
	["invoice-refunded-partial", "partially_refunded", 700],
	["invoice-refunded-full", "fully_refunded", 0],
	["invoice-failed-then-refunded", "partially_refunded", 2000],
	["invoice-voided", "voided", 0],
	["invoice-expired", "expired", 0],
	["invoice-canceled", "canceled", 0],
	["invoice-authorized", "authorised", 0],
	["invoice-captured", "partially_captured", 600],
	["invoice-on-hold", "new", 0],
];

describe("Moyasar snapshots through the engine", () => {
	it.each(CASES)("%s reduces to %s and is idempotent", async (fixture, status, refundable) => {
		const invoice = body(fixture);
		const provider = adapterServing(() => ({ "GET /v1/invoices/": fixture }));
		const remote = await provider.fetchOrder(String(invoice.id), {
			logger: { ...logger, info: () => undefined, error: () => undefined },
		});
		const order = orderFor(invoice);
		const first = reduceFacts(order, provider, snapshotFacts(order, remote), {
			owes: () => true,
			logger,
		});
		const applied = { ...order, ...first.patch, version: 1 } as OrderRecord;
		expect(applied.status).toBe(status);
		expect(refundableMinor(applied)).toBe(refundable);
		expect(
			reduceFacts(applied, provider, snapshotFacts(applied, remote), { owes: () => true, logger })
				.patch,
		).toBeNull();
	});

	it("records a void of a paid invoice the engine already knew as captured", async () => {
		const voided = body("invoice-voided");
		const provider = adapterServing(() => ({ "GET /v1/invoices/": "invoice-voided" }));
		const remote = await provider.fetchOrder(String(voided.id), {
			logger: { ...logger, info: () => undefined, error: () => undefined },
		});
		const paymentId = remote.providerPaymentId ?? "";
		const paid = orderFor(voided, {
			status: "fully_captured",
			capturedAmountMinor: 1500,
			appliedOperations: ledgerJson("moyasar", [
				{ kind: "captured", id: paymentId, amountMinor: 1500, announced: 1500 },
			]),
		});
		const { patch } = reduceFacts(paid, provider, snapshotFacts(paid, remote), {
			owes: () => true,
			logger,
		});
		expect(patch).toMatchObject({ status: "voided", voidedAmountMinor: 1500 });
		expect(patch).not.toHaveProperty("capturedAmountMinor");
	});

	it("runs checkout, order refresh and admin reconcile end to end", async () => {
		let invoice = "invoice-created";
		const provider = adapterServing(() => ({
			"POST /v1/invoices": "invoice-created",
			"GET /v1/invoices/": invoice,
		}));
		const t = await makeInstance({
			providers: { moyasar: provider },
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "10.00", currency: "SAR" },
					description: "Fixture order",
				}),
			},
		});
		const res = await t.http("POST", "/gcc-payments/checkout", {
			body: { provider: "moyasar", orderReferenceId: "ord_fixture_1" },
			headers: t.user,
		});
		expect(res.status, JSON.stringify(res.body)).toBe(200);

		invoice = "invoice-paid";
		const refreshed = await t.http(
			"GET",
			`/gcc-payments/orders/${String(res.body.providerOrderId)}?refresh=true`,
			{
				headers: t.user,
			},
		);
		expect(refreshed.body).toMatchObject({ status: "fully_captured", capturedAmountMinor: 1000 });

		invoice = "invoice-refunded-partial";
		const reconciled = await t.http(
			"POST",
			`/gcc-payments/admin/orders/${String(res.body.providerOrderId)}/reconcile`,
			{ headers: t.adminHeaders },
		);
		expect(reconciled.status).toBe(200);
		expect(t.orderRow("ord_fixture_1")).toMatchObject({
			status: "partially_refunded",
			refundedAmountMinor: 300,
		});
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------------------------
// The real adapter against a stateful API built from the recordings (Neon review, item E).

const MOYASAR_IDS = {
	expired: "20f04bce-0000-4000-8000-000000000000",
	failedThenRefunded: "7be28b6b-4875-49ce-816e-2f2449030d6a",
} as const;

async function moyasarEngine(
	amountMinor = 1000,
	options: { firstId?: string; onPayload?: (ctx: WebhookPayloadContext) => void } = {},
) {
	const api = moyasarApi(options.firstId === undefined ? {} : { firstId: options.firstId });
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		...(options.onPayload ? { webhooks: { onPayload: options.onPayload } } : {}),
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: (amountMinor / 100).toFixed(2), currency: "SAR" },
				description: "Fixture order",
			}),
		},
	});
	const start = (orderReferenceId = "ord_engine") =>
		t.http("POST", "/gcc-payments/checkout", {
			body: { provider: "moyasar", orderReferenceId },
			headers: t.user,
		});
	const deliver = (delivery: { raw: string; headers: Record<string, string> }) =>
		t.http("POST", "/gcc-payments/webhooks/moyasar", delivery);
	const admin = (route: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/${route}`, {
			body,
			headers: t.adminHeaders,
		});
	const refund = (amount: string, merchantRefundId: string) =>
		admin("refund", { totalAmount: { amount, currency: "SAR" }, merchantRefundId });
	const returnUrl = () => String(api.render(api.lastId()).success_url);
	const cancelUrl = () => String(api.render(api.lastId()).back_url);
	return { api, t, start, deliver, admin, refund, returnUrl, cancelUrl };
}

describe("Moyasar webhooks through the engine", () => {
	it("answers the verification handshake and persists no verification code", async () => {
		const { t, deliver } = await moyasarEngine();
		const recorded = webhookFixture("webhook-verification");
		const res = await deliver({ raw: recorded.rawBody, headers: recorded.headers });
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ received: true, handshake: true });
		expect(JSON.stringify(t.db)).not.toContain("482913");
	});

	it("records payment_paid from a fresh read of the invoice, once", async () => {
		const { api, t, start, deliver } = await moyasarEngine();
		expect((await start()).status).toBe(200);
		api.show("invoice-paid");
		const delivery = api.webhook("payment-paid");
		expect((await deliver(delivery)).status).toBe(200);
		expect((await deliver(delivery)).body).toMatchObject({ duplicate: true });
		expect(t.orderRow("ord_engine")).toMatchObject({
			status: "fully_captured",
			capturedAmountMinor: 1000,
		});
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("keeps an invoice payable after payment_failed", async () => {
		const { api, t, start, deliver } = await moyasarEngine(2500);
		await start();
		api.show("invoice-after-failed-attempt");
		expect((await deliver(api.webhook("payment-failed"))).status).toBe(200);
		expect(t.orderRow("ord_engine").status).toBe("new");
		expect(t.callbacksOf("onDeclined")).toHaveLength(0);
	});

	it("records payment_refunded", async () => {
		const { api, t, start, deliver } = await moyasarEngine();
		await start();
		api.show("invoice-paid");
		await deliver(api.webhook("payment-paid"));
		api.show("invoice-refunded-partial");
		expect((await deliver(api.webhook("payment-refunded"))).status).toBe(200);
		expect(t.orderRow("ord_engine")).toMatchObject({
			status: "partially_refunded",
			refundedAmountMinor: 300,
		});
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("labels each inbox row by its most significant event and the provider's event name", async () => {
		const deliveryIds: string[] = [];
		const { api, t, start, deliver } = await moyasarEngine(1000, {
			onPayload: ({ deliveryId }) => void deliveryIds.push(deliveryId),
		});
		await start();
		api.show("invoice-paid");
		const paid = api.webhook("payment-paid");
		await deliver(paid);
		api.show("invoice-refunded-partial");
		const refunded = api.webhook("payment-refunded");
		await deliver(refunded);
		// payment_refunded maps to captured + refunded; the row is about the refund.
		expect(t.rows("gccPaymentWebhookEvent").map((row) => [row.eventKind, row.eventType])).toEqual([
			["captured", "payment_paid"],
			["refunded", "payment_refunded"],
		]);
		expect(deliveryIds).toEqual([JSON.parse(paid.raw).id, JSON.parse(refunded.raw).id]);
	});

	// Review round 13, important 1: the recorded invoice is `voided`, so it went through `paid`: the
	// snapshot now lists the purchase's capture beside its reversal (it was the void alone before).
	it("records payment_voided of an unrecorded purchase as its capture and full reversal", async () => {
		const { api, t, start, deliver } = await moyasarEngine(1500);
		await start();
		api.show("invoice-voided");
		expect((await deliver(api.webhook("payment-voided"))).status).toBe(200);
		expect(t.orderRow("ord_engine")).toMatchObject({
			status: "voided",
			capturedAmountMinor: 1500,
			voidedAmountMinor: 1500,
		});
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
		expect(t.callbacksOf("onVoided")).toHaveLength(1);
	});

	it("records payment_voided of a recorded capture as a full reversal", async () => {
		const { api, t, start, deliver } = await moyasarEngine();
		await start();
		api.show("invoice-paid");
		await deliver(api.webhook("payment-paid"));
		api.patch((invoice) => {
			invoice.status = "voided";
			for (const payment of invoice.payments as Array<Record<string, unknown>>) {
				payment.status = "voided";
				payment.voided_at = "2026-12-02T20:00:00.000Z";
			}
		});
		await deliver(api.webhook("payment-voided"));
		expect(t.orderRow("ord_engine")).toMatchObject({
			status: "voided",
			capturedAmountMinor: 1000,
			voidedAmountMinor: 1000,
		});
		const [voided] = t.callbacksOf("onVoided");
		expect(voided?.ctx.event).toMatchObject({ amountMinor: 1000 });
	});

	it("records invoice_expired and invoice_canceled", async () => {
		const expired = await moyasarEngine(700, { firstId: MOYASAR_IDS.expired });
		await expired.start();
		expired.api.show("invoice-expired");
		expect((await expired.deliver(expired.api.webhook("invoice-expired"))).status).toBe(200);
		expect(expired.t.orderRow("ord_engine").status).toBe("expired");
		expect(expired.t.callbacksOf("onExpired")).toHaveLength(1);

		const canceled = await moyasarEngine(800);
		await canceled.start();
		canceled.api.show("invoice-canceled");
		expect((await canceled.deliver(canceled.api.webhook("invoice-canceled"))).status).toBe(200);
		expect(canceled.t.orderRow("ord_engine").status).toBe("canceled");
		expect(canceled.t.callbacksOf("onCanceled")).toHaveLength(1);
	});

	it("acknowledges account noise for invoices it never created", async () => {
		let payloads = 0;
		const api = moyasarApi();
		const t = await makeInstance({
			providers: { moyasar: api.provider },
			webhooks: { onPayload: () => void payloads++ },
		});
		const recorded = webhookFixture("payment-paid");
		const res = await t.http("POST", "/gcc-payments/webhooks/moyasar", {
			raw: recorded.rawBody,
			headers: recorded.headers,
		});
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ ignored: true });
		expect(payloads).toBe(0);
	});

	it("refuses a wrong secret and a live delivery for a test key", async () => {
		const { api, start, deliver } = await moyasarEngine();
		await start();
		const wrong = api.webhook("payment-paid", api.lastId(), (event) => {
			event.secret_token = "whsec_wrong";
		});
		wrong.headers["x-event-secret"] = "whsec_wrong";
		expect((await deliver(wrong)).status).toBe(401);
		const live = api.webhook("payment-paid", api.lastId(), (event) => {
			event.live = true;
		});
		expect((await deliver(live)).status).toBe(401);
	});
});

describe("Moyasar returns, refunds, voids and recovery through the engine", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("routes the payer's return to success, pending and cancel", async () => {
		const paid = await moyasarEngine();
		await paid.start();
		const pendingReturn = await paid.t.http("GET", paid.returnUrl());
		expect(new URL(String(pendingReturn.location)).pathname).toBe("/payment/pending");
		paid.api.show("invoice-paid");
		const success = await paid.t.http("GET", paid.returnUrl());
		expect(new URL(String(success.location)).pathname).toBe("/payment/success");

		const canceled = await moyasarEngine();
		await canceled.start();
		const back = await canceled.t.http("GET", canceled.cancelUrl());
		expect(new URL(String(back.location)).pathname).toBe("/payment/cancel");
	});

	it("allows one partial refund, then answers REFUND_LIMIT_REACHED without a provider call", async () => {
		const { api, t, start, refund } = await moyasarEngine();
		await start();
		api.show("invoice-paid");
		await t.http("GET", String(api.render(api.lastId()).success_url));
		const first = await refund("3.00", "r-1");
		expect(first.status, JSON.stringify(first.body)).toBe(200);
		expect(first.body).toMatchObject({ amountMinor: 300, state: "succeeded" });
		const refundCalls = () => api.requests.filter((r) => r.path.endsWith("/refund")).length;
		expect(refundCalls()).toBe(1);
		const second = await refund("2.00", "r-2");
		expect(second.body.code).toBe("REFUND_LIMIT_REACHED");
		expect(refundCalls()).toBe(1);
		expect(t.orderRow("ord_engine")).toMatchObject({ refundedAmountMinor: 300 });
	});

	/** A paid order whose refund request timed out, with the recovery read failing too. */
	async function timedOutRefund() {
		const engine = await moyasarEngine();
		const { api, t, start, refund } = engine;
		await start();
		api.show("invoice-paid");
		await t.http("GET", String(api.render(api.lastId()).success_url));
		api.onRefund = () => {
			throw new TypeError("fetch failed");
		};
		const originalRead = api.provider.client.getPayment.bind(api.provider.client);
		api.provider.client.getPayment = async () => {
			throw new TypeError("fetch failed");
		};
		const restore = () => {
			api.provider.client.getPayment = originalRead;
			api.onRefund = null;
		};
		// The adapter answers `unknown`: that establishes nothing, so the command stays pending.
		const unknown = await refund("5.00", "r-1");
		expect(unknown.status, JSON.stringify(unknown.body)).toBe(409);
		expect(unknown.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(commands(t)).toEqual([expect.objectContaining({ state: "pending", amountMinor: 500 })]);
		const refundCalls = () => api.requests.filter((r) => r.path.endsWith("/refund")).length;
		return { ...engine, restore, refundCalls };
	}

	const commands = (t: { orderRow(reference: string): Record<string, unknown> }) =>
		JSON.parse(String(t.orderRow("ord_engine").moneyCommands ?? "[]")) as unknown[];

	it("keeps a timed-out refund pending, then re-sends it once: Moyasar takes one refund per payment", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { t, refund, restore, refundCalls } = await timedOutRefund();
		restore();
		// Right after the timeout the request may still land: a retry neither re-sends nor settles.
		expect((await refund("5.00", "r-1")).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(refundCalls()).toBe(1);
		// Absence is never a failure: time passing alone neither releases it nor fires onRefundFailed.
		vi.setSystemTime(Date.now() + IN_FLIGHT_GRACE_MS + 1_000);
		expect(commands(t)).toEqual([expect.objectContaining({ state: "pending" })]);
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
		// Another refund waits until this one is resolved.
		expect((await refund("1.00", "r-2")).body.code).toBe("MONEY_COMMAND_CONFLICT");
		// The lookup finds nothing, and a duplicate is impossible, so the identical request is sent.
		const retry = await refund("5.00", "r-1");
		expect(retry.status, JSON.stringify(retry.body)).toBe(200);
		expect(retry.body).toMatchObject({ state: "succeeded", amountMinor: 500 });
		expect(refundCalls()).toBe(2);
		expect(t.orderRow("ord_engine")).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 500,
			status: "partially_refunded",
		});
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
	});

	it("settles a timed-out refund that landed from the sweeper, without a second request", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { api, t, refund, restore, refundCalls } = await timedOutRefund();
		restore();
		api.refundOnProvider(500);
		vi.setSystemTime(Date.now() + IN_FLIGHT_GRACE_MS + 1_000);
		t.orderRow("ord_engine").nextReconcileAt = new Date(Date.now() - 1000);
		const swept = await t.sweep();
		expect(swept.commands).toMatchObject({ settled: 1, unresolved: 0 });
		expect(refundCalls()).toBe(1);
		expect(t.orderRow("ord_engine")).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 500,
			status: "partially_refunded",
		});
		// The retry replays the settled result.
		const replay = await refund("5.00", "r-1");
		expect(replay.body).toMatchObject({ state: "succeeded", amountMinor: 500 });
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("settles a refund Moyasar reports failed with amount 0 (the payment was voided) as not applied", async () => {
		const { api, t, start, refund } = await moyasarEngine();
		await start();
		api.show("invoice-paid");
		await t.http("GET", String(api.render(api.lastId()).success_url));
		// The refund request times out after someone voided the payment on the dashboard: the
		// adapter's recovery read finds it voided with nothing refunded and answers `failed`, 0.
		api.onRefund = (paymentId) => {
			api.patch((invoice) => {
				invoice.status = "voided";
				for (const payment of invoice.payments as Array<Record<string, unknown>>)
					if (payment.id === paymentId) payment.status = "voided";
			});
			throw new TypeError("fetch failed");
		};
		const res = await refund("5.00", "r-1");
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body).toMatchObject({ state: "failed", amountMinor: 500 });
		// The failed attempt has its own native ID: `<paymentId>:refund` names a success only.
		const attemptId = String(res.body.refundId);
		expect(attemptId).toMatch(/:refund-attempt:.+/);
		expect(
			Object.keys(ledgerOf(t.orderRow("ord_engine"))).filter((key) => key.includes(":refund")),
		).toEqual([`moyasar:refunded:${attemptId}`]);
		// The command is settled, not left pending for a re-send, and holds nothing.
		expect(commands(t)).toEqual([
			expect.objectContaining({
				state: "completed",
				result: expect.objectContaining({ state: "failed" }),
			}),
		]);
		expect(t.orderRow("ord_engine")).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 0,
		});
		// No refund record existed, so no money and no callback: nothing was ever reserved for it.
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
		expect(t.callbacksOf("onRefunded")).toHaveLength(0);
		const refundCalls = () => api.requests.filter((r) => r.path.endsWith("/refund")).length;
		expect(refundCalls()).toBe(1);
		// A retry replays the failure without calling Moyasar again.
		api.onRefund = null;
		const replay = await refund("5.00", "r-1");
		expect(replay.body).toEqual(res.body);
		expect(refundCalls()).toBe(1);
		// The sweeper has no command to recover.
		t.orderRow("ord_engine").nextReconcileAt = new Date(Date.now() - 1000);
		expect((await t.sweep()).commands).toEqual({ settled: 0, unresolved: 0 });
	});

	it("refuses refunds of SADAD payments before calling Moyasar", async () => {
		const { api, t, start, refund } = await moyasarEngine();
		await start();
		api.show("invoice-paid");
		api.patch((invoice) => {
			for (const payment of invoice.payments as Array<Record<string, unknown>>)
				payment.source = { type: "sadadbill", message: "Paid" };
		});
		await t.http("GET", String(api.render(api.lastId()).success_url));
		const res = await refund("10.00", "r-1");
		expect(res.body.code).toBe("REFUND_NOT_SUPPORTED_FOR_METHOD");
		expect(api.requests.some((r) => r.path.endsWith("/refund"))).toBe(false);
	});

	it("voids a paid payment with its amount, and cancels an unpaid invoice", async () => {
		const paid = await moyasarEngine();
		await paid.start();
		paid.api.show("invoice-paid");
		await paid.t.http("GET", paid.returnUrl());
		const voided = await paid.admin("void");
		expect(voided.status, JSON.stringify(voided.body)).toBe(200);
		expect(paid.t.orderRow("ord_engine")).toMatchObject({
			status: "voided",
			voidedAmountMinor: 1000,
		});
		expect(paid.t.callbacksOf("onVoided").map((c) => c.ctx.event)).toEqual([
			expect.objectContaining({ amountMinor: 1000 }),
		]);

		const unpaid = await moyasarEngine();
		await unpaid.start();
		const canceled = await unpaid.admin("cancel");
		expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
		expect(unpaid.t.orderRow("ord_engine").status).toBe("canceled");
		expect(unpaid.t.callbacksOf("onCanceled")).toHaveLength(1);
	});

	it("recovers a lost create by its request key, then answers its expiry as closed", async () => {
		const { api, t, start, deliver } = await moyasarEngine(700, { firstId: MOYASAR_IDS.expired });
		const creates = () =>
			api.requests.filter((r) => r.method === "POST" && r.path === "/v1/invoices");
		api.createFailure = "lost";
		const lost = await start();
		expect(lost.status).toBeGreaterThanOrEqual(500);
		const id = api.lastId();
		t.lapseClaim("ord_engine");
		const recovered = await start();
		expect(recovered.status, JSON.stringify(recovered.body)).toBe(200);
		expect(recovered.body).toMatchObject({ outcome: "payable", providerOrderId: id });
		expect(api.requests.some((r) => r.method === "GET" && r.path === "/v1/invoices")).toBe(true);
		expect(creates()).toHaveLength(1);
		expect(api.invoices.get(id)?.metadata.gcc_request_key).toMatch(/^gccp-/);
		api.show("invoice-expired");
		await deliver(api.webhook("invoice-expired"));
		const closed = await start();
		expect(closed.body).toMatchObject({
			outcome: "closed",
			status: "expired",
			providerOrderId: id,
		});
		expect(creates()).toHaveLength(1);
	});
});
