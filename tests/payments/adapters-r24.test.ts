import { expect, it, vi } from "vitest";
import { moyasar } from "../../src/payments/providers/moyasar";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type {
	TapCharge,
	TapEmbeddedRefund,
	TapRefund,
} from "../../src/payments/providers/tap/types";
import { makeInstance } from "./_harness";
import { tapApi } from "./_tap-api";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = m.silentContext();
const invoice = m.invoiceFixture("invoice-paid");
const pay = invoice.payments?.[0];
if (!pay) throw new Error("fixture needs a payment");
const invPath = `/v1/invoices/${invoice.id}`;
const payPath = `/v1/payments/${pay.id}`;
const voided = { ...pay, status: "voided", captured: 0, refunded: 0 };
const partial = { ...voided, captured: 500 };
const disputed = { ...ctx, disputedCaptures: new Set([pay.id]) };
const captured = { ...pay, status: "captured", captured: 800 };
const refunded = { ...captured, status: "refunded", refunded: 100 };
const order = (p: typeof pay) => ({ ...invoice, status: "initiated", payments: [p] });

function moy(routes: m.FakeRoute[]) {
	const http = m.fakeFetch(routes);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	return { http, provider };
}

it("keeps the only explicit partial gross capture when the invoice's zero-raw void has another reversal amount", async () => {
	const { provider } = moy([
		{ method: "GET", path: invPath, body: order(voided) },
		{ method: "GET", path: payPath, body: partial },
	]);
	const observation = await provider.fetchOrder(invoice.id, disputed).catch((error) => error.order);
	expect(observation).toMatchObject({
		incompleteKind: "gap",
		capturedAmountMinor: 500,
		operations: expect.arrayContaining([
			{ id: pay.id, kind: "captured", currency: "SAR", amountMinor: 500 },
		]),
	});
	expect(observation.corroboratedCaptures ?? []).toEqual([]);
});

it("keeps a refund under its stable ID when only the fresh invoice changes the capture", async () => {
	const { provider, http } = moy([
		{ method: "GET", path: invPath, body: order(captured) },
		{ method: "POST", path: `${payPath}/refund`, error: m.timeoutError() },
		{ method: "GET", path: payPath, body: refunded },
		{ method: "GET", path: invPath, body: order({ ...refunded, captured: 500 }) },
	]);
	await expect(
		provider.refund(
			invoice.id,
			{
				idempotencyKey: "round24",
				totalAmount: { amount: "1.00", currency: "SAR" },
			},
			ctx,
		),
	).rejects.toMatchObject({
		discrepancy: true,
		captures: [
			{
				id: pay.id,
				observations: expect.arrayContaining([
					expect.objectContaining({ capturedMinor: 500 }),
					expect.objectContaining({ capturedMinor: 800 }),
				]),
			},
		],
		order: {
			capturedAmountMinor: 500,
			refundedAmountMinor: 100,
			incompleteKind: "gap",
			operations: expect.arrayContaining([
				expect.objectContaining({ id: `${pay.id}:refund`, amountMinor: 100 }),
			]),
		},
	});
	expect(http.calls.map((call) => call.path)).toEqual([
		invPath,
		`${payPath}/refund`,
		payPath,
		invPath,
	]);
});

const charge = { ...t.chargeFixture("charge-captured-sar"), merchant: { id: "store" } };
const row = {
	...t.refundFixture("refund-get-sar"),
	charge_id: charge.id,
	merchant: charge.merchant,
	amount: 1,
	reference: { idempotent: "primary-request" },
};
const second = { ...row, id: "re_secondary", reference: { idempotent: "other-request" } };
const summary = { id: row.id, status: "REFUNDED", currency: "SAR", amount: 1 };
const request = {
	idempotencyKey: row.reference.idempotent,
	currency: "SAR" as const,
	amountMinor: 100,
};

function tap(rows: TapRefund[], entries: TapEmbeddedRefund[], overrides: Partial<TapCharge> = {}) {
	const provider = createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		merchantId: charge.merchant.id,
		fetch: t.fakeFetch([]).fetch,
	});
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		...overrides,
		refunds: { refund: entries },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
		if (id === row.id) return row;
		if (id === second.id) return { ...second, reference: row.reference };
		throw new Error("unexpected refund read");
	});
	return { provider, detail };
}

it("preserves a competing individual claim across an exception later in discovery", async () => {
	const { provider, detail } = tap(
		[row, second],
		[summary, { ...summary, id: second.id, status: "PENDING" }],
	);
	const warn = vi.fn().mockImplementationOnce(() => {
		throw new Error("logging transport unavailable");
	});
	const result = await provider.findRefund(charge.id, request, {
		...ctx,
		logger: { ...ctx.logger, warn },
	});
	expect(detail.mock.calls.map(([id]) => id)).toContain(second.id);
	expect(warn.mock.calls[0]?.[0]).toContain("changed between reads");
	expect(result.status).toBe("inconclusive");
});

it("keeps opposite final states on the selected refund inconclusive when mapping the charge total fails", async () => {
	const { provider } = tap([row], [{ ...summary, status: "FAILED" }], { amount: "10.001" });
	expect((await provider.findRefund(charge.id, request, ctx)).status).toBe("inconclusive");
});

// Rewritten in round 26 (one key decision): the sibling's wrong-currency list row states the key, and
// a claim counts whatever its usability. The sibling's own read stating another key contradicts that
// row rather than settling it, so the key has no owner and the lookup is inconclusive.
it("stays inconclusive when a wrong-currency list copy repeats its key, even though the sibling detail states another", async () => {
	const wrong = { ...second, currency: "KWD", reference: row.reference };
	const { provider, detail } = tap(
		[row, wrong],
		[summary, { ...summary, id: second.id, reference: second.reference }],
	);
	detail.mockImplementation(async (id) => (id === row.id ? row : second));
	expect((await provider.findRefund(charge.id, request, ctx)).status).toBe("inconclusive");
});

it("maps ordinary reads at the invoice and charge/list cost", async () => {
	const { provider, http } = moy([{ method: "GET", path: invPath, body: invoice }]);
	expect((await provider.fetchOrder(invoice.id, ctx)).capturedAmountMinor).toBe(invoice.amount);
	expect(http.calls.map((call) => call.path)).toEqual([invPath]);
	const { provider: tapProvider, detail } = tap([row], [summary]);
	expect((await tapProvider.fetchOrder(charge.id, ctx)).refundedAmountMinor).toBe(100);
	expect(detail).not.toHaveBeenCalled();
});

it("preserves a competing individual claim when only the final order mapping fails", async () => {
	const { provider, detail } = tap(
		[row, second],
		[summary, { ...summary, id: second.id, status: "PENDING" }],
		{ amount: "10.001" },
	);
	expect((await provider.findRefund(charge.id, request, ctx)).status).toBe("inconclusive");
	expect(detail).toHaveBeenCalledWith(second.id);
});

it("keeps the Tap command unresolved when the attached order contains two credible claimants", async () => {
	const api = tapApi();
	const fixture = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Fixture order",
				customer: { name: "Test Buyer", email: "test@example.com" },
			}),
		},
	});
	expect(
		(
			await fixture.http("POST", "/gcc-payments/checkout", {
				headers: fixture.user,
				body: { provider: "tap", orderReferenceId: "round24-key" },
			})
		).status,
	).toBe(200);
	api.show("charge-captured-sar");
	const id = api.lastId();
	expect(
		(
			await fixture.http("GET", `/gcc-payments/orders/${id}?refresh=true`, {
				headers: fixture.user,
			})
		).status,
	).toBe(200);
	api.onRefund = (body) => {
		const reference = body.reference as Record<string, unknown>;
		api.refundOnProvider(1, reference);
		const sibling = api.refundOnProvider(1, { idempotent: "other-request" });
		api.patch((c) => {
			const entry = (c.refunds as { refund: Array<Record<string, unknown>> }).refund.find(
				(r) => r.id === sibling.id,
			);
			if (entry) entry.reference = reference;
		});
		throw new Error("refund reply lost");
	};
	const result = await fixture.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
		headers: fixture.adminHeaders,
		body: { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId: "round24-command" },
	});
	expect(fixture.orderRow().refundedAmountMinor).toBe(200);
	expect(result.body).not.toMatchObject({ state: "succeeded" });
	expect(JSON.parse(String(fixture.orderRow().moneyCommands))).not.toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				state: "completed",
				result: expect.objectContaining({ state: "succeeded" }),
			}),
		]),
	);
});

it("never reports a synthesized settled refund when its confirmed amount exceeds the smaller capture", async () => {
	const { provider } = moy([
		{ method: "GET", path: invPath, body: order(captured) },
		{ method: "POST", path: `${payPath}/refund`, error: m.timeoutError() },
		{ method: "GET", path: payPath, body: { ...refunded, refunded: 600 } },
		{ method: "GET", path: invPath, body: order({ ...captured, captured: 500 }) },
	]);
	const error = await provider
		.refund(
			invoice.id,
			{
				idempotencyKey: "round24",
				totalAmount: { amount: "6.00", currency: "SAR" },
			},
			ctx,
		)
		.then(
			() => undefined,
			(error) => error,
		);
	expect(error).toMatchObject({
		discrepancy: true,
		evidence: expect.arrayContaining([
			expect.objectContaining({
				operation: expect.objectContaining({ kind: "refunded", amountMinor: 600 }),
			}),
		]),
	});
	for (const operation of error.order.operations) {
		if (operation.kind === "refunded") expect(operation.amountMinor).toBe(600);
	}
});
