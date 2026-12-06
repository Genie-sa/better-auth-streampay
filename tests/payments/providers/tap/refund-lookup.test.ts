import { describe, expect, it, vi } from "vitest";
import {
	isDefinitiveRejection,
	type PaymentProviderError,
} from "../../../../src/payments/core/errors";
import type { PaymentRefundArgs } from "../../../../src/payments/core/types";
import { moyasar } from "../../../../src/payments/providers/moyasar";
import type { TapEmbeddedRefund, TapRefund } from "../../../../src/payments/providers/tap/types";
import { sar } from "../../_harness";
import { tapOrder } from "../../_tap-api";
import {
	FIXTURE_WEBHOOK_SECRET,
	invoiceFixture,
	fakeFetch as moyasarFakeFetch,
	silentContext,
	TEST_SECRET_KEY,
	timeoutError,
} from "../moyasar/helpers";
import {
	CHARGE_GET,
	chargeFixture,
	type FakeRoute,
	fixture,
	fixtureClock,
	REFUND_GET,
	REFUND_LIST,
	refundFixture,
	routedTap,
	type TapReply,
	type TapRoutes,
	tapError,
	withStatus,
} from "./helpers";

const CHARGE_ID = "chg_TS03A4120261937Bm420212603";
const REFUND_ID = "re_TS05A1620261941Fi990212576";
const FIXTURE_KEY = "gccpay-fx-1-rf-a-idem";

const ctx = silentContext();

function withoutOrder<T extends { order?: unknown }>(lookup: T): Omit<T, "order"> {
	const { order: _order, ...outcome } = lookup;
	return outcome;
}

const clocked = (spec: TapRoutes) => routedTap(spec, {}, { now: fixtureClock });

const embedded = (ids: string[], amount = 2): TapEmbeddedRefund[] =>
	ids.map((id) => ({ id, amount, currency: "SAR", status: "REFUNDED" }));

/** The charge's entry for `refund`; entries carry no reference, so they state no request key. */
const summary = ({ id, amount, currency, status }: TapRefund): TapEmbeddedRefund => ({
	id,
	amount,
	currency,
	status,
});

const page = (refunds: TapRefund[], has_more = false) => ({ refunds, has_more });

const byId = (...refunds: TapRefund[]) =>
	Object.fromEntries(refunds.map((refund) => [refund.id, refund]));

const lostCreate = (error: Error): FakeRoute => ({ method: "POST", path: "/v2/refunds", error });

function refundArgs(overrides: Partial<PaymentRefundArgs> = {}): PaymentRefundArgs {
	return {
		totalAmount: { amount: "2.00", currency: "SAR" },
		merchantRefundId: "gccpay-fx-1-rf-a",
		idempotencyKey: FIXTURE_KEY,
		notificationUrl: "https://merchant.example/api/auth/gcc-payments/webhooks/tap",
		...overrides,
	};
}

describe("refund recovery", () => {
	it("ignores a refund read that answers for a different refund ID", async () => {
		const { provider, hits } = clocked({
			entries: embedded(["re_listed"]),
			// Answers with re_TS05A…, which carries our key but is not the refund that was asked for.
			details: { re_listed: refundFixture("refund-get-sar") },
			routes: [
				{
					method: "POST",
					path: "/v2/refunds",
					status: 400,
					body: tapError("1202", "Duplicate Request. Please try again later."),
				},
			],
		});
		const error: PaymentProviderError = await provider
			.refund(CHARGE_ID, refundArgs(), ctx)
			.catch((caught) => caught);
		expect(error.providerCode).toBe("1202");
		expect(isDefinitiveRejection(error)).toBe(false);
		expect(error.message).toContain("not known");
		expect(hits("/v2/refunds/re_listed")).toBeGreaterThan(0);
	});
});

describe("findRefund", () => {
	const request = { idempotencyKey: FIXTURE_KEY, amountMinor: 200, currency: "SAR" as const };

	it("finds the refund by its idempotency key, with its merchant reference", async () => {
		const { provider } = clocked({ entries: [], rows: [refundFixture("refund-get-sar")] });
		const lookup = await provider.findRefund(CHARGE_ID, request, ctx);
		expect(withoutOrder(lookup)).toEqual({
			status: "found",
			operation: {
				id: REFUND_ID,
				kind: "refunded",
				amountMinor: 200,
				currency: "SAR",
				state: "succeeded",
				reference: "gccpay-fx-1-rf-a",
				requestKey: FIXTURE_KEY,
				requestKeyAttribution: "confirmed",
				createdAt: new Date(1796240476670).toISOString(),
			},
		});
		expect(lookup.order).toMatchObject({
			providerOrderId: CHARGE_ID,
			refundedAmountMinor: 200,
			operations: expect.arrayContaining([
				expect.objectContaining({ id: REFUND_ID, amountMinor: 200, state: "succeeded" }),
			]),
			incomplete: expect.stringContaining("refund search"),
		});
	});

	it("returns the charge an inconclusive search read, and no order when the charge read fails", async () => {
		const other = await clocked({ entries: [] }).provider.findRefund(CHARGE_ID, request, ctx);
		expect(other).toMatchObject({
			status: "inconclusive",
			order: { providerOrderId: CHARGE_ID, refundedAmountMinor: 0 },
		});
		const unread = await clocked({
			charge: withStatus(404, fixture("error-9997-not-found")),
		}).provider.findRefund(CHARGE_ID, request, ctx);
		expect([unread.status, unread.order]).toEqual(["inconclusive", undefined]);
	});

	it("disqualifies a refund that recorded another key, even with our merchant reference", async () => {
		// Refund r1, then " r1 ": Tap trims both, so the merchant references collide.
		const { provider } = clocked({
			entries: embedded([REFUND_ID]),
			rows: [refundFixture("refund-get-sar")],
		});
		const lookup = await provider.findRefund(
			CHARGE_ID,
			{ ...request, idempotencyKey: "second-request", merchantRefundId: " gccpay-fx-1-rf-a " },
			ctx,
		);
		expect(lookup.status).toBe("inconclusive");
	});

	it("never matches a keyless refund by its merchant reference", async () => {
		const keyless = {
			...refundFixture("refund-get-sar"),
			reference: { merchant: "gccpay-fx-1-rf-a" },
		};
		const { provider, hits } = clocked({ entries: [], rows: [keyless] });
		const lookup = await provider.findRefund(
			CHARGE_ID,
			{ ...request, idempotencyKey: "other", merchantRefundId: " gccpay-fx-1-rf-a " },
			ctx,
		);
		expect(withoutOrder(lookup)).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("no refund carries this request's key"),
		});
		// The reference only nominates a read; the read shows no key, so nothing is matched.
		expect(hits(`/v2/refunds/${REFUND_ID}`)).toBeGreaterThan(0);
	});

	it("is inconclusive, never absent, after a complete search finds nothing (the lists lag)", async () => {
		const { provider, hits } = clocked({
			entries: embedded([REFUND_ID]),
			rows: [refundFixture("refund-get-sar")],
		});
		const lookup = await provider.findRefund(
			CHARGE_ID,
			{ ...request, idempotencyKey: "unrelated", merchantRefundId: "mine" },
			ctx,
		);
		expect(withoutOrder(lookup)).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("can lag"),
		});
		// The listed object carries its references: it is never matched on amount, nor re-read.
		expect(hits(REFUND_GET)).toBe(0);
	});

	it.each([
		[
			"the charge has no refunds (Tap's 1251)",
			withStatus(400, fixture("error-1251-refunds-not-found")),
		],
		["the refund list is empty", page([])],
	])("is inconclusive, never absent, when %s", async (_case, list) => {
		const lookup = await clocked({ entries: [], list }).provider.findRefund(
			CHARGE_ID,
			request,
			ctx,
		);
		expect(withoutOrder(lookup)).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("can lag"),
		});
		expect(lookup).not.toMatchObject({ reason: expect.stringContaining("listing refunds failed") });
	});

	it("is inconclusive when our key carries another amount", async () => {
		const { provider } = clocked({
			entries: embedded([REFUND_ID]),
			details: { [REFUND_ID]: { ...refundFixture("refund-get-sar"), amount: 2.5 } },
		});
		expect((await provider.findRefund(CHARGE_ID, request, ctx)).status).toBe("inconclusive");
	});

	it.each<[string, TapRoutes]>([
		["the charge read fails", { charge: new TypeError("socket hang up") }],
		[
			"the refund list fails",
			{ entries: [], list: withStatus(400, tapError("1225", "API Request limit exceeded")) },
		],
		[
			"the refund list has more pages than it reads",
			{
				entries: [],
				list: page([{ ...refundFixture("refund-get-sar"), id: "re_x", amount: 9 }], true),
			},
		],
		[
			"a candidate read fails",
			{
				entries: embedded([REFUND_ID]),
				details: { [REFUND_ID]: withStatus(500, tapError("2101", "down")) },
			},
		],
		[
			"a candidate read answers for another refund",
			{ entries: embedded(["re_listed"]), details: { re_listed: refundFixture("refund-get-sar") } },
		],
	])("is inconclusive when %s", async (_case, spec) => {
		const lookup = await clocked(spec).provider.findRefund(
			CHARGE_ID,
			{ ...request, idempotencyKey: "absent" },
			ctx,
		);
		expect(lookup.status).toBe("inconclusive");
	});

	it("is inconclusive when more same-amount refunds exist than it may read", async () => {
		const many = Array.from({ length: 26 }, (_, index) => `re_${index}`);
		const { provider, hits } = clocked({
			entries: embedded(many, 0.1),
			detail: { ...refundFixture("refund-get-sar"), reference: { idempotent: "other" } },
		});
		const lookup = await provider.findRefund(
			CHARGE_ID,
			{ ...request, idempotencyKey: "absent" },
			ctx,
		);
		expect(lookup).toMatchObject({
			status: "inconclusive",
			reason: expect.stringContaining("read cap"),
		});
		expect(hits(REFUND_GET)).toBe(25);
	});

	it("is inconclusive when the request's currency is not the charge's", async () => {
		const { provider } = clocked({ entries: embedded([REFUND_ID]) });
		expect(
			(await provider.findRefund(CHARGE_ID, { ...request, currency: "AED" }, ctx)).status,
		).toBe("inconclusive");
	});
});

describe("findRefund: an exact key beats a merchant reference", () => {
	const KEY = FIXTURE_KEY;
	const request = {
		idempotencyKey: KEY,
		merchantRefundId: "return-42",
		amountMinor: 200,
		currency: "SAR" as const,
	};
	const refundWith = (id: string, reference: Record<string, string>, extra = {}): TapRefund => ({
		...refundFixture("refund-get-sar"),
		id,
		reference,
		...extra,
	});
	// An older exact-key refund and a newer keyless dashboard refund with its merchant reference, both SAR 2.
	const exact = refundWith(
		"re_exact_older",
		{ merchant: "return-42", idempotent: KEY },
		{ created: "1796240476670" },
	);
	const dashboard = refundWith(
		"re_dashboard_newer",
		{ merchant: "return-42" },
		{ created: "1796240999999" },
	);
	/** The charge embeds `ids`, the list shows `listed`, and only `readable` answer their own GET. */
	const search = (
		ids: string[],
		listed: TapRefund[],
		readable: TapRefund[],
		routes: FakeRoute[] = [],
	) => clocked({ entries: embedded(ids), list: page(listed), details: byId(...readable), routes });

	it("returns the older exact-key refund over a newer listed reference-only one", async () => {
		const { provider, hits } = search([exact.id, dashboard.id], [dashboard, exact], [exact]);
		expect(await provider.findRefund(CHARGE_ID, request, ctx)).toMatchObject({
			status: "found",
			operation: { id: exact.id, requestKey: KEY, amountMinor: 200 },
		});
		expect(hits(`/v2/refunds/${dashboard.id}`)).toBe(0);
	});

	it("recovers the exact-key refund, not the dashboard one, when the create answer is lost", async () => {
		const { provider } = search(
			[exact.id, dashboard.id],
			[dashboard, exact],
			[exact],
			[lostCreate(new TypeError("lost response"))],
		);
		const result = await provider.refund(
			CHARGE_ID,
			refundArgs({ merchantRefundId: "return-42", idempotencyKey: KEY }),
			ctx,
		);
		expect([result.refundId, result.state]).toEqual([exact.id, "succeeded"]);
	});

	it("reads an unlisted embedded refund before settling for a listed reference-only match", async () => {
		// The list lags: it shows only the dashboard refund.
		const { provider, hits } = search([exact.id, dashboard.id], [dashboard], [exact]);
		expect(await provider.findRefund(CHARGE_ID, request, ctx)).toMatchObject({
			status: "found",
			operation: { id: exact.id, requestKey: KEY, amountMinor: 200 },
		});
		expect(hits(`/v2/refunds/${exact.id}`)).toBe(1);
		expect(hits(`/v2/refunds/${dashboard.id}`)).toBe(0);
	});

	it("is inconclusive with two reference-only refunds of the requested amount", async () => {
		const other = refundWith("re_dashboard_other", { merchant: "return-42" });
		const { provider } = search([dashboard.id, other.id], [dashboard, other], []);
		expect(withoutOrder(await provider.findRefund(CHARGE_ID, request, ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("no refund carries this request's key"),
		});
	});

	it("never settles for a single fitting reference-only refund", async () => {
		const larger = refundWith("re_dashboard_larger", { merchant: "return-42" }, { amount: 3 });
		const { provider, ids } = search([dashboard.id], [larger, dashboard], [dashboard, larger]);
		expect(withoutOrder(await provider.findRefund(CHARGE_ID, request, ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("no refund carries this request's key"),
		});
		expect(ids(REFUND_GET)).toEqual([dashboard.id, larger.id]);
	});

	it("does not settle for a reference-only refund while part of the search failed", async () => {
		const { provider } = clocked({
			entries: embedded(["re_unreadable", dashboard.id]),
			list: page([dashboard]),
			details: { re_unreadable: withStatus(500, tapError("2101", "down")) },
		});
		expect(withoutOrder(await provider.findRefund(CHARGE_ID, request, ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("reading re_unreadable failed"),
		});
	});

	it("is inconclusive when two refunds carry the request's key", async () => {
		const twin = refundWith("re_exact_twin", { merchant: "return-42", idempotent: KEY });
		const { provider } = search([exact.id, twin.id], [twin, exact], []);
		expect(withoutOrder(await provider.findRefund(CHARGE_ID, request, ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("carry this request's key"),
		});
	});
});

describe("exact-key matches and incomplete searches", () => {
	const REQUEST = { amountMinor: 200, currency: "SAR" as const, idempotencyKey: "fixture-key" };

	describe("Tap infrastructure error codes", () => {
		it("keeps the engine's reservation when a refund dispatch answers 1151 and no refund exists", async () => {
			const { api, t, admin } = await tapOrder();
			api.onRefund = () => api.json(tapError("1151", "Gateway timed out"), 400);
			const res = await admin("refund", {
				totalAmount: sar("2.00"),
				merchantRefundId: "local-command",
			});
			expect(res.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
			expect(t.commands()).toHaveLength(1);
			expect(t.commands()[0]).toMatchObject({ state: "pending" });
			expect(t.orderRow()).toMatchObject({ refundedAmountMinor: 0 });
			expect(api.refunds.size).toBe(0);
			expect(api.requests.some((request) => request.path === "/v2/refunds/list")).toBe(true);
		});

		it("recovers the refund a 2101 answer hid, through the same-key search", async () => {
			const { api, t, admin } = await tapOrder();
			api.onRefund = (body) => {
				api.refundOnProvider(Number(body.amount), body.reference as Record<string, unknown>);
				return api.json(tapError("2101", "The server is currently unavailable"), 400);
			};
			const res = await admin("refund", {
				totalAmount: sar("2.00"),
				merchantRefundId: "local-command",
			});
			expect(res.status, JSON.stringify(res.body)).toBe(200);
			await admin("reconcile");
			expect(t.orderRow()).toMatchObject({ refundedAmountMinor: 200, pendingRefundAmountMinor: 0 });
			expect(api.refunds.size).toBe(1);
		});
	});

	describe("Tap refund identity across both lists", () => {
		const keyed = (id: string, key = REQUEST.idempotencyKey, amount = 2): TapRefund => ({
			...refundFixture("refund-get-sar"),
			id,
			amount,
			reference: { idempotent: key },
		});

		it("keeps two exact-key refunds ambiguous when one is only embedded", async () => {
			const listed = keyed(REFUND_ID);
			const other = keyed("re_other");
			const { provider } = routedTap({
				entries: [listed, other].map(summary),
				rows: [listed],
				details: byId(other),
			});
			expect((await provider.findRefund(CHARGE_ID, REQUEST, ctx)).status).toBe("inconclusive");
		});

		it("keeps them ambiguous when both are only embedded (the list lags entirely)", async () => {
			const first = keyed(REFUND_ID);
			const second = keyed("re_second");
			const { provider } = clocked({
				entries: [first, second].map(summary),
				list: withStatus(400, fixture("error-1251-refunds-not-found")),
				rows: [first, second],
			});
			expect(await provider.findRefund(CHARGE_ID, REQUEST, ctx)).toMatchObject({
				status: "inconclusive",
				reason: expect.stringContaining("2 refunds"),
			});
		});

		it("does not answer `found` from the list while an embedded refund could not be read", async () => {
			const ours = keyed(REFUND_ID);
			const unread = keyed("re_unread", "someone-else");
			const { provider, hits } = clocked({
				entries: [ours, unread].map(summary),
				rows: [ours],
				details: { re_unread: new TypeError("fetch failed") },
			});
			expect((await provider.findRefund(CHARGE_ID, REQUEST, ctx)).status).toBe("inconclusive");
			// The unlisted embedded refund was examined, not skipped after the listed key match.
			expect(hits("/v2/refunds/re_unread")).toBeGreaterThan(0);
		});

		it("does not answer `found` from an embedded read while the refund list could not be read", async () => {
			const ours = keyed(REFUND_ID);
			const { provider } = clocked({
				entries: [summary(ours)],
				list: new TypeError("fetch failed"),
				details: byId(ours),
			});
			expect(await provider.findRefund(CHARGE_ID, REQUEST, ctx)).toMatchObject({
				status: "inconclusive",
				reason: expect.stringContaining("not every visible refund could be examined"),
			});
		});

		it("answers `inconclusive` when unlisted refunds exceed the read cap, even with a listed key match", async () => {
			const ours = keyed(REFUND_ID);
			const others = Array.from({ length: 26 }, (_, i) =>
				keyed(`re_other_${i}`, `other-${i}`, 0.1),
			);
			const { provider, hits } = clocked({
				entries: [ours, ...others].map(summary),
				list: page([ours]),
				details: byId(...others),
			});
			expect(await provider.findRefund(CHARGE_ID, REQUEST, ctx)).toMatchObject({
				status: "inconclusive",
				reason: expect.stringContaining("read cap"),
			});
			expect(hits(REFUND_GET)).toBe(25);
		});

		it("examines an embedded refund of another amount, which could still carry the key", async () => {
			const ours = keyed(REFUND_ID);
			const sameKeyOtherAmount = keyed("re_other_amount", REQUEST.idempotencyKey, 3);
			const { provider } = clocked({
				entries: [ours, sameKeyOtherAmount].map(summary),
				list: page([ours]),
				details: byId(sameKeyOtherAmount),
			});
			expect((await provider.findRefund(CHARGE_ID, REQUEST, ctx)).status).toBe("inconclusive");
		});

		it("still answers `found` once every candidate is examined and one carries the key (control)", async () => {
			const ours = keyed(REFUND_ID);
			const other = keyed("re_other", "someone-else");
			const { provider } = clocked({
				entries: [ours, other].map(summary),
				rows: [ours],
				details: byId(other),
			});
			expect(await provider.findRefund(CHARGE_ID, REQUEST, ctx)).toMatchObject({
				status: "found",
				operation: { id: REFUND_ID },
			});
		});
	});
});

describe("confirming reference candidates", () => {
	const request = {
		idempotencyKey: "review",
		merchantRefundId: "merchant",
		currency: "SAR" as const,
		amountMinor: 200,
	};
	const keyed = (): TapRefund => ({
		...refundFixture("refund-get-sar"),
		reference: { idempotent: "review", merchant: "merchant" },
	});
	const referenceOnly = (): TapRefund => ({ ...keyed(), reference: { merchant: "merchant" } });

	describe("a continuation that cannot advance is an incomplete search", () => {
		it.each<[string, TapReply[], object?]>([
			["another page has no cursor", [page([keyed()], true), page([], true)]],
			["the next page repeats the last row", [page([keyed()], true), page([keyed()])]],
			[
				"the refund list has no refunds array",
				[{ object: "list" }],
				{ reason: expect.stringContaining("listing refunds failed") },
			],
		])("leaves a Tap refund match inconclusive when %s", async (_case, list, expected = {}) => {
			const { provider } = routedTap({ list, detail: keyed() });
			expect(await provider.findRefund(CHARGE_ID, request, ctx)).toMatchObject({
				status: "inconclusive",
				...expected,
			});
		});
	});

	describe("a Tap refund is confirmed only on the evidence it was selected by", () => {
		it.each<[string, TapRefund[], TapRefund, object]>([
			[
				"leaves two reference matches ambiguous if confirmation loses the deciding request key",
				[keyed(), { ...referenceOnly(), id: "re_second" }],
				referenceOnly(),
				{ status: "inconclusive" },
			],
			[
				"does not confirm a keyed candidate whose authoritative copy shows only the reference",
				[keyed()],
				referenceOnly(),
				{
					status: "inconclusive",
					reason: expect.stringContaining("shows only the merchant reference"),
				},
			],
			[
				"confirms a reference candidate whose authoritative copy carries the request key",
				[referenceOnly()],
				keyed(),
				{ status: "found" },
			],
			[
				"never confirms a copy that recorded another key",
				[referenceOnly()],
				{ ...keyed(), reference: { merchant: "merchant", idempotent: "another" } },
				{ status: "inconclusive" },
			],
		])("%s", async (_title, listed, read, expected) => {
			const { provider } = routedTap({ list: { refunds: listed }, detail: read });
			expect(await provider.findRefund(CHARGE_ID, request, ctx)).toMatchObject(expected);
		});
	});
});

describe("a Tap refund is selected only by its request key", () => {
	it("treats a listed row with the request's key under another charge as a contradiction", async () => {
		const keyed = {
			...refundFixture("refund-get-sar"),
			charge_id: "chg_other",
			reference: { idempotent: "request-42" },
		};
		const { provider } = clocked({ entries: [], list: page([keyed]) });
		const lookup = await provider.findRefund(
			CHARGE_ID,
			{
				idempotencyKey: "request-42",
				merchantRefundId: "return-42",
				amountMinor: 200,
				currency: "SAR",
			},
			ctx,
		);
		expect(withoutOrder(lookup)).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("names another charge"),
		});
	});
});

describe("single-refund read budget", () => {
	const row = (id: string, key: string): TapRefund => ({
		...refundFixture("refund-get-sar"),
		id,
		amount: 0.1,
		reference: { idempotent: key },
	});
	const lookup = (key: string) => ({
		idempotencyKey: key,
		currency: "SAR" as const,
		amountMinor: 10,
	});

	it("Tap's lookup stays within its 25 single-refund read budget, including confirmation", async () => {
		const refunds = Array.from({ length: 25 }, (_, i) =>
			row(`re_${i}`, i === 0 ? "r13_lookup" : `other_${i}`),
		);
		const { provider, hits } = routedTap({ entries: refunds, details: byId(...refunds) });
		expect((await provider.findRefund(CHARGE_ID, lookup("r13_lookup"), ctx)).status).toBe("found");
		expect(hits(REFUND_GET)).toBeLessThanOrEqual(25);
	});

	it("Tap's lookup does not spend a 26th read confirming a listed match after 25 reads", async () => {
		const unlisted = Array.from({ length: 25 }, (_, i) => row(`re_u${i}`, `other_${i}`));
		const { provider, hits } = routedTap({
			entries: unlisted,
			rows: [row("re_listed_keyed", "r13_lookup_listed")],
			details: byId(...unlisted),
		});
		const found = await provider.findRefund(CHARGE_ID, lookup("r13_lookup_listed"), ctx);
		expect(found.status).toBe("inconclusive");
		expect(hits(REFUND_GET)).toBeLessThanOrEqual(25);
	});
});

describe("listed siblings during recovery", () => {
	const row = (id: string, amount = 2): TapRefund => ({
		...refundFixture("refund-get-sar"),
		id,
		amount,
		reference: { idempotent: id },
	});
	const request = { idempotencyKey: "re_engine", amountMinor: 200, currency: "SAR" as const };

	it.each([
		"found",
		"inconclusive",
	])("books an uncontested listed sibling in the %s recovery read", async (outcome) => {
		const other = row("re_dashboard", 4);
		const { provider } = routedTap({
			rows: outcome === "found" ? [row("re_engine"), other] : [other],
		});
		const lookup = await provider.findRefund(CHARGE_ID, request, ctx);
		const full = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(lookup.status).toBe(outcome);
		expect(lookup.order?.providerOrderId).toBe(CHARGE_ID);
		expect(lookup.order?.incomplete).toBeTruthy();
		expect(full.refundedAmountMinor).toBe(outcome === "found" ? 600 : 400);
		expect(lookup.order?.refundedAmountMinor).toBe(full.refundedAmountMinor);
	});

	it("retains an attributable detail read even when it disproves the requested amount", async () => {
		const { provider } = routedTap({ rows: [row("re_engine", 4)] });
		const lookup = await provider.findRefund(CHARGE_ID, request, ctx);
		expect(lookup.status).toBe("inconclusive");
		expect(lookup.order?.refundedAmountMinor).toBe(400);
	});

	it("propagates a marked observation during refund lookup", async () => {
		const refunds = [row("re_one", 6), row("re_two", 6)];
		const { provider } = routedTap({ entries: refunds, list: page(refunds) });
		await expect(provider.fetchOrder(CHARGE_ID, ctx)).rejects.toMatchObject({ discrepancy: true });
		await expect(provider.findRefund(CHARGE_ID, request, ctx)).rejects.toMatchObject({
			discrepancy: true,
			refundIds: expect.arrayContaining(["re_one", "re_two"]),
		});
	});
});

it("reports an unreadable list as a gap on a lookup that read an initiated charge", async () => {
	const { provider } = routedTap({
		charge: chargeFixture("charge-initiated-sar"),
		list: new Error("list unavailable"),
	});
	const result = await provider.findRefund(
		CHARGE_ID,
		{ idempotencyKey: "r16", currency: "SAR", amountMinor: 100 },
		ctx,
	);
	expect([result.status, result.order?.incompleteKind]).toEqual(["inconclusive", "gap"]);
});

it("returns the same forward state in the keyed lookup, its observed order and a lost create's recovery", async () => {
	const listed: TapRefund = {
		id: "re_audit_1",
		object: "refund",
		status: "REFUNDED",
		amount: 1,
		currency: "SAR",
		charge_id: CHARGE_ID,
		reference: { idempotent: "audit" },
	};
	const tap = () =>
		routedTap({
			entries: [],
			rows: [listed],
			detail: { ...listed, status: "PENDING" },
			routes: [lostCreate(timeoutError())],
		}).provider;
	const result = await tap().findRefund(
		CHARGE_ID,
		{ idempotencyKey: "audit", amountMinor: 100, currency: "SAR" },
		ctx,
	);
	expect(result.order?.refundedAmountMinor).toBe(100);
	expect(result).toMatchObject({
		status: "found",
		operation: { id: listed.id, state: "succeeded" },
	});
	const recovered = await tap().refund(
		CHARGE_ID,
		{ idempotencyKey: "audit", totalAmount: { amount: "1.00", currency: "SAR" } },
		ctx,
	);
	expect(recovered.state).toBe("succeeded");
	expect(recovered.operations?.[0]).toMatchObject({ id: listed.id, state: "succeeded" });
	expect(recovered.order?.refundedAmountMinor).toBe(100);
});

it("does not hand back a keyed lookup operation that contradicts its own disputed observation", async () => {
	const merchant = { id: "our-store" };
	const receipt = { ...refundFixture("refund-get-sar"), amount: 1, merchant };
	const failed = { ...receipt, status: "FAILED", reference: { idempotent: "first-request" } };
	const { provider } = routedTap(
		{
			charge: { ...chargeFixture("charge-captured-sar"), merchant },
			rows: [failed, { ...receipt, amount: 2, reference: { idempotent: "second-request" } }],
			detail: failed,
		},
		{ merchantId: merchant.id },
	);
	const lookup = await provider.findRefund(
		CHARGE_ID,
		{ idempotencyKey: "first-request", currency: "SAR", amountMinor: 100 },
		ctx,
	);
	const held = lookup.order?.operations?.find((op) => op.id === receipt.id);
	expect(held).toMatchObject({ disputed: true, state: "pending", amountMinor: 200 });
	expect(held?.requestKey).toBeUndefined();
	if (lookup.status === "found")
		expect(lookup.operation).toMatchObject({ disputed: true, amountMinor: 200 });
});

describe("opposed and duplicate keys", () => {
	const merchant = { id: "store" };
	const row = { ...refundFixture("refund-get-sar"), merchant, amount: 1 };
	const request = { idempotencyKey: "request", currency: "SAR" as const, amountMinor: 100 };
	const tap = (spec: TapRoutes) =>
		routedTap(
			{ charge: { ...chargeFixture("charge-captured-sar"), merchant }, ...spec },
			{ merchantId: merchant.id },
		).provider;

	it("keeps opposed keyed lookup and transport recovery inconclusive", async () => {
		const pending = { ...row, status: "FAILED", reference: { idempotent: "request" } };
		const provider = tap({ rows: [pending, { ...row, amount: 2 }], detail: pending });
		expect((await provider.findRefund(CHARGE_ID, request, ctx)).status).toBe("inconclusive");
		// A spy: TapClient wraps every failure, so only it can raise a plain error for the order to attach to.
		vi.spyOn(provider.client, "createRefund").mockRejectedValue(new Error("lost reply"));
		await expect(
			provider.refund(
				CHARGE_ID,
				{ idempotencyKey: "request", totalAmount: { amount: "1.00", currency: "SAR" } },
				ctx,
			),
		).rejects.toMatchObject({
			order: {
				operations: expect.arrayContaining([
					expect.objectContaining({ id: row.id, amountMinor: 200, disputed: true }),
				]),
			},
		});
	});

	it("keeps a lookup inconclusive when discovery confirms two refunds for the same key", async () => {
		const first = { ...row, reference: { idempotent: "request" } };
		const second = { ...row, id: "re_second", reference: {} };
		const keyed = { ...second, reference: first.reference };
		const provider = tap({
			list: [page([first, second], true), page([]), page([first, keyed], true), page([])],
			details: byId(first),
			detail: keyed,
		});
		const lookup = await provider.findRefund(CHARGE_ID, request, ctx);
		expect(lookup.order?.providerOrderId).toBe(CHARGE_ID);
		expect(lookup.status).toBe("inconclusive");
	});
});

it("keeps a keyed lookup inconclusive when both final copies expressly disagree on the key", async () => {
	const merchant = { id: "store" };
	const row = {
		...refundFixture("refund-get-sar"),
		amount: 1,
		merchant,
		reference: { idempotent: "listed-request" },
	};
	const { provider } = routedTap(
		{
			charge: { ...chargeFixture("charge-captured-sar"), merchant },
			entries: [{ ...summary(row), reference: { idempotent: "embedded-request" } }],
			rows: [row],
		},
		{ merchantId: merchant.id },
	);
	const result = await provider.findRefund(
		CHARGE_ID,
		{ idempotencyKey: "listed-request", amountMinor: 100, currency: "SAR" },
		ctx,
	);
	expect(result.status).toBe("inconclusive");
});

describe("siblings whose summary claims the key", () => {
	const merchant = { id: "store" };
	const row = {
		...refundFixture("refund-get-sar"),
		amount: 1,
		merchant,
		reference: { idempotent: "request-a" },
	};
	const second = { ...row, id: "re_second", reference: { idempotent: "request-b" } };
	const entry = summary(row);
	const request = { idempotencyKey: "request-a", currency: "SAR" as const, amountMinor: 100 };
	const tap = (entries: TapEmbeddedRefund[], spec: TapRoutes = {}) =>
		routedTap(
			{
				charge: { ...chargeFixture("charge-captured-sar"), merchant },
				entries,
				rows: [row, second],
				...spec,
			},
			{ merchantId: merchant.id },
		).provider;

	it("does not complete from a refund whose own wrong-currency summary states another key", async () => {
		const provider = tap([{ ...entry, currency: "KWD", reference: { idempotent: "different" } }], {
			rows: [row],
		});
		const result = await provider.findRefund(CHARGE_ID, request, ctx);
		expect(result.status).toBe("inconclusive");
		expect(result.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
	});

	it("keeps a lost create's recovery inconclusive while a second refund's summary claims its key", async () => {
		const entries = [entry, { ...entry, id: second.id, reference: row.reference }];
		expect((await tap(entries).findRefund(CHARGE_ID, request, ctx)).status).toBe("inconclusive");
		const failure = await tap(entries, { routes: [lostCreate(new Error("lost reply"))] })
			.refund(
				CHARGE_ID,
				{
					idempotencyKey: request.idempotencyKey,
					totalAmount: { amount: "1.00", currency: "SAR" },
				},
				ctx,
			)
			.catch((caught: unknown) => caught);
		expect(failure).toBeInstanceOf(Error);
		const operations =
			(failure as { order?: { operations?: Array<{ id: string; kind: string }> } }).order
				?.operations ?? [];
		// Each refund's money stays booked once under its own ID.
		expect(operations.filter((op) => op.kind === "refunded").map((op) => op.id)).toEqual(
			expect.arrayContaining([row.id, second.id]),
		);
		expect(new Set(operations.map((op) => op.id)).size).toBe(operations.length);
	});

	it("keeps a lookup inconclusive when a second refund's own read claims the key its list row does not", async () => {
		const provider = tap([entry, { ...entry, id: second.id, status: "PENDING" }], {
			details: { [second.id]: { ...second, reference: row.reference } },
		});
		expect((await provider.findRefund(CHARGE_ID, request, ctx)).status).toBe("inconclusive");
	});

	it("still finds a uniquely keyed refund beside a sibling whose summary states another key", async () => {
		const provider = tap([entry, { ...entry, id: second.id, reference: second.reference }]);
		expect((await provider.findRefund(CHARGE_ID, request, ctx)).status).toBe("found");
	});
});

describe("opposite finals and wrong-currency copies", () => {
	const merchant = { id: "store" };
	const charge = { ...chargeFixture("charge-captured-sar"), merchant };
	const row = {
		...refundFixture("refund-get-sar"),
		merchant,
		amount: 1,
		reference: { idempotent: "primary-request" },
	};
	const second = { ...row, id: "re_secondary", reference: { idempotent: "other-request" } };
	const entry = summary(row);
	const request = { idempotencyKey: "primary-request", currency: "SAR" as const, amountMinor: 100 };

	it("keeps opposite final states on the selected refund inconclusive when mapping the charge total fails", async () => {
		const { provider } = routedTap(
			{
				charge: { ...charge, amount: "10.001" },
				entries: [{ ...entry, status: "FAILED" }],
				rows: [row],
			},
			{ merchantId: merchant.id },
		);
		expect((await provider.findRefund(CHARGE_ID, request, ctx)).status).toBe("inconclusive");
	});

	it("stays inconclusive when a wrong-currency list copy repeats its key, even though the sibling detail states another", async () => {
		const { provider } = routedTap(
			{
				charge,
				entries: [entry, { ...entry, id: second.id, reference: second.reference }],
				rows: [row, { ...second, currency: "KWD", reference: row.reference }],
				details: byId(second),
			},
			{ merchantId: merchant.id },
		);
		expect((await provider.findRefund(CHARGE_ID, request, ctx)).status).toBe("inconclusive");
	});
});

describe("keyed claimants and lost creates", () => {
	const row = { ...refundFixture("refund-get-sar"), amount: 1 };
	const request = { currency: "SAR" as const, amountMinor: 100, idempotencyKey: FIXTURE_KEY };
	const second = { ...row, id: "re_second" };
	const other = { ...second, reference: { idempotent: "other-command" } };
	const lost = lostCreate(new Error("lost response"));
	const refund: PaymentRefundArgs = {
		idempotencyKey: FIXTURE_KEY,
		totalAmount: { amount: "1.00", currency: "SAR" },
	};

	it("counts the same native ID on charge, list and detail as one keyed claimant", async () => {
		const { provider, ids } = routedTap({ entries: [row], rows: [row] });
		const plain = await provider.fetchOrder(CHARGE_ID, ctx);
		expect(ids(REFUND_GET)).toEqual([]);
		expect(plain.incompleteKind).toBeUndefined();
		const result = await provider.findRefund(CHARGE_ID, request, ctx);
		expect(result.status).toBe("found");
		expect(result.order?.operations?.filter((op) => op.kind === "refunded")).toEqual([
			expect.objectContaining({ id: row.id, amountMinor: 100, requestKey: FIXTURE_KEY }),
		]);
		expect(ids(REFUND_GET)).toEqual([row.id]);
	});

	it("reads the wrong-currency sibling once and spends no confirmation on an unresolved key", async () => {
		const { provider, ids } = routedTap({
			entries: [row, other],
			rows: [row, { ...second, currency: "KWD" }],
			details: byId(other),
		});
		expect((await provider.findRefund(CHARGE_ID, request, ctx)).status).toBe("inconclusive");
		expect(ids(REFUND_GET)).toEqual([second.id]);
	});

	it("removes the contested key on fetch, lookup and a failed create's attachment", async () => {
		const { provider } = routedTap({
			entries: [row, second],
			rows: [row, second],
			detail: row,
			routes: [lost],
		});
		const ordinary = await provider.fetchOrder(CHARGE_ID, ctx);
		const result = await provider.findRefund(CHARGE_ID, request, ctx);
		expect(result.status).toBe("inconclusive");
		const error = await provider.refund(CHARGE_ID, refund, ctx).catch((e) => e);
		for (const order of [ordinary, result.order, error.order]) {
			expect(order).toMatchObject({ incompleteKind: "gap", refundedAmountMinor: 200 });
			const refunds = order.operations.filter((op: { kind: string }) => op.kind === "refunded");
			expect(refunds.map((op: { id: string }) => op.id).sort()).toEqual([row.id, second.id].sort());
			for (const op of refunds) expect(op.requestKey).toBeUndefined();
		}
	});

	it("checks the selected detail's currency against the charge as well as the lookup", async () => {
		const { provider } = routedTap({
			entries: [row],
			rows: [row],
			detail: { ...row, currency: "KWD", amount: 0.1 },
		});
		const result = await provider.findRefund(CHARGE_ID, { ...request, currency: "KWD" }, ctx);
		expect(result.status).toBe("inconclusive");
	});

	it("requires a mappable order after a lost Tap create even when one refund matches", async () => {
		const { provider } = routedTap({
			charge: { ...chargeFixture("charge-captured-sar"), amount: "10.001" },
			entries: [{ ...row, status: "FAILED" }],
			rows: [row],
			detail: row,
			routes: [lost],
		});
		await expect(provider.refund(CHARGE_ID, refund, ctx)).rejects.toThrow();
	});

	it("describes the typed recovery conflict separately from a successful join", async () => {
		const invoice = invoiceFixture("invoice-paid");
		const payment = invoice.payments?.[0];
		if (!payment) throw new Error("missing fixture payment");
		const invoicePath = `/v1/invoices/${invoice.id}`;
		const paymentPath = `/v1/payments/${payment.id}`;
		const captured = { ...payment, status: "captured", captured: 500, refunded: 0 };
		for (const conflict of [true, false]) {
			const fresh = conflict ? { ...captured, status: "voided" } : captured;
			const http = moyasarFakeFetch([
				{
					method: "GET",
					path: invoicePath,
					body: { ...invoice, status: "initiated", payments: [captured] },
				},
				{ method: "POST", path: `${paymentPath}/refund`, error: timeoutError() },
				{
					method: "GET",
					path: paymentPath,
					body: { ...captured, status: "refunded", refunded: 100 },
				},
				{
					method: "GET",
					path: invoicePath,
					body: { ...invoice, status: "initiated", payments: [fresh] },
				},
			]);
			const provider = moyasar({
				secretKey: TEST_SECRET_KEY,
				webhookSecret: FIXTURE_WEBHOOK_SECRET,
				fetch: http.fetch,
			});
			const warn = vi.fn();
			const attempt = provider.refund(
				invoice.id,
				{ idempotencyKey: "round25", totalAmount: { amount: "1.00", currency: "SAR" } },
				{ ...ctx, logger: { ...ctx.logger, warn } },
			);
			if (conflict) await expect(attempt).rejects.toMatchObject({ discrepancy: true });
			else await expect(attempt).resolves.toMatchObject({ state: "succeeded" });
			expect(
				warn.mock.calls
					.flat()
					.filter((message) => String(message).includes("disagrees with its own read")),
			).toEqual([
				expect.stringContaining(
					conflict ? "typed conflict carries both" : "the two reads are joined",
				),
			]);
		}
	});

	it("reads a non-credible charge entry that states the key, and stays inconclusive while it fails", async () => {
		const { provider, ids } = routedTap({
			entries: [row, { ...second, currency: "KWD" }],
			rows: [row, { ...second, reference: undefined }],
			details: { [second.id]: new Error("detail temporarily unavailable") },
			detail: row,
		});
		const result = await provider.findRefund(CHARGE_ID, request, ctx);
		expect(result.status).toBe("inconclusive");
		expect(ids(REFUND_GET)).toContain(second.id);
		const refunds = result.order?.operations?.filter((op) => op.kind === "refunded") ?? [];
		for (const op of refunds) expect(op.requestKey).toBeUndefined();
	});
});

describe("unlisted suspects and currency changes", () => {
	const row = { ...refundFixture("refund-get-sar"), amount: 1 };
	const request = { idempotencyKey: FIXTURE_KEY, amountMinor: 100, currency: "SAR" as const };
	const sibling = { ...row, id: "re_sibling" };

	it("spends at most one detail attempt on the same unlisted suspect during a lookup", async () => {
		const { provider, ids } = routedTap({
			entries: [row, { ...sibling, currency: "KWD" }],
			rows: [row],
			detail: new Error("temporarily unavailable"),
		});
		const result = await provider.findRefund(CHARGE_ID, request, ctx);
		expect(result.status).toBe("inconclusive");
		expect(result.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
		// One read: the HTTP helper tries a failing GET three times.
		expect(ids(REFUND_GET)).toEqual([sibling.id, sibling.id, sibling.id]);
	});

	it("withholds the key when the sibling first states it on its own wrong-currency detail", async () => {
		const { provider, ids } = routedTap({
			entries: [row],
			rows: [row, { ...sibling, reference: { idempotent: "separate" } }],
			details: { [sibling.id]: { ...sibling, currency: "KWD" } },
		});
		const result = await provider.findRefund(CHARGE_ID, request, ctx);
		expect(ids(REFUND_GET)).toContain(sibling.id);
		expect(result.order?.refundedAmountMinor).toBe(100);
		expect.soft(result.status).toBe("inconclusive");
		expect(result.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
	});

	it("declines a refund match after the charge changes currency on reread", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const { provider, hits } = routedTap({
			charge: [
				{ ...charge, status: "INITIATED" },
				{ ...charge, currency: "KWD" },
			],
			entries: [],
			rows: [row],
		});
		const result = await provider.findRefund(CHARGE_ID, request, ctx);
		expect(hits(CHARGE_GET)).toBe(2);
		if (result.status === "found")
			expect.soft(result.order?.totalAmount.currency).toBe(result.operation.currency);
		expect(result.status).toBe("inconclusive");
	});
});

it("keeps a lookup open when discovery cannot read a list-only sibling", async () => {
	const row = { ...refundFixture("refund-get-sar"), amount: 1 };
	const other = { ...row, id: "re_second", reference: {} };
	const { provider, ids } = routedTap({
		entries: [row],
		rows: [row, other],
		details: { [other.id]: new Error("detail unavailable") },
	});
	const answer = await provider.findRefund(
		CHARGE_ID,
		{ idempotencyKey: FIXTURE_KEY, amountMinor: 100, currency: "SAR" },
		ctx,
	);
	expect(ids(REFUND_GET)).toContain(other.id);
	expect(answer.order?.incompleteKind).toBe("gap");
	expect(answer.status).toBe("inconclusive");
	expect(answer.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
});

it("observes ordinary refund keys, confirms the lookup owner, and reads each only when needed", async () => {
	const owner = { ...refundFixture("refund-get-sar"), amount: 1 };
	const sibling = { ...owner, id: "re_review_sibling", reference: { idempotent: "another" } };
	const { provider, hits, ids } = routedTap({
		entries: [owner, sibling],
		rows: [owner, sibling],
	});
	const order = await provider.fetchOrder(CHARGE_ID, ctx);
	expect(
		order.operations?.filter((op) => op.kind === "refunded").map((op) => op.requestKeyAttribution),
	).toEqual(["observed", "observed"]);
	expect([hits(CHARGE_GET), hits(REFUND_LIST), hits(REFUND_GET)]).toEqual([1, 1, 0]);
	const result = await provider.findRefund(
		CHARGE_ID,
		{ idempotencyKey: FIXTURE_KEY, currency: "SAR", amountMinor: 100 },
		ctx,
	);
	expect(result).toMatchObject({
		status: "found",
		operation: { requestKey: FIXTURE_KEY, requestKeyAttribution: "confirmed" },
	});
	expect(result.order?.operations?.find((op) => op.id === sibling.id)?.requestKeyAttribution).toBe(
		"observed",
	);
	expect([hits(CHARGE_GET), hits(REFUND_LIST)]).toEqual([2, 2]);
	expect(ids(REFUND_GET)).toEqual([owner.id]);
});

describe("sibling keys observed while the owner is disputed", () => {
	const charge = chargeFixture("charge-captured-sar");
	const owner = {
		...refundFixture("refund-get-sar"),
		amount: 1,
		reference: { idempotent: "review30-owner" },
	};
	const sibling = {
		...owner,
		id: "re_review30_sibling",
		reference: { idempotent: "review30-sibling" },
	};
	const request = { idempotencyKey: "review30-owner", currency: "SAR" as const, amountMinor: 100 };

	it("control: a listed sibling with no own read keeps a key observed while disputed across charge reads", async () => {
		// Sibling listed FAILED and the reread shows FAILED; the first read showed it REFUNDED.
		const failedSibling = { ...sibling, status: "FAILED" };
		const { provider, ids } = routedTap({
			charge: [
				{ ...charge, status: "INITIATED", refunds: { refund: [owner, sibling] } },
				{ ...charge, refunds: { refund: [owner, failedSibling] } },
			],
			rows: [owner, failedSibling],
		});
		const answer = await provider.findRefund(CHARGE_ID, request, ctx);
		const booked = answer.order?.operations?.find((op) => op.id === sibling.id);
		expect(ids(REFUND_GET)).not.toContain(sibling.id);
		expect({
			state: booked?.state,
			disputed: booked?.disputed,
			attribution: booked?.requestKeyAttribution ?? "none",
		}).toEqual({ state: "pending", disputed: true, attribution: "observed" });
		// The owner itself is consistent everywhere, so the lookup still finds it.
		expect(answer.status).toBe("found");
	});

	it.each<[string, TapReply]>([
		["failed", new Error("owner read failed")],
		["foreign", { ...owner, charge_id: "chg_TS03A4120261937Bm420219999" }],
		["other currency", { ...owner, currency: "KWD" }],
	])("control: an owner GET that is %s leaves the sibling's key observed", async (_label, ownRead) => {
		const { provider, ids } = routedTap({
			entries: [owner, { ...sibling, status: "PENDING" }],
			rows: [owner, sibling],
			details: { [owner.id]: ownRead },
		});
		const answer = await provider.findRefund(CHARGE_ID, request, ctx);
		expect(answer.status).toBe("inconclusive");
		expect(new Set(ids(REFUND_GET))).toEqual(new Set([owner.id, sibling.id]));
		const booked = answer.order?.operations?.find((op) => op.id === sibling.id);
		expect(booked?.amountMinor).toBe(100);
		expect(booked?.requestKeyAttribution).toBe("observed");
	});
});
