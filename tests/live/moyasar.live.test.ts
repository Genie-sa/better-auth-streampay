import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isDefinitiveRejection } from "../../src/payments/core/errors";
import type { ProviderContext } from "../../src/payments/core/provider";
import type { PaymentCheckoutInput } from "../../src/payments/core/types";
import {
	ensureMoyasarWebhook,
	MOYASAR_ORDER_WEBHOOK_EVENTS,
	type MoyasarProvider,
	moyasar,
} from "../../src/payments/providers/moyasar";

/**
 * Real flows against the Moyasar test entity. Skipped unless GCC_PAYMENTS_LIVE=1; keys come from
 * `.env.local` (MOYASAR_SECRET_KEY, MOYASAR_PUBLISHABLE_KEY, MOYASAR_WEBHOOK_SECRET). Test keys
 * only: the suite refuses to run with a live key. It creates invoices and test payments. The only
 * webhooks it touches are ones it creates for a throwaway URL, and it deletes them; the account's
 * own webhooks are never modified.
 */
if (existsSync(".env.local") && typeof process.loadEnvFile === "function") {
	process.loadEnvFile(".env.local");
}

const live = process.env.GCC_PAYMENTS_LIVE === "1";
const liveDescribe = live ? describe : describe.skip;
const API = "https://api.moyasar.com";
const TEST_CARD = {
	type: "creditcard",
	number: "4111111111111111",
	month: "12",
	year: "2030",
	cvc: "123",
	name: "Test User",
};

const ctx: ProviderContext = {
	logger: { info: () => {}, warn: () => {}, error: (msg) => console.error(msg) },
};

function config(): { secretKey: string; publishableKey: string; webhookSecret: string } {
	const secretKey = process.env.MOYASAR_SECRET_KEY;
	const publishableKey = process.env.MOYASAR_PUBLISHABLE_KEY;
	const webhookSecret = process.env.MOYASAR_WEBHOOK_SECRET;
	if (!secretKey || !publishableKey || !webhookSecret) {
		throw new Error(
			"MOYASAR_SECRET_KEY, MOYASAR_PUBLISHABLE_KEY and MOYASAR_WEBHOOK_SECRET are required",
		);
	}
	if (!secretKey.startsWith("sk_test_") || !publishableKey.startsWith("pk_test_")) {
		throw new Error("live Moyasar tests only run with test keys");
	}
	return { secretKey, publishableKey, webhookSecret };
}

function provider(): MoyasarProvider {
	const { secretKey, publishableKey, webhookSecret } = config();
	return moyasar({ secretKey, publishableKey, webhookSecret });
}

let sequence = 0;
function input(amount: string): PaymentCheckoutInput {
	sequence += 1;
	const reference = `live_${Date.now().toString(36)}_${sequence}`;
	return {
		orderReferenceId: reference,
		description: `gcc-payments live test ${reference}`,
		totalAmount: { amount, currency: "SAR" },
		idempotencyKey: `${reference}:key`,
		expiresInMinutes: 60,
		urls: {
			return: `https://merchant.example/return?ref=${reference}`,
			cancel: `https://merchant.example/return?ref=${reference}&cancel=1`,
			notification: "https://merchant.example/webhooks/moyasar",
		},
	};
}

type AuthResult = "AUTHENTICATED" | "UNAUTHENTICATED";

/** Sends a refund straight to Moyasar, past the client's own validation. */
async function rawRefund(
	paymentId: string,
	amount: number,
): Promise<{ status: number; body: unknown }> {
	const { secretKey } = config();
	const res = await fetch(`${API}/v1/payments/${encodeURIComponent(paymentId)}/refund`, {
		method: "POST",
		headers: {
			authorization: `Basic ${Buffer.from(`${secretKey}:`).toString("base64")}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({ amount }),
	});
	return { status: res.status, body: await res.json().catch(() => null) };
}

/**
 * Drives the sandbox's "ACS Emulator for 3DS V2" with plain form posts, the same requests the page
 * makes in a browser: prepare → authenticate (device info) → acs_emulator (creq) → set_auth_result
 * → acs_return.
 */
async function complete3ds(transactionUrl: string, result: AuthResult): Promise<void> {
	const cookies = new Map<string, string>();
	const send = async (url: string, form?: Record<string, string>): Promise<string> => {
		const res = await fetch(url, {
			method: form ? "POST" : "GET",
			headers: {
				...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
				...(cookies.size > 0
					? { Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; ") }
					: {}),
			},
			...(form ? { body: new URLSearchParams(form).toString() } : {}),
			redirect: "follow",
		});
		for (const cookie of res.headers.getSetCookie()) {
			const [pair] = cookie.split(";");
			const [key, ...rest] = (pair ?? "").split("=");
			if (key) cookies.set(key.trim(), rest.join("="));
		}
		return res.text();
	};
	const action = (html: string): string => {
		const match = /<form[^>]*action="([^"]+)"/i.exec(html);
		if (!match?.[1]) throw new Error("3DS emulator page has no form");
		return new URL(match[1], API).toString();
	};
	const prepare = await send(transactionUrl);
	const challenge = await send(action(prepare), {
		color_depth: "24",
		js_enabled: "true",
		language: "en-US",
		screen_height: "900",
		screen_width: "1440",
		time_zone: "0",
	});
	const creq = /name="creq" value="([^"]+)"/.exec(challenge)?.[1];
	if (!creq) throw new Error("3DS emulator did not return a creq");
	const emulator = await send(action(challenge), { creq });
	const done = await send(action(emulator), { auth_result: result });
	await send(action(done), {});
}

/** Pays an invoice the way the hosted page would: a publishable-key card payment plus 3DS. */
async function payInvoice(
	invoiceId: string,
	amountMinor: number,
	result: AuthResult,
): Promise<string> {
	const { publishableKey } = config();
	const res = await fetch(`${API}/v1/payments`, {
		method: "POST",
		headers: {
			Authorization: `Basic ${Buffer.from(`${publishableKey}:`).toString("base64")}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			amount: amountMinor,
			currency: "SAR",
			description: "gcc-payments live test",
			invoice_id: invoiceId,
			callback_url: "https://merchant.example/payment-return",
			source: TEST_CARD,
		}),
	});
	const payment = (await res.json()) as { id: string; source?: { transaction_url?: string } };
	const url = payment.source?.transaction_url;
	if (!url) throw new Error(`payment did not start 3DS (HTTP ${res.status})`);
	await complete3ds(url, result);
	return payment.id;
}

liveDescribe("Moyasar sandbox", () => {
	it("creates a checkout, recovers it by reference, and survives a failed attempt before paying", async () => {
		const moyasarProvider = provider();
		const checkout = input("12.00");
		const created = await moyasarProvider.createCheckout(checkout, ctx);
		expect(created.status).toBe("new");
		expect(created.checkoutUrl).toContain(created.providerOrderId);

		const fresh = await moyasarProvider.fetchOrder(created.providerOrderId, ctx);
		expect(fresh).toMatchObject({
			status: "new",
			orderReferenceId: checkout.orderReferenceId,
			requestKey: checkout.idempotencyKey,
			totalAmount: { amount: "12.00", currency: "SAR" },
		});
		expect(fresh.checkoutUrl).toContain(created.providerOrderId);
		// raw never carries the return URLs (they hold the engine's return token in real use).
		expect(JSON.stringify(fresh.raw)).not.toContain("merchant.example/return");

		const found = await moyasarProvider.findCheckoutsByReference?.(checkout.orderReferenceId, ctx);
		expect(found?.map((state) => state.providerOrderId)).toEqual([created.providerOrderId]);

		// A second attempt of the same order: the request key tells the two apart server-side.
		const second = await moyasarProvider.createCheckout(
			{ ...checkout, idempotencyKey: `${checkout.idempotencyKey}:2` },
			ctx,
		);
		const findByKey = moyasarProvider.findCheckoutsByReference as (
			reference: string,
			context: ProviderContext,
			options: { idempotencyKey: string },
		) => Promise<{ providerOrderId: string; requestKey?: string }[]>;
		const byFirstKey = await findByKey(checkout.orderReferenceId, ctx, {
			idempotencyKey: checkout.idempotencyKey,
		});
		expect(byFirstKey.map((state) => state.providerOrderId)).toEqual([created.providerOrderId]);
		const bySecondKey = await findByKey(checkout.orderReferenceId, ctx, {
			idempotencyKey: `${checkout.idempotencyKey}:2`,
		});
		expect(bySecondKey.map((state) => state.providerOrderId)).toEqual([second.providerOrderId]);
		await moyasarProvider.cancelCheckout?.(second.providerOrderId, ctx);

		const failedId = await payInvoice(created.providerOrderId, 1200, "UNAUTHENTICATED");
		const afterFailure = await moyasarProvider.fetchOrder(created.providerOrderId, ctx);
		expect(afterFailure.status).toBe("new");
		expect(afterFailure.failureReason).toBeTruthy();
		expect(afterFailure.attempts).toEqual([
			expect.objectContaining({ id: failedId, status: "failed" }),
		]);

		const paidId = await payInvoice(created.providerOrderId, 1200, "AUTHENTICATED");
		const paid = await moyasarProvider.fetchOrder(created.providerOrderId, ctx);
		expect(paid).toMatchObject({
			status: "fully_captured",
			capturedAmountMinor: 1200,
			providerPaymentId: paidId,
			paymentMethod: { method: "card", last4: "1111" },
			operations: [{ id: paidId, kind: "captured", amountMinor: 1200, currency: "SAR" }],
		});
		expect(paid.attempts?.map((attempt) => attempt.id)).toEqual([failedId, paidId]);
		expect(paid.checkoutUrl).toBeUndefined();

		// A paid invoice can no longer be cancelled.
		const cancelError = await moyasarProvider
			.cancelCheckout?.(created.providerOrderId, ctx)
			.catch((error: unknown) => error);
		expect(isDefinitiveRejection(cancelError)).toBe(true);
	}, 90_000);

	it("refunds part of a payment once and refuses the second refund", async () => {
		const moyasarProvider = provider();
		const created = await moyasarProvider.createCheckout(input("10.00"), ctx);
		const paymentId = await payInvoice(created.providerOrderId, 1000, "AUTHENTICATED");

		// The 100 minor-unit refund minimum: refused locally, and by Moyasar itself.
		await expect(
			moyasarProvider.refund(
				created.providerOrderId,
				{ totalAmount: { amount: "0.99", currency: "SAR" }, idempotencyKey: "live-refund-min" },
				ctx,
			),
		).rejects.toMatchObject({ code: "AMOUNT_BELOW_MINIMUM", rejected: true });
		// The client refuses it before sending, so the raw call below is what proves Moyasar's own rule.
		await expect(
			moyasarProvider.client.refundPayment(paymentId, { amount: 99 }),
		).rejects.toMatchObject({ rejected: true });
		const raw = await rawRefund(paymentId, 99);
		expect(raw.status).toBe(400);
		expect(raw.body).toMatchObject({ type: "validation_error" });
		expect(
			await moyasarProvider.findRefund?.(
				created.providerOrderId,
				{ idempotencyKey: "live-refund-1", amountMinor: 300, currency: "SAR" },
				ctx,
			),
		).toEqual({ status: "absent" });

		const refund = await moyasarProvider.refund(
			created.providerOrderId,
			{ totalAmount: { amount: "3.00", currency: "SAR" }, idempotencyKey: "live-refund-1" },
			ctx,
		);
		expect(refund).toMatchObject({
			refundId: `${paymentId}:refund`,
			amountMinor: 300,
			state: "succeeded",
		});

		const state = await moyasarProvider.fetchOrder(created.providerOrderId, ctx);
		expect(state).toMatchObject({
			status: "partially_refunded",
			refundedAmountMinor: 300,
			closed: true,
		});
		expect(state.operations?.map((operation) => operation.id)).toEqual([
			paymentId,
			`${paymentId}:refund`,
		]);

		const settled = await moyasarProvider.fetchRefund?.(
			created.providerOrderId,
			refund.refundId,
			ctx,
		);
		expect(settled).toMatchObject({ state: "succeeded", amountMinor: 300 });
		expect(
			await moyasarProvider.findRefund?.(
				created.providerOrderId,
				{ idempotencyKey: "live-refund-1", amountMinor: 300, currency: "SAR" },
				ctx,
			),
		).toMatchObject({
			status: "found",
			operation: { id: `${paymentId}:refund`, amountMinor: 300 },
		});
		// The one refund is used, for another amount: never "absent", so nothing is released or resent.
		expect(
			await moyasarProvider.findRefund?.(
				created.providerOrderId,
				{ idempotencyKey: "live-refund-x", amountMinor: 400, currency: "SAR" },
				ctx,
			),
		).toMatchObject({ status: "inconclusive" });

		await expect(
			moyasarProvider.refund(
				created.providerOrderId,
				{ totalAmount: { amount: "1.00", currency: "SAR" }, idempotencyKey: "live-refund-2" },
				ctx,
			),
		).rejects.toMatchObject({ code: "REFUND_LIMIT_REACHED", rejected: true });

		// Moyasar itself refuses it too, with the refusal the adapter maps.
		await expect(
			moyasarProvider.client.refundPayment(paymentId, { amount: 100 }),
		).rejects.toMatchObject({
			status: 400,
			providerCode: "invalid_request",
			message: "Payment is already refunded.",
		});
	}, 90_000);

	it("voids a paid payment idempotently", async () => {
		const moyasarProvider = provider();
		const created = await moyasarProvider.createCheckout(input("8.00"), ctx);
		const paymentId = await payInvoice(created.providerOrderId, 800, "AUTHENTICATED");
		const voided = await moyasarProvider.voidPayment?.(
			created.providerOrderId,
			{ idempotencyKey: "v1" },
			ctx,
		);
		expect(voided).toMatchObject({
			status: "voided",
			voidId: `${paymentId}:void`,
			amountMinor: 800,
		});
		const again = await moyasarProvider.voidPayment?.(
			created.providerOrderId,
			{ idempotencyKey: "v2" },
			ctx,
		);
		expect(again).toMatchObject({ status: "voided", voidId: `${paymentId}:void` });
		const state = await moyasarProvider.fetchOrder(created.providerOrderId, ctx);
		// The void alone: no synthetic capture, so the engine never fires onCaptured from it.
		expect(state).toMatchObject({
			status: "voided",
			closed: true,
			capturedAmountMinor: 0,
			voidedAmountMinor: 800,
			operations: [{ id: `${paymentId}:void`, kind: "voided", amountMinor: 800 }],
		});
	}, 90_000);

	it("cancels an unpaid checkout idempotently", async () => {
		const moyasarProvider = provider();
		const created = await moyasarProvider.createCheckout(input("5.00"), ctx);
		expect((await moyasarProvider.cancelCheckout?.(created.providerOrderId, ctx))?.status).toBe(
			"canceled",
		);
		expect((await moyasarProvider.cancelCheckout?.(created.providerOrderId, ctx))?.status).toBe(
			"canceled",
		);
		expect((await moyasarProvider.fetchOrder(created.providerOrderId, ctx)).status).toBe(
			"canceled",
		);
	}, 60_000);

	it("keeps the payer's Arabic page on a fresh read and a recovery by reference", async () => {
		const moyasarProvider = provider();
		const checkout = { ...input("5.00"), locale: "ar" as const };
		const created = await moyasarProvider.createCheckout(checkout, ctx);
		expect(new URL(created.checkoutUrl ?? "").searchParams.get("lang")).toBe("ar");
		const fresh = await moyasarProvider.fetchOrder(created.providerOrderId, ctx);
		expect(new URL(fresh.checkoutUrl ?? "").searchParams.get("lang")).toBe("ar");
		const [found] =
			(await moyasarProvider.findCheckoutsByReference?.(checkout.orderReferenceId, ctx)) ?? [];
		expect(new URL(found?.checkoutUrl ?? "").searchParams.get("lang")).toBe("ar");
		await moyasarProvider.cancelCheckout?.(created.providerOrderId, ctx);
	}, 60_000);

	it("rejects a checkout below the minimum before calling Moyasar", async () => {
		await expect(provider().createCheckout(input("0.99"), ctx)).rejects.toMatchObject({
			code: "AMOUNT_BELOW_MINIMUM",
			rejected: true,
		});
	});

	it("ensureWebhook: create, no early resend, throttle, and create-before-delete on a throwaway URL", async () => {
		const client = provider().client;
		// Moyasar refuses example.com as "not a valid public domain"; this host is accepted, and the
		// unanswered verification event goes nowhere that stores it.
		const url = `https://www.google.com/gcc-payments-live-${Date.now().toString(36)}`;
		const sharedSecret = `whsec_probe_${randomBytes(12).toString("hex")}`;
		try {
			const first = await ensureMoyasarWebhook({
				url,
				sharedSecret,
				client,
				events: ["payment_paid"],
			});
			expect(first).toMatchObject({ action: "created", webhook: { verified: false } });

			// Younger than a minute: reused without asking for a code Moyasar would refuse.
			const again = await ensureMoyasarWebhook({
				url,
				sharedSecret,
				client,
				events: ["payment_paid"],
			});
			expect(again).toMatchObject({
				action: "reused",
				verificationResent: false,
				webhook: { id: first.webhook.id },
			});
			await expect(client.resendWebhookVerification(first.webhook.id)).rejects.toMatchObject({
				providerCode: "webhook_verification_throttled",
			});

			// Needs more events: the replacement is created next to the old one, which stays until the
			// replacement is verified (it never is here).
			const replaced = await ensureMoyasarWebhook({
				url,
				sharedSecret,
				client,
				events: ["payment_paid", "payment_refunded"],
				verificationTimeoutMs: 0,
			});
			expect(replaced).toMatchObject({ action: "recreated", retained: [first.webhook.id] });
			const sameUrl = (await client.listWebhooks()).webhooks.filter(
				(webhook) => webhook.url === url,
			);
			expect(sameUrl.map((webhook) => webhook.id).sort()).toEqual(
				[first.webhook.id, replaced.webhook.id].sort(),
			);
		} finally {
			for (const webhook of (await client.listWebhooks()).webhooks) {
				if (webhook.url === url) await client.deleteWebhook(webhook.id);
			}
		}
	}, 60_000);

	it("offers every webhook event the engine subscribes to (read-only)", async () => {
		const events = await provider().client.listAvailableWebhookEvents();
		for (const event of MOYASAR_ORDER_WEBHOOK_EVENTS) expect(events).toContain(event);
		const webhooks = await provider().client.listWebhooks();
		expect(Array.isArray(webhooks.webhooks)).toBe(true);
	});
});
