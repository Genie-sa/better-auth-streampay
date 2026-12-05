import { describe, expect, it, vi } from "vitest";
import { identityRefusal, PaymentProviderError } from "../../../src/payments/core/errors";
import type {
	PaymentMoneyOperation,
	PaymentOrderOpenRefund,
	PaymentOrderState,
} from "../../../src/payments/core/types";
import {
	countedMoney,
	joinEvidence,
	observationEvidence,
	passVerdict,
	refundCapacity,
	retainedRequestFacts,
} from "../../../src/payments/plugins/discrepancy";
import { type Discrepancy, readLedger, writeLedger } from "../../../src/payments/plugins/ledger";
import { type OrderRecord, refundableMinor } from "../../../src/payments/plugins/order";
import { judgePassReads, reconcileOrder } from "../../../src/payments/plugins/reconcile";
import type { TapRefund } from "../../../src/payments/providers/tap/types";
import {
	type AdminAction,
	captureConflict,
	deferred,
	type Instance,
	lostRefundCommand,
	makeInstance,
	sar,
	settledCheckout,
	silentLogger,
} from "../_harness";
import { moyasarApi, moyasarOrder } from "../_moyasar-api";
import { tapOrder } from "../_tap-api";
import { silentContext } from "../providers/moyasar/helpers";
import { refundFixture, withOwnKey } from "../providers/tap/helpers";

type RefundState = NonNullable<PaymentMoneyOperation["state"]>;
const refund = (
	id: string,
	amountMinor: number,
	state: RefundState = "succeeded",
): PaymentMoneyOperation => ({ id, kind: "refunded", currency: "SAR", amountMinor, state });
const receipt = (amountMinor: number, state: RefundState = "succeeded") =>
	refund("receipt", amountMinor, state);
const rowOf = (t: Instance) => t.orderRow() as unknown as OrderRecord;
const blockOf = (t: Instance) => t.ledger().discrepancy;

/** The audit fields these tests read from a `resolve-discrepancy` answer. */
type Audit = { unexplained: unknown; refunds: Array<{ refundId: string }>; covered?: boolean };

/** A fake-gateway order settled through the return redirect, with its provider operations at hand. */
async function settled(options?: Parameters<typeof makeInstance>[0]) {
	const t = await makeInstance(options);
	const { providerOrderId: id } = await settledCheckout(t);
	const admin = (action?: AdminAction, body?: Record<string, unknown>) => t.admin(id, action, body);
	return { t, id, admin, ops: t.gateway.order(id).operations };
}

/**
 * A settled order whose order and refund reads the test answers: `statement` builds an order read,
 * `show` answers every order read with one and runs a reconciliation pass directly.
 */
async function reads() {
	const { t, id, admin } = await settled();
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
	const fetch = vi.spyOn(t.fake, "fetchOrder");
	const detail = vi.spyOn(t.fake, "fetchRefund");
	const pass = () => reconcileOrder(ctx, { callbacks: undefined }, t.fake, row(), id);
	async function show(...operations: PaymentMoneyOperation[]) {
		fetch.mockResolvedValue(statement(...operations));
		await pass();
	}
	const open = async (refundId = "receipt") =>
		((await admin()).body.openRefunds as PaymentOrderOpenRefund[] | undefined)?.find(
			(candidate) => candidate.refundId === refundId,
		);
	return {
		t,
		id,
		admin,
		row,
		ledger: () => t.ledger(),
		snapshot: () => t.gateway.snapshot(id),
		statement,
		fetch,
		detail,
		pass,
		show,
		open,
		verify: (refundId: string) => admin("verify-refunds", { refundIds: [refundId] }),
		balances: () => [row().refundedAmountMinor, row().pendingRefundAmountMinor ?? 0],
	};
}

type TapAdminOrder = {
	openRefunds: Array<{ refundId: string; reservedMinor: number }>;
	discrepancy?: { generation: string; unexplained?: unknown } | null;
};

/**
 * A Tap order with a 3.00 dashboard refund reserved as pending and a lost 2.00 refund command whose
 * refund landed, so the next refresh runs the command's lookup inline. In that refresh the second
 * charge read shows the charge uncaptured and the dashboard refund REFUNDED, later charge reads omit
 * it, and its own GET fails. `list.show` decides what each list call shows of the dashboard refund.
 */
async function lookupSeesDashboardRefund(listedWhenReserved: boolean) {
	const { api, t, id, admin } = await tapOrder();
	const client = api.provider.client;
	const refresh = () =>
		t.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: t.user });
	const view = async () => (await admin()).body as unknown as TapAdminOrder;
	const dashboard = api.refundOnProvider(3, {});
	dashboard.status = "PENDING";
	const dashboardId = String(dashboard.id);
	const list = {
		calls: 0,
		show: (row: TapRefund, _call: number): TapRefund | undefined =>
			listedWhenReserved ? row : undefined,
	};
	const realList = client.listRefunds.bind(client);
	vi.spyOn(client, "listRefunds").mockImplementation(async (body) => {
		const page = await realList(body);
		list.calls += 1;
		const own = page.refunds.find((row) => row.id === dashboardId);
		const shown = own ? list.show(own, list.calls) : undefined;
		const rows = page.refunds.filter((row) => row.id !== dashboardId);
		return { ...page, refunds: shown ? [...rows, shown] : rows };
	});
	await refresh();
	const reservedOf = async () =>
		(await view()).openRefunds.find((open) => open.refundId === dashboardId)?.reservedMinor ?? 0;
	expect(await reservedOf()).toBe(300);
	let reference: Record<string, unknown> = {};
	api.onRefund = (body) => {
		reference = body.reference as Record<string, unknown>;
		throw new Error("lost reply");
	};
	await admin("refund", { totalAmount: sar(200), merchantRefundId: "lost" });
	api.onRefund = null;
	api.refundOnProvider(2, reference);
	list.calls = 0;
	const realCharge = client.retrieveCharge.bind(client);
	let chargeReads = 0;
	const charges = vi.spyOn(client, "retrieveCharge").mockImplementation(async (chargeId) => {
		const body = await realCharge(chargeId);
		chargeReads += 1;
		if (chargeReads === 1) return body;
		const entries = (body.refunds?.refund ?? []).flatMap((item) =>
			item.id !== dashboardId ? [item] : chargeReads === 2 ? [{ ...item, status: "REFUNDED" }] : [],
		);
		return {
			...body,
			...(chargeReads === 2 ? { status: "INITIATED" } : {}),
			refunds: { refund: entries },
		};
	});
	const realRefund = client.retrieveRefund.bind(client);
	const details = vi.spyOn(client, "retrieveRefund").mockImplementation(async (refundId) => {
		if (refundId === dashboardId) throw new Error("detail temporarily unavailable");
		return realRefund(refundId);
	});
	const lookup = vi.spyOn(api.provider, "findRefund");
	return {
		refresh,
		list,
		lookupIncomplete: async () => (await lookup.mock.results[0]?.value)?.order?.incomplete,
		/** The 3.00 stays reserved and held through a clean pass, until the operator lifts the hold. */
		async expectHeldUntilLifted() {
			expect(await reservedOf()).toBe(300);
			const held = await view();
			expect(held.discrepancy?.unexplained).toMatchObject({ refunds: { unexplainedMinor: 300 } });
			charges.mockRestore();
			details.mockRestore();
			dashboard.status = "REFUNDED";
			list.show = (row) => row;
			await refresh();
			const clean = await view();
			expect(clean.discrepancy?.generation).toBe(held.discrepancy?.generation);
			const lifted = await admin("resolve-discrepancy", {
				generation: clean.discrepancy?.generation,
				reason: "refund confirmed settled",
			});
			expect(lifted.status).toBe(200);
			expect((await view()).discrepancy ?? undefined).toBeUndefined();
		},
	};
}

/** A Tap order blocked by a typed error's unexplained 1.00, with its order read under test control. */
async function heldTapOrder() {
	const { api, t, admin } = await tapOrder();
	const read = api.provider.fetchOrder.bind(api.provider);
	const fetch = vi.spyOn(api.provider, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("tap", "one unreadable refund", {
			unexplained: { refundMinor: 100 },
		}),
	);
	expect((await admin("reconcile")).status).toBe(409);
	const generation = blockOf(t)?.generation;
	if (!generation) throw new Error("no block");
	return { t, admin, read, fetch, generation };
}

it("below the capacity the block stands until an operator lifts it, with an audit", async () => {
	// x really settled 20.00, but its own record and the order's list once said 100.00. The other
	// refunds leave 30.00, so a read of 20.00 could be an older record of a refund that took all of it.
	const { t, id, admin, ops } = await settled();
	const retry = { merchantRefundId: "retry", totalAmount: sar(2000) };
	ops.push(
		refund("x", 2000),
		refund("a", 3000),
		refund("b", 2000),
		refund("c", 1000),
		refund("d", 1000),
	);
	const corrupt = (o: PaymentMoneyOperation) => (o.id === "x" ? { ...o, amountMinor: 10000 } : o);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: (s.operations ?? []).map(corrupt),
		refundedAmountMinor: 17000,
	}));
	const fetchRefund = t.fake.fetchRefund?.bind(t.fake);
	if (!fetchRefund) throw new Error("the fake provider reads refunds");
	vi.spyOn(t.fake, "fetchRefund").mockImplementationOnce(async (...args) =>
		corrupt(await fetchRefund(...args)),
	);
	expect((await t.webhook({ type: "refund", orderId: id, refundId: "x" })).status).not.toBe(200);
	expect(blockOf(t)?.refundEvidence?.x).toEqual({
		detail: { state: "succeeded", amountMinor: 10000 },
		list: { state: "succeeded", amountMinor: 10000 },
	});
	expect((await admin("reconcile")).status).toBe(200);
	expect((await admin("reconcile")).status).toBe(200);
	const generation = blockOf(t)?.generation;
	expect(generation).toEqual(expect.any(String));
	expect((await admin("refund", retry)).body.code).toBe("PROVIDER_DISCREPANCY");
	const lifted = await admin("resolve-discrepancy", {
		generation,
		reason: "Provider support confirmed x is 20.00",
	});
	expect(lifted.status, JSON.stringify(lifted.body)).toBe(200);
	expect(lifted.body.resolution).toMatchObject({
		generation,
		reason: "Provider support confirmed x is 20.00",
		refunds: [
			{
				refundId: "x",
				retained: {
					detail: { state: "succeeded", amountMinor: 10000 },
					list: { state: "succeeded", amountMinor: 10000 },
				},
				read: { state: "succeeded", amountMinor: 2000 },
			},
		],
		voids: [],
	});
	expect(blockOf(t)).toBeUndefined();
	expect([rowOf(t).refundedAmountMinor, refundableMinor(rowOf(t))]).toEqual([9000, 1000]);
	const order = (lifted.body.order as { discrepancyResolutions: unknown[] }).discrepancyResolutions;
	expect(order).toHaveLength(1);
	expect(t.ledger().discrepancyResolutions).toHaveLength(1);
	expect((await admin("resolve-discrepancy", { generation, reason: "again" })).body.code).toBe(
		"DISCREPANCY_NOT_FOUND",
	);
	expect((await admin("refund", { ...retry, totalAmount: sar(1000) })).status).toBe(200);
});

it("the operator exit keeps every open request the block retained and moves no money", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("x", 2000), refund("a", 3000), refund("p", 3000, "pending"));
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: (s.operations ?? []).map((o) => (o.id === "x" ? { ...o, amountMinor: 10000 } : o)),
		refundedAmountMinor: 13000,
	}));
	expect((await admin("reconcile")).status).toBe(409);
	// p's record now answers an older, smaller request: a valid read that covers nothing retained.
	ops.splice(-1, 1, refund("p", 1000, "pending"));
	expect((await admin("reconcile")).status).toBe(200);
	const generation = blockOf(t)?.generation;
	expect(generation).toEqual(expect.any(String));
	const lifted = await admin("resolve-discrepancy", { generation, reason: "x confirmed at 20.00" });
	expect(lifted.status, JSON.stringify(lifted.body)).toBe(200);
	expect((lifted.body.resolution as Audit).refunds.map((r) => r.refundId)).toEqual(["p", "x"]);
	// p keeps its 3,000 reserved; only what the reads show is booked.
	expect([
		rowOf(t).refundedAmountMinor,
		rowOf(t).pendingRefundAmountMinor,
		refundableMinor(rowOf(t)),
	]).toEqual([5000, 3000, 2000]);
});

it("the operator exit answers 404 without a block and 409 for a stale generation or an unusable read", async () => {
	const { t, id, admin, ops } = await settled();
	const exit = (generation: string, reason = "r") =>
		admin("resolve-discrepancy", { generation, reason });
	expect((await exit("none")).status).toBe(404);
	ops.push(refund("x", 11000));
	expect((await admin("reconcile")).status).toBe(409);
	const generation = String(blockOf(t)?.generation);
	const stale = await exit("older");
	expect([stale.status, stale.body.code]).toEqual([409, "DISCREPANCY_CHANGED"]);
	// The fresh read is incomplete: nothing it omits can be audited.
	ops.splice(-1, 1, refund("x", 4000));
	t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "refund page unavailable" }));
	const partial = await exit(generation);
	expect([partial.status, partial.body.code]).toEqual([409, "DISCREPANCY_UNRESOLVED"]);
	// The fresh read still does not add up: it raises a newer block and lifts nothing.
	ops.splice(-1, 1, refund("x", 12000));
	const inconsistent = await exit(generation);
	expect([inconsistent.status, inconsistent.body.code]).toEqual([409, "DISCREPANCY_UNRESOLVED"]);
	expect(blockOf(t)?.generation).not.toBe(generation);
	// The order books x settled at 4,000 from the partial read, and the complete read no longer shows
	// it, so that pass raises the unshown-refund hold under a newer generation; x cannot be verified.
	const newer = String(blockOf(t)?.generation);
	ops.splice(-1, 1);
	const moved = await exit(newer);
	expect([moved.status, moved.body.code]).toEqual([409, "DISCREPANCY_CHANGED"]);
	expect(blockOf(t)?.unshown?.refundIds).toEqual(["x"]);
	const unread = await exit(String(blockOf(t)?.generation));
	expect([unread.status, unread.body.code]).toEqual([409, "DISCREPANCY_UNRESOLVED"]);
	expect(unread.body.message).toMatch(/could not verify x/);
	expect(t.ledger().discrepancyResolutions).toBeUndefined();
	// Buyers and missing reasons are refused before anything is read.
	const buyer = await t.http("POST", `/gcc-payments/admin/orders/${id}/resolve-discrepancy`, {
		headers: t.user,
		body: { generation: newer, reason: "r" },
	});
	expect(buyer.status).toBe(403);
	expect((await exit(newer, "  ")).status).toBe(400);
});

it("has an operator path when a rejected success exceeds a confirmed final settlement", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("x", 8000, "pending"), refund("other", 6000));
	expect((await admin("reconcile")).status).toBe(409);
	ops.splice(-2, 1, refund("x", 7000));
	expect((await admin("reconcile")).status).toBe(409);
	ops.splice(-2, 1, refund("x", 4000));
	const lift = () =>
		admin("resolve-discrepancy", {
			generation: blockOf(t)?.generation,
			reason: "Provider confirmed 40.00 final",
		});
	const first = await lift();
	const decide = await admin("resolve-refund", { refundId: "x", settledAmount: sar(4000) });
	const second = await lift();
	expect(!blockOf(t), JSON.stringify([first.body.code, decide.body.code, second.body.code])).toBe(
		true,
	);
	// The decision is held on the block although a rejected read claimed 7,000, and the clearing
	// write applies it: x final at 4,000, its remaining 4,000 released.
	expect(decide.status).toBe(200);
	const x = Object.values(t.ledger().entries).find((e) => e.id === "x");
	expect(x).toMatchObject({ money: { decision: { settledMinor: 4000 } } });
	const row = rowOf(t);
	expect([row.refundedAmountMinor, row.pendingRefundAmountMinor, refundableMinor(row)]).toEqual([
		10000, 0, 0,
	]);
});

it.each([
	true,
	false,
])("a covering lift preserves attainable holds (rejected total matches its rows: %s)", async (matching) => {
	const { t, admin, ops } = await settled();
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 2000,
		incomplete: "missing page",
	}));
	expect((await admin("reconcile")).status).toBe(200);
	ops.push(refund("x", 11000));
	if (!matching) t.gateway.snapshotOverrides.push((s) => ({ ...s, refundedAmountMinor: 0 }));
	expect((await admin("reconcile")).status).toBe(409);
	// The 2,000 is held by the block; the impossible rejected total adds nothing to it (it lists what
	// it totals, or contradicts itself), so the requirement stays attainable.
	expect(blockOf(t)?.unexplained?.refunds?.requiredMinor).toBe(2000);
	ops.splice(-1, 1, refund("x", 2000));
	const lifted = await admin("resolve-discrepancy", {
		generation: blockOf(t)?.generation,
		reason: "support confirmed x",
	});
	expect(lifted.status).toBe(200);
	expect(rowOf(t).refundedAmountMinor).toBe(2000);
	expect((lifted.body.resolution as Audit).unexplained).toEqual({
		refunds: { requiredMinor: 2000, countedMinor: 2000 },
	});
	expect((lifted.body.resolution as Audit).refunds.map((r) => r.refundId)).toEqual(["x"]);
	expect(blockOf(t)).toBeUndefined();
});

it("an operator call for an obsolete generation leaves the replacement to its own pass", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("x", 11000));
	expect((await admin("reconcile")).status).toBe(409);
	const generation = blockOf(t)?.generation;
	const started = deferred();
	const resume = deferred();
	const original = t.fake.fetchOrder.bind(t.fake);
	ops.splice(-1, 1, refund("x", 10000));
	vi.spyOn(t.fake, "fetchOrder").mockImplementationOnce(async (...args) => {
		const snapshot = await original(...args);
		started.resolve();
		await resume.promise;
		return snapshot;
	});
	const lift = admin("resolve-discrepancy", { generation, reason: "checked first generation" });
	await started.promise;
	let replacement: string | undefined;
	try {
		ops.splice(-1, 1, refund("x", 12000));
		expect((await admin("reconcile")).status).toBe(409);
		replacement = blockOf(t)?.generation;
		expect(replacement).not.toBe(generation);
		ops.splice(-1, 1, refund("x", 10000));
	} finally {
		resume.resolve();
	}
	const result = await lift;
	expect({ code: result.body.code, standing: blockOf(t)?.generation }).toEqual({
		code: "DISCREPANCY_CHANGED",
		standing: replacement,
	});
});

it("a verified sibling failure cannot lower the capacity as an open request", async () => {
	const { t, admin, ops } = await settled({ fake: { without: ["fetchRefund"] } });
	ops.push(refund("y", 9000, "failed"));
	expect((await admin("reconcile")).status).toBe(200);
	// A rejected observation preserved x's larger success. It did not book it.
	ops.push(refund("x", 7000));
	t.gateway.snapshotOverrides.push((s) => ({ ...s, capturedAmountMinor: 10001 }));
	expect((await admin("reconcile")).status).toBe(409);
	expect(blockOf(t)?.refundEvidence?.x?.list?.amountMinor).toBe(7000);
	// One coherent earlier snapshot, before y failed and before x finished settling.
	ops.splice(-2, 2, refund("y", 9000, "pending"), refund("x", 1000));
	expect((await admin("reconcile")).status).toBe(200);
	expect({ blocked: !!blockOf(t), available: refundableMinor(rowOf(t)) }).toSatisfy(
		(s: { blocked: boolean; available: number }) => s.blocked || s.available <= 3000,
	);
});

it("a rejected success waived on an order cannot erase its previous open request", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("x", 3000, "pending"), refund("y", 9000, "pending"));
	expect((await admin("reconcile")).status).toBe(409);
	ops.splice(-2, 1, refund("x", 9000));
	expect((await admin("reconcile")).status).toBe(409);
	ops.splice(-2, 2, refund("x", 500), refund("y", 9000, "failed"));
	const res = await admin("resolve-discrepancy", {
		generation: blockOf(t)?.generation,
		reason: "Support confirms 5.00 settled so far",
	});
	expect(res.status).toBe(200);
	const row = rowOf(t);
	expect([row.refundedAmountMinor, row.pendingRefundAmountMinor, refundableMinor(row)]).toEqual([
		500, 2500, 7000,
	]);
});

it("lifting a discrepancy preserves an unrelated command until its operator resolves it", async () => {
	const order = await lostRefundCommand({
		refundMinor: 2000,
		merchantRefundId: "ours",
		age: false,
	});
	const { t, admin } = order;
	const ops = order.gateway.order(order.id).operations;
	ops.push(refund("external", 11000));
	expect((await admin("reconcile")).status).toBe(409);
	ops.splice(-1, 1, refund("external", 1000));
	expect(
		(
			await admin("resolve-discrepancy", {
				generation: blockOf(t)?.generation,
				reason: "support confirmed external refund",
			})
		).status,
	).toBe(200);
	expect(refundableMinor(rowOf(t))).toBe(7000);
	t.ageCommands(order.ref);
	expect((await order.resolve("not_applied")).status).toBe(200);
	expect(refundableMinor(rowOf(t))).toBe(9000);
	expect(order.gateway.callsOf("refund")).toHaveLength(1);
});

it("a typed error's unexplained money is held until the operator lifts it", async () => {
	const { t, id, admin } = await settled();
	const error = new PaymentProviderError("fake", "a settled payment with an unreadable ID", {
		unexplained: { refundMinor: 300, voidMinor: 0 },
	});
	expect([error.discrepancy, error.unexplained]).toEqual([true, { refundMinor: 300 }]);
	vi.spyOn(t.fake, "fetchOrder").mockRejectedValueOnce(error);
	expect((await admin("reconcile")).status).toBe(409);
	expect(blockOf(t)?.unexplained?.refunds).toMatchObject({
		requiredMinor: 300,
		unexplainedMinor: 300,
	});
	// A coherent read from before the refund cannot disprove it.
	expect((await admin("reconcile")).status).toBe(200);
	expect(blockOf(t)).toBeDefined();
	expect(refundableMinor(rowOf(t))).toBe(9700);
	// The corrected read lists the refund and books it, but only the operator lifts the hold.
	t.gateway.order(id).operations.push(refund("readable", 300));
	expect((await admin("reconcile")).status).toBe(200);
	expect(blockOf(t)?.unexplained?.refunds?.requiredMinor).toBe(300);
	const lifted = await admin("resolve-discrepancy", {
		generation: blockOf(t)?.generation,
		reason: "the readable refund is the unnamed 300",
	});
	expect(lifted.status).toBe(200);
	expect(blockOf(t)).toBeUndefined();
	expect(refundableMinor(rowOf(t))).toBe(9700);
});

it("a requirement above the order ceiling stands until the operator lifts it, and the audit waives it", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("booked", 6000));
	expect((await admin("reconcile")).status).toBe(200);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((o) => o.kind !== "refunded") ?? [],
		refundedAmountMinor: 6000,
		incomplete: "refund list failed",
	}));
	expect((await admin("reconcile")).status).toBe(200);
	// The read cannot say whether its 6,000 is the booked refund: 6,000 booked + 6,000 required.
	expect(blockOf(t)?.unexplained?.refunds?.requiredMinor).toBe(12000);
	expect((await admin("reconcile")).status).toBe(200);
	expect(blockOf(t)).toBeDefined();
	const lift = await admin("resolve-discrepancy", {
		generation: blockOf(t)?.generation,
		reason: "support confirmed only the booked refund",
	});
	expect([lift.status, lift.body.outcome, (lift.body.resolution as Audit).unexplained]).toEqual([
		200,
		"lifted",
		{ refunds: { requiredMinor: 12000, countedMinor: 6000 } },
	]);
	expect(refundableMinor(rowOf(t))).toBe(4000);
});

it("a fully covered pass under the operator option is an ordinary clear, labelled as one", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("x", 11000));
	expect((await admin("reconcile")).status).toBe(409);
	ops.splice(-1, 1, refund("x", 11000, "failed"));
	const res = await admin("resolve-discrepancy", {
		generation: blockOf(t)?.generation,
		reason: "checked",
	});
	const audit = res.body.resolution as Audit;
	expect([res.status, res.body.outcome, audit.covered]).toEqual([200, "covered", true]);
	expect([audit.refunds, audit.unexplained]).toEqual([[], {}]);
	expect(blockOf(t)).toBeUndefined();
});

it("a lift whose block an ordinary reconciliation cleared meanwhile answers 404", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("x", 11000));
	expect((await admin("reconcile")).status).toBe(409);
	const generation = blockOf(t)?.generation;
	ops.splice(-1, 1, refund("x", 1000));
	const started = deferred();
	const resume = deferred();
	const original = t.fake.fetchOrder.bind(t.fake);
	vi.spyOn(t.fake, "fetchOrder").mockImplementationOnce(async (...args) => {
		started.resolve();
		await resume.promise;
		return original(...args);
	});
	const lift = admin("resolve-discrepancy", { generation, reason: "checking" });
	await started.promise;
	try {
		ops.splice(-1, 1, refund("x", 11000, "failed"));
		expect((await admin("reconcile")).status).toBe(200);
		expect(blockOf(t)).toBeUndefined();
	} finally {
		resume.resolve();
	}
	const result = await lift;
	expect([result.status, result.body.code]).toEqual([404, "DISCREPANCY_NOT_FOUND"]);
	expect(t.ledger().discrepancyResolutions).toBeUndefined();
});

it("resolves a refund whose disputed detail success is kept only on the block, then lifts", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("other", 6000));
	expect((await admin("reconcile")).status).toBe(200);
	expect(rowOf(t).refundedAmountMinor).toBe(6000);
	// A rejected read: re_1 listed pending at 5,000 and its detail succeeded at 8,000 (6,000 + 8,000
	// is more than the 10,000 capture). Nothing is booked for re_1.
	t.gateway.fetchFailure = new PaymentProviderError("fake", "refunds exceed capture", {
		discrepancy: true,
		refundIds: ["re_1"],
		evidence: [
			{ source: "list", operation: refund("re_1", 5000, "pending") },
			{ source: "detail", operation: refund("re_1", 8000) },
		],
	});
	await admin("reconcile");
	t.gateway.fetchFailure = null;
	const generation = blockOf(t)?.generation;
	expect(generation).toBeDefined();
	expect(rowOf(t).refundedAmountMinor).toBe(6000);
	// Support confirms re_1 settled for 3,000, final; the provider now shows it.
	ops.push(refund("re_1", 3000));
	const decided = await admin("resolve-refund", { refundId: "re_1", settledAmount: sar(3000) });
	// Judged against the open request and the booked money only: 3,000 settled, nothing booked to
	// release, and the decision is held on the block for the clearing write.
	expect([decided.status, decided.body.code]).toEqual([200, undefined]);
	expect(decided.body).toMatchObject({ settledAmountMinor: 3000, releasedAmountMinor: 0 });
	expect(blockOf(t)?.refundEvidence?.re_1).toMatchObject({ finalSettled: 3000 });
	const lifted = await admin("resolve-discrepancy", {
		generation,
		reason: "support confirmed re_1 final at 30.00",
	});
	expect([lifted.status, lifted.body.outcome]).toEqual([200, "lifted"]);
	expect(blockOf(t)).toBeUndefined();
	expect([rowOf(t).refundedAmountMinor, refundableMinor(rowOf(t))]).toEqual([9000, 1000]);
});

it("acknowledging 125 leaves a later increase on the same native ID subject to checking", async () => {
	const x = await reads();
	x.fetch.mockResolvedValueOnce(x.statement(receipt(125))).mockResolvedValue(x.statement());
	await x.pass();
	await x.pass();
	const generation = x.ledger().discrepancy?.generation;
	expect(generation).toBeDefined();
	const lift = await x.admin("resolve-discrepancy", { generation, reason: "verified 125" });
	expect(lift.status).toBe(200);
	x.fetch.mockResolvedValueOnce(x.statement(receipt(250))).mockResolvedValue(x.statement());
	await x.pass();
	await x.pass();
	expect(x.row().refundedAmountMinor).toBe(250);
	expect(x.ledger().discrepancy?.unshown?.refundIds ?? []).toContain("receipt");
});

it("the lift keeps the unreviewed excess blocked in its own write", async () => {
	const x = await reads();
	await x.show(receipt(125));
	await x.show();
	const generation = x.ledger().discrepancy?.generation;
	expect(generation).toBeDefined();
	const started = deferred();
	const finish = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await finish.promise;
		return x.statement();
	});
	const lift = x.admin("resolve-discrepancy", { generation, reason: "checked 125" });
	await started.promise;
	x.detail.mockResolvedValue(receipt(250));
	expect((await x.verify("receipt")).status).toBe(200);
	expect(x.balances()[0]).toBe(250);
	finish.resolve();
	expect((await lift).status).toBe(200);
	expect(x.ledger().discrepancy?.unshown?.refundIds ?? []).toContain("receipt");
});

it("a lift that finds a different missing ID records it under a new generation", async () => {
	const x = await reads();
	const sibling = refund("sibling", 75);
	x.fetch.mockResolvedValueOnce(x.statement(receipt(125), sibling));
	x.fetch.mockResolvedValue(x.statement(sibling));
	await x.pass();
	await x.pass();
	const held = x.ledger().discrepancy;
	expect(held?.unshown?.refundIds).toEqual(["receipt"]);
	x.fetch.mockResolvedValue(x.statement());
	const lift = await x.admin("resolve-discrepancy", {
		generation: held?.generation,
		reason: "checked receipt",
	});
	expect(lift.status).toBe(200);
	const next = x.ledger().discrepancy;
	expect(next?.generation).not.toBe(held?.generation);
	expect(next?.unshown?.refundIds).toEqual(["sibling"]);
});

it("an operator lifting a missing sibling does not settle a different refund's dispute", async () => {
	const x = await reads();
	await x.show(refund("sibling", 50));
	await x.show();
	const generation = x.ledger().discrepancy?.generation;
	x.detail.mockResolvedValue(receipt(125));
	await x.show({ ...receipt(125, "pending"), disputed: true });
	expect((await x.open())?.disputed).toBeDefined();
	expect(x.balances()).toEqual([50, 125]);
	x.fetch.mockResolvedValue(x.statement());
	x.detail.mockResolvedValue(receipt(125, "pending"));
	expect(
		(await x.admin("resolve-discrepancy", { generation, reason: "confirmed sibling only" })).status,
	).toBe(200);
	expect(x.balances()).toEqual([50, 125]);
});

it.each([
	"limit",
	"gap",
] as const)("an operator lift on a read with incompleteKind %s", async (kind) => {
	const { t, admin, read, fetch, generation } = await heldTapOrder();
	const reason = "the charge has more than 1000 refunds, more than one read covers";
	fetch.mockImplementation(async (...args) => ({
		...(await read(...args)),
		incomplete: reason,
		incompleteKind: kind,
	}));
	// A bounded read never clears the block by ordinary proof.
	await admin("reconcile");
	expect(blockOf(t)).toBeDefined();
	const lift = await admin("resolve-discrepancy", { generation, reason: "checked" });
	const ledger = t.ledger();
	if (kind === "limit") {
		expect(lift.status).toBe(200);
		expect(ledger.discrepancy).toBeUndefined();
		expect(ledger.discrepancyResolutions?.at(-1)).toMatchObject({
			generation,
			reason: "checked",
			partialRead: reason,
		});
		expect(ledger.discrepancyResolutions?.at(-1)).not.toHaveProperty("covered");
	} else {
		expect(lift.status).toBe(409);
		expect(ledger.discrepancy?.generation).toBe(generation);
		expect(ledger.discrepancyResolutions ?? []).toHaveLength(0);
	}
});

it("an incomplete read with no kind counts as a gap for the lift", async () => {
	const { t, admin, read, fetch, generation } = await heldTapOrder();
	fetch.mockImplementation(async (...args) => ({
		...(await read(...args)),
		incomplete: "a custom adapter's reason",
	}));
	const lift = await admin("resolve-discrepancy", { generation, reason: "checked" });
	expect(lift.status).toBe(409);
	expect(blockOf(t)?.generation).toBe(generation);
});

it("UNSHOWN_OPPOSED: the reservation stands, a clean pass leaves the hold, and the operator lifts it", async () => {
	const run = await lookupSeesDashboardRefund(false);
	// Only the lookup's list read (the second of the refresh) shows the dashboard refund, FAILED.
	run.list.show = (row, call) => (call === 2 ? { ...row, status: "FAILED" } : undefined);
	expect((await run.refresh()).status).toBe(200);
	expect(await run.lookupIncomplete()).toContain("the charge read last does not show it");
	await run.expectHeldUntilLifted();
});

it("an UNSHOWN_SUCCESS hold stands through a clean pass until an operator lifts it", async () => {
	const run = await lookupSeesDashboardRefund(true);
	run.list.show = () => undefined;
	expect((await run.refresh()).status).toBe(200);
	expect(await run.lookupIncomplete()).toContain(
		"an earlier read of the charge showed it succeeded",
	);
	await run.expectHeldUntilLifted();
});

it("blocks on a booked refund Tap no longer shows, and the operator verifies and lifts it", async () => {
	const PHANTOM = "re_TS00A0000000000Fake0000000";
	const { api, t, admin } = await tapOrder();
	const refundReads = () =>
		api.requests.filter((call) => call.method === "GET" && /^\/v2\/refunds\//.test(call.path))
			.length;
	api.refundOnProvider(0.2);
	// A consistent lie (the charge and the list both show a refund Tap does not have) is corroborated,
	// so it books: the unshown-refund hold is what catches it later.
	let lying = true;
	const phantomEntry = { id: PHANTOM, amount: 0.1, currency: "SAR", status: "REFUNDED" };
	api.patch((charge) => {
		if (!lying) return;
		const refunds = charge.refunds as { refund?: unknown[] } | undefined;
		charge.refunds = { refund: [...(refunds?.refund ?? []), phantomEntry] };
	});
	const original = api.provider.client.listRefunds.bind(api.provider.client);
	vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (args) => {
		const page = await original(args);
		if (!lying) return page;
		const [template] = page.refunds;
		return {
			...page,
			refunds: [...page.refunds, { ...(template as TapRefund), id: PHANTOM, amount: 0.1 }],
		};
	});
	expect((await admin("reconcile")).status).toBe(200);
	expect(rowOf(t).refundedAmountMinor).toBe(30);
	lying = false;
	// Clean and complete: Tap answers 9997 for the phantom's own read, so the read is complete
	// without it, and the order books more settled refund money than Tap shows.
	expect((await admin("reconcile")).status).toBe(200);
	const block = blockOf(t);
	expect(block?.unshown).toMatchObject({ refundIds: [PHANTOM], shortfallMinor: 10 });
	expect(block?.reason).toMatch(/booked but not shown by the provider/);
	expect(block?.reason).toContain(PHANTOM);
	// Nothing is retracted, and refunds wait for the operator.
	expect(rowOf(t).refundedAmountMinor).toBe(30);
	const refused = await admin("refund", { merchantRefundId: "after", totalAmount: sar(100) });
	expect(refused.status).toBe(409);
	// A repeated identical read writes nothing new.
	const generation = block?.generation;
	expect((await admin("reconcile")).status).toBe(200);
	expect(blockOf(t)?.generation).toBe(generation);
	const shown = await admin();
	expect(
		(shown.body as { discrepancy?: { unshown?: unknown } }).discrepancy?.unshown,
	).toMatchObject({ refundIds: [PHANTOM], shortfallMinor: 10 });
	// The operator checks it: Tap does not know it.
	const verified = await admin("verify-refunds", { refundIds: [PHANTOM] });
	expect(verified.status).toBe(200);
	expect((verified.body as { refunds: Array<{ outcome: string }> }).refunds[0]?.outcome).toBe(
		"unreadable",
	);
	// The lift acknowledges it; the refund stays booked.
	const lifted = await admin("resolve-discrepancy", {
		generation,
		reason: "Tap does not know the refund",
	});
	expect(lifted.status, JSON.stringify(lifted.body)).toBe(200);
	expect((lifted.body as { resolution: { unshown?: unknown } }).resolution.unshown).toEqual({
		refundIds: [PHANTOM],
		shortfallMinor: 10,
	});
	expect(blockOf(t)).toBeUndefined();
	const acknowledged = Object.values(t.ledger().entries).find((entry) => entry.id === PHANTOM);
	expect(acknowledged).toMatchObject({
		money: { acknowledged: { resolution: expect.any(String), amountMinor: 10 } },
	});
	expect(rowOf(t).refundedAmountMinor).toBe(30);
	// Later reads raise nothing and spend no read on it.
	const before = refundReads();
	expect((await admin("reconcile")).status).toBe(200);
	expect(blockOf(t)).toBeUndefined();
	expect(refundReads()).toBe(before);
});

it("a Moyasar block on an impossible refunded amount stays until the operator lifts it", async () => {
	const { api, t, admin } = await moyasarOrder();
	// One corrupt read: refunded above the payment on a payment nothing refunded.
	api.patch((invoice) => {
		for (const payment of invoice.payments as Array<Record<string, unknown>>)
			payment.refunded = 1200;
	});
	expect((await admin("reconcile")).status).not.toBe(200);
	const generation = blockOf(t)?.generation;
	const [refundId] = blockOf(t)?.refundIds ?? [];
	expect(blockOf(t)?.refundEvidence?.[String(refundId)]).toEqual({
		list: { state: "succeeded", amountMinor: 1200 },
	});
	// Honest reads: a paid payment with nothing refunded answers its refund `unknown`/0 (it may still
	// land). The cap lowers the retained 1,200 to the payment's 1,000, which that read does not show.
	api.show("invoice-paid");
	expect((await admin("reconcile")).status).toBe(200);
	expect((await admin("reconcile")).status).toBe(200);
	expect(blockOf(t)?.generation).toBe(generation);
	const lifted = await admin("resolve-discrepancy", {
		generation,
		reason: "Moyasar confirmed no refund",
	});
	expect(lifted.status, JSON.stringify(lifted.body)).toBe(200);
	expect(lifted.body.resolution).toMatchObject({
		refunds: [
			{
				refundId,
				retained: { list: { state: "succeeded", amountMinor: 1200 } },
				read: { state: "unknown", amountMinor: 0 },
			},
		],
	});
	expect([blockOf(t), refundableMinor(rowOf(t))]).toEqual([undefined, 1000]);
});

it("requires a readable invoice before an unnamed Moyasar block clears", async () => {
	const { api, t, admin } = await moyasarOrder({ show: null });
	api.show("invoice-paid");
	api.patch((invoice) => {
		for (const p of invoice.payments as Array<Record<string, unknown>>) p.id = "unreadable";
	});
	expect((await admin("reconcile")).status).toBe(409);
	expect(blockOf(t)).toBeDefined();
	expect(blockOf(t)?.refundIds ?? []).toEqual([]);
	expect(
		(await admin("resolve-discrepancy", { generation: blockOf(t)?.generation, reason: "review" }))
			.body.code,
	).toBe("DISCREPANCY_UNRESOLVED");
	api.show("invoice-paid");
	expect((await admin("reconcile")).status).toBe(200);
	expect(blockOf(t)).toBeUndefined();
	expect(rowOf(t).capturedAmountMinor).toBe(1000);
});

it("an invoice-level contradiction before ID lookup leaves a usable operator exit", async () => {
	const { api, t, admin } = await moyasarOrder({ show: null });
	api.show("invoice-paid");
	api.patch((invoice) => {
		invoice.payments = [];
	});
	expect((await admin("verify-refunds", { refundIds: ["mistyped"] })).status).toBe(200);
	const block = blockOf(t);
	expect(block).toBeDefined();
	api.show("invoice-paid");
	const after = await admin("resolve-discrepancy", {
		generation: block?.generation,
		reason: "corrected invoice confirmed",
	});
	expect(after.status).toBe(200);
});

it("can resolve a held Tap order after all refund details are healthy beyond the per-pass read cap", async () => {
	const { api, t, admin } = await tapOrder();
	for (let i = 0; i < 26; i++) {
		const item = api.refundOnProvider(0.1);
		delete item.live_mode;
	}
	let first = true;
	api.patch((c) => {
		if (!first) return;
		const rows = c.refunds as { refund: Array<Record<string, unknown>> };
		rows.refund = [{ ...rows.refund[0], id: "re_bad.id" }];
	});
	vi.spyOn(api.provider.client, "listRefunds").mockRejectedValueOnce(new Error("unavailable"));
	expect((await admin("reconcile")).status).toBe(200);
	expect(blockOf(t)?.unexplained?.refunds?.requiredMinor).toBe(10);
	first = false;
	// Settled rows the charge embeds need no read of their own, so all 26 fit in one pass.
	const checked = await api.provider.fetchOrder(api.lastId(), { logger: silentLogger });
	expect(checked.incomplete).toBeUndefined();
	expect(checked.refundedAmountMinor).toBe(260);
	const lift = await admin("resolve-discrepancy", {
		generation: blockOf(t)?.generation,
		reason: "verified the 26 dashboard refunds",
	});
	expect([lift.status, lift.body.code, rowOf(t).refundedAmountMinor, !!blockOf(t)]).toEqual([
		200,
		undefined,
		260,
		false,
	]);
});

it("lets an operator lift after every one of 26 list-only pending Tap refunds has a healthy detail", async () => {
	const { api, t, admin } = await tapOrder();
	for (let i = 0; i < 26; i++) api.refundOnProvider(0.1).status = "PENDING";
	api.patch((c) => {
		delete c.refunds;
	});
	vi.spyOn(api.provider, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("tap", "one unreadable refund", { unexplained: { refundMinor: 10 } }),
	);
	expect((await admin("reconcile")).status).toBe(409);
	for (let i = 0; i < 2; i++) expect((await admin("reconcile")).status).toBe(200);
	expect(rowOf(t).pendingRefundAmountMinor).toBe(260);
	const lift = await admin("resolve-discrepancy", {
		generation: blockOf(t)?.generation,
		reason: "all 26 pending refunds checked",
	});
	expect([lift.status, lift.body.code]).toEqual([200, undefined]);
});

it("keeps a hold when the operator pass itself detects missing refunds after its primary read", async () => {
	const { api, t, admin } = await tapOrder();
	api.onRefund = (body) => {
		const item = api.refundOnProvider(2, body.reference as Record<string, unknown>);
		item.status = "PENDING";
		return api.json(item);
	};
	expect((await admin("refund", { merchantRefundId: "own", totalAmount: sar(200) })).status).toBe(
		200,
	);
	const read = api.provider.fetchOrder.bind(api.provider);
	const fetch = vi.spyOn(api.provider, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("tap", "one unreadable refund", {
			unexplained: { refundMinor: 300 },
		}),
	);
	expect((await admin("reconcile")).status).toBe(409);
	const generation = blockOf(t)?.generation;
	fetch.mockImplementationOnce(async (...args) => {
		const primary = await read(...args);
		api.patch((c) => {
			const refunds = c.refunds as Record<string, unknown>;
			refunds.summary = {
				charge_amount: 10.5,
				refund_amount: 3,
				refunded_count: 1,
				remaing_amount: 7.5,
			};
		});
		return primary;
	});
	const lookup = vi.spyOn(api.provider, "findRefund");
	const lift = await admin("resolve-discrepancy", { generation, reason: "checking" });
	const auxiliary = await lookup.mock.results[0]?.value;
	expect(auxiliary?.order?.incomplete).toMatch(/refund summary reports more/);
	expect([lift.status, !!blockOf(t)]).toEqual([409, true]);
});

it("can finish an audited review of a stable 1,001-row Tap order whose summary includes the last row", async () => {
	const { api, t, id, admin } = await tapOrder();
	vi.spyOn(api.provider, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("tap", "unidentified refund", {
			unexplained: { refundMinor: 1 },
		}),
	);
	expect((await admin("reconcile")).status).toBe(409);
	const generation = blockOf(t)?.generation;
	const template = refundFixture("refund-get-sar");
	// Each refund has its own request key: copies of two refunds that state one key contest it.
	const history = Array.from({ length: 1001 }, (_, i) =>
		withOwnKey({
			...template,
			id: `re_history_${i}`,
			charge_id: id,
			status: "REFUNDED",
			amount: 0.01,
			created: String(1796244026000 - i * 1000),
		}),
	);
	// The charge embeds the 1,000 rows the list can reach, so the pass identifies them without
	// 1,000 detail reads.
	api.patch((charge) => {
		charge.refunds = {
			refund: history.slice(0, 1000),
			summary: {
				charge_amount: 10.5,
				refund_amount: 10.01,
				refunded_count: 1001,
				remaing_amount: 0.49,
			},
		};
	});
	vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
		const offset = starting_after ? history.findIndex((r) => r.id === starting_after) + 1 : 0;
		return { refunds: history.slice(offset, offset + 50), has_more: offset + 50 < history.length };
	});
	await admin("reconcile");
	const resolution = await admin("resolve-discrepancy", {
		generation,
		reason: "checked all 1,001 records",
	});
	// A summary above what a read cut at the page bound identifies is "limit", so the audited lift
	// succeeds. Every read starts at the head, so the last unit stays unbooked.
	expect([resolution.status, rowOf(t).refundedAmountMinor]).toEqual([200, 1000]);
}, 60_000);

it("refuses an invalid Moyasar order ID before the named refund read", async () => {
	const api = moyasarApi();
	await expect(
		api.provider.fetchRefund("wrong-resource", "unknown", silentContext()),
	).rejects.toThrow();
	expect(api.requests).toHaveLength(0);
});

describe("every read of a pass decides together", () => {
	/** Every refund read answers failed, with an attached order bounded by `kind` (the first only). */
	async function heldWithDetail(kind: "limit" | "gap", firstOnly = false) {
		const { t, id } = await settled();
		let calls = 0;
		vi.spyOn(t.fake, "fetchRefund").mockImplementation(async (_order, refundId) => {
			calls += 1;
			const bounded = !firstOnly || calls === 1;
			return {
				kind: "refunded",
				id: refundId,
				state: "failed",
				amountMinor: 0,
				currency: "SAR",
				order: {
					...t.gateway.snapshot(id),
					...(bounded ? { incomplete: "detail coverage", incompleteKind: kind } : {}),
				},
			};
		});
		return { t, id };
	}

	/** Puts a block (generation `review`) requiring `refundIds` on the stored row. */
	function hold(t: Instance, refundIds: string[]) {
		const row = rowOf(t);
		const ledger = readLedger(row.appliedOperations);
		ledger.discrepancy = {
			generation: "review",
			observedAt: new Date().toISOString(),
			reason: "missing document",
			refundIds,
		};
		row.appliedOperations = writeLedger(ledger);
		return row;
	}

	const lift = {
		resolveDiscrepancy: { generation: "review", reason: "checked", actor: "op", id: "lift" },
	};

	it("lifts on a bounded refund read and audits that read's bound as partialRead", async () => {
		const { t, id } = await heldWithDetail("limit");
		const row = hold(t, ["sample-detail"]);
		const pass = await reconcileOrder(
			await t.context(),
			{ callbacks: undefined },
			t.fake,
			row,
			id,
			lift,
		);
		const ledger = readLedger(pass.order.appliedOperations);
		expect(ledger.discrepancy).toBeUndefined();
		expect(ledger.discrepancyResolutions?.at(-1)).toMatchObject({
			id: "lift",
			partialRead: "detail coverage",
		});
		expect(pass.limit).toBe("detail coverage");
	});

	it("refuses the lift when a refund read reports a gap", async () => {
		const { t, id } = await heldWithDetail("gap");
		const row = hold(t, ["sample-detail"]);
		const pass = await reconcileOrder(
			await t.context(),
			{ callbacks: undefined },
			t.fake,
			row,
			id,
			lift,
		);
		expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("review");
		expect(pass.gap).toBe("detail coverage");
	});

	it("keeps a bounded read of the planned pass when the block changed under it", async () => {
		const { t, id } = await heldWithDetail("limit", true);
		// The stored block is newer than the one the caller's copy of the row planned against.
		const stored = hold(t, ["sample-detail"]);
		const withGeneration = (generation: string) => {
			const ledger = readLedger(stored.appliedOperations);
			if (!ledger.discrepancy) throw new Error("no block");
			ledger.discrepancy = { ...ledger.discrepancy, generation };
			return writeLedger(ledger);
		};
		stored.appliedOperations = withGeneration("newer");
		const planned = { ...stored, appliedOperations: withGeneration("older") };
		const pass = await reconcileOrder(
			await t.context(),
			{ callbacks: undefined },
			t.fake,
			planned,
			id,
		);
		expect(pass.limit).toBe("detail coverage");
		expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("newer");
	});

	it("judges a replanned pass with the first pass's reads", () => {
		const remote: PaymentOrderState = {
			providerOrderId: "sample",
			raw: {},
			status: "fully_captured",
			totalAmount: { currency: "SAR", amount: "1.00" },
			capturedAmountMinor: 100,
			refundedAmountMinor: 0,
		};
		expect(judgePassReads(remote, [])).toMatchObject({ complete: true, bounded: false });
		expect(judgePassReads(remote, [], { limit: "first pass bound" })).toMatchObject({
			complete: false,
			bounded: true,
			limit: "first pass bound",
		});
		expect(judgePassReads(remote, [], { gap: "first pass gap" })).toMatchObject({
			complete: false,
			bounded: false,
		});
		// A secondary read's routine scope counts for nothing beside a complete primary read.
		const scoped = { ...remote, incomplete: "search scope", incompleteKind: "scope" as const };
		expect(judgePassReads(remote, [scoped])).toMatchObject({ complete: true });
		// A primary read's scope is never liftable, even beside a secondary bound.
		const bounded = { ...remote, incomplete: "bound", incompleteKind: "limit" as const };
		expect(judgePassReads(scoped, [bounded])).toMatchObject({ complete: false, bounded: false });
	});
});

it("reports each distinct reason for bounded reads", () => {
	const bounded = (reason: string): PaymentOrderState => ({
		providerOrderId: "sample",
		raw: {},
		status: "fully_captured",
		totalAmount: { currency: "SAR", amount: "100.00" },
		capturedAmountMinor: 10000,
		refundedAmountMinor: 0,
		incomplete: reason,
		incompleteKind: "limit",
	});
	expect(
		judgePassReads(bounded("pages"), [bounded("detail budget"), bounded("pages")]),
	).toMatchObject({
		complete: false,
		bounded: true,
		limit: "pages; detail budget",
	});
});

it("keeps an open request when a larger rejected success from the same source is waived", () => {
	function* orderings<T>(facts: T[]): Generator<T[]> {
		if (!facts.length) {
			yield [];
			return;
		}
		for (const [index, fact] of facts.entries())
			for (const rest of orderings(facts.filter((_, i) => i !== index))) yield [fact, ...rest];
	}
	function* writeBatches<T>(facts: T[]): Generator<T[][]> {
		for (let mask = 0; mask < 2 ** (facts.length - 1); mask++) {
			let batch: T[] = [];
			const batches: T[][] = [];
			for (const [i, fact] of facts.entries()) {
				batch.push(fact);
				if (mask & (1 << i) || i === facts.length - 1) {
					batches.push(batch);
					batch = [];
				}
			}
			yield batches;
		}
	}
	const observations = [
		refund("x", 3000, "pending"),
		refund("x", 9000),
		refund("x", 1500, "unknown"),
	];
	let lost = 0;
	let runs = 0;
	for (const facts of orderings(observations))
		for (const batches of writeBatches(facts)) {
			let evidence = joinEvidence();
			for (const operations of batches)
				evidence = joinEvidence(evidence, observationEvidence({ operations }));
			const block: Discrepancy = {
				reason: "test",
				generation: "one",
				observedAt: new Date(0).toISOString(),
				refundIds: ["x"],
				refundEvidence: { ...evidence.refundEvidence },
			};
			const pass = {
				capturedMinor: 10000,
				readsRefunds: true,
				details: new Map([["x", refund("x", 500)]]),
			};
			expect(passVerdict(block, pass).refunds).toHaveLength(1);
			const retained = retainedRequestFacts(block, pass);
			if (retained.operations[0]?.amountMinor !== 3000) lost++;
			runs++;
		}
	expect({ runs, lost }).toEqual({ runs: 24, lost: 0 });
});

it("the operator's count lists every settled refund once, whatever its creation time", () => {
	const before = { ...refund("before", 300), createdAt: "2026-12-03T09:59:59.000Z" };
	const after = { ...refund("after", 300), createdAt: "2026-12-03T10:00:01.000Z" };
	const unreadable = { ...refund("unreadable", 300), createdAt: "yesterday" };
	const timeless = refund("timeless", 300);
	const repeated = refund("timeless", 200);
	expect(countedMoney([before, after, unreadable, timeless, repeated], "refunds")).toBe(1200);
	expect(countedMoney([{ ...refund("keyed", 300), requestKey: "k" }], "refunds")).toBe(300);
});

it("the capacity counts only other refunds' settled money, never a pending request or a reversal", () => {
	const pass = {
		capturedMinor: 10000,
		readsRefunds: true,
		details: new Map([
			["y", refund("y", 9000, "pending")],
			["z", refund("z", 2000)],
		]),
		booked: new Map([
			["w", 1000],
			["z", 1500],
		]),
		snapshot: {
			operations: [
				{ kind: "voided" as const, id: "v", currency: "SAR" as const, amountMinor: 10000 },
				refund("y", 9000, "pending"),
			],
		},
	};
	// Only what the write books counts: z's raw 2,000 success counts as its booked 1,500.
	expect(refundCapacity(pass, "x")).toBe(7500);
});

describe("admin verify-refunds", () => {
	const tail = (id: string, amountMinor = 100, currency: "SAR" | "USD" = "SAR") => ({
		...refund(id, amountMinor),
		currency,
	});

	it("books each verified refund once, audits every call, and owes its callbacks", async () => {
		const { t, admin, ops } = await settled();
		ops.push(tail("re_tail"));
		const first = await admin("verify-refunds", {
			refundIds: ["re_tail", "re_tail"],
			reason: "support ticket 42",
		});
		expect(first.status).toBe(200);
		expect(first.body.refunds).toEqual([
			{ refundId: "re_tail", outcome: "booked", state: "succeeded", amountMinor: 100 },
		]);
		expect(rowOf(t).refundedAmountMinor).toBe(100);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		const again = await admin("verify-refunds", { refundIds: ["re_tail"] });
		expect(again.status).toBe(200);
		expect(rowOf(t).refundedAmountMinor).toBe(100);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		const audits = t.ledger().refundVerifications ?? [];
		expect(audits).toHaveLength(2);
		expect(audits[0]).toMatchObject({
			reason: "support ticket 42",
			refunds: [{ id: "re_tail", outcome: "booked" }],
		});
		expect(
			(again.body.order as { refundVerifications: unknown[] }).refundVerifications,
		).toHaveLength(2);
		// No money was sent.
		expect(t.gateway.callsOf("refund")).toHaveLength(0);
	});

	it("reports unreadable and foreign IDs without booking them", async () => {
		const { t, admin, ops } = await settled();
		ops.push(tail("re_usd", 100, "USD"), tail("re_ok"));
		const res = await admin("verify-refunds", { refundIds: ["re_missing", "re_usd", "re_ok"] });
		expect(res.status).toBe(200);
		expect(res.body.refunds).toEqual([
			expect.objectContaining({ refundId: "re_missing", outcome: "unreadable" }),
			expect.objectContaining({ refundId: "re_usd", outcome: "foreign" }),
			{ refundId: "re_ok", outcome: "booked", state: "succeeded", amountMinor: 100 },
		]);
		expect(Object.values(t.ledger().entries).map((entry) => entry.id)).not.toContain("re_usd");
		expect(rowOf(t).refundedAmountMinor).toBe(100);
	});

	it("blocks instead of booking refunds that exceed the capture", async () => {
		const { t, admin, ops } = await settled();
		ops.push(tail("re_huge", 10001));
		const res = await admin("verify-refunds", { refundIds: ["re_huge"] });
		expect(res.status).toBe(409);
		expect(res.body.code).toBe("PROVIDER_DISCREPANCY");
		expect(blockOf(t)?.refundIds).toContain("re_huge");
		expect(rowOf(t).refundedAmountMinor).toBe(0);
	});

	it("needs an admin, a provider that reads refunds, and at most 50 IDs", async () => {
		const { t, id, admin } = await settled();
		const buyer = await t.http("POST", `/gcc-payments/admin/orders/${id}/verify-refunds`, {
			headers: t.user,
			body: { refundIds: ["re_x"] },
		});
		expect(buyer.status).toBe(403);
		const many = Array.from({ length: 51 }, (_, i) => `re_${i}`);
		expect((await admin("verify-refunds", { refundIds: many })).status).toBe(400);
		Object.assign(t.fake, { fetchRefund: undefined });
		const unsupported = await admin("verify-refunds", { refundIds: ["re_x"] });
		expect(unsupported.status).toBe(400);
		expect(unsupported.body.code).toBe("OPERATION_NOT_SUPPORTED");
	});
});

it.each([
	"returned",
	"attached",
] as const)("accounts for the invoice %s by a named refund read", async (mode) => {
	const x = await reads();
	const named = refund("named", 125);
	x.t.gateway.order(x.id).operations.push(named, refund("sibling", 75));
	const order = x.snapshot();
	x.detail.mockImplementation(async () => {
		if (mode === "attached")
			throw new PaymentProviderError("fake", "refund detail unavailable", { order });
		return { ...named, order };
	});
	expect((await x.verify(named.id)).status).toBe(200);
	expect(x.row().refundedAmountMinor).toBe(200);
});

it("schedules discovery for an incomplete invoice observed during verification", async () => {
	const x = await reads();
	const named = refund("named", 125);
	const current = x.snapshot();
	x.detail.mockResolvedValue({
		...named,
		order: {
			...current,
			operations: [...(current.operations ?? []), named],
			refundedAmountMinor: 125,
			incomplete: "refund history truncated",
			incompleteKind: "limit",
		},
	});
	expect((await x.verify(named.id)).status).toBe(200);
	expect(x.row().refundedAmountMinor).toBe(125);
	expect(x.ledger().incompleteRead).toBeDefined();
});

it("reports a zero-amount unknown observation without claiming a ledger booking", async () => {
	const x = await reads();
	x.detail.mockResolvedValue(refund("unsettled", 0, "unknown"));
	const response = await x.verify("unsettled");
	expect(response.status).toBe(200);
	expect(Object.values(x.ledger().entries).some((e) => e.id === "unsettled")).toBe(false);
	expect(response.body.refunds).not.toContainEqual(expect.objectContaining({ outcome: "booked" }));
});

it("converges to one booking when a named verification overlaps an ordinary reconcile", async () => {
	const x = await reads();
	x.t.gateway.order(x.id).operations.push(refund("receipt", 125));
	const [response, reconciled] = await Promise.all([x.verify("receipt"), x.admin("reconcile")]);
	expect(reconciled.status).toBe(200);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	expect(response.status).toBe(200);
	expect(x.row().refundedAmountMinor).toBe(125);
	expect(x.ledger().refundVerifications).toHaveLength(1);
	expect(x.t.gateway.callsOf("refund")).toHaveLength(0);
});

it("records which named document raised a discrepancy even when the error lists no IDs", async () => {
	const x = await reads();
	x.detail.mockRejectedValue(
		new PaymentProviderError("fake", "inconsistent document", { discrepancy: true }),
	);
	const response = await x.verify("statement-item");
	expect(response.status).toBe(200);
	const block = x.ledger().discrepancy;
	expect(block).toBeDefined();
	expect(block?.refundIds ?? []).toContain("statement-item");
});

it("maps an adapter's identity refusal to a foreign outcome", async () => {
	const x = await reads();
	x.detail.mockRejectedValue(identityRefusal("fake", "the refund belongs to another merchant"));
	const response = await x.verify("elsewhere");
	expect(response.body.refunds).toEqual([
		expect.objectContaining({ refundId: "elsewhere", outcome: "foreign" }),
	]);
	expect(x.ledger().refundVerifications?.[0]?.refunds).toEqual([
		{ id: "elsewhere", outcome: "foreign" },
	]);
});

it("blocks in the batch write when the attached order does not add up, and still audits", async () => {
	const x = await reads();
	const named = refund("named", 125);
	const current = x.snapshot();
	x.detail.mockResolvedValue({
		...named,
		// Refunds beyond the capture: the observation cannot be applied.
		order: { ...current, operations: [...(current.operations ?? []), refund("huge", 999_999)] },
	});
	const response = await x.verify(named.id);
	expect(response.status).toBe(200);
	const ledger = x.ledger();
	expect(ledger.discrepancy).toBeDefined();
	expect(ledger.incompleteRead).toBeDefined();
	expect(ledger.refundVerifications).toHaveLength(1);
});

it("a rejected verification keeps discovery due for an incomplete attached order", async () => {
	const x = await reads();
	x.detail.mockResolvedValue({
		...receipt(999_999),
		order: { ...x.statement(), incomplete: "history limit", incompleteKind: "limit" },
	});
	const result = await x.verify("receipt");
	expect(result.status).toBe(409);
	expect(x.ledger().discrepancy?.refundIds).toContain("receipt");
	expect(x.ledger().incompleteRead).toBeDefined();
});

it("malformed same-identity detail is unreadable in the verification audit", async () => {
	const x = await reads();
	x.detail.mockResolvedValue(receipt(-1));
	const result = await x.verify("receipt");
	expect(result.status).toBe(200);
	expect(result.body.refunds).toEqual([expect.objectContaining({ outcome: "unreadable" })]);
});

it("verification respects the checkout identity on the invoice supplying the named detail", async () => {
	const x = await reads();
	const paid = receipt(125);
	x.detail.mockResolvedValue({
		...paid,
		order: { ...x.statement(paid), requestKey: "unrelated-checkout" },
	});
	await x.verify("receipt");
	expect(x.ledger().incompleteRead).toBeDefined();
	expect(x.row().refundedAmountMinor).toBe(0);
});

it("an order attached to a named refund's read cannot clear a dispute", async () => {
	const x = await reads();
	await x.show({ ...receipt(125, "pending"), disputed: true });
	const failed = receipt(125, "failed");
	x.detail.mockResolvedValue({ ...failed, order: x.statement(failed) });
	expect((await x.verify("receipt")).status).toBe(200);
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	expect((await x.open())?.disputed).toBeDefined();
});

it("reconciliation books nothing from a refund read whose attached order is another checkout's", async () => {
	const x = await reads();
	x.fetch.mockResolvedValueOnce(x.statement(receipt(125, "pending")));
	await x.pass();
	const paid = receipt(125);
	x.detail.mockResolvedValue({
		...paid,
		order: { ...x.statement(paid), requestKey: "unrelated-checkout" },
	});
	x.fetch.mockResolvedValue(x.statement());
	await x.pass();
	expect(x.detail).toHaveBeenCalled();
	expect(x.row().refundedAmountMinor).toBe(0);
	expect(x.row().pendingRefundAmountMinor).toBe(125);
});

it("returns the current disputed refunds after delivering a verification callback", async () => {
	const arrived = deferred();
	const release = deferred();
	const t = await makeInstance({
		webhooks: {
			onCaptured: async () => {
				arrived.resolve();
				await release.promise;
			},
		},
	});
	const id = String((await t.startCheckout({ orderReferenceId: "review26" })).body.providerOrderId);
	t.gateway.pay(id, 500);
	vi.spyOn(t.fake, "fetchRefund").mockImplementation(async (_order, refundId) => {
		if (refundId === "split") throw captureConflict(`pay_${id}`, [400, 600], "order");
		return refund(refundId, 900);
	});
	const verification = t.admin(id, "verify-refunds", { refundIds: ["split", "oversize"] });
	await arrived.promise;
	try {
		const base = t.gateway.snapshot(id);
		vi.spyOn(t.fake, "fetchOrder").mockResolvedValueOnce({
			...base,
			operations: [
				...(base.operations ?? []),
				{ ...refund("frozen", 5, "pending"), disputed: true },
			],
		});
		vi.spyOn(t.fake, "fetchRefund").mockRejectedValue(new Error("unavailable"));
		await t.admin(id, "reconcile");
		const frozen = t.ledger().entries["fake:refunded:frozen"];
		expect(frozen?.kind === "refunded" && frozen.money?.disputed).toBe(true);
	} finally {
		release.resolve();
	}
	const result = await verification;
	expect(result.body.code).toBe("PROVIDER_DISCREPANCY");
	expect(result.body.disputedRefunds).toEqual(
		expect.arrayContaining([expect.objectContaining({ refundId: "frozen" })]),
	);
});
