import { readdirSync, readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { readLedger, writeLedger } from "../../src/payments/plugins/ledger";
import { snapshotMoney } from "../../src/payments/plugins/snapshot";
import { scrubDiagnosticText } from "../../src/payments/providers/http";
import { moyasar } from "../../src/payments/providers/moyasar";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { isTapNativeId, tapWebhookProjection } from "../../src/payments/providers/tap/webhook";
import { makeInstance } from "./_harness";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = t.logs().ctx;
const charge = { ...t.chargeFixture("charge-captured-sar"), merchant: { id: "store" } };
const row = {
	...t.refundFixture("refund-get-sar"),
	charge_id: charge.id,
	merchant: charge.merchant,
	amount: 1,
};
const failed = { ...row, status: "FAILED" };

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

it("holds the largest unallocated success once per unidentified ID", async () => {
	const rows = [
		row,
		failed,
		{ ...row, amount: 2 },
		{ ...row, id: "re_second" },
		{ ...failed, id: "re_second" },
	];
	const { provider } = tap(rows);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.operations?.filter((op) => op.kind === "refunded")).toEqual([]);
	expect(snapshotMoney(order).unexplainedRefundedMinor).toBe(300);
	expect(order.incompleteKind).toBe("gap");
});

it("keeps that same hold when the only embedded copy is foreign", async () => {
	const parent = { ...charge, refunds: { refund: [{ ...failed, merchant: { id: "foreign" } }] } };
	const { provider } = tap([row, failed], parent);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.operations?.filter((op) => op.kind === "refunded")).toEqual([]);
	expect(snapshotMoney(order).unexplainedRefundedMinor).toBe(100);
});

it("keeps a currency-contradicting embedded entry from identifying an opposed claim", async () => {
	const { provider } = tap([row, failed], {
		...charge,
		refunds: { refund: [{ ...row, currency: "KWD" }] },
	});
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.operations?.filter((op) => op.kind === "refunded")).toEqual([]);
	expect(snapshotMoney(order).unexplainedRefundedMinor).toBe(100);
});

it("rotates contested IDs even when the first copy matches the booked amount and state", async () => {
	const rows = Array.from({ length: 26 }, (_, i) => ({
		...row,
		amount: 0.01,
		id: `re_${i.toString().padStart(2, "0")}`,
	}));
	const { provider, detail } = tap(rows);
	let page = 0;
	vi.mocked(provider.client.listRefunds).mockImplementation(async () => {
		switch (page++ % 3) {
			case 0:
				return { refunds: rows, has_more: true };
			case 1:
				return { refunds: [], has_more: false };
			default:
				return { refunds: rows.map((r) => ({ ...r, status: "PENDING" })), has_more: true };
		}
	});
	const last = rows.at(-1);
	if (!last) throw new Error("missing tail fixture");
	detail.mockImplementation(async (id) => {
		if (id === last.id) return last;
		throw new Error("offline");
	});
	const knownRefunds = new Map(
		rows.map((r) => [r.id, { state: "succeeded" as const, amountMinor: 1 }]),
	);
	for (let pass = 0; pass < 2; pass++)
		await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
	expect(detail).toHaveBeenCalledWith(last.id);
});

it("checks no refund detail for an ordinary embedded row", async () => {
	const { provider, detail } = tap([row], { ...charge, refunds: { refund: [row] } });
	expect((await provider.fetchOrder(charge.id, ctx)).refundedAmountMinor).toBe(100);
	expect(detail).not.toHaveBeenCalled();
});

it("withholds a request key when a terminal embedded copy alone supplies the final state", async () => {
	const embedded = {
		id: row.id,
		amount: 1,
		currency: "SAR",
		status: "REFUNDED",
		reference: { idempotent: "original-request" },
	};
	const pending = { ...row, status: "PENDING", reference: { idempotent: "new-request" } };
	const { provider, detail } = tap([pending], { ...charge, refunds: { refund: [embedded] } });
	detail.mockResolvedValue(pending);
	const lookup = await provider.findRefund(
		charge.id,
		{ idempotencyKey: "new-request", currency: "SAR", amountMinor: 100 },
		ctx,
	);
	expect(lookup.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
	expect(lookup.status).toBe("inconclusive");
});

it("keeps opposed keyed lookup and transport recovery inconclusive", async () => {
	const pending = { ...failed, reference: { idempotent: "request" } };
	const { provider, detail } = tap([pending, { ...row, amount: 2 }]);
	detail.mockResolvedValue(pending);
	const lookup = await provider.findRefund(
		charge.id,
		{ idempotencyKey: "request", currency: "SAR", amountMinor: 100 },
		ctx,
	);
	expect(lookup.status).toBe("inconclusive");
	vi.spyOn(provider.client, "createRefund").mockRejectedValue(new Error("lost reply"));
	await expect(
		provider.refund(
			charge.id,
			{ idempotencyKey: "request", totalAmount: { amount: "1.00", currency: "SAR" } },
			ctx,
		),
	).rejects.toMatchObject({
		order: {
			operations: expect.arrayContaining([
				expect.objectContaining({ id: row.id, amountMinor: 200, disputed: true }),
			]),
		},
	});
});

it("keeps a lookup inconclusive when discovery confirms two refunds for the same key", async () => {
	const first = { ...row, reference: { idempotent: "request" } };
	const second = { ...row, id: "re_second", reference: {} };
	const keyed = { ...second, reference: first.reference };
	const { provider, detail } = tap([]);
	vi.mocked(provider.client.listRefunds)
		.mockResolvedValueOnce({ refunds: [first, second], has_more: true })
		.mockResolvedValueOnce({ refunds: [], has_more: false })
		.mockResolvedValueOnce({ refunds: [first, keyed], has_more: true });
	detail.mockImplementation(async (id) => (id === first.id ? first : keyed));
	const lookup = await provider.findRefund(
		charge.id,
		{ idempotencyKey: "request", currency: "SAR", amountMinor: 100 },
		ctx,
	);
	expect(lookup.order?.providerOrderId).toBe(charge.id);
	expect(lookup.status).toBe("inconclusive");
});

it("projects foreign deliveries to an update through a second projection", () => {
	const { provider } = tap([]);
	for (const obj of [charge, row]) {
		const projected = tapWebhookProjection({ ...obj, merchant: { id: " other " } }, "store");
		expect(projected).toMatchObject({ merchant: { id: "[another merchant]" } });
		expect(projected.amount).toBeUndefined();
		expect(provider.toCanonicalEvents(projected).map((e) => e.kind)).toEqual(["updated"]);
	}
	expect(
		tapWebhookProjection({ ...charge, merchant: { id: " store " } }, "store").merchant,
	).toEqual({ id: "store" });
});

it("recognizes the documented authorize ID when it is a charge source", () => {
	const id = "auth_TS015320221616g5FJ0906442";
	expect(isTapNativeId(id, "authorize")).toBe(true);
	expect(tapWebhookProjection({ ...charge, source: { id } }).source).toEqual({ id });
});

it("preserves signed IDs, embedded IDs, parent IDs and safe source forms in every Tap recording", () => {
	const root = new URL("../fixtures/tap/", import.meta.url);
	let checked = 0;
	for (const prefix of ["", "webhooks/"]) {
		for (const file of readdirSync(new URL(prefix, root)).filter((name) =>
			name.endsWith(".json"),
		)) {
			const fixture = JSON.parse(readFileSync(new URL(prefix + file, root), "utf8"));
			const obj = fixture.rawBody ? JSON.parse(fixture.rawBody) : fixture;
			if (!obj.id) continue;
			const projected = tapWebhookProjection(obj);
			expect(isTapNativeId(obj.id), file).toBe(true);
			expect(projected.id, file).toBe(obj.id);
			if (obj.charge_id) expect(projected.charge_id, file).toBe(obj.charge_id);
			if (obj.source?.id)
				expect(projected.source, file).toMatchObject({
					id: obj.source.id.startsWith("tok_") ? "tok_[redacted]" : obj.source.id,
				});
			for (const entry of obj.refunds?.refund ?? []) {
				expect(projected.refunds, file).toMatchObject({
					refund: expect.arrayContaining([expect.objectContaining({ id: entry.id })]),
				});
			}
			checked++;
		}
	}
	expect(checked).toBeGreaterThan(20);
});

const invoice = m.invoiceFixture("invoice-paid");
const payment = (() => {
	const first = invoice.payments?.[0];
	if (!first) throw new Error("missing recorded payment");
	return first;
})();
const invoicePath = `/v1/invoices/${invoice.id}`;
const payPath = `/v1/payments/${payment.id}`;
function moy(routes: m.FakeRoute[]) {
	const http = m.fakeFetch(routes);
	return moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
}

function voidAttempt(before: typeof invoice, captured: number, status: string) {
	const voided = { ...payment, status: "voided", captured };
	const provider = moy([
		{ method: "GET", path: invoicePath, body: before },
		{ method: "POST", path: `${payPath}/void`, error: m.timeoutError() },
		{ method: "GET", path: payPath, body: voided },
		{ method: "GET", path: invoicePath, body: { ...invoice, status, payments: [voided] } },
	]);
	if (!provider.voidPayment) throw new Error("missing void method");
	return provider.voidPayment(invoice.id, { idempotencyKey: "review" }, ctx);
}

it("requires both sources before an invoice-only read covers a disputed capture", async () => {
	const lower = {
		...invoice,
		status: "initiated",
		payments: [{ ...payment, status: "captured", captured: 500 }],
	};
	const provider = moy([
		{ method: "POST", path: "/v1/invoices", body: m.invoiceFixture("invoice-created") },
		{ method: "GET", path: invoicePath, body: lower },
		{ method: "GET", path: invoicePath, body: invoice },
		{ method: "GET", path: payPath, body: lower.payments[0] },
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
	const checkout = await app.startCheckout({
		provider: "moyasar",
		orderReferenceId: "ord_fixture_1",
	});
	expect(checkout.status).toBe(200);
	const path = `/gcc-payments/admin/orders/${invoice.id}/reconcile`;
	const reconcile = () => app.http("POST", path, { headers: app.adminHeaders });
	expect((await reconcile()).status).toBe(200);
	const stored = app.orderRow();
	expect(stored.capturedAmountMinor).toBe(500);
	const ledger = readLedger(String(stored.appliedOperations));
	ledger.discrepancy = {
		generation: "review",
		observedAt: "2026-12-04T00:00:00Z",
		reason: "payment detail reported 500",
		captures: { [payment.id]: { provenMinor: 500, claimedMinor: 1000 } },
	};
	stored.appliedOperations = writeLedger(ledger);
	await reconcile();
	expect.soft(app.orderRow().capturedAmountMinor).toBe(500);
	expect(readLedger(String(app.orderRow().appliedOperations)).discrepancy?.captures).toBeDefined();
});

it("keeps a paid-to-initiated invoice regression incomplete when the void explicitly confirms gross capture", async () => {
	const result = await voidAttempt(invoice, payment.amount, "initiated");
	expect(result.order?.incompleteKind).toBe("gap");
});

it("does not overwrite an explicit smaller void with the preflight purchase", async () => {
	await expect(voidAttempt(invoice, 500, "paid")).rejects.toMatchObject({
		discrepancy: true,
		order: { capturedAmountMinor: 500 },
	});
});

it("attaches the smaller proven amount when a void detail and manual capture disagree", async () => {
	const before = {
		...invoice,
		status: "initiated",
		payments: [{ ...payment, status: "authorized" }],
	};
	const provider = moy([
		{ method: "GET", path: invoicePath, body: before },
		{ method: "POST", path: `${payPath}/void`, error: m.timeoutError() },
		{ method: "GET", path: payPath, body: { ...payment, status: "voided", captured: 800 } },
		{
			method: "GET",
			path: invoicePath,
			body: { ...before, payments: [{ ...payment, status: "captured", captured: 500 }] },
		},
	]);
	if (!provider.voidPayment) throw new Error("missing void method");
	await expect(
		provider.voidPayment(invoice.id, { idempotencyKey: "review" }, ctx),
	).rejects.toMatchObject({
		discrepancy: true,
		order: { capturedAmountMinor: 500 },
		captures: [{ observations: [{ capturedMinor: 800 }, { capturedMinor: 500 }] }],
	});
});

it("returns the void amount proved by the preflight partial capture and carried in the order", async () => {
	const before = {
		...invoice,
		status: "initiated",
		payments: [{ ...payment, status: "captured", captured: 500 }],
	};
	const result = await voidAttempt(before, 0, "initiated");
	expect(result.order?.voidedAmountMinor).toBe(500);
	expect(result.amountMinor).toBe(500);
});

it("keeps a zero-raw purchase void and marks its invoice regression", async () => {
	const result = await voidAttempt(invoice, 0, "initiated");
	expect(result.order).toMatchObject({
		capturedAmountMinor: 1000,
		voidedAmountMinor: 1000,
		incompleteKind: "gap",
	});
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

it("omits a foreign refund's settlement status from the stored delivery and callback payload", () => {
	const { provider } = tap([]);
	const projected = tapWebhookProjection({ ...row, merchant: { id: "other" } }, "store");
	const [event] = provider.toCanonicalEvents(projected);
	expect(event?.kind).toBe("updated");
	expect.soft(projected.status).toBeUndefined();
	expect(event?.raw).not.toHaveProperty("status");
});

it("keeps a different currency out of the payment's capture range", async () => {
	const before = {
		...invoice,
		status: "initiated",
		payments: [{ ...payment, status: "authorized" }],
	};
	const provider = moy([
		{ method: "GET", path: invoicePath, body: before },
		{ method: "POST", path: `${payPath}/void`, error: m.timeoutError() },
		{ method: "GET", path: payPath, body: payment },
		{
			method: "GET",
			path: invoicePath,
			body: {
				...before,
				currency: "KWD",
				payments: [{ ...payment, currency: "KWD", status: "captured", captured: 500 }],
			},
		},
	]);
	if (!provider.voidPayment) throw new Error("missing void method");
	const error = await provider
		.voidPayment(invoice.id, { idempotencyKey: "review" }, ctx)
		.catch((e) => e);
	expect(error).toBeInstanceOf(Error);
	expect(error.captures ?? []).toEqual([]);
});
