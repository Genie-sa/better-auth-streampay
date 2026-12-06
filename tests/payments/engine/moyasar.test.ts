import { afterEach, describe, expect, it, vi } from "vitest";
import { IN_FLIGHT_GRACE_MS } from "../../../src/payments/plugins/journals";
import {
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../../src/payments/plugins/order";
import { snapshotFacts } from "../../../src/payments/plugins/reconcile";
import { adapterInstance, type Instance, ledgerOf, sar } from "../_harness";
import { moyasarApi, moyasarOrder } from "../_moyasar-api";
import { apiBody, moyasarAdapter, webhookFixture } from "../providers/moyasar/helpers";

const logger = { warn: () => undefined };
const ctx = { logger: { ...logger, info: () => undefined, error: () => undefined } };
const EXPIRED_ID = "20f04bce-0000-4000-8000-000000000000";

function orderFor(invoice: Record<string, unknown>): OrderRecord {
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
	};
}

function deliver(t: Instance, delivery: { raw: string; headers: Record<string, string> }) {
	return t.http("POST", "/gcc-payments/webhooks/moyasar", delivery);
}

type MoyasarOrder = Awaited<ReturnType<typeof moyasarOrder>>;

function refund(order: MoyasarOrder, amount: string, merchantRefundId: string) {
	return order.admin("refund", { totalAmount: sar(amount), merchantRefundId });
}

function refundCalls(order: MoyasarOrder) {
	return order.api.requests.filter((r) => r.path.endsWith("/refund")).length;
}

describe("Moyasar snapshots through the engine", () => {
	it.each<[fixture: string, status: string, refundable: number]>([
		["invoice-paid", "fully_captured", 1000],
		["invoice-refunded-partial", "partially_refunded", 700],
	])("%s reduces to %s and is idempotent", async (fixture, status, refundable) => {
		const invoice = apiBody(fixture);
		const { provider } = moyasarAdapter([
			{ method: "GET", path: `/v1/invoices/${String(invoice.id)}`, body: invoice },
		]);
		const remote = await provider.fetchOrder(String(invoice.id), ctx);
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
});

describe("Moyasar webhooks through the engine", () => {
	it("answers the verification handshake and persists no verification code", async () => {
		const { t } = await moyasarOrder({ show: null });
		const recorded = webhookFixture("webhook-verification");
		const res = await deliver(t, { raw: recorded.rawBody, headers: recorded.headers });
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ received: true, handshake: true });
		expect(JSON.stringify(t.db)).not.toContain("482913");
	});

	it("records payment_paid from a fresh read of the invoice, once", async () => {
		const { api, t } = await moyasarOrder({ show: null });
		api.show("invoice-paid");
		const delivery = api.webhook("payment-paid");
		expect((await deliver(t, delivery)).status).toBe(200);
		expect((await deliver(t, delivery)).body).toMatchObject({ duplicate: true });
		expect(t.orderRow()).toMatchObject({ status: "fully_captured", capturedAmountMinor: 1000 });
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("keeps an invoice payable after payment_failed", async () => {
		const { api, t } = await moyasarOrder({ amountMinor: 2500, show: null });
		api.show("invoice-after-failed-attempt");
		expect((await deliver(t, api.webhook("payment-failed"))).status).toBe(200);
		expect(t.orderRow().status).toBe("new");
		expect(t.callbacksOf("onDeclined")).toHaveLength(0);
	});

	it("records payment_refunded, labelling each inbox row by its most significant event and the provider's event name", async () => {
		const deliveryIds: string[] = [];
		const { api, t } = await moyasarOrder({
			show: null,
			instance: { webhooks: { onPayload: ({ deliveryId }) => void deliveryIds.push(deliveryId) } },
		});
		api.show("invoice-paid");
		const paid = api.webhook("payment-paid");
		await deliver(t, paid);
		api.show("invoice-refunded-partial");
		const refunded = api.webhook("payment-refunded");
		expect((await deliver(t, refunded)).status).toBe(200);
		expect(t.orderRow()).toMatchObject({ status: "partially_refunded", refundedAmountMinor: 300 });
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		// payment_refunded maps to captured + refunded; the row is about the refund.
		expect(t.rows("gccPaymentWebhookEvent").map((row) => [row.eventKind, row.eventType])).toEqual([
			["captured", "payment_paid"],
			["refunded", "payment_refunded"],
		]);
		expect(deliveryIds).toEqual([JSON.parse(paid.raw).id, JSON.parse(refunded.raw).id]);
	});

	it("records payment_voided of an unrecorded purchase as its capture and full reversal", async () => {
		const { api, t } = await moyasarOrder({ amountMinor: 1500, show: null });
		api.show("invoice-voided");
		expect((await deliver(t, api.webhook("payment-voided"))).status).toBe(200);
		expect(t.orderRow()).toMatchObject({
			status: "voided",
			capturedAmountMinor: 1500,
			voidedAmountMinor: 1500,
		});
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
		expect(t.callbacksOf("onVoided")).toHaveLength(1);
	});

	it("acknowledges account noise for invoices it never created", async () => {
		let payloads = 0;
		const t = await adapterInstance(moyasarApi().provider, {
			instance: { webhooks: { onPayload: () => void payloads++ } },
		});
		const recorded = webhookFixture("payment-paid");
		const res = await deliver(t, { raw: recorded.rawBody, headers: recorded.headers });
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ ignored: true });
		expect(payloads).toBe(0);
	});

	it("refuses a wrong secret and a live delivery for a test key", async () => {
		const { api, t, id } = await moyasarOrder({ show: null });
		const wrong = api.webhook("payment-paid", id, (event) => {
			event.secret_token = "whsec_wrong";
		});
		wrong.headers["x-event-secret"] = "whsec_wrong";
		expect((await deliver(t, wrong)).status).toBe(401);
		const live = api.webhook("payment-paid", id, (event) => {
			event.live = true;
		});
		expect((await deliver(t, live)).status).toBe(401);
	});
});

describe("Moyasar returns, refunds, voids and recovery through the engine", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("routes the payer's return to success, pending and cancel", async () => {
		const paid = await moyasarOrder({ show: null });
		const returnUrl = () => String(paid.api.render(paid.id).success_url);
		const pendingReturn = await paid.t.http("GET", returnUrl());
		expect(new URL(String(pendingReturn.location)).pathname).toBe("/payment/pending");
		paid.api.show("invoice-paid");
		const success = await paid.t.http("GET", returnUrl());
		expect(new URL(String(success.location)).pathname).toBe("/payment/success");

		const canceled = await moyasarOrder({ show: null });
		const back = await canceled.t.http("GET", String(canceled.api.render(canceled.id).back_url));
		expect(new URL(String(back.location)).pathname).toBe("/payment/cancel");
	});

	it("allows one partial refund, then answers REFUND_LIMIT_REACHED without a provider call", async () => {
		const order = await moyasarOrder();
		const first = await refund(order, "3.00", "r-1");
		expect(first.status, JSON.stringify(first.body)).toBe(200);
		expect(first.body).toMatchObject({ amountMinor: 300, state: "succeeded" });
		const second = await refund(order, "2.00", "r-2");
		expect(second.body.code).toBe("REFUND_LIMIT_REACHED");
		expect(refundCalls(order)).toBe(1);
		expect(order.t.orderRow()).toMatchObject({ refundedAmountMinor: 300 });
	});

	/** A paid order whose refund request timed out, with the recovery read failing too. */
	async function timedOutRefund() {
		const order = await moyasarOrder();
		const { api, t } = order;
		api.onRefund = () => {
			throw new TypeError("fetch failed");
		};
		const read = vi
			.spyOn(api.provider.client, "getPayment")
			.mockRejectedValue(new TypeError("fetch failed"));
		const restore = () => {
			read.mockRestore();
			api.onRefund = null;
		};
		// The adapter answers `unknown`: that establishes nothing, so the command stays pending.
		const unknown = await refund(order, "5.00", "r-1");
		expect(unknown.status, JSON.stringify(unknown.body)).toBe(409);
		expect(unknown.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(t.commands()).toEqual([expect.objectContaining({ state: "pending", amountMinor: 500 })]);
		return { ...order, restore };
	}

	it("keeps a timed-out refund pending, then re-sends it once: Moyasar takes one refund per payment", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const order = await timedOutRefund();
		const { t, restore } = order;
		restore();
		// Right after the timeout the request may still land: a retry neither re-sends nor settles.
		expect((await refund(order, "5.00", "r-1")).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(refundCalls(order)).toBe(1);
		// Absence is never a failure: time passing alone neither releases it nor fires onRefundFailed.
		vi.setSystemTime(Date.now() + IN_FLIGHT_GRACE_MS + 1_000);
		expect(t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
		expect((await refund(order, "1.00", "r-2")).body.code).toBe("MONEY_COMMAND_CONFLICT");
		// The lookup finds nothing and Moyasar cannot hold a duplicate, so the same request is sent.
		const retry = await refund(order, "5.00", "r-1");
		expect(retry.status, JSON.stringify(retry.body)).toBe(200);
		expect(retry.body).toMatchObject({ state: "succeeded", amountMinor: 500 });
		expect(refundCalls(order)).toBe(2);
		expect(t.orderRow()).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 500,
			status: "partially_refunded",
		});
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
	});

	it("settles a refund Moyasar reports failed with amount 0 (the payment was voided) as not applied", async () => {
		const order = await moyasarOrder();
		const { api, t } = order;
		// The request times out after a dashboard void: the recovery read finds the payment voided
		// with nothing refunded, so the adapter answers `failed`, 0.
		api.onRefund = (paymentId) => {
			api.patch((invoice) => {
				invoice.status = "voided";
				for (const payment of invoice.payments as Array<Record<string, unknown>>)
					if (payment.id === paymentId) payment.status = "voided";
			});
			throw new TypeError("fetch failed");
		};
		const res = await refund(order, "5.00", "r-1");
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body).toMatchObject({ state: "failed", amountMinor: 500 });
		// `<paymentId>:refund` names a success only, so the failed attempt has its own ID.
		const attemptId = String(res.body.refundId);
		expect(attemptId).toMatch(/:refund-attempt:.+/);
		expect(Object.keys(ledgerOf(t.orderRow())).filter((key) => key.includes(":refund"))).toEqual([
			`moyasar:refunded:${attemptId}`,
		]);
		expect(t.commands()).toEqual([
			expect.objectContaining({
				state: "completed",
				result: expect.objectContaining({ state: "failed" }),
			}),
		]);
		expect(t.orderRow()).toMatchObject({ pendingRefundAmountMinor: 0, refundedAmountMinor: 0 });
		// Nothing was reserved for it, so no money and no callback.
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
		expect(t.callbacksOf("onRefunded")).toHaveLength(0);
		expect(refundCalls(order)).toBe(1);
		api.onRefund = null;
		const replay = await refund(order, "5.00", "r-1");
		expect(replay.body).toEqual(res.body);
		expect(refundCalls(order)).toBe(1);
		t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
		expect((await t.sweep()).commands).toEqual({ settled: 0, unresolved: 0 });
	});

	it("refuses refunds of SADAD payments before calling Moyasar", async () => {
		const order = await moyasarOrder({ show: null });
		const { api } = order;
		api.show("invoice-paid");
		api.patch((invoice) => {
			for (const payment of invoice.payments as Array<Record<string, unknown>>)
				payment.source = { type: "sadadbill", message: "Paid" };
		});
		expect((await order.admin("reconcile")).status).toBe(200);
		const res = await refund(order, "10.00", "r-1");
		expect(res.body.code).toBe("REFUND_NOT_SUPPORTED_FOR_METHOD");
		expect(refundCalls(order)).toBe(0);
	});

	it("voids a paid payment with its amount, and cancels an unpaid invoice", async () => {
		const paid = await moyasarOrder();
		const voided = await paid.admin("void");
		expect(voided.status, JSON.stringify(voided.body)).toBe(200);
		expect(paid.t.orderRow()).toMatchObject({ status: "voided", voidedAmountMinor: 1000 });
		expect(paid.t.callbacksOf("onVoided").map((c) => c.ctx.event)).toEqual([
			expect.objectContaining({ amountMinor: 1000 }),
		]);

		const unpaid = await moyasarOrder({ show: null });
		const canceled = await unpaid.admin("cancel");
		expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
		expect(unpaid.t.orderRow().status).toBe("canceled");
		expect(unpaid.t.callbacksOf("onCanceled")).toHaveLength(1);
	});

	it("recovers a lost create by its request key, then answers its expiry as closed", async () => {
		const api = moyasarApi({ firstId: EXPIRED_ID });
		const t = await adapterInstance(api.provider, { amountMinor: 700 });
		const start = () => t.startCheckout({ provider: "moyasar", orderReferenceId: "review" });
		const creates = () =>
			api.requests.filter((r) => r.method === "POST" && r.path === "/v1/invoices");
		api.createFailure = "lost";
		const lost = await start();
		expect(lost.status).toBeGreaterThanOrEqual(500);
		const id = api.lastId();
		t.lapseClaim("review");
		const recovered = await start();
		expect(recovered.status, JSON.stringify(recovered.body)).toBe(200);
		expect(recovered.body).toMatchObject({ outcome: "payable", providerOrderId: id });
		expect(api.requests.some((r) => r.method === "GET" && r.path === "/v1/invoices")).toBe(true);
		expect(creates()).toHaveLength(1);
		expect(api.invoices.get(id)?.metadata.gcc_request_key).toMatch(/^gccp-/);
		api.show("invoice-expired");
		await deliver(t, api.webhook("invoice-expired"));
		const closed = await start();
		expect(closed.body).toMatchObject({
			outcome: "closed",
			status: "expired",
			providerOrderId: id,
		});
		expect(creates()).toHaveLength(1);
	});
});
