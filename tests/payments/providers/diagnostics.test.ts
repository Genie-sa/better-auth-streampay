import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	discrepancyIds,
	isDefinitiveRejection,
	isPaymentPluginError,
	isProviderValidationError,
	isRefundNotFound,
	observedOrderOf,
	PaymentPluginError,
	PaymentProviderError,
	ProviderValidationError,
	recognisedErrorName,
	refundNotFound,
	rejectedBeforeDispatch,
	withObservedOrder,
} from "../../../src/payments/core/errors";
import type { PaymentOrderState } from "../../../src/payments/core/types";
import {
	boundedError,
	isCredentialFieldName,
	requestProviderJson,
	scrubDiagnosticDeep,
	scrubDiagnosticText,
	validationCause,
} from "../../../src/payments/providers/http";
import { type MoyasarPayment, moyasar } from "../../../src/payments/providers/moyasar";
import {
	fromMoyasarInvoice,
	MOYASAR_ORDER_REFERENCE_KEY,
	moyasarToCanonicalEvents,
	moyasarWebhookProjection,
	sanitizeMoyasarWebhookPayload,
	scrubMoyasarDiagnostic,
	scrubMoyasarRaw,
} from "../../../src/payments/providers/moyasar/adapter";
import { MoyasarClient } from "../../../src/payments/providers/moyasar/client";
import { verifyMoyasarWebhook } from "../../../src/payments/providers/moyasar/webhook";
import { fromTapCharge, toTapCanonicalEvents } from "../../../src/payments/providers/tap/adapter";
import { TapClient } from "../../../src/payments/providers/tap/client";
import type { TapCharge } from "../../../src/payments/providers/tap/types";
import {
	sanitizeTapPayload,
	tapWebhookProjection,
	verifyTapWebhook,
} from "../../../src/payments/providers/tap/webhook";
import { makeInstance } from "../_harness";
import { moyasarApi } from "../_moyasar-api";
import { tapApi } from "../_tap-api";
import {
	BASE_URL,
	createdInvoiceBody,
	type FakeRoute as FakeMoyasarRoute,
	FIXTURE_WEBHOOK_SECRET,
	fakeFetch,
	invoiceFixture,
	checkoutInput as moyasarCheckoutInput,
	moyasarReplies,
	route,
	silentContext,
	TEST_SECRET_KEY,
	webhookFixture,
	webhookRequest,
} from "./moyasar/helpers";
import {
	chargeFixture,
	checkoutInput,
	fixtureClock,
	logs,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	tapAdapter,
	tapError,
	fakeFetch as tapFakeFetch,
	webhookFixture as tapWebhookFixture,
	webhookRequest as tapWebhookRequest,
} from "./tap/helpers";

const ctx = silentContext();
const captured = () => chargeFixture("charge-captured-sar");
const charge = { ...captured(), refunds: { refund: [] } };
const sar = (amount: string) => ({ currency: "SAR" as const, amount });
const order = { providerOrderId: "chg_x" } as PaymentOrderState;
const scrub = (text: string) => scrubDiagnosticDeep(text) as string;
const refunded = invoiceFixture("invoice-refunded-partial");
const payment = refunded.payments?.[0] as MoyasarPayment;
const paid = invoiceFixture("invoice-paid");
const paidPayment = paid.payments?.[0] as MoyasarPayment;
const refundBody = { charge_id: "chg_fixture", amount: 2, currency: "SAR", reason: "requested" };
const tapClient = (fetch: typeof globalThis.fetch) =>
	new TapClient({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch });
const moyasarClient = (fetch: typeof globalThis.fetch) =>
	new MoyasarClient({ secretKey: TEST_SECRET_KEY, baseUrl: BASE_URL, fetch });

function moy(routes: FakeMoyasarRoute[]) {
	const api = fakeFetch(routes);
	const provider = moyasar({
		secretKey: TEST_SECRET_KEY,
		webhookSecret: "fixture-only",
		fetch: api.fetch,
	});
	return { api, provider };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

function thrown(run: () => unknown): PaymentProviderError {
	try {
		run();
	} catch (error) {
		return error as PaymentProviderError;
	}
	throw new Error("expected a throw");
}

/** The failed-attempt invoice, mapped after its payment's processor message is set. */
function failedWith(message: string) {
	const invoice = invoiceFixture("invoice-after-failed-attempt");
	const source = invoice.payments?.[0]?.source;
	if (source) source.message = message;
	return fromMoyasarInvoice(invoice);
}

describe("rejectedBeforeDispatch", () => {
	it("keeps a throttled preparatory read's status, code and rate-limit flag", () => {
		const read = new PaymentProviderError("moyasar", "slow down", {
			status: 429,
			providerCode: "rate_limit_error",
			rateLimited: true,
		});
		const error = rejectedBeforeDispatch("moyasar", read);
		expect(error).toMatchObject({
			status: 429,
			providerCode: "rate_limit_error",
			rateLimited: true,
			rejected: true,
			cause: read,
		});
		expect(isDefinitiveRejection(error)).toBe(true);
	});

	it("marks a plain local failure rejected and not throttled", () => {
		const error = rejectedBeforeDispatch("tap", new TypeError("bad input"));
		expect(error).toMatchObject({ message: "bad input", rejected: true, rateLimited: false });
		expect(error.status).toBeUndefined();
	});
});

describe("HTTP errors and transport failures", () => {
	const SECRET = "sk_test_SECRETKEY123";

	function request(fetchImpl: typeof globalThis.fetch, sanitizeBody?: (body: unknown) => unknown) {
		return requestProviderJson({
			provider: "acme",
			providerName: "Acme",
			baseUrl: "https://api.acme.test",
			fetchImpl,
			method: "POST",
			path: "/v1/things",
			headers: { Authorization: `Bearer ${SECRET}` },
			body: { a: 1 },
			schema: z.object({ ok: z.boolean() }),
			label: "createThing",
			sleep: async () => {},
			...(sanitizeBody ? { sanitizeBody } : {}),
		});
	}

	async function caught(promise: Promise<unknown>): Promise<PaymentProviderError> {
		const error = await rejection(promise);
		if (error instanceof PaymentProviderError) return error;
		throw error;
	}
	const throwing = (error: unknown) =>
		(async () => {
			throw error;
		}) as unknown as typeof globalThis.fetch;

	describe("provider errors carry only bounded, scrubbed data", () => {
		it("reads an HTTP error's message from the sanitized body, not the original", async () => {
			const fetchImpl = (async () =>
				new Response(JSON.stringify({ message: "echoed https://merchant.example/return/TOKEN" }), {
					status: 400,
				})) as unknown as typeof globalThis.fetch;
			const error = await caught(
				request(fetchImpl, (body) => ({ ...(body as object), message: "scrubbed" })),
			);
			expect(error.message).toBe("scrubbed");
			expect(error.body).toEqual({ message: "scrubbed" });
			expect(JSON.stringify({ ...error, message: error.message })).not.toContain("TOKEN");
		});

		it("reduces a transport failure to a fixed message and allowlisted diagnostics", async () => {
			const leaky = Object.assign(
				new TypeError(`connect failed, headers: {"Authorization":"Bearer ${SECRET}"}`),
				{ config: { headers: { Authorization: `Bearer ${SECRET}` }, data: '{"a":1}' } },
			);
			const error = await caught(request(throwing(leaky)));
			expect(error.message).toBe("Acme createThing request failed: network error");
			expect(error.cause).toEqual({ name: "TypeError", timedOut: false });
			expect(error.cause).not.toBeInstanceOf(Error);
			expect(error.rejected).toBe(false);
			for (const text of [error.message, JSON.stringify(error.cause), JSON.stringify(error)]) {
				expect(text).not.toContain("SECRETKEY123");
				expect(text).not.toContain("connect failed");
			}
		});

		it("never copies a fetch error's message, so a return-route token in it cannot leak", async () => {
			const error = await caught(
				request(
					throwing(new Error("failed https://shop/api/auth/gcc-payments/return/tap/SECRETTOKEN")),
				),
			);
			for (const text of [
				error.message,
				JSON.stringify(error),
				JSON.stringify(error.cause),
				String(error),
				error.stack ?? "",
			]) {
				expect(text).not.toContain("SECRETTOKEN");
				expect(text).not.toContain("gcc-payments/return");
			}
			expect(error.cause).toEqual({ name: "Error", timedOut: false });
		});

		it("keeps a system error code from the error or its cause, and drops free-text codes and names", async () => {
			const nested = new TypeError("fetch failed", {
				cause: Object.assign(new Error("read ECONNRESET at https://shop/return/SECRETTOKEN"), {
					code: "ECONNRESET",
				}),
			});
			const nestedError = await caught(request(throwing(nested)));
			expect(nestedError.cause).toEqual({ name: "TypeError", code: "ECONNRESET", timedOut: false });
			const odd = Object.assign(new Error("x"), {
				name: "Error at https://shop/return/SECRETTOKEN",
				code: "see https://shop/return/SECRETTOKEN",
			});
			const oddError = await caught(request(throwing(odd)));
			expect(oddError.cause).toEqual({ name: "Error", timedOut: false });
			expect(JSON.stringify(oddError)).not.toContain("SECRETTOKEN");
			const thrownString = await caught(request(throwing("https://shop/return/SECRETTOKEN")));
			expect(thrownString.cause).toEqual({ name: "Error", timedOut: false });
			expect(thrownString.message).not.toContain("SECRETTOKEN");
		});

		it("reduces a timeout to the fixed timeout message and a timeout flag", async () => {
			const timeout = Object.assign(
				new DOMException("signal timed out at https://shop/return/SECRETTOKEN", "TimeoutError"),
				{ request: { headers: { Authorization: `Bearer ${SECRET}` } } },
			);
			const error = await caught(request(throwing(timeout)));
			expect(error.message).toBe("Acme createThing timed out after 15000ms");
			expect(error.cause).toEqual({ name: "TimeoutError", timedOut: true });
			expect(JSON.stringify(error)).not.toContain("SECRETTOKEN");
		});
	});

	describe("boundedError", () => {
		it("redacts bearer and basic credentials, API keys and labelled secrets", () => {
			const { message } = boundedError(
				new Error(
					`Authorization: Basic c2s6 then Bearer abc.def, key ${SECRET}, "password":"hunter2" token=xyz`,
				),
			);
			for (const secret of ["c2s6", "abc.def", "SECRETKEY123", "hunter2", "xyz"]) {
				expect(message).not.toContain(secret);
			}
			expect(message).toContain("[redacted]");
		});

		it("bounds the message and never keeps a non-error value", () => {
			expect(boundedError(new Error("x".repeat(1000))).message.length).toBeLessThanOrEqual(301);
			expect(boundedError({ config: { headers: { Authorization: "Bearer t" } } })).toEqual({
				name: "Error",
				message: "non-error thrown",
			});
			expect(boundedError(`plain ${SECRET}`)).toEqual({
				name: "Error",
				message: "plain [redacted]",
			});
		});
	});
});

describe("Moyasar 3DS authentication data", () => {
	it("drops 3DS values under any name, case and depth, in both scrubbers", () => {
		const sample = {
			type: "card_auth_authenticated",
			data: {
				result: {
					Authentication_Value: "AV_SECRET",
					transaction_status: "Y",
					attempts: [{ cavv: "CAVV_SECRET", XID: "XID_SECRET", eci: "05" }],
				},
				three_ds: { authentication_value: "NESTED_SECRET", cryptogram: "CRYPTO_SECRET" },
			},
		};
		for (const scrub of [sanitizeMoyasarWebhookPayload, sanitizeTapPayload]) {
			const clean = JSON.stringify(scrub(sample));
			for (const secret of [
				"AV_SECRET",
				"CAVV_SECRET",
				"XID_SECRET",
				"NESTED_SECRET",
				"CRYPTO_SECRET",
			]) {
				expect(clean).not.toContain(secret);
			}
			expect(clean).toContain('"transaction_status":"Y"');
			expect(clean).toContain('"eci":"05"');
		}
	});
});

describe("URL arrays, field-error maps and free text", () => {
	it.each([
		["Tap", sanitizeTapPayload],
		["Moyasar", sanitizeMoyasarWebhookPayload],
	] as const)("%s retains field-error lists only in the diagnostics section", (_provider, scrub) => {
		const sample = {
			metadata: { receipt_url: ["https://example.invalid/receipt"] },
			errors: { url: ["is invalid"] },
		};
		const output = scrub(sample);
		expect(output).toHaveProperty("errors.url", ["is invalid"]);
		expect(output).not.toHaveProperty("metadata.receipt_url");
	});

	it.each([
		["Tap", sanitizeTapPayload],
		["Moyasar", sanitizeMoyasarWebhookPayload],
	] as const)("%s drops URL-valued messages inside a field-error map and redacts embedded ones", (_provider, scrub) => {
		const output = scrub({
			message: "Validation failed",
			errors: {
				callback_url: ["is invalid", "https://merchant.example/return/LIST_TOKEN"],
				source: { callback_url: "https://merchant.example/return/NESTED_TOKEN" },
				description: ["must not mention https://merchant.example/return/TEXT_TOKEN here"],
			},
			data: { links: { receipt_url: ["https://merchant.example/r/DATA_TOKEN"] } },
		}) as Record<string, unknown>;
		const text = JSON.stringify(output);
		for (const token of ["LIST_TOKEN", "NESTED_TOKEN", "TEXT_TOKEN", "DATA_TOKEN"]) {
			expect(text).not.toContain(token);
		}
		expect(output).toHaveProperty("errors.callback_url", ["is invalid"]);
		expect(output).toHaveProperty("errors.description", ["must not mention [redacted-url] here"]);
		expect(output).not.toHaveProperty("data.links.receipt_url");
	});

	it("redacts a URL in a Tap error description from the message and the body", async () => {
		const stub = tapFakeFetch([
			route(
				"POST",
				"/v2/refunds",
				tapError("1111", "Redirect URL https://merchant.example/return/TAP_TOKEN is invalid"),
				400,
			),
		]);
		const client = tapClient(stub.fetch);
		const error = (await rejection(
			client.createRefund({
				charge_id: "chg_fixture",
				amount: 1,
				currency: "SAR",
				reason: "requested_by_customer",
			}),
		)) as PaymentProviderError;
		expect(error.message).toBe("Redirect URL [redacted-url] is invalid");
		expect(JSON.stringify(error.body)).not.toContain("TAP_TOKEN");
		expect(error).toMatchObject({ providerCode: "1111", rejected: true });
	});

	it("redacts a URL in a Moyasar error message and field errors, and still reads `already`", async () => {
		const routes = (message: string) =>
			fakeFetch([
				route(
					"POST",
					/\/v1\/payments\/.+\/refund/,
					{
						type: "invalid_request_error",
						message,
						errors: { callback_url: ["https://merchant.example/return/FIELD_TOKEN"] },
					},
					400,
				),
			]);
		const leaky = moyasarClient(
			routes("Invalid callback https://merchant.example/return/MSG_TOKEN").fetch,
		);
		const error = (await rejection(
			leaky.refundPayment("pay_1", { amount: 100 }),
		)) as PaymentProviderError;
		expect(error.message).not.toMatch(/TOKEN/);
		expect(error.message).toContain("[redacted-url]");
		expect(JSON.stringify(error.body)).not.toMatch(/TOKEN/);
		const refused = (await rejection(
			moyasarClient(routes("Payment is already refunded.").fetch).refundPayment("pay_1", {
				amount: 100,
			}),
		)) as PaymentProviderError;
		expect(refused.reportsAlready(["refunded"])).toBe(true);
	});

	it("redacts URLs from a bounded transport error message", () => {
		const bounded = boundedError(
			new TypeError("request to https://api.example/v1/payments/x?token=URL_TOKEN failed"),
		);
		expect(bounded.message).toBe("request to [redacted-url] failed");
	});
});

describe("URLs are redacted by value in stored copies and diagnostics", () => {
	it.each([
		["Tap", sanitizeTapPayload],
		["Moyasar", scrubMoyasarRaw],
	] as const)("%s removes the opaque receipt URL from its durable copy", (_, sanitize) => {
		const receipt = "https://example.invalid/receipt/opaque-fixture";
		expect(JSON.stringify(sanitize({ metadata: { receipt } }))).not.toContain(receipt);
	});

	it("keeps Tap's routing identifiers verbatim", () => {
		const odd = "ref://kept";
		const copy = sanitizeTapPayload({
			id: "chg_fixture",
			charge_id: odd,
			reference: { order: odd, idempotent: odd },
			metadata: { gcc_expiry_minutes: odd, note: `see ${odd}` },
		});
		expect(copy).toEqual({
			id: "chg_fixture",
			charge_id: odd,
			reference: { order: odd, idempotent: odd },
			metadata: { gcc_expiry_minutes: odd, note: "see [redacted-url]" },
		});
	});

	it("keeps Moyasar's gcc_ metadata and IDs verbatim", () => {
		const odd = "ref://kept";
		expect(
			scrubMoyasarRaw({
				id: odd,
				invoice_id: odd,
				description: `pay at ${odd}`,
				metadata: { gcc_order_reference: odd, receipt: odd },
			}),
		).toEqual({
			id: odd,
			invoice_id: odd,
			description: "pay at [redacted-url]",
			metadata: { gcc_order_reference: odd, receipt: "[redacted-url]" },
		});
	});

	it("scrubs free-text URLs when a 200 response fails schema validation", async () => {
		const receipt = "https://example.invalid/receipt/opaque-fixture";
		const client = tapClient(async () => Response.json({ message: `See ${receipt}` }));
		await expect(client.createRefund(refundBody)).rejects.toMatchObject({
			body: { message: expect.not.stringContaining(receipt) },
		});
	});

	it("scrubs a Moyasar 200 that fails schema validation the same way", async () => {
		const receipt = "https://example.invalid/receipt/opaque-fixture";
		const client = moyasarClient(async () =>
			Response.json({ note: `See ${receipt}`, amount: "Bearer inert-marker" }),
		);
		const error = await client.refundPayment("payment", { amount: 200 }).catch((e) => e);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(JSON.stringify(error.body)).not.toMatch(/opaque-fixture|inert-marker/);
	});
});

describe("credentials are scrubbed from error bodies and messages", () => {
	it("scrubs authorization text from HTTP error diagnostics", async () => {
		const client = tapClient(async () =>
			Response.json(
				{
					errors: [
						{ code: "2107", description: "Rejected Authorization: Bearer inert-review-marker" },
					],
				},
				{ status: 403 },
			),
		);
		await expect(client.createRefund(refundBody)).rejects.toMatchObject({
			message: expect.not.stringContaining("inert-review-marker"),
		});
	});

	it("scrubs the diagnostic body and status text too", async () => {
		const client = moyasarClient(
			async () =>
				new Response("upstream said: sk_live_inertmarker password=hunter2", {
					status: 502,
					statusText: "Bad Gateway Bearer inert-status",
				}),
		);
		const error = await client.refundPayment("payment", { amount: 200 }).catch((e) => e);
		expect(error).toBeInstanceOf(PaymentProviderError);
		const text = `${error.message} ${JSON.stringify(error.body)}`;
		expect(text).not.toMatch(/inertmarker|hunter2|inert-status/);
	});
});

it("scrubs credentials from a Tap business failure and its stored response", () => {
	const charge = {
		...captured(),
		status: "FAILED",
		response: { code: "401", message: "Bearer review-fixture-only" },
	};
	const state = fromTapCharge(charge);
	expect(JSON.stringify([state.failureReason, state.attempts, state.raw])).not.toContain(
		"review-fixture-only",
	);
});

it("scrubs credentials from a Moyasar business failure and its stored response", () => {
	const state = failedWith("Bearer review-fixture-only");
	expect(JSON.stringify([state.failureReason, state.attempts, state.raw])).not.toContain(
		"review-fixture-only",
	);
});

it("scrubs the Tap object-status error that reaches checkout recovery diagnostics", async () => {
	const charge = {
		...chargeFixture("charge-initiated-sar"),
		status: "https://example.invalid/private-receipt",
	};
	const { provider } = tapAdapter([
		route("POST", "/v2/charges/list", { charges: [charge] }),
		route("GET", `/v2/charges/${charge.id}`, charge),
	]);
	await expect(provider.findCheckoutsByReference("gccpay-fx-1", ctx)).rejects.toMatchObject({
		message: expect.not.stringContaining("private-receipt"),
	});
});

it("keeps an error map's quoted field name out of Tap discovery logs", async () => {
	const charge = captured();
	const marker = "https://example.invalid/receipt/review-marker";
	const { provider } = tapAdapter([
		route("GET", `/v2/charges/${charge.id}`, charge),
		route(
			"POST",
			"/v2/refunds/list",
			{ message: "Invalid field", errors: { [marker]: ["is unknown"] } },
			400,
		),
	]);
	const context = silentContext();
	await provider.fetchOrder(charge.id, context);
	expect(context.messages.some((log) => log.msg.includes("Invalid field"))).toBe(true);
	expect(context.messages.some((log) => log.msg.includes(marker))).toBe(false);
});

describe("constructed messages and stored failure text are scrubbed", () => {
	const marker = "https://example.invalid/receipt/review-marker";

	it("scrubs a field name from an error's message and body, while the code still matches", async () => {
		const { provider } = tapAdapter([
			route(
				"POST",
				"/v2/charges",
				{ message: "Invalid field", errors: { [marker]: ["is unknown"] } },
				400,
			),
		]);
		const error = (await rejection(
			provider.createCheckout(checkoutInput(), ctx),
		)) as PaymentProviderError;
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(error.message).toContain("Invalid field");
		expect(JSON.stringify([error.message, error.body])).not.toContain("review-marker");
		expect(error.rejected).toBe(true);
	});

	it("scrubs a Moyasar status quoted in a mapping error", () => {
		const invoice = invoiceFixture("invoice-created");
		invoice.status = "Bearer review-fixture-only";
		expect(() => fromMoyasarInvoice(invoice)).toThrow(
			/unknown invoice status "Bearer \[redacted\]"/,
		);
	});

	it("keeps a Moyasar failure reason readable after scrubbing", () => {
		expect(failedWith("Insufficient funds, token=abc123").failureReason).toBe(
			"Insufficient funds, token=[redacted]",
		);
	});
});

describe("Moyasar diagnostics never carry the merchant reference", () => {
	const marker = "review-private-reference";
	const reference = `https://merchant.example/order/${marker}`;

	it.each([
		[{ current_page: 2, next_page: null }],
		[{ current_page: 1, next_page: 3 }],
		[{ current_page: 1, next_page: null, total_pages: 2 }],
	])("keeps it out of the page-number error for %o, and searches with the original", async (meta) => {
		const { api, provider } = moy(moyasarReplies({ pages: [{ invoices: [], meta }] }));
		const error = await provider
			.findCheckoutsByReference(reference, ctx)
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect((error as Error).message).toMatch(/invoice search is incomplete/);
		expect((error as Error).message).not.toContain(marker);
		const query = new URL(api.calls[0]?.url ?? "").searchParams;
		expect([query.get("page"), query.get(`metadata[${MOYASAR_ORDER_REFERENCE_KEY}]`)]).toEqual([
			"1",
			reference,
		]);
	});

	it("keeps it out of the too-many-pages error", async () => {
		const pages = [1, 2, 3, 4, 5].map((page) => ({
			invoices: [],
			meta: { current_page: page, next_page: page + 1 },
		}));
		const error = await moy(moyasarReplies({ pages }))
			.provider.findCheckoutsByReference(reference, ctx)
			.catch((caught: unknown) => caught);
		expect((error as Error).message).toMatch(/more than 5 pages/);
		expect((error as Error).message).not.toContain(marker);
	});

	it("logs the invoice ID on a successful checkout, and never the reference", async () => {
		const input = moyasarCheckoutInput({ orderReferenceId: reference });
		const invoice = createdInvoiceBody(input.idempotencyKey);
		invoice.metadata = { ...invoice.metadata, gcc_order_reference: reference };
		const { provider } = moy([route("POST", "/v1/invoices", invoice, 201)]);
		const log = silentContext();
		await provider.createCheckout(input, log);
		expect(log.messages).toContainEqual({
			level: "info",
			msg: `moyasar: created invoice ${invoice.id}`,
		});
		expect(JSON.stringify(log.messages)).not.toContain(marker);
	});
});

it("keeps merchant routing URLs out of a Tap adapter identity error body", async () => {
	const charge = chargeFixture("charge-initiated-sar");
	const reference = "https://merchant.example/order/private-order-marker";
	charge.reference = { ...charge.reference, order: reference };
	const { provider } = tapAdapter(
		[route("POST", "/v2/charges", charge)],
		{},
		{ now: fixtureClock },
	);
	const error = await provider
		.createCheckout(checkoutInput({ orderReferenceId: reference, allowedMethods: ["mada"] }), ctx)
		.catch((cause: unknown) => cause);
	expect(error).toBeInstanceOf(PaymentProviderError);
	expect(JSON.stringify((error as PaymentProviderError).body)).not.toContain(
		"private-order-marker",
	);
});

describe("identity errors never carry a merchant's private URL", () => {
	const reference = "https://merchant.example/order/private-order-marker";

	it("scrubs `gcc_order_reference` in a Moyasar identity error body", async () => {
		const input = moyasarCheckoutInput({ orderReferenceId: reference });
		const created = createdInvoiceBody(input.idempotencyKey);
		const { provider } = moy([
			route(
				"POST",
				"/v1/invoices",
				{
					...created,
					amount: created.amount + 100,
					metadata: { ...created.metadata, [MOYASAR_ORDER_REFERENCE_KEY]: reference },
				},
				201,
			),
		]);
		const error = await provider.createCheckout(input, ctx).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(PaymentProviderError);
		const body = JSON.stringify((error as PaymentProviderError).body);
		expect(body).toContain(MOYASAR_ORDER_REFERENCE_KEY);
		expect(body).not.toContain("private-order-marker");
	});

	it("scrubs a Moyasar mapping error body too", () => {
		const payload = {
			type: "invoice_canceled",
			// No invoice ID: the event cannot be routed, so the mapping throws with the payload.
			data: { metadata: { [MOYASAR_ORDER_REFERENCE_KEY]: reference } },
		};
		const error = thrown(() => moyasarToCanonicalEvents(payload));
		expect(error).toBeInstanceOf(PaymentProviderError);
		const body = JSON.stringify(error.body);
		expect(body).toContain(MOYASAR_ORDER_REFERENCE_KEY);
		expect(body).not.toContain("private-order-marker");
	});

	it("scrubs Tap's discrepancy body, which quotes the charge", () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.reference = { ...charge.reference, order: reference };
		charge.refunds = { refund: [refundFixture("refund-get-sar")] };
		const error = thrown(() => fromTapCharge(charge));
		expect(error.discrepancy).toBe(true);
		expect(JSON.stringify(error.body)).not.toContain("private-order-marker");
	});

	it("keeps the routing copy verbatim: a snapshot still names the merchant's reference", () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.reference = { ...charge.reference, order: reference };
		expect(fromTapCharge(charge).orderReferenceId).toBe(reference);
	});
});

describe("private URLs, field names and native IDs", () => {
	it("keeps diagnostic snapshot raw free of private routing URLs", () => {
		const privateRef = "https://shop.example/orders/private-order-marker";
		const invoice = invoiceFixture("invoice-paid");
		invoice.metadata = { gcc_order_reference: privateRef };
		const charge = captured();
		charge.reference = { ...charge.reference, order: privateRef };
		const states = [fromMoyasarInvoice(invoice), fromTapCharge(charge)];
		expect(states.map((s) => s.orderReferenceId)).toEqual([privateRef, privateRef]);
		expect(states.map((s) => JSON.stringify(s.raw).includes("private-order-marker"))).toEqual([
			false,
			false,
		]);
	});

	it("keeps a private parent URL out of the warning when a refund's parent field is malformed", async () => {
		const charge = captured();
		const row = refundFixture("refund-get-sar");
		charge.refunds = {
			refund: [{ ...row, charge_id: "https://shop.example/orders/private-order-marker" }],
		};
		const { provider } = tapAdapter([
			route("GET", `/v2/charges/${charge.id}`, charge),
			route("POST", "/v2/refunds/list", { refunds: [], has_more: false }),
			route("GET", `/v2/refunds/${row.id}`, {}, 404),
		]);
		const context = silentContext();
		await provider.fetchOrder(charge.id, context);
		expect(JSON.stringify(context.messages)).not.toContain("private-order-marker");
	});

	it("keeps the order reference out of the engine warning for a partial Tap snapshot", async () => {
		const api = tapApi();
		const reference = "https://shop.example/orders/ordinary-private-reference";
		const t = await makeInstance({
			providers: { tap: api.provider },
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "10.50", currency: "SAR" },
					description: "Receipt",
					customer: { email: "buyer@test.com", name: "Sara Ahmed" },
				}),
			},
		});
		expect((await t.startCheckout({ provider: "tap", orderReferenceId: reference })).status).toBe(
			200,
		);
		api.show("charge-captured-sar");
		vi.spyOn(api.provider.client, "listRefunds").mockRejectedValue(new Error("unavailable"));
		const warn = vi.spyOn((await t.context()).context.logger, "warn");
		expect((await t.admin(api.lastId(), "reconcile")).status).toBe(200);
		const partial = warn.mock.calls.find(([message]) =>
			String(message).includes("incomplete snapshot"),
		);
		expect(partial).toBeDefined();
		expect(JSON.stringify(partial)).not.toContain("ordinary-private-reference");
	});

	it.each([
		["a private URL", "https://shop.example/orders/private-field-name"],
		["a credential-shaped", "sk_test_fixtureExampleOnly"],
	])("a Tap request validation error keeps %s metadata key out of its diagnostics", async (_name, key) => {
		const error = (await tapAdapter()
			.provider.client.createCharge({
				amount: 10,
				currency: "SAR",
				customer: { first_name: "Sara", email: "test@example.com" },
				source: { id: "src_all" },
				redirect: { url: "https://shop.example/return" },
				metadata: { [key]: "x".repeat(1000) },
			})
			.catch((cause: unknown) => cause)) as PaymentProviderError;
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(JSON.stringify([error.body, error.cause])).not.toContain(key);
		expect((error.cause as Error).message).not.toContain(key);
	});

	describe("a typed discrepancy names the refunds and voids in the money it rejected", () => {
		it("PaymentProviderError carries distinct native IDs, empty by default, through the pre-dispatch wrapper", () => {
			const plain = new PaymentProviderError("p", "m");
			expect([plain.refundIds, plain.voidIds]).toEqual([[], []]);
			const typed = new PaymentProviderError("p", "m", {
				discrepancy: true,
				refundIds: ["re_1", "re_1", "", "re_2"],
				voidIds: ["v_1"],
			});
			expect([typed.refundIds, typed.voidIds]).toEqual([["re_1", "re_2"], ["v_1"]]);
			expect(Object.isFrozen(typed.refundIds)).toBe(true);
			const wrapped = rejectedBeforeDispatch("p", typed);
			expect(wrapped).toMatchObject({ rejected: true, discrepancy: true });
			expect([wrapped.refundIds, wrapped.voidIds]).toEqual([["re_1", "re_2"], ["v_1"]]);
			expect(discrepancyIds(typed)).toEqual({ refundIds: ["re_1", "re_2"], voidIds: ["v_1"] });
			// IDs on an error that is not a discrepancy are no block evidence.
			expect(discrepancyIds(new PaymentProviderError("p", "m", { refundIds: ["re_1"] }))).toEqual({
				refundIds: [],
				voidIds: [],
			});
			expect(discrepancyIds(new Error("x"))).toEqual({ refundIds: [], voidIds: [] });
		});
	});

	describe("validation causes keep codes and safe paths only", () => {
		it("redacts URL-like and unusual path segments and drops messages", () => {
			const schema = z.object({
				metadata: z.record(z.string(), z.string().max(3)),
				amount: z.number(),
			});
			const result = schema.safeParse({
				metadata: {
					"https://shop.example/orders/private-field-name": "long value",
					plain_key: "toolong",
				},
				amount: "x",
			});
			expect(result.success).toBe(false);
			const cause = validationCause(result.error);
			expect(cause.message).not.toContain("private-field-name");
			expect(cause.issues).toEqual(
				expect.arrayContaining([
					{ code: "too_big", path: ["metadata", "[redacted]"] },
					{ code: "too_big", path: ["metadata", "plain_key"] },
					{ code: "invalid_type", path: ["amount"] },
				]),
			);
		});

		it("a response that fails its schema carries the sanitized cause too", async () => {
			const error = await requestProviderJson({
				provider: "acme",
				providerName: "Acme",
				baseUrl: "https://api.acme.test",
				fetchImpl: (async () =>
					new Response(
						JSON.stringify({ metadata: { "https://shop.example/orders/private-field-name": 1 } }),
						{ status: 200 },
					)) as unknown as typeof globalThis.fetch,
				method: "GET",
				path: "/v1/things/1",
				headers: {},
				schema: z.object({ metadata: z.record(z.string(), z.string()) }),
				label: "getThing",
				sleep: async () => {},
			}).then(
				() => undefined,
				(failure: Error & { cause?: Error }) => failure,
			);
			expect(error?.cause?.name).toBe("ProviderValidationError");
			expect(JSON.stringify(error?.cause)).not.toContain("private-field-name");
			expect(error?.cause?.message).not.toContain("private-field-name");
		});
	});
});

it("keeps malformed invoice IDs out of Moyasar's checkout log", async () => {
	const api = moyasarApi({ firstId: "https://order.example/private-response-id" });
	const log = logs();
	await api.provider.createCheckout(checkoutInput(), log.ctx).catch(() => undefined);
	expect(JSON.stringify(log.info)).not.toContain("private-response-id");
});

it("a validation cause is a branded ProviderValidationError another bundled copy recognises", () => {
	const cause = validationCause({
		issues: [{ code: "too_big", path: ["metadata", "sk_live_abc123"] }],
	});
	expect(isProviderValidationError(cause) && cause instanceof ProviderValidationError).toBe(true);
	expect(cause.issues[0]?.path).toEqual(["metadata", "[redacted]"]);
	expect(cause.message).not.toContain("sk_live");
	// Another entry point's copy of the class brands its instances with the same registered symbol.
	const foreign = new Error("copy");
	Object.defineProperty(foreign, Symbol.for("better-auth-gcc-payments.ProviderValidationError"), {
		value: true,
	});
	expect(isProviderValidationError(foreign)).toBe(true);
	expect(isProviderValidationError(new Error("plain"))).toBe(false);
});

it("Moyasar drops explicitly labelled password metadata from validation error bodies", async () => {
	const client = moyasarApi().provider.client;
	const error = await client
		.createInvoice({
			amount: 1,
			currency: "SAR",
			description: "Test",
			metadata: { password: "r12-private-marker" },
		})
		.catch((error: unknown) => error);
	expect(error).toMatchObject({ rejected: true });
	expect(JSON.stringify(error)).not.toContain("r12-private-marker");
});

it.each([
	["a valid code", "1143", "1143"],
	["a URL", "[redacted]", "https://example.test/private"],
	["a secret key", "[redacted]", "sk_test_Round12DiagnosticMarker"],
	["a JWT", "[redacted]", "eyJmaXh0dXJlIjoxfQ.eyJmaXh0dXJlIjoyfQ.fixture"],
])("Tap reports %s as provider code %s and keeps an invalid code out of the error", async (_name, expected, code) => {
	const { provider } = tapAdapter([
		route(
			"GET",
			"/v2/charges/chg_probe",
			{ errors: [{ code, description: "Invalid parameter" }] },
			400,
		),
	]);
	const error = await provider.client.retrieveCharge("chg_probe").catch((e: unknown) => e);
	expect(error).toMatchObject({ status: 400, providerCode: expected });
	if (code !== expected) expect(JSON.stringify(error)).not.toContain(code);
});

it.each([
	"moyasar",
	"tap",
])("%s keeps rejected amount text out of its public error and cause", async (name) => {
	const provider = name === "moyasar" ? moyasarApi().provider : tapAdapter().provider;
	const input = checkoutInput({
		totalAmount: { currency: "SAR", amount: "https://example.test/private-fixture-marker" },
	});
	const error = await provider.createCheckout(input, logs().ctx).then(
		() => undefined,
		(e: Error) => e,
	);
	expect(error).toBeInstanceOf(Error);
	expect(String(error) + JSON.stringify(error)).not.toContain("private-fixture-marker");
});

it("a Tap missing-notification warning scrubs an invalid caller-supplied order ID", async () => {
	const log = logs();
	const provider = tapAdapter().provider;
	await provider
		.refund(
			"chg_https://example.test/private-marker",
			{ totalAmount: { currency: "SAR", amount: "2" }, idempotencyKey: "r12" },
			log.ctx,
		)
		.catch(() => undefined);
	expect(JSON.stringify(log.warn)).not.toContain("private-marker");
});

it.each([
	"moyasar",
	"tap",
])("%s excludes malformed private identifiers from discrepancy evidence", (name) => {
	const error = thrown(() => {
		if (name === "moyasar") {
			const invoice = invoiceFixture("invoice-refunded-full");
			const payment = invoice.payments?.[0] as MoyasarPayment;
			payment.id = "https://example.test/private-id-marker";
			payment.refunded = payment.amount + 1;
			return fromMoyasarInvoice(invoice);
		}
		const charge = chargeFixture("charge-captured-sar");
		const refund = refundFixture("refund-get-sar");
		charge.refunds = {
			refund: [{ ...refund, amount: 11, id: "re_https://example.test/private-id-marker" }],
		};
		return fromTapCharge(charge);
	});
	expect(error).toBeInstanceOf(Error);
	expect(JSON.stringify([error.refundIds, error.evidence])).not.toContain("private-id-marker");
});

it("drops credential fields in any spelling from both providers' diagnostics", () => {
	const marker = "r12-credential-marker";
	const body = {
		id: "chg_x",
		metadata: {
			Password: marker,
			passwd: marker,
			apiKey: marker,
			"API-KEY": marker,
			Card_Number: marker,
			cvv: marker,
			client_secret: marker,
			note: `password=${marker}`,
			kept: "visible",
		},
	};
	// An object that contradicts its ID throws with the body as its diagnostic copy.
	const refused = thrown(() =>
		fromTapCharge({ ...body, object: "invoice" } as unknown as TapCharge),
	);
	for (const copy of [refused.body, scrubMoyasarDiagnostic(body)]) {
		expect(JSON.stringify(copy)).not.toContain(marker);
		expect(JSON.stringify(copy)).toContain("visible");
	}
});

it.each([
	["checkout item", "item"],
	["Moyasar refund", "refund"],
])("keeps rejected amount text out of a %s error", async (_name, kind) => {
	const marker = "https://example.test/private-amount-marker";
	const provider = moyasarApi().provider;
	const run =
		kind === "item"
			? provider.createCheckout(
					checkoutInput({
						items: [{ name: "x", quantity: 1, unitPrice: { currency: "SAR", amount: marker } }],
					}),
					logs().ctx,
				)
			: provider.refund(
					"9b6e3c0e-1f0e-4d9a-9a54-6f2f7c1f2a10",
					{ totalAmount: { currency: "SAR", amount: marker }, idempotencyKey: "r12" },
					logs().ctx,
				);
	const error = await run.then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toMatchObject({ code: "INVALID_AMOUNT", rejected: true });
	const cause = (error as { cause?: { code?: string; input?: unknown } }).cause;
	expect([cause?.code, cause?.input]).toEqual(["INVALID_FORMAT", undefined]);
	expect(String(error) + JSON.stringify(error)).not.toContain("private-amount-marker");
});

it.each([
	["card number: 4111111111111111", "4111111111111111"],
	['{"cvv2": "987"}', "987"],
	["client_secret=abc123", "abc123"],
	["PassPhrase: open-sesame", "open-sesame"],
	["jwt eyJmaXh0dXJlIjoxfQ.eyJmaXh0dXJlIjoyfQ.sig", "eyJmaXh0dXJlIjoxfQ"],
])("free-text scrubbing removes the value in %s", (text, secret) => {
	expect(scrubDiagnosticText(text)).not.toContain(secret);
});

describe("payer details and credentials in free text", () => {
	const request = { idempotencyKey: "re_engine", amountMinor: 200, currency: "SAR" as const };

	it("a Tap refund lookup omits payer contact details from its diagnostic copy", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const { provider } = tapAdapter([
			route("GET", `/v2/charges/${charge.id}`, charge),
			route("POST", "/v2/refunds/list", { refunds: [], has_more: false }),
		]);
		const lookup = await provider.findRefund(charge.id, request, ctx);
		expect(lookup.order?.raw).not.toHaveProperty("customer.email");
	});

	it("a Moyasar refund lookup omits the cardholder name from its diagnostic copy", async () => {
		const { provider } = moy(moyasarReplies({ invoice: refunded }));
		const lookup = await provider.findRefund(refunded.id, { ...request, amountMinor: 300 }, ctx);
		expect(lookup.order?.raw).not.toHaveProperty("payments.0.source.name");
	});

	it("scrubs a multiword or typographically quoted credential value whole", () => {
		expect(scrubDiagnosticText("passphrase=correct horse battery staple, then retry")).toBe(
			"passphrase=[redacted], then retry",
		);
		expect(scrubDiagnosticText("the PIN: “12 34” was refused")).toBe(
			"the PIN: [redacted] was refused",
		);
		expect(scrubDiagnosticText('{"card number": "4111 1111 1111 1111"}')).toBe(
			'{"card number": [redacted]}',
		);
		expect(scrubDiagnosticText("note=pin=1234")).toBe("note=pin=[redacted]");
		expect(scrubDiagnosticText("status: failed; amount=10.00")).toBe(
			"status: failed; amount=10.00",
		);
	});

	it("scrubs the providers' own authentication fields in free text, as structured bodies drop them", () => {
		for (const name of [
			"authentication_token",
			"authentication_value",
			"cavv",
			"xid",
			"cryptogram",
			"verification_code",
			"first_eight",
			"shared_secret",
			"secret_token",
			"api_key",
		]) {
			expect(isCredentialFieldName(name), name).toBe(true);
			expect(scrubDiagnosticText(`declined: ${name}=AAABBBCCC`), name).toBe(
				`declined: ${name}=[redacted]`,
			);
		}
		const payload = sanitizeTapPayload({ response: { message: "cavv: AAAB12 rejected" } });
		expect(JSON.stringify(payload)).not.toContain("AAAB12");
	});

	it("scrubs in linear time without recursion", () => {
		const nested = `${"note=".repeat(100_000)}pin=1234`;
		const started = performance.now();
		expect(scrubDiagnosticText(nested).endsWith("pin=[redacted]")).toBe(true);
		expect(scrubDiagnosticText(`${"a".repeat(1_000_000)}=x`)).toHaveLength(1_000_002);
		expect(scrubDiagnosticText(`${"x ".repeat(200_000)}:`)).toHaveLength(400_001);
		expect(performance.now() - started).toBeLessThan(2_000);
	});
});

it("omits the cardholder name from a successful Moyasar mutation diagnostic", async () => {
	const { provider } = moy(moyasarReplies({ invoice: paid, refund: payment }));
	const result = await provider.refund(
		paid.id,
		{ totalAmount: sar("3.00"), idempotencyKey: "rk_test" },
		ctx,
	);
	expect(result.state).toBe("succeeded");
	expect(result.raw).not.toHaveProperty("source.name");
});

describe("validation causes and payer identity on refused requests", () => {
	it("keeps a provider error's validation cause when an observed order is attached", () => {
		const error = new PaymentProviderError("tap", "tap: unexpected shape", {
			cause: new ProviderValidationError([{ code: "invalid_type", path: ["amount"] }]),
		});
		const wrapped = withObservedOrder("tap", error, order) as PaymentProviderError;
		expect(isProviderValidationError(wrapped.cause)).toBe(true);
		expect(observedOrderOf(wrapped)).toBe(order);
	});

	it.each([
		["a plain error", new TypeError("GET https://x.test/?key=sk_test_secret failed"), "TypeError"],
		[
			"an error with a hostile name",
			Object.assign(new Error("x"), { name: "Bad name\nwith text" }),
			"Error",
		],
		["a thrown string", "authorization: Bearer sk_live_abc", "Error"],
	])("bounds the message and cause of %s that carries an observed order", (_, thrown, name) => {
		const wrapped = withObservedOrder("tap", thrown, order) as PaymentProviderError;
		expect(wrapped).toBeInstanceOf(PaymentProviderError);
		expect(wrapped.rejected).toBe(false);
		expect(wrapped.message).toBe(
			`tap: the provider call failed (${name}) and its outcome is not known`,
		);
		expect(wrapped.cause).toEqual({ name });
		expect(JSON.stringify([wrapped.message, wrapped.cause])).not.toMatch(/sk_|Bearer|https/);
	});

	// A 2xx answer that fails its schema: the outcome is unknown, and the cause says why.
	it("keeps the validation cause through Moyasar void recovery", async () => {
		const { provider } = moy([
			route("GET", `/v1/invoices/${paid.id}`, paid),
			route("POST", `/v1/payments/${paidPayment.id}/void`, { unexpected: true }),
			route("GET", `/v1/payments/${paidPayment.id}`, paidPayment),
		]);
		const error = (await rejection(
			provider.voidPayment(paid.id, { idempotencyKey: "vk_fixer" }, ctx),
		)) as PaymentProviderError;
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(isProviderValidationError(error.cause)).toBe(true);
		expect(observedOrderOf(error)?.providerOrderId).toBe(paid.id);
	});

	it("keeps the validation cause through Tap refund recovery", async () => {
		const { provider } = tapAdapter([
			route("POST", "/v2/refunds", { unexpected: true }),
			route("GET", `/v2/charges/${charge.id}`, charge),
			route("POST", "/v2/refunds/list", { refunds: [], has_more: false }),
		]);
		const error = (await rejection(
			provider.refund(charge.id, { totalAmount: sar("2.00"), idempotencyKey: "rk_cause" }, ctx),
		)) as PaymentProviderError;
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(error.rejected).toBe(false);
		expect(isProviderValidationError(error.cause)).toBe(true);
		expect(observedOrderOf(error)?.providerOrderId).toBe(charge.id);
	});

	it("redacts a quoted credential value whole, past an escaped quote inside it", () => {
		const text = scrubDiagnosticText('password="ab\\"cd efgh" next=1');
		expect(text).not.toContain("efgh");
		expect(text).not.toContain("cd");
		expect(text).toContain("next=1");
	});

	it("strips the payer's identity from a diagnostic copy of a provider body", () => {
		const scrubbed = JSON.stringify(
			scrubDiagnosticDeep({
				id: "chg_kept",
				customer: { first_name: "Sara", email: "sara@example.com" },
				source: { name: "Sara Ahmed", company: "kept" },
				receipt_email: "buyer@example.com",
				errors: [{ description: "declined for buyer@example.com at 10.1.2.3, call +966501234567" }],
			}),
		);
		expect(scrubbed).toContain("chg_kept");
		expect(scrubbed).toContain("kept");
		expect(scrubbed).not.toMatch(/Sara|buyer@|10\.1\.2\.3|\+966501234567/);
	});

	it("strips the payer's identity from a refused Moyasar request's error body", async () => {
		const { provider } = moy([
			route("GET", `/v1/invoices/${paid.id}`, paid),
			route(
				"POST",
				`/v1/payments/${paidPayment.id}/refund`,
				{
					type: "invalid_request_error",
					message: "refund refused for buyer@example.com",
					errors: { source: { name: "Sara Ahmed" } },
				},
				400,
			),
		]);
		const error = (await rejection(
			provider.refund(paid.id, { totalAmount: sar("3.00"), idempotencyKey: "rk_body" }, ctx),
		)) as PaymentProviderError;
		expect(error).toBeInstanceOf(PaymentProviderError);
		const body = JSON.stringify(error.body);
		expect(body).not.toMatch(/Sara|buyer@example\.com/);
		expect(body).toContain("invalid_request_error");
	});
});

describe("contact details in raw copies and errors", () => {
	it("omits payer contact in the raw copy of a verified Tap event", () => {
		const delivery = verifyTapWebhook(
			tapWebhookRequest(tapWebhookFixture("charge-captured-sar")),
			TAP_FIXTURE_SECRET_KEY,
		);
		if (!delivery.ok) throw new Error("fixture failed verification");
		expect(toTapCanonicalEvents(delivery.payload)[0]?.raw).not.toHaveProperty("customer.email");
	});

	it("omits cardholder identity in the raw copy of a verified Moyasar event", () => {
		const delivery = verifyMoyasarWebhook(webhookRequest(webhookFixture("payment-paid")), {
			secret: FIXTURE_WEBHOOK_SECRET,
		});
		if (!delivery.ok) throw new Error("fixture failed verification");
		expect(moyasarToCanonicalEvents(delivery.payload)[0]?.raw).not.toHaveProperty(
			"data.source.name",
		);
	});

	it("omits a caller's refund reason from the Tap raw result", async () => {
		const reason = "buyer@example.test asked for a refund";
		const remote = {
			id: "re_review_1",
			object: "refund",
			status: "REFUNDED",
			amount: 1,
			currency: "SAR",
			charge_id: charge.id,
			created: "1796244025000",
			reason,
			charge: { customer: { email: "buyer@example.test" } },
			reference: { idempotent: "r16" },
		};
		const { provider } = tapAdapter([route("POST", "/v2/refunds", remote)]);
		const result = await provider.refund(
			charge.id,
			{ totalAmount: sar("1.00"), idempotencyKey: "r16", reason },
			ctx,
		);
		expect(JSON.stringify(result.raw)).not.toContain(reason);
	});

	it("omits caller contact from a Tap checkout lookup error", async () => {
		const reference = "buyer@example.test";
		// A future timestamp lies wholly beyond the searchable interval.
		const future = await tapAdapter()
			.provider.findCheckoutsByReference(reference, ctx, {
				firstRequestedAt: "2099-01-01T00:00:00Z",
			})
			.catch((e: unknown) => e);
		expect(future).toBeInstanceOf(PaymentProviderError);
		expect(String(future)).not.toContain(reference);
	});

	it("omits local contact numbers and identity-bearing field names from error diagnostics", () => {
		const body = { "buyer@example.test": ["invalid"], message: "Cannot contact 0501234567" };
		expect(JSON.stringify(scrubDiagnosticDeep(body))).not.toMatch(/buyer@example|0501234567/);
	});

	it("omits an unrecognized caller-supplied Moyasar refund identifier from errors", async () => {
		const error = await moy(moyasarReplies({ invoice: paid }))
			.provider.fetchRefund(paid.id, "buyer@example.test", ctx)
			.catch((e: unknown) => e);
		expect(String(error)).not.toContain("buyer@example.test");
	});
});

it("keeps payer metadata out of the successful Tap refund diagnostic", async () => {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: { resolveCheckout: () => ({ totalAmount: sar("10.50"), description: "Review" }) },
	});
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "r16" })).status).toBe(200);
	const id = api.lastId();
	api.show("charge-captured-sar");
	expect((await t.admin(id, "reconcile")).status).toBe(200);
	api.onRefund = (body) => {
		const refund = api.refundOnProvider(2, body.reference as Record<string, unknown>);
		return api.json({ ...refund, metadata: { email: "buyer@example.test" } });
	};
	const result = await api.provider.refund(
		id,
		{ totalAmount: sar("2.00"), idempotencyKey: "round16" },
		ctx,
	);
	expect(JSON.stringify(result.raw)).not.toContain("buyer@example.test");
});

describe("withObservedOrder", () => {
	it("keeps a plugin error's code, message and rejected flag, with the order on its cause", () => {
		const error = new PaymentPluginError("INVALID_AMOUNT", "the amount is not valid", undefined, {
			rejected: true,
		});
		const wrapped = withObservedOrder("tap", error, order);
		if (!isPaymentPluginError(wrapped)) throw new Error("expected a plugin error");
		expect([wrapped.code, wrapped.message, wrapped.rejected]).toEqual([
			"INVALID_AMOUNT",
			"the amount is not valid",
			true,
		]);
		expect(wrapped.cause).toBeInstanceOf(PaymentProviderError);
		expect(observedOrderOf(wrapped)).toBe(order);
	});

	it("attaches the order to a plugin error's provider cause, keeping that cause's fields", () => {
		const cause = new PaymentProviderError("tap", "tap: refused", {
			status: 400,
			rejected: true,
			providerCode: "1202",
		});
		const error = new PaymentPluginError("REFUND_FAILED", "the provider refused", cause);
		const wrapped = withObservedOrder("tap", error, order) as PaymentPluginError;
		const provider = wrapped.cause as PaymentProviderError;
		expect([provider.status, provider.rejected, provider.providerCode, provider.order]).toEqual([
			400,
			true,
			"1202",
			order,
		]);
	});

	it("never replaces an order already attached, on the error or down its cause chain", () => {
		const other = { providerOrderId: "chg_y" } as PaymentOrderState;
		const direct = new PaymentProviderError("tap", "tap: x", { order });
		expect(withObservedOrder("tap", direct, other)).toBe(direct);
		const nested = new PaymentPluginError("REFUND_FAILED", "x", direct);
		expect(withObservedOrder("tap", nested, other)).toBe(nested);
		expect(observedOrderOf(withObservedOrder("tap", nested, other))).toBe(order);
		let deep: Error = direct;
		for (let i = 0; i < 5; i++) deep = new PaymentPluginError("REFUND_FAILED", "context", deep);
		expect(observedOrderOf(withObservedOrder("tap", deep, other))).toBe(order);
	});

	it("leaves the error as it is when there is no order to attach", () => {
		const error = new PaymentPluginError("REFUND_FAILED", "x");
		expect(withObservedOrder("tap", error, undefined)).toBe(error);
	});

	it("observedOrderOf terminates on a cycle of ordinary error causes", () => {
		const first = new Error("first");
		first.cause = new Error("second", { cause: first });
		expect(observedOrderOf(first)).toBeUndefined();
	});

	it("keeps the refund-not-found signal through a wrapping cause; a bare 404 is not the signal", () => {
		expect(isRefundNotFound(withObservedOrder("fake", refundNotFound("fake", "none"), order))).toBe(
			true,
		);
		expect(isRefundNotFound(new Error("wrapped", { cause: refundNotFound("fake", "none") }))).toBe(
			true,
		);
		expect(isRefundNotFound(new PaymentProviderError("fake", "not found", { status: 404 }))).toBe(
			false,
		);
		expect(refundNotFound("fake", "none")).toMatchObject({ notFound: true, rejected: false });
	});
});

describe("recognisedErrorName", () => {
	it.each([
		[new TypeError("x"), "TypeError"],
		[Object.assign(new Error("x"), { name: "AbortError" }), "AbortError"],
		[Object.assign(new Error("x"), { name: "TimeoutError" }), "TimeoutError"],
		[Object.assign(new Error("x"), { name: "AxiosError" }), "Error"],
		[Object.assign(new Error("x"), { name: "merchant-ref-42" }), "Error"],
		[new PaymentProviderError("tap", "x"), "PaymentProviderError"],
		[new PaymentPluginError("REFUND_FAILED"), "PaymentPluginError"],
		["a thrown string", "Error"],
	])("names %s only from the allowlist", (error, name) => {
		expect(recognisedErrorName(error)).toBe(name);
	});
});

describe("GCC mobile scrubbing", () => {
	it.each([
		["Saudi local", "call 0551234567 now"],
		["Saudi with country code", "msisdn 966551234567"],
		["Saudi with 00", "dial 00966551234567"],
		["Emirati with country code", "971501234567 is busy"],
		["Kuwaiti", "phone: 96555123456"],
		["Qatari", "phone=97433123456"],
		["Bahraini", "(97336123456)"],
		["Omani", "96891234567."],
	])("redacts a %s number", (_, text) => {
		expect(scrub(text)).toContain("[redacted phone]");
		expect(scrub(text)).not.toMatch(/\d{9,}/);
	});

	it("redacts a number used as a field name", () => {
		expect(scrubDiagnosticDeep({ "0551234567": "invalid", "966551234567": "taken" })).toEqual({
			"[redacted phone]": "taken",
		});
	});

	it.each([
		["a decimal amount", "amount 0551234567.50 exceeds the limit"],
		["a longer run of digits", "minor 96655123456789"],
		["an identifier", "re_966551234567 failed"],
		["a hyphenated identifier", "ord-0551234567"],
		["a UUID segment", "123e4567-e89b-12d3-a456-966551234567"],
		["an epoch in milliseconds", "at 1764806400000"],
		["an epoch in seconds", "at 1764806400"],
		["an amount in minor units", "refunded 100000 of 250000"],
		["a Tap charge ID", "chg_TS05A1620261941Fi990212576"],
		["a three-decimal amount", "10.550"],
		["an ISO timestamp", "2026-12-04T12:05:00Z"],
		["a card BIN", "BIN 41111111"],
		["an authorization code", "auth 123456"],
	])("keeps %s", (_, text) => {
		expect(scrub(text)).toBe(text);
	});
});

it.each([
	"moyasar",
	"tap",
])("keeps a processor message containing a payer name out of %s raw", (provider) => {
	const message = "Account holder Sample Buyer";
	const payload =
		provider === "tap"
			? tapWebhookProjection({ ...charge, status: "FAILED", response: { code: "200", message } })
			: moyasarWebhookProjection({
					type: "payment_failed",
					data: {
						...payment,
						status: "failed",
						refunded: 0,
						refunded_at: null,
						source: { type: "creditcard", message },
					},
				});
	expect(JSON.stringify(payload)).not.toContain("Sample Buyer");
});

describe("IP addresses, phone numbers and response codes", () => {
	const charge = {
		...chargeFixture("charge-captured-sar"),
		merchant: { id: "review-store" },
		refunds: { refund: [] },
	};

	it("redacts IPv6 addresses and keeps times, versions and IDs", () => {
		const text = scrubDiagnosticText(
			"from 2001:db8::8a2e:370:7334 and ::1 at 10:00:00, v1.2.3.4, re_TS05A1620261941Fi990212576",
		);
		expect(text).not.toContain("2001:db8");
		expect(text).not.toContain("::1");
		expect(text).toContain("10:00:00");
		expect(text).toContain("v1.2.3.4");
		expect(text).toContain("re_TS05A1620261941Fi990212576");
	});

	it("redacts an IPv4 address in a transport error string", () => {
		expect(boundedError("connect ECONNREFUSED 10.0.0.7:443").message).not.toContain("10.0.0.7");
	});

	it("leaves out a Tap reference with nothing consumed in it", () => {
		const projected = tapWebhookProjection({ ...charge, reference: { note: "Sample Buyer" } });
		expect(projected.reference).toBeUndefined();
		expect(JSON.stringify(projected)).not.toContain("Sample Buyer");
	});

	it("drops a structured Tap response code and free-text statuses", () => {
		const projected = tapWebhookProjection({
			...charge,
			response: { code: { name: "Sample Buyer" } },
			status: "Sample Buyer",
		});
		expect(JSON.stringify(projected)).not.toContain("Sample Buyer");
	});

	it("scrubs contact details and handles long diagnostic tokens", () => {
		const raw = "payer@example.test 055 123 4567 192.0.2.20 2001:db8::10";
		expect(scrubDiagnosticText(raw)).toBe(
			"[redacted email] [redacted phone] [redacted ip] [redacted ip]",
		);
		expect(scrubDiagnosticText("+966 55 123 4567")).toBe("[redacted phone]");
		for (const sample of ["x".repeat(131072), `a@${"1.".repeat(65536)}`, "f:".repeat(150000)]) {
			expect(scrubDiagnosticText(sample)).toBe(sample);
		}
	});

	it("redacts labeled IPv6 addresses and keeps times, MACs, versions and IDs", () => {
		for (const value of [
			"payer_ip:2001:db8::1",
			"ip: fe80::1",
			"client_ip:::1",
			"ipaddress:2001:0db8:0000:0000:0000:ff00:0042:8329",
		])
			expect(scrubDiagnosticText(value)).toContain("[redacted ip]");
		for (const value of [
			"time=10:00:00 at 2026-12-04T12:34:56Z",
			"payer_ip:10:00:00",
			"id=re_TS05A1620261941Fi990212576 chg_TS01:abc",
			"mac aa:bb:cc:dd:ee:ff",
			"version=1.2.3.4 ver: 1.2.3.4 v1.2.3.4 amount=123.45",
			"amount=123.45 version=v1.2.3.4 id=re_123456 time=2026-12-04T12:34:56Z",
			"amount=10.00 status: FAILED (408)",
		])
			expect(scrubDiagnosticText(value)).toBe(value);
	});

	it("scrubs long colon and word runs in linear time", () => {
		const started = performance.now();
		for (const value of [
			"a:".repeat(65_000),
			`${"z".repeat(131_000)}:2001:db8::1`,
			"1:".repeat(65_000),
			"ab".repeat(65_000),
		])
			scrubDiagnosticText(value);
		expect(performance.now() - started).toBeLessThan(2_000);
	});

	it("masks a full IPv6 address after an all-hex label", () => {
		const address = "2001:db8:1:2:3:4:5:6";
		expect(scrubDiagnosticText(`fe:${address}`)).not.toContain(address);
	});

	it("redacts an IPv6 address followed by a diagnostic colon", () => {
		const address = "2001:db8:1:2:3:4:5:6";
		expect(scrubDiagnosticText(`peer ${address}: connection closed`)).not.toContain(address);
	});

	it("scrubs both address fields on a long line and preserves a version", () => {
		const padding = "a:".repeat(150000);
		const line = `${padding} server=192.0.2.17 fe:2001:db8:1:2:3:4:5:6 version=1.2.3.4`;
		const result = scrubDiagnosticText(line);
		expect(result).not.toContain("192.0.2.17");
		expect(result).not.toContain("2001:db8:");
		expect(result).toContain("version=1.2.3.4");
	});

	it("redacts a compressed address before a colon alongside a long diagnostic field", () => {
		const long = "f:".repeat(120000);
		const out = scrubDiagnosticText(`${long} peer 2001:db8::1: connection closed`);
		expect(out).not.toContain("2001:db8::1");
		expect(out).toContain("connection closed");
	});
});
