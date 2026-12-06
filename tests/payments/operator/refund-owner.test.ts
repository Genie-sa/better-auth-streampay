import { describe, expect, it, vi } from "vitest";
import type { PaymentMoneyOperation } from "../../../src/payments/core/types";
import { fixedClaimedRefundMinor } from "../../../src/payments/plugins/attribution";
import { type Ledger, recordFact } from "../../../src/payments/plugins/ledger";
import {
	deferred,
	disputeCapture,
	type Instance,
	type LostRefund,
	type LostRefundOptions,
	lostRefundCommand,
	paidOrder,
	sar,
} from "../_harness";

const keyed = { refundsCarryRequestKey: true };
const promisesKey: LostRefundOptions = {
	capabilities: keyed,
	paidMinor: 900,
	lookup: "inconclusive",
};
const bigCapture: LostRefundOptions = { paidMinor: 3000, lookup: "inconclusive" };
const bigKeyed: LostRefundOptions = { ...bigCapture, capabilities: keyed };

const booked = (t: Instance) => ({
	refunded: t.orderRow().refundedAmountMinor,
	callbacks: t.callbacksOf("onRefunded").length,
});

const retry = (x: LostRefund) =>
	x.admin("refund", { merchantRefundId: "lost", totalAmount: sar(400) });

/** Another refund command on the order whose dispatch is lost too, aged past its grace. */
async function lostAgain(x: LostRefund, merchantRefundId: string, amountMinor = 400) {
	x.gateway.refundMode = "dropped";
	const sent = await x.admin("refund", { merchantRefundId, totalAmount: sar(amountMinor) });
	expect(sent.status).toBe(409);
	const commandId = String(sent.body.commandId);
	const entry = x.t.commands().find((candidate) => candidate.id === commandId);
	if (entry?.state !== "pending" || !entry.requestKey) throw new Error("missing pending command");
	x.t.ageCommands();
	return {
		commandId,
		key: entry.requestKey,
		resolve: (outcome: "applied" | "not_applied", extra: Record<string, unknown> = {}) =>
			x.admin("resolve-command", { commandId, outcome, ...extra }),
	};
}

/** A paid 3000 order whose refunds carry the request key, with `refund` already booked by a read. */
async function bookedWith(refund: Omit<PaymentMoneyOperation, "kind" | "currency">) {
	const order = await paidOrder({ capabilities: keyed, paidMinor: 3000 });
	order.gateway.order(order.id).operations.push({ kind: "refunded", currency: "SAR", ...refund });
	await order.admin("reconcile");
	return order;
}

describe("disowning observed refunds", () => {
	it("lets an operator disown an observed-only dashboard refund after checking that the dispatch was lost", async () => {
		const x = await lostRefundCommand(promisesKey);
		x.receipt("dashboard", 120, { attribution: "observed" });
		await x.admin("reconcile");
		expect(x.t.orderRow().refundedAmountMinor).toBe(120);
		expect(x.t.commands()[0]?.state).toBe("pending");
		expect((await x.resolve("applied", { refundId: "dashboard" })).status).toBe(409);
		// The observed key may be the command's own refund: the release takes an explicit disown of it.
		const plain = await x.resolve("not_applied");
		expect(plain.status).toBe(409);
		expect(String(plain.body.message)).toContain('disownRefundIds: ["dashboard"]');
		const disown = (disownRefundIds: string[]) => x.resolve("not_applied", { disownRefundIds });
		expect((await disown(["dashboard", "other"])).status).toBe(409);
		const rejection = await disown(["dashboard"]);
		expect(rejection.status).toBe(200);
		expect(rejection.body).toMatchObject({ command: "released", disownedRefundIds: ["dashboard"] });
		expect(x.t.commands()[0]).toMatchObject({
			state: "released",
			disownedRefundIds: ["dashboard"],
			requestKey: x.key,
		});
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		expect((await disown(["dashboard"])).body).toMatchObject({
			command: "unchanged",
			disownedRefundIds: ["dashboard"],
		});
		// The reservation is gone, so the next command is no longer blocked.
		x.gateway.refundMode = "succeeded";
		expect(
			(await x.admin("refund", { merchantRefundId: "next", totalAmount: sar(100) })).status,
		).toBe(200);
	});

	it("never disowns a refund whose key a read confirmed, even beside a foreign observed key", async () => {
		const x = await lostRefundCommand(promisesKey);
		const receipt = x.receipt("real", 120, { key: "foreign", attribution: "observed" });
		await x.admin("reconcile");
		receipt.requestKey = x.key;
		receipt.requestKeyAttribution = "confirmed";
		await x.admin("reconcile");
		expect(x.t.commands()[0]?.state).toBe("pending");
		const answer = await x.resolve("not_applied", { disownRefundIds: ["real"] });
		expect(answer.status).toBe(409);
		expect(String(answer.body.message)).toContain("confirmed");
		expect(Object.values(x.t.ledger().entries).find((e) => e.id === "real")).toMatchObject({
			succeeded: {
				requestKey: null,
				requestKeys: [{ key: "foreign", observed: true }, { key: x.key }],
			},
		});
	});

	for (const count of [2]) {
		it(`can disown the entire recorded set of ${count} observed-only refunds`, async () => {
			const x = await lostRefundCommand(promisesKey);
			const ids = Array.from(
				{ length: count },
				(_, i) => x.receipt(`dashboard-${i}`, 1, { attribution: "observed" }).id,
			);
			await x.admin("reconcile");
			const release = (names: string[]) => x.resolve("not_applied", { disownRefundIds: names });
			expect((await release(ids.slice(1))).status).toBe(409);
			expect(booked(x.t)).toEqual({ refunded: count, callbacks: count });
			expect(await disputeCapture(x, [300, 100])).toMatchObject({
				refundFloorMinor: 400 + count,
				releasableMinor: 400,
			});
			expect((await release(ids)).status).toBe(200);
			expect(x.t.commands()[0]).toMatchObject({
				state: "released",
				disownedRefundIds: [...ids].sort(),
			});
			expect(x.t.orderRow().refundedAmountMinor).toBe(count);
		});
	}

	for (const sameId of [true]) {
		it(`same-input reissue with a later confirmed receipt, previously disowned ID ${sameId}`, async () => {
			const x = await lostRefundCommand(promisesKey);
			const dashboard = x.receipt("dashboard", 400, { attribution: "observed" });
			await x.admin("reconcile");
			expect((await x.resolve("not_applied", { disownRefundIds: [dashboard.id] })).status).toBe(
				200,
			);
			expect((await retry(x)).status).toBe(409);
			const calls = x.gateway.callsOf("refund");
			expect(calls).toHaveLength(2);
			expect((calls[1]?.args[1] as { idempotencyKey: string }).idempotencyKey).toBe(x.key);
			const reported = sameId ? dashboard : x.receipt("new-receipt", 400);
			reported.requestKeyAttribution = "confirmed";
			await x.admin("reconcile");
			const journal = x.t.commands();
			expect(journal[0]).toMatchObject({ state: "released", disownedRefundIds: [dashboard.id] });
			expect(booked(x.t)).toEqual(
				sameId ? { refunded: 400, callbacks: 1 } : { refunded: 800, callbacks: 2 },
			);
			expect(journal[1]?.state).toBe(sameId ? "pending" : "completed");
		});
	}

	it("1001 observed carriers count as fixed until an ownership decision excludes one", async () => {
		const x = await lostRefundCommand({ ...bigCapture, refundMinor: 1500 });
		const ledger: Ledger = { entries: {} };
		for (let i = 0; i < 1001; i++)
			recordFact(ledger, String(i), {
				kind: "refund",
				id: String(i),
				amountMinor: 1,
				state: "succeeded",
				requestKey: x.key,
				keyObserved: true,
			});
		expect(fixedClaimedRefundMinor(x.t.commands(), ledger)).toBe(1500);
		const first = ledger.entries["0"];
		if (first?.kind !== "refunded") throw Error("missing first receipt");
		first.owner = { commandId: null, decidedAt: new Date().toISOString() };
		expect(fixedClaimedRefundMinor(x.t.commands(), ledger)).toBe(0);
	});
});

describe("resolve-refund-owner", () => {
	it("releases a command whose key a read confirmed on a refund the operator assigns to no command", async () => {
		const x = await lostRefundCommand(promisesKey);
		x.receipt("dashboard", 120, { attribution: "confirmed" });
		await x.admin("reconcile");
		expect(x.t.commands()[0]?.state).toBe("pending");
		expect(x.t.orderRow().refundedAmountMinor).toBe(120);
		expect((await x.resolve("not_applied")).status).toBe(409);
		expect((await x.resolve("not_applied", { disownRefundIds: ["dashboard"] })).status).toBe(409);
		const reason = "Refunded by support, not by this command";
		const decided = await x.assign(["dashboard"], null, reason);
		expect(decided.status).toBe(200);
		expect(decided.body).toMatchObject({
			ownership: "updated",
			commandId: null,
			refundIds: ["dashboard"],
			overruledKeys: [x.key],
		});
		expect((decided.body.order as { refundOwnership?: unknown }).refundOwnership).toEqual([
			expect.objectContaining({
				commandId: null,
				refundIds: ["dashboard"],
				overruledKeys: [x.key],
				reason,
			}),
		]);
		expect((await x.assign(["dashboard"], null)).body).toMatchObject({
			ownership: "unchanged",
			overruledKeys: [],
		});
		expect(x.t.ledger().refundOwnership).toHaveLength(1);
		// The command no longer counts the refund, so the denial goes through; the refund stays booked.
		expect((await x.resolve("not_applied")).status).toBe(200);
		expect(x.t.commands()[0]?.state).toBe("released");
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		// Naming the refund for a command afterwards contradicts the recorded decision.
		const again = await lostAgain(x, "after-decision", 120);
		expect((await again.resolve("applied", { refundId: "dashboard" })).status).toBe(409);
	});

	it("completes a pending command in the same write when the operator assigns it a refund recorded for another request", async () => {
		const x = await lostRefundCommand(promisesKey);
		x.receipt("foreign-key", 400, { key: "foreign", attribution: "confirmed" });
		await x.admin("reconcile");
		expect(x.t.commands()[0]?.state).toBe("pending");
		// Naming it is refused: the provider recorded it for another request.
		expect((await x.resolve("applied", { refundId: "foreign-key" })).status).toBe(409);
		const decided = await x.assign(["foreign-key"]);
		expect(decided.status).toBe(200);
		expect(decided.body).toMatchObject({ ownership: "updated", overruledKeys: ["foreign"] });
		const entry = x.t.commands()[0];
		expect(entry?.state).toBe("completed");
		expect(entry).not.toHaveProperty("awaiting");
		expect(booked(x.t)).toEqual({ refunded: 400, callbacks: 1 });
		expect(x.t.ledger().refundOwnership?.[0]).toMatchObject({
			commandId: x.commandId,
			requestKey: x.key,
			refundIds: ["foreign-key"],
			overruledKeys: ["foreign"],
		});
	});

	it("refuses an ownership decision against another command's verified result until the operator changes that result's owner", async () => {
		const x = await lostRefundCommand(promisesKey);
		const op = x.receipt("sole-receipt", 400, { attribution: "confirmed" });
		await x.admin("reconcile");
		expect(x.t.commands()[0]?.state).toBe("completed");
		const second = await lostAgain(x, "second");
		op.requestKey = second.key;
		await x.admin("reconcile");
		expect(x.t.commands()[1]?.state).toBe("pending");
		// The first command's result names the receipt: the decision has to start there.
		const refused = await x.assign(["sole-receipt"], second.commandId);
		expect(refused.status).toBe(409);
		expect(refused.body.message).toContain(`record that refund for command ${x.commandId}`);
		expect(refused.body.message).toContain("not_applied");
		expect((await x.assign(["sole-receipt"], null)).status).toBe(409);
		const kept = await x.assign(["sole-receipt"]);
		expect(kept.status).toBe(200);
		expect(kept.body.overruledKeys).toEqual([second.key]);
		expect((await second.resolve("not_applied")).status).toBe(200);
		expect(x.t.commands().map((entry) => entry.state)).toEqual(["completed", "released"]);
		expect(booked(x.t)).toEqual({ refunded: 400, callbacks: 1 });
	});

	it("answers 404 for an unknown command and 409 for an unrecorded refund or a released command", async () => {
		const x = await lostRefundCommand(promisesKey);
		x.receipt("seen", 120, { key: "foreign", attribution: "confirmed" });
		await x.admin("reconcile");
		expect((await x.assign(["seen"], "no-such-command")).status).toBe(404);
		expect((await x.assign(["never-recorded"])).status).toBe(409);
		expect((await x.resolve("not_applied")).status).toBe(200);
		expect((await x.assign(["seen"])).status).toBe(409);
		expect(x.t.ledger().refundOwnership).toBeUndefined();
	});

	it("takes up to 1000 named refunds in either field combination and refuses more with 400", async () => {
		const x = await lostRefundCommand(promisesKey);
		const ids = (n: number) => Array.from({ length: n }, (_, i) => `r-${i}`);
		// One more than the limit is refused before the engine runs, in the array or the scalar field.
		expect((await x.resolve("applied", { refundIds: ids(1001) })).status).toBe(400);
		expect((await x.resolve("applied", { refundId: "extra", refundIds: ids(1000) })).status).toBe(
			400,
		);
		expect((await x.resolve("not_applied", { disownRefundIds: ids(1001) })).status).toBe(400);
		expect((await x.assign(ids(1001))).status).toBe(400);
		const scalarToo = await x.admin("resolve-refund-owner", {
			refundId: "extra",
			refundIds: ids(1000),
			commandId: x.commandId,
			reason: "Dashboard checked",
		});
		expect(scalarToo.status).toBe(400);
		expect(x.t.commands()[0]?.state).toBe("pending");
		// At the limit the engine judges the evidence: none of these refunds is recorded.
		expect((await x.resolve("not_applied", { disownRefundIds: ids(1000) })).status).toBe(409);
		expect((await x.assign(ids(1000))).status).toBe(409);
		// Naming refunds no read recorded yet is an operator hold that waits for them.
		expect((await x.resolve("applied", { refundIds: ids(1000) })).status).toBe(200);
		const entry = x.t.commands()[0];
		if (entry?.state !== "completed" || !entry.awaiting) throw new Error("expected a hold");
		expect(entry.awaiting.refundIds).toHaveLength(1000);
	});

	it("resolve-refund-owner refuses while the command's own dispatch may be in flight", async () => {
		// A separate dashboard refund of the same amount.
		const order = await bookedWith({ id: "dash", state: "succeeded", amountMinor: 400 });
		const entered = deferred();
		const release = deferred();
		const real = order.fake.refund.bind(order.fake);
		vi.spyOn(order.fake, "refund").mockImplementationOnce(async (providerOrderId, args, ctx) => {
			entered.resolve();
			await release.promise;
			return real(providerOrderId, args, ctx);
		});
		const sending = order.admin("refund", { merchantRefundId: "r1", totalAmount: sar(400) });
		await entered.promise;
		const decided = await order.admin("resolve-refund-owner", {
			commandId: order.t.commands()[0]?.id,
			refundIds: ["dash"],
			reason: "Same amount on the dashboard",
		});
		release.resolve();
		const sent = await sending;
		expect(decided.status).toBe(409);
		expect(sent.body.refundId).not.toBe("dash");
		expect(booked(order.t)).toEqual({ refunded: 800, callbacks: 2 });
	});
});

describe("a receipt claimed by more than one key", () => {
	it("keeps an unowned refund with two confirmed keys for an operator even after a found lookup", async () => {
		const x = await lostRefundCommand(promisesKey);
		const op = x.receipt("conflict", 400, { key: "foreign", attribution: "confirmed" });
		await x.admin("reconcile");
		vi.spyOn(x.fake, "findRefund").mockResolvedValue({
			status: "found",
			operation: { ...op, requestKey: x.key },
		});
		const again = await retry(x);
		expect(booked(x.t)).toEqual({ refunded: 400, callbacks: 1 });
		expect(again.status).toBe(409);
		expect(x.t.commands()[0]?.state).toBe("pending");
	});

	it("can adjudicate a false second key when the receipt already belongs to the first command", async () => {
		const x = await lostRefundCommand(promisesKey);
		const op = x.receipt("sole-receipt", 400, { attribution: "confirmed" });
		await x.admin("reconcile");
		expect(x.t.commands()[0]?.state).toBe("completed");
		const next = await x.admin("refund", { merchantRefundId: "second", totalAmount: sar(400) });
		expect(next.status).toBe(409);
		const second = x.gateway.callsOf("refund")[1]?.args[1] as { idempotencyKey: string };
		op.requestKey = second.idempotencyKey;
		await x.admin("reconcile");
		x.t.ageCommands();
		const resolveNext = (fields: Record<string, unknown>) =>
			x.admin("resolve-command", { commandId: next.body.commandId, ...fields });
		expect((await resolveNext({ outcome: "applied", refundId: op.id })).status).toBe(409);
		expect((await resolveNext({ outcome: "not_applied" })).status).toBe(409);
		expect(booked(x.t)).toEqual({ refunded: 400, callbacks: 1 });
		expect((await resolveNext({ outcome: "not_applied", disownRefundIds: [op.id] })).status).toBe(
			409,
		);
		// Once the operator names the first command as the owner, the second claim can be denied.
		expect((await x.resolve("applied", { refundId: op.id })).status).toBe(200);
		expect((await resolveNext({ outcome: "not_applied" })).status).toBe(200);
	});

	it("a found lookup whose attached order confirms another key on the receipt settles nothing", async () => {
		const x = await lostRefundCommand({
			capabilities: keyed,
			paidMinor: 3000,
			mode: "lost",
			merchantRefundId: "incoming",
		});
		const op = x.gateway.order(x.id).operations.find((o) => o.kind === "refunded");
		if (!op) throw Error("missing refund");
		op.requestKey = x.key;
		op.requestKeyAttribution = "observed";
		const attached = x.gateway.snapshot(x.id);
		attached.operations = (attached.operations ?? []).map((o) =>
			o.id === op.id
				? {
						...o,
						requestKey: "gccp-a-foreign-request-key",
						requestKeyAttribution: "confirmed" as const,
					}
				: o,
		);
		vi.spyOn(x.fake, "findRefund").mockResolvedValue({
			status: "found",
			operation: { ...op, requestKeyAttribution: "confirmed" },
			order: attached,
		});
		// Only the answer itself states the other key: the stored ledger has never seen it.
		expect(
			(await x.admin("refund", { merchantRefundId: "incoming", totalAmount: sar(400) })).status,
		).toBe(409);
		expect(x.t.commands()[0]?.state).toBe("pending");
		expect(booked(x.t)).toEqual({ refunded: 400, callbacks: 1 });
	});

	it("a no-owner decision outranks a later found lookup, and money stays booked once", async () => {
		const x = await lostRefundCommand(bigKeyed);
		const op = x.receipt("dashboard", 400, { attribution: "observed" });
		await x.admin("reconcile");
		expect(x.t.commands()[0]?.state).toBe("pending");
		expect((await x.assign([op.id], null)).status).toBe(200);
		vi.spyOn(x.fake, "findRefund").mockResolvedValue({
			status: "found",
			operation: { ...op, requestKeyAttribution: "confirmed" },
		});
		expect((await retry(x)).status).toBe(409);
		expect(x.t.commands()[0]?.state).toBe("pending");
		expect((await x.resolve("not_applied")).status).toBe(200);
		expect(booked(x.t)).toEqual({ refunded: 400, callbacks: 1 });
	});
});

describe("failed refunds settled by an ownership decision", () => {
	for (const reported of [400]) {
		it(`a single refund recorded as an unproven failure of ${reported} cannot be named, and an ownership decision settles the command as failed`, async () => {
			const x = await lostRefundCommand(bigCapture);
			x.receipt("dash-1", reported, { state: "failed", key: null });
			await x.admin("reconcile");
			expect(x.t.commands()[0]?.state).toBe("pending");
			const named = await x.resolve("applied", { refundIds: ["dash-1"] });
			expect(named.status).toBe(409);
			expect(JSON.stringify(named.body)).toContain("resolve-refund-owner");
			expect(x.t.commands()[0]?.state).toBe("pending");
			expect((await x.assign(["dash-1"])).status).toBe(200);
			expect(x.t.commands()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
			expect(x.t.commands()[0]).not.toHaveProperty("awaiting");
			expect(x.t.ledger().refundOwnership).toHaveLength(1);
			// No money moved, and the 400 is no longer reserved.
			expect(booked(x.t)).toEqual({ refunded: 0, callbacks: 0 });
			x.gateway.refundMode = "succeeded";
			const rest = await x.admin("refund", { merchantRefundId: "rest", totalAmount: sar(3000) });
			expect(rest.status).toBe(200);
		});
	}
});
