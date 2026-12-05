import { describe, expect, it, vi } from "vitest";
import type { PaymentMoneyOperation, PaymentRefundResult } from "../../../src/payments/core/types";
import { type JournalEntry, readCommands } from "../../../src/payments/plugins/journals";
import { readLedger } from "../../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../../src/payments/plugins/order";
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
	const receipt: LostRefund["receipt"] = (id, amountMinor, options = {}) => {
		const requestKey = options.key === undefined ? key : options.key;
		const op: PaymentMoneyOperation = {
			id,
			kind: "refunded",
			currency: "SAR",
			state: options.state ?? "succeeded",
			amountMinor,
			...(requestKey === null ? {} : { requestKey }),
			...(options.attribution ? { requestKeyAttribution: options.attribution } : {}),
		};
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
});

const terminal = (entry: JournalEntry | undefined) =>
	entry?.state === "released" || (entry?.state === "completed" && entry.awaiting === undefined);

const resultOf = (entry: JournalEntry | undefined) =>
	(entry as { result?: { state?: unknown; amountMinor?: unknown } } | undefined)?.result;

/** The refunded total and the onRefunded callbacks fired. */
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

/** A failed leg that reported 0 before any read saw its amount, then a paid leg of 120. */
async function unseenFailureThenPaid(x: Split) {
	x.receipt("failed-leg", 0, { state: "failed" });
	await x.admin("reconcile");
	x.receipt("paid-leg", 120);
	await x.admin("reconcile");
}

/** A failed part seen at 100, one never seen, then a paid part of 120 that reopens the failure. */
async function threePartSplit(x: Split) {
	const seen = x.receipt("f-seen", 100, { state: "pending" });
	await x.admin("reconcile");
	failAtZero(seen);
	x.receipt("f-unseen", 0, { state: "failed" });
	await x.admin("reconcile");
	expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
	x.receipt("paid", 120);
	await x.admin("reconcile");
	expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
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
				t.gateway.order(providerOrderId).operations.push({
					id,
					amountMinor,
					kind: "refunded",
					currency: "SAR",
					state: "succeeded",
				});
		};
		return {
			t,
			providerOrderId,
			resolve,
			parts,
			row: () => t.orderRow() as unknown as OrderRecord,
		};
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

	for (const count of [51, 52]) {
		it(`binds all ${count} ordinary native parts of a refund after a lost reply`, async () => {
			const order = await paidOrder({ paidMinor: 900 });
			const ids = Array.from({ length: count }, (_, i) => `part-${i}`);
			const commandId = await splitDispatch(
				order,
				() =>
					ids.map((id) => ({
						id,
						kind: "refunded",
						state: "succeeded",
						currency: "SAR",
						amountMinor: 1,
					})),
				count,
			);
			await order.admin("reconcile");
			order.t.ageCommands();
			expect(booked(order.t)).toEqual({ refunded: count, callbacks: count });
			const verify = (names: string[]) =>
				order.admin("resolve-command", {
					commandId,
					outcome: "applied",
					refundId: names[0],
					refundIds: names.slice(1),
				});
			expect((await verify(ids.slice(1))).status).toBe(409);
			expect((await verify(ids)).status).toBe(200);
			const command = order.t.commands()[0];
			expect(command?.state).toBe("completed");
			expect(command).not.toHaveProperty("awaiting");
			expect(booked(order.t)).toEqual({ refunded: count, callbacks: count });
		});
	}

	for (const finalLeg of ["succeeded", "failed"] as const) {
		it(`can close a verified split command whose final leg ${finalLeg}`, async () => {
			const order = await paidOrder({
				capabilities: { refundsCarryRequestKey: true },
				paidMinor: 900,
			});
			const commandId = await splitDispatch(order, (requestKey) => [
				{
					id: "part-paid",
					amountMinor: 120,
					state: "succeeded",
					kind: "refunded",
					currency: "SAR",
					requestKey,
					requestKeyAttribution: "confirmed",
				},
				{
					id: "part-rest",
					amountMinor: 280,
					state: finalLeg,
					kind: "refunded",
					currency: "SAR",
					requestKey,
					requestKeyAttribution: "confirmed",
				},
			]);
			order.t.ageCommands();
			await order.admin("reconcile");
			const paid = finalLeg === "failed" ? 120 : 400;
			expect(order.t.orderRow().refundedAmountMinor).toBe(paid);
			const done = await order.admin("resolve-command", {
				commandId,
				outcome: "applied",
				refundIds: ["part-paid", "part-rest"],
			});
			expect(done.status).toBe(200);
			const command = order.t.commands()[0];
			expect(command?.state).toBe("completed");
			expect(command).not.toHaveProperty("awaiting");
			expect(order.t.orderRow().refundedAmountMinor).toBe(paid);
		});
	}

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
			).map(([id, amountMinor]) => ({
				id,
				amountMinor,
				kind: "refunded",
				state: "failed",
				currency: "SAR",
				requestKey,
				requestKeyAttribution: "confirmed",
			})),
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

	for (const paidFirst of [true, false]) {
		it(`a named split settles at its paid part, paid part recorded first = ${paidFirst}`, async () => {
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
	}

	it("a failed part reporting its own amount keeps the split reserved until the operator names both", async () => {
		const x = await lostSplit();
		const part = x.receipt("a", 280, { state: "pending" });
		await x.admin("reconcile");
		part.state = "failed";
		await x.admin("reconcile");
		expect(x.command()?.state).toBe("pending");
		x.receipt("b", 120);
		await x.admin("reconcile");
		expect(x.command()?.state).toBe("pending");
		expect((await x.name(["a", "b"])).status).toBe(200);
		expect(x.command()).toMatchObject({
			state: "completed",
			result: { state: "succeeded", amountMinor: 120 },
		});
		expect(x.command()).not.toHaveProperty("awaiting");
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
	});

	it("correcting a partial name to the complete split after a failed receipt", async () => {
		const x = await lostSplit();
		x.receipt("small", 280, { state: "failed" });
		await x.admin("reconcile");
		expect((await x.name(["small"])).status).toBe(200);
		expect(x.command()).toHaveProperty("awaiting");
		x.receipt("paid", 120);
		expect((await x.name(["small", "paid"])).status).toBe(200);
		expect(x.command()).not.toHaveProperty("awaiting");
		expect(x.command()).toMatchObject({ result: { amountMinor: 120, state: "succeeded" } });
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("a named split whose late part does not add up keeps the hold and its reservation", async () => {
		const x = await lostSplit();
		const part = x.receipt("a", 280, { state: "pending", key: null });
		await x.admin("reconcile");
		expect((await x.name(["a", "b"])).status).toBe(200);
		part.state = "failed";
		x.receipt("b", 50, { key: null });
		await x.admin("reconcile");
		expect(x.t.orderRow().refundedAmountMinor).toBe(50);
		expect(terminal(x.command())).toBe(false);
		// The rest of the 3000 capture stays refundable only beside the reserved 400.
		const over = await x.admin("refund", { merchantRefundId: "rest", totalAmount: sar(2950) });
		expect([over.status, over.body.code]).toEqual([400, "REFUND_EXCEEDS_CAPTURED"]);
	});

	it("1000 named parts settle in one call; refundId plus 1000 refundIds is refused", async () => {
		const x = await lostSplit({ refundMinor: 1000 });
		const ids = Array.from({ length: 1000 }, (_, i) => x.receipt(`p-${i}`, 1, { key: null }).id);
		await x.admin("reconcile");
		expect(x.t.orderRow().refundedAmountMinor).toBe(1000);
		const over = await x.admin("resolve-command", {
			commandId: x.commandId,
			outcome: "applied",
			refundId: "one-more",
			refundIds: ids,
		});
		expect(over.status).toBe(400);
		expect((await x.name(ids)).status).toBe(200);
		expect(terminal(x.command())).toBe(true);
		expect(x.command()).toMatchObject({ result: { amountMinor: 1000, state: "succeeded" } });
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1000);
	}, 60_000); // 1,000 parts: over 10 s on Node 20 under a loaded full run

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
		// Naming every part settles the command at its live parts; the assignment then records
		// ownership of its own result's refunds, and not_applied is refused for the verified result.
		expect([named.status, assigned.status, released.status]).toEqual([200, 200, 409]);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect(terminal(x.command())).toBe(true);
	});

	it("a split settled at its live parts reopens on a live part the operator missed, then settles as the parts add up", async () => {
		const x = await lostSplit();
		await unseenFailureThenPaid(x);
		expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect(x.command()).toHaveProperty("failedTarget");
		// Its own parts never reopen it.
		await x.admin("reconcile");
		expect(terminal(x.command())).toBe(true);
		// A third part under the key, which the operator did not name, reopens it.
		x.receipt("late-leg", 280);
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({
			state: "completed",
			result: { state: "succeeded", amountMinor: 400 },
		});
		expect(terminal(x.command())).toBe(true);
		expect(x.command()).not.toHaveProperty("failedTarget");
		expect(booked(x.t)).toEqual({ refunded: 400, callbacks: 2 });
	});

	it("naming a split whose failed part never showed an amount is refused while a carrier of the key is left out", async () => {
		const x = await lostSplit();
		x.receipt("failed-leg", 0, { state: "failed" });
		await x.admin("reconcile");
		x.receipt("paid-leg", 120);
		x.receipt("other-leg", 50, { state: "pending" });
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
		const named = await x.name(["failed-leg", "paid-leg"]);
		expect(named.status).toBe(409);
		expect(String(named.body.message)).toContain("not 400");
		expect((await x.name(["failed-leg", "paid-leg", "other-leg"])).status).toBe(200);
		expect(x.command()).toMatchObject({ result: { state: "pending", amountMinor: 170 } });
	});

	it("a split whose failed part never showed an amount is refused when its live parts exceed the claim", async () => {
		const x = await lostSplit();
		x.receipt("failed-leg", 0, { state: "failed", key: null });
		x.receipt("paid-leg", 450, { key: null });
		await x.admin("reconcile");
		expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(409);
		expect(x.command()?.state).toBe("pending");
	});

	it("a three-part split with one failed part seen at its amount and one never seen closes at its paid part", async () => {
		const x = await lostSplit();
		await threePartSplit(x);
		const named = await x.name(["f-seen", "f-unseen", "paid"]);
		const assigned = await x.assign(["f-seen", "f-unseen", "paid"]);
		const released = await x.notApplied();
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		expect([named.status, assigned.status, released.status]).toEqual([200, 200, 409]);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect(terminal(x.command())).toBe(true);
	});

	it("the same three-part split closes by assignment alone at its paid part", async () => {
		const x = await lostSplit();
		await threePartSplit(x);
		expect((await x.assign(["f-seen", "f-unseen", "paid"])).status).toBe(200);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect(terminal(x.command())).toBe(true);
		expect((await x.retry()).body).toMatchObject({ state: "succeeded", amountMinor: 120 });
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
	});

	it("with every failed part unseen, naming all three parts closes at the paid part", async () => {
		const x = await lostSplit();
		x.receipt("f-a", 0, { state: "failed" });
		x.receipt("f-b", 0, { state: "failed" });
		await x.admin("reconcile");
		x.receipt("paid", 120);
		await x.admin("reconcile");
		expect((await x.name(["f-a", "f-b", "paid"])).status).toBe(200);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect(terminal(x.command())).toBe(true);
	});

	it("a keyless part the operator missed can be assigned, which reopens and settles the command", async () => {
		const x = await lostSplit();
		x.receipt("failed-leg", 0, { state: "failed" });
		await x.admin("reconcile");
		x.receipt("paid-leg", 120);
		x.receipt("missed", 280, { key: null });
		await x.admin("reconcile");
		// The operator names two parts and misses the keyless one: the split settles short.
		expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect(x.command()).toHaveProperty("failedTarget");
		expect((await x.assign(["missed"])).status).toBe(200);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 400 } });
		expect(terminal(x.command())).toBe(true);
		expect(booked(x.t)).toEqual({ refunded: 400, callbacks: 2 });
	});

	it("a short result reopened by a missed confirmed part says pending at the command's amount, not the operator's word", async () => {
		const x = await lostSplit();
		await unseenFailureThenPaid(x);
		expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
		expect(x.command()).toMatchObject({
			result: { state: "succeeded", amountMinor: 120, resolvedByOperator: true },
		});
		// A third part under the key that does not add up: the command reopens and waits.
		x.receipt("late-leg", 100);
		await x.admin("reconcile");
		const entry = x.command();
		expect(entry).toMatchObject({
			awaiting: { reopened: true, amountMinor: 400 },
			result: { state: "pending", amountMinor: 400 },
		});
		expect(resultOf(entry)).not.toHaveProperty("resolvedByOperator");
		expect((await x.retry()).body).toMatchObject({ state: "pending", amountMinor: 400 });
	});

	it("naming only keyless failed parts that never showed an amount is refused, and not_applied releases", async () => {
		const x = await lostSplit();
		x.receipt("a", 0, { state: "failed", key: null });
		x.receipt("b", 0, { state: "failed", key: null });
		await x.admin("reconcile");
		// No live part and no proof: naming is refused.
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
	it("an unnamed split whose failed part (reporting 0) is read first still reports the paid part", async () => {
		const x = await lostSplit();
		const part = x.receipt("a", 280, { state: "pending" });
		await x.admin("reconcile");
		expect(x.command()?.state).toBe("pending");
		failAtZero(part);
		await x.admin("reconcile");
		x.receipt("b", 120);
		await x.admin("reconcile");
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		// The live part under the key contradicts the saved failure: the command reopens as a hold on
		// its target and reserves its 400 again.
		expect(x.command()).toMatchObject({
			state: "completed",
			awaiting: { reopened: true, amountMinor: 400 },
			result: { state: "pending" },
		});
		expect((await x.name(["a", "b"])).status).toBe(200);
		expect(x.command()).not.toHaveProperty("awaiting");
		expect((await x.assign(["b"])).status).toBe(200);
		const replay = await x.retry();
		expect(replay.status).toBe(200);
		expect(replay.body).toMatchObject({ state: "succeeded", amountMinor: 120 });
	});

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

	it("assigning both parts with resolve-refund-owner settles the reopened command at the paid part", async () => {
		const x = await lostSplit();
		await reopenWithPaidLeg(x);
		expect((await x.assign(["failed-leg", "paid-leg"])).status).toBe(200);
		expect(x.command()).toMatchObject({
			state: "completed",
			result: { state: "succeeded", amountMinor: 120, resolvedByOperator: true },
		});
		expect(x.command()).not.toHaveProperty("awaiting");
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
	});

	it("deciding the live part belongs to no command settles the reopened command as failed again", async () => {
		const x = await lostSplit();
		await reopenWithPaidLeg(x);
		expect((await x.assign(["paid-leg"], null)).status).toBe(200);
		expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
		expect(x.command()).not.toHaveProperty("awaiting");
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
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

	it("later parts that add up settle the reopened command by its key, without an operator", async () => {
		const x = await lostSplit();
		await saveFailed(x);
		x.receipt("b", 280);
		x.receipt("c", 120);
		await x.admin("reconcile");
		await x.admin("reconcile");
		const settled = x.command();
		expect(settled).toMatchObject({
			state: "completed",
			result: { state: "succeeded", amountMinor: 400 },
		});
		expect(settled).not.toHaveProperty("awaiting");
		expect(resultOf(settled)).not.toHaveProperty("resolvedByOperator");
		expect(booked(x.t)).toEqual({ refunded: 400, callbacks: 2 });
	});

	it("a failure the key proves with no live part stays saved as failed (an ordinary failure needs no operator)", async () => {
		const x = await lostSplit();
		x.receipt("only", 400, { state: "failed" });
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
		await x.admin("reconcile");
		expect(x.command()).not.toHaveProperty("awaiting");
	});

	it("naming only the failed part while a paid part carries the key keeps the operator's hold", async () => {
		const x = await lostSplit();
		x.receipt("b", 120);
		x.receipt("a", 0, { state: "failed" });
		await x.admin("reconcile");
		expect(x.command()?.state).toBe("pending");
		// The key proves "a" failed, but "b" moved money: the hold keeps the named refund instead of
		// reopening without it.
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

	it("naming the parts on a failure saved from a key report corrects it into a hold", async () => {
		const x = await lostSplit();
		await saveFailed(x);
		// The paid part is not recorded yet: the hold waits for it and keeps the 400 reserved.
		expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
		expect(x.command()).toMatchObject({ awaiting: { refundIds: ["failed-leg", "paid-leg"] } });
		x.receipt("paid-leg", 120);
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({
			state: "completed",
			result: { state: "succeeded", amountMinor: 120 },
		});
		expect(x.command()).not.toHaveProperty("awaiting");
	});

	it("a reopened hold without a late reply replays pending and stays stable across reads", async () => {
		const x = await lostSplit();
		await reopenWithPaidLeg(x);
		const before = JSON.stringify(x.t.commands());
		await x.admin("reconcile");
		await sweepDue(x.t);
		expect(JSON.stringify(x.t.commands())).toBe(before);
		expect((await x.retry()).body).toMatchObject({ state: "pending" });
		// 400 stays reserved beside the 120 booked.
		const big = await x.admin("refund", { merchantRefundId: "rest", totalAmount: sar(2500) });
		expect([big.status, big.body.code]).toEqual([400, "REFUND_EXCEEDS_CAPTURED"]);
		x.gateway.refundMode = "succeeded";
		expect(
			(await x.admin("refund", { merchantRefundId: "rest", totalAmount: sar(2480) })).status,
		).toBe(200);
	});

	it("a hold that settled as failed keeps its target and reopens on a later paid part", async () => {
		const x = await lostSplit();
		// The operator names the refund before any read records it; it then fails under the key.
		expect((await x.name(["failed-leg"])).status).toBe(200);
		x.receipt("failed-leg", 0, { state: "failed" });
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
		expect(x.command()).toHaveProperty("failedTarget");
		x.receipt("paid-leg", 120);
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({
			awaiting: { reopened: true },
			result: { state: "pending" },
		});
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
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

	it("a live refund disputed between two commands never reopens a command saved as failed", () => {
		const apply = (row: OrderRecord, facts: OrderFact[]): OrderRecord => {
			const { patch } = reduceFacts(row, { id: "test" }, facts, {
				owes: () => true,
				logger: { warn() {} },
			});
			return patch ? { ...row, ...patch, version: (row.version ?? 0) + 1 } : row;
		};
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
		const failed: JournalEntry = {
			key: '["refund","r"]',
			hash: "h",
			id: "cmd",
			state: "completed",
			result: { refundId: "f", providerOrderId: "p", amountMinor: 3000, state: "failed" },
			failedTarget: { reference: "r", amountMinor: 3000, requestKey: "k", providerOrderId: "p" },
		};
		const captured = apply(base, [
			{ kind: "captured", currency: "SAR", amountMinor: 10000, id: "c" },
		]);
		const live = (key: string): OrderFact => ({
			kind: "refund",
			id: "r2",
			amountMinor: 1200,
			state: "succeeded",
			currency: "SAR",
			requestKey: "k",
			request: { key },
		});
		const disputed = apply({ ...captured, moneyCommands: JSON.stringify([failed]) }, [
			live("k"),
			live("other"),
		]);
		expect(readLedger(disputed.appliedOperations).entries["test:refunded:r2"]).toMatchObject({
			request: null,
		});
		// Two commands were reported for the refund: it is nobody's proof, so the saved failure stands.
		expect(readCommands(disputed.moneyCommands)[0]).not.toHaveProperty("awaiting");
		expect(readCommands(disputed.moneyCommands)[0]).toMatchObject({ result: { state: "failed" } });
		const reopened = apply({ ...captured, moneyCommands: JSON.stringify([failed]) }, [live("k")]);
		expect(readCommands(reopened.moneyCommands)[0]).toMatchObject({ awaiting: { reopened: true } });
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
		// The decided failure proves the request failed: the command is saved as failed.
		expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
		expect((await x.assign(["paid-leg"])).status).toBe(200);
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	});

	it("a keyless split assigned in one call settles at its paid part", async () => {
		const x = await keylessSplit();
		expect((await x.assign(["failed-leg", "paid-leg"])).status).toBe(200);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("after an inert decision, naming the full split on the failed command is refused", async () => {
		const x = await lostSplit();
		await saveFailed(x);
		// The paid part carries the key only as observed, so nothing reopens the failed command.
		x.receipt("paid-leg", 120, { attribution: "observed" });
		await x.admin("reconcile");
		expect(x.command()).not.toHaveProperty("awaiting");
		expect((await x.assign(["paid-leg"])).status).toBe(200);
		const named = await x.name(["failed-leg", "paid-leg"]);
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		expect(named.status).toBe(200);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
	});

	it("without the decision, naming the full split corrects the failed command", async () => {
		const x = await lostSplit();
		await saveFailed(x);
		x.receipt("paid-leg", 120, { attribution: "observed" });
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({ result: { state: "failed" } });
		expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect(terminal(x.command())).toBe(true);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("a mixed 1001-part split can be closed once the operator assigns every part in batches", async () => {
		const x = await lostSplit({ refundMinor: 1001 });
		const ids = Array.from(
			{ length: 1001 },
			(_, i) =>
				x.receipt(`part-${i}`, 1, { state: i === 0 ? "succeeded" : "failed", key: null }).id,
		);
		await x.admin("reconcile");
		expect((await x.name(ids)).status).toBe(400);
		expect((await x.assign(ids.slice(0, 1000))).status).toBe(200);
		expect((await x.assign(ids.slice(1000))).status).toBe(200);
		expect(booked(x.t)).toEqual({ refunded: 1, callbacks: 1 });
		expect(x.command()).toMatchObject({ state: "completed", result: { amountMinor: 1 } });
	}, 60_000); // 1,001 parts: over 10 s on Node 20 under a loaded full run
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

	it("a named split settled while the dispatch is in flight keeps its amount after the late reply", async () => {
		const x = await inFlightSplit();
		await reopenWithPaidLeg(x);
		// The reopened hold keeps the dispatch fields, so a decision waits out the in-flight grace.
		const early = await x.name(["failed-leg", "paid-leg"]);
		expect(early.status).toBe(409);
		expect(String(early.body.message)).toContain("in flight");
		x.t.ageCommands();
		expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect(terminal(x.command())).toBe(true);
		await x.answer(failedLegReply);
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		expect((await x.retry()).body).toMatchObject({ state: "succeeded", amountMinor: 120 });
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

	it("a late reply on a split settled while both parts were pending states the split at its live parts", async () => {
		const x = await inFlightSplit();
		await splitSettledWhilePending(x);
		const answered = await x.answer(failedLegReply);
		expect(answered.body).toMatchObject({ state: "succeeded", amountMinor: 120 });
		// The short result keeps its target.
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect(x.command()).toHaveProperty("failedTarget");
		expect((await x.retry()).body).toMatchObject({ state: "succeeded", amountMinor: 120 });
		expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	});

	it("a result saved as failed during its dispatch, and its reopened hold, wait out the in-flight grace on both endpoints", async () => {
		const x = await inFlightSplit();
		await saveFailed(x);
		expect(x.command()).toHaveProperty("token");
		const decided = await x.assign(["failed-leg"]);
		expect(decided.status).toBe(409);
		expect(decided.body.commandId).toBe(x.commandId);
		expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(409);
		x.receipt("paid-leg", 120);
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
		expect(x.command()).toHaveProperty("token");
		expect((await x.admin()).body.commands).toContainEqual(
			expect.objectContaining({ id: x.commandId, inFlight: true }),
		);
		expect((await x.notApplied()).status).toBe(409);
		expect((await x.assign(["paid-leg"])).status).toBe(409);
		x.t.ageCommands();
		expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect((await x.answer()).status).toBeLessThan(500);
		expect((await x.retry()).body).toMatchObject({ state: "succeeded", amountMinor: 120 });
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
	});

	it("a late reply after the paid part keeps the reopened hold's result and answer pending", async () => {
		const x = await inFlightSplit();
		// The paid part is read before the slow reply; nothing has recorded the failed part yet.
		x.receipt("paid-leg", 120);
		await x.admin("reconcile");
		expect(x.command()?.state).toBe("pending");
		const sent = await x.answer(failedLegReply);
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
		// The same write recorded the failure, saved the command failed and reopened it on the paid part.
		expect(x.command()).toMatchObject({ awaiting: { reopened: true, amountMinor: 400 } });
		const replay = await x.retry();
		expect([sent.body.state, resultOf(x.command())?.state, replay.body.state]).toEqual([
			"pending",
			"pending",
			"pending",
		]);
	});

	it("a found lookup after the paid part keeps the reopened hold's result and answer pending", async () => {
		const x = await lostSplit();
		x.receipt("paid-leg", 120);
		await x.admin("reconcile");
		expect(x.command()?.state).toBe("pending");
		// The retry's recovery lookup finds the request's failed leg by its key.
		const lookup = vi.spyOn(x.fake, "findRefund").mockResolvedValue({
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

	it("a reply superseding a provisional match answers pending when its write reopens the command", async () => {
		const x = await inFlightSplit();
		// A dashboard refund under the command's merchant reference: a provisional, unproven match.
		x.receipt("by-ref", 400, { key: null }).reference = "split";
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({ unproven: true });
		x.receipt("paid-leg", 120);
		await x.admin("reconcile");
		const sent = await x.answer(failedLegReply);
		expect(x.command()).toMatchObject({
			awaiting: { reopened: true },
			result: { state: "pending" },
		});
		expect((await x.retry()).body.state).toBe("pending");
		expect(sent.body.state).toBe("pending");
	});

	it("a reply that lands before any paid part answers failed, and the reopen then says pending", async () => {
		const x = await inFlightSplit();
		const sent = await x.answer(failedLegReply);
		expect(sent.body.state).toBe("failed");
		expect(x.command()).toMatchObject({ result: { state: "failed" } });
		expect(x.command()).toHaveProperty("failedTarget");
		x.receipt("paid-leg", 120);
		await x.admin("reconcile");
		expect(x.command()).toMatchObject({
			awaiting: { reopened: true },
			result: { state: "pending", amountMinor: 400 },
		});
		expect((await x.retry()).body.state).toBe("pending");
	});

	it("naming both parts closes the contradicted hold at the paid part", async () => {
		const x = await inFlightSplit();
		x.receipt("paid-leg", 120);
		await x.admin("reconcile");
		await x.answer(failedLegReply);
		x.t.ageCommands();
		expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
		expect(x.command()).toMatchObject({ result: { state: "succeeded", amountMinor: 120 } });
		expect(terminal(x.command())).toBe(true);
		expect((await x.retry()).body).toMatchObject({ state: "succeeded", amountMinor: 120 });
		expect(booked(x.t)).toEqual({ refunded: 120, callbacks: 1 });
	});
});
