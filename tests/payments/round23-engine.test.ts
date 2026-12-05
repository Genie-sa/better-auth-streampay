import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { deferred, makeInstance } from "./_harness";

const sar = (minor: number) => ({ currency: "SAR" as const, amount: (minor / 100).toFixed(2) });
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
	const created = await t.startCheckout({ orderReferenceId: "r23" });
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

it("a failed read's attached order keeps the original capture revision", async () => {
	const x = await setup();
	const started = deferred(),
		finish = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await finish.promise;
		throw new PaymentProviderError("fake", "secondary lookup failed", { order: x.statement(1000) });
	});
	const delayed = x.read();
	await started.promise;
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(500), corroboratedCaptures: [x.capId] });
	expect((await x.read()).status).toBe(200);
	expect(x.scope()).toBeUndefined();
	finish.resolve();
	await delayed;
	expect(x.row().capturedAmountMinor).toBe(500);
});

it("an explicit refund verification keeps the capture revision it read under", async () => {
	const x = await setup();
	const started = deferred(),
		finish = deferred();
	x.detail.mockImplementationOnce(async () => {
		started.resolve();
		await finish.promise;
		return { ...refund("succeeded"), order: x.statement(1000, refund("succeeded")) };
	});
	const delayed = x.post("verify-refunds", { refundIds: ["receipt"] });
	await started.promise;
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(500), corroboratedCaptures: [x.capId] });
	expect((await x.read()).status).toBe(200);
	finish.resolve();
	expect((await delayed).status).toBe(200);
	expect([x.row().refundedAmountMinor, x.row().capturedAmountMinor]).toEqual([125, 500]);
});

it("a confirmation started before a widening cannot clear the wider capture", async () => {
	const x = await setup();
	await x.freeze(500, 1000);
	const started = deferred(),
		finish = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await finish.promise;
		return { ...x.statement(500), corroboratedCaptures: [x.capId] };
	});
	const delayed = x.read();
	await started.promise;
	x.fetch.mockResolvedValue(x.statement(1500));
	await x.read();
	expect(x.scope()?.claimedMinor).toBe(1500);
	finish.resolve();
	await delayed;
	expect(x.scope()?.claimedMinor).toBe(1500);
});

it("a lower bound cannot come from a read of a previously decided dispute", async () => {
	const x = await setup();
	const original = await x.freeze(500, 1000);
	const started = deferred(),
		finish = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await finish.promise;
		return { ...x.statement(200), corroboratedCaptures: [x.capId] };
	});
	const delayed = x.read();
	await started.promise;
	expect((await x.decide(500, original)).status).toBe(200);
	await x.freeze(500, 1500);
	x.fetch.mockResolvedValue(x.statement(500));
	finish.resolve();
	await delayed;
	expect(x.scope()?.provenMinor).toBe(500);
});

it("an unusable detail attachment prevents capture confirmation", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement(500, refund("pending")));
	await x.read();
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({
		...x.statement(500, refund("pending")),
		corroboratedCaptures: [x.capId],
	});
	x.detail.mockResolvedValue({
		...refund("pending"),
		order: { ...x.statement(500), totalAmount: sar(9999) },
	});
	await x.read();
	expect(x.ledger().incompleteRead).toBeDefined();
	expect(x.scope()).toBeDefined();
});

it("an explicit zero corroborated by both sources lowers the proven amount to zero", async () => {
	const x = await setup();
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(0), corroboratedCaptures: [x.capId] });
	expect((await x.read()).status).toBe(200);
	expect(x.scope()?.provenMinor).toBe(0);
	expect((await x.decide(0, x.scope()?.generation)).status).toBe(200);
});

it("a sibling explicitly reporting zero cannot corroborate a positive capture", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement(500, refund("pending")));
	await x.read();
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({
		...x.statement(500, refund("pending")),
		corroboratedCaptures: [x.capId],
	});
	x.detail.mockResolvedValue({ ...refund("pending"), order: x.statement(0, refund("pending")) });
	await x.read();
	expect(x.scope()).toBeDefined();
});

it("a named detail read books an unattached conflict's proven capture", async () => {
	const x = await setup(0);
	x.detail.mockRejectedValueOnce(
		new PaymentProviderError("fake", "capture copies", {
			scope: "order",
			captures: [
				{
					id: x.capId,
					currency: "SAR",
					observations: [
						{ source: "list", status: "paid", capturedMinor: 1000 },
						{ source: "detail", status: "captured", capturedMinor: 500 },
					],
				},
			],
		}),
	);
	await x.post("verify-refunds", { refundIds: ["receipt"] });
	expect(x.scope()?.provenMinor).toBe(500);
	expect(x.row().capturedAmountMinor).toBe(500);
});

it("a fresh unanimous positive observation lowers the operator's bound without booking a correction", async () => {
	const x = await setup();
	const old = await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(250), corroboratedCaptures: [x.capId] });
	expect((await x.read()).status).toBe(200);
	expect([x.row().capturedAmountMinor, x.scope()?.provenMinor]).toEqual([500, 250]);
	expect((await x.decide(250, old)).status).toBe(409);
	expect((await x.decide(250, x.scope()?.generation)).status).toBe(200);
});

it("an exact partial-extension retry cannot consume a larger claim retained only on the block", async () => {
	const x = await setup();
	const verify = (claim: number) => {
		x.detail.mockResolvedValue({
			...refund("succeeded", 25),
			order: x.statement(500, refund("pending", claim)),
		});
		return x.post("verify-refunds", { refundIds: ["receipt"] });
	};
	await verify(125);
	expect((await x.decideRefund(25)).status).toBe(200);
	await verify(250);
	const token = x.refundState()?.generation;
	expect(token).toBeTruthy();
	expect((await x.decideRefund(25, token)).status).toBe(200);
	expect(x.refundState()?.decision?.coveredMinor).toBe(250);
	x.fetch.mockRejectedValueOnce(
		new PaymentProviderError("fake", "later rejected observation", {
			discrepancy: true,
			evidence: [{ operation: refund("pending", 400), source: "list" }],
		}),
	);
	await x.read();
	expect(x.ledger().discrepancy?.refundIds).toContain("receipt");
	await x.decideRefund(25, token);
	const covered = x.refundState()?.decision?.coveredMinor;
	x.fetch.mockResolvedValue(x.statement(500, refund("pending", 400)));
	x.detail.mockResolvedValue(refund("succeeded", 25));
	expect((await x.read()).status).toBe(200);
	expect([covered, x.row().pendingRefundAmountMinor]).toEqual([250, 150]);
});

it("an unusable first-pass observation survives replanning as a bar to refund omission", async () => {
	const x = await setup();
	x.fetch.mockResolvedValue(x.statement(500, refund("pending")));
	await x.read();
	expect(x.row().pendingRefundAmountMinor).toBe(125);
	const started = deferred(),
		finish = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await finish.promise;
		return x.statement(500);
	});
	const delayed = x.read();
	await started.promise;
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue(x.statement(500));
	const unknown = { ...refund("pending", 0), state: "unknown" as const };
	x.detail
		.mockResolvedValueOnce({ ...unknown, order: { ...x.statement(500), totalAmount: sar(9999) } })
		.mockResolvedValue(unknown);
	finish.resolve();
	await delayed;
	expect(x.detail.mock.calls.length).toBeGreaterThanOrEqual(2);
	await x.decideRefund(0, x.refundState()?.omitted?.generation);
	expect(x.row().pendingRefundAmountMinor).toBe(125);
});

it("an explicit refund verification cannot reopen a decision with a stale typed conflict", async () => {
	const x = await setup();
	const gen = await x.freeze(500, 1000);
	const started = deferred(),
		finish = deferred();
	x.detail.mockImplementationOnce(async () => {
		started.resolve();
		await finish.promise;
		throw new PaymentProviderError("fake", "older copies", {
			scope: "order",
			captures: [
				{
					id: x.capId,
					currency: "SAR",
					observations: [
						{ source: "list", status: "paid", capturedMinor: 1200 },
						{ source: "detail", status: "captured", capturedMinor: 400 },
					],
				},
			],
		});
	});
	const delayed = x.post("verify-refunds", { refundIds: ["receipt"] });
	await started.promise;
	expect((await x.decide(750, gen)).status).toBe(200);
	finish.resolve();
	await delayed;
	expect(x.scope()).toBeUndefined();
});

it("a fresh material lower conflict reopens a decision and a reviewed conflict leaves it settled", async () => {
	const x = await setup();
	expect((await x.decide(700, await x.freeze(500, 1000))).status).toBe(200);
	await x.freeze(300, 900);
	expect(x.row().capturedAmountMinor).toBe(700);
	expect((await x.decide(400, x.scope()?.generation)).status).toBe(200);
	x.fetch.mockResolvedValue(x.statement(900));
	await x.read();
	expect(x.scope()).toBeUndefined();
	expect(x.row().capturedAmountMinor).toBe(400);
});

it("a thrown refund reply returns the saved settlement its attachment proved", async () => {
	const x = await setup();
	vi.spyOn(x.p, "refund").mockImplementation(async (_id, args) => {
		throw new PaymentProviderError("fake", "follow-up read failed", {
			order: x.statement(500, { ...refund("succeeded"), requestKey: args.idempotencyKey }),
		});
	});
	const body = { totalAmount: sar(125), merchantRefundId: "attached-error" };
	const first = await x.post("refund", body);
	expect(readCommands(String(x.row().moneyCommands)).map((command) => command.state)).toEqual([
		"completed",
	]);
	const again = await x.post("refund", body);
	expect(x.row().refundedAmountMinor).toBe(125);
	expect(again.status).toBe(200);
	expect([first.status, first.body.refundId]).toEqual([200, "receipt"]);
});

it("a capture decision protects a refund still in flight before its native operation exists", async () => {
	const x = await setup();
	const started = deferred(),
		finish = deferred();
	vi.spyOn(x.p, "refund").mockImplementation(async (id, args) => {
		started.resolve();
		await finish.promise;
		return {
			providerOrderId: id,
			refundId: "receipt",
			state: "succeeded",
			amountMinor: 400,
			raw: {},
			operations: [{ ...refund("succeeded", 400), requestKey: args.idempotencyKey }],
		};
	});
	const payment = x.post("refund", { totalAmount: sar(400), merchantRefundId: "in-flight" });
	await started.promise;
	const gen = await x.freeze(0, 500);
	const rejected = await x.decide(0, gen);
	finish.resolve();
	const result = await payment;
	expect([
		rejected.status,
		result.status,
		x.row().capturedAmountMinor,
		x.row().refundedAmountMinor,
	]).toEqual([400, 200, 500, 400]);
});
