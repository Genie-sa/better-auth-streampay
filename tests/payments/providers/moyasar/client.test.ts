import { describe, expect, it, vi } from "vitest";
import {
	isDefinitiveRejection,
	PaymentPluginError,
	PaymentProviderError,
} from "../../../../src/payments/core/errors";
import {
	MOYASAR_DEFAULT_BASE_URL,
	MOYASAR_MINIMUM_AMOUNT_MINOR,
	MoyasarClient,
} from "../../../../src/payments/providers/moyasar";
import { apiBody, apiFixture, BASE_URL, fakeFetch, TEST_SECRET_KEY, timeoutError } from "./helpers";

function makeClient(routes: Parameters<typeof fakeFetch>[0], sleep = vi.fn(async () => {})) {
	const fake = fakeFetch(routes);
	const client = new MoyasarClient({
		secretKey: TEST_SECRET_KEY,
		baseUrl: `${BASE_URL}/`,
		fetch: fake.fetch,
		sleep,
	});
	return { client, fake, sleep };
}

const INVOICE_ID = "928b03f5-5574-48b1-8768-9c6f27f1b825";
const PAYMENT_ID = "efcabf61-bb58-4368-ad05-1b850975f2ac";

async function caught(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

describe("MoyasarClient", () => {
	it("defaults to the single Moyasar host and strips trailing slashes", () => {
		expect(new MoyasarClient({ secretKey: TEST_SECRET_KEY }).baseUrl).toBe(
			MOYASAR_DEFAULT_BASE_URL,
		);
		expect(makeClient([]).client.baseUrl).toBe(BASE_URL);
	});

	it("authenticates with Basic auth, the secret key as user and an empty password", async () => {
		const { client, fake } = makeClient([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: apiBody("invoice-paid") },
		]);
		await client.getInvoice(INVOICE_ID);
		const call = fake.calls[0];
		expect(call?.headers.authorization).toBe(
			`Basic ${Buffer.from(`${TEST_SECRET_KEY}:`).toString("base64")}`,
		);
		expect(call?.headers.accept).toBe("application/json");
		expect(call?.headers["content-type"]).toBeUndefined();
		expect(call?.url).toBe(`${BASE_URL}/v1/invoices/${INVOICE_ID}`);
	});

	it("creates an invoice with a validated JSON body", async () => {
		const { client, fake } = makeClient([
			{ method: "POST", path: "/v1/invoices", status: 201, body: apiBody("invoice-created") },
		]);
		const invoice = await client.createInvoice({
			amount: 1000,
			currency: "SAR",
			description: "GCC fixture order",
			success_url: "https://example.com/return",
			metadata: { gcc_order_reference: "ord_fixture_1" },
		});
		expect(invoice.id).toBe(INVOICE_ID);
		expect(invoice.payments).toEqual([]);
		expect(fake.calls[0]?.headers["content-type"]).toBe("application/json");
		expect(fake.calls[0]?.body).toMatchObject({ amount: 1000, currency: "SAR" });
	});

	it("refuses an invalid request body before sending it", async () => {
		const { client, fake } = makeClient([]);
		const error = await caught(
			client.createInvoice({ amount: 99, currency: "SAR", description: "too small" }),
		);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(isDefinitiveRejection(error)).toBe(true);
		expect(fake.calls).toHaveLength(0);
	});

	it("refuses empty and dot-segment IDs before sending anything", async () => {
		const { client, fake } = makeClient([]);
		for (const id of ["", " ", ".", ".."]) {
			const error = await caught(client.getInvoice(id));
			expect(error).toBeInstanceOf(PaymentPluginError);
			expect((error as PaymentPluginError).code).toBe("INVALID_RESOURCE_ID");
			expect(isDefinitiveRejection(error)).toBe(true);
		}
		expect(fake.calls).toHaveLength(0);
	});

	it("encodes IDs as one path segment", async () => {
		const { client, fake } = makeClient([
			{ method: "GET", path: "/v1/payments/a%2F..%2Fb", body: apiBody("payment-paid") },
		]);
		await client.getPayment("a/../b");
		expect(fake.calls[0]?.path).toBe("/v1/payments/a%2F..%2Fb");
	});

	it("lists invoices with page, status, date and metadata filters", async () => {
		const { client, fake } = makeClient([
			{ method: "GET", path: /^\/v1\/invoices\?/, body: apiBody("invoice-list") },
		]);
		const list = await client.listInvoices({
			page: 2,
			status: "paid",
			createdAfter: "2026-12-01",
			createdBefore: "2026-12-03",
			metadata: { gcc_order_reference: "ord 1&x" },
		});
		expect(list.invoices.length).toBeGreaterThan(0);
		expect(list.invoices[0]?.payments).toBeUndefined();
		const query = new URL(fake.calls[0]?.url ?? "").searchParams;
		expect(query.get("page")).toBe("2");
		expect(query.get("status")).toBe("paid");
		expect(query.get("created[gt]")).toBe("2026-12-01");
		expect(query.get("created[lt]")).toBe("2026-12-03");
		expect(query.get("metadata[gcc_order_reference]")).toBe("ord 1&x");
	});

	it("lists invoices and payments without a query string by default", async () => {
		const { client, fake } = makeClient([
			{ method: "GET", path: "/v1/invoices", body: apiBody("invoice-list") },
			{
				method: "GET",
				path: "/v1/payments",
				body: { payments: [apiBody("payment-paid")], meta: { current_page: 1, next_page: null } },
			},
			{
				method: "GET",
				path: "/v1/payments?page=3&status=paid&metadata%5Bk%5D=v",
				body: { payments: [], meta: { current_page: 3, next_page: null } },
			},
		]);
		await client.listInvoices();
		expect((await client.listPayments()).payments).toHaveLength(1);
		await client.listPayments({ page: 3, status: "paid", metadata: { k: "v" } });
		expect(fake.pending()).toEqual([]);
	});

	it("cancels an invoice with PUT", async () => {
		const { client, fake } = makeClient([
			{
				method: "PUT",
				path: `/v1/invoices/${INVOICE_ID}/cancel`,
				body: apiBody("invoice-canceled"),
			},
		]);
		expect((await client.cancelInvoice(INVOICE_ID)).status).toBe("canceled");
		expect(fake.calls[0]?.body).toBeUndefined();
	});

	it("refunds, voids and captures payments", async () => {
		const { client, fake } = makeClient([
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				body: apiBody("payment-refunded-partial"),
			},
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				body: apiBody("payment-refunded-full"),
			},
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/void`, body: apiBody("payment-voided") },
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/capture`,
				body: apiBody("payment-captured-partial"),
			},
		]);
		expect((await client.refundPayment(PAYMENT_ID, { amount: 300 })).refunded).toBe(300);
		await client.refundPayment(PAYMENT_ID);
		expect((await client.voidPayment(PAYMENT_ID)).status).toBe("voided");
		expect((await client.capturePayment(PAYMENT_ID, { amount: 600 })).captured).toBe(600);
		expect(fake.calls.map((call) => call.body)).toEqual([
			{ amount: 300 },
			{},
			undefined,
			{ amount: 600 },
		]);
	});

	it("maps a refused refund to a rejected error carrying Moyasar's type as providerCode", async () => {
		const refused = apiFixture("refund-again-error");
		const { client } = makeClient([
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				status: refused.status,
				body: refused.body,
			},
		]);
		const error = (await caught(
			client.refundPayment(PAYMENT_ID, { amount: 100 }),
		)) as PaymentProviderError;
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(error).toMatchObject({
			status: 400,
			providerCode: "invalid_request",
			rejected: true,
			message: "Payment is already refunded.",
		});
		expect(error.reportsAlready(["refunded"])).toBe(true);
	});

	it("refuses a refund below Moyasar's recorded minimum (99 minor units) before dispatch", async () => {
		const refused = apiFixture<{ errors: { amount: string[] } }>("refund-below-minimum-error");
		// The recording is the evidence for the refund minimum.
		expect(refused.body.errors.amount).toEqual([
			`The value must be greater than or equal to ${MOYASAR_MINIMUM_AMOUNT_MINOR}.`,
		]);
		const { client, fake } = makeClient([]);
		const error = await caught(client.refundPayment(PAYMENT_ID, { amount: 99 }));
		expect(error).toMatchObject({ rejected: true });
		expect((error as Error).message).toContain("request body failed validation");
		expect(fake.calls).toHaveLength(0);
	});

	it("still maps Moyasar's own below-minimum refusal to a rejection (capture keeps min 1)", async () => {
		const refused = apiFixture("refund-below-minimum-error");
		const { client } = makeClient([
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/capture`,
				status: refused.status,
				body: refused.body,
			},
		]);
		const error = await caught(client.capturePayment(PAYMENT_ID, { amount: 99 }));
		expect(error).toMatchObject({ status: 400, providerCode: "validation_error", rejected: true });
	});

	it("maps a throttled verification resend to a rejection with its type", async () => {
		const throttled = apiFixture("webhook-resend-throttled");
		const { client } = makeClient([
			{
				method: "POST",
				path: "/v1/webhooks/wh_1/resend_verification",
				status: throttled.status,
				body: throttled.body,
			},
		]);
		const error = await caught(client.resendWebhookVerification("wh_1"));
		expect(error).toMatchObject({
			status: 400,
			providerCode: "webhook_verification_throttled",
			rejected: true,
		});
	});

	it.each([
		["invalid_request_error", 400, true, false],
		["authentication_error", 401, true, false],
		["account_inactive_error", 405, true, false],
		["rate_limit_error", 429, false, true],
		["api_connection_error", 503, false, false],
		["api_error", 404, true, false],
		["api_error", 500, false, false],
		["3ds_auth_error", 400, true, false],
		["api_connection_error", 400, false, false],
		["rate_limit_error", 400, false, true],
	] as const)("Moyasar %s under HTTP %i", async (type, status, rejected, rateLimited) => {
		const { client } = makeClient([
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/refund`,
				status,
				body: { type, message: "review" },
			},
		]);
		await expect(client.refundPayment(PAYMENT_ID, { amount: 200 })).rejects.toMatchObject({
			providerCode: type,
			rejected,
			rateLimited,
		});
	});

	it("includes Moyasar's field errors in the message", async () => {
		const invalid = apiFixture("invoice-min-amount-error");
		const { client } = makeClient([
			{ method: "POST", path: "/v1/invoices", status: invalid.status, body: invalid.body },
		]);
		const error = (await caught(
			client.createInvoice({ amount: 100, currency: "SAR", description: "x" }),
		)) as PaymentProviderError;
		expect(error.providerCode).toBe("validation_error");
		expect(error.message).toContain("amount The value must be greater than or equal to 100.");
	});

	it("does not mark a failed GET as a rejection", async () => {
		const notFound = apiFixture("invoice-not-found");
		const { client } = makeClient([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, status: 404, body: notFound.body },
		]);
		const error = (await caught(client.getInvoice(INVOICE_ID))) as PaymentProviderError;
		expect(error).toMatchObject({ status: 404, providerCode: "record_not_found", rejected: false });
	});

	it("retries GETs on 503 but never retries a mutation", async () => {
		const { client, fake, sleep } = makeClient([
			{
				method: "GET",
				path: `/v1/invoices/${INVOICE_ID}`,
				status: 503,
				body: { type: "api_error", message: "maintenance" },
			},
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: apiBody("invoice-paid") },
			{
				method: "POST",
				path: `/v1/payments/${PAYMENT_ID}/void`,
				status: 503,
				body: { type: "api_error", message: "maintenance" },
			},
		]);
		expect((await client.getInvoice(INVOICE_ID)).status).toBe("paid");
		expect(sleep).toHaveBeenCalledTimes(1);
		const error = (await caught(client.voidPayment(PAYMENT_ID))) as PaymentProviderError;
		expect(error.rejected).toBe(false);
		expect(fake.calls.filter((call) => call.method === "POST")).toHaveLength(1);
	});

	it("reports a timed-out mutation as uncertain, not rejected", async () => {
		const { client } = makeClient([
			{ method: "POST", path: `/v1/payments/${PAYMENT_ID}/refund`, error: timeoutError() },
		]);
		const error = (await caught(
			client.refundPayment(PAYMENT_ID, { amount: 100 }),
		)) as PaymentProviderError;
		expect(error.message).toMatch(/timed out/);
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("rejects a response with an unexpected shape", async () => {
		const { client } = makeClient([
			{
				method: "GET",
				path: `/v1/payments/${PAYMENT_ID}`,
				body: { id: PAYMENT_ID, status: "paid" },
			},
		]);
		await expect(client.getPayment(PAYMENT_ID)).rejects.toThrow(/unexpected shape/);
	});

	it("keeps the webhook shared_secret out of a refused request's error and cause", async () => {
		const { client, fake } = makeClient([]);
		const error = await caught(
			client.createWebhook({
				http_method: "post",
				url: "not-a-url",
				shared_secret: "whsec_PLAINTEXT_SECRET",
			}),
		);
		expect(error).toMatchObject({ rejected: true });
		expect(JSON.stringify(error)).not.toContain("whsec_PLAINTEXT_SECRET");
		expect(JSON.stringify((error as Error).cause)).not.toContain("whsec_PLAINTEXT_SECRET");
		expect(fake.calls).toHaveLength(0);
	});

	it("scrubs an invoice of an unexpected shape: return URLs, hosted page and card token", async () => {
		const invoice = apiBody<Record<string, unknown>>("invoice-paid");
		const returnUrl = "https://merchant.example/api/auth/gcc-payments/return/moyasar/RETURN_TOKEN";
		const payments = invoice.payments as Array<Record<string, Record<string, unknown>>>;
		const [payment] = payments;
		if (!payment) throw new Error("fixture changed");
		payment.source = { ...payment.source, token: "token_SAVED_CARD" };
		const broken = {
			...invoice,
			amount: "1000",
			success_url: returnUrl,
			back_url: `${returnUrl}/cancel`,
		};
		const { client } = makeClient([
			{ method: "GET", path: `/v1/invoices/${INVOICE_ID}`, body: broken },
		]);
		const error = await caught(client.getInvoice(INVOICE_ID));
		expect((error as Error).message).toContain("unexpected shape");
		for (const text of [JSON.stringify(error), JSON.stringify((error as Error).cause)]) {
			for (const secret of ["RETURN_TOKEN", "token_SAVED_CARD", String(invoice.url)]) {
				expect(text).not.toContain(secret);
			}
		}
	});

	it("scrubs a refused answer that echoes the invoice it refused", async () => {
		const { client } = makeClient([
			{
				method: "POST",
				path: "/v1/invoices",
				status: 400,
				body: {
					type: "validation_error",
					message: "Data validation failed",
					errors: { success_url: ["is invalid"] },
					invoice: { success_url: "https://merchant.example/return/RETURN_TOKEN" },
				},
			},
		]);
		const error = (await caught(
			client.createInvoice({
				amount: 1000,
				currency: "SAR",
				description: "x",
				success_url: "https://merchant.example/return/RETURN_TOKEN",
			}),
		)) as PaymentProviderError;
		expect(error.message).toContain("success_url is invalid");
		expect(JSON.stringify(error)).not.toContain("RETURN_TOKEN");
		expect(JSON.stringify(error.cause ?? null)).not.toContain("RETURN_TOKEN");
	});

	it("tolerates fields it does not know", async () => {
		const body = { ...apiBody<Record<string, unknown>>("payment-paid"), brand_new_field: { x: 1 } };
		const { client } = makeClient([{ method: "GET", path: `/v1/payments/${PAYMENT_ID}`, body }]);
		expect((await client.getPayment(PAYMENT_ID)).id).toBe(PAYMENT_ID);
	});

	it("manages webhooks", async () => {
		const id = "fce22ac1-fb01-4d7f-b7f8-77a80cfb2d67";
		const { client, fake } = makeClient([
			{ method: "POST", path: "/v1/webhooks", body: apiBody("webhook-created") },
			{ method: "GET", path: "/v1/webhooks", body: apiBody("webhook-list") },
			{ method: "GET", path: `/v1/webhooks/${id}`, body: apiBody("webhook-verify-ok") },
			{ method: "POST", path: `/v1/webhooks/${id}/verify`, body: apiBody("webhook-verify-ok") },
			{ method: "POST", path: `/v1/webhooks/${id}/resend_verification`, body: { message: "sent" } },
			{ method: "DELETE", path: `/v1/webhooks/${id}`, body: apiBody("webhook-deleted") },
			{
				method: "GET",
				path: "/v1/webhooks/available_events",
				body: { events: ["payment_paid", "invoice_expired"] },
			},
		]);
		const created = await client.createWebhook({
			http_method: "post",
			url: "https://merchant.example/moyasar",
			shared_secret: "s3cret",
			events: [],
		});
		expect(created.verified).toBe(false);
		expect((await client.listWebhooks()).webhooks).toHaveLength(1);
		expect((await client.getWebhook(id)).verified).toBe(true);
		expect((await client.verifyWebhookEndpoint(id, "482913")).verified).toBe(true);
		await client.resendWebhookVerification(id);
		await client.deleteWebhook(id);
		expect(await client.listAvailableWebhookEvents()).toEqual(["payment_paid", "invoice_expired"]);
		expect(fake.calls[3]?.body).toEqual({ code: "482913" });
		expect(fake.pending()).toEqual([]);
	});

	it("accepts a webhook delete answered with an empty body", async () => {
		const { client, fake } = makeClient([{ method: "DELETE", path: "/v1/webhooks/wh" }]);
		await expect(client.deleteWebhook("wh")).resolves.toBeUndefined();
		expect(fake.pending()).toEqual([]);
	});

	it("maps a wrong verification code to webhook_verification_invalid", async () => {
		const wrong = apiFixture("webhook-verify-wrong");
		const { client } = makeClient([
			{ method: "POST", path: "/v1/webhooks/wh/verify", status: wrong.status, body: wrong.body },
		]);
		await expect(client.verifyWebhookEndpoint("wh", "000000")).rejects.toMatchObject({
			providerCode: "webhook_verification_invalid",
			rejected: true,
		});
	});

	it("keeps an oversized verification code out of the error body, local or echoed", async () => {
		const code = `LEAK${"9".repeat(80)}`;
		const local = makeClient([]);
		const refused = (await caught(
			local.client.verifyWebhookEndpoint("wh", code),
		)) as PaymentProviderError;
		expect(refused.rejected).toBe(true);
		expect(local.fake.calls).toHaveLength(0);
		expect(refused.body).toEqual({});
		expect(JSON.stringify(refused)).not.toContain("LEAK");

		const echoed = makeClient([
			{
				method: "POST",
				path: "/v1/webhooks/wh/verify",
				status: 400,
				body: { type: "webhook_verification_invalid", message: "Invalid code", code: "482913" },
			},
		]);
		const error = (await caught(
			echoed.client.verifyWebhookEndpoint("wh", "482913"),
		)) as PaymentProviderError;
		expect(error.providerCode).toBe("webhook_verification_invalid");
		expect(JSON.stringify(error.body)).not.toContain("482913");
		expect(error.message).not.toContain("482913");
	});

	it("refuses an empty or oversized verification code locally, and leaves the format to Moyasar", async () => {
		const { client, fake } = makeClient([]);
		for (const code of ["", "9".repeat(65)]) {
			await expect(client.verifyWebhookEndpoint("wh", code)).rejects.toMatchObject({
				rejected: true,
			});
		}
		expect(fake.calls).toHaveLength(0);
	});
});
