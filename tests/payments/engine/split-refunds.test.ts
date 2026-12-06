import { describe, expect, it, vi } from "vitest";
import type { PaymentMoneyOperation, PaymentRefundResult } from "../../../src/payments/core/types";
import type { JournalEntry } from "../../../src/payments/plugins/journals";
import { refundableMinor } from "../../../src/payments/plugins/order";
import { needsReconcile } from "../../../src/payments/plugins/schedule";
import {
	deferred,
	type Instance,
	type LostRefund,
	type LostRefundOptions,
	lostRefundCommand,
	makeInstance,
	type PaidOrder,
	paidOrder,
	refundOp,
	sar,
	settledCheckout,
} from "../_harness";

type Split = Pick<LostRefund, "t" | "admin" | "receipt" | "assign" | "gateway" | "id"> &
	ReturnType<typeof actions>;

function actions(order: PaidOrder, commandId: string, refundMinor = 400) {
	return {
		command: (): JournalEntry | undefined => order.t.commands()[0],
		name: (refundIds: string[], id = commandId) =>
			order.admin("resolve-command", { commandId: id, outcome: "applied", refundIds }),
		notApplied: () => order.admin("resolve-command", { commandId, outcome: "not_applied" }),
		retry: () =>
			order.admin("refund", { merchantRefundId: "split", totalAmount: sar(refundMinor) }),
	};
}

/** A lost 400 refund on a 3000 capture; refunds promise no request key and lookups stay inconclusive. */
async function lostSplit(options: LostRefundOptions = {}) {
	const x = await lostRefundCommand({
		paidMinor: 3000,
		merchantRefundId: "split",
		lookup: "inconclusive",
		...options,
	});
	return { ...x, ...actions(x, x.commandId, options.refundMinor) };
}

/** The same order with the 400 refund's dispatch held in flight until `answer` releases it. */
async function inFlightSplit() {
	const order = await paidOrder({ paidMinor: 3000 });
	order.gateway.refundLookup = "inconclusive";
	const entered = deferred();
	const release = deferred();
	let reply = (_key: string, _providerOrderId: string): PaymentRefundResult => {
		throw new Error("socket hang up");
	};
	vi.spyOn(order.fake, "refund").mockImplementationOnce(async (providerOrderId, args) => {
		entered.resolve();
		await release.promise;
		return reply(args.idempotencyKey, providerOrderId);
	});
	const sending = order.admin("refund", { merchantRefundId: "split", totalAmount: sar(400) });
	await entered.promise;
	const pending = order.t.commands()[0];
	if (pending?.state !== "pending" || !pending.requestKey) throw new Error("missing command");
	const { id: commandId, requestKey: key } = pending;
	const receipt: LostRefund["receipt"] = (
		id,
		amountMinor,
		{ state = "succeeded", key: requestKey = key, attribution } = {},
	) => {
		const op = refundOp(id, amountMinor, {
			state,
			...(requestKey === null ? {} : { requestKey }),
			...(attribution ? { requestKeyAttribution: attribution } : {}),
		});
		order.gateway.order(order.id).operations.push(op);
		return op;
	};
	return {
		...order,
		...actions(order, commandId),
		commandId,
		key,
		receipt,
		assign: (refundIds: string[], owner: string | null = commandId) =>
			order.admin("resolve-refund-owner", { commandId: owner, reason: "Dashboard", refundIds }),
		answer(next?: typeof reply) {
			if (next) reply = next;
			release.resolve();
			return sending;
		},
	};
}

/** The provider's reply naming the failed leg of a split: the primary refund object it created. */
const failedLegReply = (key: string, providerOrderId: string): PaymentRefundResult => ({
	providerOrderId,
	refundId: "failed-leg",
	state: "failed",
	amountMinor: 0,
	operations: [refundOp("failed-leg", 0, { state: "failed", requestKey: key })],
	raw: {},
});

const terminal = (entry: JournalEntry | undefined) =>
	entry?.state === "released" || (entry?.state === "completed" && entry.awaiting === undefined);

const resultOf = (entry: JournalEntry | undefined) =>
	(entry as { result?: { state?: unknown; amountMinor?: unknown } } | undefined)?.result;

const booked = (t: Instance) => ({
	refunded: t.orderRow().refundedAmountMinor,
	callbacks: t.callbacksOf("onRefunded").length,
});

const failAtZero = (op: PaymentMoneyOperation) =>
	Object.assign(op, { state: "failed", amountMinor: 0 });

async function sweepDue(t: Instance) {
	t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
	await t.sweep();
}

/** The failed leg, seen at 280 and then failing at 0, saves the command as failed. */
async function saveFailed(x: Split) {
	const leg = x.receipt("failed-leg", 280, { state: "pending" });
	await x.admin("reconcile");
	failAtZero(leg);
	await x.admin("reconcile");
	expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
}

/** A paid leg of 120 under the key then reopens the saved failure as a hold. */
async function reopenWithPaidLeg(x: Split) {
	await saveFailed(x);
	x.receipt("paid-leg", 120);
	await x.admin("reconcile");
	expect(x.command()).toMatchObject({
		state: "completed",
		awaiting: { reopened: true },
		result: { state: "pending" },
	});
}

/** Both parts recorded pending settle the command as pending at 400; then one fails and one succeeds. */
async function splitSettledWhilePending(x: Split) {
	x.receipt("paid-leg", 120, { state: "pending" });
	const leg = x.receipt("failed-leg", 280, { state: "pending" });
	await x.admin("reconcile");
	expect(x.command()).toMatchObject({ result: { state: "pending", amountMinor: 400 } });
	failAtZero(leg);
	x.gateway.settleRefund(x.id, "paid-leg", "succeeded");
	await x.admin("reconcile");
}

/** A refund whose dispatch leaves these parts on the provider, then loses the reply. */
async function splitDispatch(
	order: PaidOrder,
	parts: (key: string) => PaymentMoneyOperation[],
	amountMinor = 400,
) {
	vi.spyOn(order.fake, "refund").mockImplementationOnce(async (_, request) => {
		order.gateway.order(order.id).operations.push(...parts(request.idempotencyKey));
		throw new Error("connection lost after the request was processed");
	});
	const sent = await order.admin("refund", {
		merchantRefundId: "split",
		totalAmount: sar(amountMinor),
	});
	expect(sent.status).toBe(409);
	order.gateway.refundLookup = "inconclusive";
	return String(sent.body.commandId);
}

describe("naming every part of a split", () => {
	async function splitHold() {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		t.gateway.refundMode = "dropped";
		t.gateway.refundLookup = "inconclusive";
		const lost = await t.admin(providerOrderId, "refund", {
			merchantRefundId: "ours",
			totalAmount: sar(3000),
		});
		expect(lost.status).toBe(409);
		t.ageCommands();
		const resolve = (body: Record<string, unknown>) =>
			t.admin(providerOrderId, "resolve-command", { commandId: lost.body.commandId, ...body });
		const parts = (amounts: Array<[string, number]>) => {
			for (const [id, amountMinor] of amounts)
				t.gateway.order(providerOrderId).operations.push(refundOp(id, amountMinor));
		};
		return { t, providerOrderId, resolve, parts, row: () => t.record() };
	}

	it("can reconcile two anonymous parts of the same operator-confirmed refund", async () => {
		const { resolve, parts, row } = await splitHold();
		parts([
			["part-one", 1000],
			["part-two", 2000],
		]);
		expect((await resolve({ outcome: "applied" })).status).toBe(200);
		for (const refundId of ["part-one", "part-two"])
			expect((await resolve({ outcome: "applied", refundId })).status).toBe(409);
		expect((await resolve({ outcome: "not_applied" })).status).toBe(409);
		expect(row().refundedAmountMinor).toBe(3000);
		expect(refundableMinor(row())).toBe(4000);
		expect(
			(await resolve({ outcome: "applied", refundIds: ["part-one", "part-two"] })).status,
		).toBe(200);
		// The operator's lookups read no order, so the order stays due for a complete read.
		const current = row();
		expect([
			current.refundedAmountMinor,
			needsReconcile(current),
			refundableMinor(current),
		]).toEqual([3000, true, 7000]);
	});

	it("refuses parts that cannot be the refund, and parts with not_applied", async () => {
		const { t, providerOrderId, resolve, parts } = await splitHold();
		parts([
			["part-one", 1000],
			["part-two", 1500],
		]);
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect((await resolve({ outcome: "not_applied", refundIds: ["part-one"] })).status).toBe(400);
		const short = await resolve({ outcome: "applied", refundIds: ["part-one", "part-two"] });
		expect([short.status, short.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
		t.fake.refundIdCarriesMoney = (id) => !id.includes("attempt");
		const attempt = await resolve({
			outcome: "applied",
			refundIds: ["part-one", "pay:refund-attempt:x"],
		});
		expect([attempt.status, attempt.body.code]).toEqual([400, "INVALID_RESOURCE_ID"]);
		expect(t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
	});

	it("closes a split whose every part failed at zero refunded", async () => {
		const order = await paidOrder({
			capabilities: { refundsCarryRequestKey: true },
			paidMinor: 900,
		});
		const commandId = await splitDispatch(order, (requestKey) =>
			(
				[
					["part-a", 120],
					["part-b", 280],
				] as const
			).map(([id, amountMinor]) =>
				refundOp(id, amountMinor, {
					state: "failed",
					requestKey,
					requestKeyAttribution: "confirmed",
				}),
			),
		);
		await order.admin("reconcile");
		order.t.ageCommands();
		// Neither failure reports 0 or the requested 400, so neither proves the request failed on its own.
		expect(order.t.commands()[0]?.state).toBe("pending");
		const done = await order.admin("resolve-command", {
			commandId,
			outcome: "applied",
			refundIds: ["part-a", "part-b"],
		});
		expect(done.status).toBe(200);
		const entry = order.t.commands()[0];
		expect(entry).not.toHaveProperty("awaiting");
		expect(entry).toMatchObject({
			state: "completed",
			result: { amountMinor: 0, state: "failed" },
		});
		expect(booked(order.t)).toEqual({ refunded: 0, callbacks: 0 });
	});

	it.each([
		true,
	])("a named split settles at its paid part, paid part recorded first = %s", async (paidFirst) => {
		const x = await lostSplit();
		// The operator verified both parts on the dashboard while the 280 part was still processing.
		expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
		const part = x.receipt("failed-leg", 280, { state: "pending" });
		await x.admin("reconcile");
		if (paidFirst) x.receipt("paid-leg", 120);
		failAtZero(part);
		await x.admin("reconcile");
		if (!paidFirst) {
			x.receipt("paid-leg", 120);
			await x.admin("reconcile");
		}
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		expect(x.command()).toMatchObject({
			state: "completed",
			result: { state: "succeeded", amountMinor: 120 },
		});
	});

	it("named parts settle in one call; refundId plus 1000 refundIds is refused", async () => {
		const x = await lostSplit({ refundMinor: 20 });
		const ids = Array.from({ length: 20 }, (_, i) => x.receipt(`p-${i}`, 1, { key: null }).id);
		await x.admin("reconcile");
		expect(x.t.orderRow().refundedAmountMinor).toBe(20);
		const over = await x.admin("resolve-command", {
			commandId: x.commandId,
			outcome: "applied",
			refundId: "one-more",
			refundIds: Array.from({ length: 1000 }, (_, i) => `over-${i}`),
		});
		expect(over.status).toBe(400);
		expect((await x.name(ids)).status).toBe(200);
		expect(terminal(x.command())).toBe(true);
		expect(x.command()).toMatchObject({ result: { amountMinor: 20, state: "succeeded" } });
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(20);
	});

	it("a named split whose parts all failed is not settled past a live carrier of the key", async () => {
		const x = await lostSplit();
		const a = x.receipt("a", 280, { state: "pending", key: null });
		const b = x.receipt("b", 120, { state: "pending", key: null });
		x.receipt("c", 50);
		await x.admin("reconcile");
		failAtZero(a);
		failAtZero(b);
		await x.admin("reconcile");
		expect((await x.name(["a", "b"])).status).toBe(200);
		expect(x.t.orderRow().refundedAmountMinor).toBe(50);
		expect(x.command()).toMatchObject({ awaiting: { refundIds: ["a", "b"] } });
	});
});

describe("a failed part that never showed an amount", () => {
	it("a split whose failed part reported 0 before any read saw its amount closes at its paid part", async () => {
		const x = await lostSplit();
		x.receipt("failed-leg", 0, { state: "failed" });
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
		x.receipt("paid-leg", 120);
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
		const named = await x.name(["failed-leg", "paid-leg"]);
		const assigned = await x.assign(["failed-leg", "paid-leg"]);
		const released = await x.notApplied();
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		// Naming settles at the live parts; not_applied is then refused for the verified result.
		expect([named.status, assigned.status, released.status]).toEqual([200, 200, 409]);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect(terminal(x.command())).toBe(true);
	});

	it("naming only keyless failed parts that never showed an amount is refused, and not_applied releases", async () => {
		const x = await lostSplit();
		x.receipt("a", 0, { state: "failed", key: null });
		x.receipt("b", 0, { state: "failed", key: null });
		await x.admin("reconcile");
		expect((await x.name(["a", "b"])).status).toBe(409);
		expect(x.command()?.state).toBe("pending");
		expect((await x.notApplied()).status).toBe(200);
		expect(x.command()?.state).toBe("released");
	});

	it("assigning parts whose live money exceeds the command beside an unseen failure settles nothing", async () => {
		const x = await lostSplit();
		x.receipt("failed-leg", 0, { state: "failed" });
		x.receipt("p1", 300);
		x.receipt("p2", 200);
		await x.admin("reconcile");
		expect(x.command()?.state).toBe("pending");
		expect((await x.assign(["failed-leg", "p1", "p2"])).status).toBe(200);
		expect(x.command()?.state).toBe("pending");
		expect(x.t.orderRow().refundedAmountMinor).toBe(500);
	});
});

describe("a saved failure reopened by a live part", () => {
	it("a failure saved before the paid part is reopened, reserved again, and replays pending", async () => {
		const x = await lostSplit();
		await saveFailed(x);
		expect(x.command()).toMatchObject({ failedTarget: { amountMinor: 400, requestKey: x.key } });
		x.receipt("paid-leg", 120);
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({
			awaiting: { reopened: true, amountMinor: 400, requestKey: x.key },
			result: { state: "pending" },
		});
		expect(x.command()).not.toHaveProperty("failedTarget");
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		// The 400 is reserved again beside the booked 120: only 2480 of the 3000 capture is refundable.
		x.gateway.refundMode = "succeeded";
		const over = await x.admin("refund", { merchantRefundId: "rest", totalAmount: sar(2481) });
		expect([over.status, over.body.code]).toEqual([400, "REFUND_EXCEEDS_CAPTURED"]);
		expect((await x.retry()).body).toMatchObject({ state: "pending" });
		expect((await x.admin()).body.commands).toContainEqual(
			expect.objectContaining({ id: x.commandId, state: "awaiting_reconciliation" }),
		);
	});

	it("a reopened hold can be released once no live refund carries its key, but not before", async () => {
		const x = await lostSplit();
		await reopenWithPaidLeg(x);
		expect((await x.notApplied()).status).toBe(409);
		expect((await x.assign(["failed-leg", "paid-leg"], null)).status).toBe(200);
		expect((await x.notApplied()).status).toBe(200);
		expect(x.command()?.state).toBe("released");
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
	});

	it("naming only the failed part while a paid part carries the key keeps the operator's hold", async () => {
		const x = await lostSplit();
		x.receipt("b", 120);
		x.receipt("a", 0, { state: "failed" });
		await x.admin("reconcile");
		expect(x.command()?.state).toBe("pending");
		// The key proves "a" failed, but "b" moved money, so the hold keeps the named refund.
		expect((await x.name(["a"])).status).toBe(200);
		const held = x.command();
		expect(held).toMatchObject({
			state: "completed",
			awaiting: { refundId: "a", amountMinor: 400 },
		});
		expect(held?.state === "completed" ? held.awaiting : undefined).not.toHaveProperty("reopened");
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({ awaiting: { refundId: "a" } });
		expect((await x.name(["a", "b"])).status).toBe(200);
		expect(x.command()).toMatchObject({
			state: "completed",
			result: { state: "succeeded", amountMinor: 120 },
		});
		expect(x.command()).not.toHaveProperty("awaiting");
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
	});

	it("a live refund another command's hold names never reopens a failed command", async () => {
		const x = await lostSplit();
		await saveFailed(x);
		const other = await x.admin("refund", { merchantRefundId: "other", totalAmount: sar(120) });
		expect(other.status).toBe(409);
		x.t.ageCommands();
		expect((await x.name(["paid-leg"], String(other.body.commandId))).status).toBe(200);
		x.receipt("paid-leg", 120);
		await x.admin("reconcile");
		expect(x.command()).not.toHaveProperty("awaiting");
		expect(x.command()).toMatchObject({ result: { state: "failed" } });
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
	});
});

describe("keyless splits settled by ownership decisions", () => {
	async function keylessSplit() {
		const x = await lostSplit();
		const leg = x.receipt("failed-leg", 280, { state: "pending", key: null });
		await x.admin("reconcile");
		failAtZero(leg);
		x.receipt("paid-leg", 120, { key: null });
		await x.admin("reconcile");
		expect(x.command()?.state).toBe("pending");
		return x;
	}

	it("a keyless split assigned part by part, failed part first, settles at its paid part", async () => {
		const x = await keylessSplit();
		expect((await x.assign(["failed-leg"])).status).toBe(200);
		expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
		expect((await x.assign(["paid-leg"])).status).toBe(200);
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	});
});

describe("the dispatch's own reply on a split", () => {
	it("a late reply naming the failed leg keeps a reopened hold's result pending", async () => {
		const x = await inFlightSplit();
		await reopenWithPaidLeg(x);
		const sent = await x.answer(failedLegReply);
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		expect(x.command()).toMatchObject({ awaiting: { reopened: true, amountMinor: 400 } });
		const replay = await x.retry();
		expect([sent.body.state, resultOf(x.command())?.state, replay.body.state]).toEqual([
			"pending",
			"pending",
			"pending",
		]);
	});

	it("a reopened hold whose split adds up settles at its live legs, and a late reply keeps it", async () => {
		const x = await inFlightSplit();
		await saveFailed(x);
		x.receipt("paid-a", 200);
		x.receipt("paid-b", 200);
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 400 } });
		expect(terminal(x.command())).toBe(true);
		await x.answer(failedLegReply);
		expect((await x.retry()).body).toMatchObject({ state: "succeeded", amountMinor: 400 });
		expect(booked(x.t)).toEqual({ refunded: 400, callbacks: 2 });
	});

	it("a split settled while both parts were pending keeps its pending snapshot", async () => {
		const x = await lostSplit();
		await splitSettledWhilePending(x);
		await sweepDue(x.t);
		// Replays return the snapshot unchanged; the callbacks carry the outcome.
		expect((await x.retry()).body).toMatchObject({ state: "pending", amountMinor: 400 });
		expect(x.t.callbacksOf("onRefundFailed")).toHaveLength(1);
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
	});

	it("a found lookup after the paid part keeps the reopened hold's result and answer pending", async () => {
		const x = await lostSplit();
		x.receipt("paid-leg", 120);
		await x.admin("reconcile");
		expect(x.command()?.state).toBe("pending");
		// The retry's recovery lookup finds the request's failed leg by its key.
		const lookup = vi.spyOn(x.fake, "findRefund").mockResolvedValue({
			status: "found",
			operation: refundOp("failed-leg", 0, { state: "failed", requestKey: x.key }),
		});
		const answered = await x.retry();
		lookup.mockRestore();
		expect(x.t.orderRow().refundedAmountMinor).toBe(120);
		expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
		await sweepDue(x.t);
		const replay = await x.retry();
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
		expect([answered.body.state, resultOf(x.command())?.state, replay.body.state]).toEqual([
			"pending",
			"pending",
			"pending",
		]);
	});
});
