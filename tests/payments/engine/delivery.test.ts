import { afterEach, describe, expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import {
	claimWebhookEvent,
	type StoredWebhookEvent,
} from "../../../src/payments/plugins/webhook-events";
import {
	deferred,
	type Instance,
	ledgerOf,
	makeInstance,
	paidCheckout,
	settledCheckout,
} from "../_harness";
import { tapOrder } from "../_tap-api";

afterEach(() => {
	vi.useRealTimers();
});

function owed(t: Instance, orderReferenceId: string) {
	const raw = t.orderRow(orderReferenceId).callbacks;
	return raw
		? (JSON.parse(String(raw)) as { owed: Array<{ id: string }>; failures?: number })
		: null;
}

function makeDue(
	t: Instance,
	orderReferenceId: string,
	column: "nextReconcileAt" | "callbacksDueAt",
) {
	t.orderRow(orderReferenceId)[column] = new Date(Date.now() - 1000);
}

function dueAt(t: Instance, orderReferenceId: string): number {
	return new Date(t.orderRow(orderReferenceId).nextReconcileAt as Date).getTime();
}

/** Moves the checkout's first request `days` back and makes the order due for a read. */
function ageCheckout(t: Instance, orderReferenceId: string, days: number) {
	const row = t.orderRow(orderReferenceId);
	row.checkoutAttempt = JSON.stringify({
		...JSON.parse(String(row.checkoutAttempt)),
		startedAt: Date.now() - days * 86_400_000,
	});
	makeDue(t, orderReferenceId, "nextReconcileAt");
}

function sendRaw(t: Instance, body: Record<string, unknown>) {
	return t.http("POST", "/gcc-payments/webhooks/fake", {
		raw: JSON.stringify(body),
		headers: { "x-fake-signature": "valid" },
	});
}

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
		const send = () => sendRaw(t, { id: "evt_same", type: "paid", orderId: providerOrderId });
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
		const send = () => sendRaw(t, { id: "evt_retry", type: "paid", orderId: providerOrderId });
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
		const send = () => sendRaw(t, { id: "evt_throttled", type: "paid", orderId: providerOrderId });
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

	it("never adopts an unrelated checkout that does not carry the attempt's key", async () => {
		const t = await makeInstance();
		t.gateway.onCreated = async (order) => {
			delete t.gateway.onCreated;
			// Another checkout with the same reference, made outside this attempt and paid first.
			const other = await t.fake.createCheckout(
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

	it("records the provider's approved status", async () => {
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

describe("webhook processing", () => {
	it("retries a failed delivery from its stored payload, not the retry's body", async () => {
		const t = await makeInstance();
		const a = await paidCheckout(t, { orderReferenceId: "stored-a" });
		const b = await paidCheckout(t, { orderReferenceId: "stored-b" });
		const send = (orderId: string) => sendRaw(t, { id: "evt_stored", type: "paid", orderId });
		t.gateway.fetchFailure = new Error("provider down");
		expect((await send(a.providerOrderId)).status).toBe(500);
		t.gateway.fetchFailure = null;
		expect((await send(b.providerOrderId)).status).toBe(200);
		expect(t.orderRow("stored-a").status).toBe("fully_captured");
		expect(t.orderRow("stored-b").status).toBe("new");
	});

	it("acknowledges an unrelated event without running onPayload", async () => {
		let payloads = 0;
		const t = await makeInstance({ webhooks: { onPayload: () => void payloads++ } });
		await settledCheckout(t, { orderReferenceId: "related" });
		const res = await t.webhook({ type: "paid", orderId: "ord_not_ours" });
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ received: true, ignored: true });
		expect(payloads).toBe(0);
		const unknown = await t.webhook({ type: "account.updated" });
		expect(unknown.body).toMatchObject({ received: true, ignored: true });
		expect(payloads).toBe(0);
		expect(t.rows("gccPaymentWebhookEvent").map((row) => row.status)).toEqual([
			"ignored",
			"ignored",
		]);
	});

	it("a delivery retry does not start a second onPayload while the first is healthy", async () => {
		const entered = deferred();
		const finish = deferred();
		let calls = 0;
		const t = await makeInstance({
			webhooks: {
				onPayload: async () => {
					if (++calls === 1) {
						entered.resolve();
						await finish.promise;
					}
				},
			},
		});
		const { body } = await t.startCheckout({ orderReferenceId: "payload-lease" });
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		const event = { id: "same-delivery", type: "updated", orderId: body.providerOrderId };
		const first = t.webhook(event);
		await entered.promise;
		try {
			await vi.advanceTimersByTimeAsync(6 * 60_000);
			const second = await t.webhook(event);
			expect(second.status).toBe(503);
			expect(second.body.code).toBe("WEBHOOK_PROCESSING");
			expect(calls).toBe(1);
		} finally {
			finish.resolve();
			await first;
		}
		expect(t.rows("gccPaymentWebhookEvent")[0]).toMatchObject({ status: "processed" });
	});

	it("a saved copy of the inbox row cannot replace a lease the current hook has renewed", async () => {
		const entered = deferred();
		const finish = deferred();
		const t = await makeInstance({
			webhooks: {
				onPayload: async () => {
					entered.resolve();
					await finish.promise;
				},
			},
		});
		const { body } = await t.startCheckout({ orderReferenceId: "renewed-inbox" });
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		const running = t.webhook({
			id: "renewed-delivery",
			type: "updated",
			orderId: body.providerOrderId,
		});
		await entered.promise;
		try {
			const initial = { ...t.rows("gccPaymentWebhookEvent")[0] } as unknown as StoredWebhookEvent;
			await vi.advanceTimersByTimeAsync(6 * 60_000);
			expect(
				new Date(String(t.rows("gccPaymentWebhookEvent")[0]?.processingUntil)).getTime(),
			).toBeGreaterThan(Date.now());
			expect(await claimWebhookEvent(await t.context(), initial)).toBeNull();
		} finally {
			finish.resolve();
			await running;
		}
	});

	it("skips onPayload when another worker took the delivery over during reconciliation", async () => {
		let payloads = 0;
		const t = await makeInstance({ webhooks: { onPayload: () => void payloads++ } });
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "lease" });
		const read = t.fake.fetchOrder.bind(t.fake);
		vi.spyOn(t.fake, "fetchOrder").mockImplementation(async (...args) => {
			// The lease lapsed while the provider was slow, and a healthy worker took it over.
			const inbox = t.rows("gccPaymentWebhookEvent")[0];
			if (!inbox) throw new Error("no inbox row");
			inbox.processingToken = "taken-over";
			return read(...args);
		});
		const res = await t.webhook({ type: "paid", orderId: providerOrderId });
		expect(res.status).toBe(503);
		expect(res.body.code).toBe("WEBHOOK_PROCESSING");
		expect(payloads).toBe(0);
		// The money was still written, and the other worker's claim was left alone.
		expect(t.orderRow("lease").status).toBe("fully_captured");
		expect(t.rows("gccPaymentWebhookEvent")[0]).toMatchObject({
			status: "processing",
			processingToken: "taken-over",
		});
	});

	it("routes by the provider's resolveWebhookTarget, and ignores a delivery it disowns", async () => {
		let payloads = 0;
		const t = await makeInstance({ webhooks: { onPayload: () => void payloads++ } });
		let target: string | null = null;
		const calls: Array<Record<string, unknown>> = [];
		t.fake.resolveWebhookTarget = async (payload) => {
			calls.push(payload);
			return target ? { providerOrderId: target } : null;
		};
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "resolved" });
		// The payload names our order, but the provider says the delivery belongs to no checkout.
		const disowned = await t.webhook({ type: "paid", orderId: providerOrderId });
		expect(disowned.body).toMatchObject({ ignored: true });
		expect(t.orderRow("resolved").status).toBe("new");
		expect(payloads).toBe(0);
		// The payload's pointer is forged; the resolved target wins.
		target = providerOrderId;
		const routed = await t.webhook({ type: "paid", orderId: "ord_forged" });
		expect(routed.body.ignored).toBeUndefined();
		expect(t.orderRow("resolved").status).toBe("fully_captured");
		expect(payloads).toBe(1);
		expect(calls).toHaveLength(2);
	});

	it("leaves both real inbox index columns empty on a failed authoritative lookup", async () => {
		const t = await makeInstance();
		const { body } = await t.startCheckout({ orderReferenceId: "hint" });
		t.fake.resolveWebhookTarget = async () => {
			throw new Error("read failed");
		};
		const res = await t.webhook({
			type: "updated",
			orderId: body.providerOrderId,
			orderReferenceId: "hint",
		});
		expect(res.status).toBe(500);
		const [row] = t.rows("gccPaymentWebhookEvent");
		expect(row?.status).toBe("failed");
		expect(row?.providerOrderId ?? null).toBeNull();
		expect(row?.providerOrderReferenceId ?? null).toBeNull();
	});

	it.each([false, true])("projects the replayed payload, legacy row = %s", async (legacy) => {
		const payloads: Record<string, unknown>[] = [];
		const { api, t } = await tapOrder({
			reconcile: false,
			instance: {
				webhooks: {
					onPayload: ({ payload }) => {
						payloads.push(payload);
						if (payloads.length === 1) throw new Error("retry");
					},
				},
			},
		});
		const incoming = api.webhook("charge-captured-sar");
		expect((await t.http("POST", "/gcc-payments/webhooks/tap", incoming)).status).toBe(500);
		const row = t.rows("gccPaymentWebhookEvent")[0];
		if (!row) throw new Error("no inbox row");
		if (legacy)
			row.payload = JSON.stringify({
				...JSON.parse(String(row.payload)),
				metadata: { fixture: "sample" },
			});
		const retry = await t.http("POST", "/gcc-payments/webhooks/tap", incoming);
		expect(retry.status).toBe(200);
		expect(payloads).toHaveLength(2);
		expect(payloads[1]).toEqual(payloads[0]);
	});
});

describe("routing reads on Tap webhooks", () => {
	it("retains the successful refund read while routing a signed Tap webhook", async () => {
		const { api, t } = await tapOrder();
		api.refundOnProvider(2);
		api.patch((charge) => {
			delete charge.refunds;
		});
		vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({
			refunds: [],
			has_more: false,
		});
		const read = api.provider.client.retrieveRefund.bind(api.provider.client);
		vi.spyOn(api.provider.client, "retrieveRefund")
			.mockImplementationOnce(read)
			.mockImplementation(async (...args) => ({ ...(await read(...args)), status: "PENDING" }));
		const res = await t.http("POST", "/gcc-payments/webhooks/tap", api.webhook("refund-sar"));
		expect(res.status).toBe(200);
		const row = t.orderRow();
		expect([row.refundedAmountMinor, row.pendingRefundAmountMinor]).toEqual([200, 0]);
	});

	it.each([
		"KWD",
		"SAR",
	] as const)("applies a webhook routing read only in the order's currency (%s)", async (currency) => {
		const { api, t, id } = await tapOrder();
		api.refundOnProvider(2);
		// The refund the webhook names exists; the adapter's routing read is in `currency`.
		vi.spyOn(api.provider, "resolveWebhookTarget").mockResolvedValue({
			providerOrderId: id,
			refund: {
				kind: "refunded",
				id: "re_routing_read",
				amountMinor: 200,
				currency,
				state: "succeeded",
			},
		});
		const res = await t.http("POST", "/gcc-payments/webhooks/tap", api.webhook("refund-sar"));
		expect(res.status).toBe(200);
		const booked = Object.keys(t.ledger().entries).some((key) => key.includes("re_routing_read"));
		expect(booked).toBe(currency === "SAR");
		expect(t.orderRow().refundedAmountMinor).toBe(currency === "SAR" ? 400 : 200);
	});

	it("keeps a routed Tap refund when the following charge GET is unavailable", async () => {
		const { api, t } = await tapOrder();
		api.refundOnProvider(2);
		vi.spyOn(api.provider.client, "retrieveCharge").mockRejectedValueOnce(
			new TypeError("unavailable"),
		);
		const result = await t.http("POST", "/gcc-payments/webhooks/tap", api.webhook("refund-sar"));
		expect(result.body.code).toBe("WEBHOOK_HANDLER_FAILED");
		expect(t.orderRow().refundedAmountMinor).toBe(200);
	});
});

describe("callback delivery", () => {
	it("redelivers a callback that threw from the scheduled pass, without reading the provider", async () => {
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
		await settledCheckout(t, { orderReferenceId: "cb-sweep" });
		expect(seen).toHaveLength(1);
		expect(t.orderRow("cb-sweep").callbacksDueAt).toBeInstanceOf(Date);
		// Nothing about the paid order needs a provider read.
		expect(t.orderRow("cb-sweep").nextReconcileAt ?? null).toBeNull();
		fail = false;
		const reads = t.gateway.callsOf("fetchOrder").length;
		const swept = await t.sweep();
		expect(swept.callbacks).toEqual({ orders: 1, delivered: 1, failed: 0 });
		expect(swept.checked).toBe(0);
		expect(t.gateway.callsOf("fetchOrder")).toHaveLength(reads);
		expect(seen).toEqual(["fake:captured:pay_ord_1", "fake:captured:pay_ord_1"]);
		expect(owed(t, "cb-sweep")).toBeNull();
		expect(t.orderRow("cb-sweep").callbacksDueAt ?? null).toBeNull();
	});

	it("backs off a callback that keeps failing, and keeps it owed", async () => {
		const t = await makeInstance({
			webhooks: {
				onCaptured: () => {
					throw new Error("merchant down");
				},
			},
		});
		await settledCheckout(t, { orderReferenceId: "cb-backoff" });
		// The first retry is due at once.
		expect((await t.sweep()).callbacks).toEqual({ orders: 1, delivered: 0, failed: 1 });
		const due = t.orderRow("cb-backoff").callbacksDueAt as Date;
		expect(due.getTime()).toBeGreaterThan(Date.now() + 20_000);
		expect(owed(t, "cb-backoff")).toMatchObject({ failures: 2 });
		expect((await t.sweep()).callbacks.orders).toBe(0);
		makeDue(t, "cb-backoff", "callbacksDueAt");
		expect((await t.sweep()).callbacks).toEqual({ orders: 1, delivered: 0, failed: 1 });
		expect(owed(t, "cb-backoff")?.owed).toHaveLength(2);
	});

	it("delivers owed callbacks on the payer's return without a provider read", async () => {
		let fail = true;
		const t = await makeInstance({
			webhooks: {
				onCaptured: () => {
					if (fail) throw new Error("merchant down");
				},
			},
		});
		await settledCheckout(t, { orderReferenceId: "cb-return" });
		fail = false;
		const reads = t.gateway.callsOf("fetchOrder").length;
		await t.http("GET", t.returnUrl());
		expect(t.gateway.callsOf("fetchOrder")).toHaveLength(reads);
		expect(owed(t, "cb-return")).toBeNull();
	});

	it("does not deliver a callback twice while another worker holds the lease", async () => {
		const seen: string[] = [];
		let reentered: Awaited<ReturnType<Instance["sweep"]>> | undefined;
		let t: Instance | undefined;
		t = await makeInstance({
			webhooks: {
				onCaptured: async ({ callbackId }) => {
					seen.push(callbackId);
					// A concurrent pass runs while this handler holds the lease.
					if (t && !reentered) reentered = await t.sweep();
				},
			},
		});
		await settledCheckout(t, { orderReferenceId: "cb-lease" });
		expect(seen).toHaveLength(1);
		expect(reentered?.callbacks).toMatchObject({ delivered: 0, failed: 0 });
		expect(owed(t, "cb-lease")).toBeNull();
	});

	it("hands a redelivered callback its original provider order ID", async () => {
		const deliveries: Array<{ orderId: string; callbackId: string }> = [];
		let fail = true;
		const t = await makeInstance({
			webhooks: {
				onExpired: ({ orderId, callbackId }) => {
					deliveries.push({ orderId, callbackId });
					if (fail) throw new Error("merchant down");
				},
			},
		});
		const first = await t.startCheckout({ orderReferenceId: "cb-orig" });
		const firstId = String(first.body.providerOrderId);
		t.gateway.setStatus(firstId, "expired");
		await t.webhook({ type: "updated", orderId: firstId });
		await t.startCheckout({ orderReferenceId: "cb-orig" });
		fail = false;
		await t.sweep();
		expect(deliveries.length).toBeGreaterThanOrEqual(2);
		expect(new Set(deliveries.map((d) => d.orderId))).toEqual(new Set([firstId]));
		expect(new Set(deliveries.map((d) => d.callbackId)).size).toBe(1);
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
		expect(owed(t, "lc-cb")?.owed.map((callback) => callback.id)).toEqual([
			"fake:captured:pay_ord_1",
			expect.stringMatching(/^fake:lc-cb:v\d+:status$/),
		]);
		fail = false;
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(seen).toEqual(["fake:captured:pay_ord_1", "fake:captured:pay_ord_1"]);
		expect(t.orderRow("lc-cb").callbacks ?? null).toBeNull();
	});
});

describe("callback failure and leases", () => {
	it("a callback rejected without a reason ends the delivery pass", async () => {
		let attempts = 0;
		const t = await makeInstance({
			webhooks: {
				onCaptured: async () => {
					// A rejection with no reason: `undefined` must still count as a failure.
					if (++attempts === 1) return Promise.reject();
				},
			},
		});
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "bare-reject" });
		await t.webhook({ type: "paid", orderId: providerOrderId });
		expect(attempts).toBe(1);
		expect(owed(t, "bare-reject")?.owed[0]).toMatchObject({ type: "captured" });
		expect(t.orderRow("bare-reject").callbacksDueAt).toBeInstanceOf(Date);
	});

	it("an incoming webhook honours the callback backoff", async () => {
		let tries = 0;
		const t = await makeInstance({
			webhooks: {
				onCaptured: () => {
					tries++;
					throw new Error("unavailable");
				},
			},
		});
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "backoff" });
		await t.webhook({ type: "paid", orderId: providerOrderId });
		await t.sweep();
		const due = (t.orderRow("backoff").callbacksDueAt as Date).getTime();
		expect(due).toBeGreaterThan(Date.now());
		const before = tries;
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(tries).toBe(before);
	});

	it("renews the lease so a slow, healthy callback runs once", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		const entered = deferred();
		const finish = deferred();
		const received: string[] = [];
		const t = await makeInstance({
			webhooks: {
				onCaptured: async ({ callbackId }) => {
					received.push(callbackId);
					if (received.length === 1) {
						entered.resolve();
						await finish.promise;
					}
				},
			},
		});
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "slow" });
		const webhook = t.webhook({ type: "paid", orderId: providerOrderId });
		await entered.promise;
		// Past the 60-second lease: only the running handler's renewals keep it held.
		await vi.advanceTimersByTimeAsync(90_000);
		const lease = JSON.parse(String(t.orderRow("slow").callbacks)).lease as { until: number };
		expect(lease.until).toBeGreaterThan(Date.now());
		makeDue(t, "slow", "callbacksDueAt");
		await t.sweep();
		finish.resolve();
		await webhook;
		expect(received).toHaveLength(1);
	});

	it("drains another due order while a healthy worker owns the oldest callback", async () => {
		const entered = deferred();
		const gate = deferred();
		let second = 0;
		const t = await makeInstance({
			webhooks: {
				onCaptured: async ({ orderReferenceId }) => {
					if (orderReferenceId === "oldest") {
						entered.resolve();
						await gate.promise;
					} else if (++second === 1) throw new Error("retry me");
				},
			},
		});
		const a = await paidCheckout(t, { orderReferenceId: "oldest" });
		const active = t.webhook({ type: "paid", orderId: a.providerOrderId });
		await entered.promise;
		try {
			const b = await paidCheckout(t, { orderReferenceId: "second" });
			await t.webhook({ type: "paid", orderId: b.providerOrderId });
			expect(second).toBe(1);
			makeDue(t, "second", "callbacksDueAt");
			await t.sweep({ limit: 1 });
			expect(second).toBe(2);
		} finally {
			gate.resolve();
			await active;
		}
	});
});

describe("sweeper scheduling", () => {
	it("keeps the due column in step with the order's work", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "sched" });
		expect(t.orderRow("sched").nextReconcileAt).toBeInstanceOf(Date);
		t.gateway.pay(String(res.body.providerOrderId));
		await t.http("GET", t.returnUrl());
		expect(t.orderRow("sched").nextReconcileAt ?? null).toBeNull();
		expect(t.orderRow("sched").reconcileAttempts ?? 0).toBe(0);
	});

	it("waits until work has been due for staleAfterMinutes", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "fresh" });
		expect((await t.sweep({ staleAfterMinutes: 15 })).checked).toBe(0);
		expect((await t.sweep({ staleAfterMinutes: 0 })).checked).toBe(1);
	});

	it("backs off an order that keeps failing, so a limit of one cannot starve the next", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "a" });
		await t.startCheckout({ orderReferenceId: "b" });
		t.gateway.fetchFailure = new Error("offline");
		const first = await t.sweep({ limit: 1 });
		const second = await t.sweep({ limit: 1 });
		expect(first.failed.map((f) => f.orderReferenceId)).toEqual(["a"]);
		expect(second.failed.map((f) => f.orderReferenceId)).toEqual(["b"]);
		expect(t.orderRow("a").reconcileAttempts).toBe(1);
		expect(dueAt(t, "a") - Date.now()).toBeGreaterThan(4 * 60_000);
		expect((await t.sweep({ limit: 1 })).checked).toBe(0);
	});

	it("increases the backoff after each unchanged read and resets it after a change", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "backoff" });
		await t.sweep();
		makeDue(t, "backoff", "nextReconcileAt");
		await t.sweep();
		expect(t.orderRow("backoff").reconcileAttempts).toBe(2);
		expect(dueAt(t, "backoff") - Date.now()).toBeGreaterThan(9 * 60_000);
		t.gateway.failAttempt(String(res.body.providerOrderId));
		makeDue(t, "backoff", "nextReconcileAt");
		const changed = await t.sweep();
		expect(changed.changed).toBe(1);
		expect(t.orderRow("backoff").reconcileAttempts).toBe(0);
	});

	it("filters due orders before the limit, so finished orders never fill a batch", async () => {
		const t = await makeInstance();
		for (let i = 0; i < 3; i++) await settledCheckout(t, { orderReferenceId: `done-${i}` });
		await t.startCheckout({ orderReferenceId: "open" });
		const swept = await t.sweep({ limit: 1 });
		expect(swept.checked).toBe(1);
		expect(t.gateway.callsOf("fetchOrder").at(-1)?.args[0]).toBe(
			t.orderRow("open").providerOrderId,
		);
	});

	it("reads a long-dead open checkout once a week, so a late payment is still found", async () => {
		const t = await makeInstance();
		const { body } = await t.startCheckout({ orderReferenceId: "ancient" });
		ageCheckout(t, "ancient", 31);
		expect((await t.sweep()).checked).toBe(1);
		const wake = dueAt(t, "ancient");
		expect(wake - Date.now()).toBeGreaterThan(6 * 86_400_000);
		t.gateway.pay(String(body.providerOrderId));
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(wake + 60_000 + 15 * 60_000);
		// The week is the delay between reads, not a reason to skip the next one.
		expect((await t.sweep()).checked).toBe(1);
		expect(t.orderRow("ancient").capturedAmountMinor).toBe(10000);
	});

	it("keeps a newly unresolved cancel on the normal schedule after checkout parking", async () => {
		const t = await makeInstance();
		const { body } = await t.startCheckout({ orderReferenceId: "park" });
		ageCheckout(t, "park", 35);
		expect((await t.sweep()).checked).toBe(1);
		const parked = dueAt(t, "park");
		expect(parked).toBeGreaterThan(Date.now() + 6 * 86_400_000);
		t.fake.cancelCheckout = async () => {
			throw new Error("response unavailable");
		};
		await t.admin(String(body.providerOrderId), "cancel");
		expect(t.commands("park")[0]?.state).toBe("pending");
		expect(dueAt(t, "park")).toBeLessThan(parked);
	});

	it("decides parking against the latest row: a command that appears during the read keeps it due", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "park-race" });
		ageCheckout(t, "park-race", 35);
		// While the sweeper reads the provider, an admin reserves a cancel on the same order.
		t.gateway.snapshotOverrides.push((state) => {
			t.orderRow("park-race").moneyCommands = JSON.stringify([
				{
					key: JSON.stringify(["cancel", state.providerOrderId]),
					hash: "h",
					id: "cmd-race",
					state: "pending",
					operation: "cancel",
					reference: state.providerOrderId,
					providerOrderId: state.providerOrderId,
					requestKey: "k",
					reservedAt: Date.now(),
					leaseUntil: Date.now(),
				},
			]);
			return state;
		});
		await t.sweep();
		expect(dueAt(t, "park-race")).toBeLessThan(Date.now() + 86_400_000);
	});
});
