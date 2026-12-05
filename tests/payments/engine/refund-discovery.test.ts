import { describe, expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import type {
	PaymentMoneyOperation,
	PaymentOrderOpenRefund,
	PaymentOrderState,
	PaymentRefundState,
} from "../../../src/payments/core/types";
import {
	type Ledger,
	readLedger,
	refundPlan,
	type ShownRefunds,
	unshownRefunds,
	writeLedger,
} from "../../../src/payments/plugins/ledger";
import {
	DISCOVERY_CONFIRM_MS,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../../src/payments/plugins/order";
import { reconcileOrder } from "../../../src/payments/plugins/reconcile";
import { assertSnapshotTotals } from "../../../src/payments/plugins/snapshot";
import type { TapEmbeddedRefund, TapRefund } from "../../../src/payments/providers/tap/types";
import {
	type AdminAction,
	adapterInstance,
	deferred,
	type FakeProviderOptions,
	type Instance,
	makeInstance,
	sar,
	settledCheckout,
} from "../_harness";
import { type TapApi, tapApi, tapOrder } from "../_tap-api";
import {
	chargeFixture,
	logs,
	refundFixture,
	tapAdapter,
	tapReads,
	withOwnKey,
} from "../providers/tap/helpers";

const row = (t: Instance) => t.orderRow() as unknown as OrderRecord;
const refund = (
	id: string,
	amountMinor: number,
	extra: Partial<PaymentMoneyOperation> = {},
): PaymentMoneyOperation => ({
	id,
	kind: "refunded",
	currency: "SAR",
	amountMinor,
	state: "succeeded",
	...extra,
});
const openRefunds = async (t: Instance, id: string) =>
	((await t.admin(id)).body.openRefunds as PaymentOrderOpenRefund[] | undefined) ?? [];

/** A fake-provider order the engine learned through the payer's return. */
async function settled(fake: FakeProviderOptions = {}) {
	const t = await makeInstance({ fake });
	const { providerOrderId: id } = await settledCheckout(t);
	const admin = (action?: AdminAction, body?: Record<string, unknown>) => t.admin(id, action, body);
	return { t, id, admin, ops: t.gateway.order(id).operations };
}

/** Direct reconcile passes over statements the test builds: the paid order plus the given refunds. */
async function statements() {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const provider = t.fake;
	const ctx = await t.context();
	const base = t.gateway.snapshot(id);
	const statement = (...operations: PaymentMoneyOperation[]): PaymentOrderState => ({
		...base,
		operations: [...(base.operations ?? []), ...operations],
		refundedAmountMinor: operations
			.filter((operation) => operation.state === "succeeded")
			.reduce((sum, operation) => sum + operation.amountMinor, 0),
	});
	const fetch = vi.spyOn(provider, "fetchOrder");
	const detail = vi.spyOn(provider, "fetchRefund");
	const pass = () =>
		reconcileOrder(
			ctx,
			{ callbacks: undefined },
			provider,
			structuredClone(t.orderRow()) as unknown as OrderRecord,
			id,
		);
	/** Starts a pass whose read answers only when the returned function runs. */
	async function delayPass(answer: PaymentOrderState) {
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
	}
	const open = async () =>
		(await openRefunds(t, id)).find((candidate) => candidate.refundId === "receipt");
	const admin = (action: AdminAction, body?: Record<string, unknown>) => t.admin(id, action, body);
	return { t, statement, fetch, detail, pass, delayPass, open, admin };
}
const receipt = (amountMinor: number, state: PaymentRefundState = "succeeded") =>
	refund("receipt", amountMinor, { state });

const PHANTOM = "re_TS00A0000000000Fake0000000";
const refundReads = (api: TapApi) =>
	api.requests.filter((call) => call.method === "GET" && /^\/v2\/refunds\//.test(call.path));

it("one rewritten list books no phantom, owes no callback, and the clean read needs no refund read", async () => {
	const { api, t, admin } = await tapOrder();
	const a = api.refundOnProvider(0.1);
	api.refundOnProvider(0.2);
	expect((await admin("reconcile")).status).toBe(200);
	expect(row(t).refundedAmountMinor).toBe(30);
	expect(t.callbacksOf("onRefunded")).toHaveLength(2);
	const original = api.provider.client.listRefunds.bind(api.provider.client);
	vi.spyOn(api.provider.client, "listRefunds").mockImplementationOnce(async (args) => {
		const page = await original(args);
		return {
			...page,
			refunds: page.refunds.map((listed) =>
				listed.id === a.id ? { ...listed, id: PHANTOM } : listed,
			),
		};
	});
	const before = refundReads(api).length;
	const rewritten = await admin("reconcile");
	expect(rewritten.status).toBe(200);
	const remote = rewritten.body.remote as
		| { incomplete?: string; incompleteKind?: string }
		| undefined;
	expect(remote?.incompleteKind).toBe("gap");
	expect(remote?.incomplete).toContain(PHANTOM);
	expect(row(t).refundedAmountMinor).toBe(30);
	expect(Object.keys(t.ledger().entries).some((key) => key.includes(PHANTOM))).toBe(false);
	expect(t.callbacksOf("onRefunded")).toHaveLength(2);
	expect(
		refundReads(api)
			.slice(before)
			.map((call) => call.path),
	).toEqual([`/v2/refunds/${PHANTOM}`]);
	const clean = refundReads(api).length;
	const after = await admin("reconcile");
	expect(after.status).toBe(200);
	expect((after.body.remote as { incomplete?: string } | undefined)?.incomplete).toBeUndefined();
	expect(row(t).refundedAmountMinor).toBe(30);
	expect(refundReads(api)).toHaveLength(clean);
	expect(t.ledger().discrepancy).toBeUndefined();
});

it("raises the hold when a complete read omits a booked refund, and drops it once the refund shows again", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("r1", 1000), refund("r2", 500));
	expect((await admin("reconcile")).status).toBe(200);
	expect(row(t).refundedAmountMinor).toBe(1500);
	const hidden = ops.splice(
		ops.findIndex((op) => op.id === "r1"),
		1,
	);
	expect((await admin("reconcile")).status).toBe(200);
	expect(t.ledger().discrepancy?.unshown).toMatchObject({
		refundIds: ["r1"],
		shortfallMinor: 1000,
	});
	expect(row(t).refundedAmountMinor).toBe(1500);
	ops.push(...hidden);
	expect((await admin("reconcile")).status).toBe(200);
	expect(t.ledger().discrepancy).toBeUndefined();
	expect(row(t).refundedAmountMinor).toBe(1500);
});

it("raises the hold when a complete read shows less settled money than the order books", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("r1", 1000));
	expect((await admin("reconcile")).status).toBe(200);
	const [booked] = ops.filter((op) => op.id === "r1");
	if (booked) booked.amountMinor = 400;
	expect((await admin("reconcile")).status).toBe(200);
	expect(t.ledger().discrepancy?.unshown).toMatchObject({ refundIds: ["r1"], shortfallMinor: 600 });
	expect(row(t).refundedAmountMinor).toBe(1000);
});

it("raises nothing on an incomplete read that omits a booked refund", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("r1", 1000));
	expect((await admin("reconcile")).status).toBe(200);
	ops.splice(
		ops.findIndex((op) => op.id === "r1"),
		1,
	);
	t.gateway.snapshotOverrides.push((state) => ({
		...state,
		incomplete: "refund page unavailable",
		incompleteKind: "gap",
	}));
	expect((await admin("reconcile")).status).toBe(200);
	expect(t.ledger().discrepancy).toBeUndefined();
});

it("a read planned before the first booking cannot clear a later unshown hold", async () => {
	const x = await statements();
	const empty = x.statement();
	const finish = await x.delayPass(empty);
	x.fetch.mockResolvedValueOnce(x.statement(receipt(125))).mockResolvedValue(empty);
	await x.pass();
	await x.pass();
	const held = x.t.ledger().discrepancy;
	expect(held?.unshown?.refundIds).toEqual(["receipt"]);
	await finish();
	expect(x.t.ledger().discrepancy?.generation).toBe(held?.generation);
});

it("an older read need only show the amount booked when it started", async () => {
	const x = await statements();
	const partial = x.statement(receipt(125));
	x.fetch.mockResolvedValueOnce(partial);
	await x.pass();
	const finish = await x.delayPass(partial);
	x.fetch.mockResolvedValue(x.statement(receipt(250)));
	await x.pass();
	let raisedDuringReplan = false;
	x.fetch.mockImplementation(async () => {
		raisedDuringReplan = x.t.ledger().discrepancy?.unshown !== undefined;
		return x.statement(receipt(250));
	});
	await finish();
	expect(row(x.t).refundedAmountMinor).toBe(250);
	expect(raisedDuringReplan).toBe(false);
	expect(x.t.ledger().discrepancy?.unshown).toBeUndefined();
});

it("merchants subscribed to refund callbacks receive the restored settled total", async () => {
	const x = await statements();
	const paid = receipt(125);
	x.detail.mockResolvedValue(paid);
	x.fetch.mockResolvedValueOnce(x.statement(paid));
	await x.admin("reconcile");
	x.fetch.mockResolvedValueOnce({
		...x.statement({ ...receipt(125, "pending"), disputed: true }),
		incomplete: "opposite finals",
		incompleteKind: "gap",
	});
	await x.admin("reconcile");
	x.fetch.mockResolvedValue(x.statement(paid));
	await x.admin("reconcile");
	expect(row(x.t).refundedAmountMinor).toBe(125);
	const last = x.t.callbacks
		.filter((event) => ["onRefunded", "onRefundFailed", "onRefundPending"].includes(event.type))
		.at(-1);
	expect(last?.ctx.totals).toMatchObject({ refundedAmountMinor: 125 });
});

it("a refund a later read reports again is no longer omitted", async () => {
	const x = await statements();
	x.fetch.mockResolvedValueOnce(x.statement(receipt(125, "pending")));
	await x.pass();
	x.fetch.mockResolvedValueOnce(x.statement());
	await x.pass();
	expect((await x.open())?.omittedAt).toBeDefined();
	x.fetch.mockResolvedValue(x.statement(receipt(125, "pending")));
	await x.pass();
	expect((await x.open())?.omittedAt).toBeUndefined();
});

it("raising an unshown hold does not replan the pass that raised it", async () => {
	const x = await statements();
	x.fetch.mockResolvedValueOnce(x.statement(receipt(125)));
	await x.pass();
	const before = x.fetch.mock.calls.length;
	x.fetch.mockResolvedValue(x.statement());
	await x.pass();
	expect(x.t.ledger().discrepancy?.unshown?.refundIds).toEqual(["receipt"]);
	expect(x.fetch.mock.calls.length - before).toBe(1);
});

it("hints a grown acknowledged refund to the adapter as booked", async () => {
	const x = await statements();
	x.fetch.mockResolvedValueOnce(x.statement(receipt(125))).mockResolvedValueOnce(x.statement());
	await x.pass();
	await x.pass();
	const generation = x.t.ledger().discrepancy?.generation;
	expect(
		(await x.admin("resolve-discrepancy", { generation, reason: "verified 125" })).status,
	).toBe(200);
	x.fetch.mockResolvedValueOnce(x.statement(receipt(250)));
	await x.pass();
	x.fetch.mockResolvedValue(x.statement(receipt(250)));
	await x.pass();
	const hint = x.fetch.mock.calls.at(-1)?.[1]?.knownRefunds;
	expect(hint?.get("receipt")).toEqual({ state: "succeeded", amountMinor: 250 });
});

it("does not dispatch above the remaining balance a partial snapshot explicitly reports", async () => {
	const { t, admin } = await settled();
	t.gateway.snapshotOverrides.push((state) => ({
		...state,
		refundedAmountMinor: 9000,
		incomplete: "detail page unavailable",
	}));
	expect((await admin("reconcile")).status).toBe(200);
	// The provider would refuse it too; the engine must not ask.
	t.gateway.refundMode = "reject";
	await admin("refund", { merchantRefundId: "r", totalAmount: sar(3000) });
	expect(t.gateway.callsOf("refund")).toHaveLength(0);
});

it("limits spending to what an incomplete snapshot's totals leave, and money moved later never hides in them", async () => {
	const { t, admin } = await settled();
	t.gateway.snapshotOverrides.push((state) => ({
		...state,
		refundedAmountMinor: 9000,
		incomplete: "detail page unavailable",
	}));
	expect((await admin("reconcile")).status).toBe(200);
	const held = t.ledger().discrepancy;
	expect(held?.unexplained?.refunds).toMatchObject({ requiredMinor: 9000, unexplainedMinor: 9000 });
	expect(refundableMinor(row(t))).toBe(1000);
	expect((await admin("void")).body.code).toBe("PROVIDER_DISCREPANCY");
	const small = await admin("refund", { merchantRefundId: "small", totalAmount: sar(1000) });
	expect(small.body.code).toBe("PROVIDER_DISCREPANCY");
	expect(t.gateway.callsOf("refund")).toHaveLength(0);
	// A complete read that lists nothing does not explain the money; only the operator's lift does.
	expect((await admin("reconcile")).status).toBe(200);
	const lift = await admin("resolve-discrepancy", {
		generation: held?.generation,
		reason: "support confirmed no refund was made",
	});
	expect([
		lift.status,
		lift.body.outcome,
		(lift.body.resolution as { unexplained: unknown }).unexplained,
	]).toEqual([200, "lifted", { refunds: { requiredMinor: 9000, countedMinor: 0 } }]);
	expect(refundableMinor(row(t))).toBe(10000);
});

it("clears the unexplained hold once a complete read lists the refunds the totals stood for", async () => {
	const { t, admin, ops } = await settled();
	t.gateway.snapshotOverrides.push((state) => ({
		...state,
		refundedAmountMinor: 9000,
		incomplete: "detail page unavailable",
	}));
	await admin("reconcile");
	ops.push(refund("dashboard", 9000));
	await admin("reconcile");
	// No read can tell which money explains the hold, so the complete read books the 9,000 and the
	// operator lifts it.
	const held = t.ledger().discrepancy;
	expect(held?.unexplained?.refunds).toMatchObject({ requiredMinor: 9000, unexplainedMinor: 9000 });
	expect([row(t).refundedAmountMinor, refundableMinor(row(t))]).toEqual([9000, 0]);
	const lifted = await admin("resolve-discrepancy", {
		generation: held?.generation,
		reason: "the dashboard refund is the 9,000",
	});
	expect([lifted.status, lifted.body.outcome]).toEqual([200, "lifted"]);
	expect(
		(lifted.body.resolution as { unexplained: { refunds?: unknown } }).unexplained.refunds,
	).toEqual({ requiredMinor: 9000, countedMinor: 9000 });
	expect(t.ledger().discrepancy).toBeUndefined();
	// Counted once: the listed refund, not the listed refund and the earlier total.
	expect([row(t).refundedAmountMinor, refundableMinor(row(t))]).toEqual([9000, 1000]);
});

it("a stale internally complete read cannot spend the refund amount missing from a preceding incomplete page", async () => {
	const { t, admin, ops } = await settled();
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 9000,
		incomplete: "page unavailable",
	}));
	await admin("reconcile");
	expect(refundableMinor(row(t))).toBe(1000);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 0,
		incomplete: "still incomplete",
	}));
	await admin("reconcile");
	expect(refundableMinor(row(t))).toBe(1000);
	// The provider has the dashboard refund. Its next snapshot is an older, complete projection.
	ops.push(refund("dashboard", 9000));
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((op) => op.kind !== "refunded") ?? [],
		refundedAmountMinor: 0,
		status: "fully_captured",
	}));
	await admin("reconcile");
	await admin("refund", { merchantRefundId: "extra", totalAmount: sar(2000) });
	expect(t.gateway.callsOf("refund")).toHaveLength(0);
});

it("fallback recovery applies a newly read incomplete spending bound before the first effective refund", async () => {
	const { t, admin } = await settled({
		without: ["findRefund"],
		capabilities: { replayableRefundWindowMs: 24 * 60 * 60 * 1000 },
	});
	const request = { merchantRefundId: "retry", totalAmount: sar(2000) };
	t.gateway.refundMode = "dropped";
	expect((await admin("refund", request)).status).toBe(409);
	t.ageCommands();
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		incomplete: "missing refund page",
		refundedAmountMinor: 9000,
	}));
	t.gateway.refundMode = "succeeded";
	await admin("refund", request);
	expect(t.gateway.callsOf("refund")).toHaveLength(1);
});

it("holds discovered money through successive incomplete pages and restores the remainder on a complete read", async () => {
	const { t, admin, ops } = await settled();
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 9000,
		incomplete: "missing page",
	}));
	await admin("reconcile");
	ops.push(refund("dashboard", 9000));
	const remaining = { merchantRefundId: "remaining", totalAmount: sar(1000) };
	for (let i = 0; i < 3; i++) {
		t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "other page still unavailable" }));
		await admin("reconcile");
		// The booked refund may not be the money behind the hold, so the block keeps all 9,000.
		expect([row(t).refundedAmountMinor, refundableMinor(row(t))]).toEqual([9000, 0]);
		expect((await admin("refund", remaining)).body.code).toBe("PROVIDER_DISCREPANCY");
	}
	await admin("reconcile");
	expect(refundableMinor(row(t))).toBe(0);
	const generation = t.ledger().discrepancy?.generation;
	expect(
		(await admin("resolve-discrepancy", { generation, reason: "dashboard refund confirmed" }))
			.status,
	).toBe(200);
	expect(refundableMinor(row(t))).toBe(1000);
	expect((await admin("refund", remaining)).status).toBe(200);
});

it("holds an incomplete status-only voided total until a complete read lists the reversal", async () => {
	const { t, id, admin, ops } = await settled();
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		status: "voided",
		voidedAmountMinor: 10000,
		incomplete: "reversal page unavailable",
	}));
	expect((await admin("reconcile")).status).toBe(200);
	// The status books a reversal of the rest, which is not counted as booked money, so the reported
	// total is held until a read lists the reversals behind it.
	expect(t.ledger().discrepancy?.unexplained?.voids).toMatchObject({
		requiredMinor: 10000,
		unexplainedMinor: 10000,
	});
	expect(t.ledger().incompleteRead).toBeDefined();
	expect(refundableMinor(row(t))).toBe(0);
	ops.push({ id: "v", kind: "voided", amountMinor: 10000, currency: "SAR" });
	t.gateway.setStatus(id, "voided");
	expect((await admin("reconcile")).status).toBe(200);
	expect(t.ledger().discrepancy?.unexplained?.voids).toMatchObject({ requiredMinor: 10000 });
	const lifted = await admin("resolve-discrepancy", {
		generation: t.ledger().discrepancy?.generation,
		reason: "the listed reversal is the reported total",
	});
	expect(lifted.status).toBe(200);
	expect(
		(lifted.body.resolution as { unexplained: { voids?: unknown } }).unexplained.voids,
	).toEqual({ requiredMinor: 10000, countedMinor: 10000 });
	expect(t.ledger().discrepancy).toBeUndefined();
	expect([row(t).voidedAmountMinor, refundableMinor(row(t))]).toEqual([10000, 0]);
});

it("a later refund alone cannot explain an earlier unlisted total on a lagging collection", async () => {
	const { t, admin, ops } = await settled();
	const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
	ops.push({ ...refund("earlier-dashboard", 3000), createdAt: at(-60_000) });
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((op) => op.id !== "earlier-dashboard") ?? [],
		refundedAmountMinor: 3000,
		incomplete: "dashboard refund not indexed",
	}));
	expect((await admin("reconcile")).status).toBe(200);
	const held = t.ledger().discrepancy;
	expect(held?.unexplained?.refunds?.requiredMinor).toBe(3000);
	expect(
		(await admin("refund", { merchantRefundId: "later", totalAmount: sar(3000) })).body.code,
	).toBe("PROVIDER_DISCREPANCY");
	expect(refundableMinor(row(t))).toBe(7000);
	// A later dashboard refund of the same amount, created after the hold rose, is indexed first and a
	// page that claims to be complete lists only it. It cannot be the money behind the hold.
	ops.push({ ...refund("later-dashboard", 3000), createdAt: at(60_000) });
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((op) => op.id !== "earlier-dashboard") ?? [],
		refundedAmountMinor: (s.refundedAmountMinor ?? 0) - 3000,
	}));
	expect((await admin("reconcile")).status).toBe(200);
	expect(t.ledger().discrepancy?.generation).toBe(held?.generation);
	expect(refundableMinor(row(t))).toBeLessThanOrEqual(4000);
	// A complete page that lists both refunds still does not clear the hold; the operator does.
	expect((await admin("reconcile")).status).toBe(200);
	const standing = t.ledger().discrepancy;
	expect(standing?.unexplained?.refunds?.requiredMinor).toBe(3000);
	expect(
		(
			await admin("resolve-discrepancy", {
				generation: standing?.generation,
				reason: "both dashboard refunds confirmed",
			})
		).status,
	).toBe(200);
	expect([t.ledger().discrepancy, refundableMinor(row(t))]).toEqual([undefined, 4000]);
});

it("keeps a newer unlisted amount when a complete older prefix arrives", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("older", 3000));
	expect((await admin("reconcile")).status).toBe(200);
	ops.push(refund("newer", 3000));
	// A partial projection only sees the newer money as an unattributed subtotal.
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((op) => op.kind !== "refunded") ?? [],
		refundedAmountMinor: 3000,
		incomplete: "partial projection",
	}));
	expect((await admin("reconcile")).status).toBe(200);
	expect(refundableMinor(row(t))).toBe(4000);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((op) => op.id !== "newer") ?? [],
		refundedAmountMinor: 3000,
	}));
	expect((await admin("reconcile")).status).toBe(200);
	expect(refundableMinor(row(t))).toBeLessThanOrEqual(4000);
});

it("a rejected partial read still starts discovery for operations that never had an ID on the page", async () => {
	const { t, admin, ops } = await settled({ without: ["fetchRefund"] });
	ops.push(refund("prior", 8000, { state: "pending" }));
	expect((await admin("reconcile")).status).toBe(200);
	ops.splice(
		-1,
		1,
		refund("prior", 8000, { state: "failed" }),
		refund("visible", 3000),
		refund("unseen", 1000),
	);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 3000,
		operations: s.operations?.filter((op) => op.id !== "prior" && op.id !== "unseen") ?? [],
		incomplete: "page unavailable",
	}));
	expect((await admin("reconcile")).status).toBe(409);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 3000,
		operations: s.operations?.filter((op) => op.id !== "unseen") ?? [],
	}));
	expect((await admin("reconcile")).status).toBe(200);
	expect({
		blocked: !!t.ledger().discrepancy,
		booked: row(t).refundedAmountMinor,
		due: !!row(t).nextReconcileAt,
	}).toSatisfy(
		(s: { blocked: boolean; booked: number; due: boolean }) =>
			s.blocked || s.booked === 4000 || s.due,
	);
});

it("books what an incomplete snapshot lists but never clears a block with it", async () => {
	const { t, admin, ops } = await settled();
	ops.push(refund("excess", 11000));
	await admin("reconcile");
	const raised = t.ledger().discrepancy;
	expect(raised?.refundIds).toEqual(["excess"]);
	// The provider corrects the impossible refund and records a new one, but its refund list fails:
	// the snapshot is incomplete, and its totals report more than it lists.
	ops[ops.length - 1] = refund("excess", 0, { state: "failed" });
	ops.push(refund("listed", 1000));
	t.gateway.snapshotOverrides.push((state) => ({
		...state,
		refundedAmountMinor: state.refundedAmountMinor + 4000,
		incomplete: "refund list page 2 failed",
	}));
	expect((await admin("reconcile")).status).toBe(200);
	// The unlisted 4,000 joins the block under a new generation, so a pass planned before it cannot
	// clear it.
	const held = t.ledger().discrepancy;
	expect(row(t).refundedAmountMinor).toBe(1000);
	expect(held?.generation).not.toBe(raised?.generation);
	expect(held?.unexplained?.refunds).toMatchObject({ requiredMinor: 5000, unexplainedMinor: 4000 });
	// A complete read that lists only 1,000 is an older projection: the block stands.
	expect((await admin("reconcile")).status).toBe(200);
	expect([t.ledger().discrepancy?.generation, refundableMinor(row(t))]).toEqual([
		held?.generation,
		5000,
	]);
});

it("never lets an incomplete snapshot cover a required refund on a provider without refund reads", async () => {
	const { t, admin, ops } = await settled({ without: ["fetchRefund"] });
	ops.push(refund("excess", 11000));
	await admin("reconcile");
	expect(t.ledger().discrepancy?.refundIds).toEqual(["excess"]);
	ops[ops.length - 1] = refund("excess", 0, { state: "failed" });
	t.gateway.snapshotOverrides.push((state) => ({ ...state, incomplete: "capped" }));
	await admin("reconcile");
	expect(t.ledger().discrepancy).toBeDefined();
	// Without refund reads, a complete snapshot that lists every required refund covers them.
	await admin("reconcile");
	expect(t.ledger().discrepancy).toBeUndefined();
});

it("still rejects an incomplete snapshot that lists more money than its totals", () => {
	const order = { currency: "SAR" } as Pick<OrderRecord, "currency">;
	const remote = {
		providerOrderId: "p",
		status: "partially_refunded" as const,
		totalAmount: { amount: "100.00", currency: "SAR" as const },
		capturedAmountMinor: 10000,
		refundedAmountMinor: 1000,
		operations: [
			{ id: "c", kind: "captured" as const, amountMinor: 10000, currency: "SAR" as const },
			refund("r", 2000),
		],
		incomplete: "list failed",
		raw: {},
	};
	expect(() => assertSnapshotTotals(order, remote)).toThrow(/disagree/);
	expect(() => assertSnapshotTotals(order, { ...remote, refundedAmountMinor: 3000 })).not.toThrow();
	const { incomplete: _partial, ...complete } = remote;
	expect(() => assertSnapshotTotals(order, { ...complete, refundedAmountMinor: 3000 })).toThrow(
		/disagree/,
	);
});

it.each([
	"limit",
	"gap",
	"scope",
] as const)("classifies the pass when a detail reports %s", async (kind) => {
	const { t, id } = await settled();
	const stored = row(t);
	const ledger = readLedger(stored.appliedOperations);
	ledger.discrepancy = {
		generation: "review",
		observedAt: new Date().toISOString(),
		reason: "missing document",
		refundIds: ["unavailable"],
	};
	stored.appliedOperations = writeLedger(ledger);
	vi.spyOn(t.fake, "fetchRefund").mockImplementation(async (_order, refundId) => {
		if (refundId === "unavailable") throw new Error("document unavailable");
		return {
			kind: "refunded",
			id: refundId,
			state: "failed",
			amountMinor: 0,
			currency: "SAR",
			order: { ...t.gateway.snapshot(id), incomplete: "detail coverage", incompleteKind: kind },
		};
	});
	const pass = await reconcileOrder(
		await t.context(),
		{ callbacks: undefined },
		t.fake,
		stored,
		id,
		{ refundIds: ["sample-detail"] },
	);
	expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("review");
	expect(pass.verdict?.complete).toBe(kind === "scope");
});

it("re-reads an incomplete Tap discovery with backoff until a complete read books the missing refund", async () => {
	const { api, t, admin } = await tapOrder({ reconcile: false });
	api.refundOnProvider(9);
	api.patch((charge) => {
		delete charge.refunds;
	});
	const list = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValue(new Error("service unavailable"));
	expect((await admin("reconcile")).status).toBe(200);
	const marker = () => t.ledger().incompleteRead;
	const first = marker();
	expect(first).toBeDefined();
	expect(row(t).nextReconcileAt).not.toBeNull();
	const due = () => {
		t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
	};
	const delays: number[] = [];
	for (let attempt = 1; attempt <= 3; attempt++) {
		due();
		const before = Date.now();
		const swept = await t.sweep();
		expect(swept.checked).toBe(1);
		// Nothing changed: the marker keeps its generation, and the sweeper backs off.
		expect(marker()).toEqual(first);
		expect(row(t).reconcileAttempts).toBe(attempt);
		delays.push(new Date(String(row(t).nextReconcileAt)).getTime() - before);
	}
	expect(delays[0]).toBeGreaterThanOrEqual(4 * 60_000);
	expect(delays[1]).toBeGreaterThan(delays[0] ?? 0);
	expect(delays[2]).toBeGreaterThan(delays[1] ?? 0);
	expect((await t.sweep()).checked).toBe(0);
	list.mockRestore();
	due();
	await t.sweep();
	// The first complete read books the refund and confirms the marker; one more complete read at
	// least DISCOVERY_CONFIRM_MS later clears it.
	expect(row(t).refundedAmountMinor).toBe(900);
	expect(marker()?.confirmedAt).toBeDefined();
	expect(row(t).nextReconcileAt).not.toBeNull();
	const ledger = t.ledger();
	if (ledger.incompleteRead)
		ledger.incompleteRead.confirmedAt = new Date(Date.now() - 6 * 60_000).toISOString();
	t.orderRow().appliedOperations = writeLedger(ledger);
	due();
	await t.sweep();
	expect(marker()).toBeUndefined();
	expect([row(t).refundedAmountMinor, row(t).nextReconcileAt ?? null]).toEqual([900, null]);
	expect(t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("withdraws a discovery confirmation when another incomplete read follows it", async () => {
	const { t, admin } = await settled();
	t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "page unavailable" }));
	await admin("reconcile");
	const first = t.ledger().incompleteRead;
	await admin("reconcile");
	expect(t.ledger().incompleteRead).toMatchObject({
		generation: first?.generation,
		confirmedAt: expect.any(String),
	});
	t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "page unavailable again" }));
	await admin("reconcile");
	const withdrawn = t.ledger().incompleteRead;
	expect(withdrawn?.confirmedAt).toBeUndefined();
	expect(withdrawn?.generation).not.toBe(first?.generation);
	// The next complete read starts the confirmation over: it confirms the new generation only.
	await admin("reconcile");
	expect(t.ledger().incompleteRead?.confirmedAt).toBeDefined();
	expect(row(t).nextReconcileAt).not.toBeNull();
});

it("keeps discovery when a detail settles an open refund beside an inconclusive lookup without an order", async () => {
	const { t, id, admin } = await settled();
	t.gateway.refundMode = "pending";
	expect((await admin("refund", { merchantRefundId: "mine", totalAmount: sar(200) })).status).toBe(
		200,
	);
	const old = t.gateway.snapshot(id);
	const op = t.gateway.order(id).operations.find((o) => o.kind === "refunded");
	if (!op) throw new Error("no refund operation");
	op.state = "succeeded";
	vi.spyOn(t.fake, "fetchOrder").mockResolvedValueOnce(old);
	const find = vi
		.spyOn(t.fake, "findRefund")
		.mockResolvedValue({ status: "inconclusive", reason: "could not return a complete search" });
	expect((await admin("reconcile")).status).toBe(200);
	expect(find).toHaveBeenCalled();
	expect(row(t).refundedAmountMinor).toBe(200);
	expect([!!t.ledger().incompleteRead, !!row(t).nextReconcileAt]).toEqual([true, true]);
});

it("a partial Tap collection on first capture schedules another read for the missing refund", async () => {
	const { api, t, admin } = await tapOrder({ reconcile: false });
	api.refundOnProvider(9);
	api.patch((charge) => {
		delete charge.refunds;
	});
	const list = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new Error("service unavailable"));
	expect((await admin("reconcile")).status).toBe(200);
	expect(list).toHaveBeenCalled();
	expect(t.callbacksOf("onRefunded")).toHaveLength(0);
	expect({
		refunded: row(t).refundedAmountMinor ?? 0,
		scheduled: row(t).nextReconcileAt != null,
	}).toEqual({ refunded: 0, scheduled: true });
});

it("exposes Tap's incomplete reason only on the admin refresh and books the missing refund on a later complete read", async () => {
	const { api, t, id, admin } = await tapOrder({ reconcile: false });
	api.refundOnProvider(9);
	api.patch((charge) => {
		delete charge.refunds;
	});
	const failure = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValue(new Error("temporary outage"));
	const route = `/orders/${id}?refresh=true`;
	const staff = await t.http("GET", `/gcc-payments/admin${route}`, { headers: t.adminHeaders });
	const buyer = await t.http("GET", `/gcc-payments${route}`, { headers: t.user });
	expect(staff.body.remote).toHaveProperty("incomplete");
	expect(buyer.body.remote).toHaveProperty("capturedAmountMinor", 1050);
	expect(buyer.body.remote).not.toHaveProperty("incomplete");
	failure.mockRestore();
	await admin("reconcile");
	await admin("reconcile");
	expect([row(t).refundedAmountMinor, t.callbacksOf("onRefunded").length]).toEqual([900, 1]);
});

it("Tap books a failed pending refund after its named read raced the initial capture", async () => {
	const { api, t, id, admin } = await tapOrder({ show: null });
	api.show("charge-initiated-sar");
	const fetch = api.provider.fetchOrder.bind(api.provider);
	const pending = api.refundOnProvider(9);
	const native = String(pending.id);
	api.refunds.delete(native);
	// The charge GET precedes capture. The named refund GET follows it.
	vi.spyOn(api.provider, "fetchOrder").mockImplementationOnce(async (...args) => {
		const old = await fetch(...args);
		api.show("charge-captured-sar");
		pending.status = "PENDING";
		api.refunds.set(native, pending);
		return old;
	});
	await expect(
		reconcileOrder(await t.context(), { callbacks: undefined }, api.provider, row(t), id, {
			refundIds: [native],
		}),
	).rejects.toThrow(/exceed/);
	expect(t.ledger().discrepancy?.refundEvidence?.[native]?.detail).toEqual({
		state: "pending",
		amountMinor: 900,
	});
	pending.status = "FAILED";
	expect((await admin("reconcile")).status).toBe(200);
	expect([t.ledger().discrepancy, refundableMinor(row(t))]).toEqual([undefined, 1050]);
});

it("Tap keeps discovery scheduled when its refund list recovers before the new refund is visible", async () => {
	const { api, t, admin } = await tapOrder({ reconcile: false });
	api.refundOnProvider(9);
	api.patch((charge) => {
		delete charge.refunds;
	});
	const list = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new Error("list unavailable"))
		.mockResolvedValueOnce({ refunds: [], has_more: false });
	await admin("reconcile");
	expect(t.ledger().incompleteRead).toBeDefined();
	t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
	await t.sweep();
	list.mockRestore();
	expect({
		booked: row(t).refundedAmountMinor,
		scheduled: row(t).nextReconcileAt != null,
	}).toSatisfy((s: { booked: number; scheduled: boolean }) => s.booked === 900 || s.scheduled);
});

it("a slow Tap read started before confirmation cannot provide the later freshness check", async () => {
	const { api, t, admin } = await tapOrder();
	api.refundOnProvider(3);
	api.patch((charge) => {
		delete charge.refunds;
	});
	const list = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new Error("outage"))
		.mockResolvedValue({ refunds: [], has_more: false });
	expect((await admin("reconcile")).status).toBe(200);
	expect(t.ledger().incompleteRead).toBeDefined();
	const started = deferred();
	const release = deferred();
	const read = api.provider.fetchOrder.bind(api.provider);
	const fetch = vi.spyOn(api.provider, "fetchOrder").mockImplementationOnce(async (...args) => {
		const older = await read(...args);
		started.resolve();
		await release.promise;
		return older;
	});
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const slow = admin("reconcile");
		await started.promise;
		expect((await admin("reconcile")).status).toBe(200);
		expect(t.ledger().incompleteRead?.confirmedAt).toBeDefined();
		list.mockRestore();
		vi.setSystemTime(Date.now() + 360_000);
		release.resolve();
		expect((await slow).status).toBe(200);
		expect([row(t).refundedAmountMinor, !!row(t).nextReconcileAt]).toEqual([0, true]);
	} finally {
		release.resolve();
		vi.useRealTimers();
		fetch.mockRestore();
		list.mockRestore();
	}
});

it("ends discovery after a recovered ordinary Tap refund and two spaced complete reads", async () => {
	const { api, t, admin } = await tapOrder();
	api.onRefund = (body) => {
		api.refundOnProvider(2, body.reference as Record<string, unknown>);
		api.refundOnProvider(3, { merchant: "dashboard" });
		throw new TypeError("committed");
	};
	expect((await admin("refund", { merchantRefundId: "own", totalAmount: sar(200) })).status).toBe(
		200,
	);
	expect(row(t).refundedAmountMinor).toBe(500);
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		expect((await admin("reconcile")).status).toBe(200);
		expect(t.ledger().incompleteRead?.confirmedAt).toBeTruthy();
		vi.setSystemTime(Date.now() + DISCOVERY_CONFIRM_MS + 1);
		expect((await admin("reconcile")).status).toBe(200);
		expect(t.ledger().incompleteRead).toBeUndefined();
		expect(row(t).nextReconcileAt).toBeFalsy();
	} finally {
		vi.useRealTimers();
	}
});

it("preserves a new unlisted Tap refund when a complete old charge returns", async () => {
	const { api, t, admin } = await tapOrder({ reconcile: false });
	const old = api.refundOnProvider(3);
	expect((await admin("reconcile")).status).toBe(200);
	const newer = api.refundOnProvider(3);
	let partial = true;
	api.patch((c) => {
		const refunds = c.refunds as { refund: Array<Record<string, unknown>> };
		refunds.refund = partial
			? refunds.refund
					.filter((r) => r.id === newer.id)
					.map((r) => ({ ...r, id: "re_unreadable.id" }))
			: refunds.refund.filter((r) => r.id === old.id);
	});
	vi.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new TypeError("partial index"))
		.mockResolvedValue({ refunds: [], has_more: false });
	expect((await admin("reconcile")).status).toBe(200);
	expect(refundableMinor(row(t))).toBe(450);
	partial = false;
	expect((await admin("reconcile")).status).toBe(200);
	expect(refundableMinor(row(t))).toBeLessThanOrEqual(450);
});

it("a complete earlier Tap prefix cannot explain an as-yet-unbooked different refund", async () => {
	const { api, t, admin } = await tapOrder();
	const older = api.refundOnProvider(3);
	const missing = api.refundOnProvider(3);
	let partial = true;
	api.patch((c) => {
		const entries = c.refunds as { refund: Array<Record<string, unknown>> };
		entries.refund = partial
			? entries.refund.filter((r) => r.id === missing.id).map((r) => ({ ...r, id: "re_bad.id" }))
			: entries.refund.filter((r) => r.id === older.id);
	});
	vi.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new Error("index unavailable"))
		.mockResolvedValue({ refunds: [], has_more: false });
	expect((await admin("reconcile")).status).toBe(200);
	expect(t.ledger().discrepancy?.unexplained?.refunds?.requiredMinor).toBe(300);
	partial = false;
	expect((await admin("reconcile")).status).toBe(200);
	expect([row(t).refundedAmountMinor, refundableMinor(row(t)), !!t.ledger().discrepancy]).toEqual([
		300,
		450,
		true,
	]);
});

it("a Tap refund already listed pending beside missing settled money cannot later explain that money", async () => {
	const { api, t, admin } = await tapOrder();
	const own = api.refundOnProvider(3);
	own.status = "PENDING";
	const missing = api.refundOnProvider(3);
	let partial = true;
	api.patch((c) => {
		const rows = c.refunds as { refund: Array<Record<string, unknown>> };
		rows.refund = partial
			? rows.refund.map((r) => (r.id === missing.id ? { ...r, id: "re_bad.id" } : r))
			: rows.refund.filter((r) => r.id !== missing.id);
	});
	const list = api.provider.client.listRefunds.bind(api.provider.client);
	vi.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new Error("timeout"))
		.mockImplementation(async (...args) => {
			const page = await list(...args);
			return { ...page, refunds: page.refunds.filter((r) => r.id !== missing.id) };
		});
	expect((await admin("reconcile")).status).toBe(200);
	expect([
		row(t).pendingRefundAmountMinor,
		t.ledger().discrepancy?.unexplained?.refunds?.requiredMinor,
	]).toEqual([300, 300]);
	own.status = "REFUNDED";
	partial = false;
	expect((await admin("reconcile")).status).toBe(200);
	expect([row(t).refundedAmountMinor, refundableMinor(row(t)), !!t.ledger().discrepancy]).toEqual([
		300,
		450,
		true,
	]);
});

it("Tap keeps refund discovery scheduled after a partial page conflicts with an older reservation", async () => {
	const { api, t, admin } = await tapOrder({ reconcile: false });
	const prior = api.refundOnProvider(8);
	prior.status = "PENDING";
	expect((await admin("reconcile")).status).toBe(200);
	expect(row(t).pendingRefundAmountMinor).toBe(800);
	prior.status = "FAILED";
	const visible = api.refundOnProvider(3);
	const hidden = api.refundOnProvider(1);
	let partial = true;
	api.patch((c) => {
		const refunds = c.refunds as { refund: Array<Record<string, unknown>> };
		refunds.refund = refunds.refund.filter((r) =>
			partial ? r.id === visible.id : r.id !== hidden.id,
		);
	});
	const original = api.provider.client.listRefunds.bind(api.provider.client);
	vi.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new Error("index offline"))
		.mockImplementation(async (...args) => {
			const page = await original(...args);
			return { ...page, refunds: page.refunds.filter((r) => r.id !== hidden.id) };
		});
	vi.spyOn(api.provider.client, "retrieveRefund").mockRejectedValueOnce(
		new Error("detail offline"),
	);
	expect((await admin("reconcile")).status).toBe(409);
	partial = false;
	expect((await admin("reconcile")).status).toBe(200);
	expect({ booked: row(t).refundedAmountMinor, due: !!row(t).nextReconcileAt }).toSatisfy(
		(s: { booked: number; due: boolean }) => s.booked === 400 || s.due,
	);
});

it("suspends a Tap replay when the fresh order still shows missing refunds", async () => {
	const { api, t, admin } = await tapOrder();
	const body = { merchantRefundId: "own", totalAmount: sar(800) };
	api.onRefund = () => {
		throw new TypeError("dropped");
	};
	expect((await admin("refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.ageCommands();
	api.refundOnProvider(4, { merchant: "dashboard" });
	api.patch((c) => {
		c.refunds = {
			summary: { charge_amount: 10.5, refund_amount: 4, refunded_count: 1, remaing_amount: 6.5 },
		};
	});
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	api.onRefund = () =>
		api.json({ errors: [{ code: "9997", description: "insufficient balance" }] }, 400);
	const sent = () => api.requests.filter((r) => r.path === "/v2/refunds").length;
	const before = sent();
	await admin("refund", body);
	expect(t.ledger().incompleteRead).toBeDefined();
	expect(sent() - before).toBe(0);
});

it("retains a same-pass Tap summary gap when the follow-up charge comes from a lagging view", async () => {
	const { api, t, id, admin } = await tapOrder();
	api.onRefund = () => {
		throw new TypeError("response lost");
	};
	const big = { merchantRefundId: "r16", totalAmount: sar(800) };
	expect((await admin("refund", big)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.ageCommands();
	const old = await api.provider.client.retrieveCharge(id);
	api.refundOnProvider(4, { merchant: "dashboard" });
	api.patch((charge) => {
		charge.refunds = {
			summary: { charge_amount: 10.5, refund_amount: 4, refunded_count: 1, remaing_amount: 6.5 },
		};
	});
	const newer = await api.provider.client.retrieveCharge(id);
	vi.spyOn(api.provider.client, "retrieveCharge")
		.mockResolvedValueOnce(newer)
		.mockResolvedValue(old);
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	const lookup = vi.spyOn(api.provider, "findRefund");
	const sends = vi.spyOn(api.provider.client, "createRefund");
	api.onRefund = () =>
		api.json({ errors: [{ code: "9997", description: "insufficient balance" }] }, 400);
	await admin("refund", big);
	expect((await lookup.mock.results[0]?.value)?.order?.incompleteKind).toBe("gap");
	expect(sends).toHaveBeenCalledTimes(0);
});

it("keeps a Tap success listed for this charge when its detail still says pending", async () => {
	const { api, t, admin } = await tapOrder();
	const recorded = api.refundOnProvider(2);
	api.patch((charge) => {
		const entries = (charge.refunds as { refund: Array<Record<string, unknown>> }).refund;
		for (const entry of entries) entry.status = "PENDING";
	});
	const detail = await api.provider.client.retrieveRefund(String(recorded.id));
	vi.spyOn(api.provider.client, "retrieveRefund").mockResolvedValue({
		...detail,
		status: "PENDING",
	});
	const fetch = vi.spyOn(api.provider, "fetchOrder");
	expect((await admin("reconcile")).status).toBe(200);
	expect([
		row(t).refundedAmountMinor,
		row(t).pendingRefundAmountMinor,
		(await fetch.mock.results[0]?.value)?.incompleteKind,
	]).toEqual([200, 0, "gap"]);
});

it("preserves a Tap lookup's failed-list gap when its charge GET still shows the unpaid version", async () => {
	const { api, t, id, admin } = await tapOrder();
	api.show("charge-initiated-sar");
	const old = await api.provider.client.retrieveCharge(id);
	api.show("charge-captured-sar");
	api.onRefund = (body) => {
		const item = api.refundOnProvider(2, body.reference as Record<string, unknown>);
		item.status = "PENDING";
		return api.json(item);
	};
	expect((await admin("refund", { merchantRefundId: "r16", totalAmount: sar(200) })).status).toBe(
		200,
	);
	const read = api.provider.fetchOrder.bind(api.provider);
	const fetch = vi.spyOn(api.provider, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("tap", "unidentified refund", {
			unexplained: { refundMinor: 300 },
		}),
	);
	expect((await admin("reconcile")).status).toBe(409);
	const generation = t.ledger().discrepancy?.generation;
	fetch.mockImplementationOnce(async (...args) => {
		const primary = await read(...args);
		vi.spyOn(api.provider.client, "retrieveCharge").mockResolvedValueOnce(old);
		vi.spyOn(api.provider.client, "listRefunds").mockRejectedValueOnce(
			new TypeError("unavailable"),
		);
		return primary;
	});
	const lookup = vi.spyOn(api.provider, "findRefund");
	const lift = await admin("resolve-discrepancy", { generation, reason: "checking refund" });
	const searched = await lookup.mock.results[0]?.value;
	expect(searched).toMatchObject({
		status: "inconclusive",
		reason: expect.stringContaining("listing refunds failed"),
	});
	expect([searched?.order?.incompleteKind, lift.status, !!t.ledger().discrepancy]).toEqual([
		"gap",
		409,
		true,
	]);
});

it("retains the four refunds on a same-key Tap checkout replay despite a lagging verification", async () => {
	const api = tapApi();
	const t = await adapterInstance(api.provider, { amountMinor: 1050 });
	const body = { provider: "tap", orderReferenceId: "review" };
	api.createFailure = "lost";
	expect((await t.startCheckout(body)).status).toBeGreaterThanOrEqual(500);
	t.lapseClaim();
	api.show("charge-partially-refunded-sar");
	vi.spyOn(api.provider.client, "listCharges").mockRejectedValue(new TypeError("list down"));
	const read = api.provider.client.retrieveCharge.bind(api.provider.client);
	vi.spyOn(api.provider.client, "retrieveCharge").mockImplementationOnce(async (...args) => {
		api.show("charge-captured-sar");
		return read(...args);
	});
	expect((await t.startCheckout(body)).status).toBe(200);
	expect(api.requests.filter((r) => r.path === "/v2/charges")).toHaveLength(2);
	expect([
		row(t).capturedAmountMinor,
		row(t).refundedAmountMinor,
		!!row(t).nextReconcileAt,
	]).toEqual([1050, 750, expect.any(Boolean)]);
});

it.each([
	"cached local row",
	"matching list and detail",
] as const)("keeps a Tap refund protected across lagging lists (%s)", async (mode) => {
	const { api, t, id, admin } = await tapOrder({ reconcile: false });
	const provider = api.provider;
	const first = api.refundOnProvider(3);
	first.status = "PENDING";
	expect((await admin("reconcile")).status).toBe(200);
	expect(row(t).pendingRefundAmountMinor).toBe(300);
	const beforeBlock = structuredClone(row(t));
	// The 300 refund failed before the 900 refund succeeded. Both provider balances fit the charge.
	first.status = "FAILED";
	const second = api.refundOnProvider(9);
	let includeSecond = mode === "matching list and detail";
	const readOrder = provider.fetchOrder.bind(provider);
	provider.fetchOrder = async (...args) => {
		// Both lists serve an older view; individual GETs still see the current refunds.
		const current = [...api.refunds];
		api.refunds.clear();
		if (includeSecond) api.refunds.set(String(second.id), second);
		try {
			return await readOrder(...args);
		} finally {
			for (const [key, value] of current) api.refunds.set(key, value);
		}
	};
	let firstDetailOffline = true;
	const detailReads: string[] = [];
	const readDetail = provider.fetchRefund.bind(provider);
	provider.fetchRefund = async (...args) => {
		detailReads.push(args[1]);
		if (args[1] === first.id && firstDetailOffline) throw new Error("detail timed out");
		return readDetail(...args);
	};
	const ctx = await t.context();
	const engine = { callbacks: undefined };
	await expect(
		reconcileOrder(ctx, engine, provider, row(t), id, { refundIds: [String(second.id)] }),
	).rejects.toThrow(/exceed/);
	expect(t.ledger().discrepancy).toBeDefined();
	if (mode === "cached local row") expect(t.ledger().discrepancy?.refundIds).toContain(second.id);
	includeSecond = false;
	firstDetailOffline = false;
	detailReads.length = 0;
	await new Promise((resolve) => setTimeout(resolve, 5));
	// The webhook dispatcher can retain this row across onPayload before calling reconcileOrder.
	await reconcileOrder(
		ctx,
		engine,
		provider,
		mode === "cached local row" ? beforeBlock : row(t),
		id,
	);
	const current = row(t);
	if (readLedger(current.appliedOperations).discrepancy) return;
	expect({
		available: refundableMinor(current),
		secondDetailRead: detailReads.includes(String(second.id)),
	}).toEqual({ available: 150, secondDetailRead: true });
});

it("admin reconcile retains the block or reserves the listed-only pending sibling", async () => {
	const { api, t, id, admin } = await tapOrder();
	const trigger = api.refundOnProvider(11);
	const pending = api.refundOnProvider(4);
	pending.status = "PENDING";
	const pendingId = String(pending.id);
	api.patch((body) => {
		const summaries = body.refunds as { refund: Array<{ id: string }> };
		summaries.refund = summaries.refund.filter((r) => r.id !== pendingId);
	});
	const listed = (amount: number): TapRefund => ({
		...refundFixture("refund-get-sar"),
		id: pendingId,
		amount,
		status: "PENDING",
	});
	const list = vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({
		has_more: false,
		refunds: [listed(3), listed(4)],
	});
	const detail = vi
		.spyOn(api.provider.client, "retrieveRefund")
		.mockRejectedValue(new Error("unavailable"));
	expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	expect(t.ledger().discrepancy?.refundIds).toContain(trigger.id);
	detail.mockRestore();
	trigger.status = "FAILED";
	api.show("charge-captured-sar");
	api.patch((body) => {
		delete body.refunds;
	});
	list.mockResolvedValue({ refunds: [], has_more: false });
	expect((await admin("reconcile")).status).toBe(200);
	expect(await api.provider.fetchRefund(id, pendingId, logs().ctx)).toMatchObject({
		state: "pending",
		amountMinor: 400,
	});
	const after = t.ledger();
	const entry = after.entries[`tap:refunded:${pendingId}`];
	expect(
		Boolean(after.discrepancy) || (entry?.kind === "refunded" && entry.open?.amountMinor === 400),
	).toBe(true);
});

/**
 * A Tap order with a dashboard refund the charge shows pending and the refund list never shows
 * (reserved SAR 3.00 when `known`), then a refund command whose reply was lost, so the next refresh
 * runs the lookup inline. Unknown, the dashboard refund appears only after the command, settled.
 */
async function dashboardReservation(known = true) {
	const { api, t, id } = await tapOrder();
	const refresh = () =>
		t.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: t.user });
	let dashboardId = "";
	const createDashboard = (status: string) => {
		const dashboard = api.refundOnProvider(3, {});
		dashboard.status = status;
		dashboardId = String(dashboard.id);
	};
	if (known) createDashboard("PENDING");
	const realList = api.provider.client.listRefunds.bind(api.provider.client);
	/** What the list shows of the dashboard refund on each call of a refresh (nothing by default). */
	const list: { show?: (row: TapRefund, call: number) => TapRefund | undefined } = {};
	let listCalls = 0;
	vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (body) => {
		const page = await realList(body);
		listCalls += 1;
		const rows = page.refunds.filter((r) => r.id !== dashboardId);
		const own = page.refunds.find((r) => r.id === dashboardId);
		const shown = own && list.show ? list.show(own, listCalls) : undefined;
		return { ...page, refunds: shown ? [...rows, shown] : rows };
	});
	await refresh();
	const reservedOf = async () =>
		(await openRefunds(t, id)).find((open) => open.refundId === dashboardId)?.reservedMinor ?? 0;
	if (known) expect(await reservedOf()).toBe(300);
	let reference: Record<string, unknown> = {};
	api.onRefund = (body) => {
		reference = body.reference as Record<string, unknown>;
		throw new Error("lost reply");
	};
	await t.admin(id, "refund", { totalAmount: sar(200), merchantRefundId: "lost" });
	api.refundOnProvider(2, reference);
	if (!known) createDashboard("REFUNDED");
	listCalls = 0;
	/**
	 * Charge reads from here on: read 1 (the refresh's order read) as Tap has it when `known`; read 2
	 * (the lookup's first, shown not yet captured) and later reads with the dashboard entry as `entry`
	 * says.
	 */
	const chargeReads = (entry: (item: TapEmbeddedRefund, read: number) => TapEmbeddedRefund[]) => {
		const realCharge = api.provider.client.retrieveCharge.bind(api.provider.client);
		let reads = 0;
		return vi.spyOn(api.provider.client, "retrieveCharge").mockImplementation(async (chargeId) => {
			const body = await realCharge(chargeId);
			reads += 1;
			if (reads === 1 && known) return body;
			const entries = (body.refunds?.refund ?? []).flatMap((item) =>
				item.id === dashboardId ? entry(item, reads) : [item],
			);
			return {
				...body,
				...(reads === 2 ? { status: "INITIATED" } : {}),
				refunds: { refund: entries },
			};
		});
	};
	/** The dashboard refund's own GET fails, or answers FAILED; every other GET answers as Tap has it. */
	const ownRead = (fails: boolean) => {
		const realRefund = api.provider.client.retrieveRefund.bind(api.provider.client);
		return vi.spyOn(api.provider.client, "retrieveRefund").mockImplementation(async (refundId) => {
			if (refundId !== dashboardId) return realRefund(refundId);
			if (fails) throw new Error("detail temporarily unavailable");
			return { ...(await realRefund(refundId)), status: "FAILED" };
		});
	};
	return {
		api,
		t,
		id,
		refresh,
		list,
		reservedOf,
		chargeReads,
		ownRead,
		get dashboardId() {
			return dashboardId;
		},
	};
}

/** One charge read shows the dashboard refund settled; every later one shows it failed. */
async function refreshAcrossReads(ownReadFails: boolean) {
	const run = await dashboardReservation();
	const reads = run.chargeReads((item, read) => [
		{ ...item, status: read === 2 ? "REFUNDED" : "FAILED" },
	]);
	run.ownRead(ownReadFails);
	expect(await run.reservedOf()).toBe(300);
	const lookup = vi.spyOn(run.api.provider, "findRefund");
	expect((await run.refresh()).status).toBe(200);
	expect(lookup).toHaveBeenCalledTimes(1);
	expect(reads.mock.calls.length).toBeGreaterThanOrEqual(3);
	const answer = await lookup.mock.results[0]?.value;
	return {
		answer: answer?.status as string | undefined,
		booked: answer?.order?.operations?.find((op: { id: string }) => op.id === run.dashboardId) as
			| { state?: string; disputed?: boolean }
			| undefined,
		reservedMinor: await run.reservedOf(),
	};
}

it("a reserved charge-only refund is not released by a pass that also saw it settled", async () => {
	const run = await refreshAcrossReads(true);
	// The reservation stands until the conflict is resolved.
	expect({ answer: run.answer, reservedMinor: run.reservedMinor }).toEqual({
		answer: "inconclusive",
		reservedMinor: 300,
	});
});

it("the same pass with a successful own GET keeps the reservation", async () => {
	const run = await refreshAcrossReads(false);
	// The command's own refund is consistent everywhere, so its lookup is found; the dashboard refund
	// is booked pending and disputed and stays reserved.
	expect({
		answer: run.answer,
		state: run.booked?.state,
		disputed: run.booked?.disputed,
		reservedMinor: run.reservedMinor,
	}).toEqual({ answer: "found", state: "pending", disputed: true, reservedMinor: 300 });
});

it("a reservation the engine already holds is never lowered by the smaller claim", async () => {
	const run = await dashboardReservation();
	run.list.show = (listed) => ({ ...listed, status: "REFUNDED", amount: 1 });
	run.chargeReads((item, read) =>
		read === 2 ? [{ ...item, status: "REFUNDED" }] : [{ ...item, status: "FAILED", amount: 1 }],
	);
	run.ownRead(true);
	const lookup = vi.spyOn(run.api.provider, "findRefund");
	expect((await run.refresh()).status).toBe(200);
	const answer = await lookup.mock.results[0]?.value;
	const booked = answer?.order?.operations?.find((op: { id: string }) => op.id === run.dashboardId);
	// The lookup's order carries the larger claim an earlier read saw, and the reservation stays.
	expect({ amount: booked?.amountMinor, disputed: booked?.disputed }).toEqual({
		amount: 300,
		disputed: true,
	});
	expect(await run.reservedOf()).toBe(300);
});

it("a refund the engine first sees in that lookup is reserved at the largest success; refunds stay blocked", async () => {
	const run = await dashboardReservation(false);
	run.list.show = (listed, call) =>
		call === 2 ? { ...listed, status: "REFUNDED", amount: 1 } : undefined;
	run.chargeReads((item, read) =>
		read === 1
			? []
			: read === 2
				? [{ ...item, status: "REFUNDED" }]
				: [{ ...item, status: "FAILED", amount: 1 }],
	);
	run.ownRead(true);
	expect((await run.refresh()).status).toBe(200);
	const blocked = await run.t.admin(run.id, "refund", {
		totalAmount: sar(100),
		merchantRefundId: "after",
	});
	expect(blocked.status).toBe(409);
	expect(await run.reservedOf()).toBe(300);
});

it("books new listed pending rows from their own reads, complete", async () => {
	const charge = chargeFixture("charge-captured-sar");
	charge.refunds = { refund: [] };
	const a = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		id: "re_A",
		amount: 2,
		status: "PENDING",
	};
	// Two refunds copied from one recording would contest its key, making the read a gap.
	const b = withOwnKey({ ...a, id: "re_B" });
	// Both pending at list and first detail. Then A settles, then B settles.
	const { provider, http } = tapAdapter([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [a, b], has_more: false } },
		{ method: "GET", path: "/v2/refunds/re_A", body: a },
		{ method: "GET", path: "/v2/refunds/re_B", body: { ...b, status: "REFUNDED" } },
	]);
	const state = await provider.fetchOrder(charge.id, logs().ctx);
	expect(
		state.operations?.filter((o) => o.kind === "refunded").map((o) => [o.id, o.state]),
	).toEqual([
		["re_A", "pending"],
		["re_B", "succeeded"],
	]);
	expect(http.calls.filter((call) => call.path.startsWith("/v2/refunds/re_"))).toHaveLength(2);
	expect(state.incomplete).toBeUndefined();
});

it("a list-only unreadable Tap success contributes to the reported spending floor", async () => {
	const charge = chargeFixture("charge-captured-sar");
	delete charge.refunds;
	const listed = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		id: "re_opaque.invalid",
		amount: 3,
		status: "REFUNDED",
		live_mode: false,
	};
	const { provider } = tapAdapter([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [listed], has_more: false } },
	]);
	const state = await provider.fetchOrder(charge.id, logs().ctx);
	expect(state.incomplete).toBeDefined();
	expect(state.refundedAmountMinor).toBe(300);
});

it("uses changed rows on a stable Tap head page when classifying completeness", async () => {
	const { provider } = tapApi();
	const charge = chargeFixture("charge-captured-sar");
	const template = refundFixture("refund-get-sar");
	const a = { ...template, id: "re_first", status: "PENDING", amount: 2 };
	const b = { ...template, id: "re_last", status: "REFUNDED", amount: 2 };
	charge.refunds = { refund: [{ ...a }] };
	const fillers = Array.from({ length: 49 }, (_, i) => ({
		...a,
		id: `re_fill_${i}`,
		status: "FAILED",
	}));
	let after = false;
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
	vi.spyOn(provider.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
		if (starting_after) {
			after = true;
			return { refunds: [b], has_more: false };
		}
		return {
			refunds: [{ ...a, status: after ? "REFUNDED" : "PENDING" }, ...fillers],
			has_more: true,
		};
	});
	const remote = await provider.fetchOrder(charge.id, logs().ctx);
	expect(remote.refundedAmountMinor === 400 || !!remote.incomplete).toBe(true);
});

it("keeps a row newly visible below the same head during Tap pagination", async () => {
	const template = refundFixture("refund-get-sar");
	const rows = Array.from({ length: 51 }, (_, i) => ({
		...template,
		id: `re_old_${i}`,
		created: String(1796244026000 - 2000 * i),
		status: "FAILED",
		amount: 1,
	}));
	const fresh = {
		...template,
		id: "re_delayed",
		created: "1796244025000",
		status: "REFUNDED",
		amount: 2,
	};
	const { provider, list, detail } = tapReads();
	const head = rows[0];
	if (!head) throw new Error("no head row");
	list
		.mockResolvedValueOnce({ refunds: rows.slice(0, 50), has_more: true })
		.mockResolvedValueOnce({ refunds: rows.slice(50), has_more: false })
		.mockResolvedValueOnce({ refunds: [head, fresh, ...rows.slice(1, 49)], has_more: true });
	// The settled row the charge does not embed is booked from its own read.
	detail.mockResolvedValue({ ...fresh });
	const charge = chargeFixture("charge-captured-sar");
	const result = await provider.fetchOrder(charge.id, logs().ctx);
	expect([result.refundedAmountMinor, result.incompleteKind]).toEqual([200, "gap"]);
});

it("marks a missing known refund as a gap when its individual read is unavailable", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const newer = { ...refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };
	const { provider } = tapReads({
		entries: [newer],
		rows: [newer],
		detailError: new Error("offline"),
	});
	const seen = await provider.fetchOrder(charge.id, {
		...logs().ctx,
		knownRefunds: new Map([["re_older", { state: "succeeded", amountMinor: 200 } as const]]),
	});
	expect(seen.incompleteKind).toBe("gap");
});

it("reserves a contested refund when an individual read reports the opposite terminal state", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const listed = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		amount: 1,
		status: "REFUNDED",
	};
	const { provider, detail } = tapReads({
		entries: [{ ...listed, status: "PENDING" }],
		rows: [listed],
	});
	detail.mockResolvedValue({ ...listed, status: "FAILED" });
	const seen = await provider.fetchOrder(charge.id, logs().ctx);
	expect(seen.incompleteKind).toBe("gap");
	expect(seen.operations?.find((op) => op.id === listed.id)?.state).toBe("pending");
});

it("reaches each independently readable known omission across successive detail budgets", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const receiptRow = refundFixture("refund-get-sar");
	const knownRefunds = new Map(
		Array.from(
			{ length: 26 },
			(_, i) => [`re_archive_${i}`, { state: "succeeded" as const, amountMinor: 1 }] as const,
		),
	);
	const { provider, detail } = tapReads({ entries: [] });
	detail.mockImplementation(async (refundId) => ({
		...receiptRow,
		id: refundId,
		charge_id: charge.id,
		amount: 0.01,
		status: "REFUNDED",
	}));
	for (let pass = 0; pass < 2; pass++)
		await provider.fetchOrder(charge.id, { ...logs().ctx, knownRefunds });
	expect(new Set(detail.mock.calls.map(([refundId]) => refundId)).size).toBe(26);
});

describe("unshownRefunds and the reducer's hold", () => {
	function bookedLedger(...entries: Array<[string, number, "succeeded" | "pending"]>): Ledger {
		const ledger: Ledger = { entries: {} };
		for (const [id, amountMinor, state] of entries)
			ledger.entries[`fake:refunded:${id}`] =
				state === "succeeded"
					? { kind: "refunded", id, succeeded: { amountMinor } }
					: { kind: "refunded", id, open: { state, amountMinor } };
		return ledger;
	}
	/** A read planned against `from`, expected to show the refunds in `expected`. */
	const shown = (
		refunds: ShownRefunds["refunds"],
		expected: string[],
		from: Ledger,
		refundedMinor = refunds
			.filter((r) => r.state === "succeeded")
			.reduce((sum, r) => sum + r.amountMinor, 0),
	): ShownRefunds => ({
		refunds,
		refundedMinor,
		planned: new Map([...refundPlan(from)].filter(([id]) => expected.includes(id))),
		providerOrderId: "ord",
	});

	it("does not count a booked success still shown pending at its amount (a lagging read)", () => {
		const booked = bookedLedger(["r1", 1000, "succeeded"]);
		expect(
			unshownRefunds(booked, [
				shown([{ id: "r1", state: "pending", amountMinor: 1000 }], ["r1"], booked),
			]),
		).toEqual({ refundIds: [], shortfallMinor: 0 });
		expect(
			unshownRefunds(booked, [
				shown([{ id: "r1", state: "failed", amountMinor: 1000 }], ["r1"], booked),
			]),
		).toEqual({ refundIds: ["r1"], shortfallMinor: 1000 });
	});

	it("expects only the refunds the read was planned against, and none an operator acknowledged", () => {
		const booked = bookedLedger(["r1", 1000, "succeeded"], ["r2", 300, "succeeded"]);
		// r2 was booked after the read was planned: not expected of it.
		expect(unshownRefunds(booked, [shown([], ["r1"], booked)])).toEqual({
			refundIds: ["r1"],
			shortfallMinor: 1000,
		});
		const acknowledged = bookedLedger(["r1", 1000, "succeeded"]);
		const entry = acknowledged.entries["fake:refunded:r1"];
		if (entry?.kind === "refunded")
			entry.money = {
				floorMinor: 1000,
				claimMinor: 1000,
				generation: "g1",
				acknowledged: { resolution: "lift-1", amountMinor: 1000 },
			};
		expect(unshownRefunds(acknowledged, [shown([], ["r1"], acknowledged)])).toEqual({
			refundIds: [],
			shortfallMinor: 0,
		});
		// A refund still open is not settled money the read must show.
		const open = bookedLedger(["r1", 1000, "pending"]);
		expect(unshownRefunds(open, [shown([], ["r1"], open)])).toEqual({
			refundIds: [],
			shortfallMinor: 0,
		});
	});

	it("keeps the hold through an ordinary clearing write and lifts it only with the operator", () => {
		const base = {
			id: "o1",
			provider: "fake",
			orderReferenceId: "ref",
			providerOrderId: "ord",
			status: "fully_captured",
			amountMinor: 10000,
			currency: "SAR",
			capturedAmountMinor: 10000,
			refundedAmountMinor: 1000,
			pendingRefundAmountMinor: 0,
			voidedAmountMinor: 0,
			canceledAmountMinor: 0,
			version: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
		};
		const booked = bookedLedger(["r1", 1000, "succeeded"]);
		booked.entries["fake:captured:c1"] = { kind: "captured", id: "c1", amountMinor: 10000 };
		booked.discrepancy = {
			reason: "held",
			observedAt: "2026-12-04T00:00:00Z",
			generation: "g",
			unshown: { refundIds: ["r1"], shortfallMinor: 1000, raisedAt: "2026-12-04T00:00:00Z" },
		};
		const stored = { ...base, appliedOperations: writeLedger(booked) } as OrderRecord;
		const options = { owes: () => false, logger: { warn() {} } };
		const fact = { kind: "shown" as const, ...shown([], ["r1"], booked) };
		const ordinary = reduceFacts(stored, { id: "fake" }, [fact], {
			...options,
			clearsDiscrepancy: "g",
		});
		const kept = readLedger(
			String(ordinary.patch?.appliedOperations ?? stored.appliedOperations),
		).discrepancy;
		expect(kept).toMatchObject({
			generation: "g",
			unshown: { refundIds: ["r1"], shortfallMinor: 1000 },
		});
		const lifted = reduceFacts(stored, { id: "fake" }, [fact], {
			...options,
			clearsDiscrepancy: "g",
			resolution: {
				id: "lift-1",
				generation: "g",
				blockReason: "held",
				reason: "checked",
				actor: "admin",
				resolvedAt: "2026-12-04T00:00:00Z",
			},
		});
		const after = readLedger(String(lifted.patch?.appliedOperations));
		expect(after.discrepancy).toBeUndefined();
		// The acknowledgement records the settled amount it covered.
		expect(after.entries["fake:refunded:r1"]).toMatchObject({
			money: { acknowledged: { resolution: "lift-1", amountMinor: 1000 } },
		});
		expect(after.discrepancyResolutions?.[0]?.unshown).toEqual({
			refundIds: ["r1"],
			shortfallMinor: 1000,
		});
		expect(lifted.patch?.refundedAmountMinor).toBeUndefined();
	});
});
