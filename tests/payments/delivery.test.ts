import { afterEach, describe, expect, it, vi } from "vitest";
import {
	deferred,
	FakeGateway,
	fakeProvider,
	type HttpResult,
	type Instance,
	makeInstance,
	paidCheckout,
	settledCheckout,
} from "./_harness";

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

describe("callback delivery (finding 7)", () => {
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
});

describe("sweeper scheduling (finding 9)", () => {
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
		const next = (t.orderRow("a").nextReconcileAt as Date).getTime() - Date.now();
		expect(next).toBeGreaterThan(4 * 60_000);
		expect((await t.sweep({ limit: 1 })).checked).toBe(0);
	});

	it("increases the backoff after each unchanged read and resets it after a change", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "backoff" });
		await t.sweep();
		makeDue(t, "backoff", "nextReconcileAt");
		await t.sweep();
		expect(t.orderRow("backoff").reconcileAttempts).toBe(2);
		const later = (t.orderRow("backoff").nextReconcileAt as Date).getTime() - Date.now();
		expect(later).toBeGreaterThan(9 * 60_000);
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

	it("I8: reads a long-dead open checkout once a week, so a late payment is still found", async () => {
		const t = await makeInstance();
		const { body } = await t.startCheckout({ orderReferenceId: "ancient" });
		const row = t.orderRow("ancient");
		const longAgo = Date.now() - 31 * 86_400_000;
		row.checkoutAttempt = JSON.stringify({
			...JSON.parse(String(row.checkoutAttempt)),
			startedAt: longAgo,
		});
		makeDue(t, "ancient", "nextReconcileAt");
		expect((await t.sweep()).checked).toBe(1);
		const wake = (t.orderRow("ancient").nextReconcileAt as Date).getTime();
		expect(wake - Date.now()).toBeGreaterThan(6 * 86_400_000);
		t.gateway.pay(String(body.providerOrderId));
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(wake + 60_000 + 15 * 60_000);
			// The week is the delay between reads, not a reason to skip the next one.
			expect((await t.sweep()).checked).toBe(1);
			expect(t.orderRow("ancient").capturedAmountMinor).toBe(10000);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("webhook processing (finding 13)", () => {
	it("retries a failed delivery from its stored payload, not the retry's body", async () => {
		const t = await makeInstance();
		const a = await paidCheckout(t, { orderReferenceId: "stored-a" });
		const b = await paidCheckout(t, { orderReferenceId: "stored-b" });
		const send = (orderId: string) =>
			t.http("POST", "/gcc-payments/webhooks/fake", {
				raw: JSON.stringify({ id: "evt_stored", type: "paid", orderId }),
				headers: { "x-fake-signature": "valid" },
			});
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

	it("answers WEBHOOK_PROCESSING while another worker holds the delivery", async () => {
		let inner: HttpResult | undefined;
		let t: Instance | undefined;
		const raw = () => JSON.stringify({ id: "evt_busy", type: "paid", orderId: "ord_1" });
		t = await makeInstance({
			webhooks: {
				onPayload: async () => {
					if (!t || inner) return;
					inner = await t.http("POST", "/gcc-payments/webhooks/fake", {
						raw: raw(),
						headers: { "x-fake-signature": "valid" },
					});
				},
			},
		});
		await paidCheckout(t, { orderReferenceId: "busy" });
		const outer = await t.http("POST", "/gcc-payments/webhooks/fake", {
			raw: raw(),
			headers: { "x-fake-signature": "valid" },
		});
		expect(outer.status).toBe(200);
		expect(inner?.status).toBe(503);
		expect(inner?.body.code).toBe("WEBHOOK_PROCESSING");
		expect(t.orderRow("busy").status).toBe("fully_captured");
	});

	it("routes by the provider's resolveWebhookTarget, and ignores a delivery it disowns", async () => {
		const gateway = new FakeGateway();
		const provider = fakeProvider("fake", gateway);
		let target: string | null = null;
		const calls: Array<Record<string, unknown>> = [];
		provider.resolveWebhookTarget = async (payload) => {
			calls.push(payload);
			return target ? { providerOrderId: target } : null;
		};
		let payloads = 0;
		const t = await makeInstance({
			gateway,
			providers: { fake: provider },
			webhooks: { onPayload: () => void payloads++ },
		});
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
});

describe("callback failure and leases (round 2)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("A13: a callback rejected without a reason ends the delivery pass", async () => {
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

	it("A16: an incoming webhook honours the callback backoff", async () => {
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

	it("A14: renews the lease so a slow, healthy callback runs once", async () => {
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
});
