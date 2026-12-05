import { describe, expect, it, vi } from "vitest";
import {
	isDefinitiveRejection,
	isIdentityRefusal,
	isRefundNotFound,
	observedOrderOf,
	PaymentPluginError,
	PaymentProviderError,
} from "../../../../src/payments/core/errors";
import type { PaymentProvider } from "../../../../src/payments/core/provider";
import { resultOperations } from "../../../../src/payments/plugins/refund-command";
import { snapshotMoney } from "../../../../src/payments/plugins/snapshot";
import {
	fromMoyasarInvoice,
	MOYASAR_METHODS,
	type MoyasarInvoice,
	type MoyasarOptions,
	type MoyasarPayment,
	moyasar,
} from "../../../../src/payments/providers/moyasar";
import { sar } from "../../_harness";
import {
	apiBody,
	apiFixture,
	checkoutInput,
	createdInvoiceBody,
	type FakeRoute,
	FIXTURE_WEBHOOK_SECRET,
	invoiceFixture,
	invoiceWith,
	LIVE_SECRET_KEY,
	moyasarAdapter,
	paymentFixture,
	silentContext,
	TEST_SECRET_KEY,
	timeoutError,
	webhookFixture,
	webhookRequest,
} from "./helpers";

function setup(routes: FakeRoute[] = [], options: Partial<MoyasarOptions> = {}) {
	const { provider, http } = moyasarAdapter(routes, options);
	return { provider, http, ctx: silentContext() };
}

/** A provider whose invoice reads all answer `invoice`. */
function reading(invoice: MoyasarInvoice) {
	const { provider } = moyasarAdapter();
	vi.spyOn(provider.client, "getInvoice").mockResolvedValue(invoice);
	return provider;
}

/** A provider whose refund POST is lost and whose recovery read answers `payment`. */
function lostRefund(invoice: MoyasarInvoice, payment: MoyasarPayment) {
	const provider = reading(invoice);
	vi.spyOn(provider.client, "refundPayment").mockRejectedValue(new TypeError("connection lost"));
	vi.spyOn(provider.client, "getPayment").mockResolvedValue(payment);
	return provider;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

const PAID = invoiceFixture("invoice-paid");
const INVOICE_ID = PAID.id;
const PAYMENT = PAID.payments?.[0] as MoyasarPayment;
const PAYMENT_ID = PAYMENT.id;
const getPaid = { method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: PAID };
const CAPTURED = invoiceFixture("invoice-captured");
const CAPTURED_PAYMENT = CAPTURED.payments?.[0] as MoyasarPayment;
const refundArgs = { totalAmount: sar("1.00"), idempotencyKey: "review" };

/** A recorded payment response re-keyed onto the PAID invoice's payment. */
function asPaidPayment(name: string): MoyasarPayment {
	return { ...paymentFixture(name), id: PAYMENT_ID, invoice_id: INVOICE_ID };
}

describe("moyasar() options", () => {
	const valid: MoyasarOptions = { secretKey: TEST_SECRET_KEY, webhookSecret: "whsec" };

	it("satisfies the PaymentProvider contract and derives the mode from the key", () => {
		const provider: PaymentProvider<"moyasar"> = moyasar(valid);
		expect(provider.id).toBe("moyasar");
		expect(moyasar(valid).mode).toBe("test");
		expect(moyasar({ ...valid, secretKey: LIVE_SECRET_KEY }).mode).toBe("live");
	});

	it("declares Moyasar's capabilities", () => {
		expect(moyasar(valid).capabilities).toEqual({
			partialRefund: true,
			multipleRefunds: false,
			manualCapture: false,
			partialCapture: false,
			void: true,
			cancelPendingCheckout: true,
			enforcesAllowedMethods: false,
			refundNotificationUrl: false,
			operationReferences: false,
		});
	});

	it("defaults to SAR only and lets the account opt in to its extra currencies", () => {
		const provider = moyasar(valid);
		expect(provider.supportedCurrencies).toEqual(["SAR"]);
		expect(provider.minimumAmountMinor).toEqual({ SAR: 100 });
		expect(provider.supportedMethods).toEqual(MOYASAR_METHODS);
		const multi = moyasar({
			...valid,
			currencies: ["SAR", "USD", "KWD"],
			methods: ["card", "mada"],
		});
		expect(multi.supportedCurrencies).toEqual(["SAR", "USD", "KWD"]);
		expect(multi.minimumAmountMinor).toEqual({ SAR: 100, USD: 100, KWD: 100 });
		expect(multi.supportedMethods).toEqual(["card", "mada"]);
	});

	it("merges the display", () => {
		expect(moyasar({ ...valid, display: { displayName: "Card" } }).display).toMatchObject({
			displayName: "Card",
			tagline: expect.any(String),
		});
	});

	it.each([
		["missing secret key", { secretKey: "" }],
		["publishable key as secret", { secretKey: "pk_test_abc" }],
		["malformed secret key", { secretKey: "sk_prod_abc" }],
		["missing webhook secret", { webhookSecret: "  " }],
		["webhook secret equal to the API key", { webhookSecret: TEST_SECRET_KEY }],
		["relative base URL", { baseUrl: "/api" }],
		["non-function fetch", { fetch: "fetch" as unknown as typeof fetch }],
		["zero timeout", { timeoutMs: 0 }],
		["fractional timeout", { timeoutMs: 1.5 }],
		["non-boolean autoVerifyWebhooks", { autoVerifyWebhooks: "yes" as unknown as boolean }],
		["empty currencies", { currencies: [] }],
		["OMR, which Moyasar does not list", { currencies: ["OMR"] as unknown as ["SAR"] }],
		["duplicate currencies", { currencies: ["SAR", "SAR"] as ["SAR", "SAR"] }],
		["unknown method", { methods: ["paypal"] as unknown as ["card"] }],
		["empty methods", { methods: [] }],
	])("rejects %s as PROVIDER_NOT_CONFIGURED, like tap()", (_name, patch) => {
		expect(() => moyasar({ ...valid, ...patch } as MoyasarOptions)).toThrow(
			expect.objectContaining({ name: "PaymentPluginError", code: "PROVIDER_NOT_CONFIGURED" }),
		);
	});

	it("accepts key bodies with underscores and hyphens, and still reads the mode from the prefix", () => {
		const provider = moyasar({
			...valid,
			secretKey: "sk_live_ab_C-12_x",
		});
		expect(provider.mode).toBe("live");
		expect(() => moyasar({ ...valid, secretKey: "sk_test_" })).toThrow(PaymentPluginError);
		expect(() => moyasar({ ...valid, secretKey: "sk_test_abc def" })).toThrow(PaymentPluginError);
	});
});

describe("createCheckout", () => {
	it("creates an invoice and returns its hosted URL", async () => {
		const { provider, http, ctx } = setup([
			{ method: "POST", path: "/v1/invoices", status: 201, body: createdInvoiceBody() },
		]);
		const result = await provider.createCheckout(
			checkoutInput({ metadata: { custom: "x" }, locale: "ar", expiresInMinutes: 60 }),
			ctx,
		);
		const body = http.calls[0]?.body as Record<string, unknown>;
		expect(result).toMatchObject({
			providerOrderId: INVOICE_ID,
			providerCheckoutId: INVOICE_ID,
			checkoutUrl: `https://checkout.moyasar.com/invoices/${INVOICE_ID}?lang=ar`,
			status: "new",
			// The hour this request sent ends before the recorded 2027 expiry: the earlier one wins.
			expiresAt: body.expired_at,
		});
		expect(body).toMatchObject({
			amount: 1000,
			currency: "SAR",
			metadata: {
				custom: "x",
				gcc_order_reference: "ord_fixture_1",
				gcc_request_key: "ord_fixture_1:4f2a",
			},
		});
		expect(body).not.toHaveProperty("callback_url");
		expect(body).toHaveProperty("expired_at");
		// raw never carries the return URLs, whose path holds the engine's return token.
		const raw = JSON.stringify(result.raw);
		expect(raw).not.toContain("example.com/return");
		expect(raw).not.toContain("example.com/notify");
	});

	it("records the payer's locale on the invoice so later reads keep it", async () => {
		const { provider, http, ctx } = setup([
			{ method: "POST", path: "/v1/invoices", status: 201, body: createdInvoiceBody() },
		]);
		await provider.createCheckout(checkoutInput({ locale: "ar" }), ctx);
		expect((http.calls[0]?.body as { metadata: Record<string, string> }).metadata).toMatchObject({
			gcc_locale: "ar",
		});
	});

	it("hands out no page when the created invoice's expiry has already passed", async () => {
		const created = { ...createdInvoiceBody(), expired_at: "2020-01-01T00:00:00.000Z" };
		const { provider, ctx } = setup([
			{ method: "POST", path: "/v1/invoices", status: 201, body: created },
		]);
		const result = await provider.createCheckout(checkoutInput({ locale: "ar" }), ctx);
		expect(result).toMatchObject({
			providerOrderId: INVOICE_ID,
			status: "new",
			expiresAt: "2020-01-01T00:00:00.000Z",
		});
		expect(result).not.toHaveProperty("checkoutUrl");
		expect(ctx.messages.some((m) => m.msg.includes("already past its expiry"))).toBe(true);
	});

	it("rejects locally, without a request, when validation fails", async () => {
		const { provider, http, ctx } = setup();
		const error = await caught(
			provider.createCheckout(checkoutInput({ totalAmount: sar("0.50") }), ctx),
		);
		expect(error).toMatchObject({ code: "AMOUNT_BELOW_MINIMUM", rejected: true });
		const currency = await caught(
			provider.createCheckout(
				checkoutInput({ totalAmount: { amount: "10.00", currency: "USD" } }),
				ctx,
			),
		);
		expect(currency).toMatchObject({ code: "CURRENCY_NOT_SUPPORTED_BY_PROVIDER" });
		expect(http.calls).toHaveLength(0);
	});

	it.each([
		["a different amount", { amount: 999 }],
		["a different currency", { currency: "USD" }],
		[
			"another order reference",
			{ metadata: { gcc_order_reference: "ord_other", gcc_request_key: "ord_fixture_1:4f2a" } },
		],
		[
			"another request key",
			{ metadata: { gcc_order_reference: "ord_fixture_1", gcc_request_key: "ord_fixture_1:old" } },
		],
		["a non-initial status", { status: "paid" }],
	])("refuses a created invoice with %s (and does not mark it rejected)", async (_name, patch) => {
		const { provider, ctx } = setup([
			{
				method: "POST",
				path: "/v1/invoices",
				status: 201,
				body: { ...createdInvoiceBody(), ...patch },
			},
		]);
		const error = await caught(provider.createCheckout(checkoutInput(), ctx));
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("tolerates a create response without a request key (no evidence of another attempt)", async () => {
		const { provider, ctx } = setup([
			{ method: "POST", path: "/v1/invoices", status: 201, body: apiBody("invoice-created") },
		]);
		expect((await provider.createCheckout(checkoutInput(), ctx)).providerOrderId).toBe(INVOICE_ID);
	});

	it("surfaces Moyasar's validation refusal as a rejection", async () => {
		const refused = apiFixture("invoice-min-amount-error");
		const { provider, ctx } = setup([
			{ method: "POST", path: "/v1/invoices", status: refused.status, body: refused.body },
		]);
		const error = await caught(provider.createCheckout(checkoutInput(), ctx));
		expect(error).toMatchObject({ providerCode: "validation_error", rejected: true });
	});

	it("leaves a timed-out create uncertain, for recovery by reference", async () => {
		const { provider, ctx } = setup([
			{ method: "POST", path: "/v1/invoices", error: timeoutError() },
		]);
		const error = await caught(provider.createCheckout(checkoutInput(), ctx));
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	describe("keeps the earlier of the sent and the reported deadline", () => {
		const created = (expired_at: string | null): FakeRoute[] => [
			{
				method: "POST",
				path: "/v1/invoices",
				status: 201,
				body: { ...createdInvoiceBody(), expired_at },
			},
		];

		it("retains the requested Moyasar invoice expiry when creation omits expired_at", async () => {
			const { provider, http, ctx } = setup(created(null));
			const result = await provider.createCheckout(checkoutInput({ expiresInMinutes: 5 }), ctx);
			const sent = (http.calls[0]?.body as { expired_at?: unknown }).expired_at;
			expect(typeof sent).toBe("string");
			expect(result.expiresAt).toBe(sent);
		});

		it("returns Moyasar's deadline when it is the earlier one", async () => {
			const earlier = new Date(Date.now() + 10 * 60_000).toISOString();
			const { provider, ctx } = setup(created(earlier));
			const input = checkoutInput({ expiresInMinutes: 60 });
			expect((await provider.createCheckout(input, ctx)).expiresAt).toBe(earlier);
		});

		it("reports no deadline when none was sent and Moyasar records none", async () => {
			const { provider, ctx } = setup(created(null));
			const result = await provider.createCheckout(checkoutInput(), ctx);
			expect(result.expiresAt).toBeUndefined();
			expect(result.checkoutUrl).toBeDefined();
		});
	});
});

describe("fetchOrder", () => {
	it("reads the invoice and maps it", async () => {
		const { provider, ctx } = setup([
			{
				method: "GET",
				path: `/v1/invoices/${INVOICE_ID}`,
				body: apiBody("invoice-refunded-partial"),
			},
		]);
		const state = await provider.fetchOrder(INVOICE_ID, ctx);
		expect(state).toMatchObject({ status: "partially_refunded", refundedAmountMinor: 300 });
	});

	it("reports the attempt identity and the still-payable hosted URL for recovery", async () => {
		const invoice = { ...createdInvoiceBody("gccp-attempt-1"), expired_at: null };
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: invoice },
		]);
		expect(await provider.fetchOrder(INVOICE_ID, ctx)).toMatchObject({
			status: "new",
			requestKey: "gccp-attempt-1",
			checkoutUrl: invoice.url,
		});
	});

	it("keeps the payer's language on the replayed page (gcc_locale), not Moyasar's default", async () => {
		const created = createdInvoiceBody("gccp-attempt-1");
		const invoice = {
			...created,
			expired_at: null,
			metadata: { ...created.metadata, gcc_locale: "ar" },
		};
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: invoice },
		]);
		expect(invoice.url).toContain("lang=en");
		expect((await provider.fetchOrder(INVOICE_ID, ctx)).checkoutUrl).toBe(
			`https://checkout.moyasar.com/invoices/${INVOICE_ID}?lang=ar`,
		);
	});

	it("reads past an abandoned and a canceled attempt to the paid one", async () => {
		const [paid] = PAID.payments ?? [];
		if (!paid) throw new Error("fixture changed");
		const left = (status: string, id: string, created_at: string) => ({
			...paid,
			id,
			status,
			created_at,
			source: { ...paid.source, type: "creditcard" },
		});
		const invoice = invoiceWith(PAID, "paid", [
			paid,
			left("canceled", "pay-canceled", "2026-12-02T10:01:00.000Z"),
			left("abandoned", "pay-abandoned", "2026-12-02T10:00:00.000Z"),
		]);
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: invoice },
		]);
		const state = await provider.fetchOrder(INVOICE_ID, ctx);
		expect(state.status).toBe("fully_captured");
		expect(state.attempts?.map((attempt) => attempt.status)).toEqual(
			expect.arrayContaining(["abandoned", "canceled", "paid"]),
		);
	});

	it("reports the invoice's expiry in ISO 8601, and no hosted page once it has passed", async () => {
		const expired = invoiceFixture("invoice-expired");
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: PAID },
			{ method: "GET", path: `/v1/invoices/${expired.id}`, body: expired },
		]);
		expect((await provider.fetchOrder(INVOICE_ID, ctx)).expiresAt).toBe("2027-01-30T12:00:00.000Z");
		const state = await provider.fetchOrder(expired.id, ctx);
		expect(state).toMatchObject({ status: "expired", expiresAt: "2026-12-02T19:43:49.778Z" });
		expect(state).not.toHaveProperty("checkoutUrl");
	});

	it("refuses a response for another invoice", async () => {
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: apiBody("invoice-voided") },
		]);
		await expect(provider.fetchOrder(INVOICE_ID, ctx)).rejects.toThrow(/identity mismatch/);
	});

	it("cost: an ordinary Moyasar read is one invoice GET", async () => {
		const { provider, http, ctx } = setup([getPaid]);
		expect((await provider.fetchOrder(INVOICE_ID, ctx)).capturedAmountMinor).toBe(PAID.amount);
		expect(http.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			`GET /v1/invoices/${INVOICE_ID}`,
		]);
	});

	it("does not attach foreign-currency money to a marked Moyasar invoice error", () => {
		const invoice = invoiceFixture("invoice-refunded-partial");
		const [payment] = invoice.payments ?? [];
		if (!payment) throw new Error("fixture changed");
		invoice.payments?.push({
			...payment,
			id: "253528a1-6c7a-4efa-b948-299ef062b1b2",
			currency: "KWD",
		});
		let error: unknown;
		try {
			fromMoyasarInvoice(invoice);
		} catch (thrown) {
			error = thrown;
		}
		const evidenceIn = (currency: string) => ({
			evidence: expect.arrayContaining([
				expect.objectContaining({ operation: expect.objectContaining({ currency }) }),
			]),
		});
		expect(error).toMatchObject({ discrepancy: true, ...evidenceIn("SAR") });
		expect(error).not.toMatchObject(evidenceIn("KWD"));
	});
});

describe("refund", () => {
	const args = (amount: string) => ({ totalAmount: sar(amount), idempotencyKey: "rk_1" });

	it("refunds part of the paid payment with the synthetic refund ID", async () => {
		const { provider, http, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				body: apiBody("payment-refunded-partial"),
			},
		]);
		const result = await provider.refund(INVOICE_ID, args("3.00"), ctx);
		expect(result).toMatchObject({
			refundId: `${PAYMENT_ID}:refund`,
			providerOrderId: INVOICE_ID,
			amountMinor: 300,
			state: "succeeded",
			operations: [
				{
					id: `${PAYMENT_ID}:refund`,
					kind: "refunded",
					amountMinor: 300,
					currency: "SAR",
					state: "succeeded",
				},
			],
		});
		expect(http.calls[1]?.body).toEqual({ amount: 300 });
	});

	it("refunds the full amount", async () => {
		const refunded = { ...asPaidPayment("payment-refunded-full"), amount: 1000, refunded: 1000 };
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, body: refunded },
		]);
		expect((await provider.refund(INVOICE_ID, args("10.00"), ctx)).amountMinor).toBe(1000);
	});

	async function rejectedWithout(invoice: MoyasarInvoice, amount: string, code: string) {
		const { provider, http, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
		]);
		const error = await caught(
			provider.refund(invoice.id, { totalAmount: sar(amount), idempotencyKey: "rk" }, ctx),
		);
		expect(error).toBeInstanceOf(PaymentPluginError);
		expect(error).toMatchObject({ code, rejected: true });
		expect(http.calls.filter((call) => call.method === "POST")).toHaveLength(0);
	}

	it.each([
		["below Moyasar's 100 minimum", sar("0.99"), "AMOUNT_BELOW_MINIMUM"],
		["zero", sar("0.00"), "INVALID_AMOUNT"],
		["too many decimals", sar("1.001"), "INVALID_AMOUNT"],
		["malformed", sar("one"), "INVALID_AMOUNT"],
		[
			"in a currency the account has not enabled",
			{ amount: "5.00", currency: "USD" as const },
			"INVALID_AMOUNT",
		],
	])("rejects a refund amount %s before any request", async (_name, totalAmount, code) => {
		const { provider, http, ctx } = setup();
		const error = await caught(
			provider.refund(INVOICE_ID, { totalAmount, idempotencyKey: "rk" }, ctx),
		);
		expect(error).toMatchObject({ code, rejected: true });
		expect(http.calls).toHaveLength(0);
	});

	it("refuses a second refund locally: one refund per payment", async () => {
		await rejectedWithout(
			invoiceFixture("invoice-refunded-partial"),
			"1.00",
			"REFUND_LIMIT_REACHED",
		);
	});

	it("refuses refunds above the paid amount or below Moyasar's 100 minimum", async () => {
		await rejectedWithout(PAID, "10.01", "REFUND_EXCEEDS_CAPTURED");
		await rejectedWithout(PAID, "0.99", "AMOUNT_BELOW_MINIMUM");
	});

	it("refuses refunds without a paid payment", async () => {
		await rejectedWithout(
			invoiceFixture("invoice-after-failed-attempt"),
			"1.00",
			"REFUND_EXCEEDS_CAPTURED",
		);
		await rejectedWithout(invoiceFixture("invoice-voided"), "1.00", "REFUND_EXCEEDS_CAPTURED");
		await rejectedWithout(invoiceFixture("invoice-authorized"), "1.00", "REFUND_EXCEEDS_CAPTURED");
	});

	it("refuses SADAD payments", async () => {
		const sadad = invoiceWith(PAID, "paid", [{ ...PAYMENT, source: { type: "sadadbill" } }]);
		await rejectedWithout(sadad, "1.00", "REFUND_NOT_SUPPORTED_FOR_METHOD");
	});

	it("allows a refund up to the captured amount of a manual capture", async () => {
		const invoice = invoiceFixture("invoice-captured");
		const paymentId = invoice.payments?.[0]?.id ?? "";
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
			{
				method: "POST",
				path: `/v1/payments/${paymentId}/refund`,
				body: apiBody("payment-captured-refunded"),
			},
		]);
		const result = await provider.refund(invoice.id, args("2.00"), ctx);
		expect(result.amountMinor).toBe(200);
		await rejectedWithout(invoice, "6.01", "REFUND_EXCEEDS_CAPTURED");
	});

	it("maps Moyasar's 'already refunded' refusal to REFUND_LIMIT_REACHED", async () => {
		const refused = apiFixture("refund-again-error");
		const { provider, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				status: refused.status,
				body: refused.body,
			},
		]);
		const error = await caught(provider.refund(INVOICE_ID, args("1.00"), ctx));
		expect(error).toMatchObject({ code: "REFUND_LIMIT_REACHED", rejected: true });
		expect((error as PaymentPluginError).cause).toBeInstanceOf(PaymentProviderError);
	});

	it("passes other refusals through as rejected provider errors", async () => {
		const refused = apiFixture("refund-over-amount-error");
		const { provider, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				status: refused.status,
				body: refused.body,
			},
		]);
		const error = await caught(provider.refund(INVOICE_ID, args("5.00"), ctx));
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(isDefinitiveRejection(error)).toBe(true);
	});

	it("rejects before dispatch when the invoice cannot be read", async () => {
		const { provider, http, ctx } = setup([
			{
				method: "GET",
				path: `/v1/invoices/${INVOICE_ID}`,
				status: 404,
				body: apiBody("invoice-not-found"),
			},
		]);
		const error = await caught(provider.refund(INVOICE_ID, args("1.00"), ctx));
		expect(isDefinitiveRejection(error)).toBe(true);
		expect(http.calls).toHaveLength(1);
	});

	it("after a timeout, confirms a refund that went through", async () => {
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, error: timeoutError() },
			{
				method: "GET",
				path: `/v1/payments/${PAYMENT_ID}`,
				body: asPaidPayment("payment-refunded-partial"),
			},
		]);
		const result = await provider.refund(INVOICE_ID, args("3.00"), ctx);
		expect(result).toMatchObject({
			state: "succeeded",
			amountMinor: 300,
			refundId: `${PAYMENT_ID}:refund`,
		});
	});

	it("after a timeout, reports `unknown` when the payment is not refunded yet", async () => {
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, error: timeoutError() },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, body: PAYMENT },
		]);
		const result = await provider.refund(INVOICE_ID, args("3.00"), ctx);
		// Only a success is the payment's refund; an unknown attempt is named after its request.
		expect(result).toMatchObject({
			state: "unknown",
			amountMinor: 300,
			refundId: `${PAYMENT_ID}:refund-attempt:rk_1`,
		});
		expect(result.operations?.[0]).toMatchObject({ state: "unknown", requestKey: "rk_1" });
		expect(ctx.messages.some((message) => message.level === "warn")).toBe(true);
	});

	it("rethrows a throttled refund before any recovery read, instead of reporting `unknown`", async () => {
		const { provider, http, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				status: 429,
				body: { type: "rate_limit_error", message: "Too many requests" },
			},
		]);
		const error = (await caught(
			provider.refund(INVOICE_ID, args("3.00"), ctx),
		)) as PaymentProviderError;
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(error.rateLimited).toBe(true);
		expect(isDefinitiveRejection(error)).toBe(false);
		expect(http.calls.map((call) => call.method)).toEqual(["GET", "POST"]);
	});

	it("after a timeout, reports `failed` when the payment now reads voided with nothing refunded", async () => {
		const voided: MoyasarPayment = { ...asPaidPayment("payment-voided"), amount: PAYMENT.amount };
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, error: timeoutError() },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, body: voided },
		]);
		const result = await provider.refund(INVOICE_ID, args("3.00"), ctx);
		expect(result).toMatchObject({
			state: "failed",
			amountMinor: 0,
			refundId: `${PAYMENT_ID}:refund-attempt:rk_1`,
		});
		expect(result.operations?.[0]).toMatchObject({
			state: "failed",
			amountMinor: 0,
			requestKey: "rk_1",
		});
	});

	it("shapes the voided-payment `failed` result exactly as the engine settles a refund not applied", async () => {
		const voided: MoyasarPayment = { ...asPaidPayment("payment-voided"), amount: PAYMENT.amount };
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, error: timeoutError() },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, body: voided },
		]);
		const result = await provider.refund(INVOICE_ID, args("3.00"), ctx);
		const refundId = `${PAYMENT_ID}:refund-attempt:rk_1`;
		expect(result).toEqual({
			refundId,
			providerOrderId: INVOICE_ID,
			amountMinor: 0,
			state: "failed",
			operations: [
				{
					id: refundId,
					kind: "refunded",
					amountMinor: 0,
					currency: "SAR",
					state: "failed",
					requestKey: "rk_1",
				},
			],
			raw: expect.any(Object),
			order: expect.objectContaining({ providerOrderId: INVOICE_ID }),
		});
		// The engine's own check: the same provider order and refund ID, every operation failed with
		// this request's key, and 0 or the requested amount, so the command settles as not applied.
		const target = {
			providerOrderId: INVOICE_ID,
			requestKey: "rk_1",
			reference: "rf_1",
			amountMinor: 300,
			currency: "SAR",
		};
		expect(resultOperations(result, target)).toEqual(result.operations);
	});

	it("keeps raw bounded when neither the refund nor its recovery read answers", async () => {
		const leaky = Object.assign(
			new TypeError("fetch failed: Authorization: Basic c2tfdGVzdF94Og=="),
			{
				config: { headers: { Authorization: "Basic c2tfdGVzdF94Og==" } },
			},
		);
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, error: leaky },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, error: leaky },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, error: leaky },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, error: leaky },
		]);
		const result = await provider.refund(INVOICE_ID, args("3.00"), ctx);
		expect(result.state).toBe("unknown");
		expect(result.raw).toEqual({
			error: { name: "PaymentProviderError", message: expect.stringContaining("network error") },
		});
		expect(JSON.stringify(result.raw)).not.toContain("c2tfdGVzdF94Og");
	});

	it("surfaces a throttled pre-refund invoice read as rate-limited, with nothing sent", async () => {
		const throttled = {
			method: "GET",
			path: `/v1/invoices/${INVOICE_ID}`,
			status: 429,
			body: { type: "rate_limit_error", message: "Too many requests" },
		};
		const { provider, http, ctx } = setup([throttled, throttled, throttled]);
		const error = (await caught(
			provider.refund(INVOICE_ID, args("3.00"), ctx),
		)) as PaymentProviderError;
		expect(error).toMatchObject({ rateLimited: true, rejected: true, status: 429 });
		expect(error.providerCode).toBe("rate_limit_error");
		expect(http.calls.every((call) => call.method === "GET")).toBe(true);
	});

	it("after a timeout, reports `unknown` when the payment cannot be read either", async () => {
		const { provider, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				status: 502,
				body: { message: "bad gateway" },
			},
			{
				method: "GET",
				path: `/v1/payments/${PAYMENT_ID}`,
				status: 404,
				body: { type: "record_not_found" },
			},
		]);
		expect((await provider.refund(INVOICE_ID, args("3.00"), ctx)).state).toBe("unknown");
	});

	it("after a timeout, refuses to claim a refund of a different amount", async () => {
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, error: timeoutError() },
			{
				method: "GET",
				path: `/v1/payments/${PAYMENT_ID}`,
				body: asPaidPayment("payment-refunded-partial"),
			},
		]);
		const error = await caught(provider.refund(INVOICE_ID, args("4.00"), ctx));
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it.each([
		["another payment", { id: "other-payment" }],
		["a payment of another invoice", { invoice_id: "other-invoice" }],
		["a different payment amount", { amount: 2000, refunded: 300 }],
		["a different currency", { currency: "USD" }],
	])("after a timeout, refuses a recovery read of %s", async (_name, patch) => {
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, error: timeoutError() },
			{
				method: "GET",
				path: `/v1/payments/${PAYMENT_ID}`,
				body: { ...asPaidPayment("payment-refunded-partial"), ...patch },
			},
		]);
		const error = await caught(provider.refund(INVOICE_ID, args("3.00"), ctx));
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it.each([
		["another payment", { id: "other-payment" }],
		["a payment of another invoice", { invoice_id: "other-invoice" }],
		["a different payment amount", { amount: 2000 }],
	])("refuses a refund response for %s", async (_name, patch) => {
		const { provider, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				body: { ...asPaidPayment("payment-refunded-partial"), ...patch },
			},
		]);
		const error = await caught(provider.refund(INVOICE_ID, args("3.00"), ctx));
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("never returns card material in raw", async () => {
		const refunded = asPaidPayment("payment-refunded-partial");
		const { provider, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				body: {
					...refunded,
					source: { ...refunded.source, token: "token_SECRET", transaction_url: "https://x/3ds" },
				},
			},
		]);
		const result = await provider.refund(INVOICE_ID, args("3.00"), ctx);
		expect(JSON.stringify(result.raw)).not.toMatch(/token_SECRET|x\/3ds/);
	});

	it("refuses a refund response that does not confirm the request", async () => {
		const { provider, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				body: asPaidPayment("payment-refunded-partial"),
			},
		]);
		const error = await caught(provider.refund(INVOICE_ID, args("4.00"), ctx));
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("rejects a whitespace key before reading or sending anything", async () => {
		const { provider, http, ctx } = setup();
		const error = await caught(
			provider.refund(INVOICE_ID, { idempotencyKey: "   ", totalAmount: sar("2.00") }, ctx),
		);
		expect(isDefinitiveRejection(error)).toBe(true);
		expect(http.calls).toHaveLength(0);
	});

	it("throws Moyasar's refund preflight discrepancy with its mark intact and sends nothing", async () => {
		const invoice = invoiceFixture("invoice-paid");
		const [payment] = invoice.payments ?? [];
		if (!payment) throw new Error("fixture changed");
		payment.refunded = 1100;
		const provider = reading(invoice);
		const send = vi.spyOn(provider.client, "refundPayment");
		const error = await caught(
			provider.refund(
				invoice.id,
				{ idempotencyKey: "preflight", totalAmount: sar("1.00") },
				silentContext(),
			),
		);
		expect(send).not.toHaveBeenCalled();
		// Rejected before dispatch; the engine's wrapper lifts the discrepancy mark from the cause.
		expect(isDefinitiveRejection(error)).toBe(true);
		const cause = (error as PaymentProviderError).cause;
		expect(cause).toBeInstanceOf(PaymentProviderError);
		expect((cause as PaymentProviderError).discrepancy).toBe(true);
	});

	it.each([
		"initiated",
		"paid",
		"failed",
		"authorized",
		"captured",
		"refunded",
		"voided",
		"verified",
		"expired",
		"abandoned",
		"canceled",
	])("checks post-timeout refund evidence for %s", async (status) => {
		const provider = lostRefund(CAPTURED, {
			...CAPTURED_PAYMENT,
			status,
			captured: ["captured", "refunded", "voided"].includes(status) ? 600 : 0,
			refunded: status === "refunded" ? 100 : 0,
		});
		const attempt = provider.refund(CAPTURED.id, refundArgs, silentContext());
		// A paid purchase of 1,100 beside the invoice's manual capture of 600 is a typed
		// discrepancy whose order keeps only the 600 both reads prove.
		if (status === "paid") {
			const error = await caught(attempt);
			expect(error).toMatchObject({ discrepancy: true });
			expect(observedOrderOf(error)).toMatchObject({ capturedAmountMinor: 600 });
			return;
		}
		expect((await attempt).state).toBe(
			status === "refunded" ? "succeeded" : status === "voided" ? "failed" : "unknown",
		);
	});

	it("keeps Moyasar's request-specific outcomes apart from the capture, void and successful refund", async () => {
		const provider = reading(CAPTURED);
		vi.spyOn(provider.client, "refundPayment").mockRejectedValue(new Error("lost"));
		vi.spyOn(provider.client, "getPayment")
			.mockResolvedValueOnce(CAPTURED_PAYMENT)
			.mockResolvedValueOnce({ ...CAPTURED_PAYMENT, status: "voided" })
			.mockResolvedValueOnce({ ...CAPTURED_PAYMENT, status: "refunded", refunded: 100 });
		const ctx = silentContext();
		const send = (key: string) =>
			provider.refund(CAPTURED.id, { idempotencyKey: key, totalAmount: sar("1.00") }, ctx);
		const unknown = await send("A");
		const failed = await send("B");
		const succeeded = await send("C");
		const paymentId = CAPTURED_PAYMENT.id;
		expect(unknown.operations?.[0]).toMatchObject({
			id: `${paymentId}:refund-attempt:A`,
			requestKey: "A",
			state: "unknown",
		});
		expect(failed.operations?.[0]).toMatchObject({
			id: `${paymentId}:refund-attempt:B`,
			requestKey: "B",
			state: "failed",
		});
		expect(succeeded.operations?.[0]).toMatchObject({
			id: `${paymentId}:refund`,
			state: "succeeded",
		});
		expect(await provider.fetchRefund(CAPTURED.id, unknown.refundId, ctx)).toMatchObject({
			id: unknown.refundId,
			requestKey: "A",
			state: "unknown",
		});
		const voided = fromMoyasarInvoice({
			...CAPTURED,
			payments: [{ ...CAPTURED_PAYMENT, status: "voided" }],
		}).operations?.find((operation) => operation.kind === "voided");
		expect(
			new Set([paymentId, voided?.id, unknown.refundId, failed.refundId, succeeded.refundId]).size,
		).toBe(5);
	});
});

describe("voidPayment", () => {
	const voidArgs = { idempotencyKey: "vk_1" };
	/** The recorded voided payment, re-keyed onto the PAID invoice's 1000 payment. */
	const voidedPaid = (): MoyasarPayment => ({ ...asPaidPayment("payment-voided"), amount: 1000 });

	it.each([
		["another payment", { id: "other-payment" }],
		["a payment of another invoice", { invoice_id: "other-invoice" }],
		["a different payment amount", { amount: 1500 }],
		["a different currency", { currency: "USD" }],
	])("after a timeout, refuses a recovery read of %s even if it reads voided", async (_name, patch) => {
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/void`, error: timeoutError() },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, body: { ...voidedPaid(), ...patch } },
		]);
		const error = await caught(
			provider.voidPayment?.(INVOICE_ID, voidArgs, ctx) ?? Promise.resolve(),
		);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect((error as Error).message).toMatch(/void recovery/);
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it.each([
		["another payment", { id: "other-payment" }],
		["a different payment amount", { amount: 1500 }],
	])("refuses a void response for %s", async (_name, patch) => {
		const { provider, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/void`,
				body: { ...voidedPaid(), ...patch },
			},
		]);
		await expect(provider.voidPayment?.(INVOICE_ID, voidArgs, ctx)).rejects.toThrow(
			/void response/,
		);
	});

	it("rethrows a throttled void before any recovery read", async () => {
		const { provider, http, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/void`,
				status: 429,
				body: { type: "rate_limit_error", message: "Too many requests" },
			},
		]);
		const error = await caught(
			provider.voidPayment?.(INVOICE_ID, voidArgs, ctx) ?? Promise.resolve(),
		);
		expect((error as PaymentProviderError).rateLimited).toBe(true);
		expect(http.calls.map((call) => call.method)).toEqual(["GET", "POST"]);
	});

	it("surfaces a throttled pre-void invoice read as rate-limited, with nothing sent", async () => {
		const throttled = {
			method: "GET",
			path: `/v1/invoices/${INVOICE_ID}`,
			status: 429,
			body: { type: "rate_limit_error", message: "Too many requests" },
		};
		const { provider, http, ctx } = setup([throttled, throttled, throttled]);
		const error = (await caught(
			provider.voidPayment?.(INVOICE_ID, voidArgs, ctx) ?? Promise.resolve(),
		)) as PaymentProviderError;
		expect(error).toMatchObject({ rateLimited: true, rejected: true, status: 429 });
		expect(http.calls.every((call) => call.method === "GET")).toBe(true);
	});

	it("voids what a manual capture captured, not the authorized amount", async () => {
		const partial = { ...asPaidPayment("payment-captured-partial"), status: "voided" };
		const invoice = invoiceWith(PAID, "voided", [partial]);
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: invoice },
		]);
		const state = await provider.fetchOrder(INVOICE_ID, ctx);
		expect(partial.captured).toBeGreaterThan(0);
		expect(partial.captured).toBeLessThan(partial.amount);
		expect(state.voidedAmountMinor).toBe(partial.captured);
	});

	it("voids the paid payment", async () => {
		const { provider, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/void`,
				body: voidedPaid(),
			},
		]);
		const result = await provider.voidPayment?.(INVOICE_ID, voidArgs, ctx);
		expect(result).toMatchObject({
			providerOrderId: INVOICE_ID,
			status: "voided",
			voidId: `${PAYMENT_ID}:void`,
			amountMinor: 1000,
		});
	});

	it("is idempotent for an already voided payment, without a second request", async () => {
		const voided = invoiceFixture("invoice-voided");
		const { provider, http, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${voided.id}`, body: voided },
		]);
		const result = await provider.voidPayment?.(voided.id, voidArgs, ctx);
		expect(result).toMatchObject({ status: "voided", amountMinor: 1500 });
		expect(http.calls).toHaveLength(1);
	});

	it.each([
		["no payment", invoiceFixture("invoice-created")],
		["a refunded payment", invoiceFixture("invoice-refunded-partial")],
		["a SADAD payment", invoiceWith(PAID, "paid", [{ ...PAYMENT, source: { type: "sadadbill" } }])],
	])("refuses to void %s locally", async (_name, invoice) => {
		const { provider, http, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
		]);
		const error = await caught(
			provider.voidPayment?.(invoice.id, voidArgs, ctx) ?? Promise.resolve(),
		);
		expect(error).toMatchObject({ code: "VOID_FAILED", rejected: true });
		expect(http.calls).toHaveLength(1);
	});

	it("passes Moyasar's refusal through (e.g. after the void window)", async () => {
		const refused = apiFixture("void-after-refund-error");
		const { provider, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/void`,
				status: refused.status,
				body: refused.body,
			},
		]);
		const error = await caught(
			provider.voidPayment?.(INVOICE_ID, voidArgs, ctx) ?? Promise.resolve(),
		);
		expect(error).toMatchObject({ providerCode: "invalid_request", rejected: true });
	});

	it("confirms 'already voided' by reading the payment", async () => {
		const refused = apiFixture("void-again-error");
		const { provider, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/void`,
				status: refused.status,
				body: refused.body,
			},
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, body: voidedPaid() },
		]);
		const result = await provider.voidPayment?.(INVOICE_ID, voidArgs, ctx);
		expect(result).toMatchObject({
			status: "voided",
			voidId: `${PAYMENT_ID}:void`,
			amountMinor: 1000,
		});
	});

	it("after a timeout, succeeds only when the payment reads as voided", async () => {
		const ok = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/void`, error: timeoutError() },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, body: voidedPaid() },
		]);
		expect((await ok.provider.voidPayment?.(INVOICE_ID, voidArgs, ok.ctx))?.status).toBe("voided");

		const still = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/void`, error: timeoutError() },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, body: PAYMENT },
		]);
		const error = await caught(
			still.provider.voidPayment?.(INVOICE_ID, voidArgs, still.ctx) ?? Promise.resolve(),
		);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(isDefinitiveRejection(error)).toBe(false);

		const unreadable = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/void`, error: timeoutError() },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, status: 404, body: {} },
		]);
		const unreadableError = await caught(
			unreadable.provider.voidPayment?.(INVOICE_ID, voidArgs, unreadable.ctx) ?? Promise.resolve(),
		);
		expect((unreadableError as Error).message).toMatch(/timed out/);
	});

	it("refuses a void response that does not confirm the void", async () => {
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/void`, body: PAYMENT },
		]);
		await expect(provider.voidPayment?.(INVOICE_ID, voidArgs, ctx)).rejects.toThrow(
			/does not confirm/,
		);
	});
});

describe("a contradictory source never fails a card refund", () => {
	it("does not fail a named card-refund attempt on a later invoice that changes its source to SADAD", async () => {
		const changed = { ...CAPTURED_PAYMENT, source: { type: "sadadbill" } };
		const provider = lostRefund({ ...CAPTURED, payments: [changed] }, changed);
		vi.mocked(provider.client.getInvoice).mockResolvedValueOnce(CAPTURED);
		const ctx = silentContext();
		const result = await provider.refund(CAPTURED.id, refundArgs, ctx);
		expect(result.state).toBe("unknown");
		expect((await provider.fetchRefund(CAPTURED.id, result.refundId, ctx)).state).toBe("unknown");
	});

	it("keeps money reserved if the recovery read changes a known card payment to SADAD", async () => {
		const ctx = silentContext();
		const provider = lostRefund(CAPTURED, { ...CAPTURED_PAYMENT, source: { type: "sadadbill" } });
		const result = await provider.refund(CAPTURED.id, refundArgs, ctx);
		expect(result.state).toBe("unknown");
		expect(result.refundId).toBe(`${CAPTURED_PAYMENT.id}:refund-attempt:review`);
		expect(result.operations?.[0]).toMatchObject({ state: "unknown", requestKey: "review" });
		expect(ctx.messages).toContainEqual({
			level: "warn",
			msg: expect.stringMatching(/unknown outcome: the payment read back with source sadadbill/),
		});
	});

	it.each([
		["a voided SADAD", { status: "voided", source: { type: "sadadbill" } }],
		["another card brand's source type", { source: { type: "applepay" } }],
	])("treats %s read back as unknown, never failed", async (_case, change) => {
		const provider = lostRefund(CAPTURED, { ...CAPTURED_PAYMENT, ...change });
		expect((await provider.refund(CAPTURED.id, refundArgs, silentContext())).state).toBe("unknown");
	});

	it("refuses a refund response that reports another source", async () => {
		const provider = reading(CAPTURED);
		vi.spyOn(provider.client, "refundPayment").mockResolvedValue({
			...CAPTURED_PAYMENT,
			status: "refunded",
			refunded: 100,
			source: { type: "sadadbill" },
		});
		await expect(provider.refund(CAPTURED.id, refundArgs, silentContext())).rejects.toThrow(
			/reports another source/,
		);
	});

	it("does not confirm a void whose recovery read reports another source", async () => {
		const provider = reading(CAPTURED);
		vi.spyOn(provider.client, "voidPayment").mockRejectedValue(new TypeError("connection lost"));
		vi.spyOn(provider.client, "getPayment").mockResolvedValue({
			...CAPTURED_PAYMENT,
			status: "voided",
			source: { type: "sadadbill" },
		});
		const error = await caught(
			provider.voidPayment(CAPTURED.id, { idempotencyKey: "review-void" }, silentContext()),
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as PaymentProviderError).rejected).not.toBe(true);
	});

	it("keeps an attempt unknown when the void read also names a SADAD source", async () => {
		const voided = invoiceFixture("invoice-voided");
		const [payment] = voided.payments ?? [];
		if (!payment) throw new Error("fixture changed");
		const provider = reading({
			...voided,
			payments: [{ ...payment, source: { type: "sadadbill" } }],
		});
		const id = `${payment.id}:refund-attempt:review`;
		expect((await provider.fetchRefund(voided.id, id, silentContext())).state).toBe("unknown");
	});
});

describe("cancelCheckout", () => {
	const canceled = invoiceFixture("invoice-canceled");
	const id = canceled.id;

	it("cancels an unpaid invoice", async () => {
		const { provider, http, ctx } = setup([
			{ method: "PUT", path: `/v1/invoices/${id}/cancel`, body: canceled },
		]);
		expect(await provider.cancelCheckout?.(id, ctx)).toMatchObject({
			providerOrderId: id,
			status: "canceled",
			order: { status: "canceled" },
		});
		expect(http.calls[0]?.method).toBe("PUT");
	});

	it("rethrows a throttled cancel before any recovery read", async () => {
		const { provider, http, ctx } = setup([
			{
				method: "PUT",
				path: `/v1/invoices/${id}/cancel`,
				status: 429,
				body: { type: "rate_limit_error", message: "Too many requests" },
			},
		]);
		const error = await caught(provider.cancelCheckout?.(id, ctx) ?? Promise.resolve());
		expect((error as PaymentProviderError).rateLimited).toBe(true);
		expect(http.calls).toHaveLength(1);
	});

	it("treats 'already canceled' as success once the invoice reads as canceled", async () => {
		const refused = apiFixture("invoice-cancel-again-error");
		const { provider, ctx } = setup([
			{
				method: "PUT",
				path: `/v1/invoices/${id}/cancel`,
				status: refused.status,
				body: refused.body,
			},
			{ method: "GET", path: `/v1/invoices/${id}`, body: canceled },
		]);
		expect((await provider.cancelCheckout?.(id, ctx))?.status).toBe("canceled");
	});

	it.each([
		["paid", "invoice-cancel-paid-error"],
		["on_hold (payment in progress)", "invoice-cancel-on-hold"],
	])("passes the refusal for a %s invoice through as rejected", async (_name, fixture) => {
		const refused = apiFixture(fixture);
		const { provider, http, ctx } = setup([
			{
				method: "PUT",
				path: `/v1/invoices/${id}/cancel`,
				status: refused.status,
				body: refused.body,
			},
		]);
		const error = await caught(provider.cancelCheckout?.(id, ctx) ?? Promise.resolve());
		expect(isDefinitiveRejection(error)).toBe(true);
		expect(http.calls).toHaveLength(1);
	});

	it("after a timeout, re-reads the invoice", async () => {
		const ok = setup([
			{ method: "PUT", path: `/v1/invoices/${id}/cancel`, error: timeoutError() },
			{ method: "GET", path: `/v1/invoices/${id}`, body: canceled },
		]);
		expect((await ok.provider.cancelCheckout?.(id, ok.ctx))?.status).toBe("canceled");
		const still = setup([
			{ method: "PUT", path: `/v1/invoices/${id}/cancel`, error: timeoutError() },
			{ method: "GET", path: `/v1/invoices/${id}`, body: { ...canceled, status: "initiated" } },
		]);
		const error = await caught(still.provider.cancelCheckout?.(id, still.ctx) ?? Promise.resolve());
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("refuses a response that is not the cancelled invoice", async () => {
		const { provider, ctx } = setup([
			{
				method: "PUT",
				path: `/v1/invoices/${id}/cancel`,
				body: { ...canceled, status: "initiated" },
			},
		]);
		await expect(provider.cancelCheckout?.(id, ctx)).rejects.toThrow(/does not confirm/);
	});
});

describe("fetchRefund", () => {
	it("reports the settled refund", async () => {
		const { provider, ctx } = setup([
			{
				method: "GET",
				path: `/v1/invoices/${INVOICE_ID}`,
				body: apiBody("invoice-refunded-partial"),
			},
		]);
		expect(await provider.fetchRefund?.(INVOICE_ID, `${PAYMENT_ID}:refund`, ctx)).toEqual({
			id: `${PAYMENT_ID}:refund`,
			kind: "refunded",
			amountMinor: 300,
			currency: "SAR",
			state: "succeeded",
			createdAt: "2026-12-02T19:35:24.834Z",
			order: expect.objectContaining({ providerOrderId: INVOICE_ID }),
		});
	});

	it("reports `unknown`, not failed, while a paid payment can still take the refund", async () => {
		// A timed-out refund may still land; `failed` would fire onRefundFailed, then onRefunded.
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: PAID },
		]);
		expect(await provider.fetchRefund?.(INVOICE_ID, `${PAYMENT_ID}:refund`, ctx)).toEqual({
			id: `${PAYMENT_ID}:refund`,
			kind: "refunded",
			amountMinor: 0,
			currency: "SAR",
			state: "unknown",
			order: expect.objectContaining({ providerOrderId: INVOICE_ID }),
		});
	});

	it.each([
		[
			"voided",
			() => invoiceWith(PAID, "voided", [{ ...asPaidPayment("payment-voided"), amount: 1000 }]),
		],
		[
			"a SADAD bill",
			() =>
				invoiceWith(PAID, "paid", [
					{ ...PAYMENT, source: { ...PAYMENT.source, type: "sadadbill" } },
				]),
		],
	])("reports `failed` only on affirmative evidence: the payment is %s", async (_case, invoice) => {
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: invoice() },
		]);
		expect(await provider.fetchRefund?.(INVOICE_ID, `${PAYMENT_ID}:refund`, ctx)).toMatchObject({
			state: "failed",
			amountMinor: 0,
		});
	});

	it("validates the parent invoice like fetchOrder does", async () => {
		const foreign = invoiceWith(PAID, "paid", [PAYMENT]);
		foreign.payments = foreign.payments?.map((payment) => ({
			...payment,
			invoice_id: "another-invoice",
		}));
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: foreign },
		]);
		await expect(provider.fetchRefund?.(INVOICE_ID, `${PAYMENT_ID}:refund`, ctx)).rejects.toThrow(
			/belongs to another invoice/,
		);
	});

	it("refuses a refund ID of another payment", async () => {
		const { provider, ctx } = setup([getPaid]);
		const error = await caught(provider.fetchRefund(INVOICE_ID, "other:refund", ctx));
		expect((error as Error).message).toMatch(/does not belong/);
		expect(isIdentityRefusal(error)).toBe(true);
		expect(isRefundNotFound(error)).toBe(true);
		expect(observedOrderOf(error)?.providerOrderId).toBe(INVOICE_ID);
	});

	describe("a request's attempt ID", () => {
		const attempt = `${PAYMENT_ID}:refund-attempt:rk_1`;

		it("reads `unknown` with no money while the payment can still take a refund", async () => {
			const { provider, ctx } = setup([
				{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: PAID },
			]);
			expect(await provider.fetchRefund?.(INVOICE_ID, attempt, ctx)).toEqual({
				id: attempt,
				kind: "refunded",
				amountMinor: 0,
				currency: "SAR",
				requestKey: "rk_1",
				state: "unknown",
				order: expect.objectContaining({ providerOrderId: INVOICE_ID }),
			});
		});

		it("never carries the payment's refund: a refunded payment leaves the attempt `unknown`", async () => {
			const { provider, ctx } = setup([
				{
					method: "GET",
					path: `/v1/invoices/${INVOICE_ID}`,
					body: apiBody("invoice-refunded-partial"),
				},
			]);
			expect(await provider.fetchRefund?.(INVOICE_ID, attempt, ctx)).toMatchObject({
				amountMinor: 0,
				state: "unknown",
			});
		});

		it("reads `failed` with its request key once the payment is voided with nothing refunded", async () => {
			const { provider, ctx } = setup([
				{
					method: "GET",
					path: `/v1/invoices/${INVOICE_ID}`,
					body: invoiceWith(PAID, "voided", [{ ...asPaidPayment("payment-voided"), amount: 1000 }]),
				},
			]);
			expect(await provider.fetchRefund?.(INVOICE_ID, attempt, ctx)).toMatchObject({
				id: attempt,
				amountMinor: 0,
				requestKey: "rk_1",
				state: "failed",
			});
		});

		it("refuses an attempt ID without a request key or of another payment", async () => {
			for (const refundId of [`${PAYMENT_ID}:refund-attempt:`, "other:refund-attempt:rk_1"]) {
				const { provider, ctx } = setup([
					{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: PAID },
				]);
				await expect(provider.fetchRefund?.(INVOICE_ID, refundId, ctx)).rejects.toThrow(
					/does not belong/,
				);
			}
		});
	});

	it("answers fetchRefund `unknown`, not failed, for an older authorized snapshot", async () => {
		const older = invoiceFixture("invoice-authorized");
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${older.id}`, body: older },
		]);
		const operation = await provider.fetchRefund(
			older.id,
			`${older.payments?.[0]?.id}:refund`,
			ctx,
		);
		expect(operation).toMatchObject({ state: "unknown", amountMinor: 0 });
	});

	describe("finds the exact payment among the attempts", () => {
		const STALE = ["initiated", "failed", "verified", "expired", "abandoned", "canceled"];
		const staleRead = (status: string) =>
			reading({ ...CAPTURED, payments: [{ ...CAPTURED_PAYMENT, status, captured: 0 }] });

		it.each(
			STALE,
		)("returns unknown for the requested refund in an earlier %s attempt", async (status) => {
			const id = `${CAPTURED_PAYMENT.id}:refund`;
			await expect(
				staleRead(status).fetchRefund(CAPTURED.id, id, silentContext()),
			).resolves.toEqual({
				id,
				kind: "refunded",
				amountMinor: 0,
				currency: "SAR",
				state: "unknown",
				order: expect.objectContaining({ providerOrderId: CAPTURED.id }),
			});
		});

		it.each(
			STALE,
		)("returns unknown with its request key for an attempt ID in an earlier %s attempt", async (status) => {
			const id = `${CAPTURED_PAYMENT.id}:refund-attempt:rk_1`;
			await expect(
				staleRead(status).fetchRefund(CAPTURED.id, id, silentContext()),
			).resolves.toEqual({
				id,
				kind: "refunded",
				amountMinor: 0,
				currency: "SAR",
				requestKey: "rk_1",
				state: "unknown",
				order: expect.objectContaining({ providerOrderId: CAPTURED.id }),
			});
		});

		it("reads an earlier attempt beside the settled payment as unknown, and the settled one as before", async () => {
			const earlier = {
				...CAPTURED_PAYMENT,
				id: "11111111-2222-3333-4444-555555555555",
				status: "failed",
				captured: 0,
			};
			const provider = reading({
				...CAPTURED,
				payments: [{ ...CAPTURED_PAYMENT, status: "refunded", refunded: 300 }, earlier],
			});
			const ctx = silentContext();
			await expect(
				provider.fetchRefund(CAPTURED.id, `${earlier.id}:refund`, ctx),
			).resolves.toMatchObject({
				state: "unknown",
				amountMinor: 0,
			});
			await expect(
				provider.fetchRefund(CAPTURED.id, `${CAPTURED_PAYMENT.id}:refund`, ctx),
			).resolves.toMatchObject({ state: "succeeded", amountMinor: 300 });
		});

		it("validates a stale attempt's invoice and currency", async () => {
			const { provider } = moyasarAdapter();
			const stale = { ...CAPTURED_PAYMENT, status: "failed", captured: 0 };
			const read = vi.spyOn(provider.client, "getInvoice");
			const id = `${CAPTURED_PAYMENT.id}:refund`;
			read.mockResolvedValueOnce({ ...CAPTURED, payments: [{ ...stale, invoice_id: "another" }] });
			await expect(provider.fetchRefund(CAPTURED.id, id, silentContext())).rejects.toThrow(
				/belongs to another invoice/,
			);
			read.mockResolvedValueOnce({ ...CAPTURED, payments: [{ ...stale, currency: "USD" }] });
			await expect(provider.fetchRefund(CAPTURED.id, id, silentContext())).rejects.toThrow(
				/currency differs/,
			);
		});
	});
});

describe("Moyasar declares which refund IDs can carry money", () => {
	it("answers false for a request's attempt ID only", () => {
		const { provider } = moyasarAdapter();
		expect(provider.refundIdCarriesMoney("pay_1:refund-attempt:rk_1")).toBe(false);
		expect(provider.refundIdCarriesMoney("pay_1:refund")).toBe(true);
		expect(provider.refundIdCarriesMoney("pay_1:refund-attempt:")).toBe(true);
		expect(provider.refundIdCarriesMoney("re_1")).toBe(true);
	});
});

describe("findRefund", () => {
	const request = (amount: number, currency: "SAR" | "USD" = "SAR") => ({
		idempotencyKey: "rk_1",
		amountMinor: amount,
		currency,
	});
	const lookup = async (invoice: unknown, amount: number, currency: "SAR" | "USD" = "SAR") => {
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: invoice },
		]);
		return provider.findRefund?.(INVOICE_ID, request(amount, currency), ctx);
	};

	it("finds the payment's one refund when amount and currency match, with the invoice it read", async () => {
		const found = await lookup(apiBody("invoice-refunded-partial"), 300);
		expect(found).toEqual({
			status: "found",
			operation: {
				id: `${PAYMENT_ID}:refund`,
				kind: "refunded",
				amountMinor: 300,
				currency: "SAR",
				state: "succeeded",
				// `refunded_at`: Moyasar refunds are synchronous, so it is the refund's creation time.
				createdAt: "2026-12-02T19:35:24.834Z",
			},
			order: expect.objectContaining({ providerOrderId: INVOICE_ID, refundedAmountMinor: 300 }),
		});
		expect(found?.order?.incomplete).toBeUndefined();
	});

	it("is inconclusive when the one refund has another amount", async () => {
		expect(await lookup(apiBody("invoice-refunded-partial"), 400)).toMatchObject({
			status: "inconclusive",
			reason: expect.stringContaining("not the requested amount"),
			order: { providerOrderId: INVOICE_ID, refundedAmountMinor: 300 },
		});
		expect(await lookup(apiBody("invoice-refunded-partial"), 300, "USD")).toMatchObject({
			status: "inconclusive",
		});
	});

	it("is absent only when a fresh read shows a refundable payment with nothing refunded", async () => {
		expect(await lookup(PAID, 300)).toEqual({
			status: "absent",
			order: expect.objectContaining({ providerOrderId: INVOICE_ID, refundedAmountMinor: 0 }),
		});
	});

	it("is inconclusive, not absent, when the invoice has no refundable payment", async () => {
		const voided = invoiceWith(PAID, "voided", [
			{ ...asPaidPayment("payment-voided"), amount: 1000 },
		]);
		const unpaid = { ...invoiceFixture("invoice-after-failed-attempt"), id: INVOICE_ID };
		for (const invoice of [voided, unpaid]) {
			expect(await lookup(invoice, 300)).toMatchObject({ status: "inconclusive" });
		}
	});

	it("is inconclusive when the invoice cannot be read or does not check out", async () => {
		const unread = await lookup({ type: "api_error" }, 300);
		expect(unread).toMatchObject({ status: "inconclusive" });
		// No read, no order: the engine keeps discovery open.
		expect(unread?.order).toBeUndefined();
		const foreign = {
			...apiBody<MoyasarInvoice>("invoice-refunded-partial"),
			id: "other-invoice",
		};
		expect(await lookup(foreign, 300)).toMatchObject({ status: "inconclusive" });
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, status: 503, body: {} },
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, status: 503, body: {} },
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, status: 503, body: {} },
		]);
		expect(await provider.findRefund?.(INVOICE_ID, request(300), ctx)).toMatchObject({
			status: "inconclusive",
		});
	});

	it("throws a read whose money does not add up as a typed discrepancy, not an inconclusive lookup", async () => {
		const refunded = apiBody<MoyasarInvoice>("invoice-refunded-partial");
		const impossible = {
			...refunded,
			payments: (refunded.payments ?? []).map((payment) => ({
				...payment,
				refunded: payment.amount + 100,
			})),
		};
		await expect(lookup(impossible, 300)).rejects.toMatchObject({ discrepancy: true });
	});

	it.each([
		["invoice-paid", 200, "absent"],
		["invoice-refunded-partial", 300, "found"],
		["invoice-refunded-partial", 400, "inconclusive"],
	] as const)("Moyasar %s for %i minor returns the complete invoice on %s", async (fixture, amountMinor, expected) => {
		const invoice = invoiceFixture(fixture);
		const { provider, ctx } = setup([
			{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
		]);
		const found = await provider.findRefund(invoice.id, request(amountMinor), ctx);
		expect(found.status).toBe(expected);
		if (!found.order) throw new Error("the lookup returned no order");
		expect(found.order.providerOrderId).toBe(invoice.id);
		expect(snapshotMoney(found.order)).toMatchObject({
			complete: true,
			unexplainedRefundedMinor: 0,
			unexplainedVoidedMinor: 0,
		});
	});

	it("answers findRefund `inconclusive`, never absent, for an older authorized snapshot", async () => {
		const older = invoiceFixture("invoice-authorized");
		const lookup = await reading(older).findRefund(
			older.id,
			{ amountMinor: 100, currency: "SAR", idempotencyKey: "fixture-key" },
			silentContext(),
		);
		expect(lookup.status).toBe("inconclusive");
	});
});

describe("findCheckoutsByReference", () => {
	const list = (invoices: unknown[], next: number | null = null, current = 1) => ({
		invoices,
		meta: {
			current_page: current,
			next_page: next,
			prev_page: null,
			total_pages: 1,
			total_count: invoices.length,
		},
	});
	const listed = (invoice: MoyasarInvoice) => {
		const { payments: _payments, ...rest } = invoice;
		return rest;
	};

	it("filters by metadata server-side, re-checks exactly and re-fetches each match", async () => {
		const decoy = {
			...listed(invoiceFixture("invoice-voided")),
			metadata: { gcc_order_reference: "ord_fixture_10" },
		};
		const { provider, http, ctx } = setup([
			{ method: "GET", path: /^\/v1\/invoices\?page=1&/, body: list([listed(PAID), decoy]) },
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: PAID },
		]);
		const states = await provider.findCheckoutsByReference?.("ord_fixture_1", ctx);
		expect(states).toHaveLength(1);
		expect(states?.[0]).toMatchObject({ providerOrderId: INVOICE_ID, status: "fully_captured" });
		expect(
			new URL(http.calls[0]?.url ?? "").searchParams.get("metadata[gcc_order_reference]"),
		).toBe("ord_fixture_1");
	});

	it("reports each match's page in the locale recorded at create", async () => {
		const created = createdInvoiceBody("gccp-attempt-1");
		const invoice = {
			...created,
			expired_at: null,
			metadata: { ...created.metadata, gcc_locale: "ar" },
		};
		const { provider, ctx } = setup([
			{ method: "GET", path: /^\/v1\/invoices\?page=1&/, body: list([listed(invoice)]) },
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: invoice },
		]);
		const [state] = (await provider.findCheckoutsByReference?.("ord_fixture_1", ctx)) ?? [];
		expect(state?.checkoutUrl).toBe(`https://checkout.moyasar.com/invoices/${INVOICE_ID}?lang=ar`);
	});

	it("returns [] for an empty reference without a request", async () => {
		const { provider, http, ctx } = setup();
		expect(await provider.findCheckoutsByReference?.("", ctx)).toEqual([]);
		expect(http.calls).toHaveLength(0);
	});

	it("with an idempotency key, finds only that attempt's invoice, never an earlier attempt", async () => {
		const attempt2 = { ...createdInvoiceBody("gccp-attempt-2"), id: "inv_attempt_2" };
		const attempt1 = { ...listed(createdInvoiceBody("gccp-attempt-1")), status: "expired" };
		const { provider, http, ctx } = setup([
			{
				method: "GET",
				path: /^\/v1\/invoices\?page=1&/,
				// Even if the server-side filter were ignored, the exact check drops attempt 1.
				body: list([attempt1, listed(attempt2)]),
			},
			{ method: "GET", path: "/v1/invoices/inv_attempt_2", body: attempt2 },
		]);
		const states = await provider.findCheckoutsByReference?.("ord_fixture_1", ctx, {
			idempotencyKey: "gccp-attempt-2",
		});
		expect(states?.map((state) => [state.providerOrderId, state.requestKey])).toEqual([
			["inv_attempt_2", "gccp-attempt-2"],
		]);
		const query = new URL(http.calls[0]?.url ?? "").searchParams;
		expect(query.get("metadata[gcc_order_reference]")).toBe("ord_fixture_1");
		expect(query.get("metadata[gcc_request_key]")).toBe("gccp-attempt-2");
	});

	it("refuses a re-fetched invoice that no longer matches the listing", async () => {
		const listedInvoice = createdInvoiceBody("gccp-attempt-2");
		const { provider, ctx } = setup([
			{ method: "GET", path: /^\/v1\/invoices\?page=1&/, body: list([listed(listedInvoice)]) },
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: createdInvoiceBody("gccp-other") },
		]);
		await expect(
			provider.findCheckoutsByReference?.("ord_fixture_1", ctx, {
				idempotencyKey: "gccp-attempt-2",
			}),
		).rejects.toThrow(/no longer carries/);
	});

	it("returns an empty list when nothing matches", async () => {
		const { provider, ctx } = setup([{ method: "GET", path: /^\/v1\/invoices\?/, body: list([]) }]);
		expect(await provider.findCheckoutsByReference?.("ord_none", ctx)).toEqual([]);
	});

	it("follows pages up to a bound and refuses to guess beyond it", async () => {
		const pages = Array.from({ length: 5 }, (_, index) => ({
			method: "GET",
			path: new RegExp(`^/v1/invoices\\?page=${index + 1}&`),
			body: list([], index + 2, index + 1),
		}));
		const { provider, ctx } = setup(pages);
		await expect(provider.findCheckoutsByReference?.("ord_many", ctx)).rejects.toThrow(
			/more than 5 pages/,
		);
	});

	describe("reads numbered pages one after another", () => {
		const row = invoiceFixture("invoice-created");
		const reference = row.metadata?.gcc_order_reference ?? "missing";
		function paged(...pages: Array<{ invoices: MoyasarInvoice[]; meta: Record<string, unknown> }>) {
			const { provider } = moyasarAdapter();
			const list = vi.spyOn(provider.client, "listInvoices");
			for (const page of pages) list.mockResolvedValueOnce(page as never);
			vi.spyOn(provider.client, "getInvoice").mockResolvedValue(row);
			return provider;
		}

		it("refuses a Moyasar invoice list that skips page two (next_page=null)", async () => {
			const provider = paged(
				{ invoices: [row], meta: { current_page: 1, next_page: null, total_pages: 3 } },
				{ invoices: [], meta: { current_page: 3, next_page: null, total_pages: 3 } },
			);
			await expect(provider.findCheckoutsByReference(reference, silentContext())).rejects.toThrow(
				/names no next page, but reports 3 pages/,
			);
		});

		it("does not conclude a Moyasar search on a backward next_page", async () => {
			const provider = paged(
				{ invoices: [row], meta: { current_page: 1, next_page: 2 } },
				{ invoices: [row], meta: { current_page: 2, next_page: 1 } },
			);
			await expect(provider.findCheckoutsByReference(reference, silentContext())).rejects.toThrow(
				/incomplete: page 2 names page 1/,
			);
		});

		it("detects a Moyasar page that never delivered the requested page number", async () => {
			const provider = paged(
				{ invoices: [row], meta: { current_page: 1, next_page: 2, total_pages: 3 } },
				{ invoices: [], meta: { current_page: 3, next_page: null, total_pages: 3 } },
			);
			await expect(provider.findCheckoutsByReference(reference, silentContext())).rejects.toThrow(
				/asked for page 2, got page 3/,
			);
		});

		it("still reads a Moyasar search to its last page", async () => {
			const provider = paged(
				{ invoices: [], meta: { current_page: 1, next_page: 2 } },
				{ invoices: [row], meta: { current_page: 2, next_page: null } },
			);
			const states = await provider.findCheckoutsByReference(reference, silentContext());
			expect(states.map((state) => state.providerOrderId)).toEqual([row.id]);
		});
	});
});

describe("webhooks through the provider", () => {
	it("verifies a delivery and maps it", async () => {
		const { provider, ctx } = setup();
		const result = await provider.verifyWebhook(
			webhookRequest(webhookFixture("payment-refunded")),
			ctx,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.deliveryId).toEqual(expect.any(String));
		expect(Object.keys(result).sort()).toEqual(["deliveryId", "eventType", "ok", "payload"]);
		expect(result.eventType).toBe("payment_refunded");
		expect(provider.toCanonicalEvents(result.payload).map((event) => event.kind)).toEqual([
			"captured",
			"refunded",
		]);
	});

	it("rejects a test delivery on a live key", async () => {
		const { provider, ctx } = setup([], { secretKey: LIVE_SECRET_KEY });
		const result = await provider.verifyWebhook(
			webhookRequest(webhookFixture("payment-paid")),
			ctx,
		);
		expect(result.ok).toBe(false);
	});

	it("completes the handshake end to end without persisting the code", async () => {
		const webhookId = "fce22ac1-fb01-4d7f-b7f8-77a80cfb2d67";
		const { provider, http, ctx } = setup([
			{
				method: "POST",
				path: `/v1/webhooks/${webhookId}/verify`,
				body: apiBody("webhook-verify-ok"),
			},
		]);
		const verified = await provider.verifyWebhook(
			webhookRequest(webhookFixture("webhook-verification")),
			ctx,
		);
		expect(verified.ok).toBe(true);
		if (!verified.ok) return;
		expect(JSON.stringify(verified.payload)).not.toContain("482913");
		expect(verified.handshake).toEqual({ webhookId, code: "482913" });
		const handshake = await provider.handleWebhookHandshake?.(
			verified.payload,
			ctx,
			verified.handshake,
		);
		expect(handshake).toEqual({ handled: true, detail: `verified webhook ${webhookId}` });
		expect(http.calls[0]?.body).toEqual({ code: "482913" });
		// The code lives only in the request: replaying the stored payload cannot re-run the handshake.
		await expect(provider.handleWebhookHandshake?.(verified.payload, ctx)).rejects.toMatchObject({
			code: "WEBHOOK_HANDSHAKE_FAILED",
		});
	});

	it("does not post the code when autoVerifyWebhooks is off", async () => {
		const { provider, http, ctx } = setup([], { autoVerifyWebhooks: false });
		const verified = await provider.verifyWebhook(
			webhookRequest(webhookFixture("webhook-verification")),
			ctx,
		);
		if (!verified.ok) throw new Error("expected verification");
		expect((await provider.handleWebhookHandshake?.(verified.payload, ctx))?.handled).toBe(true);
		expect(http.calls).toHaveLength(0);
	});

	it("leaves ordinary events to the engine", async () => {
		const { provider, ctx } = setup();
		const verified = await provider.verifyWebhook(
			webhookRequest(webhookFixture("payment-paid")),
			ctx,
		);
		if (!verified.ok) throw new Error("expected verification");
		expect(await provider.handleWebhookHandshake?.(verified.payload, ctx)).toEqual({
			handled: false,
		});
	});

	it("ensureWebhook passes verificationTimeoutMs through", async () => {
		const url = "https://merchant.example/api/auth/gcc-payments/webhooks/moyasar";
		const old = {
			...apiBody<object>("webhook-created"),
			id: "wh_old",
			url,
			verified: true,
			events: [],
		};
		const { provider } = setup([
			{
				method: "GET",
				path: "/v1/webhooks?page=1",
				body: { webhooks: [old], meta: { current_page: 1, next_page: null } },
			},
			{
				method: "POST",
				path: "/v1/webhooks",
				body: { ...apiBody<object>("webhook-created"), url },
			},
		]);
		const result = await provider.ensureWebhook({ url, verificationTimeoutMs: 0 });
		expect(result).toMatchObject({ action: "recreated", retained: ["wh_old"] });
	});

	it("ensureWebhook registers with the provider's own webhook secret", async () => {
		const url = "https://merchant.example/api/auth/gcc-payments/webhooks/moyasar";
		const { provider, http } = setup([
			{
				method: "GET",
				path: "/v1/webhooks?page=1",
				body: { webhooks: [], meta: { current_page: 1, next_page: null } },
			},
			{
				method: "POST",
				path: "/v1/webhooks",
				body: { ...apiBody<object>("webhook-created"), url },
			},
		]);
		const result = await provider.ensureWebhook({ url });
		expect(result.action).toBe("created");
		expect(http.calls[1]?.body).toMatchObject({ url, shared_secret: FIXTURE_WEBHOOK_SECRET });
	});
});

describe("the order a mutation read travels with its outcome", () => {
	const refunded = invoiceFixture("invoice-refunded-partial");
	const payment = refunded.payments?.[0] as MoyasarPayment;
	const secondId = "253528a1-6c7a-4efa-b948-299ef062b1b2";
	const twoPaid = { ...refunded, payments: [payment, { ...payment, id: secondId }] };

	/** A void whose POST timed out, then a payment read and a final invoice read (or its failure). */
	function voidRecovery(last: MoyasarInvoice | Error) {
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/void`, error: timeoutError() },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, body: payment },
			{
				method: "GET",
				path: `/v1/invoices/${INVOICE_ID}`,
				...(last instanceof Error ? { error: last } : { body: last }),
			},
		]);
		return caught(provider.voidPayment(INVOICE_ID, { idempotencyKey: "vk_1" }, ctx));
	}

	function cancelRecovery(invoice: MoyasarInvoice) {
		const { provider, ctx } = setup([
			{ method: "PUT", path: `/v1/invoices/${invoice.id}/cancel`, error: timeoutError() },
			{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
		]);
		return provider.cancelCheckout(invoice.id, ctx);
	}

	it("does not lose the reversal that resolved the lost Moyasar refund POST", async () => {
		const voided = { ...PAYMENT, status: "voided", voided_at: PAYMENT.updated_at };
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, error: timeoutError() },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, body: voided },
			{
				method: "GET",
				path: `/v1/invoices/${INVOICE_ID}`,
				body: { ...PAID, status: "voided", payments: [voided] },
			},
		]);
		const result = await provider.refund(
			INVOICE_ID,
			{ totalAmount: sar("3.00"), idempotencyKey: "rk_test" },
			ctx,
		);
		expect(result.state).toBe("failed");
		expect(result.order?.operations).toContainEqual(
			expect.objectContaining({ kind: "voided", amountMinor: PAYMENT.amount }),
		);
	});

	it.each([
		["invoice-canceled", 0],
		["invoice-refunded-partial", 300],
	])("carries %s from cancellation recovery", async (name, refundedAmountMinor) => {
		const invoice = invoiceFixture(name);
		const seen = await cancelRecovery(invoice).then(
			(result) => result.order,
			(error: unknown) => observedOrderOf(error),
		);
		expect(seen).toMatchObject({ providerOrderId: invoice.id, refundedAmountMinor });
	});

	it("preserves the competing refund amount read while recovering a timed-out Moyasar refund", async () => {
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, error: timeoutError() },
			{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, body: payment },
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: refunded },
		]);
		const seen = await provider
			.refund(INVOICE_ID, { totalAmount: sar("2.00"), idempotencyKey: "rk_test" }, ctx)
			.then(
				(result) => result.order,
				(error: unknown) => observedOrderOf(error),
			);
		expect(seen?.refundedAmountMinor).toBe(300);
	});

	it.each([
		["void recovery", () => voidRecovery(twoPaid)],
		["cancel recovery", () => caught(cancelRecovery(twoPaid))],
	])("propagates a marked invoice from %s", async (_path, recover) => {
		expect(await recover()).toMatchObject({
			discrepancy: true,
			refundIds: expect.arrayContaining([`${secondId}:refund`]),
		});
	});

	it("keeps the preflight order on a mutation response that fails the identity check", async () => {
		const { provider, ctx } = setup([
			getPaid,
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				body: { ...payment, id: secondId },
			},
		]);
		const error = await caught(
			provider.refund(INVOICE_ID, { idempotencyKey: "r16", totalAmount: sar("3.00") }, ctx),
		);
		expect(observedOrderOf(error)).toMatchObject({
			providerOrderId: INVOICE_ID,
			capturedAmountMinor: 1000,
		});
	});

	it("keeps a foreign payment out of a refund recovery result with a changed source", async () => {
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, error: timeoutError() },
			{
				method: "GET",
				path: `/v1/payments/${PAYMENT_ID}`,
				body: { ...payment, id: secondId, source: { type: "sadad" } },
			},
		]);
		const result = await provider
			.refund(INVOICE_ID, { idempotencyKey: "r16", totalAmount: sar("3.00") }, ctx)
			.catch((error: unknown) => ({ raw: undefined, order: observedOrderOf(error) }));
		expect(JSON.stringify([result.raw, result.order])).not.toContain(secondId);
	});

	it("carries an identified refund of another amount on a successful Moyasar POST mismatch", async () => {
		const { provider, ctx } = setup([
			getPaid,
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, body: payment },
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: refunded },
		]);
		const error = await caught(
			provider.refund(INVOICE_ID, { idempotencyKey: "audit", totalAmount: sar("2.00") }, ctx),
		);
		expect(observedOrderOf(error)?.operations).toContainEqual(
			expect.objectContaining({ id: `${PAYMENT_ID}:refund`, amountMinor: 300, state: "succeeded" }),
		);
	});

	it("carries the refund a Moyasar void recovery read found on the thrown error", async () => {
		const error = await voidRecovery(refunded);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect((error as PaymentProviderError).rejected).toBe(false);
		expect(observedOrderOf(error)).toMatchObject({
			providerOrderId: INVOICE_ID,
			refundedAmountMinor: 300,
		});
		expect(observedOrderOf(error)?.incomplete).toBeUndefined();
	});

	it("falls back to the patched pre-dispatch invoice, marked scope, when the refreshed read fails", async () => {
		const order = observedOrderOf(await voidRecovery(timeoutError()));
		expect(order?.refundedAmountMinor).toBe(300);
		expect(order?.incompleteKind).toBe("scope");
	});
});

it("refuses a malformed invoice ID locally on all five Moyasar paths", async () => {
	const { provider, http, ctx } = setup();
	const id = "invalid";
	const calls = [
		() => provider.fetchOrder(id, ctx),
		() => provider.refund(id, { totalAmount: sar("1.00"), idempotencyKey: "audit" }, ctx),
		() => provider.voidPayment(id, { idempotencyKey: "audit" }, ctx),
		() => provider.cancelCheckout(id, ctx),
		() => provider.fetchRefund(id, "missing", ctx),
	];
	for (const call of calls)
		await expect(call()).rejects.toMatchObject({ code: "INVALID_RESOURCE_ID" });
	expect(http.calls).toHaveLength(0);
});
