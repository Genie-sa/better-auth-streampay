/**
 * Round 7 adapter review (Moyasar and Tap). The first block ports the review's repros
 * (`review-r7-adapters.md`), adapted to the live tree; the blocks after it cover the edges each
 * fix decided. Findings: B1-B3, I1-I7, N1.
 */
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { fromMoyasarInvoice } from "../../src/payments/providers/moyasar/adapter";
import type { MoyasarWebhook } from "../../src/payments/providers/moyasar/types";
import { ensureMoyasarWebhook } from "../../src/payments/providers/moyasar/webhook";
import {
	fromTapCharge,
	minorToTapAmount,
	tapAmountToMinor,
	tapCheckoutExpiresAt,
	toTapCanonicalEvents,
} from "../../src/payments/providers/tap/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type { TapCharge } from "../../src/payments/providers/tap/types";
import { formatTapDecimal } from "../../src/payments/providers/tap/webhook";
import { moyasarApi } from "./_moyasar-api";
import {
	apiBody,
	createdInvoiceBody,
	invoiceFixture,
	checkoutInput as moyasarInput,
	silentContext,
} from "./providers/moyasar/helpers";
import {
	chargeFixture,
	checkoutInput,
	fakeFetch,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	tapError,
	webhookPayload,
} from "./providers/tap/helpers";

const ctx = silentContext();
const captured = () => chargeFixture("charge-captured-sar");
const initiated = () => chargeFixture("charge-initiated-sar");
const refund = () => refundFixture("refund-get-sar");
const provider = (routes: ReturnType<typeof fakeFetch>, now?: number) =>
	createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: routes.fetch },
		now === undefined ? {} : { now: () => new Date(now) },
	);

it("gives no capture ID to a distinct void operation in either observation path", () => {
	const charge = captured();
	const voided = { ...charge, status: "VOID" };
	const captureId = fromTapCharge(charge).operations?.find((row) => row.kind === "captured")?.id;
	expect(captureId).toBe(charge.id);
	const operation = fromTapCharge(voided).operations?.find((row) => row.kind === "voided");
	const event = toTapCanonicalEvents(voided).find((row) => row.kind === "voided");
	expect(operation?.id).toBe(event?.voidId);
	expect(operation?.id).not.toBe(captureId);
});

it.each([
	{ charge_id: "chg_other" },
	{ live_mode: true },
])("skips or refuses an embedded refund with contradictory identity %o", async (conflict) => {
	const charge = captured();
	charge.refunds = { refund: [{ ...refund(), ...conflict }] };
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [] } },
	]);
	const state = await provider(routes)
		.fetchOrder(charge.id, ctx)
		.catch(() => undefined);
	expect(state?.refundedAmountMinor ?? 0).toBe(0);
});

it("does not combine one refund's embedded amount with a contradicting full refund's request key", () => {
	const charge = captured();
	const full = refund();
	charge.refunds = { refund: [{ id: full.id, amount: 3, currency: "SAR", status: "REFUNDED" }] };
	let operations: ReturnType<typeof fromTapCharge>["operations"];
	try {
		operations = fromTapCharge(charge, [full]).operations;
	} catch {
		return;
	}
	expect(operations).not.toContainEqual(
		expect.objectContaining({
			id: full.id,
			amountMinor: 300,
			requestKey: full.reference?.idempotent,
		}),
	);
});

it("refuses an authorization as a candidate for a lost charge create", async () => {
	const row = { ...initiated(), id: "auth_review", object: "authorize" };
	const routes = fakeFetch([
		{ method: "POST", path: "/v2/charges/list", body: { charges: [row] } },
		{ method: "GET", path: /^\/v2\/authorize\//, body: row },
	]);
	const result = await provider(routes)
		.findCheckoutsByReference("gccpay-fx-1", ctx, {
			idempotencyKey: checkoutInput().idempotencyKey,
		})
		.catch(() => []);
	expect(result).toEqual([]);
});

it("keeps a shorter recorded lifetime on a replay that asks for an hour", async () => {
	const charge = initiated();
	delete charge.transaction?.expiry;
	charge.metadata = { gcc_expiry_minutes: "5" };
	const routes = fakeFetch([{ method: "POST", path: "/v2/charges", body: charge }]);
	const result = await provider(
		routes,
		Number(charge.transaction?.created) + 6 * 60000,
	).createCheckout(checkoutInput({ expiresInMinutes: 60 }), ctx);
	expect(result.checkoutUrl).toBeUndefined();
});

// Adapted: the snapshot predates the engine's `earlierExpiry`. A later read that lost both the
// record and the expiry can only assume Tap's 30-minute default (nothing else is known), so the
// provider reports it, and the plugin keeps the five minutes it stored and gates the page on them.
// The end-to-end replay is "Tap deadlines never grow through the engine" in tap-engine.test.ts.
it("keeps a five-minute deadline when a later Tap GET loses both expiry fields", async () => {
	const charge = initiated();
	delete charge.transaction?.expiry;
	const routes = fakeFetch([
		{
			method: "POST",
			path: "/v2/charges",
			body: { ...charge, metadata: { gcc_expiry_minutes: "5" } },
		},
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
	]);
	const created = Number(charge.transaction?.created);
	const api = provider(routes, created + 6 * 60000);
	const create = await api.createCheckout(checkoutInput({ expiresInMinutes: 5 }), ctx);
	expect(create.checkoutUrl).toBeUndefined();
	expect(create.expiresAt).toBe(new Date(created + 5 * 60000).toISOString());
	const later = await api.fetchOrder(charge.id, ctx);
	expect(later.expiresAt).toBe(new Date(created + 30 * 60000).toISOString());
});

it("retains the requested Moyasar invoice expiry when creation omits expired_at", async () => {
	const { provider } = moyasarApi();
	const input = moyasarInput({ expiresInMinutes: 5 });
	const create = vi
		.spyOn(provider.client, "createInvoice")
		.mockResolvedValue({ ...createdInvoiceBody(input.idempotencyKey), expired_at: null });
	const result = await provider.createCheckout(input, ctx);
	const sent = create.mock.calls[0]?.[0].expired_at;
	expect(typeof sent).toBe("string");
	expect(result.expiresAt).toBe(sent);
});

it("treats a refused Tap refund-list continuation as a gap even when the first code says empty", async () => {
	const row = refund();
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${row.charge_id}`, body: captured() },
		{
			method: "POST",
			path: "/v2/refunds/list",
			times: 1,
			body: { refunds: [row], has_more: true },
		},
		{
			method: "POST",
			path: "/v2/refunds/list",
			status: 400,
			body: { errors: [{ code: "1251" }, { code: "2107", description: "Authorization required" }] },
		},
		{ method: "GET", path: `/v2/refunds/${row.id}`, body: row },
	]);
	const result = await provider(routes).findRefund(
		row.charge_id,
		{ idempotencyKey: row.reference?.idempotent ?? "", currency: "SAR", amountMinor: 200 },
		ctx,
	);
	expect(result.status).toBe("inconclusive");
});

it("refuses a repeated terminal Tap page before confirming a single refund", async () => {
	const row = refund();
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${row.charge_id}`, body: captured() },
		{
			method: "POST",
			path: "/v2/refunds/list",
			times: 1,
			body: { refunds: [row], has_more: true },
		},
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [row], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${row.id}`, body: row },
	]);
	const result = await provider(routes).findRefund(
		row.charge_id,
		{ idempotencyKey: row.reference?.idempotent ?? "", currency: "SAR", amountMinor: 200 },
		ctx,
	);
	expect(result.status).toBe("inconclusive");
});

it("detects a Moyasar page that never delivered the requested page number", async () => {
	const { provider } = moyasarApi();
	const row = invoiceFixture("invoice-created");
	vi.spyOn(provider.client, "listInvoices")
		.mockResolvedValueOnce({
			invoices: [row],
			meta: { current_page: 1, next_page: 2, total_pages: 3 },
		})
		.mockResolvedValueOnce({
			invoices: [],
			meta: { current_page: 3, next_page: null, total_pages: 3 },
		});
	vi.spyOn(provider.client, "getInvoice").mockResolvedValue(row);
	await expect(
		provider.findCheckoutsByReference?.(row.metadata?.gcc_order_reference ?? "", ctx),
	).rejects.toThrow();
});

it("does not register another Moyasar webhook after a stuck continuation", async () => {
	const { provider } = moyasarApi();
	const row = apiBody<MoyasarWebhook>("webhook-verify-ok");
	vi.spyOn(provider.client, "listWebhooks").mockResolvedValue({
		webhooks: [],
		meta: { current_page: 1, next_page: 1 },
	});
	const create = vi.spyOn(provider.client, "createWebhook").mockResolvedValue(row);
	await ensureMoyasarWebhook({
		url: "https://example.invalid/hook",
		sharedSecret: "test",
		client: provider.client,
	}).catch(() => undefined);
	expect(create).not.toHaveBeenCalled();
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
	const invoice = invoiceFixture("invoice-after-failed-attempt");
	const payment = invoice.payments?.[0];
	if (!payment?.source) throw new Error("fixture missing payment source");
	payment.source.message = "Bearer review-fixture-only";
	const state = fromMoyasarInvoice(invoice);
	expect(JSON.stringify([state.failureReason, state.attempts, state.raw])).not.toContain(
		"review-fixture-only",
	);
});

it("scrubs the Tap object-status error that reaches checkout recovery diagnostics", async () => {
	const charge = { ...initiated(), status: "https://example.invalid/private-receipt" };
	const routes = fakeFetch([
		{ method: "POST", path: "/v2/charges/list", body: { charges: [charge] } },
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
	]);
	await expect(provider(routes).findCheckoutsByReference("gccpay-fx-1", ctx)).rejects.toMatchObject(
		{ message: expect.not.stringContaining("private-receipt") },
	);
});

it.each(["KWD", "BHD", "OMR"] as const)("round-trips ordinary minor amounts in %s", (currency) => {
	for (const minor of [1, 99, 100, 999, 1000, 1234, 999999]) {
		expect(tapAmountToMinor(minorToTapAmount(minor, currency), currency)).toBe(minor);
	}
	expect(() => tapAmountToMinor("1.2341", currency)).toThrow();
});

it("independently verifies all signed Tap fixture bodies", () => {
	const dir = "tests/fixtures/tap";
	const signed: string[] = [];
	let unsigned = 0;
	for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".json"))
		.sort()) {
		const file = JSON.parse(readFileSync(join(dir, name), "utf8"));
		if (!file.headers && !file.rawBody) {
			unsigned++;
			continue;
		}
		const body = JSON.parse(file.rawBody);
		const places = ["KWD", "BHD", "OMR", "JOD"].includes(body.currency) ? 3 : 2;
		const [whole, fraction = ""] = String(body.amount).split(".");
		expect(fraction.length).toBeLessThanOrEqual(places);
		const amount = `${whole}.${fraction.padEnd(places, "0")}`;
		const created = body.object === "refund" ? body.created : body.transaction.created;
		const ref = body.reference ?? {};
		const input = `x_id${body.id}x_amount${amount}x_currency${body.currency}x_gateway_reference${ref.gateway ?? ""}x_payment_reference${ref.payment ?? ""}x_status${body.status}x_created${created}`;
		expect(createHmac("sha256", TAP_FIXTURE_SECRET_KEY).update(input).digest("hex"), name).toBe(
			file.headers.hashstring,
		);
		signed.push(name);
	}
	expect(signed).toHaveLength(8);
	expect(unsigned).toBe(22);
});

it("keeps the requested webhook when create returns a verified replacement at another URL", async () => {
	const { provider } = moyasarApi();
	const old = { ...apiBody<MoyasarWebhook>("webhook-verify-ok"), events: ["payment_failed"] };
	vi.spyOn(provider.client, "listWebhooks").mockResolvedValue({
		webhooks: [old],
		meta: { current_page: 1, next_page: null },
	});
	vi.spyOn(provider.client, "createWebhook").mockResolvedValue({
		...old,
		id: "other",
		url: "https://other.invalid/hook",
		events: ["payment_paid"],
		verified: true,
	});
	const remove = vi.spyOn(provider.client, "deleteWebhook").mockResolvedValue(undefined);
	await ensureMoyasarWebhook({
		url: old.url,
		events: ["payment_paid"],
		sharedSecret: "test",
		client: provider.client,
	}).catch(() => undefined);
	expect(remove).not.toHaveBeenCalled();
});

it("keeps an error map's quoted field name out of Tap discovery logs", async () => {
	const charge = captured();
	const marker = "https://example.invalid/receipt/review-marker";
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{
			method: "POST",
			path: "/v2/refunds/list",
			status: 400,
			body: { message: "Invalid field", errors: { [marker]: ["is unknown"] } },
		},
	]);
	const context = silentContext();
	await provider(routes).fetchOrder(charge.id, context);
	expect(context.messages.some((log) => log.msg.includes("Invalid field"))).toBe(true);
	expect(context.messages.some((log) => log.msg.includes(marker))).toBe(false);
});

it("keeps a future journal timestamp inside the period or reports the checkout search incomplete", async () => {
	const now = Date.now();
	const first = now + 3600000 + 60000;
	const charge = initiated();
	const routes = fakeFetch([
		{ method: "POST", path: "/v2/charges/list", body: { charges: [charge] } },
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
	]);
	try {
		const states = await provider(routes).findCheckoutsByReference("gccpay-fx-1", ctx, {
			firstRequestedAt: new Date(first).toISOString(),
			idempotencyKey: checkoutInput().idempotencyKey,
		});
		if (states.length === 0) return;
	} catch {
		return;
	}
	const sent = routes.calls[0]?.body as { period: { date: { to: number } } };
	expect(sent.period.date.to).toBeGreaterThanOrEqual(first);
});

it("keeps Moyasar's request-specific outcomes apart from the capture, void and successful refund", async () => {
	const { provider } = moyasarApi();
	const invoice = invoiceFixture("invoice-captured");
	const payment = invoice.payments?.[0];
	if (!payment) throw new Error("missing payment");
	vi.spyOn(provider.client, "getInvoice").mockResolvedValue(invoice);
	vi.spyOn(provider.client, "refundPayment").mockRejectedValue(new Error("lost"));
	vi.spyOn(provider.client, "getPayment")
		.mockResolvedValueOnce(payment)
		.mockResolvedValueOnce({ ...payment, status: "voided" })
		.mockResolvedValueOnce({ ...payment, status: "refunded", refunded: 100 });
	const send = (key: string) =>
		provider.refund(
			invoice.id,
			{ idempotencyKey: key, totalAmount: { amount: "1.00", currency: "SAR" } },
			ctx,
		);
	const unknown = await send("A");
	const failed = await send("B");
	const succeeded = await send("C");
	expect(unknown.operations?.[0]).toMatchObject({
		id: `${payment.id}:refund-attempt:A`,
		requestKey: "A",
		state: "unknown",
	});
	expect(failed.operations?.[0]).toMatchObject({
		id: `${payment.id}:refund-attempt:B`,
		requestKey: "B",
		state: "failed",
	});
	expect(succeeded.operations?.[0]).toMatchObject({
		id: `${payment.id}:refund`,
		state: "succeeded",
	});
	expect(await provider.fetchRefund?.(invoice.id, unknown.refundId, ctx)).toMatchObject({
		id: unknown.refundId,
		requestKey: "A",
		state: "unknown",
	});
	// Review round 13, important 1: a voided purchase on a paid invoice lists its capture first now,
	// so the void is found by kind.
	const voided = fromMoyasarInvoice({
		...invoice,
		payments: [{ ...payment, status: "voided" }],
	}).operations?.find((operation) => operation.kind === "voided");
	expect(
		new Set([payment.id, voided?.id, unknown.refundId, failed.refundId, succeeded.refundId]).size,
	).toBe(5);
});

it.each([
	"KWD",
	"BHD",
	"OMR",
] as const)("rejects a positive sub-minor JSON amount in %s even in scientific notation", (currency) => {
	expect(() => tapAmountToMinor(1e-21, currency)).toThrow();
});

it.each([
	["src_card", "SAR"],
	["src_sa.mada", "SAR"],
	["src_apple_pay", "SAR"],
	["src_google_pay", "SAR"],
	["src_samsung_pay", "SAR"],
	["src_kw.knet", "KWD"],
	["src_bh.benefit", "BHD"],
	["src_qa.qpay", "QAR"],
	["src_omannet", "OMR"],
	["src_eg.fawry", "EGP"],
])("checks hosted-page payability for %s in %s", (id, currency) => {
	const charge = { ...initiated(), currency, source: { id } };
	const start = Number(charge.transaction?.created);
	const at = (status: string, elapsed: number) =>
		fromTapCharge({ ...charge, status }, [], { now: () => new Date(start + elapsed) }).checkoutUrl;
	expect(at("INITIATED", 1)).toBe(charge.transaction?.url);
	expect(at("IN_PROGRESS", 1)).toBe(id === "src_eg.fawry" ? charge.transaction?.url : undefined);
	expect(at("INITIATED", 30 * 60000)).toBeUndefined();
	for (const status of ["TIMEDOUT", "UNKNOWN", "FAILED", "ABANDONED", "CAPTURED"])
		expect(at(status, 1)).toBeUndefined();
});

// ---------------------------------------------------------------------------------------------
// Edges of each fix
// ---------------------------------------------------------------------------------------------

const MINUTE = 60_000;
const embedded = (overrides: Record<string, unknown> = {}) => {
	const full = refund();
	return { id: full.id, amount: 2, currency: "SAR", status: "REFUNDED", ...overrides };
};

describe("B1: an embedded refund is booked only with a consistent parent, mode and amount", () => {
	it("books a contradicting entry once the refund's own read shows it on this charge", async () => {
		const charge = captured();
		const full = refund();
		charge.refunds = { refund: [embedded({ charge_id: "chg_other" })] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [] } },
			{ method: "GET", path: `/v2/refunds/${full.id}`, body: full },
		]);
		const state = await provider(routes).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(200);
		// Rewritten in round 26 (positive identity): the refund's own read still books the money, but
		// the charge's entry of it names another charge. A booking keeps its key only when no copy of
		// the refund contradicts it, so the key stays off and the read is a gap while the entry says so.
		expect(state.operations).toContainEqual(
			expect.objectContaining({ id: full.id, amountMinor: 200 }),
		);
		expect(state.operations?.find((op) => op.id === full.id)?.requestKey).toBeUndefined();
		expect(state.incompleteKind).toBe("gap");
	});

	it("withholds an entry whose listed copy has another amount until a refund read settles it", async () => {
		const charge = captured();
		const full = refund();
		charge.refunds = { refund: [embedded({ amount: 3 })] };
		const listed = (read: { status?: number; body: unknown }) =>
			fakeFetch([
				{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
				{ method: "POST", path: "/v2/refunds/list", body: { refunds: [full] } },
				{ method: "GET", path: `/v2/refunds/${full.id}`, ...read },
			]);
		const refused = await provider(
			listed({ status: 400, body: tapError("9997", "Provided id is invalid") }),
		).fetchOrder(charge.id, ctx);
		expect(refused.refundedAmountMinor).toBe(0);
		expect(refused.operations?.some((row) => row.id === full.id)).toBe(false);
		const read = await provider(listed({ body: full })).fetchOrder(charge.id, ctx);
		expect(read.refundedAmountMinor).toBe(200);
		// Rewritten in round 26 (positive identity): the refund read still settles the money, but the
		// charge's entry shows another amount. A booking keeps its key only when no copy of the refund
		// contradicts it, so the key stays off and the read is a gap while the entry says so.
		expect(read.operations).toContainEqual(
			expect.objectContaining({ id: full.id, amountMinor: 200 }),
		);
		expect(read.operations?.find((op) => op.id === full.id)?.requestKey).toBeUndefined();
		expect(read.incompleteKind).toBe("gap");
	});

	it("still lends an agreeing listed copy's keys to the entry", () => {
		const charge = captured();
		const full = refund();
		charge.refunds = { refund: [embedded()] };
		expect(fromTapCharge(charge, [full]).operations).toContainEqual(
			expect.objectContaining({
				id: full.id,
				amountMinor: 200,
				requestKey: full.reference?.idempotent,
			}),
		);
	});

	it("withholds a contradicting entry from a webhook snapshot", () => {
		const payload = {
			...webhookPayload("charge-captured-sar"),
			refunds: { refund: [embedded({ live_mode: true })] },
		};
		expect(toTapCanonicalEvents(payload).map((event) => event.kind)).toEqual(["captured"]);
	});
});

describe("B2: only an unambiguous empty envelope is an empty list, and cursors must advance", () => {
	const clientWith = (body: unknown) =>
		provider(fakeFetch([{ method: "POST", path: "/v2/refunds/list", status: 400, body }])).client;

	it("reads 1251 as no refunds only when every code in the envelope is 1251", async () => {
		await expect(
			clientWith({ errors: [{ code: "1251", description: "Refunds not found" }] }).listRefunds({
				charges: ["chg_x"],
			}),
		).resolves.toEqual({ refunds: [], has_more: false });
		await expect(
			clientWith({ errors: [{ code: "2107" }, { code: "1251" }] }).listRefunds({
				charges: ["chg_x"],
			}),
		).rejects.toBeInstanceOf(PaymentProviderError);
	});

	it("refuses a terminal checkout page that repeats its cursor", async () => {
		const row = initiated();
		const routes = fakeFetch([
			{
				method: "POST",
				path: "/v2/charges/list",
				times: 1,
				body: { charges: [row], has_more: true },
			},
			{ method: "POST", path: "/v2/charges/list", body: { charges: [row], has_more: false } },
			{ method: "GET", path: `/v2/charges/${row.id}`, body: row },
		]);
		await expect(provider(routes).findCheckoutsByReference("gccpay-fx-1", ctx)).rejects.toThrow(
			/incomplete: the list repeated page cursor/,
		);
	});
});

describe("B3: a lost checkout can only be a charge", () => {
	it("fails the search on a chg_ row whose object says otherwise", async () => {
		const row = { ...initiated(), object: "authorize" };
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/charges/list", body: { charges: [row] } },
			{ method: "GET", path: `/v2/charges/${row.id}`, body: initiated() },
		]);
		await expect(provider(routes).findCheckoutsByReference("gccpay-fx-1", ctx)).rejects.toThrow(
			/incomplete: a matching row .* is not a charge/,
		);
		expect(routes.calls.some((call) => call.method === "GET")).toBe(false);
	});

	it("still reads a known authorization through the authorization endpoint", async () => {
		const auth = { ...initiated(), id: "auth_known", object: "authorize" };
		const routes = fakeFetch([{ method: "GET", path: "/v2/authorize/auth_known", body: auth }]);
		expect((await provider(routes).fetchOrder("auth_known", ctx)).providerOrderId).toBe(
			"auth_known",
		);
	});
});

describe("I1: VOID is a failed charge, or an authorization's release under its own ID", () => {
	it("reads a charge-level VOID as declined, with no void and no capture", () => {
		const voided = { ...captured(), status: "VOID", response: { code: "401", message: "Void" } };
		const state = fromTapCharge(voided);
		expect(state).toMatchObject({
			status: "declined",
			capturedAmountMinor: 0,
			operations: [],
			failureReason: "Void (401)",
		});
		expect(state.attempts?.[0]?.status).toBe("failed");
		// Round 17 (adapter important 4): events are mapped from the webhook projection, which keeps
		// the response code and drops Tap's free-text message; the charge read above keeps both.
		expect(toTapCanonicalEvents(voided)).toMatchObject([{ kind: "declined", reason: "401" }]);
	});

	it("gives an authorization's void the authorization ID in fetch and webhook alike", () => {
		const auth = { ...initiated(), id: "auth_void", object: "authorize", status: "VOID" };
		const operation = fromTapCharge(auth).operations?.find((row) => row.kind === "voided");
		const event = toTapCanonicalEvents(auth).find((row) => row.kind === "voided");
		expect(operation?.id).toBe("auth_void");
		expect(event).toMatchObject({ voidId: "auth_void", amountMinor: 1050 });
	});
});

describe("I2: the earliest trusted Tap lifetime wins", () => {
	const created = (row: TapCharge) => Number(row.transaction?.created);

	it("takes the shortest of the request, the record and the response", () => {
		const row = initiated();
		row.metadata = { gcc_expiry_minutes: "60" };
		expect(tapCheckoutExpiresAt(row, 10)).toBe(new Date(created(row) + 10 * MINUTE).toISOString());
		expect(tapCheckoutExpiresAt(row)).toBe(new Date(created(row) + 30 * MINUTE).toISOString());
		delete row.transaction?.expiry;
		expect(tapCheckoutExpiresAt(row)).toBe(new Date(created(row) + 60 * MINUTE).toISOString());
		expect(tapCheckoutExpiresAt(row, 45)).toBe(new Date(created(row) + 45 * MINUTE).toISOString());
	});

	it("keeps a replay asking for an hour inside a recorded five minutes, with the response expiry intact", async () => {
		const charge = initiated();
		charge.metadata = { gcc_expiry_minutes: "5" };
		const routes = fakeFetch([{ method: "POST", path: "/v2/charges", body: charge }]);
		const result = await provider(routes, created(charge) + 6 * MINUTE).createCheckout(
			checkoutInput({ expiresInMinutes: 60 }),
			ctx,
		);
		expect(result.checkoutUrl).toBeUndefined();
		expect(result.expiresAt).toBe(new Date(created(charge) + 5 * MINUTE).toISOString());
	});
});

describe("I3: Moyasar create keeps the earlier of the sent and the reported deadline", () => {
	it("returns Moyasar's deadline when it is the earlier one", async () => {
		const { provider } = moyasarApi();
		const input = moyasarInput({ expiresInMinutes: 60 });
		const earlier = new Date(Date.now() + 10 * MINUTE).toISOString();
		vi.spyOn(provider.client, "createInvoice").mockResolvedValue({
			...createdInvoiceBody(input.idempotencyKey),
			expired_at: earlier,
		});
		expect((await provider.createCheckout(input, ctx)).expiresAt).toBe(earlier);
	});

	it("reports no deadline when none was sent and Moyasar records none", async () => {
		const { provider } = moyasarApi();
		const input = moyasarInput();
		vi.spyOn(provider.client, "createInvoice").mockResolvedValue({
			...createdInvoiceBody(input.idempotencyKey),
			expired_at: null,
		});
		const result = await provider.createCheckout(input, ctx);
		expect(result.expiresAt).toBeUndefined();
		expect(result.checkoutUrl).toBeDefined();
	});
});

describe("I4: Moyasar listings must answer the page asked for", () => {
	it("does not create a webhook when a listing page answers as another page", async () => {
		const { provider } = moyasarApi();
		vi.spyOn(provider.client, "listWebhooks")
			.mockResolvedValueOnce({ webhooks: [], meta: { current_page: 1, next_page: 2 } })
			.mockResolvedValueOnce({ webhooks: [], meta: { current_page: 3, next_page: null } });
		const create = vi.spyOn(provider.client, "createWebhook");
		await expect(
			ensureMoyasarWebhook({
				url: "https://example.invalid/hook",
				sharedSecret: "test",
				client: provider.client,
			}),
		).rejects.toThrow(/webhook listing is incomplete: asked for page 2, got page 3/);
		expect(create).not.toHaveBeenCalled();
	});
});

describe("I5: a first-request time the period cannot contain makes the search incomplete", () => {
	it("still searches the rolling period when the time is unreadable or inside the allowance", async () => {
		const charge = initiated();
		const routes = () =>
			fakeFetch([
				{ method: "POST", path: "/v2/charges/list", body: { charges: [charge] } },
				{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			]);
		for (const firstRequestedAt of [
			"not a time",
			new Date(Date.now() + 59 * MINUTE).toISOString(),
		]) {
			const fake = routes();
			const states = await provider(fake).findCheckoutsByReference("gccpay-fx-1", ctx, {
				firstRequestedAt,
			});
			expect(states).toHaveLength(1);
		}
	});

	it("does not list at all for a time beyond the allowance", async () => {
		const routes = fakeFetch([]);
		await expect(
			provider(routes).findCheckoutsByReference("gccpay-fx-1", ctx, {
				firstRequestedAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
			}),
		).rejects.toThrow(/incomplete: the first request .* lies outside the searchable period/);
		expect(routes.calls).toHaveLength(0);
	});
});

describe("I6: a Moyasar replacement must be the webhook requested before old ones go", () => {
	const old = () => ({
		...apiBody<MoyasarWebhook>("webhook-verify-ok"),
		events: ["payment_failed"],
	});

	it("deletes nothing on recreate when the create answers for another URL", async () => {
		const { provider } = moyasarApi();
		const current = old();
		vi.spyOn(provider.client, "listWebhooks").mockResolvedValue({
			webhooks: [current],
			meta: { current_page: 1, next_page: null },
		});
		vi.spyOn(provider.client, "createWebhook").mockResolvedValue({
			...current,
			id: "other",
			url: "https://other.invalid/hook",
			events: ["payment_paid"],
		});
		const remove = vi.spyOn(provider.client, "deleteWebhook").mockResolvedValue(undefined);
		await expect(
			ensureMoyasarWebhook({
				url: current.url,
				events: ["payment_paid"],
				sharedSecret: "rotated",
				recreate: true,
				client: provider.client,
			}),
		).rejects.toThrow(/not the one requested \(it is registered for another URL\)/);
		expect(remove).not.toHaveBeenCalled();
	});

	it("deletes nothing when the create reuses the old webhook's ID or misses an event", async () => {
		const current = old();
		for (const answer of [
			{ ...current, events: ["payment_paid"], verified: true },
			{ ...current, id: "fresh", events: ["payment_failed"], verified: true },
			{ ...current, id: "fresh", http_method: "put", events: ["payment_paid"], verified: true },
		]) {
			const { provider } = moyasarApi();
			vi.spyOn(provider.client, "listWebhooks").mockResolvedValue({
				webhooks: [current],
				meta: { current_page: 1, next_page: null },
			});
			vi.spyOn(provider.client, "createWebhook").mockResolvedValue(answer);
			const remove = vi.spyOn(provider.client, "deleteWebhook").mockResolvedValue(undefined);
			await expect(
				ensureMoyasarWebhook({
					url: current.url,
					events: ["payment_paid"],
					sharedSecret: "test",
					client: provider.client,
				}),
			).rejects.toThrow(/not the one requested/);
			expect(remove).not.toHaveBeenCalled();
		}
	});

	it("deletes nothing when the verification read describes another webhook", async () => {
		const { provider } = moyasarApi();
		const current = old();
		const created = { ...current, id: "fresh", events: ["payment_paid"], verified: false };
		vi.spyOn(provider.client, "listWebhooks").mockResolvedValue({
			webhooks: [current],
			meta: { current_page: 1, next_page: null },
		});
		vi.spyOn(provider.client, "createWebhook").mockResolvedValue(created);
		vi.spyOn(provider.client, "getWebhook").mockResolvedValue({
			...created,
			url: "https://other.invalid/hook",
			verified: true,
		});
		const remove = vi.spyOn(provider.client, "deleteWebhook").mockResolvedValue(undefined);
		await expect(
			ensureMoyasarWebhook({
				url: current.url,
				events: ["payment_paid"],
				sharedSecret: "test",
				client: provider.client,
				sleep: async () => {},
			}),
		).rejects.toThrow(/verification read answered with a webhook that is not the one requested/);
		expect(remove).not.toHaveBeenCalled();
	});
});

describe("I7: constructed messages and stored failure text are scrubbed", () => {
	const marker = "https://example.invalid/receipt/review-marker";

	it("scrubs a field name from an error's message and body, while the code still matches", async () => {
		const routes = fakeFetch([
			{
				method: "POST",
				path: "/v2/charges",
				status: 400,
				body: { message: "Invalid field", errors: { [marker]: ["is unknown"] } },
			},
		]);
		const error = await provider(routes)
			.createCheckout(checkoutInput(), ctx)
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect((error as PaymentProviderError).message).toContain("Invalid field");
		expect(
			JSON.stringify([(error as Error).message, (error as PaymentProviderError).body]),
		).not.toContain("review-marker");
		expect((error as PaymentProviderError).rejected).toBe(true);
	});

	it("scrubs a Moyasar status quoted in a mapping error", () => {
		const invoice = invoiceFixture("invoice-created");
		invoice.status = "Bearer review-fixture-only";
		expect(() => fromMoyasarInvoice(invoice)).toThrow(
			/unknown invoice status "Bearer \[redacted\]"/,
		);
	});

	it("keeps a Moyasar failure reason readable after scrubbing", () => {
		const invoice = invoiceFixture("invoice-after-failed-attempt");
		const payment = invoice.payments?.[0];
		if (!payment?.source) throw new Error("fixture missing payment source");
		payment.source.message = "Insufficient funds, token=abc123";
		expect(fromMoyasarInvoice(invoice).failureReason).toBe("Insufficient funds, token=[redacted]");
	});
});

describe("N1: Tap money rejects sub-minor precision in any notation", () => {
	it.each(["SAR", "KWD"] as const)("refuses exponent amounts finer than %s allows", (currency) => {
		expect(() => tapAmountToMinor(1e-7, currency)).toThrow(/more decimals/);
		expect(tapAmountToMinor(0, currency)).toBe(0);
	});

	it("leaves the webhook signer's formatting unchanged", () => {
		expect(formatTapDecimal(1e-21, 3)).toBe("0.000");
		expect(formatTapDecimal(10.5, 2)).toBe("10.50");
	});
});
