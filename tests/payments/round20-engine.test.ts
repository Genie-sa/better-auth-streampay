import { expect, it, vi } from "vitest";
import { PaymentProviderError, withObservedOrder } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../src/payments/core/types";
import { readLedger } from "../../src/payments/plugins/ledger";
import { findRefundByIdentity } from "../../src/payments/plugins/money-command";
import type { OrderRecord } from "../../src/payments/plugins/order";
import { reconcileOrder } from "../../src/payments/plugins/reconcile";
import { scrubDiagnosticText } from "../../src/payments/providers/http";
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
	async function delayPass(answer: PaymentOrderState) {
		let started!: () => void;
		let finish!: () => void;
		const reading = new Promise<void>((resolve) => {
			started = resolve;
		});
		fetch.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = () => resolve(answer);
					started();
				}),
		);
		const done = pass();
		await reading;
		return async () => {
			finish();
			await done;
		};
	}
	return {
		t,
		row,
		ledger,
		statement,
		fetch,
		detail,
		pass,
		delayPass,
		post,
		providerOrderId,
		provider,
		ctx,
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
/** The refund's current money generation (round 21: every dispute or omission decision names it). */
function generationOf(x: Fixture): string | undefined {
	const entry = Object.values(x.ledger().entries).find((e) => e.kind === "refunded");
	return entry?.kind === "refunded" ? entry.money?.generation : undefined;
}
const decide = (x: Fixture, amount: string, generation?: string) =>
	x.post("resolve-refund", {
		refundId: "receipt",
		settledAmount: { amount, currency: "SAR" },
		...(generation ? { disputeGeneration: generation } : {}),
	});

it("a unanimous failure excludes success seen only while the dispute stood", async () => {
	const x = await setup();
	x.detail.mockResolvedValue(refund(125));
	await dispute(x);
	expect(balances(x)).toEqual([0, 125]);
	x.detail.mockResolvedValue(refund(125, "failed"));
	await show(x, refund(125, "failed"));
	// Round 21 (freeze and decide) changed this expectation: a unanimous failure no longer resolves
	// the dispute (it used to release the claim here). The claim stays reserved until an operator
	// decides it; the success seen only while the dispute stood never books.
	expect(balances(x)).toEqual([0, 125]);
	expect((await decide(x, "0.00", generationOf(x))).status).toBe(200);
	expect(balances(x)).toEqual([0, 0]);
});

it("a bounded snapshot does not decide a dispute", async () => {
	const x = await setup();
	await dispute(x);
	const failed = refund(125, "failed");
	x.fetch.mockResolvedValue({
		...x.statement(failed),
		incomplete: "page budget",
		incompleteKind: "limit",
	});
	x.detail.mockResolvedValue(failed);
	await x.pass();
	expect(balances(x)).toEqual([0, 125]);
});

it("an audited settlement survives a fresh failure", async () => {
	const x = await setup();
	const generation = await dispute(x);
	expect((await decide(x, "1.00", generation)).status).toBe(200);
	expect(balances(x)).toEqual([100, 0]);
	const credited = x.t.callbacks.filter((event) => event.type === "onRefunded");
	expect(credited.at(-1)?.ctx.totals).toMatchObject({ refundedAmountMinor: 100 });
	x.detail.mockResolvedValue(refund(125, "failed"));
	await show(x, refund(125, "failed"));
	expect(balances(x)[0]).toBe(100);
});

it("the next dispute generation carries forward the operator-booked settlement", async () => {
	const x = await setup();
	const first = await dispute(x);
	expect((await decide(x, "1.00", first)).status).toBe(200);
	const second = await dispute(x, 200);
	expect(second).not.toBe(first);
	// Round 21 changed this expectation (it was [100, 100]): the first decision covered the claim of
	// 125 (100 settled, 25 released), and that stays decided. Only the 75 claimed above it is
	// reserved, the same uncovered rule a zero decision follows.
	expect(balances(x)).toEqual([100, 75]);
});

it("a larger ordinary pending claim invalidates the generation an operator saw", async () => {
	const x = await setup();
	const generation = await dispute(x);
	await show(x, refund(250, "pending"));
	expect(balances(x)).toEqual([0, 250]);
	const decision = await decide(x, "0.00", generation);
	expect([decision.status, ...balances(x)]).toEqual([409, 0, 250]);
});

it("a zero dispute decision reserves the uncovered part of a later pending claim", async () => {
	const x = await setup();
	const generation = await dispute(x);
	expect((await decide(x, "0.00", generation)).status).toBe(200);
	await show(x, refund(250, "pending"));
	expect(balances(x)).toEqual([0, 125]);
});

it("a stale omission cannot authorize release of a newly enlarged request", async () => {
	const x = await setup();
	await show(x, refund(125, "pending"));
	const finish = await x.delayPass(x.statement());
	await show(x, refund(250, "pending"));
	await finish();
	const decision = await decide(x, "0.00");
	expect([decision.status, ...balances(x)]).toEqual([400, 0, 250]);
});

it("an operator can extend a zero decision after a larger reservation is omitted", async () => {
	const x = await setup();
	await show(x, refund(125, "pending"));
	await show(x);
	// Round 21 (Neon blocker 1): each omitted-zero decision names the omission's generation.
	expect((await decide(x, "0.00", generationOf(x))).status).toBe(200);
	await show(x, refund(250, "pending"));
	expect(balances(x)).toEqual([0, 125]);
	await show(x);
	expect((await decide(x, "0.00", generationOf(x))).status).toBe(200);
	expect(balances(x)).toEqual([0, 0]);
});

it("an operator can extend a partial decision after checking a larger request", async () => {
	const x = await setup();
	await show(x, refund(125, "pending"));
	await show(x, refund(50));
	expect((await decide(x, "0.50")).status).toBe(200);
	await show(x, refund(200, "pending"));
	expect(balances(x)).toEqual([50, 75]);
	// Round 22 (engine blocker 1) changed this expectation: the same amount without a generation is
	// an exact retry of the first decision. It answers `unchanged` and keeps covering only the claim
	// that decision reviewed; extending it to the larger claim names that claim's generation.
	const retry = await decide(x, "0.50");
	expect([retry.status, retry.body.refund]).toEqual([200, "unchanged"]);
	expect(balances(x)).toEqual([50, 75]);
	expect((await decide(x, "0.50", "an older generation")).status).toBe(409);
	expect((await decide(x, "0.50", generationOf(x))).status).toBe(200);
	expect(balances(x)).toEqual([50, 0]);
});

it("an unshown lift cannot acknowledge a concurrent increase the operator did not see", async () => {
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
	await lift;
	await show(x);
	expect(x.ledger().discrepancy?.unshown?.refundIds ?? []).toContain("receipt");
});

it("a consistent success books the settlement once across repeated passes", async () => {
	const x = await setup();
	await dispute(x);
	x.detail.mockResolvedValue(refund(125));
	await show(x, refund(125));
	await show(x, refund(125));
	// Round 21 (freeze and decide) changed this expectation: consistent success no longer settles a
	// dispute (it used to book 125 here). The operator books it on the current generation, once, and
	// later passes showing the same success book nothing more.
	expect(balances(x)).toEqual([0, 125]);
	expect((await decide(x, "1.25", generationOf(x))).status).toBe(200);
	await show(x, refund(125));
	await show(x, refund(125));
	expect(balances(x)).toEqual([125, 0]);
	expect(x.t.callbacks.filter((event) => event.type === "onRefunded")).toHaveLength(1);
});

it("a pending detail beside a terminal statement preserves the dispute", async () => {
	const x = await setup();
	await dispute(x);
	x.detail.mockResolvedValue(refund(125, "pending"));
	await show(x, refund(125, "failed"));
	expect(balances(x)).toEqual([0, 125]);
});

it("an operator lifting a missing sibling does not settle a different refund's dispute", async () => {
	const x = await setup();
	await show(x, { ...refund(50), id: "sibling" });
	await show(x);
	const generation = x.ledger().discrepancy?.generation;
	x.detail.mockResolvedValue(refund(125));
	await dispute(x);
	expect(balances(x)).toEqual([50, 125]);
	x.fetch.mockResolvedValue(x.statement());
	x.detail.mockResolvedValue(refund(125, "pending"));
	expect(
		(await x.post("resolve-discrepancy", { generation, reason: "confirmed sibling only" })).status,
	).toBe(200);
	expect(balances(x)).toEqual([50, 125]);
});

it("a refund lookup derived from a foreign checkout cannot establish a match or absence", async () => {
	const x = await setup();
	const operation = { ...refund(125), requestKey: "local-refund" };
	const foreign = { ...x.statement(operation), requestKey: "different-checkout" };
	const lookup = vi.spyOn(x.provider, "findRefund");
	lookup
		.mockResolvedValueOnce({ status: "found", operation, order: foreign })
		.mockResolvedValueOnce({ status: "absent", order: foreign });
	const read = () =>
		findRefundByIdentity(
			x.ctx,
			x.provider,
			{
				providerOrderId: x.providerOrderId,
				currency: "SAR",
				amountMinor: 125,
				requestKey: "local-refund",
			},
			x.row(),
		);
	expect([(await read()).kind, (await read()).kind]).toEqual(["inconclusive", "inconclusive"]);
});

it("a complete read can restore a missing settled refund without a second credit", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement(refund(125)));
	await x.post("reconcile", {});
	x.fetch.mockResolvedValue(x.statement());
	await x.post("reconcile", {});
	expect(x.ledger().discrepancy?.unshown?.refundIds).toContain("receipt");
	x.fetch.mockResolvedValue(x.statement(refund(125)));
	await x.post("reconcile", {});
	expect(x.ledger().discrepancy).toBeUndefined();
	expect(x.t.callbacks.filter((event) => event.type === "onRefunded")).toHaveLength(1);
});

it("a full IPv6 address after a short hexadecimal diagnostic label is scrubbed", () => {
	const address = "2001:db8:1000:2000:3000:4000:5000:6000";
	expect(scrubDiagnosticText(`fe:${address}`)).not.toContain(address);
});

it("failure of a named detail leaves its dispute standing while the pass reports the error", async () => {
	const x = await setup();
	await dispute(x);
	x.fetch.mockResolvedValue(x.statement(refund(125, "failed")));
	x.detail.mockRejectedValue(new Error("detail temporarily unavailable"));
	await expect(
		reconcileOrder(x.ctx, { callbacks: undefined }, x.provider, x.row(), x.providerOrderId, {
			refundIds: ["receipt"],
		}),
	).rejects.toThrow("temporarily unavailable");
	expect(balances(x)).toEqual([0, 125]);
});

it("an invalid attached order on a missing detail does not make that ID required", async () => {
	const x = await setup();
	const bad = { ...x.statement(), capturedAmountMinor: x.row().amountMinor + 1 };
	x.fetch.mockResolvedValue(x.statement());
	x.detail.mockRejectedValue(new PaymentProviderError("fake", "no such refund", { order: bad }));
	await expect(
		reconcileOrder(x.ctx, { callbacks: undefined }, x.provider, x.row(), x.providerOrderId, {
			refundIds: ["mistyped"],
		}),
	).rejects.toThrow();
	const block = x.ledger().discrepancy;
	expect(block).toBeDefined();
	x.detail.mockRejectedValue(new Error("no such refund"));
	const lift = await x.post("resolve-discrepancy", {
		generation: block?.generation,
		reason: "provider corrected the order",
	});
	expect([block?.refundIds ?? [], lift.status]).toEqual([[], 200]);
});

it("an inconclusive zero detail does not strand a reservation missing from complete order reads", async () => {
	const x = await setup();
	await show(x, refund(125, "pending"));
	x.detail.mockResolvedValue({ ...refund(0, "unknown"), order: x.statement() });
	await show(x);
	// Round 21 (Neon blocker 1): the omitted-zero decision names the omission's generation.
	const decision = await decide(x, "0.00", generationOf(x));
	expect([decision.status, ...balances(x)]).toEqual([200, 0, 0]);
});

it("an attributable pending detail keeps the reservation despite an empty order list", async () => {
	const x = await setup();
	await show(x, refund(125, "pending"));
	x.detail.mockResolvedValue(refund(125, "pending"));
	await show(x);
	expect((await decide(x, "0.00")).status).toBe(400);
	expect(balances(x)).toEqual([0, 125]);
});

it("a smaller clean capture cannot unblock refunds at the larger disputed capture", async () => {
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
	const conflict = moyasarConflictingReads("capture copies disagree", [
		payment,
		{ ...payment, status: "captured", captured: 500 },
	]);
	vi.spyOn(api.provider, "fetchOrder").mockRejectedValueOnce(
		withObservedOrder("moyasar", conflict, {
			...purchase,
			incomplete: "capture copies disagree",
			incompleteKind: "gap",
		}),
	);
	await read();
	const row = () => t.orderRow() as unknown as OrderRecord;
	expect(readLedger(row().appliedOperations).discrepancy).toBeDefined();
	api.patch((invoice) => {
		const [attempt] = invoice.payments as Array<Record<string, unknown>>;
		if (!attempt) throw new Error("missing payment");
		attempt.status = "captured";
		attempt.captured = 500;
	});
	expect((await providerRead()).capturedAmountMinor).toBe(500);
	expect((await read()).status).toBe(200);
	if (!readLedger(row().appliedOperations).discrepancy)
		expect(row().capturedAmountMinor).toBeLessThanOrEqual(500);
});
