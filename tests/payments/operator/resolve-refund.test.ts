import { describe, expect, it, vi } from "vitest";
import { PaymentProviderError, refundNotFound } from "../../../src/payments/core/errors";
import { incompleteFields } from "../../../src/payments/core/incomplete";
import type {
	PaymentMoneyOperation,
	PaymentOrderOpenRefund,
	PaymentOrderState,
	PaymentRefundState,
} from "../../../src/payments/core/types";
import {
	type RefundEntry,
	readLedger,
	refundView,
	writeLedger,
} from "../../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../../src/payments/plugins/order";
import {
	judgePassReads,
	type ReconcileOptions,
	reconcileOrder,
} from "../../../src/payments/plugins/reconcile";
import { needsReconcile } from "../../../src/payments/plugins/schedule";
import {
	deferred,
	disputeCapture,
	type PaidOrder,
	type PaidOrderOptions,
	paidOrder,
	sar,
} from "../_harness";
import { tapOrder } from "../_tap-api";

function refund(
	id: string,
	amountMinor: number,
	state: PaymentRefundState = "succeeded",
): PaymentMoneyOperation {
	return { kind: "refunded", id, currency: "SAR", amountMinor, state };
}
const receipt = (amountMinor: number, state?: PaymentRefundState) =>
	refund("receipt", amountMinor, state);

async function openRefund(order: PaidOrder, refundId = "receipt") {
	const refunds = (await order.admin()).body.openRefunds as PaymentOrderOpenRefund[] | undefined;
	return refunds?.find((entry) => entry.refundId === refundId);
}

/** A rejected read whose list showed refund `id` pending at `amountMinor`. */
async function raiseClaim(order: PaidOrder, amountMinor: number, id = "r") {
	vi.spyOn(order.fake, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "rejected sibling", {
			discrepancy: true,
			evidence: [{ operation: refund(id, amountMinor, "pending"), source: "list" }],
		}),
	);
	await order.admin("reconcile");
}

/** A paid order whose provider operations the test edits in place. */
async function settled(options: PaidOrderOptions = {}) {
	const order = await paidOrder(options);
	return {
		...order,
		ops: order.gateway.order(order.id).operations,
		row: () => order.t.orderRow() as unknown as OrderRecord,
		entry: (refundId: string) =>
			Object.values(order.t.ledger().entries).find((entry) => entry.id === refundId),
		resolve: (refundId: string, amount: string) =>
			order.admin("resolve-refund", { refundId, settledAmount: sar(amount) }),
	};
}

/** A paid order whose order read (`statement`, `fetch`) and refund read (`detail`) the test answers. */
async function disputed(detailFailure?: Error) {
	const order = await paidOrder();
	const { t, fake: provider, id } = order;
	const ctx = await t.context();
	const row = () => structuredClone(t.orderRow()) as unknown as OrderRecord;
	const base = t.gateway.snapshot(id);
	const statement = (...operations: PaymentMoneyOperation[]): PaymentOrderState => ({
		...base,
		operations: [...(base.operations ?? []), ...operations],
		refundedAmountMinor: operations
			.filter((operation) => operation.state === "succeeded")
			.reduce((sum, operation) => sum + operation.amountMinor, 0),
		...(operations.some((operation) => operation.disputed)
			? { incomplete: "opposite finals", incompleteKind: "gap" as const }
			: {}),
	});
	const fetch = vi.spyOn(provider, "fetchOrder");
	const detail = vi.spyOn(provider, "fetchRefund");
	if (detailFailure) detail.mockRejectedValue(detailFailure);
	const pass = (options?: ReconcileOptions, local = row()) =>
		reconcileOrder(ctx, { callbacks: undefined }, provider, local, id, options);
	const show = async (...operations: PaymentMoneyOperation[]) => {
		fetch.mockResolvedValue(statement(...operations));
		await pass();
	};
	const generation = () => {
		const entry = Object.values(t.ledger().entries).find((e) => e.kind === "refunded");
		if (entry?.kind !== "refunded" || !entry.money) throw new Error("expected a money state");
		return entry.money.generation;
	};
	return {
		...order,
		row,
		ledger: () => t.ledger(),
		statement,
		fetch,
		detail,
		pass,
		show,
		generation,
		async reconcile(...operations: PaymentMoneyOperation[]) {
			fetch.mockResolvedValue(statement(...operations));
			expect((await order.admin("reconcile")).status).toBe(200);
		},
		async dispute(amount = 125) {
			await show({ ...receipt(amount, "pending"), disputed: true });
			const entry = Object.values(t.ledger().entries).find((e) => e.kind === "refunded");
			if (entry?.kind !== "refunded" || !entry.money?.disputed)
				throw new Error("expected a dispute");
			return entry.money.generation;
		},
		/** Starts a pass whose order read waits; the returned function lets it finish. */
		async delayPass(answer: PaymentOrderState) {
			const reading = deferred();
			const release = deferred();
			fetch.mockImplementationOnce(async () => {
				reading.resolve();
				await release.promise;
				return answer;
			});
			const done = pass();
			await reading.promise;
			return async () => {
				release.resolve();
				await done;
			};
		},
		open: (refundId?: string) => openRefund(order, refundId),
		balances: () => [row().refundedAmountMinor, row().pendingRefundAmountMinor ?? 0],
		decide: (amount: string, scope: Record<string, unknown> = {}) =>
			order.admin("resolve-refund", {
				refundId: "receipt",
				settledAmount: sar(amount),
				...scope,
			}),
	};
}

/** A 100.00 order captured at 5.00, read through `statement`. */
async function halfCaptured() {
	const order = await paidOrder({ paidMinor: 500 });
	const base = order.gateway.snapshot(order.id);
	const statement = (gross: number, claim?: PaymentMoneyOperation): PaymentOrderState => ({
		...base,
		capturedAmountMinor: gross,
		refundedAmountMinor: claim?.state === "succeeded" ? claim.amountMinor : 0,
		operations: [
			{ kind: "captured", id: order.capture, currency: "SAR", amountMinor: gross },
			...(claim ? [claim] : []),
		],
	});
	const fetch = vi.spyOn(order.fake, "fetchOrder").mockResolvedValue(statement(500));
	const detail = vi.spyOn(order.fake, "fetchRefund");
	return {
		...order,
		statement,
		fetch,
		detail,
		row: () => order.t.orderRow(),
		read: () => order.admin("reconcile"),
		verify: () => order.admin("verify-refunds", { refundIds: ["receipt"] }),
		decideRefund: (amountMinor: number, generation?: string) =>
			order.admin("resolve-refund", {
				refundId: "receipt",
				settledAmount: sar(amountMinor),
				generation,
			}),
		refundState: () => {
			const entry = order.t.ledger().entries["fake:refunded:receipt"];
			return entry?.kind === "refunded" ? entry.money : undefined;
		},
	};
}

it("resolves a standing discrepancy after the remote settles for less than the open amount, on the operator's word", async () => {
	const { t, ops, row, admin, resolve } = await settled();
	const partial = refund("part", 3000, "pending");
	ops.push(partial);
	expect((await admin("reconcile")).status).toBe(200);
	ops.splice(ops.indexOf(partial), 1, refund("part", 1000), refund("separate", 8000));
	for (let i = 0; i < 2; i++) expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	expect(t.ledger().discrepancy).toBeDefined();
	expect([row().pendingRefundAmountMinor, t.commands().length, needsReconcile(row())]).toEqual([
		3000,
		0,
		true,
	]);
	// Time never releases the rest; the refund is addressable on the admin order instead.
	const view = await admin();
	expect(view.body.openRefunds).toEqual([
		{
			refundId: "part",
			state: "pending",
			requestedMinor: 3000,
			settledMinor: 0,
			reservedMinor: 3000,
		},
	]);
	expect(view.body.discrepancy).toMatchObject({ reason: expect.any(String) });
	expect((await resolve("part", "0.00")).body.code).toBe("INVALID_AMOUNT");
	expect((await resolve("part", "30.00")).body.code).toBe("INVALID_AMOUNT");
	expect((await resolve("nope", "10.00")).status).toBe(404);
	const resolved = await resolve("part", "10.00");
	expect(resolved.status).toBe(200);
	expect(resolved.body).toMatchObject({
		refund: "updated",
		settledAmountMinor: 1000,
		releasedAmountMinor: 2000,
		order: { refundedAmountMinor: 9000, pendingRefundAmountMinor: 0, discrepancy: null },
	});
	expect(t.ledger().discrepancy).toBeUndefined();
	expect([refundableMinor(row()), needsReconcile(row())]).toEqual([1000, false]);
	expect((await resolve("part", "10.00")).body).toMatchObject({ refund: "unchanged" });
	// The refund is closed (1,000 settled, the rest released): another amount has nothing to decide.
	expect((await resolve("part", "20.00")).body.code).toBe("NOTHING_TO_RESOLVE");
});

it("keeps the rest reserved when the provider settles another amount than the operator stated", async () => {
	const { ops, row, admin, resolve } = await settled();
	const op = refund("part", 3000, "pending");
	ops.push(op);
	expect((await admin("reconcile")).status).toBe(200);
	expect((await resolve("part", "10.00")).status).toBe(200);
	Object.assign(op, { state: "succeeded", amountMinor: 1500 });
	expect((await admin("reconcile")).status).toBe(200);
	expect([
		row().refundedAmountMinor,
		row().pendingRefundAmountMinor,
		needsReconcile(row()),
	]).toEqual([1500, 1500, true]);
	// The provider reporting more than was settled only books more.
	op.amountMinor = 3000;
	expect((await admin("reconcile")).status).toBe(200);
	expect(row()).toMatchObject({ refundedAmountMinor: 3000, pendingRefundAmountMinor: 0 });
});

it("allows a corrected final settlement when new provider money invalidates the old one", async () => {
	const { ops, row, admin, resolve } = await settled();
	ops.push(refund("p", 3000, "pending"));
	await admin("reconcile");
	ops[ops.length - 1] = refund("p", 1000);
	await admin("reconcile");
	await resolve("p", "10.00");
	expect(row().pendingRefundAmountMinor ?? 0).toBe(0);
	ops[ops.length - 1] = refund("p", 1500);
	await admin("reconcile");
	expect(row().pendingRefundAmountMinor).toBe(1500);
	const correction = await resolve("p", "15.00");
	expect([correction.status, row().pendingRefundAmountMinor]).toEqual([200, 0]);
});

it("shows the actual reserve beside a partial-settlement decision on a pending Tap refund", async () => {
	const { api, t, admin } = await tapOrder({ ref: "tap-pending", reconcile: false });
	const pending = api.refundOnProvider(3);
	pending.status = "PENDING";
	expect((await admin("reconcile")).status).toBe(200);
	expect(t.orderRow().pendingRefundAmountMinor).toBe(300);
	const decision = await admin("resolve-refund", {
		refundId: String(pending.id),
		settledAmount: sar("1.00"),
	});
	expect([
		decision.status,
		t.orderRow().pendingRefundAmountMinor,
		decision.body.releasedAmountMinor,
	]).toEqual([200, 300, 0]);
});

it("validates a final settlement's amount before the refund's state (400, not 409)", async () => {
	const { ops, admin, resolve } = await settled();
	ops.push(refund("done", 3000));
	await admin("reconcile");
	const zero = await resolve("done", "0.00");
	expect([zero.status, zero.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	const whole = await resolve("done", "30.00");
	expect([whole.status, whole.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	// A valid amount on a refund that reserves nothing conflicts with its state: nothing to decide.
	const valid = await resolve("done", "10.00");
	expect([valid.status, valid.body.code]).toEqual([409, "NOTHING_TO_RESOLVE"]);
});

it("records both decisions when a final settlement is corrected, and refuses an uninvalidated change", async () => {
	const { ops, row, admin, resolve, entry } = await settled();
	ops.push(refund("p", 3000, "pending"));
	await admin("reconcile");
	const first = await resolve("p", "10.00");
	expect(first.body).toMatchObject({
		refund: "updated",
		releasedAmountMinor: 0,
		pendingReleaseAmountMinor: 2000,
	});
	expect(row().pendingRefundAmountMinor).toBe(3000);
	// No newer money: changing the decision contradicts the operator's earlier word.
	expect((await resolve("p", "12.00")).body.code).toBe("MONEY_COMMAND_CONFLICT");
	ops[ops.length - 1] = refund("p", 1500);
	await admin("reconcile");
	const corrected = await resolve("p", "15.00");
	expect(corrected.body).toMatchObject({
		refund: "corrected",
		previousSettledAmountMinor: 1000,
		releasedAmountMinor: 1500,
		pendingReleaseAmountMinor: 0,
	});
	expect(entry("p")).toMatchObject({
		money: { decision: { settledMinor: 1500, superseded: [1000] } },
	});
	expect((await resolve("p", "15.00")).body.refund).toBe("unchanged");
});

it("a superseded resolution never reports more pending release than the refund still reserves", async () => {
	const { ops, row, admin, resolve } = await settled();
	ops.push(refund("p", 3000, "pending"));
	await admin("reconcile");
	expect((await resolve("p", "10.00")).body).toMatchObject({
		refund: "updated",
		pendingReleaseAmountMinor: 2000,
	});
	ops[ops.length - 1] = refund("p", 1500);
	await admin("reconcile");
	const repeat = await resolve("p", "10.00");
	expect(row().pendingRefundAmountMinor).toBe(1500);
	expect([repeat.status, repeat.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
	// The decision's own follow-up read already shows more money than it states: nothing to release.
	ops.push(refund("q", 3000, "pending"));
	await admin("reconcile");
	ops[ops.length - 1] = refund("q", 1500);
	expect((await resolve("q", "10.00")).body).toMatchObject({
		refund: "updated",
		releasedAmountMinor: 0,
		pendingReleaseAmountMinor: 0,
	});
});

it("keeps the unsettled rest of a required refund reserved when it settles partly after the block", async () => {
	const { t, id, ops, row, admin, resolve } = await settled();
	ops.push(refund("big", 6000), refund("y", 2000, "pending"), refund("x", 3000, "pending"));
	await t.webhook({ type: "refund", orderId: id, refundId: "x" });
	const pending = { state: "pending", amountMinor: 3000 };
	expect(t.ledger().discrepancy?.refundEvidence?.x).toEqual({ detail: pending, list: pending });
	ops.splice(-2, 2, refund("y", 0, "failed"), refund("x", 1000));
	await admin("reconcile");
	// x asked for 3,000 and settled 1,000: the rest stays reserved as for any partial settlement.
	expect(t.ledger().discrepancy).toBeUndefined();
	expect({
		refunded: row().refundedAmountMinor,
		pending: row().pendingRefundAmountMinor,
		available: refundableMinor(row()),
	}).toEqual({ refunded: 7000, pending: 2000, available: 1000 });
	const final = await resolve("x", "10.00");
	expect([final.status, final.body.releasedAmountMinor, refundableMinor(row())]).toEqual([
		200, 2000, 3000,
	]);
});

it("corrects a final amount entered too high only to the recorded success, keeping the audit trail", async () => {
	const { ops, row, admin, resolve, entry } = await settled();
	ops.push(refund("partial", 3000, "pending"));
	await admin("reconcile");
	expect((await resolve("partial", "15.00")).body.refund).toBe("updated");
	ops[ops.length - 1] = refund("partial", 1000);
	await admin("reconcile");
	// Repeating the too-high decision is still a decision a later success could match.
	expect((await resolve("partial", "15.00")).body.refund).toBe("unchanged");
	// Any amount but the recorded success contradicts the evidence.
	for (const value of ["12.00", "5.00"])
		expect((await resolve("partial", value)).body.code, value).toBe("MONEY_COMMAND_CONFLICT");
	const corrected = await resolve("partial", "10.00");
	expect(corrected.body).toMatchObject({
		refund: "corrected",
		previousSettledAmountMinor: 1500,
		releasedAmountMinor: 2000,
		pendingReleaseAmountMinor: 0,
	});
	expect(entry("partial")).toMatchObject({
		money: { decision: { settledMinor: 1000, superseded: [1500] } },
	});
	expect([row().pendingRefundAmountMinor, refundableMinor(row())]).toEqual([0, 9000]);
});

it("can resolve a final partial refund known only through a rejected direct reply on an adapter without detail reads", async () => {
	const { t, fake, gateway, ops, admin, resolve } = await settled({ without: ["fetchRefund"] });
	const started = deferred();
	const resume = deferred();
	const send = fake.refund.bind(fake);
	fake.refund = async (...args) => {
		started.resolve();
		await resume.promise;
		return send(...args);
	};
	gateway.refundMode = "pending";
	const dispatched = admin("refund", { merchantRefundId: "partial", totalAmount: sar("30.00") });
	await started.promise;
	try {
		ops.push(refund("old", 8000, "pending"));
		expect((await admin("reconcile")).status).toBe(200);
	} finally {
		resume.resolve();
	}
	expect((await dispatched).body.code).toBe("PROVIDER_DISCREPANCY");
	const original = ops.at(-1);
	if (!original) throw new Error("expected the reply's refund");
	expect(t.ledger().discrepancy?.refundEvidence?.[original.id]?.detail?.amountMinor).toBe(3000);
	ops.splice(
		-2,
		2,
		refund("old", 8000, "failed"),
		{ ...original, amountMinor: 1000, state: "succeeded" },
		refund("later", 8500),
	);
	for (let i = 0; i < 3; i++) expect((await admin("reconcile")).status).toBe(409);
	expect(t.ledger().discrepancy).toBeDefined();
	const decision = await resolve(original.id, "10.00");
	expect([decision.status, (await admin("reconcile")).status]).toEqual([200, 200]);
});

it("audits a corrected block-held final decision onto the refund once the block clears", async () => {
	const { t, ops, row, admin, resolve, entry } = await settled();
	ops.push(refund("old", 8000, "pending"), refund("partial", 3000, "pending"));
	expect((await admin("reconcile")).status).toBe(409);
	ops.splice(-2, 2, refund("old", 8000, "failed"), refund("partial", 1000), refund("later", 8500));
	expect((await admin("reconcile")).status).toBe(409);
	// Entered too high: held on the block; the clearing write cannot release on it (exact match).
	const high = await resolve("partial", "20.00");
	expect([high.status, high.body.refund, high.body.releasedAmountMinor]).toEqual([
		200,
		"updated",
		0,
	]);
	expect(t.ledger().discrepancy?.refundEvidence?.partial?.finalSettled).toBe(2000);
	expect((await admin("reconcile")).status).toBe(409);
	// A correction must be exactly the recorded success, as for a ledger entry.
	expect((await resolve("partial", "15.00")).body.code).toBe("MONEY_COMMAND_CONFLICT");
	const corrected = await resolve("partial", "10.00");
	expect([
		corrected.status,
		corrected.body.refund,
		corrected.body.previousSettledAmountMinor,
	]).toEqual([200, "corrected", 2000]);
	expect((await admin("reconcile")).status).toBe(200);
	expect(entry("partial")).toMatchObject({
		money: { decision: { settledMinor: 1000, superseded: [2000] } },
	});
	expect([t.ledger().discrepancy, row().refundedAmountMinor, refundableMinor(row())]).toEqual([
		undefined,
		9500,
		500,
	]);
});

it("resolving a final amount also considers a larger request retained only on the block", async () => {
	const { t, ops, row, admin, resolve } = await settled();
	ops.push(refund("partial", 500));
	expect((await admin("reconcile")).status).toBe(200);
	ops.splice(-1, 1, refund("partial", 3000, "pending"), refund("other", 9000));
	expect((await admin("reconcile")).status).toBe(409);
	ops.splice(-2, 1, refund("partial", 500));
	expect((await admin("reconcile")).status).toBe(409);
	expect((await resolve("partial", "5.00")).status).toBe(200);
	expect((await admin("reconcile")).status).toBe(200);
	expect([t.ledger().discrepancy, refundableMinor(row())]).toEqual([undefined, 500]);
});

it("keeps the reservation on a blocked statement with disputed settlement evidence", async () => {
	const x = await disputed();
	const stored = x.t.orderRow();
	const ledger = x.ledger();
	ledger.discrepancy = {
		reason: "independent unresolved balance",
		observedAt: new Date().toISOString(),
		generation: "hold",
		unexplained: {
			refunds: { requiredMinor: 1, unexplainedMinor: 1, raisedAt: new Date().toISOString() },
		},
	};
	stored.appliedOperations = writeLedger(ledger);
	x.fetch.mockResolvedValue(x.statement({ ...receipt(125, "pending"), disputed: true }));
	x.detail.mockResolvedValue(receipt(125, "failed"));
	const pass = await x.pass();
	expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("hold");
	expect(pass.order.pendingRefundAmountMinor).toBe(125);
});

it.each([
	"primary",
	"secondary",
] as const)("keeps a %s scope in the decision when the primary is bounded", async (location) => {
	const { gateway, id } = await paidOrder();
	const limit = { reason: "order history limit", kind: "limit" as const };
	const scope = { reason: "partial view", kind: "scope" as const };
	const primary = {
		...gateway.snapshot(id),
		...incompleteFields(location === "primary" ? [limit, scope] : [limit]),
	};
	const secondary =
		location === "secondary" ? [{ ...gateway.snapshot(id), ...incompleteFields([scope]) }] : [];
	// A primary scope refuses the lift even beside a limit; a bounded primary keeps both reasons.
	expect(judgePassReads(primary, secondary)).toMatchObject(
		location === "primary"
			? { complete: false, bounded: false, partialKinds: ["limit", "scope"] }
			: { complete: false, bounded: true, limit: "order history limit", scope: "partial view" },
	);
});

it("holds terminal callbacks while a refund is disputed, and settles on the operator's decision", async () => {
	const x = await disputed();
	x.detail.mockResolvedValue(receipt(125, "failed"));
	await x.reconcile({ ...receipt(125, "pending"), disputed: true });
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	expect(x.t.callbacksOf("onRefundFailed")).toHaveLength(0);
	// Agreeing failure copies keep the refund frozen until the operator decides its generation.
	await x.reconcile(receipt(125, "failed"));
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	expect(x.t.callbacksOf("onRefundFailed")).toHaveLength(0);
	const open = await x.open();
	expect(open).toMatchObject({ disputed: { decidable: { fromMinor: 0, toMinor: 125 } } });
	expect((await x.decide("0.00", { generation: open?.generation })).status).toBe(200);
	expect(x.row().pendingRefundAmountMinor).toBe(0);
	expect(x.t.callbacksOf("onRefundFailed")).toHaveLength(1);
});

it("keeps a disputed refund reserved through a routing read and a named verification", async () => {
	const x = await disputed();
	x.fetch.mockResolvedValue(x.statement({ ...receipt(125, "pending"), disputed: true }));
	const failed = receipt(125, "failed");
	x.detail.mockResolvedValue(failed);
	await x.pass({ refundReads: [failed] });
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	const response = await x.admin("verify-refunds", { refundIds: ["receipt"] });
	expect(response.status).toBe(200);
	expect(response.body.refunds).toEqual([
		{ refundId: "receipt", outcome: "booked", state: "failed", amountMinor: 125 },
	]);
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	expect(x.t.callbacksOf("onRefundFailed")).toHaveLength(0);
});

describe("dispute markers in the reducer", () => {
	const options = {
		owes: () => true,
		logger: { warn() {} },
		now: new Date("2026-12-04T00:00:00Z"),
	};
	const base = (): OrderRecord => ({
		id: "o1",
		provider: "fake",
		orderReferenceId: "ref",
		providerOrderId: "ord",
		status: "new",
		amountMinor: 10000,
		currency: "SAR",
		capturedAmountMinor: 0,
		refundedAmountMinor: 0,
		pendingRefundAmountMinor: 0,
		voidedAmountMinor: 0,
		canceledAmountMinor: 0,
		version: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	const capture: OrderFact = { kind: "captured", id: "pay_1", amountMinor: 10000, currency: "SAR" };
	const raise: OrderFact = {
		kind: "refund",
		id: "d",
		amountMinor: 125,
		currency: "SAR",
		state: "pending",
		dispute: "raise",
	};
	const failed: OrderFact = {
		kind: "refund",
		id: "d",
		amountMinor: 125,
		currency: "SAR",
		state: "failed",
	};

	it("keeps a raise over a clear in the same write, in either order", () => {
		for (const facts of [
			[capture, raise, failed],
			[capture, failed, raise],
		]) {
			const { patch } = reduceFacts(base(), { id: "fake" }, facts, options);
			expect(patch?.pendingRefundAmountMinor).toBe(125);
		}
	});

	// A lift touches only the named block's requirements, so it never resolves a dispute.
	it("never resolves a dispute in an operator's lift of a block", () => {
		const raised = reduceFacts(base(), { id: "fake" }, [capture, raise, failed], options);
		const ledger = readLedger(String(raised.patch?.appliedOperations));
		ledger.discrepancy = { reason: "hold", observedAt: "2026-12-04T00:00:00Z", generation: "g" };
		const blocked = {
			...base(),
			...raised.patch,
			appliedOperations: writeLedger(ledger),
		} as OrderRecord;
		const lifted = reduceFacts(blocked, { id: "fake" }, [failed], {
			...options,
			clearsDiscrepancy: "g",
			resolution: {
				id: "r",
				generation: "g",
				blockReason: "hold",
				reason: "checked on the dashboard",
				actor: "admin",
				resolvedAt: "2026-12-04T00:00:00Z",
			},
		});
		expect(lifted.patch?.pendingRefundAmountMinor).toBeUndefined();
		expect(readLedger(String(lifted.patch?.appliedOperations)).discrepancy).toBeUndefined();
	});
});

it("a read started before the dispute cannot release its reservation", async () => {
	const x = await disputed();
	const failed = receipt(125, "failed");
	const finish = await x.delayPass(x.statement(failed));
	x.fetch.mockResolvedValue(x.statement({ ...receipt(125, "pending"), disputed: true }));
	x.detail.mockResolvedValue(failed);
	await x.pass();
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	await finish();
	expect(x.row().pendingRefundAmountMinor).toBe(125);
});

it("a previous exact settlement cannot waive a new larger disputed success", async () => {
	const x = await disputed();
	x.fetch.mockResolvedValueOnce(x.statement(receipt(125, "pending")));
	await x.pass();
	x.fetch.mockResolvedValueOnce(x.statement(receipt(50)));
	x.detail.mockResolvedValue(receipt(50));
	await x.pass();
	expect((await x.decide("0.50")).status).toBe(200);
	expect(x.balances()).toEqual([50, 0]);
	x.fetch.mockResolvedValue(x.statement({ ...receipt(200, "pending"), disputed: true }));
	await x.pass();
	expect(x.row().refundedAmountMinor + (x.row().pendingRefundAmountMinor ?? 0)).toBe(200);
});

it("a pending report after conflicting finals cannot release money using an old failure", async () => {
	const x = await disputed();
	const pending = receipt(125, "pending");
	x.fetch.mockResolvedValueOnce(x.statement({ ...pending, disputed: true }));
	x.detail.mockResolvedValueOnce(receipt(125, "failed"));
	await x.pass();
	x.detail.mockResolvedValue(pending);
	x.fetch.mockResolvedValue(x.statement(pending));
	await x.pass();
	expect(x.row().pendingRefundAmountMinor).toBe(125);
});

it("a pending Tap list item absent from every later read has a supported resolution", async () => {
	const { api, t, admin } = await tapOrder({ ref: "tap-missing", reconcile: false });
	api.refundOnProvider(0.2);
	const list = api.provider.client.listRefunds.bind(api.provider.client);
	const missing = "re_TS00A0000000000Fake0000000";
	vi.spyOn(api.provider.client, "listRefunds").mockImplementationOnce(async (args) => {
		const page = await list(args);
		const first = page.refunds[0];
		if (!first) throw new Error("fixture needs one settled receipt");
		return {
			...page,
			refunds: [...page.refunds, { ...first, id: missing, amount: 0.1, status: "PENDING" }],
		};
	});
	expect((await admin("reconcile")).status).toBe(200);
	expect((await admin("reconcile")).status).toBe(200);
	// Either nothing stays reserved, or the operator can settle it at zero.
	if (!t.orderRow().pendingRefundAmountMinor) return;
	const resolution = await admin("resolve-refund", {
		refundId: missing,
		settledAmount: sar("0.00"),
	});
	expect(resolution.status).toBe(200);
});

it("settles a disputed refund at the amount an operator states for its dispute generation", async () => {
	const x = await disputed();
	x.fetch.mockResolvedValue(x.statement({ ...receipt(125, "pending"), disputed: true }));
	await x.pass();
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	const dispute = (await x.open())?.disputed;
	expect(dispute).toMatchObject({ claimedMinor: 125, settledBeforeMinor: 0 });
	const disputeGeneration = dispute?.generation;
	expect((await x.decide("1.00")).status).toBe(409);
	expect((await x.decide("1.00", { disputeGeneration: "another" })).status).toBe(409);
	expect((await x.decide("1.50", { disputeGeneration })).status).toBe(400);
	const decided = await x.decide("1.00", { disputeGeneration });
	expect([decided.status, decided.body.basis]).toEqual([200, "dispute"]);
	expect(x.balances()).toEqual([100, 0]);
	expect(x.ledger().refundDecisions).toEqual([
		expect.objectContaining({
			refundId: "receipt",
			settledMinor: 100,
			requestedMinor: 125,
			basis: "dispute",
			dispute: disputeGeneration,
		}),
	]);
	// The decision settles this generation only: the same disputed reads change nothing.
	await x.pass();
	expect(x.balances()).toEqual([100, 0]);
});

it("never settles a disputed refund below the success booked before the dispute", async () => {
	const x = await disputed();
	x.fetch.mockResolvedValueOnce(x.statement(receipt(50)));
	await x.pass();
	x.fetch.mockResolvedValue(x.statement({ ...receipt(125, "pending"), disputed: true }));
	await x.pass();
	const dispute = (await x.open())?.disputed;
	expect(dispute).toMatchObject({ claimedMinor: 125, settledBeforeMinor: 50 });
	const below = await x.decide("0.25", { disputeGeneration: dispute?.generation });
	expect(below.status).toBe(409);
	expect(x.row().refundedAmountMinor).toBe(50);
	const kept = await x.decide("0.50", { disputeGeneration: dispute?.generation });
	expect(kept.status).toBe(200);
	expect(x.balances()).toEqual([50, 0]);
});

it("records 0 settled for a pending reservation the latest complete read omits, with its audit", async () => {
	const x = await disputed();
	x.fetch.mockResolvedValueOnce(x.statement(receipt(125, "pending")));
	await x.pass();
	x.fetch.mockResolvedValue(x.statement());
	await x.pass();
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	const open = await x.open();
	expect(open?.omittedAt).toBeDefined();
	// An omitted-zero decision names the omission's generation: without it the call is stale.
	const stale = await x.decide("0.00");
	expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
	const decision = await x.decide("0.00", { generation: open?.generation });
	expect([decision.status, decision.body.basis]).toEqual([200, "omitted"]);
	expect(x.row().pendingRefundAmountMinor ?? 0).toBe(0);
	expect(x.ledger().refundDecisions).toEqual([
		expect.objectContaining({ refundId: "receipt", settledMinor: 0, basis: "omitted" }),
	]);
});

it("refuses 0 settled for a pending reservation the provider still shows", async () => {
	const x = await disputed();
	x.fetch.mockResolvedValue(x.statement(receipt(125, "pending")));
	await x.pass();
	await x.pass();
	expect((await x.open())?.omittedAt).toBeUndefined();
	expect((await x.decide("0.00")).status).toBe(400);
	expect(x.row().pendingRefundAmountMinor).toBe(125);
});

it("keeps the part of a later, larger request that a partial decision did not cover reserved", () => {
	const decided = (coveredMinor: number): NonNullable<RefundEntry["money"]> => ({
		floorMinor: 50,
		claimMinor: 200,
		generation: "g1",
		decision: { settledMinor: 50, coveredMinor, basis: "partial", generation: "g1" },
	});
	const entry: RefundEntry = {
		kind: "refunded",
		id: "receipt",
		open: { amountMinor: 200, state: "pending" },
		succeeded: { amountMinor: 50 },
		money: decided(125),
	};
	const view = refundView(entry);
	expect(view.amountMinor).toBe(50);
	// The decision released 75 of the 125 it covered; the 75 above that request stays reserved.
	expect(view.releasedMinor).toBe(75);
	expect(view.remainderMinor).toBe(75);
	const covered = refundView({ ...entry, money: decided(200) });
	expect([covered.releasedMinor, covered.remainderMinor]).toEqual([150, 0]);
});

it("a unanimous failure excludes success seen only while the dispute stood", async () => {
	const x = await disputed();
	x.detail.mockResolvedValue(receipt(125));
	await x.dispute();
	expect(x.balances()).toEqual([0, 125]);
	x.detail.mockResolvedValue(receipt(125, "failed"));
	await x.show(receipt(125, "failed"));
	// The claim stays reserved until an operator decides it; the success never books.
	expect(x.balances()).toEqual([0, 125]);
	expect((await x.decide("0.00", { disputeGeneration: x.generation() })).status).toBe(200);
	expect(x.balances()).toEqual([0, 0]);
});

it("a bounded snapshot does not decide a dispute", async () => {
	const x = await disputed();
	await x.dispute();
	const failed = receipt(125, "failed");
	x.fetch.mockResolvedValue({
		...x.statement(failed),
		incomplete: "page budget",
		incompleteKind: "limit",
	});
	x.detail.mockResolvedValue(failed);
	await x.pass();
	expect(x.balances()).toEqual([0, 125]);
});

it("an audited settlement survives a fresh failure", async () => {
	const x = await disputed();
	const disputeGeneration = await x.dispute();
	expect((await x.decide("1.00", { disputeGeneration })).status).toBe(200);
	expect(x.balances()).toEqual([100, 0]);
	const credited = x.t.callbacksOf("onRefunded");
	expect(credited.at(-1)?.ctx.totals).toMatchObject({ refundedAmountMinor: 100 });
	x.detail.mockResolvedValue(receipt(125, "failed"));
	await x.show(receipt(125, "failed"));
	expect(x.balances()[0]).toBe(100);
});

it("the next dispute generation carries forward the operator-booked settlement", async () => {
	const x = await disputed();
	const first = await x.dispute();
	expect((await x.decide("1.00", { disputeGeneration: first })).status).toBe(200);
	const second = await x.dispute(200);
	expect(second).not.toBe(first);
	// The first decision covered the claim of 125, so only the 75 above it is reserved.
	expect(x.balances()).toEqual([100, 75]);
});

it("a larger ordinary pending claim invalidates the generation an operator saw", async () => {
	const x = await disputed();
	const disputeGeneration = await x.dispute();
	await x.show(receipt(250, "pending"));
	expect(x.balances()).toEqual([0, 250]);
	const decision = await x.decide("0.00", { disputeGeneration });
	expect([decision.status, ...x.balances()]).toEqual([409, 0, 250]);
});

it("a stale omission cannot authorize release of a newly enlarged request", async () => {
	const x = await disputed();
	await x.show(receipt(125, "pending"));
	const finish = await x.delayPass(x.statement());
	await x.show(receipt(250, "pending"));
	await finish();
	const decision = await x.decide("0.00");
	expect([decision.status, ...x.balances()]).toEqual([400, 0, 250]);
});

it("an operator can extend a zero decision after a larger reservation is omitted", async () => {
	const x = await disputed();
	await x.show(receipt(125, "pending"));
	await x.show();
	expect((await x.decide("0.00", { disputeGeneration: x.generation() })).status).toBe(200);
	await x.show(receipt(250, "pending"));
	expect(x.balances()).toEqual([0, 125]);
	await x.show();
	// The caller retries its earlier HTTP request after losing the 200 response.
	await x.decide("0.00");
	expect(x.balances()).toEqual([0, 125]);
	expect((await x.decide("0.00", { disputeGeneration: x.generation() })).status).toBe(200);
	expect(x.balances()).toEqual([0, 0]);
});

it("an operator can extend a partial decision after checking a larger request", async () => {
	const x = await disputed();
	await x.show(receipt(125, "pending"));
	await x.show(receipt(50));
	expect((await x.decide("0.50")).status).toBe(200);
	await x.show(receipt(200, "pending"));
	expect(x.balances()).toEqual([50, 75]);
	// Without a generation the same amount is an exact retry: it covers only the first claim.
	const retry = await x.decide("0.50");
	expect([retry.status, retry.body.refund]).toEqual([200, "unchanged"]);
	expect(x.balances()).toEqual([50, 75]);
	expect((await x.decide("0.50", { disputeGeneration: "an older generation" })).status).toBe(409);
	expect((await x.decide("0.50", { disputeGeneration: x.generation() })).status).toBe(200);
	expect(x.balances()).toEqual([50, 0]);
});

it("a consistent success books the settlement once across repeated passes", async () => {
	const x = await disputed();
	await x.dispute();
	x.detail.mockResolvedValue(receipt(125));
	await x.show(receipt(125));
	await x.show(receipt(125));
	// Consistent success does not settle a dispute: only the operator books it, once.
	expect(x.balances()).toEqual([0, 125]);
	expect((await x.decide("1.25", { disputeGeneration: x.generation() })).status).toBe(200);
	await x.show(receipt(125));
	await x.show(receipt(125));
	expect(x.balances()).toEqual([125, 0]);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("a pending detail beside a terminal statement preserves the dispute", async () => {
	const x = await disputed();
	await x.dispute();
	x.detail.mockResolvedValue(receipt(125, "pending"));
	await x.show(receipt(125, "failed"));
	expect(x.balances()).toEqual([0, 125]);
});

it("a complete read can restore a missing settled refund without a second credit", async () => {
	const x = await disputed();
	x.fetch.mockResolvedValue(x.statement(receipt(125)));
	await x.admin("reconcile");
	x.fetch.mockResolvedValue(x.statement());
	await x.admin("reconcile");
	expect(x.ledger().discrepancy?.unshown?.refundIds).toContain("receipt");
	x.fetch.mockResolvedValue(x.statement(receipt(125)));
	await x.admin("reconcile");
	expect(x.ledger().discrepancy).toBeUndefined();
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("failure of a named detail leaves its dispute standing while the pass reports the error", async () => {
	const x = await disputed();
	await x.dispute();
	x.fetch.mockResolvedValue(x.statement(receipt(125, "failed")));
	x.detail.mockRejectedValue(new Error("detail temporarily unavailable"));
	await expect(x.pass({ refundIds: ["receipt"] })).rejects.toThrow("temporarily unavailable");
	expect(x.balances()).toEqual([0, 125]);
});

it("an invalid attached order on a missing detail does not make that ID required", async () => {
	const x = await disputed();
	const bad = { ...x.statement(), capturedAmountMinor: x.row().amountMinor + 1 };
	x.fetch.mockResolvedValue(x.statement());
	x.detail.mockRejectedValue(new PaymentProviderError("fake", "no such refund", { order: bad }));
	await expect(x.pass({ refundIds: ["mistyped"] })).rejects.toThrow();
	const block = x.ledger().discrepancy;
	expect(block).toBeDefined();
	x.detail.mockRejectedValue(new Error("no such refund"));
	const lift = await x.admin("resolve-discrepancy", {
		generation: block?.generation,
		reason: "provider corrected the order",
	});
	expect([block?.refundIds ?? [], lift.status]).toEqual([[], 200]);
});

it("an inconclusive zero detail does not strand a reservation missing from complete order reads", async () => {
	const x = await disputed();
	await x.show(receipt(125, "pending"));
	x.detail.mockResolvedValue({ ...receipt(0, "unknown"), order: x.statement() });
	await x.show();
	const decision = await x.decide("0.00", { disputeGeneration: x.generation() });
	expect([decision.status, ...x.balances()]).toEqual([200, 0, 0]);
});

it("an attributable pending detail keeps the reservation despite an empty order list", async () => {
	const x = await disputed();
	await x.show(receipt(125, "pending"));
	x.detail.mockResolvedValue(receipt(125, "pending"));
	await x.show();
	expect((await x.decide("0.00")).status).toBe(400);
	expect(x.balances()).toEqual([0, 125]);
});

describe("operator decisions on the per-refund money state", () => {
	it("answers a repeated zero decision on an omitted refund as unchanged", async () => {
		// The detail read answers not-found, so the pass that no longer lists the refund marks an omission.
		const x = await disputed(refundNotFound("fake", "no such refund"));
		await x.reconcile(receipt(125, "pending"));
		await x.reconcile();
		const generation = (await x.open())?.generation;
		expect(generation).toEqual(expect.any(String));
		const first = await x.decide("0.00", { generation });
		expect(first.status).toBe(200);
		expect(first.body).toMatchObject({ refund: "updated", basis: "omitted" });
		const again = await x.decide("0.00", { generation });
		expect(again.status).toBe(200);
		expect(again.body).toMatchObject({ refund: "unchanged", basis: "omitted" });
	});

	it("states the decidable range of a dispute and the uncovered part of a later claim", async () => {
		const x = await disputed(new Error("detail unavailable"));
		await x.reconcile({ ...receipt(125, "pending"), disputed: true });
		const open = await x.open();
		expect(open?.disputed).toMatchObject({
			claimedMinor: 125,
			settledBeforeMinor: 0,
			decidable: { fromMinor: 0, toMinor: 125 },
		});
		const decided = await x.decide("0.00", { disputeGeneration: open?.disputed?.generation });
		expect(decided.status).toBe(200);
		await x.reconcile(receipt(250, "pending"));
		expect(x.balances()).toEqual([0, 125]);
		expect(await x.open()).toMatchObject({
			requestedMinor: 250,
			reservedMinor: 125,
			coveredMinor: 125,
			uncoveredMinor: 125,
		});
	});
});

it("a partial failure cannot release a whole disputed claim", async () => {
	const x = await disputed();
	await x.dispute(250);
	x.detail.mockResolvedValue(receipt(50, "failed"));
	await x.show(receipt(50, "failed"));
	expect(x.balances()).toEqual([0, 250]);
});

it("a failed automatic read of a disputed refund prevents list-only release", async () => {
	const x = await disputed();
	await x.dispute();
	x.detail.mockClear().mockRejectedValue(new Error("timeout"));
	await x.show(receipt(125, "failed"));
	expect(x.detail).toHaveBeenCalled();
	expect(x.balances()).toEqual([0, 125]);
});

it("a bounded attachment cannot authorize an omitted-zero decision", async () => {
	const x = await disputed();
	await x.show(receipt(125, "pending"));
	x.detail.mockResolvedValue({
		...receipt(0, "unknown"),
		order: { ...x.statement(), incomplete: "truncated", incompleteKind: "limit" },
	});
	await x.show();
	const result = await x.decide("0.00");
	expect([result.status, ...x.balances()]).toEqual([400, 0, 125]);
});

it("an earlier contested failure cannot release money that only a later claim requested", async () => {
	const x = await disputed();
	x.detail.mockResolvedValue(receipt(250, "failed"));
	const disputeGeneration = await x.dispute(125);
	expect((await x.decide("0.00", { disputeGeneration })).status).toBe(200);
	x.detail.mockResolvedValue(receipt(250, "pending"));
	await x.show(receipt(250, "pending"));
	expect(x.balances()).toEqual([0, 125]);
});

it("a closed failed claim cannot be re-credited as an extension without growth", async () => {
	const x = await disputed();
	const disputeGeneration = await x.dispute();
	x.detail.mockResolvedValue(receipt(125, "failed"));
	await x.show(receipt(125, "failed"));
	expect(x.balances()).toEqual([0, 125]);
	expect((await x.decide("0.00", { disputeGeneration })).status).toBe(200);
	expect(x.balances()).toEqual([0, 0]);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(0);
	const result = await x.decide("1.25");
	expect([result.status, ...x.balances()]).toEqual([409, 0, 0]);
});

it("opposite terminal copies within a named verification withhold the first credit", async () => {
	const x = await disputed();
	x.detail.mockResolvedValue({ ...receipt(125), order: x.statement(receipt(125, "failed")) });
	expect((await x.admin("verify-refunds", { refundIds: ["receipt"] })).status).toBe(200);
	expect(x.balances()).toEqual([0, 125]);
});

it("a webhook reads both copies and a repeat pays only the agreed delta", async () => {
	const x = await disputed();
	const disputeGeneration = await x.dispute();
	x.detail.mockResolvedValue(receipt(125));
	x.fetch.mockResolvedValue(x.statement(receipt(125)));
	const deliver = async (nonce: number) =>
		expect(
			(await x.t.webhook({ type: "refund", orderId: x.id, refundId: "receipt", nonce })).status,
		).toBe(200);
	for (let i = 0; i < 2; i++) await deliver(i);
	expect(x.balances()).toEqual([0, 125]);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(0);
	expect((await x.decide("1.25", { disputeGeneration })).status).toBe(200);
	await deliver(2);
	expect(x.balances()).toEqual([125, 0]);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("a detail and agreeing attachment grow an outstanding dispute without booking it", async () => {
	const x = await disputed();
	const disputeGeneration = await x.dispute();
	x.detail.mockResolvedValue({ ...receipt(250), order: x.statement(receipt(250)) });
	expect((await x.admin("verify-refunds", { refundIds: ["receipt"] })).status).toBe(200);
	expect(x.balances()).toEqual([0, 250]);
	expect((await x.decide("0.00", { disputeGeneration })).status).toBe(409);
});

it("a final zero-amount failure of the current request has an exit after claim growth", async () => {
	const x = await disputed();
	const disputeGeneration = await x.dispute(125);
	expect((await x.decide("0.00", { disputeGeneration })).status).toBe(200);
	x.detail.mockResolvedValue(receipt(250, "pending"));
	await x.show(receipt(250, "pending"));
	expect(x.balances()).toEqual([0, 125]);
	const failed = receipt(0, "failed");
	x.detail.mockResolvedValue(failed);
	await x.show(failed);
	// The growth disputed the decided refund again: the exit is a zero decision on its generation.
	expect((await x.decide("0.00", { disputeGeneration: x.generation() })).status).toBe(200);
	expect(x.balances()).toEqual([0, 0]);
});

for (const seed of [1, 2, 3, 4, 5, 6]) {
	it(`competing refund decisions and webhook growth, seed ${seed}`, async () => {
		const x = await paidOrder({ paidMinor: 2000 });
		const base = x.gateway.snapshot(x.id);
		const statement = (r: PaymentMoneyOperation): PaymentOrderState => ({
			...base,
			refundedAmountMinor: r.state === "succeeded" ? r.amountMinor : 0,
			operations: [{ kind: "captured", id: x.capture, currency: "SAR", amountMinor: 2000 }, r],
		});
		const fetch = vi.spyOn(x.fake, "fetchOrder");
		const generation = () => {
			const entry = x.t.ledger().entries["fake:refunded:receipt"];
			return entry?.kind === "refunded" ? entry.money?.generation : undefined;
		};
		const settle = (amount: number, generation?: string) =>
			x.admin("resolve-refund", { refundId: "receipt", settledAmount: sar(amount), generation });
		const original = 100 + 7 * seed;
		const claim = original + 11 * seed;
		fetch.mockResolvedValue({
			...statement({ ...receipt(original, "pending"), disputed: true }),
			incomplete: "conflict",
			incompleteKind: "gap",
		});
		await x.admin("reconcile");
		const old = generation();
		const latest = receipt(claim, seed % 2 ? "pending" : "succeeded");
		vi.spyOn(x.fake, "fetchRefund").mockResolvedValue(latest);
		fetch.mockResolvedValue(statement(latest));
		const delivery = await x.t.webhook({ type: "refund", orderId: x.id, refundId: "receipt" });
		expect(delivery.status).toBe(200);
		const grown = generation();
		expect(grown).toBeTruthy();
		expect(grown).not.toBe(old);
		expect(x.t.orderRow().pendingRefundAmountMinor).toBe(claim);
		expect((await settle(original, old)).status).toBe(409);
		const amounts = seed % 2 ? [seed, claim] : [claim, seed];
		const results = await Promise.all(amounts.map((amount) => settle(amount, grown)));
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		const winner = amounts[results.findIndex((r) => r.status === 200)];
		if (winner === undefined) throw new Error("expected one winning decision");
		expect((await settle(winner, grown)).body.refund).toBe("unchanged");
		expect(x.t.orderRow().refundedAmountMinor).toBe(winner);
		expect(x.t.ledger().refundDecisions).toHaveLength(1);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	});
}

describe("a decision needs something to decide and names its generation", () => {
	it("a decided dispute is not overwritten, with or without its old generation", async () => {
		const x = await disputed(refundNotFound("fake", "no such refund"));
		await x.reconcile({ ...receipt(2500, "pending"), disputed: true });
		const generation = (await x.open())?.generation;
		expect((await x.decide("15.00", { generation })).status).toBe(200);
		expect(x.balances()).toEqual([1500, 0]);
		expect(await x.open()).toBeUndefined();
		const blind = await x.decide("20.00");
		expect([blind.status, blind.body.code]).toEqual([409, "NOTHING_TO_RESOLVE"]);
		const changed = await x.decide("20.00", { generation });
		expect([changed.status, changed.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
		const repeated = await x.decide("15.00", { generation });
		expect([repeated.status, repeated.body.refund]).toEqual([200, "unchanged"]);
		expect(x.balances()).toEqual([1500, 0]);
		expect(x.ledger().refundDecisions).toHaveLength(1);
	});

	it("a refund decided as failed never gains settled money from a partial decision", async () => {
		const x = await disputed(refundNotFound("fake", "no such refund"));
		await x.reconcile({ ...receipt(2000, "pending"), disputed: true });
		// Every copy agreeing on the failure decides nothing.
		x.detail.mockResolvedValue(receipt(2000, "failed"));
		await x.reconcile(receipt(2000, "failed"));
		expect(x.balances()).toEqual([0, 2000]);
		expect((await x.decide("0.00", { generation: (await x.open())?.generation })).status).toBe(200);
		expect(x.balances()).toEqual([0, 0]);
		const partial = await x.decide("7.00");
		expect([partial.status, partial.body.code]).toEqual([409, "NOTHING_TO_RESOLVE"]);
		await x.reconcile(receipt(2000, "failed"));
		expect(x.balances()).toEqual([0, 0]);
		expect(x.ledger().discrepancy).toBeUndefined();
	});

	it("a grown claim after an omitted-zero decision is a new dispute with its own generation", async () => {
		const x = await disputed(refundNotFound("fake", "no such refund"));
		await x.reconcile(receipt(1200, "pending"));
		await x.reconcile();
		const omitted = await x.open();
		expect(omitted).toMatchObject({ omittedClaimMinor: 1200, generation: expect.any(String) });
		expect((await x.decide("0.00", { generation: omitted?.generation })).status).toBe(200);
		expect(x.balances()).toEqual([0, 0]);
		await x.reconcile(receipt(1800, "pending"));
		const grown = await x.open();
		// Only the 600 above the decided 1200 is reserved, and the growth is a dispute to decide.
		expect(grown).toMatchObject({
			requestedMinor: 1800,
			reservedMinor: 600,
			coveredMinor: 1200,
			uncoveredMinor: 600,
			disputed: { claimedMinor: 1800, decidable: { fromMinor: 0, toMinor: 1800 } },
		});
		expect(grown?.generation).not.toBe(omitted?.generation);
		const blind = await x.decide("0.00");
		expect([blind.status, blind.body.code]).toEqual([409, "DECISION_STALE"]);
		expect(blind.body.scope).toMatchObject({ basis: "dispute", generation: grown?.generation });
		const stale = await x.decide("0.00", { generation: omitted?.generation });
		expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
		const decided = await x.decide("0.00", { generation: grown?.generation });
		expect([decided.status, decided.body.basis]).toEqual([200, "dispute"]);
		expect(x.balances()).toEqual([0, 0]);
		expect(x.ledger().refundDecisions?.map((d) => [d.basis, d.settledMinor])).toEqual([
			["omitted", 0],
			["dispute", 0],
		]);
	});

	it("refuses a generation on a refund with nothing to decide", async () => {
		const x = await disputed(refundNotFound("fake", "no such refund"));
		await x.reconcile(receipt(1200, "pending"));
		const result = await x.decide("0.00", { generation: "made-up" });
		expect([result.status, result.body.code]).toEqual([409, "DECISION_STALE"]);
		expect(x.balances()).toEqual([0, 1200]);
	});
});

it("retrying a partial decision cannot release an unreviewed increase", async () => {
	const x = await halfCaptured();
	x.detail.mockResolvedValue({
		...receipt(25),
		order: x.statement(500, receipt(125, "pending")),
	});
	await x.verify();
	expect((await x.decideRefund(25)).status).toBe(200);
	expect(x.row().pendingRefundAmountMinor ?? 0).toBe(0);
	x.detail.mockResolvedValue({
		...receipt(25),
		order: x.statement(500, receipt(250, "pending")),
	});
	await x.verify();
	const before = x.row().pendingRefundAmountMinor;
	expect(Number(before)).toBeGreaterThan(0);
	await x.decideRefund(25);
	expect(x.row().pendingRefundAmountMinor).toBe(before);
});

it("an unusable refund-detail attachment cannot authorize release through omission", async () => {
	const x = await halfCaptured();
	x.fetch.mockResolvedValue(x.statement(500, receipt(125, "pending")));
	await x.read();
	x.fetch.mockResolvedValue(x.statement(500));
	x.detail.mockResolvedValue({
		...receipt(0, "unknown"),
		order: { ...x.statement(500), totalAmount: sar("999.00") },
	});
	await x.read();
	await x.decideRefund(0, x.refundState()?.omitted?.generation);
	expect([x.row().refundedAmountMinor, x.row().pendingRefundAmountMinor]).toEqual([0, 125]);
});

it("exposes the review token for a blocking refund even when its floor equals its claim", async () => {
	const x = await halfCaptured();
	x.detail.mockResolvedValue(receipt(125));
	await x.verify();
	x.detail.mockResolvedValue(receipt(125, "failed"));
	await x.verify();
	expect(x.refundState()?.disputed).toBe(true);
	expect((await x.admin()).body.openRefunds).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				refundId: "receipt",
				reservedMinor: 0,
				generation: x.refundState()?.generation,
			}),
		]),
	);
});

it("an exact partial-extension retry cannot consume a larger claim retained only on the block", async () => {
	const x = await halfCaptured();
	const verify = (claim: number) => {
		x.detail.mockResolvedValue({
			...receipt(25),
			order: x.statement(500, receipt(claim, "pending")),
		});
		return x.verify();
	};
	await verify(125);
	expect((await x.decideRefund(25)).status).toBe(200);
	await verify(250);
	const token = x.refundState()?.generation;
	expect(token).toBeTruthy();
	expect((await x.decideRefund(25, token)).status).toBe(200);
	expect(x.refundState()?.decision?.coveredMinor).toBe(250);
	await raiseClaim(x, 400, "receipt");
	expect(x.t.ledger().discrepancy?.refundIds).toContain("receipt");
	await x.decideRefund(25, token);
	const covered = x.refundState()?.decision?.coveredMinor;
	x.fetch.mockResolvedValue(x.statement(500, receipt(400, "pending")));
	x.detail.mockResolvedValue(receipt(25));
	expect((await x.read()).status).toBe(200);
	expect([covered, x.row().pendingRefundAmountMinor]).toEqual([250, 150]);
});

it("an unusable first-pass observation survives replanning as a bar to refund omission", async () => {
	const x = await halfCaptured();
	x.fetch.mockResolvedValue(x.statement(500, receipt(125, "pending")));
	await x.read();
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	const started = deferred();
	const finish = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await finish.promise;
		return x.statement(500);
	});
	const delayed = x.read();
	await started.promise;
	await disputeCapture(x, [500, 1000], "order");
	x.fetch.mockResolvedValue(x.statement(500));
	const unknown = receipt(0, "unknown");
	x.detail
		.mockResolvedValueOnce({ ...unknown, order: { ...x.statement(500), totalAmount: sar(9999) } })
		.mockResolvedValue(unknown);
	finish.resolve();
	await delayed;
	expect(x.detail.mock.calls.length).toBeGreaterThanOrEqual(2);
	await x.decideRefund(0, x.refundState()?.omitted?.generation);
	expect(x.row().pendingRefundAmountMinor).toBe(125);
});

it("retained-only growth rotates the partial extension token and exact retries save no new decision", async () => {
	const order = await paidOrder();
	const base = order.gateway.snapshot(order.id);
	vi.spyOn(order.fake, "fetchRefund").mockResolvedValue({
		...refund("r", 25),
		order: { ...base, operations: [...(base.operations ?? []), refund("r", 125, "pending")] },
	});
	const resolve = (generation?: string) =>
		order.admin("resolve-refund", { refundId: "r", settledAmount: sar("0.25"), generation });
	expect((await order.admin("verify-refunds", { refundIds: ["r"] })).status).toBe(200);
	expect((await resolve()).status).toBe(200);
	await raiseClaim(order, 250);
	const scope = (await resolve("old")).body.scope as { generation: string };
	expect(scope.generation).toMatch(/@250$/);
	expect((await resolve(scope.generation)).body.refund).toBe("updated");
	expect((await resolve(scope.generation)).body.refund).toBe("unchanged");
	await raiseClaim(order, 400);
	const stale = await resolve(scope.generation);
	expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
	expect(stale.body.scope).toMatchObject({
		claimedMinor: 400,
		generation: expect.stringMatching(/@400$/),
	});
	expect(order.t.ledger().refundDecisions).toHaveLength(2);
});

/** Decides 0.25 of a 1.25 claim held on the block, then books the 0.25 receipt by verification. */
async function heldPartial() {
	const order = await paidOrder({ paidMinor: 200 });
	const resolve = (generation?: string) =>
		order.admin("resolve-refund", { refundId: "r", settledAmount: sar("0.25"), generation });
	await raiseClaim(order, 125);
	expect((await resolve()).status).toBe(200);
	vi.spyOn(order.fake, "fetchRefund").mockResolvedValue(refund("r", 25));
	expect((await order.admin("verify-refunds", { refundIds: ["r"] })).status).toBe(200);
	const showReceipt = () => {
		const base = order.gateway.snapshot(order.id);
		vi.spyOn(order.fake, "fetchOrder").mockResolvedValue({
			...base,
			refundedAmountMinor: 25,
			operations: [...(base.operations ?? []), refund("r", 25)],
		});
	};
	return { ...order, resolve, showReceipt };
}

it("an operator can extend a block-held partial after its native receipt first books", async () => {
	const x = await heldPartial();
	expect(x.t.orderRow().refundedAmountMinor).toBe(25);
	await raiseClaim(x, 400);
	x.showReceipt();
	const refresh = await x.admin("reconcile");
	const lift = await x.admin("resolve-discrepancy", {
		generation: x.t.ledger().discrepancy?.generation,
		reason: "reviewed both copies",
	});
	const stale = await x.resolve("previous");
	expect(stale.body.code).toBe("DECISION_STALE");
	const scope = stale.body.scope as { generation: string; claimedMinor: number };
	expect(scope.claimedMinor).toBe(400);
	const decision = await x.resolve(scope.generation);
	expect(
		[scope.generation.length > 0, decision.status, decision.body.refund],
		JSON.stringify({ refresh: refresh.status, lift: lift.status }),
	).toEqual([true, 200, "updated"]);
});

it("lists a block-held partial decision the ledger books settled, and its token extends it", async () => {
	// The order view names the effective claim, the reserve and the token of the decision's owner.
	const x = await heldPartial();
	await raiseClaim(x, 400);
	const listed = await openRefund(x, "r");
	expect(listed).toMatchObject({
		requestedMinor: 400,
		settledMinor: 25,
		reservedMinor: 0,
		coveredMinor: 125,
		uncoveredMinor: 0,
	});
	const token = listed?.generation;
	expect(token).toMatch(/@400$/);
	const extended = await x.resolve(token);
	expect([extended.status, extended.body.refund]).toEqual([200, "updated"]);
	expect((await x.resolve(token)).body.refund).toBe("unchanged");
	expect(await openRefund(x, "r")).toBeUndefined();
	// The clearing write books the held decision over the claim it now covers.
	x.showReceipt();
	expect((await x.admin("reconcile")).status).toBe(200);
	const row = x.t.orderRow();
	expect([row.refundedAmountMinor, row.pendingRefundAmountMinor]).toEqual([25, 0]);
	expect(x.t.ledger().discrepancy).toBeUndefined();
});

for (const nativeFirst of [false, true])
	for (const rotate of [false, true]) {
		it(`block-held extension native before growth=${nativeFirst}, rotate before submit=${rotate}`, async () => {
			const x = await paidOrder({ paidMinor: 200 });
			const raise = async (amountMinor: number) => {
				vi.spyOn(x.fake, "fetchOrder").mockRejectedValueOnce(
					new PaymentProviderError("fake", "retained pending claim", {
						discrepancy: true,
						evidence: [{ source: "list", operation: refund("r", amountMinor, "pending") }],
					}),
				);
				await x.admin("reconcile");
			};
			const resolve = (generation?: string) =>
				x.admin("resolve-refund", { refundId: "r", generation, settledAmount: sar(25) });
			await raise(125);
			expect((await resolve()).status).toBe(200);
			vi.spyOn(x.fake, "fetchRefund").mockResolvedValue(refund("r", 25));
			const native = () => x.admin("verify-refunds", { refundIds: ["r"] });
			if (nativeFirst) expect((await native()).status).toBe(200);
			await raise(400);
			if (!nativeFirst) expect((await native()).status).toBe(200);
			const stale = await resolve("old");
			expect(stale.body.code).toBe("DECISION_STALE");
			let token = (stale.body.scope as { generation: string }).generation;
			if (rotate) {
				await raise(400);
				const changed = await resolve(token);
				expect(changed.body.code).toBe("DECISION_STALE");
				token = (changed.body.scope as { generation: string }).generation;
			}
			expect((await resolve(token)).status).toBe(200);
			const base = x.gateway.snapshot(x.id);
			vi.spyOn(x.fake, "fetchOrder").mockResolvedValue({
				...base,
				refundedAmountMinor: 25,
				operations: [...(base.operations ?? []), refund("r", 25)],
			});
			expect((await x.admin("reconcile")).status).toBe(200);
			expect((await resolve(token)).body.refund).toBe("unchanged");
			expect(x.t.ledger().discrepancy).toBeUndefined();
			expect(x.t.ledger().refundDecisions).toHaveLength(2);
			expect([
				x.t.orderRow().refundedAmountMinor,
				x.t.orderRow().pendingRefundAmountMinor,
				x.t.callbacksOf("onRefunded").length,
			]).toEqual([25, 0, 1]);
		});
	}

/** A 5.00 capture whose next reads list refund `r` at 0.05 settled or pending, disputed. */
async function disputedFive(state: "succeeded" | "pending") {
	const order = await paidOrder({ paidMinor: 500 });
	const base = order.gateway.snapshot(order.id);
	vi.spyOn(order.fake, "fetchOrder").mockResolvedValue({
		...base,
		...(state === "succeeded" ? { refundedAmountMinor: 5 } : {}),
		operations: [...(base.operations ?? []), { ...refund("r", 5, state), disputed: true }],
	});
	expect((await order.admin("reconcile")).status).toBe(200);
	return order;
}

it("stores a frozen refund's settled figure as its floor, beside the provider's own report", async () => {
	// Stored `succeeded` is what the order books; the provider's report stays under `reported`.
	const order = await disputedFive("succeeded");
	const { t } = order;
	const stored = () =>
		(
			JSON.parse(String(t.orderRow().appliedOperations)) as {
				entries: Record<string, Record<string, unknown>>;
			}
		).entries;
	const key = Object.keys(stored()).find((k) => k.endsWith(":refunded:r")) ?? "";
	const sumStored = () =>
		Object.values(stored()).reduce(
			(sum, entry) =>
				sum + ((entry.succeeded as { amountMinor?: number } | undefined)?.amountMinor ?? 0),
			0,
		);
	expect(t.orderRow().refundedAmountMinor).toBe(0);
	expect(t.orderRow().pendingRefundAmountMinor).toBe(5);
	expect(stored()[key]?.succeeded).toBeUndefined();
	expect(stored()[key]?.reported).toEqual({ succeeded: { amountMinor: 5 } });
	expect(sumStored()).toBe(0);
	const entry = t.ledger().entries[key];
	expect(entry?.kind === "refunded" ? entry.succeeded?.amountMinor : undefined).toBe(5);
	// The operator confirms the 5 settled: the floor is 5, and the stored figure follows it.
	const decided = await order.admin("resolve-refund", {
		refundId: "r",
		settledAmount: sar("0.05"),
		generation: (await openRefund(order, "r"))?.generation,
	});
	expect(decided.status).toBe(200);
	expect(t.orderRow().refundedAmountMinor).toBe(5);
	expect(stored()[key]?.succeeded).toEqual({ amountMinor: 5 });
	expect(stored()[key]?.reported).toBeUndefined();
	expect(sumStored()).toBe(5);
});

it("names every disputed refund and its generation on the 409 a dispute raises", async () => {
	// A dispute alone blocks new refunds while the order's `discrepancy` is null.
	const order = await disputedFive("pending");
	expect((await order.admin()).body.discrepancy).toBeNull();
	const generation = (await openRefund(order, "r"))?.disputed?.generation;
	expect(generation).toBeTruthy();
	const refused = await order.admin("refund", {
		merchantRefundId: "blocked",
		totalAmount: sar("1.00"),
	});
	expect([refused.status, refused.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
	expect(refused.body.disputedRefunds).toEqual([{ refundId: "r", generation }]);
});
