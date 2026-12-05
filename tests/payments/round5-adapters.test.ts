/**
 * Round-5 adapter review: the review's repros, ported unchanged in substance, plus the controls
 * and engine-level checks that pin each fix. Findings are numbered as in the review.
 */
import { describe, expect, it, vi } from "vitest";
import { isDefinitiveRejection, PaymentProviderError } from "../../src/payments/core/errors";
import { boundedError } from "../../src/payments/providers/http";
import { sanitizeMoyasarWebhookPayload } from "../../src/payments/providers/moyasar/adapter";
import { MoyasarClient } from "../../src/payments/providers/moyasar/client";
import type { MoyasarPayment } from "../../src/payments/providers/moyasar/types";
import {
	fromTapCharge,
	fromTapRefund,
	minorToTapAmount,
	tapAmountToMinor,
	tapCheckoutExpiresAt,
	toTapCanonicalEvents,
} from "../../src/payments/providers/tap/adapter";
import { TAP_UNCERTAIN_ERROR_CODES, TapClient } from "../../src/payments/providers/tap/client";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type { TapCharge, TapRefund } from "../../src/payments/providers/tap/types";
import { sanitizeTapPayload } from "../../src/payments/providers/tap/webhook";
import { makeInstance } from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { tapApi } from "./_tap-api";
import {
	invoiceFixture,
	BASE_URL as MOYASAR_BASE_URL,
	TEST_SECRET_KEY as MOYASAR_TEST_SECRET_KEY,
	fakeFetch as moyasarFetch,
	silentContext,
} from "./providers/moyasar/helpers";
import {
	BASE_URL,
	chargeFixture,
	checkoutInput,
	fakeFetch,
	fixture,
	fixtureClock,
	logs,
	noSleep,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	tapError,
} from "./providers/tap/helpers";

const ctx = silentContext();
const CHARGE_ID = "chg_TS03A4120261937Bm420212603";
const OUR_REFUND_ID = "re_TS05A1620261941Fi990212576";
const REQUEST = { amountMinor: 200, currency: "SAR" as const, idempotencyKey: "fixture-key" };

function tapProvider(routes: Parameters<typeof fakeFetch>[0]) {
	const fake = fakeFetch(routes);
	const log = logs();
	return {
		...fake,
		log,
		tap: createTapProvider(
			{ secretKey: TAP_FIXTURE_SECRET_KEY, baseUrl: BASE_URL, fetch: fake.fetch },
			{ sleep: noSleep, now: fixtureClock },
		),
	};
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

/** The SAR recordings through the engine, as in `tap-engine.test.ts`. */
async function tapEngine() {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Fixture order",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	const start = () =>
		t.http("POST", "/gcc-payments/checkout", {
			body: { provider: "tap", orderReferenceId: "gccpay-fx-1" },
			headers: t.user,
		});
	const refresh = () =>
		t.http("GET", `/gcc-payments/orders/${api.lastId()}?refresh=true`, { headers: t.user });
	const refund = (amount: string, merchantRefundId: string) =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/refund`, {
			body: { totalAmount: { amount, currency: "SAR" }, merchantRefundId },
			headers: t.adminHeaders,
		});
	const commands = () =>
		JSON.parse(String(t.orderRow().moneyCommands ?? "[]")) as Array<Record<string, unknown>>;
	return { api, t, start, refresh, refund, commands };
}

// -------------------------------------------------------------------------------------------------
// 1. Tap infrastructure errors are uncertain, not refusals
// -------------------------------------------------------------------------------------------------

describe("1. Tap infrastructure error codes", () => {
	it.each([
		"1151",
		"2101",
	])("treats Tap infrastructure error %s as an uncertain response", async (code) => {
		const stub = fakeFetch([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: {
					errors: [
						{ code, description: code === "1151" ? "Gateway timed out" : "Server unavailable" },
					],
				},
			},
		]);
		const client = new TapClient({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: stub.fetch });
		await expect(
			client.createRefund({
				charge_id: "chg_fixture",
				amount: 1,
				currency: "SAR",
				reason: "requested_by_customer",
			}),
		).rejects.toMatchObject({ providerCode: code, rejected: false });
	});

	it.each([
		["1151", "Gateway timed out"],
		["2101", "The server is currently unavailable (overloaded or down)"],
	])("keeps a charge create answered with %s uncertain too", async (code, description) => {
		const stub = fakeFetch([
			{ method: "POST", path: "/v2/charges", status: 400, body: tapError(code, description) },
		]);
		const log = logs();
		const provider = createTapProvider(
			{ secretKey: TAP_FIXTURE_SECRET_KEY, baseUrl: BASE_URL, fetch: stub.fetch },
			{ sleep: noSleep, now: fixtureClock },
		);
		const error = await rejection(provider.createCheckout(checkoutInput(), log.ctx));
		expect(error).toMatchObject({ providerCode: code, rejected: false });
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("still treats an ordinary validation error as a definitive refusal (control)", async () => {
		const stub = fakeFetch([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: tapError("1117", "Amount is invalid"),
			},
		]);
		const client = new TapClient({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: stub.fetch });
		const error = await rejection(
			client.createRefund({
				charge_id: "chg_fixture",
				amount: 1,
				currency: "SAR",
				reason: "requested_by_customer",
			}),
		);
		expect(error).toMatchObject({ providerCode: "1117", rejected: true });
	});

	it("lists exactly the documented and sandbox-verified uncertain codes", () => {
		expect([...TAP_UNCERTAIN_ERROR_CODES].sort()).toEqual(["1151", "1202", "1225", "2101", "9999"]);
	});

	it("keeps the engine's reservation when a refund dispatch answers 1151 and no refund exists", async () => {
		const { api, start, refresh, refund, commands, t } = await tapEngine();
		await start();
		api.show("charge-captured-sar");
		await refresh();
		api.onRefund = () => api.json(tapError("1151", "Gateway timed out"), 400);
		const res = await refund("2.00", "local-command");
		expect(res.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		// The command stays pending (its amount reserved) instead of being released as refused.
		expect(commands()).toHaveLength(1);
		expect(commands()[0]).toMatchObject({ state: "pending" });
		expect(t.orderRow()).toMatchObject({ refundedAmountMinor: 0 });
		expect(api.refunds.size).toBe(0);
		// The adapter searched for the refund with the same key instead of reporting a refusal.
		expect(api.requests.some((request) => request.path === "/v2/refunds/list")).toBe(true);
	});

	it("recovers the refund a 2101 answer hid, through the same-key search", async () => {
		const { api, start, refresh, refund, t } = await tapEngine();
		await start();
		api.show("charge-captured-sar");
		await refresh();
		api.onRefund = (body) => {
			api.refundOnProvider(Number(body.amount), body.reference as Record<string, unknown>);
			return api.json(tapError("2101", "The server is currently unavailable"), 400);
		};
		const res = await refund("2.00", "local-command");
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		await refresh();
		expect(t.orderRow()).toMatchObject({ refundedAmountMinor: 200, pendingRefundAmountMinor: 0 });
		expect(api.refunds.size).toBe(1);
	});
});

// -------------------------------------------------------------------------------------------------
// 2. Moyasar reports `failed` only on affirmative evidence
// -------------------------------------------------------------------------------------------------

describe("2. Moyasar refund evidence", () => {
	const captured = () => invoiceFixture("invoice-captured");
	const capturedPayment = (): MoyasarPayment => {
		const payment = captured().payments?.[0];
		if (!payment) throw new Error("captured fixture has no payment");
		return payment;
	};

	it("keeps a Moyasar refund unknown when the read regresses from captured to authorized", async () => {
		const { provider } = moyasarApi();
		const invoice = invoiceFixture("invoice-captured");
		const older = invoiceFixture("invoice-authorized").payments?.[0];
		if (!older) throw new Error("authorization fixture has no payment");
		expect(older.id).toBe(invoice.payments?.[0]?.id);
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(invoice);
		vi.spyOn(provider.client, "refundPayment").mockRejectedValue(new TypeError("unavailable"));
		vi.spyOn(provider.client, "getPayment").mockResolvedValue(older);
		const result = await provider.refund(
			invoice.id,
			{
				totalAmount: { amount: "1.00", currency: "SAR" },
				idempotencyKey: "fixture-key",
			},
			ctx,
		);
		expect(result.state).toBe("unknown");
		expect(result.amountMinor).toBe(100);
	});

	it.each([
		"failed",
		"initiated",
		"expired",
	] as const)("keeps a lost refund unknown when the payment reads back as %s", async (status) => {
		const { provider } = moyasarApi();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(captured());
		vi.spyOn(provider.client, "refundPayment").mockRejectedValue(new TypeError("unavailable"));
		vi.spyOn(provider.client, "getPayment").mockResolvedValue({
			...capturedPayment(),
			status,
			captured: 0,
		});
		const result = await provider.refund(
			captured().id,
			{ totalAmount: { amount: "1.00", currency: "SAR" }, idempotencyKey: "fixture-key" },
			ctx,
		);
		expect(result.state).toBe("unknown");
	});

	it("still reports `failed` for a verified void with nothing refunded (control)", async () => {
		const { provider } = moyasarApi();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(captured());
		vi.spyOn(provider.client, "refundPayment").mockRejectedValue(new TypeError("unavailable"));
		vi.spyOn(provider.client, "getPayment").mockResolvedValue({
			...capturedPayment(),
			status: "voided",
		});
		const result = await provider.refund(
			captured().id,
			{ totalAmount: { amount: "1.00", currency: "SAR" }, idempotencyKey: "fixture-key" },
			ctx,
		);
		expect(result).toMatchObject({ state: "failed", amountMinor: 0 });
	});

	it("answers fetchRefund `unknown`, not failed, for an older authorized snapshot", async () => {
		const { provider } = moyasarApi();
		const older = invoiceFixture("invoice-authorized");
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(older);
		const paymentId = older.payments?.[0]?.id;
		const operation = await provider.fetchRefund?.(older.id, `${paymentId}:refund`, ctx);
		expect(operation).toMatchObject({ state: "unknown", amountMinor: 0 });
	});

	it("answers findRefund `inconclusive`, never absent, for an older authorized snapshot", async () => {
		const { provider } = moyasarApi();
		const older = invoiceFixture("invoice-authorized");
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(older);
		const lookup = await provider.findRefund?.(
			older.id,
			{ amountMinor: 100, currency: "SAR", idempotencyKey: "fixture-key" },
			ctx,
		);
		expect(lookup?.status).toBe("inconclusive");
	});
});

// -------------------------------------------------------------------------------------------------
// 3. Tap findRefund examines every visible candidate
// -------------------------------------------------------------------------------------------------

describe("3. Tap refund identity across both lists", () => {
	/** The captured SAR charge listing `refunds` as embedded entries. */
	function chargeWith(refunds: TapRefund[]): TapCharge {
		const charge = chargeFixture("charge-captured-sar");
		charge.refunds = {
			refund: refunds.map(({ id, amount, currency, status }) => ({ id, amount, currency, status })),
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
			refund: refunds.map(({ id, amount, currency, status }) => ({ id, amount, currency, status })),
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
		const { tap } = tapProvider([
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
		const { tap, calls } = tapProvider([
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
		const { tap } = tapProvider([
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
		// Round 14: small amounts, so the order the lookup returns adds up (it is mapped like an order
		// read, and money above the capture would be a typed discrepancy instead).
		const others = Array.from({ length: 26 }, (_, i) => keyed(`re_other_${i}`, `other-${i}`, 0.1));
		const { tap, calls } = tapProvider([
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
		const { tap } = tapProvider([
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
		const { tap } = tapProvider([
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: chargeWith([ours, other]) },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [ours], has_more: false } },
			{ method: "GET", path: "/v2/refunds/re_other", body: other },
			{ method: "GET", path: `/v2/refunds/${OUR_REFUND_ID}`, body: ours },
		]);
		const lookup = await tap.findRefund(CHARGE_ID, REQUEST, ctx);
		expect(lookup).toMatchObject({ status: "found", operation: { id: OUR_REFUND_ID } });
	});
});

// -------------------------------------------------------------------------------------------------
// 4. Tap findCheckoutsByReference never returns a partial search as complete
// -------------------------------------------------------------------------------------------------

describe("4. Tap checkout search pagination", () => {
	it("returns both exact-key checkouts when the next page holds the older one", async () => {
		const { provider } = tapApi();
		const original = chargeFixture("charge-initiated-sar");
		const now = Date.now();
		const day = 86400000;
		const row = (id: string, ageDays: number, key: string) => ({
			...original,
			id,
			transaction: { ...original.transaction, created: now - day * ageDays },
			reference: { order: "fixture-order", idempotent: key },
		});
		const newer = row("chg_newer", 0, "fixture-key");
		const middle = row("chg_middle", 3, "different");
		const older = row("chg_older", 4, "fixture-key");
		vi.spyOn(provider.client, "listCharges")
			.mockResolvedValueOnce({ charges: [newer, middle], has_more: true })
			.mockResolvedValueOnce({ charges: [older], has_more: false });
		vi.spyOn(provider.client, "retrieveCharge").mockImplementation(async (id) =>
			id === older.id ? older : newer,
		);
		const states = await provider.findCheckoutsByReference("fixture-order", ctx, {
			idempotencyKey: "fixture-key",
		});
		expect(states.map((s) => s.providerOrderId)).toEqual([newer.id, older.id]);
	});

	it("reports an incomplete search instead of the matches it saw so far", async () => {
		const { provider } = tapApi();
		const match = {
			...chargeFixture("charge-initiated-sar"),
			id: "chg_match",
			reference: { order: "fixture-order", idempotent: "fixture-key" },
		};
		// Each later page continues from a new row (round 6: a repeated cursor stops sooner).
		let page = 0;
		const list = vi
			.spyOn(provider.client, "listCharges")
			.mockResolvedValueOnce({ charges: [match], has_more: true })
			.mockImplementation(async () => ({
				charges: [{ ...match, id: `chg_unrelated_${++page}`, reference: {} }],
				has_more: true,
			}));
		const read = vi.spyOn(provider.client, "retrieveCharge");
		const error = await rejection(
			provider.findCheckoutsByReference("fixture-order", ctx, { idempotencyKey: "fixture-key" }),
		);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect((error as Error).message).toMatch(/incomplete/);
		expect(isDefinitiveRejection(error)).toBe(false);
		expect(list).toHaveBeenCalledTimes(10);
		expect(read).not.toHaveBeenCalled();
	});
});

// -------------------------------------------------------------------------------------------------
// 5. Tap hands out a page only where the payer can act, within a known lifetime
// -------------------------------------------------------------------------------------------------

describe("5. Tap payability", () => {
	const created = (charge: TapCharge) => Number(charge.transaction?.created);

	it.each([
		"TIMEDOUT",
		"UNKNOWN",
	])("does not publish a Tap result page as payable for %s", (status) => {
		const responsePage = { ...chargeFixture("charge-declined-at-create-knet"), status };
		const state = fromTapCharge(responsePage, [], {
			now: () => new Date(Number(responsePage.transaction?.created) + 1000),
		});
		expect(state.checkoutUrl).toBeUndefined();
	});

	it.each([
		"TIMEDOUT",
		"TIMED_OUT",
		"UNKNOWN",
		"DEFERRED",
	])("keeps a %s charge's money open as `new`, with its expiry but no page", (status) => {
		const charge = { ...chargeFixture("charge-initiated-sar"), status };
		const state = fromTapCharge(charge, [], { now: fixtureClock });
		expect(state).toMatchObject({ status: "new", capturedAmountMinor: 0 });
		expect(state.expiresAt).toBe(new Date(created(charge) + 30 * 60_000).toISOString());
		expect(state.checkoutUrl).toBeUndefined();
	});

	it("keeps an in-progress page (Fawry's payment instructions) while it is within its lifetime", () => {
		// Round 6: only a Fawry charge has an actionable in-progress page.
		const charge = {
			...chargeFixture("charge-initiated-sar"),
			source: { id: "src_eg.fawry" },
			currency: "EGP",
			status: "IN_PROGRESS",
		};
		expect(fromTapCharge(charge, [], { now: fixtureClock }).checkoutUrl).toBe(
			charge.transaction?.url,
		);
		const late = new Date(created(charge) + 30 * 60_000);
		expect(fromTapCharge(charge, [], { now: () => late }).checkoutUrl).toBeUndefined();
	});

	it("withholds an old Tap page when its expiry was omitted", () => {
		const charge = chargeFixture("charge-initiated-sar");
		delete charge.transaction?.expiry;
		const now = new Date(Number(charge.transaction?.created) + 86_400_000);
		expect(fromTapCharge(charge, [], { now: () => now }).checkoutUrl).toBeUndefined();
	});

	it("applies Tap's 30-minute default lifetime when the expiry was omitted", () => {
		const charge = chargeFixture("charge-initiated-sar");
		delete charge.transaction?.expiry;
		const expiresAt = new Date(created(charge) + 30 * 60_000).toISOString();
		expect(tapCheckoutExpiresAt(charge)).toBe(expiresAt);
		const early = new Date(created(charge) + 29 * 60_000);
		expect(fromTapCharge(charge, [], { now: () => early })).toMatchObject({
			expiresAt,
			checkoutUrl: charge.transaction?.url,
		});
	});

	it("hands out no page when the lifetime cannot be known", () => {
		const unknownUnit = chargeFixture("charge-initiated-sar");
		if (unknownUnit.transaction) unknownUnit.transaction.expiry = { period: 1, type: "DAY" };
		const noCreated = chargeFixture("charge-initiated-sar");
		if (noCreated.transaction) delete noCreated.transaction.created;
		for (const charge of [unknownUnit, noCreated]) {
			const state = fromTapCharge(charge, [], { now: fixtureClock });
			expect(state.status).toBe("new");
			expect(state.expiresAt).toBeUndefined();
			expect(state.checkoutUrl).toBeUndefined();
		}
	});

	it("keeps an initiated unexpired hosted page available", () => {
		const charge = chargeFixture("charge-initiated-sar");
		expect(fromTapCharge(charge, [], { now: fixtureClock }).checkoutUrl).toBe(
			charge.transaction?.url,
		);
	});

	it("returns a create that answers TIMEDOUT as a pending checkout without a page", async () => {
		const charge = { ...chargeFixture("charge-initiated-sar"), status: "TIMEDOUT" };
		const { tap, log } = tapProvider([{ method: "POST", path: "/v2/charges", body: charge }]);
		const result = await tap.createCheckout(checkoutInput(), log.ctx);
		expect(result).toMatchObject({ providerOrderId: charge.id, status: "new" });
		expect(result).not.toHaveProperty("checkoutUrl");
	});
});

// -------------------------------------------------------------------------------------------------
// 6 and 7. Scrubbing: 3DS values, URL arrays, field-error maps and free text
// -------------------------------------------------------------------------------------------------

describe("6. Moyasar 3DS authentication data", () => {
	it("omits the unused authentication value from a Moyasar card-auth delivery", () => {
		const payload = sanitizeMoyasarWebhookPayload({
			type: "card_auth_authenticated",
			data: { result: { authentication_value: "fixture", transaction_status: "Y" } },
		});
		expect(payload).not.toHaveProperty("data.result.authentication_value");
	});

	it("drops 3DS values under any name, case and depth, in both scrubbers", () => {
		const sample = {
			type: "card_auth_authenticated",
			data: {
				result: {
					Authentication_Value: "AV_SECRET",
					transaction_status: "Y",
					attempts: [{ cavv: "CAVV_SECRET", XID: "XID_SECRET", eci: "05" }],
				},
				three_ds: { authentication_value: "NESTED_SECRET", cryptogram: "CRYPTO_SECRET" },
			},
		};
		for (const scrub of [sanitizeMoyasarWebhookPayload, sanitizeTapPayload]) {
			const clean = JSON.stringify(scrub(sample));
			for (const secret of [
				"AV_SECRET",
				"CAVV_SECRET",
				"XID_SECRET",
				"NESTED_SECRET",
				"CRYPTO_SECRET",
			]) {
				expect(clean).not.toContain(secret);
			}
			expect(clean).toContain('"transaction_status":"Y"');
			expect(clean).toContain('"eci":"05"');
		}
	});
});

describe("7. URL arrays, field-error maps and free text", () => {
	it.each([
		["Tap", sanitizeTapPayload],
		["Moyasar", sanitizeMoyasarWebhookPayload],
	] as const)("%s retains field-error lists only in the diagnostics section", (_provider, scrub) => {
		const sample = {
			metadata: { receipt_url: ["https://example.invalid/receipt"] },
			errors: { url: ["is invalid"] },
		};
		const output = scrub(sample);
		expect(output).toHaveProperty("errors.url", ["is invalid"]);
		expect(output).not.toHaveProperty("metadata.receipt_url");
	});

	it.each([
		["Tap", sanitizeTapPayload],
		["Moyasar", sanitizeMoyasarWebhookPayload],
	] as const)("%s drops URL-valued messages inside a field-error map and redacts embedded ones", (_provider, scrub) => {
		const output = scrub({
			message: "Validation failed",
			errors: {
				callback_url: ["is invalid", "https://merchant.example/return/LIST_TOKEN"],
				source: { callback_url: "https://merchant.example/return/NESTED_TOKEN" },
				description: ["must not mention https://merchant.example/return/TEXT_TOKEN here"],
			},
			data: { links: { receipt_url: ["https://merchant.example/r/DATA_TOKEN"] } },
		}) as Record<string, unknown>;
		const text = JSON.stringify(output);
		for (const token of ["LIST_TOKEN", "NESTED_TOKEN", "TEXT_TOKEN", "DATA_TOKEN"]) {
			expect(text).not.toContain(token);
		}
		expect(output).toHaveProperty("errors.callback_url", ["is invalid"]);
		expect(output).toHaveProperty("errors.description", ["must not mention [redacted-url] here"]);
		expect(output).not.toHaveProperty("data.links.receipt_url");
	});

	it("redacts a URL in a Tap error description from the message and the body", async () => {
		const stub = fakeFetch([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: tapError("1111", "Redirect URL https://merchant.example/return/TAP_TOKEN is invalid"),
			},
		]);
		const client = new TapClient({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: stub.fetch });
		const error = (await rejection(
			client.createRefund({
				charge_id: "chg_fixture",
				amount: 1,
				currency: "SAR",
				reason: "requested_by_customer",
			}),
		)) as PaymentProviderError;
		expect(error.message).toBe("Redirect URL [redacted-url] is invalid");
		expect(JSON.stringify(error.body)).not.toContain("TAP_TOKEN");
		expect(error).toMatchObject({ providerCode: "1111", rejected: true });
	});

	it("redacts a URL in a Moyasar error message and field errors, and still reads `already`", async () => {
		const routes = (message: string) =>
			moyasarFetch([
				{
					method: "POST",
					path: /\/v1\/payments\/.+\/refund/,
					status: 400,
					body: {
						type: "invalid_request_error",
						message,
						errors: { callback_url: ["https://merchant.example/return/FIELD_TOKEN"] },
					},
				},
			]);
		const leaky = routes("Invalid callback https://merchant.example/return/MSG_TOKEN");
		const client = new MoyasarClient({
			secretKey: MOYASAR_TEST_SECRET_KEY,
			baseUrl: MOYASAR_BASE_URL,
			fetch: leaky.fetch,
		});
		const error = (await rejection(
			client.refundPayment("pay_1", { amount: 100 }),
		)) as PaymentProviderError;
		expect(error.message).not.toMatch(/TOKEN/);
		expect(error.message).toContain("[redacted-url]");
		expect(JSON.stringify(error.body)).not.toMatch(/TOKEN/);
		const already = routes("Payment is already refunded.");
		const again = new MoyasarClient({
			secretKey: MOYASAR_TEST_SECRET_KEY,
			baseUrl: MOYASAR_BASE_URL,
			fetch: already.fetch,
		});
		const refused = (await rejection(
			again.refundPayment("pay_1", { amount: 100 }),
		)) as PaymentProviderError;
		expect(refused.reportsAlready(["refunded"])).toBe(true);
	});

	it("redacts URLs from a bounded transport error message", () => {
		const bounded = boundedError(
			new TypeError("request to https://api.example/v1/payments/x?token=URL_TOKEN failed"),
		);
		expect(bounded.message).toBe("request to [redacted-url] failed");
	});
});

// -------------------------------------------------------------------------------------------------
// 8. Tap credits a capture only on positive charge identity
// -------------------------------------------------------------------------------------------------

describe("8. Tap object identity", () => {
	it("will not infer a capture from inconsistent Tap object types", () => {
		const charge = { ...chargeFixture("charge-captured-sar"), object: "authorize" };
		expect(() => fromTapCharge(charge)).toThrow();
	});

	it.each(["refund", "invoice"])("refuses a chg_ object labelled %s", (object) => {
		const charge = { ...chargeFixture("charge-captured-sar"), object };
		expect(() => fromTapCharge(charge)).toThrow(/is not a charge/);
	});

	it("maps a genuine captured authorization without crediting a capture (control)", () => {
		const authorization = {
			...chargeFixture("charge-captured-sar"),
			id: "auth_TS_fixture",
			object: "authorize",
		};
		const state = fromTapCharge(authorization);
		expect(state.capturedAmountMinor).toBe(0);
		expect(state.operations?.some((operation) => operation.kind === "captured")).toBe(false);
	});

	it("refuses a refund whose object contradicts its ID", () => {
		const refund = { ...refundFixture("refund-get-sar"), object: "charge" };
		expect(() => fromTapRefund(refund)).toThrow(/is not a refund/);
	});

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

	it("maps a relabelled webhook payload to no money event", () => {
		const charge = { ...chargeFixture("charge-captured-sar"), object: "authorize" };
		const events = toTapCanonicalEvents(charge as unknown as Record<string, unknown>);
		expect(events.map((event) => event.kind)).toEqual(["unknown"]);
	});

	it("refuses a direct charge read whose object contradicts its ID, without crediting anything", async () => {
		const relabelled = { ...chargeFixture("charge-captured-sar"), object: "authorize" };
		const { tap, log } = tapProvider([
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: relabelled },
		]);
		const error = await rejection(tap.fetchOrder(CHARGE_ID, log.ctx));
		expect((error as Error).message).toContain("identity mismatch");
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("refuses a create response whose object contradicts its ID", async () => {
		const relabelled = { ...chargeFixture("charge-initiated-sar"), object: "authorize" };
		const { tap, log } = tapProvider([{ method: "POST", path: "/v2/charges", body: relabelled }]);
		const error = await rejection(tap.createCheckout(checkoutInput(), log.ctx));
		expect((error as Error).message).toContain("identity mismatch");
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("refuses a refund create response or refund read whose object contradicts its ID", async () => {
		const relabelled = {
			...refundFixture("refund-get-sar"),
			object: "charge",
			reference: { idempotent: "fixture-key" },
		};
		const { tap, log } = tapProvider([
			{ method: "POST", path: "/v2/refunds", body: relabelled },
			{ method: "GET", path: `/v2/refunds/${OUR_REFUND_ID}`, body: relabelled },
		]);
		const created = await rejection(
			tap.refund(
				CHARGE_ID,
				{ totalAmount: { amount: "2.00", currency: "SAR" }, idempotencyKey: "fixture-key" },
				log.ctx,
			),
		);
		expect((created as Error).message).toContain("identity mismatch");
		const read = await rejection(tap.fetchRefund(CHARGE_ID, OUR_REFUND_ID, log.ctx));
		expect((read as Error).message).toContain("identity mismatch");
	});
});

// -------------------------------------------------------------------------------------------------
// Controls from the review that already passed
// -------------------------------------------------------------------------------------------------

describe("precision controls", () => {
	it.each(["KWD", "BHD", "OMR"] as const)("round-trips a three-decimal %s amount", (currency) => {
		expect(tapAmountToMinor("1.234", currency)).toBe(1234);
		expect(minorToTapAmount(1234, currency)).toBe(1.234);
	});
});
