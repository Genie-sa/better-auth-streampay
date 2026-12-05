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
import {
	createTapProvider,
	type TapOptions,
} from "../../../../src/payments/providers/tap/provider";
import type {
	TapCharge,
	TapEmbeddedRefund,
	TapRefund,
} from "../../../../src/payments/providers/tap/types";
import { makeInstance } from "../../_harness";
import { tapApi } from "../../_tap-api";
import { silentContext, timeoutError } from "../moyasar/helpers";
import {
	BASE_URL,
	chargeFixture,
	type FakeRoute,
	fakeFetch,
	fixture,
	fixtureClock,
	logs,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	tapAdapter,
	tapError,
	tapReads,
	withOwnKey,
} from "./helpers";

const ctx = silentContext();

const captured = () => chargeFixture("charge-captured-sar");

const refund = () => refundFixture("refund-get-sar");

function tap(routes: ReturnType<typeof fakeFetch>) {
	return tapAdapter([], { fetch: routes.fetch }, { now: fixtureClock }).provider;
}

/** The value, or a thrown error naming what was missing from a fixture. */
function must<T>(value: T | null | undefined, what: string): T {
	if (value === null || value === undefined) throw new Error(`missing ${what}`);
	return value;
}

const charge = { ...chargeFixture("charge-captured-sar"), refunds: { refund: [] } };

const listPath = "/v2/refunds/list";

async function snapshot(
	charge: ReturnType<typeof captured>,
	rows: FakeRoute[],
	context = silentContext(),
) {
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		...rows,
	]);
	const provider = tapAdapter([], { fetch: routes.fetch }).provider;
	return provider.fetchOrder(charge.id, context);
}

const PHANTOM = "re_TS00A0000000000Fake0000000";

const charge2 = () => chargeFixture("charge-captured-sar");

function row(id: string, amount = 2, status = "REFUNDED"): TapRefund {
	return { ...refundFixture("refund-get-sar"), id, amount, status };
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
	const CHARGE_ID = "chg_TS03A4120261937Bm420212603";
	/** tapAdapter on BASE_URL with the fixture clock, plus captured logs. */
	function provider(routes: FakeRoute[], options: Partial<TapOptions> = {}) {
		const { provider: tap, http } = tapAdapter(
			routes,
			{ baseUrl: BASE_URL, ...options },
			{ now: fixtureClock },
		);
		return { ...http, log: logs(), tap };
	}
	function refundList(refunds: unknown[]): Record<string, unknown> {
		return { object: "list", live_mode: false, has_more: false, refunds };
	}

	it("reads the single charge and checks its refund list, never the charge list", async () => {
		const partial = chargeFixture("charge-partially-refunded-sar");
		const listed = (partial.refunds?.refund ?? []).map((entry) => ({
			...refundFixture("refund-get-sar"),
			id: entry.id,
			amount: entry.amount,
		}));
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: partial },
			{ method: "POST", path: "/v2/refunds/list", body: refundList(listed) },
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		expect(state).toMatchObject({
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
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-captured-sar"),
			},
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: refundList([refundFixture("refund-get-sar")]),
			},
			{
				method: "GET",
				path: "/v2/refunds/re_TS05A1620261941Fi990212576",
				body: refundFixture("refund-get-sar"),
			},
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		expect(state).toMatchObject({ status: "partially_refunded", refundedAmountMinor: 200 });
		expect(state.operations).toContainEqual({
			id: "re_TS05A1620261941Fi990212576",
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
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-partially-refunded-sar"),
			},
			{ method: "POST", path: "/v2/refunds/list", status: 502, body: tapError("2101", "down") },
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		expect(state.refundedAmountMinor).toBe(750);
		expect(log.warn.join("\n")).toContain("refund discovery");
	});

	it("books new list-only refunds from their own reads, settled or not", async () => {
		const listed = refundFixture("refund-get-sar");
		const pendingKey = withOwnKey({ ...listed, id: "re_pending" }).reference;
		const summarized = chargeFixture("charge-captured-sar");
		summarized.refunds = { summary: { refund_amount: 2, charge_amount: 10.5 } };
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: summarized,
			},
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: refundList([
					{ ...listed, id: "re_pending", amount: 1, status: "PENDING", reference: pendingKey },
					{ ...listed, id: "re_settled", amount: 2 },
				]),
			},
			{
				method: "GET",
				path: "/v2/refunds/re_pending",
				body: {
					...listed,
					id: "re_pending",
					amount: 1,
					status: "REFUNDED",
					reference: pendingKey,
				},
			},
			{
				method: "GET",
				path: "/v2/refunds/re_settled",
				body: { ...listed, id: "re_settled", amount: 2 },
			},
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		expect(state.refundedAmountMinor).toBe(300);
		expect(state.operations).toContainEqual(
			expect.objectContaining({ id: "re_pending", state: "succeeded", amountMinor: 100 }),
		);
		expect(state.incomplete).toBeUndefined();
		expect(
			calls
				.filter((call) => call.path.startsWith("/v2/refunds/re_"))
				.map((c) => c.path)
				.sort(),
		).toEqual(["/v2/refunds/re_pending", "/v2/refunds/re_settled"]);
	});

	it("treats Tap's 1251 'Refunds not found' as an empty list, without warnings", async () => {
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-captured-sar"),
			},
			{
				method: "POST",
				path: "/v2/refunds/list",
				status: 400,
				body: fixture("error-1251-refunds-not-found"),
			},
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		expect(state.status).toBe("fully_captured");
		expect(log.warn).toEqual([]);
	});

	it("stops paging at a generous bound and says so", async () => {
		// Every page continues from a new row, so only the page bound stops the search. The later
		// rows belong to another charge, so they move the cursor without adding money.
		const pages = Array.from({ length: 20 }, (_, index) => ({
			method: "POST",
			path: "/v2/refunds/list",
			times: 1,
			body: {
				...refundList([
					index === 0
						? refundFixture("refund-get-sar")
						: withOwnKey({
								...refundFixture("refund-get-sar"),
								id: `re_page_${index}`,
								charge_id: "chg_elsewhere",
							}),
				]),
				has_more: true,
			},
		}));
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-partially-refunded-sar"),
			},
			...pages,
			// The first page read again shows the same head: the bound stands as the reason.
			{ ...(pages[0] as (typeof pages)[number]), times: 1 },
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		const lists = calls.filter((call) => call.path === "/v2/refunds/list");
		expect(lists).toHaveLength(21);
		expect(lists[1]?.body).toMatchObject({ starting_after: "re_TS05A1620261941Fi990212576" });
		expect(log.warn.join("\n")).toContain("more than 1000 refunds");
		expect(state.incompleteKind).toBe("limit");
	});

	it("reports a gap, not the bound, when the head moved during a bounded search", async () => {
		const pages = Array.from({ length: 20 }, (_, index) => ({
			method: "POST",
			path: "/v2/refunds/list",
			times: 1,
			body: {
				...refundList([
					index === 0
						? refundFixture("refund-get-sar")
						: withOwnKey({
								...refundFixture("refund-get-sar"),
								id: `re_page_${index}`,
								charge_id: "chg_elsewhere",
							}),
				]),
				has_more: true,
			},
		}));
		const first = pages[0] as (typeof pages)[number];
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-partially-refunded-sar"),
			},
			...pages,
			{
				...first,
				body: {
					...refundList([
						{ ...refundFixture("refund-get-sar"), id: "re_TS05A1620261941Fi990212999" },
						refundFixture("refund-get-sar"),
					]),
					has_more: true,
				},
			},
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		expect(calls.filter((call) => call.path === "/v2/refunds/list")).toHaveLength(21);
		expect(state.incompleteKind).toBe("gap");
		expect(state.incomplete).toMatch(/changed/);
	});

	it("does not look for refunds on an unpaid charge", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-initiated-sar"),
			},
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		expect(state.status).toBe("new");
		expect(state.checkoutUrl).toMatch(/^https:\/\/checkout\.tap\.company\//);
		expect(calls).toHaveLength(1);
	});
});

describe("refunds need positive identity and mode", () => {
	const keyed = () => ({
		...refundFixture("refund-get-sar"),
		reference: { idempotent: "review", merchant: "merchant" },
	});
	const tapProvider = (fetch: typeof globalThis.fetch, now?: () => Date) =>
		tapAdapter([], { fetch }, now === undefined ? {} : { now }).provider;
	const embeddedCopy = (refund: ReturnType<typeof keyed>) => ({
		id: refund.id,
		amount: refund.amount,
		currency: refund.currency,
		status: refund.status,
	});

	it("books a settled listed refund that states no mode without reading it", async () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.refunds = { refund: [embeddedCopy(keyed())] };
		const { live_mode: _mode, ...unstated } = keyed();
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [unstated] } },
			{ method: "GET", path: /^\/v2\/refunds\//, status: 400, body: tapError("9997", "invalid") },
		]);
		const state = await tapProvider(routes.fetch).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(200);
		expect(routes.calls.some((call) => call.path.startsWith("/v2/refunds/re_"))).toBe(false);
	});

	it("books a listed refund that states no mode once its own read confirms it", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const { live_mode: _mode, ...unstated } = keyed();
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [unstated] } },
			{ method: "GET", path: /^\/v2\/refunds\//, body: keyed() },
		]);
		const state = await tapProvider(routes.fetch).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(200);
	});
});

it("treats a refused Tap refund-list continuation as a gap even when the first code says empty", async () => {
	const provider = (routes: ReturnType<typeof fakeFetch>, now?: number) =>
		tapAdapter([], { fetch: routes.fetch }, now === undefined ? {} : { now: () => new Date(now) })
			.provider;

	const row = refund();
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${row.charge_id}`, body: captured() },
		{
			method: "POST",
			path: "/v2/refunds/list",
			times: 1,
			body: { refunds: [row], has_more: true },
		},
		{
			method: "POST",
			path: "/v2/refunds/list",
			status: 400,
			body: { errors: [{ code: "1251" }, { code: "2107", description: "Authorization required" }] },
		},
		{ method: "GET", path: `/v2/refunds/${row.id}`, body: row },
	]);
	const result = await provider(routes).findRefund(
		row.charge_id,
		{ idempotencyKey: row.reference?.idempotent ?? "", currency: "SAR", amountMinor: 200 },
		ctx,
	);
	expect(result.status).toBe("inconclusive");
});

it("uses the individual refund body even if a later list row repeats the verified ID", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const full = refundFixture("refund-get-sar");
	const stale = { ...full, amount: 3, reference: { idempotent: "stale-list-key" } };
	charge.refunds = { refund: [stale] };
	const cursor = withOwnKey({ ...full, id: "re_cursor", amount: 1 });
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{
			method: "POST",
			path: "/v2/refunds/list",
			times: 1,
			body: { refunds: [full, cursor], has_more: true },
		},
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [stale], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${full.id}`, body: full },
	]);
	// No sleep seam: the failed read of re_cursor retries on the client's real backoff.
	const provider = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: routes.fetch },
		{ now: fixtureClock },
	);
	const state = await provider.fetchOrder(charge.id, ctx);
	expect(routes.calls.some((call) => call.path === `/v2/refunds/${full.id}`)).toBe(true);
	const booked = state.operations?.find((row) => row.id === full.id);
	expect(booked).toMatchObject({ amountMinor: 200 });
	expect(booked?.requestKey).toBeUndefined();
	expect(state.incompleteKind).toBe("gap");
});

it("keeps an unreadable Tap list error from becoming proof of an empty continuation", async () => {
	const routes = fakeFetch([
		{
			method: "POST",
			path: "/v2/refunds/list",
			status: 400,
			body: {
				errors: [
					{ code: "1251", description: "Refunds not found" },
					{ description: "list could not be completed" },
				],
			},
		},
	]);
	await expect(tap(routes).client.listRefunds({ charges: ["chg_review"] })).rejects.toThrow();
});

it("reports a Tap snapshot incomplete when the refund collection that showed a discrepancy fails", async () => {
	const charge = chargeFixture("charge-captured-sar");
	delete charge.refunds;
	const excess: TapRefund = { ...refundFixture("refund-get-sar"), id: "re_excess", amount: 11 };
	const listed = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [excess], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${excess.id}`, body: excess },
	]);
	await expect(tap(listed).fetchOrder(charge.id, ctx)).rejects.toMatchObject({
		discrepancy: true,
	});
	const failing = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", error: new Error("collection unavailable") },
	]);
	const snapshot = await tap(failing).fetchOrder(charge.id, ctx);
	// The refunds it shows are still facts, but it proves nothing about the ones it could not read.
	expect(snapshot.refundedAmountMinor).toBe(0);
	expect(snapshot.incomplete).toMatch(/listing refunds failed/);
});

it("preserves a verified refund from a readable Tap page when the continuation is unavailable", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const refund = refundFixture("refund-get-sar");
	const firstPage = [
		refund,
		...Array.from({ length: 49 }, (_, i) => ({
			...refund,
			id: `re_declined_${i}`,
			status: "DECLINED",
		})),
	];
	charge.refunds = { refund: firstPage.slice(1) };
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{
			method: "POST",
			path: "/v2/refunds/list",
			times: 1,
			body: { refunds: firstPage, has_more: true },
		},
		{ method: "POST", path: "/v2/refunds/list", status: 503, body: {} },
		{ method: "GET", path: `/v2/refunds/${refund.id}`, body: refund },
	]);
	const provider = tapAdapter([], { fetch: routes.fetch }).provider;
	const snapshot = await provider.fetchOrder(charge.id, silentContext()).catch(() => undefined);
	expect(routes.calls.filter((r) => r.path === "/v2/refunds/list")).toHaveLength(2);
	expect((await provider.fetchRefund(charge.id, refund.id, silentContext())).amountMinor).toBe(200);
	// Failure is also valid. Returning a successful snapshot at zero conceals a known refund.
	if (snapshot) expect(snapshot.refundedAmountMinor).toBe(200);
});

describe("a partial Tap refund discovery is reported, not hidden", () => {
	function captured() {
		const charge = chargeFixture("charge-captured-sar");
		delete charge.refunds;
		return charge;
	}

	it("reports no `incomplete` when every page was read and every row booked", async () => {
		const charge = captured();
		const refund = refundFixture("refund-get-sar");
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [refund], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${refund.id}`, body: refund },
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		expect(snapshot.refundedAmountMinor).toBe(200);
		expect(snapshot.incomplete).toBeUndefined();
	});

	it("keeps the first page and names the failed continuation", async () => {
		const charge = captured();
		const refund = refundFixture("refund-get-sar");
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				times: 1,
				body: { refunds: [refund], has_more: true },
			},
			{ method: "POST", path: "/v2/refunds/list", error: new Error("connection reset") },
			{ method: "GET", path: `/v2/refunds/${refund.id}`, body: refund },
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		expect(snapshot.refundedAmountMinor).toBe(200);
		expect(snapshot.operations?.map((op) => op.id)).toContain(refund.id);
		expect(snapshot.incomplete).toMatch(/listing refunds failed on page 2/);
	});

	it("marks a list that says more follow but gives no rows to continue from", async () => {
		const charge = captured();
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [], has_more: true } },
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		expect(snapshot.incomplete).toMatch(/cannot continue/);
	});

	it("books an unlisted settled row that states no mode without re-reading it", async () => {
		const charge = captured();
		const refund = refundFixture("refund-get-sar");
		const modeless = { ...refund, live_mode: undefined };
		charge.refunds = {
			refund: [
				{ id: refund.id, amount: refund.amount, currency: refund.currency, status: refund.status },
			],
		};
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [modeless], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${refund.id}`, status: 503, body: {} },
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		expect(snapshot.refundedAmountMinor).toBe(200);
		expect(snapshot.incomplete).toBeUndefined();
		expect(routes.calls.filter((call) => call.method === "GET")).toHaveLength(1);
		const bare = captured();
		const unread = await tap(
			fakeFetch([
				{ method: "GET", path: `/v2/charges/${bare.id}`, body: bare },
				{
					method: "POST",
					path: "/v2/refunds/list",
					body: { refunds: [modeless], has_more: false },
				},
				{ method: "GET", path: `/v2/refunds/${refund.id}`, status: 503, body: {} },
			]),
		).fetchOrder(bare.id, ctx);
		expect(unread.refundedAmountMinor).toBe(0);
		expect(unread.incompleteKind).toBe("gap");
	});
});

it.each([
	"empty-200",
	"empty-1251",
	"embedded-only-1251",
	"list-only",
	"both",
])("complete common read: %s", async (kind) => {
	const charge = captured(),
		row = refund();
	const hasEntry = kind.startsWith("embedded") || kind === "both";
	if (hasEntry)
		charge.refunds = {
			refund: [{ id: row.id, currency: row.currency, amount: row.amount, status: row.status }],
		};
	else delete charge.refunds;
	const hasList = kind === "list-only" || kind === "both";
	const noMatches = kind.endsWith("1251");
	const state = await snapshot(charge, [
		{
			method: "POST",
			path: listPath,
			status: noMatches ? 400 : 200,
			body: noMatches
				? fixture("error-1251-refunds-not-found")
				: { refunds: hasList ? [row] : [], has_more: false },
		},
		...(kind === "list-only"
			? [{ method: "GET" as const, path: `/v2/refunds/${row.id}`, body: row }]
			: []),
	]);
	expect(state.incomplete).toBeUndefined();
	expect(state.refundedAmountMinor).toBe(hasEntry || hasList ? 200 : 0);
});

it("reconciles a refund that completed between the charge read and the list read", async () => {
	const charge = captured(),
		row = refund();
	charge.refunds = { refund: [{ ...row, status: "PENDING" }] };
	const state = await snapshot(charge, [
		{ method: "POST", path: listPath, body: { refunds: [row], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${row.id}`, body: row },
	]);
	expect(state.refundedAmountMinor).toBe(200);
});

it("reads a new list-only pending refund on its own and leaves it out as a gap when that read fails", async () => {
	const charge = captured(),
		row = refund();
	delete charge.refunds;
	const state = await snapshot(charge, [
		{
			method: "POST",
			path: listPath,
			body: { refunds: [{ ...row, status: "PENDING" }], has_more: false },
		},
		{ method: "GET", path: `/v2/refunds/${row.id}`, status: 503, body: {} },
	]);
	expect(state.operations?.some((op) => op.id === row.id)).toBe(false);
	expect(state.incompleteKind).toBe("gap");
});

it("summarizes refund discovery gaps without logging every ID beyond the read cap", async () => {
	const charge = captured();
	delete charge.refunds;
	const rows = Array.from({ length: 50 }, (_, index) => ({
		...refund(),
		id: `re_review_number_${index}`,
		live_mode: false,
		currency: "KWD",
	}));
	const list = rows.map(({ live_mode, ...row }) => row);
	const state = await snapshot(charge, [
		{ method: "POST", path: listPath, body: { has_more: false, refunds: list } },
		...rows.map((row) => ({ method: "GET", path: `/v2/refunds/${row.id}`, body: row })),
	]);
	expect(state.incomplete).toContain("read cap");
	// Two causes (read and refused for its currency; past the read cap), at most five IDs each.
	expect(state.incomplete?.match(/re_review_number_/g)?.length ?? 0).toBeLessThanOrEqual(10);
});

describe("a typed discrepancy names the refunds and voids in the money it rejected", () => {
	it("Tap names every refund of the charge in its money discrepancies", () => {
		const charge = captured(),
			row = refund();
		// Refunds beyond the capture: the listed (unembedded) refund that makes up the excess.
		delete charge.refunds;
		const excess = { ...row, amount: 11 };
		expect(() => fromTapCharge(charge, [excess])).toThrow(
			expect.objectContaining({ discrepancy: true, refundIds: [row.id] }),
		);
		const initiated = chargeFixture("charge-initiated-sar");
		initiated.refunds = {
			refund: [{ id: row.id, amount: 2, currency: "SAR", status: "REFUNDED" }],
		};
		expect(() => fromTapCharge(initiated)).toThrow(
			expect.objectContaining({ discrepancy: true, refundIds: [row.id] }),
		);
		// A refund of this charge listed twice names that refund.
		const twice = captured();
		twice.refunds = { refund: [{ ...row }, { ...row }] };
		expect(() => fromTapCharge(twice)).toThrow(
			expect.objectContaining({ discrepancy: true, refundIds: [row.id] }),
		);
	});
});

describe("transitions, excess money and continuations", () => {
	const row = () => refundFixture("refund-get-sar");

	function reader(charge: ReturnType<typeof captured>, rows: unknown[], extra: FakeRoute[] = []) {
		const network = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: rows, has_more: false } },
			...extra,
		]);
		const provider = tapAdapter([], { fetch: network.fetch }, { now: fixtureClock }).provider;
		return { fetch: () => provider.fetchOrder(charge.id, logs().ctx), calls: network.calls };
	}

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
		return { api, reconcile, ledger: () => readLedger(String(t.orderRow().appliedOperations)) };
	}

	it.each([
		"REFUNDED",
		"FAILED",
	])("a transition to %s beside an unchanged refund closes the snapshot", async (status) => {
		const charge = captured();
		const first = row(),
			second = withOwnKey({ ...row(), id: "re_next", status });
		charge.refunds = { refund: [first, { ...second, status: "PENDING" }] };
		const r = reader(
			charge,
			[first, second],
			[{ method: "GET", path: "/v2/refunds/re_next", body: second }],
		);
		const state = await r.fetch();
		expect(state.refundedAmountMinor).toBe(status === "REFUNDED" ? 400 : 200);
		expect(state.incomplete).toBeUndefined();
		expect(r.calls).toHaveLength(3);
	});

	it("keeps a separately observed pending refund when excess succeeded money rejects the same observation", async () => {
		const { api, reconcile, ledger } = await capturedOrder();
		const excess = api.refundOnProvider(11);
		const pending = api.refundOnProvider(4);
		pending.status = "PENDING";
		expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
		expect(ledger().discrepancy?.refundIds).toContain(excess.id);
		// Its own GET confirms a failure for the disputed list entry. The other refund remains pending.
		excess.status = "FAILED";
		vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({
			refunds: [],
			has_more: false,
		});
		await reconcile();
		const after = ledger();
		const entry = after.entries[`tap:refunded:${String(pending.id)}`];
		expect(after.discrepancy !== undefined || entry !== undefined).toBe(true);
		if (after.discrepancy === undefined)
			expect(entry).toMatchObject({ open: { state: "pending", amountMinor: 400 } });
	});

	it("requires a subsequent detail read to explain the amount of a previously verified success", async () => {
		const { api, reconcile, ledger } = await capturedOrder();
		const excess = api.refundOnProvider(11);
		const listCopy = { ...row(), id: String(excess.id), charge_id: api.lastId(), amount: 11 };
		Reflect.deleteProperty(listCopy, "live_mode");
		const list = vi
			.spyOn(api.provider.client, "listRefunds")
			.mockResolvedValue({ refunds: [listCopy], has_more: false });
		expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
		expect(ledger().discrepancy?.refundIds).toContain(excess.id);
		list.mockResolvedValue({ refunds: [], has_more: false });
		excess.amount = 1;
		await reconcile();
		expect(ledger().discrepancy).toBeDefined();
	});

	it("preserves valid new money from a continuation that repeats its cursor", async () => {
		const charge = captured();
		delete charge.refunds;
		const first = row(),
			second = { ...row(), id: "re_new_on_second_page", amount: 3 };
		const network = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				times: 1,
				body: { refunds: [first], has_more: true },
			},
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { refunds: [first, second], has_more: false },
			},
			{ method: "GET", path: `/v2/refunds/${first.id}`, body: first },
			{ method: "GET", path: `/v2/refunds/${second.id}`, body: second },
		]);
		const p = tapAdapter([], { fetch: network.fetch }).provider;
		const state = await p.fetchOrder(charge.id, logs().ctx);
		expect(state.incomplete).toMatch(/cursor/);
		expect(state.refundedAmountMinor).toBe(500);
	});

	it.each([
		[3, "keeps"],
		[9, "clears"],
	])("an uncaptured Tap charge's 900 success: a later %i read of the same refund %s the block", async (major, outcome) => {
		const { api, reconcile, ledger } = await capturedOrder();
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
		vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({
			refunds: [],
			has_more: false,
		});
		await reconcile();
		if (outcome === "keeps") expect(ledger().discrepancy).toBeDefined();
		else expect(ledger().discrepancy).toBeUndefined();
	});
});

describe("Tap: a settled listed row is booked without its own read only when corroborated", () => {
	const charge = () => chargeFixture("charge-captured-sar");
	const refundA = (): TapRefund => ({
		...refundFixture("refund-get-sar"),
		id: "re_TS05A1620261941Fi990212576",
		amount: 0.1,
	});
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
		const provider = tapAdapter([], { fetch: routes.fetch }).provider;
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

	it("keeps the ordinary corroborated read at 0 refund reads", async () => {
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
		// Tap's indexes and its own record agree: complete, without them.
		expect([state.refundedAmountMinor, state.incomplete]).toEqual([20, undefined]);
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

it("keeps the money of a Tap refund with an unreadable ID as an unnamed gap", async () => {
	const marker = "private-id-marker";
	const charge = chargeFixture("charge-captured-sar");
	const unreadable = { ...refundFixture("refund-get-sar"), id: `re_${marker}.example`, amount: 3 };
	charge.refunds = { refund: [unreadable] };
	const state = fromTapCharge(charge);
	// Its success counts in the total (and the excess check), but nothing is booked or named.
	expect([state.refundedAmountMinor, state.operations?.map((op) => op.id)]).toEqual([
		300,
		[charge.id],
	]);
	expect(state.incomplete).toMatch(/not a Tap refund ID/);
	expect(JSON.stringify([state.operations, state.incomplete])).not.toContain(marker);
	const listed = chargeFixture("charge-captured-sar");
	delete listed.refunds;
	const row = { ...refundFixture("refund-get-sar"), id: `re_https://example.test/${marker}` };
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${listed.id}`, body: listed },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [row], has_more: false } },
	]);
	const log = logs();
	const fetched = await tapAdapter([], { fetch: network.fetch }).provider.fetchOrder(
		listed.id,
		log.ctx,
	);
	expect(network.calls).toHaveLength(2);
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
	const provider = tapAdapter().provider;
	const c = charge2();
	const [first, second] = must(
		chargeFixture("charge-partially-refunded-sar").refunds?.refund,
		"embedded refunds",
	);
	const older = must(first, "older refund");
	const younger = must(second, "younger refund");
	expect(Number(older.created)).toBeLessThan(Number(younger.created));
	const later = { ...row(younger.id), ...younger, currency: c.currency };
	c.refunds = { refund: where === "list" ? [] : [later] };
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: where === "embedded" ? [] : [later],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({ ...later });
	const state = await provider.fetchOrder(c.id, logs().ctx);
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
	const provider = tapAdapter().provider;
	const c = charge2();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	const refunds = [row("re_previous_head"), row("re_oldest")];
	const list = vi.spyOn(provider.client, "listRefunds").mockImplementation(async (args) => {
		if (!args.starting_after) {
			const first = must(refunds[0], "first refund");
			refunds.unshift(row("re_new_head"));
			return { refunds: [first], has_more: true };
		}
		return {
			refunds: refunds.slice(refunds.findIndex((r) => r.id === args.starting_after) + 1),
			has_more: false,
		};
	});
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => row(String(id)));
	const state = await provider.fetchOrder(c.id, logs().ctx);
	expect(list).toHaveBeenCalledTimes(3);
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
	const c = charge2();
	const provider = tapAdapter().provider;
	const pending = row("re_in_flight", 2, "PENDING");
	const old = row("re_old_failed", 1, "FAILED");
	const newRefund = row("re_created_between_pages");
	const filler = Array.from({ length: 49 }, (_, i) => row(`re_failed_${i}`, 1, "FAILED"));
	const history = [pending, ...filler, old];
	c.refunds = { refund: [...filler, old] };
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockImplementation(async (args) => {
		if (!args.starting_after)
			return { refunds: history.slice(0, 50).map((r) => ({ ...r })), has_more: true };
		expect(args.starting_after).toBe(filler.at(-1)?.id);
		history.unshift(newRefund);
		pending.status = "REFUNDED";
		return {
			refunds: history.slice(history.findIndex((r) => r.id === args.starting_after) + 1),
			has_more: false,
		};
	});
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockImplementation(async (id) => (id === pending.id ? { ...pending } : { ...newRefund }));
	const state = await provider.fetchOrder(c.id, logs().ctx);
	expect(detail).toHaveBeenCalledTimes(2);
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
	const c = charge2();
	const provider = tapAdapter().provider;
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [row("re_invalid/value", amount)],
		has_more: false,
	});
	const result = provider.fetchOrder(c.id, logs().ctx);
	if (amount > Number(c.amount)) {
		await expect(result).rejects.toMatchObject({ discrepancy: true, refundIds: [] });
	} else {
		const state = await result;
		expect(state.incomplete).toBeTruthy();
		expect(state.refundedAmountMinor).toBe(200);
	}
});

it("an unreadable refund ID is neither sent as a cursor nor named on a repeated page", async () => {
	const c = charge2();
	const provider = tapAdapter().provider;
	const marker = "re_private/fixture";
	const bad = row(marker);
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	const list = vi
		.spyOn(provider.client, "listRefunds")
		.mockResolvedValue({ refunds: [bad], has_more: true });
	const log = logs();
	const state = await provider.fetchOrder(c.id, log.ctx);
	expect(state.incomplete).toBeTruthy();
	expect.soft(JSON.stringify(log.warn)).not.toContain(marker);
	expect.soft(state.incomplete).not.toContain(marker);
	expect(list.mock.calls.some(([request]) => request.starting_after === marker)).toBe(false);
});

it("a new list-only pending row is booked from its own read, and the snapshot is complete", async () => {
	const c = charge2();
	const provider = tapAdapter().provider;
	const pending = row("re_still_pending", 2, "PENDING");
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [pending],
		has_more: false,
	});
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({ ...pending });
	const state = await provider.fetchOrder(c.id, logs().ctx);
	expect(detail).toHaveBeenCalledTimes(1);
	expect(state.incomplete).toBeUndefined();
	expect(state.operations).toContainEqual(
		expect.objectContaining({ id: pending.id, state: "pending", amountMinor: 200 }),
	);
});

it.each([
	["identical copies count once", [2, 2], 200],
	["conflicting copies keep the larger claim", [2, 3], 300],
])("a malformed listed ID: %s", async (_name, amounts, expected) => {
	const c = charge2();
	const provider = tapAdapter().provider;
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: amounts.map((amount) => row("re_bad/id", amount)),
		has_more: false,
	});
	const state = await provider.fetchOrder(c.id, logs().ctx);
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
	const c = charge2();
	const provider = tapAdapter().provider;
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [{ ...row("re_bad/id", 2), ...change }],
		has_more: false,
	});
	const state = await provider.fetchOrder(c.id, logs().ctx);
	expect(state.refundedAmountMinor).toBe(0);
});

it("a marked Tap exit carries what unreadable listed IDs claim, each ID once", async () => {
	const c = charge2();
	const provider = tapAdapter().provider;
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [row("re_bad/id", 2), row("re_bad/id", 11), row("re_bad/other", 1)],
		has_more: false,
	});
	await expect(provider.fetchOrder(c.id, logs().ctx)).rejects.toMatchObject({
		discrepancy: true,
		refundIds: [],
		unexplained: { refundMinor: 1100 + 100 },
	});
});

describe("creation times and steady reads", () => {
	function row(id: string, amount = 2, status = "REFUNDED"): TapRefund {
		return {
			...refundFixture("refund-get-sar"),
			id,
			amount,
			status,
			reference: { idempotent: id },
		};
	}

	function setup() {
		const charge = chargeFixture("charge-captured-sar");
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
		return { charge, provider };
	}

	const ctx = logs().ctx;

	it("a terminal row read only on page two cannot date the whole refund list", async () => {
		const { charge, provider } = setup();
		const oldest = row("re_oldest", 2, "PENDING");
		const fillers = Array.from({ length: 50 }, (_, i) => row(`re_failed_${i}`, 1, "FAILED"));
		const later = row("re_later", 2);
		const base = Number(oldest.created);
		fillers.forEach((refund, i) => {
			refund.created = base + 50 - i;
		});
		later.created = base + 51;
		// The charge read predates these refunds. Each page is a current, newest-first read.
		const history = [...fillers, oldest];
		vi.spyOn(provider.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
			if (!starting_after) return { refunds: history.slice(0, 50), has_more: true };
			expect(starting_after).toBe(fillers.at(-1)?.id);
			history.unshift(later);
			oldest.status = "REFUNDED";
			return {
				refunds: history.slice(history.findIndex((r) => r.id === starting_after) + 1),
				has_more: false,
			};
		});
		vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
			id === later.id ? { ...later } : { ...oldest },
		);
		const knownRefunds = new Map(
			fillers.map((refund) => [refund.id, { state: "failed" as const, amountMinor: 100 }] as const),
		);
		const state = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(state.refundedAmountMinor).toBe(400);
		expect(state.operations?.some((r) => r.id === later.id)).toBe(true);
		expect(state.incomplete).toMatch(/changed while its pages were read/);
		expect(state.incompleteKind).toBe("gap");
	});

	it.each([
		"two listed copies",
		"the first page, its second read and the authoritative read",
	])("omits createdAt when %s disagree on creation time", async (variant) => {
		const { charge, provider } = setup();
		const original = row("re_created", 2, variant === "two listed copies" ? "REFUNDED" : "PENDING");
		const changed = { ...original, created: String(Number(original.created) + 60000) };
		const older = row("re_older", 1, "FAILED");
		let firstPages = 0;
		vi.spyOn(provider.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
			if (variant === "two listed copies") return { refunds: [original, changed], has_more: false };
			if (starting_after) return { refunds: [older], has_more: false };
			firstPages += 1;
			return { refunds: [firstPages === 1 ? original : changed], has_more: true };
		});
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(changed);
		const state = await provider.fetchOrder(charge.id, ctx);
		expect(state.operations?.find((o) => o.id === original.id)).not.toHaveProperty("createdAt");
	});

	it.each([
		"FAILED",
		"REFUNDED",
		"ACCEPTED",
	])("repeated reads of a steady %s refund have no unexplained money", async (status) => {
		const { charge, provider } = setup();
		const refund = row("re_steady", 2, status);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [refund],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(refund);
		for (let i = 0; i < 2; i++) {
			const state = await provider.fetchOrder(charge.id, ctx);
			expect(snapshotMoney(state)).toMatchObject({
				complete: true,
				unexplainedRefundedMinor: 0,
				unexplainedVoidedMinor: 0,
				refundedMinor: status === "REFUNDED" ? 200 : 0,
			});
		}
	});

	it("a dated younger operation alone cannot discharge the older refund when both predate the hold", async () => {
		const { charge, provider } = setup();
		const summaries = must(
			chargeFixture("charge-partially-refunded-sar").refunds?.refund,
			"refunds",
		);
		const [older, younger] = [must(summaries[0], "older"), must(summaries[1], "younger")];
		expect(Number(older.created)).toBeLessThan(Number(younger.created));
		const raisedAt = new Date(Number(younger.created) + 500).toISOString();
		const list = vi.spyOn(provider.client, "listRefunds");
		charge.refunds = { refund: [{ ...older, id: "re_invalid/id" }] };
		list.mockResolvedValue({ refunds: [], has_more: false });
		const initial = await provider.fetchOrder(charge.id, ctx);
		const missing = snapshotMoney(initial).unexplainedRefundedMinor;
		expect(missing).toBe(200);
		const held = { refunds: { requiredMinor: missing, unexplainedMinor: missing, raisedAt } };
		charge.refunds = { refund: [younger] };
		list.mockResolvedValue({
			refunds: [{ ...row(younger.id), ...younger, currency: "SAR" }],
			has_more: false,
		});
		const observed = await provider.fetchOrder(charge.id, ctx);
		expect(observed.operations?.some((op) => op.id === older.id)).toBe(false);
		const verdict = passVerdict(
			{ reason: "held", observedAt: raisedAt, generation: "g", unexplained: held },
			{ details: new Map(), snapshot: observed, readsRefunds: true },
		);
		expect(verdictHoldsUnexplained(verdict)).toBe(true);
	});
});

describe("long and mixed refund histories", () => {
	const ctx = logs().ctx;

	const { id, status, amount, currency } = chargeFixture("charge-captured-sar");

	const charge = { id, object: "charge", status, amount, currency, live_mode: false };

	function row(i: number, status = "REFUNDED") {
		return {
			object: "refund",
			currency: "SAR",
			live_mode: false,
			id: `re_fixture_${i}`,
			amount: 1,
			status,
			charge_id: charge.id,
			created: String(1796244026000 - i * 1000),
			reference: { idempotent: `rk_${i}` },
		};
	}

	const request = { idempotencyKey: "rk_1", amountMinor: 100, currency: "SAR" as const };

	/** `ctx` with the failed rows among `rows` booked by the engine (`ProviderContext.knownRefunds`). */
	function knownFailures(rows: ReadonlyArray<{ id: string; status: string; amount: number }>) {
		return {
			...ctx,
			knownRefunds: new Map(
				rows
					.filter((refund) => refund.status === "FAILED")
					.map((refund) => [
						refund.id,
						{ state: "failed" as const, amountMinor: refund.amount * 100 },
					]),
			),
		};
	}

	function tap(routes: Parameters<typeof fakeFetch>[0]) {
		const api = fakeFetch(routes);
		return {
			api,
			provider: tapAdapter([], { fetch: api.fetch }).provider,
		};
	}

	const chargePath = `/v2/charges/${charge.id}`;

	const refundList = "/v2/refunds/list";

	it("keeps refund evidence when the charge read precedes capture", async () => {
		const pending = chargeFixture("charge-initiated-sar");
		const { provider } = tap([
			{ method: "GET", path: chargePath, times: 1, body: pending },
			{ method: "GET", path: chargePath, body: charge },
			{ method: "POST", path: refundList, body: { refunds: [row(1), row(2)], has_more: false } },
			{ method: "GET", path: "/v2/refunds/re_fixture_1", body: row(1) },
			{ method: "GET", path: "/v2/refunds/re_fixture_2", body: row(2) },
		]);
		const seen = await provider.findRefund(charge.id, request, ctx).catch((error) => {
			expect(error).toMatchObject({
				discrepancy: true,
				refundIds: expect.arrayContaining([row(1).id, row(2).id]),
			});
			return undefined;
		});
		if (seen) expect(seen.order?.refundedAmountMinor).toBe(200);
	});

	it("can finish discovery on a settled order longer than the per-call page cap", async () => {
		const history = Array.from({ length: 1001 }, (_, i) => row(i));
		const large = { ...charge, amount: 1001, refunds: { refund: history } };
		const { provider } = tap([]);
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(large);
		const list = vi
			.spyOn(provider.client, "listRefunds")
			.mockImplementation(async ({ starting_after }) => {
				const start = starting_after
					? history.findIndex((item) => item.id === starting_after) + 1
					: 0;
				return { refunds: history.slice(start, start + 50), has_more: start + 50 < history.length };
			});
		const knownRefunds = new Map(
			history.map((item) => [item.id, { state: "succeeded" as const, amountMinor: 100 }]),
		);
		const first = await provider.fetchOrder(charge.id, ctx);
		const again = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(first.refundedAmountMinor).toBe(100100);
		expect(again.refundedAmountMinor).toBe(100100);
		expect(list.mock.calls.length).toBeGreaterThanOrEqual(20);
		expect(again.incomplete).toBeUndefined();
	}, 60_000); // 1,001-row history: over 10 s on Node 20 under a loaded full run

	it("collects the creation times from the repeat page too", async () => {
		const rows = Array.from({ length: 51 }, (_, i) => row(i, i === 1 ? "REFUNDED" : "FAILED"));
		const repeat = rows
			.slice(0, 50)
			.map((r, i) => (i === 1 ? { ...r, created: String(Number(r.created) + 1) } : r));
		const { provider } = tap([
			{ method: "GET", path: chargePath, body: charge },
			{
				method: "POST",
				path: refundList,
				times: 1,
				body: { refunds: rows.slice(0, 50), has_more: true },
			},
			{
				method: "POST",
				path: refundList,
				times: 1,
				body: { refunds: rows.slice(50), has_more: false },
			},
			{ method: "POST", path: refundList, body: { refunds: repeat, has_more: true } },
			{ method: "GET", path: "/v2/refunds/re_fixture_1", body: row(1) },
		]);
		const seen = await provider.fetchOrder(charge.id, knownFailures(rows));
		const op = seen.operations?.find((r) => r.id === row(1).id);
		expect(op).toBeDefined();
		expect(op).not.toHaveProperty("createdAt");
	});

	it("marks a same-head mixed history when existing refunds settle between pages", async () => {
		// The charge shows the newer pending refund. The older one is initially visible only in the list.
		const first = Array.from({ length: 50 }, (_, i) => row(i, i === 0 ? "PENDING" : "FAILED"));
		const newer = must(first[0], "newer refund");
		const older = row(50);
		const { provider } = tap([
			{ method: "GET", path: chargePath, body: { ...charge, refunds: { refund: [newer] } } },
			{ method: "POST", path: refundList, times: 1, body: { refunds: first, has_more: true } },
			// Both were pending on page one. The newer one settles first, then the older one.
			{ method: "POST", path: refundList, times: 1, body: { refunds: [older], has_more: false } },
			{
				method: "POST",
				path: refundList,
				body: { refunds: [{ ...newer, status: "REFUNDED" }, ...first.slice(1)], has_more: true },
			},
		]);
		const seen = await provider.fetchOrder(charge.id, knownFailures(first));
		const reported = seen.operations
			?.filter((op) => op.kind === "refunded" && op.state === "succeeded")
			.map((op) => op.id);
		if (!reported?.includes(newer.id) && reported?.includes(older.id))
			expect(seen.incomplete).toBeTruthy();
	});

	it("can finish a stable read of 26 listed pending refunds after the engine supplies their states", async () => {
		const pending = Array.from({ length: 26 }, (_, i) => row(i, "ACCEPTED"));
		const { provider } = tap([]);
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({ ...charge, amount: 100 });
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: pending,
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
			must(
				pending.find((item) => item.id === id),
				id,
			),
		);
		const knownRefunds = new Map(
			pending.map((r) => [r.id, { state: "pending" as const, amountMinor: 100 }]),
		);
		await provider.fetchOrder(charge.id, ctx);
		const second = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(second.operations?.filter((op) => op.state === "pending")).toHaveLength(26);
		expect(second.incomplete).toBeUndefined();
	});
});

it.each([
	["short of the capture", 10.5, "limit"],
	["reaching the capture", 10, undefined],
] as const)("a Tap list cut at 20 pages with settled refunds %s", async (_, amount, kind) => {
	const captured = chargeFixture("charge-captured-sar");
	const charge = {
		...captured,
		amount,
		refunds: {
			refund: [] as Array<{ id: string; amount: number; currency: string; status: string }>,
		},
	};
	const history = Array.from({ length: 1001 }, (_, i) => ({
		object: "refund",
		currency: "SAR",
		live_mode: false,
		id: `re_bound_${i}`,
		amount: 0.01,
		status: "REFUNDED",
		charge_id: charge.id,
		created: String(1796244026000 - i * 1000),
	}));
	charge.refunds = {
		refund: history
			.slice(0, 1000)
			.map(({ id, amount, currency, status }) => ({ id, amount, currency, status })),
	};
	const provider = tapAdapter().provider;
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
	vi.spyOn(provider.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
		const start = starting_after ? history.findIndex((item) => item.id === starting_after) + 1 : 0;
		return { refunds: history.slice(start, start + 50), has_more: start + 50 < history.length };
	});
	const state = await provider.fetchOrder(charge.id, logs().ctx);
	expect(state.refundedAmountMinor).toBe(1000);
	expect(state.incompleteKind).toBe(kind);
	if (kind) expect(state.incomplete).toMatch(/more than 1000 refunds/);
	else expect(state.incomplete).toBeUndefined();
});

describe("refreshed pages and pending refunds", () => {
	const ctx = logs().ctx;

	/** A fixture value the test relies on. */
	function must<T>(value: T | null | undefined): T {
		if (value === null || value === undefined) throw new Error("expected a fixture value");
		return value;
	}

	const lookup = { idempotencyKey: "r16", currency: "SAR" as const, amountMinor: 100 };

	function row(i: number, status = "FAILED") {
		return {
			id: `re_review_${i}`,
			object: "refund",
			status,
			amount: 1,
			currency: "SAR",
			charge_id: charge.id,
			created: String(1796244026000 - i * 1000),
		};
	}

	function pages(first: ReturnType<typeof row>[], repeat: ReturnType<typeof row>[]) {
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
		vi.spyOn(provider.client, "listRefunds")
			.mockResolvedValueOnce({ refunds: first, has_more: true })
			.mockResolvedValueOnce({ refunds: [row(50)], has_more: false })
			.mockResolvedValueOnce({ refunds: repeat, has_more: true });
		return provider;
	}

	it("carries a returned refund below an unchanged head on a refreshed first page", async () => {
		const first = Array.from({ length: 50 }, (_, i) => row(i));
		const fresh = { ...row(51, "REFUNDED"), created: must(first[0]).created };
		const provider = pages(first, [must(first[0]), fresh, ...first.slice(1, 49)]);
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({ ...fresh });
		const knownRefunds = new Map(
			[...first, row(50)].map((r) => [r.id, { state: "failed" as const, amountMinor: 100 }]),
		);
		const order = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect({ refunded: order.refundedAmountMinor, kind: order.incompleteKind }).toEqual({
			refunded: 100,
			kind: "gap",
		});
	});

	it.each(["REFUNDED", "FAILED"])("a list-only pending refund converges to %s", async (status) => {
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
		vi.spyOn(provider.client, "listRefunds")
			.mockResolvedValueOnce({ refunds: [row(1, "ACCEPTED")], has_more: false })
			.mockResolvedValue({ refunds: [row(1, status)], has_more: false });
		type Detail = Awaited<ReturnType<typeof provider.client.retrieveRefund>>;
		const detail = vi
			.spyOn(provider.client, "retrieveRefund")
			.mockResolvedValueOnce(row(1, "ACCEPTED") as Detail)
			.mockResolvedValue(row(1, status) as Detail);
		for (const state of ["pending", status === "REFUNDED" ? "succeeded" : "failed"]) {
			const order = await provider.fetchOrder(charge.id, ctx);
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
		expect(detail).toHaveBeenCalledTimes(2);
	});

	it("remains bounded when the last cent of a fully refunded charge is only on page 21", async () => {
		const provider = tapAdapter().provider;
		const history = Array.from({ length: 1001 }, (_, i) => ({
			...row(i, "REFUNDED"),
			amount: 0.01,
		}));
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({ ...charge, amount: 10.01 });
		const list = vi
			.spyOn(provider.client, "listRefunds")
			.mockImplementation(async ({ starting_after }) => {
				const start = starting_after ? history.findIndex((r) => r.id === starting_after) + 1 : 0;
				return { refunds: history.slice(start, start + 50), has_more: start + 50 < history.length };
			});
		const knownRefunds = new Map(
			history.map((r) => [r.id, { amountMinor: 1, state: "succeeded" as const }]),
		);
		for (let pass = 0; pass < 2; pass++) {
			const order = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
			expect(order).toMatchObject({ refundedAmountMinor: 1000, incompleteKind: "limit" });
		}
		expect(list).toHaveBeenCalledTimes(42);
	});

	it("marks opposing terminal refund states as a gap when the detail read fails", async () => {
		const provider = tapAdapter().provider,
			success = row(1, "REFUNDED"),
			failed = { ...success, status: "FAILED" };
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [success] },
		});
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [failed],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(timeoutError());
		const order = await provider.fetchOrder(charge.id, ctx);
		expect(order.operations).toContainEqual(
			expect.objectContaining({ id: success.id, amountMinor: 100, state: "pending" }),
		);
		expect(order.incompleteKind).toBe("gap");
	});

	it("keeps a listed success on an initiated charge when only its refund ID is unreadable", async () => {
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
			chargeFixture("charge-initiated-sar"),
		);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [{ ...row(1, "REFUNDED"), id: "bad-id" }],
			has_more: false,
		});
		const result = await provider.findRefund(charge.id, lookup, ctx).catch((err: unknown) => {
			expect(err).toMatchObject({ discrepancy: true, unexplained: { refundMinor: 100 } });
			return undefined;
		});
		if (result)
			expect(result.order).toMatchObject({ incompleteKind: "gap", refundedAmountMinor: 100 });
	});

	it("does not claim a complete prefix if only the newer of two issued refunds has reached the indexes", async () => {
		const provider = tapAdapter().provider;
		const older = { ...row(2, "REFUNDED"), reference: { idempotent: "old" } };
		const newer = { ...row(1, "REFUNDED"), reference: { idempotent: "new" } };
		vi.spyOn(provider.client, "createRefund")
			.mockResolvedValueOnce(older)
			.mockResolvedValueOnce(newer);
		for (const key of ["old", "new"]) {
			const result = await provider.refund(
				charge.id,
				{ totalAmount: { amount: "1.00", currency: "SAR" }, idempotencyKey: key },
				ctx,
			);
			expect(result.state).toBe("succeeded");
		}
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [newer] },
		});
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [newer],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(older);
		const knownRefunds = new Map([[older.id, { state: "succeeded" as const, amountMinor: 100 }]]);
		const seen = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(seen.incompleteKind === "gap" || seen.refundedAmountMinor === 200).toBe(true);
	});
});

describe("repeated first pages and known missing refunds", () => {
	const ctx = logs().ctx;

	function tap() {
		const adapter = tapAdapter().provider;
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge);
		return adapter;
	}

	function row(i: number, status = "FAILED") {
		return {
			id: `re_audit_${i}`,
			object: "refund",
			status,
			amount: 1,
			currency: "SAR",
			charge_id: charge.id,
		};
	}

	it.each([
		[50, "limit"],
		[1, "gap"],
	] as const)("classifies a repeated first page of %i at the bound as %s", async (n, kind) => {
		const adapter = tap();
		const rows = Array.from({ length: 1001 }, (_, i) => row(i));
		let firstReads = 0;
		vi.spyOn(adapter.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
			const start = starting_after ? rows.findIndex((r) => r.id === starting_after) + 1 : 0;
			const length = start === 0 && ++firstReads === 2 ? n : 50;
			return { refunds: rows.slice(start, start + length), has_more: start + length < rows.length };
		});
		const knownRefunds = new Map(
			rows.map((r) => [r.id, { state: "failed" as const, amountMinor: 100 }]),
		);
		expect((await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds })).incompleteKind).toBe(
			kind,
		);
	});

	it("retains an unnamed success first seen under the same unreadable ID on the repeat page", async () => {
		const adapter = tap();
		const invalid = { ...row(1), id: "unreadable" };
		const first = [row(0), invalid, ...Array.from({ length: 48 }, (_, i) => row(i + 2))];
		vi.spyOn(adapter.client, "listRefunds")
			.mockResolvedValueOnce({ refunds: first, has_more: true })
			.mockResolvedValueOnce({ refunds: [row(50)], has_more: false })
			.mockResolvedValueOnce({
				refunds: [row(0), { ...invalid, status: "REFUNDED" }, ...first.slice(2)],
				has_more: true,
			});
		const knownRefunds = new Map(
			[...first, row(50)]
				.filter((r) => r.id !== invalid.id)
				.map((r) => [r.id, { state: "failed" as const, amountMinor: 100 }]),
		);
		expect(
			(await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds })).refundedAmountMinor,
		).toBe(100);
	});

	it("marks the failed verification of a known missing refund as incomplete", async () => {
		const adapter = tap();
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
			refunds: [row(2, "REFUNDED")],
			has_more: false,
		});
		vi.spyOn(adapter.client, "retrieveRefund").mockImplementation(async (id) => {
			if (id === row(2).id)
				return row(2, "REFUNDED") as Awaited<ReturnType<typeof adapter.client.retrieveRefund>>;
			throw timeoutError();
		});
		const knownRefunds = new Map([[row(1).id, { amountMinor: 100, state: "succeeded" as const }]]);
		const order = await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(order.refundedAmountMinor).toBe(100);
		expect(order.incompleteKind).toBe("gap");
	});
});

describe("Tap discovery", () => {
	const ctx = logs().ctx;
	const charge = chargeFixture("charge-captured-sar");
	function row(i: number, status = "REFUNDED") {
		return {
			id: `re_fixer_${i}`,
			object: "refund",
			status,
			amount: 1,
			currency: "SAR",
			charge_id: charge.id,
		};
	}

	it("reports known refunds the read cap leaves unread as a limit", async () => {
		const adapter = tapAdapter().provider;
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [] },
		});
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
		vi.spyOn(adapter.client, "retrieveRefund").mockImplementation(async (id) => ({
			...row(0),
			id,
			amount: 0.01,
		}));
		const knownRefunds = new Map(
			Array.from({ length: 26 }, (_, i) => [
				row(i).id,
				{ state: "succeeded" as const, amountMinor: 1 },
			]),
		);
		const order = await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(order.refundedAmountMinor).toBe(25);
		expect(order.incompleteKind).toBe("limit");
		expect(order.incomplete).toContain("read budget");
	});

	it("keeps a known refund whose own read failed a gap beside the budget limit", async () => {
		const adapter = tapAdapter().provider;
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [] },
		});
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
		vi.spyOn(adapter.client, "retrieveRefund").mockRejectedValue(timeoutError());
		const knownRefunds = new Map([[row(0).id, { state: "succeeded" as const, amountMinor: 1 }]]);
		const order = await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(order.incompleteKind).toBe("gap");
		expect(order.incomplete).toContain("could not be read");
	});

	it("marks a multi-page list whose head comes back shorter as a gap", async () => {
		const adapter = tapAdapter().provider;
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [] },
		});
		const rows = Array.from({ length: 51 }, (_, i) => row(i, "FAILED"));
		vi.spyOn(adapter.client, "listRefunds")
			.mockResolvedValueOnce({ refunds: rows.slice(0, 50), has_more: true })
			.mockResolvedValueOnce({ refunds: rows.slice(50), has_more: false })
			.mockResolvedValueOnce({ refunds: rows.slice(0, 49), has_more: true });
		const knownRefunds = new Map(
			rows.map((r) => [r.id, { state: "failed" as const, amountMinor: 100 }]),
		);
		const order = await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(order.incompleteKind).toBe("gap");
		expect(order.incomplete).toContain("fewer rows");
	});
});

it.each([
	true,
	undefined,
])("checks repeated pagination evidence at the history bound, has_more = %s", async (repeatedMore) => {
	const ctx = logs().ctx;
	const recorded = refundFixture("refund-get-sar");
	const charge = {
		...chargeFixture("charge-captured-sar"),
		merchant: { id: "review-store" },
		refunds: { refund: [] },
	};
	const own = { ...recorded, merchant: { id: "review-store" }, charge_id: charge.id, amount: 1 };
	function tap(body = own, merchantId = "review-store") {
		return tapAdapter([{ method: "GET", path: `/v2/refunds/${own.id}`, body }], { merchantId })
			.provider;
	}

	const adapter = tap();
	vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge);
	const rows = Array.from({ length: 1001 }, (_, i) =>
		withOwnKey({
			...own,
			id: `re_bound_${i}`,
			status: "FAILED",
		}),
	);
	let headReads = 0;
	vi.spyOn(adapter.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
		const start = starting_after ? rows.findIndex((row) => row.id === starting_after) + 1 : 0;
		const refunds = rows.slice(start, start + 50);
		if (start === 0 && ++headReads === 2 && repeatedMore === undefined) return { refunds };
		return { refunds, has_more: start + 50 < rows.length };
	});
	const knownRefunds = new Map(
		rows.map((row) => [row.id, { state: "failed" as const, amountMinor: 100 }]),
	);
	expect((await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds })).incompleteKind).toBe(
		repeatedMore ? "limit" : "gap",
	);
});

describe("new refunds, pending reservations and read budgets", () => {
	const ctx = logs().ctx;

	const receipt = refundFixture("refund-get-sar");

	const paidCharge = chargeFixture("charge-captured-sar");

	const row = { ...receipt, charge_id: paidCharge.id, merchant: { id: "store-A" }, amount: 1 };

	const parent = { ...paidCharge, merchant: { id: "store-A" } };

	const embedded = { id: row.id, amount: row.amount, status: row.status, currency: row.currency };

	function adapter(routes: Parameters<typeof fakeFetch>[0]) {
		const api = fakeFetch(routes);
		const provider = tapAdapter([], { merchantId: "store-A", fetch: api.fetch }).provider;
		return {
			provider,
			detailReads: () => api.calls.filter((c) => c.path.startsWith("/v2/refunds/re_")).length,
		};
	}

	it.each([
		true,
		false,
	])("checks a new refund's identity when charge embeds it = %s", async (listedOnCharge) => {
		const charge = {
			...parent,
			refunds: {
				refund: listedOnCharge ? [embedded] : [],
				summary: { refund_amount: 1, charge_amount: parent.amount, refunded_count: 1 },
			},
		};
		const listed = { ...row, merchant: { id: "store-A" } };
		const { provider, detailReads } = adapter([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [listed], has_more: false } },
			{
				method: "GET",
				path: `/v2/refunds/${row.id}`,
				status: 400,
				body: tapError("1160", "Refund id not found"),
			},
		]);
		const result = await provider.fetchOrder(charge.id, ctx);
		expect([result.refundedAmountMinor, result.incompleteKind, detailReads()]).toEqual(
			listedOnCharge ? [100, undefined, 0] : [0, "gap", 1],
		);
	});

	it("checks a first list-only pending reservation when its identity is unknown", async () => {
		const charge = { ...parent, refunds: { refund: [] } };
		const { provider } = adapter([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { refunds: [{ ...row, status: "PENDING" }], has_more: false },
			},
			{
				method: "GET",
				path: `/v2/refunds/${row.id}`,
				status: 400,
				body: tapError("1160", "Refund id not found"),
			},
		]);
		const read = await provider.fetchOrder(charge.id, ctx);
		expect(read.operations?.some((op) => op.id === row.id)).toBe(false);
		expect(read.incompleteKind).toBe("gap");
	});

	it("books a real list-only refund once its own read catches up, then skips a redundant read", async () => {
		const charge = { ...parent, refunds: { refund: [] } };
		const { provider, detailReads } = adapter([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [row], has_more: false } },
			{
				method: "GET",
				path: `/v2/refunds/${row.id}`,
				times: 1,
				status: 400,
				body: tapError("1160", "Refund id not found"),
			},
			{ method: "GET", path: `/v2/refunds/${row.id}`, body: row },
		]);
		const before = await provider.fetchOrder(charge.id, ctx);
		expect([before.refundedAmountMinor, before.incompleteKind, detailReads()]).toEqual([
			0,
			"gap",
			1,
		]);
		const confirmed = await provider.fetchOrder(charge.id, ctx);
		expect([confirmed.refundedAmountMinor, confirmed.incompleteKind, detailReads()]).toEqual([
			100,
			undefined,
			2,
		]);
		const knownRefunds = new Map([[row.id, { state: "succeeded" as const, amountMinor: 100 }]]);
		const again = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect([again.refundedAmountMinor, again.incompleteKind, detailReads()]).toEqual([
			100,
			undefined,
			2,
		]);
	});

	it("distinguishes a missing has_more from an explicit null on the repeated head", async () => {
		const { provider } = adapter([]);
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(parent);
		const rows = Array.from({ length: 50 }, (_, i) => ({
			...row,
			id: `re_bound_${i}`,
			status: "FAILED",
		}));
		vi.spyOn(provider.client, "listRefunds")
			.mockResolvedValueOnce({ refunds: rows, has_more: null })
			.mockResolvedValueOnce({ refunds: [], has_more: false })
			.mockResolvedValueOnce({ refunds: rows });
		expect((await provider.fetchOrder(parent.id, ctx)).incompleteKind).toBe("gap");
	});

	it("reaches a readable listed refund behind 25 repeatedly unavailable details", async () => {
		const { provider } = adapter([]);
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(parent);
		const rows = Array.from({ length: 26 }, (_, i) => ({
			...row,
			id: `re_row_${i}`,
			amount: 0.01,
		}));
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
		const readable = rows.at(-1);
		if (!readable) throw new Error("missing test refund");
		vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
			if (id === readable.id) return readable;
			throw new Error("unavailable");
		});
		const first = await provider.fetchOrder(parent.id, ctx);
		const second = await provider.fetchOrder(parent.id, ctx);
		expect(first.incompleteKind).toBe("gap");
		expect(second.operations?.some((op) => op.id === readable.id)).toBe(true);
	});

	it("rotates omitted known IDs on the same instance and distinguishes the budget from a failed read", async () => {
		const { provider } = adapter([]);
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(parent);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
		const knownRefunds = new Map(
			Array.from(
				{ length: 26 },
				(_, i) => [`re_known_${i}`, { state: "succeeded" as const, amountMinor: 1 }] as const,
			),
		);
		const detail = vi
			.spyOn(provider.client, "retrieveRefund")
			.mockImplementation(async (id) => withOwnKey({ ...row, id, amount: 0.01 }));
		const first = await provider.fetchOrder(parent.id, { ...ctx, knownRefunds });
		expect([first.incompleteKind, detail.mock.calls.length]).toEqual(["limit", 25]);
		const second = await provider.fetchOrder(parent.id, { ...ctx, knownRefunds });
		expect(second.incompleteKind).toBe("limit");
		expect(new Set(detail.mock.calls.map(([id]) => id)).size).toBe(26);
		detail.mockRejectedValueOnce(new Error("unavailable"));
		const failed = await provider.fetchOrder(parent.id, { ...ctx, knownRefunds });
		expect(failed.incompleteKind).toBe("gap");
	});
});

it("does not name an unconfirmed refund just because two list rows oppose each other", async () => {
	const ctx = logs().ctx;
	const charge = { ...chargeFixture("charge-captured-sar"), merchant: { id: "our-store" } };
	const receipt = {
		...refundFixture("refund-get-sar"),
		amount: 1,
		charge_id: charge.id,
		merchant: charge.merchant,
	};
	function tap(rows: (typeof receipt)[], parent = charge) {
		const provider = tapAdapter([], { merchantId: charge.merchant.id }).provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(parent);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
		const detail = vi
			.spyOn(provider.client, "retrieveRefund")
			.mockRejectedValue(new Error("detail unavailable"));
		return { provider, detail };
	}

	const { provider } = tap([receipt, { ...receipt, status: "FAILED" }]);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.incompleteKind).toBe("gap");
	expect(order.operations?.some((op) => op.id === receipt.id)).toBe(false);
});

it("holds the largest unallocated success once per unidentified ID", async () => {
	const ctx = logs().ctx;
	const charge = { ...chargeFixture("charge-captured-sar"), merchant: { id: "store" } };
	const row = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		merchant: charge.merchant,
		amount: 1,
	};
	const failed = { ...row, status: "FAILED" };
	function tap(rows: (typeof row)[], parent = charge) {
		const provider = tapAdapter([], { merchantId: "store" }).provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(parent);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
		const detail = vi
			.spyOn(provider.client, "retrieveRefund")
			.mockRejectedValue(new Error("offline"));
		return { provider, detail };
	}

	const rows = [
		row,
		failed,
		{ ...row, amount: 2 },
		{ ...row, id: "re_second" },
		{ ...failed, id: "re_second" },
	];
	const { provider } = tap(rows);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.operations?.filter((op) => op.kind === "refunded")).toEqual([]);
	expect(snapshotMoney(order).unexplainedRefundedMinor).toBe(300);
	expect(order.incompleteKind).toBe("gap");
});

describe("competing claims after a later failure", () => {
	const charge = { ...chargeFixture("charge-captured-sar"), merchant: { id: "store" } };

	const row = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		merchant: charge.merchant,
		amount: 1,
		reference: { idempotent: "primary-request" },
	};

	const second = { ...row, id: "re_secondary", reference: { idempotent: "other-request" } };

	const summary = { id: row.id, status: "REFUNDED", currency: "SAR", amount: 1 };

	const request = {
		idempotencyKey: row.reference.idempotent,
		currency: "SAR" as const,
		amountMinor: 100,
	};

	function tap(
		rows: TapRefund[],
		entries: TapEmbeddedRefund[],
		overrides: Partial<TapCharge> = {},
	) {
		const { provider, detail } = tapReads({
			charge: { ...charge, ...overrides },
			entries,
			rows,
			merchantId: charge.merchant.id,
		});
		detail.mockImplementation(async (id) => {
			if (id === row.id) return row;
			if (id === second.id) return { ...second, reference: row.reference };
			throw new Error("unexpected refund read");
		});
		return { provider, detail };
	}

	it("preserves a competing individual claim across an exception later in discovery", async () => {
		const { provider, detail } = tap(
			[row, second],
			[summary, { ...summary, id: second.id, status: "PENDING" }],
		);
		const warn = vi.fn().mockImplementationOnce(() => {
			throw new Error("logging transport unavailable");
		});
		const result = await provider.findRefund(charge.id, request, {
			...ctx,
			logger: { ...ctx.logger, warn },
		});
		expect(detail.mock.calls.map(([id]) => id)).toContain(second.id);
		expect(warn.mock.calls[0]?.[0]).toContain("changed between reads");
		expect(result.status).toBe("inconclusive");
	});

	it("preserves a competing individual claim when only the final order mapping fails", async () => {
		const { provider, detail } = tap(
			[row, second],
			[summary, { ...summary, id: second.id, status: "PENDING" }],
			{ amount: "10.001" },
		);
		expect((await provider.findRefund(charge.id, request, ctx)).status).toBe("inconclusive");
		expect(detail).toHaveBeenCalledWith(second.id);
	});
});

it("holds the claimed success as unexplained money when the charge read last omits a refund one read showed settled", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const owner = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		amount: 1,
		reference: { idempotent: "review30-owner" },
	};
	const sibling = {
		...owner,
		id: "re_review30_sibling",
		reference: { idempotent: "review30-sibling" },
	};
	const request = {
		idempotencyKey: owner.reference.idempotent,
		currency: "SAR" as const,
		amountMinor: 100,
	};

	const provider = tapAdapter().provider;
	vi.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValueOnce({
			...charge,
			status: "INITIATED",
			refunds: { refund: [owner, sibling] },
		})
		.mockResolvedValue({ ...charge, refunds: { refund: [sibling] } });
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [{ ...owner, status: "FAILED" }, sibling],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
		if (id === owner.id) throw new Error("detail temporarily unavailable");
		return sibling;
	});
	const answer = await provider.findRefund(charge.id, request, ctx);
	expect(answer.status).toBe("inconclusive");
	expect(answer.order?.operations?.some((op) => op.id === owner.id)).toBe(false);
	expect(answer.order?.refundedAmountMinor).toBe(200);
	expect(answer.order?.incomplete).toContain("opposite final states");
	expect(answer.order?.incompleteKind).toBe("gap");
});

describe("successes only an earlier charge read showed", () => {
	const charge = chargeFixture("charge-captured-sar");

	const owner = {
		...refundFixture("refund-get-sar"),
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

	async function twoReads(
		first: TapRefund[],
		later: TapRefund[],
		rows: TapRefund[],
		ownRead?: TapRefund,
	) {
		const { provider, get, detail } = tapReads({ charge, entries: later, rows });
		get.mockResolvedValueOnce({ ...charge, status: "INITIATED", refunds: { refund: first } });
		detail.mockImplementation(async (id) => {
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

	it("an unidentified list-only refund is held at the largest success an earlier charge read showed", async () => {
		const { answer } = await twoReads(
			[{ ...owner, amount: 3 }, sibling],
			[sibling],
			[owner, { ...owner, status: "FAILED" }, sibling],
		);
		expect(answer.order?.operations?.some((op) => op.id === owner.id)).toBe(false);
		expect(answer.order?.incomplete).toContain("opposite final states");
		expect(answer.order?.refundedAmountMinor).toBe(400);
	});

	it("a success only the earlier charge read showed is kept or held, and the attached order is a gap", async () => {
		const { answer } = await twoReads([owner, sibling], [sibling], [sibling]);
		expect(answer.status).toBe("inconclusive");
		expect({
			refunded: answer.order?.refundedAmountMinor,
			kind: answer.order?.incompleteKind,
		}).toEqual({ refunded: 200, kind: "gap" });
	});
});

describe("the unshown-success signal", () => {
	const charge = chargeFixture("charge-captured-sar");

	const owner = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		amount: 1,
		reference: { idempotent: "review32-owner" },
	} as TapRefund;

	const sibling = {
		...owner,
		id: "re_review32_sibling",
		reference: { idempotent: "review32-sibling" },
	} as TapRefund;

	const request = { idempotencyKey: "review32-owner", currency: "SAR" as const, amountMinor: 100 };

	async function twoReads(
		first: TapRefund[],
		later: TapRefund[],
		rows: TapRefund[],
		ownRead?: TapRefund | Error,
		known?: ReadonlyMap<string, { state: "succeeded" | "pending" | "failed"; amountMinor: number }>,
	) {
		const { provider, get, detail } = tapReads({ charge, entries: later, rows });
		get.mockResolvedValueOnce({ ...charge, status: "INITIATED", refunds: { refund: first } });
		detail.mockImplementation(async (id) => {
			if (id === owner.id) {
				if (ownRead === undefined) throw new Error("detail temporarily unavailable");
				if (ownRead instanceof Error) throw ownRead;
				return ownRead;
			}
			const copy = [...rows, ...later, ...first].find((refund) => refund.id === id);
			if (!copy) throw new Error("missing detail");
			return copy;
		});
		const answer = await provider.findRefund(
			charge.id,
			request,
			known ? { ...ctx, knownRefunds: known as never } : ctx,
		);
		expect(get).toHaveBeenCalledTimes(2);
		return {
			answer,
			detail,
			booked: answer.order?.operations?.find((op) => op.id === owner.id),
		};
	}

	it("control: the raise never takes another refund's larger success", async () => {
		const big = { ...sibling, id: "re_review32_big", amount: 3, reference: { idempotent: "big" } };
		const { booked, answer } = await twoReads(
			[owner, big, sibling],
			[{ ...owner, status: "FAILED" }, big, sibling],
			[owner, big, sibling],
		);
		expect({ amount: booked?.amountMinor, disputed: booked?.disputed }).toEqual({
			amount: 100,
			disputed: true,
		});
		// The other refund is booked once at its own amount.
		expect(
			answer.order?.operations?.filter((op) => op.id === big.id).map((op) => op.amountMinor),
		).toEqual([300]);
	});

	it.each([
		["PENDING", "REFUNDED"],
		["REFUNDED", "REFUNDED"],
		["IN_PROGRESS", "FAILED"],
	] as const)("control: UNSHOWN_SUCCESS stays quiet when the charge read last shows the refund (%s -> %s), list lagging", async (before, after) => {
		const { answer } = await twoReads(
			[{ ...owner, status: before }, sibling],
			[{ ...owner, status: after }, sibling],
			[sibling],
		);
		expect(answer.order?.incomplete ?? "").not.toContain("an earlier read of the charge showed it");
		expect(answer.order?.operations?.filter((op) => op.id === owner.id)).toHaveLength(1);
	});

	it("control: UNSHOWN_SUCCESS stays quiet when the refund's own read books it", async () => {
		const { answer, booked } = await twoReads([owner, sibling], [sibling], [sibling], owner);
		expect(answer.order?.incomplete ?? "").not.toContain("an earlier read of the charge showed it");
		expect(booked?.state).toBe("succeeded");
		expect(answer.order?.refundedAmountMinor).toBe(200);
	});

	it("control: UNSHOWN_SUCCESS never fires on an ordinary refresh whose list lags the charge", async () => {
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [owner, sibling] },
		});
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [sibling],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(new Error("unavailable"));
		const order = await provider.fetchOrder(charge.id, ctx);
		expect(order.incomplete ?? "").not.toContain("an earlier read of the charge showed it");
	});

	it("control: UNSHOWN_SUCCESS holds the earlier success once; a later clean read books it with no hold", async () => {
		const held = await twoReads([{ ...owner, amount: 3 }, sibling], [sibling], [sibling]);
		expect(held.answer.order?.incompleteKind).toBe("gap");
		expect(held.answer.order?.incomplete).toContain("an earlier read of the charge showed it");
		expect(held.answer.order?.refundedAmountMinor).toBe(400);
		expect(held.answer.status).toBe("inconclusive");
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [owner, sibling] },
		});
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [owner, sibling],
			has_more: false,
		});
		const order = await provider.fetchOrder(charge.id, ctx);
		expect(order.incomplete).toBeUndefined();
		expect(order.refundedAmountMinor).toBe(200);
	});

	it("a larger success only an earlier charge read showed, same state, is reserved or makes the order a gap", async () => {
		// `other` states no key (a dashboard refund); its list row and the charge read last agree (SAR 1.00), so
		// it is never read on its own. Only the first (uncaptured) charge read shows it at SAR 3.00.
		const other = { ...sibling, id: "re_review32_other", reference: {} } as TapRefund;
		const { answer } = await twoReads(
			[owner, { ...other, amount: 3 }],
			[owner, other],
			[owner, other],
			owner,
		);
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
