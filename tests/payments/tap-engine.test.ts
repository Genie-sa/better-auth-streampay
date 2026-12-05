import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebhookPayloadContext } from "../../src/payments/plugins/webhooks";
import { makeInstance } from "./_harness";
import { tapApi } from "./_tap-api";
import { fixture } from "./providers/tap/helpers";

/** The SAR family of recordings: chg_TS03A4120261937Bm420212603, 10.50 SAR. */
async function tapEngine(
	options: {
		create?: string;
		amount?: string;
		currency?: "SAR" | "KWD";
		now?: () => Date;
		onPayload?: (ctx: WebhookPayloadContext) => void;
		createPatch?: (charge: Record<string, unknown>) => void;
	} = {},
) {
	const api = tapApi({
		...(options.create ? { create: options.create } : {}),
		...(options.now ? { now: options.now } : {}),
		...(options.createPatch ? { createPatch: options.createPatch } : {}),
	});
	const t = await makeInstance({
		providers: { tap: api.provider },
		...(options.onPayload ? { webhooks: { onPayload: options.onPayload } } : {}),
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: options.amount ?? "10.50", currency: options.currency ?? "SAR" },
				description: "Fixture order",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	const start = (orderReferenceId = "gccpay-fx-1") =>
		t.http("POST", "/gcc-payments/checkout", {
			body: { provider: "tap", orderReferenceId },
			headers: t.user,
		});
	const refresh = () =>
		t.http("GET", `/gcc-payments/orders/${api.lastId()}?refresh=true`, { headers: t.user });
	const deliver = (delivery: { raw: string; headers: Record<string, string> }) =>
		t.http("POST", "/gcc-payments/webhooks/tap", delivery);
	const refund = (amount: string, merchantRefundId: string) =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/refund`, {
			body: { totalAmount: { amount, currency: "SAR" }, merchantRefundId },
			headers: t.adminHeaders,
		});
	const commands = () =>
		JSON.parse(String(t.orderRow().moneyCommands ?? "[]")) as Array<Record<string, unknown>>;
	return { api, t, start, refresh, deliver, refund, commands };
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

	it("settles a refund named by a signed delivery that the charge does not list yet", async () => {
		const { api, t, start, refresh, deliver } = await tapEngine();
		await start();
		api.show("charge-captured-sar");
		await refresh();
		api.refundOnProvider(2, { merchant: "gccpay-fx-1-rf-a", idempotent: "gccpay-fx-1-rf-a-idem" });
		const delivery = api.webhook("refund-sar");
		for (let i = 0; i < 2; i++) expect((await deliver(delivery)).status).toBe(200);
		expect(t.orderRow()).toMatchObject({ capturedAmountMinor: 1050, refundedAmountMinor: 200 });
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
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

	it("reserves a pending refund and settles it once", async () => {
		const { api, t, start, refresh, refund } = await tapEngine();
		await start();
		api.show("charge-captured-sar");
		await refresh();
		api.onRefund = (body) => {
			const pending = api.refundOnProvider(
				Number(body.amount),
				body.reference as Record<string, unknown>,
			);
			pending.status = "PENDING";
			return api.json(pending);
		};
		const res = await refund("2.00", "local-command");
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(t.orderRow()).toMatchObject({ pendingRefundAmountMinor: 200, refundedAmountMinor: 0 });
		for (const refundRow of api.refunds.values()) refundRow.status = "REFUNDED";
		await refresh();
		await refresh();
		expect(t.orderRow()).toMatchObject({ pendingRefundAmountMinor: 0, refundedAmountMinor: 200 });
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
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

	it("never takes an unrelated same-amount refund as the outcome of a lost command", async () => {
		const { api, t, start, refresh, refund, commands } = await tapEngine();
		await start();
		api.show("charge-captured-sar");
		await refresh();
		api.onRefund = () => {
			throw new TypeError("fetch failed");
		};
		const lost = await refund("2.00", "local-command");
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		const foreign = api.refundOnProvider(2, { merchant: "dashboard" });
		await refresh();
		expect(commands()[0]).toMatchObject({ state: "pending" });
		// Past the in-flight grace and inside Tap's idempotency window, the identical request is
		// replayed; it creates ours.
		api.onRefund = null;
		t.ageCommands();
		const retry = await refund("2.00", "local-command");
		expect(retry.status, JSON.stringify(retry.body)).toBe(200);
		expect(retry.body.refundId).not.toBe(foreign.id);
		expect(t.orderRow()).toMatchObject({ refundedAmountMinor: 400 });
	});

	it("keeps an uncertain refund reserved when Tap answers 1202 and the recovery read fails", async () => {
		const { api, start, refresh, refund, commands } = await tapEngine();
		await start();
		api.show("charge-captured-sar");
		await refresh();
		api.onRefund = () =>
			api.json({ errors: [{ code: "1202", description: "Duplicate Request" }] }, 400);
		api.readFailure = new TypeError("fetch failed");
		const res = await refund("2.00", "local-command");
		expect(res.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(commands()[0]).toMatchObject({ state: "pending" });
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

	it("delivers onDeclined once when Tap declines at create", async () => {
		const { api, t, start, refresh } = await tapEngine({
			create: "charge-declined-at-create-knet",
			amount: "1.000",
			currency: "KWD",
		});
		const res = await start("gccpay-src-src_kw.knet");
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body).toMatchObject({ outcome: "closed", status: "declined" });
		expect(api.charges.size).toBe(1);
		await refresh();
		expect(t.callbacksOf("onDeclined")).toHaveLength(1);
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

	it("A10: answers paid for a charge Tap captured at creation", async () => {
		const { t, start } = await tapEngine({ create: "charge-captured-sar" });
		const res = await start("gccpay-captured-at-create");
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body).toMatchObject({ outcome: "paid", status: "fully_captured" });
		expect(res.body.checkoutUrl).toBeUndefined();
		expect(t.orderRow().capturedAmountMinor).toBe(1050);
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("A10: stores no return token when Tap captures the charge at creation", async () => {
		const { api, t, start } = await tapEngine({ create: "charge-captured-sar" });
		await start("gccpay-captured-at-create");
		const sent = api.requests.find((r) => r.path === "/v2/charges")?.body as {
			redirect: { url: string };
		};
		const persisted = JSON.stringify(t.db.gccPaymentOrder);
		expect(persisted).not.toContain("/gcc-payments/return/");
		expect(persisted).not.toContain(new URL(sent.redirect.url).pathname);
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
		const api = tapApi({
			firstId: cancelled.id,
			createPatch: (charge) => {
				charge.amount = 1;
				(charge.transaction as Record<string, unknown>).amount = 1;
			},
		});
		const t = await makeInstance({
			providers: { tap: api.provider },
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "1.00", currency: "SAR" },
					description: "Fixture order",
					customer: { email: "buyer@test.com", name: "Sara Ahmed" },
				}),
			},
		});
		const start = () =>
			t.http("POST", "/gcc-payments/checkout", {
				body: { provider: "tap", orderReferenceId: cancelled.reference.order },
				headers: t.user,
			});
		expect((await start()).status).toBe(200);
		// Tap cancels attempt one; the engine learns it from a read, before any webhook.
		api.show("charge-cancelled", cancelled.id);
		await t.http("GET", `/gcc-payments/orders/${cancelled.id}?refresh=true`, { headers: t.user });
		expect(t.orderRow().status).toBe("canceled");
		// The cancellation webhook arrives while the retry is answered; nothing is created.
		const recorded = api.webhook("charge-cancelled");
		const [second, delivered] = await Promise.all([
			start(),
			t.http("POST", "/gcc-payments/webhooks/tap", recorded),
		]);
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
	const HOUR = 3_600_000;

	it("answers pending, never payable, for a new charge already past its expiry, and stores no URL", async () => {
		const { api, t, start } = await tapEngine({ now: () => new Date(Date.now() + 24 * HOUR) });
		const res = await start();
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body).toMatchObject({ outcome: "pending", status: "new" });
		expect(res.body).not.toHaveProperty("checkoutUrl");
		const hosted = String((api.render(api.lastId()).transaction as { url: string }).url);
		expect(hosted).toMatch(/^https:/);
		expect(JSON.stringify(t.db)).not.toContain(hosted);
	});

	it("answers a charge declined at creation as declined and fires onDeclined once", async () => {
		const { api, t, start, refresh } = await tapEngine({
			create: "charge-declined-at-create-knet",
			amount: "1.000",
			currency: "KWD",
		});
		const res = await start("gccpay-src-src_kw.knet");
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body).toMatchObject({ outcome: "closed", status: "declined" });
		expect(res.body).not.toHaveProperty("checkoutUrl");
		// The same request again answers the same, without a second charge.
		expect((await start("gccpay-src-src_kw.knet")).body).toMatchObject({ outcome: "closed" });
		expect(t.orderRow()).toMatchObject({ status: "declined" });
		expect(t.callbacksOf("onDeclined")).toHaveLength(1);
		// A later read of the same charge records nothing new.
		expect((await refresh()).status).toBe(200);
		expect(t.callbacksOf("onDeclined")).toHaveLength(1);
		expect(api.charges.size).toBe(1);
	});

	it("hands a replay a fresh page from fetchOrder, and pending once the fresh read has none", async () => {
		let offset = 0;
		const { api, t, start } = await tapEngine({ now: () => new Date(Date.now() + offset) });
		const first = await start();
		expect(first.body).toMatchObject({ outcome: "payable" });
		const reads = () =>
			api.requests.filter((r) => r.method === "GET" && r.path === `/v2/charges/${api.lastId()}`)
				.length;
		const before = reads();
		const replay = await start();
		expect(replay.status, JSON.stringify(replay.body)).toBe(200);
		expect(replay.body).toMatchObject({
			outcome: "payable",
			checkoutUrl: first.body.checkoutUrl,
			providerOrderId: first.body.providerOrderId,
		});
		expect(reads()).toBeGreaterThan(before);
		// Past the page's expiry by Tap's clock, the fresh read carries no page.
		offset = 24 * HOUR;
		const stale = await start();
		expect(stale.status, JSON.stringify(stale.body)).toBe(200);
		expect(stale.body).toMatchObject({ outcome: "pending", status: "new" });
		expect(stale.body).not.toHaveProperty("checkoutUrl");
		expect(
			api.requests.filter((r) => r.method === "POST" && r.path === "/v2/charges"),
		).toHaveLength(1);
		expect(JSON.stringify(t.db)).not.toContain(String(first.body.checkoutUrl));
	});
});

describe("Tap deadlines never grow through the engine (round 7, I2)", () => {
	const MINUTE = 60_000;
	afterEach(() => {
		vi.useRealTimers();
	});

	it("withholds the page after a recorded five minutes when a later read loses the record and the expiry", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { api, t, start, refresh } = await tapEngine({
			createPatch: (charge) => {
				const transaction = charge.transaction as Record<string, unknown>;
				delete transaction.expiry;
				charge.metadata = { ...(charge.metadata as object), gcc_expiry_minutes: "5" };
			},
		});
		const first = await start();
		expect(first.body).toMatchObject({ outcome: "payable" });
		const created = Number((api.render(api.lastId()).transaction as { created: string }).created);
		const deadline = created + 5 * MINUTE;
		expect(new Date(t.orderRow().expiresAt as Date).getTime()).toBe(deadline);
		// Tap lets merchants edit charge metadata: later reads carry neither the record nor an
		// expiry, so the adapter can only assume Tap's 30-minute default.
		api.patch((charge) => {
			const { gcc_expiry_minutes: _dropped, ...rest } = charge.metadata as Record<string, string>;
			charge.metadata = rest;
		});
		vi.setSystemTime(Date.now() + 6 * MINUTE);
		expect((await refresh()).status).toBe(200);
		expect(new Date(t.orderRow().expiresAt as Date).getTime()).toBe(deadline);
		const replay = await start();
		expect(replay.status, JSON.stringify(replay.body)).toBe(200);
		expect(replay.body).toMatchObject({ outcome: "pending", status: "new" });
		expect(replay.body).not.toHaveProperty("checkoutUrl");
		expect(new Date(t.orderRow().expiresAt as Date).getTime()).toBe(deadline);
	});
});
