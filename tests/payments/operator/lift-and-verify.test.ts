import { describe, expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import type {
	PaymentMoneyOperation,
	PaymentOrderOpenRefund,
	PaymentOrderState,
} from "../../../src/payments/core/types";
import {
	joinEvidence,
	observationEvidence,
	passVerdict,
	refundCapacity,
	retainedRequestFacts,
} from "../../../src/payments/plugins/discrepancy";
import { type Discrepancy, readLedger, writeLedger } from "../../../src/payments/plugins/ledger";
import { type OrderRecord, refundableMinor } from "../../../src/payments/plugins/order";
import { reconcileOrder } from "../../../src/payments/plugins/reconcile";
import type { TapRefund } from "../../../src/payments/providers/tap/types";
import {
	type AdminAction,
	captureConflict,
	deferred,
	type Instance,
	lostRefundCommand,
	makeInstance,
	type PaidOrder,
	sar,
	settledCheckout,
} from "../_harness";
import { moyasarOrder } from "../_moyasar-api";
import { tapOrder } from "../_tap-api";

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
const lift = (
	t: Instance,
	admin: PaidOrder["admin"],
	reason = "checked",
	generation = blockOf(t)?.generation,
) => admin("resolve-discrepancy", { generation, reason });
const runPass = async (
	t: Instance,
	id: string,
	row: OrderRecord,
	options?: Parameters<typeof reconcileOrder>[5],
) => reconcileOrder(await t.context(), { callbacks: undefined }, t.fake, row, id, options);

type Audit = { unexplained: unknown; refunds: Array<{ refundId: string }>; covered?: boolean };

/** A fake-gateway order settled through the return redirect, with its provider operations at hand. */
async function settled(options?: Parameters<typeof makeInstance>[0]) {
	const t = await makeInstance(options);
	const { providerOrderId: id } = await settledCheckout(t);
	const admin = (action?: AdminAction, body?: Record<string, unknown>) => t.admin(id, action, body);
	return { t, id, admin, ops: t.gateway.order(id).operations };
}

/** A settled order whose reads the test answers; `show` answers every order read and runs a pass. */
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

// A pending 3.00 dashboard refund and a lost 2.00 command whose lookup runs in the next refresh.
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
			const lifted = await lift(t, admin, "refund confirmed", clean.discrepancy?.generation);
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
	const lifted = await lift(t, admin, "x confirmed at 20.00", generation);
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
	// x was booked at 4,000 from the partial read and the complete read omits it: an unshown hold.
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

it.each([
	true,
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
	// The impossible rejected total adds nothing to the held 2,000, so the requirement stays attainable.
	expect(blockOf(t)?.unexplained?.refunds?.requiredMinor).toBe(2000);
	ops.splice(-1, 1, refund("x", 2000));
	const lifted = await lift(t, admin);
	expect(lifted.status).toBe(200);
	expect(rowOf(t).refundedAmountMinor).toBe(2000);
	expect((lifted.body.resolution as Audit).unexplained).toEqual({
		refunds: { requiredMinor: 2000, countedMinor: 2000 },
	});
	expect((lifted.body.resolution as Audit).refunds.map((r) => r.refundId)).toEqual(["x"]);
	expect(blockOf(t)).toBeUndefined();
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
	expect((await lift(t, admin)).status).toBe(200);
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
	expect((await lift(t, admin)).status).toBe(200);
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
	const lifted = await lift(t, admin);
	expect([
		lifted.status,
		lifted.body.outcome,
		(lifted.body.resolution as Audit).unexplained,
	]).toEqual([200, "lifted", { refunds: { requiredMinor: 12000, countedMinor: 6000 } }]);
	expect(refundableMinor(rowOf(t))).toBe(4000);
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
	const lifting = lift(t, admin, "checking", generation);
	await started.promise;
	try {
		ops.splice(-1, 1, refund("x", 11000, "failed"));
		expect((await admin("reconcile")).status).toBe(200);
		expect(blockOf(t)).toBeUndefined();
	} finally {
		resume.resolve();
	}
	const result = await lifting;
	expect([result.status, result.body.code]).toEqual([404, "DISCREPANCY_NOT_FOUND"]);
	expect(t.ledger().discrepancyResolutions).toBeUndefined();
});

it("resolves a refund whose disputed detail success is kept only on the block, then lifts", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("other", 6000));
	expect((await admin("reconcile")).status).toBe(200);
	expect(rowOf(t).refundedAmountMinor).toBe(6000);
	// A rejected read: re_1 listed pending at 5,000, its detail succeeded at 8,000 (beyond the capture).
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
	ops.push(refund("re_1", 3000));
	const decided = await admin("resolve-refund", { refundId: "re_1", settledAmount: sar(3000) });
	// Nothing booked to release; the decision is held on the block for the clearing write.
	expect([decided.status, decided.body.code]).toEqual([200, undefined]);
	expect(decided.body).toMatchObject({ settledAmountMinor: 3000, releasedAmountMinor: 0 });
	expect(blockOf(t)?.refundEvidence?.re_1).toMatchObject({ finalSettled: 3000 });
	const lifted = await lift(t, admin, "re_1 final at 30.00", generation);
	expect([lifted.status, lifted.body.outcome]).toEqual([200, "lifted"]);
	expect(blockOf(t)).toBeUndefined();
	expect([rowOf(t).refundedAmountMinor, refundableMinor(rowOf(t))]).toEqual([9000, 1000]);
});

it("acknowledging 125 leaves a later increase on the same native ID subject to checking", async () => {
	const x = await reads();
	x.fetch.mockResolvedValueOnce(x.statement(receipt(125))).mockResolvedValue(x.statement());
	await x.pass();
	await x.pass();
	expect(blockOf(x.t)).toBeDefined();
	expect((await lift(x.t, x.admin, "verified 125")).status).toBe(200);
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
	const lifting = lift(x.t, x.admin, "checked 125", generation);
	await started.promise;
	x.detail.mockResolvedValue(receipt(250));
	expect((await x.verify("receipt")).status).toBe(200);
	expect(x.balances()[0]).toBe(250);
	finish.resolve();
	expect((await lifting).status).toBe(200);
	expect(x.ledger().discrepancy?.unshown?.refundIds ?? []).toContain("receipt");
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
	expect((await lift(x.t, x.admin, "confirmed sibling only", generation)).status).toBe(200);
	expect(x.balances()).toEqual([50, 125]);
});

it.each(["limit"] as const)("an operator lift on a read with incompleteKind %s", async (kind) => {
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
	const lifted = await lift(t, admin, "checked", generation);
	const ledger = t.ledger();
	if (kind === "limit") {
		expect(lifted.status).toBe(200);
		expect(ledger.discrepancy).toBeUndefined();
		expect(ledger.discrepancyResolutions?.at(-1)).toMatchObject({
			generation,
			reason: "checked",
			partialRead: reason,
		});
		expect(ledger.discrepancyResolutions?.at(-1)).not.toHaveProperty("covered");
	} else {
		expect(lifted.status).toBe(409);
		expect(ledger.discrepancy?.generation).toBe(generation);
		expect(ledger.discrepancyResolutions ?? []).toHaveLength(0);
	}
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
	// Charge and list agree on a refund Tap does not have, so it books; the unshown hold catches it.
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
	// Tap answers 9997 for the phantom's own read: a complete read that shows less than the books.
	expect((await admin("reconcile")).status).toBe(200);
	const block = blockOf(t);
	expect(block?.unshown).toMatchObject({ refundIds: [PHANTOM], shortfallMinor: 10 });
	expect(block?.reason).toMatch(/booked but not shown by the provider/);
	expect(block?.reason).toContain(PHANTOM);
	expect(rowOf(t).refundedAmountMinor).toBe(30);
	const refused = await admin("refund", { merchantRefundId: "after", totalAmount: sar(100) });
	expect(refused.status).toBe(409);
	const generation = block?.generation;
	expect((await admin("reconcile")).status).toBe(200);
	expect(blockOf(t)?.generation).toBe(generation);
	const shown = await admin();
	expect(
		(shown.body as { discrepancy?: { unshown?: unknown } }).discrepancy?.unshown,
	).toMatchObject({ refundIds: [PHANTOM], shortfallMinor: 10 });
	const verified = await admin("verify-refunds", { refundIds: [PHANTOM] });
	expect(verified.status).toBe(200);
	expect((verified.body as { refunds: Array<{ outcome: string }> }).refunds[0]?.outcome).toBe(
		"unreadable",
	);
	const lifted = await lift(t, admin, "Tap does not know the refund", generation);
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
	// An honest read answers the refund unknown/0; the retained 1,200 is capped to the payment's 1,000.
	api.show("invoice-paid");
	expect((await admin("reconcile")).status).toBe(200);
	expect((await admin("reconcile")).status).toBe(200);
	expect(blockOf(t)?.generation).toBe(generation);
	const lifted = await lift(t, admin, "Moyasar confirmed no refund", generation);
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
	expect((await lift(t, admin)).body.code).toBe("DISCREPANCY_UNRESOLVED");
	api.show("invoice-paid");
	expect((await admin("reconcile")).status).toBe(200);
	expect(blockOf(t)).toBeUndefined();
	expect(rowOf(t).capturedAmountMinor).toBe(1000);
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
	const lifted = await lift(t, admin);
	expect([lifted.status, lifted.body.code]).toEqual([200, undefined]);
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
				...refund(refundId, 0, "failed"),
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

	const operatorLift = {
		resolveDiscrepancy: { generation: "review", reason: "checked", actor: "op", id: "lift" },
	};

	it("refuses the lift when a refund read reports a gap", async () => {
		const { t, id } = await heldWithDetail("gap");
		const pass = await runPass(t, id, hold(t, ["sample-detail"]), operatorLift);
		expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("review");
		expect(pass.gap).toBe("detail coverage");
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
	// z's raw 2,000 success counts as its booked 1,500.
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
	const id = String(
		(await t.startCheckout({ orderReferenceId: "held-callback" })).body.providerOrderId,
	);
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
