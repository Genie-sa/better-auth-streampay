/**
 * Fixer additions for round 15: the edges of the round-15 changes that the reviewers' ported tests
 * (`round15-engine.test.ts`, `adapters-r15.test.ts`) do not reach.
 */
import { expect, it, vi } from "vitest";
import {
	isProviderValidationError,
	observedOrderOf,
	PaymentProviderError,
	ProviderValidationError,
	withObservedOrder,
} from "../../src/payments/core/errors";
import type { PaymentOrderState } from "../../src/payments/core/types";
import { readLedger } from "../../src/payments/plugins/ledger";
import type { OrderRecord } from "../../src/payments/plugins/order";
import { scrubDiagnosticDeep, scrubDiagnosticText } from "../../src/payments/providers/http";
import { moyasar } from "../../src/payments/providers/moyasar";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { type Instance, makeInstance } from "./_harness";
import { tapApi } from "./_tap-api";
import {
	invoiceFixture,
	fakeFetch as moyFetch,
	silentContext,
	TEST_SECRET_KEY,
	timeoutError,
} from "./providers/moyasar/helpers";
import {
	chargeFixture,
	checkoutInput,
	fakeFetch,
	logs,
	TAP_FIXTURE_SECRET_KEY,
} from "./providers/tap/helpers";

/** The value, or a thrown error naming what was missing from a fixture. */
function must<T>(value: T | null | undefined, what: string): T {
	if (value === null || value === undefined) throw new Error(`missing ${what}`);
	return value;
}
function moy(routes: Parameters<typeof moyFetch>[0]) {
	const api = moyFetch(routes);
	return {
		api,
		provider: moyasar({
			secretKey: TEST_SECRET_KEY,
			webhookSecret: "fixture-only",
			fetch: api.fetch,
		}),
	};
}
const validation = () => new ProviderValidationError([{ code: "invalid_type", path: ["amount"] }]);
const sar = (amount: string) => ({ currency: "SAR" as const, amount });
const orderRow = (t: Instance) => t.orderRow() as unknown as OrderRecord;
const post = (t: Instance, id: string, route: string, body = {}) =>
	t.http("POST", `/gcc-payments/admin/orders/${id}/${route}`, { headers: t.adminHeaders, body });

// ---------------------------------------------------------------------------------------------
// Neon I2 and adapter I5: `withObservedOrder` keeps a provider error's cause, and bounds the rest
// ---------------------------------------------------------------------------------------------

it("keeps a provider error's validation cause when an observed order is attached", () => {
	const order = { providerOrderId: "chg_x" } as PaymentOrderState;
	const error = new PaymentProviderError("tap", "tap: unexpected shape", { cause: validation() });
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
	const order = { providerOrderId: "chg_x" } as PaymentOrderState;
	const wrapped = withObservedOrder("tap", thrown, order) as PaymentProviderError;
	expect(wrapped).toBeInstanceOf(PaymentProviderError);
	expect(wrapped.rejected).toBe(false);
	expect(wrapped.message).toBe(
		`tap: the provider call failed (${name}) and its outcome is not known`,
	);
	expect(wrapped.cause).toEqual({ name });
	expect(JSON.stringify([wrapped.message, wrapped.cause])).not.toMatch(/sk_|Bearer|https/);
});

it("keeps the validation cause through Moyasar void recovery", async () => {
	const invoice = invoiceFixture("invoice-paid");
	const payment = must(invoice.payments?.[0], "payment");
	const { provider } = moy([
		{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
		// A 2xx answer that fails its schema: the outcome is unknown, and the cause says why.
		{ method: "POST", path: `/v1/payments/${payment.id}/void`, body: { unexpected: true } },
		{ method: "GET", path: `/v1/payments/${payment.id}`, body: payment },
	]);
	const error = await must(provider.voidPayment, "voidPayment")(
		invoice.id,
		{ idempotencyKey: "vk_fixer" },
		silentContext(),
	).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(PaymentProviderError);
	expect(isProviderValidationError((error as PaymentProviderError).cause)).toBe(true);
	expect(observedOrderOf(error)?.providerOrderId).toBe(invoice.id);
});

it("keeps the validation cause on a refused Moyasar refund that carries its order", async () => {
	const invoice = invoiceFixture("invoice-paid");
	const { provider } = moy([{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice }]);
	vi.spyOn(provider.client, "refundPayment").mockRejectedValue(
		new PaymentProviderError("moyasar", "moyasar: refund refused", {
			status: 400,
			rejected: true,
			cause: validation(),
		}),
	);
	const error = await provider
		.refund(invoice.id, { totalAmount: sar("3.00"), idempotencyKey: "rk_cause" }, silentContext())
		.catch((e: unknown) => e);
	expect(isProviderValidationError((error as PaymentProviderError).cause)).toBe(true);
	expect(observedOrderOf(error)?.providerOrderId).toBe(invoice.id);
});

it("keeps the validation cause through Tap refund recovery", async () => {
	const charge = { ...chargeFixture("charge-captured-sar"), refunds: { refund: [] } };
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: fakeFetch([]).fetch,
	});
	vi.spyOn(provider.client, "createRefund").mockRejectedValue(
		new PaymentProviderError("tap", "tap: create refund returned unexpected shape", {
			cause: validation(),
		}),
	);
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	const error = await provider
		.refund(charge.id, { totalAmount: sar("2.00"), idempotencyKey: "rk_cause" }, logs().ctx)
		.catch((e: unknown) => e);
	expect(error).toBeInstanceOf(PaymentProviderError);
	expect((error as PaymentProviderError).rejected).toBe(false);
	expect(isProviderValidationError((error as PaymentProviderError).cause)).toBe(true);
	expect(observedOrderOf(error)?.providerOrderId).toBe(charge.id);
});

// ---------------------------------------------------------------------------------------------
// Adapter I5 and I3: the diagnostic scrubber
// ---------------------------------------------------------------------------------------------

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
	const invoice = invoiceFixture("invoice-paid");
	const payment = must(invoice.payments?.[0], "payment");
	const { provider } = moy([
		{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
		{
			method: "POST",
			path: `/v1/payments/${payment.id}/refund`,
			status: 400,
			body: {
				type: "invalid_request_error",
				message: "refund refused for buyer@example.com",
				errors: { source: { name: "Sara Ahmed" } },
			},
		},
	]);
	const error = await provider
		.refund(invoice.id, { totalAmount: sar("3.00"), idempotencyKey: "rk_body" }, silentContext())
		.catch((e: unknown) => e);
	expect(error).toBeInstanceOf(PaymentProviderError);
	const body = JSON.stringify((error as PaymentProviderError).body);
	expect(body).not.toMatch(/Sara|buyer@example\.com/);
	expect(body).toContain("invalid_request_error");
});

// ---------------------------------------------------------------------------------------------
// Engine findings 1 and 6 (adapter B1): what a Moyasar void recovery read travels with the answer
// ---------------------------------------------------------------------------------------------

it("carries the refund a Moyasar void recovery read found on the thrown error", async () => {
	const paid = invoiceFixture("invoice-paid");
	const refunded = invoiceFixture("invoice-refunded-partial");
	const payment = must(refunded.payments?.[0], "payment");
	const { provider } = moy([
		{ method: "GET", path: `/v1/invoices/${paid.id}`, body: paid },
		{ method: "POST", path: `/v1/payments/${payment.id}/void`, error: timeoutError() },
		{ method: "GET", path: `/v1/payments/${payment.id}`, body: payment },
		{ method: "GET", path: `/v1/invoices/${paid.id}`, body: refunded },
	]);
	const error = await must(provider.voidPayment, "voidPayment")(
		paid.id,
		{ idempotencyKey: "vk_fixer" },
		silentContext(),
	).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(PaymentProviderError);
	expect((error as PaymentProviderError).rejected).toBe(false);
	expect(observedOrderOf(error)).toMatchObject({
		providerOrderId: paid.id,
		refundedAmountMinor: 300,
	});
	expect(observedOrderOf(error)?.incomplete).toBeUndefined();
});

it("falls back to the patched pre-dispatch invoice, marked scope, when the refreshed read fails", async () => {
	const paid = invoiceFixture("invoice-paid");
	const payment = must(invoiceFixture("invoice-refunded-partial").payments?.[0], "payment");
	const { provider } = moy([
		{ method: "GET", path: `/v1/invoices/${paid.id}`, body: paid },
		{ method: "POST", path: `/v1/payments/${payment.id}/void`, error: timeoutError() },
		{ method: "GET", path: `/v1/payments/${payment.id}`, body: payment },
		{ method: "GET", path: `/v1/invoices/${paid.id}`, error: timeoutError() },
	]);
	const error = await must(provider.voidPayment, "voidPayment")(
		paid.id,
		{ idempotencyKey: "vk_fixer" },
		silentContext(),
	).catch((e: unknown) => e);
	const order = observedOrderOf(error);
	expect(order?.refundedAmountMinor).toBe(300);
	expect(order?.incompleteKind).toBe("scope");
});

// ---------------------------------------------------------------------------------------------
// Engine finding 2: a Tap create response that already carries money is a scoped observation
// ---------------------------------------------------------------------------------------------

it("returns the create response's order, scoped, when the charge is already captured", async () => {
	const captured = { ...chargeFixture("charge-initiated-sar"), status: "CAPTURED" };
	const api = fakeFetch([{ method: "POST", path: "/v2/charges", body: captured }]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: api.fetch,
		merchantId: "599424",
	});
	const result = await provider.createCheckout(checkoutInput(), logs().ctx);
	expect(result.order).toMatchObject({ providerOrderId: captured.id, incompleteKind: "scope" });
	expect(result.order?.capturedAmountMinor).toBe(1050);
});

it("returns a complete create order while the charge carries no money", async () => {
	const api = fakeFetch([
		{ method: "POST", path: "/v2/charges", body: chargeFixture("charge-initiated-sar") },
	]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: api.fetch,
		merchantId: "599424",
	});
	const result = await provider.createCheckout(checkoutInput(), logs().ctx);
	expect(result.order?.incomplete).toBeUndefined();
});

// ---------------------------------------------------------------------------------------------
// Engine finding 4 and adapter B4b: a bounded read lets the operator lift, audited; a gap does not
// ---------------------------------------------------------------------------------------------

async function heldTapOrder() {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({ totalAmount: sar("10.50"), description: "Order" }),
		},
	});
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "fixer15" })).status).toBe(
		200,
	);
	const id = api.lastId();
	api.show("charge-captured-sar");
	expect((await post(t, id, "reconcile")).status).toBe(200);
	const read = api.provider.fetchOrder.bind(api.provider);
	const fetch = vi.spyOn(api.provider, "fetchOrder");
	fetch.mockRejectedValueOnce(
		new PaymentProviderError("tap", "one unreadable refund", { unexplained: { refundMinor: 100 } }),
	);
	expect((await post(t, id, "reconcile")).status).toBe(409);
	const generation = must(
		readLedger(orderRow(t).appliedOperations).discrepancy,
		"block",
	).generation;
	return { t, id, read, fetch, generation };
}

it.each([
	"limit",
	"gap",
] as const)("an operator lift on a read with incompleteKind %s", async (kind) => {
	const { t, id, read, fetch, generation } = await heldTapOrder();
	const reason = "the charge has more than 1000 refunds, more than one read covers";
	fetch.mockImplementation(async (...args) => ({
		...(await read(...args)),
		incomplete: reason,
		incompleteKind: kind,
	}));
	// A bounded read never clears the block by ordinary proof.
	await post(t, id, "reconcile");
	expect(readLedger(orderRow(t).appliedOperations).discrepancy).toBeDefined();
	const lift = await post(t, id, "resolve-discrepancy", { generation, reason: "checked" });
	const ledger = readLedger(orderRow(t).appliedOperations);
	if (kind === "limit") {
		expect(lift.status).toBe(200);
		expect(ledger.discrepancy).toBeUndefined();
		expect(ledger.discrepancyResolutions?.at(-1)).toMatchObject({
			generation,
			reason: "checked",
			partialRead: reason,
		});
		expect(ledger.discrepancyResolutions?.at(-1)).not.toHaveProperty("covered");
	} else {
		expect(lift.status).toBe(409);
		expect(ledger.discrepancy?.generation).toBe(generation);
		expect(ledger.discrepancyResolutions ?? []).toHaveLength(0);
	}
});

it("an incomplete read with no kind counts as a gap for the lift", async () => {
	const { t, id, read, fetch, generation } = await heldTapOrder();
	fetch.mockImplementation(async (...args) => ({
		...(await read(...args)),
		incomplete: "a custom adapter's reason",
	}));
	const lift = await post(t, id, "resolve-discrepancy", { generation, reason: "checked" });
	expect(lift.status).toBe(409);
	expect(readLedger(orderRow(t).appliedOperations).discrepancy?.generation).toBe(generation);
});

// ---------------------------------------------------------------------------------------------
// Engine finding 7: a webhook's validated refund read is applied after the currency check
// ---------------------------------------------------------------------------------------------

it.each([
	"KWD",
	"SAR",
] as const)("applies a webhook routing read only in the order's currency (%s)", async (currency) => {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({ totalAmount: sar("10.50"), description: "Order" }),
		},
	});
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "fixer15w" })).status).toBe(
		200,
	);
	const id = api.lastId();
	api.show("charge-captured-sar");
	expect((await post(t, id, "reconcile")).status).toBe(200);
	// The refund the webhook names exists; the routing read the adapter returns is in another currency.
	api.refundOnProvider(2);
	vi.spyOn(api.provider, "resolveWebhookTarget").mockResolvedValue({
		providerOrderId: id,
		refund: {
			kind: "refunded",
			id: "re_routing_read",
			amountMinor: 200,
			currency,
			state: "succeeded",
		},
	});
	const res = await t.http("POST", "/gcc-payments/webhooks/tap", api.webhook("refund-sar"));
	expect(res.status).toBe(200);
	const ledger = readLedger(orderRow(t).appliedOperations);
	const booked = Object.keys(ledger.entries).some((key) => key.includes("re_routing_read"));
	expect(booked).toBe(currency === "SAR");
	expect(orderRow(t).refundedAmountMinor).toBe(currency === "SAR" ? 400 : 200);
});

// ---------------------------------------------------------------------------------------------
// Engine finding 8 and adapter B4b: Tap's 1,000-refund bound is a structured limit
// ---------------------------------------------------------------------------------------------

it.each([
	["short of the capture", 10.5, "limit"],
	["reaching the capture", 10, undefined],
] as const)("a Tap list cut at 20 pages with settled refunds %s", async (_, amount, kind) => {
	const captured = chargeFixture("charge-captured-sar");
	const charge = {
		...captured,
		amount,
		refunds: {
			refund: [] as Array<{ id: string; amount: number; currency: string; status: string }>,
		},
	};
	const history = Array.from({ length: 1001 }, (_, i) => ({
		object: "refund",
		currency: "SAR",
		live_mode: false,
		id: `re_bound_${i}`,
		amount: 0.01,
		status: "REFUNDED",
		charge_id: charge.id,
		created: String(1796244026000 - i * 1000),
	}));
	// Changed in the F11-1 fix (live round 11): the charge embeds the refunds the list reads, as Tap's
	// charges do, which corroborates the settled rows; with no entries, each would need its own read.
	charge.refunds = {
		refund: history
			.slice(0, 1000)
			.map(({ id, amount, currency, status }) => ({ id, amount, currency, status })),
	};
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: fakeFetch([]).fetch,
	});
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
	vi.spyOn(provider.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
		const start = starting_after ? history.findIndex((item) => item.id === starting_after) + 1 : 0;
		return { refunds: history.slice(start, start + 50), has_more: start + 50 < history.length };
	});
	const state = await provider.fetchOrder(charge.id, logs().ctx);
	expect(state.refundedAmountMinor).toBe(1000);
	expect(state.incompleteKind).toBe(kind);
	if (kind) expect(state.incomplete).toMatch(/more than 1000 refunds/);
	else expect(state.incomplete).toBeUndefined();
});
