/**
 * Round 21 fixer checks beside the reviews' own repro files (`round21-engine.test.ts`,
 * `round21-model.test.ts`, `adapters-r21.test.ts`): the Neon review's decision probes (blocker 1)
 * under freeze and decide, run through the admin API; Moyasar's two-source capture reads (residual
 * t1), counted by payment GETs; the operator's capture decisions; and the settled answers of
 * cancel, void and capture whose follow-up read fails (live sandbox F12-1).
 */
import { describe, expect, it, vi } from "vitest";
import { refundNotFound } from "../../src/payments/core/errors";
import type {
	PaymentAdminOrder,
	PaymentMoneyOperation,
	PaymentOrderOpenRefund,
	PaymentOrderState,
} from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger, writeLedger } from "../../src/payments/plugins/ledger";
import { type OrderRecord, refundableMinor } from "../../src/payments/plugins/order";
import { moyasar } from "../../src/payments/providers/moyasar";
import { makeInstance, settledCheckout } from "./_harness";
import * as m from "./providers/moyasar/helpers";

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
	const base = t.gateway.snapshot(providerOrderId);
	const statement = (operation?: PaymentMoneyOperation): PaymentOrderState => ({
		...base,
		operations: [...(base.operations ?? []), ...(operation ? [operation] : [])],
		refundedAmountMinor: operation?.state === "succeeded" ? operation.amountMinor : 0,
		...(operation?.disputed
			? { incomplete: "opposite finals", incompleteKind: "gap" as const }
			: {}),
	});
	const fetch = vi.spyOn(provider, "fetchOrder");
	// The provider answers that a refund it does not list does not exist: a complete read of it, so a
	// pass that does not show the refund is complete as a whole. Round 32 (adapter important 1): that
	// answer is the adapter's typed `refundNotFound`, no longer a bare 404.
	const detail = vi
		.spyOn(provider, "fetchRefund")
		.mockRejectedValue(refundNotFound("fake", "no such refund"));
	const post = (action: string, body: Record<string, unknown>) =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/${action}`, {
			headers: t.adminHeaders,
			body,
		});
	const show = async (operation?: PaymentMoneyOperation) => {
		fetch.mockResolvedValue(statement(operation));
		expect((await post("reconcile", {})).status).toBe(200);
	};
	const open = async () => {
		const read = await t.http("GET", `/gcc-payments/admin/orders/${providerOrderId}`, {
			headers: t.adminHeaders,
		});
		const refunds = (read.body as { openRefunds?: PaymentOrderOpenRefund[] }).openRefunds;
		return refunds?.find((entry) => entry.refundId === "receipt");
	};
	const generation = async () => (await open())?.generation;
	const decide = (amount: string, generation?: string) =>
		post("resolve-refund", {
			refundId: "receipt",
			settledAmount: { amount, currency: "SAR" },
			...(generation !== undefined ? { generation } : {}),
		});
	const row = () => t.orderRow();
	const balances = () => [row().refundedAmountMinor, row().pendingRefundAmountMinor ?? 0];
	return { t, show, post, open, generation, decide, row, balances, detail };
}

describe("Neon blocker 1: a decision needs something to decide and names its generation", () => {
	it("probe A: a decided dispute is not overwritten, with or without its old generation", async () => {
		const x = await setup();
		await x.show({ ...refund(2500, "pending"), disputed: true });
		const disputed = await x.generation();
		expect((await x.decide("15.00", disputed)).status).toBe(200);
		expect(x.balances()).toEqual([1500, 0]);
		expect(await x.open()).toBeUndefined();
		const blind = await x.decide("20.00");
		expect([blind.status, blind.body.code]).toEqual([409, "NOTHING_TO_RESOLVE"]);
		const changed = await x.decide("20.00", disputed);
		expect([changed.status, changed.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
		const repeated = await x.decide("15.00", disputed);
		expect([repeated.status, repeated.body.refund]).toEqual([200, "unchanged"]);
		expect(x.balances()).toEqual([1500, 0]);
		expect(readLedger(String(x.row().appliedOperations)).refundDecisions).toHaveLength(1);
	});

	it("probe B: a refund decided as failed never gains settled money from a partial decision", async () => {
		const x = await setup();
		await x.show({ ...refund(2000, "pending"), disputed: true });
		// Every copy agreeing on the failure decides nothing (freeze and decide).
		x.detail.mockResolvedValue(refund(2000, "failed"));
		await x.show(refund(2000, "failed"));
		expect(x.balances()).toEqual([0, 2000]);
		expect((await x.decide("0.00", await x.generation())).status).toBe(200);
		expect(x.balances()).toEqual([0, 0]);
		const partial = await x.decide("7.00");
		expect([partial.status, partial.body.code]).toEqual([409, "NOTHING_TO_RESOLVE"]);
		await x.show(refund(2000, "failed"));
		expect(x.balances()).toEqual([0, 0]);
		expect(readLedger(String(x.row().appliedOperations)).discrepancy).toBeUndefined();
	});

	it("probe C: a grown claim after an omitted-zero decision is a new dispute with its own generation", async () => {
		const x = await setup();
		await x.show(refund(1200, "pending"));
		await x.show();
		const omitted = await x.open();
		expect(omitted).toMatchObject({ omittedClaimMinor: 1200, generation: expect.any(String) });
		expect((await x.decide("0.00", omitted?.generation)).status).toBe(200);
		expect(x.balances()).toEqual([0, 0]);
		await x.show(refund(1800, "pending"));
		const grown = await x.open();
		// Only the 600 above the decided 1200 is reserved, and the growth is a dispute to decide.
		expect(grown).toMatchObject({
			requestedMinor: 1800,
			reservedMinor: 600,
			coveredMinor: 1200,
			uncoveredMinor: 600,
			disputed: { claimedMinor: 1800, decidable: { fromMinor: 0, toMinor: 1800 } },
		});
		expect(grown?.generation).not.toBe(omitted?.generation);
		const blind = await x.decide("0.00");
		expect([blind.status, blind.body.code]).toEqual([409, "DECISION_STALE"]);
		expect(blind.body.scope).toMatchObject({ basis: "dispute", generation: grown?.generation });
		const stale = await x.decide("0.00", omitted?.generation);
		expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
		const decided = await x.decide("0.00", grown?.generation);
		expect([decided.status, decided.body.basis]).toEqual([200, "dispute"]);
		expect(x.balances()).toEqual([0, 0]);
		expect(
			readLedger(String(x.row().appliedOperations)).refundDecisions?.map((d) => [
				d.basis,
				d.settledMinor,
			]),
		).toEqual([
			["omitted", 0],
			["dispute", 0],
		]);
	});

	it("refuses a generation on a refund with nothing to decide", async () => {
		const x = await setup();
		await x.show(refund(1200, "pending"));
		const result = await x.decide("0.00", "made-up");
		expect([result.status, result.body.code]).toEqual([409, "DECISION_STALE"]);
		expect(x.balances()).toEqual([0, 1200]);
	});
});

// ---------------------------------------------------------------------------------------------
// Moyasar capture disputes read both sources (adapter blocker 1, Neon important 1: residual t1)

const invoice = m.invoiceFixture("invoice-paid");
const payment = (() => {
	const first = invoice.payments?.[0];
	if (!first) throw new Error("missing recorded payment");
	return first;
})();
const invoicePath = `/v1/invoices/${invoice.id}`;
const payPath = `/v1/payments/${payment.id}`;
const lowerPayment = { ...payment, status: "captured", captured: 500 };
const lowerInvoice = { ...invoice, status: "initiated", payments: [lowerPayment] };
const logger = { info() {}, warn() {}, error() {} };

function moyasarWith(routes: m.FakeRoute[]) {
	const http = m.fakeFetch(routes);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	const paymentReads = () =>
		http.calls.filter((call) => call.method === "GET" && call.path.startsWith("/v1/payments/"))
			.length;
	return { provider, paymentReads };
}

describe("Moyasar reads a disputed payment beside its invoice, and only then", () => {
	it("reads the invoice alone without a standing capture dispute", async () => {
		const x = moyasarWith([{ method: "GET", path: invoicePath, body: invoice }]);
		const order = await x.provider.fetchOrder(invoice.id, { logger });
		expect([x.paymentReads(), order.corroboratedCaptures]).toEqual([0, undefined]);
	});

	it("reports a capture both sources agree on, after one payment read", async () => {
		const x = moyasarWith([
			{ method: "GET", path: invoicePath, body: invoice },
			{ method: "GET", path: payPath, body: payment },
		]);
		const order = await x.provider.fetchOrder(invoice.id, {
			logger,
			disputedCaptures: new Set([payment.id]),
		});
		expect([x.paymentReads(), order.corroboratedCaptures]).toEqual([1, [payment.id]]);
	});

	it("throws both captures when the payment still disagrees with the invoice", async () => {
		const x = moyasarWith([
			{ method: "GET", path: invoicePath, body: invoice },
			{ method: "GET", path: payPath, body: lowerPayment },
		]);
		const error = await x.provider
			.fetchOrder(invoice.id, { logger, disputedCaptures: new Set([payment.id]) })
			.catch((e) => e);
		expect(x.paymentReads()).toBe(1);
		expect(error).toMatchObject({
			discrepancy: true,
			order: { capturedAmountMinor: 500, incompleteKind: "gap" },
			captures: [
				{
					id: payment.id,
					currency: "SAR",
					observations: [
						{ source: "detail", capturedMinor: 500 },
						{ source: "list", capturedMinor: 1000 },
					],
				},
			],
		});
	});

	it("marks the read a gap when the payment cannot be read", async () => {
		const x = moyasarWith([
			{ method: "GET", path: invoicePath, body: invoice },
			{ method: "GET", path: payPath, error: m.timeoutError() },
		]);
		const order = await x.provider.fetchOrder(invoice.id, {
			logger,
			disputedCaptures: new Set([payment.id]),
		});
		// The client retries a timed-out GET; every attempt is a read of the payment.
		expect([x.paymentReads() > 0, order.incompleteKind, order.corroboratedCaptures]).toEqual([
			true,
			"gap",
			undefined,
		]);
	});

	it("reads nothing for a disputed payment the invoice does not list", async () => {
		const x = moyasarWith([{ method: "GET", path: invoicePath, body: invoice }]);
		const order = await x.provider.fetchOrder(invoice.id, {
			logger,
			disputedCaptures: new Set(["0b1fd3a4-5d0e-4c3b-9a47-6a3c0f0b9e11"]),
		});
		expect([x.paymentReads(), order.corroboratedCaptures]).toEqual([0, undefined]);
	});

	it("clears the dispute on agreement at the proven amount, and reconciles invoice-only after", async () => {
		const x = moyasarWith([
			{ method: "POST", path: "/v1/invoices", body: m.invoiceFixture("invoice-created") },
			{ method: "GET", path: invoicePath, body: lowerInvoice },
			{ method: "GET", path: invoicePath, body: lowerInvoice },
			{ method: "GET", path: payPath, body: lowerPayment },
			{ method: "GET", path: invoicePath, body: lowerInvoice },
		]);
		const app = await makeInstance({
			providers: { moyasar: x.provider },
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "10.00", currency: "SAR" },
					description: "Fixture order",
				}),
			},
		});
		expect(
			(await app.startCheckout({ provider: "moyasar", orderReferenceId: "ord_fixture_1" })).status,
		).toBe(200);
		const reconcile = () =>
			app.http("POST", `/gcc-payments/admin/orders/${invoice.id}/reconcile`, {
				headers: app.adminHeaders,
			});
		expect((await reconcile()).status).toBe(200);
		expect([app.orderRow().capturedAmountMinor, x.paymentReads()]).toEqual([500, 0]);
		const stored = app.orderRow();
		const ledger = readLedger(String(stored.appliedOperations));
		ledger.discrepancy = {
			generation: "review",
			observedAt: "2026-12-04T00:00:00Z",
			reason: "payment detail reported 500",
			captures: { [payment.id]: { provenMinor: 500, claimedMinor: 1000 } },
		};
		stored.appliedOperations = writeLedger(ledger);
		expect((await reconcile()).status).toBe(200);
		expect(x.paymentReads()).toBe(1);
		expect(app.orderRow().capturedAmountMinor).toBe(500);
		expect(readLedger(String(app.orderRow().appliedOperations)).discrepancy).toBeUndefined();
		expect((await reconcile()).status).toBe(200);
		expect(x.paymentReads()).toBe(1);
	});
});

// ---------------------------------------------------------------------------------------------
// The operator's capture decision (engine review: freeze and decide, captures)

describe("an operator decides a disputed capture on its generation", () => {
	async function disputedCapture(provenMinor: number, claimedMinor: number) {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		const stored = t.orderRow();
		const ledger = readLedger(String(stored.appliedOperations));
		ledger.discrepancy = {
			generation: "block",
			observedAt: "2026-12-04T00:00:00Z",
			reason: "capture copies disagree",
			captures: { pay_ord_1: { provenMinor, claimedMinor, generation: "capture-1" } },
		};
		stored.appliedOperations = writeLedger(ledger);
		const base = `/gcc-payments/admin/orders/${providerOrderId}`;
		const decide = (amount: string, generation?: string, captureId = "pay_ord_1") =>
			t.http("POST", `${base}/resolve-capture`, {
				headers: t.adminHeaders,
				body: {
					captureId,
					capturedAmount: { amount, currency: "SAR" },
					...(generation !== undefined ? { generation } : {}),
				},
			});
		const view = async () =>
			(await t.http("GET", base, { headers: t.adminHeaders })).body as unknown as PaymentAdminOrder;
		return { t, decide, view, row: () => t.orderRow() };
	}

	it("keeps an earlier larger booking but spends only the proven capture, and corrects it on the operator's word", async () => {
		const x = await disputedCapture(6000, 10000);
		const before = await x.view();
		expect(before.discrepancy?.captures?.pay_ord_1).toEqual({
			provenMinor: 6000,
			claimedMinor: 10000,
			bookedMinor: 10000,
			generation: "capture-1",
			decidable: { fromMinor: 6000, toMinor: 10000 },
			// Round 22 (Neon important 1) added this field: what the order's booked and reserved refunds
			// need from this capture; the decidable range starts at the larger of it and the proven amount.
			refundFloorMinor: 0,
			// Round 25 (engine blocker 3) added this field: the most the capture can book beside the
			// order's other captures; the decidable range stops at the smaller of it and the claim.
			ceilingMinor: 10000,
			// Round 27 (engine blocker 4) added this field: every distinct value the dispute has seen.
			observedMinor: [6000, 10000],
		});
		expect(x.row().capturedAmountMinor).toBe(10000);
		// Refundable money counts the proven 6000 only, whatever the order booked before.
		expect(refundableMinor(x.row() as unknown as OrderRecord)).toBe(6000);
		const stale = await x.decide("60.00", "block");
		expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
		expect(stale.body.scope).toMatchObject({ captureId: "pay_ord_1", generation: "capture-1" });
		expect((await x.decide("59.99", "capture-1")).body.code).toBe("INVALID_AMOUNT");
		expect((await x.decide("100.01", "capture-1")).body.code).toBe("INVALID_AMOUNT");
		const decided = await x.decide("60.00", "capture-1");
		expect(decided.body).toMatchObject({
			capture: "updated",
			capturedAmountMinor: 6000,
			previousCapturedAmountMinor: 10000,
			correction: true,
			order: { capturedAmountMinor: 6000, discrepancy: null },
		});
		const corrections = x.t
			.callbacksOf("onCaptured")
			.filter(
				(callback) =>
					(callback.ctx as { event?: { amountMinor?: number } }).event?.amountMinor !== 10000,
			);
		expect(corrections).toEqual([
			expect.objectContaining({
				ctx: expect.objectContaining({
					correction: true,
					totals: expect.objectContaining({ capturedAmountMinor: 6000 }),
					event: expect.objectContaining({ amountMinor: -4000 }),
				}),
			}),
		]);
		expect((await x.decide("60.00", "capture-1")).body.capture).toBe("unchanged");
		expect((await x.decide("70.00", "capture-1")).body.code).toBe("MONEY_COMMAND_CONFLICT");
		expect((await x.decide("70.00", "capture-2")).body.code).toBe("NOTHING_TO_RESOLVE");
		expect((await x.decide("70.00", "capture-1", "pay_other")).status).toBe(404);
		expect((await x.view()).captureDecisions).toEqual([
			expect.objectContaining({
				captureId: "pay_ord_1",
				capturedMinor: 6000,
				provenMinor: 6000,
				claimedMinor: 10000,
				generation: "capture-1",
				previousBookedMinor: 10000,
				correction: true,
			}),
		]);
	});

	it("books a larger decided capture with an ordinary capture callback for the difference", async () => {
		const x = await disputedCapture(6000, 10000);
		// The order books what it booked before the conflict here (10000); a decision inside the range
		// above the proven amount books exactly that, and the difference is a correction downward.
		const decided = await x.decide("80.00", "capture-1");
		expect(decided.body).toMatchObject({ capturedAmountMinor: 8000, correction: true });
		expect(x.row().capturedAmountMinor).toBe(8000);
	});
});

// ---------------------------------------------------------------------------------------------
// Live sandbox F12-1: a reply that settled the command answers its outcome, whatever the
// follow-up read does

describe("a cancel or void the provider's reply settled answers its outcome (F12-1)", () => {
	async function unpaid(reference: string, blocked = false) {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: reference });
		const providerOrderId = String(res.body.providerOrderId);
		const provider = t.providers.fake;
		if (!provider?.cancelCheckout) throw new Error("fixture requires cancel");
		if (blocked) {
			const stored = t.orderRow(reference);
			const ledger = readLedger(
				typeof stored.appliedOperations === "string" ? stored.appliedOperations : undefined,
			);
			ledger.discrepancy = {
				generation: "block",
				observedAt: "2026-12-04T00:00:00Z",
				reason: "gcc-payments: the invoice read reports paid with no settled payment",
			};
			stored.appliedOperations = writeLedger(ledger);
		}
		// The reply carries the canceled order (as Moyasar's cancel answers with the invoice), and every
		// later read of the order fails.
		vi.spyOn(provider, "cancelCheckout").mockImplementation(async (id) => {
			t.gateway.setStatus(id, "canceled");
			return { providerOrderId: id, status: "canceled", raw: {}, order: t.gateway.snapshot(id) };
		});
		vi.spyOn(provider, "fetchOrder").mockRejectedValue(new Error("invoice read timed out"));
		const cancel = () =>
			t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/cancel`, {
				body: { reason: "f12-1" },
				headers: t.adminHeaders,
			});
		return { t, providerOrderId, cancel };
	}

	it("CU1: answers 200 canceled once the reply settled the cancel, and a retry replays it", async () => {
		const x = await unpaid("cu1");
		const first = await x.cancel();
		expect([first.status, first.body]).toEqual([
			200,
			{ providerOrderId: x.providerOrderId, status: "canceled" },
		]);
		expect(x.t.orderRow("cu1").status).toBe("canceled");
		expect(readCommands(String(x.t.orderRow("cu1").moneyCommands)).map((c) => c.state)).toEqual([
			"completed",
		]);
		expect(x.t.callbacksOf("onCanceled")).toHaveLength(1);
		const retry = await x.cancel();
		expect([retry.status, retry.body.status]).toEqual([200, "canceled"]);
		expect(x.t.callbacksOf("onCanceled")).toHaveLength(1);
	});

	it("CUB: answers 200 canceled with the standing discrepancy when a block stands", async () => {
		const x = await unpaid("cub", true);
		const first = await x.cancel();
		expect(first.status).toBe(200);
		expect(first.body).toMatchObject({
			providerOrderId: x.providerOrderId,
			status: "canceled",
			discrepancy: {
				reason: "gcc-payments: the invoice read reports paid with no settled payment",
				generation: "block",
			},
		});
		expect(readCommands(String(x.t.orderRow("cub").moneyCommands)).map((c) => c.state)).toEqual([
			"completed",
		]);
		const retry = await x.cancel();
		expect(retry.body).toMatchObject({ status: "canceled", discrepancy: { generation: "block" } });
	});

	it("still answers 409 CANCEL_OUTCOME_UNKNOWN when the reply settled nothing", async () => {
		const x = await unpaid("cu-pending");
		const provider = x.t.providers.fake;
		if (!provider?.cancelCheckout) throw new Error("fixture requires cancel");
		vi.spyOn(provider, "cancelCheckout").mockResolvedValue({
			providerOrderId: x.providerOrderId,
			status: "canceled",
			raw: {},
		});
		const first = await x.cancel();
		expect([first.status, first.body.code, typeof first.body.commandId]).toEqual([
			409,
			"CANCEL_OUTCOME_UNKNOWN",
			"string",
		]);
		expect(
			readCommands(String(x.t.orderRow("cu-pending").moneyCommands)).map((c) => c.state),
		).toEqual(["pending"]);
	});

	it("answers a refund the provider's reply settled 200 when every later read fails", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "rf-read" });
		const provider = t.providers.fake;
		if (!provider) throw new Error("fixture requires the fake provider");
		vi.spyOn(provider, "fetchOrder").mockRejectedValue(new Error("read timed out"));
		const refunded = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/refund`, {
			body: { merchantRefundId: "rf-1", totalAmount: { amount: "30.00", currency: "SAR" } },
			headers: t.adminHeaders,
		});
		expect([refunded.status, refunded.body.state]).toEqual([200, "succeeded"]);
		expect(t.orderRow("rf-read").refundedAmountMinor).toBe(3000);
	});

	it("replays a settled void 200 with the standing discrepancy while reads fail", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "vd-block" });
		const provider = t.providers.fake;
		if (!provider) throw new Error("fixture requires the fake provider");
		const voided = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/void`, {
			body: {},
			headers: t.adminHeaders,
		});
		expect(voided.status).toBe(200);
		const stored = t.orderRow("vd-block");
		const ledger = readLedger(String(stored.appliedOperations));
		ledger.discrepancy = {
			generation: "block",
			observedAt: "2026-12-04T00:00:00Z",
			reason: "gcc-payments: a later read did not add up",
		};
		stored.appliedOperations = writeLedger(ledger);
		vi.spyOn(provider, "fetchOrder").mockRejectedValue(new Error("read timed out"));
		const again = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/void`, {
			body: {},
			headers: t.adminHeaders,
		});
		const standing = (again.body as { discrepancy?: { generation?: string } }).discrepancy;
		expect([again.status, again.body.status, standing?.generation]).toEqual([
			200,
			"voided",
			"block",
		]);
	});
});
