import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	observedOrderOf,
	PaymentProviderError,
	withObservedOrder,
} from "../../src/payments/core/errors";
import { snapshotMoney } from "../../src/payments/plugins/snapshot";
import { scrubDiagnosticDeep } from "../../src/payments/providers/http";
import { moyasar } from "../../src/payments/providers/moyasar";
import {
	fromMoyasarInvoice,
	moyasarToCanonicalEvents,
} from "../../src/payments/providers/moyasar/adapter";
import { verifyMoyasarWebhook } from "../../src/payments/providers/moyasar/webhook";
import { toTapCanonicalEvents } from "../../src/payments/providers/tap/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { verifyTapWebhook } from "../../src/payments/providers/tap/webhook";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = t.logs().ctx;
/** A fixture value the test relies on (lint forbids `!`). */
function must<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error("expected a fixture value");
	return value;
}
const paid = m.invoiceFixture("invoice-paid");
const refunded = m.invoiceFixture("invoice-refunded-partial");
const payment = must(refunded.payments?.[0]);
const charge = { ...t.chargeFixture("charge-captured-sar"), refunds: { refund: [] } };
const lookup = { idempotencyKey: "r16", currency: "SAR" as const, amountMinor: 100 };
const makeTap = () =>
	createTapProvider({ secretKey: t.TAP_FIXTURE_SECRET_KEY, fetch: t.fakeFetch([]).fetch });
const makeMoy = (routes: Parameters<typeof m.fakeFetch>[0]) =>
	moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: m.fakeFetch(routes).fetch,
	});
function row(i: number, status = "FAILED") {
	return {
		id: `re_review_${i}`,
		object: "refund",
		status,
		amount: 1,
		currency: "SAR",
		charge_id: charge.id,
		created: String(1796244026000 - i * 1000),
	};
}
function pages(first: ReturnType<typeof row>[], repeat: ReturnType<typeof row>[]) {
	const provider = makeTap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
	vi.spyOn(provider.client, "listRefunds")
		.mockResolvedValueOnce({ refunds: first, has_more: true })
		.mockResolvedValueOnce({ refunds: [row(50)], has_more: false })
		.mockResolvedValueOnce({ refunds: repeat, has_more: true });
	return provider;
}
function voidRecovery(last: typeof paid) {
	const provider = makeMoy([
		{ method: "GET", path: `/v1/invoices/${paid.id}`, body: paid },
		{ method: "POST", path: `/v1/payments/${payment.id}/void`, error: m.timeoutError() },
		{ method: "GET", path: `/v1/payments/${payment.id}`, body: payment },
		{ method: "GET", path: `/v1/invoices/${paid.id}`, body: last },
	]);
	return provider.voidPayment?.(paid.id, { idempotencyKey: "v16" }, ctx);
}

it("retains the refund read from the payment when the invoice still lists its paid version", async () => {
	const err = await voidRecovery(paid).catch((e: unknown) => e);
	expect(observedOrderOf(err)?.refundedAmountMinor).toBe(300);
});

const secondId = "253528a1-6c7a-4efa-b948-299ef062b1b2";
const twoPaid = { ...refunded, payments: [payment, { ...payment, id: secondId }] };
it.each([
	"void recovery",
	"cancel recovery",
])("propagates a marked invoice from %s", async (path) => {
	const err = await (path === "void recovery"
		? voidRecovery(twoPaid)
		: must(
				makeMoy([
					{ method: "PUT", path: `/v1/invoices/${paid.id}/cancel`, error: m.timeoutError() },
					{ method: "GET", path: `/v1/invoices/${paid.id}`, body: twoPaid },
				]).cancelCheckout,
			)(paid.id, ctx)
	).catch((e: unknown) => e);
	expect(err).toMatchObject({
		discrepancy: true,
		refundIds: expect.arrayContaining([`${secondId}:refund`]),
	});
});

it("carries a returned refund below an unchanged head on a refreshed first page", async () => {
	const first = Array.from({ length: 50 }, (_, i) => row(i));
	const fresh = { ...row(51, "REFUNDED"), created: must(first[0]).created };
	const provider = pages(first, [must(first[0]), fresh, ...first.slice(1, 49)]);
	// Changed in the F11-1 fix (live round 11): a settled row the charge does not embed is booked from
	// its own read.
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({ ...fresh });
	// Round 19 (adapter important 3, residual r3): a list-only failure is booked without its own read
	// only when the engine already books it so; the engine knows the 51 failures, so the one detail
	// read goes to the returned refund.
	const knownRefunds = new Map(
		[...first, row(50)].map((r) => [r.id, { state: "failed" as const, amountMinor: 100 }]),
	);
	const order = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
	expect({ refunded: order.refundedAmountMinor, kind: order.incompleteKind }).toEqual({
		refunded: 100,
		kind: "gap",
	});
});

it("drops a disputed creation time even when the refund also moves forward", async () => {
	const first = Array.from({ length: 50 }, (_, i) => row(i, i === 0 ? "ACCEPTED" : "FAILED"));
	const repeat = [
		{ ...must(first[0]), status: "REFUNDED", created: String(Number(first[0]?.created) + 1) },
		...first.slice(1),
	];
	const provider = pages(first, repeat);
	// Changed in the F11-1 fix (live round 11): the refund, now settled and absent from the charge, is
	// booked from its own read; the copies' creation times still disagree.
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({ ...must(repeat[0]) });
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.operations?.find((op) => op.id === first[0]?.id)).not.toHaveProperty("createdAt");
});

it("reports an unreadable list as a gap on a lookup that read an initiated charge", async () => {
	const provider = makeTap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
		t.chargeFixture("charge-initiated-sar"),
	);
	vi.spyOn(provider.client, "listRefunds").mockRejectedValue(new Error("list unavailable"));
	const result = await provider.findRefund(charge.id, lookup, ctx);
	expect(result.status).toBe("inconclusive");
	expect(result.order?.incompleteKind).toBe("gap");
});

it.each(["REFUNDED", "FAILED"])("a list-only pending refund converges to %s", async (status) => {
	const provider = makeTap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
	vi.spyOn(provider.client, "listRefunds")
		.mockResolvedValueOnce({ refunds: [row(1, "ACCEPTED")], has_more: false })
		.mockResolvedValue({ refunds: [row(1, status)], has_more: false });
	// Changed in the F11-1 fix (live round 11): once the list shows the refund settled, the charge
	// does not embed it, so it is booked from its own read.
	// Changed again in round 19 (adapter important 3): a new list-only refund, pending or failed, is
	// booked only from its own identity-checked read too, so each pass reads it once (two detail
	// reads), and the detail follows the list.
	type Detail = Awaited<ReturnType<typeof provider.client.retrieveRefund>>;
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockResolvedValueOnce(row(1, "ACCEPTED") as Detail)
		.mockResolvedValue(row(1, status) as Detail);
	for (const state of ["pending", status === "REFUNDED" ? "succeeded" : "failed"]) {
		const order = await provider.fetchOrder(charge.id, ctx);
		expect(snapshotMoney(order)).toMatchObject({
			complete: true,
			unexplainedRefundedMinor: 0,
			unexplainedVoidedMinor: 0,
			refundedMinor: state === "succeeded" ? 100 : 0,
		});
		expect(order.operations).toContainEqual(
			expect.objectContaining({ id: row(1).id, state, amountMinor: 100 }),
		);
	}
	expect(detail).toHaveBeenCalledTimes(2);
});

it("omits payer contact in the raw copy of a verified Tap event", () => {
	const delivery = verifyTapWebhook(
		t.webhookRequest(t.webhookFixture("charge-captured-sar")),
		t.TAP_FIXTURE_SECRET_KEY,
	);
	if (!delivery.ok) throw new Error("fixture failed verification");
	expect(toTapCanonicalEvents(delivery.payload)[0]?.raw).not.toHaveProperty("customer.email");
});
it("omits cardholder identity in the raw copy of a verified Moyasar event", () => {
	const delivery = verifyMoyasarWebhook(m.webhookRequest(m.webhookFixture("payment-paid")), {
		secret: m.FIXTURE_WEBHOOK_SECRET,
	});
	if (!delivery.ok) throw new Error("fixture failed verification");
	expect(moyasarToCanonicalEvents(delivery.payload)[0]?.raw).not.toHaveProperty("data.source.name");
});
it("omits a caller's refund reason from the Tap raw result", async () => {
	const reason = "buyer@example.test asked for a refund";
	const provider = makeTap();
	const remote = {
		...row(1, "REFUNDED"),
		reason,
		charge: { customer: { email: "buyer@example.test" } },
		reference: { idempotent: lookup.idempotencyKey },
	};
	vi.spyOn(provider.client, "createRefund").mockResolvedValue(remote);
	const result = await provider.refund(
		charge.id,
		{
			totalAmount: { amount: "1.00", currency: "SAR" },
			idempotencyKey: lookup.idempotencyKey,
			reason,
		},
		ctx,
	);
	expect(JSON.stringify(result.raw)).not.toContain(reason);
});
it("omits caller contact from a Tap checkout lookup error", async () => {
	const provider = makeTap(),
		reference = "buyer@example.test";
	// A future timestamp lies wholly beyond the searchable interval.
	const future = await provider
		.findCheckoutsByReference(reference, ctx, { firstRequestedAt: "2099-01-01T00:00:00Z" })
		.catch((e: unknown) => e);
	expect(future).toBeInstanceOf(PaymentProviderError);
	expect(String(future)).not.toContain(reference);
});
it.each([
	"",
	"2027-02-30T00:00:00Z",
])("withholds the page for malformed expiry %j", (expired_at) => {
	const invoice = { ...m.invoiceFixture("invoice-created"), expired_at };
	const order = fromMoyasarInvoice(invoice, { now: () => new Date("2027-01-01T00:00:00Z") });
	expect(order.checkoutUrl).toBeUndefined();
});
it("independently recomputes every recorded Tap delivery signature", () => {
	const dir = "tests/fixtures/tap";
	const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((n) =>
		n.endsWith(".json"),
	);
	let signed = 0;
	for (const file of files) {
		const data = JSON.parse(readFileSync(join(dir, file), "utf8"));
		if (!file.startsWith("webhooks/")) {
			expect(data.headers?.hashstring).toBeUndefined();
			continue;
		}
		const b = JSON.parse(data.rawBody);
		const decimals = new Intl.NumberFormat("en", {
			style: "currency",
			currency: b.currency,
		}).resolvedOptions().maximumFractionDigits;
		const fields = [
			["id", b.id],
			["amount", Number(b.amount).toFixed(decimals)],
			["currency", b.currency],
			["gateway_reference", b.reference?.gateway ?? ""],
			["payment_reference", b.reference?.payment ?? ""],
			["status", b.status],
			["created", b.object === "refund" ? b.created : b.transaction.created],
		];
		const message = fields.map(([key, value]) => `x_${key}${value}`).join("");
		expect(createHmac("sha256", t.TAP_FIXTURE_SECRET_KEY).update(message).digest("hex"), file).toBe(
			data.headers.hashstring,
		);
		signed++;
	}
	expect([signed, files.length]).toEqual([8, 30]);
});

it("omits local contact numbers and identity-bearing field names from error diagnostics", () => {
	const body = { "buyer@example.test": ["invalid"], message: "Cannot contact 0501234567" };
	expect(JSON.stringify(scrubDiagnosticDeep(body))).not.toMatch(/buyer@example|0501234567/);
});
it("keeps arbitrary diagnostic strings out of a bounded cause name", () => {
	const name = "sk_test_exampleOnly";
	const e = Object.assign(new Error("fixture"), { name });
	const err = withObservedOrder("tap", e, fromMoyasarInvoice(paid)) as PaymentProviderError;
	expect(JSON.stringify([err.cause, err.message])).not.toContain(name);
});
it("omits an unrecognized caller-supplied Moyasar refund identifier from errors", async () => {
	const provider = makeMoy([{ method: "GET", path: `/v1/invoices/${paid.id}`, body: paid }]);
	const error = await provider
		.fetchRefund?.(paid.id, "buyer@example.test", ctx)
		.catch((e: unknown) => e);
	expect(String(error)).not.toContain("buyer@example.test");
});
it("preserves both the dispute and its named refund in the source invoice mapper", () => {
	try {
		fromMoyasarInvoice(twoPaid);
	} catch (e) {
		expect(e).toMatchObject({
			discrepancy: true,
			refundIds: expect.arrayContaining([`${secondId}:refund`]),
		});
		return;
	}
	throw new Error("expected a marked discrepancy");
});

// Rewritten for the round-16 decision on important 3: the reviewer's witness pinned the old contract
// (no `order` on a detail read). Invoice-backed detail reads now carry the invoice they read
// (`PaymentRefundDetail.order`), so the void reaches the engine in the same pass.
it("shows the information available when a refund detail read races a purchase void", async () => {
	const invoice = m.invoiceFixture("invoice-voided");
	const target = must(invoice.payments?.[0]);
	const provider = makeMoy([{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice }]);
	const detail = await provider.fetchRefund?.(invoice.id, `${target.id}:refund`, ctx);
	expect(detail).toMatchObject({ kind: "refunded", state: "failed", amountMinor: 0 });
	expect(fromMoyasarInvoice(invoice).operations).toContainEqual(
		expect.objectContaining({ kind: "voided", amountMinor: 1500 }),
	);
	expect(detail.order?.operations).toContainEqual(
		expect.objectContaining({ kind: "voided", amountMinor: 1500 }),
	);
	expect(detail.order?.incomplete).toBeUndefined();
});
it("keeps the preflight order on a mutation response that fails the identity check", async () => {
	const provider = makeMoy([
		{ method: "GET", path: `/v1/invoices/${paid.id}`, body: paid },
		{
			method: "POST",
			path: `/v1/payments/${payment.id}/refund`,
			body: { ...payment, id: secondId },
		},
	]);
	const err = await provider
		.refund(
			paid.id,
			{ idempotencyKey: "r16", totalAmount: { currency: "SAR", amount: "3.00" } },
			ctx,
		)
		.catch((error: unknown) => error);
	expect(observedOrderOf(err)).toMatchObject({
		providerOrderId: paid.id,
		capturedAmountMinor: 1000,
	});
});
it("keeps a foreign payment out of a refund recovery result with a changed source", async () => {
	const provider = makeMoy([
		{ method: "GET", path: `/v1/invoices/${paid.id}`, body: paid },
		{ method: "POST", path: `/v1/payments/${payment.id}/refund`, error: m.timeoutError() },
		{
			method: "GET",
			path: `/v1/payments/${payment.id}`,
			body: { ...payment, id: secondId, source: { type: "sadad" } },
		},
	]);
	const result = await provider
		.refund(
			paid.id,
			{ idempotencyKey: "r16", totalAmount: { currency: "SAR", amount: "3.00" } },
			ctx,
		)
		.catch((error: unknown) => ({ raw: undefined, order: observedOrderOf(error) }));
	expect(JSON.stringify([result.raw, result.order])).not.toContain(secondId);
});

it("remains bounded when the last cent of a fully refunded charge is only on page 21", async () => {
	const provider = makeTap();
	const history = Array.from({ length: 1001 }, (_, i) => ({ ...row(i, "REFUNDED"), amount: 0.01 }));
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({ ...charge, amount: 10.01 });
	const list = vi
		.spyOn(provider.client, "listRefunds")
		.mockImplementation(async ({ starting_after }) => {
			const start = starting_after ? history.findIndex((r) => r.id === starting_after) + 1 : 0;
			return { refunds: history.slice(start, start + 50), has_more: start + 50 < history.length };
		});
	const knownRefunds = new Map(
		history.map((r) => [r.id, { amountMinor: 1, state: "succeeded" as const }]),
	);
	for (let pass = 0; pass < 2; pass++) {
		const order = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(order).toMatchObject({ refundedAmountMinor: 1000, incompleteKind: "limit" });
	}
	// Rewritten for the round-16 docs-review decision: a list cut at the page bound reads its first
	// page once more, and reports "limit" only when the head is confirmed. 21 calls per pass.
	expect(list).toHaveBeenCalledTimes(42);
});

it("marks opposing terminal refund states as a gap when the detail read fails", async () => {
	const provider = makeTap(),
		success = row(1, "REFUNDED"),
		failed = { ...success, status: "FAILED" };
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [success] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [failed],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(m.timeoutError());
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.operations).toContainEqual(
		expect.objectContaining({ id: success.id, amountMinor: 100, state: "pending" }),
	);
	expect(order.incompleteKind).toBe("gap");
});

it("keeps a listed success on an initiated charge when only its refund ID is unreadable", async () => {
	const provider = makeTap();
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
		t.chargeFixture("charge-initiated-sar"),
	);
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [{ ...row(1, "REFUNDED"), id: "bad-id" }],
		has_more: false,
	});
	const result = await provider.findRefund(charge.id, lookup, ctx).catch((err: unknown) => {
		expect(err).toMatchObject({ discrepancy: true, unexplained: { refundMinor: 100 } });
		return undefined;
	});
	if (result)
		expect(result.order).toMatchObject({ incompleteKind: "gap", refundedAmountMinor: 100 });
});

it("does not claim a complete prefix if only the newer of two issued refunds has reached the indexes", async () => {
	const provider = makeTap();
	const older = { ...row(2, "REFUNDED"), reference: { idempotent: "old" } };
	const newer = { ...row(1, "REFUNDED"), reference: { idempotent: "new" } };
	vi.spyOn(provider.client, "createRefund")
		.mockResolvedValueOnce(older)
		.mockResolvedValueOnce(newer);
	for (const key of ["old", "new"]) {
		const result = await provider.refund(
			charge.id,
			{ totalAmount: { amount: "1.00", currency: "SAR" }, idempotencyKey: key },
			ctx,
		);
		expect(result.state).toBe("succeeded");
	}
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [newer] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [newer], has_more: false });
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(older);
	const knownRefunds = new Map([[older.id, { state: "succeeded" as const, amountMinor: 100 }]]);
	const seen = await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
	expect(seen.incompleteKind === "gap" || seen.refundedAmountMinor === 200).toBe(true);
});
