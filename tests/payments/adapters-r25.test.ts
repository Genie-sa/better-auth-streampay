import { expect, it, vi } from "vitest";
import { moyasar } from "../../src/payments/providers/moyasar";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type { TapRefund } from "../../src/payments/providers/tap/types";
import { makeInstance } from "./_harness";
import { tapApi } from "./_tap-api";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = m.silentContext();
const invoice = m.invoiceFixture("invoice-paid");
const payment = invoice.payments?.[0];
if (!payment) throw new Error("missing fixture payment");
const invoicePath = `/v1/invoices/${invoice.id}`;
const paymentPath = `/v1/payments/${payment.id}`;
const voided = { ...payment, status: "voided", captured: 0, refunded: 0 };

function disputedRead(listed: NonNullable<typeof payment>, detail: NonNullable<typeof payment>) {
	const http = m.fakeFetch([
		{
			method: "GET",
			path: invoicePath,
			body: { ...invoice, status: "initiated", payments: [listed] },
		},
		{ method: "GET", path: paymentPath, body: detail },
	]);
	return moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	}).fetchOrder(invoice.id, { ...ctx, disputedCaptures: new Set([detail.id]) });
}

it("keeps the explicit partial capture without inventing a partial void when only the invoice shows a void", async () => {
	const detail = { ...payment, status: "captured", captured: 500 };
	await expect(disputedRead(voided, detail)).rejects.toMatchObject({
		discrepancy: true,
		evidence: expect.arrayContaining([
			expect.objectContaining({
				operation: expect.objectContaining({ kind: "voided", amountMinor: 1000 }),
			}),
		]),
		order: {
			capturedAmountMinor: 500,
			operations: expect.not.arrayContaining([
				expect.objectContaining({ kind: "voided", amountMinor: 500 }),
			]),
		},
	});
});

it("keeps both void amounts in evidence when the detail itself confirms the partial reversal", async () => {
	await expect(disputedRead(voided, { ...voided, captured: 500 })).rejects.toMatchObject({
		discrepancy: true,
		evidence: expect.arrayContaining(
			[500, 1000].map((amountMinor) =>
				expect.objectContaining({
					operation: expect.objectContaining({ kind: "voided", amountMinor }),
				}),
			),
		),
		order: { capturedAmountMinor: 500, voidedAmountMinor: 500, incompleteKind: "gap" },
	});
});

it("omits the refund from the order even when the smaller capture's own copy also has a settled refund", async () => {
	const refund = { ...payment, status: "refunded", captured: 800, refunded: 600 };
	await expect(
		disputedRead({ ...refund, captured: 500, refunded: 100 }, refund),
	).rejects.toMatchObject({
		discrepancy: true,
		evidence: expect.arrayContaining([
			expect.objectContaining({
				operation: expect.objectContaining({ kind: "refunded", amountMinor: 600 }),
			}),
		]),
		order: {
			capturedAmountMinor: 500,
			refundedAmountMinor: 0,
			operations: expect.not.arrayContaining([expect.objectContaining({ kind: "refunded" })]),
		},
	});
});

const charge = t.chargeFixture("charge-captured-sar");
const row = { ...t.refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };
const key = row.reference?.idempotent;
if (!key) throw new Error("missing fixture refund key");
const request = {
	currency: "SAR" as const,
	amountMinor: 100,
	idempotencyKey: key,
};
const second = { ...row, id: "re_second" };
const other = { ...second, reference: { idempotent: "other-command" } };

function tap(rows: TapRefund[], summaries: TapRefund[] = rows) {
	const provider = createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		fetch: t.fakeFetch([]).fetch,
	});
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: summaries },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: rows, has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(row);
	return { provider, detail };
}

it("counts the same native ID on charge, list and detail as one keyed claimant", async () => {
	const { provider, detail } = tap([row]);
	const plain = await provider.fetchOrder(charge.id, ctx);
	expect(detail).not.toHaveBeenCalled();
	expect(plain.incompleteKind).toBeUndefined();
	const result = await provider.findRefund(charge.id, request, ctx);
	expect(result.status).toBe("found");
	expect(result.order?.operations?.filter((op) => op.kind === "refunded")).toEqual([
		expect.objectContaining({ id: row.id, amountMinor: 100, requestKey: request.idempotencyKey }),
	]);
	expect(detail.mock.calls).toEqual([[row.id]]);
});

// Rewritten in round 26 (one key decision): the sibling's wrong-currency list row states the key, and
// a claim counts whatever its usability; its own read stating another key does not settle it. The key
// is unresolved from the list alone, so no confirmation is spent: the sibling is read once, by
// discovery, for its money.
it("reads the wrong-currency sibling once and spends no confirmation on an unresolved key", async () => {
	const { provider, detail } = tap([row, { ...second, currency: "KWD" }], [row, other]);
	detail.mockImplementation(async (id) => (id === row.id ? row : other));
	const result = await provider.findRefund(charge.id, request, ctx);
	expect(result.status).toBe("inconclusive");
	expect(detail.mock.calls).toEqual([[second.id]]);
});

it("removes the contested key on fetch, lookup and a failed create's attachment", async () => {
	const { provider } = tap([row, second]);
	const ordinary = await provider.fetchOrder(charge.id, ctx);
	const result = await provider.findRefund(charge.id, request, ctx);
	expect(result.status).toBe("inconclusive");
	vi.spyOn(provider.client, "createRefund").mockRejectedValue(new Error("lost response"));
	const error = await provider
		.refund(
			charge.id,
			{ idempotencyKey: request.idempotencyKey, totalAmount: { currency: "SAR", amount: "1.00" } },
			ctx,
		)
		.catch((e) => e);
	for (const order of [ordinary, result.order, error.order]) {
		expect(order).toMatchObject({ incompleteKind: "gap", refundedAmountMinor: 200 });
		const refunds = order.operations.filter((op: { kind: string }) => op.kind === "refunded");
		expect(refunds.map((op: { id: string }) => op.id).sort()).toEqual([row.id, second.id].sort());
		for (const op of refunds) expect(op.requestKey).toBeUndefined();
	}
});

it("does not complete an admin refund while a second listed candidate's currency cannot be verified", async () => {
	const api = tapApi();
	const app = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Test",
				customer: { name: "Test Buyer", email: "test@example.com" },
			}),
		},
	});
	expect(
		(
			await app.http("POST", "/gcc-payments/checkout", {
				headers: app.user,
				body: { provider: "tap", orderReferenceId: "review-r25" },
			})
		).status,
	).toBe(200);
	api.show("charge-captured-sar");
	const id = api.lastId();
	expect(
		(await app.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: app.user }))
			.status,
	).toBe(200);
	api.onRefund = (body) => {
		const reference = body.reference as Record<string, unknown>;
		api.refundOnProvider(1, reference);
		const sibling = api.refundOnProvider(1, reference);
		const list = api.provider.client.listRefunds.bind(api.provider.client);
		vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (input) => {
			const page = await list(input);
			return {
				...page,
				refunds: page.refunds.map((r) => (r.id === sibling.id ? { ...r, currency: "KWD" } : r)),
			};
		});
		const get = api.provider.client.retrieveRefund.bind(api.provider.client);
		vi.spyOn(api.provider.client, "retrieveRefund").mockImplementation(async (refundId) => {
			if (refundId === sibling.id) throw new Error("detail temporarily unavailable");
			return get(refundId);
		});
		throw new Error("lost refund response");
	};
	const result = await app.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
		headers: app.adminHeaders,
		body: { totalAmount: { amount: "1.00", currency: "SAR" }, merchantRefundId: "review-r25" },
	});
	expect(api.provider.client.retrieveRefund).toHaveBeenCalled();
	expect(result.body).not.toMatchObject({ state: "succeeded" });
});

it("checks the selected detail's currency against the charge as well as the lookup", async () => {
	const { provider, detail } = tap([row]);
	detail.mockResolvedValue({ ...row, currency: "KWD", amount: 0.1 });
	const result = await provider.findRefund(charge.id, { ...request, currency: "KWD" }, ctx);
	expect(result.status).toBe("inconclusive");
});

it("requires a mappable order after a lost Tap create even when one refund matches", async () => {
	const { provider } = tap([row]);
	vi.mocked(provider.client.retrieveCharge).mockResolvedValue({
		...charge,
		amount: "10.001",
		refunds: { refund: [{ ...row, status: "FAILED" }] },
	});
	vi.spyOn(provider.client, "createRefund").mockRejectedValue(new Error("lost response"));
	await expect(
		provider.refund(
			charge.id,
			{
				idempotencyKey: request.idempotencyKey,
				totalAmount: { amount: "1.00", currency: "SAR" },
			},
			ctx,
		),
	).rejects.toThrow();
});

it("describes the typed recovery conflict separately from a successful join", async () => {
	const captured = { ...voided, status: "captured", captured: 500 };
	const refunded = { ...captured, status: "refunded", refunded: 100 };
	for (const conflict of [true, false]) {
		const fresh = conflict ? { ...captured, status: "voided" } : captured;
		const http = m.fakeFetch([
			{
				method: "GET",
				path: invoicePath,
				body: { ...invoice, status: "initiated", payments: [captured] },
			},
			{ method: "POST", path: `${paymentPath}/refund`, error: m.timeoutError() },
			{ method: "GET", path: paymentPath, body: refunded },
			{
				method: "GET",
				path: invoicePath,
				body: { ...invoice, status: "initiated", payments: [fresh] },
			},
		]);
		const provider = moyasar({
			secretKey: m.TEST_SECRET_KEY,
			webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
			fetch: http.fetch,
		});
		const warn = vi.fn();
		const attempt = provider.refund(
			invoice.id,
			{ idempotencyKey: "round25", totalAmount: { amount: "1.00", currency: "SAR" } },
			{ ...ctx, logger: { ...ctx.logger, warn } },
		);
		if (conflict) await expect(attempt).rejects.toMatchObject({ discrepancy: true });
		else await expect(attempt).resolves.toMatchObject({ state: "succeeded" });
		expect(
			warn.mock.calls
				.flat()
				.filter((message) => String(message).includes("disagrees with its own read")),
		).toEqual([
			expect.stringContaining(
				conflict ? "typed conflict carries both" : "the two reads are joined",
			),
		]);
	}
});

it("names both native claimants even when the warning after the second detail aborts discovery", async () => {
	const { provider, detail } = tap([row, other], [row, { ...other, status: "PENDING" }]);
	detail.mockImplementation(async (id) => (id === row.id ? row : second));
	const warn = vi.fn().mockImplementationOnce(() => {
		throw new Error("logger offline");
	});
	const result = await provider.findRefund(charge.id, request, {
		...ctx,
		logger: { ...ctx.logger, warn },
	});
	expect(result.status).toBe("inconclusive");
	if (result.status === "inconclusive") {
		expect(result.reason).toContain(row.id);
		expect(result.reason).toContain(second.id);
	}
});

it("strips the shared request key from evidence when excess refunds make mapping throw", async () => {
	const { provider } = tap([row, second].map((refund) => ({ ...refund, amount: 7 })));
	const error = await provider.fetchOrder(charge.id, ctx).catch((e) => e);
	expect(error.discrepancy).toBe(true);
	const refunds = error.evidence.map(
		(e: { operation: { id: string; requestKey?: string } }) => e.operation,
	);
	expect(refunds.map((op: { id: string }) => op.id).sort()).toEqual([row.id, second.id].sort());
	for (const refund of refunds) expect(refund.requestKey).toBeUndefined();
});

// Added by the round-25 fix (adapter blocker 2, general rule): an attached operation takes its status
// and its amount from one source copy. A void reported at 800 is never moved onto the 500 capture that
// the other copy supports; the void stays in the conflict's evidence at the amount its source reports.
it("does not move a void read at a larger capture onto the smaller capture another copy supports", async () => {
	const before = {
		...invoice,
		status: "initiated",
		payments: [{ ...payment, status: "authorized" }],
	};
	const http = m.fakeFetch([
		{ method: "GET", path: invoicePath, body: before },
		{ method: "POST", path: `${paymentPath}/void`, error: m.timeoutError() },
		{ method: "GET", path: paymentPath, body: { ...payment, status: "voided", captured: 800 } },
		{
			method: "GET",
			path: invoicePath,
			body: { ...before, payments: [{ ...payment, status: "captured", captured: 500 }] },
		},
	]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	if (!provider.voidPayment) throw new Error("missing void method");
	await expect(
		provider.voidPayment(invoice.id, { idempotencyKey: "round25" }, ctx),
	).rejects.toMatchObject({
		discrepancy: true,
		evidence: expect.arrayContaining([
			expect.objectContaining({
				operation: expect.objectContaining({ kind: "voided", amountMinor: 800 }),
			}),
		]),
		order: {
			capturedAmountMinor: 500,
			voidedAmountMinor: 0,
			operations: expect.not.arrayContaining([expect.objectContaining({ kind: "voided" })]),
		},
	});
});

// Added by the round-25 fix (adapter blocker 1): an ordinary refresh applies the same key-ownership
// rule as the search. While the wrong-currency sibling's own read fails, the request key is withheld
// from the credible refund too, whose money stays booked under its native ID; once the sibling's own
// read shows another key, the credible refund owns the key again.
it("withholds a key on an ordinary refresh until the unverified sibling that states it is read", async () => {
	const { provider, detail } = tap([row, { ...second, currency: "KWD" }], [row]);
	detail.mockImplementation(async (id) => {
		if (id === second.id) throw new Error("detail temporarily unavailable");
		return row;
	});
	const doubted = await provider.fetchOrder(charge.id, ctx);
	expect(doubted).toMatchObject({ incompleteKind: "gap", refundedAmountMinor: 100 });
	expect(doubted.incomplete).toContain(row.id);
	const kept = doubted.operations?.filter((op) => op.kind === "refunded");
	expect(kept).toEqual([expect.objectContaining({ id: row.id, amountMinor: 100 })]);
	expect(kept?.[0]?.requestKey).toBeUndefined();

	// Rewritten in round 26 (one key decision): the sibling's wrong-currency row keeps stating the key
	// while it is listed, and a claim counts whatever its usability, so its own read stating another
	// key does not hand the key back. Both keys stay off the bookings (the sibling's copies state two
	// keys), the money is booked once under each native ID, and the read stays a gap.
	detail.mockImplementation(async (id) => (id === second.id ? other : row));
	const settled = await provider.fetchOrder(charge.id, ctx);
	const refunds = settled.operations?.filter((op) => op.kind === "refunded");
	expect(settled.incompleteKind).toBe("gap");
	expect(refunds?.map((op) => op.id).sort()).toEqual([row.id, second.id].sort());
	for (const op of refunds ?? []) expect(op.requestKey).toBeUndefined();
});

// Added by the round-25 fix (adapter blocker 1): a charge entry that is not credible and states the
// request key is a suspect too, read once by the search, and the key has no owner while that read fails.
it("reads a non-credible charge entry that states the key, and stays inconclusive while it fails", async () => {
	const entry = { ...second, currency: "KWD" };
	const { provider, detail } = tap([row, { ...second, reference: undefined }], [row, entry]);
	detail.mockImplementation(async (id) => {
		if (id === second.id) throw new Error("detail temporarily unavailable");
		return row;
	});
	const result = await provider.findRefund(charge.id, request, ctx);
	expect(result.status).toBe("inconclusive");
	expect(detail.mock.calls).toContainEqual([second.id]);
	const refunds = result.order?.operations?.filter((op) => op.kind === "refunded") ?? [];
	for (const op of refunds) expect(op.requestKey).toBeUndefined();
});
