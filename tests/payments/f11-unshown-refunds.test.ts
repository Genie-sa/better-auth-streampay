/**
 * Live sandbox round 11, finding F11-1: one rewritten Tap refund list (a settled row under a refund
 * ID Tap does not have) booked a phantom refund and a `refunded` callback, and a later clean,
 * complete read that reported less refunded money than the order books raised nothing.
 *
 * Decision 1 (Tap): a settled listed row is booked without its own read only when the same pass
 * corroborates it (the charge's entries list that ID, or the charge's refund summary covers every
 * settled refund the pass identifies; an engine that already books it in that state and amount needs
 * nothing new). Otherwise it is read on its own, and a read that fails (Tap does not know the ID, or
 * answers for another refund) leaves it out as a gap. Ordinary corroborated reads stay at 0 refund
 * reads (TD1).
 *
 * Decision 2 (engine): a complete reconciliation read that omits a settled refund the ledger books,
 * or shows less settled money than it books, raises the block's unshown-refund hold
 * (`Discrepancy.unshown`) naming those refunds. Nothing booked is retracted. The operator checks them
 * (`verify-refunds`) and lifts the block (`resolve-discrepancy`), which acknowledges them.
 */
import { describe, expect, it, vi } from "vitest";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import {
	type Ledger,
	readLedger,
	refundPlan,
	type ShownRefunds,
	unshownRefunds,
	writeLedger,
} from "../../src/payments/plugins/ledger";
import { type OrderRecord, reduceFacts } from "../../src/payments/plugins/order";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type { TapRefund } from "../../src/payments/providers/tap/types";
import { type Instance, makeInstance, settledCheckout } from "./_harness";
import { tapApi } from "./_tap-api";
import {
	chargeFixture,
	fakeFetch,
	logs,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	tapError,
	withOwnKey,
} from "./providers/tap/helpers";

const sar = (amount: string) => ({ currency: "SAR" as const, amount });
const PHANTOM = "re_TS00A0000000000Fake0000000";

// ---------------------------------------------------------------------------------------------
// Decision 1: the Tap adapter corroborates a settled listed row before it books it without a read
// ---------------------------------------------------------------------------------------------

describe("Tap: a settled listed row is booked without its own read only when corroborated", () => {
	const charge = () => chargeFixture("charge-captured-sar");
	const refundA = (): TapRefund => ({
		...refundFixture("refund-get-sar"),
		id: "re_TS05A1620261941Fi990212576",
		amount: 0.1,
	});
	// Its own request key (round 24, adapter blocker 1: `withOwnKey`): two refunds whose copies state
	// one key contest it, and the read is a gap.
	const refundB = (): TapRefund =>
		withOwnKey({
			...refundFixture("refund-get-sar"),
			id: "re_TS01A1820261941n2BP0212243",
			amount: 0.2,
		});
	const entry = (refund: TapRefund) => ({
		id: refund.id,
		amount: refund.amount,
		currency: refund.currency,
		status: refund.status,
	});
	const known = new Map([
		[refundA().id, { state: "succeeded" as const, amountMinor: 10 }],
		[refundB().id, { state: "succeeded" as const, amountMinor: 20 }],
	]);
	function read(
		body: ReturnType<typeof charge>,
		rows: TapRefund[],
		extra: Parameters<typeof fakeFetch>[0] = [],
	) {
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${body.id}`, body },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: rows, has_more: false } },
			...extra,
		]);
		const provider = createTapProvider(
			{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: routes.fetch },
			{ sleep: async () => {} },
		);
		const details = () => routes.calls.filter((call) => /^\/v2\/refunds\/re_/.test(call.path));
		return { provider, details };
	}

	it("refuses the e2e repro: a rewritten list row under an ID Tap does not have (1160)", async () => {
		const body = charge();
		body.refunds = { refund: [entry(refundA()), entry(refundB())] };
		const { provider, details } = read(
			body,
			[{ ...refundA(), id: PHANTOM }, refundB()],
			[
				{
					method: "GET",
					path: `/v2/refunds/${PHANTOM}`,
					status: 400,
					body: tapError("1160", "Refund id not found"),
				},
			],
		);
		const state = await provider.fetchOrder(body.id, { ...logs().ctx, knownRefunds: known });
		expect(state.refundedAmountMinor).toBe(30);
		expect(
			state.operations
				?.filter((operation) => operation.kind === "refunded")
				.map((operation) => operation.id)
				.sort(),
		).toEqual([refundA().id, refundB().id].sort());
		expect(state.incompleteKind).toBe("gap");
		expect(state.incomplete).toContain(PHANTOM);
		expect(state.incomplete).toMatch(/not confirmed by its own read/);
		expect(details().map((call) => call.path)).toEqual([`/v2/refunds/${PHANTOM}`]);
	});

	it("keeps the ordinary corroborated read at 0 refund reads (TD1)", async () => {
		const body = charge();
		body.refunds = { refund: [entry(refundA()), entry(refundB())] };
		const { provider, details } = read(body, [refundA(), refundB()]);
		const state = await provider.fetchOrder(body.id, { ...logs().ctx, knownRefunds: known });
		expect([state.refundedAmountMinor, state.incomplete, details().length]).toEqual([
			30,
			undefined,
			0,
		]);
	});

	it("books an uncorroborated settled row its own read confirms (the charge lags)", async () => {
		const body = charge();
		body.refunds = { refund: [entry(refundA())] };
		const { provider, details } = read(
			body,
			[refundA(), refundB()],
			[{ method: "GET", path: `/v2/refunds/${refundB().id}`, body: refundB() }],
		);
		const state = await provider.fetchOrder(body.id, logs().ctx);
		expect([state.refundedAmountMinor, state.incomplete, details().length]).toEqual([
			30,
			undefined,
			1,
		]);
	});

	it("leaves out an uncorroborated settled row whose read answers for another charge", async () => {
		const body = charge();
		delete body.refunds;
		const { provider } = read(
			body,
			[refundB()],
			[
				{
					method: "GET",
					path: `/v2/refunds/${refundB().id}`,
					body: { ...refundB(), charge_id: "chg_TS00A0000000000Other00000" },
				},
			],
		);
		const state = await provider.fetchOrder(body.id, logs().ctx);
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.incompleteKind).toBe("gap");
		expect(state.incomplete).toContain(refundB().id);
	});

	// Rewritten in round 19 (adapter important 3, decision 1): the charge's refund summary only detects
	// missing money; it never corroborates a listed row. A new settled row the charge does not embed is
	// booked only from its own identity-checked read, whatever the summary says.
	it("never takes the charge's refund summary as corroboration of a listed row", async () => {
		const covered = charge();
		covered.refunds = { summary: { refund_amount: 0.3, charge_amount: 10.5 } };
		const confirmed = read(
			covered,
			[refundA(), refundB()],
			[
				{ method: "GET", path: `/v2/refunds/${refundA().id}`, body: refundA() },
				{ method: "GET", path: `/v2/refunds/${refundB().id}`, body: refundB() },
			],
		);
		const complete = await confirmed.provider.fetchOrder(covered.id, logs().ctx);
		expect([complete.refundedAmountMinor, complete.incomplete, confirmed.details().length]).toEqual(
			[30, undefined, 2],
		);
		// The same summary with the detail reads unavailable books nothing: the rows stay a gap.
		const unread = read(
			covered,
			[refundA(), refundB()],
			[{ method: "GET", path: /^\/v2\/refunds\/re_/, status: 503, body: {} }],
		);
		const gap = await unread.provider.fetchOrder(covered.id, logs().ctx);
		expect([gap.refundedAmountMinor, gap.incompleteKind]).toEqual([0, "gap"]);
		expect(gap.incomplete).toContain(refundA().id);
	});

	it("needs no read for a settled row the engine already books in that state and amount", async () => {
		const body = charge();
		delete body.refunds;
		const { provider, details } = read(body, [refundA(), refundB()]);
		const state = await provider.fetchOrder(body.id, { ...logs().ctx, knownRefunds: known });
		expect([state.refundedAmountMinor, state.incomplete, details().length]).toEqual([
			30,
			undefined,
			0,
		]);
	});

	it("treats a known refund Tap does not know as omitted, not as a gap", async () => {
		const body = charge();
		body.refunds = { refund: [entry(refundB())] };
		const phantomKnown = new Map([
			...known,
			[PHANTOM, { state: "succeeded" as const, amountMinor: 10 }],
		]);
		const missing = read(
			body,
			[refundB()],
			[
				{
					method: "GET",
					path: `/v2/refunds/${PHANTOM}`,
					status: 400,
					body: tapError("1160", "Refund id not found"),
				},
				{
					method: "GET",
					path: `/v2/refunds/${refundA().id}`,
					status: 400,
					body: tapError("1160", "Refund id not found"),
				},
			],
		);
		const state = await missing.provider.fetchOrder(body.id, {
			...logs().ctx,
			knownRefunds: phantomKnown,
		});
		// Tap's indexes and its own record agree: complete, without them. The engine's unshown-refund
		// hold then names them (decision 2).
		expect([state.refundedAmountMinor, state.incomplete]).toEqual([20, undefined]);
		// A read that fails for another reason stays a gap (round 17).
		const failing = read(
			body,
			[refundB()],
			[{ method: "GET", path: /^\/v2\/refunds\/re_/, status: 503, body: {} }],
		);
		const unread = await failing.provider.fetchOrder(body.id, {
			...logs().ctx,
			knownRefunds: phantomKnown,
		});
		expect(unread.incompleteKind).toBe("gap");
	});
});

// ---------------------------------------------------------------------------------------------
// The live repro end to end, through the engine and the real Tap adapter
// ---------------------------------------------------------------------------------------------

async function tapOrder() {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: sar("10.50"),
				description: "Order",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "f11" })).status).toBe(200);
	api.show("charge-captured-sar");
	const id = api.lastId();
	const post = (route: string, body = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${route}`, { headers: t.adminHeaders, body });
	expect((await post("reconcile")).status).toBe(200);
	return { api, t, id, post };
}
const order = (t: Instance) => t.orderRow() as unknown as OrderRecord;
const ledger = (t: Instance) => readLedger(order(t).appliedOperations);
const refundReads = (api: ReturnType<typeof tapApi>) =>
	api.requests.filter((call) => call.method === "GET" && /^\/v2\/refunds\//.test(call.path));

it("UX1: one rewritten list books no phantom, owes no callback, and the clean read needs no refund read", async () => {
	const { api, t, post } = await tapOrder();
	const a = api.refundOnProvider(0.1);
	api.refundOnProvider(0.2);
	expect((await post("reconcile")).status).toBe(200);
	expect(order(t).refundedAmountMinor).toBe(30);
	const callbacks = t.callbacksOf("onRefunded").length;
	expect(callbacks).toBe(2);
	const original = api.provider.client.listRefunds.bind(api.provider.client);
	vi.spyOn(api.provider.client, "listRefunds").mockImplementationOnce(async (args) => {
		const page = await original(args);
		return {
			...page,
			refunds: page.refunds.map((row) => (row.id === a.id ? { ...row, id: PHANTOM } : row)),
		};
	});
	const before = refundReads(api).length;
	const rewritten = await post("reconcile");
	expect(rewritten.status).toBe(200);
	const remote = (rewritten.body as { remote?: { incomplete?: string; incompleteKind?: string } })
		.remote;
	expect(remote?.incompleteKind).toBe("gap");
	expect(remote?.incomplete).toContain(PHANTOM);
	expect(order(t).refundedAmountMinor).toBe(30);
	expect(Object.keys(ledger(t).entries).some((key) => key.includes(PHANTOM))).toBe(false);
	expect(t.callbacksOf("onRefunded")).toHaveLength(callbacks);
	expect(
		refundReads(api)
			.slice(before)
			.map((call) => call.path),
	).toEqual([`/v2/refunds/${PHANTOM}`]);
	// The faults cleared: complete, the same 30, and no refund read at all (TD1).
	const clean = refundReads(api).length;
	const after = await post("reconcile");
	expect(after.status).toBe(200);
	expect((after.body as { remote?: { incomplete?: string } }).remote?.incomplete).toBeUndefined();
	expect(order(t).refundedAmountMinor).toBe(30);
	expect(refundReads(api)).toHaveLength(clean);
	expect(ledger(t).discrepancy).toBeUndefined();
});

it("blocks on a booked refund Tap no longer shows, and the operator verifies and lifts it", async () => {
	const { api, t, id, post } = await tapOrder();
	api.refundOnProvider(0.2);
	// A consistent lie (the charge and the list both show a refund Tap does not have) is corroborated,
	// so it books: the engine's safety net is what catches it later.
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
	expect((await post("reconcile")).status).toBe(200);
	expect(order(t).refundedAmountMinor).toBe(30);
	lying = false;
	// Clean and complete: Tap answers 9997 for the phantom's own read, so the read is complete
	// without it, and the order books more settled refund money than Tap shows.
	expect((await post("reconcile")).status).toBe(200);
	const block = ledger(t).discrepancy;
	expect(block?.unshown).toMatchObject({ refundIds: [PHANTOM], shortfallMinor: 10 });
	expect(block?.reason).toMatch(/booked but not shown by the provider/);
	expect(block?.reason).toContain(PHANTOM);
	// Nothing is retracted, and refunds wait for the operator.
	expect(order(t).refundedAmountMinor).toBe(30);
	const refused = await post("refund", { merchantRefundId: "after", totalAmount: sar("1.00") });
	expect(refused.status).toBe(409);
	// A repeated identical read writes nothing new.
	const generation = block?.generation;
	expect((await post("reconcile")).status).toBe(200);
	expect(ledger(t).discrepancy?.generation).toBe(generation);
	// The admin view shows the hold.
	const shown = await t.http("GET", `/gcc-payments/admin/orders/${id}`, {
		headers: t.adminHeaders,
	});
	expect(
		(shown.body as { discrepancy?: { unshown?: unknown } }).discrepancy?.unshown,
	).toMatchObject({ refundIds: [PHANTOM], shortfallMinor: 10 });
	// The operator checks it: Tap does not know it.
	const verified = await post("verify-refunds", { refundIds: [PHANTOM] });
	expect(verified.status).toBe(200);
	expect((verified.body as { refunds: Array<{ outcome: string }> }).refunds[0]?.outcome).toBe(
		"unreadable",
	);
	// The lift acknowledges it; the refund stays booked.
	const lifted = await post("resolve-discrepancy", {
		generation,
		reason: "Tap does not know the refund",
	});
	expect(lifted.status, JSON.stringify(lifted.body)).toBe(200);
	expect((lifted.body as { resolution: { unshown?: unknown } }).resolution.unshown).toEqual({
		refundIds: [PHANTOM],
		shortfallMinor: 10,
	});
	expect(ledger(t).discrepancy).toBeUndefined();
	const acknowledged = Object.values(ledger(t).entries).find((entry) => entry.id === PHANTOM);
	// Round 19 (important 3): the acknowledgement records the lift and the settled amount it covered.
	// Round 20 moved it onto the refund's one money state (`money.acknowledged`).
	expect(acknowledged).toMatchObject({
		money: { acknowledged: { resolution: expect.any(String), amountMinor: 10 } },
	});
	expect(order(t).refundedAmountMinor).toBe(30);
	// Later reads raise nothing and spend no read on it.
	const reads = refundReads(api).length;
	expect((await post("reconcile")).status).toBe(200);
	expect(ledger(t).discrepancy).toBeUndefined();
	expect(refundReads(api)).toHaveLength(reads);
});

// ---------------------------------------------------------------------------------------------
// Decision 2: the engine's safety net, on the harness provider
// ---------------------------------------------------------------------------------------------

const settled = (id: string, amountMinor: number): PaymentMoneyOperation => ({
	id,
	kind: "refunded",
	currency: "SAR",
	amountMinor,
	state: "succeeded",
});

async function harness() {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = (route: string, body = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${route}`, { headers: t.adminHeaders, body });
	const operations = t.gateway.order(id).operations;
	return { t, id, post, operations };
}

it("raises the hold when a complete read omits a booked refund, and drops it once the refund shows again", async () => {
	const { t, post, operations } = await harness();
	operations.push(settled("r1", 1000), settled("r2", 500));
	expect((await post("reconcile")).status).toBe(200);
	expect(order(t).refundedAmountMinor).toBe(1500);
	const hidden = operations.splice(
		operations.findIndex((operation) => operation.id === "r1"),
		1,
	);
	expect((await post("reconcile")).status).toBe(200);
	expect(ledger(t).discrepancy?.unshown).toMatchObject({ refundIds: ["r1"], shortfallMinor: 1000 });
	expect(order(t).refundedAmountMinor).toBe(1500);
	// The refund shows again (the list lagged): a complete read drops the hold, and the block with it.
	operations.push(...hidden);
	expect((await post("reconcile")).status).toBe(200);
	expect(ledger(t).discrepancy).toBeUndefined();
});

it("raises the hold when a complete read shows less settled money than the order books", async () => {
	const { t, post, operations } = await harness();
	operations.push(settled("r1", 1000));
	expect((await post("reconcile")).status).toBe(200);
	const [booked] = operations.filter((operation) => operation.id === "r1");
	if (booked) booked.amountMinor = 400;
	expect((await post("reconcile")).status).toBe(200);
	expect(ledger(t).discrepancy?.unshown).toMatchObject({ refundIds: ["r1"], shortfallMinor: 600 });
	expect(order(t).refundedAmountMinor).toBe(1000);
});

it("raises nothing on an incomplete read that omits a booked refund", async () => {
	const { t, post, operations } = await harness();
	operations.push(settled("r1", 1000));
	expect((await post("reconcile")).status).toBe(200);
	operations.splice(
		0,
		operations.length,
		...operations.filter((operation) => operation.id !== "r1"),
	);
	t.gateway.snapshotOverrides.push((state) => ({
		...state,
		incomplete: "refund page unavailable",
		incompleteKind: "gap",
	}));
	expect((await post("reconcile")).status).toBe(200);
	expect(ledger(t).discrepancy).toBeUndefined();
});

// ---------------------------------------------------------------------------------------------
// The check itself (`unshownRefunds`) and the reducer
// ---------------------------------------------------------------------------------------------

describe("unshownRefunds and the reducer's hold", () => {
	function bookedLedger(...entries: Array<[string, number, "succeeded" | "pending"]>): Ledger {
		const ledgerValue: Ledger = { entries: {} };
		for (const [id, amountMinor, state] of entries)
			ledgerValue.entries[`fake:refunded:${id}`] =
				state === "succeeded"
					? { kind: "refunded", id, succeeded: { amountMinor } }
					: { kind: "refunded", id, open: { state, amountMinor } };
		return ledgerValue;
	}
	// Round 19: a read carries the plan identity of the ledger it planned against (`refundPlan`), not
	// a list of IDs; `expected` picks the refunds that ledger recorded when the read was planned.
	const shown = (
		refunds: ShownRefunds["refunds"],
		expected: string[],
		from: Ledger,
		refundedMinor = refunds
			.filter((refund) => refund.state === "succeeded")
			.reduce((sum, refund) => sum + refund.amountMinor, 0),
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
		// Round 20: the acknowledgement lives on the refund's one money state (`money.acknowledged`).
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
		const row = { ...base, appliedOperations: writeLedger(booked) } as OrderRecord;
		const options = { owes: () => false, logger: { warn() {} } };
		const fact = { kind: "shown" as const, ...shown([], ["r1"], booked) };
		const ordinary = reduceFacts(row, { id: "fake" }, [fact], {
			...options,
			clearsDiscrepancy: "g",
		});
		// The hold stands under the same generation.
		const kept = readLedger(
			String(ordinary.patch?.appliedOperations ?? row.appliedOperations),
		).discrepancy;
		expect(kept).toMatchObject({
			generation: "g",
			unshown: { refundIds: ["r1"], shortfallMinor: 1000 },
		});
		const lifted = reduceFacts(row, { id: "fake" }, [fact], {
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
		// Round 19 (important 3): the acknowledgement records the settled amount it covered. Round 20
		// moved it onto the refund's one money state (`money.acknowledged`).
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
