import { describe, expect, it, vi } from "vitest";
import { isIdentityRefusal, PaymentProviderError } from "../../../../src/payments/core/errors";
import type { PaymentOrderState } from "../../../../src/payments/core/types";
import { assertSnapshotTotals, snapshotMoney } from "../../../../src/payments/plugins/snapshot";
import {
	fromTapCharge,
	toTapCanonicalEvents,
} from "../../../../src/payments/providers/tap/adapter";
import type { TapOptions } from "../../../../src/payments/providers/tap/provider";
import type { TapEmbeddedRefund, TapRefund } from "../../../../src/payments/providers/tap/types";
import { silentContext, timeoutError } from "../moyasar/helpers";
import {
	BASE_URL,
	chargeFixture,
	checkoutInput,
	type FakeRoute,
	fakeFetch,
	fixtureClock,
	logs,
	refundFixture,
	tapAdapter,
	tapError,
	tapReads,
	webhookPayload,
	withOwnKey,
} from "./helpers";

const CHARGE_ID = "chg_TS03A4120261937Bm420212603";

const ctx = silentContext();

const captured = () => chargeFixture("charge-captured-sar");

const refund = () => refundFixture("refund-get-sar");

function tap(routes: ReturnType<typeof fakeFetch>) {
	return tapAdapter([], { fetch: routes.fetch }, { now: fixtureClock }).provider;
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

function listedMoney(state: PaymentOrderState): { refunded: number; voided: number } {
	const money = snapshotMoney(state);
	expect([money.unexplainedRefundedMinor, money.unexplainedVoidedMinor]).toEqual([0, 0]);
	return { refunded: money.listedRefundedMinor, voided: money.listedVoidedMinor };
}

function checkBalances(
	state: PaymentOrderState,
	captured: number,
	refund: number,
	reversal: number,
) {
	expect(state.incomplete).toBeUndefined();
	assertSnapshotTotals({ currency: state.totalAmount.currency }, state);
	const listed = listedMoney(state);
	expect([
		state.capturedAmountMinor,
		state.refundedAmountMinor,
		listed.refunded,
		listed.voided,
	]).toEqual([captured, refund, refund, reversal]);
	if (state.voidedAmountMinor !== undefined) expect(state.voidedAmountMinor).toBe(reversal);
	expect(new Set(state.operations?.map((op) => op.id)).size).toBe(state.operations?.length);
}

const ctx2 = logs().ctx;

const recorded = refundFixture("refund-get-sar");

const charge2 = {
	...chargeFixture("charge-captured-sar"),
	merchant: { id: "review-store" },
	refunds: { refund: [] },
};

const own = { ...recorded, merchant: { id: "review-store" }, charge_id: charge2.id, amount: 1 };

function tap2(body = own, merchantId = "review-store") {
	return tapAdapter([{ method: "GET", path: `/v2/refunds/${own.id}`, body }], { merchantId })
		.provider;
}

describe("fetchOrder", () => {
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

	it("gives embedded refunds the references and request keys of their listed full objects", async () => {
		const partial = chargeFixture("charge-partially-refunded-sar");
		const [first, second] = partial.refunds?.refund ?? [];
		const listed = [
			{
				...refundFixture("refund-get-sar"),
				id: first?.id ?? "",
				status: "PENDING",
			},
			withOwnKey({ ...refundFixture("refund-get-sar"), id: "re_other", charge_id: "chg_other" }),
		];
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: partial },
			{ method: "POST", path: "/v2/refunds/list", body: refundList(listed) },
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		const operation = (id: string | undefined) => state.operations?.find((op) => op.id === id);
		expect(operation(first?.id)).toMatchObject({
			state: "succeeded",
			reference: "gccpay-fx-1-rf-a",
			requestKey: "gccpay-fx-1-rf-a-idem",
		});
		expect(operation(second?.id)).not.toHaveProperty("requestKey");
		expect(operation("re_other")).toBeUndefined();
		expect(state.operations?.find((op) => op.kind === "captured")).toMatchObject({
			id: CHARGE_ID,
			requestKey: "gccpay-fx-1-idem-a",
		});
		expect(state.incomplete).toBeUndefined();
		// Only the refund whose copies disagree on the state is re-read (that read fails here, after
		// the client's bounded GET retries).
		expect(new Set(calls.slice(2).map((call) => call.path))).toEqual(
			new Set([`/v2/refunds/${first?.id}`]),
		);
	});

	it("reads new list-only refunds on their own, and reads another currency once", async () => {
		const pending = { ...refundFixture("refund-get-sar"), status: "PENDING" };
		const foreign = { ...pending, id: "re_foreign", charge_id: "chg_other" };
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-captured-sar"),
			},
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: refundList([
					{ ...pending, id: "re_unreadable" },
					{ ...foreign, charge_id: CHARGE_ID },
					{ ...pending, id: "re_kwd", currency: "KWD" },
				]),
			},
			{ method: "GET", path: "/v2/refunds/re_unreadable", error: new TypeError("socket hang up") },
			{ method: "GET", path: "/v2/refunds/re_foreign", body: foreign },
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		expect(state.status).toBe("fully_captured");
		const refunds = state.operations?.filter((operation) => operation.kind === "refunded");
		expect(refunds).toEqual([]);
		expect(state.incomplete).not.toContain("kept as listed");
		expect(state.incomplete).toContain("re_kwd was left out: currency mismatch");
		expect(state.incomplete).toContain("not confirmed by its own read");
		expect(state.incompleteKind).toBe("gap");
		expect(
			new Set(
				calls.filter((call) => call.path.startsWith("/v2/refunds/re_")).map((call) => call.path),
			),
		).toEqual(
			new Set(["/v2/refunds/re_kwd", "/v2/refunds/re_unreadable", "/v2/refunds/re_foreign"]),
		);
		expect(log.warn.length).toBeGreaterThan(0);
	});

	it("pages through every refund list page, so a charge with 26+ unembedded refunds is counted", async () => {
		const listed = refundFixture("refund-get-sar");
		const page = (from: number, count: number, hasMore: boolean) => ({
			...refundList(
				Array.from({ length: count }, (_, index) =>
					withOwnKey({
						...listed,
						id: `re_${from + index}`,
						amount: 0.1,
					}),
				),
			),
			has_more: hasMore,
		});
		const summarized = chargeFixture("charge-captured-sar");
		summarized.refunds = {
			refund: Array.from({ length: 80 }, (_, index) => ({
				id: `re_${index}`,
				amount: 0.1,
				status: listed.status,
				currency: listed.currency,
			})),
			summary: { refund_amount: 8, charge_amount: 10.5 },
		};
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: summarized,
			},
			{ method: "POST", path: "/v2/refunds/list", body: page(0, 50, true), times: 1 },
			{ method: "POST", path: "/v2/refunds/list", body: page(50, 30, false), times: 1 },
			{ method: "POST", path: "/v2/refunds/list", body: page(0, 50, true) },
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		expect(state.operations?.filter((operation) => operation.kind === "refunded")).toHaveLength(80);
		expect(state.refundedAmountMinor).toBe(800);
		expect(log.warn).toHaveLength(0);
	});
});

describe("Tap object identity", () => {
	const REQUEST = { amountMinor: 200, currency: "SAR" as const, idempotencyKey: "fixture-key" };
	function tapProvider(routes: FakeRoute[]) {
		const { provider: tap, http } = tapAdapter(
			routes,
			{ baseUrl: BASE_URL },
			{ now: fixtureClock },
		);
		return { ...http, log: logs(), tap };
	}

	it("skips a listed refund with contradictory identity in discovery, and counts it as a gap in a search", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const relabelled = {
			...refundFixture("refund-get-sar"),
			id: "re_relabelled",
			object: "charge",
			reference: { idempotent: "fixture-key" },
		};
		const routes = [
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { refunds: [relabelled], has_more: false },
			},
		];
		const order = tapProvider(routes);
		const state = await order.tap.fetchOrder(CHARGE_ID, order.log.ctx);
		expect(state.operations?.map((operation) => operation.id)).toEqual([CHARGE_ID]);
		expect(order.log.warn.join("\n")).toContain("contradicts its ID");
		const search = tapProvider(routes);
		const lookup = await search.tap.findRefund(CHARGE_ID, REQUEST, search.log.ctx);
		expect(lookup.status).toBe("inconclusive");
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

	it("requires a refund identity before counting an embedded refund", () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.refunds = {
			refund: [{ id: charge.id, amount: 2, currency: "SAR", status: "REFUNDED" }],
		};
		expect(() => fromTapCharge(charge)).toThrow();
	});

	it("withholds an embedded refund whose object contradicts its refund ID", () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.refunds = {
			refund: [
				{ id: "re_fixture", object: "charge", amount: 2, currency: "SAR", status: "REFUNDED" },
			],
		};
		const state = fromTapCharge(charge);
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.operations?.some((op) => op.id === "re_fixture")).toBe(false);
		expect(state.incomplete).toContain("re_fixture");
	});

	it("does not add a listed refund whose mode contradicts the charge", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { live_mode: false, refunds: [{ ...keyed(), live_mode: true }] },
			},
		]);
		const state = await tapProvider(routes.fetch).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(0);
	});

	it("books a settled listed refund that states the key's mode without another read", async () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.refunds = { refund: [embeddedCopy(keyed())] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [keyed()] } },
		]);
		const state = await tapProvider(routes.fetch).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(200);
		expect(routes.calls).toHaveLength(2);
	});
});

describe("contradicting embedded entries", () => {
	const provider = (routes: ReturnType<typeof fakeFetch>, now?: number) =>
		tapAdapter([], { fetch: routes.fetch }, now === undefined ? {} : { now: () => new Date(now) })
			.provider;

	const embedded = (overrides: Record<string, unknown> = {}) => {
		const full = refund();
		return { id: full.id, amount: 2, currency: "SAR", status: "REFUNDED", ...overrides };
	};

	it.each([
		{ charge_id: "chg_other" },
		{ live_mode: true },
	])("skips or refuses an embedded refund with contradictory identity %o", async (conflict) => {
		const charge = captured();
		charge.refunds = { refund: [{ ...refund(), ...conflict }] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [] } },
		]);
		const state = await provider(routes)
			.fetchOrder(charge.id, ctx)
			.catch(() => undefined);
		expect(state?.refundedAmountMinor ?? 0).toBe(0);
	});

	it("does not combine one refund's embedded amount with a contradicting full refund's request key", () => {
		const charge = captured();
		const full = refund();
		charge.refunds = { refund: [{ id: full.id, amount: 3, currency: "SAR", status: "REFUNDED" }] };
		let operations: ReturnType<typeof fromTapCharge>["operations"];
		try {
			operations = fromTapCharge(charge, [full]).operations;
		} catch {
			return;
		}
		expect(operations).not.toContainEqual(
			expect.objectContaining({
				id: full.id,
				amountMinor: 300,
				requestKey: full.reference?.idempotent,
			}),
		);
	});

	describe("an embedded refund is booked only with a consistent parent, mode and amount", () => {
		it("books a contradicting entry once the refund's own read shows it on this charge", async () => {
			const charge = captured();
			const full = refund();
			charge.refunds = { refund: [embedded({ charge_id: "chg_other" })] };
			const routes = fakeFetch([
				{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
				{ method: "POST", path: "/v2/refunds/list", body: { refunds: [] } },
				{ method: "GET", path: `/v2/refunds/${full.id}`, body: full },
			]);
			const state = await provider(routes).fetchOrder(charge.id, ctx);
			expect(state.refundedAmountMinor).toBe(200);
			expect(state.operations).toContainEqual(
				expect.objectContaining({ id: full.id, amountMinor: 200 }),
			);
			expect(state.operations?.find((op) => op.id === full.id)?.requestKey).toBeUndefined();
			expect(state.incompleteKind).toBe("gap");
		});

		it("withholds an entry whose listed copy has another amount until a refund read settles it", async () => {
			const charge = captured();
			const full = refund();
			charge.refunds = { refund: [embedded({ amount: 3 })] };
			const listed = (read: { status?: number; body: unknown }) =>
				fakeFetch([
					{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
					{ method: "POST", path: "/v2/refunds/list", body: { refunds: [full] } },
					{ method: "GET", path: `/v2/refunds/${full.id}`, ...read },
				]);
			const refused = await provider(
				listed({ status: 400, body: tapError("9997", "Provided id is invalid") }),
			).fetchOrder(charge.id, ctx);
			expect(refused.refundedAmountMinor).toBe(0);
			expect(refused.operations?.some((row) => row.id === full.id)).toBe(false);
			const read = await provider(listed({ body: full })).fetchOrder(charge.id, ctx);
			expect(read.refundedAmountMinor).toBe(200);
			expect(read.operations).toContainEqual(
				expect.objectContaining({ id: full.id, amountMinor: 200 }),
			);
			expect(read.operations?.find((op) => op.id === full.id)?.requestKey).toBeUndefined();
			expect(read.incompleteKind).toBe("gap");
		});

		it("still lends an agreeing listed copy's keys to the entry", () => {
			const charge = captured();
			const full = refund();
			charge.refunds = { refund: [embedded()] };
			expect(fromTapCharge(charge, [full]).operations).toContainEqual(
				expect.objectContaining({
					id: full.id,
					amountMinor: 200,
					requestKey: full.reference?.idempotent,
				}),
			);
		});

		it("withholds a contradicting entry from a webhook snapshot", () => {
			const payload = {
				...webhookPayload("charge-captured-sar"),
				refunds: { refund: [embedded({ live_mode: true })] },
			};
			expect(toTapCanonicalEvents(payload).map((event) => event.kind)).toEqual(["captured"]);
		});
	});
});

it.each([
	{ charge_id: "chg_different" },
	{ currency: "KWD" },
])("withholds an embedded refund if the list contradicts ownership or currency and its detail is unavailable (%o)", async (contradiction) => {
	const charge = chargeFixture("charge-captured-sar");
	const full = refundFixture("refund-get-sar");
	charge.refunds = { refund: [{ id: full.id, status: "REFUNDED", amount: 2, currency: "SAR" }] };
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{
			method: "POST",
			path: "/v2/refunds/list",
			body: { refunds: [{ ...full, ...contradiction }] },
		},
		{
			method: "GET",
			path: `/v2/refunds/${full.id}`,
			body: { errors: [{ code: "9997" }] },
			status: 400,
		},
	]);
	const state = await tap(routes)
		.fetchOrder(charge.id, ctx)
		.catch(() => undefined);
	expect(state?.refundedAmountMinor ?? 0).toBe(0);
});

describe("Tap keeps a refund's verified body and its conflicts by ID", () => {
	it("uses the individual body whichever page shows the stale copy first", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const full = refundFixture("refund-get-sar");
		const stale = { ...full, amount: 3, reference: { idempotent: "stale-list-key" } };
		charge.refunds = { refund: [{ id: full.id, amount: 2, currency: "SAR", status: "REFUNDED" }] };
		const cursor = withOwnKey({ ...full, id: "re_cursor", amount: 1 });
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				times: 1,
				body: { refunds: [stale, cursor], has_more: true },
			},
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [full], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${full.id}`, body: full },
		]);
		const state = await tap(routes).fetchOrder(charge.id, ctx);
		const booked = state.operations?.filter((row) => row.id === full.id);
		expect(booked).toEqual([expect.objectContaining({ amountMinor: 200 })]);
		expect(booked?.[0]?.requestKey).toBeUndefined();
	});

	it("withholds the entry when the listed copies disagree and the read fails", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const full = refundFixture("refund-get-sar");
		charge.refunds = { refund: [{ id: full.id, amount: 2, currency: "SAR", status: "REFUNDED" }] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { refunds: [full, { ...full, reference: { idempotent: "another" } }] },
			},
			{
				method: "GET",
				path: `/v2/refunds/${full.id}`,
				status: 400,
				body: { errors: [{ code: "9997" }] },
			},
		]);
		const state = await tap(routes).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.operations?.some((row) => row.id === full.id)).toBe(false);
	});

	it.each([
		{ charge_id: "chg_different" },
		{ currency: "KWD" },
	])("books the entry from a consistent individual read despite the listed %o", async (contradiction) => {
		const charge = chargeFixture("charge-captured-sar");
		const full = refundFixture("refund-get-sar");
		charge.refunds = { refund: [{ id: full.id, status: "REFUNDED", amount: 2, currency: "SAR" }] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { refunds: [{ ...full, ...contradiction }] },
			},
			{ method: "GET", path: `/v2/refunds/${full.id}`, body: full },
		]);
		const state = await tap(routes).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(200);
		expect(state.operations?.find((row) => row.id === full.id)?.requestKey).toBeUndefined();
		expect(state.incompleteKind).toBe("gap");
	});
});

it("does not treat a foreign Tap refund as evidence of money on an uncaptured charge", () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.refunds = { refund: [{ ...refundFixture("refund-get-sar"), charge_id: "chg_other" }] };
	try {
		const state = fromTapCharge(charge);
		expect(state.refundedAmountMinor).toBe(0);
	} catch (error) {
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect((error as PaymentProviderError).discrepancy).toBe(false);
	}
});

it("resolves two conflicting unembedded Tap copies through their available individual GET", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const refund = refundFixture("refund-get-sar");
	delete charge.refunds;
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{
			method: "POST",
			path: "/v2/refunds/list",
			body: { refunds: [refund, { ...refund, currency: "KWD" }], has_more: false },
		},
		{ method: "GET", path: `/v2/refunds/${refund.id}`, body: refund },
	]);
	const provider = tapAdapter([], { fetch: routes.fetch }).provider;
	const snapshot = await provider.fetchOrder(charge.id, silentContext());
	expect(snapshot.refundedAmountMinor).toBe(200);
});

describe("a partial Tap refund discovery is reported, not hidden", () => {
	it("marks a snapshot that withholds an embedded refund it could not verify", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const refund = refundFixture("refund-get-sar");
		charge.refunds = { refund: [{ ...refund, charge_id: "chg_somewhere_else" }] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${refund.id}`, status: 503, body: {} },
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		expect(snapshot.refundedAmountMinor).toBe(0);
		expect(snapshot.incomplete).toContain(`refund ${refund.id} withheld`);
	});

	it("marks a snapshot from `fromTapCharge` that names withheld refunds", () => {
		const charge = chargeFixture("charge-captured-sar");
		const refund = refundFixture("refund-get-sar");
		charge.refunds = { refund: [refund] };
		const state = fromTapCharge(charge, [], { withheldRefundIds: new Set([refund.id]) });
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.incomplete).toMatch(/withheld until a consistent read/);
		expect(fromTapCharge(charge).incomplete).toBeUndefined();
	});
});

describe("one contradictory Tap copy never hides a plausible one", () => {
	it("leaves a mixed group out, and says so, when its individual read fails", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const refund = refundFixture("refund-get-sar");
		delete charge.refunds;
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { refunds: [refund, { ...refund, object: "charge" }], has_more: false },
			},
			{ method: "GET", path: `/v2/refunds/${refund.id}`, status: 503, body: {} },
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		expect(routes.calls.some((call) => call.path === `/v2/refunds/${refund.id}`)).toBe(true);
		expect(snapshot.refundedAmountMinor).toBe(0);
		expect(snapshot.incomplete).toContain(`refund ${refund.id} was left out`);
	});

	it("reads a lone copy in another currency once, and reports the gap when the read fails", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const refund = refundFixture("refund-get-sar");
		delete charge.refunds;
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { refunds: [{ ...refund, currency: "KWD" }], has_more: false },
			},
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		const reads = routes.calls.filter((call) => call.path.startsWith("/v2/refunds/re_"));
		// One read (with the client's bounded GET retries), of this refund only.
		expect(new Set(reads.map((call) => call.path))).toEqual(new Set([`/v2/refunds/${refund.id}`]));
		expect(snapshot.refundedAmountMinor).toBe(0);
		expect(snapshot.incomplete).toMatch(/currency mismatch/);
	});
});

describe("a foreign embedded refund is an identity problem, not money", () => {
	it("withholds the foreign entry on an uncaptured charge and reports the snapshot incomplete", () => {
		const charge = chargeFixture("charge-initiated-sar");
		const refund = refundFixture("refund-get-sar");
		charge.refunds = { refund: [{ ...refund, charge_id: "chg_other" }] };
		const state = fromTapCharge(charge);
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.operations?.some((op) => op.kind === "refunded")).toBe(false);
		expect(state.incomplete).toContain(refund.id);
	});

	it("still marks an owned refund on an uncaptured charge as a discrepancy", () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.refunds = { refund: [refundFixture("refund-get-sar")] };
		expect(() => fromTapCharge(charge)).toThrowError(
			expect.objectContaining({ discrepancy: true }),
		);
	});

	it("treats an entry stating the other mode like a foreign one", () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.refunds = { refund: [{ ...refundFixture("refund-get-sar"), live_mode: true }] };
		expect(fromTapCharge(charge, [], { liveMode: false }).refundedAmountMinor).toBe(0);
	});
});

it("does not raise a money discrepancy for two copies explicitly belonging to another charge", () => {
	const charge = captured(),
		row = { ...refund(), charge_id: "chg_elsewhere" };
	charge.refunds = { refund: [row, row] };
	try {
		expect(fromTapCharge(charge).incomplete).toBeTruthy();
	} catch (error) {
		expect(error).toMatchObject({ discrepancy: false });
	}
});

it("books the confirmed refund despite the embedded copy's wrong currency", async () => {
	const charge = captured(),
		row = refund();
	charge.refunds = { refund: [{ ...row, currency: "KWD", amount: 1 }] };
	const state = await snapshot(charge, [
		{ method: "POST", path: listPath, body: { refunds: [row], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${row.id}`, body: row },
	]);
	expect(state.refundedAmountMinor).toBe(200);
	expect(state.incompleteKind).toBe("gap");
	expect(state.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
});

it("uses available detail to repair a single wrong-currency list row", async () => {
	const charge = captured(),
		row = refund();
	delete charge.refunds;
	const state = await snapshot(charge, [
		{
			method: "POST",
			path: listPath,
			body: { refunds: [{ ...row, currency: "KWD" }], has_more: false },
		},
		{ method: "GET", path: `/v2/refunds/${row.id}`, body: row },
	]);
	expect({ amount: state.refundedAmountMinor, kind: state.incompleteKind }).toEqual({
		amount: 200,
		kind: "gap",
	});
	expect(state.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
});

describe("refund states compared across reads", () => {
	it("books the final state when the copies disagree only as pending and settled and the read fails", async () => {
		const charge = captured(),
			row = refund();
		charge.refunds = {
			refund: [{ id: row.id, amount: row.amount, currency: row.currency, status: "PENDING" }],
		};
		const state = await snapshot(charge, [
			{ method: "POST", path: listPath, body: { refunds: [row], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${row.id}`, status: 503, body: {} },
		]);
		expect(state.operations?.find((op) => op.id === row.id)?.state).toBe("succeeded");
		expect(state.refundedAmountMinor).toBeGreaterThan(0);
		expect(state.incomplete).toBeUndefined();
	});

	it("keeps an embedded refund reserved, as a gap, when the copies show opposite final states and the read fails", async () => {
		const charge = captured(),
			row = refund();
		charge.refunds = {
			refund: [{ id: row.id, amount: row.amount, currency: row.currency, status: "FAILED" }],
		};
		const state = await snapshot(charge, [
			{ method: "POST", path: listPath, body: { refunds: [row], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${row.id}`, status: 503, body: {} },
		]);
		expect(state.operations?.find((op) => op.id === row.id)?.state).toBe("pending");
		expect(state.refundedAmountMinor).toBe(0);
		expect(state).toMatchObject({ incompleteKind: "gap" });
		expect(state.incomplete).toContain("opposite final states");
	});

	it("a copy that says succeeded still counts toward refunds beyond the capture", () => {
		const charge = captured(),
			row = { ...refund(), amount: 11 };
		charge.refunds = { refund: [{ id: row.id, amount: 11, currency: "SAR", status: "PENDING" }] };
		expect(() => fromTapCharge(charge, [row])).toThrow(
			expect.objectContaining({ discrepancy: true, refundIds: [row.id] }),
		);
	});
});

describe("ownership before duplicates", () => {
	it("withholds one foreign copy beside an owned one instead of booking either", () => {
		const charge = captured(),
			row = refund();
		charge.refunds = { refund: [{ ...row }, { ...row, charge_id: "chg_elsewhere" }] };
		const state = fromTapCharge(charge);
		expect(state.operations?.some((op) => op.id === row.id)).toBe(false);
		expect(state.incomplete).toContain(row.id);
	});
});

describe("copies of the same refunds and marked exits", () => {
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

	const money = (error: unknown) =>
		(error as PaymentProviderError).evidence.map(({ operation, source }) => ({
			id: operation.id,
			kind: operation.kind,
			amountMinor: operation.amountMinor,
			state: operation.state,
			source,
		}));

	function thrown(run: () => unknown): PaymentProviderError {
		try {
			run();
		} catch (error) {
			if (error instanceof PaymentProviderError) return error;
			throw error;
		}
		throw new Error("expected a provider error");
	}

	async function rejection(run: Promise<unknown>): Promise<PaymentProviderError> {
		const error = await run.then(
			() => undefined,
			(failure: unknown) => failure,
		);
		if (!(error instanceof PaymentProviderError)) throw new Error("expected a provider error");
		return error;
	}

	it("an embedded entry missing status fails charge validation before discovery", async () => {
		const charge = captured();
		const summary = { ...row() };
		Reflect.deleteProperty(summary, "status");
		charge.refunds = { refund: [summary] };
		const r = reader(charge, [row()]);
		await expect(r.fetch()).rejects.toMatchObject({
			cause: { name: "ProviderValidationError" },
			discrepancy: false,
		});
		expect(r.calls).toHaveLength(1);
	});

	it("keeps a succeeded listed refund beside an embedded duplicate", async () => {
		const charge = captured();
		const first = row(),
			other = { ...row(), id: "re_independent", amount: 11 };
		charge.refunds = { refund: [first, first] };
		await expect(reader(charge, [first, other]).fetch()).rejects.toMatchObject({
			discrepancy: true,
			refundIds: expect.arrayContaining([first.id, other.id]),
		});
	});

	it.each([
		"foreign first",
		"owned first",
	])("mixed ownership with consistent available detail gives the same complete refund (%s)", async (order) => {
		const charge = captured(),
			owned = row(),
			foreign = { ...owned, charge_id: "chg_foreign" };
		charge.refunds = { refund: order === "foreign first" ? [foreign, owned] : [owned, foreign] };
		const r = reader(
			charge,
			[owned],
			[{ method: "GET", path: `/v2/refunds/${owned.id}`, body: owned }],
		);
		const state = await r.fetch();
		expect(state.refundedAmountMinor).toBe(200);
		expect(state.incompleteKind).toBe("gap");
		expect(state.operations?.find((op) => op.id === owned.id)?.requestKey).toBeUndefined();
	});

	it("a list-only pair the charge's refund summary covers is still read row by row", async () => {
		const charge = captured();
		charge.refunds = { summary: { refund_amount: 5, charge_amount: 10.5, refunded_count: 2 } };
		const first = row();
		const second = withOwnKey({ ...row(), id: "re_second", amount: 3 });
		const r = reader(
			charge,
			[first, second],
			[
				{ method: "GET", path: `/v2/refunds/${first.id}`, body: first },
				{ method: "GET", path: `/v2/refunds/${second.id}`, body: second },
			],
		);
		const state = await r.fetch();
		expect([state.refundedAmountMinor, state.incomplete, r.calls.length]).toEqual([
			500,
			undefined,
			4,
		]);
	});

	it("Tap's excess exit carries the sibling pending refund's money and the listed success", async () => {
		const charge = captured();
		delete charge.refunds;
		const excess = { ...row(), id: "re_excess", amount: 11 };
		const pending = { ...row(), id: "re_pending", amount: 4, status: "PENDING" };
		const error = await rejection(
			reader(
				charge,
				[excess, pending],
				[
					{ method: "GET", path: "/v2/refunds/re_pending", body: pending },
					{ method: "GET", path: "/v2/refunds/re_excess", body: excess },
				],
			).fetch(),
		);
		expect(error).toMatchObject({ discrepancy: true });
		expect([...error.refundIds].sort()).toEqual(["re_excess", "re_pending"]);
		expect(money(error).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
			{
				id: "re_excess",
				kind: "refunded",
				amountMinor: 1100,
				state: "succeeded",
				source: "detail",
			},
			{ id: "re_pending", kind: "refunded", amountMinor: 400, state: "pending", source: "detail" },
		]);
	});

	it("Tap's duplicate exit carries both copies' money and the independent listed success", async () => {
		const charge = captured();
		const first = row(),
			other = { ...row(), id: "re_independent", amount: 11 };
		charge.refunds = { refund: [first, first] };
		const error = await rejection(
			reader(
				charge,
				[first, other],
				[{ method: "GET", path: `/v2/refunds/${other.id}`, body: other }],
			).fetch(),
		);
		expect(money(error)).toEqual(
			expect.arrayContaining([
				{ id: first.id, kind: "refunded", amountMinor: 200, state: "succeeded", source: "list" },
				{ id: other.id, kind: "refunded", amountMinor: 1100, state: "succeeded", source: "detail" },
			]),
		);
	});

	it("Tap's uncaptured exit carries an owned embedded success's money, not only its ID", () => {
		const charge = chargeFixture("charge-initiated-sar");
		const embedded = { ...row(), id: "re_owned", amount: 9 };
		charge.refunds = { refund: [embedded] };
		const error = thrown(() => fromTapCharge(charge));
		expect(error.refundIds).toEqual(["re_owned"]);
		expect(money(error)).toEqual([
			{ id: "re_owned", kind: "refunded", amountMinor: 900, state: "succeeded", source: "list" },
		]);
	});

	it.each([
		"foreign first",
		"owned first",
	])("a contested embedded ID is read once and booked once (%s)", async (order) => {
		const charge = captured(),
			owned = row(),
			foreign = { ...owned, charge_id: "chg_foreign" };
		charge.refunds = { refund: order === "foreign first" ? [foreign, owned] : [owned, foreign] };
		const r = reader(
			charge,
			[owned],
			[{ method: "GET", path: `/v2/refunds/${owned.id}`, body: owned }],
		);
		const state = await r.fetch();
		expect(state.operations?.filter((operation) => operation.kind === "refunded")).toHaveLength(1);
		expect(r.calls.filter((call) => call.path === `/v2/refunds/${owned.id}`)).toHaveLength(1);
	});

	it("a contested embedded ID without a consistent read stays withheld whichever copy comes first", async () => {
		for (const order of ["foreign first", "owned first"]) {
			const charge = captured(),
				owned = row(),
				foreign = { ...owned, charge_id: "chg_foreign" };
			charge.refunds = { refund: order === "foreign first" ? [foreign, owned] : [owned, foreign] };
			const state = await reader(charge, [owned]).fetch();
			expect([state.refundedAmountMinor, state.incomplete]).toEqual([0, expect.any(String)]);
		}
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
});

it.each([
	"PENDING",
	"ACCEPTED",
	"FAILED",
	"REJECTED",
	"UNKNOWN",
])("Tap excludes a sibling %s refund from the succeeded total", (status) => {
	const charge = chargeFixture("charge-captured-sar");
	const first = refundFixture("refund-get-sar");
	const sibling = { ...first, id: "re_second", amount: 3, status };
	charge.refunds = { refund: [first, sibling] };
	const state = fromTapCharge(charge, [first, sibling]);
	expect(state.operations?.filter((op) => op.kind === "refunded")).toHaveLength(2);
	checkBalances(state, 1050, 200, 0);
});

it.each([
	"currency",
	"object",
])("an embedded-only refund with a contradictory %s is repairable from its own record", async (field) => {
	const charge = chargeFixture("charge-captured-sar");
	const refund = refundFixture("refund-get-sar");
	charge.refunds = { refund: [{ ...refund, [field]: field === "object" ? "charge" : "KWD" }] };
	const detailPath = `/v2/refunds/${refund.id}`;
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [], has_more: false } },
		{ method: "GET", path: detailPath, body: refund },
	]);
	const provider = tapAdapter([], { fetch: network.fetch }).provider;
	const result = await provider.fetchOrder(charge.id, logs().ctx).catch((error: Error) => error);
	expect([network.calls.filter((call) => call.path === detailPath).length, result]).toEqual([
		1,
		expect.objectContaining({ refundedAmountMinor: 200 }),
	]);
});

it("names an owned withheld sibling on every marked exit, but never a foreign-only one", () => {
	const owned = {
		...refundFixture("refund-get-sar"),
		id: "re_owned_pending",
		amount: 4,
		status: "PENDING",
	};
	const foreign = { ...owned, id: "re_foreign_only", charge_id: "chg_someone_else" };
	const excess = { ...refundFixture("refund-get-sar"), id: "re_excess", amount: 11 };
	const failed = { ...excess, id: "re_failed_sibling", amount: 3, status: "FAILED" };
	const exits = {
		excess: () => {
			const charge = chargeFixture("charge-captured-sar");
			charge.refunds = { refund: [excess, owned, foreign, failed] };
			return charge;
		},
		duplicate: () => {
			const charge = chargeFixture("charge-captured-sar");
			const twice = { ...excess, amount: 1 };
			charge.refunds = { refund: [twice, twice, owned, foreign, failed] };
			return charge;
		},
		uncaptured: () => {
			const charge = chargeFixture("charge-initiated-sar");
			charge.refunds = { refund: [{ ...excess, amount: 1 }, owned, foreign, failed] };
			return charge;
		},
	};
	for (const [exit, build] of Object.entries(exits)) {
		const charge = build();
		let error: unknown;
		try {
			fromTapCharge(charge, [], { withheldRefundIds: new Set([owned.id, foreign.id]) });
		} catch (caught) {
			error = caught;
		}
		expect(error, exit).toMatchObject({ discrepancy: true });
		const marked = error as {
			refundIds: readonly string[];
			evidence: { operation: { id: string } }[];
		};
		expect([...marked.refundIds].sort(), exit).toEqual([excess.id, failed.id, owned.id].sort());
		// The withheld amount is disputed: named, but it carries no money.
		expect(
			marked.evidence.map((entry) => entry.operation.id),
			exit,
		).not.toContain(owned.id);
	}
});

it("keeps a contradictory embedded summary as a named gap when its own read fails", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const good = { ...refundFixture("refund-get-sar"), id: "re_good" };
	const odd = { ...refundFixture("refund-get-sar"), id: "re_odd_summary", currency: "KWD" };
	charge.refunds = { refund: [good, odd] };
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${odd.id}`, status: 404, body: {} },
	]);
	const provider = tapAdapter([], { fetch: network.fetch }).provider;
	const state = await provider.fetchOrder(charge.id, logs().ctx);
	expect(state.refundedAmountMinor).toBe(200);
	expect(state.operations?.map((op) => op.id)).toEqual([charge.id, good.id]);
	expect(state.incomplete).toContain(odd.id);
});

it("reads a refund whose embedded summary contradicts its listed copy's object, then books it", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const refund = refundFixture("refund-get-sar");
	charge.refunds = { refund: [{ ...refund, object: "charge" }] };
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [refund], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${refund.id}`, body: refund },
	]);
	const provider = tapAdapter([], { fetch: network.fetch }).provider;
	const state = await provider.fetchOrder(charge.id, logs().ctx);
	expect([state.refundedAmountMinor, state.incompleteKind]).toEqual([200, "gap"]);
	expect(state.operations?.find((op) => op.id === refund.id)?.requestKey).toBeUndefined();
});

describe("listed siblings, malformed copies and marked excess", () => {
	const charge = () => chargeFixture("charge-captured-sar");

	function row(id: string, amount = 2, status = "REFUNDED"): TapRefund {
		return { ...refundFixture("refund-get-sar"), id, amount, status };
	}

	/** What `run` threw, or a failure when it did not throw. */
	function thrown(run: () => unknown): unknown {
		try {
			run();
		} catch (error) {
			return error;
		}
		throw new Error("expected a throw");
	}

	it.each(["duplicate", "excess"])("a listed-only sibling is named on a marked %s", async (why) => {
		const c = charge();
		const trigger = row("re_trigger", why === "excess" ? 11 : 1);
		c.refunds = { refund: why === "excess" ? [trigger] : [trigger, trigger] };
		const contested = row("re_list_only", 2, "PENDING");
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [contested, { ...contested, amount: 4 }],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(new Error("unavailable"));
		const error = await provider.fetchOrder(c.id, logs().ctx).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(PaymentProviderError);
		const marked = error as PaymentProviderError;
		expect(marked.discrepancy).toBe(true);
		expect(marked.evidence.map((e) => e.operation.id)).not.toContain(contested.id);
		expect(marked.refundIds).toContain(contested.id);
	});

	it("an identifiable listed row establishes ownership even if the embedded copy names another parent", async () => {
		const c = charge();
		const contested = row("re_pending_local", 2, "PENDING");
		const trigger = row("re_excess", 11);
		c.refunds = { refund: [trigger, { ...contested, charge_id: "chg_elsewhere" }] };
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [contested],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(new Error("unavailable"));
		await expect(provider.fetchOrder(c.id, logs().ctx)).rejects.toMatchObject({
			discrepancy: true,
			refundIds: expect.arrayContaining([trigger.id, contested.id]),
		});
	});

	it("a duplicate summary with the wrong object does not establish refund money", async () => {
		const c = charge();
		const real = row("re_twice", 1);
		c.refunds = { refund: [real, { ...real, amount: 9, object: "charge" }] };
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(real);
		const error = await provider.fetchOrder(c.id, logs().ctx).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(PaymentProviderError);
		const marked = error as PaymentProviderError;
		expect(marked.refundIds).toContain(real.id);
		expect(marked.evidence).toContainEqual(
			expect.objectContaining({
				source: "detail",
				operation: expect.objectContaining({ amountMinor: 100 }),
			}),
		);
		expect(marked.evidence.map((e) => e.operation.amountMinor)).not.toContain(900);
	});

	it("a second copy with another amount than the listed copy marks the snapshot incomplete", async () => {
		const c = charge();
		const provider = tapAdapter().provider;
		const listed = row("re_resized", 2, "PENDING");
		const older = row("re_older", 1, "FAILED");
		let firstPages = 0;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
		vi.spyOn(provider.client, "listRefunds").mockImplementation(async (args) => {
			if (args.starting_after) return { refunds: [older], has_more: false };
			firstPages += 1;
			return { refunds: [firstPages === 1 ? listed : { ...listed, amount: 3 }], has_more: true };
		});
		const detail = vi
			.spyOn(provider.client, "retrieveRefund")
			.mockResolvedValue({ ...listed, amount: 3 });
		const state = await provider.fetchOrder(c.id, logs().ctx);
		expect(detail).toHaveBeenCalledTimes(2);
		expect(state.incomplete).toMatch(/re_resized changed between reads/);
		expect(state.incompleteKind).toBe("gap");
		expect(state.operations).toContainEqual(
			expect.objectContaining({ id: listed.id, amountMinor: 300 }),
		);
	});

	it("names a listed-only sibling whose own read failed on a marked excess, with its listed money", async () => {
		const c = charge();
		const trigger = row("re_excess_only", 11);
		c.refunds = { refund: [trigger] };
		const provider = tapAdapter().provider;
		const silent = { ...row("re_mode_unstated", 2, "PENDING"), live_mode: undefined };
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [silent],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(new Error("unavailable"));
		const error = (await provider.fetchOrder(c.id, logs().ctx).catch((e: unknown) => e)) as
			| PaymentProviderError
			| undefined;
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(error?.refundIds).toEqual(expect.arrayContaining([trigger.id, silent.id]));
		expect(error?.evidence.map((e) => e.operation.id)).not.toContain(silent.id);
	});

	it("never names an ID only another charge's copies claim", async () => {
		const c = charge();
		const trigger = row("re_excess_foreign", 11);
		const foreign = { ...row("re_other_charge", 2), charge_id: "chg_elsewhere" };
		c.refunds = { refund: [trigger, foreign] };
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [foreign],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(new Error("unavailable"));
		const error = (await provider.fetchOrder(c.id, logs().ctx).catch((e: unknown) => e)) as
			| PaymentProviderError
			| undefined;
		expect(error?.discrepancy).toBe(true);
		expect(error?.refundIds).toContain(trigger.id);
		expect(error?.refundIds).not.toContain(foreign.id);
	});

	it("conflicting malformed listed copies still raise an excess", async () => {
		const c = charge();
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [row("re_bad/id", 2), row("re_bad/id", 11)],
			has_more: false,
		});
		await expect(provider.fetchOrder(c.id, logs().ctx)).rejects.toMatchObject({
			discrepancy: true,
			refundIds: [],
		});
	});

	it("a malformed ID the charge itself embeds is counted once, from the entry", async () => {
		const c = charge();
		const bad = row("re_bad/id", 2);
		c.refunds = { refund: [bad] };
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(c);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [bad], has_more: false });
		const state = await provider.fetchOrder(c.id, logs().ctx);
		expect(state.refundedAmountMinor).toBe(200);
		expect(state.incomplete).toMatch(/1 embedded refund withheld/);
		expect(state.incomplete).not.toMatch(/listed refund/);
	});

	it("a marked Tap exit on an uncaptured charge carries what an unreadable embedded entry claims", () => {
		const c = chargeFixture("charge-initiated-sar");
		c.refunds = {
			refund: [{ id: "re_bad/id", amount: 2, currency: "SAR", status: "REFUNDED" }],
		};
		const error = thrown(() => fromTapCharge(c));
		expect(error).toMatchObject({ discrepancy: true, unexplained: { refundMinor: 200 } });
		// Never also as evidence or a name: the money is counted once.
		expect((error as PaymentProviderError).evidence).toEqual([]);
		expect((error as PaymentProviderError).refundIds).toEqual([]);
	});
});

describe("unnamed and malformed successes", () => {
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

	it.each([
		false,
		true,
	])("marks the snapshot incomplete when the charge refund summary exceeds identified operations (list down: %s)", async (down) => {
		const { charge, provider } = setup();
		charge.refunds = {
			summary: {
				charge_amount: 10.5,
				refund_amount: 4,
				refunded_count: 2,
				remaing_amount: 6.5,
				remaing_percentage: 61.9,
			},
		};
		const list = vi.spyOn(provider.client, "listRefunds");
		if (down) list.mockRejectedValue(new Error("temporarily unavailable"));
		else list.mockResolvedValue({ refunds: [row("re_one")], has_more: false });
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(row("re_one"));
		const state = await provider.fetchOrder(charge.id, ctx);
		expect(snapshotMoney(state)).toMatchObject({
			complete: false,
			refundedMinor: down ? 0 : 200,
			listedRefundedMinor: down ? 0 : 200,
			unexplainedRefundedMinor: 0,
		});
		expect(state.incomplete).toMatch(/refund summary reports more refunded/);
		// A summary the identified refunds already reach changes nothing.
		charge.refunds = {
			summary: { charge_amount: 10.5, refund_amount: 2, refunded_count: 1, remaing_amount: 8.5 },
		};
		list.mockResolvedValue({ refunds: [row("re_one")], has_more: false });
		expect((await provider.fetchOrder(charge.id, ctx)).incomplete).toBeUndefined();
	});

	it.each([
		"failed first",
		"small first",
	])("Tap keeps the largest valid unnamed embedded success (%s)", async (scenario) => {
		const { charge, provider } = setup();
		const id = "re_invalid/id";
		charge.refunds = {
			refund: [row(id, 1, scenario === "failed first" ? "FAILED" : "REFUNDED"), row(id, 4)],
		};
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
		await expect(provider.fetchOrder(charge.id, ctx)).rejects.toMatchObject({
			discrepancy: true,
			refundIds: [],
			evidence: [],
			unexplained: { refundMinor: 400 },
		});
	});

	it("malformed embedded and listed copies keep a single attributable successful claim", async () => {
		const { charge, provider } = setup();
		const id = "re_unreadable/id";
		charge.refunds = { refund: [row(id, 2, "PENDING")] };
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [row(id, 2)],
			has_more: false,
		});
		const observed = await provider.fetchOrder(charge.id, ctx);
		expect(snapshotMoney(observed)).toMatchObject({
			complete: false,
			listedRefundedMinor: 0,
			unexplainedRefundedMinor: 200,
		});
	});
});

describe("two-page orders and head rechecks", () => {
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

	it("a stable two-page Tap order completes after a partial key lookup", async () => {
		const rows = Array.from({ length: 51 }, (_, i) =>
			row(i, i === 1 || i === 50 ? "REFUNDED" : "FAILED"),
		);
		const { provider } = tap([]);
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
		const list = vi
			.spyOn(provider.client, "listRefunds")
			.mockImplementation(async ({ starting_after }) =>
				starting_after
					? { refunds: rows.slice(50), has_more: false }
					: { refunds: rows.slice(0, 50), has_more: true },
			);
		vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
			row(Number(String(id).replace("re_fixture_", ""))),
		);
		const known = knownFailures(rows);
		const lookup = await provider.findRefund(charge.id, request, known);
		expect(lookup).toMatchObject({
			status: "found",
			order: { providerOrderId: charge.id, refundedAmountMinor: 200 },
		});
		expect(lookup.order?.incomplete).toBeTruthy();
		for (let i = 0; i < 2; i++) {
			const state = await provider.fetchOrder(charge.id, known);
			expect(snapshotMoney(state)).toMatchObject({
				complete: true,
				refundedMinor: 200,
				unexplainedRefundedMinor: 0,
				unexplainedVoidedMinor: 0,
			});
			expect(new Set(state.operations?.map((op) => op.id)).size).toBe(52);
		}
		expect(list).toHaveBeenCalledTimes(9);
	});

	it("books a settled sibling first visible on the head recheck", async () => {
		const rows = Array.from({ length: 51 }, (_, i) => row(i, i === 50 ? "REFUNDED" : "FAILED"));
		const fresh = { ...row(51), created: String(Number(rows[0]?.created) + 1) };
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
			{
				method: "POST",
				path: refundList,
				body: { refunds: [fresh, ...rows.slice(0, 49)], has_more: true },
			},
			{ method: "GET", path: "/v2/refunds/re_fixture_50", body: row(50) },
			{ method: "GET", path: "/v2/refunds/re_fixture_51", body: fresh },
		]);
		const seen = await provider.fetchOrder(charge.id, knownFailures(rows));
		expect(seen.incomplete).toBeTruthy();
		expect(seen.refundedAmountMinor).toBe(200);
		expect(seen.operations?.some((op) => op.id === fresh.id)).toBe(true);
	});
});

it("drops a disputed creation time even when the refund also moves forward", async () => {
	const ctx = logs().ctx;
	/** A fixture value the test relies on. */
	function must<T>(value: T | null | undefined): T {
		if (value === null || value === undefined) throw new Error("expected a fixture value");
		return value;
	}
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

	const first = Array.from({ length: 50 }, (_, i) => row(i, i === 0 ? "ACCEPTED" : "FAILED"));
	const repeat = [
		{ ...must(first[0]), status: "REFUNDED", created: String(Number(first[0]?.created) + 1) },
		...first.slice(1),
	];
	const provider = pages(first, repeat);
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({ ...must(repeat[0]) });
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.operations?.find((op) => op.id === first[0]?.id)).not.toHaveProperty("createdAt");
});

describe("opposite terminal copies when detail fails", () => {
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

	it("reserves a same-amount list-only refund with opposing terminal copies when detail fails", async () => {
		const adapter = tap();
		const first = Array.from({ length: 50 }, (_, i) => row(i));
		vi.spyOn(adapter.client, "listRefunds")
			.mockResolvedValueOnce({ refunds: first, has_more: true })
			.mockResolvedValueOnce({ refunds: [row(50)], has_more: false })
			.mockResolvedValueOnce({ refunds: [row(0, "REFUNDED"), ...first.slice(1)], has_more: true });
		vi.spyOn(adapter.client, "retrieveRefund").mockRejectedValue(timeoutError());
		const order = await adapter.fetchOrder(charge.id, ctx);
		expect(order.operations?.some((op) => op.id === row(0).id)).toBe(false);
		expect(order.refundedAmountMinor).toBe(100);
		expect(order.incompleteKind).toBe("gap");
	});

	it("reserves an opposite final detail even when the same ID was previously read as a success", async () => {
		const adapter = tap();
		const listed = row(1, "REFUNDED");
		vi.mocked(adapter.client.retrieveCharge).mockResolvedValue({
			...charge,
			refunds: { refund: [{ ...listed, status: "PENDING" }] },
		});
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
			refunds: [listed],
			has_more: false,
		});
		vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue({ ...listed, status: "FAILED" });
		const order = await adapter.fetchOrder(charge.id, ctx);
		expect(order.incompleteKind).toBe("gap");
		expect(order.operations).toContainEqual(
			expect.objectContaining({ id: listed.id, state: "pending", amountMinor: 100 }),
		);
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

	it("reserves an embedded refund whose listed copies show opposite final states", async () => {
		const adapter = tapAdapter().provider;
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [{ ...row(1), status: "PENDING" }] },
		});
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
			refunds: [row(1, "REFUNDED"), row(1, "FAILED")],
			has_more: false,
		});
		vi.spyOn(adapter.client, "retrieveRefund").mockRejectedValue(timeoutError());
		const order = await adapter.fetchOrder(charge.id, ctx);
		expect(order.operations).toContainEqual(
			expect.objectContaining({ id: row(1).id, state: "pending", amountMinor: 100 }),
		);
		expect(order.refundedAmountMinor).toBe(0);
		expect(order.incompleteKind).toBe("gap");
	});
});

it.each([
	["review-store", charge2.id, true],
	["review-store", "chg_other", false],
	["other-store", charge2.id, false],
] as const)("checks refund owner %s and charge %s", async (merchant, parent, accepted) => {
	const body = { ...own, charge_id: parent, merchant: { id: merchant } };
	const read = tap2(body).fetchRefund(charge2.id, own.id, ctx2);
	if (accepted) await expect(read).resolves.toMatchObject({ id: own.id, amountMinor: 100 });
	else
		expect(
			await read.then(
				() => false,
				() => true,
			),
		).toBe(true);
});

it("rechecks a known refund when its only listed copy belongs to another charge", async () => {
	const adapter = tap2();
	vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge2);
	vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
		refunds: [{ ...own, charge_id: "chg_other" }],
		has_more: false,
	});
	const knownRefunds = new Map([[own.id, { amountMinor: 100, state: "succeeded" as const }]]);
	const order = await adapter.fetchOrder(charge2.id, { ...ctx2, knownRefunds });
	expect(order.incompleteKind === "gap" || order.refundedAmountMinor === 100).toBe(true);
});

it.each([
	1, 2,
])("preserves an opposed list-only success of SAR %i when its detail is unavailable", async (amount) => {
	const adapter = tap2();
	vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge2);
	const failed = { ...own, status: "FAILED" };
	const succeeded = { ...own, amount, status: "REFUNDED" };
	vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
		refunds: [failed, succeeded],
		has_more: false,
	});
	vi.spyOn(adapter.client, "retrieveRefund").mockRejectedValue(timeoutError());
	const order = await adapter.fetchOrder(charge2.id, ctx2);
	expect(order.incompleteKind).toBe("gap");
	expect(order.operations?.some((op) => op.id === own.id)).toBe(false);
	expect(order.refundedAmountMinor).toBe(100 * amount);
});

it("blocks duplicate embedded finals and carries the successful copy as evidence", async () => {
	const adapter = tap2();
	vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
		...charge2,
		refunds: {
			refund: [
				{ ...own, status: "FAILED" },
				{ ...own, status: "REFUNDED" },
			],
		},
	});
	vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	vi.spyOn(adapter.client, "retrieveRefund").mockRejectedValue(timeoutError());
	await expect(adapter.fetchOrder(charge2.id, ctx2)).rejects.toMatchObject({
		discrepancy: true,
		refundIds: expect.arrayContaining([own.id]),
		evidence: expect.arrayContaining([
			expect.objectContaining({
				operation: expect.objectContaining({ id: own.id, amountMinor: 100, state: "succeeded" }),
			}),
		]),
	});
});

describe("Tap merchant ownership", () => {
	function tapWith(routes: Parameters<typeof fakeFetch>[0], merchantId?: string) {
		return tapAdapter(routes, { ...(merchantId === undefined ? {} : { merchantId }) }).provider;
	}
	const foreign = { ...own, merchant: { id: "other-store" } };
	const { merchant: _merchant, ...unstated } = own;

	it("refuses another merchant's refund as an identity refusal (foreign)", async () => {
		const error = await tap2(foreign)
			.fetchRefund(charge2.id, own.id, ctx2)
			.catch((e: unknown) => e);
		expect(isIdentityRefusal(error)).toBe(true);
	});

	it("keeps the old behaviour without a configured merchant", async () => {
		const adapter = tapWith([{ method: "GET", path: `/v2/refunds/${own.id}`, body: foreign }]);
		await expect(adapter.fetchRefund(charge2.id, own.id, ctx2)).resolves.toMatchObject({
			id: own.id,
			amountMinor: 100,
		});
	});

	it("proves a refund that states no merchant through its verified charge", async () => {
		const adapter = tapWith(
			[
				{ method: "GET", path: `/v2/refunds/${own.id}`, body: unstated },
				{ method: "GET", path: `/v2/charges/${charge2.id}`, body: charge2 },
			],
			"review-store",
		);
		await expect(adapter.fetchRefund(charge2.id, own.id, ctx2)).resolves.toMatchObject({
			id: own.id,
		});
	});

	it("refuses an unstated refund whose charge belongs to another merchant (foreign)", async () => {
		const adapter = tapWith(
			[
				{ method: "GET", path: `/v2/refunds/${own.id}`, body: unstated },
				{
					method: "GET",
					path: `/v2/charges/${charge2.id}`,
					body: { ...charge2, merchant: { id: "other-store" } },
				},
			],
			"review-store",
		);
		const error = await adapter.fetchRefund(charge2.id, own.id, ctx2).catch((e: unknown) => e);
		expect(isIdentityRefusal(error)).toBe(true);
	});

	it("reports an unstated refund unreadable when its charge cannot be read", async () => {
		const adapter = tapWith(
			[
				{ method: "GET", path: `/v2/refunds/${own.id}`, body: unstated },
				{ method: "GET", path: `/v2/charges/${charge2.id}`, error: timeoutError() },
			],
			"review-store",
		);
		const error = await adapter.fetchRefund(charge2.id, own.id, ctx2).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Error);
		expect(isIdentityRefusal(error)).toBe(false);
	});

	it("refuses an order read of another merchant's charge", async () => {
		const adapter = tap2();
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
			...charge2,
			merchant: { id: "other-store" },
		});
		const error = await adapter.fetchOrder(charge2.id, ctx2).catch((e: unknown) => e);
		expect(isIdentityRefusal(error)).toBe(true);
	});

	it("ignores a listed row of this charge that reports another merchant, with a gap", async () => {
		const adapter = tap2();
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge2);
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
			refunds: [foreign],
			has_more: false,
		});
		vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue(foreign);
		const order = await adapter.fetchOrder(charge2.id, ctx2);
		expect(order.refundedAmountMinor).toBe(0);
		expect(order.operations?.some((op) => op.id === own.id)).toBe(false);
		expect(order.incompleteKind).toBe("gap");
	});

	it("keeps a recovery search inconclusive on a keyed row of another merchant", async () => {
		const adapter = tap2();
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge2);
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
			refunds: [foreign],
			has_more: false,
		});
		vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue(foreign);
		const lookup = await adapter.findRefund(
			charge2.id,
			{
				idempotencyKey: String(own.reference?.idempotent),
				amountMinor: 100,
				currency: "SAR",
			},
			ctx2,
		);
		expect(lookup.status).toBe("inconclusive");
	});
});

describe("Tap opposite finals", () => {
	it("reserves the claim without keys when the copies disagree on them", async () => {
		const adapter = tap2();
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge2);
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
			refunds: [
				{ ...own, status: "FAILED" },
				{ ...own, amount: 2, status: "REFUNDED", reference: { idempotent: "another-key" } },
			],
			has_more: false,
		});
		vi.spyOn(adapter.client, "retrieveRefund").mockRejectedValue(timeoutError());
		const knownRefunds = new Map([[own.id, { state: "pending" as const, amountMinor: 100 }]]);
		const order = await adapter.fetchOrder(charge2.id, { ...ctx2, knownRefunds });
		const [booked] = order.operations?.filter((op) => op.id === own.id) ?? [];
		expect(booked).toMatchObject({ amountMinor: 200, state: "pending", disputed: true });
		expect(booked?.requestKey).toBeUndefined();
		expect(order.incompleteKind).toBe("gap");
	});
});

describe("ownership and opposed refunds across pages", () => {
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
		"store-A",
		"store-B",
	])("applies embedded refund ownership during checkout replay for %s", async (store) => {
		const replay = chargeFixture("charge-idempotent-replay-captured");
		const entries = replay.refunds?.refund ?? [];
		expect(entries.length).toBeGreaterThan(0);
		const body = {
			...replay,
			merchant: parent.merchant,
			refunds: {
				...replay.refunds,
				refund: entries.map((e) => ({ ...e, merchant: { id: store } })),
			},
		};
		const { provider } = adapter([{ method: "POST", path: "/v2/charges", body }]);
		const result = await provider.createCheckout(checkoutInput(), ctx);
		expect(result.order?.operations?.some((op) => op.kind === "refunded")).toBe(
			store === "store-A",
		);
	});

	it.each([
		1, 2,
	])("reserves an embedded failure opposed by a listed SAR %i success after an unavailable detail", async (amount) => {
		const charge = { ...parent, refunds: { refund: [{ ...embedded, status: "FAILED" }] } };
		const { provider } = adapter([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { refunds: [{ ...row, amount }], has_more: false },
			},
			{
				method: "GET",
				path: `/v2/refunds/${row.id}`,
				status: 400,
				body: tapError("1160", "Refund id not found"),
			},
		]);
		const result = await provider.fetchOrder(charge.id, ctx);
		expect(result.incompleteKind).toBe("gap");
		expect(result.operations?.filter((op) => op.id === row.id)).toMatchObject([
			{ amountMinor: amount * 100, state: "pending", disputed: true },
		]);
	});

	it("checks ownership changes on the repeated first list page", async () => {
		const { provider } = adapter([]);
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
			...parent,
			refunds: { refund: [embedded] },
		});
		vi.spyOn(provider.client, "listRefunds")
			.mockResolvedValueOnce({ refunds: [row], has_more: true })
			.mockResolvedValueOnce({ refunds: [], has_more: false })
			.mockResolvedValueOnce({
				refunds: [{ ...row, merchant: { id: "store-B" } }],
				has_more: true,
			});
		const detail = vi
			.spyOn(provider.client, "retrieveRefund")
			.mockRejectedValue(new Error("unavailable"));
		const result = await provider.fetchOrder(parent.id, ctx);
		expect([result.incompleteKind, detail.mock.calls.length]).toEqual(["gap", 1]);
	});

	it("removes conflicting request keys from an opposed refund confirmed under a different key", async () => {
		const { provider } = adapter([]);
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(parent);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [
				{ ...row, amount: 2, reference: { idempotent: "key-a" } },
				{ ...row, status: "FAILED", reference: { idempotent: "key-b" } },
			],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({
			...row,
			status: "FAILED",
			reference: { idempotent: "key-b" },
		});
		const read = await provider.fetchOrder(parent.id, ctx);
		const booked = read.operations?.find((op) => op.id === row.id);
		expect(booked).toMatchObject({ state: "pending", amountMinor: 200, disputed: true });
		expect(booked?.requestKey).toBeUndefined();
	});
});

describe("foreign merchants and contradictory listed IDs", () => {
	const ctx = logs().ctx;

	const charge = { ...chargeFixture("charge-captured-sar"), merchant: { id: "our-store" } };

	const receipt = {
		...refundFixture("refund-get-sar"),
		amount: 1,
		charge_id: charge.id,
		merchant: charge.merchant,
	};

	function tap(rows: (typeof receipt)[], parent = charge) {
		return tapReads({
			charge: parent,
			rows,
			merchantId: charge.merchant.id,
			detailError: new Error("detail unavailable"),
		});
	}

	it.each([
		"REFUNDED",
		"PENDING",
		"FAILED",
	])("withholds an ordinary new %s ID without detail", async (status) => {
		const { provider, detail } = tap([{ ...receipt, status }]);
		const order = await provider.fetchOrder(charge.id, ctx);
		expect(order.incompleteKind).toBe("gap");
		expect(order.operations?.some((op) => op.id === receipt.id)).toBe(false);
		expect(detail).toHaveBeenCalledTimes(1);
	});

	it("rotates listed IDs whose contradictory copies require detail", async () => {
		const rows = Array.from({ length: 26 }, (_, i) => ({
			...receipt,
			id: `re_conflict_${String(i).padStart(2, "0")}`,
			amount: 0.01,
		}));
		const { provider, detail } = tap(rows);
		const list = vi.mocked(provider.client.listRefunds);
		let page = 0;
		list.mockImplementation(async () => {
			switch (page++ % 3) {
				case 0:
					return { refunds: rows, has_more: true };
				case 1:
					return { refunds: [], has_more: false };
				default:
					return { refunds: rows.map((row) => ({ ...row, amount: 0.02 })), has_more: true };
			}
		});
		const last = rows.at(-1);
		if (!last) throw new Error("missing tail refund");
		detail.mockImplementation(async (id) => {
			if (id === last.id) return last;
			throw new Error("unavailable");
		});
		for (let pass = 0; pass < 2; pass++) await provider.fetchOrder(charge.id, ctx);
		expect(detail).toHaveBeenCalledWith(last.id);
	});

	it("excludes another merchant's malformed listed ID from the refunded total", async () => {
		const { provider } = tap([{ ...receipt, id: "re_bad id", merchant: { id: "other-store" } }]);
		const order = await provider.fetchOrder(charge.id, ctx);
		expect(order.refundedAmountMinor).toBe(0);
	});

	it("does not attach the detail's key to a success reported only under another key", async () => {
		const { provider, detail } = tap([{ ...receipt, reference: { idempotent: "first-request" } }]);
		detail.mockResolvedValue({
			...receipt,
			status: "PENDING",
			reference: { idempotent: "second-request" },
		});
		const order = await provider.fetchOrder(charge.id, ctx);
		const operation = order.operations?.find((op) => op.id === receipt.id);
		expect(operation?.state === "succeeded" && operation.requestKey === "second-request").toBe(
			false,
		);
	});

	it("retains an embedded ID's disputed amount when the list includes an unrelated merchant copy", async () => {
		const other = { ...receipt, merchant: { id: "other-store" }, amount: 3 };
		const { provider } = tap([receipt, other], {
			...charge,
			refunds: { refund: [{ ...receipt, status: "FAILED" }] },
		});
		const order = await provider.fetchOrder(charge.id, ctx);
		expect(order.incompleteKind).toBe("gap");
		expect(order.operations?.filter((op) => op.id === receipt.id)).toMatchObject([
			{ disputed: true, state: "pending", amountMinor: 100 },
		]);
	});

	it.each([
		["REFUNDED", "succeeded"],
		["PENDING", "pending"],
		["FAILED", "failed"],
	] as const)("skips an exact booked %s list-only entry but checks a changed amount", async (status, state) => {
		const { provider, detail } = tap([{ ...receipt, status }]);
		const knownRefunds = new Map([[receipt.id, { state, amountMinor: 100 }]]);
		const known = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(detail).not.toHaveBeenCalled();
		expect(known.operations?.find((op) => op.id === receipt.id)).toMatchObject({
			state,
			amountMinor: 100,
		});
		knownRefunds.set(receipt.id, { state, amountMinor: 50 });
		const changed = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(detail).toHaveBeenCalledTimes(1);
		expect(changed.incompleteKind).toBe("gap");
	});

	it("treats numeric and padded decimal merchant IDs as the same owner on the repeated head", async () => {
		const provider = tapAdapter([], { merchantId: " 42 " }).provider;
		const listed = { ...receipt, merchant: { id: 42 } };
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
			...charge,
			merchant: { id: "42" },
			refunds: { refund: [listed] },
		});
		vi.spyOn(provider.client, "listRefunds")
			.mockResolvedValueOnce({ refunds: [listed], has_more: true })
			.mockResolvedValueOnce({ refunds: [], has_more: false })
			.mockResolvedValueOnce({
				refunds: [{ ...listed, merchant: { id: " 42 " } }],
				has_more: true,
			});
		const detail = vi.spyOn(provider.client, "retrieveRefund");
		const order = await provider.fetchOrder(charge.id, ctx);
		expect(order.refundedAmountMinor).toBe(100);
		expect(order.incompleteKind).toBeUndefined();
		expect(detail).not.toHaveBeenCalled();
	});
});

describe("foreign and currency-contradicting copies", () => {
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

	it("keeps that same hold when the only embedded copy is foreign", async () => {
		const parent = { ...charge, refunds: { refund: [{ ...failed, merchant: { id: "foreign" } }] } };
		const { provider } = tap([row, failed], parent);
		const order = await provider.fetchOrder(charge.id, ctx);
		expect(order.operations?.filter((op) => op.kind === "refunded")).toEqual([]);
		expect(snapshotMoney(order).unexplainedRefundedMinor).toBe(100);
	});

	it("keeps a currency-contradicting embedded entry from identifying an opposed claim", async () => {
		const { provider } = tap([row, failed], {
			...charge,
			refunds: { refund: [{ ...row, currency: "KWD" }] },
		});
		const order = await provider.fetchOrder(charge.id, ctx);
		expect(order.operations?.filter((op) => op.kind === "refunded")).toEqual([]);
		expect(snapshotMoney(order).unexplainedRefundedMinor).toBe(100);
	});

	it("rotates contested IDs even when the first copy matches the booked amount and state", async () => {
		const rows = Array.from({ length: 26 }, (_, i) => ({
			...row,
			amount: 0.01,
			id: `re_${i.toString().padStart(2, "0")}`,
		}));
		const { provider, detail } = tap(rows);
		let page = 0;
		vi.mocked(provider.client.listRefunds).mockImplementation(async () => {
			switch (page++ % 3) {
				case 0:
					return { refunds: rows, has_more: true };
				case 1:
					return { refunds: [], has_more: false };
				default:
					return { refunds: rows.map((r) => ({ ...r, status: "PENDING" })), has_more: true };
			}
		});
		const last = rows.at(-1);
		if (!last) throw new Error("missing tail fixture");
		detail.mockImplementation(async (id) => {
			if (id === last.id) return last;
			throw new Error("offline");
		});
		const knownRefunds = new Map(
			rows.map((r) => [r.id, { state: "succeeded" as const, amountMinor: 1 }]),
		);
		for (let pass = 0; pass < 2; pass++)
			await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(detail).toHaveBeenCalledWith(last.id);
	});

	it("withholds a request key when a terminal embedded copy alone supplies the final state", async () => {
		const embedded = {
			id: row.id,
			amount: 1,
			currency: "SAR",
			status: "REFUNDED",
			reference: { idempotent: "original-request" },
		};
		const pending = { ...row, status: "PENDING", reference: { idempotent: "new-request" } };
		const { provider, detail } = tap([pending], { ...charge, refunds: { refund: [embedded] } });
		detail.mockResolvedValue(pending);
		const lookup = await provider.findRefund(
			charge.id,
			{ idempotencyKey: "new-request", currency: "SAR", amountMinor: 100 },
			ctx,
		);
		expect(lookup.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
		expect(lookup.status).toBe("inconclusive");
	});
});

describe("keys withheld from final-state disputes", () => {
	/** The value, or a thrown error when a fixture lacks it. */
	function fail(message: string): never {
		throw new Error(message);
	}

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

	it("withholds the listed key when only the embedded state is final and the detail read fails", async () => {
		const { provider } = tap([{ ...row, status: "PENDING" }], {
			...charge,
			refunds: { refund: [summary] },
		});
		const order = await provider.fetchOrder(charge.id, ctx);
		const refund = order.operations?.find((op) => op.id === row.id);
		expect(refund?.state).toBe("succeeded");
		expect(refund?.requestKey).toBeUndefined();
	});

	it("withholds the disputed key when the only embedded success opposes the full failure", async () => {
		const failed = { ...row, status: "FAILED" };
		const { provider, detail } = tap([failed], { ...charge, refunds: { refund: [summary] } });
		detail.mockResolvedValue(failed);
		const order = await provider.fetchOrder(charge.id, ctx);
		const refund = order.operations?.find((op) => op.id === row.id);
		expect(refund?.disputed).toBe(true);
		expect(refund?.requestKey).toBeUndefined();
	});

	it("checks a repeated page for a keyed row that changed its parent", async () => {
		const second = { ...row, id: "re_second", reference: { idempotent: "other" } };
		const moved = { ...second, charge_id: "chg_other", reference: row.reference };
		const { provider, detail } = tap([]);
		vi.mocked(provider.client.listRefunds)
			.mockResolvedValueOnce({ refunds: [row, second], has_more: true })
			.mockResolvedValueOnce({ refunds: [], has_more: false })
			.mockResolvedValueOnce({ refunds: [row, moved], has_more: true });
		detail.mockImplementation(async (id) => {
			if (id === row.id) return row;
			throw new Error("offline");
		});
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

	it("rotates known listed IDs whose embedded state disagrees", async () => {
		const rows = Array.from({ length: 26 }, (_, i) => ({
			...row,
			id: `re_${String(i).padStart(2, "0")}`,
			amount: 0.01,
			status: "REFUNDED",
		}));
		const { provider, detail } = tap(rows, {
			...charge,
			refunds: { refund: rows.map((r) => ({ ...r, status: "PENDING" })) },
		});
		const last = rows.at(-1) ?? fail("no rows");
		detail.mockImplementation(async (id) => {
			if (id === last.id) return { ...last, status: "FAILED" };
			throw new Error("offline");
		});
		const knownRefunds = new Map(
			rows.map((r) => [r.id, { amountMinor: 1, state: "succeeded" as const }]),
		);
		for (let i = 0; i < 3; i++) await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(detail.mock.calls.some(([id]) => id === last.id)).toBe(true);
	});

	it("rotates embedded-only contested IDs across passes", async () => {
		const entries = Array.from({ length: 26 }, (_, i) => ({
			...summary,
			id: `re_${String(i).padStart(2, "0")}`,
			amount: 0.01,
			currency: "KWD",
		}));
		const { provider, detail } = tap([], { ...charge, refunds: { refund: entries } });
		const last = entries.at(-1) ?? fail("no entries");
		detail.mockImplementation(async (id) => {
			if (id === last.id) return { ...row, id, amount: 0.01 };
			throw new Error("offline");
		});
		for (let i = 0; i < 3; i++) await provider.fetchOrder(charge.id, ctx);
		expect(detail.mock.calls.some(([id]) => id === last.id)).toBe(true);
	});
});

describe("contested IDs across warm passes", () => {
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

	it("gives listed, embedded-contested, and omitted-known IDs a read within two warm passes", async () => {
		const ids = Array.from({ length: 42 }, (_, i) => `re_review${String(i).padStart(2, "0")}`);
		const rows = ids.filter((_, i) => i % 3 === 0).map((id) => ({ ...row, id, amount: 0.01 }));
		const embedded = ids
			.filter((_, i) => i % 3 === 1)
			.reverse()
			.map((id) => ({ ...summary, id, amount: 0.01, currency: "KWD" }));
		const knownRefunds = new Map(
			ids
				.filter((_, i) => i % 3 === 2)
				.map((id) => [id, { amountMinor: 1, state: "pending" as const }]),
		);
		const { provider, details } = tap(rows, embedded);
		for (let i = 0; i < 2; i++) {
			const before = details.mock.calls.length;
			await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
			expect(details.mock.calls.length - before).toBe(25);
		}
		expect(new Set(details.mock.calls.map(([id]) => id))).toEqual(new Set(ids));
	});

	it("treats a keyless charge summary as neutral when it includes its actual charge_id", async () => {
		const pending = { ...row, status: "PENDING" };
		for (const parent of [{}, { charge_id: charge.id }]) {
			const { provider, details } = tap([pending], [{ ...summary, ...parent }]);
			details.mockResolvedValue(pending);
			const result = await provider.findRefund(charge.id, request, ctx);
			expect(result).toMatchObject({
				status: "found",
				operation: { state: "succeeded", amountMinor: 100 },
			});
		}
	});
});

describe("native claimants and shared request keys", () => {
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

	it("names both native claimants even when the warning after the second detail aborts discovery", async () => {
		const { provider, detail } = tap([row, other], [row, { ...other, status: "PENDING" }]);
		detail.mockImplementation(async (id) => (id === row.id ? row : second));
		const warn = vi.fn().mockImplementationOnce(() => {
			throw new Error("logger offline");
		});
		const result = await provider.findRefund(charge.id, request, {
			...ctx,
			logger: { ...ctx.logger, warn },
		});
		expect(result.status).toBe("inconclusive");
		if (result.status === "inconclusive") {
			expect(result.reason).toContain(row.id);
			expect(result.reason).toContain(second.id);
		}
	});

	it("strips the shared request key from evidence when excess refunds make mapping throw", async () => {
		const { provider } = tap([row, second].map((refund) => ({ ...refund, amount: 7 })));
		const error = await provider.fetchOrder(charge.id, ctx).catch((e) => e);
		expect(error.discrepancy).toBe(true);
		const refunds = error.evidence.map(
			(e: { operation: { id: string; requestKey?: string } }) => e.operation,
		);
		expect(refunds.map((op: { id: string }) => op.id).sort()).toEqual([row.id, second.id].sort());
		for (const refund of refunds) expect(refund.requestKey).toBeUndefined();
	});

	it("withholds a key on an ordinary refresh until the unverified sibling that states it is read", async () => {
		const { provider, detail } = tap([row, { ...second, currency: "KWD" }], [row]);
		detail.mockImplementation(async (id) => {
			if (id === second.id) throw new Error("detail temporarily unavailable");
			return row;
		});
		const doubted = await provider.fetchOrder(charge.id, ctx);
		expect(doubted).toMatchObject({ incompleteKind: "gap", refundedAmountMinor: 100 });
		expect(doubted.incomplete).toContain(row.id);
		const kept = doubted.operations?.filter((op) => op.kind === "refunded");
		expect(kept).toEqual([expect.objectContaining({ id: row.id, amountMinor: 100 })]);
		expect(kept?.[0]?.requestKey).toBeUndefined();

		detail.mockImplementation(async (id) => (id === second.id ? other : row));
		const settled = await provider.fetchOrder(charge.id, ctx);
		const refunds = settled.operations?.filter((op) => op.kind === "refunded");
		expect(settled.incompleteKind).toBe("gap");
		expect(refunds?.map((op) => op.id).sort()).toEqual([row.id, second.id].sort());
		for (const op of refunds ?? []) expect(op.requestKey).toBeUndefined();
	});
});

describe("unread suspects and foreign rows", () => {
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

	it("reads an unread list-only suspect once on ordinary refresh and withholds its key", async () => {
		const { provider, detail } = tap([row, { ...sibling, currency: "KWD" }], [row]);
		detail.mockRejectedValue(new Error("temporarily unavailable"));
		const order = await provider.fetchOrder(charge.id, ctx);
		expect(order.refundedAmountMinor).toBe(100);
		expect(order.incompleteKind).toBe("gap");
		expect(order.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
		expect(detail.mock.calls).toEqual([[sibling.id]]);
	});

	it("excludes an explicitly foreign list row from ordinary bookings and exposes the search gap", async () => {
		const { provider } = tap([row, { ...sibling, charge_id: "chg_elsewhere" }], [row]);
		const order = await provider.fetchOrder(charge.id, ctx);
		expect(order.refundedAmountMinor).toBe(100);
		expect(order.operations?.filter((op) => op.kind === "refunded").map((op) => op.id)).toEqual([
			row.id,
		]);
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(result).toMatchObject({
			status: "inconclusive",
			reason: expect.stringContaining("another charge"),
		});
		expect(result.order?.refundedAmountMinor).toBe(100);
	});
});

describe("charge entries and repeated pages", () => {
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
		const reads = tapReads({ charge, entries, rows });
		reads.detail.mockImplementation(async (id) => (id === row.id ? row : other));
		return { ...reads, find: () => reads.provider.findRefund(charge.id, request, ctx) };
	}

	it("retains a conflicting first charge entry when the charge is read again", async () => {
		const { get, find } = fixture([], [row, other]);
		get.mockResolvedValueOnce({
			...charge,
			status: "INITIATED",
			refunds: { refund: [{ ...other, reference: row.reference }] },
		});
		const answer = await find();
		expect(get).toHaveBeenCalledTimes(2);
		expect(answer.status).toBe("inconclusive");
		expect(answer.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
	});

	it("withholds attribution on repeated pages across parent and currency summary shapes", async () => {
		const { charge_id: _parent, ...summary } = other;
		for (const parent of [undefined, charge.id, "chg_foreign"]) {
			for (const currency of ["KWD", "SAR"]) {
				for (const fails of [false, true]) {
					const entry = {
						...summary,
						...(parent ? { charge_id: parent } : {}),
						currency,
						amount: currency === "KWD" ? 0.1 : 1,
					};
					const { list, find, detail } = fixture([row, entry], [row]);
					list.mockResolvedValueOnce({ refunds: [row], has_more: true }).mockResolvedValue({
						refunds: [row, { ...other, charge_id: "chg_foreign", reference: row.reference }],
						has_more: false,
					});
					if (fails) detail.mockRejectedValue(new Error("detail unavailable"));
					const answer = await find();
					expect(answer.status).toBe("inconclusive");
					expect(
						answer.order?.operations?.find((op) => op.id === row.id)?.requestKey,
					).toBeUndefined();
					const ops = answer.order?.operations?.filter((op) => op.kind === "refunded") ?? [];
					expect(new Set(ops.map((op) => op.id)).size).toBe(ops.length);
					expect(ops.every((op) => op.currency === "SAR")).toBe(true);
				}
			}
		}
	});
});

describe("failed sibling reads and typed discrepancies", () => {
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
		const reads = tapReads({ charge, entries, rows });
		return { ...reads, lookup: () => reads.provider.findRefund(charge.id, request, ctx) };
	}

	it("treats a failed sibling read as a scan gap even when the sibling stays booked", async () => {
		const dashboard = { ...sibling, reference: {} };
		const { lookup, detail } = tapPass(
			[owner, { ...dashboard, status: "PENDING" }],
			[owner, dashboard],
		);
		detail.mockImplementation(async (id) => {
			if (id === owner.id) return owner;
			throw new Error("temporary refund read failure");
		});
		const result = await lookup();
		expect(detail).toHaveBeenCalledWith(dashboard.id);
		expect(result.order?.operations?.find((op) => op.id === dashboard.id)?.amountMinor).toBe(100);
		expect(result.status).toBe("inconclusive");
	});

	it("keeps native money and drops all key evidence on a typed money discrepancy", async () => {
		const tooLarge = { ...owner, amount: Number(charge.amount) + 10 };
		const { provider } = tapPass([tooLarge], [tooLarge]);
		const error = await provider.fetchOrder(charge.id, ctx).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(PaymentProviderError);
		if (!(error instanceof PaymentProviderError)) throw new Error("expected a discrepancy");
		expect(error.discrepancy).toBe(true);
		expect(error.evidence.map((e) => [e.operation.id, e.operation.requestKey])).toEqual([
			[owner.id, undefined],
		]);
	});
});

it("keeps an earlier settled refund in dispute when a charge reread and refund GET report failure", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const owner = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		amount: 1,
		reference: { idempotent: "review-owner" },
	};

	const provider = tapAdapter().provider;
	const failed = { ...owner, status: "FAILED" };
	const get = vi
		.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValueOnce({ ...charge, status: "INITIATED", refunds: { refund: [owner] } })
		.mockResolvedValue({ ...charge, refunds: { refund: [failed] } });
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [failed],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(failed);
	const answer = await provider.findRefund(
		charge.id,
		{
			idempotencyKey: owner.reference.idempotent,
			currency: "SAR",
			amountMinor: 100,
		},
		ctx,
	);
	expect(get).toHaveBeenCalledTimes(2);
	const booked = answer.order?.operations?.find((op) => op.id === owner.id);
	expect({
		verdict: answer.status,
		state: booked?.state,
		disputed: booked?.disputed,
		strength: booked?.requestKeyAttribution,
	}).toEqual({
		verdict: "inconclusive",
		state: "pending",
		disputed: true,
		strength: "observed",
	});
});

describe("charge-only refunds disputed across charge reads", () => {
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

	async function entryOnlyAcrossReads(first: string, later: string) {
		const { provider, get, detail } = tapReads({
			charge,
			entries: [{ ...owner, status: later }, sibling],
			rows: [sibling],
		});
		get.mockResolvedValueOnce({
			...charge,
			status: "INITIATED",
			refunds: { refund: [{ ...owner, status: first }, sibling] },
		});
		detail.mockImplementation(async (id) => {
			if (id === owner.id) throw new Error("detail temporarily unavailable");
			return sibling;
		});
		const answer = await provider.findRefund(charge.id, request, ctx);
		expect(get).toHaveBeenCalledTimes(2);
		expect(detail).toHaveBeenCalledWith(owner.id);
		return { answer, booked: answer.order?.operations?.find((op) => op.id === owner.id) };
	}

	/** Unlisted entries placed after `owner` on the charge: the search reads them first (newest first). */
	const crowd = Array.from({ length: 25 }, (_, index) => ({
		...owner,
		id: `re_TS05A1620261941Fi99022${String(index).padStart(4, "0")}`,
		amount: 0.01,
		reference: { idempotent: `review30-crowd-${index}` },
	}));

	const ownReads = {
		fails: async (): Promise<TapRefund> => {
			throw new Error("detail temporarily unavailable");
		},
		"answers for another charge": async () => ({
			...owner,
			charge_id: "chg_TS03A4120261937Bm420219999",
		}),
		"answers for another refund": async () => sibling,
		"answers in another currency": async () => ({ ...owner, currency: "KWD" }),
		"is denied by the read budget": undefined,
	} as const;

	it("books a charge-only refund disputed when one charge read showed it settled and the reread failed, though its own GET failed", async () => {
		const { answer, booked } = await entryOnlyAcrossReads("REFUNDED", "FAILED");
		expect(answer.status).toBe("inconclusive");
		expect({
			state: booked?.state,
			disputed: booked?.disputed,
			amount: booked?.amountMinor,
		}).toEqual({ state: "pending", disputed: true, amount: 100 });
	});

	it("books it disputed when the first charge read showed it failed and the reread settled", async () => {
		const { booked } = await entryOnlyAcrossReads("FAILED", "REFUNDED");
		expect({ state: booked?.state, disputed: booked?.disputed }).toEqual({
			state: "pending",
			disputed: true,
		});
	});

	it("control: the same copies with a successful own GET are booked disputed", async () => {
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge")
			.mockResolvedValueOnce({
				...charge,
				status: "INITIATED",
				refunds: { refund: [owner, sibling] },
			})
			.mockResolvedValue({
				...charge,
				refunds: { refund: [{ ...owner, status: "FAILED" }, sibling] },
			});
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [sibling],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) =>
			id === owner.id ? { ...owner, status: "FAILED" } : sibling,
		);
		const answer = await provider.findRefund(charge.id, request, ctx);
		const booked = answer.order?.operations?.find((op) => op.id === owner.id);
		expect(answer.status).toBe("inconclusive");
		expect({
			state: booked?.state,
			disputed: booked?.disputed,
			attribution: booked?.requestKeyAttribution,
		}).toEqual({ state: "pending", disputed: true, attribution: "observed" });
	});

	it.each(
		(Object.keys(ownReads) as Array<keyof typeof ownReads>).flatMap((doubt) => [
			[doubt, "REFUNDED", "FAILED"] as const,
			[doubt, "FAILED", "REFUNDED"] as const,
		]),
	)("books a charge-only refund disputed across charge reads when its own read %s (%s, then %s)", async (doubt, first, later) => {
		const denied = doubt === "is denied by the read budget";
		const others = denied ? crowd : [];
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge")
			.mockResolvedValueOnce({
				...charge,
				status: "INITIATED",
				refunds: { refund: [{ ...owner, status: first }, sibling, ...others] },
			})
			.mockResolvedValue({
				...charge,
				refunds: { refund: [{ ...owner, status: later }, sibling, ...others] },
			});
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [sibling],
			has_more: false,
		});
		const read = ownReads[doubt];
		const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
			if (id === owner.id && read !== undefined) return read();
			return [...crowd, sibling].find((refund) => refund.id === id) ?? owner;
		});
		const answer = await provider.findRefund(charge.id, request, ctx);
		const booked = answer.order?.operations?.find((op) => op.id === owner.id);
		expect(detail.mock.calls.some(([id]) => id === owner.id)).toBe(!denied);
		expect(answer.status).toBe("inconclusive");
		expect({
			state: booked?.state,
			disputed: booked?.disputed,
			amount: booked?.amountMinor,
			attribution: booked?.requestKeyAttribution ?? "none",
		}).toEqual({ state: "pending", disputed: true, amount: 100, attribution: "none" });
		// The disputed success stays out of the settled total and counts against the capture.
		expect(answer.order?.refundedAmountMinor).toBe(100 + others.length);
		expect(answer.order?.incompleteKind).toBe("gap");
	});

	it("control: a charge-only refund whose two charge reads agree is booked as they show, undisputed", async () => {
		const provider = tapAdapter().provider;
		vi.spyOn(provider.client, "retrieveCharge")
			.mockResolvedValueOnce({
				...charge,
				status: "INITIATED",
				refunds: { refund: [{ ...owner, status: "FAILED" }, sibling] },
			})
			.mockResolvedValue({
				...charge,
				refunds: { refund: [{ ...owner, status: "FAILED" }, sibling] },
			});
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [sibling],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
			if (id === owner.id) throw new Error("detail temporarily unavailable");
			return sibling;
		});
		const answer = await provider.findRefund(charge.id, request, ctx);
		const booked = answer.order?.operations?.find((op) => op.id === owner.id);
		expect(answer.status).toBe("inconclusive");
		expect({ state: booked?.state, disputed: booked?.disputed ?? false }).toEqual({
			state: "failed",
			disputed: false,
		});
	});

	it("control: a listed, detail-read refund that one charge read showed settled is disputed and inconclusive", async () => {
		const provider = tapAdapter().provider;
		const failed = { ...owner, status: "FAILED" };
		vi.spyOn(provider.client, "retrieveCharge")
			.mockResolvedValueOnce({ ...charge, status: "INITIATED", refunds: { refund: [owner] } })
			.mockResolvedValue({ ...charge, refunds: { refund: [failed] } });
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [failed],
			has_more: false,
		});
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(failed);
		const answer = await provider.findRefund(charge.id, request, ctx);
		const booked = answer.order?.operations?.find((op) => op.id === owner.id);
		expect({
			status: answer.status,
			state: booked?.state,
			disputed: booked?.disputed,
			attribution: booked?.requestKeyAttribution,
		}).toEqual({
			status: "inconclusive",
			state: "pending",
			disputed: true,
			attribution: "observed",
		});
	});
});

describe("opposed refunds and state changes across reads", () => {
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

	const largerEarlierSuccess = {
		first: [{ ...owner, amount: 3 }],
		later: [{ ...owner, status: "FAILED" }],
		rows: [owner],
	};

	it("a refund another branch already marked opposed is reserved at the largest success any charge read showed", async () => {
		const { first, later, rows } = largerEarlierSuccess;
		const { answer, booked } = await twoReads(first, later, rows);
		expect(answer.status).toBe("inconclusive");
		expect({
			state: booked?.state,
			disputed: booked?.disputed,
			amountMinor: booked?.amountMinor,
		}).toEqual({ state: "pending", disputed: true, amountMinor: 300 });
	});

	it("control: the same copies with a successful own read (FAILED) are reserved at SAR 3.00", async () => {
		const { first, later, rows } = largerEarlierSuccess;
		const { booked } = await twoReads(first, later, rows, { ...owner, status: "FAILED" });
		// `adopt` compares the read with every credible copy of the pass, so the claim is the largest.
		expect({
			state: booked?.state,
			disputed: booked?.disputed,
			amountMinor: booked?.amountMinor,
		}).toEqual({ state: "pending", disputed: true, amountMinor: 300 });
	});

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
		const provider = tapAdapter().provider;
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
		const held = await twoReads(
			[owner, sibling],
			[sibling],
			[{ ...owner, status: "FAILED" }, sibling],
		);
		expect(held.answer.order?.incompleteKind).toBe("gap");
		expect(held.answer.order?.incomplete).toContain("the charge read last does not show it");
		expect(held.answer.order?.refundedAmountMinor).toBe(200);
		// The next clean read: no hold, no gap, the refund booked once as Tap shows it.
		const provider = tapAdapter().provider;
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

	it("attribution: a Tap refresh, a refund read and a disputed booking never carry a confirmed key", async () => {
		const provider = tapAdapter().provider;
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
});

describe("raises from charge reads and read cost", () => {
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

	it("control: the raise ignores a first-read copy that is not credible (another currency)", async () => {
		const { booked } = await twoReads(
			[{ ...owner, amount: 9, currency: "KWD" } as TapRefund, sibling],
			[{ ...owner, status: "FAILED" }, sibling],
			[owner, sibling],
		);
		expect({ amount: booked?.amountMinor, disputed: booked?.disputed }).toEqual({
			amount: 100,
			disputed: true,
		});
	});

	it("control: an opposed refund another branch decided is raised to, never above, the largest success", async () => {
		const { booked } = await twoReads(
			[{ ...owner, amount: 3 }, sibling],
			[{ ...owner, status: "FAILED" }, sibling],
			[owner, sibling],
		);
		expect(booked?.amountMinor).toBe(300);
	});

	it("cost: an ordinary Tap refresh with three distinct-key partial refunds (one pending) makes no detail GET", async () => {
		const second = { ...sibling, id: "re_review32_second", reference: { idempotent: "r32-2" } };
		const pending = {
			...sibling,
			id: "re_review32_pending",
			status: "PENDING",
			reference: { idempotent: "r32-3" },
		};
		const copies = [owner, second, pending];
		const { provider, get, list, detail } = tapReads({ charge, entries: copies, rows: copies });
		const order = await provider.fetchOrder(charge.id, ctx);
		expect([get, list, detail].map((spy) => spy.mock.calls.length)).toEqual([1, 1, 0]);
		expect(order.refundedAmountMinor).toBe(200);
		expect(order.incomplete).toBeUndefined();
		expect(
			order.operations
				?.filter((op) => op.kind === "refunded")
				.map((op) => op.requestKeyAttribution),
		).toEqual(["observed", "observed", "observed"]);
	});
});
