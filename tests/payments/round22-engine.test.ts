import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { deferred, makeInstance } from "./_harness";

const sar = (minor: number) => ({ currency: "SAR", amount: (minor / 100).toFixed(2) });
const refund = (
	state: "pending" | "succeeded" | "failed",
	amountMinor = 125,
): PaymentMoneyOperation => ({
	id: "receipt",
	kind: "refunded",
	state,
	currency: "SAR",
	amountMinor,
});

async function setup(booked = 500) {
	const t = await makeInstance();
	const created = await t.startCheckout({ orderReferenceId: "r22" });
	const id = String(created.body.providerOrderId);
	t.gateway.pay(id, booked);
	const p = t.providers.fake;
	if (!p?.fetchRefund) throw new Error("missing fixture provider");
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
	const read = () => post("reconcile");
	const fetch = vi.spyOn(p, "fetchOrder").mockResolvedValue(statement(booked));
	const detail = vi.spyOn(p, "fetchRefund");
	expect((await read()).status).toBe(200);
	const row = () => t.orderRow();
	const ledger = () => readLedger(String(row().appliedOperations));
	const scope = () => ledger().discrepancy?.captures?.[capId];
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
		const gen = scope()?.generation;
		if (!gen) throw new Error("capture range missing");
		return gen;
	};
	const decide = (amount: number, generation?: string) =>
		post("resolve-capture", {
			captureId: capId,
			capturedAmount: sar(amount),
			generation,
		});
	const decideRefund = (amount: number, generation?: string) =>
		post("resolve-refund", {
			refundId: "receipt",
			settledAmount: sar(amount),
			generation,
		});
	const refundState = () => {
		const entry = ledger().entries["fake:refunded:receipt"];
		return entry?.kind === "refunded" ? entry.money : undefined;
	};
	return {
		t,
		p,
		id,
		capId,
		post,
		read,
		fetch,
		detail,
		statement,
		row,
		ledger,
		freeze,
		scope,
		decide,
		decideRefund,
		refundState,
	};
}

it("lets the operator decide zero when zero is proven", async () => {
	const x = await setup();
	const generation = await x.freeze(0, 500);
	const result = await x.decide(0, generation);
	expect([result.status, x.row().capturedAmountMinor, !!x.scope()]).toEqual([200, 0, false]);
});

it("a bounded lift cannot auto-clear a corroborated capture", async () => {
	const x = await setup();
	const generation = await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({
		...x.statement(500),
		corroboratedCaptures: [x.capId],
		incomplete: "pagination limit",
		incompleteKind: "limit",
	});
	const result = await x.post("resolve-discrepancy", {
		generation: x.ledger().discrepancy?.generation,
		reason: "reviewed other holds",
	});
	expect(result.status).toBe(200);
	expect(x.scope()?.generation).toBe(generation);
});

it("a complete two-source confirmation at the booked floor clears the capture", async () => {
	const x = await setup();
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(500), corroboratedCaptures: [x.capId] });
	expect((await x.read()).status).toBe(200);
	expect([x.row().capturedAmountMinor, x.scope()]).toEqual([500, undefined]);
});

it("widens the operator's range when both sources now confirm more than the claim", async () => {
	const x = await setup();
	const generation = await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(1500), corroboratedCaptures: [x.capId] });
	await x.read();
	expect(x.row().capturedAmountMinor).toBe(500);
	expect(x.scope()?.claimedMinor).toBe(1500);
	expect(x.scope()?.generation).not.toBe(generation);
	expect((await x.decide(1000, generation)).status).toBe(409);
	expect((await x.decide(1500, x.scope()?.generation)).status).toBe(200);
});

it("a delayed invoice-only read cannot undo two-source confirmation at the lower capture", async () => {
	const x = await setup();
	const started = deferred(),
		release = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await release.promise;
		return x.statement(1000);
	});
	const stale = x.read();
	await started.promise;
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(500), corroboratedCaptures: [x.capId] });
	await x.read();
	expect(x.scope()).toBeUndefined();
	release.resolve();
	await stale;
	expect(x.row().capturedAmountMinor).toBe(500);
});

it("merchant deduplication preserves a capture increase to the same total after a correction", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement(900));
	await x.read();
	expect((await x.decide(600, await x.freeze(500, 1000))).status).toBe(200);
	x.fetch.mockResolvedValue(x.statement(1200));
	await x.read();
	expect((await x.decide(900, x.scope()?.generation)).status).toBe(200);
	const events = x.t
		.callbacksOf("onCaptured")
		.map((c) => c.ctx as { callbackId: string; event: { amountMinor: number } });
	expect(events.map((e) => e.event.amountMinor)).toEqual([500, 400, -300, 300]);
	expect(new Set(events.map((e) => e.callbackId)).size).toBe(events.length);
});

it("repeat verification of the exact opposite copies already decided does not refreeze", async () => {
	const x = await setup();
	x.detail.mockResolvedValue({ ...refund("succeeded"), order: x.statement(500, refund("failed")) });
	const verify = () => x.post("verify-refunds", { refundIds: ["receipt"] });
	await verify();
	expect((await x.decideRefund(125, x.refundState()?.generation)).status).toBe(200);
	expect(x.refundState()?.disputed).toBeUndefined();
	await verify();
	expect(x.refundState()?.disputed).toBeUndefined();
});

it("caps an attached capture only using conflicts denominated in its own currency", async () => {
	const x = await setup();
	const err = new PaymentProviderError("fake", "different currency", {
		order: x.statement(1000),
		captures: [
			{
				id: x.capId,
				currency: "KWD",
				observations: [
					{ source: "list", status: "paid", capturedMinor: 900 },
					{ source: "detail", status: "captured", capturedMinor: 600 },
				],
			},
		],
	});
	x.fetch.mockRejectedValueOnce(err);
	await x.read();
	expect(x.row().capturedAmountMinor).toBe(1000);
});

it("returns the refund already settled by an uncertain reply's attached order", async () => {
	const x = await setup();
	vi.spyOn(x.p, "refund").mockImplementation(async (id, args) => ({
		providerOrderId: id,
		refundId: "receipt",
		amountMinor: 125,
		state: "unknown",
		raw: {},
		order: x.statement(500, {
			...refund("succeeded"),
			requestKey: args.idempotencyKey,
		}),
	}));
	const body = { totalAmount: sar(125), merchantRefundId: "r22-refund" };
	const result = await x.post("refund", body);
	expect(readCommands(String(x.row().moneyCommands)).map((c) => c.state)).toEqual(["completed"]);
	expect(x.row().refundedAmountMinor).toBe(125);
	const retry = await x.post("refund", body);
	expect([result.status, retry.status, result.body.refundId]).toEqual([200, 200, "receipt"]);
});

it("retrying a partial decision cannot release an unreviewed increase", async () => {
	const x = await setup();
	x.detail.mockResolvedValue({
		...refund("succeeded", 25),
		order: x.statement(500, refund("pending", 125)),
	});
	const verify = () => x.post("verify-refunds", { refundIds: ["receipt"] });
	await verify();
	expect((await x.decideRefund(25)).status).toBe(200);
	expect(x.row().pendingRefundAmountMinor ?? 0).toBe(0);
	x.detail.mockResolvedValue({
		...refund("succeeded", 25),
		order: x.statement(500, refund("pending", 250)),
	});
	await verify();
	const before = x.row().pendingRefundAmountMinor;
	expect(Number(before)).toBeGreaterThan(0);
	await x.decideRefund(25);
	expect(x.row().pendingRefundAmountMinor).toBe(before);
});

it("a delayed copy of the reviewed capture conflict cannot invalidate its decision", async () => {
	const x = await setup();
	const gen = await x.freeze(500, 1000);
	const started = deferred(),
		release = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await release.promise;
		throw new PaymentProviderError("fake", "same copies", {
			captures: [
				{
					id: x.capId,
					currency: "SAR",
					observations: [
						{ source: "detail", status: "captured", capturedMinor: 500 },
						{ source: "list", status: "paid", capturedMinor: 1000 },
					],
				},
			],
		});
	});
	const delayed = x.read();
	await started.promise;
	expect((await x.decide(750, gen)).status).toBe(200);
	release.resolve();
	await delayed;
	expect([x.row().capturedAmountMinor, x.scope()]).toEqual([750, undefined]);
});

it("a capacity waiver uses only money the write actually books for other refunds", async () => {
	const x = await setup();
	const other = { ...refund("failed", 300), id: "sibling" };
	x.detail.mockResolvedValue(other);
	await x.post("verify-refunds", { refundIds: ["sibling"] });
	x.fetch.mockRejectedValueOnce(
		new PaymentProviderError("fake", "retained success", {
			discrepancy: true,
			evidence: [{ operation: refund("succeeded", 500), source: "detail" }],
		}),
	);
	await x.read();
	expect(x.ledger().discrepancy?.refundIds ?? []).toContain("receipt");
	x.fetch.mockResolvedValue(x.statement(500, { ...other, state: "succeeded" }));
	x.detail.mockImplementation(async (_order, id) =>
		id === "receipt" ? refund("succeeded", 200) : { ...other, state: "succeeded" },
	);
	await x.read();
	expect(x.row().refundedAmountMinor).toBe(200);
	expect(x.ledger().discrepancy?.refundIds ?? []).toContain("receipt");
});

for (const seed of [1, 2, 3, 4, 5, 6]) {
	it(`competing refund decisions and webhook growth, seed ${seed}`, async () => {
		const x = await setup(2000);
		const original = 100 + 7 * seed;
		const claim = original + 11 * seed;
		x.fetch.mockResolvedValue({
			...x.statement(2000, { ...refund("pending", original), disputed: true }),
			incomplete: "conflict",
			incompleteKind: "gap",
		});
		await x.read();
		const old = x.refundState()?.generation;
		const latest = refund(seed % 2 ? "pending" : "succeeded", claim);
		x.detail.mockResolvedValue(latest);
		x.fetch.mockResolvedValue(x.statement(2000, latest));
		const delivery = () => x.t.webhook({ type: "refund", orderId: x.id, refundId: "receipt" });
		expect((await delivery()).status).toBe(200);
		const generation = x.refundState()?.generation;
		expect(generation).toBeTruthy();
		expect(generation).not.toBe(old);
		expect(x.row().pendingRefundAmountMinor).toBe(claim);
		expect((await x.decideRefund(original, old)).status).toBe(409);
		const amounts = seed % 2 ? [seed, claim] : [claim, seed];
		const results = await Promise.all(amounts.map((amount) => x.decideRefund(amount, generation)));
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		const winner = amounts[results.findIndex((r) => r.status === 200)];
		if (winner === undefined) throw new Error("expected one winning decision");
		expect((await x.decideRefund(winner, generation)).body.refund).toBe("unchanged");
		expect(x.row().refundedAmountMinor).toBe(winner);
		expect(x.ledger().refundDecisions).toHaveLength(1);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it(`capture decisions racing a read and HTTP retries, seed ${seed}`, async () => {
		const x = await setup(500);
		const gen = await x.freeze(500, 1000);
		const start = deferred(),
			finish = deferred();
		x.fetch.mockImplementationOnce(async () => {
			start.resolve();
			await finish.promise;
			return x.statement(1000);
		});
		const delayed = x.read();
		await start.promise;
		const amounts = seed % 2 ? [600 + seed, 900 - seed] : [900 - seed, 600 + seed];
		const results = await Promise.all(amounts.map((amount) => x.decide(amount, gen)));
		finish.resolve();
		await delayed;
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		const winner = amounts[results.findIndex((r) => r.status === 200)];
		if (winner === undefined) throw new Error("expected one winning decision");
		expect((await x.decide(winner, gen)).body.capture).toBe("unchanged");
		expect(x.row().capturedAmountMinor).toBe(winner);
		expect(x.ledger().captureDecisions).toHaveLength(1);
	});
}

it("books the proven capture from a typed conflict whose read has no attached order", async () => {
	const x = await setup(0);
	await x.freeze(500, 1000);
	expect(x.scope()?.provenMinor).toBe(500);
	expect(x.row().capturedAmountMinor).toBe(500);
});

it("returns the completed cancel when the failed follow-up carried its settlement", async () => {
	const t = await makeInstance();
	const created = await t.startCheckout({ orderReferenceId: "r22-cancel" });
	const id = String(created.body.providerOrderId);
	const p = t.providers.fake;
	if (!p?.cancelCheckout) throw new Error("missing cancel");
	vi.spyOn(p, "cancelCheckout").mockImplementation(async () => {
		t.gateway.setStatus(id, "canceled");
		return { providerOrderId: id, status: "canceled", raw: {} };
	});
	vi.spyOn(p, "fetchOrder").mockImplementation(async () => {
		throw new PaymentProviderError("fake", "secondary lookup timed out", {
			order: t.gateway.snapshot(id),
		});
	});
	const result = await t.http("POST", `/gcc-payments/admin/orders/${id}/cancel`, {
		body: { reason: "requested" },
		headers: t.adminHeaders,
	});
	expect(readCommands(String(t.orderRow().moneyCommands)).map((c) => c.state)).toEqual([
		"completed",
	]);
	expect([result.status, result.body.status]).toEqual([200, "canceled"]);
});

it("an unusable refund-detail attachment cannot authorize release through omission", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement(500, refund("pending")));
	await x.read();
	x.fetch.mockResolvedValue(x.statement(500));
	x.detail.mockResolvedValue({
		...refund("pending", 0),
		state: "unknown",
		order: { ...x.statement(500), totalAmount: { currency: "SAR", amount: "999.00" } },
	});
	await x.read();
	await x.decideRefund(0, x.refundState()?.omitted?.generation);
	expect([x.row().refundedAmountMinor, x.row().pendingRefundAmountMinor]).toEqual([0, 125]);
});

it("a corroborated floor cannot clear a conflicting capture reported by a sibling read in the same pass", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement(500, refund("pending")));
	await x.read();
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({
		...x.statement(500, refund("pending")),
		corroboratedCaptures: [x.capId],
	});
	x.detail.mockResolvedValue({ ...refund("pending"), order: x.statement(1000, refund("pending")) });
	await x.read();
	expect(x.row().capturedAmountMinor).toBe(500);
	expect(x.scope()).toBeDefined();
});

it("exposes the review token for a blocking refund even when its floor equals its claim", async () => {
	const x = await setup();
	x.detail.mockResolvedValue(refund("succeeded"));
	await x.post("verify-refunds", { refundIds: ["receipt"] });
	x.detail.mockResolvedValue(refund("failed"));
	await x.post("verify-refunds", { refundIds: ["receipt"] });
	expect(x.refundState()?.disputed).toBe(true);
	const view = await x.t.http("GET", `/gcc-payments/admin/orders/${x.id}`, {
		headers: x.t.adminHeaders,
	});
	expect(view.body.openRefunds).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				refundId: "receipt",
				reservedMinor: 0,
				generation: x.refundState()?.generation,
			}),
		]),
	);
});

it("a refund reply with opposite finals answers the refund state it booked", async () => {
	const x = await setup();
	vi.spyOn(x.p, "refund").mockImplementation(async (id, args) => ({
		providerOrderId: id,
		refundId: "receipt",
		state: "succeeded",
		amountMinor: 125,
		raw: {},
		operations: [{ ...refund("succeeded"), requestKey: args.idempotencyKey }],
		order: x.statement(500, { ...refund("failed"), requestKey: args.idempotencyKey }),
	}));
	const result = await x.post("refund", { totalAmount: sar(125), merchantRefundId: "r22-reply" });
	expect(x.refundState()?.disputed).toBe(true);
	expect([x.row().refundedAmountMinor, x.row().pendingRefundAmountMinor]).toEqual([0, 125]);
	expect(result.body.state).not.toBe("succeeded");
});
