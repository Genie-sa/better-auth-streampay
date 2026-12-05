/**
 * Round 32 (engine review of gcc-r34): reproductions for `review-r32-engine.md`, each beside passing
 * controls. Tests named `[I…]` or `[N…]` fail on gcc-r34 by design; `control:` tests pass. The order
 * fixture is the round-31 one (`round31-engine.test.ts`). Amounts are minor units.
 */
import { expect, it, vi } from "vitest";
import type { PaymentMoneyOperation, PaymentRefundResult } from "../../src/payments/core/types";
import {
	dispatchMayBeActive,
	type JournalEntry,
	readCommands,
} from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { DISPATCH_LEASE_MS, IN_FLIGHT_GRACE_MS } from "../../src/payments/plugins/money-command";
import { deferred, FakeGateway, fakeProvider, makeInstance } from "./_harness";
import { moyasarApi } from "./_moyasar-api";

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

const resultOf = (entry: JournalEntry | undefined) =>
	(entry as { result?: { state?: unknown; amountMinor?: unknown } } | undefined)?.result;

// ---------------------------------------------------------------------------------------------
// I1: the command's own answer reaching it while it is still pending reopens it in the same write,
// yet answers, and saves, the failure.

it("[I1] a late reply after the paid part keeps the reopened hold's result and answer pending", async () => {
	const x = await fixture({ hold: true });
	// The paid part's webhook arrives before the slow reply; nothing has recorded the failed part yet.
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("pending");
	x.setReply(failedLegReply(x));
	const sent = await x.releaseReply();
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	// The same write recorded the failure, saved the command failed and reopened it on the paid part.
	expect(x.journal()[0]).toMatchObject({ awaiting: { reopened: true, amountMinor: 400 } });
	const replay = await x.retry();
	// gcc-r34: the pending path refreshes the reply onto the reopened hold (`withResult`), so the hold
	// says { state: "failed", amountMinor: 400 }, the original call answers "failed", and so does every
	// retry, while 120 moved and 400 is reserved.
	expect({
		answered: sent.body.state,
		saved: resultOf(x.journal()[0])?.state,
		replayed: replay.body.state,
	}).toEqual({ answered: "pending", saved: "pending", replayed: "pending" });
});

it("[I1] a found lookup after the paid part keeps the reopened hold's result and answer pending", async () => {
	const x = await fixture();
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("pending");
	// A merchant retry runs the recovery lookup, which finds the request's failed leg by its key.
	x.lookup.mockResolvedValue({
		status: "found",
		operation: {
			id: "failed-leg",
			kind: "refunded",
			currency: "SAR",
			state: "failed",
			amountMinor: 0,
			requestKey: x.key,
		},
	});
	const answered = await x.retry();
	x.lookup.mockResolvedValue({ status: "inconclusive", reason: "lost reply" });
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.journal()[0]).toMatchObject({ awaiting: { reopened: true } });
	x.t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
	await x.t.sweep();
	const replay = await x.retry();
	expect(x.gateway.callsOf("refund")).toHaveLength(1);
	// gcc-r34: { state: "failed", amountMinor: 400 } on the retry that ran the lookup, on the saved hold
	// and on every later retry.
	expect({
		answered: answered.body.state,
		saved: resultOf(x.journal()[0])?.state,
		replayed: replay.body.state,
	}).toEqual({ answered: "pending", saved: "pending", replayed: "pending" });
});

it("[I1] a reply superseding a provisional match answers pending when its write reopens the command", async () => {
	const x = await fixture({ hold: true });
	// A dashboard refund under the command's merchant reference: a provisional, unproven match.
	const byReference = x.receipt("by-ref", 400, "succeeded", false);
	byReference.reference = "split";
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ unproven: true });
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	x.setReply(failedLegReply(x));
	const sent = await x.releaseReply();
	expect(x.journal()[0]).toMatchObject({
		awaiting: { reopened: true },
		result: { state: "pending" },
	});
	expect((await x.retry()).body.state).toBe("pending");
	// gcc-r34: the supersede path answers the reply's own "failed" while the hold it saved says pending.
	expect(sent.body.state).toBe("pending");
});

it("control (I1): a reply that lands before any paid part answers failed, and the reopen then says pending", async () => {
	const x = await fixture({ hold: true });
	x.setReply(failedLegReply(x));
	const sent = await x.releaseReply();
	expect(sent.body.state).toBe("failed");
	expect(x.journal()[0]).toMatchObject({ result: { state: "failed" } });
	expect(x.journal()[0]).toHaveProperty("failedTarget");
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({
		awaiting: { reopened: true },
		result: { state: "pending", amountMinor: 400 },
	});
	expect((await x.retry()).body.state).toBe("pending");
});

it("control (I1): naming both parts closes the contradicted hold at the paid part", async () => {
	const x = await fixture({ hold: true });
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	x.setReply(failedLegReply(x));
	await x.releaseReply();
	x.t.ageCommands();
	expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	expect(terminal(x.journal()[0])).toBe(true);
	expect((await x.retry()).body).toMatchObject({ state: "succeeded", amountMinor: 120 });
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

// ---------------------------------------------------------------------------------------------
// I2: the relaxed split rule needs every failed part unseen; a split with one failed part seen at its
// amount and another never seen still has no truthful exit.

it("[I2] a three-part split with one failed part seen at its amount and one never seen closes at its paid part", async () => {
	const x = await fixture();
	const seen = x.receipt("f-seen", 100, "pending");
	await x.post("reconcile");
	seen.state = "failed";
	seen.amountMinor = 0;
	x.receipt("f-unseen", 0, "failed");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
	x.receipt("paid", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ awaiting: { reopened: true } });
	const named = await x.name(["f-seen", "f-unseen", "paid"]);
	const assigned = await x.assign(["f-seen", "f-unseen", "paid"]);
	const released = await x.notApplied();
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	expect(released.status).toBe(409);
	// gcc-r34: naming answers 409 "the order records these refunds with 220 minor units, not 400",
	// assigning answers 200 but settles nothing, and not_applied is refused (the paid part is a confirmed
	// carrier). 400 stays reserved unless the operator records the false decision that the 120 belongs
	// to no command, which leaves "failed, 400".
	expect({ named: named.status, assigned: assigned.status }).toEqual({ named: 200, assigned: 200 });
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	expect(terminal(x.journal()[0])).toBe(true);
});

it("control (I2): with every failed part unseen, naming all three parts closes at the paid part", async () => {
	const x = await fixture();
	x.receipt("f-a", 0, "failed");
	x.receipt("f-b", 0, "failed");
	await x.post("reconcile");
	x.receipt("paid", 120, "succeeded");
	await x.post("reconcile");
	expect((await x.name(["f-a", "f-b", "paid"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	expect(terminal(x.journal()[0])).toBe(true);
});

// ---------------------------------------------------------------------------------------------
// Controls for the round-31 changes.

it("control (n1): a keyless part the operator missed can be assigned, which reopens and settles the command", async () => {
	const x = await fixture();
	x.receipt("failed-leg", 0, "failed");
	await x.post("reconcile");
	x.receipt("paid-leg", 120, "succeeded");
	x.receipt("missed", 280, "succeeded", false);
	await x.post("reconcile");
	// The operator names two parts and misses the keyless one: the relaxed rule settles short.
	expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	expect(x.journal()[0]).toHaveProperty("failedTarget");
	expect((await x.assign(["missed"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 400 } });
	expect(terminal(x.journal()[0])).toBe(true);
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(2);
});

it("control: a confirmed part the operator left out of a short result reopens it, and it settles in full", async () => {
	const x = await fixture();
	x.receipt("failed-leg", 0, "failed");
	await x.post("reconcile");
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	x.receipt("late-leg", 280, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 400 } });
	expect(terminal(x.journal()[0])).toBe(true);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(2);
});

it("control (n4): dispatch fields kept after the reply expire within one lease and one grace", async () => {
	const x = await fixture({ hold: true });
	const leg = x.receipt("failed-leg", 280, "pending");
	await x.post("reconcile");
	leg.state = "failed";
	leg.amountMinor = 0;
	await x.post("reconcile");
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	const order = async () =>
		(
			await x.t.http<{ commands: Array<{ id: string; inFlight: boolean }> }>(
				"GET",
				`/gcc-payments/admin/orders/${x.id}`,
				{ headers: x.t.adminHeaders },
			)
		).body.commands.find((command) => command.id === x.command.id);
	expect((await order())?.inFlight).toBe(true);
	x.setReply(failedLegReply(x));
	await x.releaseReply();
	const entry = x.journal()[0] as { leaseUntil?: number; reservedAt?: number };
	const now = Date.now();
	expect(entry.leaseUntil).toBeLessThanOrEqual(now + DISPATCH_LEASE_MS);
	expect(dispatchMayBeActive(entry, now + DISPATCH_LEASE_MS + IN_FLIGHT_GRACE_MS + 1)).toBe(false);
	x.t.ageCommands();
	expect((await order())?.inFlight).toBe(false);
	expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
});

it("control: a hold naming more than 50 unrecorded refunds is not read at the call, and is refused", async () => {
	const x = await fixture();
	const ids = Array.from({ length: 51 }, (_, index) => `ghost-${index}`);
	expect((await x.name(ids)).status).toBe(200);
	const before = x.gateway.callsOf("fetchRefund").length;
	const released = await x.notApplied();
	expect(released.status).toBe(409);
	expect(x.gateway.callsOf("fetchRefund").length - before).toBeLessThanOrEqual(50);
	// Renaming the hold to the IDs that matter, then releasing, is the route out.
	expect((await x.name(["ghost-0"])).status).toBe(200);
	expect((await x.notApplied()).status).toBe(200);
});

it("control: a named refund whose read at the call shows money keeps the hold", async () => {
	const x = await fixture();
	expect((await x.name(["ghost"])).status).toBe(200);
	vi.spyOn(x.provider, "fetchRefund").mockImplementation(async (_order, refundId) => ({
		id: refundId,
		kind: "refunded",
		currency: "SAR",
		state: "pending",
		amountMinor: 400,
	}));
	// The reads at the call show 400 pending; the follow-up read books it, so the hold waits on it.
	expect((await x.notApplied()).status).toBe(409);
	expect(x.journal()[0]).toHaveProperty("awaiting");
});

it("control: the Moyasar hold on <paymentId>:refund for a request that moved no money is released by the real adapter", async () => {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.00", currency: "SAR" },
				description: "Order",
			}),
		},
	});
	expect((await t.startCheckout({ provider: "moyasar", orderReferenceId: "r32" })).status).toBe(
		200,
	);
	const id = api.lastId();
	const post = (route: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${route}`, { body, headers: t.adminHeaders });
	api.show("invoice-paid");
	expect((await post("reconcile")).status).toBe(200);
	api.onRefund = () => {
		throw new TypeError("lost response");
	};
	expect(
		(
			await post("refund", {
				merchantRefundId: "r32",
				totalAmount: { amount: "4.00", currency: "SAR" },
			})
		).body.code,
	).toBe("REFUND_OUTCOME_UNKNOWN");
	api.onRefund = null;
	t.ageCommands();
	const payment = (api.render(id).payments as Array<Record<string, unknown>>).find(
		(candidate) => candidate.status === "paid",
	);
	const commandId = String(readCommands(String(t.orderRow().moneyCommands))[0]?.id);
	expect(
		(
			await post("resolve-command", {
				commandId,
				outcome: "applied",
				refundIds: [`${String(payment?.id)}:refund`],
			})
		).status,
	).toBe(200);
	expect((await post("reconcile")).status).toBe(200);
	// The adapter answers 0 and `unknown` for the payment's refund (paid, nothing refunded): no money.
	const released = await post("resolve-command", { commandId, outcome: "not_applied" });
	expect(released.status).toBe(200);
	expect(released.body.command).toBe("released");
	expect(t.orderRow().refundedAmountMinor).toBe(0);
});

// ---------------------------------------------------------------------------------------------
// Nits.

it("[N1] a release by not_applied over unshown refunds keeps the named IDs on the released record", async () => {
	const x = await fixture();
	expect((await x.name(["ghost"])).status).toBe(200);
	const released = await x.notApplied();
	expect(released.status).toBe(200);
	const record = x.journal()[0] as unknown as Record<string, unknown>;
	expect(record.state).toBe("released");
	// gcc-r34: the released record is `{ key, hash, id, state, operation, reference }`; the operator's
	// earlier applied word (its named IDs) and the read that overrode it survive only in a log line.
	expect(JSON.stringify(record)).toContain("ghost");
});

it("[N2] a refund read that answers with another refund ID carrying money does not count as unshown", async () => {
	const x = await fixture();
	expect((await x.name(["ghost"])).status).toBe(200);
	vi.spyOn(x.provider, "fetchRefund").mockImplementation(async () => ({
		id: "alias-of-ghost",
		kind: "refunded",
		currency: "SAR",
		state: "succeeded",
		amountMinor: 400,
	}));
	// gcc-r34: "another refund ID" is a foreign read, so the named ID counts as unshown and the hold is
	// released although the read showed 400 succeeded.
	expect((await x.notApplied()).status).toBe(409);
});

// ---------------------------------------------------------------------------------------------
// Controls for mutation gaps (round 32).

it("control: a short result reopened by a missed confirmed part says pending at the command's amount, not the operator's word", async () => {
	const x = await fixture();
	x.receipt("failed-leg", 0, "failed");
	await x.post("reconcile");
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({
		result: { state: "succeeded", amountMinor: 120, resolvedByOperator: true },
	});
	// A third part under the key that does not add up: the command reopens and waits.
	x.receipt("late-leg", 100, "succeeded");
	await x.post("reconcile");
	const entry = x.journal()[0];
	expect(entry).toMatchObject({
		awaiting: { reopened: true, amountMinor: 400 },
		result: { state: "pending", amountMinor: 400 },
	});
	expect(resultOf(entry)).not.toHaveProperty("resolvedByOperator");
	expect((await x.retry()).body).toMatchObject({ state: "pending", amountMinor: 400 });
});

it("control: naming only keyless failed parts that never showed an amount is refused, and not_applied releases", async () => {
	const x = await fixture();
	x.receipt("a", 0, "failed", false);
	x.receipt("b", 0, "failed", false);
	await x.post("reconcile");
	// Unknown shares, no live part and no proof: the relaxed rule needs a live part, so naming is refused.
	const named = await x.name(["a", "b"]);
	expect(named.status).toBe(409);
	expect(x.journal()[0]?.state).toBe("pending");
	expect((await x.notApplied()).status).toBe(200);
	expect(x.journal()[0]?.state).toBe("released");
});

it("control (B): assigning parts whose live money exceeds the command beside an unseen failure settles nothing", async () => {
	const x = await fixture();
	x.receipt("failed-leg", 0, "failed");
	x.receipt("p1", 300, "succeeded");
	x.receipt("p2", 200, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("pending");
	expect((await x.assign(["failed-leg", "p1", "p2"])).status).toBe(200);
	expect(x.journal()[0]?.state).toBe("pending");
	expect(x.t.orderRow().refundedAmountMinor).toBe(500);
});

// ---------------------------------------------------------------------------------------------
// Fixer controls (round 32).

it("control (fixer, I2): the same three-part split closes by assignment alone at its paid part", async () => {
	const x = await fixture();
	const seen = x.receipt("f-seen", 100, "pending");
	await x.post("reconcile");
	seen.state = "failed";
	seen.amountMinor = 0;
	x.receipt("f-unseen", 0, "failed");
	await x.post("reconcile");
	x.receipt("paid", 120, "succeeded");
	await x.post("reconcile");
	expect(x.journal()[0]).toMatchObject({ awaiting: { reopened: true } });
	expect((await x.assign(["f-seen", "f-unseen", "paid"])).status).toBe(200);
	expect(x.journal()[0]).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	expect(terminal(x.journal()[0])).toBe(true);
	expect((await x.retry()).body).toMatchObject({ state: "succeeded", amountMinor: 120 });
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});
