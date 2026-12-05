import { expect, it, vi } from "vitest";
import { observedOrderOf } from "../../src/payments/core/errors";
import { boundedError, scrubDiagnosticDeep } from "../../src/payments/providers/http";
import { moyasar } from "../../src/payments/providers/moyasar";
import { moyasarWebhookProjection } from "../../src/payments/providers/moyasar/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { tapWebhookProjection } from "../../src/payments/providers/tap/webhook";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = t.logs().ctx;
const charge = { ...t.chargeFixture("charge-captured-sar"), refunds: { refund: [] } };
const paid = m.invoiceFixture("invoice-paid");
const refunded = m.invoiceFixture("invoice-refunded-partial");
const original = refunded.payments?.[0];
if (!original) throw new Error("missing recorded payment");
const payment = original;
const siblingId = "253528a1-6c7a-4efa-b948-299ef062b1b2";

function tap() {
	const adapter = createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		fetch: t.fakeFetch([]).fetch,
	});
	vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge);
	return adapter;
}
function row(i: number, status = "FAILED") {
	return {
		id: `re_audit_${i}`,
		object: "refund",
		status,
		amount: 1,
		currency: "SAR",
		charge_id: charge.id,
	};
}

async function recover(current: typeof payment, last: typeof paid, before = paid) {
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: m.fakeFetch([
			{ method: "GET", path: `/v1/invoices/${before.id}`, body: before },
			{ method: "POST", path: `/v1/payments/${current.id}/void`, error: m.timeoutError() },
			{ method: "GET", path: `/v1/payments/${current.id}`, body: current },
			{ method: "GET", path: `/v1/invoices/${before.id}`, body: last },
		]).fetch,
	});
	if (!provider.voidPayment) throw new Error("missing Moyasar void");
	return provider.voidPayment(before.id, { idempotencyKey: "v17" }, ctx).catch((e: unknown) => e);
}

it("retains both positive refunds when the refreshed invoice replaces its settled payment", async () => {
	const error = await recover(payment, { ...refunded, payments: [{ ...payment, id: siblingId }] });
	expect(error).toMatchObject({
		discrepancy: true,
		refundIds: expect.arrayContaining([`${payment.id}:refund`, `${siblingId}:refund`]),
	});
});

it("does not certify a smaller historical capture because a payment progressed to refunded", async () => {
	const before = {
		...paid,
		status: "initiated",
		payments: [{ ...payment, status: "authorized", refunded: 0, captured: 0 }],
	};
	const captured = { ...payment, status: "captured", refunded: 0, captured: 800 };
	const last = { ...refunded, payments: [{ ...payment, captured: 500, refunded: 300 }] };
	const error = await recover(captured, last, before);
	const order = observedOrderOf(error);
	if (!(error as { discrepancy?: boolean }).discrepancy) {
		expect(order?.refundedAmountMinor).toBe(300);
	}
	expect(
		observedOrderOf(error)?.incompleteKind === "gap" ||
			(error as { discrepancy?: boolean }).discrepancy === true,
	).toBe(true);
});

it("retains the recorded refund with a gap when the invoice still shows paid", async () => {
	expect(observedOrderOf(await recover(payment, paid))).toMatchObject({
		refundedAmountMinor: 300,
		incompleteKind: "gap",
	});
});

it.each([
	[50, "limit"],
	[1, "gap"],
] as const)("classifies a repeated first page of %i at the bound as %s", async (n, kind) => {
	const adapter = tap();
	const rows = Array.from({ length: 1001 }, (_, i) => row(i));
	let firstReads = 0;
	vi.spyOn(adapter.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
		const start = starting_after ? rows.findIndex((r) => r.id === starting_after) + 1 : 0;
		const length = start === 0 && ++firstReads === 2 ? n : 50;
		return { refunds: rows.slice(start, start + length), has_more: start + length < rows.length };
	});
	// Round 19 (adapter important 3, residual r3): a list-only failure is booked without its own read
	// only when the engine already books it so; the engine knows these failures.
	const knownRefunds = new Map(
		rows.map((r) => [r.id, { state: "failed" as const, amountMinor: 100 }]),
	);
	expect((await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds })).incompleteKind).toBe(kind);
});

it("retains an unnamed success first seen under the same unreadable ID on the repeat page", async () => {
	const adapter = tap();
	const invalid = { ...row(1), id: "unreadable" };
	const first = [row(0), invalid, ...Array.from({ length: 48 }, (_, i) => row(i + 2))];
	vi.spyOn(adapter.client, "listRefunds")
		.mockResolvedValueOnce({ refunds: first, has_more: true })
		.mockResolvedValueOnce({ refunds: [row(50)], has_more: false })
		.mockResolvedValueOnce({
			refunds: [row(0), { ...invalid, status: "REFUNDED" }, ...first.slice(2)],
			has_more: true,
		});
	// Round 19 (adapter important 3, residual r3): a list-only failure is booked without its own read
	// only when the engine already books it so; the engine knows these failures (no detail reads).
	const knownRefunds = new Map(
		[...first, row(50)]
			.filter((r) => r.id !== invalid.id)
			.map((r) => [r.id, { state: "failed" as const, amountMinor: 100 }]),
	);
	expect((await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds })).refundedAmountMinor).toBe(
		100,
	);
});

it("reserves a same-amount list-only refund with opposing terminal copies when detail fails", async () => {
	const adapter = tap();
	const first = Array.from({ length: 50 }, (_, i) => row(i));
	vi.spyOn(adapter.client, "listRefunds")
		.mockResolvedValueOnce({ refunds: first, has_more: true })
		.mockResolvedValueOnce({ refunds: [row(50)], has_more: false })
		.mockResolvedValueOnce({ refunds: [row(0, "REFUNDED"), ...first.slice(1)], has_more: true });
	vi.spyOn(adapter.client, "retrieveRefund").mockRejectedValue(m.timeoutError());
	const order = await adapter.fetchOrder(charge.id, ctx);
	// Changed in round 20 (adapter blocker 1): a new ID whose list copies oppose each other is not
	// identified by them, so no operation is booked under it. Its claimed success stays reserved as
	// unexplained money (counted in the refunded total with no operation behind it), and the gap stays.
	expect(order.operations?.some((op) => op.id === row(0).id)).toBe(false);
	expect(order.refundedAmountMinor).toBe(100);
	expect(order.incompleteKind).toBe("gap");
});

it("marks the failed verification of a known missing refund as incomplete", async () => {
	const adapter = tap();
	vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
		refunds: [row(2, "REFUNDED")],
		has_more: false,
	});
	// Changed in the F11-1 fix (live round 11): the listed settled refund the charge does not embed
	// is booked from its own read, which succeeds; only the known refund's read times out.
	vi.spyOn(adapter.client, "retrieveRefund").mockImplementation(async (id) => {
		if (id === row(2).id)
			return row(2, "REFUNDED") as Awaited<ReturnType<typeof adapter.client.retrieveRefund>>;
		throw m.timeoutError();
	});
	const knownRefunds = new Map([[row(1).id, { amountMinor: 100, state: "succeeded" as const }]]);
	const order = await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds });
	expect(order.refundedAmountMinor).toBe(100);
	expect(order.incompleteKind).toBe("gap");
});

it("returns the same forward state in the keyed lookup and its observed order", async () => {
	const adapter = tap();
	const listed = { ...row(1, "REFUNDED"), reference: { idempotent: "audit" } };
	vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({ refunds: [listed], has_more: false });
	vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue({ ...listed, status: "PENDING" });
	const result = await adapter.findRefund(
		charge.id,
		{ idempotencyKey: "audit", amountMinor: 100, currency: "SAR" },
		ctx,
	);
	expect(result.order?.refundedAmountMinor).toBe(100);
	expect(result).toMatchObject({
		status: "found",
		operation: { id: listed.id, state: "succeeded" },
	});
});

it("keeps unconsumed Tap metadata and summary fields out of the inbox", () => {
	const payload = tapWebhookProjection({
		...charge,
		metadata: { gcc_checkout_note: "Sample Buyer" },
		refunds: { summary: { refund_amount: 1, receipt_recipient: "Sample Buyer" } },
	});
	expect(JSON.stringify(payload)).not.toContain("Sample Buyer");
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

it("removes a Saudi number formatted with spaces from a gateway diagnostic", () => {
	expect(scrubDiagnosticDeep("callback number 055 123 4567")).not.toContain("055 123 4567");
});

it.each([
	"chg_TS05A1620261941Fi990212576",
	"re_966551234567",
	"123e4567-e89b-12d3-a456-966551234567",
	"10.550",
	"1796244026000",
	"2026-12-04T12:05:00Z",
	"BIN 41111111",
	"auth 123456",
])("preserves diagnostic control %s", (value) => {
	expect(scrubDiagnosticDeep(value)).toBe(value);
});

it("reserves an opposite final detail even when the same ID was previously read as a success", async () => {
	const adapter = tap();
	const listed = row(1, "REFUNDED");
	vi.mocked(adapter.client.retrieveCharge).mockResolvedValue({
		...charge,
		refunds: { refund: [{ ...listed, status: "PENDING" }] },
	});
	vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({ refunds: [listed], has_more: false });
	vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue({ ...listed, status: "FAILED" });
	const order = await adapter.fetchOrder(charge.id, ctx);
	expect(order.incompleteKind).toBe("gap");
	expect(order.operations).toContainEqual(
		expect.objectContaining({ id: listed.id, state: "pending", amountMinor: 100 }),
	);
});

it("preserves the routing refund with its provider-verified parent", async () => {
	const adapter = tap();
	const detail = row(1, "REFUNDED");
	vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue(detail);
	expect(
		await adapter.resolveWebhookTarget?.({ ...detail, charge_id: "chg_other" }, ctx),
	).toMatchObject({
		providerOrderId: charge.id,
		refund: { id: detail.id, amountMinor: 100, state: "succeeded" },
	});
});

it("refuses a malformed invoice ID locally on all five Moyasar paths", async () => {
	const wire = m.fakeFetch([]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: wire.fetch,
	});
	const id = "invalid";
	const methods = [
		() => provider.fetchOrder(id, ctx),
		() =>
			provider.refund(
				id,
				{ totalAmount: { amount: "1.00", currency: "SAR" }, idempotencyKey: "audit" },
				ctx,
			),
		() => provider.voidPayment?.(id, { idempotencyKey: "audit" }, ctx),
		() => provider.cancelCheckout?.(id, ctx),
		() => provider.fetchRefund?.(id, "missing", ctx),
	];
	for (const call of methods)
		await expect(call()).rejects.toMatchObject({ code: "INVALID_RESOURCE_ID" });
	expect(wire.calls).toHaveLength(0);
});

it("records a whole mobile-shaped integer as the accepted diagnostic ambiguity", () => {
	expect(scrubDiagnosticDeep("balance 966551234567")).toBe("balance [redacted phone]");
});

it("removes an unformatted GCC mobile from a wrapped transport error message", () => {
	expect(boundedError(new Error("callback number 966551234567")).message).not.toContain(
		"966551234567",
	);
});

it("carries an identified refund of another amount on a successful Moyasar POST mismatch", async () => {
	const wire = m.fakeFetch([
		{ method: "GET", path: `/v1/invoices/${paid.id}`, body: paid },
		{ method: "POST", path: `/v1/payments/${payment.id}/refund`, body: payment },
		{ method: "GET", path: `/v1/invoices/${paid.id}`, body: refunded },
	]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: wire.fetch,
	});
	const error = await provider
		.refund(
			paid.id,
			{ idempotencyKey: "audit", totalAmount: { amount: "2.00", currency: "SAR" } },
			ctx,
		)
		.catch((err: unknown) => err);
	expect(observedOrderOf(error)?.operations).toContainEqual(
		expect.objectContaining({ id: `${payment.id}:refund`, amountMinor: 300, state: "succeeded" }),
	);
});
