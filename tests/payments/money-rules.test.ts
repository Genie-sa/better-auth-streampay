/**
 * Regression tests for the money rules P1–P6 in `docs/payments-design.md`, and the round-3 review
 * findings they close. Each `describe` names the rule it pins down.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaymentRefundArgs } from "../../src/payments/core/types";
import { commandInputHash, deriveIdempotencyKey } from "../../src/payments/plugins/command-input";
import { type OrderRecord, refundableMinor } from "../../src/payments/plugins/order";
import { safeResend } from "../../src/payments/plugins/refund-command";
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

const HOUR = 3_600_000;
const REPLAYABLE: FakeProviderOptions = { capabilities: { replayableRefundWindowMs: 24 * HOUR } };
const SINGLE_REFUND: FakeProviderOptions = { capabilities: { multipleRefunds: false } };
const quiet = { logger: { info() {}, warn() {}, error() {} } };

afterEach(() => {
	vi.useRealTimers();
});

async function instance(options: FakeProviderOptions = {}): Promise<Instance> {
	const gateway = new FakeGateway();
	return makeInstance({ gateway, providers: { fake: fakeProvider("fake", gateway, options) } });
}

/**
 * A void reply that reports the payment voided without naming the reversal: the engine verifies it
 * from a read, so a failing read leaves the command pending. A reply naming the reversal is a fact
 * on its own and completes the command without a read (round 8, important 1).
 */
function unnamedVoidReplies(t: Instance): void {
	const fake = t.providers.fake;
	const send = fake?.voidPayment?.bind(fake);
	if (!fake || !send) throw new Error("no fake void");
	fake.voidPayment = async (...args) => {
		const reply = await send(...args);
		if (!reply) return reply;
		const { voidId: _voidId, amountMinor: _amountMinor, ...unnamed } = reply;
		return unnamed;
	};
}

function refund(t: Instance, orderId: string, amount: string, merchantRefundId: string) {
	return t.http("POST", `/gcc-payments/admin/orders/${orderId}/refund`, {
		body: { totalAmount: { amount, currency: "SAR" }, merchantRefundId },
		headers: t.adminHeaders,
	});
}

function resolve(t: Instance, orderId: string, body: Record<string, unknown>) {
	return t.http("POST", `/gcc-payments/admin/orders/${orderId}/resolve-command`, {
		body,
		headers: t.adminHeaders,
	});
}

function commands(t: Instance, orderReferenceId: string) {
	return JSON.parse(String(t.orderRow(orderReferenceId).moneyCommands ?? "[]")) as Array<
		Record<string, unknown> & { reservedAt: number; leaseUntil: number }
	>;
}

function makeDue(t: Instance, orderReferenceId: string) {
	t.orderRow(orderReferenceId).nextReconcileAt = new Date(Date.now() - 1000);
}

/** A paid order whose first refund request was lost before the provider saw it. */
async function lostRefund(t: Instance, orderReferenceId: string, amount = "30.00") {
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId });
	t.gateway.refundMode = "dropped";
	expect((await refund(t, providerOrderId, amount, "r-1")).body.code).toBe(
		"REFUND_OUTCOME_UNKNOWN",
	);
	t.gateway.refundMode = "succeeded";
	return providerOrderId;
}

describe("P1: elapsed time never settles money; a renewable lease fences each dispatch", () => {
	it("B4: keeps a refund dispatch that runs for minutes under its renewed lease", async () => {
		const t = await instance(REPLAYABLE);
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "slow" });
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		const send = provider.refund.bind(provider);
		const entered = deferred();
		const gate = deferred();
		provider.refund = async (...args) => {
			entered.resolve();
			await gate.promise;
			return send(...args);
		};
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		const sending = refund(t, providerOrderId, "30.00", "r-1");
		await entered.promise;
		await vi.advanceTimersByTimeAsync(3 * 60_000);
		expect(commands(t, "slow")[0]?.leaseUntil).toBeGreaterThan(Date.now());
		makeDue(t, "slow");
		// The sweeper neither releases nor re-sends a command whose owner is still sending it.
		expect((await t.sweep()).commands).toEqual({ settled: 0, unresolved: 1 });
		gate.resolve();
		expect((await sending).status).toBe(200);
		expect(t.gateway.callsOf("refund")).toHaveLength(1);
		expect(t.orderRow("slow")).toMatchObject({ refundedAmountMinor: 3000 });
	});

	it("ends the lease when the dispatch ends, so the in-flight grace starts from its end", async () => {
		const t = await instance();
		await lostRefund(t, "ended");
		const [entry] = commands(t, "ended");
		expect(entry?.leaseUntil).toBeLessThanOrEqual(Date.now());
		expect(entry?.leaseUntil).toBeGreaterThanOrEqual(entry?.reservedAt ?? Number.POSITIVE_INFINITY);
	});
});

describe("P2: a reservation is released only on proof that nothing landed", () => {
	it("re-reads after a refused re-send: a duplicate refusal means the first refund landed", async () => {
		const t = await instance(SINGLE_REFUND);
		t.gateway.rejectsRepeatedRefundAmount = true;
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "refused-dup" });
		t.gateway.refundMode = "lost";
		await refund(t, providerOrderId, "30.00", "r-1");
		t.gateway.refundMode = "succeeded";
		t.ageCommands("refused-dup");
		// The lookup lags once: it misses the refund the lost request created.
		const provider = t.providers.fake;
		const find = provider?.findRefund?.bind(provider);
		if (!provider || !find) throw new Error("no refund lookup");
		provider.findRefund = async () => {
			provider.findRefund = find;
			return { status: "absent" };
		};
		// So does the order read that verifies the balance before a re-send (round 12 B1): a read that
		// showed the refund would settle the command before any re-send.
		t.gateway.snapshotOverrides.push((s) => ({
			...s,
			refundedAmountMinor: 0,
			operations: s.operations?.filter((o) => o.kind !== "refunded") ?? [],
		}));
		const retry = await refund(t, providerOrderId, "30.00", "r-1");
		expect(retry.status, JSON.stringify(retry.body)).toBe(200);
		expect(t.gateway.callsOf("refund")).toHaveLength(2);
		// The refused re-send was followed by a fresh lookup, which found the first refund.
		expect(t.gateway.callsOf("findRefund")).toHaveLength(1);
		const native = t.gateway.order(providerOrderId).operations.filter((o) => o.kind === "refunded");
		expect(native).toHaveLength(1);
		expect(t.orderRow("refused-dup")).toMatchObject({ refundedAmountMinor: 3000 });
	});

	it("round 4 blocker: a refused re-send keeps the reservation even when a lookup finds nothing", async () => {
		const t = await instance(SINGLE_REFUND);
		const providerOrderId = await lostRefund(t, "refused-absent");
		t.ageCommands("refused-absent");
		t.gateway.refundMode = "reject";
		const refused = await refund(t, providerOrderId, "30.00", "r-1");
		expect(refused.status).toBe(409);
		expect(refused.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(refused.body.commandId).toBe(commands(t, "refused-absent")[0]?.id);
		expect(t.gateway.callsOf("findRefund")).toHaveLength(2);
		expect(commands(t, "refused-absent")).toEqual([expect.objectContaining({ state: "pending" })]);
		// The refusal said nothing about the first request, which lands after all.
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		t.gateway.refundMode = "succeeded";
		const [entry] = commands(t, "refused-absent");
		await provider.refund(
			providerOrderId,
			{
				totalAmount: { amount: "30.00", currency: "SAR" },
				merchantRefundId: "r-1",
				idempotencyKey: String(entry?.requestKey),
			},
			quiet,
		);
		t.ageCommands("refused-absent");
		expect((await refund(t, providerOrderId, "30.00", "r-1")).status).toBe(200);
		expect(t.orderRow("refused-absent")).toMatchObject({ refundedAmountMinor: 3000 });
		expect(
			t.gateway.order(providerOrderId).operations.filter((o) => o.kind === "refunded"),
		).toHaveLength(1);
	});

	it("round 4 blocker: a throttled re-send keeps the reservation; the first request lands later", async () => {
		const t = await instance(SINGLE_REFUND);
		const providerOrderId = await lostRefund(t, "throttled");
		t.ageCommands("throttled");
		t.gateway.refundMode = "rateLimited";
		const retry = await refund(t, providerOrderId, "30.00", "r-1");
		expect(retry.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(commands(t, "throttled")).toEqual([expect.objectContaining({ state: "pending" })]);
		// Nothing else can refund the money the first request may still move.
		t.gateway.refundMode = "succeeded";
		expect((await refund(t, providerOrderId, "10.00", "r-2")).body.code).toBe(
			"MONEY_COMMAND_CONFLICT",
		);
	});

	it("never releases on time passing: a refund that lands late is still recorded once", async () => {
		const t = await instance();
		const providerOrderId = await lostRefund(t, "late-land");
		t.ageCommands("late-land", 7 * 24 * HOUR);
		makeDue(t, "late-land");
		expect((await t.sweep()).commands).toMatchObject({ unresolved: 1 });
		// It landed after all, under its request key.
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		const [entry] = commands(t, "late-land");
		const landed = await provider.refund(
			providerOrderId,
			{
				totalAmount: { amount: "30.00", currency: "SAR" },
				merchantRefundId: "r-1",
				idempotencyKey: String(entry?.requestKey),
			},
			quiet,
		);
		makeDue(t, "late-land");
		expect((await t.sweep()).commands).toMatchObject({ settled: 1 });
		expect(t.orderRow("late-land")).toMatchObject({ refundedAmountMinor: 3000 });
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
		expect((await refund(t, providerOrderId, "30.00", "r-1")).body).toMatchObject({
			refundId: landed.refundId,
		});
	});
});

describe("P3: re-send only when a duplicate is impossible", () => {
	it("B1: the replay window runs from the first dispatch, and a replay never extends it", async () => {
		const t = await instance(REPLAYABLE);
		const providerOrderId = await lostRefund(t, "window");
		const [first] = commands(t, "window");
		if (!first) throw new Error("no command");
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(first.reservedAt + 23 * HOUR);
		t.gateway.refundMode = "dropped";
		// The replay at hour 23 is lost too.
		expect((await refund(t, providerOrderId, "30.00", "r-1")).body.code).toBe(
			"REFUND_OUTCOME_UNKNOWN",
		);
		expect(t.gateway.callsOf("refund")).toHaveLength(2);
		expect(commands(t, "window")[0]).toMatchObject({ reservedAt: first.reservedAt });
		vi.setSystemTime(first.reservedAt + 25 * HOUR);
		t.gateway.refundMode = "succeeded";
		const late = await refund(t, providerOrderId, "30.00", "r-1");
		expect(late.status).toBe(409);
		expect(String(late.body.message)).toMatch(/operator/);
		expect(t.gateway.callsOf("refund")).toHaveLength(2);
	});

	it("adapter blocker 1: Tap's replay closes at the first dispatch's deadline, with margin", () => {
		const { provider } = tapApi();
		expect(safeResend(provider, { reservedAt: HOUR }, 24 * HOUR)).toBe("replay");
		expect(safeResend(provider, { reservedAt: HOUR }, 25 * HOUR - 60_000)).toBeUndefined();
		expect(safeResend(provider, { reservedAt: HOUR }, 26 * HOUR)).toBeUndefined();
		expect(safeResend(moyasarApi().provider, { reservedAt: HOUR }, 100 * HOUR)).toBe(
			"single-refund",
		);
	});

	it("the sweeper re-sends a lost refund on a single-refund provider, once", async () => {
		const t = await instance(SINGLE_REFUND);
		const providerOrderId = await lostRefund(t, "single-sweep");
		t.ageCommands("single-sweep");
		makeDue(t, "single-sweep");
		expect((await t.sweep()).commands).toEqual({ settled: 1, unresolved: 0 });
		makeDue(t, "single-sweep");
		await t.sweep();
		expect(t.gateway.callsOf("refund")).toHaveLength(2);
		expect(t.orderRow("single-sweep")).toMatchObject({ refundedAmountMinor: 3000 });
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		expect((await refund(t, providerOrderId, "30.00", "r-1")).status).toBe(200);
	});

	it("sends nothing again for a void whose outcome is unknown unless the request is retried", async () => {
		const t = await instance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "void-sweep" });
		unnamedVoidReplies(t);
		t.gateway.fetchFailure = new Error("offline");
		const voided = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/void`, {
			body: {},
			headers: t.adminHeaders,
		});
		// The read that verifies the void failed: the void's own outcome is unknown.
		expect([voided.status, voided.body.code]).toEqual([409, "VOID_OUTCOME_UNKNOWN"]);
		expect(voided.body.commandId).toEqual(expect.any(String));
		t.gateway.fetchFailure = null;
		t.ageCommands("void-sweep");
		makeDue(t, "void-sweep");
		// The read proves the void landed and settles the command; nothing is sent.
		expect((await t.sweep()).commands).toMatchObject({ settled: 1 });
		expect(t.gateway.callsOf("voidPayment")).toHaveLength(1);
	});
});

describe("P4: a command's identity binds its target, body and key", () => {
	it("derives a different provider key for the same reference and body on another target", () => {
		const body = { merchantRefundId: "common", totalAmount: { amount: "2.00", currency: "SAR" } };
		const keyFor = (providerOrderId: string) =>
			deriveIdempotencyKey("refund", "ref", commandInputHash({ ...body, providerOrderId }));
		expect(keyFor("ord_a")).not.toBe(keyFor("ord_b"));
	});

	it("adapter #3: one reference on two orders is two refunds, each answering for itself", async () => {
		const t = await instance();
		const a = (await settledCheckout(t, { orderReferenceId: "p4-a" })).providerOrderId;
		const b = (await settledCheckout(t, { orderReferenceId: "p4-b" })).providerOrderId;
		const one = await refund(t, a, "20.00", "common");
		const two = await refund(t, b, "20.00", "common");
		expect([one.status, two.status]).toEqual([200, 200]);
		expect(two.body).toMatchObject({ providerOrderId: b });
		expect(two.body.refundId).not.toBe(one.body.refundId);
		const keys = t.gateway
			.callsOf("refund")
			.map((call) => (call.args[1] as PaymentRefundArgs).idempotencyKey);
		expect(new Set(keys).size).toBe(2);
	});

	it("B3: refuses a reference already used with another body or another target", async () => {
		const t = await instance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "p4-same" });
		expect((await refund(t, providerOrderId, "20.00", "r-1")).status).toBe(200);
		const changed = await refund(t, providerOrderId, "25.00", "r-1");
		expect(changed.status).toBe(409);
		expect(changed.body.code).toBe("MONEY_COMMAND_CONFLICT");
		// A pending entry recorded for another provider order never answers for this one.
		t.gateway.refundMode = "dropped";
		await refund(t, providerOrderId, "10.00", "r-2");
		const row = t.orderRow("p4-same");
		row.moneyCommands = JSON.stringify(
			commands(t, "p4-same").map((entry) =>
				entry.state === "pending" ? { ...entry, providerOrderId: "ord_elsewhere" } : entry,
			),
		);
		const retargeted = await refund(t, providerOrderId, "10.00", "r-2");
		expect(retargeted.status).toBe(409);
		expect(retargeted.body.code).toBe("MONEY_COMMAND_CONFLICT");
		expect(t.gateway.callsOf("refund")).toHaveLength(2);
	});
});

describe("P5: a snapshot completes a command only by identity; money is always recorded", () => {
	it("I5: keeps the request identity when a snapshot completes a lost refund", async () => {
		const t = await instance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "i5" });
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		const send = provider.refund.bind(provider);
		t.gateway.refundMode = "pending";
		provider.refund = async (...args) => {
			const result = await send(...args);
			t.gateway.settleRefund(providerOrderId, result.refundId, "unknown");
			throw new Error("response lost");
		};
		expect((await refund(t, providerOrderId, "30.00", "r-1")).body.code).toBe(
			"REFUND_OUTCOME_UNKNOWN",
		);
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(commands(t, "i5")[0]).toMatchObject({ state: "completed" });
		const [record] = refundEntries(t.orderRow("i5"));
		expect(record).toMatchObject({
			amountMinor: 3000,
			request: { key: expect.stringMatching(/^gccp-/), reference: "r-1" },
		});
	});

	it("adapter blocker 2: records different-amount money without attributing it (Moyasar)", async () => {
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
		await t.http("POST", "/gcc-payments/checkout", {
			body: { provider: "moyasar", orderReferenceId: "p5-moyasar" },
			headers: t.user,
		});
		const refresh = () =>
			t.http("GET", `/gcc-payments/orders/${api.lastId()}?refresh=true`, { headers: t.user });
		api.show("invoice-paid");
		await refresh();
		api.onRefund = () => {
			throw new TypeError("response unavailable");
		};
		const lost = await t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/refund`, {
			body: { merchantRefundId: "r3-local", totalAmount: { amount: "3.00", currency: "SAR" } },
			headers: t.adminHeaders,
		});
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		api.refundOnProvider(200);
		await refresh();
		expect(t.orderRow("p5-moyasar").refundedAmountMinor).toBe(200);
		const records = refundEntries(t.orderRow("p5-moyasar"));
		expect(records).toEqual([expect.not.objectContaining({ request: expect.anything() })]);
		expect(commands(t, "p5-moyasar")).toEqual([expect.objectContaining({ state: "pending" })]);
	});

	it("adapter #4: never completes a command from a refund recorded under another request key (Tap)", async () => {
		const api = tapApi();
		const t = await makeInstance({
			providers: { tap: api.provider },
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "10.50", currency: "SAR" },
					description: "Charge",
					customer: { email: "buyer@test.com", name: "Sara Ahmed" },
				}),
			},
		});
		await t.http("POST", "/gcc-payments/checkout", {
			body: { provider: "tap", orderReferenceId: "p5-tap" },
			headers: t.user,
		});
		api.show("charge-captured-sar");
		const refresh = () =>
			t.http("GET", `/gcc-payments/orders/${api.lastId()}?refresh=true`, { headers: t.user });
		await refresh();
		api.onRefund = () => {
			throw new TypeError("response unavailable");
		};
		const reply = await t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/refund`, {
			body: { totalAmount: { currency: "SAR", amount: "2.00" }, merchantRefundId: "r3" },
			headers: t.adminHeaders,
		});
		expect(reply.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		// The same merchant reference and amount, but another request's key.
		api.refundOnProvider(2, { merchant: "r3", idempotent: "another-command" });
		await refresh();
		expect(commands(t, "p5-tap")).toEqual([expect.objectContaining({ state: "pending" })]);
		expect(t.orderRow("p5-tap").refundedAmountMinor).toBe(200);
	});
});

describe("P6: an operator resolves a stuck money command by its ID", () => {
	/** The unresolved commands the admin order reports. */
	async function adminCommands(t: Instance, providerOrderId: string) {
		const order = await t.http("GET", `/gcc-payments/admin/orders/${providerOrderId}`, {
			headers: t.adminHeaders,
		});
		return order.body.commands as Array<Record<string, unknown> & { id: string }>;
	}

	it("lists the stuck command on the admin order, and names it on the 409", async () => {
		const t = await instance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "listed" });
		t.gateway.refundMode = "dropped";
		const lost = await refund(t, providerOrderId, "30.00", "r-1");
		const [listed] = await adminCommands(t, providerOrderId);
		expect(listed).toEqual({
			id: expect.any(String),
			operation: "refund",
			reference: "r-1",
			state: "pending",
			amountMinor: 3000,
			currency: "SAR",
			reservedAt: expect.any(String),
			inFlight: true,
		});
		expect(lost.body.commandId).toBe(listed?.id);
		const blocked = await refund(t, providerOrderId, "10.00", "r-2");
		expect(blocked.body).toMatchObject({ code: "MONEY_COMMAND_CONFLICT", commandId: listed?.id });
	});

	it("keeps an applied refund reserved and scheduled until a read records it", async () => {
		const t = await instance();
		const providerOrderId = await lostRefund(t, "applied");
		t.ageCommands("applied");
		// The operator found the refund on the dashboard, recorded without our identity.
		t.gateway.order(providerOrderId).operations.push({
			id: "re_dashboard",
			kind: "refunded",
			amountMinor: 3000,
			currency: "SAR",
			state: "succeeded",
		});
		const [stuck] = await adminCommands(t, providerOrderId);
		const body = { commandId: stuck?.id, outcome: "applied", refundId: "re_dashboard" };
		const resolved = await resolve(t, providerOrderId, body);
		expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
		expect(resolved.body).toMatchObject({
			resolved: true,
			commandId: stuck?.id,
			operation: "refund",
			reference: "r-1",
			outcome: "applied",
			command: "completed",
			// The read recorded the named refund and cleared the hold in the same write.
			order: { refundedAmountMinor: 3000, commands: [] },
		});
		// The operator's word moved no money; the provider read recorded it, once.
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		const retry = await refund(t, providerOrderId, "30.00", "r-1");
		expect(retry.body).toMatchObject({
			amountMinor: 3000,
			refundId: "re_dashboard",
			resolvedByOperator: true,
		});
		expect(t.gateway.callsOf("refund")).toHaveLength(1);
		// Repeating the resolution changes nothing; contradicting it is refused.
		expect((await resolve(t, providerOrderId, body)).body).toMatchObject({ command: "unchanged" });
		const contradicted = await resolve(t, providerOrderId, {
			commandId: stuck?.id,
			outcome: "not_applied",
		});
		expect(contradicted.status).toBe(409);
	});

	// On a single-refund provider (round 10 I5): there an applied hold that names no refund settles
	// on the payment's one refund under its reference. A multi-refund provider keeps the hold until
	// the operator names the refund or the command's key arrives (round10-engine.test.ts).
	it("round 4 blocker: an applied refund survives a read outage and settles on the next sweep", async () => {
		const t = await instance({ capabilities: { multipleRefunds: false } });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "needs-read" });
		t.gateway.refundMode = "lost";
		await refund(t, providerOrderId, "30.00", "refund-1");
		t.ageCommands("needs-read");
		t.gateway.fetchFailure = new Error("unavailable");
		t.gateway.refundLookup = "inconclusive";
		const [stuck] = await adminCommands(t, providerOrderId);
		const resolved = await resolve(t, providerOrderId, {
			commandId: stuck?.id,
			outcome: "applied",
		});
		expect(resolved.body).toMatchObject({
			command: "completed",
			order: { commands: [expect.objectContaining({ state: "awaiting_reconciliation" })] },
		});
		// The confirmed amount stays reserved, and the order stays due for a read. On a single-refund
		// provider the confirmed refund also uses the payment's one allowance.
		expect(t.orderRow("needs-read").nextReconcileAt).not.toBeNull();
		expect(refundableMinor(t.orderRow("needs-read") as unknown as OrderRecord)).toBe(7000);
		t.gateway.refundMode = "succeeded";
		expect((await refund(t, providerOrderId, "20.00", "refund-2")).body.code).toBe(
			"REFUND_LIMIT_REACHED",
		);
		t.gateway.fetchFailure = null;
		t.gateway.refundLookup = "complete";
		makeDue(t, "needs-read");
		expect((await t.sweep()).commands).toMatchObject({ settled: 1, unresolved: 0 });
		expect(t.orderRow("needs-read")).toMatchObject({ refundedAmountMinor: 3000 });
		expect(commands(t, "needs-read")[0]).not.toHaveProperty("awaiting");
		// Round 14 (decision 1): the lookup that settled the command read no order with it, so the
		// order stays due for a complete read instead of being taken off the schedule.
		expect(t.orderRow("needs-read").nextReconcileAt).not.toBeNull();
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	// Single-refund provider, as above (round 10 I5).
	it("round 4 blocker: a repeated applied resolution runs the follow-up read too", async () => {
		const t = await instance({ capabilities: { multipleRefunds: false } });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "repeat-read" });
		t.gateway.refundMode = "lost";
		await refund(t, providerOrderId, "30.00", "refund-1");
		t.ageCommands("repeat-read");
		t.gateway.fetchFailure = new Error("unavailable");
		t.gateway.refundLookup = "inconclusive";
		const [stuck] = await adminCommands(t, providerOrderId);
		const body = { commandId: stuck?.id, outcome: "applied" };
		expect((await resolve(t, providerOrderId, body)).body.command).toBe("completed");
		t.gateway.fetchFailure = null;
		t.gateway.refundLookup = "complete";
		const repeated = await resolve(t, providerOrderId, body);
		expect(repeated.body).toMatchObject({
			command: "unchanged",
			order: { refundedAmountMinor: 3000, commands: [] },
		});
	});

	it("releases a command verified as not applied, once, and frees its reference", async () => {
		const t = await instance();
		const providerOrderId = await lostRefund(t, "released");
		t.ageCommands("released");
		const [stuck] = await adminCommands(t, providerOrderId);
		const body = { commandId: stuck?.id, outcome: "not_applied" };
		expect((await resolve(t, providerOrderId, body)).body).toMatchObject({ command: "released" });
		expect((await resolve(t, providerOrderId, body)).body).toMatchObject({ command: "unchanged" });
		expect(commands(t, "released").filter((entry) => entry.state === "pending")).toHaveLength(0);
		expect((await refund(t, providerOrderId, "30.00", "r-1")).status).toBe(200);
		const applied = await resolve(t, providerOrderId, { ...body, outcome: "applied" });
		expect(applied.status).toBe(409);
	});

	it("round 4: a repeated resolution never acts on a newer command that reuses the reference", async () => {
		const t = await instance();
		const providerOrderId = await lostRefund(t, "reused");
		t.ageCommands("reused");
		const [first] = await adminCommands(t, providerOrderId);
		const release = { commandId: first?.id, outcome: "not_applied" };
		expect((await resolve(t, providerOrderId, release)).body.command).toBe("released");
		// The freed reference names a new command, whose outcome is lost too.
		t.gateway.refundMode = "dropped";
		await refund(t, providerOrderId, "30.00", "r-1");
		t.ageCommands("reused");
		const [second] = await adminCommands(t, providerOrderId);
		expect(second?.id).not.toBe(first?.id);
		expect((await resolve(t, providerOrderId, release)).body).toMatchObject({
			command: "unchanged",
			commandId: first?.id,
		});
		expect(commands(t, "reused").find((entry) => entry.id === second?.id)).toMatchObject({
			state: "pending",
		});
	});

	it("refuses while a dispatch may still be in flight", async () => {
		const t = await instance();
		const providerOrderId = await lostRefund(t, "in-grace");
		const [stuck] = await adminCommands(t, providerOrderId);
		expect(stuck?.inFlight).toBe(true);
		const early = await resolve(t, providerOrderId, {
			commandId: stuck?.id,
			outcome: "not_applied",
		});
		expect(early.status).toBe(409);
		expect(early.body.code).toBe("MONEY_COMMAND_CONFLICT");
		expect(commands(t, "in-grace")).toEqual([expect.objectContaining({ state: "pending" })]);
	});

	it("answers MONEY_COMMAND_NOT_FOUND for an unknown command ID", async () => {
		const t = await instance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "none" });
		for (const outcome of ["applied", "not_applied"]) {
			const missing = await resolve(t, providerOrderId, { commandId: "nope", outcome });
			expect(missing.status).toBe(404);
			expect(missing.body.code).toBe("MONEY_COMMAND_NOT_FOUND");
		}
		const unnamed = await resolve(t, providerOrderId, { outcome: "applied" });
		expect(unnamed.status).toBe(400);
	});

	it("completes a pending void the operator verified, and holds it until a read shows it", async () => {
		const t = await instance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "op-void" });
		unnamedVoidReplies(t);
		t.gateway.fetchFailure = new Error("offline");
		await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/void`, {
			body: {},
			headers: t.adminHeaders,
		});
		t.ageCommands("op-void");
		const [stuck] = await adminCommands(t, providerOrderId);
		const resolved = await resolve(t, providerOrderId, {
			commandId: stuck?.id,
			outcome: "applied",
		});
		expect(resolved.status).toBe(200);
		expect(resolved.body).toMatchObject({ command: "completed", operation: "void" });
		// Nothing is refundable from a payment the operator says was voided.
		expect((await refund(t, providerOrderId, "10.00", "after-void")).body.code).toBe(
			"REFUND_EXCEEDS_CAPTURED",
		);
		t.gateway.fetchFailure = null;
		const retry = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/void`, {
			body: {},
			headers: t.adminHeaders,
		});
		expect(retry.body).toMatchObject({ status: "voided", resolvedByOperator: true });
		expect(t.gateway.callsOf("voidPayment")).toHaveLength(1);
		makeDue(t, "op-void");
		await t.sweep();
		expect(t.orderRow("op-void")).toMatchObject({ status: "voided", nextReconcileAt: null });
		expect(commands(t, "op-void")[0]).not.toHaveProperty("awaiting");
	});
});

describe("round-3 findings", () => {
	it("I3: books the provider's explicit void amount, not the whole held balance", async () => {
		const t = await instance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "i3" });
		const order = t.gateway.voidPayment(providerOrderId);
		const reversal = order.operations[order.operations.length - 1];
		if (!reversal) throw new Error("no void");
		reversal.amountMinor = 3000;
		expect((await t.webhook({ type: "voided", orderId: providerOrderId })).status).toBe(200);
		expect(t.orderRow("i3")).toMatchObject({ voidedAmountMinor: 3000 });
		expect(t.callbacksOf("onVoided").map((c) => c.ctx.event)).toEqual([
			expect.objectContaining({ amountMinor: 3000 }),
		]);
	});

	it("I14: drains another due order while a healthy worker owns the oldest callback", async () => {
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
		const a = String((await t.startCheckout({ orderReferenceId: "oldest" })).body.providerOrderId);
		t.gateway.pay(a);
		const active = t.webhook({ type: "paid", orderId: a });
		await entered.promise;
		try {
			const b = String(
				(await t.startCheckout({ orderReferenceId: "second" })).body.providerOrderId,
			);
			t.gateway.pay(b);
			await t.webhook({ type: "paid", orderId: b });
			expect(second).toBe(1);
			t.orderRow("second").callbacksDueAt = new Date(Date.now() - 1000);
			await t.sweep({ limit: 1 });
			expect(second).toBe(2);
		} finally {
			gate.resolve();
			await active;
		}
	});

	it("M1: replays a completed refund while the provider is unreachable", async () => {
		const t = await instance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "m1" });
		const original = await refund(t, providerOrderId, "30.00", "refund-1");
		expect(original.status).toBe(200);
		t.gateway.fetchFailure = new Error("offline");
		const replay = await refund(t, providerOrderId, "30.00", "refund-1");
		expect(replay.status).toBe(200);
		expect(replay.body).toEqual(original.body);
	});

	it("M2: leaves the inbox target empty when the authoritative lookup fails", async () => {
		const t = await instance();
		const id = String((await t.startCheckout()).body.providerOrderId);
		const provider = t.providers.fake;
		if (!provider) throw new Error("no provider");
		provider.resolveWebhookTarget = async () => {
			throw new Error("temporary lookup outage");
		};
		const result = await t.webhook({ type: "updated", orderId: id, orderReferenceId: "hint" });
		expect(result.status).toBe(500);
		const [row] = t.rows("gccPaymentWebhookEvent");
		expect(row).toMatchObject({ status: "failed" });
		expect(row?.providerOrderId ?? null).toBeNull();
		expect(row?.providerOrderReferenceId ?? null).toBeNull();
	});
});
