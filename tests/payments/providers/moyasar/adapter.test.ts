import { describe, expect, it } from "vitest";
import { PaymentPluginError, PaymentProviderError } from "../../../../src/payments/core/errors";
import type { PaymentOrderState, PaymentWebhookEvent } from "../../../../src/payments/core/types";
import { assertSnapshotTotals, snapshotMoney } from "../../../../src/payments/plugins/snapshot";
import {
	fromMoyasarInvoice,
	MOYASAR_LOCALE_KEY,
	MOYASAR_ORDER_REFERENCE_KEY,
	MOYASAR_REQUEST_KEY,
	type MoyasarInvoice,
	type MoyasarPayment,
	moyasarPaymentMethod,
	moyasarPaymentMoney,
	moyasarToCanonicalEvents,
	sanitizeMoyasarWebhookPayload,
	toMoyasarInvoiceRequest,
} from "../../../../src/payments/providers/moyasar";
import {
	moyasarUnsettledInvoiceStatus,
	moyasarWebhookProjection,
	selectSettledPayment,
} from "../../../../src/payments/providers/moyasar/adapter";
import { INVALID_ID_MARKER } from "../../../../src/payments/providers/projection";
import {
	checkoutInput,
	createdInvoiceBody,
	invoiceFixture,
	invoiceWith,
	paymentFixture,
	webhookPayload,
} from "./helpers";

const SUPPORTED = {
	supportedCurrencies: ["SAR"] as const,
	supportedMethods: ["card", "mada", "applepay", "stcpay", "samsungpay", "sadad"] as const,
};

function firstPayment(invoice: MoyasarInvoice): MoyasarPayment {
	const payment = invoice.payments?.[0];
	if (!payment) throw new Error("fixture changed");
	return payment;
}

function providerErrorOf(run: () => unknown): PaymentProviderError {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(PaymentProviderError);
		return error as PaymentProviderError;
	}
	throw new Error("expected a provider error");
}

describe("fromMoyasarInvoice: recorded invoices", () => {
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
	])("omits checkoutUrl when the invoice is %s", (_name, patch, now) => {
		const invoice = { ...createdInvoiceBody(), ...patch };
		expect(fromMoyasarInvoice(invoice, { now: () => new Date(now) }).checkoutUrl).toBeUndefined();
	});

	it("omits checkoutUrl once a payment settled, and requestKey when the invoice has none", () => {
		const paid = fromMoyasarInvoice(invoiceFixture("invoice-paid"));
		expect(paid.checkoutUrl).toBeUndefined();
		expect(paid.requestKey).toBeUndefined();
	});

	it("scrubs card material and return URLs from raw without touching the input", () => {
		const invoice = invoiceFixture("invoice-paid");
		const source = firstPayment(invoice).source;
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
		expect(raw).toContain('"type":"creditcard"');
		expect(raw).not.toContain('"company"');
		expect(raw).not.toContain('"name"');
		expect(raw).not.toContain(invoice.url);
		expect(source.token).toBe("token_SENSITIVE");
		expect(invoice.success_url).toBe("https://example.com/return?ref=ord_fixture_1");
	});

	it("maps a paid invoice to a full capture on the paid payment", () => {
		const invoice = invoiceFixture("invoice-paid");
		// A purchase reports captured: 0; the capture is its `amount`.
		expect(invoice.payments?.[0]?.captured).toBe(0);
		const state = fromMoyasarInvoice(invoice);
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
				// Moyasar refunds are synchronous: this is the payment's `refunded_at`.
				createdAt: "2026-12-02T19:35:24.834Z",
			},
		]);
	});

	// A `voided` invoice means the purchase paid it first, so the capture stays beside the void.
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

	// A manual authorization leaves its invoice `initiated`, so a released hold sits on one.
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

	// A complete snapshot whose listed operations cover its totals, each operation once.
	function checkBalances(
		state: PaymentOrderState,
		captured: number,
		refund: number,
		reversal: number,
	) {
		expect(state.incomplete).toBeUndefined();
		assertSnapshotTotals({ currency: state.totalAmount.currency }, state);
		const money = snapshotMoney(state);
		expect([money.unexplainedRefundedMinor, money.unexplainedVoidedMinor]).toEqual([0, 0]);
		expect([
			state.capturedAmountMinor,
			state.refundedAmountMinor,
			money.listedRefundedMinor,
			money.listedVoidedMinor,
		]).toEqual([captured, refund, refund, reversal]);
		if (state.voidedAmountMinor !== undefined) expect(state.voidedAmountMinor).toBe(reversal);
		expect(new Set(state.operations?.map((op) => op.id)).size).toBe(state.operations?.length);
	}

	it.each<[string, number, number, number]>([
		["invoice-paid", 1000, 0, 0],
		["invoice-failed-then-refunded", 3000, 1000, 0],
	])("Moyasar %s covers every reported unit", (name, capture, refund, reversal) =>
		checkBalances(fromMoyasarInvoice(invoiceFixture(name)), capture, refund, reversal));
});

describe("fromMoyasarInvoice: guards", () => {
	const paid = invoiceFixture("invoice-paid");
	const payment = firstPayment(paid);

	it("checks the owners before counting two settled Moyasar payments", () => {
		const invoice = invoiceWith(paid, "paid", [payment]);
		invoice.payments?.push({
			...payment,
			id: "33b2ada9-c3fe-486e-9f3c-c2a9e9cb5cdf",
			invoice_id: "88d20b66-53a8-4559-af2f-fb049c310af1",
		});
		expect(() => fromMoyasarInvoice(invoice)).toThrowError(
			expect.objectContaining({ discrepancy: false }),
		);
	});

	it("refuses unknown invoice and payment statuses", () => {
		expect(() => fromMoyasarInvoice(invoiceWith(paid, "archived", []))).toThrow(
			/unknown invoice status/,
		);
		expect(() =>
			fromMoyasarInvoice(invoiceWith(paid, "initiated", [{ ...payment, status: "settling" }])),
		).toThrow(/unknown payment status/);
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
		["payment-voided", 0, 0, 1500],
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
			expect(moyasarPaymentMoney({ ...paid, status })).toMatchObject({
				capturedMinor: 0,
				operations: [],
			});
		}
	});

	it.each(["authorized"])("marks a positive captured amount on a payment marked %s", (status) => {
		expect(() => moyasarPaymentMoney({ ...paid, status, captured: 100 })).toThrowError(
			expect.objectContaining({ discrepancy: true }),
		);
	});
});
describe("discrepancy marking", () => {
	const paid = paymentFixture("payment-paid");
	const invoice = invoiceFixture("invoice-paid");
	const settled = firstPayment(invoice);

	it.each([
		["refunded above the amount", { refunded: paid.amount + 100 }, /inconsistent/],
		[
			"captured above the amount",
			{ status: "captured", captured: paid.amount + 1 },
			/inconsistent/,
		],
		["captured without an amount", { status: "captured", captured: 0 }, /no captured amount/],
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
		expect(providerErrorOf(() => fromMoyasarInvoice(twice))).toMatchObject({
			discrepancy: true,
			message: expect.stringMatching(/2 settled payments/),
		});
		for (const status of ["paid", "refunded", "voided"]) {
			const empty = invoiceWith(invoice, status, []);
			expect(providerErrorOf(() => fromMoyasarInvoice(empty))).toMatchObject({
				discrepancy: true,
				message: expect.stringMatching(/no settled payment/),
			});
		}
		const excessive = invoiceWith(invoice, "paid", [{ ...settled, refunded: settled.amount + 1 }]);
		expect(providerErrorOf(() => fromMoyasarInvoice(excessive)).discrepancy).toBe(true);
	});

	it.each([
		[
			"an unsupported currency",
			() => moyasarPaymentMoney({ ...paid, currency: "XYZ" }),
			/currency XYZ/,
		],
		[
			"a payment in another currency than its invoice",
			() => fromMoyasarInvoice(invoiceWith(invoice, "paid", [{ ...settled, currency: "KWD" }])),
			/currency differs/,
		],
	])("leaves shape and identity errors unmarked: %s", (_name, run, message) => {
		const error = providerErrorOf(run);
		expect(error.discrepancy).toBe(false);
		expect(error.message).toMatch(message);
	});

	const evidence = (error: PaymentProviderError) =>
		error.evidence.map(({ operation, source }) => ({
			id: operation.id,
			kind: operation.kind,
			amountMinor: operation.amountMinor,
			state: operation.state,
			source,
		}));

	it.each<[string, Partial<MoyasarPayment>, string[]]>([
		["refunded beyond its amount", { status: "refunded", refunded: 1100 }, ["refund:1100"]],
		["voided with a refund", { status: "voided", refunded: 300 }, ["refund:300", "void:1000"]],
	])("Moyasar's check for a payment %s carries the payment's refund and void money", (_, patch, expected) => {
		const payment = { ...paid, ...patch };
		const error = providerErrorOf(() => moyasarPaymentMoney(payment));
		expect(error.discrepancy).toBe(true);
		expect(
			evidence(error).map(
				(entry) => `${entry.kind === "voided" ? "void" : "refund"}:${entry.amountMinor}`,
			),
		).toEqual(expected);
		expect(evidence(error).every((entry) => entry.source === "list")).toBe(true);
		if (patch.status === "refunded") expect(error.refundIds).toContain(`${payment.id}:refund`);
	});

	it("Moyasar's multiple-settled exit carries every settled payment's money", () => {
		const refunded = invoiceFixture("invoice-refunded-full");
		const first = firstPayment(refunded);
		const voided = {
			...paymentFixture("payment-voided"),
			id: "aabbccdd-77ab-43cd-8dec-000000000011",
			invoice_id: refunded.id,
			currency: first.currency,
		};
		refunded.payments = [first, voided];
		const error = providerErrorOf(() => fromMoyasarInvoice(refunded));
		expect(evidence(error).map((entry) => entry.id)).toEqual([
			`${first.id}:refund`,
			`${voided.id}:void`,
		]);
		expect(error).toMatchObject({
			discrepancy: true,
			refundIds: [`${first.id}:refund`],
			voidIds: [`${voided.id}:void`],
		});
		expect(JSON.stringify(error)).not.toContain("refund-attempt");
	});

	it.each([
		["refund", "invoice-refunded-full", "refunded"],
	] as const)("a contradiction in an earlier failed attempt preserves the settled payment's %s ID", (kind, fixture, operation) => {
		const contradicted = invoiceFixture(fixture);
		const first = firstPayment(contradicted);
		contradicted.payments = [
			first,
			{
				...paid,
				id: "aabbccdd-77ab-43cd-8dec-000000000010",
				invoice_id: contradicted.id,
				status: "failed",
				captured: 1,
				refunded: 0,
				created_at: "2001-01-01T00:00:00Z",
			},
		];
		const error = providerErrorOf(() => fromMoyasarInvoice(contradicted));
		expect(error).toMatchObject({
			discrepancy: true,
			[kind === "refund" ? "refundIds" : "voidIds"]: [`${first.id}:${kind}`],
		});
		expect(evidence(error)).toEqual([
			expect.objectContaining({ id: `${first.id}:${kind}`, kind: operation, source: "list" }),
		]);
		if (kind === "refund")
			expect(evidence(error)[0]).toMatchObject({ amountMinor: first.refunded, state: "succeeded" });
	});

	it.each([
		["invoice-refunded-partial", "refunded", { refundMinor: 300 }],
	] as const)("a Moyasar settled payment with an unreadable ID in %s carries its money as unexplained", (name, status, unexplained) => {
		const unreadable = invoiceFixture(name);
		const payment = unreadable.payments?.find((p) => p.status === status);
		if (!payment) throw new Error("fixture changed");
		payment.id = "pay-private-marker";
		const error = providerErrorOf(() => fromMoyasarInvoice(unreadable));
		expect(error).toMatchObject({ discrepancy: true, refundIds: [], voidIds: [], unexplained });
		expect(error.evidence).toEqual([]);
		expect(String(error)).not.toContain("private-marker");
	});

	it.each([
		"foreign currency",
	])("Moyasar widens an unnamed amount only within its invoice currency and once per claim (%s)", (scenario) => {
		const partial = invoiceFixture("invoice-refunded-partial");
		const payment = firstPayment(partial);
		payment.id = "unreadable";
		if (scenario === "foreign currency") payment.currency = "KWD";
		else partial.payments?.push({ ...payment });
		expect(() => fromMoyasarInvoice(partial)).toThrowError(
			expect.objectContaining({
				unexplained:
					scenario === "foreign currency"
						? expect.not.objectContaining({ refundMinor: expect.anything() })
						: { refundMinor: 300 },
			}),
		);
	});
});

describe("selectSettledPayment and invoiceAttempts", () => {
	it("ignores failed and initiated attempts", () => {
		expect(selectSettledPayment(invoiceFixture("invoice-after-failed-attempt"))).toBeUndefined();
		expect(selectSettledPayment(invoiceFixture("invoice-on-hold"))).toBeUndefined();
		expect(selectSettledPayment(invoiceFixture("invoice-paid-after-retry"))?.status).toBe("paid");
	});
});

describe("moyasarUnsettledInvoiceStatus", () => {
	it.each([
		["initiated", "new"],
		["failed", "declined"],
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
	])("maps %j", (source, expected) => {
		expect(moyasarPaymentMethod(source)).toEqual(expected);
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
			"reserved metadata key",
			checkoutInput({ metadata: { gcc_order_reference: "spoof" } }),
			"CHECKOUT_REJECTED",
		],
		[
			"restricted methods",
			checkoutInput({ allowedMethods: ["card"] }),
			"ALLOWED_METHODS_NOT_ENFORCEABLE",
		],
		["empty idempotency key", checkoutInput({ idempotencyKey: "" }), "CHECKOUT_REJECTED"],
	])("rejects before dispatch: %s", (_name, input, code) => {
		expect(rejection(() => toMoyasarInvoiceRequest(input, SUPPORTED)).code).toBe(code);
	});
});

describe("sanitizeMoyasarWebhookPayload", () => {
	it.each([
		["invoice-canceled", "canceled"],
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
		expect(payload).toHaveProperty("secret_token");
	});

	it("strips a verification_code whatever the event type says", () => {
		const payload = webhookPayload("webhook-verification");
		const disguised = { ...payload, type: "payment_paid" };
		const clean = sanitizeMoyasarWebhookPayload(disguised);
		expect(JSON.stringify(clean)).not.toContain("482913");
	});

	it("drops every string field named url or *_url, merchant metadata included", () => {
		const payload = webhookPayload("invoice-canceled");
		const data = payload.data as Record<string, unknown>;
		expect(data.logo_url).toEqual(expect.any(String));
		const returnUrl = "https://merchant.example/api/auth/gcc-payments/return/moyasar/tok_SECRET";
		Object.assign(data, {
			success_url: returnUrl,
			back_url: `${returnUrl}/cancel`,
			receipt_pdf_url: "https://api.moyasar.com/receipts/r_1.pdf?sig=SIGNED",
			Hosted_URL: "https://checkout.moyasar.com/x",
			// Field-error maps sit at the top level of an error body; here `url` is data.
			errors: { url: ["https://checkout.moyasar.com/y"] },
			urls: "kept: not a *_url key",
			metadata: { ...(data.metadata as object), merchant_url: "https://merchant.example/m" },
		});
		const clean = sanitizeMoyasarWebhookPayload(payload).data as Record<string, unknown>;
		for (const field of [
			"logo_url",
			"success_url",
			"back_url",
			"receipt_pdf_url",
			"Hosted_URL",
			"url",
		]) {
			expect(clean).not.toHaveProperty(field);
		}
		expect(JSON.stringify(clean)).not.toContain("SIGNED");
		expect(JSON.stringify(clean)).not.toContain("tok_SECRET");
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
		// Routing still reads the order reference from a stored copy whose merchant URL was dropped.
		const flat = webhookPayload("invoice-canceled");
		const flatData = flat.data as Record<string, unknown>;
		flatData.metadata = { ...original, receipt_url: "https://merchant.example/r?sig=X" };
		expect(moyasarToCanonicalEvents(sanitizeMoyasarWebhookPayload(flat))).toEqual([
			expect.objectContaining({ orderReferenceId: original[MOYASAR_ORDER_REFERENCE_KEY] }),
		]);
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

describe("moyasarWebhookProjection", () => {
	it("stores Moyasar IDs only as UUIDs and refuses an event whose invoice ID is the marker", () => {
		const paid = invoiceFixture("invoice-paid");
		const payment = firstPayment(paid);
		const event = moyasarWebhookProjection({
			id: "payer@example.test",
			type: "invoice_paid",
			data: { ...paid, payments: [{ ...payment, id: "Sample Buyer" }, "junk"] },
		});
		expect(JSON.stringify(event)).not.toMatch(/payer@example|Sample Buyer|junk/);
		expect(event.id).toBe(INVALID_ID_MARKER);
		const payments = (event.data as { payments: Array<Record<string, unknown>> }).payments;
		expect(payments[0]?.id).toBe(INVALID_ID_MARKER);
		expect(payments[1]).toEqual({ id: INVALID_ID_MARKER });
		expect(
			moyasarWebhookProjection({ type: "invoice_paid", data: { name: "x" } }),
		).not.toHaveProperty("data");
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

	it("money events agree with fetchOrder operations on ledger keys", () => {
		const fromWebhook = events("payment-refunded").map((event) => [
			event.kind,
			event.kind === "captured" ? event.captureId : event.kind === "refunded" && event.refundId,
		]);
		const state = fromMoyasarInvoice(invoiceFixture("invoice-failed-then-refunded"));
		const fromFetch = state.operations?.map((operation) => [operation.kind, operation.id]);
		expect(fromWebhook).toEqual(fromFetch);
		expect(fromFetch).toEqual([
			["captured", "0825226f-bc52-49b1-9306-d418fc0d4ca0"],
			["refunded", "0825226f-bc52-49b1-9306-d418fc0d4ca0:refund"],
		]);
	});
});

describe("moyasarToCanonicalEvents: edge cases", () => {
	const paid = webhookPayload("payment-paid");
	const expired = webhookPayload("invoice-expired");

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

	it.each([
		["amount is missing", { ...paid, data: { ...(paid.data as object), amount: undefined } }],
		["amount is a string", { ...paid, data: { ...(paid.data as object), amount: "3000" } }],
		[
			"invoice ID is not a Moyasar ID",
			{ ...expired, data: { ...(expired.data as object), id: "not-an-invoice" } },
		],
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
		const body = JSON.stringify(providerErrorOf(() => moyasarToCanonicalEvents(payload)).body);
		expect(body).toContain("payment_paid");
		for (const secret of ["whsec_LEAK", "RETURN_TOKEN", "token_SAVED_CARD"]) {
			expect(body).not.toContain(secret);
		}
	});
});
