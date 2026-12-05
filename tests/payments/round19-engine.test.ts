import { expect, it, vi } from "vitest";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../src/payments/core/types";
import { readLedger } from "../../src/payments/plugins/ledger";
import type { OrderRecord } from "../../src/payments/plugins/order";
import { reconcileOrder } from "../../src/payments/plugins/reconcile";
import { makeInstance, settledCheckout } from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { tapApi } from "./_tap-api";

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
	return { t, row, ledger, statement, fetch, detail, pass, delayPass, post };
}

it("a read started before the dispute cannot release its reservation", async () => {
	const x = await setup();
	const failed = refund(125, "failed");
	const finish = await x.delayPass(x.statement(failed));
	x.fetch.mockResolvedValue(x.statement({ ...refund(125, "pending"), disputed: true }));
	x.detail.mockResolvedValue(failed);
	await x.pass();
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	await finish();
	expect(x.row().pendingRefundAmountMinor).toBe(125);
});

it("a read planned before the first booking cannot clear a later unshown hold", async () => {
	const x = await setup();
	const empty = x.statement();
	const finish = await x.delayPass(empty);
	x.fetch.mockResolvedValueOnce(x.statement(refund(125))).mockResolvedValue(empty);
	await x.pass();
	await x.pass();
	const held = x.ledger().discrepancy;
	expect(held?.unshown?.refundIds).toEqual(["receipt"]);
	await finish();
	expect(x.ledger().discrepancy?.generation).toBe(held?.generation);
});

it("an older read need only show the amount booked when it started", async () => {
	const x = await setup();
	const partial = x.statement(refund(125));
	x.fetch.mockResolvedValueOnce(partial);
	await x.pass();
	const finish = await x.delayPass(partial);
	x.fetch.mockResolvedValue(x.statement(refund(250)));
	await x.pass();
	let raisedDuringReplan = false;
	x.fetch.mockImplementation(async () => {
		raisedDuringReplan = x.ledger().discrepancy?.unshown !== undefined;
		return x.statement(refund(250));
	});
	await finish();
	expect(x.row().refundedAmountMinor).toBe(250);
	expect(raisedDuringReplan).toBe(false);
	expect(x.ledger().discrepancy?.unshown).toBeUndefined();
});

it("a previous exact settlement cannot waive a new larger disputed success", async () => {
	const x = await setup();
	x.fetch.mockResolvedValueOnce(x.statement(refund(125, "pending")));
	await x.pass();
	x.fetch.mockResolvedValueOnce(x.statement(refund(50)));
	x.detail.mockResolvedValue(refund(50));
	await x.pass();
	const decision = await x.post("resolve-refund", {
		refundId: "receipt",
		settledAmount: { amount: "0.50", currency: "SAR" },
	});
	expect(decision.status).toBe(200);
	expect(x.row().refundedAmountMinor).toBe(50);
	expect(x.row().pendingRefundAmountMinor).toBe(0);
	x.fetch.mockResolvedValue(x.statement({ ...refund(200, "pending"), disputed: true }));
	await x.pass();
	expect(x.row().refundedAmountMinor + (x.row().pendingRefundAmountMinor ?? 0)).toBe(200);
});

it("a rejected verification keeps discovery due for an incomplete attached order", async () => {
	const x = await setup();
	x.detail.mockResolvedValue({
		...refund(999_999),
		order: { ...x.statement(), incomplete: "history limit", incompleteKind: "limit" },
	});
	const result = await x.post("verify-refunds", { refundIds: ["receipt"] });
	expect(result.status).toBe(409);
	expect(x.ledger().discrepancy?.refundIds).toContain("receipt");
	expect(x.ledger().incompleteRead).toBeDefined();
});

it("malformed same-identity detail is unreadable in the verification audit", async () => {
	const x = await setup();
	x.detail.mockResolvedValue(refund(-1));
	const result = await x.post("verify-refunds", { refundIds: ["receipt"] });
	expect(result.status).toBe(200);
	expect(result.body.refunds).toEqual([expect.objectContaining({ outcome: "unreadable" })]);
});

it("a fresh complete read clears the same hold when the booked refund returns", async () => {
	const x = await setup();
	x.fetch.mockResolvedValueOnce(x.statement(refund(125))).mockResolvedValueOnce(x.statement());
	await x.pass();
	await x.pass();
	expect(x.ledger().discrepancy?.unshown?.refundIds).toEqual(["receipt"]);
	x.fetch.mockResolvedValue(x.statement(refund(125)));
	await x.pass();
	expect(x.ledger().discrepancy).toBeUndefined();
	expect(x.row().refundedAmountMinor).toBe(125);
});

it("a fresh consistent failure keeps a previously disputed reservation until the operator decides", async () => {
	const x = await setup();
	const failed = refund(125, "failed");
	x.detail.mockResolvedValue(failed);
	x.fetch.mockResolvedValueOnce(x.statement({ ...refund(125, "pending"), disputed: true }));
	await x.pass();
	x.fetch.mockResolvedValue(x.statement(failed));
	await x.pass();
	// Round 21 (freeze and decide) changed this expectation: a consistent read no longer releases a
	// disputed reservation (it used to reach 0 here). The dispute stays frozen until an operator
	// decides it on its current generation.
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	const entry = x.ledger().entries["fake:refunded:receipt"];
	const generation = entry?.kind === "refunded" ? entry.money?.generation : undefined;
	const decision = await x.post("resolve-refund", {
		refundId: "receipt",
		settledAmount: { amount: "0.00", currency: "SAR" },
		generation,
	});
	expect(decision.status).toBe(200);
	expect(x.row().pendingRefundAmountMinor).toBe(0);
});

it("acknowledging 125 leaves a later increase on the same native ID subject to checking", async () => {
	const x = await setup();
	x.fetch.mockResolvedValueOnce(x.statement(refund(125))).mockResolvedValue(x.statement());
	await x.pass();
	await x.pass();
	const generation = x.ledger().discrepancy?.generation;
	expect(generation).toBeDefined();
	const lift = await x.post("resolve-discrepancy", { generation, reason: "verified 125" });
	expect(lift.status).toBe(200);
	x.fetch.mockResolvedValueOnce(x.statement(refund(250))).mockResolvedValue(x.statement());
	await x.pass();
	await x.pass();
	expect(x.row().refundedAmountMinor).toBe(250);
	expect(x.ledger().discrepancy?.unshown?.refundIds ?? []).toContain("receipt");
});

it("an invoice-level contradiction before ID lookup leaves a usable operator exit", async () => {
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
	expect((await t.startCheckout({ provider: "moyasar", orderReferenceId: "r19" })).status).toBe(
		200,
	);
	const id = api.lastId();
	const route = (action: string, body: Record<string, unknown>) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	api.show("invoice-paid");
	api.patch((invoice) => {
		invoice.payments = [];
	});
	const checked = await route("verify-refunds", { refundIds: ["mistyped"] });
	expect(checked.status).toBe(200);
	const block = readLedger((t.orderRow() as unknown as OrderRecord).appliedOperations).discrepancy;
	expect(block).toBeDefined();
	api.show("invoice-paid");
	const after = await route("resolve-discrepancy", {
		generation: block?.generation,
		reason: "corrected invoice confirmed",
	});
	expect(after.status).toBe(200);
});

it("a pending report after conflicting finals cannot release money using an old failure", async () => {
	const x = await setup();
	const pending = refund(125, "pending");
	x.fetch.mockResolvedValueOnce(x.statement({ ...pending, disputed: true }));
	x.detail.mockResolvedValueOnce(refund(125, "failed"));
	await x.pass();
	x.detail.mockResolvedValue(pending);
	x.fetch.mockResolvedValue(x.statement(pending));
	await x.pass();
	expect(x.row().pendingRefundAmountMinor).toBe(125);
});

it("verification respects the checkout identity on the invoice supplying the named detail", async () => {
	const x = await setup();
	const paid = refund(125);
	x.detail.mockResolvedValue({
		...paid,
		order: { ...x.statement(paid), requestKey: "unrelated-checkout" },
	});
	await x.post("verify-refunds", { refundIds: ["receipt"] });
	expect(x.ledger().incompleteRead).toBeDefined();
	expect(x.row().refundedAmountMinor).toBe(0);
});

it("merchants subscribed to refund callbacks receive the restored settled total", async () => {
	const x = await setup();
	const paid = refund(125);
	x.detail.mockResolvedValue(paid);
	x.fetch.mockResolvedValueOnce(x.statement(paid));
	await x.post("reconcile", {});
	x.fetch.mockResolvedValueOnce(x.statement({ ...refund(125, "pending"), disputed: true }));
	await x.post("reconcile", {});
	x.fetch.mockResolvedValue(x.statement(paid));
	await x.post("reconcile", {});
	expect(x.row().refundedAmountMinor).toBe(125);
	const last = x.t.callbacks
		.filter((event) => ["onRefunded", "onRefundFailed", "onRefundPending"].includes(event.type))
		.at(-1);
	expect(last?.ctx.totals).toMatchObject({ refundedAmountMinor: 125 });
});

it("a pending Tap list item absent from every later read has a supported resolution", async () => {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { currency: "SAR", amount: "10.50" },
				description: "fixture",
				customer: { email: "customer@example.invalid", name: "Fixture" },
			}),
		},
	});
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "r19" })).status).toBe(200);
	api.show("charge-captured-sar");
	api.refundOnProvider(0.2);
	const post = (action: string, body = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/${action}`, {
			headers: t.adminHeaders,
			body,
		});
	const list = api.provider.client.listRefunds.bind(api.provider.client);
	const missing = "re_TS00A0000000000Fake0000000";
	vi.spyOn(api.provider.client, "listRefunds").mockImplementationOnce(async (args) => {
		const page = await list(args);
		const first = page.refunds[0];
		if (!first) throw new Error("fixture needs one settled receipt");
		return {
			...page,
			refunds: [...page.refunds, { ...first, id: missing, amount: 0.1, status: "PENDING" }],
		};
	});
	expect((await post("reconcile")).status).toBe(200);
	expect((await post("reconcile")).status).toBe(200);
	const row = t.orderRow() as unknown as OrderRecord;
	if (!row.pendingRefundAmountMinor) return;
	const resolution = await post("resolve-refund", {
		refundId: missing,
		settledAmount: { amount: "0.00", currency: "SAR" },
	});
	expect(resolution.status).toBe(200);
});

it("a lift that finds a different missing ID records it under a new generation", async () => {
	const x = await setup();
	const a = refund(125);
	const b = { ...refund(75), id: "sibling" };
	const both = x.statement(a);
	both.operations = [...(both.operations ?? []), b];
	both.refundedAmountMinor = 200;
	x.fetch.mockResolvedValueOnce(both).mockResolvedValue(x.statement(b));
	await x.pass();
	await x.pass();
	const held = x.ledger().discrepancy;
	expect(held?.unshown?.refundIds).toEqual(["receipt"]);
	x.fetch.mockResolvedValue(x.statement());
	expect(
		(
			await x.post("resolve-discrepancy", {
				generation: held?.generation,
				reason: "checked receipt",
			})
		).status,
	).toBe(200);
	const next = x.ledger().discrepancy;
	expect(next?.generation).not.toBe(held?.generation);
	expect(next?.unshown?.refundIds).toEqual(["sibling"]);
});
