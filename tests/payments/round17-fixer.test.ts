/**
 * Fixer additions for round 17: the edges of the round-17 changes that the reviewers' ported tests
 * (`round17-engine.test.ts`, `adapters-r17.test.ts`) do not reach.
 */
import { describe, expect, it, vi } from "vitest";
import { observedOrderOf } from "../../src/payments/core/errors";
import type { PaymentCurrency } from "../../src/payments/core/money";
import type { PaymentOrderState } from "../../src/payments/core/types";
import { readLedger, writeLedger } from "../../src/payments/plugins/ledger";
import type { OrderRecord } from "../../src/payments/plugins/order";
import { judgePassReads, reconcileOrder } from "../../src/payments/plugins/reconcile";
import { moyasar } from "../../src/payments/providers/moyasar";
import { moyasarWebhookProjection } from "../../src/payments/providers/moyasar/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { tapWebhookProjection } from "../../src/payments/providers/tap/webhook";
import { type Instance, makeInstance, paidCheckout, settledCheckout } from "./_harness";
import * as m from "./providers/moyasar/helpers";
import * as tp from "./providers/tap/helpers";

/** The value, or a thrown error naming what was missing from a fixture. */
function must<T>(value: T | null | undefined, what: string): T {
	if (value === null || value === undefined) throw new Error(`missing ${what}`);
	return value;
}
const orderRow = (t: Instance) => t.orderRow() as unknown as OrderRecord;
const post = (t: Instance, id: string, route: string, body: unknown = {}, admin = true) =>
	t.http("POST", `/gcc-payments/admin/orders/${id}/${route}`, {
		headers: admin ? t.adminHeaders : t.user,
		body,
	});
const ctx = tp.logs().ctx;

/** Puts a block on the stored row (generation `review`) requiring `refundIds`. */
function block(t: Instance, refundIds: string[], extra: Record<string, unknown> = {}) {
	const row = orderRow(t);
	const ledger = readLedger(row.appliedOperations);
	ledger.discrepancy = {
		generation: "review",
		observedAt: new Date().toISOString(),
		reason: "missing document",
		refundIds,
		...extra,
	};
	row.appliedOperations = writeLedger(ledger);
	return row;
}

// ---------------------------------------------------------------------------------------------
// Engine blocker 1: every read of a pass decides proof, the lift, the audit and the re-send
// ---------------------------------------------------------------------------------------------

describe("every read of a pass decides together", () => {
	async function heldWithDetail(kind: "limit" | "gap", firstOnly = false) {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		const provider = must(t.providers.fake, "fake provider");
		let calls = 0;
		vi.spyOn(provider, "fetchRefund").mockImplementation(async (_order, id) => {
			calls += 1;
			const bounded = !firstOnly || calls === 1;
			return {
				kind: "refunded",
				id,
				state: "failed",
				amountMinor: 0,
				currency: "SAR",
				order: {
					...t.gateway.snapshot(providerOrderId),
					...(bounded ? { incomplete: "detail coverage", incompleteKind: kind } : {}),
				},
			};
		});
		return { t, providerOrderId, provider };
	}

	it("lifts on a bounded refund read and audits that read's bound as partialRead", async () => {
		const { t, providerOrderId, provider } = await heldWithDetail("limit");
		const row = block(t, ["sample-detail"]);
		const pass = await reconcileOrder(
			await t.context(),
			{ callbacks: undefined },
			provider,
			row,
			providerOrderId,
			{ resolveDiscrepancy: { generation: "review", reason: "checked", actor: "op", id: "lift" } },
		);
		const ledger = readLedger(pass.order.appliedOperations);
		expect(ledger.discrepancy).toBeUndefined();
		expect(ledger.discrepancyResolutions?.at(-1)).toMatchObject({
			id: "lift",
			partialRead: "detail coverage",
		});
		expect(pass.limit).toBe("detail coverage");
	});

	it("refuses the lift when a refund read reports a gap", async () => {
		const { t, providerOrderId, provider } = await heldWithDetail("gap");
		const row = block(t, ["sample-detail"]);
		const pass = await reconcileOrder(
			await t.context(),
			{ callbacks: undefined },
			provider,
			row,
			providerOrderId,
			{ resolveDiscrepancy: { generation: "review", reason: "checked", actor: "op", id: "lift" } },
		);
		expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("review");
		expect(pass.gap).toBe("detail coverage");
	});

	it("keeps a bounded read of the planned pass when the block changed under it", async () => {
		const { t, providerOrderId, provider } = await heldWithDetail("limit", true);
		// The stored block is newer than the one the caller's copy of the row planned against.
		const stored = block(t, ["sample-detail"]);
		const ledger = readLedger(stored.appliedOperations);
		ledger.discrepancy = { ...must(ledger.discrepancy, "block"), generation: "newer" };
		stored.appliedOperations = writeLedger(ledger);
		const planned = { ...stored };
		const plannedLedger = readLedger(stored.appliedOperations);
		plannedLedger.discrepancy = {
			...must(plannedLedger.discrepancy, "block"),
			generation: "older",
		};
		planned.appliedOperations = writeLedger(plannedLedger);
		const pass = await reconcileOrder(
			await t.context(),
			{ callbacks: undefined },
			provider,
			planned,
			providerOrderId,
		);
		expect(pass.limit).toBe("detail coverage");
		expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("newer");
	});

	it("judges a replanned pass with the first pass's reads", () => {
		const remote: PaymentOrderState = {
			providerOrderId: "sample",
			raw: {},
			status: "fully_captured",
			totalAmount: { currency: "SAR", amount: "1.00" },
			capturedAmountMinor: 100,
			refundedAmountMinor: 0,
		};
		expect(judgePassReads(remote, [])).toMatchObject({ complete: true, bounded: false });
		expect(judgePassReads(remote, [], { limit: "first pass bound" })).toMatchObject({
			complete: false,
			bounded: true,
			limit: "first pass bound",
		});
		expect(judgePassReads(remote, [], { gap: "first pass gap" })).toMatchObject({
			complete: false,
			bounded: false,
		});
		// A secondary read's routine scope counts for nothing beside a complete primary read.
		const scoped = { ...remote, incomplete: "search scope", incompleteKind: "scope" as const };
		expect(judgePassReads(remote, [scoped])).toMatchObject({ complete: true });
		// A primary read's scope is never liftable, even beside a secondary bound.
		const bounded = { ...remote, incomplete: "bound", incompleteKind: "limit" as const };
		expect(judgePassReads(scoped, [bounded])).toMatchObject({ complete: false, bounded: false });
	});
});

// ---------------------------------------------------------------------------------------------
// Engine blocker 2: the capacity cap uses the money the write commits
// ---------------------------------------------------------------------------------------------

it("does not clear a block by proof against a capture the write raises", async () => {
	const t = await makeInstance();
	const checkout = await t.startCheckout();
	const id = String(checkout.body.providerOrderId);
	const before = t.gateway.snapshot(id);
	t.gateway.pay(id);
	const detail = {
		kind: "refunded",
		id: "sample",
		state: "succeeded",
		amountMinor: 200,
		currency: "SAR",
	} as const;
	const after = t.gateway.snapshot(id);
	after.operations = [...(after.operations ?? []), detail];
	after.refundedAmountMinor = detail.amountMinor;
	const provider = must(t.providers.fake, "fake provider");
	vi.spyOn(provider, "fetchOrder").mockResolvedValue(before);
	vi.spyOn(provider, "fetchRefund").mockResolvedValue({ ...detail, order: after });
	// No independently unreadable ID this time: the read itself must not cover the retained 500.
	const row = block(t, ["sample"], {
		refundEvidence: { sample: { detail: { state: "succeeded", amountMinor: 500 } } },
	});
	const pass = await reconcileOrder(await t.context(), { callbacks: undefined }, provider, row, id);
	expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("review");
	expect(pass.verdict?.refunds.map((item) => item.id)).toEqual(["sample"]);
	expect(pass.order.capturedAmountMinor).toBe(after.capturedAmountMinor);
});

// ---------------------------------------------------------------------------------------------
// Engine important 2: a worker that lost its claim never enters merchant code
// ---------------------------------------------------------------------------------------------

it("skips onPayload when another worker took the delivery over during reconciliation", async () => {
	let payloads = 0;
	const t = await makeInstance({ webhooks: { onPayload: () => void payloads++ } });
	const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "lease" });
	const provider = must(t.providers.fake, "fake provider");
	const read = provider.fetchOrder.bind(provider);
	vi.spyOn(provider, "fetchOrder").mockImplementation(async (...args) => {
		// The lease lapsed while the provider was slow, and a healthy worker took it over.
		const inbox = must(t.rows("gccPaymentWebhookEvent")[0], "inbox row");
		inbox.processingToken = "taken-over";
		return read(...args);
	});
	const res = await t.webhook({ type: "paid", orderId: providerOrderId });
	expect(res.status).toBe(503);
	expect(res.body.code).toBe("WEBHOOK_PROCESSING");
	expect(payloads).toBe(0);
	// The money was still written, and the other worker's claim was left alone.
	expect(t.orderRow("lease").status).toBe("fully_captured");
	expect(t.rows("gccPaymentWebhookEvent")[0]).toMatchObject({
		status: "processing",
		processingToken: "taken-over",
	});
});

// ---------------------------------------------------------------------------------------------
// Engine important 3 and adapter important 4: one idempotent projection, no free text
// ---------------------------------------------------------------------------------------------

describe("webhook projections", () => {
	it("are idempotent, so a stored projection reads back unchanged", () => {
		for (const name of ["charge-captured-sar", "refund-sar", "charge-failed"]) {
			const once = tapWebhookProjection(tp.webhookPayload(name));
			expect(tapWebhookProjection(once)).toEqual(once);
		}
		for (const name of ["payment-paid", "payment-refunded", "payment-failed"]) {
			const once = moyasarWebhookProjection(m.webhookPayload(name));
			expect(moyasarWebhookProjection(once)).toEqual(once);
		}
	});

	it("keep only the consumed Tap metadata key and a response with a code", () => {
		const charge = tp.chargeFixture("charge-captured-sar");
		const projected = tapWebhookProjection({
			...charge,
			metadata: { gcc_expiry_minutes: "30", gcc_other: "Sample Buyer", note: "Sample" },
			response: { message: "Account holder Sample Buyer" },
		});
		expect(projected.metadata).toEqual({ gcc_expiry_minutes: "30" });
		expect(projected).not.toHaveProperty("response");
	});
});

// ---------------------------------------------------------------------------------------------
// Tap: opposite finals with an embedded entry, the read budget, a shorter head, the lost POST
// ---------------------------------------------------------------------------------------------

describe("Tap discovery", () => {
	const charge = tp.chargeFixture("charge-captured-sar");
	function tap() {
		return createTapProvider({
			secretKey: tp.TAP_FIXTURE_SECRET_KEY,
			fetch: tp.fakeFetch([]).fetch,
		});
	}
	function row(i: number, status = "REFUNDED") {
		return {
			id: `re_fixer_${i}`,
			object: "refund",
			status,
			amount: 1,
			currency: "SAR",
			charge_id: charge.id,
		};
	}

	it("reserves an embedded refund whose listed copies show opposite final states", async () => {
		const adapter = tap();
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [{ ...row(1), status: "PENDING" }] },
		});
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
			refunds: [row(1, "REFUNDED"), row(1, "FAILED")],
			has_more: false,
		});
		vi.spyOn(adapter.client, "retrieveRefund").mockRejectedValue(m.timeoutError());
		const order = await adapter.fetchOrder(charge.id, ctx);
		expect(order.operations).toContainEqual(
			expect.objectContaining({ id: row(1).id, state: "pending", amountMinor: 100 }),
		);
		expect(order.refundedAmountMinor).toBe(0);
		expect(order.incompleteKind).toBe("gap");
	});

	// Round 18 (engine important 2, DECISION): a known refund left unread only because the read budget
	// ran out is a documented work bound, "limit" (the audited lift and `verifyRefunds` can then take
	// it); a known refund whose read FAILED stays a gap (next test). Was: "gap" / "read cap reached".
	it("reports known refunds the read cap leaves unread as a limit", async () => {
		const adapter = tap();
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [] },
		});
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
		vi.spyOn(adapter.client, "retrieveRefund").mockImplementation(async (id) => ({
			...row(0),
			id,
			amount: 0.01,
		}));
		const knownRefunds = new Map(
			Array.from({ length: 26 }, (_, i) => [
				row(i).id,
				{ state: "succeeded" as const, amountMinor: 1 },
			]),
		);
		const order = await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(order.refundedAmountMinor).toBe(25);
		expect(order.incompleteKind).toBe("limit");
		expect(order.incomplete).toContain("read budget");
	});

	it("keeps a known refund whose own read failed a gap beside the budget limit", async () => {
		const adapter = tap();
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [] },
		});
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
		vi.spyOn(adapter.client, "retrieveRefund").mockRejectedValue(m.timeoutError());
		const knownRefunds = new Map([[row(0).id, { state: "succeeded" as const, amountMinor: 1 }]]);
		const order = await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(order.incompleteKind).toBe("gap");
		expect(order.incomplete).toContain("could not be read");
	});

	it("marks a multi-page list whose head comes back shorter as a gap", async () => {
		const adapter = tap();
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [] },
		});
		const rows = Array.from({ length: 51 }, (_, i) => row(i, "FAILED"));
		vi.spyOn(adapter.client, "listRefunds")
			.mockResolvedValueOnce({ refunds: rows.slice(0, 50), has_more: true })
			.mockResolvedValueOnce({ refunds: rows.slice(50), has_more: false })
			.mockResolvedValueOnce({ refunds: rows.slice(0, 49), has_more: true });
		// Round 19 (adapter important 3, residual r3): a list-only failure is booked without its own
		// read only when the engine already books it so; the engine knows these failures.
		const knownRefunds = new Map(
			rows.map((r) => [r.id, { state: "failed" as const, amountMinor: 100 }]),
		);
		const order = await adapter.fetchOrder(charge.id, { ...ctx, knownRefunds });
		expect(order.incompleteKind).toBe("gap");
		expect(order.incomplete).toContain("fewer rows");
	});

	it("answers a lost refund POST with the state its order selected", async () => {
		const adapter = tap();
		const keyed = { ...row(1), reference: { idempotent: "fixer-key" } };
		vi.spyOn(adapter.client, "createRefund").mockRejectedValue(m.timeoutError());
		vi.spyOn(adapter.client, "retrieveCharge").mockResolvedValue({
			...charge,
			refunds: { refund: [] },
		});
		vi.spyOn(adapter.client, "listRefunds").mockResolvedValue({
			refunds: [keyed],
			has_more: false,
		});
		vi.spyOn(adapter.client, "retrieveRefund").mockResolvedValue({ ...keyed, status: "PENDING" });
		const result = await adapter.refund(
			charge.id,
			{ idempotencyKey: "fixer-key", totalAmount: { amount: "1.00", currency: "SAR" } },
			ctx,
		);
		expect(result.state).toBe("succeeded");
		expect(result.operations?.[0]).toMatchObject({ id: keyed.id, state: "succeeded" });
		expect(result.order?.refundedAmountMinor).toBe(100);
	});
});

// ---------------------------------------------------------------------------------------------
// Moyasar: a further refund at the same stage, and a void response that shows a refund
// ---------------------------------------------------------------------------------------------

describe("Moyasar recovery", () => {
	const paid = m.invoiceFixture("invoice-paid");
	const refunded = m.invoiceFixture("invoice-refunded-partial");
	const payment = must(refunded.payments?.[0], "recorded payment");

	it("accepts an invoice that shows a further refund of the same capture as complete", async () => {
		const more = { ...payment, refunded: 500 };
		const provider = moyasar({
			secretKey: m.TEST_SECRET_KEY,
			webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
			fetch: m.fakeFetch([
				{ method: "GET", path: `/v1/invoices/${paid.id}`, body: paid },
				{ method: "POST", path: `/v1/payments/${payment.id}/void`, error: m.timeoutError() },
				{ method: "GET", path: `/v1/payments/${payment.id}`, body: payment },
				{
					method: "GET",
					path: `/v1/invoices/${paid.id}`,
					body: { ...refunded, payments: [more] },
				},
			]).fetch,
		});
		const error = await must(provider.voidPayment, "void")(
			paid.id,
			{ idempotencyKey: "v" },
			ctx,
		).catch((e: unknown) => e);
		const order = observedOrderOf(error);
		expect(order?.refundedAmountMinor).toBe(500);
		expect(order?.incompleteKind).toBeUndefined();
	});

	it("carries a refund the void response shows instead of the void", async () => {
		const provider = moyasar({
			secretKey: m.TEST_SECRET_KEY,
			webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
			fetch: m.fakeFetch([
				{ method: "GET", path: `/v1/invoices/${paid.id}`, body: paid },
				{ method: "POST", path: `/v1/payments/${payment.id}/void`, body: payment },
				{ method: "GET", path: `/v1/invoices/${paid.id}`, body: refunded },
			]).fetch,
		});
		const error = await must(provider.voidPayment, "void")(
			paid.id,
			{ idempotencyKey: "v" },
			ctx,
		).catch((e: unknown) => e);
		expect(observedOrderOf(error)?.operations).toContainEqual(
			expect.objectContaining({ id: `${payment.id}:refund`, amountMinor: 300 }),
		);
	});
});

// ---------------------------------------------------------------------------------------------
// Engine important 4: the operator books named refunds the list cannot reach
// ---------------------------------------------------------------------------------------------

describe("admin verify-refunds", () => {
	async function setup() {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		const order = t.gateway.order(providerOrderId);
		return { t, providerOrderId, order };
	}
	const tail = (id: string, amountMinor = 100, currency: PaymentCurrency = "SAR") => ({
		kind: "refunded" as const,
		id,
		amountMinor,
		currency,
		state: "succeeded" as const,
	});

	it("books each verified refund once, audits every call, and owes its callbacks", async () => {
		const { t, providerOrderId, order } = await setup();
		order.operations.push(tail("re_tail"));
		const first = await post(t, providerOrderId, "verify-refunds", {
			refundIds: ["re_tail", "re_tail"],
			reason: "support ticket 42",
		});
		expect(first.status).toBe(200);
		// Round 18 (Neon important 1): the public answer names each refund `refundId`, like every other
		// admin refund entry (was `id`). The stored audit below keeps its private `id` key.
		expect(first.body.refunds).toEqual([
			{ refundId: "re_tail", outcome: "booked", state: "succeeded", amountMinor: 100 },
		]);
		expect(orderRow(t).refundedAmountMinor).toBe(100);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		const again = await post(t, providerOrderId, "verify-refunds", { refundIds: ["re_tail"] });
		expect(again.status).toBe(200);
		expect(orderRow(t).refundedAmountMinor).toBe(100);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		const audits = readLedger(orderRow(t).appliedOperations).refundVerifications ?? [];
		expect(audits).toHaveLength(2);
		expect(audits[0]).toMatchObject({
			reason: "support ticket 42",
			refunds: [{ id: "re_tail", outcome: "booked" }],
		});
		expect(
			(again.body.order as { refundVerifications: unknown[] }).refundVerifications,
		).toHaveLength(2);
		// No money was sent.
		expect(t.gateway.callsOf("refund")).toHaveLength(0);
	});

	it("reports unreadable and foreign IDs without booking them", async () => {
		const { t, providerOrderId, order } = await setup();
		order.operations.push(tail("re_usd", 100, "USD"), tail("re_ok"));
		const res = await post(t, providerOrderId, "verify-refunds", {
			refundIds: ["re_missing", "re_usd", "re_ok"],
		});
		expect(res.status).toBe(200);
		// Round 18 (Neon important 1): `refundId`, was `id`.
		expect(res.body.refunds).toEqual([
			expect.objectContaining({ refundId: "re_missing", outcome: "unreadable" }),
			expect.objectContaining({ refundId: "re_usd", outcome: "foreign" }),
			{ refundId: "re_ok", outcome: "booked", state: "succeeded", amountMinor: 100 },
		]);
		const ledger = readLedger(orderRow(t).appliedOperations);
		expect(Object.values(ledger.entries).map((entry) => entry.id)).not.toContain("re_usd");
		expect(orderRow(t).refundedAmountMinor).toBe(100);
	});

	it("blocks instead of booking refunds that exceed the capture", async () => {
		const { t, providerOrderId, order } = await setup();
		order.operations.push(tail("re_huge", order.amountMinor + 1));
		const res = await post(t, providerOrderId, "verify-refunds", { refundIds: ["re_huge"] });
		expect(res.status).toBe(409);
		expect(res.body.code).toBe("PROVIDER_DISCREPANCY");
		const ledger = readLedger(orderRow(t).appliedOperations);
		expect(ledger.discrepancy?.refundIds).toContain("re_huge");
		expect(orderRow(t).refundedAmountMinor).toBe(0);
	});

	it("needs an admin, a provider that reads refunds, and at most 50 IDs", async () => {
		const { t, providerOrderId } = await setup();
		const buyer = await post(t, providerOrderId, "verify-refunds", { refundIds: ["re_x"] }, false);
		expect(buyer.status).toBe(403);
		const many = Array.from({ length: 51 }, (_, i) => `re_${i}`);
		expect((await post(t, providerOrderId, "verify-refunds", { refundIds: many })).status).toBe(
			400,
		);
		Object.assign(must(t.providers.fake, "fake provider"), { fetchRefund: undefined });
		const unsupported = await post(t, providerOrderId, "verify-refunds", { refundIds: ["re_x"] });
		expect(unsupported.status).toBe(400);
		expect(unsupported.body.code).toBe("OPERATION_NOT_SUPPORTED");
	});
});
