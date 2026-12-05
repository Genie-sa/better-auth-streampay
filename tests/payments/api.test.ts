import { describe, expect, it } from "vitest";
import * as payments from "../../src/payments";
import { PAYMENT_ERROR_CODES, PaymentPluginError } from "../../src/payments/core/errors";
import type { AdminSubpluginOptions } from "../../src/payments/plugins/admin";
import { admin } from "../../src/payments/plugins/admin";
import { gccPaymentsSchema } from "../../src/payments/schema";
import { makeInstance, settledCheckout } from "./_harness";

describe("API surface (finding 16)", () => {
	it("keeps the sweeper a bound server action, out of the public exports and off HTTP", async () => {
		expect(payments).not.toHaveProperty("reconcilePending");
		expect(payments).not.toHaveProperty("PLUGIN_METADATA_KEYS");
		const t = await makeInstance();
		const overHttp = await t.http("POST", "/gcc-payments/reconcile-pending", {
			body: {},
			headers: t.adminHeaders,
		});
		expect(overHttp.status).toBe(404);
		const result = await t.sweep();
		expect(result).toMatchObject({ checked: 0, changed: 0, failed: [] });
	});

	it("C5: drops the error codes nothing raises and adds WEBHOOK_PROCESSING", () => {
		for (const code of [
			"LIST_REQUIRES_PERSISTENCE",
			"INVALID_CANCEL_REFERENCE",
			"CAPTURE_FAILED",
			"ORDER_FETCH_FAILED",
			"ORDER_NOT_OWNED",
			"PROVIDER_NOT_AVAILABLE",
			"REFUND_DUPLICATE_AMOUNT",
			"RETURN_REFERENCE_INVALID",
			"TOTAL_AMOUNT_REQUIRED",
			"USER_NOT_FOUND",
			"WEBHOOK_MALFORMED_BODY",
			"WEBHOOK_MISSING_TOKEN",
			"WEBHOOK_REDELIVERY_FAILED",
			"UNKNOWN_CURRENCY",
			"WEBHOOK_EVENT_NOT_REPLAYABLE",
		])
			expect(PAYMENT_ERROR_CODES, code).not.toHaveProperty(code);
		expect(PAYMENT_ERROR_CODES.ORDER_AMBIGUOUS.code).toBe("ORDER_AMBIGUOUS");
		expect(PAYMENT_ERROR_CODES.RESOLVE_CHECKOUT_INCOMPLETE.message).toMatch(
			/totalAmount and description/,
		);
		expect(PAYMENT_ERROR_CODES).toHaveProperty("WEBHOOK_PROCESSING");
		expect(PAYMENT_ERROR_CODES).toHaveProperty("PROVIDER_RATE_LIMITED");
		expect(PAYMENT_ERROR_CODES).toHaveProperty("UNDERPAID");
		expect(PAYMENT_ERROR_CODES.WEBHOOK_EVENT_NOT_REDELIVERABLE.code).toBe(
			"WEBHOOK_EVENT_NOT_REDELIVERABLE",
		);
	});

	it("stores no raw provider payload, and keeps private columns out of responses", () => {
		const order = gccPaymentsSchema.gccPaymentOrder.fields as Record<
			string,
			{ returned?: boolean; unique?: boolean; index?: boolean }
		>;
		expect(order).not.toHaveProperty("rawData");
		// The hosted page is a bearer link: it is read fresh from the provider, never stored.
		expect(order).not.toHaveProperty("checkoutUrl");
		for (const field of ["returnTokenHash", "providerSummary", "checkoutAttempt", "moneyCommands"])
			expect(order[field]?.returned, field).toBe(false);
		// One checkout per order reference: no per-attempt history or balances are kept.
		expect(order).not.toHaveProperty("attemptHistory");
		expect(order).not.toHaveProperty("attemptBalances");
		expect(order.orderReferenceId?.unique).toBe(true);
		expect(order.returnTokenHash?.unique).toBe(true);
		expect(order.nextReconcileAt?.index).toBe(true);
		expect(order.callbacksDueAt?.index).toBe(true);
	});

	it("limits merchantRefundId to 50 characters, like the providers", async () => {
		expect(payments.MERCHANT_REFUND_ID_MAX_LENGTH).toBe(50);
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		const refund = (merchantRefundId: string) =>
			t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/refund`, {
				body: { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId },
				headers: t.adminHeaders,
			});
		expect((await refund("x".repeat(51))).status).toBe(400);
		expect(t.gateway.callsOf("refund")).toHaveLength(0);
		expect((await refund("x".repeat(50))).status).toBe(200);
	});

	it("refuses a merchantRefundId with surrounding whitespace instead of trimming it", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		const refund = (merchantRefundId: string) =>
			t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/refund`, {
				body: { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId },
				headers: t.adminHeaders,
			});
		for (const padded of ["r-1 ", " r-1", "r-1\t"]) {
			const res = await refund(padded);
			expect(res.status, JSON.stringify(padded)).toBe(400);
		}
		expect(t.gateway.callsOf("refund")).toHaveLength(0);
		expect((await refund("r-1")).status).toBe(200);
	});

	it("C2: returns Date objects from the server API", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "dates" });
		await t.webhook({ type: "paid", orderId: providerOrderId });
		const own = await t.auth.api.gccPaymentsGetOrder({
			params: { providerOrderId },
			query: {},
			headers: t.user,
		});
		const byReference = await t.auth.api.gccPaymentsGetOrderByReferenceId({
			params: { referenceId: "dates" },
			query: {},
			headers: t.user,
		});
		const listed = await t.auth.api.gccPaymentsListOrders({ query: {}, headers: t.user });
		const asAdmin = await t.auth.api.gccPaymentsAdminGetOrder({
			params: { providerOrderId },
			headers: t.adminHeaders,
		});
		for (const order of [own, byReference, listed.orders[0], asAdmin]) {
			expect(order?.createdAt).toBeInstanceOf(Date);
			expect(order?.updatedAt).toBeInstanceOf(Date);
			expect(order?.capturedAt).toBeInstanceOf(Date);
		}
		const events = await t.auth.api.gccPaymentsAdminListWebhookEvents({
			query: {},
			headers: t.adminHeaders,
		});
		expect(events.events[0]?.receivedAt).toBeInstanceOf(Date);
	});

	it("finds an admin order by its provider order ID and reports a missing one", async () => {
		const t = await makeInstance();
		const providerOrderId = String(
			(await t.startCheckout({ orderReferenceId: "one-id" })).body.providerOrderId,
		);
		const order = await t.auth.api.gccPaymentsAdminGetOrder({
			params: { providerOrderId },
			headers: t.adminHeaders,
		});
		expect(order).toMatchObject({ orderReferenceId: "one-id", providerOrderId });
		const missing = await t.http("GET", "/gcc-payments/admin/orders/ord_missing", {
			headers: t.adminHeaders,
		});
		expect(missing.body.code).toBe("ORDER_NOT_FOUND");
	});

	it("C8: reports a missing admin authorizer as a PaymentPluginError", () => {
		const build = () => admin({} as AdminSubpluginOptions);
		expect(build).toThrow(PaymentPluginError);
		expect(build).toThrow(expect.objectContaining({ code: "ADMIN_AUTHORIZATION_REQUIRED" }));
	});

	it("serves orders as DTOs: ISO dates, no journals or raw data", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "dto" });
		const responses = [
			(await t.http("GET", `/gcc-payments/orders/${providerOrderId}`, { headers: t.user })).body,
			(await t.http("GET", "/gcc-payments/orders", { headers: t.user })).body.orders as Record<
				string,
				unknown
			>[],
		].flat();
		// Admin reads add what an operator may resolve (unresolved commands, refunds whose money is
		// still reserved, a standing discrepancy block with any unexplained money it holds, and since
		// round 12 the blocks an operator resolved, and since round 17 (engine important 4) the audit of
		// refunds an operator had verified by ID, and since round 19 the audit of operators' refund
		// decisions, round 21's capture decisions, and round 29's refund ownership decisions), and
		// nothing else.
		const {
			commands,
			openRefunds,
			discrepancy,
			discrepancyResolutions,
			refundVerifications,
			refundDecisions,
			captureDecisions,
			refundOwnership,
			...adminRead
		} = (
			await t.http("GET", `/gcc-payments/admin/orders/${providerOrderId}`, {
				headers: t.adminHeaders,
			})
		).body;
		expect([
			commands,
			openRefunds,
			discrepancy,
			discrepancyResolutions,
			refundVerifications,
			refundDecisions,
			captureDecisions,
			refundOwnership,
		]).toEqual([[], [], null, [], [], [], [], []]);
		for (const order of [...responses, adminRead]) {
			expect(Object.keys(order).sort()).toEqual(
				[
					"amountMinor",
					"authorisedAt",
					"canceledAmountMinor",
					"canceledAt",
					"capturedAmountMinor",
					"capturedAt",
					"createdAt",
					"currency",
					"expiresAt",
					"failureReason",
					"id",
					"metadata",
					"orderReferenceId",
					"partialRefundable",
					"paymentBrand",
					"paymentLast4",
					"paymentMethod",
					"pendingRefundAmountMinor",
					"provider",
					"providerCheckoutId",
					"providerOrderId",
					"providerPaymentId",
					"refundable",
					"refundedAmountMinor",
					"status",
					"updatedAt",
					"userId",
					"voidedAmountMinor",
				].sort(),
			);
			expect(typeof order.createdAt).toBe("string");
		}
	});

	it("hands the hosted page only to the checkout's owner, in the checkout response", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "owner" });
		expect(res.body).toMatchObject({
			outcome: "payable",
			checkoutUrl: expect.stringMatching(/^https:/),
		});
		const other = await t.signUp("other@test.com");
		const stolen = await t.startCheckout({ orderReferenceId: "owner" }, other);
		expect(stolen.status).toBeGreaterThanOrEqual(400);
		expect(stolen.body.checkoutUrl).toBeUndefined();
	});
});
