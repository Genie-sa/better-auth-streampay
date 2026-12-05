/**
 * Round-8 follow-ups on the adapters. Ports Astra's round-6 repros for Moyasar refund recovery
 * (#1: a recovery read naming SADAD never fails a card refund) and `fetchRefund` (#11: an earlier
 * attempt of the requested payment reads `unknown`, never an identity error), checked against the
 * attempt-ID scheme `<paymentId>:refund-attempt:<requestKey>`. Also: Tap's local minimum, Tap's
 * `providerPaymentId`, and the adapter-declared check that an ID can carry money.
 */
import { describe, expect, it, vi } from "vitest";
import { PaymentPluginError } from "../../src/payments/core/errors";
import { moyasar } from "../../src/payments/providers/moyasar";
import {
	fromTapCharge,
	TAP_MINIMUM_AMOUNT_MINOR,
	tap,
	toTapChargeRequest,
} from "../../src/payments/providers/tap";
import { createPaymentClient } from "../../src/payments/server-client";
import { moyasarApi } from "./_moyasar-api";
import { invoiceFixture, silentContext } from "./providers/moyasar/helpers";
import {
	chargeFixture,
	checkoutInput,
	fakeFetch,
	TAP_FIXTURE_SECRET_KEY,
} from "./providers/tap/helpers";

const refundArgs = {
	totalAmount: { amount: "1.00", currency: "SAR" as const },
	idempotencyKey: "review",
};

/** The recorded captured card invoice and its payment. */
function capturedInvoice() {
	const row = invoiceFixture("invoice-captured");
	const payment = row.payments?.[0];
	if (!payment) throw new Error("captured invoice fixture has no payment");
	return { row, payment };
}

describe("Moyasar refund recovery: a contradictory source never fails a card refund (Astra R6 #1)", () => {
	it("keeps money reserved if the recovery read changes a known card payment to SADAD", async () => {
		const ctx = silentContext();
		const { provider } = moyasarApi();
		const { row, payment } = capturedInvoice();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(row);
		vi.spyOn(provider.client, "refundPayment").mockRejectedValue(new TypeError("connection lost"));
		vi.spyOn(provider.client, "getPayment").mockResolvedValue({
			...payment,
			source: { type: "sadadbill" },
		});
		const result = await provider.refund(row.id, refundArgs, ctx);
		expect(result.state).toBe("unknown");
		// An unknown outcome is named after the request, carries its key and no settled money.
		expect(result.refundId).toBe(`${payment.id}:refund-attempt:review`);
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
		const { provider } = moyasarApi();
		const { row, payment } = capturedInvoice();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(row);
		vi.spyOn(provider.client, "refundPayment").mockRejectedValue(new TypeError("connection lost"));
		vi.spyOn(provider.client, "getPayment").mockResolvedValue({ ...payment, ...change });
		expect((await provider.refund(row.id, refundArgs, silentContext())).state).toBe("unknown");
	});

	it("still fails on a voided card payment with nothing refunded (the same source)", async () => {
		const { provider } = moyasarApi();
		const { row, payment } = capturedInvoice();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(row);
		vi.spyOn(provider.client, "refundPayment").mockRejectedValue(new TypeError("connection lost"));
		vi.spyOn(provider.client, "getPayment").mockResolvedValue({ ...payment, status: "voided" });
		expect((await provider.refund(row.id, refundArgs, silentContext())).state).toBe("failed");
	});

	it("keeps refusing a SADAD bill before dispatch", async () => {
		const { provider } = moyasarApi();
		const { row, payment } = capturedInvoice();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue({
			...row,
			payments: [{ ...payment, source: { type: "sadadbill" } }],
		});
		const send = vi.spyOn(provider.client, "refundPayment");
		await expect(provider.refund(row.id, refundArgs, silentContext())).rejects.toMatchObject({
			code: "REFUND_NOT_SUPPORTED_FOR_METHOD",
			rejected: true,
		});
		expect(send).not.toHaveBeenCalled();
	});

	it("refuses a refund response that reports another source", async () => {
		const { provider } = moyasarApi();
		const { row, payment } = capturedInvoice();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(row);
		vi.spyOn(provider.client, "refundPayment").mockResolvedValue({
			...payment,
			status: "refunded",
			refunded: 100,
			source: { type: "sadadbill" },
		});
		await expect(provider.refund(row.id, refundArgs, silentContext())).rejects.toThrow(
			/reports another source/,
		);
	});

	it("does not confirm a void whose recovery read reports another source", async () => {
		const { provider } = moyasarApi();
		const { row, payment } = capturedInvoice();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(row);
		vi.spyOn(provider.client, "voidPayment").mockRejectedValue(new TypeError("connection lost"));
		vi.spyOn(provider.client, "getPayment").mockResolvedValue({
			...payment,
			status: "voided",
			source: { type: "sadadbill" },
		});
		const error = await provider
			.voidPayment(row.id, { idempotencyKey: "review-void" }, silentContext())
			.catch((e) => e);
		expect(error).toBeInstanceOf(Error);
		expect(error.rejected).not.toBe(true);
	});
});

describe("Moyasar fetchRefund finds the exact payment among the attempts (Astra R6 #11)", () => {
	const STALE = ["initiated", "failed", "verified", "expired", "abandoned", "canceled"];

	it.each(
		STALE,
	)("returns unknown for the requested refund in an earlier %s attempt", async (status) => {
		const { provider } = moyasarApi();
		const { row, payment } = capturedInvoice();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue({
			...row,
			payments: [{ ...payment, status, captured: 0 }],
		});
		await expect(
			provider.fetchRefund(row.id, `${payment.id}:refund`, silentContext()),
		).resolves.toEqual({
			id: `${payment.id}:refund`,
			kind: "refunded",
			amountMinor: 0,
			currency: "SAR",
			state: "unknown",
			// Round 16 (adapter important 3): the invoice the read checked travels with the answer.
			order: expect.objectContaining({ providerOrderId: row.id }),
		});
	});

	it.each(
		STALE,
	)("returns unknown with its request key for an attempt ID in an earlier %s attempt", async (status) => {
		const { provider } = moyasarApi();
		const { row, payment } = capturedInvoice();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue({
			...row,
			payments: [{ ...payment, status, captured: 0 }],
		});
		const attempt = `${payment.id}:refund-attempt:rk_1`;
		await expect(provider.fetchRefund(row.id, attempt, silentContext())).resolves.toEqual({
			id: attempt,
			kind: "refunded",
			amountMinor: 0,
			currency: "SAR",
			requestKey: "rk_1",
			state: "unknown",
			// Round 16 (adapter important 3): the invoice the read checked travels with the answer.
			order: expect.objectContaining({ providerOrderId: row.id }),
		});
	});

	it("reads an earlier attempt beside the settled payment as unknown, and the settled one as before", async () => {
		const { provider } = moyasarApi();
		const { row, payment } = capturedInvoice();
		const earlier = {
			...payment,
			id: "11111111-2222-3333-4444-555555555555",
			status: "failed",
			captured: 0,
		};
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue({
			...row,
			payments: [{ ...payment, status: "refunded", refunded: 300 }, earlier],
		});
		await expect(
			provider.fetchRefund(row.id, `${earlier.id}:refund`, silentContext()),
		).resolves.toMatchObject({ state: "unknown", amountMinor: 0 });
		await expect(
			provider.fetchRefund(row.id, `${payment.id}:refund`, silentContext()),
		).resolves.toMatchObject({ state: "succeeded", amountMinor: 300 });
	});

	it("still refuses a refund ID that names no attempt of the invoice", async () => {
		const { provider } = moyasarApi();
		const { row } = capturedInvoice();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(row);
		for (const refundId of ["other:refund", "other:refund-attempt:rk_1"])
			await expect(provider.fetchRefund(row.id, refundId, silentContext())).rejects.toThrow(
				/does not belong/,
			);
	});

	it("validates a stale attempt's invoice and currency", async () => {
		const { provider } = moyasarApi();
		const { row, payment } = capturedInvoice();
		const stale = { ...payment, status: "failed", captured: 0 };
		const read = vi.spyOn(provider.client, "getInvoice");
		read.mockResolvedValueOnce({ ...row, payments: [{ ...stale, invoice_id: "another" }] });
		await expect(
			provider.fetchRefund(row.id, `${payment.id}:refund`, silentContext()),
		).rejects.toThrow(/belongs to another invoice/);
		read.mockResolvedValueOnce({ ...row, payments: [{ ...stale, currency: "USD" }] });
		await expect(
			provider.fetchRefund(row.id, `${payment.id}:refund`, silentContext()),
		).rejects.toThrow(/currency differs/);
	});
});

describe("Moyasar declares which refund IDs can carry money", () => {
	const provider = moyasar({ secretKey: "sk_test_abcdefghijklmnop", webhookSecret: "secret" });

	it("answers false for a request's attempt ID only", () => {
		expect(provider.refundIdCarriesMoney("pay_1:refund-attempt:rk_1")).toBe(false);
		expect(provider.refundIdCarriesMoney("pay_1:refund")).toBe(true);
		expect(provider.refundIdCarriesMoney("pay_1:refund-attempt:")).toBe(true);
		expect(provider.refundIdCarriesMoney("re_1")).toBe(true);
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

describe("Tap reports the charge as the payment", () => {
	it("sets providerPaymentId to the charge ID once money moved", () => {
		const captured = chargeFixture("charge-captured-sar");
		expect(fromTapCharge(captured).providerPaymentId).toBe(captured.id);
		const refunded = chargeFixture("charge-partially-refunded-sar");
		expect(fromTapCharge(refunded).providerPaymentId).toBe(refunded.id);
		// An authorization's VOID released a hold: the authorization is the payment.
		const released = {
			...chargeFixture("charge-initiated-sar"),
			id: "auth_x",
			object: "authorize",
			status: "VOID",
		};
		expect(fromTapCharge(released).providerPaymentId).toBe("auth_x");
	});

	it("leaves it unset for a charge-level VOID, a failed charge like DECLINED", () => {
		const voided = { ...chargeFixture("charge-captured-sar"), status: "VOID" };
		expect(fromTapCharge(voided)).toMatchObject({ status: "declined", capturedAmountMinor: 0 });
		expect(fromTapCharge(voided).providerPaymentId).toBeUndefined();
		const declined = { ...chargeFixture("charge-captured-sar"), status: "DECLINED" };
		expect(fromTapCharge(declined).providerPaymentId).toBeUndefined();
	});

	it.each([
		"charge-initiated-sar",
		"charge-failed",
		"charge-cancelled",
	])("leaves it unset while no money moved (%s)", (name) => {
		expect(fromTapCharge(chargeFixture(name)).providerPaymentId).toBeUndefined();
	});
});
