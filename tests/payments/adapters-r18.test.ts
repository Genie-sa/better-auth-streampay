import { describe, expect, it, vi } from "vitest";
import { isIdentityRefusal, observedOrderOf } from "../../src/payments/core/errors";
import { boundedError, scrubDiagnosticText } from "../../src/payments/providers/http";
import { moyasar } from "../../src/payments/providers/moyasar";
import { moyasarWebhookProjection } from "../../src/payments/providers/moyasar/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { tapWebhookProjection } from "../../src/payments/providers/tap/webhook";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = t.logs().ctx;
const recorded = t.refundFixture("refund-get-sar");
const charge = {
	...t.chargeFixture("charge-captured-sar"),
	merchant: { id: "review-store" },
	refunds: { refund: [] },
};
const own = { ...recorded, merchant: { id: "review-store" }, charge_id: charge.id, amount: 1 };
function tap(body = own, merchantId = "review-store") {
	return createTapProvider({
		merchantId,
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		fetch: t.fakeFetch([{ method: "GET", path: `/v2/refunds/${own.id}`, body }]).fetch,
	});
}

it.each([
	["review-store", charge.id, true],
	["review-store", "chg_other", false],
	["other-store", charge.id, false],
] as const)("checks refund owner %s and charge %s", async (merchant, parent, accepted) => {
	const body = { ...own, charge_id: parent, merchant: { id: merchant } };
	const read = tap(body).fetchRefund(charge.id, own.id, ctx);
	if (accepted) await expect(read).resolves.toMatchObject({ id: own.id, amountMinor: 100 });
	else
		expect(
			await read.then(
				() => false,
				() => true,
			),
		).toBe(true);
});

it("rechecks a known refund when its only listed copy belongs to another charge", async () => {
	const adapter = tap();
	vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge);
	vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
		refunds: [{ ...own, charge_id: "chg_other" }],
		has_more: false,
	});
	const knownRefunds = new Map([[own.id, { amountMinor: 100, state: "succeeded" as const }]]);
	const order = await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds });
	expect(order.incompleteKind === "gap" || order.refundedAmountMinor === 100).toBe(true);
});

it.each([
	1, 2,
])("preserves an opposed list-only success of SAR %i when its detail is unavailable", async (amount) => {
	const adapter = tap();
	vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge);
	const failed = { ...own, status: "FAILED" };
	const succeeded = { ...own, amount, status: "REFUNDED" };
	vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
		refunds: [failed, succeeded],
		has_more: false,
	});
	vi.spyOn(adapter.client, "retrieveRefund").mockRejectedValue(m.timeoutError());
	const order = await adapter.fetchOrder(charge.id, ctx);
	expect(order.incompleteKind).toBe("gap");
	// Changed in round 20 (adapter blocker 1): two contradictory list rows are no identity, so nothing
	// is booked under the new ID. The claimed success is still preserved: it is counted in the refunded
	// total with no operation behind it (unexplained money, which the engine holds), and the gap stays.
	expect(order.operations?.some((op) => op.id === own.id)).toBe(false);
	expect(order.refundedAmountMinor).toBe(100 * amount);
});

const paid = m.invoiceFixture("invoice-paid");
const reversed = m.invoiceFixture("invoice-refunded-partial");
/** The first payment a fixture invoice lists (lint: no non-null assertions). */
function firstPayment(invoice: typeof paid) {
	const [payment] = invoice.payments ?? [];
	if (payment === undefined) throw new Error("the fixture invoice lists no payment");
	return payment;
}
const purchase = firstPayment(paid);
const refund = firstPayment(reversed);
async function recovery(current: typeof purchase, latest: typeof purchase) {
	const before = {
		...paid,
		status: "initiated",
		payments: [{ ...purchase, status: "authorized" }],
	};
	const adapter = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: m.fakeFetch([
			{ method: "GET", path: `/v1/invoices/${paid.id}`, body: before },
			{ method: "POST", path: `/v1/payments/${purchase.id}/void`, error: m.timeoutError() },
			{ method: "GET", path: `/v1/payments/${purchase.id}`, body: current },
			{
				method: "GET",
				path: `/v1/invoices/${paid.id}`,
				body: { ...paid, status: latest.status, payments: [latest] },
			},
		]).fetch,
	});
	if (!adapter.voidPayment) throw new Error("the Moyasar adapter voids payments");
	return adapter.voidPayment(paid.id, { idempotencyKey: "r18" }, ctx).catch(observedOrderOf);
}
it("keeps an implicit purchase capture when the later refund reports a smaller explicit capture", async () => {
	// Changed in round 23 (adapter blocker 1): the purchase's implicit capture (1,000) and the refund
	// record's explicit capture (500) are two positive gross captures of one payment, which Moyasar
	// captures once. They are compared before any maximum is chosen, as a direct reply's are: the
	// conflict keeps both observations, and the attached order carries the capture both copies prove
	// (500) with the refund the later copy shows, never the larger claim as booked money.
	const order = await recovery(purchase, { ...refund, captured: 500 });
	expect(order).toMatchObject({
		capturedAmountMinor: 500,
		refundedAmountMinor: 300,
		incompleteKind: "gap",
	});
});
it("checks payment amount when the two raw capture fields are both zero", async () => {
	// Changed in round 20 (engine blocker 1): the two copies claim different gross captures for one
	// payment (1,000 and 500), so the attached order carries only the capture both prove (500); the
	// larger claim travels on the error as a disputed capture (`captures`), never as booked money.
	expect(await recovery(purchase, { ...purchase, amount: 500 })).toMatchObject({
		capturedAmountMinor: 500,
		incompleteKind: "gap",
	});
});
it("accepts a consistent purchase followed by its recorded partial refund", async () => {
	expect(await recovery(purchase, refund)).toMatchObject({
		capturedAmountMinor: 1000,
		refundedAmountMinor: 300,
	});
});
it("projects only the fields used from Tap transaction expiry", () => {
	const projected = tapWebhookProjection({
		...charge,
		transaction: { expiry: { period: 5, type: "MINUTE", receiptName: "Sample Buyer" } },
	});
	expect(projected.transaction).toEqual({ expiry: { period: 5, type: "MINUTE" } });
});
it("drops structured values in Moyasar's scalar locale metadata", () => {
	const projected = moyasarWebhookProjection({
		type: "payment_paid",
		data: { ...purchase, metadata: { gcc_locale: { receiptName: "Sample Buyer" } } },
	});
	expect(JSON.stringify(projected)).not.toContain("Sample Buyer");
});
it("removes an address explicitly labeled as the payer IP from transport diagnostics", () => {
	expect(boundedError(new Error("payer IP 192.0.2.27")).message).not.toContain("192.0.2.27");
});
it("scrubs grouped mobiles and handles long ordinary non-email strings", () => {
	expect(scrubDiagnosticText("+966 55 123 4567")).toBe("[redacted phone]");
	for (const sample of ["a".repeat(65536), `a@${"1.".repeat(32768)}`])
		expect(scrubDiagnosticText(sample)).toBe(sample);
});
it.each([
	true,
	undefined,
])("checks repeated pagination evidence at the history bound, has_more = %s", async (repeatedMore) => {
	const adapter = tap();
	vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge);
	// Each refund has its own request key (round 24, adapter blocker 1: `t.withOwnKey`): copies of two
	// refunds that state one key contest it, and the read is a gap whatever the bound shows.
	const rows = Array.from({ length: 1001 }, (_, i) =>
		t.withOwnKey({
			...own,
			id: `re_bound_${i}`,
			status: "FAILED",
		}),
	);
	let headReads = 0;
	vi.spyOn(adapter.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
		const start = starting_after ? rows.findIndex((row) => row.id === starting_after) + 1 : 0;
		const refunds = rows.slice(start, start + 50);
		if (start === 0 && ++headReads === 2 && repeatedMore === undefined) return { refunds };
		return { refunds, has_more: start + 50 < rows.length };
	});
	// Round 19 (adapter important 3, residual r3): a list-only failure is booked without its own read
	// only when the engine already books it so; the engine knows these 1,001 failures.
	const knownRefunds = new Map(
		rows.map((row) => [row.id, { state: "failed" as const, amountMinor: 100 }]),
	);
	expect((await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds })).incompleteKind).toBe(
		repeatedMore ? "limit" : "gap",
	);
});
it("maps a declined Tap webhook to the code alone", () => {
	const adapter = tap();
	const events = adapter.toCanonicalEvents({
		...charge,
		status: "DECLINED",
		response: { code: "501", message: "Sample Buyer" },
	});
	expect(events).toContainEqual(expect.objectContaining({ kind: "declined", reason: "501" }));
	expect(JSON.stringify(events)).not.toContain("Sample Buyer");
});
it("keeps a change to the gross capture beside a void from certifying a complete invoice", async () => {
	const current = { ...purchase, status: "captured", captured: 800 };
	const later = { ...purchase, status: "voided", captured: 500 };
	const order = await recovery(current, later);
	expect(order).toMatchObject({ incompleteKind: "gap" });
});

it("blocks duplicate embedded finals and carries the successful copy as evidence", async () => {
	const adapter = tap();
	vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: {
			refund: [
				{ ...own, status: "FAILED" },
				{ ...own, status: "REFUNDED" },
			],
		},
	});
	vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	vi.spyOn(adapter.client, "retrieveRefund").mockRejectedValue(m.timeoutError());
	await expect(adapter.fetchOrder(charge.id, ctx)).rejects.toMatchObject({
		discrepancy: true,
		refundIds: expect.arrayContaining([own.id]),
		evidence: expect.arrayContaining([
			expect.objectContaining({
				operation: expect.objectContaining({ id: own.id, amountMinor: 100, state: "succeeded" }),
			}),
		]),
	});
});

// ---------------------------------------------------------------------------------------------
// Round 18 fixes beyond the reviewer's repros (fixer's regressions).

describe("Tap merchant ownership (blocker 2)", () => {
	function tapWith(routes: Parameters<typeof t.fakeFetch>[0], merchantId?: string) {
		return createTapProvider({
			...(merchantId === undefined ? {} : { merchantId }),
			secretKey: t.TAP_FIXTURE_SECRET_KEY,
			fetch: t.fakeFetch(routes).fetch,
		});
	}
	const foreign = { ...own, merchant: { id: "other-store" } };
	const { merchant: _merchant, ...unstated } = own;

	it("refuses another merchant's refund as an identity refusal (foreign)", async () => {
		const error = await tap(foreign)
			.fetchRefund(charge.id, own.id, ctx)
			.catch((e: unknown) => e);
		expect(isIdentityRefusal(error)).toBe(true);
	});

	it("keeps the old behaviour without a configured merchant", async () => {
		const adapter = tapWith([{ method: "GET", path: `/v2/refunds/${own.id}`, body: foreign }]);
		await expect(adapter.fetchRefund(charge.id, own.id, ctx)).resolves.toMatchObject({
			id: own.id,
			amountMinor: 100,
		});
	});

	it("proves a refund that states no merchant through its verified charge", async () => {
		const adapter = tapWith(
			[
				{ method: "GET", path: `/v2/refunds/${own.id}`, body: unstated },
				{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			],
			"review-store",
		);
		await expect(adapter.fetchRefund(charge.id, own.id, ctx)).resolves.toMatchObject({
			id: own.id,
		});
	});

	it("refuses an unstated refund whose charge belongs to another merchant (foreign)", async () => {
		const adapter = tapWith(
			[
				{ method: "GET", path: `/v2/refunds/${own.id}`, body: unstated },
				{
					method: "GET",
					path: `/v2/charges/${charge.id}`,
					body: { ...charge, merchant: { id: "other-store" } },
				},
			],
			"review-store",
		);
		const error = await adapter.fetchRefund(charge.id, own.id, ctx).catch((e: unknown) => e);
		expect(isIdentityRefusal(error)).toBe(true);
	});

	it("reports an unstated refund unreadable when its charge cannot be read", async () => {
		const adapter = tapWith(
			[
				{ method: "GET", path: `/v2/refunds/${own.id}`, body: unstated },
				{ method: "GET", path: `/v2/charges/${charge.id}`, error: m.timeoutError() },
			],
			"review-store",
		);
		const error = await adapter.fetchRefund(charge.id, own.id, ctx).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Error);
		expect(isIdentityRefusal(error)).toBe(false);
	});

	it("refuses an order read of another merchant's charge", async () => {
		const adapter = tap();
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
			...charge,
			merchant: { id: "other-store" },
		});
		const error = await adapter.fetchOrder(charge.id, ctx).catch((e: unknown) => e);
		expect(isIdentityRefusal(error)).toBe(true);
	});

	it("ignores a listed row of this charge that reports another merchant, with a gap", async () => {
		const adapter = tap();
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge);
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
			refunds: [foreign],
			has_more: false,
		});
		vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue(foreign);
		const order = await adapter.fetchOrder(charge.id, ctx);
		expect(order.refundedAmountMinor).toBe(0);
		expect(order.operations?.some((op) => op.id === own.id)).toBe(false);
		expect(order.incompleteKind).toBe("gap");
	});

	it("keeps a recovery search inconclusive on a keyed row of another merchant", async () => {
		const adapter = tap();
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge);
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
			refunds: [foreign],
			has_more: false,
		});
		vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue(foreign);
		const lookup = await adapter.findRefund(
			charge.id,
			{
				idempotencyKey: String(own.reference?.idempotent),
				amountMinor: 100,
				currency: "SAR",
			},
			ctx,
		);
		expect(lookup.status).toBe("inconclusive");
	});

	it("routes a webhook refund of another merchant without booking its read", async () => {
		const adapter = tap();
		vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue(foreign);
		const target = await adapter.resolveWebhookTarget(
			{ id: own.id, object: "refund", status: "REFUNDED" },
			ctx,
		);
		expect(target).toEqual({ providerOrderId: charge.id });
	});

	it("skips another merchant's charge in a checkout search", async () => {
		const adapter = tap();
		const mine = { ...charge, reference: { order: "ord_r18", idempotent: "k" } };
		vi.spyOn(adapter.client, "listCharges").mockResolvedValue({
			charges: [{ ...mine, id: "chg_TS03A4120261937Bm420212699", merchant: { id: "other-store" } }],
			has_more: false,
		});
		const read = vi.spyOn(adapter.client, "retrieveCharge");
		expect(await adapter.findCheckoutsByReference("ord_r18", ctx)).toEqual([]);
		expect(read).not.toHaveBeenCalled();
	});
});

describe("Tap opposite finals (blocker 3)", () => {
	it("reserves the claim without keys when the copies disagree on them", async () => {
		const adapter = tap();
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue(charge);
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
			refunds: [
				{ ...own, status: "FAILED" },
				{ ...own, amount: 2, status: "REFUNDED", reference: { idempotent: "another-key" } },
			],
			has_more: false,
		});
		vi.spyOn(adapter.client, "retrieveRefund").mockRejectedValue(m.timeoutError());
		// Changed in round 20 (adapter blocker 1): the engine already books this ID, which identifies the
		// refund; without that (or an entry of the charge, or its own read) the contradictory rows name
		// nothing and the claim is held as unexplained money (adapters-r20).
		const knownRefunds = new Map([[own.id, { state: "pending" as const, amountMinor: 100 }]]);
		const order = await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds });
		const [booked] = order.operations?.filter((op) => op.id === own.id) ?? [];
		expect(booked).toMatchObject({ amountMinor: 200, state: "pending", disputed: true });
		expect(booked?.requestKey).toBeUndefined();
		expect(order.incompleteKind).toBe("gap");
	});
});

describe("diagnostic and projection privacy (importants 2 and 3)", () => {
	it("redacts IPv6 addresses and keeps times, versions and IDs", () => {
		const text = scrubDiagnosticText(
			"from 2001:db8::8a2e:370:7334 and ::1 at 10:00:00, v1.2.3.4, re_TS05A1620261941Fi990212576",
		);
		expect(text).not.toContain("2001:db8");
		expect(text).not.toContain("::1");
		expect(text).toContain("10:00:00");
		expect(text).toContain("v1.2.3.4");
		expect(text).toContain("re_TS05A1620261941Fi990212576");
	});

	it("redacts an IPv4 address in a transport error string", () => {
		expect(boundedError("connect ECONNREFUSED 10.0.0.7:443").message).not.toContain("10.0.0.7");
	});

	it("leaves out a Tap reference with nothing consumed in it", () => {
		const projected = tapWebhookProjection({ ...charge, reference: { note: "Sample Buyer" } });
		expect(projected.reference).toBeUndefined();
		expect(JSON.stringify(projected)).not.toContain("Sample Buyer");
	});

	it("drops a structured Tap response code and free-text statuses", () => {
		const projected = tapWebhookProjection({
			...charge,
			response: { code: { name: "Sample Buyer" } },
			status: "Sample Buyer",
		});
		expect(JSON.stringify(projected)).not.toContain("Sample Buyer");
	});
});

describe("Moyasar recovery controls (blocker 1)", () => {
	it("still certifies a paid purchase the invoice shows voided", async () => {
		const order = await recovery(purchase, { ...purchase, status: "voided" });
		expect(order).toMatchObject({ voidedAmountMinor: 1000 });
		expect((order as { incomplete?: string }).incomplete).toBeUndefined();
	});

	it("raises a typed discrepancy carrying both reads when the amounts differ", async () => {
		const before = {
			...paid,
			status: "initiated",
			payments: [{ ...purchase, status: "authorized" }],
		};
		const adapter = moyasar({
			secretKey: m.TEST_SECRET_KEY,
			webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
			fetch: m.fakeFetch([
				{ method: "GET", path: `/v1/invoices/${paid.id}`, body: before },
				{ method: "POST", path: `/v1/payments/${purchase.id}/void`, error: m.timeoutError() },
				{ method: "GET", path: `/v1/payments/${purchase.id}`, body: purchase },
				{
					method: "GET",
					path: `/v1/invoices/${paid.id}`,
					body: { ...paid, payments: [{ ...purchase, amount: 500 }] },
				},
			]).fetch,
		});
		if (!adapter.voidPayment) throw new Error("the Moyasar adapter voids payments");
		await expect(
			adapter.voidPayment(paid.id, { idempotencyKey: "r18" }, ctx),
		).rejects.toMatchObject({ discrepancy: true });
	});

	it("refuses a refund ID of no payment of the invoice as an identity refusal", async () => {
		const adapter = moyasar({
			secretKey: m.TEST_SECRET_KEY,
			webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
			fetch: m.fakeFetch([{ method: "GET", path: `/v1/invoices/${paid.id}`, body: paid }]).fetch,
		});
		const error = await adapter
			.fetchRefund?.(paid.id, "00000000-0000-4000-8000-000000000000:refund", ctx)
			.catch((e: unknown) => e);
		expect(isIdentityRefusal(error)).toBe(true);
	});
});
