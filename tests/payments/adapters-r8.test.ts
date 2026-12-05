/**
 * Round-8 adapter review: the reviewer's repros, ported unchanged (the first block), and further
 * cases for each fix (the `describe` blocks after it). See docs/providers/tap.md and
 * docs/providers/moyasar.md, "Review round 8".
 */
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isDefinitiveRejection, PaymentProviderError } from "../../src/payments/core/errors";
import { MOYASAR_ORDER_REFERENCE_KEY } from "../../src/payments/providers/moyasar/adapter";
import type { MoyasarWebhook } from "../../src/payments/providers/moyasar/types";
import { ensureMoyasarWebhook } from "../../src/payments/providers/moyasar/webhook";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { moyasarApi } from "./_moyasar-api";
import {
	apiBody,
	createdInvoiceBody,
	invoiceFixture,
	checkoutInput as invoiceInput,
	silentContext,
} from "./providers/moyasar/helpers";
import {
	chargeFixture,
	checkoutInput,
	fakeFetch,
	fixtureClock,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	withOwnKey,
} from "./providers/tap/helpers";

/** A lookup without the order its read returned (round 13, finding A): the outcome alone. */
function withoutOrder<T extends { order?: unknown }>(lookup: T): Omit<T, "order"> {
	const { order: _order, ...outcome } = lookup;
	return outcome;
}

const ctx = silentContext();
function tap(routes: ReturnType<typeof fakeFetch>) {
	return createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: routes.fetch },
		{ now: fixtureClock },
	);
}

it("keeps a lost keyed refund unresolved while the only visible match is an independent refund", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const keyed = refundFixture("refund-get-sar");
	const dashboard = { ...keyed, id: "re_dashboard", reference: { merchant: "return-42" } };
	keyed.reference = { merchant: "return-42", idempotent: "request-42" };
	charge.refunds = { refund: [dashboard] };
	const routes = fakeFetch([
		{ method: "POST", path: "/v2/refunds", error: new Error("response lost") },
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [dashboard], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${dashboard.id}`, body: dashboard },
		{ method: "GET", path: `/v2/refunds/${keyed.id}`, body: keyed },
	]);
	const api = tap(routes);
	const result = await api
		.refund(
			charge.id,
			{
				totalAmount: { amount: "2.00", currency: "SAR" },
				merchantRefundId: "return-42",
				idempotencyKey: "request-42",
			},
			ctx,
		)
		.catch(() => undefined);
	// The individual endpoint already knows the newly accepted refund. Both collections still lag.
	expect((await api.fetchRefund(charge.id, keyed.id, ctx)).requestKey).toBe("request-42");
	expect(result?.refundId).not.toBe(dashboard.id);
});

it("leaves a subscription after secret rotation overlaps a normal setup call", async () => {
	const { client } = moyasarApi().provider;
	const old = apiBody<MoyasarWebhook>("webhook-verify-ok");
	const next = {
		...old,
		id: "7f2c56aa-d506-4fcf-9e8a-8ca73ab37ef3",
		verified: false,
		created_at: new Date().toISOString(),
	};
	const webhooks = new Map([[old.id, old]]);
	const options = { client, url: old.url, sharedSecret: "new-secret", events: ["payment_paid"] };
	vi.spyOn(client, "listWebhooks").mockImplementation(async () => ({
		webhooks: [...webhooks.values()],
		meta: { current_page: 1, next_page: null },
	}));
	vi.spyOn(client, "deleteWebhook").mockImplementation(async (id) => {
		webhooks.delete(id);
	});
	vi.spyOn(client, "createWebhook").mockImplementation(async () => {
		webhooks.set(next.id, next);
		// The server has created the new webhook. A second instance boots before the creator resumes.
		await ensureMoyasarWebhook(options);
		return next;
	});
	const result = await ensureMoyasarWebhook({ ...options, recreate: true });
	expect([...webhooks.keys()]).toContain(result.webhook.id);
});

it("keeps a mada-only Tap replay from handing out an unrestricted hosted page", async () => {
	const charge = chargeFixture("charge-initiated-sar");
	const routes = fakeFetch([{ method: "POST", path: "/v2/charges", body: charge }]);
	const result = await tap(routes)
		.createCheckout(checkoutInput({ allowedMethods: ["mada"] }), ctx)
		.catch(() => undefined);
	expect(routes.calls[0]?.body).toMatchObject({ source: { id: "src_sa.mada" } });
	expect(result?.checkoutUrl).toBeUndefined();
});

it("scrubs diagnostic text from a legitimate Moyasar merchant reference in the success log", async () => {
	const { provider } = moyasarApi();
	const marker = "review-private-reference";
	const input = invoiceInput({ orderReferenceId: `https://merchant.example/order/${marker}` });
	const invoice = createdInvoiceBody(input.idempotencyKey);
	invoice.metadata = { ...invoice.metadata, gcc_order_reference: input.orderReferenceId };
	vi.spyOn(provider.client, "createInvoice").mockResolvedValue(invoice);
	const log = silentContext();
	await provider.createCheckout(input, log);
	expect(log.messages.map((row) => row.msg).join(" ")).not.toContain(marker);
});

it("does not fail a named card-refund attempt on a later invoice that changes its source to SADAD", async () => {
	const { provider } = moyasarApi();
	const row = invoiceFixture("invoice-captured");
	const payment = row.payments?.[0];
	if (!payment) throw new Error("Missing captured payment fixture");
	const changed = { ...payment, source: { type: "sadadbill" } };
	vi.spyOn(provider.client, "getInvoice")
		.mockResolvedValueOnce(row)
		.mockResolvedValue({ ...row, payments: [changed] });
	vi.spyOn(provider.client, "refundPayment").mockRejectedValue(new Error("lost response"));
	vi.spyOn(provider.client, "getPayment").mockResolvedValue(changed);
	const result = await provider.refund(
		row.id,
		{ totalAmount: { amount: "1.00", currency: "SAR" }, idempotencyKey: "review" },
		ctx,
	);
	expect(result.state).toBe("unknown");
	expect((await provider.fetchRefund(row.id, result.refundId, ctx)).state).toBe("unknown");
});

it("uses the individual refund body even if a later list row repeats the verified ID", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const full = refundFixture("refund-get-sar");
	const stale = { ...full, amount: 3, reference: { idempotent: "stale-list-key" } };
	charge.refunds = { refund: [stale] };
	// Its own request key (round 24, adapter blocker 1: `withOwnKey`): a shared key is contested.
	const cursor = withOwnKey({ ...full, id: "re_cursor", amount: 1 });
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{
			method: "POST",
			path: "/v2/refunds/list",
			times: 1,
			body: { refunds: [full, cursor], has_more: true },
		},
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [stale], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${full.id}`, body: full },
	]);
	const state = await tap(routes).fetchOrder(charge.id, ctx);
	expect(routes.calls.some((call) => call.path === `/v2/refunds/${full.id}`)).toBe(true);
	// Rewritten in round 26 (one key decision): the individual body still books the amount, but the
	// stale list copy of the same refund states another key, and the owner's own copy stating another
	// key contradicts it (round 26, adapter blocker 2). No key is attributed while it is listed.
	const booked = state.operations?.find((row) => row.id === full.id);
	expect(booked).toMatchObject({ amountMinor: 200 });
	expect(booked?.requestKey).toBeUndefined();
	expect(state.incompleteKind).toBe("gap");
});

it.each([
	null,
	3,
])("refuses a Moyasar invoice list that skips page two (next_page=%s)", async (next_page) => {
	const { provider } = moyasarApi();
	const invoice = createdInvoiceBody();
	vi.spyOn(provider.client, "listInvoices")
		.mockResolvedValueOnce({
			invoices: [invoice],
			meta: { current_page: 1, next_page, total_pages: 3 },
		})
		.mockResolvedValue({
			invoices: [],
			meta: { current_page: 3, next_page: null, total_pages: 3 },
		});
	vi.spyOn(provider.client, "getInvoice").mockResolvedValue(invoice);
	await expect(provider.findCheckoutsByReference("ord_fixture_1", ctx)).rejects.toThrow();
});

const fixtureRoot = "tests/fixtures/tap";
const files = readdirSync(fixtureRoot, { recursive: true, encoding: "utf8" }).filter((name) =>
	name.endsWith(".json"),
);
const signed = files.filter((name) => name.startsWith("webhooks/")).sort();
it("checks the complete fixture inventory for signatures", () => {
	expect(files).toHaveLength(30);
	expect(signed).toHaveLength(8);
	for (const name of files.filter((name) => !signed.includes(name))) {
		const response = JSON.parse(readFileSync(join(fixtureRoot, name), "utf8"));
		expect(response.headers?.hashstring, name).toBeUndefined();
		expect(response.rawBody, name).toBeUndefined();
	}
});
it.each(signed)("independently signs %s", (name) => {
	const recording = JSON.parse(readFileSync(join(fixtureRoot, name), "utf8"));
	const body = JSON.parse(recording.rawBody);
	const decimals = ["KWD", "BHD", "OMR", "JOD"].includes(body.currency) ? 3 : 2;
	const fields = [
		["id", body.id],
		["amount", Number(body.amount).toFixed(decimals)],
		["currency", body.currency],
		["gateway_reference", body.reference?.gateway ?? ""],
		["payment_reference", body.reference?.payment ?? ""],
		["status", body.status],
		["created", body.object === "refund" ? body.created : body.transaction.created],
	];
	const message = fields.map(([name, value]) => `x_${name}${value}`).join("");
	expect(createHmac("sha256", TAP_FIXTURE_SECRET_KEY).update(message).digest("hex")).toBe(
		recording.headers.hashstring,
	);
});

it("keeps an unreadable Tap list error from becoming proof of an empty continuation", async () => {
	const routes = fakeFetch([
		{
			method: "POST",
			path: "/v2/refunds/list",
			status: 400,
			body: {
				errors: [
					{ code: "1251", description: "Refunds not found" },
					{ description: "list could not be completed" },
				],
			},
		},
	]);
	await expect(tap(routes).client.listRefunds({ charges: ["chg_review"] })).rejects.toThrow();
});

it("keeps Moyasar setup from creating a webhook on a prematurely terminal list", async () => {
	const { client } = moyasarApi().provider;
	const old = apiBody<MoyasarWebhook>("webhook-verify-ok");
	vi.spyOn(client, "listWebhooks").mockResolvedValue({
		webhooks: [],
		meta: { current_page: 1, next_page: null, total_pages: 2 },
	});
	const create = vi.spyOn(client, "createWebhook").mockResolvedValue(old);
	await ensureMoyasarWebhook({
		client,
		url: old.url,
		sharedSecret: "review",
		events: ["payment_paid"],
	}).catch(() => undefined);
	expect(create).not.toHaveBeenCalled();
});

it("enforces Tap's documented 168-hour automatic authorization action limit", async () => {
	const routes = fakeFetch([
		{ method: "POST", path: "/v2/authorize", status: 400, body: { errors: [{ code: "1117" }] } },
	]);
	await tap(routes)
		.client.createAuthorize({
			amount: 1,
			currency: "SAR",
			source: { id: "tok_review" },
			redirect: { url: "https://merchant.example/return" },
			customer: { first_name: "Test", email: "tester@example.com" },
			auto: { type: "VOID", time: 169 },
		})
		.catch(() => undefined);
	expect(routes.calls).toHaveLength(0);
});

it.each([
	{ charge_id: "chg_different" },
	{ currency: "KWD" },
])("withholds an embedded refund if the list contradicts ownership or currency and its detail is unavailable (%o)", async (contradiction) => {
	const charge = chargeFixture("charge-captured-sar");
	const full = refundFixture("refund-get-sar");
	charge.refunds = { refund: [{ id: full.id, status: "REFUNDED", amount: 2, currency: "SAR" }] };
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{
			method: "POST",
			path: "/v2/refunds/list",
			body: { refunds: [{ ...full, ...contradiction }] },
		},
		{
			method: "GET",
			path: `/v2/refunds/${full.id}`,
			body: { errors: [{ code: "9997" }] },
			status: 400,
		},
	]);
	const state = await tap(routes)
		.fetchOrder(charge.id, ctx)
		.catch(() => undefined);
	expect(state?.refundedAmountMinor ?? 0).toBe(0);
});

// ---------------------------------------------------------------------------------------------
// Further cases for each finding
// ---------------------------------------------------------------------------------------------

const refundRequest = {
	idempotencyKey: "request-42",
	merchantRefundId: "return-42",
	amountMinor: 200,
	currency: "SAR" as const,
};

describe("blocker 1: a Tap refund is selected only by its request key", () => {
	it("finds the keyed refund through its own read, not the earlier reference-only one", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const keyed = refundFixture("refund-get-sar");
		const dashboard = { ...keyed, id: "re_dashboard", reference: { merchant: "return-42" } };
		keyed.reference = { merchant: "return-42", idempotent: "request-42" };
		charge.refunds = { refund: [dashboard, keyed] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			// The list still lags: only the earlier refund is listed.
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [dashboard], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${keyed.id}`, body: keyed },
		]);
		const lookup = await tap(routes).findRefund(charge.id, refundRequest, ctx);
		expect(lookup).toMatchObject({
			status: "found",
			operation: { id: keyed.id, requestKey: "request-42", amountMinor: 200 },
		});
		expect(routes.calls.some((call) => call.path === `/v2/refunds/${dashboard.id}`)).toBe(false);
	});

	it("is inconclusive, not found, when the only same-reference refund's own read shows no key", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const dashboard = {
			...refundFixture("refund-get-sar"),
			id: "re_dashboard",
			reference: { merchant: "return-42" },
		};
		charge.refunds = { refund: [dashboard] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [dashboard], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${dashboard.id}`, body: dashboard },
		]);
		expect(withoutOrder(await tap(routes).findRefund(charge.id, refundRequest, ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("no refund carries this request's key"),
		});
	});

	it("treats a listed row with the request's key under another charge as a contradiction", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const keyed = {
			...refundFixture("refund-get-sar"),
			charge_id: "chg_other",
			reference: { idempotent: "request-42" },
		};
		charge.refunds = { refund: [] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [keyed], has_more: false } },
		]);
		expect(withoutOrder(await tap(routes).findRefund(charge.id, refundRequest, ctx))).toEqual({
			status: "inconclusive",
			reason: expect.stringContaining("names another charge"),
		});
	});
});

describe("blocker 2: Moyasar setup and rotation interleave safely", () => {
	function stateful(client: ReturnType<typeof moyasarApi>["provider"]["client"]) {
		const old = apiBody<MoyasarWebhook>("webhook-verify-ok");
		const webhooks = new Map([[old.id, old]]);
		vi.spyOn(client, "listWebhooks").mockImplementation(async () => ({
			webhooks: [...webhooks.values()],
			meta: { current_page: 1, next_page: null },
		}));
		vi.spyOn(client, "deleteWebhook").mockImplementation(async (id) => {
			webhooks.delete(id);
		});
		vi.spyOn(client, "getWebhook").mockImplementation(async (id) => {
			const webhook = webhooks.get(id);
			if (!webhook) {
				throw new PaymentProviderError("moyasar", "moyasar: Object not found", { status: 404 });
			}
			return webhook;
		});
		return { old, webhooks };
	}

	it("ends with only the rotation's webhook once it verifies, while the overlapping boot deletes nothing", async () => {
		const { client } = moyasarApi().provider;
		const { old, webhooks } = stateful(client);
		const next = { ...old, id: "7f2c56aa-d506-4fcf-9e8a-8ca73ab37ef3", verified: false };
		const options = { client, url: old.url, sharedSecret: "new-secret", events: ["payment_paid"] };
		let boot: Awaited<ReturnType<typeof ensureMoyasarWebhook>> | undefined;
		vi.spyOn(client, "createWebhook").mockImplementation(async () => {
			webhooks.set(next.id, { ...next, created_at: new Date().toISOString() });
			boot = await ensureMoyasarWebhook(options);
			// The engine's handshake verifies the new webhook while the rotation waits.
			webhooks.set(next.id, { ...next, verified: true });
			return next;
		});
		const result = await ensureMoyasarWebhook({
			...options,
			recreate: true,
			sleep: async () => {},
		});
		expect(boot).toMatchObject({ action: "reused", webhook: { id: old.id }, deleted: [] });
		expect(boot?.retained).toEqual([next.id]);
		expect(result).toMatchObject({ webhook: { id: next.id }, deleted: [old.id], retained: [] });
		expect([...webhooks.keys()]).toEqual([next.id]);
	});

	it("leaves a verified webhook when two rotations overlap", async () => {
		const { client } = moyasarApi().provider;
		const { old, webhooks } = stateful(client);
		const first = { ...old, id: "11111111-1111-4111-8111-111111111111", verified: false };
		const second = { ...old, id: "22222222-2222-4222-8222-222222222222", verified: true };
		const options = {
			client,
			url: old.url,
			sharedSecret: "new-secret",
			events: ["payment_paid"],
			recreate: true,
			sleep: async () => {},
		};
		let creates = 0;
		vi.spyOn(client, "createWebhook").mockImplementation(async () => {
			creates += 1;
			if (creates === 1) {
				webhooks.set(first.id, { ...first, created_at: new Date(Date.now() - 1000).toISOString() });
				// A second rotation lists the first one's new webhook and replaces it.
				await ensureMoyasarWebhook(options);
				return first;
			}
			webhooks.set(second.id, { ...second, created_at: new Date().toISOString() });
			return second;
		});
		const result = await ensureMoyasarWebhook(options);
		// The first rotation's webhook is gone, so it stops waiting and deletes nothing more.
		expect(result).toMatchObject({ webhook: { id: first.id }, deleted: [] });
		expect([...webhooks.keys()]).toEqual([second.id]);
		expect(webhooks.get(second.id)?.verified).toBe(true);
	});

	it("refuses a webhook listing that jumps over a page", async () => {
		const { client } = moyasarApi().provider;
		vi.spyOn(client, "listWebhooks").mockResolvedValue({
			webhooks: [],
			meta: { current_page: 1, next_page: 3, total_pages: 3 },
		});
		const create = vi.spyOn(client, "createWebhook");
		await expect(
			ensureMoyasarWebhook({
				client,
				url: "https://merchant.example/hook",
				sharedSecret: "review",
				events: ["payment_paid"],
			}),
		).rejects.toThrow(/webhook listing is incomplete: page 1 names page 3/);
		expect(create).not.toHaveBeenCalled();
	});
});

describe("important 1: a Tap replay never widens the requested method selection", () => {
	const withSource = (name: string, id: string) => {
		const charge = chargeFixture(name);
		return { ...charge, source: { ...charge.source, id } };
	};

	it.each([
		["a mada-only request and a mada page", ["mada" as const], "src_sa.mada"],
		["an unrestricted request and an unrestricted page", undefined, "src_all"],
		["an unrestricted request and a narrower page", undefined, "src_sa.mada"],
		["a mada-only request and a payment token (no evidence)", ["mada" as const], "tok_review"],
	])("hands out the page for %s", async (_name, allowedMethods, source) => {
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/charges", body: withSource("charge-initiated-sar", source) },
		]);
		const input = checkoutInput(allowedMethods ? { allowedMethods } : {});
		expect((await tap(routes).createCheckout(input, ctx)).checkoutUrl).toBeDefined();
	});

	it("refuses an actionable card page for a mada-only request with an identity error", async () => {
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/charges", body: withSource("charge-initiated-sar", "src_card") },
		]);
		const error = await tap(routes)
			.createCheckout(checkoutInput({ allowedMethods: ["mada"] }), ctx)
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(isDefinitiveRejection(error)).toBe(false);
		expect((error as Error).message).toMatch(/src_card, but this request asked for src_sa\.mada/);
	});

	it("returns a replay that is no longer payable without a page, whatever its source", async () => {
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/charges", body: withSource("charge-captured-sar", "src_all") },
		]);
		const result = await tap(routes).createCheckout(
			checkoutInput({ allowedMethods: ["mada"] }),
			ctx,
		);
		expect(result.checkoutUrl).toBeUndefined();
		expect(result.status).toBe("fully_captured");
	});
});

describe("important 2: Moyasar diagnostics never carry the merchant reference", () => {
	const marker = "review-private-reference";
	const reference = `https://merchant.example/order/${marker}`;

	it.each([
		[{ current_page: 2, next_page: null }],
		[{ current_page: 1, next_page: 3 }],
		[{ current_page: 1, next_page: null, total_pages: 2 }],
	])("keeps it out of the page-number error for %o, and searches with the original", async (meta) => {
		const { provider } = moyasarApi();
		const list = vi
			.spyOn(provider.client, "listInvoices")
			.mockResolvedValue({ invoices: [], meta });
		const error = await provider
			.findCheckoutsByReference(reference, ctx)
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect((error as Error).message).toMatch(/invoice search is incomplete/);
		expect((error as Error).message).not.toContain(marker);
		expect(list).toHaveBeenCalledWith({
			page: 1,
			metadata: { [MOYASAR_ORDER_REFERENCE_KEY]: reference },
		});
	});

	it("keeps it out of the too-many-pages error", async () => {
		const { provider } = moyasarApi();
		let page = 0;
		vi.spyOn(provider.client, "listInvoices").mockImplementation(async () => {
			page += 1;
			return { invoices: [], meta: { current_page: page, next_page: page + 1 } };
		});
		const error = await provider
			.findCheckoutsByReference(reference, ctx)
			.catch((caught: unknown) => caught);
		expect((error as Error).message).toMatch(/more than 5 pages/);
		expect((error as Error).message).not.toContain(marker);
	});

	it("logs the invoice ID on a successful checkout", async () => {
		const { provider } = moyasarApi();
		const input = invoiceInput({ orderReferenceId: reference });
		const invoice = createdInvoiceBody(input.idempotencyKey);
		invoice.metadata = { ...invoice.metadata, gcc_order_reference: reference };
		vi.spyOn(provider.client, "createInvoice").mockResolvedValue(invoice);
		const log = silentContext();
		await provider.createCheckout(input, log);
		expect(log.messages).toContainEqual({
			level: "info",
			msg: `moyasar: created invoice ${invoice.id}`,
		});
	});
});

describe("important 3 and 4: Tap keeps a refund's verified body and its conflicts by ID", () => {
	it("uses the individual body whichever page shows the stale copy first", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const full = refundFixture("refund-get-sar");
		const stale = { ...full, amount: 3, reference: { idempotent: "stale-list-key" } };
		charge.refunds = { refund: [{ id: full.id, amount: 2, currency: "SAR", status: "REFUNDED" }] };
		// Its own request key (round 24, adapter blocker 1: `withOwnKey`): a shared key is contested.
		const cursor = withOwnKey({ ...full, id: "re_cursor", amount: 1 });
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				times: 1,
				body: { refunds: [stale, cursor], has_more: true },
			},
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [full], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${full.id}`, body: full },
		]);
		const state = await tap(routes).fetchOrder(charge.id, ctx);
		// Rewritten in round 26 (one key decision): the individual body still books the amount once,
		// whichever page shows the stale copy first, but that copy states another key for the same
		// refund, which contradicts its attribution (round 26, adapter blocker 2): no key is attributed.
		const booked = state.operations?.filter((row) => row.id === full.id);
		expect(booked).toEqual([expect.objectContaining({ amountMinor: 200 })]);
		expect(booked?.[0]?.requestKey).toBeUndefined();
	});

	it("withholds the entry when the listed copies disagree and the read fails", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const full = refundFixture("refund-get-sar");
		charge.refunds = { refund: [{ id: full.id, amount: 2, currency: "SAR", status: "REFUNDED" }] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { refunds: [full, { ...full, reference: { idempotent: "another" } }] },
			},
			{
				method: "GET",
				path: `/v2/refunds/${full.id}`,
				status: 400,
				body: { errors: [{ code: "9997" }] },
			},
		]);
		const state = await tap(routes).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.operations?.some((row) => row.id === full.id)).toBe(false);
	});

	it.each([
		{ charge_id: "chg_different" },
		{ currency: "KWD" },
	])("books the entry from a consistent individual read despite the listed %o", async (contradiction) => {
		const charge = chargeFixture("charge-captured-sar");
		const full = refundFixture("refund-get-sar");
		charge.refunds = { refund: [{ id: full.id, status: "REFUNDED", amount: 2, currency: "SAR" }] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { refunds: [{ ...full, ...contradiction }] },
			},
			{ method: "GET", path: `/v2/refunds/${full.id}`, body: full },
		]);
		const state = await tap(routes).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(200);
		// Rewritten in round 26 (one key decision): the consistent read still books the money, but the
		// listed copy stating the key names another charge or currency. A claim counts whatever its
		// usability (residual y1, adapter blocker 1), so the key stays off the booking, and it is a gap.
		expect(state.operations?.find((row) => row.id === full.id)?.requestKey).toBeUndefined();
		expect(state.incompleteKind).toBe("gap");
	});
});

describe("important 5: a named Moyasar attempt fails only on a verified void", () => {
	const voidedInvoice = () => {
		const invoice = invoiceFixture("invoice-voided");
		const payment = invoice.payments?.[0];
		if (!payment) throw new Error("Missing voided payment fixture");
		return { invoice, payment };
	};

	it("fails an attempt on a verified terminal void of its card payment", async () => {
		const { provider } = moyasarApi();
		const { invoice, payment } = voidedInvoice();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(invoice);
		const id = `${payment.id}:refund-attempt:review`;
		expect(await provider.fetchRefund(invoice.id, id, ctx)).toMatchObject({
			state: "failed",
			amountMinor: 0,
			requestKey: "review",
		});
	});

	it("keeps an attempt unknown when the void read also names a SADAD source", async () => {
		const { provider } = moyasarApi();
		const { invoice, payment } = voidedInvoice();
		const changed = { ...payment, source: { type: "sadadbill" } };
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue({ ...invoice, payments: [changed] });
		const id = `${payment.id}:refund-attempt:review`;
		expect((await provider.fetchRefund(invoice.id, id, ctx)).state).toBe("unknown");
	});
});

describe("important 6: Moyasar reads numbered pages one after another", () => {
	it("accepts consecutive pages that end where total_pages says", async () => {
		const { provider } = moyasarApi();
		const invoice = createdInvoiceBody();
		vi.spyOn(provider.client, "listInvoices")
			.mockResolvedValueOnce({
				invoices: [],
				meta: { current_page: 1, next_page: 2, total_pages: 2 },
			})
			.mockResolvedValueOnce({
				invoices: [invoice],
				meta: { current_page: 2, next_page: null, total_pages: 2 },
			});
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(invoice);
		const states = await provider.findCheckoutsByReference("ord_fixture_1", ctx);
		expect(states.map((state) => state.providerOrderId)).toEqual([invoice.id]);
	});
});

describe("important 7: Tap's empty list needs the code on every original entry", () => {
	it.each([
		[[{ code: "1251", description: "Refunds not found" }]],
		[[{ code: 1251 }, { code: "1251", description: "Refunds not found" }]],
	])("returns an empty list for %o", async (errors) => {
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/refunds/list", status: 400, body: { errors } },
		]);
		expect(await tap(routes).client.listRefunds({ charges: ["chg_review"] })).toMatchObject({
			refunds: [],
		});
	});

	it.each([
		[["1251"]],
		[[{ code: "1251" }, null]],
		[[{ code: "1251" }, { code: "" }]],
	])("refuses an envelope with an unreadable entry: %o", async (errors) => {
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/refunds/list", status: 400, body: { errors } },
		]);
		await expect(tap(routes).client.listRefunds({ charges: ["chg_review"] })).rejects.toThrow();
	});
});

describe("nit: Tap's automatic authorization action stays within 1-168 hours", () => {
	const authorize = (time: number) => ({
		amount: 1,
		currency: "SAR",
		source: { id: "tok_review" },
		redirect: { url: "https://merchant.example/return" },
		customer: { first_name: "Test", email: "tester@example.com" },
		auto: { type: "VOID" as const, time },
	});

	it("dispatches 168 hours", async () => {
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/authorize", status: 400, body: { errors: [{ code: "1117" }] } },
		]);
		await tap(routes)
			.client.createAuthorize(authorize(168))
			.catch(() => undefined);
		expect(routes.calls).toHaveLength(1);
	});

	it("refuses 0 hours before dispatch", async () => {
		const routes = fakeFetch([]);
		await expect(tap(routes).client.createAuthorize(authorize(0))).rejects.toThrow();
		expect(routes.calls).toHaveLength(0);
	});
});
