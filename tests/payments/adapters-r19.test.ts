import { expect, it, vi } from "vitest";
import { observedOrderOf } from "../../src/payments/core/errors";
import { boundedError, scrubDiagnosticText } from "../../src/payments/providers/http";
import { moyasar } from "../../src/payments/providers/moyasar";
import { moyasarWebhookProjection } from "../../src/payments/providers/moyasar/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { tapWebhookProjection } from "../../src/payments/providers/tap/webhook";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = t.logs().ctx;
const receipt = t.refundFixture("refund-get-sar");
const paidCharge = t.chargeFixture("charge-captured-sar");
const row = { ...receipt, charge_id: paidCharge.id, merchant: { id: "store-A" }, amount: 1 };
const parent = { ...paidCharge, merchant: { id: "store-A" } };
const embedded = { id: row.id, amount: row.amount, status: row.status, currency: row.currency };

function adapter(routes: Parameters<typeof t.fakeFetch>[0]) {
	const api = t.fakeFetch(routes);
	const provider = createTapProvider(
		{ secretKey: t.TAP_FIXTURE_SECRET_KEY, merchantId: "store-A", fetch: api.fetch },
		{ sleep: async () => {} },
	);
	return {
		provider,
		detailReads: () => api.calls.filter((c) => c.path.startsWith("/v2/refunds/re_")).length,
	};
}

it.each([
	true,
	false,
])("checks a new refund's identity when charge embeds it = %s", async (listedOnCharge) => {
	const charge = {
		...parent,
		refunds: {
			refund: listedOnCharge ? [embedded] : [],
			summary: { refund_amount: 1, charge_amount: parent.amount, refunded_count: 1 },
		},
	};
	const listed = { ...row, merchant: { id: "store-A" } };
	const { provider, detailReads } = adapter([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [listed], has_more: false } },
		{
			method: "GET",
			path: `/v2/refunds/${row.id}`,
			status: 400,
			body: t.tapError("1160", "Refund id not found"),
		},
	]);
	const result = await provider.fetchOrder(charge.id, ctx);
	expect([result.refundedAmountMinor, result.incompleteKind, detailReads()]).toEqual(
		listedOnCharge ? [100, undefined, 0] : [0, "gap", 1],
	);
});

it.each([
	"store-A",
	"store-B",
])("applies embedded refund ownership during checkout replay for %s", async (store) => {
	const replay = t.chargeFixture("charge-idempotent-replay-captured");
	const entries = replay.refunds?.refund ?? [];
	expect(entries.length).toBeGreaterThan(0);
	const body = {
		...replay,
		merchant: parent.merchant,
		refunds: {
			...replay.refunds,
			refund: entries.map((e) => ({ ...e, merchant: { id: store } })),
		},
	};
	const { provider } = adapter([{ method: "POST", path: "/v2/charges", body }]);
	const result = await provider.createCheckout(t.checkoutInput(), ctx);
	expect(result.order?.operations?.some((op) => op.kind === "refunded")).toBe(store === "store-A");
});

it("checks a first list-only pending reservation when its identity is unknown", async () => {
	const charge = { ...parent, refunds: { refund: [] } };
	const { provider } = adapter([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{
			method: "POST",
			path: "/v2/refunds/list",
			body: { refunds: [{ ...row, status: "PENDING" }], has_more: false },
		},
		{
			method: "GET",
			path: `/v2/refunds/${row.id}`,
			status: 400,
			body: t.tapError("1160", "Refund id not found"),
		},
	]);
	const read = await provider.fetchOrder(charge.id, ctx);
	expect(read.operations?.some((op) => op.id === row.id)).toBe(false);
	expect(read.incompleteKind).toBe("gap");
});

async function recovery(
	ownStatus: string,
	ownCapture: number,
	laterStatus: string,
	invoiceStatus: string,
) {
	const paid = m.invoiceFixture("invoice-paid");
	const p = paid.payments?.[0];
	if (!p) throw new Error("fixture needs a purchase");
	const before = { ...paid, status: "initiated", payments: [{ ...p, status: "authorized" }] };
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: m.fakeFetch([
			{ method: "GET", path: `/v1/invoices/${paid.id}`, body: before },
			{ method: "POST", path: `/v1/payments/${p.id}/void`, error: m.timeoutError() },
			{
				method: "GET",
				path: `/v1/payments/${p.id}`,
				body: { ...p, status: ownStatus, captured: ownCapture },
			},
			{
				method: "GET",
				path: `/v1/invoices/${paid.id}`,
				body: { ...paid, status: invoiceStatus, payments: [{ ...p, status: laterStatus }] },
			},
		]).fetch,
	});
	if (!provider.voidPayment) throw new Error("fixture needs void support");
	return provider
		.voidPayment(paid.id, { idempotencyKey: "r19-review" }, ctx)
		.catch(observedOrderOf);
}

it.each([
	"initiated",
	"voided",
])("retains a purchase through a void on an invoice marked %s", async (status) => {
	expect(await recovery("paid", 0, "voided", status)).toMatchObject({
		capturedAmountMinor: 1000,
		voidedAmountMinor: 1000,
	});
});

it("attaches the proven smaller capture when the other read shows a purchase", async () => {
	// Round 20 (engine blocker 1, adapter important 5) changed this expectation: the order travelling
	// with the conflict carries the capture every copy proves (the 500 manual capture), and the error
	// keeps the purchase's 1,000 as a disputed observation (`captures`), so the engine never books the
	// unproven difference as spendable money.
	expect(await recovery("captured", 500, "paid", "paid")).toMatchObject({
		capturedAmountMinor: 500,
		incompleteKind: "gap",
	});
});

it("redacts an IPv6 address immediately after its field separator", () => {
	expect(JSON.stringify(boundedError(new Error("payer_ip:2001:db8::1")))).not.toContain(
		"2001:db8::1",
	);
});

it("keeps amounts, versions, identifiers and times in diagnostics", () => {
	const value = "amount=123.45 version=v1.2.3.4 id=re_123456 time=2026-12-04T12:34:56Z";
	expect(scrubDiagnosticText(value)).toBe(value);
});

it("books a real list-only refund once its own read catches up, then skips a redundant read", async () => {
	const charge = { ...parent, refunds: { refund: [] } };
	const { provider, detailReads } = adapter([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [row], has_more: false } },
		{
			method: "GET",
			path: `/v2/refunds/${row.id}`,
			times: 1,
			status: 400,
			body: t.tapError("1160", "Refund id not found"),
		},
		{ method: "GET", path: `/v2/refunds/${row.id}`, body: row },
	]);
	const before = await provider.fetchOrder(charge.id, ctx);
	expect([before.refundedAmountMinor, before.incompleteKind, detailReads()]).toEqual([0, "gap", 1]);
	const confirmed = await provider.fetchOrder(charge.id, ctx);
	expect([confirmed.refundedAmountMinor, confirmed.incompleteKind, detailReads()]).toEqual([
		100,
		undefined,
		2,
	]);
	const knownRefunds = new Map([[row.id, { state: "succeeded" as const, amountMinor: 100 }]]);
	const again = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
	expect([again.refundedAmountMinor, again.incompleteKind, detailReads()]).toEqual([
		100,
		undefined,
		2,
	]);
});

it.each([
	1, 2,
])("reserves an embedded failure opposed by a listed SAR %i success after an unavailable detail", async (amount) => {
	const charge = { ...parent, refunds: { refund: [{ ...embedded, status: "FAILED" }] } };
	const { provider } = adapter([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{
			method: "POST",
			path: "/v2/refunds/list",
			body: { refunds: [{ ...row, amount }], has_more: false },
		},
		{
			method: "GET",
			path: `/v2/refunds/${row.id}`,
			status: 400,
			body: t.tapError("1160", "Refund id not found"),
		},
	]);
	const result = await provider.fetchOrder(charge.id, ctx);
	expect(result.incompleteKind).toBe("gap");
	expect(result.operations?.filter((op) => op.id === row.id)).toMatchObject([
		{ amountMinor: amount * 100, state: "pending", disputed: true },
	]);
});

it("checks ownership changes on the repeated first list page", async () => {
	const { provider } = adapter([]);
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...parent,
		refunds: { refund: [embedded] },
	});
	vi.spyOn(provider.client, "listRefunds")
		.mockResolvedValueOnce({ refunds: [row], has_more: true })
		.mockResolvedValueOnce({ refunds: [], has_more: false })
		.mockResolvedValueOnce({ refunds: [{ ...row, merchant: { id: "store-B" } }], has_more: true });
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockRejectedValue(new Error("unavailable"));
	const result = await provider.fetchOrder(parent.id, ctx);
	expect([result.incompleteKind, detail.mock.calls.length]).toEqual(["gap", 1]);
});

it("distinguishes a missing has_more from an explicit null on the repeated head", async () => {
	const { provider } = adapter([]);
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(parent);
	const rows = Array.from({ length: 50 }, (_, i) => ({
		...row,
		id: `re_bound_${i}`,
		status: "FAILED",
	}));
	vi.spyOn(provider.client, "listRefunds")
		.mockResolvedValueOnce({ refunds: rows, has_more: null })
		.mockResolvedValueOnce({ refunds: [], has_more: false })
		.mockResolvedValueOnce({ refunds: rows });
	expect((await provider.fetchOrder(parent.id, ctx)).incompleteKind).toBe("gap");
});

it("reaches a readable listed refund behind 25 repeatedly unavailable details", async () => {
	const { provider } = adapter([]);
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(parent);
	const rows = Array.from({ length: 26 }, (_, i) => ({ ...row, id: `re_row_${i}`, amount: 0.01 }));
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
	const readable = rows.at(-1);
	if (!readable) throw new Error("missing test refund");
	vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
		if (id === readable.id) return readable;
		throw new Error("unavailable");
	});
	const first = await provider.fetchOrder(parent.id, ctx);
	const second = await provider.fetchOrder(parent.id, ctx);
	expect(first.incompleteKind).toBe("gap");
	expect(second.operations?.some((op) => op.id === readable.id)).toBe(true);
});

it("scrubs contact details and handles long diagnostic tokens", () => {
	const raw = "payer@example.test 055 123 4567 192.0.2.20 2001:db8::10";
	expect(scrubDiagnosticText(raw)).toBe(
		"[redacted email] [redacted phone] [redacted ip] [redacted ip]",
	);
	for (const sample of ["x".repeat(131072), `a@${"1.".repeat(65536)}`, "f:".repeat(65536)]) {
		expect(scrubDiagnosticText(sample)).toBe(sample);
	}
});

it("preserves an explicitly labeled four-part version", () => {
	expect(scrubDiagnosticText("version=1.2.3.4")).toBe("version=1.2.3.4");
});

it("drops an unrecognized expiry unit from the stored projection", () => {
	const projected = tapWebhookProjection({
		...parent,
		transaction: { expiry: { period: 1, type: "Amelia" } },
	});
	expect(JSON.stringify(projected)).not.toContain("Amelia");
});

it("keeps an email outside the stored provider ID fields", () => {
	const email = "payer@example.test";
	const tap = tapWebhookProjection({ ...parent, source: { id: email } });
	const moyasar = moyasarWebhookProjection({ type: "payment_paid", data: { invoice_id: email } });
	expect(JSON.stringify([tap, moyasar])).not.toContain(email);
});

it("rotates omitted known IDs on the same instance and distinguishes the budget from a failed read", async () => {
	const { provider } = adapter([]);
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(parent);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	const knownRefunds = new Map(
		Array.from(
			{ length: 26 },
			(_, i) => [`re_known_${i}`, { state: "succeeded" as const, amountMinor: 1 }] as const,
		),
	);
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		// Each read has its own request key (round 24, adapter blocker 1: `t.withOwnKey`): reads of two
		// refunds that state one key contest it, and the read is a gap rather than the budget's limit.
		.mockImplementation(async (id) => t.withOwnKey({ ...row, id, amount: 0.01 }));
	const first = await provider.fetchOrder(parent.id, { ...ctx, knownRefunds });
	expect([first.incompleteKind, detail.mock.calls.length]).toEqual(["limit", 25]);
	const second = await provider.fetchOrder(parent.id, { ...ctx, knownRefunds });
	expect(second.incompleteKind).toBe("limit");
	expect(new Set(detail.mock.calls.map(([id]) => id)).size).toBe(26);
	detail.mockRejectedValueOnce(new Error("unavailable"));
	const failed = await provider.fetchOrder(parent.id, { ...ctx, knownRefunds });
	expect(failed.incompleteKind).toBe("gap");
});

it("removes conflicting request keys from an opposed refund confirmed under a different key", async () => {
	const { provider } = adapter([]);
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(parent);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [
			{ ...row, amount: 2, reference: { idempotent: "key-a" } },
			{ ...row, status: "FAILED", reference: { idempotent: "key-b" } },
		],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({
		...row,
		status: "FAILED",
		reference: { idempotent: "key-b" },
	});
	const read = await provider.fetchOrder(parent.id, ctx);
	const booked = read.operations?.find((op) => op.id === row.id);
	expect(booked).toMatchObject({ state: "pending", amountMinor: 200, disputed: true });
	expect(booked?.requestKey).toBeUndefined();
});
