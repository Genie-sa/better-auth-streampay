import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { moyasar } from "../../src/payments/providers/moyasar";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type { TapEmbeddedRefund, TapRefund } from "../../src/payments/providers/tap/types";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const invoice = m.invoiceFixture("invoice-paid");
const payment = invoice.payments?.[0];
if (!payment) throw new Error("fixture missing payment");
const invPath = `/v1/invoices/${invoice.id}`;
const payPath = `/v1/payments/${payment.id}`;
const ctx = m.silentContext();
const dispute = { ...ctx, disputedCaptures: new Set([payment.id]) };
const refundArgs = {
	idempotencyKey: "review-r23",
	totalAmount: { amount: "1.00", currency: "SAR" as const },
};
const preflight = {
	...invoice,
	status: "initiated",
	payments: [{ ...payment, status: "captured", captured: 500 }],
};
const reversed = { ...payment, status: "refunded", captured: 800, refunded: 100 };

function moy(routes: m.FakeRoute[]) {
	const http = m.fakeFetch(routes);
	return {
		http,
		provider: moyasar({
			secretKey: m.TEST_SECRET_KEY,
			webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
			fetch: http.fetch,
		}),
	};
}

it("treats the same two positive captures as a conflict after a lost refund response", async () => {
	const { provider } = moy([
		{ method: "GET", path: invPath, body: preflight },
		{ method: "POST", path: `${payPath}/refund`, error: m.timeoutError() },
		{ method: "GET", path: payPath, body: reversed },
		{ method: "GET", path: invPath, body: preflight },
	]);
	await expect(provider.refund(invoice.id, refundArgs, ctx)).rejects.toMatchObject({
		discrepancy: true,
		order: { capturedAmountMinor: 500 },
		captures: [{ id: reversed.id }],
	});
});

it("freezes the different positive capture on a direct refund reply", async () => {
	const { provider } = moy([
		{ method: "GET", path: invPath, body: preflight },
		{ method: "POST", path: `${payPath}/refund`, body: reversed },
	]);
	await expect(provider.refund(invoice.id, refundArgs, ctx)).rejects.toMatchObject({
		discrepancy: true,
		order: { capturedAmountMinor: 500 },
		captures: [{ id: reversed.id }],
	});
});

it("retains the detail's full explicit capture beside an ambiguous void on an initiated invoice", async () => {
	const zero = { ...reversed, status: "voided", captured: 0, refunded: 0 };
	const { provider } = moy([
		{ method: "GET", path: invPath, body: { ...preflight, payments: [zero] } },
		{ method: "GET", path: payPath, body: { ...zero, captured: zero.amount } },
	]);
	const order = await provider.fetchOrder(invoice.id, dispute);
	expect(order).toMatchObject({
		capturedAmountMinor: zero.amount,
		voidedAmountMinor: zero.amount,
		incompleteKind: "gap",
	});
	expect(order.corroboratedCaptures ?? []).toEqual([]);
});

it("keeps the larger cumulative refund with a gap in either read order", async () => {
	for (const [a, b] of [
		[100, 300],
		[300, 100],
	] as const) {
		const { provider } = moy([
			{
				method: "GET",
				path: invPath,
				body: { ...preflight, payments: [{ ...reversed, refunded: a }] },
			},
			{ method: "GET", path: payPath, body: { ...reversed, refunded: b } },
		]);
		const order = await provider.fetchOrder(invoice.id, dispute);
		expect(order).toMatchObject({
			refundedAmountMinor: 300,
			capturedAmountMinor: 800,
			incompleteKind: "gap",
		});
		expect(order.operations?.filter((op) => op.kind === "refunded")).toHaveLength(1);
		expect(order.corroboratedCaptures ?? []).toEqual([]);
	}
});

it("reads a Moyasar order without fetching payment detail when no capture is disputed", async () => {
	const { provider, http } = moy([{ method: "GET", path: invPath, body: invoice }]);
	await provider.fetchOrder(invoice.id, ctx);
	expect(http.calls.map((call) => call.path)).toEqual([invPath]);
});

const charge = { ...t.chargeFixture("charge-captured-sar"), merchant: { id: "store" } };
const row = {
	...t.refundFixture("refund-get-sar"),
	amount: 1,
	charge_id: charge.id,
	merchant: charge.merchant,
	reference: { idempotent: "request-a" },
};
const summary = { id: row.id, amount: 1, status: "REFUNDED", currency: "SAR" };
const request = {
	idempotencyKey: row.reference.idempotent,
	currency: "SAR" as const,
	amountMinor: 100,
};

function tap(rows: TapRefund[], summaries: TapEmbeddedRefund[]) {
	const provider = createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		merchantId: "store",
		fetch: t.fakeFetch([]).fetch,
	});
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: summaries },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
	const details = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockRejectedValue(new Error("offline"));
	return { provider, details };
}

it("keeps lookup inconclusive when another credible terminal summary claims the selected key", async () => {
	const second = { ...row, id: "re_second", reference: { idempotent: "request-b" } };
	const { provider, details } = tap(
		[row, second],
		[summary, { ...summary, id: second.id, reference: row.reference }],
	);
	details.mockImplementation(async (id) => (id === row.id ? row : second));
	const result = await provider.findRefund(charge.id, request, ctx);
	expect(result.status).toBe("inconclusive");
});

// Rewritten in round 26 (positive identity): a copy that states a key is a claim whatever its
// usability, and the owner's own copy stating another key contradicts it (round 26, adapter blocker
// 2), so the lookup is inconclusive. Each refund's money stays booked under its native ID.
it("does not complete from a refund whose own wrong-currency summary states another key", async () => {
	const { provider, details } = tap(
		[row],
		[{ ...summary, currency: "KWD", reference: { idempotent: "different" } }],
	);
	details.mockResolvedValue(row);
	const result = await provider.findRefund(charge.id, request, ctx);
	expect(result.status).toBe("inconclusive");
	expect(result.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
});

it("maps an ordinary Tap refund from the charge and list with zero detail GETs", async () => {
	const { provider, details } = tap([row], [summary]);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(order.refundedAmountMinor).toBe(100);
	expect(details).not.toHaveBeenCalled();
});

it("gives listed, embedded-contested, and omitted-known IDs a read within two warm passes", async () => {
	const ids = Array.from({ length: 42 }, (_, i) => `re_review${String(i).padStart(2, "0")}`);
	const rows = ids.filter((_, i) => i % 3 === 0).map((id) => ({ ...row, id, amount: 0.01 }));
	const embedded = ids
		.filter((_, i) => i % 3 === 1)
		.reverse()
		.map((id) => ({ ...summary, id, amount: 0.01, currency: "KWD" }));
	const knownRefunds = new Map(
		ids
			.filter((_, i) => i % 3 === 2)
			.map((id) => [id, { amountMinor: 1, state: "pending" as const }]),
	);
	const { provider, details } = tap(rows, embedded);
	for (let i = 0; i < 2; i++) {
		const before = details.mock.calls.length;
		await provider.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(details.mock.calls.length - before).toBe(25);
	}
	expect(new Set(details.mock.calls.map(([id]) => id))).toEqual(new Set(ids));
});

it("treats a keyless charge summary as neutral when it includes its actual charge_id", async () => {
	const pending = { ...row, status: "PENDING" };
	for (const parent of [{}, { charge_id: charge.id }]) {
		const { provider, details } = tap([pending], [{ ...summary, ...parent }]);
		details.mockResolvedValue(pending);
		const result = await provider.findRefund(charge.id, request, ctx);
		expect(result).toMatchObject({
			status: "found",
			operation: { state: "succeeded", amountMinor: 100 },
		});
	}
});

it("qualifies any historical advice to wait for a later agreeing read on opposite finals", () => {
	const guide = readFileSync(new URL("../../docs/providers/tap.md", import.meta.url), "utf8");
	const paragraphs = guide.split(/\n(?=- |## )/);
	for (const paragraph of paragraphs) {
		if (/until a later read shows the copies agree/i.test(paragraph)) {
			expect(paragraph).toMatch(/superseded|admin\.resolveRefund/i);
		}
	}
});

// ---------------------------------------------------------------------------------------------------
// Round 23 fixer: controls beside the review's repros.

it("carries the refund under its stable ID beside the smaller capture on both reply paths", async () => {
	const refundId = `${payment.id}:refund`;
	for (const routes of [
		[
			{ method: "GET", path: invPath, body: preflight },
			{ method: "POST", path: `${payPath}/refund`, body: reversed },
		],
		[
			{ method: "GET", path: invPath, body: preflight },
			{ method: "POST", path: `${payPath}/refund`, error: m.timeoutError() },
			{ method: "GET", path: payPath, body: reversed },
			{ method: "GET", path: invPath, body: preflight },
		],
	] as m.FakeRoute[][]) {
		const { provider } = moy(routes);
		const error = await provider.refund(invoice.id, refundArgs, ctx).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(error).toMatchObject({
			discrepancy: true,
			order: {
				capturedAmountMinor: 500,
				refundedAmountMinor: 100,
				incompleteKind: "gap",
				operations: expect.arrayContaining([
					expect.objectContaining({ id: refundId, kind: "refunded", amountMinor: 100 }),
				]),
			},
		});
		const [conflict] = (error as { captures?: Array<{ observations: unknown[] }> }).captures ?? [];
		expect(conflict?.observations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ capturedMinor: 800 }),
				expect.objectContaining({ capturedMinor: 500 }),
			]),
		);
	}
});

it("keeps an invoice-only capture beside a zero-raw void record complete and uncorroborated", async () => {
	const zero = { ...reversed, status: "voided", captured: 0, refunded: 0 };
	const { provider } = moy([
		{ method: "GET", path: invPath, body: { ...preflight, status: "paid", payments: [zero] } },
		{ method: "GET", path: payPath, body: zero },
	]);
	const order = await provider.fetchOrder(invoice.id, dispute);
	expect(order).toMatchObject({ capturedAmountMinor: zero.amount, voidedAmountMinor: zero.amount });
	expect(order.incompleteKind).toBeUndefined();
	expect(order.corroboratedCaptures ?? []).toEqual([]);
});

it("keeps a lost create's recovery inconclusive while a second refund's summary claims its key", async () => {
	const second = { ...row, id: "re_second", reference: { idempotent: "request-b" } };
	const { provider, details } = tap(
		[row, second],
		[summary, { ...summary, id: second.id, reference: row.reference }],
	);
	details.mockImplementation(async (id) => (id === row.id ? row : second));
	vi.spyOn(provider.client, "createRefund").mockRejectedValue(new Error("lost reply"));
	const failure = await provider
		.refund(
			charge.id,
			{ idempotencyKey: request.idempotencyKey, totalAmount: { amount: "1.00", currency: "SAR" } },
			ctx,
		)
		.then(
			() => undefined,
			(caught: unknown) => caught,
		);
	expect(failure).toBeInstanceOf(Error);
	const operations =
		(failure as { order?: { operations?: Array<{ id: string; kind: string }> } }).order
			?.operations ?? [];
	// Each refund's money stays booked once under its own ID.
	expect(operations.filter((op) => op.kind === "refunded").map((op) => op.id)).toEqual(
		expect.arrayContaining([row.id, second.id]),
	);
	expect(new Set(operations.map((op) => op.id)).size).toBe(operations.length);
});

it("keeps a lookup inconclusive when a second refund's own read claims the key its list row does not", async () => {
	const second = { ...row, id: "re_second", reference: { idempotent: "request-b" } };
	const claimed = { ...second, reference: row.reference };
	const { provider, details } = tap(
		[row, second],
		[summary, { ...summary, id: second.id, status: "PENDING" }],
	);
	details.mockImplementation(async (id) => (id === row.id ? row : claimed));
	const result = await provider.findRefund(charge.id, request, ctx);
	expect(result.status).toBe("inconclusive");
});

it("still finds a uniquely keyed refund beside a sibling whose summary states another key", async () => {
	const second = { ...row, id: "re_second", reference: { idempotent: "request-b" } };
	const { provider, details } = tap(
		[row, second],
		[summary, { ...summary, id: second.id, reference: second.reference }],
	);
	details.mockImplementation(async (id) => (id === row.id ? row : second));
	const result = await provider.findRefund(charge.id, request, ctx);
	expect(result.status).toBe("found");
});
