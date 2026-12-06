import { describe, expect, it, vi } from "vitest";
import type { PaymentOrderState } from "../../../../src/payments/core/types";
import {
	countedMoney,
	passVerdict,
	verdictCovers,
	verdictHoldsUnexplained,
} from "../../../../src/payments/plugins/discrepancy";
import { readLedger } from "../../../../src/payments/plugins/ledger";
import { assertSnapshotTotals, snapshotMoney } from "../../../../src/payments/plugins/snapshot";
import { fromTapCharge } from "../../../../src/payments/providers/tap/adapter";
import { createTapProvider } from "../../../../src/payments/providers/tap/provider";
import type {
	TapCharge,
	TapEmbeddedRefund,
	TapRefund,
} from "../../../../src/payments/providers/tap/types";
import { makeInstance } from "../../_harness";
import { tapApi } from "../../_tap-api";
import { silentContext, timeoutError } from "../moyasar/helpers";
import {
	CHARGE_GET,
	chargeFixture,
	fakeFetch,
	fixture,
	fixtureClock,
	logs,
	REFUND_GET,
	REFUND_LIST,
	type RecordedCall,
	refundFixture,
	replies,
	requestedId,
	routedTap,
	TAP_FIXTURE_SECRET_KEY,
	type TapReply,
	type TapRoutes,
	tapError,
	tapRoutes,
	withOwnKey,
	withStatus,
} from "./helpers";

const CHARGE_ID = "chg_TS03A4120261937Bm420212603";
const REFUND_ID = "re_TS05A1620261941Fi990212576";
const PHANTOM = "re_TS00A0000000000Fake0000000";

const ctx = silentContext();

const clocked = (spec: TapRoutes) => routedTap(spec, {}, { now: fixtureClock });

function must<T>(value: T | null | undefined, what: string): T {
	if (value === null || value === undefined) throw new Error(`missing ${what}`);
	return value;
}

function row(id: string, amount = 2, status = "REFUNDED"): TapRefund {
	return { ...refundFixture("refund-get-sar"), id, amount, status };
}

/** The charge's entry for `refund`; entries carry no reference, so they state no request key. */
const entry = ({ id, amount, currency, status }: TapRefund): TapEmbeddedRefund => ({
	id,
	amount,
	currency,
	status,
});

const page = (refunds: TapRefund[], has_more = false) => ({ refunds, has_more });

const byId = (...refunds: TapRefund[]) =>
	Object.fromEntries(refunds.map((refund) => [refund.id, refund]));

const unknownRefund = withStatus(400, tapError("1160", "Refund id not found"));

/** A list reply paging `history` 50 rows at a time; `reread` reshapes the second read of the head. */
function paged(history: TapRefund[], reread?: (head: TapRefund[]) => object) {
	let heads = 0;
	return (call: RecordedCall) => {
		const after = (call.body as { starting_after?: string }).starting_after;
		const start = after ? history.findIndex((refund) => refund.id === after) + 1 : 0;
		const refunds = history.slice(start, start + 50);
		if (start === 0 && ++heads === 2 && reread) return reread(refunds);
		return page(refunds, start + 50 < history.length);
	};
}

function clearsHold(state: PaymentOrderState, heldMinor: number, raisedAt: string): boolean {
	if (state.incomplete !== undefined) return false;
	const held = { refunds: { requiredMinor: heldMinor, unexplainedMinor: heldMinor, raisedAt } };
	const verdict = passVerdict(
		{ reason: "held", observedAt: raisedAt, generation: "g", unexplained: held },
		{ details: new Map(), snapshot: state, readsRefunds: true },
	);
	return verdictCovers(verdict) && !verdictHoldsUnexplained(verdict);
}

describe("fetchOrder", () => {
	/** Twenty pages that each continue from a new row; the later rows belong to another charge. */
	const boundPages = () =>
		Array.from({ length: 20 }, (_, index) =>
			page(
				[
					index === 0
						? refundFixture("refund-get-sar")
						: withOwnKey({ ...row(`re_page_${index}`), charge_id: "chg_elsewhere" }),
				],
				true,
			),
		);

	it("reads the single charge and checks its refund list, never the charge list", async () => {
		const partial = chargeFixture("charge-partially-refunded-sar");
		const listed = (partial.refunds?.refund ?? []).map((refund) =>
			row(refund.id, Number(refund.amount)),
		);
		const { provider, calls } = clocked({ charge: partial, list: page(listed) });
		expect(await provider.fetchOrder(CHARGE_ID, ctx)).toMatchObject({
			status: "partially_refunded",
			capturedAmountMinor: 1050,
			refundedAmountMinor: 750,
			requestKey: "gccpay-fx-1-idem-a",
		});
		expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			`GET /v2/charges/${CHARGE_ID}`,
			"POST /v2/refunds/list",
		]);
		expect(calls[1]?.body).toEqual({ charges: [CHARGE_ID], limit: 50 });
	});

	it("discovers a refund the charge does not list yet", async () => {
		const { provider } = clocked({ rows: [refundFixture("refund-get-sar")] });
		const state = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(state).toMatchObject({ status: "partially_refunded", refundedAmountMinor: 200 });
		expect(state.operations).toContainEqual({
			id: REFUND_ID,
			kind: "refunded",
			amountMinor: 200,
			currency: "SAR",
			state: "succeeded",
			reference: "gccpay-fx-1-rf-a",
			requestKey: "gccpay-fx-1-rf-a-idem",
			requestKeyAttribution: "confirmed",
			createdAt: new Date(1796240476670).toISOString(),
		});
	});

	it("falls back to the charge's own refunds when the refund list fails", async () => {
		const log = logs();
		const { provider } = clocked({
			charge: chargeFixture("charge-partially-refunded-sar"),
			list: withStatus(502, tapError("2101", "down")),
		});
		expect((await provider.fetchOrder(CHARGE_ID, log.ctx)).refundedAmountMinor).toBe(750);
		expect(log.warn.join("\n")).toContain("refund discovery");
	});

	it("books new list-only refunds from their own reads, settled or not", async () => {
		const pendingKey = withOwnKey(row("re_pending")).reference;
		const summarized = chargeFixture("charge-captured-sar");
		summarized.refunds = { summary: { refund_amount: 2, charge_amount: 10.5 } };
		const pending = { ...row("re_pending", 1), reference: pendingKey };
		const settled = row("re_settled");
		const { provider, ids } = clocked({
			charge: summarized,
			list: page([{ ...pending, status: "PENDING" }, settled]),
			details: byId(pending, settled),
		});
		const state = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(state.refundedAmountMinor).toBe(300);
		expect(state.operations).toContainEqual(
			expect.objectContaining({ id: "re_pending", state: "succeeded", amountMinor: 100 }),
		);
		expect(state.incomplete).toBeUndefined();
		expect(ids(REFUND_GET).sort()).toEqual(["re_pending", "re_settled"]);
	});

	it("treats Tap's 1251 'Refunds not found' as an empty list, without warnings", async () => {
		const log = logs();
		const { provider } = clocked({
			list: withStatus(400, fixture("error-1251-refunds-not-found")),
		});
		expect((await provider.fetchOrder(CHARGE_ID, log.ctx)).status).toBe("fully_captured");
		expect(log.warn).toEqual([]);
	});

	it("stops paging at a generous bound and says so", async () => {
		const log = logs();
		const pages = boundPages();
		// The first page read again shows the same head: the bound stands as the reason.
		const { provider, calls } = clocked({
			charge: chargeFixture("charge-partially-refunded-sar"),
			list: [...pages, pages[0]],
		});
		const state = await provider.fetchOrder(CHARGE_ID, log.ctx);
		const lists = calls.filter((call) => call.path === REFUND_LIST);
		expect(lists).toHaveLength(21);
		expect(lists[1]?.body).toMatchObject({ starting_after: REFUND_ID });
		expect(log.warn.join("\n")).toContain("more than 1000 refunds");
		expect(state.incompleteKind).toBe("limit");
	});

	it("reports a gap, not the bound, when the head moved during a bounded search", async () => {
		const moved = page(
			[row("re_TS05A1620261941Fi990212999"), refundFixture("refund-get-sar")],
			true,
		);
		const { provider, hits } = clocked({
			charge: chargeFixture("charge-partially-refunded-sar"),
			list: [...boundPages(), moved],
		});
		const state = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(hits(REFUND_LIST)).toBe(21);
		expect(state.incompleteKind).toBe("gap");
		expect(state.incomplete).toMatch(/changed/);
	});

	it("does not look for refunds on an unpaid charge", async () => {
		const { provider, calls } = clocked({ charge: chargeFixture("charge-initiated-sar") });
		const state = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(state.status).toBe("new");
		expect(state.checkoutUrl).toMatch(/^https:\/\/checkout\.tap\.company\//);
		expect(calls).toHaveLength(1);
	});
});

describe("refunds need positive identity and mode", () => {
	const keyed = (): TapRefund => ({
		...refundFixture("refund-get-sar"),
		reference: { idempotent: "review", merchant: "merchant" },
	});
	const { live_mode: _mode, ...unstated } = keyed();

	it("books a settled listed refund that states no mode without reading it", async () => {
		const { provider, hits } = routedTap({
			entries: [entry(keyed())],
			list: { refunds: [unstated] },
			detail: withStatus(400, tapError("9997", "invalid")),
		});
		const state = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(state.refundedAmountMinor).toBe(200);
		expect(state.incomplete).toBeUndefined();
		expect(hits(REFUND_GET)).toBe(0);
	});

	it("books a listed refund that states no mode once its own read confirms it", async () => {
		const confirmed = routedTap({ list: { refunds: [unstated] }, detail: keyed() });
		expect((await confirmed.provider.fetchOrder(CHARGE_ID, ctx)).refundedAmountMinor).toBe(200);
		// Without that read the refund is left out, and the snapshot says so.
		const unread = routedTap({ list: { refunds: [unstated] }, detail: withStatus(503, {}) });
		const state = await unread.provider.fetchOrder(CHARGE_ID, ctx);
		expect([state.refundedAmountMinor, state.incompleteKind]).toEqual([0, "gap"]);
	});
});

it("treats a refused Tap refund-list continuation as a gap even when the first code says empty", async () => {
	const listed = refundFixture("refund-get-sar");
	const refused = withStatus(400, {
		errors: [{ code: "1251" }, { code: "2107", description: "Authorization required" }],
	});
	const { provider } = routedTap({ list: [page([listed], true), refused], rows: [listed] });
	const result = await provider.findRefund(
		CHARGE_ID,
		{ idempotencyKey: "gccpay-fx-1-rf-a-idem", currency: "SAR", amountMinor: 200 },
		ctx,
	);
	expect(result.status).toBe("inconclusive");
});

it("uses the individual refund body even if a later list row repeats the verified ID", async () => {
	const full = refundFixture("refund-get-sar");
	const stale = { ...full, amount: 3, reference: { idempotent: "stale-list-key" } };
	const cursor = withOwnKey({ ...full, id: "re_cursor", amount: 1 });
	const http = fakeFetch(
		tapRoutes({
			entries: [stale],
			list: [page([full, cursor], true), page([stale])],
			details: byId(full),
		}),
	);
	// No sleep seam: the failed read of re_cursor retries on the client's real backoff.
	const provider = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: http.fetch },
		{ now: fixtureClock },
	);
	const state = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(http.calls.some((call) => call.path === `/v2/refunds/${full.id}`)).toBe(true);
	const booked = state.operations?.find((operation) => operation.id === full.id);
	expect(booked).toMatchObject({ amountMinor: 200 });
	expect(booked?.requestKey).toBeUndefined();
	expect(state.incompleteKind).toBe("gap");
});

it("keeps an unreadable Tap list error from becoming proof of an empty continuation", async () => {
	const { provider } = routedTap({
		list: withStatus(400, {
			errors: [
				{ code: "1251", description: "Refunds not found" },
				{ description: "list could not be completed" },
			],
		}),
	});
	await expect(provider.client.listRefunds({ charges: ["chg_review"] })).rejects.toThrow();
});

it("reports a Tap snapshot incomplete when the refund collection that showed a discrepancy fails", async () => {
	const excess = row("re_excess", 11);
	await expect(
		clocked({ rows: [excess] }).provider.fetchOrder(CHARGE_ID, ctx),
	).rejects.toMatchObject({
		discrepancy: true,
	});
	const failing = clocked({ list: new Error("collection unavailable") });
	const snapshot = await failing.provider.fetchOrder(CHARGE_ID, ctx);
	// The refunds it shows are still facts, but it proves nothing about the ones it could not read.
	expect(snapshot.refundedAmountMinor).toBe(0);
	expect(snapshot.incomplete).toMatch(/listing refunds failed/);
});

it("preserves a verified refund from a readable Tap page when the continuation is unavailable", async () => {
	const refund = refundFixture("refund-get-sar");
	const declined = Array.from({ length: 49 }, (_, i) => row(`re_declined_${i}`, 2, "DECLINED"));
	const { provider, hits } = routedTap({
		entries: declined,
		list: [page([refund, ...declined], true), withStatus(503, {})],
		rows: [refund],
	});
	const snapshot = await provider.fetchOrder(CHARGE_ID, ctx).catch(() => undefined);
	expect(hits(REFUND_LIST)).toBe(2);
	expect((await provider.fetchRefund(CHARGE_ID, refund.id, ctx)).amountMinor).toBe(200);
	// Failure is also valid. Returning a successful snapshot at zero conceals a known refund.
	if (snapshot) expect(snapshot.refundedAmountMinor).toBe(200);
});

describe("a partial Tap refund discovery is reported, not hidden", () => {
	it("keeps the first page and names the failed continuation", async () => {
		const refund = refundFixture("refund-get-sar");
		const { provider } = clocked({
			list: [page([refund], true), new Error("connection reset")],
			rows: [refund],
		});
		const snapshot = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(snapshot.refundedAmountMinor).toBe(200);
		expect(snapshot.operations?.map((op) => op.id)).toContain(refund.id);
		expect(snapshot.incomplete).toMatch(/listing refunds failed on page 2/);
	});

	it("marks a list that says more follow but gives no rows to continue from", async () => {
		const snapshot = await clocked({ list: page([], true) }).provider.fetchOrder(CHARGE_ID, ctx);
		expect(snapshot.incomplete).toMatch(/cannot continue/);
	});
});

it.each([
	"empty-200",
	"empty-1251",
	"embedded-only-1251",
	"list-only",
	"both",
])("complete common read: %s", async (kind) => {
	const listed = refundFixture("refund-get-sar");
	const hasEntry = kind.startsWith("embedded") || kind === "both";
	const hasList = kind === "list-only" || kind === "both";
	const { provider } = routedTap({
		...(hasEntry ? { entries: [entry(listed)] } : {}),
		list: kind.endsWith("1251")
			? withStatus(400, fixture("error-1251-refunds-not-found"))
			: page(hasList ? [listed] : []),
		details: kind === "list-only" ? byId(listed) : {},
	});
	const state = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(state.incomplete).toBeUndefined();
	expect(state.refundedAmountMinor).toBe(hasEntry || hasList ? 200 : 0);
});

it("reconciles a refund that completed between the charge read and the list read", async () => {
	const listed = refundFixture("refund-get-sar");
	const { provider } = routedTap({ entries: [{ ...listed, status: "PENDING" }], rows: [listed] });
	expect((await provider.fetchOrder(CHARGE_ID, ctx)).refundedAmountMinor).toBe(200);
});

it("reads a new list-only pending refund on its own and leaves it out as a gap when that read fails", async () => {
	const { provider } = routedTap({
		list: page([{ ...refundFixture("refund-get-sar"), status: "PENDING" }]),
		detail: withStatus(503, {}),
	});
	const state = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(state.operations?.some((op) => op.id === REFUND_ID)).toBe(false);
	expect(state.incompleteKind).toBe("gap");
});

it("summarizes refund discovery gaps without logging every ID beyond the read cap", async () => {
	const rows = Array.from({ length: 50 }, (_, index) => ({
		...row(`re_review_number_${index}`),
		live_mode: false,
		currency: "KWD",
	}));
	const { provider } = routedTap({
		list: page(rows.map(({ live_mode, ...listed }) => listed)),
		details: byId(...rows),
	});
	const state = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(state.incomplete).toContain("read cap");
	// Two causes (read and refused for its currency; past the read cap), at most five IDs each.
	expect(state.incomplete?.match(/re_review_number_/g)?.length ?? 0).toBeLessThanOrEqual(10);
});

describe("a typed discrepancy names the refunds and voids in the money it rejected", () => {
	it("Tap names every refund of the charge in its money discrepancies", () => {
		const charge = chargeFixture("charge-captured-sar");
		const listed = refundFixture("refund-get-sar");
		const named = expect.objectContaining({ discrepancy: true, refundIds: [listed.id] });
		// Refunds beyond the capture: the listed (unembedded) refund that makes up the excess.
		expect(() => fromTapCharge(charge, [{ ...listed, amount: 11 }])).toThrow(named);
		const initiated = chargeFixture("charge-initiated-sar");
		initiated.refunds = {
			refund: [{ id: listed.id, amount: 2, currency: "SAR", status: "REFUNDED" }],
		};
		expect(() => fromTapCharge(initiated)).toThrow(named);
		expect(() => fromTapCharge({ ...charge, refunds: { refund: [listed, listed] } })).toThrow(
			named,
		);
	});
});

describe("transitions, excess money and continuations", () => {
	async function capturedOrder() {
		const api = tapApi();
		const t = await makeInstance({
			providers: { tap: api.provider },
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "10.50", currency: "SAR" },
					description: "Receipt",
					customer: { email: "buyer@test.com", name: "Sara Ahmed" },
				}),
			},
		});
		const create = await t.http("POST", "/gcc-payments/checkout", {
			headers: t.user,
			body: { provider: "tap", orderReferenceId: "adapter-review" },
		});
		expect(create.status).toBe(200);
		api.show("charge-captured-sar");
		const reconcile = () =>
			t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/reconcile`, {
				headers: t.adminHeaders,
				body: {},
			});
		expect((await reconcile()).status).toBe(200);
		api.patch((charge) => {
			delete charge.refunds;
		});
		/** The fake API has no seam for a lagging list alone, so these engine tests keep a list spy. */
		const listShows = (refunds: TapRefund[]) =>
			vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue(page(refunds));
		return {
			api,
			reconcile,
			listShows,
			ledger: () => readLedger(String(t.orderRow().appliedOperations)),
		};
	}

	it.each([
		"REFUNDED",
		"FAILED",
	])("a transition to %s beside an unchanged refund closes the snapshot", async (status) => {
		const first = refundFixture("refund-get-sar");
		const second = withOwnKey(row("re_next", 2, status));
		const { provider, calls } = clocked({
			entries: [first, { ...second, status: "PENDING" }],
			list: page([first, second]),
			details: byId(second),
		});
		const state = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(state.refundedAmountMinor).toBe(status === "REFUNDED" ? 400 : 200);
		expect(state.incomplete).toBeUndefined();
		expect(calls).toHaveLength(3);
	});

	it("keeps a separately observed pending refund when excess succeeded money rejects the same observation", async () => {
		const { api, reconcile, listShows, ledger } = await capturedOrder();
		const excess = api.refundOnProvider(11);
		const pending = api.refundOnProvider(4);
		pending.status = "PENDING";
		expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
		expect(ledger().discrepancy?.refundIds).toContain(excess.id);
		// Its own GET confirms a failure for the disputed list entry. The other refund remains pending.
		excess.status = "FAILED";
		listShows([]);
		await reconcile();
		const after = ledger();
		const booked = after.entries[`tap:refunded:${String(pending.id)}`];
		expect(after.discrepancy !== undefined || booked !== undefined).toBe(true);
		if (after.discrepancy === undefined)
			expect(booked).toMatchObject({ open: { state: "pending", amountMinor: 400 } });
	});

	it("requires a subsequent detail read to explain the amount of a previously verified success", async () => {
		const { api, reconcile, listShows, ledger } = await capturedOrder();
		const excess = api.refundOnProvider(11);
		const { live_mode: _mode, ...listCopy } = {
			...row(String(excess.id), 11),
			charge_id: api.lastId(),
		};
		const list = listShows([listCopy]);
		expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
		expect(ledger().discrepancy?.refundIds).toContain(excess.id);
		list.mockResolvedValue(page([]));
		excess.amount = 1;
		await reconcile();
		expect(ledger().discrepancy).toBeDefined();
	});

	it("preserves valid new money from a continuation that repeats its cursor", async () => {
		const first = refundFixture("refund-get-sar");
		const second = row("re_new_on_second_page", 3);
		const { provider } = routedTap({
			list: [page([first], true), page([first, second])],
			rows: [first, second],
		});
		const state = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(state.incomplete).toMatch(/cursor/);
		expect(state.refundedAmountMinor).toBe(500);
	});

	it.each([
		[3, "keeps"],
		[9, "clears"],
	])("an uncaptured Tap charge's 900 success: a later %i read of the same refund %s the block", async (major, outcome) => {
		const { api, reconcile, listShows, ledger } = await capturedOrder();
		api.show("charge-captured-sar");
		api.patch((charge) => {
			charge.status = "INITIATED";
		});
		const refund = api.refundOnProvider(9);
		expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
		expect(ledger().discrepancy?.refundEvidence?.[String(refund.id)]).toMatchObject({
			list: { state: "succeeded", amountMinor: 900 },
		});
		api.show("charge-captured-sar");
		api.patch((charge) => {
			delete charge.refunds;
		});
		refund.amount = major;
		listShows([]);
		await reconcile();
		if (outcome === "keeps") expect(ledger().discrepancy).toBeDefined();
		else expect(ledger().discrepancy).toBeUndefined();
	});
});

describe("Tap: a settled listed row is booked without its own read only when corroborated", () => {
	const refundA = (): TapRefund => row(REFUND_ID, 0.1);
	const refundB = (): TapRefund => withOwnKey(row("re_TS01A1820261941n2BP0212243", 0.2));
	const known = new Map([
		[refundA().id, { state: "succeeded" as const, amountMinor: 10 }],
		[refundB().id, { state: "succeeded" as const, amountMinor: 20 }],
	]);
	const read = (entries: TapRefund[] | undefined, rows: TapRefund[], spec: TapRoutes = {}) =>
		routedTap({ ...(entries ? { entries: entries.map(entry) } : {}), list: page(rows), ...spec });

	it("refuses the e2e repro: a rewritten list row under an ID Tap does not have (1160)", async () => {
		const { provider, ids } = read(
			[refundA(), refundB()],
			[{ ...refundA(), id: PHANTOM }, refundB()],
			{
				details: { [PHANTOM]: unknownRefund },
			},
		);
		const state = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds: known });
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
		expect(ids(REFUND_GET)).toEqual([PHANTOM]);
	});

	it("keeps the ordinary corroborated read at 0 refund reads", async () => {
		const { provider, hits } = read([refundA(), refundB()], [refundA(), refundB()]);
		const state = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds: known });
		expect([state.refundedAmountMinor, state.incomplete, hits(REFUND_GET)]).toEqual([
			30,
			undefined,
			0,
		]);
	});

	it("books an uncorroborated settled row its own read confirms (the charge lags)", async () => {
		const { provider, hits } = read([refundA()], [refundA(), refundB()], {
			details: byId(refundB()),
		});
		const state = await provider.fetchOrder(CHARGE_ID, ctx);
		expect([state.refundedAmountMinor, state.incomplete, hits(REFUND_GET)]).toEqual([
			30,
			undefined,
			1,
		]);
	});

	it("leaves out an uncorroborated settled row whose read answers for another charge", async () => {
		const { provider } = read(undefined, [refundB()], {
			details: { [refundB().id]: { ...refundB(), charge_id: "chg_TS00A0000000000Other00000" } },
		});
		const state = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.incompleteKind).toBe("gap");
		expect(state.incomplete).toContain(refundB().id);
	});

	it("needs no read for a settled row the engine already books in that state and amount", async () => {
		const { provider, hits } = read(undefined, [refundA(), refundB()]);
		const state = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds: known });
		expect([state.refundedAmountMinor, state.incomplete, hits(REFUND_GET)]).toEqual([
			30,
			undefined,
			0,
		]);
	});

	it("treats a known refund Tap does not know as omitted, not as a gap", async () => {
		const knownRefunds = new Map([
			...known,
			[PHANTOM, { state: "succeeded" as const, amountMinor: 10 }],
		]);
		const missing = read([refundB()], [refundB()], {
			details: { [PHANTOM]: unknownRefund, [refundA().id]: unknownRefund },
		});
		const state = await missing.provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		// Tap's indexes and its own record agree: complete, without them.
		expect([state.refundedAmountMinor, state.incomplete]).toEqual([20, undefined]);
		const failing = read([refundB()], [refundB()], { detail: withStatus(503, {}) });
		const unread = await failing.provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect(unread.incompleteKind).toBe("gap");
	});
});

it("keeps the money of a Tap refund with an unreadable ID as an unnamed gap", async () => {
	const marker = "private-id-marker";
	const charge = chargeFixture("charge-captured-sar");
	charge.refunds = { refund: [row(`re_${marker}.example`, 3)] };
	const state = fromTapCharge(charge);
	// Its success counts in the total (and the excess check), but nothing is booked or named.
	expect([state.refundedAmountMinor, state.operations?.map((op) => op.id)]).toEqual([
		300,
		[charge.id],
	]);
	expect(state.incomplete).toMatch(/not a Tap refund ID/);
	expect(JSON.stringify([state.operations, state.incomplete])).not.toContain(marker);
	const log = logs();
	const { provider, calls } = routedTap({
		list: page([row(`re_https://example.test/${marker}`)]),
	});
	const fetched = await provider.fetchOrder(CHARGE_ID, log.ctx);
	expect(calls).toHaveLength(2);
	expect(fetched.incomplete).toMatch(/1 listed refund not named/);
	expect(fetched.refundedAmountMinor).toBe(200);
	expect(JSON.stringify([fetched, log.warn])).not.toContain(marker);
});

it("names a voided authorization's release beside its refunds on a marked exit", () => {
	const authorization = {
		...chargeFixture("charge-initiated-sar"),
		id: "auth_r12_void",
		object: "authorize",
		status: "VOID",
		refunds: { refund: [{ id: "re_on_void", amount: 2, currency: "SAR", status: "REFUNDED" }] },
	};
	let error: unknown;
	try {
		fromTapCharge(authorization);
	} catch (caught) {
		error = caught;
	}
	expect(error).toMatchObject({
		discrepancy: true,
		refundIds: ["re_on_void"],
		voidIds: ["auth_r12_void"],
	});
	const evidence = (error as { evidence: { operation: { id: string; amountMinor: number } }[] })
		.evidence;
	expect(
		evidence.find((entry) => entry.operation.id === "auth_r12_void")?.operation.amountMinor,
	).toBe(1050);
});

it.each([
	"embedded",
	"list",
	"both",
])("a younger refund visible in %s cannot explain an older invisible SAR 2", async (where) => {
	const [first, second] = must(
		chargeFixture("charge-partially-refunded-sar").refunds?.refund,
		"embedded refunds",
	);
	const older = must(first, "older refund");
	const younger = must(second, "younger refund");
	expect(Number(older.created)).toBeLessThan(Number(younger.created));
	const later = { ...row(younger.id), ...younger, currency: "SAR" };
	const { provider } = routedTap({
		entries: where === "list" ? [] : [later],
		list: page(where === "embedded" ? [] : [later]),
		detail: later,
	});
	const state = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(state.operations?.map((o) => o.id)).toContain(later.id);
	expect(state.operations?.map((o) => o.id)).not.toContain(older.id);
	assertSnapshotTotals({ currency: "SAR" }, state);
	// The hold rose when the older refund was reported, before the younger one existed.
	const raisedAt = new Date(
		Math.floor((Number(older.created) + Number(younger.created)) / 2),
	).toISOString();
	expect(state.operations?.find((o) => o.id === later.id)?.createdAt).toBe(
		new Date(Number(younger.created)).toISOString(),
	);
	expect(countedMoney(state.operations ?? [], "refunds")).toBe(200);
	expect(clearsHold(state, 200, raisedAt)).toBe(false);
	const afterBoth = new Date(Number(younger.created) + 1).toISOString();
	expect(clearsHold(state, 200, afterBoth)).toBe(false);
});

it("an insertion ahead of an exclusive cursor alone preserves the earlier prefix", async () => {
	const refunds = [row("re_previous_head"), row("re_oldest")];
	const { provider, hits } = routedTap({
		list: (call: RecordedCall) => {
			const after = (call.body as { starting_after?: string }).starting_after;
			if (!after) {
				const head = must(refunds[0], "first refund");
				refunds.unshift(row("re_new_head"));
				return page([head], true);
			}
			return page(refunds.slice(refunds.findIndex((r) => r.id === after) + 1));
		},
		detail: (call: RecordedCall) => row(requestedId(call)),
	});
	const state = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(hits(REFUND_LIST)).toBe(3);
	expect(
		state.operations
			?.filter((o) => o.kind === "refunded")
			.map((o) => o.id)
			.sort(),
	).toEqual(["re_new_head", "re_oldest", "re_previous_head"]);
	expect(state.incomplete).toMatch(/changed while its pages were read/);
	expect(state.incompleteKind).toBe("gap");
	assertSnapshotTotals({ currency: "SAR" }, state);
});

it("a later detail settlement cannot clear spending for a refund created after page one", async () => {
	const pending = row("re_in_flight", 2, "PENDING");
	const old = row("re_old_failed", 1, "FAILED");
	const newRefund = row("re_created_between_pages");
	const filler = Array.from({ length: 49 }, (_, i) => row(`re_failed_${i}`, 1, "FAILED"));
	const history = [pending, ...filler, old];
	const { provider, hits } = routedTap({
		entries: [...filler, old],
		list: (call: RecordedCall) => {
			const after = (call.body as { starting_after?: string }).starting_after;
			if (!after) return page(history.slice(0, 50), true);
			expect(after).toBe(filler.at(-1)?.id);
			history.unshift(newRefund);
			pending.status = "REFUNDED";
			return page(history.slice(history.findIndex((r) => r.id === after) + 1));
		},
		detail: (call: RecordedCall) => (requestedId(call) === pending.id ? pending : newRefund),
	});
	const state = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(hits(REFUND_GET)).toBe(2);
	expect(state.operations).toContainEqual(
		expect.objectContaining({ id: pending.id, state: "succeeded" }),
	);
	expect(state.operations).toContainEqual(
		expect.objectContaining({ id: newRefund.id, state: "succeeded", amountMinor: 200 }),
	);
	expect(state.incomplete).toMatch(/changed while its pages were read/);
	expect(state.incompleteKind).toBe("gap");
	expect(clearsHold(state, 200, new Date(0).toISOString())).toBe(false);
});

it.each([2, 11])("a listed-only malformed refund still accounts for SAR %i", async (amount) => {
	const { provider } = routedTap({ list: page([row("re_invalid/value", amount)]) });
	const result = provider.fetchOrder(CHARGE_ID, ctx);
	if (amount > 10.5) {
		await expect(result).rejects.toMatchObject({ discrepancy: true, refundIds: [] });
	} else {
		const state = await result;
		expect(state.incomplete).toBeTruthy();
		expect(state.refundedAmountMinor).toBe(200);
	}
});

it("an unreadable refund ID is neither sent as a cursor nor named on a repeated page", async () => {
	const marker = "re_private/fixture";
	const { provider, calls } = routedTap({ list: page([row(marker)], true) });
	const log = logs();
	const state = await provider.fetchOrder(CHARGE_ID, log.ctx);
	expect(state.incomplete).toBeTruthy();
	expect.soft(JSON.stringify(log.warn)).not.toContain(marker);
	expect.soft(state.incomplete).not.toContain(marker);
	expect(
		calls.some((call) => (call.body as { starting_after?: string })?.starting_after === marker),
	).toBe(false);
});

it("a new list-only pending row is booked from its own read, and the snapshot is complete", async () => {
	const pending = row("re_still_pending", 2, "PENDING");
	const { provider, hits } = routedTap({ rows: [pending] });
	const state = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(hits(REFUND_GET)).toBe(1);
	expect(state.incomplete).toBeUndefined();
	expect(state.operations).toContainEqual(
		expect.objectContaining({ id: pending.id, state: "pending", amountMinor: 200 }),
	);
});

it.each([
	["identical copies count once", [2, 2], 200],
	["conflicting copies keep the larger claim", [2, 3], 300],
])("a malformed listed ID: %s", async (_name, amounts, expected) => {
	const { provider } = routedTap({
		list: page(amounts.map((amount) => row("re_bad/id", amount))),
	});
	const state = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(state.incomplete).toMatch(/1 listed refund not named/);
	expect(state.refundedAmountMinor).toBe(expected);
	expect(JSON.stringify(state.operations)).not.toContain("re_bad/id");
});

it.each([
	["another currency", { currency: "KWD" }],
	["another parent", { charge_id: "chg_elsewhere" }],
	["another object", { object: "charge" }],
	["a pending state", { status: "PENDING" }],
])("a malformed listed row in %s claims no money", async (_name, change) => {
	const { provider } = routedTap({ list: page([{ ...row("re_bad/id", 2), ...change }]) });
	expect((await provider.fetchOrder(CHARGE_ID, ctx)).refundedAmountMinor).toBe(0);
});

it("a marked Tap exit carries what unreadable listed IDs claim, each ID once", async () => {
	const { provider } = routedTap({
		list: page([row("re_bad/id", 2), row("re_bad/id", 11), row("re_bad/other", 1)]),
	});
	await expect(provider.fetchOrder(CHARGE_ID, ctx)).rejects.toMatchObject({
		discrepancy: true,
		refundIds: [],
		unexplained: { refundMinor: 1100 + 100 },
	});
});

describe("creation times and steady reads", () => {
	const keyedRow = (id: string, amount = 2, status = "REFUNDED"): TapRefund => ({
		...row(id, amount, status),
		reference: { idempotent: id },
	});

	it("a terminal row read only on page two cannot date the whole refund list", async () => {
		const oldest = keyedRow("re_oldest", 2, "PENDING");
		const fillers = Array.from({ length: 50 }, (_, i) => keyedRow(`re_failed_${i}`, 1, "FAILED"));
		const later = keyedRow("re_later", 2);
		const base = Number(oldest.created);
		fillers.forEach((refund, i) => {
			refund.created = base + 50 - i;
		});
		later.created = base + 51;
		// The charge read predates these refunds. Each page is a current, newest-first read.
		const history = [...fillers, oldest];
		const { provider } = routedTap({
			list: (call: RecordedCall) => {
				const after = (call.body as { starting_after?: string }).starting_after;
				if (!after) return page(history.slice(0, 50), true);
				expect(after).toBe(fillers.at(-1)?.id);
				history.unshift(later);
				oldest.status = "REFUNDED";
				return page(history.slice(history.findIndex((r) => r.id === after) + 1));
			},
			detail: (call: RecordedCall) => (requestedId(call) === later.id ? later : oldest),
		});
		const knownRefunds = new Map(
			fillers.map((refund) => [refund.id, { state: "failed" as const, amountMinor: 100 }] as const),
		);
		const state = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect(state.refundedAmountMinor).toBe(400);
		expect(state.operations?.some((r) => r.id === later.id)).toBe(true);
		expect(state.incomplete).toMatch(/changed while its pages were read/);
		expect(state.incompleteKind).toBe("gap");
	});

	it.each([
		"two listed copies",
		"the first page, its second read and the authoritative read",
	])("omits createdAt when %s disagree on creation time", async (variant) => {
		const listedTwice = variant === "two listed copies";
		const original = keyedRow("re_created", 2, listedTwice ? "REFUNDED" : "PENDING");
		const changed = { ...original, created: String(Number(original.created) + 60000) };
		const older = keyedRow("re_older", 1, "FAILED");
		let firstPages = 0;
		const { provider } = routedTap({
			list: (call: RecordedCall) => {
				if (listedTwice) return page([original, changed]);
				if ((call.body as { starting_after?: string }).starting_after) return page([older]);
				firstPages += 1;
				return page([firstPages === 1 ? original : changed], true);
			},
			detail: changed,
		});
		const state = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(state.operations?.find((o) => o.id === original.id)).not.toHaveProperty("createdAt");
	});

	it.each([
		"FAILED",
		"REFUNDED",
		"ACCEPTED",
	])("repeated reads of a steady %s refund have no unexplained money", async (status) => {
		const { provider } = routedTap({ rows: [keyedRow("re_steady", 2, status)] });
		for (let i = 0; i < 2; i++) {
			expect(snapshotMoney(await provider.fetchOrder(CHARGE_ID, ctx))).toMatchObject({
				complete: true,
				unexplainedRefundedMinor: 0,
				unexplainedVoidedMinor: 0,
				refundedMinor: status === "REFUNDED" ? 200 : 0,
			});
		}
	});

	it("a dated younger operation alone cannot discharge the older refund when both predate the hold", async () => {
		const summaries = must(
			chargeFixture("charge-partially-refunded-sar").refunds?.refund,
			"refunds",
		);
		const [older, younger] = [must(summaries[0], "older"), must(summaries[1], "younger")];
		expect(Number(older.created)).toBeLessThan(Number(younger.created));
		const raisedAt = new Date(Number(younger.created) + 500).toISOString();
		let entries: TapEmbeddedRefund[] = [{ ...older, id: "re_invalid/id" }];
		let listed: TapRefund[] = [];
		const { provider } = routedTap({
			charge: () => ({ ...chargeFixture("charge-captured-sar"), refunds: { refund: entries } }),
			list: () => page(listed),
		});
		const missing = snapshotMoney(
			await provider.fetchOrder(CHARGE_ID, ctx),
		).unexplainedRefundedMinor;
		expect(missing).toBe(200);
		const held = { refunds: { requiredMinor: missing, unexplainedMinor: missing, raisedAt } };
		entries = [younger];
		listed = [{ ...keyedRow(younger.id), ...younger, currency: "SAR" }];
		const observed = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(observed.operations?.some((op) => op.id === older.id)).toBe(false);
		const verdict = passVerdict(
			{ reason: "held", observedAt: raisedAt, generation: "g", unexplained: held },
			{ details: new Map(), snapshot: observed, readsRefunds: true },
		);
		expect(verdictHoldsUnexplained(verdict)).toBe(true);
	});
});

describe("long and mixed refund histories", () => {
	const { id, status, amount, currency } = chargeFixture("charge-captured-sar");
	const charge = { id, object: "charge", status, amount, currency, live_mode: false };

	function historyRow(i: number, state = "REFUNDED"): TapRefund {
		return {
			object: "refund",
			currency: "SAR",
			live_mode: false,
			id: `re_fixture_${i}`,
			amount: 1,
			status: state,
			charge_id: CHARGE_ID,
			created: String(1796244026000 - i * 1000),
			reference: { idempotent: `rk_${i}` },
		};
	}

	function knownFailures(rows: TapRefund[]) {
		return {
			...ctx,
			knownRefunds: new Map(
				rows
					.filter((refund) => refund.status === "FAILED")
					.map((refund) => [
						refund.id,
						{ state: "failed" as const, amountMinor: Number(refund.amount) * 100 },
					]),
			),
		};
	}

	it("keeps refund evidence when the charge read precedes capture", async () => {
		const { provider } = routedTap({
			charge: [chargeFixture("charge-initiated-sar"), charge],
			rows: [historyRow(1), historyRow(2)],
		});
		const request = { idempotencyKey: "rk_1", amountMinor: 100, currency: "SAR" as const };
		const seen = await provider.findRefund(CHARGE_ID, request, ctx).catch((error) => {
			expect(error).toMatchObject({
				discrepancy: true,
				refundIds: expect.arrayContaining([historyRow(1).id, historyRow(2).id]),
			});
			return undefined;
		});
		if (seen) expect(seen.order?.refundedAmountMinor).toBe(200);
	});

	it("can finish discovery on a settled order longer than the per-call page cap", async () => {
		const history = Array.from({ length: 1001 }, (_, i) => historyRow(i));
		const { provider, hits } = routedTap({
			charge: { ...charge, amount: 1001, refunds: { refund: history } },
			list: paged(history),
		});
		const knownRefunds = new Map(
			history.map((item) => [item.id, { state: "succeeded" as const, amountMinor: 100 }]),
		);
		const first = await provider.fetchOrder(CHARGE_ID, ctx);
		const again = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect(first.refundedAmountMinor).toBe(100100);
		expect(again.refundedAmountMinor).toBe(100100);
		expect(hits(REFUND_LIST)).toBeGreaterThanOrEqual(20);
		expect(again.incomplete).toBeUndefined();
	}, 60_000); // 1,001-row history: over 10 s on Node 20 under a loaded full run

	it("collects the creation times from the repeat page too", async () => {
		const rows = Array.from({ length: 51 }, (_, i) =>
			historyRow(i, i === 1 ? "REFUNDED" : "FAILED"),
		);
		const repeat = rows
			.slice(0, 50)
			.map((r, i) => (i === 1 ? { ...r, created: String(Number(r.created) + 1) } : r));
		const { provider } = routedTap({
			charge,
			list: [page(rows.slice(0, 50), true), page(rows.slice(50)), page(repeat, true)],
			details: byId(historyRow(1)),
		});
		const seen = await provider.fetchOrder(CHARGE_ID, knownFailures(rows));
		const op = seen.operations?.find((r) => r.id === historyRow(1).id);
		expect(op).toBeDefined();
		expect(op).not.toHaveProperty("createdAt");
	});

	it("marks a same-head mixed history when existing refunds settle between pages", async () => {
		const first = Array.from({ length: 50 }, (_, i) =>
			historyRow(i, i === 0 ? "PENDING" : "FAILED"),
		);
		const newer = must(first[0], "newer refund");
		const older = historyRow(50);
		const { provider } = routedTap({
			charge: { ...charge, refunds: { refund: [newer] } },
			// Both start pending (the older one only in the list); the newer settles first.
			list: [
				page(first, true),
				page([older]),
				page([{ ...newer, status: "REFUNDED" }, ...first.slice(1)], true),
			],
		});
		const seen = await provider.fetchOrder(CHARGE_ID, knownFailures(first));
		const reported = seen.operations
			?.filter((op) => op.kind === "refunded" && op.state === "succeeded")
			.map((op) => op.id);
		if (!reported?.includes(newer.id) && reported?.includes(older.id))
			expect(seen.incomplete).toBeTruthy();
	});

	it("can finish a stable read of 26 listed pending refunds after the engine supplies their states", async () => {
		const pending = Array.from({ length: 26 }, (_, i) => historyRow(i, "ACCEPTED"));
		const { provider } = routedTap({ charge: { ...charge, amount: 100 }, rows: pending });
		const knownRefunds = new Map(
			pending.map((r) => [r.id, { state: "pending" as const, amountMinor: 100 }]),
		);
		await provider.fetchOrder(CHARGE_ID, ctx);
		const second = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect(second.operations?.filter((op) => op.state === "pending")).toHaveLength(26);
		expect(second.incomplete).toBeUndefined();
	});
});

const cents = (count: number): TapRefund[] =>
	Array.from({ length: count }, (_, i) => ({
		object: "refund",
		currency: "SAR",
		live_mode: false,
		id: `re_bound_${i}`,
		amount: 0.01,
		status: "REFUNDED",
		charge_id: CHARGE_ID,
		created: String(1796244026000 - i * 1000),
	}));

it.each([
	["short of the capture", 10.5, "limit"],
	["reaching the capture", 10, undefined],
] as const)("a Tap list cut at 20 pages with settled refunds %s", async (_, amount, kind) => {
	const history = cents(1001);
	const { provider } = routedTap({
		charge: { ...chargeFixture("charge-captured-sar"), amount },
		entries: history.slice(0, 1000).map(entry),
		list: paged(history),
	});
	const state = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(state.refundedAmountMinor).toBe(1000);
	expect(state.incompleteKind).toBe(kind);
	if (kind) expect(state.incomplete).toMatch(/more than 1000 refunds/);
	else expect(state.incomplete).toBeUndefined();
});

function bare(prefix: string, i: number, status: string): TapRefund {
	return {
		id: `re_${prefix}_${i}`,
		object: "refund",
		status,
		amount: 1,
		currency: "SAR",
		charge_id: CHARGE_ID,
	};
}

describe("refreshed pages and pending refunds", () => {
	const row = (i: number, status = "FAILED"): TapRefund => ({
		...bare("review", i, status),
		created: String(1796244026000 - i * 1000),
	});

	it("carries a returned refund below an unchanged head on a refreshed first page", async () => {
		const first = Array.from({ length: 50 }, (_, i) => row(i));
		const head = must(first[0], "head");
		const fresh = { ...row(51, "REFUNDED"), created: head.created };
		const { provider } = routedTap({
			entries: [],
			list: [page(first, true), page([row(50)]), page([head, fresh, ...first.slice(1, 49)], true)],
			detail: fresh,
		});
		const knownRefunds = new Map(
			[...first, row(50)].map((r) => [r.id, { state: "failed" as const, amountMinor: 100 }]),
		);
		const order = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect({ refunded: order.refundedAmountMinor, kind: order.incompleteKind }).toEqual({
			refunded: 100,
			kind: "gap",
		});
	});

	it.each(["REFUNDED", "FAILED"])("a list-only pending refund converges to %s", async (status) => {
		const { provider, hits } = routedTap({
			entries: [],
			list: [page([row(1, "ACCEPTED")]), page([row(1, status)])],
			detail: [row(1, "ACCEPTED"), row(1, status)],
		});
		for (const state of ["pending", status === "REFUNDED" ? "succeeded" : "failed"]) {
			const order = await provider.fetchOrder(CHARGE_ID, ctx);
			expect(snapshotMoney(order)).toMatchObject({
				complete: true,
				unexplainedRefundedMinor: 0,
				unexplainedVoidedMinor: 0,
				refundedMinor: state === "succeeded" ? 100 : 0,
			});
			expect(order.operations).toContainEqual(
				expect.objectContaining({ id: row(1).id, state, amountMinor: 100 }),
			);
		}
		expect(hits(REFUND_GET)).toBe(2);
	});

	it("remains bounded when the last cent of a fully refunded charge is only on page 21", async () => {
		const history = cents(1001);
		const { provider, hits } = routedTap({
			charge: { ...chargeFixture("charge-captured-sar"), amount: 10.01 },
			entries: [],
			list: paged(history),
		});
		const knownRefunds = new Map(
			history.map((r) => [r.id, { amountMinor: 1, state: "succeeded" as const }]),
		);
		for (let pass = 0; pass < 2; pass++) {
			const order = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
			expect(order).toMatchObject({ refundedAmountMinor: 1000, incompleteKind: "limit" });
		}
		expect(hits(REFUND_LIST)).toBe(42);
	});

	it("marks opposing terminal refund states as a gap when the detail read fails", async () => {
		const success = row(1, "REFUNDED");
		const { provider } = routedTap({
			entries: [success],
			list: page([{ ...success, status: "FAILED" }]),
			detail: timeoutError(),
		});
		const order = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(order.operations).toContainEqual(
			expect.objectContaining({ id: success.id, amountMinor: 100, state: "pending" }),
		);
		expect(order.incompleteKind).toBe("gap");
	});

	it("keeps a listed success on an initiated charge when only its refund ID is unreadable", async () => {
		const { provider } = routedTap({ list: page([{ ...row(1, "REFUNDED"), id: "bad-id" }]) });
		// A spy: only a reread returning the identical object skips a step; TapClient parses each read anew.
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
			chargeFixture("charge-initiated-sar"),
		);
		const lookup = { idempotencyKey: "r16", currency: "SAR" as const, amountMinor: 100 };
		const result = await provider.findRefund(CHARGE_ID, lookup, ctx).catch((err: unknown) => {
			expect(err).toMatchObject({ discrepancy: true, unexplained: { refundMinor: 100 } });
			return undefined;
		});
		if (result)
			expect(result.order).toMatchObject({ incompleteKind: "gap", refundedAmountMinor: 100 });
	});

	it("does not claim a complete prefix if only the newer of two issued refunds has reached the indexes", async () => {
		const older = { ...row(2, "REFUNDED"), reference: { idempotent: "old" } };
		const newer = { ...row(1, "REFUNDED"), reference: { idempotent: "new" } };
		const { provider } = routedTap({
			entries: [newer],
			list: page([newer]),
			detail: older,
			routes: replies("POST", "/v2/refunds", [older, newer]),
		});
		for (const key of ["old", "new"]) {
			const result = await provider.refund(
				CHARGE_ID,
				{ totalAmount: { amount: "1.00", currency: "SAR" }, idempotencyKey: key },
				ctx,
			);
			expect(result.state).toBe("succeeded");
		}
		const knownRefunds = new Map([[older.id, { state: "succeeded" as const, amountMinor: 100 }]]);
		const seen = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect(seen.incompleteKind === "gap" || seen.refundedAmountMinor === 200).toBe(true);
	});
});

describe("repeated first pages and known missing refunds", () => {
	const row = (i: number, status = "FAILED") => bare("audit", i, status);

	it.each([
		[50, "limit"],
		[1, "gap"],
	] as const)("classifies a repeated first page of %i at the bound as %s", async (n, kind) => {
		const rows = Array.from({ length: 1001 }, (_, i) => row(i));
		const { provider } = routedTap({
			entries: [],
			list: paged(rows, (head) => page(head.slice(0, n), true)),
		});
		const knownRefunds = new Map(
			rows.map((r) => [r.id, { state: "failed" as const, amountMinor: 100 }]),
		);
		expect((await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds })).incompleteKind).toBe(
			kind,
		);
	});

	it("retains an unnamed success first seen under the same unreadable ID on the repeat page", async () => {
		const invalid = { ...row(1), id: "unreadable" };
		const first = [row(0), invalid, ...Array.from({ length: 48 }, (_, i) => row(i + 2))];
		const { provider } = routedTap({
			entries: [],
			list: [
				page(first, true),
				page([row(50)]),
				page([row(0), { ...invalid, status: "REFUNDED" }, ...first.slice(2)], true),
			],
		});
		const knownRefunds = new Map(
			[...first, row(50)]
				.filter((r) => r.id !== invalid.id)
				.map((r) => [r.id, { state: "failed" as const, amountMinor: 100 }]),
		);
		expect(
			(await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds })).refundedAmountMinor,
		).toBe(100);
	});

	it("marks the failed verification of a known missing refund as incomplete", async () => {
		const { provider } = routedTap({
			entries: [],
			rows: [row(2, "REFUNDED")],
			details: { [row(1).id]: timeoutError() },
		});
		const knownRefunds = new Map([[row(1).id, { amountMinor: 100, state: "succeeded" as const }]]);
		const order = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect(order.refundedAmountMinor).toBe(100);
		expect(order.incompleteKind).toBe("gap");
	});
});

it("checks repeated pagination evidence at the history bound, has_more = undefined", async () => {
	const merchant = { id: "review-store" };
	const rows = Array.from({ length: 1001 }, (_, i) =>
		withOwnKey({
			...refundFixture("refund-get-sar"),
			merchant,
			amount: 1,
			id: `re_bound_${i}`,
			status: "FAILED",
		}),
	);
	const { provider } = routedTap(
		{
			charge: { ...chargeFixture("charge-captured-sar"), merchant },
			entries: [],
			list: paged(rows, (head) => ({ refunds: head })),
		},
		{ merchantId: merchant.id },
	);
	const knownRefunds = new Map(
		rows.map((refund) => [refund.id, { state: "failed" as const, amountMinor: 100 }]),
	);
	expect((await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds })).incompleteKind).toBe(
		"gap",
	);
});

describe("Tap discovery", () => {
	it("keeps a known refund whose own read failed a gap beside the budget limit", async () => {
		const { provider } = routedTap({ entries: [], detail: timeoutError() });
		const knownRefunds = new Map([["re_fixer_0", { state: "succeeded" as const, amountMinor: 1 }]]);
		const order = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect(order.incompleteKind).toBe("gap");
		expect(order.incomplete).toContain("could not be read");
	});

	it("marks a multi-page list whose head comes back shorter as a gap", async () => {
		const rows = Array.from({ length: 51 }, (_, i) => bare("fixer", i, "FAILED"));
		const { provider } = routedTap({
			entries: [],
			list: [page(rows.slice(0, 50), true), page(rows.slice(50)), page(rows.slice(0, 49), true)],
		});
		const knownRefunds = new Map(
			rows.map((r) => [r.id, { state: "failed" as const, amountMinor: 100 }]),
		);
		const order = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect(order.incompleteKind).toBe("gap");
		expect(order.incomplete).toContain("fewer rows");
	});
});

describe("new refunds, pending reservations and read budgets", () => {
	const merchant = { id: "store-A" };
	const parent = { ...chargeFixture("charge-captured-sar"), merchant };
	const listed = { ...refundFixture("refund-get-sar"), merchant, amount: 1 };
	const tap = (spec: TapRoutes) =>
		routedTap({ charge: parent, ...spec }, { merchantId: merchant.id });

	it.each([
		true,
		false,
	])("checks a new refund's identity when charge embeds it = %s", async (listedOnCharge) => {
		const { provider, hits } = tap({
			charge: {
				...parent,
				refunds: {
					refund: listedOnCharge ? [entry(listed)] : [],
					summary: { refund_amount: 1, charge_amount: parent.amount, refunded_count: 1 },
				},
			},
			list: page([listed]),
			detail: unknownRefund,
		});
		const result = await provider.fetchOrder(CHARGE_ID, ctx);
		expect([result.refundedAmountMinor, result.incompleteKind, hits(REFUND_GET)]).toEqual(
			listedOnCharge ? [100, undefined, 0] : [0, "gap", 1],
		);
	});

	it("checks a first list-only pending reservation when its identity is unknown", async () => {
		const { provider } = tap({
			entries: [],
			list: page([{ ...listed, status: "PENDING" }]),
			detail: unknownRefund,
		});
		const read = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(read.operations?.some((op) => op.id === listed.id)).toBe(false);
		expect(read.incompleteKind).toBe("gap");
	});

	it("books a real list-only refund once its own read catches up, then skips a redundant read", async () => {
		const { provider, hits } = tap({
			entries: [],
			list: page([listed]),
			detail: [unknownRefund, listed],
		});
		const before = await provider.fetchOrder(CHARGE_ID, ctx);
		expect([before.refundedAmountMinor, before.incompleteKind, hits(REFUND_GET)]).toEqual([
			0,
			"gap",
			1,
		]);
		const confirmed = await provider.fetchOrder(CHARGE_ID, ctx);
		expect([confirmed.refundedAmountMinor, confirmed.incompleteKind, hits(REFUND_GET)]).toEqual([
			100,
			undefined,
			2,
		]);
		const knownRefunds = new Map([[listed.id, { state: "succeeded" as const, amountMinor: 100 }]]);
		const again = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect([again.refundedAmountMinor, again.incompleteKind, hits(REFUND_GET)]).toEqual([
			100,
			undefined,
			2,
		]);
	});

	it("distinguishes a missing has_more from an explicit null on the repeated head", async () => {
		const rows = Array.from({ length: 50 }, (_, i) => ({
			...listed,
			id: `re_bound_${i}`,
			status: "FAILED",
		}));
		const { provider } = tap({
			list: [{ refunds: rows, has_more: null }, page([]), { refunds: rows }],
		});
		expect((await provider.fetchOrder(CHARGE_ID, ctx)).incompleteKind).toBe("gap");
	});

	it("reaches a readable listed refund behind 25 repeatedly unavailable details", async () => {
		const rows = Array.from({ length: 26 }, (_, i) => ({
			...listed,
			id: `re_row_${i}`,
			amount: 0.01,
		}));
		const readable = must(rows.at(-1), "test refund");
		const { provider } = tap({
			list: page(rows),
			details: byId(readable),
			detail: new Error("unavailable"),
		});
		const first = await provider.fetchOrder(CHARGE_ID, ctx);
		const second = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(first.incompleteKind).toBe("gap");
		expect(second.operations?.some((op) => op.id === readable.id)).toBe(true);
	});

	it("rotates omitted known IDs on the same instance and distinguishes the budget from a failed read", async () => {
		let failOne = false;
		let failing: string | undefined;
		const { provider, ids } = tap({
			list: page([]),
			detail: (call: RecordedCall) => {
				const id = requestedId(call);
				if (failOne && failing === undefined) failing = id;
				return id === failing
					? new Error("unavailable")
					: withOwnKey({ ...listed, id, amount: 0.01 });
			},
		});
		const knownRefunds = new Map(
			Array.from(
				{ length: 26 },
				(_, i) => [`re_known_${i}`, { state: "succeeded" as const, amountMinor: 1 }] as const,
			),
		);
		const first = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect([first.incompleteKind, ids(REFUND_GET).length]).toEqual(["limit", 25]);
		expect(first.refundedAmountMinor).toBe(25);
		expect(first.incomplete).toContain("read budget");
		const second = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect(second.incompleteKind).toBe("limit");
		expect(new Set(ids(REFUND_GET)).size).toBe(26);
		failOne = true;
		const failed = await provider.fetchOrder(CHARGE_ID, { ...ctx, knownRefunds });
		expect(failed.incompleteKind).toBe("gap");
	});
});

it("does not name an unconfirmed refund just because two list rows oppose each other", async () => {
	const merchant = { id: "our-store" };
	const receipt = { ...refundFixture("refund-get-sar"), amount: 1, merchant };
	const { provider } = routedTap(
		{
			charge: { ...chargeFixture("charge-captured-sar"), merchant },
			list: page([receipt, { ...receipt, status: "FAILED" }]),
			detail: new Error("detail unavailable"),
		},
		{ merchantId: merchant.id },
	);
	const order = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(order.incompleteKind).toBe("gap");
	expect(order.operations?.some((op) => op.id === receipt.id)).toBe(false);
});

it("holds the largest unallocated success once per unidentified ID", async () => {
	const merchant = { id: "store" };
	const listed = { ...refundFixture("refund-get-sar"), merchant, amount: 1 };
	const failed = { ...listed, status: "FAILED" };
	const { provider } = routedTap(
		{
			charge: { ...chargeFixture("charge-captured-sar"), merchant },
			list: page([
				listed,
				failed,
				{ ...listed, amount: 2 },
				{ ...listed, id: "re_second" },
				{ ...failed, id: "re_second" },
			]),
			detail: new Error("offline"),
		},
		{ merchantId: merchant.id },
	);
	const order = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(order.operations?.filter((op) => op.kind === "refunded")).toEqual([]);
	expect(snapshotMoney(order).unexplainedRefundedMinor).toBe(300);
	expect(order.incompleteKind).toBe("gap");
});

describe("competing claims after a later failure", () => {
	const merchant = { id: "store" };
	const listed = {
		...refundFixture("refund-get-sar"),
		merchant,
		amount: 1,
		reference: { idempotent: "primary-request" },
	};
	const second = { ...listed, id: "re_secondary", reference: { idempotent: "other-request" } };
	const summary = entry(listed);
	const request = { idempotencyKey: "primary-request", currency: "SAR" as const, amountMinor: 100 };
	const tap = (overrides: Partial<TapCharge> = {}) =>
		routedTap(
			{
				charge: { ...chargeFixture("charge-captured-sar"), merchant, ...overrides },
				entries: [summary, { ...summary, id: second.id, status: "PENDING" }],
				rows: [listed, second],
				details: { [second.id]: { ...second, reference: listed.reference } },
			},
			{ merchantId: merchant.id },
		);

	it("preserves a competing individual claim across an exception later in discovery", async () => {
		const { provider, ids } = tap();
		const warn = vi.fn().mockImplementationOnce(() => {
			throw new Error("logging transport unavailable");
		});
		const result = await provider.findRefund(CHARGE_ID, request, {
			...ctx,
			logger: { ...ctx.logger, warn },
		});
		expect(ids(REFUND_GET)).toContain(second.id);
		expect(warn.mock.calls[0]?.[0]).toContain("changed between reads");
		expect(result.status).toBe("inconclusive");
	});

	it("preserves a competing individual claim when only the final order mapping fails", async () => {
		const { provider, ids } = tap({ amount: "10.001" });
		expect((await provider.findRefund(CHARGE_ID, request, ctx)).status).toBe("inconclusive");
		expect(ids(REFUND_GET)).toContain(second.id);
	});
});

const owner: TapRefund = {
	...refundFixture("refund-get-sar"),
	amount: 1,
	reference: { idempotent: "owner-request" },
};
const sibling: TapRefund = {
	...owner,
	id: "re_review_sibling",
	reference: { idempotent: "sibling-request" },
};
const ownerRequest = {
	idempotencyKey: "owner-request",
	currency: "SAR" as const,
	amountMinor: 100,
};

/** A lookup whose first (uncaptured) charge read shows `first` and rereads show `later`. */
function twoReads(first: TapRefund[], later: TapRefund[], rows: TapRefund[], ownRead?: TapReply) {
	const charge = chargeFixture("charge-captured-sar");
	const routed = routedTap({
		charge: [
			{ ...charge, status: "INITIATED", refunds: { refund: first } },
			{ ...charge, refunds: { refund: later } },
		],
		list: page(rows),
		details: {
			...byId(...first, ...later, ...rows),
			[owner.id]: ownRead ?? new Error("detail temporarily unavailable"),
		},
	});
	return { ...routed, answer: routed.provider.findRefund(CHARGE_ID, ownerRequest, ctx) };
}

it("holds the claimed success as unexplained money when the charge read last omits a refund one read showed settled", async () => {
	const { answer: pending, hits } = twoReads(
		[owner, sibling],
		[sibling],
		[{ ...owner, status: "FAILED" }, sibling],
	);
	const answer = await pending;
	expect(hits(CHARGE_GET)).toBe(2);
	expect(answer.status).toBe("inconclusive");
	expect(answer.order?.operations?.some((op) => op.id === owner.id)).toBe(false);
	expect(answer.order?.refundedAmountMinor).toBe(200);
	expect(answer.order?.incomplete).toContain("opposite final states");
	expect(answer.order?.incompleteKind).toBe("gap");
});

describe("successes only an earlier charge read showed", () => {
	it("an unidentified list-only refund is held at the largest success an earlier charge read showed", async () => {
		const { answer: pending, hits } = twoReads(
			[{ ...owner, amount: 3 }, sibling],
			[sibling],
			[owner, { ...owner, status: "FAILED" }, sibling],
		);
		const answer = await pending;
		expect(hits(CHARGE_GET)).toBe(2);
		expect(answer.order?.operations?.some((op) => op.id === owner.id)).toBe(false);
		expect(answer.order?.incomplete).toContain("opposite final states");
		expect(answer.order?.refundedAmountMinor).toBe(400);
	});

	it("a success only the earlier charge read showed is kept or held, and the attached order is a gap", async () => {
		const { answer: pending, hits } = twoReads([owner, sibling], [sibling], [sibling]);
		const answer = await pending;
		expect(hits(CHARGE_GET)).toBe(2);
		expect(answer.status).toBe("inconclusive");
		expect({
			refunded: answer.order?.refundedAmountMinor,
			kind: answer.order?.incompleteKind,
		}).toEqual({ refunded: 200, kind: "gap" });
	});
});

describe("the unshown-success signal", () => {
	const unshown = "an earlier read of the charge showed it";

	it("control: the raise never takes another refund's larger success", async () => {
		const big = { ...sibling, id: "re_review_big", amount: 3, reference: { idempotent: "big" } };
		const { answer: pending, hits } = twoReads(
			[owner, big, sibling],
			[{ ...owner, status: "FAILED" }, big, sibling],
			[owner, big, sibling],
		);
		const answer = await pending;
		expect(hits(CHARGE_GET)).toBe(2);
		const booked = answer.order?.operations?.find((op) => op.id === owner.id);
		expect({ amount: booked?.amountMinor, disputed: booked?.disputed }).toEqual({
			amount: 100,
			disputed: true,
		});
		expect(
			answer.order?.operations?.filter((op) => op.id === big.id).map((op) => op.amountMinor),
		).toEqual([300]);
	});

	it.each([
		["PENDING", "REFUNDED"],
		["REFUNDED", "REFUNDED"],
		["IN_PROGRESS", "FAILED"],
	] as const)("control: UNSHOWN_SUCCESS stays quiet when the charge read last shows the refund (%s -> %s), list lagging", async (before, after) => {
		const { answer: pending, hits } = twoReads(
			[{ ...owner, status: before }, sibling],
			[{ ...owner, status: after }, sibling],
			[sibling],
		);
		const answer = await pending;
		expect(hits(CHARGE_GET)).toBe(2);
		expect(answer.order?.incomplete ?? "").not.toContain(unshown);
		expect(answer.order?.operations?.filter((op) => op.id === owner.id)).toHaveLength(1);
	});

	it("control: UNSHOWN_SUCCESS stays quiet when the refund's own read books it", async () => {
		const { answer: pending, hits } = twoReads([owner, sibling], [sibling], [sibling], owner);
		const answer = await pending;
		expect(hits(CHARGE_GET)).toBe(2);
		expect(answer.order?.incomplete ?? "").not.toContain(unshown);
		expect(answer.order?.operations?.find((op) => op.id === owner.id)?.state).toBe("succeeded");
		expect(answer.order?.refundedAmountMinor).toBe(200);
	});

	it("control: UNSHOWN_SUCCESS never fires on an ordinary refresh whose list lags the charge", async () => {
		const { provider } = routedTap({
			entries: [owner, sibling],
			list: page([sibling]),
			detail: new Error("unavailable"),
		});
		const order = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(order.incomplete ?? "").not.toContain(unshown);
	});

	it("control: UNSHOWN_SUCCESS holds the earlier success once; a later clean read books it with no hold", async () => {
		const { answer: pending, hits } = twoReads(
			[{ ...owner, amount: 3 }, sibling],
			[sibling],
			[sibling],
		);
		const held = await pending;
		expect(hits(CHARGE_GET)).toBe(2);
		expect(held.order?.incompleteKind).toBe("gap");
		expect(held.order?.incomplete).toContain(unshown);
		expect(held.order?.refundedAmountMinor).toBe(400);
		expect(held.status).toBe("inconclusive");
		const { provider } = routedTap({ entries: [owner, sibling], list: page([owner, sibling]) });
		const order = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(order.incomplete).toBeUndefined();
		expect(order.refundedAmountMinor).toBe(200);
	});

	it("a larger success only an earlier charge read showed, same state, is reserved or makes the order a gap", async () => {
		// Keyless `other` agrees with the last charge read, so it is never read; only the first shows SAR 3.
		const other = { ...sibling, id: "re_review_other", reference: {} };
		const { answer: pending, hits } = twoReads(
			[owner, { ...other, amount: 3 }],
			[owner, other],
			[owner, other],
			owner,
		);
		const answer = await pending;
		expect(hits(CHARGE_GET)).toBe(2);
		const booked = answer.order?.operations?.find((op) => op.id === other.id);
		expect({ amount: booked?.amountMinor, state: booked?.state }).toEqual({
			amount: 100,
			state: "succeeded",
		});
		expect({
			reserved: (answer.order?.refundedAmountMinor ?? 0) >= 400,
			kind: answer.order?.incompleteKind,
		}).toSatisfy(
			(seen: { reserved: boolean; kind?: string }) => seen.reserved || seen.kind === "gap",
		);
	});
});
