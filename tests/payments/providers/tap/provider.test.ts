import { describe, expect, it } from "vitest";
import {
	isDefinitiveRejection,
	PaymentPluginError,
	PaymentProviderError,
} from "../../../../src/payments/core/errors";
import { ledgerKey, ledgerKeyForEvent } from "../../../../src/payments/core/ledger";
import { PAYMENT_CURRENCIES } from "../../../../src/payments/core/money";
import type { PaymentRefundArgs } from "../../../../src/payments/core/types";
import { tap } from "../../../../src/payments/providers/tap";
import {
	createTapProvider,
	type TapOptions,
} from "../../../../src/payments/providers/tap/provider";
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
	webhookFixture,
	webhookPayload,
	webhookRequest,
	withOwnKey,
} from "./helpers";

/** A lookup without the order its read returned (round 13, finding A): the outcome alone. */
function withoutOrder<T extends { order?: unknown }>(lookup: T): Omit<T, "order"> {
	const { order: _order, ...outcome } = lookup;
	return outcome;
}

const CHARGE_ID = "chg_TS03A4120261937Bm420212603";

function provider(routes: Parameters<typeof fakeFetch>[0], options: Partial<TapOptions> = {}) {
	const fake = fakeFetch(routes);
	const log = logs();
	return {
		...fake,
		log,
		tap: createTapProvider(
			{ secretKey: TAP_FIXTURE_SECRET_KEY, baseUrl: BASE_URL, fetch: fake.fetch, ...options },
			{ sleep: noSleep, now: fixtureClock },
		),
	};
}

/** A charge whose hosted source is `id`, as Tap records the source a create asked for. */
function withSource(charge: ReturnType<typeof chargeFixture>, id: string) {
	return { ...charge, source: { ...charge.source, id } };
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

describe("tap() descriptor", () => {
	it("declares v1 capabilities, currencies and methods", () => {
		const { tap: provider_ } = provider([]);
		expect(provider_.id).toBe("tap");
		expect(provider_.capabilities).toEqual({
			partialRefund: true,
			multipleRefunds: true,
			manualCapture: false,
			partialCapture: false,
			void: false,
			cancelPendingCheckout: false,
			enforcesAllowedMethods: true,
			refundNotificationUrl: true,
			operationReferences: false,
			refundsCarryRequestKey: true,
			replayableCreateWindowMs: 86_400_000,
			replayableRefundWindowMs: 86_400_000,
		});
		expect(provider_.supportedCurrencies).toEqual(PAYMENT_CURRENCIES);
		expect(provider_.supportedMethods).toEqual([
			"card",
			"mada",
			"applepay",
			"googlepay",
			"samsungpay",
			"knet",
			"benefit",
			"qpay",
			"omannet",
		]);
		expect(provider_.minimumAmountMinor).toMatchObject({ SAR: 10, KWD: 100, JOD: 100 });
		expect(provider_.display.displayName).toBe("Tap");
		expect(
			"voidPayment" in provider_ || "cancelCheckout" in provider_ || "capture" in provider_,
		).toBe(false);
		expect(typeof provider_.findCheckoutsByReference).toBe("function");
		expect(typeof provider_.findRefund).toBe("function");
		expect(typeof provider_.resolveWebhookTarget).toBe("function");
	});

	it("merges display overrides", () => {
		expect(provider([], { display: { displayName: "Pay by card" } }).tap.display.displayName).toBe(
			"Pay by card",
		);
	});

	it("validates configuration", () => {
		expect(() => tap({ secretKey: "" })).toThrow(PaymentPluginError);
		expect(() => tap({ secretKey: "pk_test_x" })).toThrow(/publishable/);
		expect(() => tap({ secretKey: "sk_test_x", defaultSourceId: "tok_123" })).toThrow(
			/defaultSourceId/,
		);
		expect(() => tap({ secretKey: "sk_test_x", baseUrl: "http://api.tap.company" })).toThrow(
			/baseUrl/,
		);
	});

	it("refuses a default source whose method takes none of the configured currencies", () => {
		expect(() =>
			tap({ secretKey: "sk_test_x", defaultSourceId: "src_kw.knet", currencies: ["SAR", "AED"] }),
		).toThrow(/src_kw\.knet|knet, which takes KWD/);
		expect(() =>
			tap({ secretKey: "sk_test_x", defaultSourceId: "src_apple_pay", currencies: ["EUR"] }),
		).toThrow(/applepay/);
		// One usable currency is enough: the rest are refused per checkout.
		expect(
			tap({ secretKey: "sk_test_x", defaultSourceId: "src_kw.knet", currencies: ["SAR", "KWD"] })
				.supportedCurrencies,
		).toEqual(["SAR", "KWD"]);
		expect(
			tap({ secretKey: "sk_test_x", defaultSourceId: "src_apple_pay", currencies: ["OMR"] }).id,
		).toBe("tap");
	});

	it("reports bad configuration as PROVIDER_NOT_CONFIGURED, like moyasar()", () => {
		const bad: unknown[] = [
			{ secretKey: "sk_test_x", defaultSourceId: "src_sa.mada", currencies: ["KWD"] },
			undefined,
			{ secretKey: "sk_x" },
			{ secretKey: "sk_test_x", currencies: [] },
			{ secretKey: "sk_test_x", currencies: ["SAR", "SAR"] },
			{ secretKey: "sk_test_x", currencies: ["XYZ"] },
			{ secretKey: "sk_test_x", methods: ["stcpay"] },
			{ secretKey: "sk_test_x", defaultSourceId: "src_kw.knet", methods: ["card"] },
		];
		for (const options of bad) {
			let error: unknown;
			try {
				tap(options as TapOptions);
			} catch (caught) {
				error = caught;
			}
			expect((error as PaymentPluginError | undefined)?.code, JSON.stringify(options)).toBe(
				"PROVIDER_NOT_CONFIGURED",
			);
		}
	});

	it("exposes the key's mode", () => {
		expect(provider([]).tap.mode).toBe("test");
		expect(tap({ secretKey: "sk_live_x" }).mode).toBe("live");
	});

	it("scopes currencies and methods to what the merchant account enables", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([], {
			currencies: ["KWD", "SAR"],
			methods: ["card", "knet"],
		});
		expect(t.supportedCurrencies).toEqual(["KWD", "SAR"]);
		expect(t.supportedMethods).toEqual(["card", "knet"]);
		expect(t.minimumAmountMinor).toEqual({ KWD: 100, SAR: 10 });
		for (const [input, code] of [
			[
				checkoutInput({ totalAmount: { amount: "5.00", currency: "AED" } }),
				"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
			],
			[checkoutInput({ allowedMethods: ["mada"] }), "ALLOWED_METHODS_NOT_ENFORCEABLE"],
		] as const) {
			const error = (await rejection(t.createCheckout(input, log.ctx))) as PaymentPluginError;
			expect(error.code).toBe(code);
			expect(error.rejected).toBe(true);
		}
		expect(calls).toHaveLength(0);
	});

	it("trims the key once and verifies webhooks with the trimmed key", async () => {
		const { tap: t, log } = provider([], { secretKey: `  ${TAP_FIXTURE_SECRET_KEY}\n` });
		const result = await t.verifyWebhook(webhookRequest(webhookFixture("refund-sar")), log.ctx);
		expect(result.ok).toBe(true);
	});
});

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

describe("fetchOrder", () => {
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
			// Rewritten expectation (fixer, round 28, adapter important 3): discovery read the refund's own
			// record and positively identified it, so the key is promoted explicitly to confirmed (absent
			// used to mean the same).
			requestKeyAttribution: "confirmed",
			createdAt: new Date(1796240476670).toISOString(),
		});
	});

	it("gives embedded refunds the references and request keys of their listed full objects", async () => {
		const partial = chargeFixture("charge-partially-refunded-sar");
		const [first, second] = partial.refunds?.refund ?? [];
		const listed = [
			{
				...refundFixture("refund-get-sar"),
				id: first?.id ?? "",
				// Either copy can be stale (review round 10, important 1): the refund's own read
				// decides. Without it, the final state one checked copy shows stands (round 16, engine
				// item 4: states only move forward), so the embedded success is booked.
				status: "PENDING",
			},
			// Another charge's refund with a request key of its own (round 26). Built from the same
			// recorded refund it would state this refund's key too, and a row of another charge that
			// states a key leaves that key unresolved for this charge's refund (residual y1).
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

	// Rewritten in round 15 (engine important 8), and again in round 19 (adapter important 3, residual
	// r3): a new list-only row the charge does not embed, settled or not, is booked only from its own
	// read, so a pending row never reserves money on the list's word. A read that fails (a socket
	// error) or answers for another charge leaves the row out; the contested row (another currency)
	// is read as before. Every row left out keeps the snapshot a gap.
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
		// The wrong-currency row gets its bounded read (review round 10, important 7); each new
		// list-only row gets one too, and neither confirms it.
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

	// Rewritten in round 15 (engine important 8). Changed in the F11-1 fix (live round 11), and again
	// in round 19 (adapter blocker 1 and important 3): the charge's refund summary proves an amount,
	// not a refund's identity, so it no longer stands in for a read. Every new list-only row, settled
	// or not, is booked from its own read; the pending row's read shows it settled.
	it("books new list-only refunds from their own reads, settled or not", async () => {
		// The pending refund has its own request key (round 24, adapter blocker 1: `withOwnKey`): two
		// refunds whose copies state one key contest it, and the read is a gap.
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

	it("pages through every refund list page, so a charge with 26+ unembedded refunds is counted", async () => {
		const listed = refundFixture("refund-get-sar");
		const page = (from: number, count: number, hasMore: boolean) => ({
			...refundList(
				// Each refund has its own request key (round 24, adapter blocker 1: `withOwnKey`): copies of
				// two refunds that state one key contest it, and the read is a gap with a warning.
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
		// Changed in the F11-1 fix (live round 11), and again in round 19 (adapter blocker 1): a refund
		// summary no longer stands in for identity, so the charge embeds the 80 refunds and the test is
		// about the pages alone; list rows the charge embeds need no read of their own.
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
			// Round 14 (adapter blocker 2): the first page, read again after a paginated list.
			{ method: "POST", path: "/v2/refunds/list", body: page(0, 50, true) },
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		expect(state.operations?.filter((operation) => operation.kind === "refunded")).toHaveLength(80);
		expect(state.refundedAmountMinor).toBe(800);
		expect(log.warn).toHaveLength(0);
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
						: // Each with a request key of its own (round 26): rows of another charge that
							// state the first refund's key would leave that key unresolved, a gap.
							withOwnKey({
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
		// Twenty pages, then the first page once more (round 16, docs review): the bound is reported
		// only when the head is confirmed unchanged.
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
						: // Each with a request key of its own (round 26): rows of another charge that
							// state the first refund's key would leave that key unresolved, a gap.
							withOwnKey({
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
			// A refund created during the search now heads the list: the rows the search could not
			// reach are no longer only the oldest ones, so the bound is not the whole explanation.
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

	it("produces the same ledger keys as the webhook events", async () => {
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-partially-refunded-sar"),
			},
		]);
		const state = await t.fetchOrder(CHARGE_ID, log.ctx);
		const fromFetch = (state.operations ?? []).map((operation) => ledgerKey(t, operation));
		const fromWebhooks = t
			.toCanonicalEvents(chargeFixture("charge-partially-refunded-sar") as never)
			.flatMap((event) =>
				event.kind === "captured" || event.kind === "refunded" ? [ledgerKeyForEvent(t, event)] : [],
			);
		expect(fromFetch).toEqual(fromWebhooks);
		const refundWebhook = t.toCanonicalEvents(JSON.parse(webhookFixture("refund-sar").rawBody))[0];
		if (refundWebhook?.kind !== "refunded") throw new Error("expected a refund event");
		expect(fromFetch).toContain(ledgerKeyForEvent(t, refundWebhook));
	});

	it("routes authorization IDs to the authorize endpoint", async () => {
		const authorize = {
			...chargeFixture("charge-initiated-sar"),
			id: "auth_1",
			object: "authorize",
			status: "AUTHORIZED",
		};
		const {
			tap: t,
			calls,
			log,
		} = provider([{ method: "GET", path: "/v2/authorize/auth_1", body: authorize }]);
		expect((await t.fetchOrder("auth_1", log.ctx)).status).toBe("authorised");
		expect(calls[0]?.path).toBe("/v2/authorize/auth_1");
	});

	it.each([
		[400, tapError("1113", "Invalid charge id")],
		[400, tapError("1115", "Charge not found")],
		[404, { message: "Not Found" }],
	] as const)("maps a %i not-found answer to ORDER_NOT_FOUND", async (status, body) => {
		const { tap: t, log } = provider([{ method: "GET", path: /\/v2\/charges\//, status, body }]);
		const error = (await rejection(t.fetchOrder(CHARGE_ID, log.ctx))) as PaymentPluginError;
		expect(error.code).toBe("ORDER_NOT_FOUND");
	});

	it("maps Tap's not-found answer to ORDER_NOT_FOUND", async () => {
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: /\/v2\/charges\//,
				status: 400,
				body: fixture("error-9997-not-found"),
			},
		]);
		const error = (await rejection(
			t.fetchOrder("chg_doesnotexist000", log.ctx),
		)) as PaymentPluginError;
		expect(error.code).toBe("ORDER_NOT_FOUND");
		expect((error.cause as PaymentProviderError).providerCode).toBe("9997");
	});

	it("does not hide other failures", async () => {
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: /\/v2\/charges\//,
				status: 401,
				body: tapError("2104", "Invalid API Key"),
			},
		]);
		const error = (await rejection(t.fetchOrder(CHARGE_ID, log.ctx))) as PaymentProviderError;
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(error.providerCode).toBe("2104");
	});

	it("refuses a response for a different charge", async () => {
		const { tap: t, log } = provider([
			{ method: "GET", path: /\/v2\/charges\//, body: chargeFixture("charge-failed") },
		]);
		const error = (await rejection(t.fetchOrder(CHARGE_ID, log.ctx))) as PaymentProviderError;
		expect(error.message).toContain("identity mismatch");
	});
});

function refundList(refunds: unknown[]): Record<string, unknown> {
	return { object: "list", live_mode: false, has_more: false, refunds };
}

/** The refund ours (`refund-get-sar`, key `gccpay-fx-1-rf-a-idem`) on the partially refunded charge. */
const OUR_REFUND_ID = "re_TS05A1620261941Fi990212576";

/**
 * The refund list of the recorded partially refunded charge, newest first, as full objects: ours
 * carries this suite's references, the others someone else's key.
 */
function partialRefundList(): Parameters<typeof fakeFetch>[0][number] {
	const charge = chargeFixture("charge-partially-refunded-sar");
	const ours = refundFixture("refund-get-sar");
	return {
		method: "POST",
		path: "/v2/refunds/list",
		body: refundList(
			[...(charge.refunds?.refund ?? [])].reverse().map((entry) => ({
				...ours,
				id: entry.id,
				amount: entry.amount,
				...(entry.id === OUR_REFUND_ID ? {} : { reference: { idempotent: `other-${entry.id}` } }),
			})),
		),
	};
}

/** Reads of the other refunds listed on the recorded charge, each with someone else's key. */
function otherRefundReads(): Parameters<typeof fakeFetch>[0] {
	return [
		"re_TS03A3520261941Mi990212353",
		"re_TS02A3320261941Pc9b0212644",
		"re_TS01A1820261941n2BP0212243",
	].map((id) => ({
		method: "GET",
		path: `/v2/refunds/${id}`,
		body: { ...refundFixture("refund-get-sar"), id, reference: { idempotent: `other-${id}` } },
	}));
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

describe("refund", () => {
	it("refunds with reason, references and per-request notification URL", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{ method: "POST", path: "/v2/refunds", body: refundFixture("refund-create-sar") },
		]);
		const result = await t.refund(CHARGE_ID, refundArgs(), log.ctx);
		expect(calls[0]?.body).toEqual({
			charge_id: CHARGE_ID,
			amount: 2,
			currency: "SAR",
			reason: "requested_by_customer",
			reference: { merchant: "gccpay-fx-1-rf-a", idempotent: "gccpay-fx-1-rf-a-idem" },
			post: { url: "https://merchant.example/api/auth/gcc-payments/webhooks/tap" },
		});
		expect(result).toMatchObject({
			refundId: "re_TS05A1620261941Fi990212576",
			providerOrderId: CHARGE_ID,
			amountMinor: 200,
			state: "succeeded",
			operations: [
				{
					id: "re_TS05A1620261941Fi990212576",
					kind: "refunded",
					reference: "gccpay-fx-1-rf-a",
					state: "succeeded",
				},
			],
		});
	});

	it("refunds 3-decimal amounts exactly", async () => {
		const refund = refundFixture("refund-create-kwd");
		const {
			tap: t,
			calls,
			log,
		} = provider([{ method: "POST", path: "/v2/refunds", body: refund }]);
		const result = await t.refund(
			refund.charge_id,
			refundArgs({
				totalAmount: { amount: "0.123", currency: "KWD" },
				merchantRefundId: "gccpay-fx-kwd-rf-a",
				idempotencyKey: "gccpay-fx-kwd-rf-a-idem",
			}),
			log.ctx,
		);
		expect((calls[0]?.body as { amount: number }).amount).toBe(0.123);
		expect(result.amountMinor).toBe(123);
	});

	it("passes a custom reason and refuses one Tap would reject", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{ method: "POST", path: "/v2/refunds", body: refundFixture("refund-create-sar") },
		]);
		await t.refund(CHARGE_ID, refundArgs({ reason: "  duplicate  " }), log.ctx);
		expect((calls[0]?.body as { reason: string }).reason).toBe("duplicate");
		const error = await rejection(
			t.refund(CHARGE_ID, refundArgs({ reason: "r".repeat(250) }), log.ctx),
		);
		expect(isDefinitiveRejection(error)).toBe(true);
		expect(calls).toHaveLength(1);
	});

	it.each([
		["PENDING", "pending"],
		["IN_PROGRESS", "pending"],
		["ACCEPTED", "pending"],
		["TIMED_OUT", "unknown"],
		["FAILED", "failed"],
		["DECLINED", "failed"],
	] as const)("reports a %s refund as %s", async (status, state) => {
		const { tap: t, log } = provider([
			{
				method: "POST",
				path: "/v2/refunds",
				body: { ...refundFixture("refund-create-sar"), status },
			},
		]);
		const result = await t.refund(CHARGE_ID, refundArgs(), log.ctx);
		expect(result.state).toBe(state);
		expect(result.operations?.[0]?.state).toBe(state);
	});

	it.each([
		"503",
		"504",
	])("maps a method refusal (%s) to REFUND_NOT_SUPPORTED_FOR_METHOD", async (code) => {
		const { tap: t, log } = provider([
			{
				method: "POST",
				path: "/v2/refunds",
				body: {
					...refundFixture("refund-create-sar"),
					status: "FAILED",
					response: { code, message: "Partial Refund not Supported" },
				},
			},
		]);
		const error = (await rejection(
			t.refund(CHARGE_ID, refundArgs(), log.ctx),
		)) as PaymentPluginError;
		expect(error.code).toBe("REFUND_NOT_SUPPORTED_FOR_METHOD");
		expect(error.rejected).toBe(true);
	});

	it("maps a 504 error envelope too", async () => {
		const { tap: t, log } = provider([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: tapError("504", "Partial Refund not Supported"),
			},
		]);
		const error = (await rejection(
			t.refund(CHARGE_ID, refundArgs(), log.ctx),
		)) as PaymentPluginError;
		expect(error.code).toBe("REFUND_NOT_SUPPORTED_FOR_METHOD");
	});

	it("maps 1161 to REFUND_EXCEEDS_CAPTURED", async () => {
		const { tap: t, log } = provider([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: fixture("error-1161-refund-exceeds"),
			},
		]);
		const error = (await rejection(
			t.refund(CHARGE_ID, refundArgs(), log.ctx),
		)) as PaymentPluginError;
		expect(error.code).toBe("REFUND_EXCEEDS_CAPTURED");
		expect(error.rejected).toBe(true);
	});

	it("keeps a 1202 non-rejected when a complete search finds no refund with this key", async () => {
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
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-partially-refunded-sar"),
			},
			partialRefundList(),
		]);
		const error = (await rejection(
			t.refund(
				CHARGE_ID,
				refundArgs({ idempotencyKey: "new-key", merchantRefundId: "new-ref" }),
				log.ctx,
			),
		)) as PaymentProviderError;
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(error.providerCode).toBe("1202");
		expect(isDefinitiveRejection(error)).toBe(false);
		expect(error.rateLimited).toBe(false);
		expect(error.message).toContain("whether the refund exists is not known");
		expect(error.message).toContain("can lag");
		// The listed objects carry their references, so no refund needs its own read.
		expect(calls.filter((call) => /^\/v2\/refunds\/re_/.test(call.path))).toHaveLength(0);
		expect(calls.some((call) => call.path === "/v2/charges/list")).toBe(false);
	});

	it("keeps a 1202 non-rejected when the search cannot finish", async () => {
		const { tap: t, log } = provider([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: tapError("1202", "Duplicate Request. Please try again later."),
			},
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, error: new TypeError("socket hang up") },
		]);
		const error = (await rejection(
			t.refund(CHARGE_ID, refundArgs(), log.ctx),
		)) as PaymentProviderError;
		expect(error.providerCode).toBe("1202");
		expect(isDefinitiveRejection(error)).toBe(false);
		expect(log.warn.join("\n")).toContain("has an unknown outcome");
		expect(log.error).toEqual([]);
	});

	it("does not recover or remap a refund throttled with 1225", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: tapError("1225", "API Request limit exceeded. Please try again later."),
			},
		]);
		const error = (await rejection(
			t.refund(CHARGE_ID, refundArgs(), log.ctx),
		)) as PaymentProviderError;
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(error.rateLimited).toBe(true);
		expect(isDefinitiveRejection(error)).toBe(false);
		expect(error.message).toBe("API Request limit exceeded. Please try again later.");
		expect(calls).toHaveLength(1);
	});

	it("never takes an unrelated refund of the same amount for a timed-out one", async () => {
		const timeout = Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
		const foreign = refundFixture("refund-get-sar");
		const charge = {
			...chargeFixture("charge-captured-sar"),
			refunds: { refund: [{ id: foreign.id, amount: 2, currency: "SAR", status: "REFUNDED" }] },
		};
		const { tap: t, log } = provider([
			{ method: "POST", path: "/v2/refunds", error: timeout },
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: refundList([foreign]) },
			{ method: "GET", path: `/v2/refunds/${foreign.id}`, body: foreign },
		]);
		const error = (await rejection(
			t.refund(
				CHARGE_ID,
				refundArgs({ merchantRefundId: "local-command", idempotencyKey: "local-command-idem" }),
				log.ctx,
			),
		)) as PaymentProviderError;
		expect(error.message).toContain("timed out");
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("returns the existing refund when 1202 answers a request that already succeeded", async () => {
		const { tap: t, log } = provider([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: tapError("1202", "Duplicate Request. Please try again later."),
			},
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-partially-refunded-sar"),
			},
			// The refund list lags (Tap answers 1251), so every embedded refund is read instead.
			{
				method: "POST",
				path: "/v2/refunds/list",
				status: 400,
				body: fixture("error-1251-refunds-not-found"),
			},
			...otherRefundReads(),
			{
				method: "GET",
				path: "/v2/refunds/re_TS05A1620261941Fi990212576",
				body: refundFixture("refund-get-sar"),
			},
		]);
		const result = await t.refund(CHARGE_ID, refundArgs(), log.ctx);
		expect(result).toMatchObject({ refundId: "re_TS05A1620261941Fi990212576", state: "succeeded" });
	});

	it("recovers the refund after a timeout from the refund list, confirmed by one read", async () => {
		const timeout = Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{ method: "POST", path: "/v2/refunds", error: timeout },
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-partially-refunded-sar"),
			},
			partialRefundList(),
			...otherRefundReads(),
			{
				method: "GET",
				path: "/v2/refunds/re_TS05A1620261941Fi990212576",
				body: refundFixture("refund-get-sar"),
			},
		]);
		const result = await t.refund(CHARGE_ID, refundArgs(), log.ctx);
		expect(result.refundId).toBe("re_TS05A1620261941Fi990212576");
		expect(calls.filter((call) => call.path === "/v2/refunds")).toHaveLength(1);
		expect(calls.filter((call) => call.path.startsWith("/v2/refunds/re_"))).toHaveLength(1);
	});

	it("leaves the outcome uncertain when recovery finds nothing", async () => {
		const { tap: t, log } = provider([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 502,
				body: tapError("2101", "Server unavailable"),
			},
			{
				method: "GET",
				path: `/v2/charges/${CHARGE_ID}`,
				body: chargeFixture("charge-captured-sar"),
			},
		]);
		const error = (await rejection(
			t.refund(CHARGE_ID, refundArgs(), log.ctx),
		)) as PaymentProviderError;
		expect(error.status).toBe(502);
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("leaves the outcome uncertain when the recovery read fails too", async () => {
		const { tap: t, log } = provider([
			{ method: "POST", path: "/v2/refunds", error: new TypeError("socket hang up") },
			{ method: "GET", path: `/v2/charges/${CHARGE_ID}`, error: new TypeError("socket hang up") },
		]);
		const error = await rejection(t.refund(CHARGE_ID, refundArgs(), log.ctx));
		expect(isDefinitiveRejection(error)).toBe(false);
		// The same wording as Moyasar's: a warning that the outcome is unknown, never an error.
		expect(log.warn.join("\n")).toContain(`tap: refund on ${CHARGE_ID} has an unknown outcome`);
		expect(log.error).toEqual([]);
	});

	it("does not recover after a definitive refusal", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "POST",
				path: "/v2/refunds",
				status: 400,
				body: tapError("1157", "Refund reason is too long"),
			},
		]);
		const error = await rejection(t.refund(CHARGE_ID, refundArgs(), log.ctx));
		expect(isDefinitiveRejection(error)).toBe(true);
		expect(calls).toHaveLength(1);
	});

	it("refuses a replayed refund with a different amount or charge", async () => {
		for (const body of [
			refundFixture("refund-idempotent-replay"),
			{ ...refundFixture("refund-create-sar"), charge_id: "chg_other" },
			{ ...refundFixture("refund-create-sar"), reference: { idempotent: "someone-else" } },
		]) {
			const { tap: t, log } = provider([{ method: "POST", path: "/v2/refunds", body }]);
			const error = (await rejection(
				t.refund(CHARGE_ID, refundArgs(), log.ctx),
			)) as PaymentProviderError;
			expect(error.message).toContain("identity mismatch");
			expect(error.rejected).toBe(false);
		}
	});

	it("validates the request before dispatch", async () => {
		const { tap: t, calls, log } = provider([]);
		for (const [id, args, code] of [
			[CHARGE_ID, refundArgs({ totalAmount: { amount: "0", currency: "SAR" } }), "INVALID_AMOUNT"],
			[
				CHARGE_ID,
				refundArgs({ totalAmount: { amount: "1.005", currency: "SAR" } }),
				"INVALID_AMOUNT",
			],
			["auth_1", refundArgs(), "OPERATION_NOT_SUPPORTED"],
			[CHARGE_ID, refundArgs({ idempotencyKey: " " }), "REFUND_FAILED"],
			[CHARGE_ID, refundArgs({ idempotencyKey: " key " }), "REFUND_FAILED"],
			[CHARGE_ID, refundArgs({ merchantRefundId: "m".repeat(51) }), "REFUND_FAILED"],
			...["ftp://merchant.example/hook", "merchant.example/hook"].map(
				(notificationUrl) =>
					[
						CHARGE_ID,
						refundArgs({ notificationUrl: notificationUrl as `https://${string}` }),
						"INVALID_URL",
					] as const,
			),
		] as const) {
			const error = (await rejection(t.refund(id, args, log.ctx))) as PaymentPluginError;
			expect(error.code).toBe(code);
			expect(error.rejected).toBe(true);
		}
		expect(calls).toHaveLength(0);
	});

	it("warns when Tap would have to notify localhost", async () => {
		const { tap: t, log } = provider([
			{ method: "POST", path: "/v2/refunds", body: refundFixture("refund-create-sar") },
		]);
		await t.refund(
			CHARGE_ID,
			refundArgs({ notificationUrl: "http://127.0.0.1:3000/hook" }),
			log.ctx,
		);
		expect(log.warn.join("\n")).toContain("localhost");
	});

	it("refuses a refund response without our idempotency key", async () => {
		const { reference: _drop, ...withoutReference } = refundFixture("refund-create-sar");
		const { tap: t, log } = provider([
			{ method: "POST", path: "/v2/refunds", body: withoutReference },
		]);
		const error = (await rejection(
			t.refund(CHARGE_ID, refundArgs(), log.ctx),
		)) as PaymentProviderError;
		expect(error.message).toContain("identity mismatch");
	});

	it("warns when there is no notification URL", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{ method: "POST", path: "/v2/refunds", body: refundFixture("refund-create-sar") },
		]);
		const { notificationUrl: _drop, ...args } = refundArgs();
		await t.refund(CHARGE_ID, args, log.ctx);
		expect((calls[0]?.body as Record<string, unknown>).post).toBeUndefined();
		expect(log.warn.join("\n")).toContain("no notificationUrl");
	});
});

describe("fetchRefund", () => {
	it("reads one refund with its merchant reference and request key", async () => {
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "GET",
				path: "/v2/refunds/re_TS05A1620261941Fi990212576",
				body: refundFixture("refund-get-sar"),
			},
		]);
		expect(await t.fetchRefund(CHARGE_ID, "re_TS05A1620261941Fi990212576", log.ctx)).toEqual({
			id: "re_TS05A1620261941Fi990212576",
			kind: "refunded",
			amountMinor: 200,
			currency: "SAR",
			state: "succeeded",
			reference: "gccpay-fx-1-rf-a",
			requestKey: "gccpay-fx-1-rf-a-idem",
			// Rewritten in round 27 (adapter blocker 2): a refund read on its own cannot rule out another
			// claimant of its key, so the key is carried as observed.
			requestKeyAttribution: "observed",
			createdAt: new Date(1796240476670).toISOString(),
		});
		expect(calls).toHaveLength(1);
	});

	it("reports a pending refund as pending", async () => {
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: /^\/v2\/refunds\//,
				body: { ...refundFixture("refund-get-sar"), status: "PENDING" },
			},
		]);
		expect((await t.fetchRefund(CHARGE_ID, "re_TS05A1620261941Fi990212576", log.ctx)).state).toBe(
			"pending",
		);
	});

	it("refuses a refund of another charge and maps not-found", async () => {
		const { tap: t, log } = provider([
			{
				method: "GET",
				path: "/v2/refunds/re_TS05A1620261941Fi990212576",
				body: refundFixture("refund-get-sar"),
			},
			{
				method: "GET",
				path: "/v2/refunds/re_missing",
				status: 400,
				body: fixture("error-9997-not-found"),
			},
		]);
		const mismatch = (await rejection(
			t.fetchRefund("chg_other", "re_TS05A1620261941Fi990212576", log.ctx),
		)) as Error;
		expect(mismatch.message).toContain("identity mismatch");
		const missing = (await rejection(
			t.fetchRefund(CHARGE_ID, "re_missing", log.ctx),
		)) as PaymentPluginError;
		expect(missing.code).toBe("ORDER_NOT_FOUND");
	});
});

describe("verifyWebhook / toCanonicalEvents", () => {
	it("verifies a real delivery and maps it", async () => {
		const { tap: t, log } = provider([]);
		const result = await t.verifyWebhook(
			webhookRequest(webhookFixture("charge-captured-kwd")),
			log.ctx,
		);
		if (!result.ok) throw new Error(result.reason);
		expect(result.deliveryId).toMatch(/^tap:charge:chg_/);
		expect(t.toCanonicalEvents(result.payload)).toMatchObject([
			{ kind: "captured", amountMinor: 1234, currency: "KWD" },
		]);
	});

	it("maps the sanitized payload the plugin replays", async () => {
		const { tap: t, log } = provider([]);
		for (const name of ["refund-sar", "charge-failed", "charge-cancelled"]) {
			const result = await t.verifyWebhook(webhookRequest(webhookFixture(name)), log.ctx);
			if (!result.ok) throw new Error(result.reason);
			expect(t.toCanonicalEvents(result.payload)).toHaveLength(1);
		}
	});

	it("rejects a delivery signed with another key", async () => {
		const { tap: t, log } = provider([], { secretKey: "sk_test_someone_else" });
		const result = await t.verifyWebhook(webhookRequest(webhookFixture("refund-sar")), log.ctx);
		expect(result.ok).toBe(false);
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
				// Rewritten expectation (fixer, round 28, adapter important 3): the lookup's owner is
				// promoted to confirmed explicitly (absent used to mean the same).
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

	it("never matches a keyless refund by its merchant reference (round 8, blocker 1)", async () => {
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
		// Round 14: amounts the capture covers, since the lookup's order is mapped like an order read
		// (more than the capture would be a typed discrepancy, thrown).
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
		// Review round 13, nit 1: the search's own GET of the matched refund is its confirmation.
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

	it("never settles for a single fitting reference-only refund (round 8, blocker 1)", async () => {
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
		// Only the fitting row is read for the key; the larger one is not a candidate at all. Changed
		// in the F11-1 fix (live round 11): the search's order read then reads the larger one too, as a
		// settled row the charge does not embed, never as a candidate for the key.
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

describe("resolveWebhookTarget", () => {
	it("routes a charge or authorization to its own signed ID without a read", async () => {
		const { tap: t, calls, log } = provider([]);
		expect(await t.resolveWebhookTarget(webhookPayload("charge-captured-sar"), log.ctx)).toEqual({
			providerOrderId: CHARGE_ID,
		});
		expect(
			await t.resolveWebhookTarget(
				{ id: "auth_1", object: "authorize", status: "AUTHORIZED" },
				log.ctx,
			),
		).toEqual({ providerOrderId: "auth_1" });
		expect(calls).toHaveLength(0);
	});

	it("routes a refund to the parent charge Tap reports, not the unsigned charge_id", async () => {
		const signed = webhookPayload("refund-sar");
		const refundId = String(signed.id);
		const payload = { ...signed, charge_id: "chg_attacker_chosen" };
		const {
			tap: t,
			calls,
			log,
		} = provider([
			{
				method: "GET",
				path: `/v2/refunds/${refundId}`,
				body: { ...refundFixture("refund-get-sar"), id: refundId },
			},
		]);
		// Round 15 (engine important 7): the routing read is the refund's own record, so it travels
		// as `refund` for the engine to apply after its order and currency checks.
		expect(await t.resolveWebhookTarget(payload, log.ctx)).toEqual({
			providerOrderId: CHARGE_ID,
			refund: expect.objectContaining({ id: refundId, kind: "refunded", amountMinor: 200 }),
		});
		expect(calls).toHaveLength(1);
	});

	it("throws, so the delivery is retried, when the refund read fails or answers for another ID", async () => {
		const payload = webhookPayload("refund-sar");
		const failing = provider([
			{ method: "GET", path: /^\/v2\/refunds\//, status: 503, body: tapError("2101", "down") },
		]);
		await expect(failing.tap.resolveWebhookTarget(payload, failing.log.ctx)).rejects.toThrow();
		const other = provider([
			{
				method: "GET",
				path: /^\/v2\/refunds\//,
				body: { ...refundFixture("refund-get-sar"), id: "re_other" },
			},
		]);
		await expect(other.tap.resolveWebhookTarget(payload, other.log.ctx)).rejects.toThrow(
			/identity mismatch/,
		);
	});

	it("refuses a payload whose object contradicts its ID, and ignores non-Tap IDs", async () => {
		const { tap: t, calls, log } = provider([]);
		const error = (await rejection(
			t.resolveWebhookTarget({ ...webhookPayload("refund-sar"), object: "charge" }, log.ctx),
		)) as PaymentPluginError;
		expect(error.code).toBe("WEBHOOK_UNKNOWN_SHAPE");
		expect(await t.resolveWebhookTarget({ id: "inv_1", object: "invoice" }, log.ctx)).toBeNull();
		expect(await t.resolveWebhookTarget({}, log.ctx)).toBeNull();
		expect(calls).toHaveLength(0);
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
		// The replay window has not closed yet, so the period ends an hour past now: a charge
		// stamped by a clock running ahead of this one is still inside.
		expect(list.period.date.to).toBeGreaterThanOrEqual(started + 60 * 60 * 1000);
		expect(list.period.date.to).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
	});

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

describe("live_mode", () => {
	it("refuses test-mode objects when configured with a live key", async () => {
		const live = (routes: Parameters<typeof fakeFetch>[0]) =>
			provider(routes, { secretKey: "sk_live_example_only_not_a_real_key" });
		const checkout = live([
			{ method: "POST", path: "/v2/charges", body: chargeFixture("charge-initiated-sar") },
		]);
		const order = live([
			{ method: "GET", path: /\/v2\/charges\//, body: chargeFixture("charge-captured-sar") },
		]);
		const refundCall = live([
			{ method: "POST", path: "/v2/refunds", body: refundFixture("refund-create-sar") },
			{ method: "GET", path: /\/v2\/charges\//, body: chargeFixture("charge-captured-sar") },
		]);
		const refundRead = live([
			{ method: "GET", path: /\/v2\/refunds\//, body: refundFixture("refund-get-sar") },
		]);
		for (const attempt of [
			checkout.tap.createCheckout(checkoutInput(), checkout.log.ctx),
			order.tap.fetchOrder(CHARGE_ID, order.log.ctx),
			refundCall.tap.refund(CHARGE_ID, refundArgs(), refundCall.log.ctx),
			refundRead.tap.fetchRefund(CHARGE_ID, "re_TS05A1620261941Fi990212576", refundRead.log.ctx),
		]) {
			const error = await rejection(attempt);
			expect((error as Error).message).toContain("live_mode");
			expect(isDefinitiveRejection(error)).toBe(false);
		}
	});
});
