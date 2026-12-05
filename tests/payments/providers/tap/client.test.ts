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
	toTapChargeRequest,
} from "../../../../src/payments/providers/tap";
import {
	BASE_URL,
	chargeFixture,
	checkoutInput,
	fakeFetch,
	fixture,
	noSleep,
	refundFixture,
	tapError,
} from "./helpers";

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

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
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
