import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	isDefinitiveRejection,
	type PaymentPluginError,
	PaymentProviderError,
} from "../../src/payments/core/errors";
import type { ProviderContext } from "../../src/payments/core/provider";
import type { PaymentCheckoutInput, PaymentMoney } from "../../src/payments/core/types";
import { type TapProvider, tap } from "../../src/payments/providers/tap";

/**
 * Real flows against Tap's sandbox. Skipped unless GCC_PAYMENTS_LIVE=1; the key comes from
 * `.env.local` (TAP_SECRET_KEY) and must be a test key. Tap's public test merchant (599424) is
 * shared with other developers: the suite only reads objects it created itself.
 *
 * Paying a charge needs the hosted page (3DS emulator), so refund flows run only when
 * TAP_LIVE_CAPTURED_CHARGE_ID names a captured SAR charge you paid yourself; each run refunds
 * 0.01 SAR of it. See docs/providers/tap.md for the headless agent-browser recipe.
 */
if (existsSync(".env.local") && typeof process.loadEnvFile === "function") {
	process.loadEnvFile(".env.local");
}

const live = process.env.GCC_PAYMENTS_LIVE === "1";
const liveDescribe = live ? describe : describe.skip;
const capturedChargeId = process.env.TAP_LIVE_CAPTURED_CHARGE_ID;
const refundDescribe = live && capturedChargeId ? describe : describe.skip;

const ctx: ProviderContext = {
	logger: { info: () => {}, warn: () => {}, error: (msg) => console.error(msg) },
};

function provider(): TapProvider {
	const secretKey = process.env.TAP_SECRET_KEY;
	if (!secretKey) throw new Error("TAP_SECRET_KEY is required");
	if (!secretKey.startsWith("sk_test_")) throw new Error("live Tap tests only run with a test key");
	return tap({ secretKey, timeoutMs: 30_000 });
}

function input(
	totalAmount: PaymentMoney,
	overrides: Partial<PaymentCheckoutInput> = {},
): PaymentCheckoutInput {
	const reference = `gccpay-live-${randomUUID().slice(0, 18)}`;
	return {
		orderReferenceId: reference,
		description: "gcc-payments tap live test",
		totalAmount,
		customer: {
			firstName: "Test",
			lastName: "User",
			email: "test@example.com",
			phone: "+966500000001",
		},
		idempotencyKey: `${reference}-idem`,
		metadata: { orderReferenceId: reference },
		expiresInMinutes: 5,
		urls: {
			return: "https://example.com/return/tap?token=live-test",
			cancel: "https://example.com/return/tap?token=live-test",
			notification: "https://example.com/webhooks/tap",
		},
		...overrides,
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

liveDescribe("Tap sandbox (live)", { timeout: 60_000 }, () => {
	it("creates a SAR checkout and reads it back with GET /v2/charges/:id", async () => {
		const tapProvider = provider();
		const checkout = input({ amount: "10.50", currency: "SAR" }, { locale: "ar" });
		const result = await tapProvider.createCheckout(checkout, ctx);
		expect(result.providerOrderId).toMatch(/^chg_/);
		expect(result.status).toBe("new");
		const checkoutUrl = result.checkoutUrl;
		if (!checkoutUrl) throw new Error("a new checkout must hand out its hosted page");
		expect(new URL(checkoutUrl).searchParams.get("language")).toBe("ar");
		expect(result.expiresAt).toBeDefined();
		const state = await tapProvider.fetchOrder(result.providerOrderId, ctx);
		expect(state).toMatchObject({
			providerOrderId: result.providerOrderId,
			orderReferenceId: checkout.orderReferenceId,
			status: "new",
			totalAmount: { amount: "10.50", currency: "SAR" },
			capturedAmountMinor: 0,
			checkoutUrl,
			expiresAt: result.expiresAt,
		});
	});

	it("reads Tap's 1251, 1249 and 1250 'not found' answers as empty lists", async () => {
		const tapProvider = provider();
		const checkout = await tapProvider.createCheckout(
			input({ amount: "1.00", currency: "SAR" }),
			ctx,
		);
		const refunds = await tapProvider.client.listRefunds({
			charges: [checkout.providerOrderId],
			limit: 50,
		});
		expect(refunds.refunds).toEqual([]);
		const charges = await tapProvider.client.listCharges({
			charges: ["chg_doesnotexist000"],
			limit: 50,
		});
		expect(charges.charges).toEqual([]);
		// No authorization was created in January 2001, so Tap answers 1250.
		const authorizes = await tapProvider.client.listAuthorizes({
			period: { date: { from: Date.UTC(2001, 0, 1), to: Date.UTC(2001, 0, 30) } },
			limit: 5,
		});
		expect(authorizes.authorizes).toEqual([]);
		const lookup = await tapProvider.findRefund(
			checkout.providerOrderId,
			{ idempotencyKey: `${checkout.providerOrderId}-none`, amountMinor: 100, currency: "SAR" },
			ctx,
		);
		expect(lookup).toMatchObject({
			status: "inconclusive",
			reason: expect.stringContaining("lag"),
		});
	});

	it("hands out no payer URL for a KNET charge declined at creation", async () => {
		const tapProvider = provider();
		const checkout = input({ amount: "1.000", currency: "KWD" }, { allowedMethods: ["knet"] });
		const result = await tapProvider.createCheckout(checkout, ctx);
		expect(result.status).toBe("declined");
		expect(result).not.toHaveProperty("checkoutUrl");
		const replay = await tapProvider.createCheckout(checkout, ctx);
		expect(replay).toMatchObject({ providerOrderId: result.providerOrderId, status: "declined" });
		expect(replay).not.toHaveProperty("checkoutUrl");
	});

	it("creates a 3-decimal KWD checkout with the exact amount", async () => {
		const tapProvider = provider();
		const result = await tapProvider.createCheckout(
			input({ amount: "1.234", currency: "KWD" }),
			ctx,
		);
		const state = await tapProvider.fetchOrder(result.providerOrderId, ctx);
		expect(state.totalAmount).toEqual({ amount: "1.234", currency: "KWD" });
	});

	it("replays the same idempotency key to the same charge, and refuses a changed body", async () => {
		const tapProvider = provider();
		const checkout = input({ amount: "2.00", currency: "SAR" });
		const first = await tapProvider.createCheckout(checkout, ctx);
		const replay = await tapProvider.createCheckout(checkout, ctx);
		expect(replay.providerOrderId).toBe(first.providerOrderId);
		const changed = await rejection(
			tapProvider.createCheckout(
				{ ...checkout, totalAmount: { amount: "3.00", currency: "SAR" } },
				ctx,
			),
		);
		expect(changed).toBeInstanceOf(PaymentProviderError);
		expect((changed as PaymentProviderError).message).toContain("identity mismatch");
	});

	it("restricts the hosted page to one method's source", async () => {
		const tapProvider = provider();
		const result = await tapProvider.createCheckout(
			input({ amount: "1.00", currency: "SAR" }, { allowedMethods: ["mada"] }),
			ctx,
		);
		const state = await tapProvider.fetchOrder(result.providerOrderId, ctx);
		expect((state.raw as { source?: { id?: string } }).source?.id).toBe("src_sa.mada");
		const multi = await rejection(
			tapProvider.createCheckout(
				input({ amount: "1.00", currency: "SAR" }, { allowedMethods: ["card", "mada"] }),
				ctx,
			),
		);
		expect((multi as PaymentPluginError).code).toBe("ALLOWED_METHODS_NOT_ENFORCEABLE");
	});

	it("maps unknown charge and refund IDs to ORDER_NOT_FOUND", async () => {
		const tapProvider = provider();
		const charge = (await rejection(
			tapProvider.fetchOrder("chg_doesnotexist000", ctx),
		)) as PaymentPluginError;
		expect(charge.code).toBe("ORDER_NOT_FOUND");
		const refund = (await rejection(
			tapProvider.fetchRefund("chg_doesnotexist000", "re_doesnotexist000", ctx),
		)) as PaymentPluginError;
		expect(refund.code).toBe("ORDER_NOT_FOUND");
	});

	it("gets a definitive refusal when refunding an unpaid charge", async () => {
		const tapProvider = provider();
		const checkout = await tapProvider.createCheckout(
			input({ amount: "1.00", currency: "SAR" }),
			ctx,
		);
		const error = await rejection(
			tapProvider.refund(
				checkout.providerOrderId,
				{
					totalAmount: { amount: "1.00", currency: "SAR" },
					idempotencyKey: `${checkout.providerOrderId}-rf`,
				},
				ctx,
			),
		);
		expect(isDefinitiveRejection(error)).toBe(true);
	});
});

refundDescribe(
	"Tap sandbox refunds (live, needs TAP_LIVE_CAPTURED_CHARGE_ID)",
	{ timeout: 60_000 },
	() => {
		const chargeId = capturedChargeId ?? "";

		it("refunds 0.01, reads it back, and sees it on the charge", async () => {
			const tapProvider = provider();
			const before = await tapProvider.fetchOrder(chargeId, ctx);
			const key = `gccpay-live-rf-${randomUUID().slice(0, 18)}`;
			const result = await tapProvider.refund(
				chargeId,
				{
					totalAmount: { amount: "0.01", currency: before.totalAmount.currency },
					merchantRefundId: key,
					idempotencyKey: key,
					notificationUrl: "https://example.com/webhooks/tap",
				},
				ctx,
			);
			expect(result.refundId).toMatch(/^re_/);
			expect(["succeeded", "pending"]).toContain(result.state);
			const operation = await tapProvider.fetchRefund(chargeId, result.refundId, ctx);
			expect(operation).toMatchObject({ id: result.refundId, amountMinor: 1, reference: key });
			const after = await tapProvider.fetchOrder(chargeId, ctx);
			expect(after.operations?.some((op) => op.id === result.refundId)).toBe(true);
		});

		it("maps a refund above the remaining amount to REFUND_EXCEEDS_CAPTURED", async () => {
			const tapProvider = provider();
			const state = await tapProvider.fetchOrder(chargeId, ctx);
			const error = (await rejection(
				tapProvider.refund(
					chargeId,
					{
						totalAmount: { amount: "100000.00", currency: state.totalAmount.currency },
						idempotencyKey: `gccpay-live-rf-${randomUUID()}`,
					},
					ctx,
				),
			)) as PaymentPluginError;
			expect(error.code).toBe("REFUND_EXCEEDS_CAPTURED");
			expect(error.rejected).toBe(true);
		});
	},
);
