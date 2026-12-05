import { describe, expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import type { ProviderCapabilities } from "../../../src/payments/core/provider";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../../src/payments/core/types";
import { type PendingCommand, readCommands } from "../../../src/payments/plugins/journals";
import { readLedger, writeLedger } from "../../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../../src/payments/plugins/order";
import { snapshotFacts } from "../../../src/payments/plugins/reconcile";
import { needsReconcile } from "../../../src/payments/plugins/schedule";
import { TAP_CAPABILITIES } from "../../../src/payments/providers/tap";
import type { TapRefund } from "../../../src/payments/providers/tap/types";
import {
	deferred,
	type Instance,
	ledgerOf,
	lostRefundCommand,
	type PaidOrder,
	type PaidOrderOptions,
	paidOrder,
	refundEntries,
	sar,
} from "../_harness";
import { moyasarOrder } from "../_moyasar-api";
import { type TapApi, tapOrder } from "../_tap-api";
import { silentContext } from "../providers/moyasar/helpers";
import { chargeFixture, fixtureClock, refundFixture, tapAdapter } from "../providers/tap/helpers";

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

const refresh = (t: Instance, id: string) =>
	t.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: t.user });

const stored = (t: Instance) => t.orderRow() as unknown as OrderRecord;

const pendingKey = (t: Instance) => String((t.commands()[0] as PendingCommand).requestKey);

const refundOp = (
	id: string,
	extra: Partial<PaymentMoneyOperation> = {},
): PaymentMoneyOperation => ({
	id,
	kind: "refunded",
	state: "succeeded",
	amountMinor: 3000,
	currency: "SAR",
	...extra,
});

/** Reduces facts onto a stored row the way the store does. */
function write(row: OrderRecord, ...facts: OrderFact[]): OrderRecord {
	const { patch } = reduceFacts(row, { id: "fake" }, facts, {
		owes: () => true,
		logger: { warn() {} },
	});
	return patch ? { ...row, ...patch, version: (row.version ?? 0) + 1 } : row;
}

function factRefund(
	state: "succeeded" | "unknown" | "pending" | "failed",
	amountMinor: number,
	id = "native",
	identity: { requestKey?: string; reference?: string } = {},
): OrderFact {
	return { kind: "refund", currency: "SAR", state, id, amountMinor, ...identity };
}

/** A refund command on the stored row: pending, or with `named` an operator hold naming that refund. */
function claim(id: string, amountMinor = 3000, named?: string, reference = id) {
	const target = {
		operation: "refund",
		providerOrderId: "payment",
		amountMinor,
		currency: "SAR",
		reference,
		requestKey: id,
		reservedAt: 1,
	};
	const common = { id, key: JSON.stringify(["refund", id]), hash: `hash-${id}` };
	return named
		? { ...common, state: "completed", result: {}, awaiting: { ...target, refundId: named } }
		: { ...common, state: "pending", ...target };
}

/** A row with one 10000 capture and these commands. */
function paid(...claims: ReturnType<typeof claim>[]): OrderRecord {
	const fresh: OrderRecord = {
		id: "local",
		provider: "fake",
		providerOrderId: "payment",
		orderReferenceId: "order",
		status: "new",
		currency: "SAR",
		amountMinor: 10000,
		capturedAmountMinor: 0,
		refundedAmountMinor: 0,
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};
	const captured = write(fresh, {
		kind: "captured",
		currency: "SAR",
		id: "pay",
		amountMinor: 10000,
	});
	return { ...captured, moneyCommands: JSON.stringify(claims) };
}

/** A complete provider read of the row's order: the capture and these refunds. */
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
	return write(row, ...snapshotFacts(row, remote));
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

	it("leaves 4000 refundable while a second attempt carries 6000", async () => {
		const o = await moyasarNamed();
		await failedFirst(o);
		expect((await refund(o, "60.00", "r-2")).body.refundId).not.toBe(o.refundId);
		const over = await refund(o, "50.00", "r-3");
		expect(over.body.code).toBe("REFUND_EXCEEDS_CAPTURED");
		expect(String(over.body.message)).toContain("4000");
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

	it("keeps the request identity when a snapshot completes a lost refund", async () => {
		const o = await paidOrder();
		o.gateway.refundMode = "pending";
		const send = o.fake.refund.bind(o.fake);
		vi.spyOn(o.fake, "refund").mockImplementation(async (...args) => {
			const result = await send(...args);
			o.gateway.settleRefund(o.id, result.refundId, "unknown");
			throw new Error("response lost");
		});
		expect((await refund(o, "30.00", "r-1")).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		await updated(o);
		expect(o.t.commands()[0]).toMatchObject({ state: "completed" });
		expect(refundEntries(o.t.orderRow())[0]).toMatchObject({
			amountMinor: 3000,
			request: { key: expect.stringMatching(/^gccp-/), reference: "r-1" },
		});
	});

	it("records different-amount money without attributing it (Moyasar)", async () => {
		const { api, t, id } = await moyasarOrder();
		api.onRefund = () => {
			throw new TypeError("response unavailable");
		};
		const lost = await t.admin(id, "refund", {
			merchantRefundId: "r3-local",
			totalAmount: sar("3.00"),
		});
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		api.refundOnProvider(200);
		await refresh(t, id);
		expect(t.orderRow().refundedAmountMinor).toBe(200);
		expect(refundEntries(t.orderRow())).toEqual([
			expect.not.objectContaining({ request: expect.anything() }),
		]);
		expect(t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
	});

	it("books a different-amount dashboard refund seen by Moyasar timeout recovery without attributing it to this command", async () => {
		const { api, t, id } = await moyasarOrder();
		api.onRefund = () => {
			api.refundOnProvider(300);
			throw new TypeError("timeout");
		};
		const res = await t.admin(id, "refund", { merchantRefundId: "own", totalAmount: sar("2.00") });
		expect(res.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(t.orderRow().refundedAmountMinor).toBe(300);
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
		await refresh(t, id);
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
		await refresh(t, id);
		expect(t.orderRow().refundedAmountMinor).toBe(400);
		t.ageCommands();
		const retry = await t.admin(id, "refund", body);
		expect(retry.status).toBe(200);
		expect(retry.body.refundId).toBe(exact.id);
	});

	it("snapshot attribution prefers the exact key over a reference-only operation", async () => {
		const o = await lostRefundCommand({ refundMinor: 2000, merchantRefundId: "r-1", age: false });
		// A dashboard refund under the same reference, and the engine's own under its key.
		const common = {
			kind: "refunded",
			amountMinor: 2000,
			currency: "SAR",
			reference: "r-1",
		} as const;
		o.gateway
			.order(o.id)
			.operations.push(
				{ ...common, id: "re_dashboard" },
				{ ...common, id: "re_exact", requestKey: o.key },
			);
		await updated(o);
		expect(o.t.orderRow().refundedAmountMinor).toBe(4000);
		expect(o.t.commands()[0]).toMatchObject({
			state: "completed",
			result: expect.objectContaining({ refundId: "re_exact" }),
		});
	});

	it("a findRefund match that recorded another request key is not this command's", async () => {
		const o = await lostRefundCommand({ refundMinor: 2000, merchantRefundId: "r-1" });
		vi.spyOn(o.fake, "findRefund").mockResolvedValue({
			status: "found",
			operation: {
				id: "re_other",
				kind: "refunded",
				amountMinor: 2000,
				currency: "SAR",
				requestKey: "another-request",
			},
		});
		const retry = await refund(o, "20.00", "r-1");
		expect(retry.status).toBe(409);
		expect(o.t.commands()[0]).toMatchObject({ state: "pending" });
		expect(o.t.orderRow().refundedAmountMinor).toBe(0);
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
			operation: refundOp("keyless"),
		});
		const retry = await refund(o, "30.00", "r");
		expect([retry.status, o.t.commands()[0]?.state]).toEqual([409, "pending"]);
	});

	it("books an observed refund on a thrown reply attachment without completing the command", async () => {
		const o = await paidOrder({ capabilities: { refundsCarryRequestKey: true }, paidMinor: 800 });
		o.gateway.refundLookup = "inconclusive";
		const sent = vi.spyOn(o.fake, "refund").mockImplementationOnce(async (_, request) => {
			o.gateway.order(o.id).operations.push(
				refundOp("attached", {
					amountMinor: 200,
					requestKey: request.idempotencyKey,
					requestKeyAttribution: "observed",
				}),
			);
			throw new PaymentProviderError("fake", "lost reply", {
				order: o.gateway.snapshot(o.id),
				discrepancy: true,
			});
		});
		expect((await refund(o, 200, "receipt")).status).toBe(409);
		expect(o.t.orderRow().refundedAmountMinor).toBe(200);
		expect(o.t.commands()[0]?.state).toBe("pending");
		expect(sent).toHaveBeenCalledTimes(1);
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

	it("two observed keys keep the refund booked without assigning either owner", async () => {
		const x = await keyedLost();
		const op = x.receipt("shared", 400, { key: "z-foreign", attribution: "observed" });
		await x.admin("reconcile");
		op.requestKey = x.key;
		await x.admin("reconcile");
		expect(x.t.commands()[0]?.state).toBe("pending");
		expect(x.t.orderRow().refundedAmountMinor).toBe(400);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	});
});

describe("a reference-only match", () => {
	/** A refund command whose request never reached the provider, and a dashboard refund under its reference. */
	async function provisional(capabilities: Partial<ProviderCapabilities> = {}) {
		const x = await lostRefundCommand({
			capabilities,
			refundMinor: 3000,
			merchantRefundId: "same",
			age: false,
		});
		x.gateway.order(x.id).operations.push(refundOp("dashboard", { reference: "same" }));
		expect((await x.admin("reconcile")).status).toBe(200);
		// The provisional completion keeps the dispatch's lease and in-flight grace; age them so later
		// operator decisions come after it.
		x.t.ageCommands();
		return x;
	}

	it("gives the same reservation for a reference match followed by evidence of ambiguity as for one batch", () => {
		const start = paid(claim("ours"));
		const success = factRefund("succeeded", 3000, "one", { reference: "ours" });
		const failure = factRefund("failed", 0, "two", { reference: "ours" });
		const batch = write(start, success, failure);
		const split = write(write(start, success), failure);
		expect(refundableMinor(batch)).toBe(4000);
		expect(refundableMinor(split)).toBe(refundableMinor(batch));
	});

	it("P5 requires one reference-only candidate even when one of two candidates failed", () => {
		const operation = refundOp("", { reference: "current" });
		const reconciled = read(
			paid(claim("current")),
			[
				{ ...operation, id: "one", state: "failed" },
				{ ...operation, id: "two", state: "succeeded" },
			],
			3000,
		);
		// Two operations carry the reference: neither proves this command, which stays reserved.
		expect(readCommands(reconciled.moneyCommands ?? null)).toEqual([
			expect.objectContaining({ id: "current", state: "pending" }),
		]);
		expect(reconciled.refundedAmountMinor).toBe(3000);
		expect(refundableMinor(reconciled)).toBe(4000);
	});

	it("keeps reference-only attribution ambiguous across overlapping partial reads", () => {
		const earlier = write(paid(), factRefund("failed", 3000, "old", { reference: "current" }));
		const row = { ...earlier, moneyCommands: JSON.stringify([claim("current")]) };
		const after = read(row, [
			refundOp("new", { amountMinor: 3000, state: "pending", reference: "current" }),
		]);
		expect(after.pendingRefundAmountMinor).toBe(3000);
		expect(readCommands(after.moneyCommands)[0]?.state).toBe("pending");
		expect(refundableMinor(after)).toBe(4000);
	});

	it("two reference-only operations are ambiguous and complete nothing", async () => {
		const o = await lostRefundCommand({ refundMinor: 2000, merchantRefundId: "r-1", age: false });
		for (const id of ["re_a", "re_b"])
			o.gateway.order(o.id).operations.push({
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
		expect(refundableMinor(stored(o.t))).toBe(7000);
		const [refundId] = o.gateway
			.order(o.id)
			.operations.filter((operation) => operation.kind === "refunded")
			.map((operation) => operation.id);
		// Another operation under the same merchant reference: the attribution is no longer unique.
		o.gateway
			.order(o.id)
			.operations.push(refundOp("other", { state: "failed", amountMinor: 0, reference: "ours" }));
		await updated(o);
		expect(o.t.commands()[0]).toMatchObject({ unproven: true });
		expect([refundableMinor(stored(o.t)), needsReconcile(stored(o.t))]).toEqual([4000, true]);
		expect((await o.admin()).body.commands).toEqual([
			expect.objectContaining({ id: commandId, state: "awaiting_reconciliation" }),
		]);
		// The provisional completion kept the dispatch's in-flight grace; the operator acts after it.
		o.t.ageCommands();
		const confirmed = await o.admin("resolve-command", {
			commandId,
			outcome: "applied",
			refundId,
		});
		expect(confirmed.body).toMatchObject({ command: "updated" });
		const after = stored(o.t);
		expect([refundableMinor(after), needsReconcile(after)]).toEqual([7000, false]);
		expect(readCommands(after.moneyCommands)[0]).not.toHaveProperty("binding");
	});

	it.each([
		false,
		true,
	])("a key guarantee of %s governs a reference-only operator hold on both provider classes", async (keyed) => {
		for (const single of [false, true]) {
			const x = await lostRefundCommand({
				capabilities: { multipleRefunds: !single, refundsCarryRequestKey: keyed },
				refundMinor: 3000,
				merchantRefundId: "hold",
			});
			expect((await x.resolve("applied")).status).toBe(200);
			x.gateway.order(x.id).operations.push(refundOp("dashboard", { reference: "hold" }));
			await x.admin("reconcile");
			expect(refundableMinor(stored(x.t))).toBe(single && !keyed ? 7000 : 4000);
		}
	});

	it.each([
		true,
		false,
	])("reference attribution and named holds under multipleRefunds=%s", async (multipleRefunds) => {
		for (const refundsCarryRequestKey of [true, false]) {
			const x = await lostRefundCommand({
				capabilities: { multipleRefunds, refundsCarryRequestKey },
				refundMinor: 2000,
				merchantRefundId: "retry",
				age: false,
			});
			x.gateway
				.order(x.id)
				.operations.push(refundOp("dashboard", { amountMinor: 2000, reference: "retry" }));
			expect((await x.admin("reconcile")).status).toBe(200);
			expect(refundableMinor(stored(x.t))).toBe(
				multipleRefunds || refundsCarryRequestKey ? 6000 : 8000,
			);
			expect(x.t.commands()[0]?.state).toBe(refundsCarryRequestKey ? "pending" : "completed");
			x.t.ageCommands();
			expect((await x.resolve("applied", { refundId: "dashboard" })).status).toBe(200);
			expect(refundableMinor(stored(x.t))).toBe(refundsCarryRequestKey ? 6000 : 8000);
		}
	});

	it("Tap keeps an observed dashboard refund accounted for after a valid replay succeeds", async () => {
		const { api, t, id } = await tapOrder();
		const body = { merchantRefundId: "retry", totalAmount: sar("2.00") };
		api.onRefund = () => {
			throw new TypeError("request dropped");
		};
		expect((await t.admin(id, "refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		api.refundOnProvider(3, { merchant: "dashboard" });
		t.ageCommands();
		api.onRefund = null;
		expect((await t.admin(id, "refund", body)).status).toBe(200);
		expect(api.refunds.size).toBe(2);
		const row = stored(t);
		expect(row.refundedAmountMinor === 500 || !!row.nextReconcileAt).toBe(true);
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
		// Settled failed by its merchant reference beside the payment-wide terminal fact, provisional on a
		// provider that takes several refunds: 400 stays reserved until evidence proves the match.
		expect(x.t.commands()[0]).toMatchObject({ result: { state: "failed" }, unproven: true });
		expect(x.t.commands()[0]).toHaveProperty("failedTarget");
		op.requestKey = x.key;
		await x.admin("reconcile");
		expect(x.t.commands()[0]).not.toHaveProperty("unproven");
	});

	it("never binds a Tap refund to a dashboard refund under its reference while the dispatch runs", async () => {
		// Tap promises the request key on its refunds, so a keyless refund reusing the reference is not
		// the command's: no provisional match is made and the command's own reply answers it.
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
		const row = stored(t);
		expect([row.refundedAmountMinor, refundableMinor(row)]).toEqual([400, 650]);
		expect(readCommands(row.moneyCommands)[0]).toMatchObject({
			state: "completed",
			result: { refundId: actual },
		});
		expect(readCommands(row.moneyCommands)[0]).not.toHaveProperty("binding");
	});

	it("is superseded by a refund carrying the command's key, in the write that records it", async () => {
		const x = await provisional();
		// The fake takes several refunds: a reference-only match keeps the command's 3000 reserved beside
		// the dashboard refund until its key proves it.
		expect(x.t.commands()[0]).toMatchObject({
			state: "completed",
			binding: { reference: "same" },
			unproven: true,
		});
		expect(refundableMinor(stored(x.t))).toBe(4000);
		x.gateway
			.order(x.id)
			.operations.push(refundOp("actual", { reference: "same", requestKey: x.key }));
		expect((await x.admin("reconcile")).status).toBe(200);
		const [command] = x.t.commands();
		expect(command).toMatchObject({ state: "completed", result: { refundId: "actual" } });
		expect(command).not.toHaveProperty("binding");
		expect(command).not.toHaveProperty("unproven");
		const row = stored(x.t);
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
			ops.push(refundOp("actual", { reference: String(args.merchantRefundId) }));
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
		ops.push(refundOp("dashboard", { reference: "same" }));
		try {
			expect((await o.admin("reconcile")).status).toBe(200);
			expect(o.t.commands()[0]).toMatchObject({ result: { refundId: "dashboard" }, binding: {} });
			// The in-flight request stays reserved beside the dashboard refund.
			expect(refundableMinor(stored(o.t))).toBe(4000);
		} finally {
			finish.resolve();
		}
		const reply = await answer;
		expect([reply.status, reply.body.refundId]).toEqual([200, "actual"]);
		expect(o.t.commands()[0]).toMatchObject({ result: { refundId: "actual" } });
		expect(o.t.commands()[0]).not.toHaveProperty("binding");
		expect([stored(o.t).refundedAmountMinor, refundableMinor(stored(o.t))]).toEqual([6000, 4000]);
	});

	it("is counted apart by the sweeper while unproven", async () => {
		const x = await provisional();
		x.gateway.order(x.id).operations.push(refundOp("other", { reference: "same" }));
		expect((await x.admin("reconcile")).status).toBe(200);
		expect(x.t.commands()[0]).toMatchObject({ unproven: true });
		x.t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
		const swept = await x.t.sweep();
		expect(swept.unproven).toBe(1);
		expect(swept.commands).toEqual({ settled: 0, unresolved: 0 });
	});

	describe("a provider whose refunds carry the request key", () => {
		it("never matches the command by its merchant reference alone", async () => {
			const x = await provisional({ refundsCarryRequestKey: true });
			expect(x.t.commands()[0]).toMatchObject({ state: "pending" });
			expect(refundableMinor(stored(x.t))).toBe(4000);
			x.gateway
				.order(x.id)
				.operations.push(refundOp("actual", { reference: "same", requestKey: x.key }));
			expect((await x.admin("reconcile")).status).toBe(200);
			expect(x.t.commands()[0]).toMatchObject({
				state: "completed",
				result: { refundId: "actual" },
			});
			expect(refundableMinor(stored(x.t))).toBe(4000);
		});
	});
});

describe("a lookup by merchant reference proves no more than the reference", () => {
	/** A refund whose reply was lost, on a provider whose lookup cannot answer yet. */
	async function lostReply(capabilities?: Partial<ProviderCapabilities>) {
		const o = await paidOrder(capabilities ? { capabilities } : {});
		o.gateway.refundMode = "lost";
		o.gateway.refundLookup = "inconclusive";
		expect((await refund(o, "30.00", "ours")).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		o.gateway.refundMode = "succeeded";
		return o;
	}
	const other = refundOp("other", { state: "failed", amountMinor: 0, reference: "ours" });
	const hidden = refundOp("hidden", { reference: "ours" });
	/** The provider's order read does not show the refund yet; only the lookup finds it. */
	function hideRefunds(o: PaidOrder) {
		const order = o.gateway.order(o.id);
		order.operations = order.operations.filter((operation) => operation.kind !== "refunded");
		vi.spyOn(o.fake, "findRefund").mockResolvedValue({ status: "found", operation: { ...hidden } });
	}

	it("keeps an inferred attribution inferred when the identity lookup finds the open refund", async () => {
		const o = await lostReply();
		const [op] = o.gateway
			.order(o.id)
			.operations.filter((operation) => operation.kind === "refunded");
		if (!op) throw new Error("the lost refund landed");
		op.state = "pending";
		await updated(o);
		expect(o.t.commands()[0]).toMatchObject({ state: "completed", binding: { reference: "ours" } });
		// The lookup finds the refund by the command's identity, but the record carries only the
		// merchant reference: the attribution stays derived.
		o.gateway.refundLookup = "complete";
		await updated(o);
		const entry = Object.values(o.t.ledger().entries).find((e) => e.kind === "refunded");
		expect(entry).toMatchObject({ request: { key: expect.any(String), inferred: true } });
		o.gateway.order(o.id).operations.push(other);
		await updated(o);
		expect(o.t.commands()[0]).toMatchObject({ unproven: true });
		expect(refundableMinor(stored(o.t))).toBe(4000);
	});

	it("completes a recovered command from a reference-only lookup only as the ledger derives it", async () => {
		for (const ambiguous of [false, true]) {
			const o = await lostReply();
			hideRefunds(o);
			if (ambiguous) o.gateway.order(o.id).operations.push(other);
			await updated(o);
			const retried = await refund(o, "30.00", "ours");
			const [command] = o.t.commands();
			if (ambiguous) {
				expect([retried.status, command?.state]).toEqual([409, "pending"]);
				expect(o.t.orderRow().refundedAmountMinor).toBe(3000);
			} else {
				// Completed as the ledger derives it, but the fake takes several refunds: the reference
				// cannot prove the match, so the command stays reserved beside it.
				expect([retried.status, retried.body.refundId]).toEqual([200, "hidden"]);
				expect(command).toMatchObject({
					state: "completed",
					binding: { reference: "ours" },
					unproven: true,
				});
			}
			expect(refundableMinor(stored(o.t))).toBe(4000);
		}
	});

	// On a single-refund provider the payment's one refund under the reference is the request's outcome.
	it("clears an operator hold from a reference-only lookup with a binding it checks again", async () => {
		const o = await lostReply({ multipleRefunds: false });
		hideRefunds(o);
		o.t.ageCommands();
		const resolved = await o.admin("resolve-command", {
			commandId: o.t.commands()[0]?.id,
			outcome: "applied",
		});
		expect(resolved.status).toBe(200);
		const [held] = o.t.commands();
		expect(held).toMatchObject({ state: "completed", binding: { reference: "ours" } });
		expect(held).not.toHaveProperty("awaiting");
		o.gateway.order(o.id).operations.push(other);
		await updated(o);
		expect(o.t.commands()[0]).toMatchObject({ unproven: true });
		expect(refundableMinor(stored(o.t))).toBe(4000);
	});

	it("keeps an operator hold that names no refund when only a reference-only lookup answers it on a multi-refund provider", async () => {
		const o = await lostReply();
		hideRefunds(o);
		o.t.ageCommands();
		const commandId = o.t.commands()[0]?.id;
		expect((await o.admin("resolve-command", { commandId, outcome: "applied" })).status).toBe(200);
		// The reference may carry an unrelated refund: the hold stays, beside the booked refund.
		expect(o.t.commands()[0]).toMatchObject({
			state: "completed",
			awaiting: { amountMinor: 3000 },
		});
		expect(refundableMinor(stored(o.t))).toBe(4000);
		// Naming the refund the operator verified releases it.
		const named = await o.admin("resolve-command", {
			commandId,
			outcome: "applied",
			refundId: "hidden",
		});
		expect(named.status).toBe(200);
		expect(o.t.commands()[0]).not.toHaveProperty("awaiting");
		expect(refundableMinor(stored(o.t))).toBe(7000);
	});
});

describe("one owner per native ID", () => {
	it("refuses an operator ID a failed refund of another command owns, then binds the new refund's ID", async () => {
		const o = await paidOrder();
		o.gateway.refundIds = "moyasar";
		// An earlier refund under the payment's refund ID fails.
		o.gateway.refundMode = "pending";
		const nativeId = String((await refund(o, "10.00", "earlier")).body.refundId);
		o.gateway.settleRefund(o.id, nativeId, "failed");
		await updated(o);
		expect(o.t.orderRow().pendingRefundAmountMinor).toBe(0);
		// The next refund's response is lost. The failed refund's ID belongs to the earlier command.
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
		// The operator names the ID the provider gave the new refund; the hold waits for its record.
		const newId = `${nativeId}:2`;
		const resolved = await name(newId);
		expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
		expect(resolved.body.order).toMatchObject({
			refundedAmountMinor: 0,
			commands: [expect.objectContaining({ id: commandId, state: "awaiting_reconciliation" })],
		});
		o.gateway.order(o.id).operations.push(refundOp(newId));
		await updated(o);
		expect(o.t.orderRow()).toMatchObject({ refundedAmountMinor: 3000 });
		expect(command()).not.toHaveProperty("awaiting");
		expect(command()).toMatchObject({ result: { refundId: newId } });
		expect(refundableMinor(stored(o.t))).toBe(7000);
	});

	it("a pending refund freezes on a failure report carrying another amount, in any order", () => {
		const opened: OrderFact = factRefund("pending", 3000);
		const open = write(paid(), opened);
		expect(open.pendingRefundAmountMinor).toBe(3000);
		const stale = factRefund("failed", 1000);
		const larger = factRefund("failed", 5000);
		const disputed = (row: OrderRecord) => {
			const entry = readLedger(row.appliedOperations).entries["fake:refunded:native"];
			return entry?.kind === "refunded" && entry.money?.disputed === true;
		};
		// A failure that accounts for neither the whole claim nor the whole-failure sentinel (0)
		// contradicts the refund, so it is frozen as a dispute: only an operator's decision releases it.
		const frozen = write(open, stale, larger);
		expect(frozen).toMatchObject({ pendingRefundAmountMinor: 3000, refundedAmountMinor: 0 });
		expect(refundEntries(frozen)[0]).toMatchObject({ state: "pending", amountMinor: 3000 });
		expect(refundableMinor(frozen)).toBe(7000);
		expect(disputed(frozen)).toBe(true);
		const failure = factRefund("failed", 0);
		expect(write(open, failure).pendingRefundAmountMinor).toBe(0);
		expect(write(frozen, failure).pendingRefundAmountMinor).toBe(3000);
		// The same facts reported before the open refund, in one write, freeze it the same way.
		const reversed = write(paid(), failure, larger, stale, opened);
		expect(reversed.pendingRefundAmountMinor).toBe(3000);
		expect(refundableMinor(reversed)).toBe(7000);
		expect(disputed(reversed)).toBe(true);
	});

	it("lets one command own a native ID; a second claim on it answers 409", async () => {
		const o = await paidOrder();
		o.gateway.refundMode = "dropped";
		o.gateway.refundLookup = "inconclusive";
		const row = o.t.orderRow();
		row.appliedOperations = writeLedger({
			entries: {
				...ledgerOf(row),
				"fake:refunded:native": { kind: "refunded", id: "native", failed: [{ amountMinor: 1000 }] },
			},
		});
		async function confirm(reference: string) {
			const req = await refund(o, "30.00", reference);
			expect(req.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
			o.t.ageCommands();
			return o.admin("resolve-command", {
				commandId: req.body.commandId,
				outcome: "applied",
				refundId: "native",
			});
		}
		expect((await confirm("first")).status).toBe(200);
		const other = await confirm("second");
		expect([other.status, other.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
		o.gateway.order(o.id).operations.push(refundOp("native"));
		await updated(o);
		// The planted failure of 1000 does not account for a refund that settled 3000, so the success
		// freezes the refund as a dispute; the refused command still reserves its 3000.
		expect(o.t.orderRow()).toMatchObject({
			refundedAmountMinor: 0,
			pendingRefundAmountMinor: 3000,
		});
		expect(refundableMinor(stored(o.t))).toBe(4000);
		const open = (
			(await o.admin()).body.openRefunds as Array<{ refundId: string; generation?: string }>
		).find((entry) => entry.refundId === "native");
		const decided = await o.admin("resolve-refund", {
			refundId: "native",
			settledAmount: sar("30.00"),
			generation: open?.generation,
		});
		expect(decided.status).toBe(200);
		expect(o.t.orderRow().refundedAmountMinor).toBe(3000);
		expect(refundableMinor(stored(o.t))).toBe(4000);
	});

	it("identity lookup refuses a 1000-unit failure for a pending 3000-unit dispatch", async () => {
		const o = await lostRefundCommand({ refundMinor: 3000, merchantRefundId: "ref", age: false });
		vi.spyOn(o.fake, "findRefund").mockImplementation(async (_id, args) => ({
			status: "found",
			operation: refundOp("native", {
				state: "failed",
				amountMinor: 1000,
				requestKey: args.idempotencyKey,
			}),
		}));
		expect((await refund(o, "30.00", "ref")).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(refundableMinor(stored(o.t))).toBe(7000);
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
		expect([second.status, refundableMinor(stored(o.t))]).toEqual([409, 4000]);
		expect(second.body).toMatchObject({ code: "MONEY_COMMAND_CONFLICT" });
	});

	it("leaves a recovered refund another command owns unresolved, with its reservation", async () => {
		const o = await paidOrder();
		const firstId = String((await refund(o, "30.00", "first")).body.refundId);
		o.gateway.refundMode = "dropped";
		const lost = await refund(o, "30.00", "second");
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		vi.spyOn(o.fake, "findRefund").mockImplementation(async (_order, request) => ({
			status: "found",
			operation: refundOp(firstId, { requestKey: request.idempotencyKey }),
		}));
		const retry = await refund(o, "30.00", "second");
		expect(retry.status).toBe(409);
		expect(String(retry.body.message)).toContain("another command");
		expect(refundableMinor(stored(o.t))).toBe(4000);
		expect(o.t.commands()).toContainEqual(
			expect.objectContaining({ id: lost.body.commandId, state: "pending" }),
		);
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
				refundOp(refundId, {
					state: "failed",
					amountMinor: 0,
					reference: "second",
					requestKey: String(args.idempotencyKey),
				}),
			],
		}));
		expect((await refund(o, "30.00", "second")).body.code).toBe("MONEY_COMMAND_CONFLICT");
		const row = stored(o.t);
		expect([row.pendingRefundAmountMinor, refundableMinor(row)]).toEqual([3000, 4000]);
	});

	it("retains conflicting command attributions as disputed", () => {
		const a: OrderFact = {
			...factRefund("succeeded", 3000),
			request: { key: "a", reference: "left" },
		} as OrderFact;
		const z = { ...a, request: { key: "z", reference: "right" } } as OrderFact;
		for (const facts of [
			[a, z],
			[z, a],
		]) {
			const after = write(paid(), ...facts);
			const entry = readLedger(after.appliedOperations).entries["fake:refunded:native"];
			expect(entry?.kind === "refunded" && entry.request?.key).toBeUndefined();
			expect(after.refundedAmountMinor).toBe(3000);
		}
	});

	it("never uses a disputed attribution as release proof for a command", () => {
		const failure = { ...factRefund("failed", 0), request: { key: "a" } } as OrderFact;
		const other = { ...failure, request: { key: "z" } } as OrderFact;
		// Attributed to command "a" alone, the failure releases it.
		expect(refundableMinor(write(paid(claim("a")), failure))).toBe(10000);
		// Reported for two commands, it is disputed: neither command is released.
		for (const facts of [
			[failure, other],
			[other, failure],
		]) {
			const after = write(paid(claim("a")), ...facts);
			expect(readCommands(after.moneyCommands)[0]).toMatchObject({ state: "pending" });
			expect(refundableMinor(after)).toBe(7000);
		}
	});

	it("keeps a disputed operation from answering a pending command on a live report", () => {
		const op = factRefund("pending", 3000, "r1", { requestKey: "k", reference: "r" });
		const facts = ["k", "other"].map((key) => ({ ...op, request: { key } }) as OrderFact);
		const row = write(paid(claim("k", 3000, undefined, "r")), ...facts);
		expect(readLedger(row.appliedOperations).entries["fake:refunded:r1"]).toMatchObject({
			request: null,
		});
		expect(readCommands(row.moneyCommands)[0]).toMatchObject({ state: "pending" });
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

	it("keeps the Tap command unresolved when the attached order contains two credible claimants", async () => {
		const { t, result } = await lostTapRefund((api, reference) => {
			api.refundOnProvider(1, reference);
			const sibling = api.refundOnProvider(1, { idempotent: "other-request" });
			api.patch((c) => {
				const entry = (c.refunds as { refund: Array<Record<string, unknown>> }).refund.find(
					(r) => r.id === sibling.id,
				);
				if (entry) entry.reference = reference;
			});
		});
		expect(t.orderRow().refundedAmountMinor).toBe(200);
		expect(result.body).not.toMatchObject({ state: "succeeded" });
		expect(t.commands()).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					state: "completed",
					result: expect.objectContaining({ state: "succeeded" }),
				}),
			]),
		);
	});

	it("does not complete an admin refund while a second listed candidate's currency cannot be verified", async () => {
		const { api, result } = await lostTapRefund((tap, reference) => {
			tap.refundOnProvider(1, reference);
			const sibling = tap.refundOnProvider(1, reference);
			listAs(tap, (rows) => rows.map((r) => (r.id === sibling.id ? { ...r, currency: "KWD" } : r)));
			const get = tap.provider.client.retrieveRefund.bind(tap.provider.client);
			vi.spyOn(tap.provider.client, "retrieveRefund").mockImplementation(async (refundId) => {
				if (refundId === sibling.id) throw new Error("detail temporarily unavailable");
				return get(refundId);
			});
		});
		expect(api.provider.client.retrieveRefund).toHaveBeenCalled();
		expect(result.body).not.toMatchObject({ state: "succeeded" });
	});

	it("keeps the admin command unresolved when the filtered list gives its key to another charge too", async () => {
		const { result } = await lostTapRefund((api, reference) => {
			// A separate refund landed. The requested refund did not.
			api.refundOnProvider(1, { idempotent: "independent-command" });
			listAs(api, (rows) => {
				const own = withReference(reference)(rows);
				const first = own[0];
				return first ? [...own, { ...first, id: "re_foreign", charge_id: "chg_elsewhere" }] : own;
			});
		});
		expect(result.body).not.toMatchObject({ state: "succeeded" });
	});

	it("keeps the admin command unresolved when its selected detail contradicts both the currency and the key", async () => {
		const { result } = await lostTapRefund((api, reference) => {
			api.refundOnProvider(1, { idempotent: "independent-command" });
			listAs(api, withReference(reference));
			detailAs(api, (row) => ({ ...row, currency: "KWD", amount: 0.1 }));
		});
		expect(result.body).not.toMatchObject({ state: "succeeded" });
	});

	for (const matching of [false, true]) {
		it(`Tap refresh with list key and matching owner detail = ${matching}`, async () => {
			const { api, t, id, reference, states } = await pendingTapCommand("1.00");
			api.refundOnProvider(1, matching ? { ...reference } : { idempotent: "dashboard" });
			listAs(api, withReference(reference));
			const lookup = await api.provider.findRefund(
				id,
				{ idempotencyKey: String(reference.idempotent), currency: "SAR", amountMinor: 100 },
				ctx,
			);
			expect(lookup.status).toBe(matching ? "found" : "inconclusive");
			expect((await refresh(t, id)).status).toBe(200);
			expect(t.orderRow().refundedAmountMinor).toBe(100);
			expect(states()).toEqual([matching ? "completed" : "pending"]);
		});
	}

	it.each([
		"routing",
		"named detail",
	] as const)("keeps a contested command open when only the %s read supplies attribution", async (source) => {
		const { api, t, id, reference, states } = await pendingTapCommand("2.00");
		api.refundOnProvider(2, { idempotent: "independent" });
		listAs(api, (rows) => {
			const first = rows[0];
			if (!first) throw new Error("fixture missing refund");
			const local = { ...first, reference: reference as TapRefund["reference"] };
			return [local, { ...local, id: "re_foreign", charge_id: "chg_foreign" }];
		});
		detailAs(api, (row) => ({ ...row, reference: reference as TapRefund["reference"] }));
		// Isolate which read supplies the disputed attribution.
		if (source === "routing") {
			const fetch = api.provider.fetchRefund.bind(api.provider);
			vi.spyOn(api.provider, "fetchRefund").mockImplementation(async (...args) => {
				const { requestKey: _key, reference: _reference, ...operation } = await fetch(...args);
				return operation;
			});
		} else {
			if (!api.provider.resolveWebhookTarget) throw new Error("missing webhook resolver");
			const route = api.provider.resolveWebhookTarget.bind(api.provider);
			vi.spyOn(api.provider, "resolveWebhookTarget").mockImplementation(async (...args) => {
				const target = await route(...args);
				return target && { providerOrderId: target.providerOrderId };
			});
		}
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

	it("keeps a lost keyed refund unresolved while the only visible match is an independent refund", async () => {
		const lagging = chargeFixture("charge-captured-sar");
		const keyed = refundFixture("refund-get-sar");
		const dashboard = { ...keyed, id: "re_dashboard", reference: { merchant: "return-42" } };
		keyed.reference = { merchant: "return-42", idempotent: "request-42" };
		lagging.refunds = { refund: [dashboard] };
		const { provider } = tapAdapter(
			[
				{ method: "POST", path: "/v2/refunds", error: new Error("response lost") },
				{ method: "GET", path: `/v2/charges/${lagging.id}`, body: lagging },
				{
					method: "POST",
					path: "/v2/refunds/list",
					body: { refunds: [dashboard], has_more: false },
				},
				{ method: "GET", path: `/v2/refunds/${dashboard.id}`, body: dashboard },
				{ method: "GET", path: `/v2/refunds/${keyed.id}`, body: keyed },
			],
			{},
			{ now: fixtureClock },
		);
		const result = await provider
			.refund(
				lagging.id,
				{ totalAmount: sar("2.00"), merchantRefundId: "return-42", idempotencyKey: "request-42" },
				ctx,
			)
			.catch(() => undefined);
		// The individual endpoint already knows the newly accepted refund. Both collections still lag.
		expect((await provider.fetchRefund(lagging.id, keyed.id, ctx)).requestKey).toBe("request-42");
		expect(result?.refundId).not.toBe(dashboard.id);
	});

	/** A small seeded generator (mulberry32), so every failing scenario can be replayed by its seed. */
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
		/** `clean` with probability `p`, otherwise one of `others`. */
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
		/** The key a `"swap-key"` list row states instead of the refund's own. */
		listKey: string | undefined;
		entry: EntryVariant;
		/** The key a `"keyed"` entry states. */
		entryKey: string;
		detail: DetailVariant;
		/** The key an `"other-key"` detail states. */
		detailKey: string;
		/** The status each source shows, so copies of one refund can disagree on the final state. */
		states: { list: TapStatus; entry: TapStatus; detail: TapStatus };
	}

	/** The state the oracle reads each status as (its own table, not the adapter's). */
	const ORACLE_STATE: Record<TapStatus, "succeeded" | "failed" | "pending"> = {
		REFUNDED: "succeeded",
		FAILED: "failed",
		PENDING: "pending",
	};

	interface Scenario {
		seed: number;
		refunds: RefundSpec[];
		/** A row of another charge, under another refund ID, stating a key. */
		foreign?: { id: string; key: string };
		/** The charge as its first read in a pass shows it, when that differs from every later read. */
		firstCharge?: {
			status: "INITIATED" | "CAPTURED";
			claimant: { id: string; key: string };
			claimantStatus: TapStatus;
			/** The first read's amount for the claimant, when it differs from every other source's. */
			claimantAmount?: number;
		};
		/** Refunds whose first detail read fails and whose later reads succeed. */
		flaky: string[];
		/** A refund only the charge shows, doubtful on its own read, in opposite states across charge reads. */
		entryOnly?: string;
		/** Unlisted entries ahead of the claimant on the first charge read, spending the read budget. */
		crowd?: number;
		/** A refund the first (uncaptured) charge read shows succeeded at a larger amount than any other source. */
		largerFirst?: string;
	}

	const KEYS = [KEY, "other-a", "other-b", undefined] as const;
	/** The Tap provider's refund read budget per pass. */
	const MAX_REFUND_READS = 25;
	// Seeds from ENTRY_ONLY_FROM and LARGER_FIRST_FROM are reshaped into two rare families; earlier
	// seeds keep the scenarios they always drew.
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
		// In about two scenarios of five every source's status is drawn on its own.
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

	/**
	 * The first (uncaptured) charge read shows one refund succeeded at SAR 3.00, while every other copy
	 * shows its own amount, mostly in opposite final states; a listed sibling makes the lookup read the
	 * charge again. A booking must be reserved at the largest success any copy claimed.
	 */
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

	/**
	 * One refund only the charge shows has an own read that cannot vouch for it (it fails, answers for
	 * another charge or currency, or the read budget denies it). The first charge read is uncaptured and
	 * shows that refund in one final state; a listed sibling makes the lookup read the charge again,
	 * and that read shows the opposite state.
	 */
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

	/** One copy the oracle sees: which refund, the key it states, and whether it is clean. */
	interface SeenCopy {
		id: string;
		key: string | undefined;
		clean: boolean;
		minor?: number;
		detail?: "ok" | "failed";
		/** The state a credible copy (in SAR, naming this charge) shows. */
		state?: "succeeded" | "failed" | "pending";
	}

	/** Whether the credible copies of `id` a call was served show opposite final states. */
	function oppositeFinal(copies: readonly SeenCopy[], id: string): boolean {
		const states = new Set(copies.filter((copy) => copy.id === id).map((copy) => copy.state));
		return states.has("succeeded") && states.has("failed");
	}

	/** The largest success the credible copies of `id` a call was served claimed, or 0. */
	function largestServed(copies: readonly SeenCopy[], id: string): number {
		return Math.max(
			0,
			...copies
				.filter((copy) => copy.id === id && copy.state === "succeeded")
				.map((copy) => copy.minor ?? 0),
		);
	}

	/** What a call read: each detail attempt's outcome by refund, and which charge copies it was served. */
	interface Reads {
		details: ReadonlyMap<string, ReadonlyArray<"ok" | "failed">>;
		charges: ReadonlyArray<"first" | "later">;
	}

	/** Every copy a call could have seen: the list, every charge read it was served, its detail reads. */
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

	/**
	 * The refund that may carry `key` on a booking, by the oracle's own reading of the copies a call saw:
	 * exactly one refund states it, every copy of that refund is clean and states no other key, a detail
	 * it read states the key, and its copies agree on the amount.
	 */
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

	/**
	 * The refund a confirmed key may sit on: `mayCarry`, its own detail read succeeded and states the key,
	 * and no required detail read failed (the call could not vouch for every refund it saw).
	 */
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

	/** The money invariants on one order, and the key invariant against the oracle for every key. */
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
			// Opposite final states among the credible copies served are booked pending and disputed, at no
			// less than the largest success any of them claimed.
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
		// A key travels on a booking only where the oracle allows it; the request's key only under
		// positive identity, on the refund that has it.
		for (const op of refunds) {
			if (op.requestKey === undefined) continue;
			if (requestOwner !== null && op.requestKey === KEY) {
				// A disputed booking that positive identity names keeps the key observed while the answer stays
				// inconclusive; otherwise the key sits only on the refund the answer completed.
				if (requestOwner === undefined && op.disputed === true)
					expect(
						{ owner: positive(copies), attribution: op.requestKeyAttribution },
						`${label}: request key kept on disputed ${op.id}`,
					).toEqual({ owner: op.id, attribution: "observed" });
				else expect(op.id, `${label}: request key on ${op.id}`).toBe(requestOwner);
			} else expect(mayCarry(copies, op.requestKey), `${label}: key on ${op.id}`).toBe(op.id);
			// A key the adapter does not mark observed is confirmed, only positive identity confirms it, and
			// a disputed booking never carries a confirmed key.
			if (op.requestKeyAttribution !== "observed") {
				expect(
					confirmable(copies, op.requestKey),
					`${label}: confirmed key ${op.requestKey} on ${op.id}`,
				).toBe(op.id);
				expect(op.disputed, `${label}: confirmed key on disputed ${op.id}`).not.toBe(true);
			}
		}
	}

	// The engine side of the same rule (a pending command completes only from a confirmed key) is the
	// model in models/refund-commands.test.ts.
	it("completes a Tap command only under positive identity, and books each refund once in the charge's currency, on every path", async () => {
		let found = 0;
		let carried = 0;
		let observed = 0;
		let standalone = 0;
		let reread = 0;
		let opposedSeen = 0;
		let entryOnlyBooked = 0;
		let largerFirstRaised = 0;
		for (let seed = 1; seed < LARGER_FIRST_FROM + 120; seed++) {
			const s = scenario(seed);
			const label = `seed ${seed}`;
			// Ordinary refresh: keys follow the decision; no command is answered.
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
					// Only a typed discrepancy may stop a read; its evidence obeys the same key rule.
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
			// Lookup: `found` only under positive identity; its order never carries the key otherwise.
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
					// A refund whose served copies show opposite final states is never an outcome.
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
			// A lost create's recovery, and the order its error carries.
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
			// A refund read on its own, or while routing a webhook, sees none of the charge's other copies,
			// so any key it carries is observed.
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
		expect(found).toBeGreaterThan(10);
		expect(carried).toBeGreaterThan(10);
		expect(observed).toBeGreaterThan(10);
		expect(standalone).toBeGreaterThan(10);
		expect(reread).toBeGreaterThan(10);
		expect(opposedSeen).toBeGreaterThan(10);
		expect(entryOnlyBooked).toBeGreaterThan(100);
		expect(largerFirstRaised).toBeGreaterThan(20);
	}, 120_000);
});
