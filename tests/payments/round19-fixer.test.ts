/**
 * Round 19 fixes beyond the reviewers' repros (fixer's regressions): the audited operator paths for
 * a disputed refund and for a pending reservation a complete read no longer shows, the plan identity
 * of unshown holds, the decision scope of a partial settlement, the scope of a typed discrepancy,
 * Moyasar's void recovery, the webhook projections' identifier rules, and the diagnostic scrubber.
 */
import { expect, it, vi } from "vitest";
import {
	discrepancyAbout,
	observedOrderOf,
	orderWideDiscrepancy,
	PaymentProviderError,
} from "../../src/payments/core/errors";
import type {
	PaymentMoneyOperation,
	PaymentOrderOpenRefund,
	PaymentOrderState,
} from "../../src/payments/core/types";
import { type RefundEntry, readLedger, refundView } from "../../src/payments/plugins/ledger";
import type { OrderRecord } from "../../src/payments/plugins/order";
import { reconcileOrder } from "../../src/payments/plugins/reconcile";
import { scrubDiagnosticText } from "../../src/payments/providers/http";
import { moyasar } from "../../src/payments/providers/moyasar";
import { moyasarWebhookProjection } from "../../src/payments/providers/moyasar/adapter";
import { INVALID_ID_MARKER } from "../../src/payments/providers/projection";
import { tapWebhookProjection } from "../../src/payments/providers/tap/webhook";
import { makeInstance, settledCheckout } from "./_harness";
import * as m from "./providers/moyasar/helpers";
import * as tp from "./providers/tap/helpers";

const refund = (
	amountMinor: number,
	state: NonNullable<PaymentMoneyOperation["state"]> = "succeeded",
): PaymentMoneyOperation => ({
	kind: "refunded",
	id: "receipt",
	currency: "SAR",
	amountMinor,
	state,
});

async function setup() {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t);
	const provider = t.providers.fake;
	if (!provider?.fetchRefund) throw new Error("fixture requires refund detail");
	const ctx = await t.context();
	const row = () => structuredClone(t.orderRow()) as unknown as OrderRecord;
	const ledger = () => readLedger(row().appliedOperations);
	const base = t.gateway.snapshot(providerOrderId);
	const statement = (...operations: PaymentMoneyOperation[]): PaymentOrderState => ({
		...base,
		operations: [...(base.operations ?? []), ...operations],
		refundedAmountMinor: operations
			.filter((operation) => operation.state === "succeeded")
			.reduce((sum, operation) => sum + operation.amountMinor, 0),
		...(operations.some((operation) => operation.disputed)
			? { incomplete: "opposite finals", incompleteKind: "gap" as const }
			: {}),
	});
	const fetch = vi.spyOn(provider, "fetchOrder");
	const detail = vi.spyOn(provider, "fetchRefund");
	const pass = () =>
		reconcileOrder(ctx, { callbacks: undefined }, provider, row(), providerOrderId);
	const post = (action: string, body: Record<string, unknown>) =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/${action}`, {
			headers: t.adminHeaders,
			body,
		});
	const open = async (id = "receipt"): Promise<PaymentOrderOpenRefund | undefined> => {
		const read = await t.http("GET", `/gcc-payments/admin/orders/${providerOrderId}`, {
			headers: t.adminHeaders,
		});
		const refunds = (read.body as { openRefunds?: PaymentOrderOpenRefund[] }).openRefunds ?? [];
		return refunds.find((candidate) => candidate.refundId === id);
	};
	return { t, row, ledger, statement, fetch, detail, pass, post, open };
}

const sar = (amount: string) => ({ amount, currency: "SAR" });

// ---------------------------------------------------------------------------------------------
// The audited operator path for a disputed refund (round 19, residual r5).

it("settles a disputed refund at the amount an operator states for its dispute generation", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement({ ...refund(125, "pending"), disputed: true }));
	await x.pass();
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	const disputed = (await x.open())?.disputed;
	expect(disputed).toMatchObject({ claimedMinor: 125, settledBeforeMinor: 0 });
	const generation = disputed?.generation;
	// Without the generation, or with another one, the decision is refused.
	expect(
		(await x.post("resolve-refund", { refundId: "receipt", settledAmount: sar("1.00") })).status,
	).toBe(409);
	expect(
		(
			await x.post("resolve-refund", {
				refundId: "receipt",
				settledAmount: sar("1.00"),
				disputeGeneration: "another",
			})
		).status,
	).toBe(409);
	// More than the claim is refused.
	expect(
		(
			await x.post("resolve-refund", {
				refundId: "receipt",
				settledAmount: sar("1.50"),
				disputeGeneration: generation,
			})
		).status,
	).toBe(400);
	const decided = await x.post("resolve-refund", {
		refundId: "receipt",
		settledAmount: sar("1.00"),
		disputeGeneration: generation,
	});
	expect(decided.status).toBe(200);
	expect(decided.body).toMatchObject({ basis: "dispute" });
	expect([x.row().refundedAmountMinor, x.row().pendingRefundAmountMinor ?? 0]).toEqual([100, 0]);
	expect(x.ledger().refundDecisions).toEqual([
		expect.objectContaining({
			refundId: "receipt",
			settledMinor: 100,
			requestedMinor: 125,
			basis: "dispute",
			dispute: generation,
		}),
	]);
	// The decision settles this generation only: the same disputed reads change nothing.
	await x.pass();
	expect([x.row().refundedAmountMinor, x.row().pendingRefundAmountMinor ?? 0]).toEqual([100, 0]);
});

it("never settles a disputed refund below the success booked before the dispute", async () => {
	const x = await setup();
	x.fetch.mockResolvedValueOnce(x.statement(refund(50)));
	await x.pass();
	x.fetch.mockResolvedValue(x.statement({ ...refund(125, "pending"), disputed: true }));
	await x.pass();
	const disputed = (await x.open())?.disputed;
	expect(disputed).toMatchObject({ claimedMinor: 125, settledBeforeMinor: 50 });
	const below = await x.post("resolve-refund", {
		refundId: "receipt",
		settledAmount: sar("0.25"),
		disputeGeneration: disputed?.generation,
	});
	expect(below.status).toBe(409);
	expect(x.row().refundedAmountMinor).toBe(50);
	const kept = await x.post("resolve-refund", {
		refundId: "receipt",
		settledAmount: sar("0.50"),
		disputeGeneration: disputed?.generation,
	});
	expect(kept.status).toBe(200);
	expect([x.row().refundedAmountMinor, x.row().pendingRefundAmountMinor ?? 0]).toEqual([50, 0]);
});

it("refuses a dispute generation for a refund that is not disputed", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement(refund(125, "pending")));
	await x.pass();
	const decision = await x.post("resolve-refund", {
		refundId: "receipt",
		settledAmount: sar("1.00"),
		disputeGeneration: "stale",
	});
	expect(decision.status).toBe(409);
});

it("an order attached to a named refund's read cannot clear a dispute", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement({ ...refund(125, "pending"), disputed: true }));
	await x.pass();
	const failed = refund(125, "failed");
	x.detail.mockResolvedValue({ ...failed, order: x.statement(failed) });
	expect((await x.post("verify-refunds", { refundIds: ["receipt"] })).status).toBe(200);
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	expect((await x.open())?.disputed).toBeDefined();
});

it("reconciliation books nothing from a refund read whose attached order is another checkout's", async () => {
	const x = await setup();
	x.fetch.mockResolvedValueOnce(x.statement(refund(125, "pending")));
	await x.pass();
	const paid = refund(125);
	x.detail.mockResolvedValue({
		...paid,
		order: { ...x.statement(paid), requestKey: "unrelated-checkout" },
	});
	x.fetch.mockResolvedValue(x.statement());
	await x.pass();
	expect(x.detail).toHaveBeenCalled();
	expect(x.row().refundedAmountMinor).toBe(0);
	expect(x.row().pendingRefundAmountMinor).toBe(125);
});

// ---------------------------------------------------------------------------------------------
// The 0-settlement exit for a pending reservation complete reads no longer show (round 19, engine
// important 2).

it("records 0 settled for a pending reservation the latest complete read omits, with its audit", async () => {
	const x = await setup();
	x.fetch.mockResolvedValueOnce(x.statement(refund(125, "pending")));
	await x.pass();
	x.fetch.mockResolvedValue(x.statement());
	await x.pass();
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	const open = await x.open();
	expect(open?.omittedAt).toBeDefined();
	// Round 21 (Neon blocker 1): an omitted-zero decision names the omission's generation, so a
	// decision on an older review never settles a newer omission. Without it the call is stale.
	const stale = await x.post("resolve-refund", {
		refundId: "receipt",
		settledAmount: sar("0.00"),
	});
	expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
	const decision = await x.post("resolve-refund", {
		refundId: "receipt",
		settledAmount: sar("0.00"),
		generation: open?.generation,
	});
	expect(decision.status).toBe(200);
	expect(decision.body).toMatchObject({ basis: "omitted" });
	expect(x.row().pendingRefundAmountMinor ?? 0).toBe(0);
	expect(x.ledger().refundDecisions).toEqual([
		expect.objectContaining({ refundId: "receipt", settledMinor: 0, basis: "omitted" }),
	]);
});

it("refuses 0 settled for a pending reservation the provider still shows", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement(refund(125, "pending")));
	await x.pass();
	await x.pass();
	expect((await x.open())?.omittedAt).toBeUndefined();
	const decision = await x.post("resolve-refund", {
		refundId: "receipt",
		settledAmount: sar("0.00"),
	});
	expect(decision.status).toBe(400);
	expect(x.row().pendingRefundAmountMinor).toBe(125);
});

it("a refund a later read reports again is no longer omitted", async () => {
	const x = await setup();
	x.fetch.mockResolvedValueOnce(x.statement(refund(125, "pending")));
	await x.pass();
	x.fetch.mockResolvedValueOnce(x.statement());
	await x.pass();
	expect((await x.open())?.omittedAt).toBeDefined();
	x.fetch.mockResolvedValue(x.statement(refund(125, "pending")));
	await x.pass();
	expect((await x.open())?.omittedAt).toBeUndefined();
});

// ---------------------------------------------------------------------------------------------
// Unshown holds and the plan they are judged against (round 19, engine blocker 6, important 3 and 4; Neon N2).

it("raising an unshown hold does not replan the pass that raised it", async () => {
	const x = await setup();
	x.fetch.mockResolvedValueOnce(x.statement(refund(125)));
	await x.pass();
	const before = x.fetch.mock.calls.length;
	x.fetch.mockResolvedValue(x.statement());
	await x.pass();
	expect(x.ledger().discrepancy?.unshown?.refundIds).toEqual(["receipt"]);
	expect(x.fetch.mock.calls.length - before).toBe(1);
});

it("hints a grown acknowledged refund to the adapter as booked", async () => {
	const x = await setup();
	x.fetch.mockResolvedValueOnce(x.statement(refund(125))).mockResolvedValueOnce(x.statement());
	await x.pass();
	await x.pass();
	const generation = x.ledger().discrepancy?.generation;
	expect((await x.post("resolve-discrepancy", { generation, reason: "verified 125" })).status).toBe(
		200,
	);
	x.fetch.mockResolvedValueOnce(x.statement(refund(250)));
	await x.pass();
	x.fetch.mockResolvedValue(x.statement(refund(250)));
	await x.pass();
	const hint = x.fetch.mock.calls.at(-1)?.[1]?.knownRefunds;
	expect(hint?.get("receipt")).toEqual({ state: "succeeded", amountMinor: 250 });
});

// ---------------------------------------------------------------------------------------------
// A partial settlement decision covers the request it was made for (round 19, engine blocker 3).

it("keeps the part of a later, larger request that a partial decision did not cover reserved", () => {
	// Round 20: the decision lives on the refund's one money state (`money.decision`); the
	// expectations are unchanged.
	const decided = (coveredMinor: number): NonNullable<RefundEntry["money"]> => ({
		floorMinor: 50,
		claimMinor: 200,
		generation: "g1",
		decision: { settledMinor: 50, coveredMinor, basis: "partial", generation: "g1" },
	});
	const entry: RefundEntry = {
		kind: "refunded",
		id: "receipt",
		open: { amountMinor: 200, state: "pending" },
		succeeded: { amountMinor: 50 },
		money: decided(125),
	};
	const view = refundView(entry);
	expect(view.amountMinor).toBe(50);
	// The decision released 125 - 50 = 75 of the request it covered; the 75 above that request stays
	// reserved.
	expect(view.releasedMinor).toBe(75);
	expect(view.remainderMinor).toBe(75);
	// Covering the whole request releases the whole unsettled rest.
	const covered = refundView({ ...entry, money: decided(200) });
	expect([covered.releasedMinor, covered.remainderMinor]).toEqual([150, 0]);
});

// ---------------------------------------------------------------------------------------------
// The scope of a typed discrepancy (round 19, engine blocker 4).

it("reads a typed discrepancy's scope before the IDs it names", () => {
	const named = (scope?: "order" | "refund", refundIds: string[] = ["receipt"]) =>
		new PaymentProviderError("custom", "money does not add up", {
			discrepancy: true,
			refundIds,
			...(scope ? { scope } : {}),
		});
	// Unscoped: about the refund when it names nothing or names this refund.
	expect(discrepancyAbout(named(), "receipt")).toBe(true);
	expect(discrepancyAbout(named(undefined, []), "receipt")).toBe(true);
	expect(discrepancyAbout(named(undefined, ["other"]), "receipt")).toBe(false);
	// A custom adapter's scope decides, whatever IDs it names.
	expect(discrepancyAbout(named("order"), "receipt")).toBe(false);
	expect(discrepancyAbout(named("refund", ["other"]), "receipt")).toBe(true);
	// `orderWideDiscrepancy` scopes an unscoped discrepancy to the order and keeps an explicit scope.
	const wide = orderWideDiscrepancy(named(undefined, []));
	expect(wide).toMatchObject({ discrepancy: true, scope: "order" });
	expect(discrepancyAbout(wide, "receipt")).toBe(false);
	expect(orderWideDiscrepancy(named("refund"))).toMatchObject({ scope: "refund" });
	const plain = new Error("transport");
	expect(orderWideDiscrepancy(plain)).toBe(plain);
});

// ---------------------------------------------------------------------------------------------
// Moyasar void recovery (round 19, adapter blocker 3): an authorization establishes no capture.

it("keeps an authorized payment's void free of any capture through recovery", async () => {
	const paid = m.invoiceFixture("invoice-paid");
	const p = paid.payments?.[0];
	if (!p) throw new Error("fixture needs a purchase");
	const authorized = { ...p, status: "authorized", captured: 0 };
	const lagging = { ...paid, status: "initiated", payments: [authorized] };
	// The payment's own read shows the void; the invoice read after it still lists the authorization.
	// The reads are joined, and the void carries no capture: an authorization establishes none.
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: m.fakeFetch([
			{ method: "GET", path: `/v1/invoices/${paid.id}`, body: lagging },
			{ method: "POST", path: `/v1/payments/${p.id}/void`, error: m.timeoutError() },
			{
				method: "GET",
				path: `/v1/payments/${p.id}`,
				body: { ...p, status: "voided", captured: 0 },
			},
			{ method: "GET", path: `/v1/invoices/${paid.id}`, body: lagging },
		]).fetch,
	});
	if (!provider.voidPayment) throw new Error("fixture needs void support");
	const order = await provider
		.voidPayment(paid.id, { idempotencyKey: "r19-fixer" }, tp.logs().ctx)
		.then((result) => result.order, observedOrderOf);
	expect(order).toMatchObject({ capturedAmountMinor: 0, voidedAmountMinor: 1000 });
});

// ---------------------------------------------------------------------------------------------
// Webhook projections (round 19, adapter important 6).

const tapCharge = { ...tp.chargeFixture("charge-captured-sar") } as unknown as Record<
	string,
	unknown
>;

it("keeps Tap's minute and hour expiry units and marks any other unit unreadable", () => {
	const expiry = (type: unknown) =>
		(
			tapWebhookProjection({
				...tapCharge,
				transaction: { created: "1", expiry: { period: 5, type } },
			}).transaction as { expiry?: { type?: unknown } }
		).expiry?.type;
	expect(expiry("MINUTE")).toBe("MINUTE");
	expect(expiry("hour")).toBe("hour");
	expect(expiry("Amelia")).toBe("unrecognized");
	expect(expiry({ name: "Amelia" })).toBe("unrecognized");
});

it("stores a malformed Tap ID as the marker behind the object prefix it started with", () => {
	const projected = tapWebhookProjection({
		...tapCharge,
		refunds: {
			refund: [{ id: "re_payer@example.test", amount: 1, currency: "SAR" }, "Sample Buyer", {}],
		},
	});
	expect(JSON.stringify(projected)).not.toMatch(/payer@example|Sample Buyer/);
	expect((projected.refunds as { refund: unknown[] }).refund).toEqual([
		{ id: `re_${INVALID_ID_MARKER}`, amount: 1, currency: "SAR" },
		{ id: INVALID_ID_MARKER },
		{ id: INVALID_ID_MARKER },
	]);
	const refundDelivery = tapWebhookProjection({
		...tp.refundFixture("refund-get-sar"),
		charge_id: "payer@example.test",
	} as unknown as Record<string, unknown>);
	expect(refundDelivery.charge_id).toBe(INVALID_ID_MARKER);
	// The projection is idempotent: projecting the stored copy again changes nothing.
	expect(tapWebhookProjection(projected)).toEqual(projected);
});

it("keeps Tap source IDs, the redacted card token included, and marks anything else", () => {
	const source = (id: string) =>
		(tapWebhookProjection({ ...tapCharge, source: { id } }).source as { id?: string }).id;
	expect(source("src_sa.mada")).toBe("src_sa.mada");
	expect(source("tok_secretcardtoken")).toBe("tok_[redacted]");
	expect(source("Sample Buyer")).toBe(INVALID_ID_MARKER);
});

it("stores Moyasar IDs only as UUIDs and refuses an event whose invoice ID is the marker", () => {
	const paid = m.invoiceFixture("invoice-paid");
	const payment = paid.payments?.[0];
	if (!payment) throw new Error("fixture needs a payment");
	const event = moyasarWebhookProjection({
		id: "payer@example.test",
		type: "invoice_paid",
		data: { ...paid, payments: [{ ...payment, id: "Sample Buyer" }, "junk"] },
	});
	expect(JSON.stringify(event)).not.toMatch(/payer@example|Sample Buyer|junk/);
	expect(event.id).toBe(INVALID_ID_MARKER);
	const payments = (event.data as { payments: Array<Record<string, unknown>> }).payments;
	expect(payments[0]?.id).toBe(INVALID_ID_MARKER);
	expect(payments[1]).toEqual({ id: INVALID_ID_MARKER });
	// Nothing projectable leaves no empty `data` object behind.
	expect(
		moyasarWebhookProjection({ type: "invoice_paid", data: { name: "x" } }),
	).not.toHaveProperty("data");
});

// ---------------------------------------------------------------------------------------------
// The diagnostic scrubber (round 19, adapter important 9 and nit).

it("redacts labeled IPv6 addresses and keeps times, MACs, versions and IDs", () => {
	for (const value of [
		"payer_ip:2001:db8::1",
		"ip: fe80::1",
		"client_ip:::1",
		"ipaddress:2001:0db8:0000:0000:0000:ff00:0042:8329",
	])
		expect(scrubDiagnosticText(value)).toContain("[redacted ip]");
	for (const value of [
		"time=10:00:00 at 2026-12-04T12:34:56Z",
		"payer_ip:10:00:00",
		"id=re_TS05A1620261941Fi990212576 chg_TS01:abc",
		"mac aa:bb:cc:dd:ee:ff",
		"version=1.2.3.4 ver: 1.2.3.4 v1.2.3.4 amount=123.45",
	])
		expect(scrubDiagnosticText(value)).toBe(value);
});

it("scrubs long colon and word runs in linear time", () => {
	const started = performance.now();
	for (const value of [
		"a:".repeat(65_000),
		`${"z".repeat(131_000)}:2001:db8::1`,
		"1:".repeat(65_000),
		"ab".repeat(65_000),
	])
		scrubDiagnosticText(value);
	expect(performance.now() - started).toBeLessThan(2_000);
});
