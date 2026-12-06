import { describe, expect, it, vi } from "vitest";
import type { ProviderCapabilities } from "../../../src/payments/core/provider";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../../src/payments/core/types";
import { type PendingCommand, readCommands } from "../../../src/payments/plugins/journals";
import { readLedger } from "../../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	refundableMinor,
} from "../../../src/payments/plugins/order";
import { needsReconcile } from "../../../src/payments/plugins/schedule";
import { snapshotFacts } from "../../../src/payments/plugins/snapshot";
import { TAP_CAPABILITIES } from "../../../src/payments/providers/tap";
import type { TapRefund } from "../../../src/payments/providers/tap/types";
import {
	capturedRow,
	deferred,
	type Instance,
	lostRefundCommand,
	type PaidOrder,
	type PaidOrderOptions,
	paidOrder,
	refundClaim,
	refundEntries,
	refundOp,
	sar,
	writeFacts,
} from "../_harness";
import { type TapApi, tapOrder } from "../_tap-api";
import { silentContext } from "../providers/moyasar/helpers";
import { chargeFixture, refundFixture, tapAdapter } from "../providers/tap/helpers";

const ctx = silentContext();

function refund(
	order: Pick<PaidOrder, "admin">,
	amount: number | string,
	merchantRefundId: string,
) {
	return order.admin("refund", { totalAmount: sar(amount), merchantRefundId });
}

const updated = (order: Pick<PaidOrder, "t" | "id">) =>
	order.t.webhook({ type: "updated", orderId: order.id });

const land = (o: Pick<PaidOrder, "gateway" | "id">, ...operations: PaymentMoneyOperation[]) =>
	o.gateway.order(o.id).operations.push(...operations);

const pendingKey = (t: Instance) => String((t.commands()[0] as PendingCommand).requestKey);

function factRefund(
	state: "succeeded" | "unknown" | "pending" | "failed",
	amountMinor: number,
	id = "native",
	identity: { requestKey?: string; reference?: string } = {},
): OrderFact {
	return { kind: "refund", currency: "SAR", state, id, amountMinor, ...identity };
}

function read(row: OrderRecord, operations: PaymentMoneyOperation[], refundedAmountMinor = 0) {
	const remote: PaymentOrderState = {
		raw: {},
		providerOrderId: "payment",
		status: "fully_captured",
		totalAmount: sar("100.00"),
		capturedAmountMinor: 10000,
		refundedAmountMinor,
		operations: [
			{ kind: "captured", id: "pay", amountMinor: 10000, currency: "SAR" },
			...operations,
		],
	};
	return writeFacts(row, ...snapshotFacts(row, remote));
}

describe("a refund after a failed one under Moyasar's naming", () => {
	async function moyasarNamed(options: PaidOrderOptions = {}) {
		const o = await paidOrder(options);
		o.gateway.refundIds = "moyasar";
		return { ...o, refundId: `${o.capture}:refund` };
	}

	async function failedFirst(o: Awaited<ReturnType<typeof moyasarNamed>>) {
		o.gateway.refundMode = "pending";
		await refund(o, "60.00", "r-1");
		o.gateway.settleRefund(o.id, o.refundId, "failed");
		await o.admin("reconcile");
	}

	it("reserves a new dispatch under its own native ID, and fires its callbacks", async () => {
		const o = await moyasarNamed({ capabilities: { multipleRefunds: false } });
		o.gateway.refundMode = "pending";
		expect((await refund(o, "60.00", "r-1")).body).toMatchObject({
			refundId: o.refundId,
			state: "pending",
		});
		o.gateway.settleRefund(o.id, o.refundId, "failed");
		await o.admin("reconcile");
		expect(o.t.orderRow()).toMatchObject({ pendingRefundAmountMinor: 0, refundedAmountMinor: 0 });
		const second = await refund(o, "60.00", "r-2");
		expect(second.body).toMatchObject({ state: "pending", amountMinor: 6000 });
		const secondId = String(second.body.refundId);
		expect(secondId).not.toBe(o.refundId);
		expect(o.t.orderRow()).toMatchObject({ pendingRefundAmountMinor: 6000 });
		expect((await o.admin()).body).toMatchObject({
			pendingRefundAmountMinor: 6000,
			refundable: null,
		});
		// The open attempt uses the single-refund allowance.
		expect((await refund(o, "10.00", "r-3")).body.code).toBe("REFUND_LIMIT_REACHED");
		o.gateway.settleRefund(o.id, secondId, "succeeded");
		await o.admin("reconcile");
		expect(o.t.orderRow()).toMatchObject({
			refundedAmountMinor: 6000,
			pendingRefundAmountMinor: 0,
			status: "partially_refunded",
		});
		const ids = (type: "onRefundPending" | "onRefundFailed" | "onRefunded") =>
			o.t.callbacksOf(type).map((c) => c.ctx.callbackId);
		expect(ids("onRefundPending")).toHaveLength(2);
		expect(new Set(ids("onRefundPending")).size).toBe(2);
		expect(ids("onRefundFailed")).toHaveLength(1);
		expect(ids("onRefunded")).toHaveLength(1);
	});

	it("does not reopen a failed refund from a stale read of its own earlier attempt", async () => {
		const o = await moyasarNamed();
		await failedFirst(o);
		// A lagging replica still reports the first attempt as pending.
		o.gateway.snapshotOverrides.push((state) => ({
			...state,
			status: "fully_captured",
			operations: (state.operations ?? []).map((op) =>
				op.id === o.refundId ? { ...op, amountMinor: 6000, state: "pending" as const } : op,
			),
		}));
		await o.admin("reconcile");
		expect(o.t.orderRow()).toMatchObject({ pendingRefundAmountMinor: 0 });
		expect(o.t.callbacksOf("onRefundPending")).toHaveLength(1);
	});

	it("counts a settled refund once however often its native ID is reported", async () => {
		const o = await moyasarNamed();
		await refund(o, "60.00", "r-1");
		for (let i = 0; i < 3; i++)
			await o.t.webhook({
				type: "refund",
				orderId: o.id,
				refundId: o.refundId,
				amountMinor: 6000,
			});
		await o.admin("reconcile");
		expect(o.t.orderRow()).toMatchObject({ refundedAmountMinor: 6000 });
		expect(o.t.callbacksOf("onRefunded")).toHaveLength(1);
	});
});

describe("a snapshot or lookup completes a command only by identity; money is always recorded", () => {
	const keyedLost = () =>
		lostRefundCommand({
			capabilities: { refundsCarryRequestKey: true },
			paidMinor: 900,
			lookup: "inconclusive",
		});

	it("never completes a command from a refund recorded under another request key (Tap)", async () => {
		const { api, t, id } = await tapOrder();
		api.onRefund = () => {
			throw new TypeError("response unavailable");
		};
		const reply = await t.admin(id, "refund", { totalAmount: sar("2.00"), merchantRefundId: "r3" });
		expect(reply.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		// The same merchant reference and amount, but another request's key.
		api.refundOnProvider(2, { merchant: "r3", idempotent: "another-command" });
		await t.refresh(id);
		expect(t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
		expect(t.orderRow().refundedAmountMinor).toBe(200);
	});

	it("an exact-key refund answers the command, never a newer reference-only one (Tap)", async () => {
		const { api, t, id } = await tapOrder();
		api.onRefund = () => {
			throw new TypeError("lost response");
		};
		const body = { totalAmount: sar("2.00"), merchantRefundId: "return-42" };
		expect((await t.admin(id, "refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		const exact = api.refundOnProvider(2, { merchant: "return-42", idempotent: pendingKey(t) });
		api.refundOnProvider(2, { merchant: "return-42" });
		await t.refresh(id);
		expect(t.orderRow().refundedAmountMinor).toBe(400);
		t.ageCommands();
		const retry = await t.admin(id, "refund", body);
		expect(retry.status).toBe(200);
		expect(retry.body.refundId).toBe(exact.id);
	});

	it("a keyed provider's anonymous identity lookup cannot settle a keyed reservation", async () => {
		const o = await lostRefundCommand({
			capabilities: { refundsCarryRequestKey: true },
			refundMinor: 3000,
			merchantRefundId: "r",
			age: false,
		});
		vi.spyOn(o.fake, "findRefund").mockResolvedValue({
			status: "found",
			operation: refundOp("keyless", 3000),
		});
		const retry = await refund(o, "30.00", "r");
		expect([retry.status, o.t.commands()[0]?.state]).toEqual([409, "pending"]);
	});

	it("an inconclusive attachment books the refund once and waits for independent confirmation", async () => {
		const x = await keyedLost();
		const op = x.receipt("attached", 400, { attribution: "confirmed" });
		vi.spyOn(x.fake, "findRefund").mockResolvedValue({
			status: "inconclusive",
			reason: "incomplete search",
			order: x.gateway.snapshot(x.id),
		});
		expect((await refund(x, 400, "lost")).status).toBe(409);
		expect(x.t.orderRow().refundedAmountMinor).toBe(400);
		expect(x.t.commands()[0]?.state).toBe("pending");
		expect(Object.values(x.t.ledger().entries).find((e) => e.id === op.id)).toMatchObject({
			succeeded: { keyObserved: true },
		});
		await x.admin("reconcile");
		expect(x.t.commands()[0]?.state).toBe("completed");
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	});
});

describe("a reference-only match", () => {
	/** A lost refund command and a dashboard refund under its reference, matched provisionally. */
	async function provisional(capabilities: Partial<ProviderCapabilities> = {}) {
		const x = await lostRefundCommand({
			capabilities,
			refundMinor: 3000,
			merchantRefundId: "same",
			age: false,
		});
		land(x, refundOp("dashboard", 3000, { reference: "same" }));
		expect((await x.admin("reconcile")).status).toBe(200);
		// The provisional completion keeps the in-flight grace; age it so later decisions come after it.
		x.t.ageCommands();
		return x;
	}

	it("requires one reference-only candidate even when one of two candidates failed", () => {
		const operation = refundOp("", 3000, { reference: "current" });
		const reconciled = read(
			capturedRow("pay", refundClaim("current")),
			[
				{ ...operation, id: "one", state: "failed" },
				{ ...operation, id: "two", state: "succeeded" },
			],
			3000,
		);
		expect(readCommands(reconciled.moneyCommands ?? null)).toEqual([
			expect.objectContaining({ id: "current", state: "pending" }),
		]);
		expect(reconciled.refundedAmountMinor).toBe(3000);
		expect(refundableMinor(reconciled)).toBe(4000);
	});

	it("two reference-only operations are ambiguous and complete nothing", async () => {
		const o = await lostRefundCommand({ refundMinor: 2000, merchantRefundId: "r-1", age: false });
		for (const id of ["re_a", "re_b"])
			land(o, {
				id,
				kind: "refunded",
				amountMinor: 2000,
				currency: "SAR",
				reference: "r-1",
			});
		await updated(o);
		expect(o.t.orderRow().refundedAmountMinor).toBe(4000);
		expect(o.t.commands()[0]).toMatchObject({ state: "pending" });
	});

	it("withdraws an inferred attribution, reserves again, and lets an operator confirm it", async () => {
		// Only on a single-refund provider does a unique reference release the claim.
		const o = await paidOrder({ capabilities: { multipleRefunds: false } });
		o.gateway.refundMode = "lost";
		o.gateway.refundLookup = "inconclusive";
		const lost = await refund(o, "30.00", "ours");
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		const commandId = String(lost.body.commandId);
		await updated(o);
		expect(o.t.commands()[0]).toMatchObject({ state: "completed", binding: { reference: "ours" } });
		expect(refundableMinor(o.t.record())).toBe(7000);
		const [refundId] = o.gateway
			.order(o.id)
			.operations.filter((operation) => operation.kind === "refunded")
			.map((operation) => operation.id);
		land(o, refundOp("other", 0, { state: "failed", reference: "ours" }));
		await updated(o);
		expect(o.t.commands()[0]).toMatchObject({ unproven: true });
		expect([refundableMinor(o.t.record()), needsReconcile(o.t.record())]).toEqual([4000, true]);
		expect((await o.admin()).body.commands).toEqual([
			expect.objectContaining({ id: commandId, state: "awaiting_reconciliation" }),
		]);
		o.t.ageCommands();
		const confirmed = await o.admin("resolve-command", {
			commandId,
			outcome: "applied",
			refundId,
		});
		expect(confirmed.body).toMatchObject({ command: "updated" });
		const after = o.t.record();
		expect([refundableMinor(after), needsReconcile(after)]).toEqual([7000, false]);
		expect(readCommands(after.moneyCommands)[0]).not.toHaveProperty("binding");
	});

	it.each([
		false,
	])("a key guarantee of %s governs a reference-only operator hold on both provider classes", async (keyed) => {
		for (const single of [false, true]) {
			const x = await lostRefundCommand({
				capabilities: { multipleRefunds: !single, refundsCarryRequestKey: keyed },
				refundMinor: 3000,
				merchantRefundId: "hold",
			});
			expect((await x.resolve("applied")).status).toBe(200);
			land(x, refundOp("dashboard", 3000, { reference: "hold" }));
			await x.admin("reconcile");
			expect(refundableMinor(x.t.record())).toBe(single && !keyed ? 7000 : 4000);
		}
	});

	it("a failed reference match keeps its reservation after the key confirms the failure", async () => {
		const x = await lostRefundCommand({
			paidMinor: 3000,
			merchantRefundId: "split",
			lookup: "inconclusive",
		});
		x.gateway.voidPayment(x.id);
		await x.admin("reconcile");
		const op = x.receipt("f", 0, { state: "failed", key: null });
		op.reference = "split";
		await x.admin("reconcile");
		// On a multi-refund provider a reference-only failure stays provisional until the key proves it.
		expect(x.t.commands()[0]).toMatchObject({ result: { state: "failed" }, unproven: true });
		expect(x.t.commands()[0]).toHaveProperty("failedTarget");
		op.requestKey = x.key;
		await x.admin("reconcile");
		expect(x.t.commands()[0]).not.toHaveProperty("unproven");
	});

	it("never binds a Tap refund to a dashboard refund under its reference while the dispatch runs", async () => {
		// Tap promises the request key, so a keyless refund reusing the reference is not the command's.
		expect(TAP_CAPABILITIES.refundsCarryRequestKey).toBe(true);
		const { api, t, id } = await tapOrder();
		const entered = deferred();
		const finish = deferred();
		let actual: unknown;
		api.onRefund = async (body) => {
			entered.resolve();
			await finish.promise;
			const reply = api.refundOnProvider(2, body.reference as Record<string, unknown>);
			actual = reply.id;
			return api.json(reply);
		};
		const answer = t.admin(id, "refund", { merchantRefundId: "same", totalAmount: sar("2.00") });
		await entered.promise;
		api.refundOnProvider(2, { merchant: "same" });
		try {
			expect((await t.admin(id, "reconcile")).status).toBe(200);
			const during = t.commands()[0];
			expect(during).toMatchObject({ state: "pending" });
			expect(during).not.toHaveProperty("binding");
		} finally {
			finish.resolve();
		}
		const reply = await answer;
		expect(reply.status).toBe(200);
		expect(reply.body.refundId).toEqual(actual);
		const row = t.record();
		expect([row.refundedAmountMinor, refundableMinor(row)]).toEqual([400, 650]);
		expect(readCommands(row.moneyCommands)[0]).toMatchObject({
			state: "completed",
			result: { refundId: actual },
		});
		expect(readCommands(row.moneyCommands)[0]).not.toHaveProperty("binding");
	});

	it("is superseded by a refund carrying the command's key, in the write that records it", async () => {
		const x = await provisional();
		expect(x.t.commands()[0]).toMatchObject({
			state: "completed",
			binding: { reference: "same" },
			unproven: true,
		});
		expect(refundableMinor(x.t.record())).toBe(4000);
		land(x, refundOp("actual", 3000, { reference: "same", requestKey: x.key }));
		expect((await x.admin("reconcile")).status).toBe(200);
		const [command] = x.t.commands();
		expect(command).toMatchObject({ state: "completed", result: { refundId: "actual" } });
		expect(command).not.toHaveProperty("binding");
		expect(command).not.toHaveProperty("unproven");
		const row = x.t.record();
		expect([row.refundedAmountMinor, refundableMinor(row), needsReconcile(row)]).toEqual([
			6000,
			4000,
			false,
		]);
		const confirmed = await x.resolve("applied", { refundId: "actual" });
		expect([confirmed.status, confirmed.body.command]).toEqual([200, "unchanged"]);
	});

	it("is superseded by the command's own reply when a read matched it while the dispatch ran", async () => {
		const o = await paidOrder();
		const ops = o.gateway.order(o.id).operations;
		const entered = deferred();
		const finish = deferred();
		vi.spyOn(o.fake, "refund").mockImplementationOnce(async (providerOrderId, args) => {
			entered.resolve();
			await finish.promise;
			ops.push(refundOp("actual", 3000, { reference: String(args.merchantRefundId) }));
			return {
				refundId: "actual",
				providerOrderId,
				amountMinor: 3000,
				state: "succeeded",
				raw: {},
			};
		});
		const answer = refund(o, "30.00", "same");
		await entered.promise;
		ops.push(refundOp("dashboard", 3000, { reference: "same" }));
		try {
			expect((await o.admin("reconcile")).status).toBe(200);
			expect(o.t.commands()[0]).toMatchObject({ result: { refundId: "dashboard" }, binding: {} });
			expect(refundableMinor(o.t.record())).toBe(4000);
		} finally {
			finish.resolve();
		}
		const reply = await answer;
		expect([reply.status, reply.body.refundId]).toEqual([200, "actual"]);
		expect(o.t.commands()[0]).toMatchObject({ result: { refundId: "actual" } });
		expect(o.t.commands()[0]).not.toHaveProperty("binding");
		expect([o.t.record().refundedAmountMinor, refundableMinor(o.t.record())]).toEqual([6000, 4000]);
	});
});

describe("a lookup by merchant reference proves no more than the reference", () => {
	async function lostReply(capabilities?: Partial<ProviderCapabilities>) {
		const o = await paidOrder(capabilities ? { capabilities } : {});
		o.gateway.refundMode = "lost";
		o.gateway.refundLookup = "inconclusive";
		expect((await refund(o, "30.00", "ours")).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		o.gateway.refundMode = "succeeded";
		return o;
	}
	const other = refundOp("other", 0, { state: "failed", reference: "ours" });
	const hidden = refundOp("hidden", 3000, { reference: "ours" });
	/** The provider's order read does not show the refund yet; only the lookup finds it. */
	function hideRefunds(o: PaidOrder) {
		const order = o.gateway.order(o.id);
		order.operations = order.operations.filter((operation) => operation.kind !== "refunded");
		vi.spyOn(o.fake, "findRefund").mockResolvedValue({ status: "found", operation: { ...hidden } });
	}

	it("completes a recovered command from a reference-only lookup only as the ledger derives it", async () => {
		for (const ambiguous of [false, true]) {
			const o = await lostReply();
			hideRefunds(o);
			if (ambiguous) land(o, other);
			await updated(o);
			const retried = await refund(o, "30.00", "ours");
			const [command] = o.t.commands();
			if (ambiguous) {
				expect([retried.status, command?.state]).toEqual([409, "pending"]);
				expect(o.t.orderRow().refundedAmountMinor).toBe(3000);
			} else {
				expect([retried.status, retried.body.refundId]).toEqual([200, "hidden"]);
				expect(command).toMatchObject({
					state: "completed",
					binding: { reference: "ours" },
					unproven: true,
				});
			}
			expect(refundableMinor(o.t.record())).toBe(4000);
		}
	});

	// On a single-refund provider the one refund under the reference is the request's outcome.
	it("keeps an operator hold that names no refund when only a reference-only lookup answers it on a multi-refund provider", async () => {
		const o = await lostReply();
		hideRefunds(o);
		o.t.ageCommands();
		const commandId = o.t.commands()[0]?.id;
		expect((await o.admin("resolve-command", { commandId, outcome: "applied" })).status).toBe(200);
		expect(o.t.commands()[0]).toMatchObject({
			state: "completed",
			awaiting: { amountMinor: 3000 },
		});
		expect(refundableMinor(o.t.record())).toBe(4000);
		const named = await o.admin("resolve-command", {
			commandId,
			outcome: "applied",
			refundId: "hidden",
		});
		expect(named.status).toBe(200);
		expect(o.t.commands()[0]).not.toHaveProperty("awaiting");
		expect(refundableMinor(o.t.record())).toBe(7000);
	});
});

describe("one owner per native ID", () => {
	it("refuses an operator ID a failed refund of another command owns, then binds the new refund's ID", async () => {
		const o = await paidOrder();
		o.gateway.refundIds = "moyasar";
		o.gateway.refundMode = "pending";
		const nativeId = String((await refund(o, "10.00", "earlier")).body.refundId);
		o.gateway.settleRefund(o.id, nativeId, "failed");
		await updated(o);
		expect(o.t.orderRow().pendingRefundAmountMinor).toBe(0);
		// The failed refund's ID belongs to the earlier command.
		o.gateway.refundMode = "dropped";
		o.gateway.refundLookup = "inconclusive";
		const lost = await refund(o, "30.00", "current");
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		o.t.ageCommands();
		const commandId = String(lost.body.commandId);
		const command = () => o.t.commands().find((entry) => entry.id === commandId);
		const name = (refundId: string) =>
			o.admin("resolve-command", { commandId, outcome: "applied", refundId });
		const refused = await name(nativeId);
		expect(refused.status).toBe(409);
		expect(refused.body).toMatchObject({ code: "MONEY_COMMAND_CONFLICT", commandId });
		expect(command()?.state).toBe("pending");
		const newId = `${nativeId}:2`;
		const resolved = await name(newId);
		expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
		expect(resolved.body.order).toMatchObject({
			refundedAmountMinor: 0,
			commands: [expect.objectContaining({ id: commandId, state: "awaiting_reconciliation" })],
		});
		land(o, refundOp(newId, 3000));
		await updated(o);
		expect(o.t.orderRow()).toMatchObject({ refundedAmountMinor: 3000 });
		expect(command()).not.toHaveProperty("awaiting");
		expect(command()).toMatchObject({ result: { refundId: newId } });
		expect(refundableMinor(o.t.record())).toBe(7000);
	});

	it("a pending refund freezes on a failure report carrying another amount, in any order", () => {
		const opened: OrderFact = factRefund("pending", 3000);
		const open = writeFacts(capturedRow("pay"), opened);
		expect(open.pendingRefundAmountMinor).toBe(3000);
		const stale = factRefund("failed", 1000);
		const larger = factRefund("failed", 5000);
		const disputed = (row: OrderRecord) => {
			const entry = readLedger(row.appliedOperations).entries["fake:refunded:native"];
			return entry?.kind === "refunded" && entry.money?.disputed === true;
		};
		// A failure amount neither the claim nor 0 contradicts the refund and freezes it as a dispute.
		const frozen = writeFacts(open, stale, larger);
		expect(frozen).toMatchObject({ pendingRefundAmountMinor: 3000, refundedAmountMinor: 0 });
		expect(refundEntries(frozen)[0]).toMatchObject({ state: "pending", amountMinor: 3000 });
		expect(refundableMinor(frozen)).toBe(7000);
		expect(disputed(frozen)).toBe(true);
		const failure = factRefund("failed", 0);
		expect(writeFacts(open, failure).pendingRefundAmountMinor).toBe(0);
		expect(writeFacts(frozen, failure).pendingRefundAmountMinor).toBe(3000);
		const reversed = writeFacts(capturedRow("pay"), failure, larger, stale, opened);
		expect(reversed.pendingRefundAmountMinor).toBe(3000);
		expect(refundableMinor(reversed)).toBe(7000);
		expect(disputed(reversed)).toBe(true);
	});

	it("enforces native ownership when the second command receives a direct result", async () => {
		const o = await paidOrder();
		const first = await refund(o, "30.00", "first");
		expect(first.status).toBe(200);
		vi.spyOn(o.fake, "refund").mockResolvedValue({
			providerOrderId: o.id,
			refundId: String(first.body.refundId),
			state: "succeeded",
			amountMinor: 3000,
			raw: {},
		});
		const second = await refund(o, "30.00", "second");
		expect([second.status, refundableMinor(o.t.record())]).toEqual([409, 4000]);
		expect(second.body).toMatchObject({ code: "MONEY_COMMAND_CONFLICT" });
	});

	it("preserves the owner of pending money when a conflicting reply explicitly names another request", async () => {
		const o = await paidOrder();
		o.gateway.refundMode = "pending";
		const first = await refund(o, "30.00", "first");
		expect(first.status).toBe(200);
		const refundId = String(first.body.refundId);
		vi.spyOn(o.fake, "refund").mockImplementation(async (providerOrderId, args) => ({
			providerOrderId,
			refundId,
			state: "failed",
			amountMinor: 0,
			raw: {},
			operations: [
				refundOp(refundId, 0, {
					state: "failed",
					reference: "second",
					requestKey: String(args.idempotencyKey),
				}),
			],
		}));
		expect((await refund(o, "30.00", "second")).body.code).toBe("MONEY_COMMAND_CONFLICT");
		const row = o.t.record();
		expect([row.pendingRefundAmountMinor, refundableMinor(row)]).toEqual([3000, 4000]);
	});

	it("never uses a disputed attribution as release proof for a command", () => {
		const failure = { ...factRefund("failed", 0), request: { key: "a" } } as OrderFact;
		const other = { ...failure, request: { key: "z" } } as OrderFact;
		expect(refundableMinor(writeFacts(capturedRow("pay", refundClaim("a")), failure))).toBe(10000);
		for (const facts of [
			[failure, other],
			[other, failure],
		]) {
			const after = writeFacts(capturedRow("pay", refundClaim("a")), ...facts);
			expect(readCommands(after.moneyCommands)[0]).toMatchObject({ state: "pending" });
			expect(refundableMinor(after)).toBe(7000);
		}
	});
});

describe("Tap copies of a lost command's refund", () => {
	/** A Tap order whose refund reply is lost once `land` has put refunds on the provider. */
	async function lostTapRefund(land: (api: TapApi, reference: Record<string, unknown>) => void) {
		const { api, t, id } = await tapOrder();
		api.onRefund = (body) => {
			land(api, body.reference as Record<string, unknown>);
			throw new Error("refund reply lost");
		};
		const result = await t.admin(id, "refund", {
			totalAmount: sar("1.00"),
			merchantRefundId: "lost",
		});
		return { api, t, result };
	}

	/** A Tap command whose reply was lost before anything landed; `reference` is what it sent. */
	async function pendingTapCommand(amount: string) {
		const { api, t, id } = await tapOrder();
		let reference: Record<string, unknown> = {};
		api.onRefund = (body) => {
			reference = body.reference as Record<string, unknown>;
			throw new Error("lost refund reply");
		};
		await t.admin(id, "refund", { totalAmount: sar(amount), merchantRefundId: "pending" });
		const states = () => t.commands().map((c) => c.state);
		expect(states()).toEqual(["pending"]);
		return { api, t, id, reference, states };
	}

	function listAs(api: TapApi, rewrite: (rows: TapRefund[]) => TapRefund[]) {
		const list = api.provider.client.listRefunds.bind(api.provider.client);
		vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (args) => {
			const page = await list(args);
			return { ...page, refunds: rewrite(page.refunds) };
		});
	}

	function detailAs(api: TapApi, rewrite: (row: TapRefund) => TapRefund) {
		const get = api.provider.client.retrieveRefund.bind(api.provider.client);
		vi.spyOn(api.provider.client, "retrieveRefund").mockImplementation(async (refundId) =>
			rewrite(await get(refundId)),
		);
	}

	const withReference = (reference: Record<string, unknown>) => (rows: TapRefund[]) =>
		rows.map((row) => ({ ...row, reference: reference as TapRefund["reference"] }));

	it("keeps the admin command unresolved when the filtered list gives its key to another charge too", async () => {
		const { result } = await lostTapRefund((api, reference) => {
			api.refundOnProvider(1, { idempotent: "independent-command" });
			listAs(api, (rows) => {
				const own = withReference(reference)(rows);
				const first = own[0];
				return first ? [...own, { ...first, id: "re_foreign", charge_id: "chg_elsewhere" }] : own;
			});
		});
		expect(result.body).not.toMatchObject({ state: "succeeded" });
	});

	it.each([true])("Tap refresh with list key and matching owner detail = %s", async () => {
		const { api, t, id, reference, states } = await pendingTapCommand("1.00");
		api.refundOnProvider(1, { ...reference });
		listAs(api, withReference(reference));
		const lookup = await api.provider.findRefund(
			id,
			{ idempotencyKey: String(reference.idempotent), currency: "SAR", amountMinor: 100 },
			ctx,
		);
		expect(lookup.status).toBe("found");
		expect((await t.refresh(id)).status).toBe(200);
		expect(t.orderRow().refundedAmountMinor).toBe(100);
		expect(states()).toEqual(["completed"]);
	});

	it.each([
		"named detail",
	] as const)("keeps a contested command open when only the %s read supplies attribution", async () => {
		const { api, t, id, reference, states } = await pendingTapCommand("2.00");
		api.refundOnProvider(2, { idempotent: "independent" });
		listAs(api, (rows) => {
			const first = rows[0];
			if (!first) throw new Error("fixture missing refund");
			const local = { ...first, reference: reference as TapRefund["reference"] };
			return [local, { ...local, id: "re_foreign", charge_id: "chg_foreign" }];
		});
		detailAs(api, (row) => ({ ...row, reference: reference as TapRefund["reference"] }));
		if (!api.provider.resolveWebhookTarget) throw new Error("missing webhook resolver");
		const route = api.provider.resolveWebhookTarget.bind(api.provider);
		vi.spyOn(api.provider, "resolveWebhookTarget").mockImplementation(async (...args) => {
			const target = await route(...args);
			return target && { providerOrderId: target.providerOrderId };
		});
		const lookup = await api.provider.findRefund(
			id,
			{ idempotencyKey: String(reference.idempotent), amountMinor: 200, currency: "SAR" },
			ctx,
		);
		expect(lookup.status).toBe("inconclusive");
		expect(
			lookup.order?.operations?.find((op) => op.kind === "refunded")?.requestKey,
		).toBeUndefined();
		const delivered = await t.http("POST", "/gcc-payments/webhooks/tap", api.webhook("refund-sar"));
		expect(delivered.status).toBe(200);
		expect(t.orderRow().refundedAmountMinor).toBe(200);
		expect(states()).toEqual(["pending"]);
	});
});

describe("Tap positive identity for a lost refund", () => {
	const charge = chargeFixture("charge-captured-sar");
	const row = { ...refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };
	const KEY = String(row.reference?.idempotent);
	const request = { idempotencyKey: KEY, amountMinor: 100, currency: "SAR" as const };

	/** A seeded generator (mulberry32), so a failing scenario replays from its seed. */
	function seeded(seed: number) {
		let state = seed >>> 0;
		const next = () => {
			state = (state + 0x6d2b79f5) >>> 0;
			let t = state;
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
		const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
		const mostly = <T>(clean: T, p: number, others: readonly T[]): T =>
			next() < p ? clean : pick(others);
		return { next, pick, mostly };
	}

	type ListVariant = "absent" | "clean" | "kwd" | "foreign" | "swap-key";
	type EntryVariant = "absent" | "clean" | "kwd" | "keyed";
	type DetailVariant = "clean" | "fails" | "kwd" | "other-key" | "foreign";
	type TapStatus = "REFUNDED" | "FAILED" | "PENDING";

	interface RefundSpec {
		id: string;
		key: string | undefined;
		amount: number;
		list: ListVariant;
		listKey: string | undefined;
		entry: EntryVariant;
		entryKey: string;
		detail: DetailVariant;
		detailKey: string;
		states: { list: TapStatus; entry: TapStatus; detail: TapStatus };
	}

	/** The oracle's own status table, not the adapter's. */
	const ORACLE_STATE: Record<TapStatus, "succeeded" | "failed" | "pending"> = {
		REFUNDED: "succeeded",
		FAILED: "failed",
		PENDING: "pending",
	};

	interface Scenario {
		seed: number;
		refunds: RefundSpec[];
		foreign?: { id: string; key: string };
		firstCharge?: {
			status: "INITIATED" | "CAPTURED";
			claimant: { id: string; key: string };
			claimantStatus: TapStatus;
			claimantAmount?: number;
		};
		flaky: string[];
		entryOnly?: string;
		crowd?: number;
		largerFirst?: string;
	}

	const KEYS = [KEY, "other-a", "other-b", undefined] as const;
	const MAX_REFUND_READS = 25;
	// Seeds from these two marks draw two rare families; earlier seeds keep their scenarios.
	const ENTRY_ONLY_FROM = 401;
	const LARGER_FIRST_FROM = 521;

	function scenario(seed: number): Scenario {
		const r = seeded(seed);
		const count = 1 + Math.floor(r.next() * 3);
		const refunds = Array.from({ length: count }, (_, index): RefundSpec => {
			const key = index === 0 ? r.mostly<string | undefined>(KEY, 0.7, KEYS) : r.pick(KEYS);
			return {
				id: `re_prop${index}`,
				key,
				amount: r.mostly(1, 0.8, [0.5]),
				list: r.mostly<ListVariant>("clean", 0.65, ["absent", "kwd", "foreign", "swap-key"]),
				listKey: r.pick(KEYS.filter((k) => k !== key)),
				entry: r.mostly<EntryVariant>("clean", 0.6, ["absent", "kwd", "keyed"]),
				entryKey: r.pick(["other-a", KEY]),
				detail: r.mostly<DetailVariant>("clean", 0.65, ["fails", "kwd", "other-key", "foreign"]),
				detailKey: r.pick(["other-a", "other-b"].filter((k) => k !== key)),
				states: { list: "REFUNDED", entry: "REFUNDED", detail: "REFUNDED" },
			};
		});
		const foreign =
			r.next() < 0.2 ? { id: "re_propforeign", key: r.pick([KEY, "other-a"]) } : undefined;
		const firstCharge =
			r.next() < 0.3
				? {
						status: r.pick(["INITIATED", "CAPTURED"] as const),
						claimant: { id: r.pick(refunds).id, key: r.pick([KEY, "other-a", "other-b"]) },
					}
				: undefined;
		const flaky = refunds
			.filter((spec) => spec.detail === "clean" && r.next() < 0.25)
			.map((spec) => spec.id);
		const varied = r.next() < 0.4;
		const status = (): TapStatus =>
			varied ? r.mostly<TapStatus>("REFUNDED", 0.5, ["FAILED", "PENDING"]) : "REFUNDED";
		for (const spec of refunds) spec.states = { list: status(), entry: status(), detail: status() };
		const claimantStatus = status();
		const s: Scenario = {
			seed,
			refunds,
			...(foreign ? { foreign } : {}),
			...(firstCharge ? { firstCharge: { ...firstCharge, claimantStatus } } : {}),
			flaky,
		};
		if (seed >= LARGER_FIRST_FROM) return largerFirstRead(s, r);
		return seed >= ENTRY_ONLY_FROM ? entryOnlyAcrossReads(s, r) : s;
	}

	/** The first (uncaptured) charge read claims SAR 3.00 for a refund other copies show smaller. */
	function largerFirstRead(s: Scenario, r: ReturnType<typeof seeded>): Scenario {
		const target = r.pick(s.refunds);
		const [list, entry] = r.mostly<readonly [TapStatus, TapStatus]>(["REFUNDED", "FAILED"], 0.4, [
			["FAILED", "REFUNDED"],
			["FAILED", "FAILED"],
			["REFUNDED", "REFUNDED"],
		]);
		target.list = r.mostly<ListVariant>("clean", 0.8, ["absent"]);
		target.entry = r.mostly<EntryVariant>("clean", 0.7, ["keyed", "absent"]);
		target.detail = r.mostly<DetailVariant>("fails", 0.6, ["foreign", "kwd", "clean"]);
		target.states = { list, entry, detail: r.pick(["REFUNDED", "FAILED", "PENDING"] as const) };
		let sibling = s.refunds.find((spec) => spec !== target);
		if (sibling === undefined) {
			sibling = {
				...target,
				id: `re_prop${s.refunds.length}`,
				key: r.pick(KEYS),
				list: "clean",
				entry: "clean",
				detail: "clean",
				states: { list: "REFUNDED", entry: "REFUNDED", detail: "REFUNDED" },
			};
			s.refunds.push(sibling);
		}
		sibling.list = "clean";
		return {
			...s,
			firstCharge: {
				status: "INITIATED",
				claimant: { id: target.id, key: r.pick([KEY, "other-a", "other-b"]) },
				claimantStatus: "REFUNDED",
				claimantAmount: 3,
			},
			largerFirst: target.id,
		};
	}

	/** A charge-only refund its own read cannot vouch for, in opposite states across charge reads. */
	function entryOnlyAcrossReads(s: Scenario, r: ReturnType<typeof seeded>): Scenario {
		const target = r.pick(s.refunds);
		const doubt = r.pick(["fails", "foreign", "kwd", "denied"] as const);
		const [before, after] = r.pick([
			["REFUNDED", "FAILED"],
			["FAILED", "REFUNDED"],
		] as const);
		target.list = "absent";
		target.entry = r.pick<EntryVariant>(["clean", "keyed"]);
		target.detail = doubt === "denied" ? "clean" : doubt;
		target.states = { ...target.states, entry: after };
		let sibling = s.refunds.find((spec) => spec !== target);
		if (sibling === undefined) {
			sibling = {
				...target,
				id: `re_prop${s.refunds.length}`,
				key: r.pick(KEYS),
				entry: "clean",
				detail: "clean",
				states: { list: "REFUNDED", entry: "REFUNDED", detail: "REFUNDED" },
			};
			s.refunds.push(sibling);
		}
		sibling.list = "clean";
		return {
			...s,
			firstCharge: {
				status: "INITIATED",
				claimant: { id: target.id, key: r.pick([KEY, "other-a", "other-b"]) },
				claimantStatus: before,
			},
			entryOnly: target.id,
			...(doubt === "denied" ? { crowd: MAX_REFUND_READS } : {}),
		};
	}

	/** The crowd only spends the read budget; pending entries keep it from exceeding the capture. */
	function crowdEntries(s: Scenario): TapRefund[] {
		return Array.from(
			{ length: s.crowd ?? 0 },
			(_, index) =>
				({
					id: `re_propcrowd${String(index).padStart(2, "0")}`,
					object: "refund",
					amount: 0.5,
					currency: "SAR",
					status: "PENDING",
				}) as unknown as TapRefund,
		);
	}

	function withKey<T extends object>(copy: T, key: string | undefined): T {
		const { reference: _dropped, ...rest } = copy as T & { reference?: unknown };
		return (key === undefined ? rest : { ...rest, reference: { idempotent: key } }) as T;
	}

	function baseRow(spec: RefundSpec, status: TapStatus = spec.states.list): TapRefund {
		return withKey({ ...row, id: spec.id, amount: spec.amount, currency: "SAR", status }, spec.key);
	}

	function listRows(s: Scenario): TapRefund[] {
		const rows: TapRefund[] = [];
		for (const spec of s.refunds) {
			const base = baseRow(spec);
			if (spec.list === "clean") rows.push(base);
			else if (spec.list === "kwd") rows.push({ ...base, currency: "KWD" });
			else if (spec.list === "foreign") rows.push({ ...base, charge_id: "chg_elsewhere" });
			else if (spec.list === "swap-key") rows.push(withKey(base, spec.listKey));
		}
		if (s.foreign)
			rows.push(withKey({ ...row, id: s.foreign.id, charge_id: "chg_elsewhere" }, s.foreign.key));
		return rows;
	}

	function entries(s: Scenario): TapRefund[] {
		const out: TapRefund[] = [];
		for (const spec of s.refunds) {
			if (spec.entry === "absent") continue;
			const summary = {
				id: spec.id,
				object: "refund",
				amount: spec.amount,
				currency: spec.entry === "kwd" ? "KWD" : "SAR",
				status: spec.states.entry,
			} as unknown as TapRefund;
			out.push(spec.entry === "keyed" ? withKey(summary, spec.entryKey) : summary);
		}
		return out;
	}

	function detailOf(s: Scenario, id: string): TapRefund {
		const spec = s.refunds.find((candidate) => candidate.id === id);
		if (!spec) throw new Error("no such refund");
		const base = baseRow(spec, spec.states.detail);
		switch (spec.detail) {
			case "clean":
				return base;
			case "fails":
				throw new Error("detail temporarily unavailable");
			case "kwd":
				return { ...base, currency: "KWD", amount: 0.15 };
			case "other-key":
				return withKey(base, spec.detailKey);
			case "foreign":
				return { ...base, charge_id: "chg_elsewhere" };
		}
	}

	interface SeenCopy {
		id: string;
		key: string | undefined;
		clean: boolean;
		minor?: number;
		detail?: "ok" | "failed";
		state?: "succeeded" | "failed" | "pending";
	}

	function oppositeFinal(copies: readonly SeenCopy[], id: string): boolean {
		const states = new Set(copies.filter((copy) => copy.id === id).map((copy) => copy.state));
		return states.has("succeeded") && states.has("failed");
	}

	function largestServed(copies: readonly SeenCopy[], id: string): number {
		return Math.max(
			0,
			...copies
				.filter((copy) => copy.id === id && copy.state === "succeeded")
				.map((copy) => copy.minor ?? 0),
		);
	}

	interface Reads {
		details: ReadonlyMap<string, ReadonlyArray<"ok" | "failed">>;
		charges: ReadonlyArray<"first" | "later">;
	}

	function seenCopies(s: Scenario, reads: Reads): SeenCopy[] {
		const copies: SeenCopy[] = [];
		const read = new Set(reads.details.keys());
		if (s.firstCharge && reads.charges.includes("first")) {
			const spec = s.refunds.find((candidate) => candidate.id === s.firstCharge?.claimant.id);
			copies.push({
				id: s.firstCharge.claimant.id,
				key: s.firstCharge.claimant.key,
				clean: true,
				...(spec ? { minor: Math.round((s.firstCharge.claimantAmount ?? spec.amount) * 100) } : {}),
				state: ORACLE_STATE[s.firstCharge.claimantStatus],
			});
		}
		for (const spec of s.refunds) {
			const minor = Math.round(spec.amount * 100);
			if (spec.list !== "absent") {
				const clean = spec.list === "clean" || spec.list === "swap-key";
				copies.push({
					id: spec.id,
					key: spec.list === "swap-key" ? spec.listKey : spec.key,
					clean,
					minor,
					...(clean ? { state: ORACLE_STATE[spec.states.list] } : {}),
				});
			}
			// The scenario's own entries reach a call only through a charge read served after the first.
			if (spec.entry !== "absent" && reads.charges.includes("later"))
				copies.push({
					id: spec.id,
					key: spec.entry === "keyed" ? spec.entryKey : undefined,
					clean: spec.entry !== "kwd",
					minor,
					...(spec.entry !== "kwd" ? { state: ORACLE_STATE[spec.states.entry] } : {}),
				});
			if (read.has(spec.id)) {
				const outcomes = reads.details.get(spec.id) ?? [];
				if (spec.detail === "fails" || outcomes.includes("failed"))
					copies.push({ id: spec.id, key: undefined, clean: true, detail: "failed" });
				if (spec.detail !== "fails" && outcomes.includes("ok")) {
					const clean = spec.detail === "clean" || spec.detail === "other-key";
					copies.push({
						id: spec.id,
						key: spec.detail === "other-key" ? spec.detailKey : spec.key,
						clean,
						minor,
						detail: "ok",
						...(clean ? { state: ORACLE_STATE[spec.states.detail] } : {}),
					});
				}
			}
		}
		if (s.foreign) copies.push({ id: s.foreign.id, key: s.foreign.key, clean: false });
		return copies;
	}

	/** The only refund that may carry `key`: clean, agreeing on key and amount, detail not against it. */
	function mayCarry(copies: readonly SeenCopy[], key: string): string | undefined {
		const ids = new Set(copies.filter((copy) => copy.key === key).map((copy) => copy.id));
		if (ids.size !== 1) return undefined;
		const [id] = ids;
		const own = copies.filter((copy) => copy.id === id);
		if (own.some((copy) => !copy.clean || (copy.key !== undefined && copy.key !== key)))
			return undefined;
		const detail = own.find((copy) => copy.detail === "ok");
		if (detail !== undefined && detail.key !== key) return undefined;
		if (new Set(own.flatMap((copy) => (copy.minor === undefined ? [] : [copy.minor]))).size > 1)
			return undefined;
		return id;
	}

	/** Positive identity: `mayCarry`, plus its own read made, clean, at the request's amount. */
	function positive(copies: readonly SeenCopy[]): string | undefined {
		const id = mayCarry(copies, KEY);
		if (id === undefined) return undefined;
		const detail = copies.find((copy) => copy.id === id && copy.detail !== undefined);
		if (detail?.detail !== "ok" || detail.key !== KEY || detail.minor !== request.amountMinor)
			return undefined;
		return id;
	}

	/** Where a confirmed key may sit: `mayCarry`, its detail states the key, no detail read failed. */
	function confirmable(copies: readonly SeenCopy[], key: string): string | undefined {
		const id = mayCarry(copies, key);
		if (id === undefined) return undefined;
		if (copies.some((copy) => copy.detail === "failed")) return undefined;
		const own = copies.find((copy) => copy.id === id && copy.detail === "ok");
		return own?.key === key ? id : undefined;
	}

	function propertyTap(s: Scenario) {
		const { provider } = tapAdapter();
		const charges: Array<"first" | "later"> = [];
		vi.spyOn(provider.client, "retrieveCharge").mockImplementation(async () => {
			const first = s.firstCharge !== undefined && charges.length === 0;
			charges.push(first ? "first" : "later");
			if (first && s.firstCharge) {
				const { claimant, status, claimantStatus, claimantAmount } = s.firstCharge;
				const spec = s.refunds.find((candidate) => candidate.id === claimant.id);
				const summary = withKey(
					{
						id: claimant.id,
						object: "refund",
						amount: claimantAmount ?? spec?.amount ?? 1,
						currency: "SAR",
						status: claimantStatus,
					} as unknown as TapRefund,
					claimant.key,
				);
				return { ...charge, status, refunds: { refund: [summary, ...crowdEntries(s)] } };
			}
			return { ...charge, refunds: { refund: entries(s) } };
		});
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: listRows(s),
			has_more: false,
		});
		const details = new Map<string, Array<"ok" | "failed">>();
		vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
			const outcomes = details.get(id) ?? [];
			details.set(id, outcomes);
			if (s.flaky.includes(id) && outcomes.length === 0) {
				outcomes.push("failed");
				throw new Error("detail temporarily unavailable");
			}
			try {
				const body = detailOf(s, id);
				outcomes.push("ok");
				return body;
			} catch (error) {
				outcomes.push("failed");
				throw error;
			}
		});
		vi.spyOn(provider.client, "createRefund").mockRejectedValue(new Error("lost refund response"));
		const read = (): Reads => ({ details, charges });
		return { provider, read };
	}

	type Booked = {
		id: string;
		kind: string;
		currency: string;
		amountMinor: number;
		state?: string;
		requestKey?: string;
		requestKeyAttribution?: "confirmed" | "observed";
		disputed?: boolean;
	};

	function checkOrder(
		s: Scenario,
		order: { totalAmount: { currency: string }; operations?: Booked[] } | undefined,
		copies: readonly SeenCopy[],
		requestOwner: string | undefined,
		where: string,
	) {
		if (order === undefined) return;
		const label = `seed ${s.seed} (${where})`;
		const refunds = (order.operations ?? []).filter((op) => op.kind === "refunded");
		const local = new Set([
			...s.refunds
				.filter(
					(spec) => (spec.list !== "absent" && spec.list !== "foreign") || spec.entry !== "absent",
				)
				.map((spec) => spec.id),
			...crowdEntries(s).map((entry) => entry.id),
			...(s.firstCharge ? [s.firstCharge.claimant.id] : []),
		]);
		// Money is never booked twice, in another currency, from another charge, or at a foreign amount.
		expect(new Set(refunds.map((op) => op.id)).size, label).toBe(refunds.length);
		for (const op of refunds) {
			expect(op.currency, label).toBe(order.totalAmount.currency);
			expect(local.has(op.id), `${label}: ${op.id} is booked`).toBe(true);
			const claimant =
				s.firstCharge?.claimantAmount !== undefined && op.id === s.firstCharge.claimant.id
					? [Math.round(s.firstCharge.claimantAmount * 100)]
					: [];
			expect([50, 100, ...claimant], label).toContain(op.amountMinor);
			// Opposite final states book pending and disputed, at no less than the largest success served.
			if (oppositeFinal(copies, op.id)) {
				expect(
					{ state: op.state, disputed: op.disputed },
					`${label}: ${op.id} shows opposite final states`,
				).toEqual({ state: "pending", disputed: true });
				expect(
					op.amountMinor,
					`${label}: ${op.id} is reserved at the largest success served`,
				).toBeGreaterThanOrEqual(largestServed(copies, op.id));
			}
		}
		for (const op of refunds) {
			if (op.requestKey === undefined) continue;
			if (requestOwner !== null && op.requestKey === KEY) {
				// A disputed booking that positive identity names keeps the key observed.
				if (requestOwner === undefined && op.disputed === true)
					expect(
						{ owner: positive(copies), attribution: op.requestKeyAttribution },
						`${label}: request key kept on disputed ${op.id}`,
					).toEqual({ owner: op.id, attribution: "observed" });
				else expect(op.id, `${label}: request key on ${op.id}`).toBe(requestOwner);
			} else expect(mayCarry(copies, op.requestKey), `${label}: key on ${op.id}`).toBe(op.id);
			if (op.requestKeyAttribution !== "observed") {
				expect(
					confirmable(copies, op.requestKey),
					`${label}: confirmed key ${op.requestKey} on ${op.id}`,
				).toBe(op.id);
				expect(op.disputed, `${label}: confirmed key on disputed ${op.id}`).not.toBe(true);
			}
		}
	}

	it("completes a Tap command only under positive identity, and books each refund once in the charge's currency, on every path", async () => {
		let found = 0;
		let carried = 0;
		let observed = 0;
		let standalone = 0;
		let reread = 0;
		let opposedSeen = 0;
		let entryOnlyBooked = 0;
		let largerFirstRaised = 0;
		// Every eighth seed: each family (base, entry-only, larger-first) still draws 15 or more.
		for (let seed = 1; seed < LARGER_FIRST_FROM + 120; seed += 8) {
			const s = scenario(seed);
			const label = `seed ${seed}`;
			{
				const { provider, read } = propertyTap(s);
				try {
					const order = await provider.fetchOrder(charge.id, ctx);
					const copies = seenCopies(s, read());
					checkOrder(s, order as never, copies, null as never, "refresh");
					if (order.operations?.some((op) => op.requestKey !== undefined)) carried += 1;
					if (order.operations?.some((op) => op.requestKeyAttribution === "observed"))
						observed += 1;
				} catch (error) {
					expect(
						(error as { discrepancy?: boolean }).discrepancy,
						`${label}: ${String(error)}`,
					).toBe(true);
					const copies = seenCopies(s, read());
					for (const evidence of (error as { evidence?: { operation: Booked }[] }).evidence ?? []) {
						const op = evidence.operation;
						if (op.requestKey !== undefined)
							expect(mayCarry(copies, op.requestKey), `${label}: evidence key`).toBe(op.id);
					}
					checkOrder(s, (error as { order?: never }).order, copies, null as never, "refresh error");
				}
			}
			{
				const { provider, read } = propertyTap(s);
				const result = await provider
					.findRefund(charge.id, request, ctx)
					.catch((error: unknown) => {
						expect((error as { discrepancy?: boolean }).discrepancy, label).toBe(true);
						return undefined;
					});
				const copies = seenCopies(s, read());
				if (read().charges.length > 1 && s.firstCharge) reread += 1;
				const owner = positive(copies);
				if (result?.status === "found") {
					found += 1;
					expect(owner, `${label}: lookup found ${result.operation.id}`).toBe(result.operation.id);
					expect(oppositeFinal(copies, result.operation.id), `${label}: found opposed`).toBe(false);
				}
				if (s.refunds.some((spec) => oppositeFinal(copies, spec.id))) opposedSeen += 1;
				if (
					s.entryOnly !== undefined &&
					oppositeFinal(copies, s.entryOnly) &&
					result?.order?.operations?.some((op) => op.id === s.entryOnly)
				)
					entryOnlyBooked += 1;
				const raised = result?.order?.operations?.find((op) => op.id === s.largerFirst);
				if (
					s.largerFirst !== undefined &&
					oppositeFinal(copies, s.largerFirst) &&
					raised?.disputed === true &&
					largestServed(copies, s.largerFirst) === 300
				)
					largerFirstRaised += 1;
				checkOrder(
					s,
					result?.order as never,
					copies,
					result?.status === "found" ? result.operation.id : undefined,
					"lookup",
				);
			}
			{
				const { provider, read } = propertyTap(s);
				const outcome = await provider
					.refund(charge.id, { idempotencyKey: KEY, totalAmount: sar("1.00") }, ctx)
					.then(
						(value) => ({ value }),
						(error: unknown) => ({ error }),
					);
				const copies = seenCopies(s, read());
				const owner = positive(copies);
				if ("value" in outcome) {
					expect(owner, `${label}: recovery completed ${outcome.value.refundId}`).toBe(
						outcome.value.refundId,
					);
					expect(oppositeFinal(copies, outcome.value.refundId), `${label}: completed opposed`).toBe(
						false,
					);
					checkOrder(s, outcome.value.order as never, copies, outcome.value.refundId, "recovery");
				} else {
					checkOrder(
						s,
						(outcome.error as { order?: never }).order,
						copies,
						undefined,
						"recovery error",
					);
				}
			}
			// A refund read alone sees none of the charge's other copies, so any key it carries is observed.
			{
				const { provider } = propertyTap(s);
				for (const spec of s.refunds) {
					const named = await provider
						.fetchRefund?.(charge.id, spec.id, ctx)
						.catch(() => undefined);
					if (named?.requestKey !== undefined) {
						standalone += 1;
						expect(named.requestKeyAttribution, `${label}: named read of ${spec.id}`).toBe(
							"observed",
						);
					}
					const routed = await provider
						.resolveWebhookTarget?.({ id: spec.id, object: "refund" }, ctx)
						.catch(() => null);
					if (routed?.refund?.requestKey !== undefined)
						expect(
							routed.refund.requestKeyAttribution,
							`${label}: routing read of ${spec.id}`,
						).toBe("observed");
				}
			}
		}
		// The generator reaches every outcome, so no invariant holds vacuously.
		expect(found).toBeGreaterThan(0);
		expect(carried).toBeGreaterThan(0);
		expect(observed).toBeGreaterThan(0);
		expect(standalone).toBeGreaterThan(0);
		expect(reread).toBeGreaterThan(0);
		expect(opposedSeen).toBeGreaterThan(0);
		expect(entryOnlyBooked).toBeGreaterThan(0);
		expect(largerFirstRaised).toBeGreaterThan(0);
	});
});
