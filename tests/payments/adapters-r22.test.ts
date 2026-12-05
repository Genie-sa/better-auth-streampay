import { expect, it, vi } from "vitest";
import { scrubDiagnosticText } from "../../src/payments/providers/http";
import { moyasar } from "../../src/payments/providers/moyasar";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { tapWebhookProjection } from "../../src/payments/providers/tap/webhook";
import { makeInstance } from "./_harness";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

/** Throws: for fixtures that must be present (keeps the port free of non-null assertions). */
function fail(message: string): never {
	throw new Error(message);
}

const ctx = m.silentContext();
const invoice = m.invoiceFixture("invoice-paid");
const listed = invoice.payments?.[0] ?? fail("fixture invoice has no payment");
const invPath = `/v1/invoices/${invoice.id}`;
const payPath = `/v1/payments/${listed.id}`;
const disputed = { ...ctx, disputedCaptures: new Set([listed.id]) };

function moy(routes: m.FakeRoute[]) {
	const http = m.fakeFetch(routes);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	return { provider, http };
}

function readPair(copy: typeof listed, detail: typeof listed, status = invoice.status) {
	return moy([
		{ method: "GET", path: invPath, body: { ...invoice, status, payments: [copy] } },
		{ method: "GET", path: payPath, body: detail },
	]);
}

it("keeps a refund learned during capture corroboration", async () => {
	const captured = { ...listed, status: "captured", captured: 500 };
	const { provider } = readPair(
		captured,
		{ ...captured, status: "refunded", refunded: 300 },
		"initiated",
	);
	const order = await provider.fetchOrder(invoice.id, disputed);
	expect(order.refundedAmountMinor).toBe(300);
	expect(order.operations).toContainEqual(
		expect.objectContaining({ kind: "refunded", amountMinor: 300 }),
	);
});

it("requires independent capture evidence from a zero-raw void detail", async () => {
	const { provider } = readPair(listed, { ...listed, status: "voided", captured: 0 });
	const order = await provider.fetchOrder(invoice.id, disputed);
	expect(order.corroboratedCaptures ?? []).not.toContain(listed.id);
});

it("carries the gross capture that the direct void reply newly proves", async () => {
	const authorized = { ...listed, status: "authorized", captured: 0 };
	const before = { ...invoice, status: "initiated", payments: [authorized] };
	const { provider } = moy([
		{ method: "POST", path: "/v1/invoices", body: m.invoiceFixture("invoice-created") },
		{ method: "GET", path: invPath, body: before },
		{ method: "GET", path: invPath, body: before },
		{
			method: "POST",
			path: `${payPath}/void`,
			body: { ...listed, status: "voided", captured: 500 },
		},
	]);
	const app = await makeInstance({
		providers: { moyasar: provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.00", currency: "SAR" },
				description: "Fixture order",
			}),
		},
	});
	expect(
		(await app.startCheckout({ provider: "moyasar", orderReferenceId: "ord_fixture_1" })).status,
	).toBe(200);
	const admin = (op: string) =>
		app.http("POST", `/gcc-payments/admin/orders/${invoice.id}/${op}`, {
			headers: app.adminHeaders,
			body: {},
		});
	expect((await admin("reconcile")).status).toBe(200);
	expect(app.orderRow().status).toBe("authorised");
	expect((await admin("void")).status).toBe(200);
	expect(app.orderRow()).toMatchObject({ capturedAmountMinor: 500, voidedAmountMinor: 500 });
});

it("attaches the smaller reversal when only the refreshed invoice reports a smaller explicit void", async () => {
	const zero = { ...listed, status: "voided", captured: 0 };
	const { provider } = moy([
		{ method: "GET", path: invPath, body: invoice },
		{ method: "POST", path: `${payPath}/void`, error: m.timeoutError() },
		{ method: "GET", path: payPath, body: zero },
		{
			method: "GET",
			path: invPath,
			body: { ...invoice, status: "voided", payments: [{ ...zero, captured: 500 }] },
		},
	]);
	await expect(
		provider.voidPayment(invoice.id, { idempotencyKey: "review" }, ctx),
	).rejects.toMatchObject({
		discrepancy: true,
		order: { capturedAmountMinor: 500, voidedAmountMinor: 500 },
	});
});

it("reads the invoice only for an undisputed capture and both sources for a dispute", async () => {
	const ordinary = readPair(listed, listed);
	expect((await ordinary.provider.fetchOrder(invoice.id, ctx)).capturedAmountMinor).toBe(
		listed.amount,
	);
	expect(ordinary.http.calls.map((call) => call.path)).toEqual([invPath]);
	const checked = readPair(listed, listed);
	expect((await checked.provider.fetchOrder(invoice.id, disputed)).corroboratedCaptures).toEqual([
		listed.id,
	]);
	expect(checked.http.calls.map((call) => call.path)).toEqual([invPath, payPath]);
});

it("marks a failed disputed detail read as a gap", async () => {
	const { provider } = moy([{ method: "GET", path: invPath, body: invoice }]);
	const order = await provider.fetchOrder(invoice.id, disputed);
	expect(order.incompleteKind).toBe("gap");
	expect(order.corroboratedCaptures ?? []).toEqual([]);
});

it("settles a recorded cancellation reply for its own invoice", async () => {
	const canceled = m.invoiceFixture("invoice-canceled");
	const { provider } = moy([
		{ method: "PUT", path: `/v1/invoices/${canceled.id}/cancel`, body: canceled },
	]);
	const cancelCheckout = provider.cancelCheckout ?? fail("cancelCheckout missing");
	await expect(cancelCheckout(canceled.id, ctx)).resolves.toMatchObject({
		providerOrderId: canceled.id,
		status: "canceled",
		order: { status: "canceled" },
	});
});

const charge = { ...t.chargeFixture("charge-captured-sar"), merchant: { id: "store" } };
const row = {
	...t.refundFixture("refund-get-sar"),
	amount: 1,
	charge_id: charge.id,
	merchant: charge.merchant,
	reference: { idempotent: "listed-request" },
};
const summary = {
	id: row.id,
	amount: 1,
	currency: "SAR",
	status: "REFUNDED",
	reference: { idempotent: "embedded-request" },
};
function tap(rows: (typeof row)[], parent = charge) {
	const provider = createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		merchantId: "store",
		fetch: t.fakeFetch([]).fetch,
	});
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(parent);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockRejectedValue(new Error("offline"));
	return { provider, detail };
}

it("withholds the listed key when only the embedded state is final and the detail read fails", async () => {
	const { provider } = tap([{ ...row, status: "PENDING" }], {
		...charge,
		refunds: { refund: [summary] },
	});
	const order = await provider.fetchOrder(charge.id, ctx);
	const refund = order.operations?.find((op) => op.id === row.id);
	expect(refund?.state).toBe("succeeded");
	expect(refund?.requestKey).toBeUndefined();
});

it("withholds the disputed key when the only embedded success opposes the full failure", async () => {
	const failed = { ...row, status: "FAILED" };
	const { provider, detail } = tap([failed], { ...charge, refunds: { refund: [summary] } });
	detail.mockResolvedValue(failed);
	const order = await provider.fetchOrder(charge.id, ctx);
	const refund = order.operations?.find((op) => op.id === row.id);
	expect(refund?.disputed).toBe(true);
	expect(refund?.requestKey).toBeUndefined();
});

it("keeps a keyed lookup inconclusive when both final copies expressly disagree on the key", async () => {
	const { provider, detail } = tap([row], { ...charge, refunds: { refund: [summary] } });
	detail.mockResolvedValue(row);
	const result = await provider.findRefund(
		charge.id,
		{
			idempotencyKey: row.reference.idempotent,
			amountMinor: 100,
			currency: "SAR",
		},
		ctx,
	);
	expect(result.status).toBe("inconclusive");
});

it("checks a repeated page for a keyed row that changed its parent", async () => {
	const second = { ...row, id: "re_second", reference: { idempotent: "other" } };
	const moved = { ...second, charge_id: "chg_other", reference: row.reference };
	const { provider, detail } = tap([]);
	vi.mocked(provider.client.listRefunds)
		.mockResolvedValueOnce({ refunds: [row, second], has_more: true })
		.mockResolvedValueOnce({ refunds: [], has_more: false })
		.mockResolvedValueOnce({ refunds: [row, moved], has_more: true });
	detail.mockImplementation(async (id) => {
		if (id === row.id) return row;
		throw new Error("offline");
	});
	const result = await provider.findRefund(
		charge.id,
		{
			idempotencyKey: row.reference.idempotent,
			amountMinor: 100,
			currency: "SAR",
		},
		ctx,
	);
	expect(result.status).toBe("inconclusive");
});

it("rotates known listed IDs whose embedded state disagrees", async () => {
	const rows = Array.from({ length: 26 }, (_, i) => ({
		...row,
		id: `re_${String(i).padStart(2, "0")}`,
		amount: 0.01,
		status: "REFUNDED",
	}));
	const { provider, detail } = tap(rows, {
		...charge,
		refunds: { refund: rows.map((r) => ({ ...r, status: "PENDING" })) },
	});
	const last = rows.at(-1) ?? fail("no rows");
	detail.mockImplementation(async (id) => {
		if (id === last.id) return { ...last, status: "FAILED" };
		throw new Error("offline");
	});
	const knownRefunds = new Map(
		rows.map((r) => [r.id, { amountMinor: 1, state: "succeeded" as const }]),
	);
	for (let i = 0; i < 3; i++) await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
	expect(detail.mock.calls.some(([id]) => id === last.id)).toBe(true);
});

it("rotates embedded-only contested IDs across passes", async () => {
	const entries = Array.from({ length: 26 }, (_, i) => ({
		...summary,
		id: `re_${String(i).padStart(2, "0")}`,
		amount: 0.01,
		currency: "KWD",
	}));
	const { provider, detail } = tap([], { ...charge, refunds: { refund: entries } });
	const last = entries.at(-1) ?? fail("no entries");
	detail.mockImplementation(async (id) => {
		if (id === last.id) return { ...row, id, amount: 0.01 };
		throw new Error("offline");
	});
	for (let i = 0; i < 3; i++) await provider.fetchOrder(charge.id, ctx);
	expect(detail.mock.calls.some(([id]) => id === last.id)).toBe(true);
});

it("keeps only routing fields when a foreign refund is projected twice", () => {
	const first = tapWebhookProjection({ ...row, merchant: { id: "other" } }, "store");
	const expected = {
		id: row.id,
		object: "refund",
		charge_id: charge.id,
		merchant: { id: "[another merchant]" },
	};
	expect(first).toEqual(expected);
	expect(tapWebhookProjection(first)).toEqual(expected);
});

it("redacts a compressed address before a colon alongside a long diagnostic field", () => {
	const long = "f:".repeat(120000);
	const out = scrubDiagnosticText(`${long} peer 2001:db8::1: connection closed`);
	expect(out).not.toContain("2001:db8::1");
	expect(out).toContain("connection closed");
});
