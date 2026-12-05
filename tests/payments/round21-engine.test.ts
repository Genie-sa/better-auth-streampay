import { expect, it, vi } from "vitest";
import { PaymentProviderError, withObservedOrder } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../src/payments/core/types";
import { readLedger } from "../../src/payments/plugins/ledger";
import type { OrderRecord } from "../../src/payments/plugins/order";
import { reconcileOrder } from "../../src/payments/plugins/reconcile";
import { moyasarConflictingReads } from "../../src/payments/providers/moyasar/adapter";
import { makeInstance, settledCheckout } from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { invoiceFixture } from "./providers/moyasar/helpers";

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
	const statement = (operation?: PaymentMoneyOperation): PaymentOrderState => ({
		...base,
		operations: [...(base.operations ?? []), ...(operation ? [operation] : [])],
		refundedAmountMinor: operation?.state === "succeeded" ? operation.amountMinor : 0,
		...(operation?.disputed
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
	return {
		t,
		row,
		ledger,
		statement,
		fetch,
		detail,
		pass,
		post,
		providerOrderId,
	};
}

type Fixture = Awaited<ReturnType<typeof setup>>;
const balances = (x: Fixture) => [
	x.row().refundedAmountMinor,
	x.row().pendingRefundAmountMinor ?? 0,
];
async function show(x: Fixture, operation?: PaymentMoneyOperation) {
	x.fetch.mockResolvedValue(x.statement(operation));
	await x.pass();
}
async function dispute(x: Fixture, amount = 125) {
	await show(x, { ...refund(amount, "pending"), disputed: true });
	const entry = Object.values(x.ledger().entries).find((e) => e.kind === "refunded");
	// Round 20 replaced the separate `disputed` field with the one per-refund money state: a dispute
	// is `money.disputed`, and its generation is the money state's generation.
	if (entry?.kind !== "refunded" || !entry.money?.disputed) throw new Error("expected a dispute");
	return entry.money.generation;
}
/** The refund's current money generation (a dispute's or an omission's scope token). */
function generationOf(x: Fixture): string {
	const entry = Object.values(x.ledger().entries).find((e) => e.kind === "refunded");
	if (entry?.kind !== "refunded" || !entry.money) throw new Error("expected a money state");
	return entry.money.generation;
}
const decide = (x: Fixture, amount: string, generation?: string) =>
	x.post("resolve-refund", {
		refundId: "receipt",
		settledAmount: { amount, currency: "SAR" },
		...(generation ? { disputeGeneration: generation } : {}),
	});

async function captureFixture(prebook = false) {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { currency: "SAR", amount: "10.00" },
				description: "fixture",
			}),
		},
	});
	expect(
		(await t.startCheckout({ provider: "moyasar", orderReferenceId: "r20-capture" })).status,
	).toBe(200);
	const id = api.lastId();
	api.show("invoice-paid");
	const read = () =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/reconcile`, {
			headers: t.adminHeaders,
			body: {},
		});
	const providerRead = () =>
		api.provider.fetchOrder(id, { logger: { info() {}, warn() {}, error() {} } });
	const purchase = await providerRead();
	expect(purchase.capturedAmountMinor).toBe(1000);
	const payment = invoiceFixture("invoice-paid").payments?.[0];
	if (!payment) throw new Error("missing payment fixture");
	if (prebook) await read();
	const conflict = moyasarConflictingReads("capture copies disagree", [
		payment,
		{ ...payment, status: "captured", captured: 500 },
	]);
	const fetch = vi.spyOn(api.provider, "fetchOrder");
	const raise = async () => {
		fetch.mockRejectedValueOnce(
			withObservedOrder("moyasar", conflict, {
				...purchase,
				incomplete: "capture copies disagree",
				incompleteKind: "gap",
			}),
		);
		await read();
	};
	const row = () => t.orderRow() as unknown as OrderRecord;
	return { api, t, read, row, raise, purchase, fetch, providerRead };
}

it("requires both payment and invoice before booking disputed capture", async () => {
	const x = await captureFixture();
	await x.raise();
	expect(x.row().capturedAmountMinor).toBe(500);
	const offset = x.api.requests.length;
	await x.read();
	const requests = x.api.requests.slice(offset);
	const confirmed = requests.some((r) => r.method === "GET" && r.path.startsWith("/v1/payments/"));
	// Round 21 (freeze and decide) rewrote the confirmed branch, which expected 1,000 booked: the
	// payment is now read beside the invoice, and both agree on 1,000, above the proven 500. Two
	// sources agreeing on a larger amount still need the operator, so 500 stays booked and the block
	// stands until `resolve-capture` books 1,000 on the dispute's generation.
	expect(confirmed).toBe(true);
	expect([
		x.row().capturedAmountMinor,
		!!readLedger(x.row().appliedOperations).discrepancy,
	]).toEqual([500, true]);
	const id = x.api.lastId();
	const view = await x.t.http("GET", `/gcc-payments/admin/orders/${id}`, {
		headers: x.t.adminHeaders,
	});
	const captures = (
		view.body as { discrepancy?: { captures?: Record<string, { generation: string }> } }
	).discrepancy?.captures;
	const [captureId, disputed] = Object.entries(captures ?? {})[0] ?? ["", { generation: "" }];
	const decided = await x.t.http("POST", `/gcc-payments/admin/orders/${id}/resolve-capture`, {
		headers: x.t.adminHeaders,
		body: {
			captureId,
			capturedAmount: { amount: "10.00", currency: "SAR" },
			generation: disputed.generation,
		},
	});
	expect([decided.status, decided.body.capture]).toEqual([200, "updated"]);
	expect(x.row().capturedAmountMinor).toBe(1000);
	expect(readLedger(x.row().appliedOperations).discrepancy).toBeUndefined();
});

it("a clean read started before the capture dispute cannot credit its difference", async () => {
	const x = await captureFixture();
	let finish!: () => void;
	let start!: () => void;
	const started = new Promise<void>((resolve) => {
		start = resolve;
	});
	x.fetch.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = () => resolve(x.purchase);
				start();
			}),
	);
	const stale = x.read();
	await started;
	await x.raise();
	expect(x.row().capturedAmountMinor).toBe(500);
	x.fetch.mockRejectedValueOnce(new Error("fresh replan unavailable"));
	finish();
	await stale;
	expect(readLedger(x.row().appliedOperations).discrepancy?.captures).toBeDefined();
	expect(x.row().capturedAmountMinor).toBe(500);
});

it("a previously booked capture stays blocked when the clean gross falls below the books", async () => {
	const x = await captureFixture(true);
	await x.raise();
	x.api.patch((invoice) => {
		const [p] = invoice.payments as Array<Record<string, unknown>>;
		if (!p) throw new Error("missing fixture payment");
		p.status = "captured";
		p.captured = 500;
	});
	await x.read();
	expect(
		!!readLedger(x.row().appliedOperations).discrepancy || x.row().capturedAmountMinor <= 500,
	).toBe(true);
});

it("a partial failure cannot release a whole disputed claim", async () => {
	const x = await setup();
	await dispute(x, 250);
	x.detail.mockResolvedValue(refund(50, "failed"));
	await show(x, refund(50, "failed"));
	expect(balances(x)).toEqual([0, 250]);
});

it("a failed automatic read of a disputed refund prevents list-only release", async () => {
	const x = await setup();
	await dispute(x);
	x.detail.mockClear().mockRejectedValue(new Error("timeout"));
	await show(x, refund(125, "failed"));
	expect(x.detail).toHaveBeenCalled();
	expect(balances(x)).toEqual([0, 125]);
});

it("a bounded attachment cannot authorize an omitted-zero decision", async () => {
	const x = await setup();
	await show(x, refund(125, "pending"));
	x.detail.mockResolvedValue({
		...refund(0, "unknown"),
		order: { ...x.statement(), incomplete: "truncated", incompleteKind: "limit" },
	});
	await show(x);
	const result = await decide(x, "0.00");
	expect([result.status, ...balances(x)]).toEqual([400, 0, 125]);
});

it("an earlier contested failure cannot release money that only a later claim requested", async () => {
	const x = await setup();
	x.detail.mockResolvedValue(refund(250, "failed"));
	const generation = await dispute(x, 125);
	expect((await decide(x, "0.00", generation)).status).toBe(200);
	x.detail.mockResolvedValue(refund(250, "pending"));
	await show(x, refund(250, "pending"));
	expect(balances(x)).toEqual([0, 125]);
});

it("a closed failed claim cannot be re-credited as an extension without growth", async () => {
	const x = await setup();
	const generation = await dispute(x);
	x.detail.mockResolvedValue(refund(125, "failed"));
	await show(x, refund(125, "failed"));
	// Round 21 (freeze and decide): agreeing failure copies no longer resolve a dispute; it stays
	// reserved until an operator decides it, here at 0, on its generation.
	expect(balances(x)).toEqual([0, 125]);
	expect((await decide(x, "0.00", generation)).status).toBe(200);
	expect(balances(x)).toEqual([0, 0]);
	const result = await decide(x, "1.25");
	expect([result.status, ...balances(x)]).toEqual([409, 0, 0]);
});

it("opposite terminal copies within a named verification withhold the first credit", async () => {
	const x = await setup();
	x.detail.mockResolvedValue({ ...refund(125), order: x.statement(refund(125, "failed")) });
	expect((await x.post("verify-refunds", { refundIds: ["receipt"] })).status).toBe(200);
	expect(balances(x)).toEqual([0, 125]);
});

it("a webhook reads both copies and a repeat pays only the agreed delta", async () => {
	const x = await setup();
	const generation = await dispute(x);
	x.detail.mockResolvedValue(refund(125));
	x.fetch.mockResolvedValue(x.statement(refund(125)));
	const deliver = async (nonce: number) =>
		expect(
			(
				await x.t.webhook({
					type: "refund",
					orderId: x.providerOrderId,
					refundId: "receipt",
					nonce,
				})
			).status,
		).toBe(200);
	for (let i = 0; i < 2; i++) await deliver(i);
	// Round 21 (freeze and decide): the agreeing copies no longer settle the dispute on their own; the
	// operator's decision books it, once, and a repeated delivery pays nothing more.
	expect(balances(x)).toEqual([0, 125]);
	expect(x.t.callbacks.filter((event) => event.type === "onRefunded")).toHaveLength(0);
	expect((await decide(x, "1.25", generation)).status).toBe(200);
	await deliver(2);
	expect(balances(x)).toEqual([125, 0]);
	expect(x.t.callbacks.filter((event) => event.type === "onRefunded")).toHaveLength(1);
});

it("a detail and agreeing attachment grow an outstanding dispute without booking it", async () => {
	const x = await setup();
	const generation = await dispute(x);
	x.detail.mockResolvedValue({ ...refund(250), order: x.statement(refund(250)) });
	expect((await x.post("verify-refunds", { refundIds: ["receipt"] })).status).toBe(200);
	expect(balances(x)).toEqual([0, 250]);
	expect((await decide(x, "0.00", generation)).status).toBe(409);
});
it("the lift keeps the unreviewed excess blocked in its own write", async () => {
	const x = await setup();
	await show(x, refund(125));
	await show(x);
	const gen = x.ledger().discrepancy?.generation;
	expect(gen).toBeDefined();
	let start!: () => void, finish!: () => void;
	const started = new Promise<void>((resolve) => {
		start = resolve;
	});
	x.fetch.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = () => resolve(x.statement());
				start();
			}),
	);
	const lift = x.post("resolve-discrepancy", { generation: gen, reason: "checked 125" });
	await started;
	x.detail.mockResolvedValue(refund(250));
	expect((await x.post("verify-refunds", { refundIds: ["receipt"] })).status).toBe(200);
	expect(balances(x)[0]).toBe(250);
	finish();
	expect((await lift).status).toBe(200);
	expect(x.ledger().discrepancy?.unshown?.refundIds ?? []).toContain("receipt");
});

it("an omitted-zero retry cannot extend the original decision to a newer omission without its review token", async () => {
	const x = await setup();
	await show(x, refund(125, "pending"));
	await show(x);
	// Round 21: an omitted-zero decision names the omission's generation (its review token).
	expect((await decide(x, "0.00", generationOf(x))).status).toBe(200);
	await show(x, refund(250, "pending"));
	await show(x);
	expect(balances(x)).toEqual([0, 125]);
	// The caller retries its earlier HTTP request after losing the 200 response.
	await decide(x, "0.00");
	expect(balances(x)).toEqual([0, 125]);
});

it("a matching detail plus complete statement releases exactly the disputed claim", async () => {
	const x = await setup();
	const generation = await dispute(x, 250);
	x.detail.mockResolvedValue(refund(250, "failed"));
	await show(x, refund(250, "failed"));
	// Round 21 (freeze and decide): the matching failure copies keep the dispute frozen; the operator's
	// zero decision on its generation releases exactly the claim, with no refund callback.
	expect(balances(x)).toEqual([0, 250]);
	expect((await decide(x, "0.00", generation)).status).toBe(200);
	expect(balances(x)).toEqual([0, 0]);
	expect(x.t.callbacks.filter((event) => event.type === "onRefunded")).toHaveLength(0);
});

function conflictingCapture(provider: string, id: string) {
	return new PaymentProviderError(provider, "capture copies disagree", {
		scope: "order",
		captures: [
			{
				id,
				currency: "SAR",
				observations: [
					{ source: "list", status: "paid", capturedMinor: 1000 },
					{ source: "detail", status: "captured", capturedMinor: 500 },
				],
			},
		],
	});
}

it("all capture conflicts survive a batch of independent detail errors", async () => {
	const x = await setup();
	x.detail
		.mockRejectedValueOnce(conflictingCapture("fake", "capture1"))
		.mockRejectedValueOnce(conflictingCapture("fake", "capture2"));
	await x.post("verify-refunds", { refundIds: ["receipt1", "receipt2"] });
	expect(Object.keys(x.ledger().discrepancy?.captures ?? {}).sort()).toEqual([
		"capture1",
		"capture2",
	]);
});

it("a capture conflict in this verification caps the sibling attachment before callbacks", async () => {
	const x = await captureFixture();
	const cap = x.purchase.operations?.find((op) => op.kind === "captured");
	if (!cap) throw new Error("missing capture");
	const detail = vi.spyOn(x.api.provider, "fetchRefund");
	detail
		.mockRejectedValueOnce(conflictingCapture("moyasar", cap.id))
		.mockResolvedValueOnce({ ...refund(0, "unknown"), id: "second", order: x.purchase });
	await x.t.http("POST", `/gcc-payments/admin/orders/${x.api.lastId()}/verify-refunds`, {
		headers: x.t.adminHeaders,
		body: { refundIds: ["first", "second"] },
	});
	expect(readLedger(x.row().appliedOperations).discrepancy?.captures?.[cap.id]?.provenMinor).toBe(
		500,
	);
	expect(x.row().capturedAmountMinor).toBe(500);
});

it("a final zero-amount failure of the current request has an exit after claim growth", async () => {
	const x = await setup();
	const generation = await dispute(x, 125);
	expect((await decide(x, "0.00", generation)).status).toBe(200);
	x.detail.mockResolvedValue(refund(250, "pending"));
	await show(x, refund(250, "pending"));
	expect(balances(x)).toEqual([0, 125]);
	const failed = refund(0, "failed");
	x.detail.mockResolvedValue(failed);
	await show(x, failed);
	// Round 21 (freeze and decide): the growth disputed the decided refund again, so the exit is the
	// operator's zero decision on the current generation.
	if (x.row().pendingRefundAmountMinor) await decide(x, "0.00", generationOf(x));
	expect(balances(x)).toEqual([0, 0]);
});
