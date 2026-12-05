/**
 * Round 30 (engine review fix): the fixer's controls beside the reviewer's reproductions
 * (`round30-engine.test.ts`, `round30-model.test.ts`). Amounts are minor units.
 *
 * - Blocker 1: a single refund recorded as an unproven failure of the request's shape cannot be named
 *   (the trap never opens), and `resolve-refund-owner` is the audited exit for such a failure.
 * - Important 2: a command saved as failed is reopened when a live refund carries its confirmed key,
 *   and each exit of the reopened hold settles it so the result follows the books.
 * - Important 3: `resolve-refund-owner` waits out the command's dispatch, like `resolve-command`.
 * - Nit 3: the refusal names the decisions that are available.
 * - Nit 4: held refund IDs are read at most 50 per pass, in rotation.
 */
import { expect, it, vi } from "vitest";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { MAX_HELD_REFUND_READS } from "../../src/payments/plugins/reconcile";
import { FakeGateway, fakeProvider, makeInstance } from "./_harness";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });

/** A 400 refund whose reply was lost, on a provider that takes several refunds. Lookups stay inconclusive. */
async function fixture(keyOnly = false) {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		capabilities: { multipleRefunds: true, refundsCarryRequestKey: keyOnly },
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const id = String((await t.startCheckout({ orderReferenceId: "fixer-30" })).body.providerOrderId);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	gateway.pay(id, 3000);
	expect((await post("reconcile")).status).toBe(200);
	gateway.refundMode = "dropped";
	vi.spyOn(provider, "findRefund").mockResolvedValue({ status: "inconclusive", reason: "lost" });
	const sent = await post("refund", { merchantRefundId: "fixer", totalAmount: sar(400) });
	expect(sent.status).toBe(409);
	const journal = () => readCommands(String(t.orderRow().moneyCommands));
	const command = journal()[0];
	if (command?.state !== "pending" || !command.requestKey) throw new Error("missing command");
	t.ageCommands();
	const receipt = (
		refundId: string,
		amountMinor: number,
		state: NonNullable<PaymentMoneyOperation["state"]>,
		keyed = true,
	) => {
		const op: PaymentMoneyOperation = {
			id: refundId,
			kind: "refunded",
			currency: "SAR",
			state,
			amountMinor,
			...(keyed ? { requestKey: command.requestKey } : {}),
		};
		gateway.order(id).operations.push(op);
		return op;
	};
	const name = (refundIds: string[]) =>
		post("resolve-command", { commandId: command.id, outcome: "applied", refundIds });
	const assign = (refundIds: string[], commandId: string | null = command.id) =>
		post("resolve-refund-owner", { commandId, refundIds, reason: "Dashboard checked" });
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	return { t, gateway, provider, id, post, journal, command, receipt, name, assign, ledger };
}

for (const reported of [400, 0]) {
	it(`blocker 1: a single refund recorded as an unproven failure of ${reported} cannot be named, and an ownership decision settles the command as failed`, async () => {
		const x = await fixture();
		x.receipt("dash-1", reported, "failed", false);
		await x.post("reconcile");
		expect(x.journal()[0]?.state).toBe("pending");
		const named = await x.name(["dash-1"]);
		expect(named.status).toBe(409);
		expect(JSON.stringify(named.body)).toContain("resolve-refund-owner");
		expect(x.journal()[0]?.state).toBe("pending");
		// The audited exit: the failure is the command's.
		const decided = await x.assign(["dash-1"]);
		expect(decided.status).toBe(200);
		expect(x.journal()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
		expect(x.journal()[0]).not.toHaveProperty("awaiting");
		expect(x.ledger().refundOwnership).toHaveLength(1);
		// No money moved, and the 400 is no longer reserved.
		expect(x.t.orderRow().refundedAmountMinor).toBe(0);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(0);
		x.gateway.refundMode = "succeeded";
		const rest = await x.post("refund", { merchantRefundId: "rest", totalAmount: sar(3000) });
		expect(rest.status).toBe(200);
	});
}

it("blocker 1: a pending command whose only refund failed without a key can still be released", async () => {
	const x = await fixture();
	x.receipt("dash-1", 400, "failed", false);
	await x.post("reconcile");
	expect((await x.name(["dash-1"])).status).toBe(409);
	const released = await x.post("resolve-command", {
		commandId: x.command.id,
		outcome: "not_applied",
	});
	expect(released.status).toBe(200);
	expect(x.journal()[0]?.state).toBe("released");
});

it("blocker 1: a hold whose named refund failed reporting another amount can be released, never while a live refund carries its key", async () => {
	const x = await fixture();
	// The operator named a refund no read had recorded. It then fails reporting 280, which proves
	// nothing about the 400 request, so no failure proof or decided split can ever clear the hold.
	expect((await x.name(["dash-1"])).status).toBe(200);
	x.receipt("dash-1", 280, "failed", false);
	// A live refund under the command's confirmed key says the request moved money.
	x.receipt("keyed", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ awaiting: { refundId: "dash-1" } });
	const release = () =>
		x.post("resolve-command", { commandId: x.command.id, outcome: "not_applied" });
	const refused = await release();
	expect(refused.status).toBe(409);
	expect(JSON.stringify(refused.body)).toContain("keyed");
	// The operator verified the keyed refund is not the command's; the hold can then be released.
	expect((await x.assign(["keyed"], null)).status).toBe(200);
	expect((await release()).status).toBe(200);
	expect(x.journal()[0]?.state).toBe("released");
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	// The 400 is no longer reserved: the whole rest of the capture can be refunded.
	x.gateway.refundMode = "succeeded";
	const rest = await x.post("refund", { merchantRefundId: "rest", totalAmount: sar(2880) });
	expect(rest.status).toBe(200);
});

it("blocker 1 control: a hold whose named refund is still live keeps the operator's verified word", async () => {
	const x = await fixture();
	expect((await x.name(["slow"])).status).toBe(200);
	x.receipt("slow", 280, "pending", false);
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ awaiting: { refundId: "slow" } });
	const release = await x.post("resolve-command", {
		commandId: x.command.id,
		outcome: "not_applied",
	});
	expect(release.status).toBe(409);
	expect(JSON.stringify(release.body)).toContain("verified result");
});

/** A split whose failed part (reporting 0) was read first: the command was saved as failed. */
async function savedAsFailed() {
	const x = await fixture();
	const part = x.receipt("a", 280, "pending");
	await x.post("reconcile");
	part.amountMinor = 0;
	part.state = "failed";
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({
		state: "completed",
		result: { state: "failed" },
		failedTarget: { amountMinor: 400, requestKey: x.command.requestKey },
	});
	return x;
}

it("important 2: a failure saved before the paid part is reopened, reserved again, and replays pending", async () => {
	const x = await savedAsFailed();
	x.receipt("b", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({
		awaiting: { reopened: true, amountMinor: 400, requestKey: x.command.requestKey },
		result: { state: "pending" },
	});
	expect(x.journal()[0]).not.toHaveProperty("failedTarget");
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	// The 400 is reserved again beside the booked 120: only 2480 of the 3000 capture is refundable.
	x.gateway.refundMode = "succeeded";
	const over = await x.post("refund", { merchantRefundId: "rest", totalAmount: sar(2481) });
	expect(over.status).toBe(400);
	expect(over.body.code).toBe("REFUND_EXCEEDS_CAPTURED");
	// The merchant's retry replays the request as pending, never the contradicted failure.
	const replay = await x.post("refund", { merchantRefundId: "fixer", totalAmount: sar(400) });
	expect(replay.body).toMatchObject({ state: "pending" });
	// The admin order lists it for an operator.
	const order = await x.t.http<{ commands: Array<{ id: string; state: string }> }>(
		"GET",
		`/gcc-payments/admin/orders/${x.id}`,
		{ headers: x.t.adminHeaders },
	);
	expect(order.body.commands).toContainEqual(
		expect.objectContaining({ id: x.command.id, state: "awaiting_reconciliation" }),
	);
});

it("important 2: assigning both parts with resolve-refund-owner settles the reopened command at the paid part", async () => {
	const x = await savedAsFailed();
	x.receipt("b", 120, "succeeded");
	await x.post("reconcile");
	expect((await x.assign(["a", "b"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({
		state: "completed",
		result: { state: "succeeded", amountMinor: 120, resolvedByOperator: true },
	});
	expect(x.journal()[0]).not.toHaveProperty("awaiting");
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("important 2: deciding the live part belongs to no command settles the reopened command as failed again", async () => {
	const x = await savedAsFailed();
	x.receipt("b", 120, "succeeded");
	await x.post("reconcile");
	expect((await x.assign(["b"], null)).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
	expect(x.journal()[0]).not.toHaveProperty("awaiting");
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("important 2: a reopened hold can be released once no live refund carries its key, but not before", async () => {
	const x = await savedAsFailed();
	x.receipt("b", 120, "succeeded");
	await x.post("reconcile");
	const release = () =>
		x.post("resolve-command", { commandId: x.command.id, outcome: "not_applied" });
	// The live part carries the command's confirmed key: the request moved money.
	expect((await release()).status).toBe(409);
	// The operator decides neither part is the command's; the command can then be released.
	expect((await x.assign(["a", "b"], null)).status).toBe(200);
	expect((await release()).status).toBe(200);
	expect(x.journal()[0]?.state).toBe("released");
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("important 2: later parts that add up settle the reopened command by its key, without an operator", async () => {
	const x = await savedAsFailed();
	x.receipt("b", 280, "succeeded");
	x.receipt("c", 120, "succeeded");
	await x.post("reconcile");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({
		state: "completed",
		result: { state: "succeeded", amountMinor: 400 },
	});
	expect(x.journal()[0]).not.toHaveProperty("awaiting");
	const settled = x.journal()[0];
	expect(settled?.state === "completed" ? settled.result : undefined).not.toHaveProperty(
		"resolvedByOperator",
	);
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(2);
});

it("important 2: a failure the key proves with no live part stays saved as failed (an ordinary failure needs no operator)", async () => {
	const x = await fixture();
	x.receipt("only", 400, "failed");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
	await x.post("reconcile");
	expect(x.journal()[0]).not.toHaveProperty("awaiting");
});

it("important 2: naming only the failed part while a paid part carries the key keeps the operator's hold", async () => {
	const x = await fixture();
	// Both parts are recorded under the confirmed key; the paid part alone does not add up to 400.
	x.receipt("b", 120, "succeeded");
	x.receipt("a", 0, "failed");
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("pending");
	// The key proves "a" failed, but "b" says part of the request moved money: one failure settles
	// nothing, and the hold keeps the refund the operator named instead of being reopened without it.
	expect((await x.name(["a"])).status).toBe(200);
	const held = x.journal()[0];
	expect(held).toMatchObject({ state: "completed", awaiting: { refundId: "a", amountMinor: 400 } });
	expect(held?.state === "completed" ? held.awaiting : undefined).not.toHaveProperty("reopened");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ awaiting: { refundId: "a" } });
	// No earlier report says what "a" asked to move, so the parts can never add up to 400. Round 31
	// (engine important 3, rewritten expectation: round 30 answered 409 here and left only a no-owner
	// decision on the paid part): naming every part now carries the claim at its live parts.
	expect((await x.name(["a", "b"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({
		state: "completed",
		result: { state: "succeeded", amountMinor: 120 },
	});
	expect(x.journal()[0]).not.toHaveProperty("awaiting");
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("important 2: naming the parts on a failure saved from a key report corrects it into a hold", async () => {
	const x = await savedAsFailed();
	// The paid part is not recorded yet: the hold waits for it and keeps the 400 reserved.
	const named = await x.name(["a", "b"]);
	expect(named.status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ awaiting: { refundIds: ["a", "b"] } });
	x.receipt("b", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({
		state: "completed",
		result: { state: "succeeded", amountMinor: 120 },
	});
	expect(x.journal()[0]).not.toHaveProperty("awaiting");
});

it("nit 3: the refusal for a refund another command's result names lists the available decisions", async () => {
	const x = await fixture(true);
	x.receipt("shared", 400, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("completed");
	const second = await x.post("refund", { merchantRefundId: "second", totalAmount: sar(400) });
	expect(second.status).toBe(409);
	x.t.ageCommands();
	const refused = await x.assign(["shared"], String(second.body.commandId));
	expect(refused.status).toBe(409);
	const message = JSON.stringify(refused.body);
	expect(message).toContain(`record that refund for command ${x.command.id}`);
	expect(message).toContain("not_applied");
});

it(`nit 4: a hold naming many unrecorded refunds reads at most ${MAX_HELD_REFUND_READS} of them per pass, in rotation`, async () => {
	const x = await fixture();
	const ids = Array.from({ length: 120 }, (_, index) => `held-${String(index).padStart(3, "0")}`);
	expect((await x.name(ids)).status).toBe(200);
	const fetchRefund = vi.fn(async (_: string, refundId: string) => {
		throw new Error(`refund ${refundId} is not recorded yet`);
	});
	x.provider.fetchRefund = fetchRefund as never;
	const read = new Set<string>();
	for (let pass = 0; pass < 3; pass++) {
		fetchRefund.mockClear();
		await x.post("reconcile");
		const calls = fetchRefund.mock.calls.map((call) => call[1]);
		expect(calls.length).toBeLessThanOrEqual(MAX_HELD_REFUND_READS);
		for (const id of calls) read.add(id);
	}
	expect(read.size).toBe(120);
	expect(x.journal()[0]).toHaveProperty("awaiting");
});
