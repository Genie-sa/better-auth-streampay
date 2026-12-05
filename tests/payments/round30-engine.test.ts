/**
 * Round 30 (engine review of gcc-r32): reproductions for the findings in `review-r30-engine.md`, each
 * beside a passing control. Tests named `[F…]` or `[N…]` fail on gcc-r32 by design; `control:` tests
 * pass. Amounts are minor units.
 */
import { expect, it, vi } from "vitest";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { fixedClaimedRefundMinor } from "../../src/payments/plugins/attribution";
import { readCommands } from "../../src/payments/plugins/journals";
import { type Ledger, readLedger, recordFact } from "../../src/payments/plugins/ledger";
import { deferred, FakeGateway, fakeProvider, makeInstance } from "./_harness";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });

/**
 * A 400 refund (or `amount`) whose dispatch was lost before the engine heard back, on a provider that
 * takes several refunds and does not promise keyed refunds. Lookups stay inconclusive.
 */
async function fixture(amount = 400, keyOnly = false) {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		capabilities: { multipleRefunds: true, refundsCarryRequestKey: keyOnly },
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const id = String(
		(await t.startCheckout({ orderReferenceId: "review-30" })).body.providerOrderId,
	);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	gateway.pay(id, 3000);
	expect((await post("reconcile")).status).toBe(200);
	gateway.refundMode = "dropped";
	const lookup = vi.spyOn(provider, "findRefund").mockResolvedValue({
		status: "inconclusive",
		reason: "lost reply",
	});
	const sent = await post("refund", {
		merchantRefundId: "split",
		totalAmount: sar(amount),
	});
	expect(sent.status).toBe(409);
	const journal = () => readCommands(String(t.orderRow().moneyCommands));
	const command = journal()[0];
	if (command?.state !== "pending" || !command.requestKey) throw new Error("missing command");
	t.ageCommands();
	const name = (refundIds: string[]) =>
		post("resolve-command", { commandId: command.id, outcome: "applied", refundIds });
	const assign = (refundIds: string[], commandId: string | null = command.id) =>
		post("resolve-refund-owner", {
			commandId,
			reason: "Verified receipt on statement",
			refundIds,
		});
	const receipt = (
		idOnProvider: string,
		amountMinor: number,
		state: NonNullable<PaymentMoneyOperation["state"]>,
		keyed = true,
	) => {
		const op: PaymentMoneyOperation = {
			id: idOnProvider,
			kind: "refunded",
			currency: "SAR",
			state,
			amountMinor,
			...(keyed ? { requestKey: command.requestKey } : {}),
		};
		gateway.order(id).operations.push(op);
		return op;
	};
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	const key = command.requestKey;
	return {
		post,
		t,
		provider,
		id,
		journal,
		name,
		assign,
		receipt,
		command,
		key,
		lookup,
		ledger,
		gateway,
	};
}

const terminal = (entry: ReturnType<typeof readCommands>[number] | undefined) =>
	entry?.state === "released" || (entry?.state === "completed" && entry.awaiting === undefined);

// ---------------------------------------------------------------------------------------------
// F1: one failed part of a split, read before the other part, settles the whole request as failed.

for (const paidFirst of [true, false]) {
	it(`${paidFirst ? "control:" : "[F1]"} a named split settles at its paid part, paid part recorded first = ${paidFirst}`, async () => {
		const x = await fixture();
		// The operator verified both parts on the dashboard while the 280 part was still processing.
		expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
		const part = x.receipt("failed-leg", 280, "pending");
		await x.post("reconcile");
		if (paidFirst) x.receipt("paid-leg", 120, "succeeded");
		// The 280 part fails and reports nothing refunded (an accepted failure shape, P2b).
		part.amountMinor = 0;
		part.state = "failed";
		await x.post("reconcile");
		if (!paidFirst) {
			x.receipt("paid-leg", 120, "succeeded");
			await x.post("reconcile");
		}
		expect(x.t.orderRow().refundedAmountMinor).toBe(120);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
		// gcc-r32 with the failed part first: { state: "failed", amountMinor: 400 }, permanently.
		expect(x.journal()[0]).toMatchObject({
			state: "completed",
			result: { state: "succeeded", amountMinor: 120 },
		});
	});
}

it("[F1] an unnamed split whose failed part (reporting 0) is read first still reports the paid part", async () => {
	const x = await fixture();
	const part = x.receipt("a", 280, "pending");
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("pending");
	part.amountMinor = 0;
	part.state = "failed";
	await x.post("reconcile");
	x.receipt("b", 120, "succeeded");
	await x.post("reconcile");
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	// Rewritten in the round-30 fix (important 2): the live part under the confirmed key contradicts
	// the saved failure, so the command is reopened as a hold on its target and its 400 is reserved
	// again; the result says pending meanwhile, never the contradicted failure. Naming the full split
	// is then the operator's exit (the reviewer's gcc-r32 assertion expected 409 here, because no
	// correction existed), and it settles the result at the paid part in the same write.
	expect(x.journal()[0]).toMatchObject({
		state: "completed",
		awaiting: { reopened: true, amountMinor: 400 },
		result: { state: "pending" },
	});
	expect((await x.name(["a", "b"])).status).toBe(200);
	expect(x.journal()[0]).not.toHaveProperty("awaiting");
	expect((await x.assign(["b"])).status).toBe(200);
	const replay = await x.post("refund", { merchantRefundId: "split", totalAmount: sar(400) });
	expect(replay.status).toBe(200);
	// gcc-r32: the retry replays { state: "failed", amountMinor: 400 } while 120 moved under the key.
	expect(replay.body).toMatchObject({ state: "succeeded", amountMinor: 120 });
});

it("control: a failed part reporting its own amount keeps the split reserved until the operator names both", async () => {
	const x = await fixture();
	const part = x.receipt("a", 280, "pending");
	await x.post("reconcile");
	part.state = "failed";
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("pending");
	x.receipt("b", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("pending");
	expect((await x.name(["a", "b"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({
		state: "completed",
		result: { state: "succeeded", amountMinor: 120 },
	});
	expect(x.journal()[0]).not.toHaveProperty("awaiting");
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("control: correcting a partial name to the complete split after a failed receipt", async () => {
	const x = await fixture();
	x.receipt("small", 280, "failed");
	await x.post("reconcile");
	expect((await x.name(["small"])).status).toBe(200);
	expect(x.journal()[0]).toHaveProperty("awaiting");
	x.receipt("paid", 120, "succeeded");
	expect((await x.name(["small", "paid"])).status).toBe(200);
	expect(x.journal()[0]).not.toHaveProperty("awaiting");
	expect(x.journal()[0]).toMatchObject({ result: { amountMinor: 120, state: "succeeded" } });
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

// ---------------------------------------------------------------------------------------------
// F2 (residual p4): an operator hold on one refund that fails without key evidence never clears.

it("[F2] a hold on a refund that later fails without a key reaches a terminal state", async () => {
	const x = await fixture();
	// The operator sees the refund processing on the dashboard before any read recorded it.
	expect((await x.name(["dash-1"])).status).toBe(200);
	x.receipt("dash-1", 400, "failed", false);
	await x.post("reconcile");
	expect(x.journal()[0]).toHaveProperty("awaiting");
	// Every operator route: naming it again, the explicit ownership decision, a release.
	expect((await x.name(["dash-1"])).status).toBe(200);
	expect((await x.assign(["dash-1"])).status).toBe(200);
	expect(x.ledger().refundOwnership).toHaveLength(1);
	const release = await x.post("resolve-command", {
		commandId: x.command.id,
		outcome: "not_applied",
	});
	x.t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
	await x.t.sweep();
	expect(x.t.orderRow().refundedAmountMinor).toBe(0);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(0);
	// gcc-r32: release 409, the hold stays and 400 stays reserved for good (a 30.00 refund is refused).
	expect({ release: release.status, terminal: terminal(x.journal()[0]) }).toMatchObject({
		terminal: true,
	});
	const rest = await x.post("refund", { merchantRefundId: "rest", totalAmount: sar(3000) });
	expect(rest.status).not.toBe(400);
});

for (const keyed of [true, false]) {
	it(`${keyed ? "control:" : "[F2]"} a named single failure settles after an explicit ownership decision, failure keyed = ${keyed}`, async () => {
		const x = await fixture();
		expect((await x.name(["terminal-receipt"])).status).toBe(200);
		x.receipt("terminal-receipt", 400, "failed", keyed);
		await x.post("reconcile");
		expect((await x.assign(["terminal-receipt"])).status).toBe(200);
		expect(x.ledger().refundOwnership).toHaveLength(1);
		expect(x.t.orderRow().refundedAmountMinor).toBe(0);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(0);
		expect(x.journal()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
		expect(x.journal()[0]).not.toHaveProperty("awaiting");
	});
}

// ---------------------------------------------------------------------------------------------
// F3: resolve-refund-owner completes a command whose own dispatch is still in flight.

async function inFlight() {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		capabilities: { multipleRefunds: true, refundsCarryRequestKey: true },
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const id = String((await t.startCheckout({ orderReferenceId: "flight" })).body.providerOrderId);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	gateway.pay(id, 3000);
	await post("reconcile");
	// A separate dashboard refund of the same amount, already booked.
	gateway.order(id).operations.push({
		id: "dash",
		kind: "refunded",
		currency: "SAR",
		state: "succeeded",
		amountMinor: 400,
	});
	await post("reconcile");
	const entered = deferred();
	const release = deferred();
	const real = provider.refund.bind(provider);
	vi.spyOn(provider, "refund").mockImplementationOnce(async (providerOrderId, args, ctx) => {
		entered.resolve();
		await release.promise;
		return real(providerOrderId, args, ctx);
	});
	const sending = post("refund", { merchantRefundId: "r1", totalAmount: sar(400) });
	await entered.promise;
	const journal = () => readCommands(String(t.orderRow().moneyCommands));
	const commandId = journal()[0]?.id;
	return { t, post, journal, commandId, sending, release };
}

it("control: resolve-command refuses while the command's own dispatch may be in flight", async () => {
	const x = await inFlight();
	const named = await x.post("resolve-command", {
		commandId: x.commandId,
		outcome: "applied",
		refundId: "dash",
	});
	expect(named.status).toBe(409);
	x.release.resolve();
	const sent = await x.sending;
	expect(sent.status).toBe(200);
	expect(sent.body.refundId).not.toBe("dash");
	expect(x.t.orderRow().refundedAmountMinor).toBe(800);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(2);
});

it("[F3] resolve-refund-owner refuses while the command's own dispatch may be in flight", async () => {
	const x = await inFlight();
	const decided = await x.post("resolve-refund-owner", {
		commandId: x.commandId,
		refundIds: ["dash"],
		reason: "Same amount on the dashboard",
	});
	x.release.resolve();
	const sent = await x.sending;
	// The money stays right either way: both native refunds are booked once.
	expect(x.t.orderRow().refundedAmountMinor).toBe(800);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(2);
	// gcc-r32: 200; the command completed on the dashboard refund, and its own reply (a new 400
	// refund) answered the merchant's call with "dash" and was booked as an unrelated refund.
	expect({ decided: decided.status, answered: sent.body.refundId }).toEqual({
		decided: 409,
		answered: expect.not.stringMatching(/^dash$/),
	});
});

// ---------------------------------------------------------------------------------------------
// Nits.

it("[N1] a mixed 1001-part split can be closed once the operator assigns every part in batches", async () => {
	const x = await fixture(1001);
	const ids = Array.from(
		{ length: 1001 },
		(_, i) => x.receipt(`part-${i}`, 1, i === 0 ? "succeeded" : "failed", false).id,
	);
	await x.post("reconcile");
	expect((await x.name(ids)).status).toBe(400);
	expect((await x.assign(ids.slice(0, 1000))).status).toBe(200);
	expect((await x.assign(ids.slice(1000))).status).toBe(200);
	expect(x.t.orderRow().refundedAmountMinor).toBe(1);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	// gcc-r32: still pending; naming is capped at 1000 and an ownership decision never counts failed
	// parts, so the only way out is releasing the command although 1 unit moved.
	expect(x.journal()[0]).toMatchObject({ state: "completed", result: { amountMinor: 1 } });
}, 60_000); // 1,001 parts: over 10 s on Node 20 under a loaded full run

it("[N2] a direct reply naming a receipt another command's result owns keeps the reply's key", async () => {
	const x = await fixture();
	const op = x.receipt("owned", 400, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("completed");
	vi.spyOn(x.provider, "refund").mockResolvedValueOnce({
		providerOrderId: x.id,
		refundId: op.id,
		state: "succeeded",
		amountMinor: 400,
		raw: {},
	});
	const second = await x.post("refund", { merchantRefundId: "contested", totalAmount: sar(400) });
	expect(second.status).toBe(409);
	x.t.ageCommands();
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	// gcc-r32: 200. The same reply on a receipt only a key report claims pins the command (p5).
	expect(
		(await x.post("resolve-command", { commandId: second.body.commandId, outcome: "not_applied" }))
			.status,
	).toBe(409);
});

// ---------------------------------------------------------------------------------------------
// Controls for the round-29 fixes and residuals.

it("control (B4): a receipt the first command owns can be reaffirmed for it, which frees the second", async () => {
	const x = await fixture();
	const op = x.receipt("shared", 400, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("completed");
	const second = await x.post("refund", {
		merchantRefundId: "true-owner",
		totalAmount: sar(400),
	});
	expect(second.status).toBe(409);
	const target = x.journal()[1];
	if (target?.state !== "pending" || !target.requestKey) throw Error("missing second command");
	x.t.ageCommands();
	op.requestKey = target.requestKey;
	await x.post("reconcile");
	const deny = (commandId: string) =>
		x.post("resolve-command", { commandId, outcome: "not_applied" });
	expect((await deny(x.command.id)).status).toBe(409);
	expect((await deny(target.id)).status).toBe(409);
	// The first command's verified result is the earlier word: a decision elsewhere is refused.
	expect((await x.assign([op.id], target.id)).status).toBe(409);
	expect((await x.assign([op.id], null)).status).toBe(409);
	const reaffirmed = await x.name([op.id]);
	expect(reaffirmed.status).toBe(200);
	expect(reaffirmed.body.overruledKeys).toEqual([target.requestKey]);
	expect((await deny(target.id)).status).toBe(200);
	expect(x.ledger().refundOwnership).toHaveLength(1);
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("control (B3, hold recovery): a found lookup on a receipt another key was confirmed on waits for a decision", async () => {
	const x = await fixture(400, true);
	const foreign = "gccp-another-request-key-confirmed-on-the-receipt";
	const op: PaymentMoneyOperation = {
		id: "contested",
		kind: "refunded",
		currency: "SAR",
		state: "succeeded",
		amountMinor: 400,
		requestKey: foreign,
		requestKeyAttribution: "confirmed",
	};
	x.gateway.order(x.id).operations.push(op);
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("pending");
	x.lookup.mockResolvedValue({
		status: "found",
		operation: { ...op, requestKey: x.key, requestKeyAttribution: "confirmed" },
	});
	// Marked applied without IDs: the follow-up hold recovery finds the receipt under the own key.
	const applied = await x.post("resolve-command", {
		commandId: x.command.id,
		outcome: "applied",
	});
	expect(applied.status).toBe(200);
	expect(x.journal()[0]).toHaveProperty("awaiting");
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	const decided = await x.assign([op.id]);
	expect(decided.status).toBe(200);
	expect(decided.body.overruledKeys).toEqual([foreign]);
	expect(terminal(x.journal()[0])).toBe(true);
	expect(x.journal()[0]).toMatchObject({ result: { refundId: op.id } });
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("control (B3, incoming): a found lookup whose attached order confirms another key on the receipt settles nothing", async () => {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		capabilities: { multipleRefunds: true, refundsCarryRequestKey: true },
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const id = String((await t.startCheckout({ orderReferenceId: "incoming" })).body.providerOrderId);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	gateway.pay(id, 3000);
	await post("reconcile");
	gateway.refundMode = "lost";
	const body = { merchantRefundId: "incoming", totalAmount: sar(400) };
	expect((await post("refund", body)).status).toBe(409);
	const journal = () => readCommands(String(t.orderRow().moneyCommands));
	const command = journal()[0];
	if (command?.state !== "pending" || !command.requestKey) throw Error("missing command");
	const op = gateway.order(id).operations.find((o) => o.kind === "refunded");
	if (!op) throw Error("missing refund");
	op.requestKey = command.requestKey;
	op.requestKeyAttribution = "observed";
	const foreign = "gccp-a-foreign-request-key";
	const attached = gateway.snapshot(id);
	attached.operations = (attached.operations ?? []).map((o) =>
		o.id === op.id ? { ...o, requestKey: foreign, requestKeyAttribution: "confirmed" as const } : o,
	);
	vi.spyOn(provider, "findRefund").mockResolvedValue({
		status: "found",
		operation: { ...op, requestKeyAttribution: "confirmed" },
		order: attached,
	});
	t.ageCommands();
	// Only the answer itself states the other key: the stored ledger has never seen it.
	expect((await post("refund", body)).status).toBe(409);
	expect(journal()[0]?.state).toBe("pending");
	expect(t.orderRow().refundedAmountMinor).toBe(400);
	expect(t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("control (B1): a named split whose late part does not add up keeps the hold and its reservation", async () => {
	const x = await fixture();
	const part = x.receipt("a", 280, "pending", false);
	await x.post("reconcile");
	expect((await x.name(["a", "b"])).status).toBe(200);
	part.state = "failed";
	x.receipt("b", 50, "succeeded", false);
	await x.post("reconcile");
	expect(x.t.orderRow().refundedAmountMinor).toBe(50);
	expect(x.journal()[0]).toHaveProperty("awaiting");
	expect(terminal(x.journal()[0])).toBe(false);
	// The rest of the 3000 capture stays refundable only beside the reserved 400.
	const over = await x.post("refund", { merchantRefundId: "rest", totalAmount: sar(2950) });
	expect(over.status).toBe(400);
	expect(over.body.code).toBe("REFUND_EXCEEDS_CAPTURED");
});

it("control (p5): a contested direct reply records the command's key, so it cannot be denied unnoticed", async () => {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		capabilities: { multipleRefunds: true, refundsCarryRequestKey: true },
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const id = String((await t.startCheckout({ orderReferenceId: "p5" })).body.providerOrderId);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	gateway.pay(id, 3000);
	await post("reconcile");
	const foreign = "gccp-another-request-key-confirmed-on-the-receipt";
	gateway.order(id).operations.push({
		id: "r-shared",
		kind: "refunded",
		currency: "SAR",
		state: "succeeded",
		amountMinor: 400,
		requestKey: foreign,
		requestKeyAttribution: "confirmed",
	});
	await post("reconcile");
	vi.spyOn(provider, "refund").mockResolvedValueOnce({
		providerOrderId: id,
		refundId: "r-shared",
		state: "succeeded",
		amountMinor: 400,
		raw: {},
	});
	const sent = await post("refund", { merchantRefundId: "p5", totalAmount: sar(400) });
	expect(sent.status).toBe(409);
	t.ageCommands();
	const commandId = String(sent.body.commandId);
	expect((await post("resolve-command", { commandId, outcome: "not_applied" })).status).toBe(409);
	const decided = await post("resolve-refund-owner", {
		commandId: null,
		refundIds: ["r-shared"],
		reason: "Statement shows the other system's refund",
	});
	expect(decided.status).toBe(200);
	expect(decided.body.overruledKeys).toHaveLength(2);
	expect((await post("resolve-command", { commandId, outcome: "not_applied" })).status).toBe(200);
	expect(t.orderRow().refundedAmountMinor).toBe(400);
	expect(t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("control (authority): a no-owner decision outranks a later found lookup, and money stays booked once", async () => {
	const x = await fixture(400, true);
	const op = x.receipt("dashboard", 400, "succeeded");
	op.requestKeyAttribution = "observed";
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("pending");
	expect((await x.assign([op.id], null)).status).toBe(200);
	x.lookup.mockResolvedValue({
		status: "found",
		operation: { ...op, requestKeyAttribution: "confirmed" },
	});
	const retry = await x.post("refund", { merchantRefundId: "split", totalAmount: sar(400) });
	expect(retry.status).toBe(409);
	expect(x.journal()[0]?.state).toBe("pending");
	expect(
		(await x.post("resolve-command", { commandId: x.command.id, outcome: "not_applied" })).status,
	).toBe(200);
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("control (B2/B7): 1000 named parts settle in one call; refundId plus 1000 refundIds is refused", async () => {
	const x = await fixture(1000);
	const ids = Array.from({ length: 1000 }, (_, i) => x.receipt(`p-${i}`, 1, "succeeded", false).id);
	await x.post("reconcile");
	expect(x.t.orderRow().refundedAmountMinor).toBe(1000);
	const over = await x.post("resolve-command", {
		commandId: x.command.id,
		outcome: "applied",
		refundId: "one-more",
		refundIds: ids,
	});
	expect(over.status).toBe(400);
	expect((await x.name(ids)).status).toBe(200);
	expect(terminal(x.journal()[0])).toBe(true);
	expect(x.journal()[0]).toMatchObject({ result: { amountMinor: 1000, state: "succeeded" } });
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1000);
}, 60_000); // 1,000 parts: over 10 s on Node 20 under a loaded full run

it("control (p2): 1001 observed carriers count as fixed until an ownership decision excludes one", async () => {
	const x = await fixture(1500);
	const ledger: Ledger = { entries: {} };
	for (let i = 0; i < 1001; i++) {
		const id = String(i);
		recordFact(ledger, id, {
			kind: "refund",
			id,
			amountMinor: 1,
			state: "succeeded",
			requestKey: x.key,
			keyObserved: true,
		});
	}
	expect(fixedClaimedRefundMinor(x.journal(), ledger)).toBe(1500);
	const first = ledger.entries["0"];
	if (first?.kind !== "refunded") throw Error("missing first receipt");
	first.owner = { commandId: null, decidedAt: new Date().toISOString() };
	expect(fixedClaimedRefundMinor(x.journal(), ledger)).toBe(0);
});
