/**
 * Round 31 adapter review (Moyasar and Tap), on the r33 snapshot, ported from the reviewer's
 * `round31-adapter-review.test.ts`. Tests named "I1" and "N1" were defects on gcc-r33 and pass after the
 * round-31 fix (one control's expectation is rewritten, marked below); every other test is a control: a round-30 fix, a false-positive check on
 * the pass-wide opposite-final guard, the `UNSHOWN_OPPOSED` lifecycle, read costs, key attribution at
 * the engine's reopen boundary, the `./tap` entry and the Moyasar invoice-status join. Offline only:
 * fixtures, spies and fake transports.
 */
import { expect, it, vi } from "vitest";
import { fromMoyasarInvoice, moyasar } from "../../src/payments/providers/moyasar";
import { moyasarInvoiceStatusFor } from "../../src/payments/providers/moyasar/adapter";
import * as tapEntry from "../../src/payments/providers/tap";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type { TapEmbeddedRefund, TapRefund } from "../../src/payments/providers/tap/types";
import { makeInstance } from "./_harness";
import { tapApi } from "./_tap-api";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = m.silentContext();
const charge = t.chargeFixture("charge-captured-sar");
const owner = {
	...t.refundFixture("refund-get-sar"),
	charge_id: charge.id,
	amount: 1,
	reference: { idempotent: "review31-owner" },
} as TapRefund;
const sibling = {
	...owner,
	id: "re_review31_sibling",
	reference: { idempotent: "review31-sibling" },
} as TapRefund;
const request = {
	idempotencyKey: "review31-owner",
	currency: "SAR" as const,
	amountMinor: 100,
};

function tapProvider() {
	return createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		fetch: t.fakeFetch([]).fetch,
	});
}

/**
 * A lookup pass over a charge read twice (the first read not yet captured, so the lookup reads it
 * again), with the given entries on each read and the given list rows. `owner`'s own GET fails, or
 * answers `ownRead` when given; every other own GET answers its listed or embedded copy.
 */
async function twoReads(
	first: TapRefund[],
	later: TapRefund[],
	rows: TapRefund[],
	ownRead?: TapRefund,
) {
	const provider = tapProvider();
	const get = vi
		.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValueOnce({ ...charge, status: "INITIATED", refunds: { refund: first } })
		.mockResolvedValue({ ...charge, refunds: { refund: later } });
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
		if (id === owner.id) {
			if (ownRead === undefined) throw new Error("detail temporarily unavailable");
			return ownRead;
		}
		const copy = [...rows, ...later, ...first].find((refund) => refund.id === id);
		if (!copy) throw new Error("missing detail");
		return copy;
	});
	const answer = await provider.findRefund(charge.id, request, ctx);
	expect(get).toHaveBeenCalledTimes(2);
	return {
		answer,
		detail,
		booked: answer.order?.operations?.find((op) => op.id === owner.id),
	};
}

// ---------------------------------------------------------------------------------------------------
// I1 (Tap, B): the pass-wide guard skips every ID an earlier branch already marked opposed or held as
// unexplained, so the claim those branches computed (list rows and the charge read last only) is never
// raised to the largest success an earlier charge read showed.
// ---------------------------------------------------------------------------------------------------

/**
 * The first (uncaptured) charge read shows `owner` REFUNDED SAR 3.00; the list shows it REFUNDED
 * SAR 1.00; the charge read last shows it FAILED SAR 1.00. The `entries` branch books it opposed at the
 * SAR 1.00 claim it computed from the list row and the last entry, before the guard runs.
 */
const largerEarlierSuccess = {
	first: [{ ...owner, amount: 3 }],
	later: [{ ...owner, status: "FAILED" }],
	rows: [owner],
};

it("I1: a refund another branch already marked opposed is reserved at the largest success any charge read showed", async () => {
	const { first, later, rows } = largerEarlierSuccess;
	const { answer, booked } = await twoReads(first, later, rows);
	expect(answer.status).toBe("inconclusive");
	// Today: pending and disputed at SAR 1.00. The SAR 3.00 the first charge read showed is dropped.
	expect({
		state: booked?.state,
		disputed: booked?.disputed,
		amountMinor: booked?.amountMinor,
	}).toEqual({ state: "pending", disputed: true, amountMinor: 300 });
});

it("I1 control: the same copies with a successful own read (FAILED) are reserved at SAR 3.00", async () => {
	const { first, later, rows } = largerEarlierSuccess;
	const { booked } = await twoReads(first, later, rows, { ...owner, status: "FAILED" });
	// `adopt` compares the read with every credible copy of the pass, so the claim is the largest.
	expect({
		state: booked?.state,
		disputed: booked?.disputed,
		amountMinor: booked?.amountMinor,
	}).toEqual({ state: "pending", disputed: true, amountMinor: 300 });
});

it("I1 (held variant): an unidentified list-only refund is held at the largest success an earlier charge read showed", async () => {
	// Two list copies of `owner` disagree (REFUNDED and FAILED, SAR 1.00); the first charge read showed
	// it REFUNDED SAR 3.00; the charge read last omits it; its own read fails. `resolve` holds the
	// SAR 1.00 claim as unexplained money and the guard skips the ID.
	const { answer } = await twoReads(
		[{ ...owner, amount: 3 }, sibling],
		[sibling],
		[owner, { ...owner, status: "FAILED" }, sibling],
	);
	expect(answer.order?.operations?.some((op) => op.id === owner.id)).toBe(false);
	expect(answer.order?.incomplete).toContain("opposite final states");
	// Sibling SAR 1.00 settled plus the largest success any copy showed, SAR 3.00. Today: 200.
	expect(answer.order?.refundedAmountMinor).toBe(400);
});

/**
 * An engine order with a dashboard refund of SAR 3.00 and a refund command whose reply was lost (so the
 * next refresh runs the lookup inline). With `known`, the engine already reserved the dashboard refund
 * (it saw it PENDING); without, the dashboard refund is created after the command and every read
 * before the lookup's hides it, so the engine first sees it in the lookup.
 */
async function engineWithReservation(known = true) {
	const api = tapApi();
	const app = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Test order",
				customer: { name: "Buyer", email: "buyer@example.com" },
			}),
		},
	});
	expect(
		(await app.startCheckout({ provider: "tap", orderReferenceId: "gccpay-r31-1" })).status,
	).toBe(200);
	api.show("charge-captured-sar");
	const id = api.lastId();
	const refresh = () =>
		app.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: app.user });
	type AdminOrder = {
		openRefunds: Array<{ refundId: string; state: string; reservedMinor: number }>;
		discrepancy?: { generation: string; unexplained?: unknown } | null;
	};
	const adminOrder = async () =>
		(
			await app.http<AdminOrder>("GET", `/gcc-payments/admin/orders/${id}`, {
				headers: app.adminHeaders,
			})
		).body;
	await refresh();
	// A dashboard refund the charge shows PENDING and the list does not show yet: reserved SAR 3.00.
	let dashboard: Record<string, unknown> = {};
	let dashboardId = "";
	const createDashboard = () => {
		dashboard = api.refundOnProvider(3, {});
		dashboard.status = "PENDING";
		dashboardId = String(dashboard.id);
	};
	if (known) createDashboard();
	const realList = api.provider.client.listRefunds.bind(api.provider.client);
	/** What the list shows of the dashboard refund on each call of a refresh (nothing by default). */
	const list: { show?: (row: TapRefund, call: number) => TapRefund | undefined } = {};
	let listCalls = 0;
	vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (body) => {
		const page = await realList(body);
		listCalls += 1;
		const rows = page.refunds.filter((row) => row.id !== dashboardId);
		const own = page.refunds.find((row) => row.id === dashboardId);
		const shown = own && list.show ? list.show(own, listCalls) : undefined;
		return { ...page, refunds: shown ? [...rows, shown] : rows };
	});
	await refresh();
	const reservedOf = async () =>
		(await adminOrder()).openRefunds.find((open) => open.refundId === dashboardId)?.reservedMinor ??
		0;
	if (known) expect(await reservedOf()).toBe(300);
	// A refund command whose reply is lost, so the next refresh runs the lookup inline.
	let ref: Record<string, unknown> = {};
	api.onRefund = (body) => {
		ref = body.reference as Record<string, unknown>;
		throw new Error("lost reply");
	};
	await app.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
		headers: app.adminHeaders,
		body: { totalAmount: { amount: "2.00", currency: "SAR" }, merchantRefundId: "round31" },
	});
	api.refundOnProvider(2, ref);
	if (!known) {
		createDashboard();
		dashboard.status = "REFUNDED";
	}
	listCalls = 0;
	/**
	 * Charge reads from here on: read 1 (the refresh's order read) as Tap has it; read 2 (the lookup's
	 * first, shown not yet captured) and later reads with the dashboard refund's entry as `entry` says.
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
	/** The dashboard refund's own GET fails; every other refund GET answers as Tap has it. */
	const ownReadFails = () => {
		const realRefund = api.provider.client.retrieveRefund.bind(api.provider.client);
		return vi.spyOn(api.provider.client, "retrieveRefund").mockImplementation(async (refundId) => {
			if (refundId === dashboardId) throw new Error("detail temporarily unavailable");
			return realRefund(refundId);
		});
	};
	return {
		api,
		app,
		id,
		refresh,
		adminOrder,
		get dashboard() {
			return dashboard;
		},
		get dashboardId() {
			return dashboardId;
		},
		list,
		reservedOf,
		chargeReads,
		ownReadFails,
	};
}

it("I1 engine control: a reservation the engine already holds is never lowered by the smaller claim", async () => {
	const run = await engineWithReservation();
	run.list.show = (row) => ({ ...row, status: "REFUNDED", amount: 1 });
	run.chargeReads((item, read) =>
		read === 2 ? [{ ...item, status: "REFUNDED" }] : [{ ...item, status: "FAILED", amount: 1 }],
	);
	run.ownReadFails();
	const lookup = vi.spyOn(run.api.provider, "findRefund");
	expect((await run.refresh()).status).toBe(200);
	const answer = await lookup.mock.results[0]?.value;
	const booked = answer?.order?.operations?.find((op: { id: string }) => op.id === run.dashboardId);
	// gcc-r33: the lookup's order carried the smaller claim (I1), but the engine kept the larger
	// reservation. Round 31 fix (rewritten expectation): the guard raises the claim an earlier branch
	// computed, so the lookup's order now carries SAR 3.00 too, and the reservation stays.
	expect({ amount: booked?.amountMinor, disputed: booked?.disputed }).toEqual({
		amount: 300,
		disputed: true,
	});
	expect(await run.reservedOf()).toBe(300);
});

it("I1 engine: a refund the engine first sees in that lookup is reserved at the largest success; refunds stay blocked", async () => {
	const run = await engineWithReservation(false);
	run.list.show = (row, call) =>
		call === 2 ? { ...row, status: "REFUNDED", amount: 1 } : undefined;
	run.chargeReads((item, read) =>
		read === 1
			? []
			: read === 2
				? [{ ...item, status: "REFUNDED" }]
				: [{ ...item, status: "FAILED", amount: 1 }],
	);
	run.ownReadFails();
	expect((await run.refresh()).status).toBe(200);
	// While the refund is disputed, no refund or void leaves: a new refund is refused.
	const blocked = await run.app.http("POST", `/gcc-payments/admin/orders/${run.id}/refund`, {
		headers: run.app.adminHeaders,
		body: { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId: "round31-after" },
	});
	expect(blocked.status).toBe(409);
	// One charge read showed SAR 3.00 leave. Today the engine reserves SAR 1.00.
	expect(await run.reservedOf()).toBe(300);
});

// ---------------------------------------------------------------------------------------------------
// N1 (Tap, B): a success only an earlier charge read showed, which the reread, the list and the failed
// own read all omit, is dropped, and the attached order calls itself a routine "scope" read.
// ---------------------------------------------------------------------------------------------------

it("N1: a success only the earlier charge read showed is kept or held, and the attached order is a gap", async () => {
	const { answer } = await twoReads([owner, sibling], [sibling], [sibling]);
	expect(answer.status).toBe("inconclusive");
	// Today: refunded 100 (the sibling only) and incompleteKind "scope", as if nothing were missing.
	expect({
		refunded: answer.order?.refundedAmountMinor,
		kind: answer.order?.incompleteKind,
	}).toEqual({ refunded: 200, kind: "gap" });
});

// ---------------------------------------------------------------------------------------------------
// Round-30 guard: false-positive controls. Only copies showing opposite final states trigger it, so an
// ordinary forward move within one pass books what the copies show, undisputed and unheld.
// ---------------------------------------------------------------------------------------------------

it.each([
	["PENDING", "REFUNDED", "succeeded"],
	["PENDING", "FAILED", "failed"],
	["IN_PROGRESS", "REFUNDED", "succeeded"],
	["ACCEPTED", "DECLINED", "failed"],
] as const)("guard control: a charge-only refund that moved %s -> %s across charge reads books %s, undisputed", async (before, after, state) => {
	const { booked, answer } = await twoReads(
		[{ ...owner, status: before }, sibling],
		[{ ...owner, status: after }, sibling],
		[sibling],
	);
	expect({ state: booked?.state, disputed: booked?.disputed ?? false }).toEqual({
		state,
		disputed: false,
	});
	expect(answer.order?.incomplete ?? "").not.toContain("opposite final states");
});

it("guard control: a listed refund that moved PENDING -> REFUNDED within one lookup is found, settled and undisputed", async () => {
	const { booked, answer } = await twoReads(
		[{ ...owner, status: "PENDING" }],
		[owner],
		[owner],
		owner,
	);
	expect(answer.status).toBe("found");
	expect({ state: booked?.state, disputed: booked?.disputed ?? false }).toEqual({
		state: "succeeded",
		disputed: false,
	});
});

it("guard control: an ordinary refresh whose charge lags the list (PENDING entry, REFUNDED row) holds nothing", async () => {
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [{ ...owner, status: "PENDING" }, sibling] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [owner, sibling],
		has_more: false,
	});
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(owner);
	const order = await provider.fetchOrder(charge.id, ctx);
	const booked = order.operations?.find((op) => op.id === owner.id);
	expect(detail.mock.calls).toEqual([[owner.id]]);
	expect({ state: booked?.state, disputed: booked?.disputed ?? false }).toEqual({
		state: "succeeded",
		disputed: false,
	});
	expect(order.refundedAmountMinor).toBe(200);
	expect(order.incomplete).toBeUndefined();
});

it("UNSHOWN_OPPOSED control: the pass that holds the claim is a gap; a later clean read books the refund once", async () => {
	// The r30 case: first (uncaptured) charge read REFUNDED, list FAILED, reread omits it, own read fails.
	const held = await twoReads(
		[owner, sibling],
		[sibling],
		[{ ...owner, status: "FAILED" }, sibling],
	);
	expect(held.answer.order?.incompleteKind).toBe("gap");
	expect(held.answer.order?.incomplete).toContain("the charge read last does not show it");
	expect(held.answer.order?.refundedAmountMinor).toBe(200);
	// The next clean read: no hold, no gap, the refund booked once as Tap shows it.
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [owner, sibling] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [owner, sibling],
		has_more: false,
	});
	const detail = vi.spyOn(provider.client, "retrieveRefund");
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(detail).not.toHaveBeenCalled();
	expect(order.incomplete).toBeUndefined();
	expect(order.refundedAmountMinor).toBe(200);
	expect(order.operations?.filter((op) => op.id === owner.id)).toHaveLength(1);
});

it("UNSHOWN_OPPOSED engine control: the reservation stands, a clean pass leaves the hold, and the operator lifts it", async () => {
	const run = await engineWithReservation();
	// Only the lookup's list read (the second of the refresh) shows the dashboard refund, FAILED.
	run.list.show = (row, call) => (call === 2 ? { ...row, status: "FAILED" } : undefined);
	const charges = run.chargeReads((item, read) =>
		read === 2 ? [{ ...item, status: "REFUNDED" }] : [],
	);
	const refunds = run.ownReadFails();
	const lookup = vi.spyOn(run.api.provider, "findRefund");
	expect((await run.refresh()).status).toBe(200);
	const answer = await lookup.mock.results[0]?.value;
	expect(answer?.order?.incomplete).toContain("the charge read last does not show it");
	expect(await run.reservedOf()).toBe(300);
	const held = await run.adminOrder();
	expect(held.discrepancy?.unexplained).toMatchObject({ refunds: { unexplainedMinor: 300 } });
	// A later clean pass: Tap shows the refund settled everywhere. The hold is the operator's to lift.
	charges.mockRestore();
	refunds.mockRestore();
	run.dashboard.status = "REFUNDED";
	run.list.show = (row) => row;
	await run.refresh();
	const clean = await run.adminOrder();
	expect(clean.discrepancy?.generation).toBe(held.discrepancy?.generation);
	const lifted = await run.app.http(
		"POST",
		`/gcc-payments/admin/orders/${run.id}/resolve-discrepancy`,
		{
			headers: run.app.adminHeaders,
			body: { generation: clean.discrepancy?.generation, reason: "refund confirmed settled" },
		},
	);
	expect(lifted.status).toBe(200);
	expect((await run.adminOrder()).discrepancy ?? undefined).toBeUndefined();
});

// ---------------------------------------------------------------------------------------------------
// Read costs.
// ---------------------------------------------------------------------------------------------------

it("cost: an ordinary Tap refresh with three distinct-key partial refunds (one pending) makes no detail GET", async () => {
	const second = { ...sibling, id: "re_review31_second", reference: { idempotent: "r31-2" } };
	const pending = {
		...sibling,
		id: "re_review31_pending",
		status: "PENDING",
		reference: { idempotent: "r31-3" },
	};
	const provider = tapProvider();
	const get = vi
		.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValue({ ...charge, refunds: { refund: [owner, second, pending] } });
	const list = vi
		.spyOn(provider.client, "listRefunds")
		.mockResolvedValue({ refunds: [owner, second, pending], has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund");
	const order = await provider.fetchOrder(charge.id, ctx);
	expect([get, list, detail].map((spy) => spy.mock.calls.length)).toEqual([1, 1, 0]);
	expect(order.refundedAmountMinor).toBe(200);
	expect(order.incomplete).toBeUndefined();
	expect(
		order.operations?.filter((op) => op.kind === "refunded").map((op) => op.requestKeyAttribution),
	).toEqual(["observed", "observed", "observed"]);
});

it("cost: a found Tap lookup makes one charge GET, one list call and one owner detail GET", async () => {
	const provider = tapProvider();
	const get = vi
		.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValue({ ...charge, refunds: { refund: [owner, sibling] } });
	const list = vi
		.spyOn(provider.client, "listRefunds")
		.mockResolvedValue({ refunds: [owner, sibling], has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(owner);
	const answer = await provider.findRefund(charge.id, request, ctx);
	expect(answer.status).toBe("found");
	if (answer.status === "found") expect(answer.operation.requestKeyAttribution).toBe("confirmed");
	expect([get, list].map((spy) => spy.mock.calls.length)).toEqual([1, 1]);
	expect(detail.mock.calls).toEqual([[owner.id]]);
});

it("cost: an ordinary Moyasar read is one invoice GET", async () => {
	const invoice = m.invoiceFixture("invoice-paid");
	const http = m.fakeFetch([{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice }]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	const order = await provider.fetchOrder(invoice.id, ctx);
	expect(order.capturedAmountMinor).toBe(invoice.amount);
	expect(http.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
		`GET /v1/invoices/${invoice.id}`,
	]);
});

// ---------------------------------------------------------------------------------------------------
// Engine interaction: the reopen of a refund command saved as failed rests on a confirmed key on a
// live refund. Neither adapter emits a confirmed key on a refund another request created.
// ---------------------------------------------------------------------------------------------------

it("attribution: a Tap refund reply carrying another request's key is refused as uncertain, never booked", async () => {
	const provider = tapProvider();
	vi.spyOn(provider.client, "createRefund").mockResolvedValue({
		...owner,
		reference: { idempotent: "another-command" },
	});
	const outcome = await provider
		.refund(
			charge.id,
			{ idempotencyKey: "review31-owner", totalAmount: { amount: "1.00", currency: "SAR" } },
			ctx,
		)
		.then(
			() => "booked",
			(error: { rejected?: boolean }) => (error.rejected === true ? "rejected" : "uncertain"),
		);
	// An identity mismatch leaves the outcome uncertain (the money stays reserved); nothing is booked.
	expect(outcome).toBe("uncertain");
});

it("attribution: a Tap refresh, a refund read and a disputed booking never carry a confirmed key", async () => {
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [owner, sibling] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [owner, sibling],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(owner);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.operations?.find((op) => op.id === owner.id)?.requestKeyAttribution).toBe(
		"observed",
	);
	expect((await provider.fetchRefund(charge.id, owner.id, ctx)).requestKeyAttribution).toBe(
		"observed",
	);
	// A disputed booking never carries a confirmed key (here the request's own key is withheld outright,
	// since its command may not complete from the pass).
	const { booked } = await twoReads([owner], [{ ...owner, status: "FAILED" }], [owner]);
	expect(booked?.disputed).toBe(true);
	expect(booked?.requestKeyAttribution).not.toBe("confirmed");
});

it("attribution: a Moyasar attempt ID carries only the dispatching command's own key", async () => {
	const invoice = m.invoiceFixture("invoice-paid");
	const payment = invoice.payments?.[0];
	if (!payment) throw new Error("fixture lacks a payment");
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: m.fakeFetch([]).fetch,
	});
	vi.spyOn(provider.client, "getInvoice").mockResolvedValue(invoice);
	vi.spyOn(provider.client, "refundPayment").mockRejectedValue(new TypeError("connection lost"));
	vi.spyOn(provider.client, "getPayment").mockRejectedValue(new TypeError("connection lost"));
	const result = await provider.refund(
		invoice.id,
		{ idempotencyKey: "cmd-key-1", totalAmount: { amount: "5.00", currency: "SAR" } },
		ctx,
	);
	expect(result.refundId).toBe(`${payment.id}:refund-attempt:cmd-key-1`);
	expect(result.operations?.[0]).toMatchObject({ requestKey: "cmd-key-1", state: "unknown" });
	// A settled refund (`<paymentId>:refund`) never carries a key at all.
	const refunded = {
		...invoice,
		status: "refunded",
		payments: [{ ...payment, status: "refunded", refunded: 500 }],
	};
	const order = fromMoyasarInvoice(refunded);
	expect(order.operations?.find((op) => op.kind === "refunded")).not.toHaveProperty("requestKey");
});

// ---------------------------------------------------------------------------------------------------
// Package entry and Moyasar's one invoice-status join.
// ---------------------------------------------------------------------------------------------------

it("entry: ./tap exports both precision helpers with Tap's documented decimals", () => {
	expect(
		["SAR", "KWD", "BHD", "OMR", "JOD", "USD"].map((currency) => [
			tapEntry.tapChargeRequestDecimals(currency),
			tapEntry.tapRefundRequestDecimals(currency),
		]),
	).toEqual([
		[2, 2],
		[3, 3],
		[3, 3],
		[3, 3],
		[3, 2],
		[2, 2],
	]);
});

it("Moyasar: explicit undefined options map exactly like omitted ones (N5)", () => {
	const invoice = m.invoiceFixture("invoice-paid");
	const now = () => new Date("2026-12-04T00:00:00Z");
	expect(fromMoyasarInvoice(invoice, { now, source: undefined })).toEqual(
		fromMoyasarInvoice(invoice, { now }),
	);
});

it("Moyasar: an invoice's status applies only to the exact copy it contained", () => {
	const invoice = m.invoiceFixture("invoice-paid");
	const payment = invoice.payments?.[0];
	if (!payment) throw new Error("fixture lacks a payment");
	const release = { ...payment, status: "voided", captured: 0 };
	const voidedInvoice = { ...invoice, status: "voided", payments: [payment] };
	expect(moyasarInvoiceStatusFor(voidedInvoice, payment)).toBe("voided");
	// A zero-capture void the invoice never showed borrows nothing: no purchase is invented.
	expect(moyasarInvoiceStatusFor(voidedInvoice, release)).toBeUndefined();
	const placed = fromMoyasarInvoice(
		{ ...voidedInvoice, payments: [release] },
		{ source: voidedInvoice },
	);
	expect(placed.capturedAmountMinor).toBe(0);
	// The same void inside the invoice that showed it keeps the purchase its status records.
	const own = fromMoyasarInvoice({ ...voidedInvoice, payments: [release] });
	expect(own.capturedAmountMinor).toBe(payment.amount);
});
