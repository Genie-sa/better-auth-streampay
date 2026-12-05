/**
 * Round 31 (engine review of gcc-r33): reproductions for the findings in `review-r31-engine.md`, each
 * beside passing controls, ported from the reviewer's `round31-review.test.ts`. Tests named `[F…]` or
 * `[N…]` failed on gcc-r33 by design and pass after the round-31 fix; `control:` tests passed then and
 * still pass. Where the fix chose another exit than the reviewer's expectation, the test says why.
 * Amounts are minor units.
 */
import { expect, it, vi } from "vitest";
import type { PaymentMoneyOperation, PaymentRefundResult } from "../../src/payments/core/types";
import { fixedClaimedRefundMinor } from "../../src/payments/plugins/attribution";
import { type JournalEntry, readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { deferred, FakeGateway, fakeProvider, makeInstance } from "./_harness";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });

/**
 * A 3000 capture on a provider that takes several refunds (`keyOnly`: refunds promise the request
 * key). `hold: true` keeps the 400 refund's dispatch in flight until `releaseReply` is called, and the
 * reply is whatever `reply` returns then; otherwise the dispatch is lost before it is sent.
 */
async function fixture(
	options: { hold?: boolean; keyOnly?: boolean; amount?: number; single?: boolean } = {},
) {
	const amount = options.amount ?? 400;
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		capabilities: {
			multipleRefunds: options.single !== true,
			refundsCarryRequestKey: options.keyOnly ?? false,
		},
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const id = String(
		(await t.startCheckout({ orderReferenceId: "review-31" })).body.providerOrderId,
	);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	gateway.pay(id, 3000);
	expect((await post("reconcile")).status).toBe(200);
	const lookup = vi.spyOn(provider, "findRefund").mockResolvedValue({
		status: "inconclusive",
		reason: "lost reply",
	});
	const entered = deferred();
	const release = deferred();
	let reply: (key: string) => PaymentRefundResult = () => {
		throw new Error("socket hang up");
	};
	let sending: ReturnType<typeof post> | undefined;
	if (options.hold) {
		vi.spyOn(provider, "refund").mockImplementationOnce(async (_providerOrderId, args) => {
			entered.resolve();
			await release.promise;
			return reply(args.idempotencyKey);
		});
		sending = post("refund", { merchantRefundId: "split", totalAmount: sar(amount) });
		await entered.promise;
	} else {
		gateway.refundMode = "dropped";
		expect(
			(await post("refund", { merchantRefundId: "split", totalAmount: sar(amount) })).status,
		).toBe(409);
	}
	const journal = () => readCommands(String(t.orderRow().moneyCommands));
	const command = journal()[0];
	if (command?.state !== "pending" || !command.requestKey) throw new Error("missing command");
	const key = command.requestKey;
	if (!options.hold) t.ageCommands();
	const name = (refundIds: string[]) =>
		post("resolve-command", { commandId: command.id, outcome: "applied", refundIds });
	const notApplied = (disownRefundIds?: string[]) =>
		post("resolve-command", {
			commandId: command.id,
			outcome: "not_applied",
			...(disownRefundIds ? { disownRefundIds } : {}),
		});
	const assign = (refundIds: string[], commandId: string | null = command.id) =>
		post("resolve-refund-owner", { commandId, reason: "Verified on the dashboard", refundIds });
	const receipt = (
		refundId: string,
		amountMinor: number,
		state: NonNullable<PaymentMoneyOperation["state"]>,
		keyed: boolean | "observed" = true,
	) => {
		const op: PaymentMoneyOperation = {
			id: refundId,
			kind: "refunded",
			currency: "SAR",
			state,
			amountMinor,
			...(keyed ? { requestKey: key } : {}),
			...(keyed === "observed" ? { requestKeyAttribution: "observed" as const } : {}),
		};
		gateway.order(id).operations.push(op);
		return op;
	};
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	const retry = () => post("refund", { merchantRefundId: "split", totalAmount: sar(amount) });
	return {
		t,
		gateway,
		provider,
		id,
		post,
		journal,
		command,
		key,
		name,
		notApplied,
		assign,
		receipt,
		ledger,
		lookup,
		retry,
		setReply(next: (key: string) => PaymentRefundResult) {
			reply = next;
		},
		releaseReply() {
			release.resolve();
			if (!sending) throw new Error("no dispatch in flight");
			return sending;
		},
	};
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const terminal = (entry: JournalEntry | undefined) =>
	entry?.state === "released" || (entry?.state === "completed" && entry.awaiting === undefined);

/** The provider's reply naming the failed leg of a split: the primary refund object it created. */
const failedLegReply = (x: Fixture) => (key: string) =>
	({
		providerOrderId: x.id,
		refundId: "failed-leg",
		state: "failed",
		amountMinor: 0,
		operations: [
			{
				id: "failed-leg",
				kind: "refunded",
				currency: "SAR",
				state: "failed",
				amountMinor: 0,
				requestKey: key,
			},
		],
		raw: {},
	}) satisfies PaymentRefundResult;

/** A split read before the reply: the failed leg (seen at 280, then reporting 0) and the paid leg. */
async function failedThenPaid(x: Fixture) {
	const leg = x.receipt("failed-leg", 280, "pending");
	await x.post("reconcile");
	leg.state = "failed";
	leg.amountMinor = 0;
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({
		state: "completed",
		awaiting: { reopened: true },
		result: { state: "pending" },
	});
}

// ---------------------------------------------------------------------------------------------
// F1: the command's own late reply (or a late lookup answer) refreshes a reopened hold's result back
// to "failed", and a named split's result to the requested amount.

it("[F1] a late reply naming the failed leg keeps a reopened hold's result pending", async () => {
	const x = await fixture({ hold: true });
	await failedThenPaid(x);
	x.setReply(failedLegReply(x));
	const sent = await x.releaseReply();
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	// The 400 is still reserved by the reopened hold.
	expect(x.journal()[0]).toMatchObject({ awaiting: { reopened: true, amountMinor: 400 } });
	const replay = await x.retry();
	// gcc-r33: the original call answers { state: "failed", amountMinor: 400 }, the saved result is
	// rewritten to "failed" beside the live hold, and every retry replays "failed" while 120 moved.
	expect({
		answered: sent.body.state,
		saved: (x.journal()[0] as { result?: { state?: unknown } }).result?.state,
		replayed: replay.body.state,
	}).toEqual({ answered: "pending", saved: "pending", replayed: "pending" });
});

it("[F1] a named split settled while the dispatch is in flight keeps its amount after the late reply", async () => {
	const x = await fixture({ hold: true });
	await failedThenPaid(x);
	// Round 31 fix (rewritten expectation): the reopened hold now keeps the dispatch fields of the
	// read that saved the command during its dispatch, so the decision answers 409 while the request
	// is still on the wire, as for a pending command. Once the in-flight grace passes it is accepted;
	// the late reply then lands after the close, which is what this test checks.
	const early = await x.name(["failed-leg", "paid-leg"]);
	expect(early.status).toBe(409);
	expect(String(early.body.message)).toContain("in flight");
	x.t.ageCommands();
	expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	expect(terminal(x.journal()[0])).toBe(true);
	x.setReply(failedLegReply(x));
	await x.releaseReply();
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	const replay = await x.retry();
	// gcc-r33: the refresh rebuilds the result with `refundResponse` at the target amount, so the
	// terminal command says { state: "pending", amountMinor: 400 } for good, with nothing reserved.
	expect(replay.body).toMatchObject({ state: "succeeded", amountMinor: 120 });
});

it("control: a reopened hold whose split adds up settles at its live legs, and a late reply keeps it", async () => {
	const x = await fixture({ hold: true });
	const leg = x.receipt("failed-leg", 280, "pending");
	await x.post("reconcile");
	leg.state = "failed";
	leg.amountMinor = 0;
	await x.post("reconcile");
	x.receipt("paid-a", 200, "succeeded");
	x.receipt("paid-b", 200, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 400 } });
	expect(terminal(x.journal()[0])).toBe(true);
	x.setReply(failedLegReply(x));
	await x.releaseReply();
	expect((await x.retry()).body).toMatchObject({ state: "succeeded", amountMinor: 400 });
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(2);
});

it("control: a reopened hold without a late reply replays pending and stays stable across reads", async () => {
	const x = await fixture();
	await failedThenPaid(x);
	const before = JSON.stringify(x.journal());
	await x.post("reconcile");
	x.t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
	await x.t.sweep();
	expect(JSON.stringify(x.journal())).toBe(before);
	expect((await x.retry()).body).toMatchObject({ state: "pending" });
	// Over-reserved as for any unresolved split: 400 claimed beside the 120 booked.
	const big = await x.post("refund", { merchantRefundId: "rest", totalAmount: sar(2500) });
	expect(big.status).toBe(400);
	expect(big.body.code).toBe("REFUND_EXCEEDS_CAPTURED");
	x.gateway.refundMode = "succeeded";
	expect(
		(await x.post("refund", { merchantRefundId: "rest", totalAmount: sar(2480) })).status,
	).toBe(200);
});

// ---------------------------------------------------------------------------------------------
// F2: an ownership decision for a command saved as failed records no request key, so it is inert,
// and it then blocks the `resolve-command` correction that would have worked.

it("[F2] a keyless split assigned part by part, failed part first, settles at its paid part", async () => {
	const x = await fixture();
	const leg = x.receipt("failed-leg", 280, "pending", false);
	await x.post("reconcile");
	leg.state = "failed";
	leg.amountMinor = 0;
	x.receipt("paid-leg", 120, "succeeded", false);
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("pending");
	// The README's split row: "resolveRefundOwner assigning every part to the command".
	expect((await x.assign(["failed-leg"])).status).toBe(200);
	// The decided failure proves the request failed: the command is saved as failed (with its target).
	expect(x.journal()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
	expect((await x.assign(["paid-leg"])).status).toBe(200);
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	// gcc-r33: the second decision is recorded with no request key (`commandRequestKey` ignores
	// `failedTarget`), so it neither reopens nor settles the command: it stays "failed, 400".
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
});

it("[F2] after an inert decision, naming the full split on the failed command is refused", async () => {
	const x = await fixture();
	const leg = x.receipt("failed-leg", 280, "pending");
	await x.post("reconcile");
	leg.state = "failed";
	leg.amountMinor = 0;
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
	// o3: the paid part carries the key only as observed, so nothing reopens the failed command.
	x.receipt("paid-leg", 120, "succeeded", "observed");
	await x.post("reconcile");
	expect(x.journal()[0]).not.toHaveProperty("awaiting");
	expect((await x.assign(["paid-leg"])).status).toBe(200);
	const named = await x.post("resolve-command", {
		commandId: x.command.id,
		outcome: "applied",
		refundIds: ["failed-leg", "paid-leg"],
	});
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	// gcc-r33: 409 "the provider recorded refund paid-leg for another request": the keyless decision
	// makes the paid part foreign to the command's own claim, and re-deciding answers "unchanged".
	expect({ named: named.status, message: named.body.message }).toMatchObject({ named: 200 });
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
});

it("control (o3): without the decision, naming the full split corrects the failed command", async () => {
	const x = await fixture();
	const leg = x.receipt("failed-leg", 280, "pending");
	await x.post("reconcile");
	leg.state = "failed";
	leg.amountMinor = 0;
	await x.post("reconcile");
	x.receipt("paid-leg", 120, "succeeded", "observed");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ result: { state: "failed" } });
	expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	expect(terminal(x.journal()[0])).toBe(true);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("control: a keyless split assigned in one call settles at its paid part", async () => {
	const x = await fixture();
	const leg = x.receipt("failed-leg", 280, "pending", false);
	await x.post("reconcile");
	leg.state = "failed";
	leg.amountMinor = 0;
	x.receipt("paid-leg", 120, "succeeded", false);
	await x.post("reconcile");
	expect((await x.assign(["failed-leg", "paid-leg"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

// ---------------------------------------------------------------------------------------------
// F3 (residual o2): a failed part that reported 0 before any read saw its amount leaves no truthful
// exit.

it("[F3] a split whose failed part reported 0 before any read saw its amount closes at its paid part", async () => {
	const x = await fixture();
	x.receipt("failed-leg", 0, "failed");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ awaiting: { reopened: true } });
	const named = await x.name(["failed-leg", "paid-leg"]);
	const assigned = await x.assign(["failed-leg", "paid-leg"]);
	const released = await x.notApplied();
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	// gcc-r33: naming 409 ("120 minor units, not 400"), assigning 200 but inert, not_applied 409 (the
	// assignment made the paid part a confirmed carrier). The 400 stays reserved unless the operator
	// records the false decision that the 120 belongs to no command, which leaves "failed, 400".
	// Round 31 fix (rewritten expectation: the reviewer kept naming at 409): naming every part now
	// carries the claim at its live parts (`splitCarries`), so the first call settles the command at
	// 120; the assignment then records ownership of its own result's refunds, and not_applied is refused
	// for the verified result.
	expect({ named: named.status, assigned: assigned.status, released: released.status }).toEqual({
		named: 200,
		assigned: 200,
		released: 409,
	});
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	expect(terminal(x.journal()[0])).toBe(true);
});

it("control (o2): the only terminal exit today records a no-owner decision and leaves the command failed", async () => {
	const x = await fixture();
	x.receipt("failed-leg", 0, "failed");
	await x.post("reconcile");
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	expect((await x.assign(["paid-leg"], null)).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({
		state: "completed",
		result: { state: "failed", amountMinor: 400 },
	});
	expect(terminal(x.journal()[0])).toBe(true);
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

// ---------------------------------------------------------------------------------------------
// Nits and accepted residuals.

it("[N1] the capture floor counts an all-failed hold as fixed although not_applied releases it", async () => {
	const x = await fixture();
	expect((await x.name(["dash-1"])).status).toBe(200);
	x.receipt("dash-1", 400, "failed", false);
	await x.post("reconcile");
	const fixed = fixedClaimedRefundMinor(x.journal(), x.ledger());
	expect((await x.notApplied()).status).toBe(200);
	// gcc-r33: 400, so the capture scope says nothing of that floor can be released.
	expect(fixed).toBe(0);
});

it("[N2] the single-failure refusal says a hold waiting on other named refunds needs the refund named again", async () => {
	const x = await fixture();
	expect((await x.name(["a", "ghost"])).status).toBe(200);
	x.receipt("a", 0, "failed", false);
	await x.post("reconcile");
	const alone = await x.name(["a"]);
	expect(alone.status).toBe(409);
	expect(String(alone.body.message)).toContain("resolve-refund-owner");
	// gcc-r33: still held on "ghost"; only naming ["a"] again (now accepted) settles it, which neither
	// the 409 nor the README's "(the command then settles as failed)" says.
	// Round 31 fix (rewritten expectation): the reviewer offered two fixes; this one keeps the operator's
	// named "ghost" from being overridden by a decision about "a" alone, and states the second step in
	// the refusal (and the README). The control below shows the step settling the hold.
	expect(String(alone.body.message)).toContain("name this refund again");
	expect((await x.assign(["a"])).status).toBe(200);
	expect(terminal(x.journal()[0])).toBe(false);
	expect((await x.name(["a"])).status).toBe(200);
	expect(terminal(x.journal()[0])).toBe(true);
});

it("control (N2): naming the decided refund alone then settles the hold as failed", async () => {
	const x = await fixture();
	expect((await x.name(["a", "ghost"])).status).toBe(200);
	x.receipt("a", 0, "failed", false);
	await x.post("reconcile");
	expect((await x.assign(["a"])).status).toBe(200);
	expect((await x.name(["a"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
	expect(terminal(x.journal()[0])).toBe(true);
});

it("control (o5): a split settled while both parts were pending keeps its pending snapshot", async () => {
	const x = await fixture();
	x.receipt("paid-leg", 120, "pending");
	const leg = x.receipt("failed-leg", 280, "pending");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ result: { state: "pending", amountMinor: 400 } });
	leg.state = "failed";
	leg.amountMinor = 0;
	x.gateway.settleRefund(x.id, "paid-leg", "succeeded");
	await x.post("reconcile");
	x.t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
	await x.t.sweep();
	// Replays return the snapshot unchanged (the fixer's o5 note says a replay refreshes it; it does
	// not), and the callbacks carry the outcome.
	expect((await x.retry()).body).toMatchObject({ state: "pending", amountMinor: 400 });
	expect(x.t.callbacksOf("onRefundFailed")).toHaveLength(1);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
});

// ---------------------------------------------------------------------------------------------
// F4: a hold on a refund ID the provider never records has no exit.

it("[F4] a hold on a refund ID the provider never records can be released", async () => {
	const x = await fixture();
	expect((await x.name(["ghost"])).status).toBe(200);
	await x.post("reconcile");
	x.t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
	await x.t.sweep();
	// Every pass reads the named ID and the provider answers 404.
	expect(
		x.gateway.callsOf("fetchRefund").filter((call) => call.args[1] === "ghost").length,
	).toBeGreaterThanOrEqual(2);
	expect((await x.assign(["ghost"], null)).status).toBe(409);
	expect((await x.name(["ghost"])).status).toBe(200);
	expect(x.journal()[0]).toHaveProperty("awaiting");
	const released = await x.notApplied();
	expect(x.t.orderRow().refundedAmountMinor).toBe(0);
	// gcc-r33: 409 "This command already has a verified result": the 400 stays reserved for good.
	expect(released.status).toBe(200);
});

it("[F4] a Moyasar-shaped hold on the unrecorded refund ID clears on the request's key-proven failure", async () => {
	const x = await fixture({ single: true });
	// The README: "Name the refund itself ... On Moyasar that is <paymentId>:refund".
	expect((await x.name(["pay:refund"])).status).toBe(200);
	// The request failed: the adapter records it only under the request's attempt ID, with its key.
	x.receipt(`pay:refund-attempt:${x.key}`, 0, "failed");
	await x.post("reconcile");
	expect(x.t.orderRow().refundedAmountMinor).toBe(0);
	// gcc-r32 settled this hold as failed through the key fallback; round 30's outstanding-ID guard
	// now refuses that while the named ID is unrecorded, and no endpoint releases the hold.
	// Round 31 fix (rewritten expectation: the reviewer expected the automatic clear and a 409 here):
	// the outstanding guard stays, so a read never overrides the operator's named ID; the exit is the
	// operator's own not_applied, which reads the unrecorded named ID now (404) and releases the hold,
	// audited as a released record, since no live refund carries the command's key.
	expect(terminal(x.journal()[0])).toBe(false);
	const released = await x.notApplied();
	expect(released.status).toBe(200);
	expect(released.body.command).toBe("released");
	expect(terminal(x.journal()[0])).toBe(true);
	expect(x.t.orderRow().refundedAmountMinor).toBe(0);
});

// ---------------------------------------------------------------------------------------------
// Controls for the round-30 fix that no earlier test reached.

it("control: a hold that settled as failed keeps its target and reopens on a later paid part", async () => {
	const x = await fixture();
	// The operator names the refund before any read records it; it then fails under the confirmed key.
	expect((await x.name(["failed-leg"])).status).toBe(200);
	x.receipt("failed-leg", 0, "failed");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
	expect(x.journal()[0]).toHaveProperty("failedTarget");
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({
		awaiting: { reopened: true },
		result: { state: "pending" },
	});
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("control: a live refund another command's hold names never reopens a failed command", async () => {
	const x = await fixture();
	const leg = x.receipt("failed-leg", 280, "pending");
	await x.post("reconcile");
	leg.state = "failed";
	leg.amountMinor = 0;
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ result: { state: "failed" } });
	const second = await x.post("refund", { merchantRefundId: "other", totalAmount: sar(120) });
	expect(second.status).toBe(409);
	x.t.ageCommands();
	const other = String(second.body.commandId);
	expect(
		(
			await x.post("resolve-command", {
				commandId: other,
				outcome: "applied",
				refundIds: ["paid-leg"],
			})
		).status,
	).toBe(200);
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]).not.toHaveProperty("awaiting");
	expect(x.journal()[0]).toMatchObject({ result: { state: "failed" } });
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("[N3] a named split whose parts all failed is not settled past a live carrier of the key", async () => {
	const x = await fixture();
	const a = x.receipt("a", 280, "pending", false);
	const b = x.receipt("b", 120, "pending", false);
	x.receipt("c", 50, "succeeded");
	await x.post("reconcile");
	a.state = "failed";
	a.amountMinor = 0;
	b.state = "failed";
	b.amountMinor = 0;
	await x.post("reconcile");
	expect((await x.name(["a", "b"])).status).toBe(200);
	expect(x.t.orderRow().refundedAmountMinor).toBe(50);
	// gcc-r33: the split branch of bindHold settles "failed" without the liveCarrier check the
	// single-failure branch has; the follow-up read reopens it, dropping the operator's named IDs, and
	// the result says { state: "pending", amountMinor: 0 }.
	expect(x.journal()[0]).toMatchObject({ awaiting: { refundIds: ["a", "b"] } });
});

it("[N4] a failed reference match keeps its reservation after the key confirms the failure", async () => {
	const x = await fixture();
	x.gateway.voidPayment(x.id);
	await x.post("reconcile");
	const op = x.receipt("f", 0, "failed", false);
	op.reference = "split";
	await x.post("reconcile");
	// Settled failed by its merchant reference beside the payment-wide terminal fact, provisional on a
	// provider that takes several refunds: 400 stays reserved until evidence proves the match.
	expect(x.journal()[0]).toMatchObject({ result: { state: "failed" }, unproven: true });
	expect(x.journal()[0]).toHaveProperty("failedTarget");
	op.requestKey = x.key;
	await x.post("reconcile");
	// gcc-r33: the failedTarget branch returns before the P-B check, so the command's own key never
	// supersedes the reference match and the 400 stays reserved (not_applied still releases it).
	expect(x.journal()[0]).not.toHaveProperty("unproven");
});

it("control: a hold naming a failed part and a live part cannot be released", async () => {
	const x = await fixture();
	const a = x.receipt("a", 280, "pending", false);
	x.receipt("b", 50, "succeeded", false);
	await x.post("reconcile");
	a.state = "failed";
	a.amountMinor = 0;
	await x.post("reconcile");
	// A third part the operator saw on the dashboard is not recorded yet.
	expect((await x.name(["a", "b", "c"])).status).toBe(200);
	expect(x.journal()[0]).toHaveProperty("awaiting");
	const released = await x.notApplied();
	expect(released.status).toBe(409);
	expect(String(released.body.message)).toContain("verified result");
	expect(x.journal()[0]).toHaveProperty("awaiting");
	expect(x.t.orderRow().refundedAmountMinor).toBe(50);
});
