import { describe, expect, it, vi } from "vitest";
import {
	isDefinitiveRejection,
	PaymentPluginError,
	PaymentProviderError,
} from "../../../../src/payments/core/errors";
import {
	assertTapResourceId,
	TAP_DEFAULT_BASE_URL,
	TapClient,
	tapChargeRequestDecimals,
	tapCurrencyDecimals,
	tapRefundRequestDecimals,
	toTapChargeRequest,
} from "../../../../src/payments/providers/tap";
import { TAP_UNCERTAIN_ERROR_CODES } from "../../../../src/payments/providers/tap/client";
import { createTapProvider } from "../../../../src/payments/providers/tap/provider";
import {
	tapCaptureChargeRequestSchema,
	tapCreateAuthorizeRequestSchema,
	tapCreateChargeRequestSchema,
	tapCreateRefundRequestSchema,
} from "../../../../src/payments/providers/tap/schemas";
import type { TapEmbeddedRefund, TapRefund } from "../../../../src/payments/providers/tap/types";
import { silentContext } from "../moyasar/helpers";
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

const charge = chargeFixture("charge-captured-sar");

const SECRET = "sk_test_unit";

function client(routes: Parameters<typeof fakeFetch>[0]) {
	const fake = fakeFetch(routes);
	return {
		...fake,
		client: new TapClient({
			secretKey: SECRET,
			baseUrl: BASE_URL,
			fetch: fake.fetch,
			sleep: noSleep,
		}),
	};
}

const refundBody = { charge_id: "chg_fixture", amount: 2, currency: "SAR", reason: "requested" };

const tapClient = (fetch: typeof globalThis.fetch) =>
	new TapClient({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch });

const provider = (routes: ReturnType<typeof fakeFetch>, now?: number) =>
	tapAdapter([], { fetch: routes.fetch }, now === undefined ? {} : { now: () => new Date(now) })
		.provider;

function tap(routes: ReturnType<typeof fakeFetch>) {
	return tapAdapter([], { fetch: routes.fetch }, { now: fixtureClock }).provider;
}

describe("TapClient configuration", () => {
	it("requires a secret key and refuses publishable keys", () => {
		expect(() => new TapClient({ secretKey: "" })).toThrow(PaymentPluginError);
		expect(() => new TapClient({ secretKey: "pk_test_fixture-only-not-a-real-key" })).toThrow(
			/publishable/,
		);
	});

	it("defaults to Tap's single host and trims trailing slashes", () => {
		expect(new TapClient({ secretKey: SECRET }).baseUrl).toBe(TAP_DEFAULT_BASE_URL);
		expect(new TapClient({ secretKey: SECRET, baseUrl: "https://x.test//" }).baseUrl).toBe(
			"https://x.test",
		);
	});

	it("reports the key mode", () => {
		expect(new TapClient({ secretKey: "sk_live_x" }).liveMode).toBe(true);
		expect(new TapClient({ secretKey: "sk_live_x" }).mode).toBe("live");
		expect(new TapClient({ secretKey: SECRET }).liveMode).toBe(false);
		expect(new TapClient({ secretKey: SECRET }).mode).toBe("test");
	});

	it("refuses a malformed key, which would silently skip the live_mode check", () => {
		for (const secretKey of ["sk_x", "sk_prod_123", "sk_test_", "sk_test_a b", "secret"]) {
			expect(() => new TapClient({ secretKey }), secretKey).toThrow(/sk_test_… or sk_live_…/);
		}
	});

	it("trims the key before checking it", async () => {
		expect(() => new TapClient({ secretKey: "  pk_test_x  " })).toThrow(/publishable/);
		expect(() => new TapClient({ secretKey: "   " })).toThrow(/required/);
		const fake = fakeFetch([
			{ method: "GET", path: /\/v2\/charges\//, body: chargeFixture("charge-captured-sar") },
		]);
		const tap = new TapClient({ secretKey: ` ${SECRET}\n`, baseUrl: BASE_URL, fetch: fake.fetch });
		await tap.retrieveCharge("chg_TS03A4120261937Bm420212603");
		expect(fake.calls[0]?.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
	});

	it("accepts only an absolute https base URL, or http to localhost", () => {
		for (const baseUrl of ["http://api.tap.company", "api.tap.company", "ftp://x.test", "/v2"]) {
			expect(() => new TapClient({ secretKey: SECRET, baseUrl })).toThrow(/baseUrl/);
		}
		for (const baseUrl of ["http://localhost:4010", "http://127.0.0.1:9", "http://[::1]:9"]) {
			expect(new TapClient({ secretKey: SECRET, baseUrl }).baseUrl).toBe(baseUrl);
		}
	});
});

describe("TapClient requests", () => {
	it("creates a charge with bearer auth, JSON and the language header", async () => {
		const { client: tap, calls } = client([
			{ method: "POST", path: "/v2/charges", body: chargeFixture("charge-initiated-sar") },
		]);
		const body = toTapChargeRequest(checkoutInput());
		const charge = await tap.createCharge(body, { language: "ar" });
		expect(charge.id).toBe("chg_TS03A4120261937Bm420212603");
		const [call] = calls;
		expect(call?.url).toBe(`${BASE_URL}/v2/charges`);
		expect(call?.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
		expect(call?.headers.get("content-type")).toBe("application/json");
		expect(call?.headers.get("lang_code")).toBe("ar");
		expect(call?.body).toEqual(body);
	});

	it("keeps unknown response fields (passthrough)", async () => {
		const { client: tap } = client([
			{ method: "GET", path: /\/v2\/charges\//, body: chargeFixture("charge-captured-sar") },
		]);
		const charge = await tap.retrieveCharge("chg_TS03A4120261937Bm420212603");
		expect((charge as Record<string, unknown>).protect).toBeDefined();
	});

	it("routes every endpoint to its path", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const refund = refundFixture("refund-get-sar");
		const { client: tap, calls } = client([
			{ method: "GET", path: /^\/v2\/charges\/[^/]+$/, body: charge },
			{ method: "POST", path: "/v2/charges/list", body: { object: "list", charges: [charge] } },
			{ method: "POST", path: "/v2/refunds", body: refund },
			{ method: "GET", path: /^\/v2\/refunds\/[^/]+$/, body: refund },
			{ method: "POST", path: "/v2/refunds/list", body: { object: "list", refunds: [refund] } },
			{
				method: "POST",
				path: "/v2/authorize",
				body: { ...charge, id: "auth_1", object: "authorize", status: "AUTHORIZED" },
			},
			{
				method: "GET",
				path: /^\/v2\/authorize\/[^/]+$/,
				body: { ...charge, id: "auth_1", status: "AUTHORIZED" },
			},
			{
				method: "POST",
				path: /^\/v2\/authorize\/[^/]+\/void$/,
				body: { ...charge, id: "auth_1", status: "VOID" },
			},
			{ method: "POST", path: "/v2/authorize/list", body: { object: "list", authorizes: [] } },
			{ method: "POST", path: "/v2/charges", body: charge },
		]);
		await tap.retrieveCharge("chg_1");
		expect((await tap.listCharges({ limit: 50 })).charges).toHaveLength(1);
		await tap.createRefund({
			charge_id: "chg_1",
			amount: 1,
			currency: "SAR",
			reason: "requested_by_customer",
		});
		await tap.retrieveRefund("re_1");
		expect((await tap.listRefunds({ charges: ["chg_1"] })).refunds).toHaveLength(1);
		const authorizeBody = {
			...toTapChargeRequest(checkoutInput()),
			auto: { type: "VOID" as const, time: 24 },
		};
		await tap.createAuthorize(authorizeBody);
		await tap.retrieveAuthorize("auth_1");
		expect((await tap.voidAuthorize("auth_1")).status).toBe("VOID");
		expect((await tap.listAuthorizes({})).authorizes).toEqual([]);
		const {
			source: _source,
			redirect: _redirect,
			...captureBody
		} = toTapChargeRequest(checkoutInput());
		await tap.captureAuthorize("auth_1", captureBody);
		expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			"GET /v2/charges/chg_1",
			"POST /v2/charges/list",
			"POST /v2/refunds",
			"GET /v2/refunds/re_1",
			"POST /v2/refunds/list",
			"POST /v2/authorize",
			"GET /v2/authorize/auth_1",
			"POST /v2/authorize/auth_1/void",
			"POST /v2/authorize/list",
			"POST /v2/charges",
		]);
		expect((calls.at(-1)?.body as { source: unknown }).source).toEqual({ id: "auth_1" });
		expect(calls[0]?.headers.get("content-type")).toBeNull();
	});

	it("never puts an unsafe ID into a path", async () => {
		const { client: tap, calls } = client([]);
		for (const id of [
			"",
			".",
			"..",
			"../v2/refunds",
			"chg_1/void",
			"chg 1",
			"chg_1?x=1",
			"a".repeat(129),
		]) {
			const error = await rejection(tap.retrieveCharge(id));
			expect(error).toBeInstanceOf(PaymentPluginError);
			expect((error as PaymentPluginError).code).toBe("INVALID_RESOURCE_ID");
			expect(isDefinitiveRejection(error)).toBe(true);
		}
		expect(() => assertTapResourceId("chg_TS03A4120261937Bm420212603", "charge")).not.toThrow();
		expect(calls).toHaveLength(0);
	});

	it("validates request bodies before dispatch", async () => {
		const { client: tap, calls } = client([]);
		const error = await rejection(
			tap.createRefund({ charge_id: "chg_1", amount: 1, currency: "SAR", reason: "x".repeat(250) }),
		);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect((error as PaymentProviderError).rejected).toBe(true);
		const missingReason = await rejection(
			tap.createRefund({ charge_id: "chg_1", amount: 1, currency: "SAR" } as never),
		);
		expect((missingReason as PaymentProviderError).rejected).toBe(true);
		const tooMany = await rejection(tap.listCharges({ limit: 51 }));
		expect((tooMany as PaymentProviderError).rejected).toBe(true);
		const nonHttp = await rejection(
			tap.createRefund({
				charge_id: "chg_1",
				amount: 1,
				currency: "SAR",
				reason: "requested_by_customer",
				post: { url: "javascript:alert(1)" },
			}),
		);
		expect((nonHttp as PaymentProviderError).rejected).toBe(true);
		expect(calls).toHaveLength(0);
	});

	it("accepts an AUTO automatic action on an authorization", async () => {
		const { client: tap, calls } = client([
			{
				method: "POST",
				path: "/v2/authorize",
				body: { ...chargeFixture("charge-initiated-sar"), id: "auth_1", object: "authorize" },
			},
		]);
		await tap.createAuthorize({
			...toTapChargeRequest(checkoutInput()),
			auto: { type: "AUTO", time: 24 },
		});
		expect(calls[0]?.body).toMatchObject({ auto: { type: "AUTO", time: 24 } });
	});

	it("keeps return and notification URLs out of a refused request's error body", async () => {
		const { client: tap } = client([]);
		const token = "AbCdEfGhIjKlMnOpQrStUv";
		const body = toTapChargeRequest(
			checkoutInput({
				urls: {
					return: `https://merchant.example/api/auth/gcc-payments/return/tap/${token}`,
					cancel: `https://merchant.example/api/auth/gcc-payments/return/tap/${token}/cancel`,
					notification: "https://merchant.example/api/auth/gcc-payments/webhooks/tap",
				},
			}),
		);
		const error = (await rejection(
			tap.createCharge({ ...body, amount: -1 }),
		)) as PaymentProviderError;
		expect(error.rejected).toBe(true);
		expect(JSON.stringify(error)).not.toContain(token);
		expect(JSON.stringify(error.cause)).not.toContain(token);
	});

	it("sanitizes a refused answer that echoes the request, in the error and its cause", async () => {
		const token = "AbCdEfGhIjKlMnOpQrStUv";
		const echoed = {
			...tapError("1111", "Redirect url is invalid"),
			redirect: { url: `https://merchant.example/return/tap/${token}` },
			post: { url: `https://merchant.example/webhooks/tap?t=${token}` },
			source: { id: "tok_secretcardtoken" },
		};
		const { client: tap } = client([
			{ method: "POST", path: "/v2/charges", status: 400, body: echoed },
		]);
		const error = (await rejection(
			tap.createCharge(toTapChargeRequest(checkoutInput())),
		)) as PaymentProviderError;
		expect(error.providerCode).toBe("1111");
		for (const text of [JSON.stringify(error), JSON.stringify(error.cause ?? null)]) {
			expect(text).not.toContain(token);
			expect(text).not.toContain("tok_secretcardtoken");
		}
	});

	it("sanitizes a response of an unexpected shape, in the error and its cause", async () => {
		const charge = chargeFixture("charge-initiated-sar");
		const hostedUrl = String(charge.transaction?.url);
		const { client: tap } = client([
			{ method: "GET", path: /\/v2\/charges\//, body: { ...charge, status: 42 } },
		]);
		const error = (await rejection(tap.retrieveCharge(charge.id))) as PaymentProviderError;
		expect(error.message).toContain("unexpected shape");
		expect(JSON.stringify(error)).not.toContain(hostedUrl);
		expect(JSON.stringify(error.cause)).not.toContain(hostedUrl);
		expect(JSON.stringify(error)).not.toContain("authentication_token");
	});

	it("refuses a response whose live_mode contradicts the key", async () => {
		const live = new TapClient({
			secretKey: "sk_live_unit",
			baseUrl: BASE_URL,
			fetch: fakeFetch([
				{ method: "GET", path: /\/v2\/charges\//, body: chargeFixture("charge-captured-sar") },
				{ method: "POST", path: "/v2/refunds", body: refundFixture("refund-create-sar") },
			]).fetch,
			sleep: noSleep,
		});
		const read = (await rejection(
			live.retrieveCharge("chg_TS03A4120261937Bm420212603"),
		)) as PaymentProviderError;
		expect(read.message).toContain("live_mode");
		const write = (await rejection(
			live.createRefund({ charge_id: "chg_1", amount: 1, currency: "SAR", reason: "x" }),
		)) as PaymentProviderError;
		expect(write.message).toContain("live_mode");
		expect(isDefinitiveRejection(write)).toBe(false);
	});
});

describe("TapClient errors", () => {
	it("surfaces Tap's code and description, and marks 4xx mutation refusals rejected", async () => {
		const { client: tap } = client([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: fixture("error-1161-refund-exceeds"),
			},
		]);
		const error = (await rejection(
			tap.createRefund({
				charge_id: "chg_1",
				amount: 5,
				currency: "SAR",
				reason: "requested_by_customer",
			}),
		)) as PaymentProviderError;
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(error.providerCode).toBe("1161");
		expect(error.status).toBe(400);
		expect(error.message).toBe("Requested refund amount exceeds with available captured amount");
		expect(error.rejected).toBe(true);
	});

	it("does not mark 5xx, 409 or 429 mutation answers as rejected", async () => {
		for (const status of [500, 502, 409, 429]) {
			const { client: tap, calls } = client([
				{ method: "POST", path: "/v2/charges", status, body: tapError("9999", "Internal error") },
			]);
			const error = (await rejection(
				tap.createCharge(toTapChargeRequest(checkoutInput())),
			)) as PaymentProviderError;
			expect(error.rejected).toBe(false);
			expect(calls).toHaveLength(1); // mutations never retry
		}
	});

	it("does not mark network failures or timeouts as rejected", async () => {
		const { client: tap } = client([
			{ method: "POST", path: "/v2/refunds", error: new TypeError("socket hang up") },
		]);
		const error = (await rejection(
			tap.createRefund({
				charge_id: "chg_1",
				amount: 1,
				currency: "SAR",
				reason: "requested_by_customer",
			}),
		)) as PaymentProviderError;
		expect(error.rejected).toBe(false);
		// A fixed message: the fetch error's own text never reaches the provider error.
		expect(error.message).toBe("Tap createRefund request failed: network error");
		expect(error.cause).toEqual({ name: "TypeError", timedOut: false });
	});

	it("retries GETs on 5xx and returns the eventual answer", async () => {
		const { client: tap, calls } = client([
			{
				method: "GET",
				path: /\/v2\/charges\//,
				status: 503,
				body: tapError("2101", "Server unavailable"),
				times: 2,
			},
			{ method: "GET", path: /\/v2\/charges\//, body: chargeFixture("charge-captured-sar") },
		]);
		expect((await tap.retrieveCharge("chg_TS03A4120261937Bm420212603")).status).toBe("CAPTURED");
		expect(calls).toHaveLength(3);
	});

	it("retries reads Tap rate-limits with 400/1225, but never mutations", async () => {
		const limited = tapError("1225", "API Request limit exceeded. Please try again later.");
		const read = client([
			{ method: "GET", path: /\/v2\/charges\//, status: 400, body: limited, times: 2 },
			{ method: "GET", path: /\/v2\/charges\//, body: chargeFixture("charge-captured-sar") },
		]);
		expect((await read.client.retrieveCharge("chg_TS03A4120261937Bm420212603")).status).toBe(
			"CAPTURED",
		);
		expect(read.calls).toHaveLength(3);

		const exhausted = client([
			{ method: "GET", path: /\/v2\/refunds\//, status: 400, body: limited },
		]);
		const error = (await rejection(
			exhausted.client.retrieveRefund("re_1"),
		)) as PaymentProviderError;
		expect(error.providerCode).toBe("1225");
		expect(exhausted.calls).toHaveLength(3);

		const write = client([{ method: "POST", path: "/v2/refunds", status: 400, body: limited }]);
		const throttled = (await rejection(
			write.client.createRefund({
				charge_id: "chg_1",
				amount: 1,
				currency: "SAR",
				reason: "requested_by_customer",
			}),
		)) as PaymentProviderError;
		// Throttled, never retried, and not a definitive refusal.
		expect(throttled.rateLimited).toBe(true);
		expect(throttled.rejected).toBe(false);
		expect(throttled.message).toBe("API Request limit exceeded. Please try again later.");
		expect(write.calls).toHaveLength(1);
	});

	it("bounds rate-limit retries, sleeps included, by one timeoutMs deadline", async () => {
		const limited = tapError("1225", "API Request limit exceeded. Please try again later.");
		let now = 1_000_000;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		try {
			const sleeps: number[] = [];
			const fake = fakeFetch([
				{ method: "GET", path: /\/v2\/refunds\//, status: 400, body: limited },
			]);
			const tap = new TapClient({
				secretKey: SECRET,
				baseUrl: BASE_URL,
				fetch: fake.fetch,
				timeoutMs: 1200,
				sleep: async (ms) => {
					sleeps.push(ms);
					now += ms;
				},
			});
			const error = (await rejection(tap.retrieveRefund("re_1"))) as PaymentProviderError;
			// 500ms fits in 1200ms; the next 1000ms backoff does not fit in the 700ms left.
			expect(error.providerCode).toBe("1225");
			expect(sleeps).toEqual([500]);
			expect(fake.calls).toHaveLength(2);

			const slow = fakeFetch([
				{ method: "GET", path: /\/v2\/refunds\//, status: 400, body: limited },
			]);
			const late = new TapClient({
				secretKey: SECRET,
				baseUrl: BASE_URL,
				fetch: slow.fetch,
				timeoutMs: 1200,
				// A sleep that overruns the deadline ends the read instead of sending again.
				sleep: async () => {
					now += 1300;
				},
			});
			await rejection(late.retrieveRefund("re_1"));
			expect(slow.calls).toHaveLength(1);
		} finally {
			clock.mockRestore();
		}
	});

	it("does not multiply a GET's HTTP 429 retries: the shared helper already retried it", async () => {
		const { client: tap, calls } = client([
			{ method: "GET", path: /\/v2\/refunds\//, status: 429, body: tapError("429", "Too many") },
		]);
		const error = (await rejection(tap.retrieveRefund("re_1"))) as PaymentProviderError;
		expect(error.rateLimited).toBe(true);
		expect(calls).toHaveLength(3);
	});

	it("retries a list (a POST read) Tap throttles with 1225 or 429", async () => {
		for (const [status, code] of [
			[400, "1225"],
			[429, "429"],
		] as const) {
			const { client: tap, calls } = client([
				{
					method: "POST",
					path: "/v2/refunds/list",
					status,
					body: tapError(code, "limit"),
					times: 2,
				},
				{ method: "POST", path: "/v2/refunds/list", body: { refunds: [], has_more: false } },
			]);
			expect((await tap.listRefunds({ charges: ["chg_1"] })).refunds).toEqual([]);
			expect(calls).toHaveLength(3);
		}
	});

	it("treats Tap's 9999 internal error as transient, never as a refusal", async () => {
		const { client: tap } = client([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: tapError("9999", "Internal server error"),
			},
		]);
		const error = (await rejection(
			tap.createRefund({ charge_id: "chg_1", amount: 1, currency: "SAR", reason: "x" }),
		)) as PaymentProviderError;
		expect(error.providerCode).toBe("9999");
		expect(error.rejected).toBe(false);
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it.each([
		["listRefunds", "/v2/refunds/list", "error-1251-refunds-not-found", "refunds"],
		["listCharges", "/v2/charges/list", "error-1249-charges-not-found", "charges"],
		["listAuthorizes", "/v2/authorize/list", "error-1250-authorizes-not-found", "authorizes"],
	] as const)("reads Tap's 'not found' answer to %s as an empty, complete list", async (method, path, name, key) => {
		const { client: tap, calls } = client([
			{ method: "POST", path, status: 400, body: fixture(name) },
		]);
		const list = await tap[method]({ limit: 50 });
		expect(list).toMatchObject({ [key]: [], has_more: false });
		expect(calls).toHaveLength(1);
	});

	it("does not take 1251 on a charge list, or 1249 on a refund list, for an empty list", async () => {
		const { client: tap } = client([
			{
				method: "POST",
				path: "/v2/charges/list",
				status: 400,
				body: fixture("error-1251-refunds-not-found"),
			},
		]);
		const error = (await rejection(tap.listCharges({ limit: 50 }))) as PaymentProviderError;
		expect(error.providerCode).toBe("1251");
	});

	it("does not treat Tap's 1202 duplicate-request answer as a refusal", async () => {
		const { client: tap } = client([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: tapError("1202", "Duplicate Request. Please try again later."),
			},
		]);
		const error = (await rejection(
			tap.createRefund({ charge_id: "chg_1", amount: 1, currency: "SAR", reason: "x" }),
		)) as PaymentProviderError;
		expect(error.providerCode).toBe("1202");
		expect(error.rejected).toBe(false);
		expect(error.rateLimited).toBe(false);
	});

	it("reports a not-found read with Tap's 9997 code and no retry", async () => {
		const { client: tap, calls } = client([
			{
				method: "GET",
				path: /\/v2\/charges\//,
				status: 400,
				body: fixture("error-9997-not-found"),
			},
		]);
		const error = (await rejection(
			tap.retrieveCharge("chg_doesnotexist000"),
		)) as PaymentProviderError;
		expect(error.providerCode).toBe("9997");
		expect(calls).toHaveLength(1);
	});

	it("refuses a response of the wrong shape", async () => {
		const { client: tap } = client([
			{ method: "GET", path: /\/v2\/refunds\//, body: { id: "re_1" } },
		]);
		const error = (await rejection(tap.retrieveRefund("re_1"))) as PaymentProviderError;
		expect(error.message).toContain("unexpected shape");
		expect(error.rejected).toBe(false);
	});
});

describe("Tap infrastructure error codes", () => {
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
});

describe("error classification reads every entry", () => {
	it("checks the single-code HTTP 400 classification for every published Tap bad-request code", async () => {
		const range = (start: number, end: number) =>
			Array.from({ length: end - start + 1 }, (_, delta) => start + delta);
		for (const code of [
			...range(1100, 1172),
			...range(2100, 2108),
			4100,
			4101,
			4102,
			9998,
			9999,
			1202,
			1225,
		]) {
			const client = tapClient(async () =>
				Response.json({ errors: [{ code, description: "review" }] }, { status: 400 }),
			);
			await expect(client.createRefund(refundBody)).rejects.toMatchObject({
				providerCode: String(code),
				rejected: ![1151, 2101, 9999, 1202, 1225].includes(code),
			});
		}
	});

	it("retains uncertainty when a Tap envelope also reports a gateway timeout", async () => {
		const client = tapClient(async () =>
			Response.json(
				{
					errors: [
						{ code: "1117", description: "Amount is invalid" },
						{ code: "1151", description: "Gateway timed out" },
					],
				},
				{ status: 400 },
			),
		);
		await expect(client.createRefund(refundBody)).rejects.toMatchObject({
			rejected: false,
			providerCode: "1151",
		});
	});

	it("reads a rate limit anywhere in a Tap envelope", async () => {
		const client = tapClient(async () =>
			Response.json(
				{ errors: [{ code: "1117" }, { code: "1225", description: "limit" }] },
				{ status: 400 },
			),
		);
		await expect(client.createRefund(refundBody)).rejects.toMatchObject({
			rejected: false,
			rateLimited: true,
			providerCode: "1225",
		});
	});

	it("reports the first code when no entry is uncertain", async () => {
		const client = tapClient(async () =>
			Response.json({ errors: [{ code: "1117" }, { code: "1156" }] }, { status: 400 }),
		);
		await expect(client.createRefund(refundBody)).rejects.toMatchObject({
			rejected: true,
			providerCode: "1117",
		});
	});

	it("does not read a no-rows code as an empty list when the envelope is also uncertain", async () => {
		const client = tapClient(async () =>
			Response.json(
				{ errors: [{ code: "1251", description: "Refunds not found" }, { code: "9999" }] },
				{ status: 400 },
			),
		);
		await expect(client.listRefunds({ charges: ["chg_fixture"] })).rejects.toMatchObject({
			rejected: false,
			providerCode: "9999",
		});
	});
});

describe("only an unambiguous empty envelope is an empty list, and cursors must advance", () => {
	const clientWith = (body: unknown) =>
		provider(fakeFetch([{ method: "POST", path: "/v2/refunds/list", status: 400, body }])).client;

	it("reads 1251 as no refunds only when every code in the envelope is 1251", async () => {
		await expect(
			clientWith({ errors: [{ code: "1251", description: "Refunds not found" }] }).listRefunds({
				charges: ["chg_x"],
			}),
		).resolves.toEqual({ refunds: [], has_more: false });
		await expect(
			clientWith({ errors: [{ code: "2107" }, { code: "1251" }] }).listRefunds({
				charges: ["chg_x"],
			}),
		).rejects.toBeInstanceOf(PaymentProviderError);
	});
});

describe("Tap's empty list needs the code on every original entry", () => {
	it.each([
		[[{ code: "1251", description: "Refunds not found" }]],
		[[{ code: 1251 }, { code: "1251", description: "Refunds not found" }]],
	])("returns an empty list for %o", async (errors) => {
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/refunds/list", status: 400, body: { errors } },
		]);
		expect(await tap(routes).client.listRefunds({ charges: ["chg_review"] })).toMatchObject({
			refunds: [],
		});
	});

	it.each([
		[["1251"]],
		[[{ code: "1251" }, null]],
		[[{ code: "1251" }, { code: "" }]],
	])("refuses an envelope with an unreadable entry: %o", async (errors) => {
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/refunds/list", status: 400, body: { errors } },
		]);
		await expect(tap(routes).client.listRefunds({ charges: ["chg_review"] })).rejects.toThrow();
	});
});

it("refuses a JOD refund finer than Tap's published refund request precision before POST", async () => {
	const owner = { ...refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };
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

	const { provider } = tapPass([], []);
	const create = vi
		.spyOn(provider.client, "createRefund")
		.mockResolvedValue({ ...owner, amount: 1.001, currency: "JOD" });
	await provider
		.refund(
			charge.id,
			{ idempotencyKey: request.idempotencyKey, totalAmount: { amount: "1.001", currency: "JOD" } },
			ctx,
		)
		.catch(() => undefined);
	expect(create.mock.calls.length).toBe(0);
});

describe("money precision on charge and refund requests", () => {
	const owner = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		amount: 1,
		reference: { idempotent: "review-owner" },
	};

	it.each([
		["SAR", 2, 2],
		["QAR", 2, 2],
		["AED", 2, 2],
		["USD", 2, 2],
		["EGP", 2, 2],
		["EUR", 2, 2],
		["GBP", 2, 2],
		["KWD", 3, 3],
		["BHD", 3, 3],
		["OMR", 3, 3],
		["JOD", 3, 2],
	] as const)("sends the documented charge and refund increments and uses the signing scale for %s", async (currency, chargePlaces, refundPlaces) => {
		const chargeAmount = chargePlaces === 3 ? "1.001" : "1.01";
		const refundAmount = refundPlaces === 3 ? "1.001" : "1.01";
		const body = toTapChargeRequest(
			checkoutInput({ totalAmount: { currency, amount: chargeAmount } }),
		);
		expect(body.amount).toBe(Number(chargeAmount));
		expect(tapCurrencyDecimals(currency)).toBe(chargePlaces);
		const provider = tapAdapter().provider;
		const post = vi.spyOn(provider.client, "createRefund").mockResolvedValue({
			...owner,
			amount: Number(refundAmount),
			currency,
		});
		await provider.refund(
			charge.id,
			{
				idempotencyKey: owner.reference.idempotent,
				totalAmount: { currency, amount: refundAmount },
			},
			ctx,
		);
		expect(post.mock.calls[0]?.[0].amount).toBe(Number(refundAmount));
	});

	it("rejects excess precision before either public TapClient money request reaches transport", async () => {
		const http = fakeFetch([
			{ method: "POST", path: "/v2/charges", body: charge },
			{ method: "POST", path: "/v2/refunds", body: owner },
		]);
		const client = new TapClient({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: http.fetch });
		const valid = toTapChargeRequest(
			checkoutInput({ totalAmount: { amount: "1.234", currency: "KWD" } }),
		);
		const outcomes = await Promise.allSettled([
			client.createCharge({ ...valid, amount: 1.2345 }),
			client.createRefund({
				charge_id: charge.id,
				amount: 1.2345,
				currency: "KWD",
				reason: "requested_by_customer",
			}),
		]);
		expect.soft(outcomes.map((result) => result.status)).toEqual(["rejected", "rejected"]);
		expect(http.calls.map((call) => call.path)).toEqual([]);
	});

	it("keeps the exported client's charge and refund limits apart and its wider currency domain", async () => {
		const http = fakeFetch([
			{ method: "POST", path: "/v2/charges", body: charge },
			{ method: "POST", path: "/v2/charges", body: charge },
			{ method: "POST", path: "/v2/refunds", body: owner },
			{ method: "POST", path: "/v2/refunds", body: owner },
		]);
		const client = new TapClient({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: http.fetch });
		const valid = toTapChargeRequest(
			checkoutInput({ totalAmount: { amount: "1.234", currency: "KWD" } }),
		);
		const refund = (amount: number, currency: string) =>
			client.createRefund({
				charge_id: charge.id,
				amount,
				currency,
				reason: "requested_by_customer",
			});
		const outcomes = await Promise.allSettled([
			// JOD: three decimals on a charge, two on a refund.
			client.createCharge({ ...valid, amount: 1.001, currency: "JOD" }),
			refund(1.001, "JOD"),
			refund(1.01, "JOD"),
			// A currency outside the plugin's set keeps its ISO exponent as the ceiling (TND: three on a
			// charge, two on a refund like every currency Tap does not name).
			client.createCharge({ ...valid, amount: 1.001, currency: "TND" }),
			refund(1.001, "TND"),
			// JPY has no minor unit, and a float that is not a short decimal is refused, never rounded.
			refund(1.5, "JPY"),
			refund(0.1 + 0.2, "SAR"),
			refund(1.5, "KWD"),
		]);
		expect(outcomes.map((outcome) => outcome.status)).toEqual([
			"fulfilled",
			"rejected",
			"fulfilled",
			"fulfilled",
			"rejected",
			"rejected",
			"rejected",
			"fulfilled",
		]);
		for (const outcome of outcomes)
			if (outcome.status === "rejected") expect(outcome.reason).toMatchObject({ rejected: true });
		expect(
			http.calls.map((call) => (call.body as { amount?: number } | undefined)?.amount),
		).toEqual([1.001, 1.01, 1.001, 1.5]);
	});
});

describe("precision limits on every client request", () => {
	const owner = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		amount: 1,
		reference: { idempotent: "review30-owner" },
	};

	const CURRENCIES = [
		["SAR", 2, 2],
		["AED", 2, 2],
		["QAR", 2, 2],
		["EGP", 2, 2],
		["USD", 2, 2],
		["EUR", 2, 2],
		["GBP", 2, 2],
		["KWD", 3, 3],
		["BHD", 3, 3],
		["OMR", 3, 3],
		["JOD", 3, 2],
	] as const;

	const validCharge = toTapChargeRequest(
		checkoutInput({ totalAmount: { amount: "1.234", currency: "KWD" } }),
	);

	const schemas = {
		charge: (amount: number, currency: string) =>
			tapCreateChargeRequestSchema.safeParse({ ...validCharge, amount, currency }),
		authorize: (amount: number, currency: string) =>
			tapCreateAuthorizeRequestSchema.safeParse({ ...validCharge, amount, currency }),
		capture: (amount: number, currency: string) =>
			tapCaptureChargeRequestSchema.safeParse({ ...validCharge, amount, currency }),
		refund: (amount: number, currency: string) =>
			tapCreateRefundRequestSchema.safeParse({
				charge_id: charge.id,
				amount,
				currency,
				reason: "requested_by_customer",
			}),
	};

	/** Decimal texts with exactly `places` decimals (last digit non-zero), from small to large. */
	function amountsAt(places: number): string[] {
		const out: string[] = [];
		const wholes = ["0", "1", "7", "10", "99", "1000", "12345", "999999"];
		for (const whole of wholes)
			for (let fraction = 1; fraction < 10 ** places; fraction += places === 3 ? 7 : 1) {
				const text = String(fraction).padStart(places, "0");
				if (places > 0 && text.endsWith("0")) continue;
				if (whole === "0" && places === 0) continue;
				out.push(places === 0 ? whole : `${whole}.${text}`);
			}
		if (places === 0) out.push(...wholes.filter((whole) => whole !== "0"));
		return out;
	}

	it.each(
		CURRENCIES,
	)("accepts every amount up to Tap's precision and refuses one more decimal, unrounded, for %s", (currency, chargePlaces, refundPlaces) => {
		const limits = {
			charge: chargePlaces,
			authorize: chargePlaces,
			capture: chargePlaces,
			refund: refundPlaces,
		};
		const wrong: string[] = [];
		for (const [kind, parse] of Object.entries(schemas) as Array<
			[keyof typeof schemas, (typeof schemas)[keyof typeof schemas]]
		>) {
			const limit = limits[kind];
			for (let places = 0; places <= limit; places++)
				for (const text of amountsAt(places)) {
					const result = parse(Number(text), currency);
					if (!result.success) wrong.push(`${kind} ${currency} ${text} refused`);
					else if (result.data.amount !== Number(text))
						wrong.push(`${kind} ${currency} ${text} became ${result.data.amount}`);
				}
			for (const text of amountsAt(limit + 1).slice(0, 400))
				if (parse(Number(text), currency).success)
					wrong.push(`${kind} ${currency} ${text} accepted`);
		}
		expect(wrong.slice(0, 10)).toEqual([]);
	});

	it("refuses excess precision on all four client requests before transport, and sends valid ones exactly", async () => {
		const http = fakeFetch([
			{ method: "POST", path: "/v2/charges", body: charge },
			{ method: "POST", path: "/v2/authorize", body: charge },
			{ method: "POST", path: "/v2/charges", body: charge },
			{ method: "POST", path: "/v2/refunds", body: owner },
		]);
		const client = new TapClient({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: http.fetch });
		const refund = (amount: number) =>
			client.createRefund({
				charge_id: charge.id,
				amount,
				currency: "OMR",
				reason: "requested_by_customer",
			});
		const outcomes = await Promise.allSettled([
			client.createCharge({ ...validCharge, amount: 1.2345, currency: "BHD" }),
			client.createAuthorize({ ...validCharge, amount: 1.2345, currency: "BHD" }),
			client.captureAuthorize("auth_TS01A0120261234Ab120000001", {
				...validCharge,
				amount: 1.2345,
				currency: "BHD",
			}),
			refund(1.2345),
		]);
		expect(outcomes.map((outcome) => outcome.status)).toEqual([
			"rejected",
			"rejected",
			"rejected",
			"rejected",
		]);
		for (const outcome of outcomes)
			if (outcome.status === "rejected") expect(outcome.reason).toMatchObject({ rejected: true });
		expect(http.calls).toEqual([]);
		await Promise.allSettled([
			client.createCharge({ ...validCharge, amount: 1.234, currency: "BHD" }),
			client.createAuthorize({ ...validCharge, amount: 1.234, currency: "BHD" }),
			client.captureAuthorize("auth_TS01A0120261234Ab120000001", {
				...validCharge,
				amount: 1.234,
				currency: "BHD",
			}),
			refund(1.234),
		]);
		expect(http.calls.map((call) => (call.body as { amount?: number }).amount)).toEqual([
			1.234, 1.234, 1.234, 1.234,
		]);
	});
});

it("entry: ./tap exports both precision helpers with Tap's documented decimals", () => {
	expect(
		["SAR", "KWD", "BHD", "OMR", "JOD", "USD"].map((currency) => [
			tapChargeRequestDecimals(currency),
			tapRefundRequestDecimals(currency),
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
