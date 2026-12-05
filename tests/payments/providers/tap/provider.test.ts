import { describe, expect, it, vi } from "vitest";
import {
	isDefinitiveRejection,
	isRefundNotFound,
	PaymentPluginError,
	PaymentProviderError,
} from "../../../../src/payments/core/errors";
import { ledgerKey, ledgerKeyForEvent } from "../../../../src/payments/core/ledger";
import { PAYMENT_CURRENCIES } from "../../../../src/payments/core/money";
import type { PaymentRefundArgs } from "../../../../src/payments/core/types";
import { snapshotMoney } from "../../../../src/payments/plugins/snapshot";
import { moyasar } from "../../../../src/payments/providers/moyasar";
import { tap } from "../../../../src/payments/providers/tap";
import { TAP_CAPABILITIES, type TapOptions } from "../../../../src/payments/providers/tap/provider";
import type { TapEmbeddedRefund, TapRefund } from "../../../../src/payments/providers/tap/types";
import { fakeFetch as moyasarFakeFetch, silentContext, TEST_SECRET_KEY } from "../moyasar/helpers";
import {
	BASE_URL,
	chargeFixture,
	checkoutInput,
	type FakeRoute,
	fakeFetch,
	fixture,
	fixtureClock,
	logs,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	tapAdapter,
	tapError,
	webhookFixture,
	webhookPayload,
	webhookRequest,
} from "./helpers";

const ctx = logs().ctx;

const charge = chargeFixture("charge-captured-sar");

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

/** The refund ours (`refund-get-sar`, key `gccpay-fx-1-rf-a-idem`) on the partially refunded charge. */
const OUR_REFUND_ID = "re_TS05A1620261941Fi990212576";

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

describe("fetchOrder", () => {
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

it("keeps Tap's strict refund key policy", () => {
	expect(TAP_CAPABILITIES.refundsCarryRequestKey).toBe(true);
});

it("rejects a malformed Tap charge ID before any log line or request", async () => {
	const log = logs();
	const network = fakeFetch([]);
	const provider = tapAdapter([], { fetch: network.fetch }).provider;
	const error = await provider
		.refund(
			"chg_private.marker",
			{ totalAmount: { currency: "SAR", amount: "2" }, idempotencyKey: "r12" },
			log.ctx,
		)
		.catch((caught: unknown) => caught);
	expect(error).toMatchObject({ code: "INVALID_RESOURCE_ID", rejected: true });
	expect(network.calls).toHaveLength(0);
	expect(JSON.stringify([log.warn, log.info, String(error)])).not.toContain("private.marker");
});

describe("refund reply IDs", () => {
	/** The value, or a thrown error naming what was missing from a fixture. */
	function must<T>(value: T | null | undefined, what: string): T {
		if (value === null || value === undefined) throw new Error(`missing ${what}`);
		return value;
	}

	const charge = () => chargeFixture("charge-captured-sar");

	function row(id: string, amount = 2, status = "REFUNDED"): TapRefund {
		return { ...refundFixture("refund-get-sar"), id, amount, status };
	}

	it("a successful Tap refund reply needs a usable native operation ID", async () => {
		const c = charge();
		const r = row("re_invalid/value");
		const network = fakeFetch([{ method: "POST", path: "/v2/refunds", body: r }]);
		const provider = tapAdapter([], { fetch: network.fetch }).provider;
		const result = provider.refund(
			c.id,
			{
				idempotencyKey: must(r.reference?.idempotent, "idempotency key"),
				totalAmount: { currency: "SAR", amount: "2.00" },
			},
			logs().ctx,
		);
		await expect(result).rejects.toBeInstanceOf(Error);
	});

	it("a refund reply with an invalid ID leaves the outcome uncertain, never rejected", async () => {
		const c = charge();
		const r = row("re_invalid/value");
		const provider = tapAdapter([{ method: "POST", path: "/v2/refunds", body: r }]).provider;
		const error = await provider
			.refund(
				c.id,
				{
					idempotencyKey: must(r.reference?.idempotent, "idempotency key"),
					totalAmount: { currency: "SAR", amount: "2.00" },
				},
				logs().ctx,
			)
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect((error as PaymentProviderError).rejected).toBe(false);
		expect(String(error)).not.toContain("re_invalid/value");
	});
});

describe("order ID and mode checks", () => {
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

	function tap(routes: Parameters<typeof fakeFetch>[0]) {
		const api = fakeFetch(routes);
		return {
			api,
			provider: tapAdapter([], { fetch: api.fetch }).provider,
		};
	}

	function moy(routes: Parameters<typeof moyasarFakeFetch>[0]) {
		const api = moyasarFakeFetch(routes);
		return {
			api,
			provider: moyasar({
				secretKey: TEST_SECRET_KEY,
				webhookSecret: "fixture-only",
				fetch: api.fetch,
			}),
		};
	}

	const chargePath = `/v2/charges/${charge.id}`;

	const refundList = "/v2/refunds/list";

	it.each([
		{ mode: true, parent: charge.id, credited: 0, complete: false },
		{ mode: false, parent: "chg_other", credited: 0, complete: true },
		{ mode: undefined, parent: charge.id, credited: 100, complete: true },
	])("checks mode and parent through the real HTTP client ($mode, $parent)", async ({
		mode,
		parent,
		credited,
		complete,
	}) => {
		const listed = { ...row(1), live_mode: mode, charge_id: parent };
		const { provider, api } = tap([
			{ method: "GET", path: chargePath, body: charge },
			{ method: "POST", path: refundList, body: { refunds: [listed], has_more: false } },
			{ method: "GET", path: "/v2/refunds/re_fixture_1", body: listed },
		]);
		const seen = await provider.fetchOrder(charge.id, ctx);
		expect(snapshotMoney(seen)).toMatchObject({
			refundedMinor: credited,
			complete,
			unexplainedRefundedMinor: 0,
		});
		expect(api.calls).toHaveLength(credited > 0 ? 3 : 2);
	});

	it.each(["tap", "moyasar"])("validates the order ID before fetchOrder on %s", async (name) => {
		const id = "wrong-resource";
		const { provider, api } =
			name === "tap"
				? tap([{ method: "GET", path: /./, status: 404, body: {} }])
				: moy([{ method: "GET", path: /./, status: 404, body: {} }]);
		await expect(provider.fetchOrder(id, ctx)).rejects.toThrow();
		expect(api.calls).toHaveLength(0);
	});
});

it("preserves the routing refund with its provider-verified parent", async () => {
	const charge = { ...chargeFixture("charge-captured-sar"), refunds: { refund: [] } };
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
	const detail = row(1, "REFUNDED");
	vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue(detail);
	expect(
		await adapter.resolveWebhookTarget?.({ ...detail, charge_id: "chg_other" }, ctx),
	).toMatchObject({
		providerOrderId: charge.id,
		refund: { id: detail.id, amountMinor: 100, state: "succeeded" },
	});
});

describe("Tap merchant ownership", () => {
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
	const foreign = { ...own, merchant: { id: "other-store" } };

	it("routes a webhook refund of another merchant without booking its read", async () => {
		const adapter = tap();
		vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue(foreign);
		const target = await adapter.resolveWebhookTarget(
			{ id: own.id, object: "refund", status: "REFUNDED" },
			ctx,
		);
		expect(target).toEqual({ providerOrderId: charge.id });
	});
});

it("confirms the refund POST's own reply without any discovery reads", async () => {
	const ctx = silentContext();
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

	const { provider, get, list, detail } = tapPass([], []);
	vi.spyOn(provider.client, "createRefund").mockResolvedValue(owner);
	const result = await provider.refund(
		charge.id,
		{ idempotencyKey: request.idempotencyKey, totalAmount: { amount: "1.00", currency: "SAR" } },
		ctx,
	);
	expect(result.operations?.[0]?.requestKey).toBe(request.idempotencyKey);
	expect(result.operations?.[0]?.requestKeyAttribution ?? "confirmed").toBe("confirmed");
	expect([get, list, detail].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
});

it("attribution: a Tap refund reply carrying another request's key is refused as uncertain, never booked", async () => {
	const ctx = silentContext();
	const owner = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		amount: 1,
		reference: { idempotent: "review31-owner" },
	} as TapRefund;

	const provider = tapAdapter().provider;
	vi.spyOn(provider.client, "createRefund").mockResolvedValue({
		...owner,
		reference: { idempotent: "another-command" },
	});
	const outcome = await provider
		.refund(
			charge.id,
			{ idempotencyKey: "review31-owner", totalAmount: { amount: "1.00", currency: "SAR" } },
			ctx,
		)
		.then(
			() => "booked",
			(error: { rejected?: boolean }) => (error.rejected === true ? "rejected" : "uncertain"),
		);
	// An identity mismatch leaves the outcome uncertain (the money stays reserved); nothing is booked.
	expect(outcome).toBe("uncertain");
});

it.each([
	["1160 (refund id not found)", 400, tapError("1160", "Refund id not found"), true],
	["9997 (provided id is invalid)", 400, tapError("9997", "Provided id is invalid"), true],
	["a bare 404", 404, {}, true],
	["1144 (charge not found)", 400, tapError("1144", "Charge not found"), false],
] as const)("Tap fetchRefund: %s answers ORDER_NOT_FOUND, typed not found only for a refund's own answer", async (_label, status, body, typed) => {
	const ctx = silentContext();
	const provider = tapAdapter([{ method: "GET", path: /\/v2\/refunds\//, status, body }]).provider;
	const error = await provider
		.fetchRefund(charge.id, "re_TS_FIXER32_TYPO", ctx)
		.catch((caught: unknown) => caught);
	expect(error).toMatchObject({ code: "ORDER_NOT_FOUND" });
	expect(isRefundNotFound(error)).toBe(typed);
});
