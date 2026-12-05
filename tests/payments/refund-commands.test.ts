import { describe, expect, it } from "vitest";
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

function refund(t: Instance, orderId: string, amount: string, merchantRefundId: string) {
	return t.http("POST", `/gcc-payments/admin/orders/${orderId}/refund`, {
		body: { totalAmount: { amount, currency: "SAR" }, merchantRefundId },
		headers: t.adminHeaders,
	});
}

function reconcile(t: Instance, orderId: string) {
	return t.http("POST", `/gcc-payments/admin/orders/${orderId}/reconcile`, {
		headers: t.adminHeaders,
	});
}

/** Resolves the order's pending command for `merchantRefundId` by its command ID. */
function resolveCommand(
	t: Instance,
	orderId: string,
	orderReferenceId: string,
	merchantRefundId: string,
	outcome: "applied" | "not_applied",
) {
	const entry = commands(t, orderReferenceId).find(
		(candidate) => candidate.state === "pending" && candidate.reference === merchantRefundId,
	);
	return t.http("POST", `/gcc-payments/admin/orders/${orderId}/resolve-command`, {
		body: { commandId: entry?.id, outcome },
		headers: t.adminHeaders,
	});
}

function commands(t: Instance, orderReferenceId: string) {
	return JSON.parse(String(t.orderRow(orderReferenceId).moneyCommands ?? "[]")) as Array<
		Record<string, unknown>
	>;
}

function ageCommands(t: Instance, orderReferenceId: string, ms?: number) {
	t.ageCommands(orderReferenceId, ms);
}

async function instance(
	options: FakeProviderOptions & { refundIds?: "moyasar" | "tap" } = {},
): Promise<Instance> {
	const gateway = new FakeGateway();
	if (options.refundIds) gateway.refundIds = options.refundIds;
	return makeInstance({ gateway, providers: { fake: fakeProvider("fake", gateway, options) } });
}

/** Makes the order due for the sweeper now, skipping the backoff an earlier pass applied. */
function makeDue(t: Instance, orderReferenceId: string) {
	t.orderRow(orderReferenceId).nextReconcileAt = new Date(Date.now() - 1000);
}

/** A refund the provider recorded from its dashboard: no reference and no request key of ours. */
function dashboardRefund(t: Instance, providerOrderId: string, amountMinor: number) {
	t.gateway.order(providerOrderId).operations.push({
		id: t.gateway.next("re_dash"),
		kind: "refunded",
		amountMinor,
		currency: "SAR",
		state: "succeeded",
	});
}

describe("a refund after a failed one under Moyasar's naming (finding 3, Neon A)", () => {
	it("reserves a new dispatch under its own native ID, and fires its callbacks", async () => {
		const t = await instance({ refundIds: "moyasar", capabilities: { multipleRefunds: false } });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "reuse" });
		const refundId = `pay_${providerOrderId}:refund`;
		t.gateway.refundMode = "pending";
		expect((await refund(t, providerOrderId, "60.00", "r-1")).body).toMatchObject({
			refundId,
			state: "pending",
		});
		t.gateway.settleRefund(providerOrderId, refundId, "failed");
		await reconcile(t, providerOrderId);
		expect(t.orderRow("reuse")).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 0,
		});
		// A new request: the provider names its refund apart from the failed one, pending again.
		const second = await refund(t, providerOrderId, "60.00", "r-2");
		expect(second.body).toMatchObject({ state: "pending", amountMinor: 6000 });
		const secondId = String(second.body.refundId);
		expect(secondId).not.toBe(refundId);
		expect(t.orderRow("reuse")).toMatchObject({ pendingRefundAmountMinor: 6000 });
		const order = await t.http("GET", `/gcc-payments/admin/orders/${providerOrderId}`, {
			headers: t.adminHeaders,
		});
		expect(order.body).toMatchObject({ pendingRefundAmountMinor: 6000, refundable: null });
		// The open attempt uses the single-refund allowance.
		const third = await refund(t, providerOrderId, "10.00", "r-3");
		expect(third.body.code).toBe("REFUND_LIMIT_REACHED");
		t.gateway.settleRefund(providerOrderId, secondId, "succeeded");
		await reconcile(t, providerOrderId);
		expect(t.orderRow("reuse")).toMatchObject({
			refundedAmountMinor: 6000,
			pendingRefundAmountMinor: 0,
			status: "partially_refunded",
		});
		const ids = (type: "onRefundPending" | "onRefundFailed" | "onRefunded") =>
			t.callbacksOf(type).map((c) => c.ctx.callbackId);
		expect(ids("onRefundPending")).toHaveLength(2);
		expect(new Set(ids("onRefundPending")).size).toBe(2);
		expect(ids("onRefundFailed")).toHaveLength(1);
		expect(ids("onRefunded")).toHaveLength(1);
	});

	it("leaves 4000 refundable while a second attempt carries 6000", async () => {
		const t = await instance({ refundIds: "moyasar" });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "reuse-multi" });
		const refundId = `pay_${providerOrderId}:refund`;
		t.gateway.refundMode = "pending";
		await refund(t, providerOrderId, "60.00", "r-1");
		t.gateway.settleRefund(providerOrderId, refundId, "failed");
		await reconcile(t, providerOrderId);
		expect((await refund(t, providerOrderId, "60.00", "r-2")).body.refundId).not.toBe(refundId);
		const over = await refund(t, providerOrderId, "50.00", "r-3");
		expect(over.body.code).toBe("REFUND_EXCEEDS_CAPTURED");
		expect(String(over.body.message)).toContain("4000");
	});

	it("does not reopen a failed refund from a stale read of its own earlier attempt", async () => {
		const t = await instance({ refundIds: "moyasar" });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "reuse-stale" });
		const refundId = `pay_${providerOrderId}:refund`;
		t.gateway.refundMode = "pending";
		await refund(t, providerOrderId, "60.00", "r-1");
		t.gateway.settleRefund(providerOrderId, refundId, "failed");
		await reconcile(t, providerOrderId);
		// A lagging replica still reports the first attempt as pending.
		t.gateway.snapshotOverrides.push((state) => ({
			...state,
			status: "fully_captured",
			operations: (state.operations ?? []).map((op) =>
				op.id === refundId ? { ...op, amountMinor: 6000, state: "pending" as const } : op,
			),
		}));
		await reconcile(t, providerOrderId);
		expect(t.orderRow("reuse-stale")).toMatchObject({ pendingRefundAmountMinor: 0 });
		expect(t.callbacksOf("onRefundPending")).toHaveLength(1);
	});

	it("counts a settled refund once however often its native ID is reported", async () => {
		const t = await instance({ refundIds: "moyasar" });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "reuse-dupe" });
		await refund(t, providerOrderId, "60.00", "r-1");
		const refundId = `pay_${providerOrderId}:refund`;
		for (let i = 0; i < 3; i++)
			await t.webhook({ type: "refund", orderId: providerOrderId, refundId, amountMinor: 6000 });
		await reconcile(t, providerOrderId);
		expect(t.orderRow("reuse-dupe")).toMatchObject({ refundedAmountMinor: 6000 });
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});
});

describe("refund attribution by identity only (findings 4, 5)", () => {
	it("persists the command's identity before dispatch and schedules its recovery", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "ident" });
		t.gateway.refundMode = "dropped";
		const lost = await refund(t, providerOrderId, "30.00", "r-1");
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		const [entry] = commands(t, "ident");
		expect(entry).toMatchObject({
			state: "pending",
			operation: "refund",
			reference: "r-1",
			providerOrderId,
			amountMinor: 3000,
			currency: "SAR",
			requestKey: expect.stringMatching(/^gccp-/),
			reservedAt: expect.any(Number),
		});
		expect(t.orderRow("ident").nextReconcileAt).toBeInstanceOf(Date);
	});

	it("never takes a same-amount dashboard refund as proof that a lost command landed", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "same-amount" });
		t.gateway.refundMode = "dropped";
		await refund(t, providerOrderId, "30.00", "r-1");
		dashboardRefund(t, providerOrderId, 3000);
		await reconcile(t, providerOrderId);
		// The dashboard refund is money and is recorded; the command stays unresolved.
		expect(t.orderRow("same-amount")).toMatchObject({ refundedAmountMinor: 3000 });
		expect(commands(t, "same-amount")[0]).toMatchObject({ state: "pending" });
		t.gateway.refundMode = "succeeded";
		const early = await refund(t, providerOrderId, "30.00", "r-1");
		expect(early.status).toBe(409);
		expect(early.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		// Past the grace the lookup still finds nothing, but this provider takes several refunds and
		// has no replay window: re-sending could refund twice, so only an operator can decide.
		ageCommands(t, "same-amount");
		const late = await refund(t, providerOrderId, "30.00", "r-1");
		expect(late.status).toBe(409);
		expect(String(late.body.message)).toMatch(/operator/);
		expect(t.gateway.callsOf("refund")).toHaveLength(1);
		expect(t.orderRow("same-amount")).toMatchObject({ refundedAmountMinor: 3000 });
	});

	it("without a refund lookup, keeps the command unresolved instead of guessing", async () => {
		const t = await instance({ without: ["findRefund"] });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "no-lookup" });
		t.gateway.refundMode = "dropped";
		await refund(t, providerOrderId, "30.00", "r-1");
		dashboardRefund(t, providerOrderId, 3000);
		ageCommands(t, "no-lookup");
		t.gateway.refundMode = "succeeded";
		const retry = await refund(t, providerOrderId, "30.00", "r-1");
		expect(retry.status).toBe(409);
		expect(retry.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		const swept = await t.sweep();
		expect(swept.commands).toEqual({ settled: 0, unresolved: 1 });
		expect(commands(t, "no-lookup")[0]).toMatchObject({ state: "pending" });
		expect(t.gateway.callsOf("refund")).toHaveLength(1);
	});

	it("proves a lost command from the provider's record of its reference", async () => {
		const t = await instance({ without: ["findRefund"] });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "by-ref" });
		t.gateway.refundMode = "lost";
		await refund(t, providerOrderId, "30.00", "r-1");
		const swept = await t.sweep();
		expect(swept.commands.unresolved).toBe(0);
		expect(commands(t, "by-ref")[0]).toMatchObject({ state: "completed" });
		expect(t.orderRow("by-ref")).toMatchObject({ refundedAmountMinor: 3000 });
	});

	it("replays the identical request inside the provider's idempotency window", async () => {
		const t = await instance({
			without: ["findRefund"],
			capabilities: { replayableRefundWindowMs: 24 * 3_600_000 },
		});
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "replay" });
		t.gateway.refundMode = "dropped";
		await refund(t, providerOrderId, "30.00", "r-1");
		t.gateway.refundMode = "succeeded";
		ageCommands(t, "replay");
		const retry = await refund(t, providerOrderId, "30.00", "r-1");
		expect(retry.status).toBe(200);
		const [first, second] = t.gateway.callsOf("refund").map((call) => call.args[1]);
		expect(second).toEqual(first);
	});

	it("never lets the sweeper release a reservation on inconclusive evidence", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "inconclusive" });
		t.gateway.refundMode = "dropped";
		await refund(t, providerOrderId, "30.00", "r-1");
		t.gateway.refundLookup = "inconclusive";
		ageCommands(t, "inconclusive");
		expect((await t.sweep()).commands).toEqual({ settled: 0, unresolved: 1 });
		makeDue(t, "inconclusive");
		expect((await t.sweep()).commands).toEqual({ settled: 0, unresolved: 1 });
		expect(commands(t, "inconclusive")).toHaveLength(1);
		// A different refund is still blocked while this one is unresolved.
		t.gateway.refundMode = "succeeded";
		expect((await refund(t, providerOrderId, "10.00", "r-2")).status).toBe(409);
	});

	it("P2: never releases a command the provider reports absent; an operator resolves it", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "absent" });
		t.gateway.refundMode = "dropped";
		await refund(t, providerOrderId, "30.00", "r-1");
		expect((await t.sweep()).commands.unresolved).toBe(1);
		ageCommands(t, "absent", 30 * 86_400_000);
		makeDue(t, "absent");
		// However long ago it was sent, `absent` frees nothing and sends nothing.
		expect((await t.sweep()).commands).toEqual({ settled: 0, unresolved: 1 });
		expect(commands(t, "absent")).toEqual([expect.objectContaining({ state: "pending" })]);
		expect(t.gateway.callsOf("refund")).toHaveLength(1);
		const resolved = await resolveCommand(t, providerOrderId, "absent", "r-1", "not_applied");
		expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
		expect(resolved.body).toMatchObject({ command: "released", outcome: "not_applied" });
		expect(commands(t, "absent")).toEqual([expect.objectContaining({ state: "released" })]);
		t.gateway.refundMode = "succeeded";
		expect((await refund(t, providerOrderId, "30.00", "r-1")).status).toBe(200);
		expect(t.orderRow("absent")).toMatchObject({ refundedAmountMinor: 3000 });
	});

	it("settles a lost command the provider finds by request key, from the sweeper", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "found" });
		t.gateway.refundMode = "lost";
		await refund(t, providerOrderId, "30.00", "r-1");
		const swept = await t.sweep();
		expect(swept.commands).toEqual({ settled: 1, unresolved: 0 });
		expect(t.orderRow("found")).toMatchObject({ refundedAmountMinor: 3000 });
		const replay = await refund(t, providerOrderId, "30.00", "r-1");
		expect(replay.body).toMatchObject({ amountMinor: 3000, state: "succeeded" });
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("reports throttling as PROVIDER_RATE_LIMITED and frees the reference", async () => {
		const t = await instance();
		t.gateway.rejectsRepeatedRefundAmount = true;
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "throttled" });
		t.gateway.refundMode = "rateLimited";
		const limited = await refund(t, providerOrderId, "30.00", "r-1");
		expect(limited.status).toBe(429);
		expect(limited.body.code).toBe("PROVIDER_RATE_LIMITED");
		expect(commands(t, "throttled")).toHaveLength(0);
		t.gateway.refundMode = "succeeded";
		expect((await refund(t, providerOrderId, "30.00", "r-1")).status).toBe(200);
	});

	it("never infers a duplicate-amount refusal the provider did not report", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "no-infer" });
		await refund(t, providerOrderId, "20.00", "r-1");
		t.gateway.refundMode = "dropped";
		const lost = await refund(t, providerOrderId, "20.00", "r-2");
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(commands(t, "no-infer").some((entry) => entry.state === "pending")).toBe(true);
	});
});

describe("command completion races (bnpl fault-injection ports)", () => {
	it("recovers a refund the provider accepted when the local commit failed, without a second dispatch", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "commit-fail" });
		const ctx = await t.auth.$context;
		const adapter = ctx.adapter as unknown as Record<string, (...args: unknown[]) => unknown>;
		const increment = adapter.incrementOne?.bind(adapter);
		if (!increment) throw new Error("adapter has no incrementOne");
		let armed = false;
		adapter.incrementOne = async (...args: unknown[]) => {
			if (armed) {
				armed = false;
				throw new Error("connection reset during commit");
			}
			return increment(...args);
		};
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		const send = provider.refund.bind(provider);
		provider.refund = async (...args) => {
			const result = await send(...args);
			armed = true;
			return result;
		};
		const failed = await refund(t, providerOrderId, "30.00", "r-1");
		expect(failed.status).toBeGreaterThanOrEqual(500);
		expect(t.orderRow("commit-fail")).toMatchObject({ refundedAmountMinor: 0 });
		const retry = await refund(t, providerOrderId, "30.00", "r-1");
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({ amountMinor: 3000, state: "succeeded" });
		expect(t.gateway.callsOf("refund")).toHaveLength(1);
		expect(t.orderRow("commit-fail")).toMatchObject({ refundedAmountMinor: 3000 });
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("keeps the command's result when a webhook applies the refund before the command settles", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "webhook-first" });
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		const send = provider.refund.bind(provider);
		provider.refund = async (...args) => {
			const result = await send(...args);
			await t.webhook({ type: "refund", orderId: providerOrderId, refundId: result.refundId });
			return result;
		};
		const res = await refund(t, providerOrderId, "30.00", "r-1");
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ amountMinor: 3000, state: "succeeded" });
		expect(t.orderRow("webhook-first")).toMatchObject({
			refundedAmountMinor: 3000,
			pendingRefundAmountMinor: 0,
		});
		expect(commands(t, "webhook-first")).toEqual([expect.objectContaining({ state: "completed" })]);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		const replay = await refund(t, providerOrderId, "30.00", "r-1");
		expect(replay.body).toEqual(res.body);
	});

	it("answers a concurrent retry with the winner's saved result", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "winner" });
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		const send = provider.refund.bind(provider);
		let retried: Awaited<ReturnType<typeof refund>> | undefined;
		provider.refund = async (...args) => {
			const result = await send(...args);
			// The first worker stalls after dispatch; a retry finds the refund by request key and
			// completes the command first.
			retried = await refund(t, providerOrderId, "30.00", "r-1");
			return { ...result, raw: { stalled: true } };
		};
		const first = await refund(t, providerOrderId, "30.00", "r-1");
		expect(retried?.status).toBe(200);
		// The stalled worker's settlement answers with the saved result and records nothing twice.
		expect(first.status).toBe(200);
		expect(first.body).toEqual(retried?.body);
		expect(t.orderRow("winner")).toMatchObject({ refundedAmountMinor: 3000 });
		expect(t.gateway.callsOf("refund")).toHaveLength(1);
		expect(t.gateway.callsOf("findRefund")).toHaveLength(1);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		const replay = await refund(t, providerOrderId, "30.00", "r-1");
		expect(replay.body).toEqual(first.body);
	});
});

describe("voids and cancels (Neon C, finding 8)", () => {
	it("gives onVoided the amount when the snapshot reports the void only through its status", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "void-amount" });
		t.gateway.snapshotOverrides.push(({ voidedAmountMinor: _voided, ...state }) => ({
			...state,
			operations: (state.operations ?? []).filter((op) => op.kind !== "voided"),
		}));
		const res = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/void`, {
			body: {},
			headers: t.adminHeaders,
		});
		expect(res.status).toBe(200);
		const [voided] = t.callbacksOf("onVoided");
		expect(voided?.ctx.event).toMatchObject({
			voidId: `pay_${providerOrderId}:void`,
			amountMinor: 10000,
		});
		expect(t.orderRow("void-amount")).toMatchObject({ voidedAmountMinor: 10000 });
		await reconcile(t, providerOrderId);
		expect(t.callbacksOf("onVoided")).toHaveLength(1);
	});

	it("records the snapshot's own void once when it is reported alongside the command result", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "void-once" });
		await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/void`, {
			body: {},
			headers: t.adminHeaders,
		});
		expect(t.orderRow("void-once")).toMatchObject({ voidedAmountMinor: 10000, status: "voided" });
		expect(t.callbacksOf("onVoided").map((c) => c.ctx.event)).toEqual([
			expect.objectContaining({ amountMinor: 10000 }),
		]);
	});

	it("settles a void whose response was lost once a read proves it, from the sweeper", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "void-lost" });
		const provider = t.providers.fake;
		if (!provider?.voidPayment) throw new Error("no void");
		const send = provider.voidPayment.bind(provider);
		provider.voidPayment = async (...args) => {
			await send(...args);
			throw new Error("socket hang up");
		};
		const lost = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/void`, {
			body: {},
			headers: t.adminHeaders,
		});
		expect(lost.status).toBeGreaterThanOrEqual(409);
		expect(commands(t, "void-lost")[0]).toMatchObject({
			state: "pending",
			operation: "void",
			providerOrderId,
		});
		await t.sweep();
		expect(commands(t, "void-lost")[0]).toMatchObject({ state: "completed" });
		expect(t.orderRow("void-lost")).toMatchObject({ status: "voided", voidedAmountMinor: 10000 });
	});
});

describe("recovery dispatch ownership (round 2)", () => {
	const REPLAYABLE = { capabilities: { replayableRefundWindowMs: 24 * 3_600_000 } };

	/** A refund whose request never reached the provider, aged past the grace period. */
	async function droppedRefund(t: Instance, orderReferenceId: string, amount = "30.00") {
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId });
		t.gateway.refundMode = "dropped";
		await refund(t, providerOrderId, amount, "r-1");
		ageCommands(t, orderReferenceId);
		t.gateway.refundMode = "succeeded";
		return providerOrderId;
	}

	it("A1: two admin retries that both read absent dispatch the replay once", async () => {
		const t = await instance(REPLAYABLE);
		const providerOrderId = await droppedRefund(t, "two-retries");
		const provider = t.providers.fake;
		if (!provider?.findRefund) throw new Error("no refund lookup");
		const lookup = provider.findRefund.bind(provider);
		// Both retries read "absent" before either claims the dispatch.
		const bothRead = deferred();
		let arrivals = 0;
		provider.findRefund = async (...args) => {
			const evidence = await lookup(...args);
			if (++arrivals === 2) bothRead.resolve();
			await bothRead.promise;
			return evidence;
		};
		const results = await Promise.all([
			refund(t, providerOrderId, "30.00", "r-1"),
			refund(t, providerOrderId, "30.00", "r-1"),
		]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(results.find((r) => r.status === 409)?.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(t.gateway.callsOf("refund")).toHaveLength(2);
		const sent = t.gateway.order(providerOrderId).operations.filter((o) => o.kind === "refunded");
		expect(sent).toHaveLength(1);
		expect(t.orderRow("two-retries").refundedAmountMinor).toBe(3000);
	});

	it("A2: the sweeper keeps the reservation while a recovery dispatch is in flight", async () => {
		const t = await instance(REPLAYABLE);
		const providerOrderId = await droppedRefund(t, "in-flight");
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		const send = provider.refund.bind(provider);
		const started = deferred();
		const finish = deferred();
		provider.refund = async (...args) => {
			started.resolve();
			await finish.promise;
			return send(...args);
		};
		const retry = refund(t, providerOrderId, "30.00", "r-1");
		await started.promise;
		makeDue(t, "in-flight");
		const swept = await t.sweep();
		finish.resolve();
		const response = await retry;
		expect(swept.commands).toMatchObject({ settled: 0, unresolved: 1 });
		expect(response.status).toBe(200);
		expect(t.gateway.callsOf("refund")).toHaveLength(2);
		expect(t.orderRow("in-flight").refundedAmountMinor).toBe(3000);
	});

	it("A6/I2: never re-sends a refund the latest balance no longer supports, and keeps it reserved", async () => {
		const t = await instance(REPLAYABLE);
		const providerOrderId = await droppedRefund(t, "balance-moved", "80.00");
		// While the command was unresolved, the merchant refunded 60.00 from the dashboard.
		t.gateway.order(providerOrderId).operations.push({
			id: "external",
			kind: "refunded",
			state: "succeeded",
			amountMinor: 6000,
			currency: "SAR",
		});
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(t.orderRow("balance-moved").refundedAmountMinor).toBe(6000);
		const retry = await refund(t, providerOrderId, "80.00", "r-1");
		expect(retry.status).toBe(409);
		expect(retry.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(String(retry.body.message)).toMatch(/no longer supports/);
		// Read-only: the earlier dispatch is still unproven, so the command keeps its reservation.
		expect(t.gateway.callsOf("refund")).toHaveLength(1);
		expect(commands(t, "balance-moved")).toEqual([expect.objectContaining({ state: "pending" })]);
		makeDue(t, "balance-moved");
		expect((await t.sweep()).commands).toMatchObject({ unresolved: 1 });
		expect(t.gateway.callsOf("refund")).toHaveLength(1);
	});

	it("replays inside the idempotency window even when the lookup answers absent", async () => {
		const t = await instance(REPLAYABLE);
		const providerOrderId = await droppedRefund(t, "window-absent");
		const retry = await refund(t, providerOrderId, "30.00", "r-1");
		expect(retry.status).toBe(200);
		const [first, second] = t.gateway.callsOf("refund").map((call) => call.args[1]);
		// The same request key: if the first send did land, the provider deduplicates it.
		expect(second).toEqual(first);
	});

	it("P3: the sweeper replays a lost refund inside the idempotency window, once", async () => {
		const t = await instance(REPLAYABLE);
		const providerOrderId = await droppedRefund(t, "window-sweep");
		makeDue(t, "window-sweep");
		expect((await t.sweep()).commands).toEqual({ settled: 1, unresolved: 0 });
		makeDue(t, "window-sweep");
		await t.sweep();
		expect(t.gateway.callsOf("refund")).toHaveLength(2);
		expect(t.orderRow("window-sweep")).toMatchObject({ refundedAmountMinor: 3000 });
		expect((await refund(t, providerOrderId, "30.00", "r-1")).body).toMatchObject({
			state: "succeeded",
			amountMinor: 3000,
		});
	});
});

describe("a stale read beside a newer refund (round 2)", () => {
	it("A3: a read that saw only the failed first refund cannot release the second one", async () => {
		const gateway = new FakeGateway();
		gateway.refundIds = "moyasar";
		gateway.refundMode = "pending";
		const provider = fakeProvider("fake", gateway);
		const t = await makeInstance({ gateway, providers: { fake: provider } });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "generations" });
		const first = await refund(t, providerOrderId, "30.00", "r-1");
		const refundId = String(first.body.refundId);
		gateway.settleRefund(providerOrderId, refundId, "failed");
		await t.webhook({ type: "refund", orderId: providerOrderId, refundId });
		// Hold a snapshot read that saw only the failed first refund.
		const read = provider.fetchOrder.bind(provider);
		const started = deferred();
		const finish = deferred();
		provider.fetchOrder = async (...args) => {
			const snapshot = await read(...args);
			started.resolve();
			await finish.promise;
			provider.fetchOrder = read;
			return snapshot;
		};
		const stale = t.webhook({ type: "updated", orderId: providerOrderId });
		await started.promise;
		// The second refund has its own native ID; the stale read knows nothing about it.
		const second = await refund(t, providerOrderId, "40.00", "r-2");
		expect(second.status).toBe(200);
		expect(second.body.refundId).not.toBe(refundId);
		expect(t.orderRow("generations").pendingRefundAmountMinor).toBe(4000);
		finish.resolve();
		await stale;
		expect(t.orderRow("generations").pendingRefundAmountMinor).toBe(4000);
	});
});

describe("unknown refunds settled by request identity", () => {
	function refundRecord(t: Instance, orderReferenceId: string) {
		const [record] = refundEntries(t.orderRow(orderReferenceId));
		if (!record) throw new Error("no refund record");
		return record;
	}

	/** Rewrites the order's refund entries, as a provider read without our identity leaves them. */
	function editRecords(
		t: Instance,
		orderReferenceId: string,
		edit: (record: Record<string, unknown> & { request?: Record<string, unknown> }) => void,
	) {
		const row = t.orderRow(orderReferenceId);
		const ledger = JSON.parse(String(row.appliedOperations)) as {
			entries: Record<string, Record<string, unknown> & { kind: string }>;
		};
		for (const entry of Object.values(ledger.entries)) if (entry.kind === "refunded") edit(entry);
		row.appliedOperations = JSON.stringify(ledger);
	}

	/** A Moyasar-style refund the provider keeps reporting `unknown`. */
	async function unknownRefund(orderReferenceId: string, options: { logs?: string[] } = {}) {
		const gateway = new FakeGateway();
		gateway.refundIds = "moyasar";
		gateway.refundMode = "pending";
		const provider = fakeProvider("fake", gateway, { capabilities: { multipleRefunds: false } });
		const t = await makeInstance({
			gateway,
			providers: { fake: provider },
			...(options.logs
				? {
						auth: {
							logger: {
								level: "info" as const,
								log: (_level: string, message: string) => void options.logs?.push(message),
							},
						},
					}
				: {}),
		});
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId });
		const first = await refund(t, providerOrderId, "30.00", "r-1");
		const refundId = String(first.body.refundId);
		gateway.settleRefund(providerOrderId, refundId, "unknown");
		await reconcile(t, providerOrderId);
		expect(refundRecord(t, orderReferenceId)).toMatchObject({
			state: "unknown",
			amountMinor: 3000,
			request: { reference: "r-1" },
		});
		return { t, gateway, provider, providerOrderId, refundId };
	}

	it("P2: keeps an unknown refund reserved when findRefund reports the request absent", async () => {
		const logs: string[] = [];
		const { t, gateway, providerOrderId, refundId } = await unknownRefund("absent", { logs });
		// The provider has no record of the request under its key.
		gateway.order(providerOrderId).refundKeys.delete(refundId);
		await reconcile(t, providerOrderId);
		expect(t.orderRow("absent")).toMatchObject({
			pendingRefundAmountMinor: 3000,
			refundedAmountMinor: 0,
		});
		expect(refundRecord(t, "absent")).toMatchObject({ state: "unknown" });
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
		expect(logs.some((message) => message.includes("stays unknown and reserved (absent)"))).toBe(
			true,
		);
	});

	it("P2: releases an unknown refund once the provider reports it failed", async () => {
		const { t, gateway, providerOrderId, refundId } = await unknownRefund("reported-failed");
		gateway.settleRefund(providerOrderId, refundId, "failed");
		await reconcile(t, providerOrderId);
		expect(t.orderRow("reported-failed")).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 0,
		});
		expect(t.callbacksOf("onRefundFailed").map((c) => c.ctx.event)).toEqual([
			expect.objectContaining({ amountMinor: 3000 }),
		]);
	});

	it("settles an unknown refund that findRefund finds by its request key", async () => {
		const { t, gateway, provider, providerOrderId, refundId } = await unknownRefund("found");
		const find = provider.findRefund?.bind(provider);
		if (!find) throw new Error("fake provider has no findRefund");
		// The refund list still says unknown; the lookup by request key sees it succeeded.
		provider.findRefund = async (...args) => {
			const answer = await find(...args);
			return answer.status === "found"
				? { status: "found", operation: { ...answer.operation, state: "succeeded" } }
				: answer;
		};
		expect(gateway.order(providerOrderId).refundKeys.has(refundId)).toBe(true);
		await reconcile(t, providerOrderId);
		expect(t.orderRow("found")).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 3000,
		});
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("keeps the refund unknown while findRefund is inconclusive", async () => {
		const { t, gateway, providerOrderId } = await unknownRefund("inconclusive");
		gateway.refundLookup = "inconclusive";
		await reconcile(t, providerOrderId);
		expect(t.orderRow("inconclusive")).toMatchObject({ pendingRefundAmountMinor: 3000 });
		expect(refundRecord(t, "inconclusive")).toMatchObject({ state: "unknown" });
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
	});

	it("leaves a record written without a request identity unknown for an operator, and says so", async () => {
		const logs: string[] = [];
		const { t, gateway, providerOrderId } = await unknownRefund("legacy", { logs });
		editRecords(t, "legacy", (record) => {
			delete record.request;
		});
		const lookups = gateway.callsOf("findRefund").length;
		await reconcile(t, providerOrderId);
		expect(gateway.callsOf("findRefund")).toHaveLength(lookups);
		expect(t.orderRow("legacy")).toMatchObject({ pendingRefundAmountMinor: 3000 });
		expect(refundRecord(t, "legacy")).toMatchObject({ state: "unknown" });
		expect(logs.some((message) => message.includes("no recorded request identity"))).toBe(true);
	});
});

describe("a refund the provider answers as failed", () => {
	it("settles a failed result with amount 0 as not applied, failing an open record once", async () => {
		const t = await instance({ refundIds: "moyasar" });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "failed-zero" });
		const refundId = `pay_${providerOrderId}:refund`;
		// A refund the provider recorded without our identity, still open: reserved by a read.
		t.gateway.order(providerOrderId).operations.push({
			id: refundId,
			kind: "refunded",
			amountMinor: 2000,
			currency: "SAR",
			state: "pending",
		});
		await reconcile(t, providerOrderId);
		expect(t.orderRow("failed-zero")).toMatchObject({ pendingRefundAmountMinor: 2000 });
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		provider.refund = async () => ({
			refundId,
			providerOrderId,
			amountMinor: 0,
			state: "failed",
			operations: [
				{ id: refundId, kind: "refunded", amountMinor: 0, currency: "SAR", state: "failed" },
			],
			raw: {},
		});
		const res = await refund(t, providerOrderId, "30.00", "r-1");
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body).toMatchObject({ refundId, state: "failed", amountMinor: 3000 });
		expect(commands(t, "failed-zero")).toEqual([expect.objectContaining({ state: "completed" })]);
		// The provider says that refund failed: what was reserved for it is released, once.
		expect(t.orderRow("failed-zero")).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 0,
		});
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(1);
		expect(t.callbacksOf("onRefundFailed")[0]?.ctx.event).toMatchObject({ amountMinor: 2000 });
		expect((await refund(t, providerOrderId, "30.00", "r-1")).body).toEqual(res.body);
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(1);
	});

	it("keeps a failed result for another provider order pending", async () => {
		const t = await instance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "failed-other" });
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		provider.refund = async () => ({
			refundId: "re_x",
			providerOrderId: "someone-else",
			amountMinor: 0,
			state: "failed",
			raw: {},
		});
		const res = await refund(t, providerOrderId, "30.00", "r-1");
		expect(res.status).toBe(409);
		expect(res.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(commands(t, "failed-other")).toEqual([expect.objectContaining({ state: "pending" })]);
	});
});

describe("an unknown refund outcome answers 409 on every path", () => {
	it("answers 409 for a first dispatch that throws, and the same 409 on recovery", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "unknown-409" });
		t.gateway.refundMode = "dropped";
		const first = await refund(t, providerOrderId, "30.00", "r-1");
		expect(first.status).toBe(409);
		expect(first.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		const retry = await refund(t, providerOrderId, "30.00", "r-1");
		expect(retry.status).toBe(409);
		expect(retry.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	});

	it("answers 409 for a provider error that does not prove a refusal", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "unknown-5xx" });
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		provider.refund = async () => {
			throw new PaymentProviderError("fake", "upstream timeout", { status: 504 });
		};
		const res = await refund(t, providerOrderId, "30.00", "r-1");
		expect(res.status).toBe(409);
		expect(res.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(String(res.body.message)).toContain("upstream timeout");
	});
});
