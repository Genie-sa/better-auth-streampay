import { describe, expect, it, vi } from "vitest";
import type { PaymentRefundArgs } from "../../../../src/payments/core/types";
import type { TapEmbeddedRefund, TapRefund } from "../../../../src/payments/providers/tap/types";
import { sar } from "../../_harness";
import { tapOrder } from "../../_tap-api";
import { silentContext } from "../moyasar/helpers";
import {
	CHARGE_GET,
	chargeFixture,
	type FakeRoute,
	fixture,
	fixtureClock,
	REFUND_GET,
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

	it("never settles for a single fitting reference-only refund", async () => {
		const larger = refundWith("re_dashboard_larger", { merchant: "return-42" }, { amount: 3 });
		const { provider, ids } = search([dashboard.id], [larger, dashboard], [dashboard, larger]);
		expect(withoutOrder(await provider.findRefund(CHARGE_ID, request, ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("no refund carries this request's key"),
		});
		expect(ids(REFUND_GET)).toEqual([dashboard.id, larger.id]);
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
				"does not confirm a keyed candidate whose authoritative copy shows only the reference",
				[keyed()],
				referenceOnly(),
				{
					status: "inconclusive",
					reason: expect.stringContaining("shows only the merchant reference"),
				},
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
});

describe("unlisted suspects and currency changes", () => {
	const row = { ...refundFixture("refund-get-sar"), amount: 1 };
	const request = { idempotencyKey: FIXTURE_KEY, amountMinor: 100, currency: "SAR" as const };
	const sibling = { ...row, id: "re_sibling" };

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
