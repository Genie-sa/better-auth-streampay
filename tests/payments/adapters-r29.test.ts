import { expect, it, vi } from "vitest";
import { fromMoyasarInvoice, moyasar } from "../../src/payments/providers/moyasar";
import { moyasarInvoiceStatusFor } from "../../src/payments/providers/moyasar/adapter";
import {
	fromTapRefund,
	TapClient,
	tapCurrencyDecimals,
	toTapChargeRequest,
} from "../../src/payments/providers/tap";
import { TAP_REFUND_DECIMALS } from "../../src/payments/providers/tap/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import {
	tapChargeRequestDecimals,
	tapRefundRequestDecimals,
} from "../../src/payments/providers/tap/schemas";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = m.silentContext();
const charge = t.chargeFixture("charge-captured-sar");
const owner = {
	...t.refundFixture("refund-get-sar"),
	charge_id: charge.id,
	amount: 1,
	reference: { idempotent: "review-owner" },
};
const sibling = { ...owner, id: "re_review_sibling", reference: { idempotent: "review-sibling" } };

function tapProvider() {
	return createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		fetch: t.fakeFetch([]).fetch,
	});
}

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
		t.checkoutInput({ totalAmount: { currency, amount: chargeAmount } }),
	);
	expect(body.amount).toBe(Number(chargeAmount));
	expect(tapCurrencyDecimals(currency)).toBe(chargePlaces);
	const provider = tapProvider();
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

it("keeps sibling attribution observed when the selected owner's required GET answers in another currency", async () => {
	const provider = tapProvider();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [owner, { ...sibling, status: "PENDING" }] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [owner, sibling],
		has_more: false,
	});
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockImplementation(async (id) => (id === owner.id ? { ...owner, currency: "KWD" } : sibling));
	const answer = await provider.findRefund(
		charge.id,
		{
			idempotencyKey: owner.reference.idempotent,
			currency: "SAR",
			amountMinor: 100,
		},
		ctx,
	);
	expect(answer.status).toBe("inconclusive");
	expect(detail.mock.calls.map((call) => call[0]).sort()).toEqual([owner.id, sibling.id].sort());
	const booked = answer.order?.operations?.find((op) => op.id === sibling.id);
	expect(booked?.amountMinor).toBe(100);
	expect(booked?.requestKeyAttribution).toBe("observed");
});

it("keeps a single publicly mapped refund observed", () => {
	expect(fromTapRefund(owner).requestKeyAttribution).toBe("observed");
});

async function recoveredRelease(freshStatus: string) {
	const before = m.invoiceFixture("invoice-authorized");
	const payment = before.payments?.[0];
	if (!payment) throw new Error("authorized invoice fixture lacks a payment");
	const fresh = { ...before, status: freshStatus };
	const inv = `/v1/invoices/${before.id}`;
	const pay = `/v1/payments/${payment.id}`;
	const http = m.fakeFetch([
		{ method: "GET", path: inv, body: before },
		{ method: "POST", path: `${pay}/void`, error: m.timeoutError() },
		{ method: "GET", path: pay, body: { ...payment, status: "voided", captured: 0 } },
		{ method: "GET", path: inv, body: fresh },
	]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	if (!provider.voidPayment) throw new Error("Moyasar void is unavailable");
	const result = await provider.voidPayment(before.id, { idempotencyKey: "review-release" }, ctx);
	expect(http.pending()).toEqual([]);
	expect(result.order?.voidedAmountMinor).toBe(payment.amount);
	return result.order;
}

it("keeps a release at zero gross capture beside a lagging initiated invoice", async () => {
	expect((await recoveredRelease("initiated"))?.capturedAmountMinor).toBe(0);
});

it("uses only each payment copy's own capture when joining a release to a paid invoice showing an authorization", async () => {
	const invoice = { ...m.invoiceFixture("invoice-authorized"), status: "paid" };
	const payment = invoice.payments?.[0];
	if (!payment) throw new Error("authorized invoice fixture lacks a payment");
	const http = m.fakeFetch([
		{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
		{
			method: "GET",
			path: `/v1/payments/${payment.id}`,
			body: { ...payment, status: "voided", captured: 0 },
		},
	]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	const refresh = await provider.fetchOrder(invoice.id, {
		...ctx,
		disputedCaptures: new Set([payment.id]),
	});
	expect(refresh.voidedAmountMinor).toBe(payment.amount);
	expect({
		recovered: (await recoveredRelease("paid"))?.capturedAmountMinor,
		refresh: refresh.capturedAmountMinor,
	}).toEqual({ recovered: 0, refresh: 0 });
});

it("keeps an earlier settled refund in dispute when a charge reread and refund GET report failure", async () => {
	const provider = tapProvider();
	const failed = { ...owner, status: "FAILED" };
	const get = vi
		.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValueOnce({ ...charge, status: "INITIATED", refunds: { refund: [owner] } })
		.mockResolvedValue({ ...charge, refunds: { refund: [failed] } });
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [failed],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(failed);
	const answer = await provider.findRefund(
		charge.id,
		{
			idempotencyKey: owner.reference.idempotent,
			currency: "SAR",
			amountMinor: 100,
		},
		ctx,
	);
	expect(get).toHaveBeenCalledTimes(2);
	const booked = answer.order?.operations?.find((op) => op.id === owner.id);
	expect({
		verdict: answer.status,
		state: booked?.state,
		disputed: booked?.disputed,
		strength: booked?.requestKeyAttribution,
	}).toEqual({
		verdict: "inconclusive",
		state: "pending",
		disputed: true,
		strength: "observed",
	});
});

it("rejects excess precision before either public TapClient money request reaches transport", async () => {
	const http = t.fakeFetch([
		{ method: "POST", path: "/v2/charges", body: charge },
		{ method: "POST", path: "/v2/refunds", body: owner },
	]);
	const client = new TapClient({ secretKey: t.TAP_FIXTURE_SECRET_KEY, fetch: http.fetch });
	const valid = toTapChargeRequest(
		t.checkoutInput({ totalAmount: { amount: "1.234", currency: "KWD" } }),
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

// Round 29 fixer's controls.

it("keeps the exported client's charge and refund limits apart and its wider currency domain", async () => {
	const http = t.fakeFetch([
		{ method: "POST", path: "/v2/charges", body: charge },
		{ method: "POST", path: "/v2/charges", body: charge },
		{ method: "POST", path: "/v2/refunds", body: owner },
		{ method: "POST", path: "/v2/refunds", body: owner },
	]);
	const client = new TapClient({ secretKey: t.TAP_FIXTURE_SECRET_KEY, fetch: http.fetch });
	const valid = toTapChargeRequest(
		t.checkoutInput({ totalAmount: { amount: "1.234", currency: "KWD" } }),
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
	expect(http.calls.map((call) => (call.body as { amount?: number } | undefined)?.amount)).toEqual([
		1.001, 1.01, 1.001, 1.5,
	]);
});

it("states one refund precision table for the plugin and the exported client", () => {
	for (const currency of Object.keys(TAP_REFUND_DECIMALS) as Array<
		keyof typeof TAP_REFUND_DECIMALS
	>) {
		expect(tapRefundRequestDecimals(currency), currency).toBe(TAP_REFUND_DECIMALS[currency]);
		expect(tapChargeRequestDecimals(currency), currency).toBe(tapCurrencyDecimals(currency));
	}
});

it("keeps the purchase a voided invoice copy records beside the payment's own zero-capture void", async () => {
	// The invoice contains the voided purchase itself (status voided, zero raw capture), so its status
	// applies to that copy; the payment's own record supports no capture and lends none either.
	const paid = m.invoiceFixture("invoice-paid");
	const payment = paid.payments?.[0];
	if (!payment) throw new Error("paid invoice fixture lacks a payment");
	const invoice = {
		...paid,
		status: "voided",
		payments: [{ ...payment, status: "voided", captured: 0, refunded: 0 }],
	};
	const http = m.fakeFetch([
		{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
		{
			method: "GET",
			path: `/v1/payments/${payment.id}`,
			body: { ...payment, status: "voided", captured: 0 },
		},
	]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	const order = await provider.fetchOrder(invoice.id, {
		...ctx,
		disputedCaptures: new Set([payment.id]),
	});
	expect({ captured: order.capturedAmountMinor, voided: order.voidedAmountMinor }).toEqual({
		captured: payment.amount,
		voided: payment.amount,
	});
});

it("maps an invoice copy put in place on its own record, and an invoice's own copy under its status", () => {
	const paid = m.invoiceFixture("invoice-paid");
	const payment = paid.payments?.[0];
	if (!payment) throw new Error("paid invoice fixture lacks a payment");
	const voided = { ...payment, status: "voided", captured: 0 };
	const own = { ...paid, status: "voided", payments: [voided] };
	// The invoice's own copy: its status records the purchase.
	expect(fromMoyasarInvoice(own).capturedAmountMinor).toBe(payment.amount);
	// The same copy read elsewhere and put in place of a paid invoice's authorized copy: no purchase.
	const source = { ...paid, payments: [{ ...payment, status: "authorized", captured: 0 }] };
	expect(
		fromMoyasarInvoice({ ...source, payments: [voided] }, { source }).capturedAmountMinor,
	).toBe(0);
	expect(moyasarInvoiceStatusFor(own, { ...voided })).toBe("voided");
	expect(moyasarInvoiceStatusFor(source, voided)).toBeUndefined();
});
