/**
 * Round-4 review findings: the engine review's repros (`round4-review.test.ts`) and the adapter
 * review's repros through the engine (`round4-repros.test.ts`), ported with the expectations the
 * fixes establish. Money-rule changes (refused re-sends, operator holds and command IDs) are pinned
 * in `money-rules.test.ts` as well.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import {
	deferred,
	FakeGateway,
	type FakeProviderOptions,
	fakeProvider,
	type Instance,
	makeInstance,
	refundEntries,
	settledCheckout,
} from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { tapApi } from "./_tap-api";

const DAY = 24 * 3_600_000;

afterEach(() => {
	vi.useRealTimers();
});

async function instance(options: FakeProviderOptions = {}): Promise<Instance> {
	const gateway = new FakeGateway();
	return makeInstance({ gateway, providers: { fake: fakeProvider("fake", gateway, options) } });
}

function refund(t: Instance, orderId: string, amount: string, merchantRefundId: string) {
	return t.http("POST", `/gcc-payments/admin/orders/${orderId}/refund`, {
		body: { totalAmount: { amount, currency: "SAR" }, merchantRefundId },
		headers: t.adminHeaders,
	});
}

function commands(t: Instance, orderReferenceId?: string) {
	return JSON.parse(String(t.orderRow(orderReferenceId).moneyCommands ?? "[]")) as Array<
		Record<string, unknown>
	>;
}

function fake(t: Instance) {
	const provider = t.providers.fake;
	if (!provider) throw new Error("no fake provider");
	return provider;
}

/** Makes the provider's latest void reverse only part of the payment. */
function partialVoid(t: Instance, providerOrderId: string, amountMinor: number) {
	const reversal = t.gateway.voidPayment(providerOrderId).operations.at(-1);
	if (!reversal) throw new Error("no void");
	reversal.amountMinor = amountMinor;
}

function dueAt(t: Instance, orderReferenceId: string): number {
	return new Date(t.orderRow(orderReferenceId).nextReconcileAt as Date).getTime();
}

describe("engine review: blockers", () => {
	it("retains scheduled verification after an operator confirms a refund during a read outage", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "needs-read" });
		const adminPath = `/gcc-payments/admin/orders/${providerOrderId}`;
		t.gateway.refundMode = "lost";
		await refund(t, providerOrderId, "30.00", "refund-1");
		t.ageCommands("needs-read");
		t.gateway.fetchFailure = new Error("unavailable");
		t.gateway.refundLookup = "inconclusive";
		const [entry] = commands(t, "needs-read");
		const resolved = await t.http("POST", `${adminPath}/resolve-command`, {
			body: { commandId: entry?.id, outcome: "applied" },
			headers: t.adminHeaders,
		});
		expect(resolved.body.command).toBe("completed");
		t.gateway.fetchFailure = null;
		t.gateway.refundLookup = "complete";
		t.orderRow("needs-read").nextReconcileAt = new Date(Date.now() - 1000);
		await t.sweep();
		expect(t.orderRow("needs-read").refundedAmountMinor).toBe(3000);
	});
});

describe("engine review: replay deadlines", () => {
	it("re-checks the refund replay window after the dispatch claim, immediately before sending", async () => {
		const t = await instance({ capabilities: { replayableRefundWindowMs: DAY } });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "late-claim" });
		t.gateway.refundMode = "dropped";
		await refund(t, providerOrderId, "30.00", "r-1");
		t.gateway.refundMode = "succeeded";
		const reservedAt = Number(commands(t, "late-claim")[0]?.reservedAt);
		vi.useFakeTimers({ toFake: ["Date"] });
		// Inside the window and its margin when recovery starts...
		vi.setSystemTime(reservedAt + DAY - 5 * 60_000 - 30_000);
		const ctx = await t.auth.$context;
		const adapter = ctx.adapter as unknown as Record<string, (...args: unknown[]) => unknown>;
		const increment = adapter.incrementOne?.bind(adapter);
		if (!increment) throw new Error("adapter has no incrementOne");
		let slow = true;
		adapter.incrementOne = async (...args: unknown[]) => {
			// ...but the claim write is slow, and the margin has passed when it returns. Round 14: the
			// lookup's discovery marker is written first, so only a write to the journal is the claim.
			const write = args[0] as { set?: Record<string, unknown> } | undefined;
			if (slow && write?.set?.moneyCommands !== undefined) {
				slow = false;
				vi.setSystemTime(Date.now() + 60_000);
			}
			return increment(...args);
		};
		const retry = await refund(t, providerOrderId, "30.00", "r-1");
		expect(retry.status).toBe(409);
		expect(String(retry.body.message)).toMatch(/replay window closed/);
		expect(t.gateway.callsOf("refund")).toHaveLength(1);
		expect(commands(t, "late-claim")).toEqual([expect.objectContaining({ state: "pending" })]);
	});

	it("adapter blocker 2: a Tap checkout replay is not sent once it could arrive after the key expires", async () => {
		const { api, t, start } = await tapEngine();
		vi.useFakeTimers({ toFake: ["Date"] });
		const initial = Date.now();
		api.createFailure = "lost";
		expect((await start()).status).toBeGreaterThanOrEqual(500);
		vi.spyOn(api.provider.client, "listCharges").mockResolvedValueOnce({
			charges: [],
			has_more: false,
		});
		const create = vi.spyOn(api.provider.client, "createCharge");
		vi.setSystemTime(initial + DAY - 1);
		const replay = await start();
		expect(replay.status).toBe(409);
		expect(replay.body.code).toBe("CHECKOUT_CONFLICT");
		expect(create).not.toHaveBeenCalled();
		expect(api.charges.size).toBe(1);
		// The reservation keeps its identity for an operator; no other charge was bound.
		expect(t.orderRow().providerOrderId ?? null).toBeNull();
	});

	it("refuses recovery when more than one provider checkout carries the exact request key", async () => {
		const t = await instance();
		t.gateway.createFailure = "lost";
		await t.startCheckout({ orderReferenceId: "twice" });
		t.gateway.createFailure = null;
		const [first] = t.gateway.byReference("twice");
		if (!first) throw new Error("no checkout");
		// A second provider checkout with the same key (the provider's own duplicate).
		t.gateway.orders.set("ord_dup", { ...first, providerOrderId: "ord_dup", operations: [] });
		t.lapseClaim("twice");
		const recovered = await t.startCheckout({ orderReferenceId: "twice" });
		expect(recovered.status).toBe(409);
		expect(String(recovered.body.message)).toMatch(/Several provider checkouts/);
		expect(t.orderRow("twice").providerOrderId ?? null).toBeNull();
	});
});

describe("engine review: important findings", () => {
	it("keeps a newly unresolved cancel on the normal schedule after checkout parking", async () => {
		const t = await makeInstance();
		const { body } = await t.startCheckout({ orderReferenceId: "park" });
		const row = t.orderRow("park");
		row.checkoutAttempt = JSON.stringify({
			...JSON.parse(String(row.checkoutAttempt)),
			startedAt: Date.now() - 35 * 86_400_000,
		});
		row.nextReconcileAt = new Date(Date.now() - 1000);
		expect((await t.sweep()).checked).toBe(1);
		const parked = dueAt(t, "park");
		expect(parked).toBeGreaterThan(Date.now() + 6 * 86_400_000);
		fake(t).cancelCheckout = async () => {
			throw new Error("response unavailable");
		};
		await t.http("POST", `/gcc-payments/admin/orders/${body.providerOrderId}/cancel`, {
			body: {},
			headers: t.adminHeaders,
		});
		expect(commands(t, "park")[0]?.state).toBe("pending");
		expect(dueAt(t, "park")).toBeLessThan(parked);
	});

	it("decides parking against the latest row: a command that appears during the read keeps it due", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "park-race" });
		const row = t.orderRow("park-race");
		row.checkoutAttempt = JSON.stringify({
			...JSON.parse(String(row.checkoutAttempt)),
			startedAt: Date.now() - 35 * 86_400_000,
		});
		row.nextReconcileAt = new Date(Date.now() - 1000);
		// While the sweeper reads the provider, an admin reserves a cancel on the same order.
		t.gateway.snapshotOverrides.push((state) => {
			const current = t.orderRow("park-race");
			current.moneyCommands = JSON.stringify([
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

	it("a payer return learns a create-time decline was superseded by a capture", async () => {
		const t = await makeInstance();
		const provider = fake(t);
		const create = provider.createCheckout.bind(provider);
		provider.createCheckout = async (...args) => {
			const result = await create(...args);
			t.gateway.setStatus(result.providerOrderId, "declined");
			return { ...result, status: "declined" };
		};
		const created = await t.startCheckout({ orderReferenceId: "late-return" });
		expect(created.body.outcome).toBe("closed");
		t.gateway.pay(String(created.body.providerOrderId));
		expect((await t.http("GET", t.returnUrl())).location).toContain("/payment/success");
	});

	it("keeps the pending destination when the read after a local decline fails", async () => {
		const t = await makeInstance();
		const provider = fake(t);
		const create = provider.createCheckout.bind(provider);
		provider.createCheckout = async (...args) => {
			const result = await create(...args);
			t.gateway.setStatus(result.providerOrderId, "declined");
			return { ...result, status: "declined" };
		};
		await t.startCheckout({ orderReferenceId: "decline-offline" });
		t.gateway.fetchFailure = new Error("offline");
		expect((await t.http("GET", t.returnUrl())).location).toContain("/payment/pending");
	});

	it("I1: uses the merchant's partial-payment policy for the balance retained after a partial void", async () => {
		const t = await makeInstance({ checkout: { acceptPartialPayment: true } });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "partial-void" });
		partialVoid(t, providerOrderId, 3000);
		expect((await t.webhook({ type: "voided", orderId: providerOrderId })).status).toBe(200);
		const replay = await t.startCheckout({ orderReferenceId: "partial-void" });
		expect(replay.body).toMatchObject({ outcome: "paid" });
		expect(replay.body).not.toHaveProperty("underpaid");
		expect((await t.http("GET", t.returnUrl())).location).toContain("/payment/success");
	});

	it("I1: without that policy both answers report the retained balance as underpaid", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "partial-strict" });
		partialVoid(t, providerOrderId, 3000);
		await t.webhook({ type: "voided", orderId: providerOrderId });
		const replay = await t.startCheckout({ orderReferenceId: "partial-strict" });
		expect(replay.body).toMatchObject({ outcome: "paid", underpaid: true });
		expect((await t.http("GET", t.returnUrl())).location).toContain("code=UNDERPAID");
	});

	it("I1: a full reversal still fails, whatever the policy", async () => {
		const t = await makeInstance({ checkout: { acceptPartialPayment: true } });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "full-void" });
		t.gateway.voidPayment(providerOrderId);
		await t.webhook({ type: "voided", orderId: providerOrderId });
		const replay = await t.startCheckout({ orderReferenceId: "full-void" });
		expect(replay.body).toMatchObject({ outcome: "closed", status: "voided" });
		const location = String((await t.http("GET", t.returnUrl())).location);
		expect(location).toContain("/payment/failure");
		expect(location).not.toContain("code=");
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
			expect((await t.webhook(event)).body.code).toBe("WEBHOOK_PROCESSING");
			expect(calls).toBe(1);
		} finally {
			finish.resolve();
			await first;
		}
		expect(t.rows("gccPaymentWebhookEvent")[0]).toMatchObject({ status: "processed" });
	});

	it("a checkout retry does not start a second onCheckoutCreated while the first is healthy", async () => {
		const entered = deferred();
		const finish = deferred();
		let calls = 0;
		const t = await makeInstance({
			checkout: {
				onCheckoutCreated: async () => {
					if (++calls === 1) {
						entered.resolve();
						await finish.promise;
					}
				},
			},
		});
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		const input = { orderReferenceId: "hook-lease" };
		const first = t.startCheckout(input);
		await entered.promise;
		try {
			await vi.advanceTimersByTimeAsync(6 * 60_000);
			expect((await t.startCheckout(input)).body.code).toBe("CHECKOUT_CONFLICT");
			expect(calls).toBe(1);
		} finally {
			finish.resolve();
			await first;
		}
		expect((await first).status).toBe(200);
	});

	it("reconciles an unknown refund by identity on a provider with findRefund alone", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "identity-read" });
		const provider = fake(t);
		delete provider.fetchRefund;
		t.gateway.refundMode = "pending";
		const send = provider.refund.bind(provider);
		provider.refund = async (...args) => {
			const result = await send(...args);
			t.gateway.settleRefund(providerOrderId, result.refundId, "unknown");
			throw new Error("response lost");
		};
		await refund(t, providerOrderId, "30.00", "refund-1");
		await t.webhook({ type: "updated", orderId: providerOrderId });
		const [record] = refundEntries(t.orderRow("identity-read"));
		expect(record?.request?.key).toBeTruthy();
		provider.findRefund = async () => ({
			status: "found",
			operation: {
				kind: "refunded",
				id: String(record?.id),
				amountMinor: 3000,
				currency: "SAR",
				state: "succeeded",
			},
		});
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(t.orderRow("identity-read").refundedAmountMinor).toBe(3000);
	});

	it("recognizes the adapter's affirmative zero-amount refund failure", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "failed-zero" });
		fake(t).refund = async () => ({
			providerOrderId,
			refundId: "native-failure",
			state: "failed",
			amountMinor: 0,
			operations: [
				{
					id: "native-failure",
					kind: "refunded",
					amountMinor: 0,
					currency: "SAR",
					state: "failed",
				},
			],
			raw: {},
		});
		const response = await refund(t, providerOrderId, "30.00", "refund-1");
		expect(response.body.code).not.toBe("REFUND_OUTCOME_UNKNOWN");
		expect(commands(t, "failed-zero")).not.toContainEqual(
			expect.objectContaining({ state: "pending" }),
		);
	});
});

describe("engine review: minor findings", () => {
	it("omits a hosted URL that expires while the checkout-created hook is running", async () => {
		const now = Date.now();
		const t = await makeInstance({
			checkout: {
				onCheckoutCreated: () => {
					vi.setSystemTime(now + 5_000);
				},
			},
		});
		const provider = fake(t);
		const create = provider.createCheckout.bind(provider);
		provider.createCheckout = async (...args) => ({
			...(await create(...args)),
			expiresAt: new Date(now + 2_000).toISOString(),
		});
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(now);
		const reply = await t.startCheckout({ orderReferenceId: "slow-hook" });
		expect(reply.body).toMatchObject({ outcome: "pending" });
		expect(reply.body.checkoutUrl).toBeUndefined();
	});

	it("P1: a void retry waits out the in-flight grace before sending again", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "void-grace" });
		const provider = fake(t);
		const voidPayment = provider.voidPayment?.bind(provider);
		if (!voidPayment) throw new Error("no void");
		provider.voidPayment = async () => {
			throw new Error("socket hang up");
		};
		const path = `/gcc-payments/admin/orders/${providerOrderId}/void`;
		await t.http("POST", path, { body: {}, headers: t.adminHeaders });
		provider.voidPayment = voidPayment;
		const early = await t.http("POST", path, { body: {}, headers: t.adminHeaders });
		expect(early.status).toBe(409);
		// The retry's own void may still be landing: its outcome is unknown, not another command's.
		expect(early.body).toMatchObject({
			code: "VOID_OUTCOME_UNKNOWN",
			commandId: commands(t, "void-grace")[0]?.id,
		});
		expect(t.gateway.callsOf("voidPayment")).toHaveLength(0);
		t.ageCommands("void-grace");
		const retried = await t.http("POST", path, { body: {}, headers: t.adminHeaders });
		expect(retried.body).toMatchObject({ status: "voided" });
		expect(t.gateway.callsOf("voidPayment")).toHaveLength(1);
	});
});

describe("engine review: earlier fixes, rechecked", () => {
	it("I13 retains previously recorded capture columns without an attempt balance journal", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "existing-money" });
		expect(t.orderRow("existing-money")).not.toHaveProperty("attemptBalances");
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(t.orderRow("existing-money").capturedAmountMinor).toBe(10000);
	});

	it("M2 leaves both real inbox index columns empty on a failed authoritative lookup", async () => {
		const t = await makeInstance();
		const { body } = await t.startCheckout({ orderReferenceId: "hint" });
		fake(t).resolveWebhookTarget = async () => {
			throw new Error("read failed");
		};
		await t.webhook({ type: "updated", orderId: body.providerOrderId, orderReferenceId: "hint" });
		const [row] = t.rows("gccPaymentWebhookEvent");
		expect(row?.status).toBe("failed");
		expect(row?.providerOrderId ?? null).toBeNull();
		expect(row?.providerOrderReferenceId ?? null).toBeNull();
	});
});

async function invoiceOrder() {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.00", currency: "SAR" },
				description: "Invoice",
			}),
		},
	});
	const start = () =>
		t.http("POST", "/gcc-payments/checkout", {
			body: { provider: "moyasar", orderReferenceId: "r3" },
			headers: t.user,
		});
	const refresh = () =>
		t.http("GET", `/gcc-payments/orders/${api.lastId()}?refresh=true`, { headers: t.user });
	const refundIt = () =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/refund`, {
			body: { merchantRefundId: "r3-local", totalAmount: { amount: "3.00", currency: "SAR" } },
			headers: t.adminHeaders,
		});
	return { api, t, start, refresh, refund: refundIt };
}

async function tapEngine() {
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
	const start = (orderReferenceId = "gccpay-fx-1") =>
		t.http("POST", "/gcc-payments/checkout", {
			body: { provider: "tap", orderReferenceId },
			headers: t.user,
		});
	const refresh = () =>
		t.http("GET", `/gcc-payments/orders/${api.lastId()}?refresh=true`, { headers: t.user });
	const deliver = (delivery: { raw: string; headers: Record<string, string> }) =>
		t.http("POST", "/gcc-payments/webhooks/tap", delivery);
	const refundIt = (amount: string, merchantRefundId: string) =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/refund`, {
			body: { totalAmount: { amount, currency: "SAR" }, merchantRefundId },
			headers: t.adminHeaders,
		});
	return { api, t, start, refresh, deliver, refund: refundIt };
}

describe("adapter review, through the engine", () => {
	it("blocker 1: a Moyasar retry refused by its throttled preparatory read keeps the reservation", async () => {
		const { api, t, start, refresh, refund: refundIt } = await invoiceOrder();
		await start();
		api.show("invoice-paid");
		await refresh();
		api.onRefund = () => {
			throw new TypeError("response lost");
		};
		expect((await refundIt()).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		t.ageCommands();
		const get = api.provider.client.getInvoice.bind(api.provider.client);
		vi.spyOn(api.provider.client, "getInvoice")
			.mockImplementationOnce(get)
			.mockRejectedValueOnce(
				new PaymentProviderError("moyasar", "throttled", { status: 429, rateLimited: true }),
			)
			.mockImplementation(get);
		const retry = await refundIt();
		expect(retry.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(api.requests.filter((r) => r.path.endsWith("/refund"))).toHaveLength(1);
		expect(commands(t)).toEqual([expect.objectContaining({ state: "pending" })]);
		// The first request lands after all: it is recorded once, against the reservation.
		api.refundOnProvider(300);
		await refresh();
		expect(t.orderRow().refundedAmountMinor).toBe(300);
		t.ageCommands();
		const settled = await refundIt();
		expect(settled.status).toBe(200);
		expect(settled.body).toMatchObject({ amountMinor: 300, state: "succeeded" });
		expect(api.requests.filter((r) => r.path.endsWith("/refund"))).toHaveLength(1);
		expect(t.orderRow().refundedAmountMinor).toBe(300);
	});

	it("Moyasar's proof of failure while refunding completes the command as failed", async () => {
		const { api, t, start, refresh, refund: refundIt } = await invoiceOrder();
		await start();
		api.show("invoice-paid");
		await refresh();
		api.onRefund = () => {
			api.patch((invoice) => {
				invoice.status = "voided";
				const [payment] = invoice.payments as Array<Record<string, unknown>>;
				if (payment) payment.status = "voided";
			});
			throw new TypeError("response lost");
		};
		const failed = await refundIt();
		expect(failed.status).toBe(200);
		expect(failed.body).toMatchObject({ state: "failed" });
		expect(commands(t)).toEqual([expect.objectContaining({ state: "completed" })]);
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
		expect((await refundIt()).body).toEqual(failed.body);
	});

	it("#5: a signed Tap refund books while both list views lag, and confirms the command once they catch up", async () => {
		const { api, t, start, refresh, refund: refundIt, deliver } = await tapEngine();
		await start();
		api.show("charge-captured-sar");
		await refresh();
		api.onRefund = () => {
			throw new TypeError("response lost");
		};
		expect((await refundIt("2.00", "local-command")).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		api.refundOnProvider(2, {
			merchant: "local-command",
			idempotent: String(commands(t)[0]?.requestKey),
		});
		let lagging = true;
		api.patch((charge) => {
			if (lagging) delete charge.refunds;
		});
		const list = vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({
			refunds: [],
			has_more: false,
		});
		expect((await deliver(api.webhook("refund-sar"))).status).toBe(200);
		expect(t.orderRow().refundedAmountMinor).toBe(200);
		// Rewritten in round 27 (adapter blocker 2, engine blocker 1): the routing read is one copy of the
		// refund, so its key is only observed. The money books at once, but the command completes only
		// from a confirmed attribution; with both indexes lagging, the inline lookup cannot vouch for the
		// key, so the command keeps its reservation until a later read confirms it.
		expect(commands(t)[0]).toMatchObject({ state: "pending" });
		lagging = false;
		list.mockRestore();
		expect((await refresh()).status).toBe(200);
		expect(t.orderRow().refundedAmountMinor).toBe(200);
		expect(commands(t)[0]).toMatchObject({ state: "completed" });
		api.onRefund = null;
		expect((await refundIt("1.00", "second")).body.code).not.toBe("MONEY_COMMAND_CONFLICT");
	});

	it("#3: an exact-key refund answers the command, never a newer reference-only one (Tap)", async () => {
		const { api, t, start, refresh, refund: refundIt } = await tapEngine();
		await start();
		api.show("charge-captured-sar");
		await refresh();
		api.onRefund = () => {
			throw new TypeError("lost response");
		};
		expect((await refundIt("2.00", "return-42")).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		const exact = api.refundOnProvider(2, {
			merchant: "return-42",
			idempotent: String(commands(t)[0]?.requestKey),
		});
		api.refundOnProvider(2, { merchant: "return-42" });
		await refresh();
		expect(t.orderRow().refundedAmountMinor).toBe(400);
		t.ageCommands();
		const retry = await refundIt("2.00", "return-42");
		expect(retry.status).toBe(200);
		expect(retry.body.refundId).toBe(exact.id);
	});

	it("#3: snapshot attribution prefers the exact key over a reference-only operation", async () => {
		const t = await instance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "exact-first" });
		t.gateway.refundMode = "dropped";
		await refund(t, providerOrderId, "20.00", "r-1");
		const [entry] = commands(t, "exact-first");
		const order = t.gateway.order(providerOrderId);
		// A dashboard refund under the same reference, and the engine's own under its key.
		order.operations.push(
			{
				id: "re_dashboard",
				kind: "refunded",
				amountMinor: 2000,
				currency: "SAR",
				reference: "r-1",
			},
			{
				id: "re_exact",
				kind: "refunded",
				amountMinor: 2000,
				currency: "SAR",
				reference: "r-1",
				requestKey: String(entry?.requestKey),
			},
		);
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(t.orderRow("exact-first").refundedAmountMinor).toBe(4000);
		expect(commands(t, "exact-first")[0]).toMatchObject({
			state: "completed",
			result: expect.objectContaining({ refundId: "re_exact" }),
		});
	});

	it("#3: two reference-only operations are ambiguous and complete nothing", async () => {
		const t = await instance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "ambiguous" });
		t.gateway.refundMode = "dropped";
		await refund(t, providerOrderId, "20.00", "r-1");
		const order = t.gateway.order(providerOrderId);
		for (const id of ["re_a", "re_b"])
			order.operations.push({
				id,
				kind: "refunded",
				amountMinor: 2000,
				currency: "SAR",
				reference: "r-1",
			});
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(t.orderRow("ambiguous").refundedAmountMinor).toBe(4000);
		expect(commands(t, "ambiguous")[0]).toMatchObject({ state: "pending" });
	});

	it("#3: a findRefund match that recorded another request key is not this command's", async () => {
		const t = await instance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "other-key" });
		t.gateway.refundMode = "dropped";
		await refund(t, providerOrderId, "20.00", "r-1");
		fake(t).findRefund = async () => ({
			status: "found",
			operation: {
				id: "re_other",
				kind: "refunded",
				amountMinor: 2000,
				currency: "SAR",
				requestKey: "another-request",
			},
		});
		t.ageCommands("other-key");
		const retry = await refund(t, providerOrderId, "20.00", "r-1");
		expect(retry.status).toBe(409);
		expect(commands(t, "other-key")[0]).toMatchObject({ state: "pending" });
		expect(t.orderRow("other-key").refundedAmountMinor).toBe(0);
	});
});
