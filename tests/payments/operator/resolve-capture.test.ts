import { expect, it, vi } from "vitest";
import { PaymentProviderError, withObservedOrder } from "../../../src/payments/core/errors";
import type {
	PaymentAdminOrder,
	PaymentMoneyOperation,
	PaymentOrderDisputedCapture,
	PaymentOrderState,
} from "../../../src/payments/core/types";
import {
	type CaptureDecisionScope,
	captureBelowRefundsMessage,
} from "../../../src/payments/plugins/capture-command";
import { writeLedger } from "../../../src/payments/plugins/ledger";
import { type OrderRecord, refundableMinor } from "../../../src/payments/plugins/order";
import { moyasarConflictingReads } from "../../../src/payments/providers/moyasar/adapter";
import {
	type AdminAction,
	captureConflict,
	deferred,
	disputeCapture,
	type Instance,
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
	id = "receipt",
): PaymentMoneyOperation => ({ id, kind: "refunded", state, currency: "SAR", amountMinor });

/** One capture's copies, to combine several disputed captures in one read failure. */
const copies = (id: string, ...amounts: number[]) => captureConflict(id, amounts).captures;

/** A mock answer that waits for `release`, so a test can act while the call is in flight. */
function paused<T>(answer: () => T) {
	const started = deferred();
	const release = deferred();
	return {
		started: started.promise,
		release: release.resolve,
		answer: async () => {
			started.resolve();
			await release.promise;
			return answer();
		},
	};
}

type Order = { t: Instance; capture: string; admin: PaidOrder["admin"] };
const resolveCapture = (x: Order, minor: number, generation?: string) =>
	x.admin("resolve-capture", { captureId: x.capture, generation, capturedAmount: sar(minor) });
const amendCapture = (
	x: Order,
	minor: number,
	decisionId = x.t.ledger().captureDecisions?.at(-1)?.id,
	reason = "Matched the statement",
) =>
	x.admin("amend-capture", {
		captureId: x.capture,
		decisionId,
		capturedAmount: sar(minor),
		reason,
	});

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
		decide: (amount: number, generation?: string) => resolveCapture(order, amount, generation),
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

type BookedCapture = Awaited<ReturnType<typeof bookedCapture>>;

/** A 500..1000 dispute beside a pending refund, then a confirming read whose refund detail attaches `order`. */
async function confirmBesideDetail(order: (x: BookedCapture) => PaymentOrderState) {
	const x = await bookedCapture();
	x.fetch.mockResolvedValue(x.statement(500, receipt("pending")));
	await x.read();
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({
		...x.statement(500, receipt("pending")),
		corroboratedCaptures: [x.capture],
	});
	x.detail.mockResolvedValue({ ...receipt("pending"), order: order(x) });
	await x.read();
	return x;
}

async function openCheckout() {
	const t = await makeInstance();
	const id = String((await t.startCheckout()).body.providerOrderId);
	const capture = `pay_${id}`;
	const admin = (action?: AdminAction, body?: Record<string, unknown>) => t.admin(id, action, body);
	const order = { t, id, capture, admin };
	return {
		...order,
		scope: () => t.ledger().discrepancy?.captures?.[capture],
		view: () => viewCapture(admin, capture),
		split: (low: number, high: number) => captureConflict(capture, [low, high], "order"),
		raise: (low: number, high: number) => {
			vi.spyOn(t.fake, "fetchOrder").mockRejectedValueOnce(
				captureConflict(capture, [low, high], "order"),
			);
			return admin("reconcile");
		},
		decide: (minor: number, generation?: string) => resolveCapture(order, minor, generation),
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

it.each([
	false,
])("a smaller clean capture cannot unblock refunds at the larger disputed capture (booked before = %s)", async (prebook) => {
	const x = await moyasarCaptureDispute(prebook);
	await x.raise();
	expect(x.t.ledger().discrepancy).toBeDefined();
	x.lowerCapture();
	expect((await x.admin("reconcile")).status).toBe(200);
	if (!x.t.ledger().discrepancy)
		expect(x.t.orderRow().capturedAmountMinor).toBeLessThanOrEqual(500);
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

it("lets the operator decide zero when zero is proven", async () => {
	const x = await bookedCapture();
	const result = await x.decide(0, await x.freeze(0, 500));
	expect([result.status, x.t.orderRow().capturedAmountMinor, !!x.scope()]).toEqual([200, 0, false]);
});

it.each([
	["an invoice-only read", false],
] as const)("%s started before a two-source confirmation cannot undo it", async (_, failed) => {
	const x = await bookedCapture();
	const read = paused(() => {
		if (failed)
			throw new PaymentProviderError("fake", "secondary lookup failed", {
				order: x.statement(1000),
			});
		return x.statement(1000);
	});
	x.fetch.mockImplementationOnce(read.answer);
	const stale = x.read();
	await read.started;
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(500), corroboratedCaptures: [x.capture] });
	expect((await x.read()).status).toBe(200);
	expect([x.t.orderRow().capturedAmountMinor, x.scope()]).toEqual([500, undefined]);
	read.release();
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
	const read = paused(() => {
		throw captureConflict(x.capture, [500, 1000]);
	});
	x.fetch.mockImplementationOnce(read.answer);
	const delayed = x.read();
	await read.started;
	expect((await x.decide(750, generation)).status).toBe(200);
	read.release();
	await delayed;
	expect([x.t.orderRow().capturedAmountMinor, x.scope()]).toEqual([750, undefined]);
});

it("a corroborated floor cannot clear a conflicting capture reported by a sibling read in the same pass", async () => {
	const x = await confirmBesideDetail((x) => x.statement(1000, receipt("pending")));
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

// A refund still pending at the provider is no releasable hold, so it leaves the floor-preserving rejection.
it("offers the floor-preserving rejection, never 500, when a refund pending at the provider exceeds every claim", async () => {
	const x = await bookedCapture();
	x.fetch.mockResolvedValue(x.statement(500, receipt("pending", 400)));
	await x.read();
	const scope = await disputeCapture(x, [100, 300], "order");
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
	// A stored capture below the refund's claim (no supported path reaches it) fails the balance check.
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

it("an explicit refund verification keeps the capture revision it read under", async () => {
	const x = await bookedCapture();
	const read = paused(() => ({
		...receipt("succeeded"),
		order: x.statement(1000, receipt("succeeded")),
	}));
	x.detail.mockImplementationOnce(read.answer);
	const delayed = x.admin("verify-refunds", { refundIds: ["receipt"] });
	await read.started;
	await x.freeze(500, 1000);
	x.fetch.mockResolvedValue({ ...x.statement(500), corroboratedCaptures: [x.capture] });
	expect((await x.read()).status).toBe(200);
	read.release();
	expect((await delayed).status).toBe(200);
	expect([x.t.orderRow().refundedAmountMinor, x.t.orderRow().capturedAmountMinor]).toEqual([
		125, 500,
	]);
});

it("a confirmation started before a widening cannot clear the wider capture", async () => {
	const x = await bookedCapture();
	await x.freeze(500, 1000);
	const read = paused(() => ({ ...x.statement(500), corroboratedCaptures: [x.capture] }));
	x.fetch.mockImplementationOnce(read.answer);
	const delayed = x.read();
	await read.started;
	x.fetch.mockResolvedValue(x.statement(1500));
	await x.read();
	expect(x.scope()?.claimedMinor).toBe(1500);
	read.release();
	await delayed;
	expect(x.scope()?.claimedMinor).toBe(1500);
});

it("a lower bound cannot come from a read of a previously decided dispute", async () => {
	const x = await bookedCapture();
	const original = await x.freeze(500, 1000);
	const read = paused(() => ({ ...x.statement(200), corroboratedCaptures: [x.capture] }));
	x.fetch.mockImplementationOnce(read.answer);
	const delayed = x.read();
	await read.started;
	expect((await x.decide(500, original)).status).toBe(200);
	await x.freeze(500, 1500);
	x.fetch.mockResolvedValue(x.statement(500));
	read.release();
	await delayed;
	expect(x.scope()?.provenMinor).toBe(500);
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
	true,
])("a typed block books its independent proven capture when another item is rejected = %s", async (rejected) => {
	const { t, capture, admin, scope } = await openCheckout();
	vi.spyOn(t.fake, "fetchRefund").mockImplementation(async (_order, refund) => {
		if (refund === "split") throw captureConflict(capture, [500, 1000], "order");
		return receipt("succeeded", 900, refund);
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
	const current = t.gateway.snapshot(id);
	const read = paused((): PaymentOrderState => {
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
	const fetch = vi.spyOn(t.fake, "fetchOrder").mockImplementationOnce(read.answer);
	const command = t.admin(id, action as AdminAction);
	await read.started;
	try {
		fetch
			.mockRejectedValueOnce(captureConflict(cap, [500, 1000], "order"))
			.mockResolvedValue({ ...current, corroboratedCaptures: [cap] });
		await t.admin(id, "reconcile");
		expect((await t.admin(id, "reconcile")).status).toBe(200);
		expect(t.orderRow().capturedAmountMinor).toBe(500);
		expect(t.ledger().discrepancy).toBeUndefined();
	} finally {
		read.release();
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
	const pending = receipt("pending", 50, "r");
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
		refund: { ...receipt("succeeded", 50, "r"), currency: "AED" },
	});
	vi.spyOn(t.fake, "fetchRefund").mockResolvedValue(receipt("succeeded", 50, "r"));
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
	expect((await resolveCapture(order, 300, disputed.generation)).status).toBe(200);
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

it("a refund decided above every provider success preserves the absence of a success report", async () => {
	const m = await openCheckout();
	m.t.gateway.pay(m.id, 500);
	const base = m.t.gateway.snapshot(m.id);
	const pending = { ...receipt("pending", 125, "r"), disputed: true as const };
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

// A captured fact from an older capture revision is dropped at commit; a differing one keeps a read due.
it.each([
	[
		"every copy claims more than the order",
		(gross: number): [number, number] => [gross + 1, gross + 2],
		true,
	],
] as const)("keeps a valid capture decision when %s", async (_, range, standalone) => {
	const m = await openCheckout();
	const gross = Number(m.t.orderRow().amountMinor);
	const [low, high] = range(gross);
	await m.raise(low, high);
	const block = m.t.ledger().discrepancy;
	expect(block?.captures?.[m.capture]).toBeDefined();
	if (standalone) {
		// A proof larger than the order can capture is isolated before the commit: nothing is booked.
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
	await m.raise(low, high);
	expect(m.scope()).toBeUndefined();
	expect(m.t.orderRow().capturedAmountMinor).toBe(chosen);
});

for (const voided of [true]) {
	it(`can restore an earlier decided gross capture after a downward amendment, voided = ${voided}`, async () => {
		const x = await openCheckout();
		x.t.gateway.pay(x.id, 600);
		expect((await x.admin("reconcile")).status).toBe(200);
		await x.raise(400, 700);
		expect((await x.decide(600, x.scope()?.generation)).status).toBe(200);
		if (voided) {
			x.t.gateway.voidPayment(x.id);
			expect((await x.admin("reconcile")).status).toBe(200);
		}
		expect((await amendCapture(x, 400)).status).toBe(200);
		expect((await amendCapture(x, 600)).status).toBe(200);
		expect(x.t.orderRow().capturedAmountMinor).toBe(600);
	});
}

it("a proof already covered by a decision does not consume room for a different proof", async () => {
	const x = await openCheckout();
	const read = vi.spyOn(x.t.fake, "fetchOrder");
	const raise = async (captures: PaymentProviderError["captures"]) => {
		read.mockRejectedValueOnce(new PaymentProviderError("fake", "copy disagreement", { captures }));
		await x.admin("reconcile");
	};
	await raise(copies(x.capture, 5000, 7000));
	await x.decide(5000, x.scope()?.generation);
	expect((await amendCapture(x, 1000)).status).toBe(200);
	for (let i = 0; i < 2; i++)
		await raise([...copies(x.capture, 5000, 7000), ...copies("second", 6000, 6100)]);
	expect(x.scope()).toBeUndefined();
	expect(x.t.ledger().discrepancy?.captures?.second?.provenMinor).toBe(6000);
	expect(x.t.orderRow().capturedAmountMinor).toBe(7000);
});

it("a new feasible capture before rejection invalidates the rejection token", async () => {
	const x = await openCheckout();
	await x.raise(10001, 10002);
	const old = x.scope()?.generation;
	x.t.gateway.pay(x.id, 500);
	expect((await x.admin("reconcile")).status).toBe(200);
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
	expect((await x.decide(0, old)).body.code).toBe("DECISION_STALE");
	expect(x.t.orderRow().capturedAmountMinor).toBe(500);
});

it("answers 409 with the releasable hold, and releasing it brings a decision back", async () => {
	// The refund's reply is lost: its unresolved command is a hold an operator can release.
	const order = await lostRefundCommand({
		paidMinor: 600,
		refundMinor: 500,
		merchantRefundId: "floor",
		age: false,
	});
	const decide = (minor: number, generation?: string) => resolveCapture(order, minor, generation);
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
