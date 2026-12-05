/**
 * Round 22, Neon docs/DX review important 1: `resolve-capture` never answers 500. Its decidable range
 * starts at the larger of the proven amount and what the order's refunds need from the capture; when
 * no amount fits, the view says so and the decision answers a typed 409. Every operator decision
 * turns a balance-invariant failure into 409 `BALANCE_INVARIANT` and changes nothing.
 */
import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../src/payments/core/types";
import { readLedger, writeLedger } from "../../src/payments/plugins/ledger";
import { makeInstance } from "./_harness";

const sar = (minor: number) => ({ currency: "SAR", amount: (minor / 100).toFixed(2) });
const refund = (
	state: "pending" | "succeeded" | "failed",
	amountMinor: number,
): PaymentMoneyOperation => ({
	id: "receipt",
	kind: "refunded",
	state,
	currency: "SAR",
	amountMinor,
});

async function setup(booked = 500) {
	const t = await makeInstance();
	const created = await t.startCheckout({ orderReferenceId: "r22-neon" });
	const id = String(created.body.providerOrderId);
	t.gateway.pay(id, booked);
	const p = t.providers.fake;
	if (!p) throw new Error("missing fixture provider");
	const base = t.gateway.snapshot(id);
	const capId = `pay_${id}`;
	const statement = (gross: number, r?: PaymentMoneyOperation): PaymentOrderState => ({
		...base,
		capturedAmountMinor: gross,
		refundedAmountMinor: r?.state === "succeeded" ? r.amountMinor : 0,
		operations: [
			{ kind: "captured", id: capId, currency: "SAR", amountMinor: gross },
			...(r ? [r] : []),
		],
	});
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	const view = async () =>
		(await t.http("GET", `/gcc-payments/admin/orders/${id}`, { headers: t.adminHeaders }))
			.body as Record<string, unknown> & {
			discrepancy?: { captures?: Record<string, Record<string, unknown>> } | null;
		};
	const fetch = vi.spyOn(p, "fetchOrder").mockResolvedValue(statement(booked));
	const read = () => post("reconcile");
	expect((await read()).status).toBe(200);
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	const freeze = async (low: number, high: number) => {
		fetch.mockRejectedValueOnce(
			new PaymentProviderError("fake", "capture copies disagree", {
				scope: "order",
				captures: [
					{
						id: capId,
						currency: "SAR",
						observations: [
							{ source: "list", status: "paid", capturedMinor: high },
							{ source: "detail", status: "captured", capturedMinor: low },
						],
					},
				],
			}),
		);
		await read();
		const generation = ledger().discrepancy?.captures?.[capId]?.generation;
		if (!generation) throw new Error("capture range missing");
		return generation;
	};
	const decide = (amount: number, generation?: string) =>
		post("resolve-capture", { captureId: capId, capturedAmount: sar(amount), generation });
	return { t, id, capId, statement, post, view, fetch, read, ledger, freeze, decide };
}

it("starts the decidable range at what the order's refunds need from the capture", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement(500, refund("succeeded", 300)));
	await x.read();
	expect(x.t.orderRow().refundedAmountMinor).toBe(300);
	const generation = await x.freeze(0, 500);
	const scope = (await x.view()).discrepancy?.captures?.[x.capId];
	expect(scope).toMatchObject({
		provenMinor: 0,
		claimedMinor: 500,
		refundFloorMinor: 300,
		decidable: { fromMinor: 300, toMinor: 500 },
	});
	const below = await x.decide(200, generation);
	expect([below.status, below.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	expect(String(below.body.message)).toContain("refunds need");
	const decided = await x.decide(300, generation);
	expect(decided.status).toBe(200);
	expect(x.t.orderRow().capturedAmountMinor).toBe(300);
});

// Rewritten in round 26 (engine blocker 3): the 409 now needs a floor an operator can release.
// Rewritten again in round 27 (engine blocker 6): a refund the provider itself still shows pending is
// not a hold an operator can release (resolving it at zero, or partially, leaves the reservation until
// the provider settles it). So, like a settled refund, it leaves the floor-preserving rejection at the
// full 400 reservation rather than a 409 that asks for a release no action can make. Holds an operator
// can release (a pending command, a disputed or omitted refund) still answer 409 with
// `releasableMinor`: see round27-engine.test.ts and round27-floors.test.ts.
it("offers the floor-preserving rejection, never 500, when a refund pending at the provider exceeds every claim", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement(500, refund("pending", 400)));
	await x.read();
	const generation = await x.freeze(100, 300);
	const range = x.ledger().discrepancy?.captures?.[x.capId];
	const claimed = range?.claimedMinor ?? 0;
	const scope = (await x.view()).discrepancy?.captures?.[x.capId];
	// The order keeps its earlier booking of 500 while the copies claim at most 300.
	expect([range?.provenMinor, claimed, x.t.orderRow().capturedAmountMinor]).toEqual([
		100, 300, 500,
	]);
	expect(scope).toMatchObject({
		refundFloorMinor: 400,
		decidable: null,
		rejectable: { fromMinor: 400, toMinor: 400 },
	});
	expect(scope?.shortfallMinor).toBeUndefined();
	expect(scope?.releasableMinor).toBeUndefined();
	const before = x.t.orderRow().appliedOperations;
	const refused = await x.decide(claimed, generation);
	expect([refused.status, refused.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	expect(String(refused.body.message)).toContain("still open at the provider");
	expect(x.t.orderRow().appliedOperations).toBe(before);
	const decided = await x.decide(400, generation);
	expect(decided.status).toBe(200);
	expect(x.t.orderRow().capturedAmountMinor).toBe(400);
	expect(x.ledger().captureDecisions?.at(-1)).toMatchObject({
		rejectedEvidence: true,
		refundFloorMinor: 400,
		rejectedMinor: [100, 300],
	});
});

// Round 26, engine blocker 3: settled refunds above every claim leave the floor-preserving rejection.
it("offers the floor-preserving rejection when settled refunds exceed every claim", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement(500, refund("succeeded", 400)));
	await x.read();
	const generation = await x.freeze(100, 300);
	const scope = (await x.view()).discrepancy?.captures?.[x.capId];
	expect(scope).toMatchObject({
		refundFloorMinor: 400,
		decidable: null,
		rejectable: { fromMinor: 400, toMinor: 400 },
	});
	expect(scope?.shortfallMinor).toBeUndefined();
	const claimed = await x.decide(300, generation);
	expect([claimed.status, claimed.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	const decided = await x.decide(400, generation);
	expect(decided.status).toBe(200);
	expect(x.t.orderRow().capturedAmountMinor).toBe(400);
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.ledger().captureDecisions?.at(-1)).toMatchObject({
		rejectedEvidence: true,
		refundFloorMinor: 400,
	});
});

it("turns a balance-invariant failure inside an operator decision into 409 BALANCE_INVARIANT, changing nothing", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue({
		...x.statement(500, { ...refund("pending", 400), disputed: true }),
		incomplete: "conflict",
		incompleteKind: "gap",
	});
	await x.read();
	const entry = x.ledger().entries["fake:refunded:receipt"];
	const generation = entry?.kind === "refunded" ? entry.money?.generation : undefined;
	expect(entry?.kind === "refunded" && entry.money?.disputed).toBe(true);
	// A stored row whose capture is below the refund's claim (written by hand here: no supported
	// path reaches it), so the decision's own write fails the balance check.
	const ledger = x.ledger();
	const capture = ledger.entries[`fake:captured:${x.capId}`];
	if (capture?.kind !== "captured") throw new Error("capture entry missing");
	capture.amountMinor = 300;
	const row = x.t.orderRow();
	row.appliedOperations = writeLedger(ledger);
	const before = row.appliedOperations;
	const result = await x.post("resolve-refund", {
		refundId: "receipt",
		settledAmount: sar(400),
		generation,
	});
	expect([result.status, result.body.code]).toEqual([409, "BALANCE_INVARIANT"]);
	expect(x.t.orderRow().appliedOperations).toBe(before);
});
