import { describe, expect, it, vi } from "vitest";
import { PaymentProviderError, withObservedOrder } from "../../../src/payments/core/errors";
import type {
	PaymentAdminOrder,
	PaymentMoneyOperation,
	PaymentOrderDisputedCapture,
	PaymentOrderState,
} from "../../../src/payments/core/types";
import { fixedClaimedRefundMinor } from "../../../src/payments/plugins/attribution";
import {
	type CaptureDecisionScope,
	captureBelowRefundsMessage,
	decidableCapture,
} from "../../../src/payments/plugins/capture-command";
import { commitEvidence, evidencePlan } from "../../../src/payments/plugins/commit";
import { readLedger, writeLedger } from "../../../src/payments/plugins/ledger";
import { type OrderRecord, refundableMinor } from "../../../src/payments/plugins/order";
import { reconcileOrder } from "../../../src/payments/plugins/reconcile";
import { scheduleFields } from "../../../src/payments/plugins/schedule";
import { moyasarConflictingReads } from "../../../src/payments/providers/moyasar/adapter";
import {
	type AdminAction,
	captureConflict,
	deferred,
	disputeCapture,
	lostRefundCommand,
	makeInstance,
	type PaidOrder,
	paidOrder,
	sar,
	silentLogger,
} from "../_harness";
import { moyasarOrder } from "../_moyasar-api";
import { invoiceFixture } from "../providers/moyasar/helpers";

const receipt = (
	state: NonNullable<PaymentMoneyOperation["state"]>,
	amountMinor = 125,
): PaymentMoneyOperation => ({
	id: "receipt",
	kind: "refunded",
	state,
	currency: "SAR",
	amountMinor,
});

/** One capture's copies, to combine several disputed captures in one read failure. */
const copies = (id: string, ...amounts: number[]) => captureConflict(id, amounts).captures;

async function viewCapture(admin: PaidOrder["admin"], capture: string) {
	const { discrepancy } = (await admin()).body as {
		discrepancy?: { captures?: Record<string, PaymentOrderDisputedCapture> } | null;
	};
	return discrepancy?.captures?.[capture];
}

/** A paid order booked at `booked`, whose reads answer `statement(booked)` until a test changes them. */
async function bookedCapture(booked = 500) {
	const order = await paidOrder({ paidMinor: booked });
	const { t, capture } = order;
	const base = t.gateway.snapshot(order.id);
	const statement = (gross: number, refund?: PaymentMoneyOperation): PaymentOrderState => ({
		...base,
		capturedAmountMinor: gross,
		refundedAmountMinor: refund?.state === "succeeded" ? refund.amountMinor : 0,
		operations: [
			{ kind: "captured", id: capture, currency: "SAR", amountMinor: gross },
			...(refund ? [refund] : []),
		],
	});
	const fetch = vi.spyOn(t.fake, "fetchOrder").mockResolvedValue(statement(booked));
	const detail = vi.spyOn(t.fake, "fetchRefund");
	return {
		...order,
		statement,
		fetch,
		detail,
		read: () => order.admin("reconcile"),
		scope: () => t.ledger().discrepancy?.captures?.[capture],
		freeze: async (low: number, high: number) =>
			(await disputeCapture(order, [low, high], "order")).generation,
		decide: (amount: number, generation?: string) =>
			order.admin("resolve-capture", {
				captureId: capture,
				capturedAmount: sar(amount),
				generation,
			}),
		decideRefund: (amount: number, generation?: string) =>
			order.admin("resolve-refund", {
				refundId: "receipt",
				settledAmount: sar(amount),
				generation,
			}),
		refundState: () => {
			const entry = t.ledger().entries["fake:refunded:receipt"];
			return entry?.kind === "refunded" ? entry.money : undefined;
		},
	};
}

/** A checkout nobody has paid or reconciled yet. */
async function openCheckout() {
	const t = await makeInstance();
	const id = String((await t.startCheckout()).body.providerOrderId);
	const capture = `pay_${id}`;
	const admin = (action?: AdminAction, body?: Record<string, unknown>) => t.admin(id, action, body);
	return {
		t,
		id,
		capture,
		admin,
		scope: () => t.ledger().discrepancy?.captures?.[capture],
		view: () => viewCapture(admin, capture),
		split: (low: number, high: number) => captureConflict(capture, [low, high], "order"),
		decide: (minor: number, generation?: string) =>
			admin("resolve-capture", { captureId: capture, generation, capturedAmount: sar(minor) }),
	};
}

/** A Moyasar order shown paid at 1000; `raise` fails the next read with payment copies of 1000 and 500. */
async function moyasarCaptureDispute(prebook = false) {
	const { api, t, id, admin } = await moyasarOrder({ reconcile: prebook });
	const purchase = await api.provider.fetchOrder(id, { logger: silentLogger });
	const payment = invoiceFixture("invoice-paid").payments?.[0];
	if (!payment) throw new Error("missing payment fixture");
	const fetch = vi.spyOn(api.provider, "fetchOrder");
	const raise = async () => {
		fetch.mockRejectedValueOnce(
			withObservedOrder(
				"moyasar",
				moyasarConflictingReads("capture copies disagree", [
					payment,
					{ ...payment, status: "captured", captured: 500 },
				]),
				{ ...purchase, incomplete: "capture copies disagree", incompleteKind: "gap" },
			),
		);
		await admin("reconcile");
	};
	const lowerCapture = () =>
		api.patch((invoice) => {
			const [attempt] = invoice.payments as Array<Record<string, unknown>>;
			if (!attempt) throw new Error("missing payment");
			attempt.status = "captured";
			attempt.captured = 500;
		});
	return { api, t, id, admin, raise, purchase, fetch, lowerCapture };
}

it("offers a floor-preserving decision when all settled refunds are final", () => {
	const range = decidableCapture({ provenMinor: 100, claimedMinor: 300 }, 400, 10000);
	expect(range.rejectable).toMatchObject({ fromMinor: 400 });
});

it("rejecting an impossible report without independent evidence adds only the required floor", () => {
	const range = decidableCapture({ provenMinor: 10001, claimedMinor: 10002 }, 125, 10000);
	expect(range.rejectable).toEqual({ fromMinor: 125, toMinor: 125 });
});

it("keeps the evidenced range when it intersects both accounting bounds", () => {
	expect(decidableCapture({ provenMinor: 100, claimedMinor: 800 }, 400, 700)).toEqual({
		decidable: { fromMinor: 400, toMinor: 700 },
	});
});

it("names the releasable hold when unbookable evidence meets a floor above the ceiling", () => {
	const range = decidableCapture({ provenMinor: 2000, claimedMinor: 5000 }, 11000, 10000, 6000);
	expect(range).toEqual({ decidable: null, shortfallMinor: 1000, releasableMinor: 5000 });
	const message = captureBelowRefundsMessage({
		captureId: "pay-neon",
		generation: "gen",
		provenMinor: 2000,
		claimedMinor: 5000,
		observedMinor: [2000, 5000],
		bookedMinor: 10000,
		refundFloorMinor: 11000,
		ceilingMinor: 10000,
		...range,
	});
	expect(message).toContain("need 11000 minor units of capture pay-neon, 1000 more than the 10000");
	expect(message).toContain(
		"5000 of that floor is held by refund reservations an operator can release",
	);
	expect(message).toContain("release at least 1000 of them");
	// Released, the floor fits the ceiling and the evidence can be rejected at it.
	expect(
		decidableCapture({ provenMinor: 2000, claimedMinor: 5000 }, 10000, 10000, 6000).rejectable,
	).toEqual({ fromMinor: 10000, toMinor: 10000 });
});

it("uses the capture committed with the detail when reporting a coverage shortfall", async () => {
	const t = await makeInstance();
	const id = String((await t.startCheckout()).body.providerOrderId);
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
	vi.spyOn(t.fake, "fetchOrder").mockResolvedValue(before);
	vi.spyOn(t.fake, "fetchRefund").mockImplementation(async (_order, refundId) => {
		if (refundId !== detail.id) throw new Error("document unavailable");
		return { ...detail, order: after };
	});
	const row = t.orderRow() as unknown as OrderRecord;
	const ledger = readLedger(row.appliedOperations);
	// The unavailable document keeps the block whatever the sample's verdict.
	ledger.discrepancy = {
		generation: "review",
		reason: "inconsistent documents",
		observedAt: new Date().toISOString(),
		refundIds: ["sample", "unavailable"],
		refundEvidence: { sample: { detail: { state: "succeeded", amountMinor: 500 } } },
	};
	row.appliedOperations = writeLedger(ledger);
	const pass = await reconcileOrder(await t.context(), { callbacks: undefined }, t.fake, row, id);
	expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("review");
	expect(pass.order.capturedAmountMinor).toBe(10000);
	expect(pass.order.refundedAmountMinor).toBe(200);
	expect(pass.verdict?.refunds.map((item) => item.id)).toContain("sample");
});

it("a smaller clean capture cannot unblock refunds at the larger disputed capture", async () => {
	const x = await moyasarCaptureDispute();
	await x.raise();
	expect(x.t.ledger().discrepancy).toBeDefined();
	x.lowerCapture();
	expect((await x.admin("reconcile")).status).toBe(200);
	if (!x.t.ledger().discrepancy)
		expect(x.t.orderRow().capturedAmountMinor).toBeLessThanOrEqual(500);
});

it("requires both payment and invoice before booking disputed capture", async () => {
	const x = await moyasarCaptureDispute();
	await x.raise();
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
	const offset = x.api.requests.length;
	await x.admin("reconcile");
	const requests = x.api.requests.slice(offset);
	// The payment is read beside the invoice and both agree on 1000, above the proven 500. Two
	// agreeing sources still need the operator, so 500 stays booked until `resolve-capture`.
	expect(requests.some((r) => r.method === "GET" && r.path.startsWith("/v1/payments/"))).toBe(true);
	expect([x.t.orderRow().capturedAmountMinor, !!x.t.ledger().discrepancy]).toEqual([500, true]);
	const view = (await x.admin()).body as unknown as PaymentAdminOrder;
	const [captureId, disputed] = Object.entries(view.discrepancy?.captures ?? {})[0] ?? [
		"",
		{ generation: "" },
	];
	const decided = await x.admin("resolve-capture", {
		captureId,
		capturedAmount: sar(1000),
		generation: disputed.generation,
	});
	expect([decided.status, decided.body.capture]).toEqual([200, "updated"]);
	expect(x.t.orderRow().capturedAmountMinor).toBe(1000);
	expect(x.t.ledger().discrepancy).toBeUndefined();
});

it("a clean read started before the capture dispute cannot credit its difference", async () => {
	const x = await moyasarCaptureDispute();
	const started = deferred(),
		release = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await release.promise;
		return x.purchase;
	});
	const stale = x.admin("reconcile");
	await started.promise;
	await x.raise();
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
	x.fetch.mockRejectedValueOnce(new Error("fresh replan unavailable"));
	release.resolve();
	await stale;
	expect(x.t.ledger().discrepancy?.captures).toBeDefined();
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
});

it("a previously booked capture stays blocked when the clean gross falls below the books", async () => {
	const x = await moyasarCaptureDispute(true);
	await x.raise();
	x.lowerCapture();
	await x.admin("reconcile");
	expect(!!x.t.ledger().discrepancy || Number(x.t.orderRow().capturedAmountMinor) <= 500).toBe(
		true,
	);
});

it("all capture conflicts survive a batch of independent detail errors", async () => {
	const { t, admin } = await paidOrder();
	vi.spyOn(t.fake, "fetchRefund")
		.mockRejectedValueOnce(captureConflict("capture1", [500, 1000], "order"))
		.mockRejectedValueOnce(captureConflict("capture2", [500, 1000], "order"));
	await admin("verify-refunds", { refundIds: ["receipt1", "receipt2"] });
	expect(Object.keys(t.ledger().discrepancy?.captures ?? {}).sort()).toEqual([
		"capture1",
		"capture2",
	]);
});

it("a capture conflict in this verification caps the sibling attachment before callbacks", async () => {
	const x = await moyasarCaptureDispute();
	const cap = x.purchase.operations?.find((op) => op.kind === "captured");
	if (!cap) throw new Error("missing capture");
	vi.spyOn(x.api.provider, "fetchRefund")
		.mockRejectedValueOnce(captureConflict(cap.id, [500, 1000], "order"))
		.mockResolvedValueOnce({ ...receipt("unknown", 0), id: "second", order: x.purchase });
	await x.admin("verify-refunds", { refundIds: ["first", "second"] });
	expect(x.t.ledger().discrepancy?.captures?.[cap.id]?.provenMinor).toBe(500);
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
});

describe("an operator decides a disputed capture on its generation", () => {
	it("keeps an earlier larger booking but spends only the proven capture, and corrects it on the operator's word", async () => {
		const { t, admin } = await paidOrder();
		const row = t.orderRow();
		const ledger = t.ledger();
		ledger.discrepancy = {
			generation: "block",
			observedAt: "2026-12-04T00:00:00Z",
			reason: "capture copies disagree",
			captures: { pay_ord_1: { provenMinor: 6000, claimedMinor: 10000, generation: "capture-1" } },
		};
		row.appliedOperations = writeLedger(ledger);
		const decide = (amount: string, generation: string, captureId = "pay_ord_1") =>
			admin("resolve-capture", {
				captureId,
				capturedAmount: { amount, currency: "SAR" },
				generation,
			});
		const view = async () => (await admin()).body as unknown as PaymentAdminOrder;
		expect((await view()).discrepancy?.captures?.pay_ord_1).toEqual({
			provenMinor: 6000,
			claimedMinor: 10000,
			bookedMinor: 10000,
			generation: "capture-1",
			decidable: { fromMinor: 6000, toMinor: 10000 },
			refundFloorMinor: 0,
			ceilingMinor: 10000,
			observedMinor: [6000, 10000],
		});
		expect(t.orderRow().capturedAmountMinor).toBe(10000);
		// Refundable money counts the proven 6000 only, whatever the order booked before.
		expect(refundableMinor(t.orderRow() as unknown as OrderRecord)).toBe(6000);
		const stale = await decide("60.00", "block");
		expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
		expect(stale.body.scope).toMatchObject({ captureId: "pay_ord_1", generation: "capture-1" });
		expect((await decide("59.99", "capture-1")).body.code).toBe("INVALID_AMOUNT");
		expect((await decide("100.01", "capture-1")).body.code).toBe("INVALID_AMOUNT");
		const decided = await decide("60.00", "capture-1");
		expect(decided.body).toMatchObject({
			capture: "updated",
			capturedAmountMinor: 6000,
			previousCapturedAmountMinor: 10000,
			correction: true,
			order: { capturedAmountMinor: 6000, discrepancy: null },
		});
		const corrections = t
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
		expect((await decide("60.00", "capture-1")).body.capture).toBe("unchanged");
		expect((await decide("70.00", "capture-1")).body.code).toBe("MONEY_COMMAND_CONFLICT");
		expect((await decide("70.00", "capture-2")).body.code).toBe("NOTHING_TO_RESOLVE");
		expect((await decide("70.00", "capture-1", "pay_other")).status).toBe(404);
		expect((await view()).captureDecisions).toEqual([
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
});

it("lets the operator decide zero when zero is proven", async () => {
	const x = await bookedCapture();
	const result = await x.decide(0, await x.freeze(0, 500));
	expect([result.status, x.t.orderRow().capturedAmountMinor, !!x.scope()]).toEqual([200, 0, false]);
});

it("a bounded lift cannot auto-clear a corroborated capture", async () => {
	const x = await bookedCapture();
	const generation = await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({
		...x.statement(500),
		corroboratedCaptures: [x.capture],
		incomplete: "pagination limit",
		incompleteKind: "limit",
	});
	const result = await x.admin("resolve-discrepancy", {
		generation: x.t.ledger().discrepancy?.generation,
		reason: "reviewed other holds",
	});
	expect(result.status).toBe(200);
	expect(x.scope()?.generation).toBe(generation);
});

it("a complete two-source confirmation at the booked floor clears the capture", async () => {
	const x = await bookedCapture();
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(500), corroboratedCaptures: [x.capture] });
	expect((await x.read()).status).toBe(200);
	expect([x.t.orderRow().capturedAmountMinor, x.scope()]).toEqual([500, undefined]);
});

it("widens the operator's range when both sources now confirm more than the claim", async () => {
	const x = await bookedCapture();
	const generation = await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(1500), corroboratedCaptures: [x.capture] });
	await x.read();
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
	expect(x.scope()?.claimedMinor).toBe(1500);
	expect(x.scope()?.generation).not.toBe(generation);
	expect((await x.decide(1000, generation)).status).toBe(409);
	expect((await x.decide(1500, x.scope()?.generation)).status).toBe(200);
});

it("a delayed invoice-only read cannot undo two-source confirmation at the lower capture", async () => {
	const x = await bookedCapture();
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
	x.fetch.mockResolvedValue({ ...x.statement(500), corroboratedCaptures: [x.capture] });
	await x.read();
	expect(x.scope()).toBeUndefined();
	release.resolve();
	await stale;
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
});

it("merchant deduplication preserves a capture increase to the same total after a correction", async () => {
	const x = await bookedCapture();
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
	const x = await bookedCapture();
	x.detail.mockResolvedValue({
		...receipt("succeeded"),
		order: x.statement(500, receipt("failed")),
	});
	const verify = () => x.admin("verify-refunds", { refundIds: ["receipt"] });
	await verify();
	expect((await x.decideRefund(125, x.refundState()?.generation)).status).toBe(200);
	expect(x.refundState()?.disputed).toBeUndefined();
	await verify();
	expect(x.refundState()?.disputed).toBeUndefined();
});

it("caps an attached capture only using conflicts denominated in its own currency", async () => {
	const x = await bookedCapture();
	x.fetch.mockRejectedValueOnce(
		new PaymentProviderError("fake", "different currency", {
			order: x.statement(1000),
			captures: [
				{
					id: x.capture,
					currency: "KWD",
					observations: [
						{ source: "list", status: "paid", capturedMinor: 900 },
						{ source: "detail", status: "captured", capturedMinor: 600 },
					],
				},
			],
		}),
	);
	await x.read();
	expect(x.t.orderRow().capturedAmountMinor).toBe(1000);
});

it("a delayed copy of the reviewed capture conflict cannot invalidate its decision", async () => {
	const x = await bookedCapture();
	const generation = await x.freeze(500, 1000);
	const started = deferred(),
		release = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await release.promise;
		throw captureConflict(x.capture, [500, 1000]);
	});
	const delayed = x.read();
	await started.promise;
	expect((await x.decide(750, generation)).status).toBe(200);
	release.resolve();
	await delayed;
	expect([x.t.orderRow().capturedAmountMinor, x.scope()]).toEqual([750, undefined]);
});

it("a capacity waiver uses only money the write actually books for other refunds", async () => {
	const x = await bookedCapture();
	const other = { ...receipt("failed", 300), id: "sibling" };
	x.detail.mockResolvedValue(other);
	await x.admin("verify-refunds", { refundIds: ["sibling"] });
	x.fetch.mockRejectedValueOnce(
		new PaymentProviderError("fake", "retained success", {
			discrepancy: true,
			evidence: [{ operation: receipt("succeeded", 500), source: "detail" }],
		}),
	);
	await x.read();
	expect(x.t.ledger().discrepancy?.refundIds ?? []).toContain("receipt");
	x.fetch.mockResolvedValue(x.statement(500, { ...other, state: "succeeded" }));
	x.detail.mockImplementation(async (_order, id) =>
		id === "receipt" ? receipt("succeeded", 200) : { ...other, state: "succeeded" },
	);
	await x.read();
	expect(x.t.orderRow().refundedAmountMinor).toBe(200);
	expect(x.t.ledger().discrepancy?.refundIds ?? []).toContain("receipt");
});

it("books the proven capture from a typed conflict whose read has no attached order", async () => {
	const x = await bookedCapture(0);
	await x.freeze(500, 1000);
	expect(x.scope()?.provenMinor).toBe(500);
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
});

it("a corroborated floor cannot clear a conflicting capture reported by a sibling read in the same pass", async () => {
	const x = await bookedCapture();
	x.fetch.mockResolvedValue(x.statement(500, receipt("pending")));
	await x.read();
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({
		...x.statement(500, receipt("pending")),
		corroboratedCaptures: [x.capture],
	});
	x.detail.mockResolvedValue({
		...receipt("pending"),
		order: x.statement(1000, receipt("pending")),
	});
	await x.read();
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
	expect(x.scope()).toBeDefined();
});

it("starts the decidable range at what the order's refunds need from the capture", async () => {
	const x = await bookedCapture();
	x.fetch.mockResolvedValue(x.statement(500, receipt("succeeded", 300)));
	await x.read();
	expect(x.t.orderRow().refundedAmountMinor).toBe(300);
	const scope = await disputeCapture(x, [0, 500], "order");
	expect(scope).toMatchObject({
		provenMinor: 0,
		claimedMinor: 500,
		refundFloorMinor: 300,
		decidable: { fromMinor: 300, toMinor: 500 },
	});
	const below = await x.decide(200, scope.generation);
	expect([below.status, below.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	expect(String(below.body.message)).toContain("refunds need");
	expect((await x.decide(300, scope.generation)).status).toBe(200);
	expect(x.t.orderRow().capturedAmountMinor).toBe(300);
});

// A refund the provider still shows pending is no hold an operator can release, so like a settled
// refund it leaves the floor-preserving rejection, not a 409 asking for a release.
it("offers the floor-preserving rejection, never 500, when a refund pending at the provider exceeds every claim", async () => {
	const x = await bookedCapture();
	x.fetch.mockResolvedValue(x.statement(500, receipt("pending", 400)));
	await x.read();
	const scope = await disputeCapture(x, [100, 300], "order");
	// The order keeps its earlier booking of 500 while the copies claim at most 300.
	expect([scope.provenMinor, scope.claimedMinor, x.t.orderRow().capturedAmountMinor]).toEqual([
		100, 300, 500,
	]);
	expect(scope).toMatchObject({
		refundFloorMinor: 400,
		decidable: null,
		rejectable: { fromMinor: 400, toMinor: 400 },
	});
	expect(scope.shortfallMinor).toBeUndefined();
	expect(scope.releasableMinor).toBeUndefined();
	const before = x.t.orderRow().appliedOperations;
	const refused = await x.decide(300, scope.generation);
	expect([refused.status, refused.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	expect(String(refused.body.message)).toContain("still open at the provider");
	expect(x.t.orderRow().appliedOperations).toBe(before);
	expect((await x.decide(400, scope.generation)).status).toBe(200);
	expect(x.t.orderRow().capturedAmountMinor).toBe(400);
	expect(x.t.ledger().captureDecisions?.at(-1)).toMatchObject({
		rejectedEvidence: true,
		refundFloorMinor: 400,
		rejectedMinor: [100, 300],
	});
});

it("turns a balance-invariant failure inside an operator decision into 409 BALANCE_INVARIANT, changing nothing", async () => {
	const x = await bookedCapture();
	x.fetch.mockResolvedValue({
		...x.statement(500, { ...receipt("pending", 400), disputed: true }),
		incomplete: "conflict",
		incompleteKind: "gap",
	});
	await x.read();
	expect(x.refundState()?.disputed).toBe(true);
	// A stored capture below the refund's claim (no supported path reaches it), so the decision's
	// own write fails the balance check.
	const ledger = x.t.ledger();
	const capture = ledger.entries[`fake:captured:${x.capture}`];
	if (capture?.kind !== "captured") throw new Error("capture entry missing");
	capture.amountMinor = 300;
	const row = x.t.orderRow();
	row.appliedOperations = writeLedger(ledger);
	const before = row.appliedOperations;
	const result = await x.decideRefund(400, x.refundState()?.generation);
	expect([result.status, result.body.code]).toEqual([409, "BALANCE_INVARIANT"]);
	expect(x.t.orderRow().appliedOperations).toBe(before);
});

it("a failed read's attached order keeps the original capture revision", async () => {
	const x = await bookedCapture();
	const started = deferred(),
		release = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await release.promise;
		throw new PaymentProviderError("fake", "secondary lookup failed", { order: x.statement(1000) });
	});
	const delayed = x.read();
	await started.promise;
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(500), corroboratedCaptures: [x.capture] });
	expect((await x.read()).status).toBe(200);
	expect(x.scope()).toBeUndefined();
	release.resolve();
	await delayed;
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
});

it("an explicit refund verification keeps the capture revision it read under", async () => {
	const x = await bookedCapture();
	const started = deferred(),
		release = deferred();
	x.detail.mockImplementationOnce(async () => {
		started.resolve();
		await release.promise;
		return { ...receipt("succeeded"), order: x.statement(1000, receipt("succeeded")) };
	});
	const delayed = x.admin("verify-refunds", { refundIds: ["receipt"] });
	await started.promise;
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(500), corroboratedCaptures: [x.capture] });
	expect((await x.read()).status).toBe(200);
	release.resolve();
	expect((await delayed).status).toBe(200);
	expect([x.t.orderRow().refundedAmountMinor, x.t.orderRow().capturedAmountMinor]).toEqual([
		125, 500,
	]);
});

it("a confirmation started before a widening cannot clear the wider capture", async () => {
	const x = await bookedCapture();
	await x.freeze(500, 1000);
	const started = deferred(),
		release = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await release.promise;
		return { ...x.statement(500), corroboratedCaptures: [x.capture] };
	});
	const delayed = x.read();
	await started.promise;
	x.fetch.mockResolvedValue(x.statement(1500));
	await x.read();
	expect(x.scope()?.claimedMinor).toBe(1500);
	release.resolve();
	await delayed;
	expect(x.scope()?.claimedMinor).toBe(1500);
});

it("a lower bound cannot come from a read of a previously decided dispute", async () => {
	const x = await bookedCapture();
	const original = await x.freeze(500, 1000);
	const started = deferred(),
		release = deferred();
	x.fetch.mockImplementationOnce(async () => {
		started.resolve();
		await release.promise;
		return { ...x.statement(200), corroboratedCaptures: [x.capture] };
	});
	const delayed = x.read();
	await started.promise;
	expect((await x.decide(500, original)).status).toBe(200);
	await x.freeze(500, 1500);
	x.fetch.mockResolvedValue(x.statement(500));
	release.resolve();
	await delayed;
	expect(x.scope()?.provenMinor).toBe(500);
});

it("an unusable detail attachment prevents capture confirmation", async () => {
	const x = await bookedCapture();
	x.fetch.mockResolvedValue(x.statement(500, receipt("pending")));
	await x.read();
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({
		...x.statement(500, receipt("pending")),
		corroboratedCaptures: [x.capture],
	});
	x.detail.mockResolvedValue({
		...receipt("pending"),
		order: { ...x.statement(500), totalAmount: sar(9999) },
	});
	await x.read();
	expect(x.t.ledger().incompleteRead).toBeDefined();
	expect(x.scope()).toBeDefined();
});

it("an explicit zero corroborated by both sources lowers the proven amount to zero", async () => {
	const x = await bookedCapture();
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(0), corroboratedCaptures: [x.capture] });
	expect((await x.read()).status).toBe(200);
	expect(x.scope()?.provenMinor).toBe(0);
	expect((await x.decide(0, x.scope()?.generation)).status).toBe(200);
});

it("a sibling explicitly reporting zero cannot corroborate a positive capture", async () => {
	const x = await bookedCapture();
	x.fetch.mockResolvedValue(x.statement(500, receipt("pending")));
	await x.read();
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({
		...x.statement(500, receipt("pending")),
		corroboratedCaptures: [x.capture],
	});
	x.detail.mockResolvedValue({ ...receipt("pending"), order: x.statement(0, receipt("pending")) });
	await x.read();
	expect(x.scope()).toBeDefined();
});

it("a named detail read books an unattached conflict's proven capture", async () => {
	const x = await bookedCapture(0);
	x.detail.mockRejectedValueOnce(captureConflict(x.capture, [500, 1000], "order"));
	await x.admin("verify-refunds", { refundIds: ["receipt"] });
	expect(x.scope()?.provenMinor).toBe(500);
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
});

it("a fresh unanimous positive observation lowers the operator's bound without booking a correction", async () => {
	const x = await bookedCapture();
	const old = await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(250), corroboratedCaptures: [x.capture] });
	expect((await x.read()).status).toBe(200);
	expect([x.t.orderRow().capturedAmountMinor, x.scope()?.provenMinor]).toEqual([500, 250]);
	expect((await x.decide(250, old)).status).toBe(409);
	expect((await x.decide(250, x.scope()?.generation)).status).toBe(200);
});

it("an explicit refund verification cannot reopen a decision with a stale typed conflict", async () => {
	const x = await bookedCapture();
	const generation = await x.freeze(500, 1000);
	const started = deferred(),
		release = deferred();
	x.detail.mockImplementationOnce(async () => {
		started.resolve();
		await release.promise;
		throw captureConflict(x.capture, [400, 1200], "order");
	});
	const delayed = x.admin("verify-refunds", { refundIds: ["receipt"] });
	await started.promise;
	expect((await x.decide(750, generation)).status).toBe(200);
	release.resolve();
	await delayed;
	expect(x.scope()).toBeUndefined();
});

it("a fresh material lower conflict reopens a decision and a reviewed conflict leaves it settled", async () => {
	const x = await bookedCapture();
	expect((await x.decide(700, await x.freeze(500, 1000))).status).toBe(200);
	await x.freeze(300, 900);
	expect(x.t.orderRow().capturedAmountMinor).toBe(700);
	expect((await x.decide(400, x.scope()?.generation)).status).toBe(200);
	x.fetch.mockResolvedValue(x.statement(900));
	await x.read();
	expect(x.scope()).toBeUndefined();
	expect(x.t.orderRow().capturedAmountMinor).toBe(400);
});

it("a capture decision protects a refund still in flight before its native operation exists", async () => {
	const x = await bookedCapture();
	const started = deferred(),
		release = deferred();
	vi.spyOn(x.fake, "refund").mockImplementation(async (id, args) => {
		started.resolve();
		await release.promise;
		return {
			providerOrderId: id,
			refundId: "receipt",
			state: "succeeded",
			amountMinor: 400,
			raw: {},
			operations: [{ ...receipt("succeeded", 400), requestKey: args.idempotencyKey }],
		};
	});
	const payment = x.admin("refund", { totalAmount: sar(400), merchantRefundId: "in-flight" });
	await started.promise;
	const rejected = await x.decide(0, await x.freeze(0, 500));
	release.resolve();
	const result = await payment;
	expect([
		rejected.status,
		result.status,
		x.t.orderRow().capturedAmountMinor,
		x.t.orderRow().refundedAmountMinor,
	]).toEqual([400, 200, 500, 400]);
});

it("a create reply after adoption and confirmation keeps the confirmed capture", async () => {
	const t = await makeInstance();
	const create = t.fake.createCheckout.bind(t.fake);
	const started = deferred(),
		finish = deferred();
	vi.spyOn(t.fake, "createCheckout").mockImplementation(async (...args) => {
		const result = await create(...args);
		const id = result.providerOrderId;
		t.gateway.pay(id, 500);
		const fresh = t.gateway.snapshot(id);
		const stale = {
			...fresh,
			capturedAmountMinor: 1000,
			operations: fresh.operations?.map((op) => ({ ...op, amountMinor: 1000 })) ?? [],
		};
		started.resolve();
		await finish.promise;
		return { ...result, order: stale };
	});
	const checkout = t.startCheckout({ orderReferenceId: "early-confirm" });
	await started.promise;
	const id = t.gateway.last().providerOrderId,
		capture = `pay_${id}`;
	try {
		expect(
			(await t.webhook({ type: "paid", orderId: id, orderReferenceId: "early-confirm" })).status,
		).toBe(200);
		vi.spyOn(t.fake, "fetchOrder")
			.mockRejectedValueOnce(captureConflict(capture, [500, 1000], "order"))
			.mockResolvedValue({ ...t.gateway.snapshot(id), corroboratedCaptures: [capture] });
		await t.admin(id, "reconcile");
		expect(t.ledger().discrepancy?.captures?.[capture]).toBeDefined();
		expect((await t.admin(id, "reconcile")).status).toBe(200);
		expect(t.ledger().discrepancy).toBeUndefined();
	} finally {
		finish.resolve();
	}
	expect((await checkout).status).toBe(200);
	expect([t.orderRow().capturedAmountMinor, t.callbacksOf("onCaptured").length]).toEqual([500, 1]);
});

it.each([
	false,
	true,
])("a typed block books its independent proven capture when another item is rejected = %s", async (rejected) => {
	const { t, capture, admin, scope } = await openCheckout();
	vi.spyOn(t.fake, "fetchRefund").mockImplementation(async (_order, refund) => {
		if (refund === "split") throw captureConflict(capture, [500, 1000], "order");
		return { kind: "refunded", id: refund, currency: "SAR", state: "succeeded", amountMinor: 900 };
	});
	const verify = () =>
		admin("verify-refunds", { refundIds: rejected ? ["split", "too-large"] : ["split"] });
	await verify();
	await verify();
	expect(scope()?.provenMinor).toBe(500);
	expect(t.orderRow().refundedAmountMinor).toBe(0);
	expect([t.orderRow().capturedAmountMinor, t.callbacksOf("onCaptured").length]).toEqual([500, 1]);
});

it.each([
	"void",
	"cancel",
])("a successful %s verification read cannot restore an old capture", async (action) => {
	const t = await makeInstance();
	const id = String((await t.startCheckout()).body.providerOrderId),
		cap = `pay_${id}`;
	if (action === "void") {
		t.gateway.pay(id, 500);
		await t.admin(id, "reconcile");
		vi.spyOn(t.fake, "voidPayment").mockResolvedValue({
			providerOrderId: id,
			status: "voided",
			raw: {},
		});
	} else {
		vi.spyOn(t.fake, "cancelCheckout").mockResolvedValue({
			providerOrderId: id,
			status: "canceled",
			raw: {},
		});
		t.gateway.pay(id, 500);
	}
	const current = t.gateway.snapshot(id),
		start = deferred(),
		finish = deferred();
	const fetch = vi.spyOn(t.fake, "fetchOrder").mockImplementationOnce(async () => {
		start.resolve();
		await finish.promise;
		const operations = [
			{ kind: "captured" as const, id: cap, amountMinor: 1000, currency: "SAR" as const },
		];
		if (action === "cancel") return { ...current, capturedAmountMinor: 1000, operations };
		return {
			...current,
			status: "voided",
			capturedAmountMinor: 1000,
			voidedAmountMinor: 500,
			operations: [
				...operations,
				{ kind: "voided", id: "reversal", amountMinor: 500, currency: "SAR" },
			],
		};
	});
	const command = t.admin(id, action as AdminAction);
	await start.promise;
	try {
		fetch
			.mockRejectedValueOnce(captureConflict(cap, [500, 1000], "order"))
			.mockResolvedValue({ ...current, corroboratedCaptures: [cap] });
		await t.admin(id, "reconcile");
		expect((await t.admin(id, "reconcile")).status).toBe(200);
		expect(t.orderRow().capturedAmountMinor).toBe(500);
		expect(t.ledger().discrepancy).toBeUndefined();
	} finally {
		finish.resolve();
	}
	expect((await command).status).toBe(200);
	expect([t.orderRow().capturedAmountMinor, t.callbacksOf("onCaptured").length]).toEqual([500, 1]);
});

it("a sibling-only zero cannot lower a range when the primary omitted that capture", async () => {
	const t = await makeInstance();
	const id = String((await t.startCheckout()).body.providerOrderId),
		cap = `pay_${id}`;
	t.gateway.pay(id, 500);
	const base = t.gateway.snapshot(id);
	const pending = {
		kind: "refunded" as const,
		id: "r",
		amountMinor: 50,
		currency: "SAR" as const,
		state: "pending" as const,
	};
	const fetch = vi
		.spyOn(t.fake, "fetchOrder")
		.mockResolvedValue({ ...base, operations: [...(base.operations ?? []), pending] });
	await t.admin(id, "reconcile");
	fetch.mockRejectedValueOnce(captureConflict(cap, [500, 1000], "order"));
	await t.admin(id, "reconcile");
	fetch.mockResolvedValue({
		...base,
		status: "new",
		capturedAmountMinor: 0,
		corroboratedCaptures: [cap],
		operations: [pending],
	});
	vi.spyOn(t.fake, "fetchRefund").mockResolvedValue({
		...pending,
		order: {
			...base,
			capturedAmountMinor: 0,
			operations: [{ kind: "captured", id: cap, amountMinor: 0, currency: "SAR" }, pending],
		},
	});
	expect((await t.admin(id, "reconcile")).status).toBe(200);
	expect(t.ledger().discrepancy?.captures?.[cap]?.provenMinor).toBe(500);
});

it("an unusable authoritative refund routing read disqualifies capture confirmation", async () => {
	const { t, id, capture, admin } = await paidOrder({ paidMinor: 500 });
	vi.spyOn(t.fake, "fetchOrder")
		.mockRejectedValueOnce(captureConflict(capture, [500, 1000], "order"))
		.mockResolvedValue({ ...t.gateway.snapshot(id), corroboratedCaptures: [capture] });
	await admin("reconcile");
	const range = () => t.ledger().discrepancy?.captures?.[capture];
	const before = range();
	expect(before).toBeDefined();
	t.fake.resolveWebhookTarget = async () => ({
		providerOrderId: id,
		refund: { kind: "refunded", state: "succeeded", amountMinor: 50, currency: "AED", id: "r" },
	});
	vi.spyOn(t.fake, "fetchRefund").mockResolvedValue({
		kind: "refunded",
		state: "succeeded",
		amountMinor: 50,
		currency: "SAR",
		id: "r",
	});
	await t.webhook({ type: "refund", orderId: id, refundId: "r" });
	expect(t.orderRow().refundedAmountMinor).toBe(50);
	expect(range()?.generation).toBe(before?.generation);
});

it("reopens a decided capture only for a read above the claim the operator reviewed", async () => {
	const order = await paidOrder({ paidMinor: 300 });
	const { t, capture } = order;
	const base = t.gateway.snapshot(order.id);
	const read = (amountMinor: number) => ({
		...base,
		capturedAmountMinor: amountMinor,
		operations: [{ kind: "captured" as const, id: capture, currency: "SAR" as const, amountMinor }],
	});
	const range = () => t.ledger().discrepancy?.captures?.[capture];
	const disputed = await disputeCapture(order, [300, 500]);
	expect([disputed.provenMinor, disputed.claimedMinor]).toEqual([300, 500]);
	const decided = await order.admin("resolve-capture", {
		captureId: capture,
		generation: disputed.generation,
		capturedAmount: sar(300),
	});
	expect(decided.status).toBe(200);
	expect(range()).toBeUndefined();
	// The claim the operator reviewed, read again: final.
	vi.mocked(t.fake.fetchOrder).mockResolvedValue(read(500));
	expect((await order.admin("reconcile")).status).toBe(200);
	expect(range()).toBeUndefined();
	expect(t.orderRow().capturedAmountMinor).toBe(300);
	// A claim above it reopens the decision, from the decided amount to the new claim.
	vi.mocked(t.fake.fetchOrder).mockResolvedValue(read(600));
	await order.admin("reconcile");
	expect([range()?.provenMinor, range()?.claimedMinor]).toEqual([300, 600]);
	expect(t.orderRow().capturedAmountMinor).toBe(300);
});

it.each([
	false,
	true,
])("books independent proof when the refused refund is repeated in an attachment = %s", async (attached) => {
	const m = await openCheckout();
	m.t.gateway.pay(m.id, 1000);
	const base = m.t.gateway.snapshot(m.id);
	const refund = {
		kind: "refunded" as const,
		state: "succeeded" as const,
		id: "r",
		currency: "SAR" as const,
		amountMinor: 900,
	};
	vi.spyOn(m.t.fake, "fetchRefund").mockImplementation(async (_order, id) => {
		if (id === "split") throw m.split(500, 1000);
		return {
			...refund,
			...(attached
				? {
						order: {
							...base,
							refundedAmountMinor: 900,
							operations: [...(base.operations ?? []), refund],
						},
					}
				: {}),
		};
	});
	const observed = { state: "succeeded", amountMinor: 900 };
	for (let retry = 0; retry < 2; retry++) {
		const result = await m.admin("verify-refunds", { refundIds: ["split", "r"] });
		expect(result.status).toBe(409);
		expect(m.scope()?.provenMinor).toBe(500);
		// Both sources of the refused refund stay on the block.
		expect(m.t.ledger().discrepancy?.refundEvidence?.r).toMatchObject(
			attached ? { detail: observed, list: observed } : { detail: observed },
		);
		expect(m.t.orderRow().refundedAmountMinor).toBe(0);
		expect([m.t.orderRow().capturedAmountMinor, m.t.callbacksOf("onCaptured").length]).toEqual([
			500, 1,
		]);
	}
});

it.each([
	false,
	true,
])("a discrepancy 409 returns the active refund token on batch rejection = %s", async (batch) => {
	const m = await openCheckout();
	m.t.gateway.pay(m.id, 500);
	const base = m.t.gateway.snapshot(m.id);
	const frozen = {
		kind: "refunded" as const,
		id: "r",
		state: "pending" as const,
		amountMinor: 5,
		currency: "SAR" as const,
		disputed: true as const,
	};
	vi.spyOn(m.t.fake, "fetchOrder").mockResolvedValue({
		...base,
		operations: [...(base.operations ?? []), frozen],
	});
	expect((await m.admin("reconcile")).status).toBe(200);
	const generation = Object.values(m.t.ledger().entries).flatMap((e) =>
		e.kind === "refunded" && e.money?.disputed ? [e.money.generation] : [],
	)[0];
	expect(generation).toBeTruthy();
	vi.spyOn(m.t.fake, "fetchRefund").mockResolvedValue({
		kind: "refunded",
		currency: "SAR",
		state: "succeeded",
		id: "oversize",
		amountMinor: 901,
	});
	const result = batch
		? await m.admin("verify-refunds", { refundIds: ["oversize"] })
		: await m.admin("refund", { merchantRefundId: "refused", totalAmount: sar(100) });
	expect([result.status, result.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
	expect(result.body.disputedRefunds).toEqual([{ refundId: "r", generation }]);
});

it("an operator can reconcile a mistaken low decision against the final statement", async () => {
	const m = await openCheckout();
	m.t.gateway.pay(m.id, 500);
	vi.spyOn(m.t.fake, "fetchOrder").mockRejectedValueOnce(m.split(300, 500));
	await m.admin("reconcile");
	const generation = m.scope()?.generation;
	expect((await m.decide(300, generation)).status).toBe(200);
	expect((await m.decide(300, generation)).body.capture).toBe("unchanged");
	expect((await m.admin("reconcile")).status).toBe(200);
	expect(m.t.orderRow().capturedAmountMinor).toBe(300);
	// After reviewing the statement the operator amends the latest decision, with a reason.
	const latest = m.t.ledger().captureDecisions?.at(-1)?.id;
	const amend = (decisionId: string | undefined, minor: number) =>
		m.admin("amend-capture", {
			captureId: m.capture,
			decisionId,
			capturedAmount: sar(minor),
			reason: "the provider's final statement shows 500",
		});
	const amendment = await amend(latest, 500);
	expect([
		amendment.status,
		m.t.orderRow().capturedAmountMinor,
		m.t.ledger().captureDecisions?.length,
	]).toEqual([200, 500, 2]);
	expect(m.t.ledger().captureDecisions?.at(-1)).toMatchObject({
		amends: latest,
		reason: "the provider's final statement shows 500",
		capturedMinor: 500,
		previousBookedMinor: 300,
	});
	// The signed difference is owed once: 300 first, then +200.
	const deltas = m.t
		.callbacksOf("onCaptured")
		.map((c) => (c.ctx as { event?: { amountMinor?: number } }).event?.amountMinor);
	expect(deltas).toEqual([300, 200]);
	expect(new Set(m.t.callbacksOf("onCaptured").map((c) => c.ctx.callbackId)).size).toBe(2);
	// The old generation and the same amendment stay idempotent and never revert it.
	expect((await m.decide(300, generation)).body.capture).toBe("unchanged");
	expect((await amend(latest, 500)).body.capture).toBe("unchanged");
	expect(m.t.orderRow().capturedAmountMinor).toBe(500);
	const stale = await amend(latest, 400);
	expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
	expect((await m.admin("reconcile")).status).toBe(200);
	expect([m.t.orderRow().capturedAmountMinor, m.t.callbacksOf("onCaptured").length]).toEqual([
		500, 2,
	]);
});

it("a refund decided above every provider success preserves the absence of a success report", async () => {
	const m = await openCheckout();
	m.t.gateway.pay(m.id, 500);
	const base = m.t.gateway.snapshot(m.id);
	const pending = {
		kind: "refunded" as const,
		id: "r",
		amountMinor: 125,
		state: "pending" as const,
		disputed: true as const,
		currency: "SAR" as const,
	};
	vi.spyOn(m.t.fake, "fetchOrder").mockResolvedValueOnce({
		...base,
		operations: [...(base.operations ?? []), pending],
	});
	expect((await m.admin("reconcile")).status).toBe(200);
	const key = "fake:refunded:r";
	const entry = m.t.ledger().entries[key];
	if (entry?.kind !== "refunded") throw new Error("missing refund");
	const decided = await m.admin("resolve-refund", {
		refundId: "r",
		generation: entry.money?.generation,
		settledAmount: sar(50),
	});
	expect(decided.status).toBe(200);
	const stored = JSON.parse(String(m.t.orderRow().appliedOperations)).entries[key];
	expect(stored).toMatchObject({ succeeded: { amountMinor: 50 }, reported: {} });
	const restored = m.t.ledger().entries[key];
	expect(restored?.kind === "refunded" && restored.succeeded).toBeUndefined();
	expect(m.t.orderRow().refundedAmountMinor).toBe(50);
});

// A captured fact read under an older capture revision is dropped at commit; when it differs from
// the booking, the same write raises the incomplete-discovery marker, which keeps a read due.
it("keeps a read due when the commit drops stale capture evidence that differs from the booking", async () => {
	const m = await openCheckout();
	m.t.gateway.pay(m.id, 500);
	expect((await m.admin("reconcile")).status).toBe(200);
	const before = evidencePlan(m.t.orderRow() as unknown as OrderRecord);
	// A dispute and its confirmation move the capture's revision on; the booking stays 500.
	vi.spyOn(m.t.fake, "fetchOrder")
		.mockRejectedValueOnce(m.split(500, 550))
		.mockResolvedValueOnce({ ...m.t.gateway.snapshot(m.id), corroboratedCaptures: [m.capture] });
	await m.admin("reconcile");
	expect((await m.admin("reconcile")).status).toBe(200);
	const row = m.t.orderRow() as unknown as OrderRecord;
	expect(m.t.ledger().discrepancy).toBeUndefined();
	expect(m.t.ledger().incompleteRead).toBeUndefined();
	const warn = vi.fn();
	const commit = (amountMinor: number) =>
		commitEvidence(
			row,
			{ id: "fake" },
			{
				facts: [{ kind: "captured", id: m.capture, amountMinor, currency: "SAR" }],
				plan: before,
			},
			{ owes: () => false, logger: { warn } },
		);
	expect(commit(500).reduced.patch).toBeNull();
	const dropped = commit(600);
	const written = dropped.reduced.patch?.appliedOperations;
	expect(typeof written).toBe("string");
	expect(readLedger(String(written)).incompleteRead).toBeDefined();
	expect(readLedger(String(written)).entries).toEqual(m.t.ledger().entries);
	const due = scheduleFields(
		{ ...row, nextReconcileAt: null },
		dropped.reduced.patch ?? {},
		new Date(),
	);
	expect(due.nextReconcileAt).toBeInstanceOf(Date);
	expect(warn.mock.calls.flat().join("\n")).toContain("keeps a provider read due");
});

it.each([
	[
		"every copy claims more than the order",
		(gross: number): [number, number] => [gross + 1, gross + 2],
		true,
	],
	[
		"the claim straddles the order amount",
		(gross: number): [number, number] => [gross - 100, gross + 100],
		false,
	],
] as const)("keeps a valid capture decision when %s", async (_, range, standalone) => {
	const m = await openCheckout();
	const gross = Number(m.t.orderRow().amountMinor);
	const [low, high] = range(gross);
	vi.spyOn(m.t.fake, "fetchOrder").mockRejectedValueOnce(m.split(low, high));
	await m.admin("reconcile");
	const block = m.t.ledger().discrepancy;
	expect(block?.captures?.[m.capture]).toBeDefined();
	if (standalone) {
		// A proof larger than the order can capture is isolated before the commit: the block is the
		// capture conflict itself, with the provider's reason, and nothing is booked.
		expect(block?.reason).toBe("capture copies disagree");
		expect(m.t.orderRow().capturedAmountMinor).toBe(0);
	}
	const advertised = await m.view();
	if (!advertised) throw new Error("the view shows no disputed capture");
	expect(advertised.ceilingMinor).toBe(gross);
	const amounts = advertised.decidable
		? [advertised.decidable.fromMinor, advertised.decidable.toMinor]
		: advertised.rejectable
			? [advertised.rejectable.fromMinor, advertised.rejectable.toMinor]
			: [];
	expect(amounts.length).toBeGreaterThan(0);
	for (const amount of amounts) expect(amount).toBeLessThanOrEqual(gross);
	// A rejection books only the refund floor (0 here), never an amount up to the ceiling.
	if (standalone)
		expect(advertised).toMatchObject({ decidable: null, rejectable: { fromMinor: 0, toMinor: 0 } });
	const chosen = amounts.at(-1) ?? 0;
	expect((await m.decide(chosen, advertised.generation)).status).toBe(200);
	expect(m.scope()).toBeUndefined();
	expect(m.t.orderRow().capturedAmountMinor).toBe(chosen);
	const decision = m.t.ledger().captureDecisions?.at(-1);
	expect(decision).toMatchObject({ provenMinor: low, claimedMinor: high });
	if (standalone)
		expect(decision).toMatchObject({
			rejectedEvidence: true,
			ceilingMinor: gross,
			refundFloorMinor: 0,
		});
	// The rejected evidence, read again, is inside the range the decision reviewed: final.
	vi.spyOn(m.t.fake, "fetchOrder").mockRejectedValueOnce(m.split(low, high));
	await m.admin("reconcile");
	expect(m.scope()).toBeUndefined();
	expect(m.t.orderRow().capturedAmountMinor).toBe(chosen);
});

// Settled refunds above every claim leave the floor-preserving rejection. A refund the provider
// still shows pending does too, until the provider fails it and a decidable range comes back.
it.each([
	["settled", "succeeded"],
	["provider-held", "pending"],
] as const)("keeps a valid capture decision when a %s refund floor is above every claim", async (_, mode) => {
	const m = await openCheckout();
	const gross = Number(m.t.orderRow().amountMinor);
	m.t.gateway.pay(m.id, 600);
	expect((await m.admin("reconcile")).status).toBe(200);
	m.t.gateway.refundMode = mode;
	const refund = await m.admin("refund", { merchantRefundId: "floor-26", totalAmount: sar(500) });
	expect(refund.status).toBe(200);
	vi.spyOn(m.t.fake, "fetchOrder").mockRejectedValueOnce(m.split(100, 300));
	await m.admin("reconcile");
	const advertised = await m.view();
	if (!advertised) throw new Error("the view shows no disputed capture");
	expect(advertised).toMatchObject({ decidable: null, refundFloorMinor: 500, ceilingMinor: gross });
	expect(advertised.rejectable).toEqual({ fromMinor: 500, toMinor: 500 });
	expect(advertised.shortfallMinor).toBeUndefined();
	if (mode === "succeeded") {
		const claimed = await m.decide(300, advertised.generation);
		expect([claimed.status, claimed.body.code]).toEqual([400, "INVALID_AMOUNT"]);
		expect((await m.decide(500, advertised.generation)).status).toBe(200);
		expect(m.scope()).toBeUndefined();
		expect(m.t.orderRow().capturedAmountMinor).toBe(500);
		expect(m.t.orderRow().refundedAmountMinor).toBe(500);
		expect(m.t.ledger().captureDecisions?.at(-1)).toMatchObject({
			rejectedEvidence: true,
			refundFloorMinor: 500,
			provenMinor: 100,
			claimedMinor: 300,
		});
		// The rejected evidence, read again, stays reviewed.
		vi.spyOn(m.t.fake, "fetchOrder").mockRejectedValueOnce(m.split(100, 300));
		await m.admin("reconcile");
		expect(m.scope()).toBeUndefined();
		expect(m.t.orderRow().capturedAmountMinor).toBe(500);
		return;
	}
	expect(advertised.releasableMinor).toBeUndefined();
	const refused = await m.decide(300, advertised.generation);
	expect([refused.status, refused.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	expect(String(refused.body.message)).toContain("still open at the provider");
	// The provider releases the reservation: it reports the refund failed.
	const refundId = m.t.gateway.snapshot(m.id).operations?.find((op) => op.kind === "refunded")?.id;
	if (!refundId) throw new Error("the gateway holds no refund");
	m.t.gateway.settleRefund(m.id, refundId, "failed");
	expect((await m.admin("reconcile")).status).toBe(200);
	expect(m.t.orderRow().refundedAmountMinor).toBe(0);
	const after = await m.view();
	if (after) {
		expect(after.decidable).not.toBeNull();
		const chosen = after.decidable?.toMinor ?? 0;
		expect((await m.decide(chosen, after.generation)).status).toBe(200);
		expect(m.t.orderRow().capturedAmountMinor).toBe(chosen);
	}
	expect(m.scope()).toBeUndefined();
});

it("refuses an amount outside the advertised rejection range", async () => {
	const m = await openCheckout();
	const gross = Number(m.t.orderRow().amountMinor);
	vi.spyOn(m.t.fake, "fetchOrder").mockRejectedValueOnce(m.split(gross + 1, gross + 2));
	await m.admin("reconcile");
	const above = await m.decide(gross + 1, m.scope()?.generation);
	expect([above.status, above.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	expect(m.scope()).toBeDefined();
});

for (const voided of [true, false]) {
	it(`can restore an earlier decided gross capture after a downward amendment, voided = ${voided}`, async () => {
		const x = await openCheckout();
		x.t.gateway.pay(x.id, 600);
		expect((await x.admin("reconcile")).status).toBe(200);
		vi.spyOn(x.t.fake, "fetchOrder").mockRejectedValueOnce(x.split(400, 700));
		await x.admin("reconcile");
		expect((await x.decide(600, x.scope()?.generation)).status).toBe(200);
		if (voided) {
			x.t.gateway.voidPayment(x.id);
			expect((await x.admin("reconcile")).status).toBe(200);
		}
		const amend = (amount: number) =>
			x.admin("amend-capture", {
				captureId: x.capture,
				decisionId: x.t.ledger().captureDecisions?.at(-1)?.id,
				capturedAmount: sar(amount),
				reason: "Matched the gross statement",
			});
		expect((await amend(400)).status).toBe(200);
		expect((await amend(600)).status).toBe(200);
		expect(x.t.orderRow().capturedAmountMinor).toBe(600);
	});
}

it("surfaces a later feasible capture after the operator rejected both impossible reports", async () => {
	const x = await openCheckout();
	vi.spyOn(x.t.fake, "fetchOrder").mockRejectedValueOnce(x.split(10001, 10002));
	await x.admin("reconcile");
	expect((await x.decide(0, x.scope()?.generation)).status).toBe(200);
	x.t.gateway.pay(x.id, 500);
	expect((await x.admin("reconcile")).status).toBe(200);
	expect(x.t.orderRow().capturedAmountMinor === 500 || x.scope()?.claimedMinor === 500).toBe(true);
});

it("retains an independently feasible proof alongside an individually impossible capture", async () => {
	const x = await openCheckout();
	vi.spyOn(x.t.fake, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "copies disagree", {
			scope: "order",
			captures: [...copies(x.capture, 400, 500), ...copies("other", 10001, 10002)],
		}),
	);
	await x.admin("reconcile");
	expect(x.scope()?.provenMinor).toBe(400);
	expect(x.t.orderRow().capturedAmountMinor).toBe(400);
});

it("preserves each signed callback through repeated corrections to the same total", async () => {
	const x = await openCheckout();
	x.t.gateway.pay(x.id, 500);
	vi.spyOn(x.t.fake, "fetchOrder").mockRejectedValueOnce(x.split(400, 600));
	await x.admin("reconcile");
	const generation = x.scope()?.generation;
	expect((await x.decide(500, generation)).status).toBe(200);
	const original = x.t.ledger().captureDecisions?.at(-1)?.id;
	const amend = (decisionId: string | undefined, amount: number) =>
		x.admin("amend-capture", {
			captureId: x.capture,
			decisionId,
			reason: "Reviewed statement",
			capturedAmount: sar(amount),
		});
	for (const amount of [400, 500, 400, 500]) {
		const id = x.t.ledger().captureDecisions?.at(-1)?.id;
		expect((await amend(id, amount)).body.capture).toBe("updated");
		expect((await amend(id, amount)).body.capture).toBe("unchanged");
	}
	expect((await x.decide(500, generation)).body.capture).toBe("unchanged");
	expect((await amend(original, 400)).body.code).toBe("DECISION_STALE");
	const events = x.t.callbacksOf("onCaptured").map(
		(c) =>
			c.ctx as {
				callbackId: string;
				correction?: true;
				event: { amountMinor: number };
			},
	);
	expect(events.map((c) => c.event.amountMinor)).toEqual([400, 100, -100, 100, -100, 100]);
	expect(events.filter((c) => c.correction).map((c) => c.event.amountMinor)).toEqual([-100, -100]);
	expect(new Set(events.map((c) => c.callbackId)).size).toBe(events.length);
	expect(x.t.ledger().captureDecisions).toHaveLength(5);
});

it("a repeated interior copy of a three-copy rejection stays decided", async () => {
	const x = await openCheckout();
	const fetch = vi.spyOn(x.t.fake, "fetchOrder");
	fetch.mockRejectedValueOnce(captureConflict(x.capture, [10001, 10002, 10003]));
	await x.admin("reconcile");
	expect((await x.decide(0, x.scope()?.generation)).status).toBe(200);
	fetch.mockRejectedValueOnce(x.split(10001, 10002));
	await x.admin("reconcile");
	expect(x.scope()).toBeUndefined();
});

it("an amendment down from a manual amount cannot swallow a new report after rejection", async () => {
	const x = await openCheckout();
	vi.spyOn(x.t.fake, "fetchOrder").mockRejectedValueOnce(x.split(10001, 10002));
	await x.admin("reconcile");
	await x.decide(0, x.scope()?.generation);
	for (const amount of [800, 100])
		expect(
			(
				await x.admin("amend-capture", {
					captureId: x.capture,
					decisionId: x.t.ledger().captureDecisions?.at(-1)?.id,
					capturedAmount: sar(amount),
					reason: "Bank statement correction",
				})
			).status,
		).toBe(200);
	x.t.gateway.pay(x.id, 500);
	await x.admin("reconcile");
	expect(x.t.orderRow().capturedAmountMinor === 500 || x.scope()?.claimedMinor === 500).toBe(true);
});

it("a proof already covered by a decision does not consume room for a different proof", async () => {
	const x = await openCheckout();
	const read = vi.spyOn(x.t.fake, "fetchOrder");
	const raise = async (captures: PaymentProviderError["captures"]) => {
		read.mockRejectedValueOnce(new PaymentProviderError("fake", "copy disagreement", { captures }));
		await x.admin("reconcile");
	};
	await raise(copies(x.capture, 5000, 7000));
	await x.decide(5000, x.scope()?.generation);
	expect(
		(
			await x.admin("amend-capture", {
				captureId: x.capture,
				decisionId: x.t.ledger().captureDecisions?.at(-1)?.id,
				capturedAmount: sar(1000),
				reason: "Matched the statement",
			})
		).status,
	).toBe(200);
	for (let i = 0; i < 2; i++)
		await raise([...copies(x.capture, 5000, 7000), ...copies("second", 6000, 6100)]);
	expect(x.scope()).toBeUndefined();
	expect(x.t.ledger().discrepancy?.captures?.second?.provenMinor).toBe(6000);
	expect(x.t.orderRow().capturedAmountMinor).toBe(7000);
});

it("a pending receipt cannot require an operator to release money still in flight", async () => {
	const x = await openCheckout();
	x.t.gateway.pay(x.id, 500);
	await x.admin("reconcile");
	x.t.gateway.refundMode = "pending";
	const answer = await x.admin("refund", { merchantRefundId: "open", totalAmount: sar(400) });
	expect(answer.status).toBe(200);
	// The provider keeps showing the disagreeing copies. A single rejection would let resolve-refund's
	// own read report the real 500 capture, new evidence that changes the dispute's generation.
	vi.spyOn(x.t.fake, "fetchOrder").mockRejectedValue(x.split(100, 300));
	await x.admin("reconcile");
	const generation = x.scope()?.generation;
	const settle = (minor: number) =>
		x.admin("resolve-refund", { refundId: answer.body.refundId, settledAmount: sar(minor) });
	expect((await settle(0)).status).toBe(400);
	expect((await settle(200)).status).toBe(200);
	expect(x.t.orderRow().pendingRefundAmountMinor).toBe(400);
	expect((await x.decide(400, generation)).status).toBe(200);
	expect(x.t.orderRow().pendingRefundAmountMinor).toBe(400);
});

it("a new feasible capture before rejection invalidates the rejection token", async () => {
	const x = await openCheckout();
	vi.spyOn(x.t.fake, "fetchOrder").mockRejectedValueOnce(x.split(10001, 10002));
	await x.admin("reconcile");
	const old = x.scope()?.generation;
	x.t.gateway.pay(x.id, 500);
	expect((await x.admin("reconcile")).status).toBe(200);
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
	expect((await x.decide(0, old)).body.code).toBe("DECISION_STALE");
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
});

it("a new middle observation can fit after capacity becomes available", async () => {
	const x = await openCheckout();
	const read = vi.spyOn(x.t.fake, "fetchOrder");
	const raise = async (id: string, ...amounts: number[]) => {
		read.mockRejectedValueOnce(captureConflict(id, amounts));
		await x.admin("reconcile");
	};
	await raise(x.capture, 5000, 5100);
	expect((await x.decide(5000, x.scope()?.generation)).status).toBe(200);
	const firstDecision = x.t.ledger().captureDecisions?.at(-1)?.id;
	await raise("other", 6000, 8000);
	expect(
		(
			await x.admin("resolve-capture", {
				captureId: "other",
				generation: x.t.ledger().discrepancy?.captures?.other?.generation,
				capturedAmount: sar(0),
			})
		).status,
	).toBe(200);
	expect(
		(
			await x.admin("amend-capture", {
				captureId: x.capture,
				decisionId: firstDecision,
				capturedAmount: sar(1000),
				reason: "Statement verified",
			})
		).status,
	).toBe(200);
	await raise("other", 6000, 7000, 8000);
	expect(x.t.ledger().discrepancy?.captures?.other).toBeDefined();
});

it("answers 409 with the releasable hold, and releasing it brings a decision back", async () => {
	// The refund's reply is lost: its command stays unresolved, a hold an operator can release.
	const order = await lostRefundCommand({
		paidMinor: 600,
		refundMinor: 500,
		merchantRefundId: "floor-27",
		age: false,
	});
	const decide = (minor: number, generation?: string) =>
		order.admin("resolve-capture", {
			captureId: order.capture,
			generation,
			capturedAmount: sar(minor),
		});
	const advertised = await disputeCapture(order, [100, 300], "order");
	expect(advertised).toMatchObject({
		decidable: null,
		refundFloorMinor: 500,
		shortfallMinor: 200,
		releasableMinor: 500,
	});
	expect(advertised.rejectable).toBeUndefined();
	const refused = await decide(300, advertised.generation);
	expect([refused.status, refused.body.code]).toEqual([409, "CAPTURE_BELOW_REFUNDS"]);
	const scope = refused.body.scope as CaptureDecisionScope;
	expect(scope).toMatchObject({ shortfallMinor: 200, releasableMinor: 500 });
	expect(refused.body.message).toBe(captureBelowRefundsMessage(scope));
	order.t.ageCommands();
	expect((await order.resolve("not_applied")).status).toBe(200);
	// The release reads the order again, and the provider's 600 joins the dispute's observed values.
	const after = await viewCapture(order.admin, order.capture);
	expect(after?.observedMinor).toEqual([100, 300, 600]);
	expect(after?.decidable).toEqual({ fromMinor: 100, toMinor: 600 });
	expect(after?.shortfallMinor).toBeUndefined();
	expect((await decide(300, after?.generation)).status).toBe(200);
	expect(order.t.orderRow().capturedAmountMinor).toBe(300);
	expect(order.t.ledger().discrepancy?.captures?.[order.capture]).toBeUndefined();
});

it("keeps amendments of a provider-held rejection at or above the floor it preserved", async () => {
	const x = await bookedCapture();
	x.fetch.mockResolvedValue(x.statement(500, receipt("pending", 400)));
	expect((await x.read()).status).toBe(200);
	expect((await x.decide(400, await x.freeze(100, 300))).status).toBe(200);
	expect(x.t.ledger().captureDecisions?.at(-1)).toMatchObject({
		rejectedEvidence: true,
		refundFloorMinor: 400,
	});
	const amend = (minor: number) =>
		x.admin("amend-capture", {
			captureId: x.capture,
			decisionId: x.t.ledger().captureDecisions?.at(-1)?.id,
			capturedAmount: sar(minor),
			reason: "Matched the settlement statement",
		});
	const below = await amend(300);
	expect([below.status, below.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	expect(String(below.body.message)).toContain("at least the 400 minor units");
	expect(x.t.orderRow().capturedAmountMinor).toBe(400);
	expect((await amend(450)).status).toBe(200);
	expect(x.t.orderRow().capturedAmountMinor).toBe(450);
});

it("reopens a rejected and amended capture on the first explicit zero report", async () => {
	const x = await lostRefundCommand({
		capabilities: { refundsCarryRequestKey: true },
		paidMinor: 900,
		lookup: "inconclusive",
	});
	await x.resolve("not_applied");
	const rejected = await disputeCapture(x, [10002, 10001]);
	const answer = await x.admin("resolve-capture", {
		captureId: x.capture,
		generation: rejected.generation,
		capturedAmount: sar(0),
	});
	expect(answer.status).toBe(200);
	expect(
		(
			await x.admin("amend-capture", {
				captureId: x.capture,
				decisionId: x.t.ledger().captureDecisions?.at(-1)?.id,
				capturedAmount: sar(400),
				reason: "Verified settlement",
			})
		).status,
	).toBe(200);
	const op = x.gateway.order(x.id).operations.find((o) => o.kind === "captured");
	if (!op) throw Error("capture missing");
	op.amountMinor = 0;
	expect((await x.admin("reconcile")).status).toBe(200);
	expect((await x.admin()).body.discrepancy).toMatchObject({
		captures: { [x.capture]: { observedMinor: [0] } },
	});
});

it("keeps prior impossible copies rejected after the operator rejects a second distinct pair", async () => {
	const x = await lostRefundCommand({
		capabilities: { refundsCarryRequestKey: true },
		paidMinor: 900,
		lookup: "inconclusive",
	});
	await x.resolve("not_applied");
	const read = vi.spyOn(x.fake, "fetchOrder");
	const raise = async (low: number) => {
		read.mockRejectedValueOnce(captureConflict(x.capture, [low, low + 1]));
		await x.admin("reconcile");
	};
	const scope = () => x.t.ledger().discrepancy?.captures?.[x.capture];
	for (const low of [10001, 10003]) {
		await raise(low);
		expect(scope()).toBeDefined();
		expect(
			(
				await x.admin("resolve-capture", {
					captureId: x.capture,
					generation: scope()?.generation,
					capturedAmount: sar(0),
				})
			).status,
		).toBe(200);
	}
	await raise(10001);
	expect(scope()).toBeUndefined();
});

it("the capture floor counts an all-failed hold as fixed although not_applied releases it", async () => {
	const x = await lostRefundCommand({
		paidMinor: 3000,
		merchantRefundId: "split",
		lookup: "inconclusive",
	});
	expect((await x.resolve("applied", { refundIds: ["dash-1"] })).status).toBe(200);
	x.receipt("dash-1", 400, { state: "failed", key: null });
	await x.admin("reconcile");
	const fixed = fixedClaimedRefundMinor(x.t.commands(), x.t.ledger());
	expect((await x.resolve("not_applied")).status).toBe(200);
	expect(fixed).toBe(0);
});
