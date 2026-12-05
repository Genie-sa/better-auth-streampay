/**
 * Round 31 fix: coverage the review's own files do not give. Important 1 (dispatch fields on a result
 * a read saved during its dispatch; a late reply keeping a split's meaning), important 3 (a split saved
 * at its live parts keeps its target, so a part the operator missed reopens it; a carrier left unnamed
 * refuses the set), important 4 (the `not_applied` release of a hold naming refunds the order never
 * recorded rests on a read made for the decision), and the mutation gaps the reviewer listed: N9 (a
 * disputed live carrier never reopens a failed command) and N20 (the failed-result correction checks the
 * refunds it names). Amounts are minor units.
 */
import { expect, it, vi } from "vitest";
import { identityRefusal, PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation, PaymentRefundResult } from "../../src/payments/core/types";
import { attributionConflict } from "../../src/payments/plugins/attribution";
import { type JournalEntry, readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { type OrderFact, type OrderRecord, reduceFacts } from "../../src/payments/plugins/order";
import { deferred, FakeGateway, fakeProvider, makeInstance } from "./_harness";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });

/**
 * A 3000 capture on a provider that takes several refunds, and a 400 refund command whose dispatch is
 * lost (aged past its grace), or with `hold`, still in flight until `releaseReply`.
 */
async function fixture(options: { hold?: boolean } = {}) {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		capabilities: { multipleRefunds: true, refundsCarryRequestKey: false },
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const id = String((await t.startCheckout({ orderReferenceId: "fixer-31" })).body.providerOrderId);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	gateway.pay(id, 3000);
	expect((await post("reconcile")).status).toBe(200);
	vi.spyOn(provider, "findRefund").mockResolvedValue({ status: "inconclusive", reason: "lost" });
	const entered = deferred();
	const release = deferred();
	let reply: (key: string) => PaymentRefundResult = () => {
		throw new Error("socket hang up");
	};
	let sending: ReturnType<typeof post> | undefined;
	const body = { merchantRefundId: "split", totalAmount: sar(400) };
	if (options.hold) {
		vi.spyOn(provider, "refund").mockImplementationOnce(async (_order, args) => {
			entered.resolve();
			await release.promise;
			return reply(args.idempotencyKey);
		});
		sending = post("refund", body);
		await entered.promise;
	} else {
		gateway.refundMode = "dropped";
		expect((await post("refund", body)).status).toBe(409);
	}
	const journal = () => readCommands(String(t.orderRow().moneyCommands));
	const first = journal()[0];
	if (first?.state !== "pending" || !first.requestKey) throw new Error("missing command");
	const commandId = first.id;
	const key = first.requestKey;
	if (!options.hold) t.ageCommands();
	const receipt = (
		refundId: string,
		amountMinor: number,
		state: NonNullable<PaymentMoneyOperation["state"]>,
		keyed: string | false = key,
	) => {
		const op: PaymentMoneyOperation = {
			id: refundId,
			kind: "refunded",
			currency: "SAR",
			state,
			amountMinor,
			...(keyed !== false ? { requestKey: keyed } : {}),
		};
		gateway.order(id).operations.push(op);
		return op;
	};
	return {
		t,
		gateway,
		provider,
		id,
		post,
		journal,
		commandId,
		key,
		receipt,
		command: () => journal()[0],
		name: (refundIds: string[], command = commandId) =>
			post("resolve-command", { commandId: command, outcome: "applied", refundIds }),
		notApplied: () => post("resolve-command", { commandId, outcome: "not_applied" }),
		assign: (refundIds: string[], owner: string | null = commandId) =>
			post("resolve-refund-owner", { commandId: owner, reason: "Dashboard", refundIds }),
		retry: () => post("refund", body),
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

const terminal = (entry: JournalEntry | undefined) =>
	entry?.state === "released" || (entry?.state === "completed" && entry.awaiting === undefined);

/** The failed leg, seen at 280 and then failing with 0, saves the command as failed. */
async function savedFailed(x: Awaited<ReturnType<typeof fixture>>) {
	const leg = x.receipt("failed-leg", 280, "pending");
	await x.post("reconcile");
	leg.state = "failed";
	leg.amountMinor = 0;
	await x.post("reconcile");
	expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
}

// ---------------------------------------------------------------------------------------------
// Important 1: a result a read saved during its own dispatch keeps the dispatch fields.

it("I1: a result saved as failed during its dispatch, and its reopened hold, wait out the in-flight grace on both endpoints", async () => {
	const x = await fixture({ hold: true });
	await savedFailed(x);
	expect(x.command()).toHaveProperty("token");
	const decided = await x.assign(["failed-leg"]);
	expect(decided.status).toBe(409);
	expect(decided.body.commandId).toBe(x.commandId);
	expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(409);
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
	expect(x.command()).toHaveProperty("token");
	const admin = await x.t.http<{ commands: Array<{ id: string; inFlight: boolean }> }>(
		"GET",
		`/gcc-payments/admin/orders/${x.id}`,
		{ headers: x.t.adminHeaders },
	);
	expect(admin.body.commands.find((command) => command.id === x.commandId)?.inFlight).toBe(true);
	expect((await x.notApplied()).status).toBe(409);
	expect((await x.assign(["paid-leg"])).status).toBe(409);
	x.t.ageCommands();
	expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
	expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	x.setReply(() => {
		throw new Error("socket hang up");
	});
	expect((await x.releaseReply()).status).toBeLessThan(500);
	expect((await x.retry()).body).toMatchObject({ state: "succeeded", amountMinor: 120 });
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("I1: a read that completes a command whose dispatch is quiet drops the dispatch fields", async () => {
	const x = await fixture();
	await savedFailed(x);
	expect(x.command()).not.toHaveProperty("token");
	expect(x.command()).not.toHaveProperty("leaseUntil");
	expect((await x.assign(["failed-leg"])).status).toBe(200);
});

it("I1: a late reply on a split settled while both parts were pending states the split at its live parts", async () => {
	const x = await fixture({ hold: true });
	x.receipt("paid-leg", 120, "pending");
	const leg = x.receipt("failed-leg", 280, "pending");
	await x.post("reconcile");
	expect(x.command()).toMatchObject({ result: { state: "pending", amountMinor: 400 } });
	leg.state = "failed";
	leg.amountMinor = 0;
	x.gateway.settleRefund(x.id, "paid-leg", "succeeded");
	await x.post("reconcile");
	// The command's own reply names its primary refund object, the failed leg, failed at 0.
	x.setReply((key) => ({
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
	}));
	const answered = await x.releaseReply();
	expect(answered.body).toMatchObject({ state: "succeeded", amountMinor: 120 });
	// The reply refreshes the snapshot from the ledger with the split's meaning: never the command's
	// amount beside a failed part. The short result keeps its target.
	expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	expect(x.command()).toHaveProperty("failedTarget");
	expect((await x.retry()).body).toMatchObject({ state: "succeeded", amountMinor: 120 });
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
});

// ---------------------------------------------------------------------------------------------
// Important 3: a split whose failed part never showed an amount.

it("I3: a split settled at its live parts reopens on a live part the operator missed, then settles as the parts add up", async () => {
	const x = await fixture();
	x.receipt("failed-leg", 0, "failed");
	await x.post("reconcile");
	x.receipt("paid-leg", 120, "succeeded");
	await x.post("reconcile");
	expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
	expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	expect(x.command()).toHaveProperty("failedTarget");
	// Its own parts never reopen it.
	await x.post("reconcile");
	expect(terminal(x.command())).toBe(true);
	// A third part under the confirmed key, which the operator did not name, reopens it.
	x.receipt("late-leg", 280, "succeeded");
	await x.post("reconcile");
	expect(x.command()).toMatchObject({
		state: "completed",
		result: { state: "succeeded", amountMinor: 400 },
	});
	expect(terminal(x.command())).toBe(true);
	expect(x.command()).not.toHaveProperty("failedTarget");
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(2);
});

it("I3: naming a split whose failed part never showed an amount is refused while a carrier of the key is left out", async () => {
	const x = await fixture();
	x.receipt("failed-leg", 0, "failed");
	await x.post("reconcile");
	x.receipt("paid-leg", 120, "succeeded");
	x.receipt("other-leg", 50, "pending");
	await x.post("reconcile");
	expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
	const named = await x.name(["failed-leg", "paid-leg"]);
	expect(named.status).toBe(409);
	expect(String(named.body.message)).toContain("not 400");
	expect((await x.name(["failed-leg", "paid-leg", "other-leg"])).status).toBe(200);
	expect(x.command()).toMatchObject({ result: { state: "pending", amountMinor: 170 } });
});

it("I3: a split whose failed part never showed an amount is refused when its live parts exceed the claim", async () => {
	const x = await fixture();
	x.receipt("failed-leg", 0, "failed", false);
	x.receipt("paid-leg", 450, "succeeded", false);
	await x.post("reconcile");
	expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(409);
	expect(x.command()?.state).toBe("pending");
});

// ---------------------------------------------------------------------------------------------
// Important 4: not_applied on a hold naming refunds the order never recorded.

it("I4: a hold naming an unrecorded refund stays when the refund's own read fails", async () => {
	const x = await fixture();
	expect((await x.name(["ghost"])).status).toBe(200);
	vi.spyOn(x.provider, "fetchRefund").mockRejectedValue(
		new PaymentProviderError("fake", "service unavailable", { status: 503 }),
	);
	const released = await x.notApplied();
	expect(released.status).toBe(409);
	expect(String(released.body.message)).toContain("own read shows money or could not be made");
	expect(x.command()).toHaveProperty("awaiting");
});

it("I4: a hold naming an unrecorded refund stays when the refund's own read shows money", async () => {
	const x = await fixture();
	expect((await x.name(["ghost"])).status).toBe(200);
	vi.spyOn(x.provider, "fetchRefund").mockResolvedValue({
		id: "ghost",
		kind: "refunded",
		currency: "SAR",
		state: "succeeded",
		amountMinor: 400,
	});
	expect((await x.notApplied()).status).toBe(409);
});

it("I4: a hold naming another order's refund is released when its own read refuses it as foreign", async () => {
	const x = await fixture();
	expect((await x.name(["elsewhere"])).status).toBe(200);
	vi.spyOn(x.provider, "fetchRefund").mockRejectedValue(
		identityRefusal("fake", "the refund belongs to another charge"),
	);
	const released = await x.notApplied();
	expect(released.status).toBe(200);
	expect(x.command()?.state).toBe("released");
	expect(x.t.orderRow().refundedAmountMinor).toBe(0);
});

it("I4: a hold naming a failed refund and an unrecorded one is released only while no live refund carries the key", async () => {
	const x = await fixture();
	expect((await x.name(["a", "ghost"])).status).toBe(200);
	x.receipt("a", 0, "failed", false);
	x.receipt("live", 120, "succeeded");
	await x.post("reconcile");
	expect(x.command()).toHaveProperty("awaiting");
	const refused = await x.notApplied();
	expect(refused.status).toBe(409);
	expect(String(refused.body.message)).toContain("live");
	expect((await x.assign(["live"], null)).status).toBe(200);
	expect((await x.notApplied()).status).toBe(200);
	expect(x.command()?.state).toBe("released");
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
});

// ---------------------------------------------------------------------------------------------
// Mutation gaps the reviewer listed.

function apply(row: OrderRecord, facts: OrderFact[]): OrderRecord {
	const { patch } = reduceFacts(row, { id: "test" }, facts, {
		owes: () => true,
		logger: { warn() {} },
	});
	return patch ? { ...row, ...patch, version: (row.version ?? 0) + 1 } : row;
}

it("N9: a live refund disputed between two commands never reopens a command saved as failed", () => {
	const base: OrderRecord = {
		id: "order",
		orderReferenceId: "order",
		provider: "test",
		providerOrderId: "p",
		amountMinor: 10000,
		currency: "SAR",
		status: "new",
		capturedAmountMinor: 0,
		refundedAmountMinor: 0,
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};
	const target = { reference: "r", amountMinor: 3000, requestKey: "k", providerOrderId: "p" };
	const failed: JournalEntry = {
		key: '["refund","r"]',
		hash: "h",
		id: "cmd",
		state: "completed",
		result: { refundId: "f", providerOrderId: "p", amountMinor: 3000, state: "failed" },
		failedTarget: target,
	};
	let row = apply(base, [{ kind: "captured", currency: "SAR", amountMinor: 10000, id: "c" }]);
	row = { ...row, moneyCommands: JSON.stringify([failed]) };
	const live = (key: string): OrderFact => ({
		kind: "refund",
		id: "r2",
		amountMinor: 1200,
		state: "succeeded",
		currency: "SAR",
		requestKey: "k",
		request: { key },
	});
	row = apply(row, [live("k"), live("other")]);
	expect(readLedger(row.appliedOperations).entries["test:refunded:r2"]).toMatchObject({
		request: null,
	});
	// The disputed refund carries the command's key confirmed, but two commands were reported for it:
	// it is nobody's proof, so the saved failure stands.
	expect(readCommands(row.moneyCommands)[0]).not.toHaveProperty("awaiting");
	expect(readCommands(row.moneyCommands)[0]).toMatchObject({ result: { state: "failed" } });
	// Control: the same refund undisputed reopens it.
	const undisputed = apply(
		{ ...apply(base, [{ kind: "captured", currency: "SAR", amountMinor: 10000, id: "c" }]) },
		[],
	);
	const reopened = apply({ ...undisputed, moneyCommands: JSON.stringify([failed]) }, [live("k")]);
	expect(readCommands(reopened.moneyCommands)[0]).toMatchObject({ awaiting: { reopened: true } });
});

it("N20: the failed-result correction refuses another command's refund and one recorded for another request", async () => {
	const x = await fixture();
	await savedFailed(x);
	const second = await x.post("refund", { merchantRefundId: "other", totalAmount: sar(120) });
	expect(second.status).toBe(409);
	x.t.ageCommands();
	const other = String(second.body.commandId);
	expect((await x.name(["paid-leg"], other)).status).toBe(200);
	x.receipt("paid-leg", 120, "succeeded", false);
	x.receipt("foreign-leg", 280, "succeeded", "another-request");
	await x.post("reconcile");
	expect(x.command()).toMatchObject({ result: { state: "failed" } });
	const owned = await x.name(["failed-leg", "paid-leg"]);
	expect(owned.status).toBe(409);
	expect(String(owned.body.message)).toContain("another command already answers");
	const foreign = await x.name(["failed-leg", "foreign-leg"]);
	expect(foreign.status).toBe(409);
	expect(String(foreign.body.message)).toContain("for another request");
	expect(x.command()).toMatchObject({ result: { state: "failed" } });
	expect(x.command()).not.toHaveProperty("awaiting");
});

// ---------------------------------------------------------------------------------------------
// Live-run note N17-2: the refusal for a refund disowned for an earlier same-key command names the fix.

it("N17-2: a refund disowned for an earlier command with the same key names both exits", () => {
	const journal: JournalEntry[] = [
		{
			key: "released:old",
			hash: "h",
			id: "old",
			state: "released",
			operation: "refund",
			reference: "r",
			disownedRefundIds: ["x"],
			requestKey: "k",
		},
	];
	const ledger = { entries: {} };
	const problem = attributionConflict(journal, ledger, "new", { requestKey: "k" }, ["x"]);
	expect(problem).toContain("resolve-refund-owner");
	expect(problem).toContain("belongs to no command");
	expect(problem).toContain("not_applied");
});
