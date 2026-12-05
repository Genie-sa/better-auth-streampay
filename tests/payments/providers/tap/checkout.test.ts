import { describe, expect, it, vi } from "vitest";
import {
	isDefinitiveRejection,
	PaymentPluginError,
	PaymentProviderError,
} from "../../../../src/payments/core/errors";
import { fromMoyasarInvoice } from "../../../../src/payments/providers/moyasar/adapter";
import { TAP_MINIMUM_AMOUNT_MINOR, tap } from "../../../../src/payments/providers/tap";
import {
	fromTapCharge,
	TAP_BENEFITPAY_SOURCE_ID,
	TAP_EXPIRY_METADATA_KEY,
	tapCheckoutExpiresAt,
	toTapChargeRequest,
} from "../../../../src/payments/providers/tap/adapter";
import {
	chargeSearchPeriod,
	createTapProvider,
	TAP_REPLAY_WINDOW_MS,
	type TapOptions,
} from "../../../../src/payments/providers/tap/provider";
import type { TapCharge } from "../../../../src/payments/providers/tap/types";
import { createPaymentClient } from "../../../../src/payments/server-client";
import { tapApi } from "../../_tap-api";
import { invoiceFixture, silentContext } from "../moyasar/helpers";
import {
	BASE_URL,
	chargeFixture,
	checkoutInput,
	type FakeRoute,
	fakeFetch,
	fixture,
	fixtureClock,
	logs,
	noSleep,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	tapAdapter,
	tapError,
} from "./helpers";

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

const ctx = silentContext();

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

/** A charge whose hosted source is `id`, as Tap records the source a create asked for. */
function withSource(charge: ReturnType<typeof chargeFixture>, id: string) {
	return { ...charge, source: { ...charge.source, id } };
}

function refundList(refunds: unknown[]): Record<string, unknown> {
	return { object: "list", live_mode: false, has_more: false, refunds };
}

describe("createCheckout", () => {
	it("creates a hosted charge and returns its page", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider(
			[{ method: "POST", path: "/v2/charges", body: chargeFixture("charge-initiated-sar") }],
			{
				merchantId: "599424",
			},
		);
		const result = await t.createCheckout(checkoutInput({ locale: "ar" }), log.ctx);
		expect(result).toMatchObject({
			providerOrderId: CHARGE_ID,
			providerCheckoutId: CHARGE_ID,
			status: "new",
			expiresAt: new Date(1796240261603 + 30 * 60_000).toISOString(),
		});
		expect(result.checkoutUrl).toMatch(/^https:\/\/checkout\.tap\.company\//);
		expect(JSON.stringify(result.raw)).not.toContain("checkout.tap.company");
		expect(calls[0]?.headers.get("lang_code")).toBe("ar");
		expect(calls[0]?.body).toMatchObject({
			amount: 10.5,
			currency: "SAR",
			source: { id: "src_all" },
			reference: { order: "gccpay-fx-1", idempotent: "gccpay-fx-1-idem-a" },
			merchant: { id: "599424" },
			threeDSecure: true,
			customer_initiated: true,
		});
	});

	it("creates a 3-decimal KWD checkout", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{ method: "POST", path: "/v2/charges", body: chargeFixture("charge-initiated-kwd") },
		]);
		const result = await t.createCheckout(
			checkoutInput({
				orderReferenceId: "gccpay-fx-kwd",
				idempotencyKey: "gccpay-fx-kwd-idem",
				totalAmount: { amount: "1.234", currency: "KWD" },
			}),
			log.ctx,
		);
		expect(result.status).toBe("new");
		expect((calls[0]?.body as { amount: number }).amount).toBe(1.234);
	});

	it("uses the configured default source", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider(
			[
				{
					method: "POST",
					path: "/v2/charges",
					// Tap echoes the requested source on the charge it creates.
					body: withSource(chargeFixture("charge-initiated-sar"), "src_card"),
				},
			],
			{
				defaultSourceId: "src_card",
			},
		);
		const result = await t.createCheckout(checkoutInput(), log.ctx);
		expect((calls[0]?.body as { source: unknown }).source).toEqual({ id: "src_card" });
		expect(result.checkoutUrl).toBeDefined();
	});

	it("rejects invalid input before any request", async () => {
		const { tap: t, calls, log } = provider([]);
		for (const [input, code] of [
			[checkoutInput({ customer: { firstName: "Test" } }), "CUSTOMER_CONTACT_REQUIRED"],
			[checkoutInput({ allowedMethods: ["card", "mada"] }), "ALLOWED_METHODS_NOT_ENFORCEABLE"],
			[checkoutInput({ totalAmount: { amount: "1.0005", currency: "KWD" } }), "INVALID_AMOUNT"],
		] as const) {
			const error = await rejection(t.createCheckout(input, log.ctx));
			expect((error as PaymentPluginError).code).toBe(code);
			expect(isDefinitiveRejection(error)).toBe(true);
		}
		expect(calls).toHaveLength(0);
	});

	it("refuses a replayed charge whose amount or reference differs (Tap ignores the body on replay)", async () => {
		const replay = chargeFixture("charge-idempotent-replay-captured");
		for (const input of [
			checkoutInput({ totalAmount: { amount: "99.00", currency: "SAR" } }),
			checkoutInput({ orderReferenceId: "another-order" }),
			checkoutInput({ idempotencyKey: "another-key" }),
		]) {
			const { tap: t, log } = provider([{ method: "POST", path: "/v2/charges", body: replay }]);
			const error = (await rejection(t.createCheckout(input, log.ctx))) as PaymentProviderError;
			expect(error).toBeInstanceOf(PaymentProviderError);
			expect(error.message).toContain("identity mismatch");
			expect(error.rejected).toBe(false);
			expect(JSON.stringify(error.body)).not.toContain("authentication_token");
		}
	});

	it("hands out no payer URL on a replay of an already paid charge, never the return route", async () => {
		const { tap: t, log } = provider([
			{
				method: "POST",
				path: "/v2/charges",
				body: chargeFixture("charge-idempotent-replay-captured"),
			},
		]);
		const input = checkoutInput();
		const result = await t.createCheckout(input, log.ctx);
		expect(result.status).toBe("fully_refunded");
		expect(result).not.toHaveProperty("checkoutUrl");
		expect(JSON.stringify(result)).not.toContain(new URL(input.urls.return).pathname);
		expect(result.expiresAt).toBe(new Date(1796240261603 + 30 * 60_000).toISOString());
		expect(log.info.join("\n")).toContain("no longer payable");
	});

	it("returns a charge declined at creation (sandbox KNET) without its response page", async () => {
		const { tap: t, log } = provider([
			{
				method: "POST",
				path: "/v2/charges",
				body: chargeFixture("charge-declined-at-create-knet"),
			},
		]);
		const input = checkoutInput({
			orderReferenceId: "gccpay-src-src_kw.knet",
			totalAmount: { amount: "1", currency: "KWD" },
			allowedMethods: ["knet"],
		});
		const declined = chargeFixture("charge-declined-at-create-knet");
		const { tap: t2, log: log2 } = provider([
			{
				method: "POST",
				path: "/v2/charges",
				body: {
					...declined,
					reference: { ...declined.reference, idempotent: input.idempotencyKey },
				},
			},
		]);
		const result = await t2.createCheckout(input, log2.ctx);
		expect(result.status).toBe("declined");
		expect(result).not.toHaveProperty("checkoutUrl");
		expect(JSON.stringify(result)).not.toContain(new URL(input.urls.return).pathname);
		expect(JSON.stringify(result.raw)).not.toContain("response.aspx");
		// The recorded charge was created without an idempotency key. Tap echoes the key when one is
		// sent (sandbox-verified), so a response without ours is not proof of our charge.
		const error = (await rejection(t.createCheckout(input, log.ctx))) as PaymentProviderError;
		expect(error.message).toContain("identity mismatch");
	});

	it("hands out no payer URL on a replay of a charge declined at creation", async () => {
		const input = checkoutInput({
			orderReferenceId: "gccpay-src-src_kw.knet",
			totalAmount: { amount: "1", currency: "KWD" },
			allowedMethods: ["knet"],
		});
		const declined = chargeFixture("charge-declined-at-create-knet");
		// A replay answers with `method: GET` and no transaction URL (sandbox-verified).
		const replay = {
			...declined,
			method: "GET",
			transaction: { ...declined.transaction, url: null },
			reference: { ...declined.reference, idempotent: input.idempotencyKey },
		};
		const { tap: t, log } = provider([{ method: "POST", path: "/v2/charges", body: replay }]);
		const result = await t.createCheckout(input, log.ctx);
		expect(result.status).toBe("declined");
		expect(result).not.toHaveProperty("checkoutUrl");
	});

	it("refuses a response without our idempotency key", async () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.reference = { order: "gccpay-fx-1" };
		const { tap: t, log } = provider([{ method: "POST", path: "/v2/charges", body: charge }]);
		const error = (await rejection(
			t.createCheckout(checkoutInput(), log.ctx),
		)) as PaymentProviderError;
		expect(error.message).toContain("identity mismatch");
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("refuses a default source in a currency it cannot take, before any request", async () => {
		const { tap: t, calls, log } = provider([], { defaultSourceId: "src_kw.knet" });
		const error = (await rejection(
			t.createCheckout(checkoutInput(), log.ctx),
		)) as PaymentPluginError;
		expect(error.code).toBe("CURRENCY_NOT_SUPPORTED_BY_PROVIDER");
		expect(error.rejected).toBe(true);
		expect(calls).toHaveLength(0);
	});

	it("returns a charge still INITIATED past its expiry as new, with its expiry but no page", async () => {
		const fake = fakeFetch([
			{ method: "POST", path: "/v2/charges", body: chargeFixture("charge-initiated-sar") },
		]);
		const log = logs();
		const late = createTapProvider(
			{ secretKey: TAP_FIXTURE_SECRET_KEY, baseUrl: BASE_URL, fetch: fake.fetch },
			{ sleep: noSleep, now: () => new Date(1796240261603 + 31 * 60_000) },
		);
		const result = await late.createCheckout(checkoutInput(), log.ctx);
		expect(result).toMatchObject({
			status: "new",
			expiresAt: new Date(1796240261603 + 30 * 60_000).toISOString(),
		});
		expect(result).not.toHaveProperty("checkoutUrl");
	});

	it("refuses a method in a currency it cannot take, before any request", async () => {
		const { tap: t, calls, log } = provider([]);
		const error = (await rejection(
			t.createCheckout(
				checkoutInput({
					allowedMethods: ["mada"],
					totalAmount: { amount: "5.00", currency: "AED" },
				}),
				log.ctx,
			),
		)) as PaymentPluginError;
		expect(error.code).toBe("CURRENCY_NOT_SUPPORTED_BY_PROVIDER");
		expect(error.rejected).toBe(true);
		expect(calls).toHaveLength(0);
	});

	it("keeps the plugin's path-based return token out of everything it returns", async () => {
		const token = "AbCdEfGhIjKlMnOpQrStUv";
		const input = checkoutInput({
			urls: {
				return: `https://merchant.example/api/auth/gcc-payments/return/tap/${token}`,
				cancel: `https://merchant.example/api/auth/gcc-payments/return/tap/${token}/cancel`,
				notification: "https://merchant.example/api/auth/gcc-payments/webhooks/tap",
			},
		});
		const created = {
			...chargeFixture("charge-initiated-sar"),
			redirect: { status: "PENDING", url: input.urls.return },
			post: { status: "PENDING", url: input.urls.notification },
		};
		const { tap: t, log } = provider([{ method: "POST", path: "/v2/charges", body: created }]);
		const result = await t.createCheckout(input, log.ctx);
		expect(JSON.stringify(result.raw)).not.toContain(token);
		const mismatch = { ...created, amount: 99 };
		const { tap: t2, log: log2 } = provider([
			{ method: "POST", path: "/v2/charges", body: mismatch },
		]);
		const error = (await rejection(t2.createCheckout(input, log2.ctx))) as PaymentProviderError;
		expect(JSON.stringify(error.body)).not.toContain(token);
	});

	it("returns a charge still processing with no page, so its ID is not lost", async () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.status = "IN_PROGRESS";
		charge.transaction = { ...charge.transaction, url: null };
		const { tap: t, log } = provider([{ method: "POST", path: "/v2/charges", body: charge }]);
		const result = await t.createCheckout(checkoutInput(), log.ctx);
		expect(result).toMatchObject({
			providerOrderId: charge.id,
			providerCheckoutId: charge.id,
			status: "new",
		});
		expect(result).not.toHaveProperty("checkoutUrl");
		expect(log.info.join("\n")).toContain("no payable page yet");
	});

	it("still refuses a page-less processing charge that is not ours", async () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.status = "IN_PROGRESS";
		charge.amount = 99;
		charge.transaction = { ...charge.transaction, url: null };
		const { tap: t, log } = provider([{ method: "POST", path: "/v2/charges", body: charge }]);
		const error = (await rejection(
			t.createCheckout(checkoutInput(), log.ctx),
		)) as PaymentProviderError;
		expect(error.message).toContain("identity mismatch");
		expect(error.rejected).toBe(false);
	});

	it("passes Tap's refusals through as rejected provider errors", async () => {
		const { tap: t, log } = provider([
			{
				method: "POST",
				path: "/v2/charges",
				status: 400,
				body: fixture("error-1139-contact-required"),
			},
		]);
		const error = (await rejection(
			t.createCheckout(checkoutInput(), log.ctx),
		)) as PaymentProviderError;
		expect(error.providerCode).toBe("1139");
		expect(error.rejected).toBe(true);
	});

	it("leaves a timed-out create uncertain", async () => {
		const timeout = Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
		const { tap: t, log } = provider([{ method: "POST", path: "/v2/charges", error: timeout }]);
		const error = await rejection(t.createCheckout(checkoutInput(), log.ctx));
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("warns about a dropped invalid contact", async () => {
		const { tap: t, log } = provider([
			{ method: "POST", path: "/v2/charges", body: chargeFixture("charge-initiated-sar") },
		]);
		await t.createCheckout(
			checkoutInput({ customer: { firstName: "Test", email: "test@example.com", phone: "050" } }),
			log.ctx,
		);
		expect(log.warn.join("\n")).toContain("not E.164");
	});
});

describe("findCheckoutsByReference", () => {
	const listed = (charges: unknown[], hasMore = false) => ({
		object: "list",
		live_mode: false,
		has_more: hasMore,
		charges,
	});
	const other = {
		...chargeFixture("charge-captured-sar"),
		id: "chg_other_merchant",
		reference: { order: "someone-else" },
	};
	const DAY = 24 * 60 * 60 * 1000;
	const CREATED = 1796240261603;
	/** A charge of this order reference with `key`, created `ageMs` before the recorded one. */
	const attempt = (id: string, key: string, ageMs: number) => {
		const charge = chargeFixture("charge-initiated-sar");
		return {
			...charge,
			id,
			reference: { order: "gccpay-fx-1", idempotent: key },
			transaction: { ...charge.transaction, created: String(CREATED - ageMs) },
		};
	};
	const unrelated = (id: string, ageMs: number) => ({
		...attempt(id, "someone-else", ageMs),
		reference: { order: "someone-else" },
	});

	it("uses the charge list only to nominate IDs and confirms each with a read", async () => {
		const stale = { ...chargeFixture("charge-initiated-sar"), status: "INITIATED" };
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{ method: "POST", path: "/v2/charges/list", body: listed([other, stale]) },
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-captured-sar"),
			},
			{ method: "POST", path: "/v2/refunds/list", body: refundList([]) },
		]);
		const states = await t.findCheckoutsByReference("gccpay-fx-1", log.ctx);
		expect(states).toHaveLength(1);
		expect(states[0]).toMatchObject({
			providerOrderId: CHARGE_ID,
			status: "fully_captured",
			requestKey: "gccpay-fx-1-idem-a",
		});
		const list = calls[0]?.body as {
			period: { date: { from: number; to: number } };
			limit: number;
		};
		expect(list.limit).toBe(50);
		expect(list.period.date.to - list.period.date.from).toBe(30 * 24 * 60 * 60 * 1000);
		expect(calls.some((call) => call.path === "/v2/charges/chg_other_merchant")).toBe(false);
	});

	it("anchors the search period on the first create request when the plugin passes it", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([{ method: "POST", path: "/v2/charges/list", body: listed([]) }]);
		const firstRequestedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
		const states = await t.findCheckoutsByReference("gccpay-fx-1", log.ctx, {
			idempotencyKey: "gccpay-fx-1-idem-a",
			firstRequestedAt,
		});
		expect(states).toEqual([]);
		const list = calls[0]?.body as { period: { date: { from: number; to: number } } };
		const started = Date.parse(firstRequestedAt);
		expect(list.period.date.from).toBe(started - 60 * 60 * 1000);
		expect(list.period.date.to).toBeGreaterThanOrEqual(started + 60 * 60 * 1000);
		expect(list.period.date.to).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
	});

	it("returns every charge carrying the attempt's key, so the plugin can refuse the ambiguity", async () => {
		// Tap deduplicates a key for 24 hours: a replay that reached Tap just after that created a
		// second charge with the same key. Both must be reported.
		const KEY = "gccpay-fx-1-idem-a";
		const replayed = attempt("chg_replayed", KEY, 0);
		const original = attempt("chg_original", KEY, DAY + 10);
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "POST",
				path: "/v2/charges/list",
				times: 1,
				body: listed([replayed, unrelated("chg_x", DAY), attempt("chg_old_key", "old", DAY)], true),
			},
			{
				method: "POST",
				path: "/v2/charges/list",
				times: 1,
				body: listed([original, replayed, unrelated("chg_y", 3 * DAY)], false),
			},
			{ method: "GET", path: "/v2/charges/chg_replayed", body: replayed },
			{ method: "GET", path: "/v2/charges/chg_original", body: original },
		]);
		const states = await t.findCheckoutsByReference("gccpay-fx-1", log.ctx, {
			idempotencyKey: KEY,
		});
		expect(states.map((state) => state.providerOrderId)).toEqual(["chg_replayed", "chg_original"]);
		expect(states.every((state) => state.requestKey === KEY)).toBe(true);
		// A duplicate listed on two pages is read once; the last page ends the search.
		expect(calls.filter((call) => call.path === "/v2/charges/chg_replayed")).toHaveLength(1);
		expect(calls.filter((call) => call.path === "/v2/charges/list")).toHaveLength(2);
		expect(calls.some((call) => call.path === "/v2/charges/chg_old_key")).toBe(false);
	});

	it("reads every page of the period, past any key match and any age", async () => {
		// Tap's 24-hour deduplication does not bound how long a key stays in use, so a match five
		// days older than the newest one, two pages further down, is still reported.
		const KEY = "gccpay-fx-1-idem-a";
		const match = attempt(CHARGE_ID, KEY, 0);
		const old = attempt("chg_old_match", KEY, 5 * DAY);
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "POST",
				path: "/v2/charges/list",
				times: 1,
				body: listed([match, unrelated("chg_a", DAY)], true),
			},
			{
				method: "POST",
				path: "/v2/charges/list",
				times: 1,
				body: listed([unrelated("chg_b", 2 * DAY + 1)], true),
			},
			{ method: "POST", path: "/v2/charges/list", times: 1, body: listed([old], false) },
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: match },
			{ method: "GET", path: "/v2/charges/chg_old_match", body: old },
		]);
		const states = await t.findCheckoutsByReference("gccpay-fx-1", log.ctx, {
			idempotencyKey: KEY,
		});
		expect(states.map((state) => state.providerOrderId)).toEqual([CHARGE_ID, "chg_old_match"]);
		expect(states[0]?.checkoutUrl).toMatch(/^https:\/\/checkout\.tap\.company\//);
		expect(calls.filter((call) => call.path === "/v2/charges/list")).toHaveLength(3);
		expect(calls[1]?.body).toMatchObject({ starting_after: "chg_a" });
		expect(calls[2]?.body).toMatchObject({ starting_after: "chg_b" });
	});

	it("still throws when a keyed search cannot finish within the page bound", async () => {
		const KEY = "gccpay-fx-1-idem-a";
		const match = attempt(CHARGE_ID, KEY, 0);
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{ method: "POST", path: "/v2/charges/list", times: 1, body: listed([match], true) },
			// Tap keeps reporting another page, each continuing from a new row.
			...Array.from({ length: 9 }, (_, index) => ({
				method: "POST",
				path: "/v2/charges/list",
				times: 1,
				body: listed([unrelated(`chg_page_${index}`, DAY)], true),
			})),
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: match },
		]);
		// The partial answer (one match) is never returned as the whole one.
		await expect(
			t.findCheckoutsByReference("gccpay-fx-1", log.ctx, { idempotencyKey: KEY }),
		).rejects.toThrow(/incomplete: more than 10 pages/);
		expect(calls.filter((call) => call.path === "/v2/charges/list")).toHaveLength(10);
		expect(calls.some((call) => call.path === `/v2/charges/${CHARGE_ID}`)).toBe(false);
	});

	it("drops a candidate the authoritative read does not confirm", async () => {
		const { tap: t, log } = provider([
			{
				method: "POST",
				path: "/v2/charges/list",
				body: listed([chargeFixture("charge-initiated-sar")]),
			},
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: {
					...chargeFixture("charge-initiated-sar"),
					reference: { order: "changed", idempotent: "x" },
				},
			},
		]);
		expect(await t.findCheckoutsByReference("gccpay-fx-1", log.ctx)).toEqual([]);
	});

	it("returns nothing on an empty account, which Tap answers with 1249", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "POST",
				path: "/v2/charges/list",
				status: 400,
				body: fixture("error-1249-charges-not-found"),
			},
		]);
		expect(await t.findCheckoutsByReference("gccpay-fx-1", log.ctx)).toEqual([]);
		expect(calls).toHaveLength(1);
	});

	it("returns nothing on a list miss (the list lags) and throws when it cannot read every page", async () => {
		const miss = provider([{ method: "POST", path: "/v2/charges/list", body: listed([other]) }]);
		expect(await miss.tap.findCheckoutsByReference("gccpay-fx-1", miss.log.ctx)).toEqual([]);
		const endless = provider(
			Array.from({ length: 10 }, (_, index) => ({
				method: "POST",
				path: "/v2/charges/list",
				times: 1,
				body: listed([index === 0 ? other : { ...other, id: `chg_page_${index}` }], true),
			})),
		);
		await expect(
			endless.tap.findCheckoutsByReference("gccpay-fx-1", endless.log.ctx),
		).rejects.toThrow(/more than 10 pages/);
		expect(endless.calls).toHaveLength(10);
		expect(endless.calls[1]?.body).toMatchObject({ starting_after: "chg_other_merchant" });
	});
});

describe("chargeSearchPeriod", () => {
	const HOUR = 60 * 60 * 1000;
	const DAY = 24 * HOUR;
	const NOW = Date.parse("2026-12-03T12:00:00.000Z");
	// Every upper bound gets the hour of skew allowance, so it lies in this server's future (Tap's
	// sandbox accepted a `to` one hour and one day ahead).
	const rolling = { from: NOW + HOUR - 30 * DAY, to: NOW + HOUR };

	it("searches the 30 days ending an hour past now without a request time", () => {
		expect(chargeSearchPeriod(undefined, NOW)).toEqual(rolling);
	});

	it("covers the first send and every replay, with an hour of slack on each side", () => {
		const started = NOW - 3 * DAY;
		expect(chargeSearchPeriod(new Date(started).toISOString(), NOW)).toEqual({
			from: started - HOUR,
			to: started + TAP_REPLAY_WINDOW_MS + HOUR,
		});
	});

	it("ends an hour past now while the replay window is still open", () => {
		const started = NOW - 2 * HOUR;
		expect(chargeSearchPeriod(new Date(started).toISOString(), NOW)).toEqual({
			from: started - HOUR,
			to: NOW + HOUR,
		});
	});

	it("reaches a request older than 30 days, which a rolling period would miss", () => {
		const started = NOW - 45 * DAY;
		const period = chargeSearchPeriod(new Date(started).toISOString(), NOW);
		expect(period.from).toBe(started - HOUR);
		expect(period.to - period.from).toBeLessThan(31 * DAY);
	});

	it("falls back to the rolling period for an unreadable or future time", () => {
		expect(chargeSearchPeriod("not a date", NOW)).toEqual(rolling);
		expect(chargeSearchPeriod(new Date(NOW + 2 * HOUR).toISOString(), NOW)).toEqual(rolling);
	});

	it("tolerates a first request stamped slightly ahead of this server's clock", () => {
		const started = NOW + 10 * 60 * 1000;
		// It never ends before the first request plus the skew allowance.
		expect(chargeSearchPeriod(new Date(started).toISOString(), NOW)).toEqual({
			from: started - HOUR,
			to: started + HOUR,
		});
	});
});

describe("exact-key search and hosted page lifetime", () => {
	describe("Tap checkout search pagination", () => {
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

	describe("Tap payability", () => {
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
			const { tap, log } = provider([{ method: "POST", path: "/v2/charges", body: charge }]);
			const result = await tap.createCheckout(checkoutInput(), log.ctx);
			expect(result).toMatchObject({ providerOrderId: charge.id, status: "new" });
			expect(result).not.toHaveProperty("checkoutUrl");
		});
	});
});

describe("search paging, requested lifetimes, page edges and Fawry", () => {
	const HOUR = 3600000;

	const DAY = 24 * HOUR;

	const MINUTE = 60000;

	const tapProvider = (fetch: typeof globalThis.fetch, now?: () => Date) =>
		tapAdapter([], { fetch }, now === undefined ? {} : { now }).provider;

	describe("a continuation that cannot advance is an incomplete search", () => {
		it("rejects a partial Tap checkout search when the advertised next page has no cursor", async () => {
			const { provider } = tapApi();
			const row = chargeFixture("charge-initiated-sar");
			vi.spyOn(provider.client, "listCharges")
				.mockResolvedValueOnce({ charges: [row], has_more: true })
				.mockResolvedValueOnce({ charges: [], has_more: true });
			vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(row);
			await expect(provider.findCheckoutsByReference("gccpay-fx-1", ctx)).rejects.toThrow();
		});

		it("rejects a Tap checkout search whose next page repeats the cursor", async () => {
			const { provider } = tapApi();
			const row = chargeFixture("charge-initiated-sar");
			vi.spyOn(provider.client, "listCharges").mockResolvedValue({
				charges: [row],
				has_more: true,
			});
			vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(row);
			await expect(provider.findCheckoutsByReference("gccpay-fx-1", ctx)).rejects.toThrow(
				/incomplete: the list repeated page cursor/,
			);
		});

		it("rejects a Tap charge list answer that has no charges array", async () => {
			const routes = fakeFetch([
				{ method: "POST", path: "/v2/charges/list", body: { object: "list", has_more: false } },
			]);
			await expect(
				tapProvider(routes.fetch).findCheckoutsByReference("gccpay-fx-1", ctx),
			).rejects.toThrow(/unexpected shape/);
		});

		it("keeps Tap's 1249 no-charges answer an empty, complete search", async () => {
			const routes = fakeFetch([
				{
					method: "POST",
					path: "/v2/charges/list",
					status: 400,
					body: tapError("1249", "Charges not found"),
				},
			]);
			await expect(
				tapProvider(routes.fetch).findCheckoutsByReference("gccpay-fx-1", ctx),
			).resolves.toEqual([]);
		});
	});

	describe("the merchant's requested lifetime decides the hosted page", () => {
		const initiated = () => {
			const row = chargeFixture("charge-initiated-sar");
			delete row.transaction?.expiry;
			return row;
		};
		const created = (row: ReturnType<typeof initiated>) => Number(row.transaction?.created);

		it("uses the five minutes requested on a Tap replay when the charge omits its expiry", async () => {
			const row = initiated();
			const routes = fakeFetch([{ method: "POST", path: "/v2/charges", body: row }]);
			const provider = tapProvider(routes.fetch, () => new Date(created(row) + 6 * MINUTE));
			const result = await provider.createCheckout(checkoutInput({ expiresInMinutes: 5 }), ctx);
			expect(routes.calls[0]?.body).toMatchObject({ transaction: { expiry: { period: 5 } } });
			expect(result.checkoutUrl).toBeUndefined();
		});

		it("records the requested lifetime on the charge's metadata", () => {
			expect(toTapChargeRequest(checkoutInput({ expiresInMinutes: 500 })).metadata).toEqual({
				orderReferenceId: "gccpay-fx-1",
				[TAP_EXPIRY_METADATA_KEY]: "60",
			});
			expect(toTapChargeRequest(checkoutInput()).metadata).toEqual({
				orderReferenceId: "gccpay-fx-1",
			});
		});

		it("refuses merchant metadata under the reserved gcc_ prefix", () => {
			expect(() =>
				toTapChargeRequest(checkoutInput({ metadata: { [TAP_EXPIRY_METADATA_KEY]: "60" } })),
			).toThrow(expect.objectContaining({ code: "CHECKOUT_REJECTED", rejected: true }));
		});

		it("keeps the recorded five minutes on a later read that omits the expiry", () => {
			const row = initiated();
			row.metadata = { [TAP_EXPIRY_METADATA_KEY]: "5" };
			const at = (minutes: number) =>
				fromTapCharge(row, [], { now: () => new Date(created(row) + minutes * MINUTE) });
			expect(at(4).checkoutUrl).toBe(row.transaction?.url);
			expect(at(6).checkoutUrl).toBeUndefined();
			expect(at(6).expiresAt).toBe(new Date(created(row) + 5 * MINUTE).toISOString());
		});

		it("does not shorten a recorded hour to Tap's 30-minute default", () => {
			const row = initiated();
			row.metadata = { [TAP_EXPIRY_METADATA_KEY]: "60" };
			expect(tapCheckoutExpiresAt(row)).toBe(new Date(created(row) + HOUR).toISOString());
		});

		it("keeps the earlier of the recorded and the reported lifetime", () => {
			const row = chargeFixture("charge-initiated-sar");
			row.metadata = { [TAP_EXPIRY_METADATA_KEY]: "5" };
			expect(tapCheckoutExpiresAt(row)).toBe(new Date(created(row) + 5 * MINUTE).toISOString());
			expect(tapCheckoutExpiresAt(row, 45)).toBe(new Date(created(row) + 5 * MINUTE).toISOString());
		});

		it("applies Tap's 30-minute default only when the merchant set no lifetime", () => {
			const row = initiated();
			expect(tapCheckoutExpiresAt(row)).toBe(new Date(created(row) + 30 * MINUTE).toISOString());
			row.metadata = { [TAP_EXPIRY_METADATA_KEY]: "five" };
			expect(tapCheckoutExpiresAt(row)).toBeUndefined();
		});
	});

	describe("IN_PROGRESS hands out a page only for Fawry", () => {
		it("does not expose a synchronous KNET result page while processing", () => {
			const row = { ...chargeFixture("charge-declined-at-create-knet"), status: "IN_PROGRESS" };
			expect(
				fromTapCharge(row, [], { now: () => new Date(Number(row.transaction?.created) + 1000) })
					.checkoutUrl,
			).toBeUndefined();
		});

		it.each([
			["src_card", "SAR", "INITIATED"],
			["src_kw.knet", "KWD", "INITIATED"],
			["src_bh.benefit", "BHD", "INITIATED"],
			["src_eg.fawry", "EGP", "IN_PROGRESS"],
			["src_apple_pay", "SAR", "INITIATED"],
		])("checks %s page at both edges of its lifetime", (id, currency, status) => {
			const row = { ...chargeFixture("charge-initiated-sar"), source: { id }, currency, status };
			const deadline = Number(row.transaction?.created) + 30 * 60000;
			expect(fromTapCharge(row, [], { now: () => new Date(deadline - 1) }).checkoutUrl).toBe(
				row.transaction?.url,
			);
			expect(fromTapCharge(row, [], { now: () => new Date(deadline) }).checkoutUrl).toBeUndefined();
		});

		it.each([
			[{ id: "src_all", payment_method: "FAWRY" }, "EGP", true],
			[{ id: "src_bh.benefit", payment_method: "BENEFIT" }, "BHD", false],
			[{ id: "src_card", payment_method: "VISA" }, "SAR", false],
		])("IN_PROGRESS with source %o has a page: %s", (source, currency, payable) => {
			const row = {
				...chargeFixture("charge-initiated-sar"),
				source,
				currency,
				status: "IN_PROGRESS",
			};
			const state = fromTapCharge(row, [], {
				now: () => new Date(Number(row.transaction?.created) + 1000),
			});
			expect(state.checkoutUrl).toBe(payable ? row.transaction?.url : undefined);
		});
	});

	describe("the search period allows clock skew at its upper bound", () => {
		const now = Date.parse("2026-12-03T12:00:00Z");

		it("covers an already-created charge stamped 15 seconds ahead of the recovery server", () => {
			// The writer and Tap both run 15s ahead of the reader. The charge already exists.
			const first = now + 15000;
			const period = chargeSearchPeriod(new Date(first).toISOString(), now);
			expect(period.to).toBeGreaterThanOrEqual(first);
		});

		it("never ends before the first request plus the skew allowance", () => {
			for (const offset of [-HOUR, -1, 0, 15000, HOUR - 1, HOUR]) {
				const first = now + offset;
				const period = chargeSearchPeriod(new Date(first).toISOString(), now);
				expect(period.to).toBeGreaterThanOrEqual(first + HOUR);
			}
		});

		it("checks period widths at the future skew boundary", () => {
			const at = (offset: number) => chargeSearchPeriod(new Date(now + offset).toISOString(), now);
			expect(at(HOUR - 1)).toEqual({ from: now - 1, to: now + 2 * HOUR - 1 });
			expect(at(HOUR)).toEqual({ from: now, to: now + 2 * HOUR });
			expect(at(HOUR + 1)).toEqual({ from: now + HOUR - 30 * DAY, to: now + HOUR });
			for (const offset of [-2 * DAY, -HOUR, 0, HOUR - 1, HOUR]) {
				const period = at(offset);
				expect(period.to - period.from).toBeGreaterThanOrEqual(2 * HOUR);
				expect(period.to - period.from).toBeLessThanOrEqual(30 * DAY);
			}
		});

		it("reports the search incomplete when Tap refuses a period ending in the future", async () => {
			const routes = fakeFetch([
				{
					method: "POST",
					path: "/v2/charges/list",
					status: 400,
					body: tapError("1174", "invalid period"),
					times: 1,
				},
				{ method: "POST", path: "/v2/charges/list", body: { charges: [], has_more: false } },
			]);
			await expect(
				tapProvider(routes.fetch).findCheckoutsByReference("gccpay-fx-1", ctx, {
					firstRequestedAt: new Date().toISOString(),
				}),
			).rejects.toThrow(/incomplete: Tap refused a period ending in the future/);
			const sent = routes.calls.map(
				(call) => (call.body as { period: { date: { to: number } } }).period.date.to,
			);
			expect(sent).toHaveLength(2);
			expect(sent[1]).toBeLessThan(sent[0] ?? 0);
		});
	});

	describe("a configured Fawry default keeps Fawry's currency", () => {
		it("rejects an explicitly configured Fawry checkout in SAR before dispatch", async () => {
			const routes = fakeFetch([]);
			const provider = createTapProvider({
				secretKey: TAP_FIXTURE_SECRET_KEY,
				defaultSourceId: "src_eg.fawry",
				fetch: routes.fetch,
			});
			await expect(provider.createCheckout(checkoutInput(), ctx)).rejects.toMatchObject({
				rejected: true,
			});
			expect(routes.calls).toHaveLength(0);
		});

		it("refuses a Fawry default when no configured currency is EGP", () => {
			expect(() =>
				createTapProvider({
					secretKey: TAP_FIXTURE_SECRET_KEY,
					defaultSourceId: "src_eg.fawry",
					currencies: ["SAR"],
				}),
			).toThrow(/src_eg\.fawry takes EGP/);
		});

		it("builds a Fawry checkout in EGP", () => {
			const body = toTapChargeRequest(
				checkoutInput({ totalAmount: { amount: "50.00", currency: "EGP" } }),
				{ defaultSourceId: "src_eg.fawry" },
			);
			expect(body.source).toEqual({ id: "src_eg.fawry" });
		});
	});
});

describe("lost creates, recorded deadlines and search edges", () => {
	const initiated = () => chargeFixture("charge-initiated-sar");

	const provider = (routes: ReturnType<typeof fakeFetch>, now?: number) =>
		tapAdapter([], { fetch: routes.fetch }, now === undefined ? {} : { now: () => new Date(now) })
			.provider;

	const MINUTE = 60_000;

	it("refuses an authorization as a candidate for a lost charge create", async () => {
		const row = { ...initiated(), id: "auth_review", object: "authorize" };
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/charges/list", body: { charges: [row] } },
			{ method: "GET", path: /^\/v2\/authorize\//, body: row },
		]);
		const result = await provider(routes)
			.findCheckoutsByReference("gccpay-fx-1", ctx, {
				idempotencyKey: checkoutInput().idempotencyKey,
			})
			.catch(() => []);
		expect(result).toEqual([]);
	});

	it("keeps a shorter recorded lifetime on a replay that asks for an hour", async () => {
		const charge = initiated();
		delete charge.transaction?.expiry;
		charge.metadata = { gcc_expiry_minutes: "5" };
		const routes = fakeFetch([{ method: "POST", path: "/v2/charges", body: charge }]);
		const result = await provider(
			routes,
			Number(charge.transaction?.created) + 6 * 60000,
		).createCheckout(checkoutInput({ expiresInMinutes: 60 }), ctx);
		expect(result.checkoutUrl).toBeUndefined();
	});

	it("keeps a five-minute deadline when a later Tap GET loses both expiry fields", async () => {
		const charge = initiated();
		delete charge.transaction?.expiry;
		const routes = fakeFetch([
			{
				method: "POST",
				path: "/v2/charges",
				body: { ...charge, metadata: { gcc_expiry_minutes: "5" } },
			},
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		]);
		const created = Number(charge.transaction?.created);
		const api = provider(routes, created + 6 * 60000);
		const create = await api.createCheckout(checkoutInput({ expiresInMinutes: 5 }), ctx);
		expect(create.checkoutUrl).toBeUndefined();
		expect(create.expiresAt).toBe(new Date(created + 5 * 60000).toISOString());
		const later = await api.fetchOrder(charge.id, ctx);
		expect(later.expiresAt).toBe(new Date(created + 30 * 60000).toISOString());
	});

	it("keeps a future journal timestamp inside the period or reports the checkout search incomplete", async () => {
		const now = Date.now();
		const first = now + 3600000 + 60000;
		const charge = initiated();
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/charges/list", body: { charges: [charge] } },
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		]);
		try {
			const states = await provider(routes).findCheckoutsByReference("gccpay-fx-1", ctx, {
				firstRequestedAt: new Date(first).toISOString(),
				idempotencyKey: checkoutInput().idempotencyKey,
			});
			if (states.length === 0) return;
		} catch {
			return;
		}
		const sent = routes.calls[0]?.body as { period: { date: { to: number } } };
		expect(sent.period.date.to).toBeGreaterThanOrEqual(first);
	});

	it.each([
		["src_card", "SAR"],
		["src_sa.mada", "SAR"],
		["src_apple_pay", "SAR"],
		["src_google_pay", "SAR"],
		["src_samsung_pay", "SAR"],
		["src_kw.knet", "KWD"],
		["src_bh.benefit", "BHD"],
		["src_qa.qpay", "QAR"],
		["src_omannet", "OMR"],
		["src_eg.fawry", "EGP"],
	])("checks hosted-page payability for %s in %s", (id, currency) => {
		const charge = { ...initiated(), currency, source: { id } };
		const start = Number(charge.transaction?.created);
		const at = (status: string, elapsed: number) =>
			fromTapCharge({ ...charge, status }, [], { now: () => new Date(start + elapsed) })
				.checkoutUrl;
		expect(at("INITIATED", 1)).toBe(charge.transaction?.url);
		expect(at("IN_PROGRESS", 1)).toBe(id === "src_eg.fawry" ? charge.transaction?.url : undefined);
		expect(at("INITIATED", 30 * 60000)).toBeUndefined();
		for (const status of ["TIMEDOUT", "UNKNOWN", "FAILED", "ABANDONED", "CAPTURED"])
			expect(at(status, 1)).toBeUndefined();
	});

	describe("only an unambiguous empty envelope is an empty list, and cursors must advance", () => {
		it("refuses a terminal checkout page that repeats its cursor", async () => {
			const row = initiated();
			const routes = fakeFetch([
				{
					method: "POST",
					path: "/v2/charges/list",
					times: 1,
					body: { charges: [row], has_more: true },
				},
				{ method: "POST", path: "/v2/charges/list", body: { charges: [row], has_more: false } },
				{ method: "GET", path: `/v2/charges/${row.id}`, body: row },
			]);
			await expect(provider(routes).findCheckoutsByReference("gccpay-fx-1", ctx)).rejects.toThrow(
				/incomplete: the list repeated page cursor/,
			);
		});
	});

	describe("a lost checkout can only be a charge", () => {
		it("fails the search on a chg_ row whose object says otherwise", async () => {
			const row = { ...initiated(), object: "authorize" };
			const routes = fakeFetch([
				{ method: "POST", path: "/v2/charges/list", body: { charges: [row] } },
				{ method: "GET", path: `/v2/charges/${row.id}`, body: initiated() },
			]);
			await expect(provider(routes).findCheckoutsByReference("gccpay-fx-1", ctx)).rejects.toThrow(
				/incomplete: a matching row .* is not a charge/,
			);
			expect(routes.calls.some((call) => call.method === "GET")).toBe(false);
		});

		it("still reads a known authorization through the authorization endpoint", async () => {
			const auth = { ...initiated(), id: "auth_known", object: "authorize" };
			const routes = fakeFetch([{ method: "GET", path: "/v2/authorize/auth_known", body: auth }]);
			expect((await provider(routes).fetchOrder("auth_known", ctx)).providerOrderId).toBe(
				"auth_known",
			);
		});
	});

	describe("the earliest trusted Tap lifetime wins", () => {
		const created = (row: TapCharge) => Number(row.transaction?.created);

		it("takes the shortest of the request, the record and the response", () => {
			const row = initiated();
			row.metadata = { gcc_expiry_minutes: "60" };
			expect(tapCheckoutExpiresAt(row, 10)).toBe(
				new Date(created(row) + 10 * MINUTE).toISOString(),
			);
			expect(tapCheckoutExpiresAt(row)).toBe(new Date(created(row) + 30 * MINUTE).toISOString());
			delete row.transaction?.expiry;
			expect(tapCheckoutExpiresAt(row)).toBe(new Date(created(row) + 60 * MINUTE).toISOString());
			expect(tapCheckoutExpiresAt(row, 45)).toBe(
				new Date(created(row) + 45 * MINUTE).toISOString(),
			);
		});

		it("keeps a replay asking for an hour inside a recorded five minutes, with the response expiry intact", async () => {
			const charge = initiated();
			charge.metadata = { gcc_expiry_minutes: "5" };
			const routes = fakeFetch([{ method: "POST", path: "/v2/charges", body: charge }]);
			const result = await provider(routes, created(charge) + 6 * MINUTE).createCheckout(
				checkoutInput({ expiresInMinutes: 60 }),
				ctx,
			);
			expect(result.checkoutUrl).toBeUndefined();
			expect(result.expiresAt).toBe(new Date(created(charge) + 5 * MINUTE).toISOString());
		});
	});

	describe("a first-request time the period cannot contain makes the search incomplete", () => {
		it("still searches the rolling period when the time is unreadable or inside the allowance", async () => {
			const charge = initiated();
			const routes = () =>
				fakeFetch([
					{ method: "POST", path: "/v2/charges/list", body: { charges: [charge] } },
					{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
				]);
			for (const firstRequestedAt of [
				"not a time",
				new Date(Date.now() + 59 * MINUTE).toISOString(),
			]) {
				const fake = routes();
				const states = await provider(fake).findCheckoutsByReference("gccpay-fx-1", ctx, {
					firstRequestedAt,
				});
				expect(states).toHaveLength(1);
			}
		});

		it("does not list at all for a time beyond the allowance", async () => {
			const routes = fakeFetch([]);
			await expect(
				provider(routes).findCheckoutsByReference("gccpay-fx-1", ctx, {
					firstRequestedAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
				}),
			).rejects.toThrow(/incomplete: the first request .* lies outside the searchable period/);
			expect(routes.calls).toHaveLength(0);
		});
	});
});

describe("replays restricted to mada", () => {
	function tap(routes: ReturnType<typeof fakeFetch>) {
		return tapAdapter([], { fetch: routes.fetch }, { now: fixtureClock }).provider;
	}

	it("keeps a mada-only Tap replay from handing out an unrestricted hosted page", async () => {
		const charge = chargeFixture("charge-initiated-sar");
		const routes = fakeFetch([{ method: "POST", path: "/v2/charges", body: charge }]);
		const result = await tap(routes)
			.createCheckout(checkoutInput({ allowedMethods: ["mada"] }), ctx)
			.catch(() => undefined);
		expect(routes.calls[0]?.body).toMatchObject({ source: { id: "src_sa.mada" } });
		expect(result?.checkoutUrl).toBeUndefined();
	});

	describe("a Tap replay never widens the requested method selection", () => {
		const withSource = (name: string, id: string) => {
			const charge = chargeFixture(name);
			return { ...charge, source: { ...charge.source, id } };
		};

		it.each([
			["a mada-only request and a mada page", ["mada" as const], "src_sa.mada"],
			["an unrestricted request and an unrestricted page", undefined, "src_all"],
			["an unrestricted request and a narrower page", undefined, "src_sa.mada"],
			["a mada-only request and a payment token (no evidence)", ["mada" as const], "tok_review"],
		])("hands out the page for %s", async (_name, allowedMethods, source) => {
			const routes = fakeFetch([
				{ method: "POST", path: "/v2/charges", body: withSource("charge-initiated-sar", source) },
			]);
			const input = checkoutInput(allowedMethods ? { allowedMethods } : {});
			expect((await tap(routes).createCheckout(input, ctx)).checkoutUrl).toBeDefined();
		});

		it("refuses an actionable card page for a mada-only request with an identity error", async () => {
			const routes = fakeFetch([
				{
					method: "POST",
					path: "/v2/charges",
					body: withSource("charge-initiated-sar", "src_card"),
				},
			]);
			const error = await tap(routes)
				.createCheckout(checkoutInput({ allowedMethods: ["mada"] }), ctx)
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(PaymentProviderError);
			expect(isDefinitiveRejection(error)).toBe(false);
			expect((error as Error).message).toMatch(/src_card, but this request asked for src_sa\.mada/);
		});

		it("returns a replay that is no longer payable without a page, whatever its source", async () => {
			const routes = fakeFetch([
				{ method: "POST", path: "/v2/charges", body: withSource("charge-captured-sar", "src_all") },
			]);
			const result = await tap(routes).createCheckout(
				checkoutInput({ allowedMethods: ["mada"] }),
				ctx,
			);
			expect(result.checkoutUrl).toBeUndefined();
			expect(result.status).toBe("fully_captured");
		});
	});
});

describe("Tap enforces its minimum before dispatch", () => {
	it.each([
		["SAR", "0.09", "0.10"],
		["KWD", "0.099", "0.100"],
	] as const)("refuses %s %s locally and accepts %s", (currency, below, at) => {
		const refused = (() => {
			try {
				toTapChargeRequest(checkoutInput({ totalAmount: { amount: below, currency } }));
				return undefined;
			} catch (error) {
				return error;
			}
		})();
		expect(refused).toBeInstanceOf(PaymentPluginError);
		expect(refused).toMatchObject({ code: "AMOUNT_BELOW_MINIMUM", rejected: true });
		expect(
			toTapChargeRequest(checkoutInput({ totalAmount: { amount: at, currency } })).currency,
		).toBe(currency);
	});

	it("refuses a direct server-client checkout below the minimum without calling Tap", async () => {
		const routes = fakeFetch([]);
		const client = createPaymentClient({
			providers: { tap: tap({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: routes.fetch }) },
		});
		await expect(
			client.tap.createCheckout(
				checkoutInput({ totalAmount: { amount: "0.05", currency: "SAR" } }),
			),
		).rejects.toMatchObject({ code: "AMOUNT_BELOW_MINIMUM", rejected: true });
		expect(routes.calls).toHaveLength(0);
		expect(TAP_MINIMUM_AMOUNT_MINOR.SAR).toBe(10);
	});
});

it("enforces the documented BHD restriction on the configured BenefitPay hosted source", () => {
	expect(() =>
		createTapProvider({
			secretKey: TAP_FIXTURE_SECRET_KEY,
			defaultSourceId: "src_benefitpay",
			currencies: ["SAR"],
		}),
	).toThrow();
});

describe("BenefitPay is BHD-only", () => {
	it("accepts BenefitPay as the default source on a provider that enables BHD", () => {
		const provider = createTapProvider({
			secretKey: TAP_FIXTURE_SECRET_KEY,
			defaultSourceId: TAP_BENEFITPAY_SOURCE_ID,
			currencies: ["BHD", "SAR"],
		});
		expect(provider.supportedCurrencies).toEqual(["BHD", "SAR"]);
	});

	it("refuses a SAR checkout on its BenefitPay page before any request", async () => {
		const routes = fakeFetch([]);
		const provider = createTapProvider(
			{
				secretKey: TAP_FIXTURE_SECRET_KEY,
				fetch: routes.fetch,
				defaultSourceId: TAP_BENEFITPAY_SOURCE_ID,
				currencies: ["BHD", "SAR"],
			},
			{ now: fixtureClock },
		);
		const error = await provider
			.createCheckout(checkoutInput(), ctx)
			.catch((cause: unknown) => cause);
		expect(isDefinitiveRejection(error)).toBe(true);
		expect(routes.calls).toHaveLength(0);
	});
});

it("rejects STC Pay as the default source for hosted checkouts", () => {
	expect(() =>
		createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY, defaultSourceId: "src_sa.stcpay" }),
	).toThrow();
});

it("can represent the initial PENDING card charge described in Tap's card-payments guide", () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	const state = fromTapCharge(charge);
	expect(state.status).toBe("new");
	expect(state.capturedAmountMinor).toBe(0);
});

describe("hosted defaults the checkout builder cannot complete", () => {
	it.each(["src_sa.stcpay", "src_stcpay"])("refuses %s at setup", (defaultSourceId) => {
		expect(() => createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY, defaultSourceId })).toThrow(
			/cannot back a hosted checkout/,
		);
	});

	it("still accepts src_all and single-method hosted sources", () => {
		for (const defaultSourceId of ["src_all", "src_card", "src_sa.mada"])
			expect(() =>
				createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY, defaultSourceId }),
			).not.toThrow();
	});
});

it("a PENDING card charge keeps its ID, captures nothing and hands out no page", () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	const state = fromTapCharge(charge, [], { now: () => new Date(0) });
	expect(state).toMatchObject({
		providerOrderId: charge.id,
		status: "new",
		capturedAmountMinor: 0,
	});
	expect(state.checkoutUrl).toBeUndefined();
});

it("returns the unexpired card redirect on create and fetch for a PENDING hosted card", async () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	charge.source = { ...charge.source, id: "src_card" };
	const network = fakeFetch([
		{ method: "POST", path: "/v2/charges", body: charge },
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
	]);
	const provider = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, defaultSourceId: "src_card", fetch: network.fetch },
		{ now: fixtureClock },
	);
	const created = await provider.createCheckout(checkoutInput(), logs().ctx);
	const fetched = await provider.fetchOrder(charge.id, logs().ctx);
	expect([created.status, fetched.status, fetched.capturedAmountMinor]).toEqual(["new", "new", 0]);
	expect([created.checkoutUrl, fetched.checkoutUrl]).toEqual([
		charge.transaction?.url,
		charge.transaction?.url,
	]);
});

it("a PENDING charge on a source other than the card keeps its page withheld", () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	charge.source = { ...charge.source, id: "src_sa.mada" };
	expect(fromTapCharge(charge, [], { now: fixtureClock }).checkoutUrl).toBeUndefined();
	charge.source = { ...charge.source, id: "src_card" };
	expect(fromTapCharge(charge, [], { now: fixtureClock }).checkoutUrl).toBe(
		charge.transaction?.url,
	);
});

it("a pending 3DS charge that identifies the selected card method retains its unexpired page", () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	charge.source = chargeFixture("charge-captured-sar").source;
	const state = fromTapCharge(charge, [], { now: fixtureClock });
	expect(state.checkoutUrl).toBe(charge.transaction?.url);
});

it("keeps a Tap TIMEDOUT charge open, without a page, and scrubs the reason", () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "TIMEDOUT";
	charge.response = { code: "801", message: "Timed Out at https://example.test/private-marker" };
	const state = fromTapCharge(charge, [], { now: fixtureClock });
	expect([state.status, state.checkoutUrl, state.attempts?.[0]?.status]).toEqual([
		"new",
		undefined,
		"initiated",
	]);
	expect(state.failureReason).toContain("(801)");
	expect(state.failureReason).not.toContain("private-marker");
	// A code that is not a short plain one is left out of the reason.
	charge.response = { code: "sk_test_Round12Marker", message: "Timed Out" };
	expect(fromTapCharge(charge).failureReason).toBe("Timed Out");
});

it.each([
	["a wallet token", { object: "token", id: "tok_wallet", payment_method: "APPLE_PAY" }],
	["a card scheme on a hosted source", { object: "source", id: "src_all", payment_method: "VISA" }],
	["a scheme without a token ID", { object: "token", id: "src_card_x", payment_method: "VISA" }],
])("keeps a pending page withheld on %s", (_name, source) => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	charge.source = source;
	expect(fromTapCharge(charge, [], { now: fixtureClock }).checkoutUrl).toBeUndefined();
});

it("refuses a pending card-token page for a request limited to another method", async () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	charge.source = chargeFixture("charge-captured-sar").source;
	const network = fakeFetch([{ method: "POST", path: "/v2/charges", body: charge }]);
	const provider = tapAdapter([], { fetch: network.fetch }, { now: fixtureClock }).provider;
	const mada = await provider
		.createCheckout(checkoutInput({ allowedMethods: ["mada"] }), logs().ctx)
		.catch((caught: unknown) => caught);
	expect(mada).toBeInstanceOf(Error);
	expect(String(mada)).toMatch(/authenticates a card/);
	const card = fakeFetch([{ method: "POST", path: "/v2/charges", body: charge }]);
	const result = await tapAdapter(
		[],
		{ fetch: card.fetch },
		{ now: fixtureClock },
	).provider.createCheckout(checkoutInput({ allowedMethods: ["card"] }), logs().ctx);
	expect(result.checkoutUrl).toBe(charge.transaction?.url);
});

it("a PENDING mada card token has the documented 3DS payment page", () => {
	const c = chargeFixture("charge-initiated-sar");
	c.status = "PENDING";
	c.source = { object: "token", id: "tok_sample", payment_method: "MADA" };
	expect(fromTapCharge(c, [], { now: fixtureClock }).checkoutUrl).toBe(c.transaction?.url);
});

it("a mada token page answers a mada or unrestricted request and refuses a card-only one", async () => {
	const c = chargeFixture("charge-initiated-sar");
	c.status = "PENDING";
	c.source = { object: "token", id: "tok_sample", payment_method: "MADA" };
	const create = (allowedMethods?: Array<"mada" | "card">) =>
		tapAdapter([{ method: "POST", path: "/v2/charges", body: c }], {}, { now: fixtureClock })
			.provider.createCheckout(checkoutInput(allowedMethods ? { allowedMethods } : {}), logs().ctx)
			.catch((e: unknown) => e);
	expect(await create(["mada"])).toMatchObject({ checkoutUrl: c.transaction?.url });
	expect(await create()).toMatchObject({ checkoutUrl: c.transaction?.url });
	const card = await create(["card"]);
	expect(card).toBeInstanceOf(Error);
	expect(String(card)).toMatch(/authenticates a mada card/);
});

it("returns the create response's order, scoped, when the charge is already captured", async () => {
	const captured = { ...chargeFixture("charge-initiated-sar"), status: "CAPTURED" };
	const api = fakeFetch([{ method: "POST", path: "/v2/charges", body: captured }]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: api.fetch,
		merchantId: "599424",
	});
	const result = await provider.createCheckout(checkoutInput(), logs().ctx);
	expect(result.order).toMatchObject({ providerOrderId: captured.id, incompleteKind: "scope" });
	expect(result.order?.capturedAmountMinor).toBe(1050);
});

it("returns a complete create order while the charge carries no money", async () => {
	const api = fakeFetch([
		{ method: "POST", path: "/v2/charges", body: chargeFixture("charge-initiated-sar") },
	]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: api.fetch,
		merchantId: "599424",
	});
	const result = await provider.createCheckout(checkoutInput(), logs().ctx);
	expect(result.order?.incomplete).toBeUndefined();
});

it.each([
	"",
	"2027-02-30T00:00:00Z",
])("withholds the page for malformed expiry %j", (expired_at) => {
	const invoice = { ...invoiceFixture("invoice-created"), expired_at };
	const order = fromMoyasarInvoice(invoice, { now: () => new Date("2027-01-01T00:00:00Z") });
	expect(order.checkoutUrl).toBeUndefined();
});

describe("Tap merchant ownership", () => {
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

	it("skips another merchant's charge in a checkout search", async () => {
		const adapter = tap();
		const mine = { ...charge, reference: { order: "ord_r18", idempotent: "k" } };
		vi.spyOn(adapter.client, "listCharges").mockResolvedValue({
			charges: [{ ...mine, id: "chg_TS03A4120261937Bm420212699", merchant: { id: "other-store" } }],
			has_more: false,
		});
		const read = vi.spyOn(adapter.client, "retrieveCharge");
		expect(await adapter.findCheckoutsByReference("ord_r18", ctx)).toEqual([]);
		expect(read).not.toHaveBeenCalled();
	});
});
