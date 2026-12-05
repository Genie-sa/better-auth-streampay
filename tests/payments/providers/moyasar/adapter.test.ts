import { describe, expect, it } from "vitest";
import { PaymentPluginError, PaymentProviderError } from "../../../../src/payments/core/errors";
import { ledgerKey, ledgerKeyForEvent } from "../../../../src/payments/core/ledger";
import type { PaymentWebhookEvent } from "../../../../src/payments/core/types";
import {
	fromMoyasarInvoice,
	MOYASAR_LOCALE_KEY,
	MOYASAR_MERCHANT_METADATA_MAX_KEYS,
	MOYASAR_ORDER_REFERENCE_KEY,
	MOYASAR_REQUEST_KEY,
	type MoyasarPayment,
	moyasarPaymentMethod,
	moyasarPaymentMoney,
	moyasarRefundId,
	moyasarToCanonicalEvents,
	moyasarVoidId,
	sanitizeMoyasarWebhookPayload,
	toMoyasarInvoiceRequest,
} from "../../../../src/payments/providers/moyasar";
import {
	invoiceAttempts,
	moyasarCheckoutUrl,
	moyasarUnsettledInvoiceStatus,
	selectSettledPayment,
} from "../../../../src/payments/providers/moyasar/adapter";
import {
	checkoutInput,
	createdInvoiceBody,
	invoiceFixture,
	invoiceWith,
	paymentFixture,
	webhookPayload,
} from "./helpers";

const provider = { id: "moyasar" } as const;
const SUPPORTED = {
	supportedCurrencies: ["SAR"] as const,
	supportedMethods: ["card", "mada", "applepay", "stcpay", "samsungpay", "sadad"] as const,
};

describe("fromMoyasarInvoice: recorded invoices", () => {
	it("maps a fresh invoice to `new` with no money", () => {
		const state = fromMoyasarInvoice(invoiceFixture("invoice-created"));
		expect(state).toMatchObject({
			providerOrderId: "928b03f5-5574-48b1-8768-9c6f27f1b825",
			orderReferenceId: "ord_fixture_1",
			status: "new",
			totalAmount: { amount: "10.00", currency: "SAR" },
			capturedAmountMinor: 0,
			refundedAmountMinor: 0,
			operations: [],
		});
		expect(state.providerPaymentId).toBeUndefined();
		expect(state.attempts).toBeUndefined();
		expect(state.closed).toBeUndefined();
	});

	it("reports the attempt's request key and, while payable, the hosted URL", () => {
		const invoice = createdInvoiceBody("gccp-attempt-2");
		const before = () => new Date("2027-01-30T11:59:59.000Z");
		const state = fromMoyasarInvoice(invoice, { now: before });
		expect(state.requestKey).toBe("gccp-attempt-2");
		expect(state.checkoutUrl).toBe(invoice.url);
		// A payment in 3DS (`on_hold`) can still fail back to payable: keep the link.
		expect(fromMoyasarInvoice({ ...invoice, status: "on_hold" }, { now: before }).checkoutUrl).toBe(
			invoice.url,
		);
	});

	it.each([
		[
			"past expired_at, even if the status lags",
			{ status: "initiated" },
			"2027-01-30T12:00:00.000Z",
		],
		["expired", { status: "expired" }, "2026-12-02T20:00:00.000Z"],
		["canceled", { status: "canceled" }, "2026-12-02T20:00:00.000Z"],
		["failed", { status: "failed" }, "2026-12-02T20:00:00.000Z"],
		["not an absolute URL", { url: "/invoices/1" }, "2026-12-02T20:00:00.000Z"],
	])("omits checkoutUrl when the invoice is %s", (_name, patch, now) => {
		const invoice = { ...createdInvoiceBody(), ...patch };
		expect(fromMoyasarInvoice(invoice, { now: () => new Date(now) }).checkoutUrl).toBeUndefined();
	});

	it("re-applies the locale recorded at create to the payable URL", () => {
		const invoice = createdInvoiceBody();
		const before = () => new Date("2027-01-30T11:59:59.000Z");
		const withLocale = (locale: string) => ({
			...invoice,
			metadata: { ...invoice.metadata, [MOYASAR_LOCALE_KEY]: locale },
		});
		expect(fromMoyasarInvoice(withLocale("ar"), { now: before }).checkoutUrl).toBe(
			"https://checkout.moyasar.com/invoices/928b03f5-5574-48b1-8768-9c6f27f1b825?lang=ar",
		);
		// A value the adapter never writes is ignored, leaving Moyasar's own URL.
		expect(fromMoyasarInvoice(withLocale("fr"), { now: before }).checkoutUrl).toBe(invoice.url);
	});

	it("omits checkoutUrl once a payment settled, and requestKey when the invoice has none", () => {
		const paid = fromMoyasarInvoice(invoiceFixture("invoice-paid"));
		expect(paid.checkoutUrl).toBeUndefined();
		expect(paid.requestKey).toBeUndefined();
	});

	it("scrubs card material and return URLs from raw without touching the input", () => {
		const invoice = invoiceFixture("invoice-paid");
		const source = invoice.payments?.[0]?.source;
		if (!source) throw new Error("fixture changed");
		source.token = "token_SENSITIVE";
		source.transaction_url = "https://api.moyasar.com/3ds/session";
		const raw = JSON.stringify(fromMoyasarInvoice(invoice).raw);
		for (const secret of [
			"token_SENSITIVE",
			"/3ds/session",
			"example.com/return",
			"example.com/cancel",
			"example.com/notify",
			"example.com/payment-return",
		]) {
			expect(raw).not.toContain(secret);
		}
		// Round 14 (adapter important 2): `raw` is a minimal copy, IDs, statuses and amounts, with the
		// source's type only: no card details or cardholder name.
		expect(raw).toContain('"type":"creditcard"');
		expect(raw).not.toContain('"company"');
		expect(raw).not.toContain('"name"');
		// The hosted page is a bearer link too; the order state reports it fresh as `checkoutUrl`.
		expect(raw).not.toContain(invoice.url);
		expect(source.token).toBe("token_SENSITIVE");
		expect(invoice.success_url).toBe("https://example.com/return?ref=ord_fixture_1");
	});

	it("maps a paid invoice to a full capture on the paid payment", () => {
		const state = fromMoyasarInvoice(invoiceFixture("invoice-paid"));
		expect(state).toMatchObject({
			status: "fully_captured",
			capturedAmountMinor: 1000,
			refundedAmountMinor: 0,
			providerPaymentId: "efcabf61-bb58-4368-ad05-1b850975f2ac",
			paymentMethod: { method: "card", brand: "visa", last4: "1111" },
			refundable: true,
			partialRefundable: true,
			closed: false,
			voidedAmountMinor: 0,
			operations: [
				{
					id: "efcabf61-bb58-4368-ad05-1b850975f2ac",
					kind: "captured",
					amountMinor: 1000,
					currency: "SAR",
				},
			],
		});
	});

	it("reads a purchase's captured amount from `amount` because Moyasar reports captured: 0", () => {
		const invoice = invoiceFixture("invoice-paid");
		expect(invoice.payments?.[0]?.captured).toBe(0);
		expect(fromMoyasarInvoice(invoice).capturedAmountMinor).toBe(1000);
	});

	it("maps a partial refund, which Moyasar also reports as invoice status `refunded`", () => {
		const invoice = invoiceFixture("invoice-refunded-partial");
		expect(invoice.status).toBe("refunded");
		const state = fromMoyasarInvoice(invoice);
		expect(state).toMatchObject({
			status: "partially_refunded",
			capturedAmountMinor: 1000,
			refundedAmountMinor: 300,
			closed: true,
		});
		expect(state.operations).toEqual([
			{
				id: "efcabf61-bb58-4368-ad05-1b850975f2ac",
				kind: "captured",
				amountMinor: 1000,
				currency: "SAR",
			},
			{
				id: "efcabf61-bb58-4368-ad05-1b850975f2ac:refund",
				kind: "refunded",
				amountMinor: 300,
				currency: "SAR",
				state: "succeeded",
				// The payment's `refunded_at`: Moyasar refunds are synchronous (round 13, finding C).
				createdAt: "2026-12-02T19:35:24.834Z",
			},
		]);
	});

	it("maps a full refund", () => {
		const state = fromMoyasarInvoice(invoiceFixture("invoice-refunded-full"));
		expect(state).toMatchObject({
			status: "fully_refunded",
			capturedAmountMinor: 2000,
			refundedAmountMinor: 2000,
			closed: true,
		});
	});

	// Review round 13, important 1: the recorded invoice is `voided`, so the purchase paid it before
	// the void. The contract's captured total includes a capture later reversed, so the snapshot
	// lists the capture beside the void (it listed the void alone before).
	it("maps a voided purchase to its capture and the void that reverses it", () => {
		const state = fromMoyasarInvoice(invoiceFixture("invoice-voided"));
		expect(state).toMatchObject({
			status: "voided",
			capturedAmountMinor: 1500,
			refundedAmountMinor: 0,
			voidedAmountMinor: 1500,
			closed: true,
			providerPaymentId: "2f5140a0-3494-4694-b05a-4f4567476da6",
		});
		expect(state.incomplete).toBeUndefined();
		expect(state.operations).toEqual([
			{
				id: "2f5140a0-3494-4694-b05a-4f4567476da6",
				kind: "captured",
				amountMinor: 1500,
				currency: "SAR",
			},
			{
				id: "2f5140a0-3494-4694-b05a-4f4567476da6:void",
				kind: "voided",
				amountMinor: 1500,
				currency: "SAR",
				createdAt: "2026-12-02T19:35:49.878Z",
			},
		]);
	});

	// Review round 13, important 1: a manual authorization leaves its invoice `initiated` through
	// authorization and capture (recorded: invoice-authorized, invoice-captured), so its voided
	// payment sits on an `initiated` invoice. (This test used to put it on a `voided` invoice, which
	// now reads as a voided purchase.)
	it("maps authorized → voided without a capture, so onCaptured never fires for a released hold", () => {
		const authorizedInvoice = invoiceFixture("invoice-authorized");
		const voidedAuthorization = paymentFixture("payment-voided-authorized");
		// Recorded: a voided authorization looks exactly like a voided purchase (captured: 0).
		expect(voidedAuthorization).toMatchObject({ status: "voided", captured: 0 });
		const invoice = invoiceWith(
			{ ...authorizedInvoice, amount: voidedAuthorization.amount },
			"initiated",
			[voidedAuthorization],
		);
		const state = fromMoyasarInvoice(invoice);
		expect(state).toMatchObject({
			status: "voided",
			capturedAmountMinor: 0,
			voidedAmountMinor: 1300,
		});
		expect(state.incomplete).toBeUndefined();
		expect(state.operations?.map((operation) => operation.kind)).toEqual(["voided"]);
	});

	it("lists a voided manual capture's capture: a positive `captured` proves it", () => {
		const captured = invoiceFixture("invoice-captured");
		const payment = captured.payments?.[0];
		if (!payment) throw new Error("missing payment fixture");
		const state = fromMoyasarInvoice({
			...captured,
			payments: [{ ...payment, status: "voided", voided_at: "2026-12-02T19:43:00.000Z" }],
		});
		expect(state).toMatchObject({
			status: "voided",
			capturedAmountMinor: 600,
			voidedAmountMinor: 600,
		});
		expect(state.operations?.map((operation) => [operation.kind, operation.amountMinor])).toEqual([
			["captured", 600],
			["voided", 600],
		]);
	});

	it("keeps a still-payable invoice `new` after a failed attempt and reports the failure", () => {
		const state = fromMoyasarInvoice(invoiceFixture("invoice-after-failed-attempt"));
		expect(state).toMatchObject({
			status: "new",
			capturedAmountMinor: 0,
			failureReason: "3DS: Card authentication declined.",
			attempts: [
				{
					id: "fff41e9d-30a3-407f-b617-5e7fcc04f95b",
					status: "failed",
					failureReason: "3DS: Card authentication declined.",
				},
			],
		});
		expect(state.providerPaymentId).toBeUndefined();
	});

	it("lists attempts oldest first and picks the paid one after a failed attempt", () => {
		const state = fromMoyasarInvoice(invoiceFixture("invoice-paid-after-retry"));
		expect(state.status).toBe("fully_captured");
		expect(state.providerPaymentId).toBe("63ace254-1402-417f-a28a-bc582c619220");
		expect(state.attempts?.map((attempt) => [attempt.id, attempt.status])).toEqual([
			["fff41e9d-30a3-407f-b617-5e7fcc04f95b", "failed"],
			["63ace254-1402-417f-a28a-bc582c619220", "paid"],
		]);
		expect(state.failureReason).toBeUndefined();
	});

	it("maps an on_hold invoice (payment still in 3DS) to `new`", () => {
		const state = fromMoyasarInvoice(invoiceFixture("invoice-on-hold"));
		expect(state.status).toBe("new");
		expect(state.orderReferenceId).toBeUndefined();
		expect(state.attempts).toEqual([
			{ id: "c2e25af0-a6d0-4ea3-9860-72b37c35383c", status: "initiated" },
		]);
	});

	it("maps cancelled and expired invoices from the invoice's own status", () => {
		expect(fromMoyasarInvoice(invoiceFixture("invoice-canceled")).status).toBe("canceled");
		expect(fromMoyasarInvoice(invoiceFixture("invoice-expired")).status).toBe("expired");
	});

	it("derives manual-capture states from the payment, since the invoice stays `initiated`", () => {
		const authorized = fromMoyasarInvoice(invoiceFixture("invoice-authorized"));
		expect(authorized).toMatchObject({
			status: "authorised",
			capturedAmountMinor: 0,
			operations: [],
		});
		const captured = fromMoyasarInvoice(invoiceFixture("invoice-captured"));
		expect(captured).toMatchObject({
			status: "partially_captured",
			capturedAmountMinor: 600,
			operations: [
				{
					id: "bb88b50b-25f8-4a2a-93a1-a418518e2098",
					kind: "captured",
					amountMinor: 600,
					currency: "SAR",
				},
			],
		});
	});

	it("maps an invoice with a failed attempt and a partially refunded payment", () => {
		const state = fromMoyasarInvoice(invoiceFixture("invoice-failed-then-refunded"));
		expect(state).toMatchObject({
			status: "partially_refunded",
			capturedAmountMinor: 3000,
			refundedAmountMinor: 1000,
			providerPaymentId: "0825226f-bc52-49b1-9306-d418fc0d4ca0",
		});
		expect(state.attempts?.map((attempt) => attempt.status)).toEqual(["failed", "refunded"]);
	});
});

describe("fromMoyasarInvoice: guards", () => {
	const paid = invoiceFixture("invoice-paid");
	const payment = paid.payments?.[0] as MoyasarPayment;

	it("refuses an invoice with two settled payments instead of hiding money", () => {
		const invoice = invoiceWith(paid, "paid", [payment, { ...payment, id: "second" }]);
		expect(() => fromMoyasarInvoice(invoice)).toThrow(/2 settled payments/);
	});

	it("refuses a paid invoice without a settled payment", () => {
		expect(() => fromMoyasarInvoice(invoiceWith(paid, "paid", []))).toThrow(/no settled payment/);
		expect(() => fromMoyasarInvoice(invoiceWith(paid, "refunded", []))).toThrow(
			PaymentProviderError,
		);
		expect(() => fromMoyasarInvoice(invoiceWith(paid, "voided", []))).toThrow(PaymentProviderError);
	});

	it("maps a failed invoice to declined", () => {
		expect(fromMoyasarInvoice(invoiceWith(paid, "failed", [])).status).toBe("declined");
	});

	it("refuses unknown invoice and payment statuses", () => {
		expect(() => fromMoyasarInvoice(invoiceWith(paid, "archived", []))).toThrow(
			/unknown invoice status/,
		);
		expect(() =>
			fromMoyasarInvoice(invoiceWith(paid, "initiated", [{ ...payment, status: "settling" }])),
		).toThrow(/unknown payment status/);
	});

	it("refuses currencies outside the payment currency list", () => {
		expect(() => fromMoyasarInvoice({ ...paid, currency: "JPY" })).toThrow(/currency JPY/);
	});

	it("refuses a payment whose currency differs from its invoice", () => {
		const invoice = invoiceWith(paid, "paid", [{ ...payment, currency: "USD" }]);
		expect(() => fromMoyasarInvoice(invoice)).toThrow(/currency differs/);
	});

	it("refuses a payment that belongs to another invoice", () => {
		const invoice = { ...paid, payments: [{ ...payment, invoice_id: "other-invoice" }] };
		expect(() => fromMoyasarInvoice(invoice)).toThrow(/another invoice/);
	});

	it("reports a coupon-reduced payment faithfully against the invoice amount", () => {
		const invoice = invoiceWith(paid, "paid", [{ ...payment, amount: 900 }]);
		const state = fromMoyasarInvoice(invoice);
		expect(state.totalAmount).toEqual({ amount: "10.00", currency: "SAR" });
		expect(state.capturedAmountMinor).toBe(900);
		expect(state.status).toBe("partially_captured");
	});

	it("marks SADAD payments as not refundable", () => {
		const invoice = invoiceWith(paid, "paid", [
			{ ...payment, source: { type: "sadadbill", message: null } },
		]);
		const state = fromMoyasarInvoice(invoice);
		expect(state).toMatchObject({ refundable: false, partialRefundable: false });
		expect(state.paymentMethod).toEqual({ method: "sadad" });
	});
});

describe("moyasarPaymentMoney", () => {
	const paid = paymentFixture("payment-paid");

	it.each([
		["payment-paid", 1000, 0, 0],
		["payment-refunded-partial", 1000, 300, 0],
		["payment-refunded-full", 2000, 2000, 0],
		["payment-voided", 0, 0, 1500],
		["payment-voided-authorized", 0, 0, 1300],
		["payment-captured-partial", 600, 0, 0],
		["payment-captured-refunded", 600, 200, 0],
		["payment-initiated", 0, 0, 0],
	])("%s → captured %i, refunded %i, voided %i", (name, captured, refunded, voided) => {
		const money = moyasarPaymentMoney(paymentFixture(name));
		expect([money.capturedMinor, money.refundedMinor, money.voidedMinor]).toEqual([
			captured,
			refunded,
			voided,
		]);
	});

	it("treats every non-settled status as moving no money", () => {
		for (const status of ["initiated", "failed", "authorized", "verified", "expired"]) {
			expect(moyasarPaymentMoney({ ...paid, status }).operations).toEqual([]);
		}
	});

	it.each([
		["refunded without an amount", { status: "refunded", refunded: 0 }],
		["refund on a paid payment", { status: "paid", refunded: 100 }],
		["captured without an amount", { status: "captured", captured: 0 }],
		["captured above amount", { status: "captured", captured: 2000 }],
		["refund above capture", { status: "refunded", captured: 500, refunded: 600 }],
		["unknown status", { status: "pending" }],
		["unknown currency", { currency: "XYZ" }],
	])("refuses an inconsistent snapshot: %s", (_name, patch) => {
		expect(() => moyasarPaymentMoney({ ...paid, ...patch })).toThrow(PaymentProviderError);
	});

	it("names refunds and voids deterministically", () => {
		expect(moyasarRefundId("pay_1")).toBe("pay_1:refund");
		expect(moyasarVoidId("pay_1")).toBe("pay_1:void");
	});
});

describe("discrepancy marking", () => {
	const paid = paymentFixture("payment-paid");
	const invoice = invoiceFixture("invoice-paid");
	const settled = invoice.payments?.[0] as MoyasarPayment;

	/** The error `run` throws, which must be a `PaymentProviderError`. */
	function providerErrorOf(run: () => unknown): PaymentProviderError {
		try {
			run();
		} catch (error) {
			expect(error).toBeInstanceOf(PaymentProviderError);
			return error as PaymentProviderError;
		}
		throw new Error("expected a provider error");
	}

	it.each([
		["refunded above the amount", { refunded: paid.amount + 100 }, /inconsistent/],
		[
			"captured above the amount",
			{ status: "captured", captured: paid.amount + 1 },
			/inconsistent/,
		],
		["captured without an amount", { status: "captured", captured: 0 }, /no captured amount/],
		["refunded without an amount", { status: "refunded", refunded: 0 }, /no refunded amount/],
		["a refund on a paid payment", { status: "paid", refunded: 100 }, /contradicts/],
		[
			"a refund above the capture",
			{ status: "refunded", captured: 500, refunded: 600 },
			/more than it captured/,
		],
	])("marks money that does not add up as a discrepancy: %s", (_name, patch, message) => {
		const error = providerErrorOf(() => moyasarPaymentMoney({ ...paid, ...patch }));
		expect(error.message).toMatch(message);
		expect([error.discrepancy, error.rejected]).toEqual([true, false]);
	});

	it("marks an invoice whose money contradicts its payments", () => {
		const twice = invoiceWith(invoice, "paid", [settled, { ...settled, id: "second" }]);
		expect(providerErrorOf(() => fromMoyasarInvoice(twice)).discrepancy).toBe(true);
		for (const status of ["paid", "refunded", "voided"]) {
			const empty = invoiceWith(invoice, status, []);
			expect(providerErrorOf(() => fromMoyasarInvoice(empty)).discrepancy).toBe(true);
		}
		// A settled payment whose own money is inconsistent marks the invoice read too.
		const excessive = invoiceWith(invoice, "paid", [{ ...settled, refunded: settled.amount + 1 }]);
		expect(providerErrorOf(() => fromMoyasarInvoice(excessive)).discrepancy).toBe(true);
	});

	it.each([
		["an unknown payment status", () => moyasarPaymentMoney({ ...paid, status: "pending" })],
		["an unsupported currency", () => moyasarPaymentMoney({ ...paid, currency: "XYZ" })],
		[
			"an unknown invoice status",
			() => moyasarUnsettledInvoiceStatus({ ...invoice, status: "pending" }),
		],
		[
			"a payment in another currency than its invoice",
			() => fromMoyasarInvoice(invoiceWith(invoice, "paid", [{ ...settled, currency: "KWD" }])),
		],
		[
			"a payment of another invoice",
			() =>
				fromMoyasarInvoice({
					...invoice,
					payments: [{ ...settled, invoice_id: "other" }],
				}),
		],
		["a malformed webhook payload", () => moyasarToCanonicalEvents({ type: "payment_paid" })],
		["a hosted page that is not a URL", () => moyasarCheckoutUrl("not a url", "en")],
	])("leaves shape and identity errors unmarked: %s", (_name, run) => {
		expect(providerErrorOf(run).discrepancy).toBe(false);
	});
});

describe("selectSettledPayment and invoiceAttempts", () => {
	it("ignores failed and initiated attempts", () => {
		expect(selectSettledPayment(invoiceFixture("invoice-after-failed-attempt"))).toBeUndefined();
		expect(selectSettledPayment(invoiceFixture("invoice-on-hold"))).toBeUndefined();
		expect(selectSettledPayment(invoiceFixture("invoice-paid-after-retry"))?.status).toBe("paid");
	});

	it("orders by created_at and breaks ties by the API's newest-first order", () => {
		const base = paymentFixture("payment-paid");
		const invoice = invoiceWith(invoiceFixture("invoice-created"), "initiated", [
			{ ...base, id: "c", status: "failed", created_at: "2026-12-02T10:00:02Z" },
			{ ...base, id: "b", status: "failed", created_at: "2026-12-02T10:00:01Z" },
			{ ...base, id: "a2", status: "failed", created_at: "2026-12-02T10:00:00Z" },
			{ ...base, id: "a1", status: "failed", created_at: "2026-12-02T10:00:00Z" },
		]);
		expect(invoiceAttempts(invoice).map((payment) => payment.id)).toEqual(["a1", "a2", "b", "c"]);
	});

	it("does not throw on unparseable timestamps", () => {
		const base = paymentFixture("payment-paid");
		const invoice = invoiceWith(invoiceFixture("invoice-created"), "initiated", [
			{ ...base, id: "x", status: "failed", created_at: "not a date" },
		]);
		expect(invoiceAttempts(invoice)).toHaveLength(1);
	});
});

describe("moyasarUnsettledInvoiceStatus", () => {
	it.each([
		["initiated", "new"],
		["on_hold", "new"],
		["failed", "declined"],
		["canceled", "canceled"],
		["expired", "expired"],
	])("%s → %s", (status, expected) => {
		expect(moyasarUnsettledInvoiceStatus({ ...invoiceFixture("invoice-created"), status })).toBe(
			expected,
		);
	});
});

describe("moyasarPaymentMethod", () => {
	it.each([
		[
			{ type: "creditcard", company: "mada", number: "4201-32XX-XXXX-1010" },
			{ method: "mada", brand: "mada", last4: "1010" },
		],
		[
			{ type: "creditcard", company: "master", number: "5421-08XX-XXXX-0000" },
			{ method: "card", brand: "master", last4: "0000" },
		],
		[
			{ type: "applepay", company: "visa", number: "XXXX-XXXX-XXXX-4242" },
			{ method: "applepay", brand: "visa", last4: "4242" },
		],
		[{ type: "samsungpay", company: null, number: null }, { method: "samsungpay" }],
		[{ type: "stcpay" }, { method: "stcpay" }],
		[{ type: "sadadbill" }, { method: "sadad" }],
		[
			{ type: "googlepay", company: "visa" },
			{ method: "googlepay", brand: "visa" },
		],
		[{ type: "futurepay" }, { method: "futurepay" }],
	])("maps %j", (source, expected) => {
		expect(moyasarPaymentMethod(source)).toEqual(expected);
	});

	it("returns undefined without a source", () => {
		expect(moyasarPaymentMethod(null)).toBeUndefined();
		expect(moyasarPaymentMethod(undefined)).toBeUndefined();
	});
});

describe("toMoyasarInvoiceRequest", () => {
	const now = () => new Date("2026-12-02T12:00:00.000Z");

	it("builds an invoice with the return URLs and metadata, and never a callback_url", () => {
		const request = toMoyasarInvoiceRequest(
			checkoutInput({ metadata: { cart: "c_1" }, expiresInMinutes: 30 }),
			{ ...SUPPORTED, now },
		);
		expect(request).toEqual({
			amount: 1000,
			currency: "SAR",
			description: "GCC fixture order",
			success_url: "https://merchant.example/api/auth/gcc-payments/return/moyasar?token=abc",
			back_url: "https://merchant.example/api/auth/gcc-payments/return/moyasar?token=abc&cancel=1",
			expired_at: "2026-12-02T12:30:00.000Z",
			metadata: {
				cart: "c_1",
				[MOYASAR_ORDER_REFERENCE_KEY]: "ord_fixture_1",
				[MOYASAR_REQUEST_KEY]: "ord_fixture_1:4f2a",
			},
		});
		expect(request).not.toHaveProperty("callback_url");
	});

	it("converts 3-decimal currencies to minor units", () => {
		const request = toMoyasarInvoiceRequest(
			checkoutInput({ totalAmount: { amount: "1.250", currency: "KWD" } }),
			{ ...SUPPORTED, supportedCurrencies: ["SAR", "KWD"] },
		);
		expect(request.amount).toBe(1250);
	});

	it("clamps expiresInMinutes to at least a minute", () => {
		const request = toMoyasarInvoiceRequest(checkoutInput({ expiresInMinutes: 0.01 }), {
			...SUPPORTED,
			now,
		});
		expect(request.expired_at).toBe("2026-12-02T12:01:00.000Z");
	});

	function rejection(fn: () => unknown): PaymentPluginError {
		try {
			fn();
		} catch (error) {
			expect(error).toBeInstanceOf(PaymentPluginError);
			expect((error as PaymentPluginError).rejected).toBe(true);
			return error as PaymentPluginError;
		}
		throw new Error("expected a rejection");
	}

	it.each([
		[
			"currency not enabled",
			checkoutInput({ totalAmount: { amount: "10.00", currency: "USD" } }),
			"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
		],
		[
			"below the 100 minor-unit minimum",
			checkoutInput({ totalAmount: { amount: "0.99", currency: "SAR" } }),
			"AMOUNT_BELOW_MINIMUM",
		],
		[
			"too many decimals",
			checkoutInput({ totalAmount: { amount: "10.001", currency: "SAR" } }),
			"INVALID_AMOUNT",
		],
		[
			"malformed amount",
			checkoutInput({ totalAmount: { amount: "ten", currency: "SAR" } }),
			"INVALID_AMOUNT",
		],
		["blank description", checkoutInput({ description: "   " }), "CHECKOUT_REJECTED"],
		[
			"reserved metadata key",
			checkoutInput({ metadata: { gcc_order_reference: "spoof" } }),
			"CHECKOUT_REJECTED",
		],
		[
			"metadata key too long",
			checkoutInput({ metadata: { ["k".repeat(41)]: "v" } }),
			"CHECKOUT_REJECTED",
		],
		[
			"metadata value too long",
			checkoutInput({ metadata: { k: "v".repeat(501) } }),
			"CHECKOUT_REJECTED",
		],
		[
			"too many metadata keys",
			checkoutInput({
				metadata: Object.fromEntries(Array.from({ length: 29 }, (_, i) => [`k${i}`, "v"])),
			}),
			"CHECKOUT_REJECTED",
		],
		["empty reference", checkoutInput({ orderReferenceId: "" }), "CHECKOUT_REJECTED"],
		["non-positive expiry", checkoutInput({ expiresInMinutes: 0 }), "CHECKOUT_REJECTED"],
		[
			"restricted methods",
			checkoutInput({ allowedMethods: ["card"] }),
			"ALLOWED_METHODS_NOT_ENFORCEABLE",
		],
		[
			"item in another currency",
			checkoutInput({
				items: [{ name: "x", quantity: 1, unitPrice: { amount: "1.00", currency: "AED" } }],
			}),
			"INVALID_AMOUNT",
		],
	])("rejects before dispatch: %s", (_name, input, code) => {
		expect(rejection(() => toMoyasarInvoiceRequest(input, SUPPORTED)).code).toBe(code);
	});

	it("accepts exactly the minimum, 100 minor units", () => {
		const request = toMoyasarInvoiceRequest(
			checkoutInput({ totalAmount: { amount: "1.00", currency: "SAR" } }),
			SUPPORTED,
		);
		expect(request.amount).toBe(100);
	});

	it("accepts an allowedMethods list that covers every supported method", () => {
		const request = toMoyasarInvoiceRequest(
			checkoutInput({ allowedMethods: [...SUPPORTED.supportedMethods, "googlepay"] }),
			SUPPORTED,
		);
		expect(request.amount).toBe(1000);
	});

	it.each([
		["empty", ""],
		["longer than a metadata value", "k".repeat(501)],
	])("rejects an %s idempotency key, which recovery depends on", (_name, idempotencyKey) => {
		expect(
			rejection(() => toMoyasarInvoiceRequest(checkoutInput({ idempotencyKey }), SUPPORTED)).code,
		).toBe("CHECKOUT_REJECTED");
	});

	it("names the 27-key merchant budget when it is exceeded", () => {
		const metadata = Object.fromEntries(Array.from({ length: 28 }, (_, i) => [`k${i}`, "v"]));
		expect(
			rejection(() => toMoyasarInvoiceRequest(checkoutInput({ metadata }), SUPPORTED)).message,
		).toMatch(/27 merchant metadata keys \(30 including the plugin's own 3\)/);
		expect(MOYASAR_MERCHANT_METADATA_MAX_KEYS).toBe(27);
	});

	it("allows 27 merchant metadata keys alongside the plugin's three, locale included", () => {
		const metadata = Object.fromEntries(Array.from({ length: 27 }, (_, i) => [`k${i}`, "v"]));
		const request = toMoyasarInvoiceRequest(checkoutInput({ metadata, locale: "ar" }), SUPPORTED);
		expect(Object.keys(request.metadata ?? {})).toHaveLength(30);
	});

	it("records the payer's locale in gcc_locale, and nothing without one", () => {
		const arabic = toMoyasarInvoiceRequest(checkoutInput({ locale: "ar" }), SUPPORTED);
		expect(arabic.metadata?.[MOYASAR_LOCALE_KEY]).toBe("ar");
		const none = toMoyasarInvoiceRequest(checkoutInput(), SUPPORTED);
		expect(none.metadata).not.toHaveProperty(MOYASAR_LOCALE_KEY);
		expect(
			rejection(() =>
				toMoyasarInvoiceRequest(checkoutInput({ metadata: { gcc_locale: "ar" } }), SUPPORTED),
			).message,
		).toMatch(/reserved/);
	});
});

describe("moyasarCheckoutUrl", () => {
	const url = "https://checkout.moyasar.com/invoices/928b03f5?lang=en";

	it("keeps the URL without a locale and sets lang otherwise", () => {
		expect(moyasarCheckoutUrl(url, undefined)).toBe(url);
		expect(moyasarCheckoutUrl(url, "ar")).toBe(
			"https://checkout.moyasar.com/invoices/928b03f5?lang=ar",
		);
	});

	it("refuses a non-absolute URL", () => {
		expect(() => moyasarCheckoutUrl("/invoices/1", "en")).toThrow(PaymentProviderError);
	});
});

describe("sanitizeMoyasarWebhookPayload", () => {
	it.each([
		["invoice-canceled", "canceled"],
		["invoice-expired", "expired"],
	] as const)("leaves %s mappable after dropping the hosted page", (name, kind) => {
		const raw = webhookPayload(name);
		const stored = sanitizeMoyasarWebhookPayload(raw);
		expect(JSON.stringify(stored)).not.toContain("checkout.moyasar.com/invoices");
		expect(moyasarToCanonicalEvents(stored)).toEqual([
			expect.objectContaining({ kind, orderId: (raw.data as { id: string }).id }),
		]);
	});

	it("strips the secret token and the handshake code", () => {
		const payload = webhookPayload("webhook-verification");
		const clean = sanitizeMoyasarWebhookPayload(payload);
		expect(clean).not.toHaveProperty("secret_token");
		expect(clean.data).toEqual({ webhook_id: "fce22ac1-fb01-4d7f-b7f8-77a80cfb2d67" });
		// The input is not mutated.
		expect(payload).toHaveProperty("secret_token");
	});

	it("strips a verification_code whatever the event type says", () => {
		const payload = webhookPayload("webhook-verification");
		const disguised = { ...payload, type: "payment_paid" };
		const clean = sanitizeMoyasarWebhookPayload(disguised);
		expect(JSON.stringify(clean)).not.toContain("482913");
	});

	it("strips the engine's return URLs from invoice payloads and callback URLs from payments", () => {
		const payload = webhookPayload("invoice-canceled");
		const returnUrl = "https://merchant.example/api/auth/gcc-payments/return/moyasar/tok_SECRET";
		Object.assign(payload.data as Record<string, unknown>, {
			success_url: returnUrl,
			back_url: `${returnUrl}/cancel`,
			callback_url: returnUrl,
		});
		const invoice = sanitizeMoyasarWebhookPayload(payload);
		expect(JSON.stringify(invoice)).not.toContain("tok_SECRET");
		const data = invoice.data as Record<string, unknown>;
		for (const field of ["success_url", "back_url", "callback_url"]) {
			expect(data).not.toHaveProperty(field);
		}
		expect(data).not.toHaveProperty("url");
		const payment = sanitizeMoyasarWebhookPayload(webhookPayload("payment-paid"));
		expect(payment.data).not.toHaveProperty("callback_url");
	});

	it("drops url and *_url fields that hold null, as Moyasar sends for unused 3DS and callback URLs", () => {
		const payload = webhookPayload("invoice-canceled");
		const data = payload.data as Record<string, unknown>;
		Object.assign(data, {
			callback_url: null,
			source: { type: "creditcard", transaction_url: null, message: "kept" },
			metadata: { ...(data.metadata as object), receipt_url: null },
		});
		const clean = sanitizeMoyasarWebhookPayload(payload).data as Record<string, unknown>;
		expect(clean).not.toHaveProperty("callback_url");
		expect(clean.source).toEqual({ type: "creditcard", message: "kept" });
		expect(clean.metadata).not.toHaveProperty("receipt_url");
		expect(JSON.stringify(clean)).not.toMatch(/"[A-Za-z_]*url"\s*:/i);
	});

	it("drops every string field named url or *_url, merchant metadata included", () => {
		const payload = webhookPayload("invoice-canceled");
		const data = payload.data as Record<string, unknown>;
		expect(data.logo_url).toEqual(expect.any(String));
		Object.assign(data, {
			// A field Moyasar might add later: dropped by its name, without a code change.
			receipt_pdf_url: "https://api.moyasar.com/receipts/r_1.pdf?sig=SIGNED",
			Hosted_URL: "https://checkout.moyasar.com/x",
			// Not a field-error map: those sit at the top level of an error body. Here `url` is data.
			errors: { url: ["https://checkout.moyasar.com/y"] },
			urls: "kept: not a *_url key",
			metadata: { ...(data.metadata as object), merchant_url: "https://merchant.example/m" },
		});
		const clean = sanitizeMoyasarWebhookPayload(payload).data as Record<string, unknown>;
		for (const field of ["logo_url", "receipt_pdf_url", "Hosted_URL", "url"]) {
			expect(clean).not.toHaveProperty(field);
		}
		expect(JSON.stringify(clean)).not.toContain("SIGNED");
		expect(clean.errors).toEqual({});
		expect(clean.urls).toBe("kept: not a *_url key");
		expect(clean.metadata).not.toHaveProperty("merchant_url");
	});

	it("applies the URL and secret rules inside merchant metadata at any depth, keeping the plugin's keys", () => {
		const payload = webhookPayload("invoice-canceled");
		const data = payload.data as Record<string, unknown>;
		const original = data.metadata as Record<string, string>;
		data.metadata = {
			...original,
			[MOYASAR_REQUEST_KEY]: "rk_1",
			[MOYASAR_LOCALE_KEY]: "ar",
			receipt_url: "https://merchant.example/receipts/r_1?sig=RECEIPT_SECRET",
			token: "META_TOKEN",
			nested: { callback_url: "https://merchant.example/cb/NESTED_SECRET", note: "kept" },
			cart: "c_1",
		};
		const stored = sanitizeMoyasarWebhookPayload(payload);
		const metadata = (stored.data as Record<string, unknown>).metadata as Record<string, unknown>;
		for (const secret of ["RECEIPT_SECRET", "META_TOKEN", "NESTED_SECRET"]) {
			expect(JSON.stringify(stored)).not.toContain(secret);
		}
		expect(metadata).toEqual({
			...original,
			[MOYASAR_REQUEST_KEY]: "rk_1",
			[MOYASAR_LOCALE_KEY]: "ar",
			nested: { note: "kept" },
			cart: "c_1",
		});
		expect(metadata[MOYASAR_ORDER_REFERENCE_KEY]).toEqual(expect.any(String));
		// Moyasar metadata is a flat string map: routing still reads the order reference from a
		// stored copy whose merchant URL was dropped.
		const flat = webhookPayload("invoice-canceled");
		const flatData = flat.data as Record<string, unknown>;
		flatData.metadata = { ...original, receipt_url: "https://merchant.example/r?sig=X" };
		expect(moyasarToCanonicalEvents(sanitizeMoyasarWebhookPayload(flat))).toEqual([
			expect.objectContaining({ orderReferenceId: original[MOYASAR_ORDER_REFERENCE_KEY] }),
		]);
	});

	it("scrubs merchant metadata URLs from an order's raw, while the state keeps the plugin's keys", () => {
		const invoice = invoiceFixture("invoice-paid");
		invoice.metadata = {
			...invoice.metadata,
			[MOYASAR_REQUEST_KEY]: "rk_1",
			receipt_url: "https://merchant.example/receipts/r_1?sig=RECEIPT_SECRET",
		};
		const state = fromMoyasarInvoice(invoice);
		expect(JSON.stringify(state.raw)).not.toContain("RECEIPT_SECRET");
		// Round 14 (adapter important 2): the minimal `raw` carries no merchant metadata at all; the
		// state keeps the plugin's keys from the invoice itself.
		expect(state.raw).not.toHaveProperty("metadata");
		expect(state.requestKey).toBe("rk_1");
		expect(state.orderReferenceId).toBe(invoice.metadata[MOYASAR_ORDER_REFERENCE_KEY]);
		// The input, a fresh API response, is never mutated by the scrub.
		expect(invoice.metadata.receipt_url).toContain("RECEIPT_SECRET");
	});

	it("strips saved-card tokens and 3DS URLs from payment and invoice payloads", () => {
		const payload = webhookPayload("payment-paid");
		const data = payload.data as Record<string, Record<string, unknown>>;
		(data.source as Record<string, unknown>).token = "token_abc";
		(data.source as Record<string, unknown>).transaction_url = "https://api.moyasar.com/3ds";
		const clean = sanitizeMoyasarWebhookPayload(payload);
		const source = (clean.data as Record<string, Record<string, unknown>>).source;
		expect(source).not.toHaveProperty("token");
		expect(source).not.toHaveProperty("transaction_url");
		expect(source?.company).toBe("visa");

		const invoice = webhookPayload("invoice-canceled");
		(invoice.data as Record<string, unknown>).payments = [
			{ id: "p", source: { type: "creditcard", token: "token_abc" } },
		];
		const cleanInvoice = sanitizeMoyasarWebhookPayload(invoice);
		expect(JSON.stringify(cleanInvoice)).not.toContain("token_abc");
		expect(JSON.stringify(cleanInvoice)).not.toContain("whsec_fixture");
	});
});

function kinds(events: PaymentWebhookEvent[]): string[] {
	return events.map((event) => event.kind);
}

describe("moyasarToCanonicalEvents: recorded deliveries", () => {
	const events = (name: string) =>
		moyasarToCanonicalEvents(sanitizeMoyasarWebhookPayload(webhookPayload(name)));

	it("payment_paid → a capture keyed by the payment ID, on the invoice", () => {
		expect(events("payment-paid")).toEqual([
			expect.objectContaining({
				kind: "captured",
				provider: "moyasar",
				orderId: "7be28b6b-4875-49ce-816e-2f2449030d6a",
				captureId: "0825226f-bc52-49b1-9306-d418fc0d4ca0",
				amountMinor: 3000,
				currency: "SAR",
			}),
		]);
	});

	it("payment_refunded → the capture plus `<paymentId>:refund`, so a missed payment_paid is recovered", () => {
		const mapped = events("payment-refunded");
		expect(kinds(mapped)).toEqual(["captured", "refunded"]);
		expect(mapped[1]).toMatchObject({
			kind: "refunded",
			orderId: "7be28b6b-4875-49ce-816e-2f2449030d6a",
			refundId: "0825226f-bc52-49b1-9306-d418fc0d4ca0:refund",
			amountMinor: 1000,
			currency: "SAR",
			state: "succeeded",
		});
	});

	it("payment_voided → `<paymentId>:void` alone, for purchases and authorizations alike", () => {
		const mapped = events("payment-voided");
		expect(kinds(mapped)).toEqual(["voided"]);
		expect(mapped[0]).toMatchObject({
			orderId: "cd394d62-0ac3-4ca6-ab2b-e2bea666e158",
			voidId: "ab3aea1d-5b6a-4707-b373-6c1708d1500b:void",
			amountMinor: 1600,
		});
		expect(events("payment-voided-authorized")).toEqual([
			expect.objectContaining({
				kind: "voided",
				voidId: "e38859e6-c26a-4ecd-b36d-0640789d0eed:void",
				amountMinor: 1300,
			}),
		]);
	});

	it("payment_failed on a payable invoice → updated, never declined", () => {
		expect(events("payment-failed")).toEqual([
			expect.objectContaining({ kind: "updated", orderId: "7be28b6b-4875-49ce-816e-2f2449030d6a" }),
		]);
	});

	it("manual-capture events", () => {
		expect(kinds(events("payment-authorized"))).toEqual(["authorized"]);
		expect(events("payment-captured")).toEqual([
			expect.objectContaining({ kind: "captured", amountMinor: 600 }),
		]);
		expect(kinds(events("payment-refunded-after-capture"))).toEqual(["captured", "refunded"]);
		expect(events("payment-refunded-after-capture")[1]).toMatchObject({ amountMinor: 200 });
	});

	it("invoice_canceled and invoice_expired end the order, with the order reference", () => {
		expect(events("invoice-canceled")).toEqual([
			expect.objectContaining({
				kind: "canceled",
				orderId: "7df16824-2cb7-4c89-86bf-118be453f8f9",
				orderReferenceId: "ord_fixture_hook_cancel",
			}),
		]);
		expect(events("invoice-expired")).toEqual([
			expect.objectContaining({
				kind: "expired",
				orderId: "20f04bce-d46d-484e-8b1e-d3688a7bd957",
				orderReferenceId: "ord_fixture_expiry",
			}),
		]);
	});

	it("webhook_verification is not a payment event", () => {
		expect(events("webhook-verification")).toEqual([
			expect.objectContaining({ kind: "unknown", eventType: "webhook_verification" }),
		]);
	});

	it("money events agree with fetchOrder operations on ledger keys", () => {
		const mapped = events("payment-refunded").filter(
			(
				event,
			): event is Extract<PaymentWebhookEvent, { kind: "captured" | "refunded" | "voided" }> =>
				event.kind === "captured" || event.kind === "refunded" || event.kind === "voided",
		);
		const fromWebhook = mapped.map((event) => ledgerKeyForEvent(provider, event));
		const state = fromMoyasarInvoice(invoiceFixture("invoice-failed-then-refunded"));
		const fromFetch = (state.operations ?? []).map((operation) => ledgerKey(provider, operation));
		expect(fromWebhook).toEqual(fromFetch);
		expect(fromFetch).toEqual([
			"moyasar:captured:0825226f-bc52-49b1-9306-d418fc0d4ca0",
			"moyasar:refunded:0825226f-bc52-49b1-9306-d418fc0d4ca0:refund",
		]);
	});
});

describe("moyasarToCanonicalEvents: edge cases", () => {
	const paid = webhookPayload("payment-paid");

	it("ignores payments that do not belong to an invoice", () => {
		for (const invoiceId of [null, undefined]) {
			const payload = { ...paid, data: { ...(paid.data as object), invoice_id: invoiceId } };
			const mapped = moyasarToCanonicalEvents(payload);
			expect(mapped).toEqual([
				expect.objectContaining({ kind: "unknown", eventType: "payment_paid" }),
			]);
			expect(mapped[0]).not.toHaveProperty("orderId");
		}
	});

	it("maps unrelated account events to unknown", () => {
		for (const type of ["payout_paid", "balance_transferred", "something_new"]) {
			expect(kinds(moyasarToCanonicalEvents({ ...paid, type }))).toEqual(["unknown"]);
		}
		expect(moyasarToCanonicalEvents({ data: {} })).toEqual([
			expect.objectContaining({ kind: "unknown", eventType: "unknown" }),
		]);
	});

	it("maps payment_abandoned, canceled and expired to updated", () => {
		for (const type of ["payment_abandoned", "payment_canceled", "payment_expired"]) {
			const payload = { ...paid, type, data: { ...(paid.data as object), status: "failed" } };
			expect(kinds(moyasarToCanonicalEvents(payload))).toEqual(["updated"]);
		}
	});

	it("carries the order reference when the payment has it in metadata", () => {
		const payload = {
			...paid,
			data: { ...(paid.data as object), metadata: { gcc_order_reference: "ord_9" } },
		};
		expect(moyasarToCanonicalEvents(payload)[0]).toMatchObject({ orderReferenceId: "ord_9" });
	});

	it.each([
		["data is not an object", { ...paid, data: "nope" }],
		["amount is missing", { ...paid, data: { ...(paid.data as object), amount: undefined } }],
		["amount is a string", { ...paid, data: { ...(paid.data as object), amount: "3000" } }],
		["invoice_id is empty", { ...paid, data: { ...(paid.data as object), invoice_id: "" } }],
		["status is unknown", { ...paid, data: { ...(paid.data as object), status: "settling" } }],
		["invoice payload has no id", { type: "invoice_canceled", data: { status: "canceled" } }],
	])("throws on a malformed payload: %s", (_name, payload) => {
		expect(() => moyasarToCanonicalEvents(payload as Record<string, unknown>)).toThrow(
			PaymentProviderError,
		);
	});

	it("scrubs the payload a mapping error carries", () => {
		const payload = {
			...paid,
			secret_token: "whsec_LEAK",
			data: {
				...(paid.data as object),
				amount: "3000",
				callback_url: "https://merchant.example/return/RETURN_TOKEN",
				source: { type: "creditcard", token: "token_SAVED_CARD" },
			},
		};
		let error: unknown;
		try {
			moyasarToCanonicalEvents(payload);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(PaymentProviderError);
		const body = JSON.stringify((error as PaymentProviderError).body);
		expect(body).toContain("payment_paid");
		for (const secret of ["whsec_LEAK", "RETURN_TOKEN", "token_SAVED_CARD"]) {
			expect(body).not.toContain(secret);
		}
	});
});
