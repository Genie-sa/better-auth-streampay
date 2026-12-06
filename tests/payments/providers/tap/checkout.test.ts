import { describe, expect, it } from "vitest";
import {
	isDefinitiveRejection,
	PaymentPluginError,
	PaymentProviderError,
} from "../../../../src/payments/core/errors";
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
import { silentContext } from "../moyasar/helpers";
import {
	BASE_URL,
	chargeFixture,
	checkoutInput,
	type FakeRoute,
	fakeFetch,
	fixture,
	fixtureClock,
	logs,
	rejection,
	replies,
	TAP_FIXTURE_SECRET_KEY,
	tapAdapter,
	tapError,
} from "./helpers";

const ctx = silentContext();

const CHARGE_ID = "chg_TS03A4120261937Bm420212603";

function provider(routes: FakeRoute[], options: Partial<TapOptions> = {}) {
	const { provider: tap, http } = tapAdapter(
		routes,
		{ baseUrl: BASE_URL, ...options },
		{ now: fixtureClock },
	);
	return { ...http, log: logs(), t: tap };
}

function chargePost(body: unknown, status = 200): FakeRoute {
	return { method: "POST", path: "/v2/charges", status, body };
}

function refundList(refunds: unknown[]): Record<string, unknown> {
	return { object: "list", live_mode: false, has_more: false, refunds };
}

describe("createCheckout", () => {
	it("creates a hosted charge and returns its page", async () => {
		const { t, calls, log } = provider([chargePost(chargeFixture("charge-initiated-sar"))], {
			merchantId: "599424",
		});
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

	it("rejects invalid input before any request", async () => {
		const { t, calls, log } = provider([]);
		for (const [input, code] of [
			[checkoutInput({ customer: { firstName: "Test" } }), "CUSTOMER_CONTACT_REQUIRED"],
			[checkoutInput({ allowedMethods: ["card", "mada"] }), "ALLOWED_METHODS_NOT_ENFORCEABLE"],
			[checkoutInput({ totalAmount: { amount: "1.0005", currency: "KWD" } }), "INVALID_AMOUNT"],
			[
				checkoutInput({
					allowedMethods: ["mada"],
					totalAmount: { amount: "5.00", currency: "AED" },
				}),
				"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
			],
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
			const { t, log } = provider([chargePost(replay)]);
			const error = (await rejection(t.createCheckout(input, log.ctx))) as PaymentProviderError;
			expect(error).toBeInstanceOf(PaymentProviderError);
			expect(error.message).toContain("identity mismatch");
			expect(error.rejected).toBe(false);
			expect(JSON.stringify(error.body)).not.toContain("authentication_token");
		}
	});

	it("hands out no payer URL on a replay of an already paid charge, never the return route", async () => {
		const { t, log } = provider([chargePost(chargeFixture("charge-idempotent-replay-captured"))]);
		const input = checkoutInput();
		const result = await t.createCheckout(input, log.ctx);
		expect(result.status).toBe("fully_refunded");
		expect(result).not.toHaveProperty("checkoutUrl");
		expect(JSON.stringify(result)).not.toContain(new URL(input.urls.return).pathname);
		expect(result.expiresAt).toBe(new Date(1796240261603 + 30 * 60_000).toISOString());
		expect(log.info.join("\n")).toContain("no longer payable");
	});

	it("returns a charge declined at creation (sandbox KNET) without its response page", async () => {
		const input = checkoutInput({
			orderReferenceId: "gccpay-src-src_kw.knet",
			totalAmount: { amount: "1", currency: "KWD" },
			allowedMethods: ["knet"],
		});
		const declined = chargeFixture("charge-declined-at-create-knet");
		const { t, log } = provider([
			chargePost({
				...declined,
				reference: { ...declined.reference, idempotent: input.idempotencyKey },
			}),
		]);
		const result = await t.createCheckout(input, log.ctx);
		expect(result.status).toBe("declined");
		expect(result).not.toHaveProperty("checkoutUrl");
		expect(JSON.stringify(result)).not.toContain(new URL(input.urls.return).pathname);
		expect(JSON.stringify(result.raw)).not.toContain("response.aspx");
	});

	// Tap echoes the key when one is sent (sandbox-verified), so a response without ours is not ours.
	it("refuses a response without our idempotency key", async () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.reference = { order: "gccpay-fx-1" };
		const { t, log } = provider([chargePost(charge)]);
		const error = (await rejection(
			t.createCheckout(checkoutInput(), log.ctx),
		)) as PaymentProviderError;
		expect(error.message).toContain("identity mismatch");
		expect(isDefinitiveRejection(error)).toBe(false);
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
		const { t, log } = provider([chargePost(created)]);
		const result = await t.createCheckout(input, log.ctx);
		expect(JSON.stringify(result.raw)).not.toContain(token);
		const mismatch = { ...created, amount: 99 };
		const other = provider([chargePost(mismatch)]);
		const error = (await rejection(other.t.createCheckout(input, log.ctx))) as PaymentProviderError;
		expect(JSON.stringify(error.body)).not.toContain(token);
	});

	it("returns a charge still processing with no page, so its ID is not lost", async () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.status = "IN_PROGRESS";
		charge.transaction = { ...charge.transaction, url: null };
		const { t, log } = provider([chargePost(charge)]);
		const result = await t.createCheckout(checkoutInput(), log.ctx);
		expect(result).toMatchObject({
			providerOrderId: charge.id,
			providerCheckoutId: charge.id,
			status: "new",
		});
		expect(result).not.toHaveProperty("checkoutUrl");
		expect(log.info.join("\n")).toContain("no payable page yet");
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
		const { t, calls, log } = provider([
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
		const { t, calls, log } = provider([
			{ method: "POST", path: "/v2/charges/list", body: listed([]) },
		]);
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
		// Tap deduplicates a key for only 24 hours, so a later replay creates a second charge with it.
		const KEY = "gccpay-fx-1-idem-a";
		const replayed = attempt("chg_replayed", KEY, 0);
		const original = attempt("chg_original", KEY, DAY + 10);
		const { t, calls, log } = provider([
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
		expect(calls.filter((call) => call.path === "/v2/charges/chg_replayed")).toHaveLength(1);
		expect(calls.filter((call) => call.path === "/v2/charges/list")).toHaveLength(2);
		expect(calls.some((call) => call.path === "/v2/charges/chg_old_key")).toBe(false);
	});

	it("still throws when a keyed search cannot finish within the page bound", async () => {
		const KEY = "gccpay-fx-1-idem-a";
		const match = attempt(CHARGE_ID, KEY, 0);
		const { t, calls, log } = provider([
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
		const error = await rejection(
			t.findCheckoutsByReference("gccpay-fx-1", log.ctx, { idempotencyKey: KEY }),
		);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect((error as Error).message).toMatch(/incomplete: more than 10 pages/);
		expect(isDefinitiveRejection(error)).toBe(false);
		expect(calls.filter((call) => call.path === "/v2/charges/list")).toHaveLength(10);
		expect(calls.some((call) => call.path === `/v2/charges/${CHARGE_ID}`)).toBe(false);
	});

	it("drops a candidate the authoritative read does not confirm", async () => {
		const { t, log } = provider([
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
		const { t, calls, log } = provider([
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
});

describe("chargeSearchPeriod", () => {
	const HOUR = 60 * 60 * 1000;
	const DAY = 24 * HOUR;
	const NOW = Date.parse("2026-12-03T12:00:00.000Z");
	// Every upper bound gets an hour of skew allowance (Tap's sandbox accepted a `to` 25 hours ahead).
	const rolling = { from: NOW + HOUR - 30 * DAY, to: NOW + HOUR };

	it("covers the first send and every replay, with an hour of slack on each side", () => {
		const started = NOW - 3 * DAY;
		expect(chargeSearchPeriod(new Date(started).toISOString(), NOW)).toEqual({
			from: started - HOUR,
			to: started + TAP_REPLAY_WINDOW_MS + HOUR,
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
});

describe("exact-key search and hosted page lifetime", () => {
	describe("Tap payability", () => {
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
	});
});

describe("search paging, requested lifetimes, page edges and Fawry", () => {
	const tapProvider = (fetch: typeof globalThis.fetch, now?: () => Date) =>
		tapAdapter([], { fetch }, now === undefined ? {} : { now }).provider;

	describe("a continuation that cannot advance is an incomplete search", () => {
		it("rejects a partial Tap checkout search when the advertised next page has no cursor", async () => {
			const row = chargeFixture("charge-initiated-sar");
			const { provider } = tapAdapter([
				...replies("POST", "/v2/charges/list", [
					{ charges: [row], has_more: true },
					{ charges: [], has_more: true },
				]),
				{ method: "GET", path: `/v2/charges/${row.id}`, body: row },
			]);
			await expect(provider.findCheckoutsByReference("gccpay-fx-1", ctx)).rejects.toThrow(
				/incomplete: a page that says more follow has no rows to continue from/,
			);
		});
	});

	describe("the merchant's requested lifetime decides the hosted page", () => {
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
	});

	describe("IN_PROGRESS hands out a page only for Fawry", () => {
		it.each([
			[{ id: "src_all", payment_method: "FAWRY" }, "EGP", true],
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
		await expect(
			provider(routes).findCheckoutsByReference("gccpay-fx-1", ctx, {
				idempotencyKey: checkoutInput().idempotencyKey,
			}),
		).rejects.toThrow(
			/incomplete: a matching row auth_review \(object "authorize"\) is not a charge/,
		);
		expect(routes.calls.some((call) => call.method === "GET")).toBe(false);
	});

	it("keeps a five-minute deadline when a later Tap GET loses both expiry fields", async () => {
		const charge = initiated();
		delete charge.transaction?.expiry;
		const routes = fakeFetch([
			chargePost({ ...charge, metadata: { gcc_expiry_minutes: "5" } }),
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

	it.each([
		["src_kw.knet", "KWD"],
		["src_eg.fawry", "EGP"],
	])("checks hosted-page payability for %s in %s", (id, currency) => {
		const charge = { ...initiated(), currency, source: { id } };
		const start = Number(charge.transaction?.created);
		const at = (status: string, elapsed: number) =>
			fromTapCharge({ ...charge, status }, [], { now: () => new Date(start + elapsed) })
				.checkoutUrl;
		const deadline = 30 * 60000;
		const inProgressPage = id === "src_eg.fawry" ? charge.transaction?.url : undefined;
		expect(at("INITIATED", 1)).toBe(charge.transaction?.url);
		expect(at("INITIATED", deadline - 1)).toBe(charge.transaction?.url);
		expect(at("IN_PROGRESS", deadline - 1)).toBe(inProgressPage);
		expect([at("INITIATED", deadline), at("IN_PROGRESS", deadline)]).toEqual([
			undefined,
			undefined,
		]);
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
			const routes = fakeFetch([chargePost(charge)]);
			const result = await provider(routes, created(charge) + 6 * MINUTE).createCheckout(
				checkoutInput({ expiresInMinutes: 60 }),
				ctx,
			);
			expect(result.checkoutUrl).toBeUndefined();
			expect(result.expiresAt).toBe(new Date(created(charge) + 5 * MINUTE).toISOString());
		});
	});

	describe("a first-request time the period cannot contain makes the search incomplete", () => {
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
		const routes = fakeFetch([chargePost(chargeFixture("charge-initiated-sar"))]);
		await expect(
			tap(routes).createCheckout(checkoutInput({ allowedMethods: ["mada"] }), ctx),
		).rejects.toThrow(/src_all, but this request asked for src_sa\.mada/);
		expect(routes.calls[0]?.body).toMatchObject({ source: { id: "src_sa.mada" } });
	});

	describe("a Tap replay never widens the requested method selection", () => {
		const withSource = (name: string, id: string) => {
			const charge = chargeFixture(name);
			return { ...charge, source: { ...charge.source, id } };
		};

		it.each([
			["a mada-only request and a payment token (no evidence)", ["mada" as const], "tok_review"],
		])("hands out the page for %s", async (_name, allowedMethods, source) => {
			const routes = fakeFetch([chargePost(withSource("charge-initiated-sar", source))]);
			const input = checkoutInput(allowedMethods ? { allowedMethods } : {});
			expect((await tap(routes).createCheckout(input, ctx)).checkoutUrl).toBeDefined();
		});

		it("refuses an actionable card page for a mada-only request with an identity error", async () => {
			const routes = fakeFetch([chargePost(withSource("charge-initiated-sar", "src_card"))]);
			const error = await tap(routes)
				.createCheckout(checkoutInput({ allowedMethods: ["mada"] }), ctx)
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(PaymentProviderError);
			expect(isDefinitiveRejection(error)).toBe(false);
			expect((error as Error).message).toMatch(/src_card, but this request asked for src_sa\.mada/);
		});
	});
});

describe("Tap enforces its minimum before dispatch", () => {
	it.each([
		["SAR", "0.09", "0.10"],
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
});

describe("BenefitPay is BHD-only", () => {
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

describe("hosted defaults the checkout builder cannot complete", () => {
	it.each(["src_sa.stcpay"])("refuses %s at setup", (defaultSourceId) => {
		expect(() => createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY, defaultSourceId })).toThrow(
			/cannot back a hosted checkout/,
		);
	});
});

it("returns the unexpired card redirect on create and fetch for a PENDING hosted card", async () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	charge.source = { ...charge.source, id: "src_card" };
	const network = fakeFetch([
		chargePost(charge),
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
	["a scheme without a token ID", { object: "token", id: "src_card_x", payment_method: "VISA" }],
])("keeps a pending page withheld on %s", (_name, source) => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	charge.source = source;
	expect(fromTapCharge(charge, [], { now: fixtureClock }).checkoutUrl).toBeUndefined();
});

it("returns the create response's order, scoped, when the charge is already captured", async () => {
	const captured = { ...chargeFixture("charge-initiated-sar"), status: "CAPTURED" };
	const api = fakeFetch([chargePost(captured)]);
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
	const api = fakeFetch([chargePost(chargeFixture("charge-initiated-sar"))]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: api.fetch,
		merchantId: "599424",
	});
	const result = await provider.createCheckout(checkoutInput(), logs().ctx);
	expect(result.order?.incomplete).toBeUndefined();
});

describe("Tap merchant ownership", () => {
	it("skips another merchant's charge in a checkout search", async () => {
		const foreign = {
			...chargeFixture("charge-captured-sar"),
			id: "chg_TS03A4120261937Bm420212699",
			merchant: { id: "other-store" },
			reference: { order: "ord_r18", idempotent: "k" },
		};
		const { provider: adapter, http } = tapAdapter(
			[{ method: "POST", path: "/v2/charges/list", body: { charges: [foreign], has_more: false } }],
			{ merchantId: "review-store" },
		);
		expect(await adapter.findCheckoutsByReference("ord_r18", ctx)).toEqual([]);
		expect(http.calls.map((call) => call.path)).toEqual(["/v2/charges/list"]);
	});
});
