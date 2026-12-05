import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { boundedError, scrubDiagnosticText } from "../../src/payments/providers/http";
import { moyasar } from "../../src/payments/providers/moyasar";
import { moyasarToCanonicalEvents } from "../../src/payments/providers/moyasar/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import {
	isTapNativeId,
	tapSignedObject,
	tapWebhookProjection,
} from "../../src/payments/providers/tap/webhook";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = t.logs().ctx;
const charge = { ...t.chargeFixture("charge-captured-sar"), merchant: { id: "our-store" } };
const receipt = {
	...t.refundFixture("refund-get-sar"),
	amount: 1,
	charge_id: charge.id,
	merchant: charge.merchant,
};

function tap(rows: (typeof receipt)[], parent = charge) {
	const provider = createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		merchantId: charge.merchant.id,
		fetch: t.fakeFetch([]).fetch,
	});
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(parent);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockRejectedValue(new Error("detail unavailable"));
	return { provider, detail };
}

it.each([
	"REFUNDED",
	"PENDING",
	"FAILED",
])("withholds an ordinary new %s ID without detail", async (status) => {
	const { provider, detail } = tap([{ ...receipt, status }]);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.incompleteKind).toBe("gap");
	expect(order.operations?.some((op) => op.id === receipt.id)).toBe(false);
	expect(detail).toHaveBeenCalledTimes(1);
});

it("skips detail on an ordinary charge with a matching embedded row", async () => {
	const { provider, detail } = tap([receipt], { ...charge, refunds: { refund: [receipt] } });
	expect((await provider.fetchOrder(charge.id, ctx)).refundedAmountMinor).toBe(100);
	expect(detail).not.toHaveBeenCalled();
});

it("does not name an unconfirmed refund just because two list rows oppose each other", async () => {
	const { provider } = tap([receipt, { ...receipt, status: "FAILED" }]);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.incompleteKind).toBe("gap");
	expect(order.operations?.some((op) => op.id === receipt.id)).toBe(false);
});

it("rotates listed IDs whose contradictory copies require detail", async () => {
	const rows = Array.from({ length: 26 }, (_, i) => ({
		...receipt,
		id: `re_conflict_${String(i).padStart(2, "0")}`,
		amount: 0.01,
	}));
	const { provider, detail } = tap(rows);
	const list = vi.mocked(provider.client.listRefunds);
	let page = 0;
	list.mockImplementation(async () => {
		switch (page++ % 3) {
			case 0:
				return { refunds: rows, has_more: true };
			case 1:
				return { refunds: [], has_more: false };
			default:
				return { refunds: rows.map((row) => ({ ...row, amount: 0.02 })), has_more: true };
		}
	});
	const last = rows.at(-1);
	if (!last) throw new Error("missing tail refund");
	detail.mockImplementation(async (id) => {
		if (id === last.id) return last;
		throw new Error("unavailable");
	});
	for (let pass = 0; pass < 2; pass++) await provider.fetchOrder(charge.id, ctx);
	expect(detail).toHaveBeenCalledWith(last.id);
});

it("excludes another merchant's malformed listed ID from the refunded total", async () => {
	const { provider } = tap([{ ...receipt, id: "re_bad id", merchant: { id: "other-store" } }]);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.refundedAmountMinor).toBe(0);
});

it("keeps a foreign embedded refund out of canonical charge delivery events", () => {
	const { provider } = tap([]);
	const delivery = {
		...charge,
		refunds: { refund: [{ ...receipt, merchant: { id: "other-store" } }] },
	};
	const events = provider.toCanonicalEvents(tapWebhookProjection(delivery));
	expect(events.some((event) => event.kind === "refunded")).toBe(false);
});

it("does not attach the detail's key to a success reported only under another key", async () => {
	const { provider, detail } = tap([{ ...receipt, reference: { idempotent: "first-request" } }]);
	detail.mockResolvedValue({
		...receipt,
		status: "PENDING",
		reference: { idempotent: "second-request" },
	});
	const order = await provider.fetchOrder(charge.id, ctx);
	const operation = order.operations?.find((op) => op.id === receipt.id);
	expect(operation?.state === "succeeded" && operation.requestKey === "second-request").toBe(false);
});

it("does not hand back a keyed lookup operation that contradicts its own disputed observation", async () => {
	const failed = { ...receipt, status: "FAILED", reference: { idempotent: "first-request" } };
	const { provider, detail } = tap([
		failed,
		{ ...receipt, amount: 2, reference: { idempotent: "second-request" } },
	]);
	detail.mockResolvedValue(failed);
	const lookup = await provider.findRefund(
		charge.id,
		{ idempotencyKey: "first-request", currency: "SAR", amountMinor: 100 },
		ctx,
	);
	const held = lookup.order?.operations?.find((op) => op.id === receipt.id);
	expect(held).toMatchObject({ disputed: true, state: "pending", amountMinor: 200 });
	expect(held?.requestKey).toBeUndefined();
	if (lookup.status === "found")
		expect(lookup.operation).toMatchObject({ disputed: true, amountMinor: 200 });
});

it.each([
	["paid", 1000],
	["authorized", 0],
] as const)("carries the capture proved by a %s preflight into a recovered void", async (status, captured) => {
	const paid = m.invoiceFixture("invoice-paid");
	const payment = paid.payments?.[0];
	if (!payment) throw new Error("missing recorded payment");
	const before = {
		...paid,
		status: status === "paid" ? "paid" : "initiated",
		payments: [{ ...payment, status }],
	};
	const voided = { ...payment, status: "voided", captured: 0 };
	const fetch = m.fakeFetch([
		{ method: "GET", path: `/v1/invoices/${paid.id}`, body: before },
		{ method: "POST", path: `/v1/payments/${payment.id}/void`, error: m.timeoutError() },
		{ method: "GET", path: `/v1/payments/${payment.id}`, body: voided },
		{
			method: "GET",
			path: `/v1/invoices/${paid.id}`,
			body: { ...paid, status: "initiated", payments: [voided] },
		},
	]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: fetch.fetch,
	});
	if (!provider.voidPayment) throw new Error("missing void method");
	const result = await provider.voidPayment(paid.id, { idempotencyKey: "round20" }, ctx);
	expect(result.order).toMatchObject({ capturedAmountMinor: captured, voidedAmountMinor: 1000 });
});

it("does not treat an ordinary server address field as an explicit version", () => {
	expect(boundedError("server=192.0.2.17").message).not.toContain("192.0.2.17");
});

it("masks a full IPv6 address after an all-hex label", () => {
	const address = "2001:db8:1:2:3:4:5:6";
	expect(scrubDiagnosticText(`fe:${address}`)).not.toContain(address);
});

it("rejects an unrelated source ID prefix and uses the native grammar for refund IDs", () => {
	const projection = tapWebhookProjection({
		...charge,
		source: { id: "customer_Jane.Doe" },
		refunds: { refund: [{ ...receipt, id: "re_Jane.Doe" }] },
	});
	expect(projection).toMatchObject({
		source: { id: "[invalid id]" },
		refunds: { refund: [{ id: "re_[invalid id]" }] },
	});
});

it("recognizes a malformed refund delivery after projection and rejects the native ID", () => {
	const projection = tapWebhookProjection({ ...receipt, id: "re_bad id" });
	expect(projection.id).toBe("re_[invalid id]");
	expect(tapSignedObject(projection)).toBe("refund");
	expect(isTapNativeId(projection.id, "refund")).toBe(false);
	expect(tapWebhookProjection(projection)).toEqual(projection);
});

it("preserves every recorded Tap delivery ID", () => {
	for (const name of t.WEBHOOK_FIXTURES) {
		const body = t.webhookPayload(name);
		expect(tapWebhookProjection(body).id).toBe(body.id);
		expect(isTapNativeId(body.id)).toBe(true);
	}
});

it.each([
	["minute", "minute"],
	["HOUR", "HOUR"],
	["payer", "unrecognized"],
])("projects expiry unit %s", (type, expected) => {
	const projected = tapWebhookProjection({
		...charge,
		transaction: { expiry: { period: 5, type } },
	});
	expect(projected.transaction).toEqual({ expiry: { period: 5, type: expected } });
});

it("routes a recorded Moyasar invoice and rejects an invalid replacement", () => {
	const event = m.webhookPayload("invoice-expired");
	expect(moyasarToCanonicalEvents(event)[0]?.kind).toBe("expired");
	expect(() =>
		moyasarToCanonicalEvents({
			...event,
			data: { ...(event.data as object), id: "not-an-invoice" },
		}),
	).toThrow();
});

it("preserves labeled versions and scans long IPv6-like text", () => {
	expect(scrubDiagnosticText("version=1.2.3.4")).toBe("version=1.2.3.4");
	const input = "f:".repeat(150000);
	expect(scrubDiagnosticText(input)).toBe(input);
});

it("reports both gross capture amounts when a purchase and a partial manual capture conflict", async () => {
	const invoice = m.invoiceFixture("invoice-paid");
	const p = invoice.payments?.[0];
	if (!p) throw new Error("missing recorded payment");
	const fetch = m.fakeFetch([
		{
			method: "GET",
			path: `/v1/invoices/${invoice.id}`,
			body: { ...invoice, status: "initiated", payments: [{ ...p, status: "authorized" }] },
		},
		{ method: "POST", path: `/v1/payments/${p.id}/void`, error: m.timeoutError() },
		{
			method: "GET",
			path: `/v1/payments/${p.id}`,
			body: { ...p, status: "captured", captured: 500 },
		},
		{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice },
	]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: fetch.fetch,
	});
	if (!provider.voidPayment) throw new Error("missing void method");
	const error: unknown = await provider
		.voidPayment(invoice.id, { idempotencyKey: "round20" }, ctx)
		.catch((e) => e);
	expect(error).toBeInstanceOf(PaymentProviderError);
	if (!(error instanceof PaymentProviderError)) throw new Error("missing discrepancy");
	expect(error.discrepancy).toBe(true);
	// Changed from 1000 (round 20 engine decision on blocker 1): the attached order carries only the
	// proven capture, the smaller one every copy supports; the purchase's 1,000 is kept as a disputed
	// observation on the error (`captures`) instead of plain captured money.
	expect(error.order?.capturedAmountMinor).toBe(500);
	expect(JSON.stringify([error.message, error.body, error.evidence, error.order])).toMatch(
		/\b500\b/,
	);
	expect(error.captures).toEqual([
		{
			id: p.id,
			currency: "SAR",
			observations: [
				{ source: "detail", status: "captured", capturedMinor: 500 },
				{ source: "list", status: "paid", capturedMinor: 1000 },
			],
		},
	]);
});

it("retains an embedded ID's disputed amount when the list includes an unrelated merchant copy", async () => {
	const other = { ...receipt, merchant: { id: "other-store" }, amount: 3 };
	const { provider } = tap([receipt, other], {
		...charge,
		refunds: { refund: [{ ...receipt, status: "FAILED" }] },
	});
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.incompleteKind).toBe("gap");
	expect(order.operations?.filter((op) => op.id === receipt.id)).toMatchObject([
		{ disputed: true, state: "pending", amountMinor: 100 },
	]);
});

it.each([
	["REFUNDED", "succeeded"],
	["PENDING", "pending"],
	["FAILED", "failed"],
] as const)("skips an exact booked %s list-only entry but checks a changed amount", async (status, state) => {
	const { provider, detail } = tap([{ ...receipt, status }]);
	const knownRefunds = new Map([[receipt.id, { state, amountMinor: 100 }]]);
	const known = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
	expect(detail).not.toHaveBeenCalled();
	expect(known.operations?.find((op) => op.id === receipt.id)).toMatchObject({
		state,
		amountMinor: 100,
	});
	knownRefunds.set(receipt.id, { state, amountMinor: 50 });
	const changed = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
	expect(detail).toHaveBeenCalledTimes(1);
	expect(changed.incompleteKind).toBe("gap");
});

it("treats numeric and padded decimal merchant IDs as the same owner on the repeated head", async () => {
	const provider = createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		merchantId: " 42 ",
		fetch: t.fakeFetch([]).fetch,
	});
	const listed = { ...receipt, merchant: { id: 42 } };
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		merchant: { id: "42" },
		refunds: { refund: [listed] },
	});
	vi.spyOn(provider.client, "listRefunds")
		.mockResolvedValueOnce({ refunds: [listed], has_more: true })
		.mockResolvedValueOnce({ refunds: [], has_more: false })
		.mockResolvedValueOnce({ refunds: [{ ...listed, merchant: { id: " 42 " } }], has_more: true });
	const detail = vi.spyOn(provider.client, "retrieveRefund");
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.refundedAmountMinor).toBe(100);
	expect(order.incompleteKind).toBeUndefined();
	expect(detail).not.toHaveBeenCalled();
});

it("keeps the retired charge-summary identity rule out of Tap's merchant checklist", () => {
	const guide = readFileSync(new URL("../../docs/providers/tap.md", import.meta.url), "utf8");
	const checklist = guide.split("## Merchant checklist")[1];
	expect(checklist).toBeDefined();
	expect(checklist).not.toMatch(/pass corroborates it\s*\(the charge's refund summary/);
});
