import { describe, expect, it, vi } from "vitest";
import type { OrderRecord } from "../../src/payments/plugins/order";
import { assertReconcileTarget } from "../../src/payments/plugins/reconcile";
import { BASE_URL, FakeGateway, fakeProvider, type Instance, makeInstance } from "./_harness";

/** Expires the reference's checkout on the provider and lets the engine learn it from a read. */
async function expireCheckout(t: Instance, orderReferenceId: string) {
	const first = await t.startCheckout({ orderReferenceId });
	const id = String(first.body.providerOrderId);
	t.gateway.setStatus(id, "expired");
	await t.webhook({ type: "updated", orderId: id });
	expect(t.orderRow(orderReferenceId).status).toBe("expired");
	return { id, first };
}

/** A provider whose create comes back declined, as Tap can answer at create. */
function declineAtCreate(t: Instance) {
	const provider = t.providers.fake;
	if (!provider) throw new Error("no provider");
	const original = provider.createCheckout.bind(provider);
	provider.createCheckout = async (...args) => {
		const result = await original(...args);
		t.gateway.setStatus(result.providerOrderId, "declined");
		return { ...result, status: "declined" };
	};
	return () => {
		provider.createCheckout = original;
	};
}

describe("one provider checkout per order reference", () => {
	it("answers a dead checkout as closed from a fresh read and never creates a second one", async () => {
		const t = await makeInstance();
		const { id } = await expireCheckout(t, "dead");
		const reads = t.gateway.callsOf("fetchOrder").length;
		const retry = await t.startCheckout({ orderReferenceId: "dead" });
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({ outcome: "closed", status: "expired", providerOrderId: id });
		expect(retry.body.checkoutUrl).toBeUndefined();
		expect(t.gateway.callsOf("fetchOrder").slice(reads)[0]?.args[0]).toBe(id);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
		expect(t.orderRow("dead")).not.toHaveProperty("attemptHistory");
	});

	it("stays closed when the provider reports a locally expired checkout open again", async () => {
		const t = await makeInstance();
		const { id } = await expireCheckout(t, "expiry");
		t.gateway.setStatus(id, "new");
		const retry = await t.startCheckout({ orderReferenceId: "expiry" });
		// A stale local status never outranks the provider's fresh answer, but the reducer never
		// moves an expired order back to new, so the answer stays closed.
		expect(retry.body).toMatchObject({ outcome: "closed", status: "expired" });
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("keeps CHECKOUT_CONFLICT for another canonical input on a dead reference", async () => {
		const t = await makeInstance();
		await expireCheckout(t, "dead-conflict");
		const other = await t.startCheckout({
			orderReferenceId: "dead-conflict",
			additionalData: { sku: "pro" },
		});
		expect(other.status).toBe(409);
		expect(other.body.code).toBe("CHECKOUT_CONFLICT");
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("starts a new purchase only under a new or generated order reference", async () => {
		const t = await makeInstance();
		const { id } = await expireCheckout(t, "first-try");
		const named = await t.startCheckout({ orderReferenceId: "second-try" });
		const generated = await t.startCheckout();
		expect(named.body).toMatchObject({ outcome: "payable", orderReferenceId: "second-try" });
		expect(generated.body).toMatchObject({ outcome: "payable" });
		expect(String(generated.body.orderReferenceId)).toMatch(/^gccp_/);
		expect(new Set([id, named.body.providerOrderId, generated.body.providerOrderId]).size).toBe(3);
		expect(t.orderRow("first-try").status).toBe("expired");
	});

	it("answers a create-time decline as closed, the same on every retry, and owes onDeclined once", async () => {
		const t = await makeInstance();
		declineAtCreate(t);
		const first = await t.startCheckout({ orderReferenceId: "declined" });
		expect(first.status).toBe(200);
		expect(first.body).toMatchObject({ outcome: "closed", status: "declined" });
		const again = await t.startCheckout({ orderReferenceId: "declined" });
		expect(again.body).toMatchObject({ outcome: "closed", status: "declined" });
		await t.webhook({ orderId: t.gateway.last().providerOrderId, type: "updated" });
		expect(t.callbacksOf("onDeclined")).toHaveLength(1);
		expect(t.callbacksOf("onStatusChange").map((c) => c.ctx.to)).toEqual(["declined"]);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("I10: answers paid once a verified capture supersedes a create-time decline", async () => {
		const t = await makeInstance();
		declineAtCreate(t);
		expect((await t.startCheckout({ orderReferenceId: "latepay" })).body.outcome).toBe("closed");
		const id = t.gateway.last().providerOrderId;
		t.gateway.pay(id);
		await t.webhook({ type: "paid", orderId: id });
		expect(t.orderRow("latepay").capturedAmountMinor).toBe(10000);
		const retry = await t.startCheckout({ orderReferenceId: "latepay" });
		expect(retry.body).toMatchObject({ outcome: "paid", status: "fully_captured" });
	});

	it("I10: learns the capture from the replay's own read, with no webhook", async () => {
		const t = await makeInstance();
		declineAtCreate(t);
		await t.startCheckout({ orderReferenceId: "latepay-read" });
		t.gateway.pay(t.gateway.last().providerOrderId);
		const retry = await t.startCheckout({ orderReferenceId: "latepay-read" });
		expect(retry.body).toMatchObject({ outcome: "paid", status: "fully_captured" });
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("does not hand out an overdue payment page when its verification fails", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "overdue" });
		t.orderRow("overdue").expiresAt = new Date(0);
		t.gateway.fetchFailure = new Error("offline");
		const retry = await t.startCheckout({ orderReferenceId: "overdue" });
		expect(retry.status).toBe(409);
		expect(retry.body.checkoutUrl).toBeUndefined();
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("answers pending, without a page, when an unexpired checkout cannot be read", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "offline" });
		t.gateway.fetchFailure = new Error("offline");
		const retry = await t.startCheckout({ orderReferenceId: "offline" });
		expect(retry.body).toMatchObject({ outcome: "pending" });
		expect(retry.body.checkoutUrl).toBeUndefined();
	});

	it("I9: never hands out a page past the expiry the create recorded when the read omits it", async () => {
		const t = await makeInstance();
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		const create = provider.createCheckout.bind(provider);
		const expiresAt = Date.now() + 60_000;
		provider.createCheckout = async (...args) => ({
			...(await create(...args)),
			expiresAt: new Date(expiresAt).toISOString(),
		});
		expect((await t.startCheckout({ orderReferenceId: "expiry-kept" })).body.outcome).toBe(
			"payable",
		);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(expiresAt + 1);
			const retry = await t.startCheckout({ orderReferenceId: "expiry-kept" });
			expect(retry.body).toMatchObject({ outcome: "pending" });
			expect(retry.body.checkoutUrl).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("never hands out an overdue page, even when the provider reports a later expiry", async () => {
		// A later deadline never extends payability: the earlier one the order holds stands.
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "overdue-ok" });
		t.orderRow("overdue-ok").expiresAt = new Date(0);
		const later = new Date(Date.now() + 3_600_000).toISOString();
		t.gateway.snapshotOverrides.push((state) => ({ ...state, expiresAt: later }));
		const retry = await t.startCheckout({ orderReferenceId: "overdue-ok" });
		expect(retry.body).toMatchObject({ outcome: "pending" });
		expect(retry.body.checkoutUrl).toBeUndefined();
		expect(new Date(t.orderRow("overdue-ok").expiresAt as Date).getTime()).toBe(0);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("answers with the paid outcome when an overdue checkout turns out to be paid", async () => {
		const t = await makeInstance();
		const first = await t.startCheckout({ orderReferenceId: "overdue-paid" });
		t.orderRow("overdue-paid").expiresAt = new Date(0);
		t.gateway.pay(String(first.body.providerOrderId));
		const retry = await t.startCheckout({ orderReferenceId: "overdue-paid" });
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({ outcome: "paid", status: "fully_captured" });
		expect(retry.body.checkoutUrl).toBeUndefined();
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});
});

describe("checkout identity (finding 2)", () => {
	it("never applies a snapshot carrying another request key to the order's checkout", async () => {
		const t = await makeInstance();
		const first = await t.startCheckout({ orderReferenceId: "keys" });
		const id = String(first.body.providerOrderId);
		t.gateway.pay(id);
		t.gateway.snapshotOverrides.push((state) => ({ ...state, requestKey: "gccp-someone-else" }));
		const refreshed = await t.http("GET", `/gcc-payments/orders/${id}?refresh=true`, {
			headers: t.user,
		});
		// The read is rejected and stored state is served; nothing was applied.
		expect(refreshed.body).toMatchObject({ status: "new", capturedAmountMinor: 0 });
		const row = t.orderRow("keys") as unknown as OrderRecord;
		expect(() => assertReconcileTarget(row, id, { requestKey: "gccp-someone-else" })).toThrow(
			/another checkout request/,
		);
		expect(() => assertReconcileTarget(row, "ord_other", {})).toThrow(/another provider order/);
	});

	it("does not adopt a provider checkout whose request key belongs to another request", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "adopt" });
		const row = t.orderRow("adopt");
		row.providerOrderId = null;
		t.gateway.snapshotOverrides.push((state) => ({ ...state, requestKey: "gccp-someone-else" }));
		const res = await t.webhook({ type: "paid", orderId: "ord_1", orderReferenceId: "adopt" });
		expect(res.body).toMatchObject({ ignored: true });
		expect(t.orderRow("adopt").providerOrderId ?? null).toBeNull();
	});

	it("ignores another provider checkout carrying the reference of a bound order", async () => {
		const t = await makeInstance();
		const first = await t.startCheckout({ orderReferenceId: "bound-ref" });
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		const foreign = await provider.createCheckout(
			{ ...t.gateway.last().input, idempotencyKey: "foreign" },
			{ logger: console },
		);
		t.gateway.pay(foreign.providerOrderId);
		const res = await t.webhook({
			type: "paid",
			orderId: foreign.providerOrderId,
			orderReferenceId: "bound-ref",
		});
		expect(res.body).toMatchObject({ ignored: true });
		expect(t.orderRow("bound-ref")).toMatchObject({
			providerOrderId: first.body.providerOrderId,
			capturedAmountMinor: 0,
		});
	});
});

describe("recovered checkouts (finding 11)", () => {
	it("starts recovery from the provider order a webhook already bound", async () => {
		const t = await makeInstance();
		t.gateway.createFailure = "lost";
		t.gateway.onCreated = async (order) => {
			await t.webhook({
				type: "updated",
				orderId: order.providerOrderId,
				orderReferenceId: order.orderReferenceId,
			});
		};
		await t.startCheckout({ orderReferenceId: "bound" });
		t.gateway.createFailure = null;
		delete t.gateway.onCreated;
		expect(t.orderRow("bound").providerOrderId).toBe("ord_1");
		t.lapseClaim("bound");
		const retry = await t.startCheckout({ orderReferenceId: "bound" });
		expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
		expect(t.gateway.callsOf("findCheckoutsByReference")).toHaveLength(0);
	});

	it("binds only the candidate carrying the exact request key", async () => {
		const t = await makeInstance();
		t.gateway.createFailure = "lost";
		await t.startCheckout({ orderReferenceId: "keyed" });
		t.gateway.createFailure = null;
		const lost = t.gateway.last();
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		await provider.createCheckout(
			{ ...lost.input, idempotencyKey: "foreign" },
			{ logger: console },
		);
		t.lapseClaim("keyed");
		expect(t.gateway.byReference("keyed")).toHaveLength(2);
		const retry = await t.startCheckout({ orderReferenceId: "keyed" });
		expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: lost.providerOrderId });
		expect(t.gateway.callsOf("findCheckoutsByReference")[0]?.args[1]).toMatchObject({
			idempotencyKey: lost.input.idempotencyKey,
		});
	});

	it("leaves unkeyed candidates of the same reference to an operator", async () => {
		const t = await makeInstance();
		t.gateway.reportRequestKeys = false;
		t.gateway.createFailure = "lost";
		await t.startCheckout({ orderReferenceId: "twins" });
		t.gateway.createFailure = null;
		// A second provider checkout with the same reference, made outside the engine.
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		await provider.createCheckout(
			{ ...t.gateway.last().input, idempotencyKey: "foreign" },
			{ logger: console },
		);
		t.lapseClaim("twins");
		const retry = await t.startCheckout({ orderReferenceId: "twins" });
		expect(retry.status).toBe(409);
		expect(String(retry.body.message)).toMatch(/operator/);
	});

	it("re-sends the identical create inside the replay window when the provider cannot search", async () => {
		const gateway = new FakeGateway();
		gateway.idempotentCreates = true;
		const t = await makeInstance({
			gateway,
			providers: {
				fake: fakeProvider("fake", gateway, {
					capabilities: { replayableCreateWindowMs: 24 * 3_600_000 },
					without: ["findCheckoutsByReference"],
				}),
			},
		});
		gateway.createFailure = "lost";
		await t.startCheckout({ orderReferenceId: "replay" });
		gateway.createFailure = null;
		t.lapseClaim("replay");
		const retry = await t.startCheckout({ orderReferenceId: "replay" });
		expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
		const [first, second] = gateway.callsOf("createCheckout").map((call) => call.args[0]);
		// The same request key and the same return URL, so the provider answers with its checkout.
		expect(second).toEqual(first);
		expect(gateway.orders.size).toBe(1);
	});

	it("measures the replay window from the first create, not from a later replay", async () => {
		const gateway = new FakeGateway();
		gateway.idempotentCreates = true;
		const window = 24 * 3_600_000;
		const t = await makeInstance({
			gateway,
			providers: {
				fake: fakeProvider("fake", gateway, {
					capabilities: { replayableCreateWindowMs: window },
					without: ["findCheckoutsByReference"],
				}),
			},
		});
		gateway.createFailure = "lost";
		await t.startCheckout({ orderReferenceId: "window" });
		const startedAt = JSON.parse(String(t.orderRow("window").checkoutAttempt)).startedAt;
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(startedAt + window - 10 * 60_000);
			t.lapseClaim("window");
			expect((await t.startCheckout({ orderReferenceId: "window" })).status).toBe(500);
			expect(JSON.parse(String(t.orderRow("window").checkoutAttempt)).startedAt).toBe(startedAt);
			gateway.createFailure = null;
			// Inside the replay margin a replay could reach the provider after its key expired.
			vi.setSystemTime(startedAt + window - 60_000);
			t.lapseClaim("window");
			expect((await t.startCheckout({ orderReferenceId: "window" })).status).toBe(409);
			vi.setSystemTime(startedAt + window + 1);
			t.lapseClaim("window");
			const late = await t.startCheckout({ orderReferenceId: "window" });
			expect(late.status).toBe(409);
			expect(gateway.callsOf("createCheckout")).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("creates the checkout on replay when the first request never arrived, with a working return", async () => {
		const gateway = new FakeGateway();
		gateway.idempotentCreates = true;
		const provider = fakeProvider("fake", gateway, {
			capabilities: { replayableCreateWindowMs: 24 * 3_600_000 },
			without: ["findCheckoutsByReference"],
		});
		const t = await makeInstance({ gateway, providers: { fake: provider } });
		const original = provider.createCheckout.bind(provider);
		provider.createCheckout = async () => {
			throw new Error("socket hang up before dispatch");
		};
		await t.startCheckout({ orderReferenceId: "replay-new" });
		provider.createCheckout = original;
		t.lapseClaim("replay-new");
		const retry = await t.startCheckout({ orderReferenceId: "replay-new" });
		expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
		gateway.pay("ord_1");
		const back = await t.http("GET", t.returnUrl());
		expect(back.location).toBe(`${BASE_URL}/payment/success?orderReferenceId=replay-new`);
	});

	it("answers paid for a recovered checkout that already took the payment", async () => {
		const t = await makeInstance();
		t.gateway.createFailure = "lost";
		await t.startCheckout({ orderReferenceId: "rec-paid" });
		t.gateway.createFailure = null;
		t.gateway.pay("ord_1");
		t.lapseClaim("rec-paid");
		const retry = await t.startCheckout({ orderReferenceId: "rec-paid" });
		expect(retry.body).toMatchObject({ outcome: "paid", status: "fully_captured" });
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("answers pending when the recovered checkout has no payment page to hand out", async () => {
		const t = await makeInstance();
		t.gateway.reportCheckoutUrls = false;
		t.gateway.createFailure = "lost";
		await t.startCheckout({ orderReferenceId: "rec-pending" });
		t.gateway.createFailure = null;
		t.lapseClaim("rec-pending");
		const retry = await t.startCheckout({ orderReferenceId: "rec-pending" });
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({
			outcome: "pending",
			orderReferenceId: "rec-pending",
			providerOrderId: "ord_1",
		});
	});

	it("runs onCheckoutCreated for a recovered checkout, and again only if it threw", async () => {
		const seen: boolean[] = [];
		let fail = true;
		const t = await makeInstance({
			checkout: {
				onCheckoutCreated: ({ recovered }) => {
					seen.push(recovered);
					if (fail) throw new Error("merchant down");
				},
			},
		});
		t.gateway.createFailure = "lost";
		await t.startCheckout({ orderReferenceId: "rec-hook" });
		t.gateway.createFailure = null;
		t.lapseClaim("rec-hook");
		const first = await t.startCheckout({ orderReferenceId: "rec-hook" });
		expect(first.status).toBe(500);
		fail = false;
		const second = await t.startCheckout({ orderReferenceId: "rec-hook" });
		expect(second.body).toMatchObject({ outcome: "payable" });
		await t.startCheckout({ orderReferenceId: "rec-hook" });
		expect(seen).toEqual([true, true]);
	});
});

describe("create recovery inside the replay window (round 2)", () => {
	function replayInstance(
		without: Array<"findCheckoutsByReference"> = ["findCheckoutsByReference"],
	) {
		const gateway = new FakeGateway();
		gateway.idempotentCreates = true;
		const provider = fakeProvider("fake", gateway, {
			capabilities: { replayableCreateWindowMs: 24 * 3_600_000 },
			without,
		});
		return makeInstance({ gateway, providers: { fake: provider } });
	}

	/** A first create the provider accepted whose response never arrived. */
	async function lostCreate(t: Instance, orderReferenceId: string) {
		t.gateway.createFailure = "lost";
		await t.startCheckout({ orderReferenceId });
		t.gateway.createFailure = null;
		t.lapseClaim(orderReferenceId);
	}

	it("keeps the checkout's identity when the provider refuses the replay", async () => {
		const t = await replayInstance();
		await lostCreate(t, "refused-replay");
		const before = JSON.parse(String(t.orderRow("refused-replay").checkoutAttempt));
		t.gateway.createFailure = "reject";
		const refused = await t.startCheckout({ orderReferenceId: "refused-replay" });
		expect(refused.status).toBe(502);
		// The refusal says nothing about the first request, which did create a checkout.
		const kept = JSON.parse(String(t.orderRow("refused-replay").checkoutAttempt));
		expect(kept).toMatchObject({ requestKey: before.requestKey, tokenNonce: before.tokenNonce });
		t.gateway.createFailure = null;
		t.lapseClaim("refused-replay");
		const retry = await t.startCheckout({ orderReferenceId: "refused-replay" });
		expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
		expect(t.gateway.orders.size).toBe(1);
	});

	it("answers paid when the replay reports a checkout captured since", async () => {
		const t = await replayInstance();
		await lostCreate(t, "captured-replay");
		t.gateway.pay("ord_1");
		const retry = await t.startCheckout({ orderReferenceId: "captured-replay" });
		expect(retry.body).toMatchObject({ outcome: "paid", status: "fully_captured" });
		expect(retry.body.checkoutUrl).toBeUndefined();
		expect(t.orderRow("captured-replay").capturedAmountMinor).toBe(10000);
	});

	it("replays the create when the provider search cannot be completed", async () => {
		const t = await replayInstance([]);
		await lostCreate(t, "search-failed");
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		provider.findCheckoutsByReference = async () => {
			throw new Error("search results capped");
		};
		const retry = await t.startCheckout({ orderReferenceId: "search-failed" });
		expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(2);
		expect(t.gateway.orders.size).toBe(1);
	});

	it("reports the failed search when the create cannot be replayed", async () => {
		const t = await makeInstance();
		await lostCreate(t, "search-only");
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		provider.findCheckoutsByReference = async () => {
			throw new Error("search results capped");
		};
		const retry = await t.startCheckout({ orderReferenceId: "search-only" });
		expect(retry.status).toBe(409);
		expect(String(retry.body.message)).toMatch(/search could not be completed/);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});
});
