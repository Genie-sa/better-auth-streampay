import { describe, expect, it, vi } from "vitest";
import {
	isDefinitiveRejection,
	type PaymentProviderError,
} from "../../../../src/payments/core/errors";
import type { PaymentRefundArgs } from "../../../../src/payments/core/types";
import { moyasar } from "../../../../src/payments/providers/moyasar";
import type { TapOptions } from "../../../../src/payments/providers/tap/provider";
import type {
	TapCharge,
	TapEmbeddedRefund,
	TapRefund,
} from "../../../../src/payments/providers/tap/types";
import { sar } from "../../_harness";
import { tapApi, tapOrder } from "../../_tap-api";
import {
	FIXTURE_WEBHOOK_SECRET,
	invoiceFixture,
	fakeFetch as moyasarFakeFetch,
	silentContext,
	TEST_SECRET_KEY,
	timeoutError,
} from "../moyasar/helpers";
import {
	BASE_URL,
	chargeFixture,
	type FakeRoute,
	fakeFetch,
	fixture,
	fixtureClock,
	logs,
	refundFixture,
	tapAdapter,
	tapError,
	tapReads,
} from "./helpers";

function withoutOrder<T extends { order?: unknown }>(lookup: T): Omit<T, "order"> {
	const { order: _order, ...outcome } = lookup;
	return outcome;
}

const CHARGE_ID = "chg_TS03A4120261937Bm420212603";

const ctx = silentContext();

const charge = { ...chargeFixture("charge-captured-sar"), refunds: { refund: [] } };

/** tapAdapter on BASE_URL with the fixture clock, plus captured logs. */
function provider(routes: FakeRoute[], options: Partial<TapOptions> = {}) {
	const { provider: tap, http } = tapAdapter(
		routes,
		{ baseUrl: BASE_URL, ...options },
		{ now: fixtureClock },
	);
	return { ...http, log: logs(), tap };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

function refundArgs(overrides: Partial<PaymentRefundArgs> = {}): PaymentRefundArgs {
	return {
		totalAmount: { amount: "2.00", currency: "SAR" },
		merchantRefundId: "gccpay-fx-1-rf-a",
		idempotencyKey: "gccpay-fx-1-rf-a-idem",
		notificationUrl: "https://merchant.example/api/auth/gcc-payments/webhooks/tap",
		...overrides,
	};
}

function refundList(refunds: unknown[]): Record<string, unknown> {
	return { object: "list", live_mode: false, has_more: false, refunds };
}

describe("refund recovery", () => {
	it("ignores a refund read that answers for a different refund ID", async () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.refunds = {
			refund: [{ id: "re_listed", amount: 2, currency: "SAR", status: "REFUNDED" }],
		};
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: tapError("1202", "Duplicate Request. Please try again later."),
			},
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: refundList([]) },
			// Answers with re_TS05A…, which carries our key but is not the refund that was asked for.
			{ method: "GET", path: "/v2/refunds/re_listed", body: refundFixture("refund-get-sar") },
		]);
		const error = (await rejection(
			t.refund(CHARGE_ID, refundArgs(), log.ctx),
		)) as PaymentProviderError;
		expect(error.providerCode).toBe("1202");
		expect(isDefinitiveRejection(error)).toBe(false);
		expect(error.message).toContain("not known");
		expect(calls.map((call) => call.path)).toContain("/v2/refunds/re_listed");
	});
});

describe("findRefund", () => {
	const REFUND_ID = "re_TS05A1620261941Fi990212576";
	const request = {
		idempotencyKey: "gccpay-fx-1-rf-a-idem",
		amountMinor: 200,
		currency: "SAR" as const,
	};
	const capturedWith = (refunds: Array<{ id: string; amount: number }>) => ({
		...chargeFixture("charge-captured-sar"),
		refunds: {
			refund: refunds.map((refund) => ({ ...refund, currency: "SAR", status: "REFUNDED" })),
		},
	});

	it("finds the refund by its idempotency key, with its merchant reference", async () => {
		const { tap: t, log } = provider([
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: capturedWith([]) },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: refundList([refundFixture("refund-get-sar")]),
			},
			{ method: "GET", path: `/v2/refunds/${REFUND_ID}`, body: refundFixture("refund-get-sar") },
		]);
		expect(withoutOrder(await t.findRefund(CHARGE_ID, request, log.ctx))).toEqual({
			status: "found",
			operation: {
				id: REFUND_ID,
				kind: "refunded",
				amountMinor: 200,
				currency: "SAR",
				state: "succeeded",
				reference: "gccpay-fx-1-rf-a",
				requestKey: "gccpay-fx-1-rf-a-idem",
				requestKeyAttribution: "confirmed",
				createdAt: new Date(1796240476670).toISOString(),
			},
		});
	});

	it("returns the charge the search read, with the refunds it read individually, always incomplete", async () => {
		const { tap: t, log } = provider([
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: capturedWith([]) },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: refundList([refundFixture("refund-get-sar")]),
			},
			{ method: "GET", path: `/v2/refunds/${REFUND_ID}`, body: refundFixture("refund-get-sar") },
		]);
		const lookup = await t.findRefund(CHARGE_ID, request, log.ctx);
		expect(lookup.order).toMatchObject({
			providerOrderId: CHARGE_ID,
			refundedAmountMinor: 200,
			operations: expect.arrayContaining([
				expect.objectContaining({ id: REFUND_ID, amountMinor: 200, state: "succeeded" }),
			]),
			incomplete: expect.stringContaining("refund search"),
		});
		// An inconclusive search returns what it read too; a failed charge read returns nothing.
		const other = await provider([
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: capturedWith([]) },
			{ method: "POST", path: "/v2/refunds/list", body: refundList([]) },
		]).tap.findRefund(CHARGE_ID, request, log.ctx);
		expect(other).toMatchObject({
			status: "inconclusive",
			order: { providerOrderId: CHARGE_ID, refundedAmountMinor: 0 },
		});
		const unread = await provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				status: 404,
				body: fixture("error-9997-not-found"),
			},
		]).tap.findRefund(CHARGE_ID, request, log.ctx);
		expect([unread.status, unread.order]).toEqual(["inconclusive", undefined]);
	});

	it("disqualifies a refund that recorded another key, even with our merchant reference", async () => {
		// Refund r1, then " r1 ": Tap trims both, so the merchant references collide.
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: capturedWith([{ id: REFUND_ID, amount: 2 }]),
			},
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: refundList([refundFixture("refund-get-sar")]),
			},
			{ method: "GET", path: `/v2/refunds/${REFUND_ID}`, body: refundFixture("refund-get-sar") },
		]);
		const lookup = await t.findRefund(
			CHARGE_ID,
			{ ...request, idempotencyKey: "second-request", merchantRefundId: " gccpay-fx-1-rf-a " },
			log.ctx,
		);
		expect(lookup.status).toBe("inconclusive");
	});

	it("never matches a keyless refund by its merchant reference", async () => {
		const keyless = {
			...refundFixture("refund-get-sar"),
			reference: { merchant: "gccpay-fx-1-rf-a" },
		};
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: capturedWith([]) },
			{ method: "POST", path: "/v2/refunds/list", body: refundList([keyless]) },
			{ method: "GET", path: `/v2/refunds/${REFUND_ID}`, body: keyless },
		]);
		const lookup = await t.findRefund(
			CHARGE_ID,
			{ ...request, idempotencyKey: "other", merchantRefundId: " gccpay-fx-1-rf-a " },
			log.ctx,
		);
		expect(withoutOrder(lookup)).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("no refund carries this request's key"),
		});
		// The reference only nominates a read; the read shows no key, so nothing is matched.
		expect(calls.some((call) => call.path === `/v2/refunds/${REFUND_ID}`)).toBe(true);
	});

	it("is inconclusive, never absent, after a complete search finds nothing (the lists lag)", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: capturedWith([{ id: REFUND_ID, amount: 2 }]),
			},
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: refundList([refundFixture("refund-get-sar")]),
			},
			{ method: "GET", path: `/v2/refunds/${REFUND_ID}`, body: refundFixture("refund-get-sar") },
		]);
		expect(
			withoutOrder(
				await t.findRefund(
					CHARGE_ID,
					{ ...request, idempotencyKey: "unrelated", merchantRefundId: "mine" },
					log.ctx,
				),
			),
		).toEqual({ status: "inconclusive", reason: expect.stringContaining("can lag") });
		// The listed object carries its references: it is never matched on amount, nor re-read.
		expect(calls.filter((call) => call.path === `/v2/refunds/${REFUND_ID}`)).toHaveLength(0);
	});

	it.each([
		["the charge has no refunds (Tap's 1251)", 400, "error-1251-refunds-not-found"],
		["the refund list is empty", 200, undefined],
	] as const)("is inconclusive, never absent, when %s", async (_case, status, errorFixture) => {
		const { tap: t, log } = provider([
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: capturedWith([]) },
			{
				method: "POST",
				path: "/v2/refunds/list",
				status,
				body: errorFixture ? fixture(errorFixture) : refundList([]),
			},
		]);
		const lookup = await t.findRefund(CHARGE_ID, request, log.ctx);
		expect(withoutOrder(lookup)).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("can lag"),
		});
		expect(lookup).not.toMatchObject({ reason: expect.stringContaining("listing refunds failed") });
	});

	it("is inconclusive when our key carries another amount", async () => {
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: capturedWith([{ id: REFUND_ID, amount: 2 }]),
			},
			{ method: "POST", path: "/v2/refunds/list", body: refundList([]) },
			{
				method: "GET",
				path: `/v2/refunds/${REFUND_ID}`,
				body: { ...refundFixture("refund-get-sar"), amount: 2.5 },
			},
		]);
		expect((await t.findRefund(CHARGE_ID, request, log.ctx)).status).toBe("inconclusive");
	});

	it.each([
		[
			"the charge read fails",
			[{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, error: new TypeError("socket hang up") }],
		],
		[
			"the refund list fails",
			[
				{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: capturedWith([]) },
				{
					method: "POST",
					path: "/v2/refunds/list",
					status: 400,
					body: tapError("1225", "API Request limit exceeded"),
				},
			],
		],
		[
			"the refund list has more pages than it reads",
			[
				{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: capturedWith([]) },
				{
					method: "POST",
					path: "/v2/refunds/list",
					body: {
						...refundList([]),
						has_more: true,
						refunds: [{ ...refundFixture("refund-get-sar"), id: "re_x", amount: 9 }],
					},
				},
			],
		],
		[
			"a candidate read fails",
			[
				{
					method: "GET",
					path: `/v2/charges/${CHARGE_ID}`,
					body: capturedWith([{ id: REFUND_ID, amount: 2 }]),
				},
				{ method: "POST", path: "/v2/refunds/list", body: refundList([]) },
				{
					method: "GET",
					path: `/v2/refunds/${REFUND_ID}`,
					status: 500,
					body: tapError("2101", "down"),
				},
			],
		],
		[
			"a candidate read answers for another refund",
			[
				{
					method: "GET",
					path: `/v2/charges/${CHARGE_ID}`,
					body: capturedWith([{ id: "re_listed", amount: 2 }]),
				},
				{ method: "POST", path: "/v2/refunds/list", body: refundList([]) },
				{ method: "GET", path: "/v2/refunds/re_listed", body: refundFixture("refund-get-sar") },
			],
		],
	] as const)("is inconclusive when %s", async (_case, routes) => {
		const { tap: t, log } = provider([...routes]);
		const lookup = await t.findRefund(CHARGE_ID, { ...request, idempotencyKey: "absent" }, log.ctx);
		expect(lookup.status).toBe("inconclusive");
	});

	it("is inconclusive when more same-amount refunds exist than it may read", async () => {
		const many = Array.from({ length: 26 }, (_, index) => ({ id: `re_${index}`, amount: 0.1 }));
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: capturedWith(many) },
			{ method: "POST", path: "/v2/refunds/list", body: refundList([]) },
			{
				method: "GET",
				path: /^\/v2\/refunds\/re_\d+$/,
				body: { ...refundFixture("refund-get-sar"), reference: { idempotent: "other" } },
			},
		]);
		const lookup = await t.findRefund(CHARGE_ID, { ...request, idempotencyKey: "absent" }, log.ctx);
		expect(lookup).toMatchObject({
			status: "inconclusive",
			reason: expect.stringContaining("read cap"),
		});
		expect(
			calls.filter((call) => call.method === "GET" && call.path.startsWith("/v2/refunds/")),
		).toHaveLength(25);
	});

	it("is inconclusive when the request's currency is not the charge's", async () => {
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: capturedWith([{ id: REFUND_ID, amount: 2 }]),
			},
			{ method: "POST", path: "/v2/refunds/list", body: refundList([]) },
		]);
		expect((await t.findRefund(CHARGE_ID, { ...request, currency: "AED" }, log.ctx)).status).toBe(
			"inconclusive",
		);
	});
});

describe("findRefund: an exact key beats a merchant reference", () => {
	const KEY = "gccpay-fx-1-rf-a-idem";
	const request = {
		idempotencyKey: KEY,
		merchantRefundId: "return-42",
		amountMinor: 200,
		currency: "SAR" as const,
	};
	const refundWith = (id: string, reference: Record<string, string>, extra = {}) => ({
		...refundFixture("refund-get-sar"),
		id,
		reference,
		...extra,
	});
	// An older SAR 2.00 refund with this command's key, and a newer SAR 2.00 dashboard refund given
	// the same merchant reference and no key.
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
	const capturedWith = (ids: string[]) => ({
		...chargeFixture("charge-captured-sar"),
		refunds: {
			refund: ids.map((id) => ({ id, amount: 2, currency: "SAR", status: "REFUNDED" })),
		},
	});
	const read = (refund: { id: string }) => ({
		method: "GET",
		path: `/v2/refunds/${refund.id}`,
		body: refund,
	});

	it("returns the older exact-key refund over a newer listed reference-only one", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: capturedWith([exact.id, dashboard.id]),
			},
			{ method: "POST", path: "/v2/refunds/list", body: refundList([dashboard, exact]) },
			read(exact),
		]);
		const lookup = await t.findRefund(CHARGE_ID, request, log.ctx);
		expect(lookup).toMatchObject({
			status: "found",
			operation: { id: exact.id, requestKey: KEY, amountMinor: 200 },
		});
		expect(calls.some((call) => call.path === `/v2/refunds/${dashboard.id}`)).toBe(false);
	});

	it("recovers the exact-key refund, not the dashboard one, when the create answer is lost", async () => {
		const { tap: t, log } = provider([
			{ method: "POST", path: "/v2/refunds", error: new TypeError("lost response") },
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: capturedWith([exact.id, dashboard.id]),
			},
			{ method: "POST", path: "/v2/refunds/list", body: refundList([dashboard, exact]) },
			read(exact),
		]);
		const result = await t.refund(
			CHARGE_ID,
			refundArgs({ merchantRefundId: "return-42", idempotencyKey: KEY }),
			log.ctx,
		);
		expect(result.refundId).toBe(exact.id);
		expect(result.state).toBe("succeeded");
	});

	it("reads an unlisted embedded refund before settling for a listed reference-only match", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: capturedWith([exact.id, dashboard.id]),
			},
			// The list lags: it shows only the dashboard refund.
			{ method: "POST", path: "/v2/refunds/list", body: refundList([dashboard]) },
			read(exact),
		]);
		const lookup = await t.findRefund(CHARGE_ID, request, log.ctx);
		expect(lookup).toMatchObject({ status: "found", operation: { id: exact.id } });
		expect(calls.filter((call) => call.path === `/v2/refunds/${exact.id}`)).toHaveLength(1);
	});

	it("is inconclusive with two reference-only refunds of the requested amount", async () => {
		const other = refundWith("re_dashboard_other", { merchant: "return-42" });
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: capturedWith([dashboard.id, other.id]),
			},
			{ method: "POST", path: "/v2/refunds/list", body: refundList([dashboard, other]) },
		]);
		expect(withoutOrder(await t.findRefund(CHARGE_ID, request, log.ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("no refund carries this request's key"),
		});
	});

	it("never settles for a single fitting reference-only refund", async () => {
		const larger = refundWith("re_dashboard_larger", { merchant: "return-42" }, { amount: 3 });
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: capturedWith([dashboard.id]),
			},
			{ method: "POST", path: "/v2/refunds/list", body: refundList([larger, dashboard]) },
			read(dashboard),
			read(larger),
		]);
		expect(withoutOrder(await t.findRefund(CHARGE_ID, request, log.ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("no refund carries this request's key"),
		});
		expect(calls.filter((call) => call.path.startsWith("/v2/refunds/re_"))).toEqual([
			expect.objectContaining({ path: `/v2/refunds/${dashboard.id}` }),
			expect.objectContaining({ path: `/v2/refunds/${larger.id}` }),
		]);
	});

	it("does not settle for a reference-only refund while part of the search failed", async () => {
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: capturedWith(["re_unreadable", dashboard.id]),
			},
			{ method: "POST", path: "/v2/refunds/list", body: refundList([dashboard]) },
			{
				method: "GET",
				path: "/v2/refunds/re_unreadable",
				status: 500,
				body: tapError("2101", "down"),
			},
		]);
		expect(withoutOrder(await t.findRefund(CHARGE_ID, request, log.ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("reading re_unreadable failed"),
		});
	});

	it("is inconclusive when two refunds carry the request's key", async () => {
		const twin = refundWith("re_exact_twin", { merchant: "return-42", idempotent: KEY });
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: capturedWith([exact.id, twin.id]),
			},
			{ method: "POST", path: "/v2/refunds/list", body: refundList([twin, exact]) },
		]);
		expect(withoutOrder(await t.findRefund(CHARGE_ID, request, log.ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("carry this request's key"),
		});
	});
});

describe("exact-key matches and incomplete searches", () => {
	const OUR_REFUND_ID = "re_TS05A1620261941Fi990212576";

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
		/** The captured SAR charge listing `refunds` as embedded entries. */
		function chargeWith(refunds: TapRefund[]): TapCharge {
			const charge = chargeFixture("charge-captured-sar");
			charge.refunds = {
				refund: refunds.map(({ id, amount, currency, status }) => ({
					id,
					amount,
					currency,
					status,
				})),
			};
			return charge;
		}
		const keyed = (id: string, key = REQUEST.idempotencyKey, amount = 2): TapRefund => ({
			...refundFixture("refund-get-sar"),
			id,
			amount,
			reference: { idempotent: key },
		});

		it("keeps two exact-key refunds ambiguous when one is only embedded", async () => {
			const { provider } = tapApi();
			const charge = chargeFixture("charge-captured-sar");
			const request = { amountMinor: 200, currency: "SAR" as const, idempotencyKey: "fixture-key" };
			const listed = {
				...refundFixture("refund-get-sar"),
				reference: { idempotent: request.idempotencyKey },
			};
			const other = { ...listed, id: "re_other" };
			const refunds = [listed, other];
			charge.refunds = {
				refund: refunds.map(({ id, amount, currency, status }) => ({
					id,
					amount,
					currency,
					status,
				})),
			};
			vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
			vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
				refunds: [listed],
				has_more: false,
			});
			vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
				id === other.id ? other : listed,
			);
			expect((await provider.findRefund(charge.id, request, ctx)).status).toBe("inconclusive");
		});

		it("keeps them ambiguous when both are only embedded (the list lags entirely)", async () => {
			const first = keyed(OUR_REFUND_ID);
			const second = keyed("re_second");
			const { tap } = provider([
				{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: chargeWith([first, second]) },
				{
					method: "POST",
					path: "/v2/refunds/list",
					status: 400,
					body: fixture("error-1251-refunds-not-found"),
				},
				{ method: "GET", path: `/v2/refunds/${OUR_REFUND_ID}`, body: first },
				{ method: "GET", path: "/v2/refunds/re_second", body: second },
			]);
			const lookup = await tap.findRefund(CHARGE_ID, REQUEST, ctx);
			expect(lookup).toMatchObject({ status: "inconclusive" });
			expect(lookup.status === "inconclusive" && lookup.reason).toContain("2 refunds");
		});

		it("does not answer `found` from the list while an embedded refund could not be read", async () => {
			const ours = keyed(OUR_REFUND_ID);
			const unread = keyed("re_unread", "someone-else");
			const { tap, calls } = provider([
				{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: chargeWith([ours, unread]) },
				{ method: "POST", path: "/v2/refunds/list", body: { refunds: [ours], has_more: false } },
				{ method: "GET", path: "/v2/refunds/re_unread", error: new TypeError("fetch failed") },
				{ method: "GET", path: `/v2/refunds/${OUR_REFUND_ID}`, body: ours },
			]);
			const lookup = await tap.findRefund(CHARGE_ID, REQUEST, ctx);
			expect(lookup.status).toBe("inconclusive");
			// The unlisted embedded refund was examined, not skipped after the listed key match.
			expect(calls.some((call) => call.path === "/v2/refunds/re_unread")).toBe(true);
		});

		it("does not answer `found` from an embedded read while the refund list could not be read", async () => {
			const ours = keyed(OUR_REFUND_ID);
			const { tap } = provider([
				{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: chargeWith([ours]) },
				{ method: "POST", path: "/v2/refunds/list", error: new TypeError("fetch failed") },
				{ method: "GET", path: `/v2/refunds/${OUR_REFUND_ID}`, body: ours },
			]);
			const lookup = await tap.findRefund(CHARGE_ID, REQUEST, ctx);
			expect(lookup).toMatchObject({ status: "inconclusive" });
			expect(lookup.status === "inconclusive" && lookup.reason).toContain(
				"not every visible refund could be examined",
			);
		});

		it("answers `inconclusive` when unlisted refunds exceed the read cap, even with a listed key match", async () => {
			const ours = keyed(OUR_REFUND_ID);
			const others = Array.from({ length: 26 }, (_, i) =>
				keyed(`re_other_${i}`, `other-${i}`, 0.1),
			);
			const { tap, calls } = provider([
				{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: chargeWith([ours, ...others]) },
				{ method: "POST", path: "/v2/refunds/list", body: { refunds: [ours], has_more: false } },
				...others.map((refund) => ({
					method: "GET",
					path: `/v2/refunds/${refund.id}`,
					body: refund,
				})),
			]);
			const lookup = await tap.findRefund(CHARGE_ID, REQUEST, ctx);
			expect(lookup).toMatchObject({ status: "inconclusive" });
			expect(lookup.status === "inconclusive" && lookup.reason).toContain("read cap");
			expect(calls.filter((call) => call.path.startsWith("/v2/refunds/re_"))).toHaveLength(25);
		});

		it("examines an embedded refund of another amount, which could still carry the key", async () => {
			const ours = keyed(OUR_REFUND_ID);
			const sameKeyOtherAmount = keyed("re_other_amount", REQUEST.idempotencyKey, 3);
			const { tap } = provider([
				{
					method: "GET",
					path: `/v2/charges/${CHARGE_ID}`,
					body: chargeWith([ours, sameKeyOtherAmount]),
				},
				{ method: "POST", path: "/v2/refunds/list", body: { refunds: [ours], has_more: false } },
				{ method: "GET", path: "/v2/refunds/re_other_amount", body: sameKeyOtherAmount },
			]);
			expect((await tap.findRefund(CHARGE_ID, REQUEST, ctx)).status).toBe("inconclusive");
		});

		it("still answers `found` once every candidate is examined and one carries the key (control)", async () => {
			const ours = keyed(OUR_REFUND_ID);
			const other = keyed("re_other", "someone-else");
			const { tap } = provider([
				{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: chargeWith([ours, other]) },
				{ method: "POST", path: "/v2/refunds/list", body: { refunds: [ours], has_more: false } },
				{ method: "GET", path: "/v2/refunds/re_other", body: other },
				{ method: "GET", path: `/v2/refunds/${OUR_REFUND_ID}`, body: ours },
			]);
			const lookup = await tap.findRefund(CHARGE_ID, REQUEST, ctx);
			expect(lookup).toMatchObject({ status: "found", operation: { id: OUR_REFUND_ID } });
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

	const keyed = () => ({
		...refundFixture("refund-get-sar"),
		reference: { idempotent: "review", merchant: "merchant" },
	});

	const tapProvider = (fetch: typeof globalThis.fetch, now?: () => Date) =>
		tapAdapter([], { fetch }, now === undefined ? {} : { now }).provider;

	describe("a continuation that cannot advance is an incomplete search", () => {
		it("leaves a Tap refund match inconclusive when another page has no cursor", async () => {
			const { provider } = tapApi();
			const row = keyed();
			vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
				chargeFixture("charge-captured-sar"),
			);
			vi.spyOn(provider.client, "listRefunds")
				.mockResolvedValueOnce({ refunds: [row], has_more: true })
				.mockResolvedValueOnce({ refunds: [], has_more: true });
			vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(row);
			expect((await provider.findRefund(row.charge_id, request, ctx)).status).toBe("inconclusive");
		});

		it("leaves a Tap refund match inconclusive when the refund list has no refunds array", async () => {
			const charge = chargeFixture("charge-captured-sar");
			const routes = fakeFetch([
				{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
				{ method: "POST", path: "/v2/refunds/list", body: { object: "list" } },
				{ method: "GET", path: /^\/v2\/refunds\//, body: keyed() },
			]);
			const lookup = await tapProvider(routes.fetch).findRefund(charge.id, request, ctx);
			expect(lookup).toMatchObject({
				status: "inconclusive",
				reason: expect.stringContaining("listing refunds failed"),
			});
		});
	});

	describe("a Tap refund is confirmed only on the evidence it was selected by", () => {
		it("leaves two reference matches ambiguous if confirmation loses the deciding request key", async () => {
			const { provider } = tapApi();
			const first = keyed();
			const confirmed = { ...first, reference: { merchant: "merchant" } };
			vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
				chargeFixture("charge-captured-sar"),
			);
			vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
				refunds: [first, { ...confirmed, id: "re_second" }],
			});
			vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(confirmed);
			expect((await provider.findRefund(first.charge_id, request, ctx)).status).toBe(
				"inconclusive",
			);
		});

		it("does not confirm a keyed candidate whose authoritative copy shows only the reference", async () => {
			const { provider } = tapApi();
			const first = keyed();
			vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
				chargeFixture("charge-captured-sar"),
			);
			vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [first] });
			vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({
				...first,
				reference: { merchant: "merchant" },
			});
			expect(await provider.findRefund(first.charge_id, request, ctx)).toMatchObject({
				status: "inconclusive",
				reason: expect.stringContaining("shows only the merchant reference"),
			});
		});

		it("confirms a reference candidate whose authoritative copy carries the request key", async () => {
			const { provider } = tapApi();
			const listed = { ...keyed(), reference: { merchant: "merchant" } };
			vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
				chargeFixture("charge-captured-sar"),
			);
			vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [listed] });
			vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(keyed());
			expect((await provider.findRefund(listed.charge_id, request, ctx)).status).toBe("found");
		});

		it("never confirms a copy that recorded another key", async () => {
			const { provider } = tapApi();
			const listed = { ...keyed(), reference: { merchant: "merchant" } };
			vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
				chargeFixture("charge-captured-sar"),
			);
			vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [listed] });
			vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({
				...keyed(),
				reference: { merchant: "merchant", idempotent: "another" },
			});
			expect((await provider.findRefund(listed.charge_id, request, ctx)).status).toBe(
				"inconclusive",
			);
		});
	});
});

it("refuses a repeated terminal Tap page before confirming a single refund", async () => {
	const captured = () => chargeFixture("charge-captured-sar");
	const refund = () => refundFixture("refund-get-sar");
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
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [row], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${row.id}`, body: row },
	]);
	const result = await provider(routes).findRefund(
		row.charge_id,
		{ idempotencyKey: row.reference?.idempotent ?? "", currency: "SAR", amountMinor: 200 },
		ctx,
	);
	expect(result.status).toBe("inconclusive");
});

describe("a Tap refund is selected only by its request key", () => {
	function tap(routes: ReturnType<typeof fakeFetch>) {
		return tapAdapter([], { fetch: routes.fetch }, { now: fixtureClock }).provider;
	}
	const refundRequest = {
		idempotencyKey: "request-42",
		merchantRefundId: "return-42",
		amountMinor: 200,
		currency: "SAR" as const,
	};

	it("finds the keyed refund through its own read, not the earlier reference-only one", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const keyed = refundFixture("refund-get-sar");
		const dashboard = { ...keyed, id: "re_dashboard", reference: { merchant: "return-42" } };
		keyed.reference = { merchant: "return-42", idempotent: "request-42" };
		charge.refunds = { refund: [dashboard, keyed] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			// The list still lags: only the earlier refund is listed.
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [dashboard], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${keyed.id}`, body: keyed },
		]);
		const lookup = await tap(routes).findRefund(charge.id, refundRequest, ctx);
		expect(lookup).toMatchObject({
			status: "found",
			operation: { id: keyed.id, requestKey: "request-42", amountMinor: 200 },
		});
		expect(routes.calls.some((call) => call.path === `/v2/refunds/${dashboard.id}`)).toBe(false);
	});

	it("is inconclusive, not found, when the only same-reference refund's own read shows no key", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const dashboard = {
			...refundFixture("refund-get-sar"),
			id: "re_dashboard",
			reference: { merchant: "return-42" },
		};
		charge.refunds = { refund: [dashboard] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [dashboard], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${dashboard.id}`, body: dashboard },
		]);
		expect(withoutOrder(await tap(routes).findRefund(charge.id, refundRequest, ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("no refund carries this request's key"),
		});
	});

	it("treats a listed row with the request's key under another charge as a contradiction", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const keyed = {
			...refundFixture("refund-get-sar"),
			charge_id: "chg_other",
			reference: { idempotent: "request-42" },
		};
		charge.refunds = { refund: [] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [keyed], has_more: false } },
		]);
		expect(withoutOrder(await tap(routes).findRefund(charge.id, refundRequest, ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("names another charge"),
		});
	});
});

describe("single-refund read budget", () => {
	/** The value, or a thrown error naming what was missing from a fixture. */
	function must<T>(value: T | null | undefined, what: string): T {
		if (value === null || value === undefined) throw new Error(`missing ${what}`);
		return value;
	}

	const charge = () => chargeFixture("charge-captured-sar");

	function row(id: string, amount = 2, status = "REFUNDED"): TapRefund {
		return { ...refundFixture("refund-get-sar"), id, amount, status };
	}

	it("Tap's lookup stays within its 25 single-refund read budget, including confirmation", async () => {
		const provider = tapAdapter().provider;
		const c = charge();
		const key = "r13_lookup";
		const refunds = Array.from({ length: 25 }, (_, i) => ({
			...row(`re_${i}`, 0.1),
			reference: { idempotent: i === 0 ? key : `other_${i}` },
		}));
		c.refunds = { refund: refunds };
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
		const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
			must(
				refunds.find((r) => r.id === id),
				id,
			),
		);
		const found = await provider.findRefund(
			c.id,
			{ idempotencyKey: key, currency: "SAR", amountMinor: 10 },
			logs().ctx,
		);
		expect(found.status).toBe("found");
		expect(detail.mock.calls.length).toBeLessThanOrEqual(25);
	});

	it("Tap's lookup does not spend a 26th read confirming a listed match after 25 reads", async () => {
		const provider = tapAdapter().provider;
		const c = charge();
		const key = "r13_lookup_listed";
		const unlisted = Array.from({ length: 25 }, (_, i) => ({
			...row(`re_u${i}`, 0.1),
			reference: { idempotent: `other_${i}` },
		}));
		c.refunds = { refund: unlisted };
		const keyed = { ...row("re_listed_keyed", 0.1), reference: { idempotent: key } };
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [keyed],
			has_more: false,
		});
		const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
			must(
				[...unlisted, keyed].find((r) => r.id === id),
				id,
			),
		);
		const found = await provider.findRefund(
			c.id,
			{ idempotencyKey: key, currency: "SAR", amountMinor: 10 },
			logs().ctx,
		);
		expect(found.status).toBe("inconclusive");
		expect(detail.mock.calls.length).toBeLessThanOrEqual(25);
	});
});

describe("listed siblings during recovery", () => {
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

	const request = { idempotencyKey: "re_engine", amountMinor: 200, currency: "SAR" as const };

	const ctx = logs().ctx;

	it.each([
		"found",
		"inconclusive",
	])("books an uncontested listed sibling in the %s recovery read", async (outcome) => {
		const { charge, provider } = setup();
		const other = row("re_dashboard", 4);
		const matched = row("re_engine");
		const rows = outcome === "found" ? [matched, other] : [other];
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
		vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
			id === other.id ? other : matched,
		);
		const lookup = await provider.findRefund?.(charge.id, request, ctx);
		const full = await provider.fetchOrder(charge.id, ctx);
		expect(lookup.status).toBe(outcome);
		expect(lookup.order?.providerOrderId).toBe(charge.id);
		expect(lookup.order?.incomplete).toBeTruthy();
		expect(full.refundedAmountMinor).toBe(outcome === "found" ? 600 : 400);
		expect(lookup.order?.refundedAmountMinor).toBe(full.refundedAmountMinor);
	});

	it("retains an attributable detail read even when it disproves the requested amount", async () => {
		const { charge, provider } = setup();
		const result = row("re_engine", 4);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [result],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(result);
		const lookup = await provider.findRefund?.(charge.id, request, ctx);
		expect(lookup.status).toBe("inconclusive");
		expect(lookup.order?.refundedAmountMinor).toBe(400);
	});

	it("propagates a marked observation during refund lookup", async () => {
		const { charge, provider } = setup();
		const reversed = row("re_one", 6);
		charge.refunds = { refund: [reversed, row("re_two", 6)] };
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: charge.refunds.refund as TapRefund[],
			has_more: false,
		});
		await expect(provider.fetchOrder(charge.id, ctx)).rejects.toMatchObject({ discrepancy: true });
		await expect(provider.findRefund?.(charge.id, request, ctx)).rejects.toMatchObject({
			discrepancy: true,
			refundIds: expect.arrayContaining(["re_one", "re_two"]),
		});
	});
});

it("reports an unreadable list as a gap on a lookup that read an initiated charge", async () => {
	const ctx = logs().ctx;
	const lookup = { idempotencyKey: "r16", currency: "SAR" as const, amountMinor: 100 };

	const provider = tapAdapter().provider;
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
		chargeFixture("charge-initiated-sar"),
	);
	vi.spyOn(provider.client, "listRefunds").mockRejectedValue(new Error("list unavailable"));
	const result = await provider.findRefund(charge.id, lookup, ctx);
	expect(result.status).toBe("inconclusive");
	expect(result.order?.incompleteKind).toBe("gap");
});

it("returns the same forward state in the keyed lookup and its observed order", async () => {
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

	const adapter = tap();
	const listed = { ...row(1, "REFUNDED"), reference: { idempotent: "audit" } };
	vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({ refunds: [listed], has_more: false });
	vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue({ ...listed, status: "PENDING" });
	const result = await adapter.findRefund(
		charge.id,
		{ idempotencyKey: "audit", amountMinor: 100, currency: "SAR" },
		ctx,
	);
	expect(result.order?.refundedAmountMinor).toBe(100);
	expect(result).toMatchObject({
		status: "found",
		operation: { id: listed.id, state: "succeeded" },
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

	it("answers a lost refund POST with the state its order selected", async () => {
		const adapter = tapAdapter().provider;
		const keyed = { ...row(1), reference: { idempotent: "fixer-key" } };
		vi.spyOn(adapter.client, "createRefund").mockRejectedValue(timeoutError());
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [] },
		});
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
			refunds: [keyed],
			has_more: false,
		});
		vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue({ ...keyed, status: "PENDING" });
		const result = await adapter.refund(
			charge.id,
			{ idempotencyKey: "fixer-key", totalAmount: { amount: "1.00", currency: "SAR" } },
			ctx,
		);
		expect(result.state).toBe("succeeded");
		expect(result.operations?.[0]).toMatchObject({ id: keyed.id, state: "succeeded" });
		expect(result.order?.refundedAmountMinor).toBe(100);
	});
});

it("does not hand back a keyed lookup operation that contradicts its own disputed observation", async () => {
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

	const failed = { ...receipt, status: "FAILED", reference: { idempotent: "first-request" } };
	const { provider, detail } = tap([
		failed,
		{ ...receipt, amount: 2, reference: { idempotent: "second-request" } },
	]);
	detail.mockResolvedValue(failed);
	const lookup = await provider.findRefund(
		charge.id,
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
		return tapReads({
			charge: parent,
			rows,
			merchantId: "store",
			detailError: new Error("offline"),
		});
	}

	it("keeps opposed keyed lookup and transport recovery inconclusive", async () => {
		const pending = { ...failed, reference: { idempotent: "request" } };
		const { provider, detail } = tap([pending, { ...row, amount: 2 }]);
		detail.mockResolvedValue(pending);
		const lookup = await provider.findRefund(
			charge.id,
			{ idempotencyKey: "request", currency: "SAR", amountMinor: 100 },
			ctx,
		);
		expect(lookup.status).toBe("inconclusive");
		vi.spyOn(provider.client, "createRefund").mockRejectedValue(new Error("lost reply"));
		await expect(
			provider.refund(
				charge.id,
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
		const { provider, detail } = tap([]);
		vi.mocked(provider.client.listRefunds)
			.mockResolvedValueOnce({ refunds: [first, second], has_more: true })
			.mockResolvedValueOnce({ refunds: [], has_more: false })
			.mockResolvedValueOnce({ refunds: [first, keyed], has_more: true });
		detail.mockImplementation(async (id) => (id === first.id ? first : keyed));
		const lookup = await provider.findRefund(
			charge.id,
			{ idempotencyKey: "request", currency: "SAR", amountMinor: 100 },
			ctx,
		);
		expect(lookup.order?.providerOrderId).toBe(charge.id);
		expect(lookup.status).toBe("inconclusive");
	});
});

it("keeps a keyed lookup inconclusive when both final copies expressly disagree on the key", async () => {
	const charge = { ...chargeFixture("charge-captured-sar"), merchant: { id: "store" } };
	const row = {
		...refundFixture("refund-get-sar"),
		amount: 1,
		charge_id: charge.id,
		merchant: charge.merchant,
		reference: { idempotent: "listed-request" },
	};
	const summary = {
		id: row.id,
		amount: 1,
		currency: "SAR",
		status: "REFUNDED",
		reference: { idempotent: "embedded-request" },
	};
	function tap(rows: (typeof row)[], parent = charge) {
		return tapReads({
			charge: parent,
			rows,
			merchantId: "store",
			detailError: new Error("offline"),
		});
	}

	const { provider, detail } = tap([row], { ...charge, refunds: { refund: [summary] } });
	detail.mockResolvedValue(row);
	const result = await provider.findRefund(
		charge.id,
		{
			idempotencyKey: row.reference.idempotent,
			amountMinor: 100,
			currency: "SAR",
		},
		ctx,
	);
	expect(result.status).toBe("inconclusive");
});

describe("siblings whose summary claims the key", () => {
	const charge = { ...chargeFixture("charge-captured-sar"), merchant: { id: "store" } };

	const row = {
		...refundFixture("refund-get-sar"),
		amount: 1,
		charge_id: charge.id,
		merchant: charge.merchant,
		reference: { idempotent: "request-a" },
	};

	const summary = { id: row.id, amount: 1, status: "REFUNDED", currency: "SAR" };

	const request = {
		idempotencyKey: row.reference.idempotent,
		currency: "SAR" as const,
		amountMinor: 100,
	};

	function tap(rows: TapRefund[], entries: TapEmbeddedRefund[]) {
		const reads = tapReads({
			charge,
			entries,
			rows,
			merchantId: "store",
			detailError: new Error("offline"),
		});
		return { provider: reads.provider, details: reads.detail };
	}

	it("keeps lookup inconclusive when another credible terminal summary claims the selected key", async () => {
		const second = { ...row, id: "re_second", reference: { idempotent: "request-b" } };
		const { provider, details } = tap(
			[row, second],
			[summary, { ...summary, id: second.id, reference: row.reference }],
		);
		details.mockImplementation(async (id) => (id === row.id ? row : second));
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(result.status).toBe("inconclusive");
	});

	it("does not complete from a refund whose own wrong-currency summary states another key", async () => {
		const { provider, details } = tap(
			[row],
			[{ ...summary, currency: "KWD", reference: { idempotent: "different" } }],
		);
		details.mockResolvedValue(row);
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(result.status).toBe("inconclusive");
		expect(result.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
	});

	it("keeps a lost create's recovery inconclusive while a second refund's summary claims its key", async () => {
		const second = { ...row, id: "re_second", reference: { idempotent: "request-b" } };
		const { provider, details } = tap(
			[row, second],
			[summary, { ...summary, id: second.id, reference: row.reference }],
		);
		details.mockImplementation(async (id) => (id === row.id ? row : second));
		vi.spyOn(provider.client, "createRefund").mockRejectedValue(new Error("lost reply"));
		const failure = await provider
			.refund(
				charge.id,
				{
					idempotencyKey: request.idempotencyKey,
					totalAmount: { amount: "1.00", currency: "SAR" },
				},
				ctx,
			)
			.then(
				() => undefined,
				(caught: unknown) => caught,
			);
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
		const second = { ...row, id: "re_second", reference: { idempotent: "request-b" } };
		const claimed = { ...second, reference: row.reference };
		const { provider, details } = tap(
			[row, second],
			[summary, { ...summary, id: second.id, status: "PENDING" }],
		);
		details.mockImplementation(async (id) => (id === row.id ? row : claimed));
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(result.status).toBe("inconclusive");
	});

	it("still finds a uniquely keyed refund beside a sibling whose summary states another key", async () => {
		const second = { ...row, id: "re_second", reference: { idempotent: "request-b" } };
		const { provider, details } = tap(
			[row, second],
			[summary, { ...summary, id: second.id, reference: second.reference }],
		);
		details.mockImplementation(async (id) => (id === row.id ? row : second));
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(result.status).toBe("found");
	});
});

describe("opposite finals and wrong-currency copies", () => {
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

	it("keeps opposite final states on the selected refund inconclusive when mapping the charge total fails", async () => {
		const { provider } = tap([row], [{ ...summary, status: "FAILED" }], { amount: "10.001" });
		expect((await provider.findRefund(charge.id, request, ctx)).status).toBe("inconclusive");
	});

	it("stays inconclusive when a wrong-currency list copy repeats its key, even though the sibling detail states another", async () => {
		const wrong = { ...second, currency: "KWD", reference: row.reference };
		const { provider, detail } = tap(
			[row, wrong],
			[summary, { ...summary, id: second.id, reference: second.reference }],
		);
		detail.mockImplementation(async (id) => (id === row.id ? row : second));
		expect((await provider.findRefund(charge.id, request, ctx)).status).toBe("inconclusive");
	});
});

describe("keyed claimants and lost creates", () => {
	const invoice = invoiceFixture("invoice-paid");

	const payment = invoice.payments?.[0];

	if (!payment) throw new Error("missing fixture payment");

	const invoicePath = `/v1/invoices/${invoice.id}`;

	const paymentPath = `/v1/payments/${payment.id}`;

	const voided = { ...payment, status: "voided", captured: 0, refunded: 0 };

	const charge = chargeFixture("charge-captured-sar");

	const row = { ...refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };

	const key = row.reference?.idempotent;

	if (!key) throw new Error("missing fixture refund key");

	const request = {
		currency: "SAR" as const,
		amountMinor: 100,
		idempotencyKey: key,
	};

	const second = { ...row, id: "re_second" };

	const other = { ...second, reference: { idempotent: "other-command" } };

	function tap(rows: TapRefund[], entries: TapRefund[] = rows) {
		const { provider, detail } = tapReads({ charge, entries, rows });
		detail.mockResolvedValue(row);
		return { provider, detail };
	}

	it("counts the same native ID on charge, list and detail as one keyed claimant", async () => {
		const { provider, detail } = tap([row]);
		const plain = await provider.fetchOrder(charge.id, ctx);
		expect(detail).not.toHaveBeenCalled();
		expect(plain.incompleteKind).toBeUndefined();
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(result.status).toBe("found");
		expect(result.order?.operations?.filter((op) => op.kind === "refunded")).toEqual([
			expect.objectContaining({ id: row.id, amountMinor: 100, requestKey: request.idempotencyKey }),
		]);
		expect(detail.mock.calls).toEqual([[row.id]]);
	});

	it("reads the wrong-currency sibling once and spends no confirmation on an unresolved key", async () => {
		const { provider, detail } = tap([row, { ...second, currency: "KWD" }], [row, other]);
		detail.mockImplementation(async (id) => (id === row.id ? row : other));
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(result.status).toBe("inconclusive");
		expect(detail.mock.calls).toEqual([[second.id]]);
	});

	it("removes the contested key on fetch, lookup and a failed create's attachment", async () => {
		const { provider } = tap([row, second]);
		const ordinary = await provider.fetchOrder(charge.id, ctx);
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(result.status).toBe("inconclusive");
		vi.spyOn(provider.client, "createRefund").mockRejectedValue(new Error("lost response"));
		const error = await provider
			.refund(
				charge.id,
				{
					idempotencyKey: request.idempotencyKey,
					totalAmount: { currency: "SAR", amount: "1.00" },
				},
				ctx,
			)
			.catch((e) => e);
		for (const order of [ordinary, result.order, error.order]) {
			expect(order).toMatchObject({ incompleteKind: "gap", refundedAmountMinor: 200 });
			const refunds = order.operations.filter((op: { kind: string }) => op.kind === "refunded");
			expect(refunds.map((op: { id: string }) => op.id).sort()).toEqual([row.id, second.id].sort());
			for (const op of refunds) expect(op.requestKey).toBeUndefined();
		}
	});

	it("checks the selected detail's currency against the charge as well as the lookup", async () => {
		const { provider, detail } = tap([row]);
		detail.mockResolvedValue({ ...row, currency: "KWD", amount: 0.1 });
		const result = await provider.findRefund(charge.id, { ...request, currency: "KWD" }, ctx);
		expect(result.status).toBe("inconclusive");
	});

	it("requires a mappable order after a lost Tap create even when one refund matches", async () => {
		const { provider } = tap([row]);
		vi.mocked(provider.client.retrieveCharge).mockResolvedValue({
			...charge,
			amount: "10.001",
			refunds: { refund: [{ ...row, status: "FAILED" }] },
		});
		vi.spyOn(provider.client, "createRefund").mockRejectedValue(new Error("lost response"));
		await expect(
			provider.refund(
				charge.id,
				{
					idempotencyKey: request.idempotencyKey,
					totalAmount: { amount: "1.00", currency: "SAR" },
				},
				ctx,
			),
		).rejects.toThrow();
	});

	it("describes the typed recovery conflict separately from a successful join", async () => {
		const captured = { ...voided, status: "captured", captured: 500 };
		const refunded = { ...captured, status: "refunded", refunded: 100 };
		for (const conflict of [true, false]) {
			const fresh = conflict ? { ...captured, status: "voided" } : captured;
			const http = moyasarFakeFetch([
				{
					method: "GET",
					path: invoicePath,
					body: { ...invoice, status: "initiated", payments: [captured] },
				},
				{ method: "POST", path: `${paymentPath}/refund`, error: timeoutError() },
				{ method: "GET", path: paymentPath, body: refunded },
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
		const entry = { ...second, currency: "KWD" };
		const { provider, detail } = tap([row, { ...second, reference: undefined }], [row, entry]);
		detail.mockImplementation(async (id) => {
			if (id === second.id) throw new Error("detail temporarily unavailable");
			return row;
		});
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(result.status).toBe("inconclusive");
		expect(detail.mock.calls).toContainEqual([second.id]);
		const refunds = result.order?.operations?.filter((op) => op.kind === "refunded") ?? [];
		for (const op of refunds) expect(op.requestKey).toBeUndefined();
	});
});

describe("unlisted suspects and currency changes", () => {
	const charge = chargeFixture("charge-captured-sar");

	const row = { ...refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };

	const key = row.reference?.idempotent;

	if (!key) throw new Error("fixture lacks a refund reference");

	const request = { idempotencyKey: key, amountMinor: 100, currency: "SAR" as const };

	const sibling = { ...row, id: "re_sibling" };

	const independent = { ...sibling, reference: { idempotent: "separate" } };

	function tap(rows: TapRefund[], entries: TapRefund[] = rows) {
		const reads = tapReads({ charge, entries, rows });
		reads.detail.mockImplementation(async (id) => (id === row.id ? row : independent));
		return { ...reads, chargeGet: reads.get };
	}

	it("spends at most one detail attempt on the same unlisted suspect during a lookup", async () => {
		const { provider, detail } = tap([row], [row, { ...sibling, currency: "KWD" }]);
		detail.mockRejectedValue(new Error("temporarily unavailable"));
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(result.status).toBe("inconclusive");
		expect(result.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
		expect(detail.mock.calls).toEqual([[sibling.id]]);
	});

	it("withholds the key when the sibling first states it on its own wrong-currency detail", async () => {
		const { provider, detail } = tap([row, independent], [row]);
		detail.mockImplementation(async (id) =>
			id === row.id ? row : { ...sibling, currency: "KWD" },
		);
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(detail).toHaveBeenCalledWith(sibling.id);
		expect(result.order?.refundedAmountMinor).toBe(100);
		expect.soft(result.status).toBe("inconclusive");
		expect(result.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
	});

	it("declines a refund match after the charge changes currency on reread", async () => {
		const { provider, chargeGet } = tap([row], []);
		chargeGet
			.mockResolvedValueOnce({ ...charge, status: "INITIATED", refunds: { refund: [] } })
			.mockResolvedValue({ ...charge, currency: "KWD", refunds: { refund: [] } });
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(chargeGet).toHaveBeenCalledTimes(2);
		if (result.status === "found")
			expect.soft(result.order?.totalAmount.currency).toBe(result.operation.currency);
		expect(result.status).toBe("inconclusive");
	});
});

it("keeps a lookup open when discovery cannot read a list-only sibling", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const row = { ...refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };
	const key = row.reference?.idempotent;
	if (!key) throw new Error("fixture missing request identity");
	const request = {
		idempotencyKey: key,
		amountMinor: 100,
		currency: "SAR" as const,
	};
	const other = { ...row, id: "re_second", reference: { idempotent: "independent" } };
	function fixture(entries: TapEmbeddedRefund[], rows: TapRefund[]) {
		const provider = tapAdapter().provider;
		const get = vi
			.spyOn(provider.client, "retrieveCharge")
			.mockResolvedValue({ ...charge, refunds: { refund: entries } });
		const list = vi
			.spyOn(provider.client, "listRefunds")
			.mockResolvedValue({ refunds: rows, has_more: false });
		const detail = vi
			.spyOn(provider.client, "retrieveRefund")
			.mockImplementation(async (id) => (id === row.id ? row : other));
		return {
			provider,
			get,
			list,
			detail,
			find: () => provider.findRefund(charge.id, request, ctx),
		};
	}

	const { find, detail } = fixture([row], [row, { ...other, reference: {} }]);
	detail.mockImplementation(async (id) => {
		if (id === row.id) return row;
		throw new Error("detail unavailable");
	});
	const answer = await find();
	expect(detail).toHaveBeenCalledWith(other.id);
	expect(answer.order?.incompleteKind).toBe("gap");
	expect(answer.status).toBe("inconclusive");
	expect(answer.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
});

it("observes ordinary refund keys, confirms the lookup owner, and reads each only when needed", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const owner = { ...refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };
	const sibling = { ...owner, id: "re_review_sibling", reference: { idempotent: "another" } };
	const idempotencyKey = owner.reference?.idempotent;
	if (!idempotencyKey) throw new Error("fixture lacks request key");
	const request = {
		idempotencyKey,
		currency: "SAR" as const,
		amountMinor: 100,
	};
	function tapPass(entries: TapEmbeddedRefund[], rows: TapRefund[]) {
		const provider = tapAdapter().provider;
		const get = vi
			.spyOn(provider.client, "retrieveCharge")
			.mockResolvedValue({ ...charge, refunds: { refund: entries } });
		const list = vi
			.spyOn(provider.client, "listRefunds")
			.mockResolvedValue({ refunds: rows, has_more: false });
		const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
			const row = rows.find((refund) => refund.id === id);
			if (!row) throw new Error("missing detail");
			return row;
		});
		return {
			provider,
			get,
			list,
			detail,
			lookup: () => provider.findRefund(charge.id, request, ctx),
		};
	}

	const { provider, lookup, detail, list, get } = tapPass([owner, sibling], [owner, sibling]);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(
		order.operations?.filter((op) => op.kind === "refunded").map((op) => op.requestKeyAttribution),
	).toEqual(["observed", "observed"]);
	expect(detail).toHaveBeenCalledTimes(0);
	expect(list).toHaveBeenCalledTimes(1);
	expect(get).toHaveBeenCalledTimes(1);
	const result = await lookup();
	expect(result.status).toBe("found");
	if (result.status !== "found") throw new Error("owner missing");
	expect(result.operation.requestKey).toBe(request.idempotencyKey);
	expect(result.operation.requestKeyAttribution ?? "confirmed").toBe("confirmed");
	expect(result.order?.operations?.find((op) => op.id === sibling.id)?.requestKeyAttribution).toBe(
		"observed",
	);
	expect(detail.mock.calls).toEqual([[owner.id]]);
	expect(list).toHaveBeenCalledTimes(2);
	expect(get).toHaveBeenCalledTimes(2);
});

it("keeps sibling attribution observed when the selected owner's required GET answers in another currency", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const owner = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		amount: 1,
		reference: { idempotent: "review-owner" },
	};
	const sibling = {
		...owner,
		id: "re_review_sibling",
		reference: { idempotent: "review-sibling" },
	};

	const provider = tapAdapter().provider;
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [owner, { ...sibling, status: "PENDING" }] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [owner, sibling],
		has_more: false,
	});
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockImplementation(async (id) => (id === owner.id ? { ...owner, currency: "KWD" } : sibling));
	const answer = await provider.findRefund(
		charge.id,
		{
			idempotencyKey: owner.reference.idempotent,
			currency: "SAR",
			amountMinor: 100,
		},
		ctx,
	);
	expect(answer.status).toBe("inconclusive");
	expect(detail.mock.calls.map((call) => call[0]).sort()).toEqual([owner.id, sibling.id].sort());
	const booked = answer.order?.operations?.find((op) => op.id === sibling.id);
	expect(booked?.amountMinor).toBe(100);
	expect(booked?.requestKeyAttribution).toBe("observed");
});

describe("sibling keys observed while the owner is disputed", () => {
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

	it("control: a listed sibling with no own read keeps a key observed while disputed across charge reads", async () => {
		// Sibling listed FAILED and the reread shows FAILED; the first read showed it REFUNDED.
		const failedSibling = { ...sibling, status: "FAILED" };
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge")
			.mockResolvedValueOnce({
				...charge,
				status: "INITIATED",
				refunds: { refund: [owner, sibling] },
			})
			.mockResolvedValue({ ...charge, refunds: { refund: [owner, failedSibling] } });
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [owner, failedSibling],
			has_more: false,
		});
		const detail = vi
			.spyOn(provider.client, "retrieveRefund")
			.mockImplementation(async (id) => (id === owner.id ? owner : failedSibling));
		const answer = await provider.findRefund(charge.id, request, ctx);
		const booked = answer.order?.operations?.find((op) => op.id === sibling.id);
		expect(detail.mock.calls.map((call) => call[0])).not.toContain(sibling.id);
		expect({
			state: booked?.state,
			disputed: booked?.disputed,
			attribution: booked?.requestKeyAttribution ?? "none",
		}).toEqual({ state: "pending", disputed: true, attribution: "observed" });
		// The owner itself is consistent everywhere, so the lookup still finds it.
		expect(answer.status).toBe("found");
	});

	it.each([
		["failed", async () => Promise.reject(new Error("owner read failed"))],
		["foreign", async () => ({ ...owner, charge_id: "chg_TS03A4120261937Bm420219999" })],
		["other currency", async () => ({ ...owner, currency: "KWD" })],
	] as const)("control: an owner GET that is %s leaves the sibling's key observed", async (_label, ownRead) => {
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [owner, { ...sibling, status: "PENDING" }] },
		});
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [owner, sibling],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
			id === owner.id ? ownRead() : sibling,
		);
		const answer = await provider.findRefund(charge.id, request, ctx);
		expect(answer.status).toBe("inconclusive");
		const booked = answer.order?.operations?.find((op) => op.id === sibling.id);
		expect(booked?.amountMinor).toBe(100);
		expect(booked?.requestKeyAttribution).toBe("observed");
	});

	it("control: a budget-denied nominated read is a scan gap, never a found answer", async () => {
		// 26 unlisted charge entries exceed the read cap of 25 before the owner is read.
		const many = Array.from({ length: 26 }, (_, index) => ({
			...owner,
			id: `re_TS05A1620261941Fi99021${String(index).padStart(4, "0")}`,
			reference: { idempotent: `review30-many-${index}` },
		}));
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
			...charge,
			amount: 100,
			refunds: { refund: [owner, ...many] },
		});
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [owner],
			has_more: false,
		});
		const detail = vi
			.spyOn(provider.client, "retrieveRefund")
			.mockImplementation(async (id) => many.find((row) => row.id === id) ?? owner);
		const answer = await provider
			.findRefund(charge.id, request, ctx)
			.catch((error: unknown) => ({ status: "threw", error }));
		expect(answer.status).not.toBe("found");
		expect(detail.mock.calls.length).toBeLessThanOrEqual(25);
	});
});

it("cost: a found Tap lookup makes one charge GET, one list call and one owner detail GET", async () => {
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

	const provider = tapAdapter().provider;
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
