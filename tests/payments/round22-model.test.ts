// Round 22 seeded model (engine review DECISION). Uses the round 21 model's PRNG and row fixture.
// Families: capture plans racing stale reads, claim widening, zero decisions, callback-ID uniqueness
// with the capture callback invariant, partial-decision retries after growth, refunds discovered
// during capture-dispute payment reads (Moyasar), and void replies carrying captures (Moyasar).
//
// The capture callback invariant holds after every step: the sum of the capture callbacks' deltas,
// each ID counted once (as a merchant deduplicates), equals the gross capture the order books.
import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../src/payments/core/types";
import { captureRefundFloor, decideCapture } from "../../src/payments/plugins/capture-command";
import { withDiscrepancy } from "../../src/payments/plugins/discrepancy";
import { appendCallbacks, readCallbacks } from "../../src/payments/plugins/journals";
import { captureGeneration, readLedger, writeLedger } from "../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	type ReduceOptions,
	reduceFacts,
} from "../../src/payments/plugins/order";
import { capturePlanOf, withoutStaleCaptures } from "../../src/payments/plugins/reconcile";
import { decideRefund } from "../../src/payments/plugins/refund-command";
import { snapshotFacts } from "../../src/payments/plugins/snapshot";
import { moyasar } from "../../src/payments/providers/moyasar";
import { makeInstance } from "./_harness";
import * as m from "./providers/moyasar/helpers";

/** A small deterministic PRNG (mulberry32), so a failing sequence can be replayed by its seed. */
function prng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const between = (random: () => number, low: number, high: number) =>
	low + Math.floor(random() * (high - low + 1));

const PROVIDER = { id: "fake" };
const PAYMENT = "pay_1";
const ORDER_MINOR = 10000;
const SEEDS = 96;
const silent = { warn() {} };
const counts: Record<string, number> = {};
const count = (family: string) => {
	counts[family] = (counts[family] ?? 0) + 1;
};

function emptyRow(): OrderRecord {
	return {
		id: "local",
		provider: "fake",
		providerOrderId: "ord",
		orderReferenceId: "order",
		status: "new",
		currency: "SAR",
		amountMinor: ORDER_MINOR,
		capturedAmountMinor: 0,
		refundedAmountMinor: 0,
		pendingRefundAmountMinor: 0,
		voidedAmountMinor: 0,
		canceledAmountMinor: 0,
		version: 0,
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};
}

const baseOptions: ReduceOptions = { owes: () => true, logger: silent };

function apply(
	row: OrderRecord,
	facts: readonly OrderFact[],
	options: Partial<ReduceOptions> = {},
) {
	const { patch } = reduceFacts(row, PROVIDER, facts, { ...baseOptions, ...options });
	return patch ? ({ ...row, ...patch, version: (row.version ?? 0) + 1 } as OrderRecord) : row;
}

const captured = (amountMinor: number): OrderFact => ({
	kind: "captured",
	id: PAYMENT,
	amountMinor,
	currency: "SAR",
});

/** A read's captured fact committed as the engine commits it: dropped when planned under an older revision. */
function commitRead(row: OrderRecord, facts: readonly OrderFact[], plan: Map<string, number>) {
	return apply(row, withoutStaleCaptures(PROVIDER, row, facts, plan, silent));
}

/** Two copies of the payment disagree (`low` proven, `high` claimed): the block freezes the capture. */
function freeze(row: OrderRecord, low: number, high: number): OrderRecord {
	const error = new PaymentProviderError("fake", "capture copies disagree", {
		scope: "order",
		captures: [
			{
				id: PAYMENT,
				currency: "SAR",
				observations: [
					{ source: "list", status: "paid", capturedMinor: high },
					{ source: "detail", status: "captured", capturedMinor: low },
				],
			},
		],
	});
	const blocked = { ...row, ...withDiscrepancy(row, undefined, error, {}) } as OrderRecord;
	return apply(blocked, low > 0 ? [captured(low)] : []);
}

function range(row: OrderRecord) {
	const ledger = readLedger(row.appliedOperations);
	const disputed = ledger.discrepancy?.captures?.[PAYMENT];
	if (!ledger.discrepancy || !disputed) return undefined;
	return { ...disputed, generation: captureGeneration(ledger.discrepancy, disputed) };
}

/** The operator's decision, through the same pure function and refund floor `resolve-capture` uses. */
function decide(row: OrderRecord, amountMinor: number, generation: string | undefined) {
	const ledger = readLedger(row.appliedOperations);
	const result = decideCapture(ledger, PROVIDER, PAYMENT, amountMinor, {
		actor: "model",
		generation,
		refundFloorMinor: captureRefundFloor(row, ledger, PROVIDER, PAYMENT),
	});
	return {
		result,
		row: result.ledger ? apply({ ...row, appliedOperations: writeLedger(result.ledger) }, []) : row,
	};
}

/** Every capture callback ID is unique per event, and the deduplicated deltas sum to the booking. */
function checkCaptureCallbacks(row: OrderRecord, label: string) {
	const owed = readCallbacks(row.callbacks).owed.filter((c) => c.type === "captured");
	const byId = new Map<string, number>();
	for (const callback of owed) {
		if (callback.type !== "captured") continue;
		const seen = byId.get(callback.id);
		expect(seen === undefined || seen === callback.amountMinor, `${label}: ${callback.id}`).toBe(
			true,
		);
		byId.set(callback.id, callback.amountMinor);
	}
	let sum = 0;
	for (const delta of byId.values()) sum += delta;
	expect(sum, `${label}: deduplicated capture deltas`).toBe(row.capturedAmountMinor);
}

it("capture plans racing stale reads: evidence planned under an older revision never undoes a decision", () => {
	for (let seed = 1; seed <= SEEDS; seed++) {
		const random = prng(seed);
		const booked = between(random, 100, 4000);
		let row = apply(emptyRow(), [captured(booked)]);
		const low = between(random, 0, booked);
		const high = between(random, Math.max(low + 1, booked), 8000);
		// A read plans against the row before the freeze, and another against the frozen row.
		const before = capturePlanOf(readLedger(row.appliedOperations));
		row = freeze(row, low, high);
		const during = capturePlanOf(readLedger(row.appliedOperations));
		const scope = range(row);
		if (!scope) throw new Error(`seed ${seed}: no range`);
		const amount = between(random, scope.provenMinor, scope.claimedMinor);
		const decided = decide(row, amount, scope.generation);
		row = decided.row;
		expect(row.capturedAmountMinor, `seed ${seed}`).toBe(amount);
		checkCaptureCallbacks(row, `seed ${seed} decided`);
		// Both stale reads deliver the larger copy; neither moves the decided booking or reopens it.
		for (const plan of random() < 0.5 ? [before, during] : [during, before]) {
			row = commitRead(row, [captured(high)], plan);
			expect([row.capturedAmountMinor, range(row)], `seed ${seed} stale`).toEqual([
				amount,
				undefined,
			]);
			checkCaptureCallbacks(row, `seed ${seed} stale`);
		}
		count("stale capture plans");
	}
});

it("claim widening: a larger credible report widens the claim under a new generation, keeping the booking", () => {
	for (let seed = 1; seed <= SEEDS; seed++) {
		const random = prng(seed);
		const booked = between(random, 100, 3000);
		let row = apply(emptyRow(), [captured(booked)]);
		const low = between(random, 0, booked);
		const high = between(random, Math.max(low + 1, booked), 5000);
		row = freeze(row, low, high);
		const first = range(row);
		if (!first) throw new Error(`seed ${seed}: no range`);
		const bookedBefore = row.capturedAmountMinor;
		const wider = between(random, first.claimedMinor + 1, 9000);
		row = commitRead(row, [captured(wider)], capturePlanOf(readLedger(row.appliedOperations)));
		const second = range(row);
		expect(second?.claimedMinor, `seed ${seed}`).toBe(wider);
		expect(second?.generation, `seed ${seed}`).not.toBe(first.generation);
		expect(row.capturedAmountMinor, `seed ${seed}: the booking stays`).toBe(bookedBefore);
		checkCaptureCallbacks(row, `seed ${seed} widened`);
		// A decision on the narrower range is stale; one on the wider range books.
		expect(() => decide(row, first.provenMinor, first.generation), `seed ${seed}`).toThrow();
		const amount = between(random, second?.provenMinor ?? 0, wider);
		row = decide(row, amount, second?.generation).row;
		expect([row.capturedAmountMinor, range(row)], `seed ${seed}`).toEqual([amount, undefined]);
		checkCaptureCallbacks(row, `seed ${seed} decided`);
		count("claim widening");
	}
});

it("zero decisions: zero is a valid decision when the range holds it, and a correction announces it", () => {
	for (let seed = 1; seed <= SEEDS; seed++) {
		const random = prng(seed);
		const booked = between(random, 1, 6000);
		let row = apply(emptyRow(), [captured(booked)]);
		checkCaptureCallbacks(row, `seed ${seed} booked`);
		row = freeze(row, 0, between(random, booked, 9000));
		const scope = range(row);
		if (!scope) throw new Error(`seed ${seed}: no range`);
		expect(scope.provenMinor, `seed ${seed}`).toBe(0);
		const decided = decide(row, 0, scope.generation);
		row = decided.row;
		expect(decided.result.outcome, `seed ${seed}`).toMatchObject({
			resolution: "updated",
			capturedMinor: 0,
			correction: true,
		});
		expect([row.capturedAmountMinor, range(row)], `seed ${seed}`).toEqual([0, undefined]);
		checkCaptureCallbacks(row, `seed ${seed} zero`);
		// The exact retry is unchanged and moves nothing.
		const retry = decide(row, 0, scope.generation);
		expect(retry.result.outcome.resolution, `seed ${seed}`).toBe("unchanged");
		count("zero decisions");
	}
});

it("callback-ID uniqueness: random capture histories keep every ID to one event and the deltas equal the booking", () => {
	for (let seed = 1; seed <= SEEDS; seed++) {
		const random = prng(seed);
		let row = apply(emptyRow(), [captured(between(random, 100, 2000))]);
		checkCaptureCallbacks(row, `seed ${seed} start`);
		const steps = between(random, 6, 12);
		for (let step = 0; step < steps; step++) {
			const label = `seed ${seed} step ${step}`;
			const scope = range(row);
			const roll = random();
			if (scope && roll < 0.45) {
				const floor = captureRefundFloor(row, readLedger(row.appliedOperations), PROVIDER, PAYMENT);
				const from = Math.max(scope.provenMinor, floor);
				if (from <= scope.claimedMinor)
					row = decide(row, between(random, from, scope.claimedMinor), scope.generation).row;
			} else if (!scope && roll < 0.45) {
				const ledger = readLedger(row.appliedOperations);
				const entry = ledger.entries[`fake:captured:${PAYMENT}`];
				const current = entry?.kind === "captured" ? entry.amountMinor : 0;
				const low = between(random, 0, current);
				row = freeze(row, low, between(random, Math.max(low + 1, current), 9000));
			} else {
				// A plain report: growth, or a copy inside the range, planned on the current row.
				const amount = between(random, 1, 9500);
				row = commitRead(row, [captured(amount)], capturePlanOf(readLedger(row.appliedOperations)));
			}
			checkCaptureCallbacks(row, label);
		}
		count("callback-ID histories");
	}
});

const refundOp = (
	state: NonNullable<PaymentMoneyOperation["state"]>,
	amountMinor: number,
): PaymentMoneyOperation => ({ kind: "refunded", id: "r1", currency: "SAR", amountMinor, state });

function statement(row: OrderRecord, copies: readonly PaymentMoneyOperation[]): PaymentOrderState {
	return {
		raw: {},
		providerOrderId: "ord",
		status: "fully_captured",
		totalAmount: { amount: "100.00", currency: "SAR" },
		capturedAmountMinor: row.capturedAmountMinor,
		refundedAmountMinor: copies
			.filter((copy) => copy.state === "succeeded")
			.reduce((sum, copy) => sum + copy.amountMinor, 0),
		operations: [
			{ kind: "captured", id: PAYMENT, currency: "SAR", amountMinor: row.capturedAmountMinor },
			...copies,
		],
	};
}

it("partial-decision retries after growth: an exact retry never extends; the larger claim's generation does", () => {
	for (let seed = 1; seed <= SEEDS; seed++) {
		const random = prng(seed);
		let row = apply(emptyRow(), [captured(5000)]);
		const claim = between(random, 100, 1500);
		const settled = between(random, 1, claim - 1);
		const grown = between(random, claim + 1, 3000);
		row = apply(row, snapshotFacts(row, statement(row, [refundOp("pending", claim)])));
		row = apply(row, snapshotFacts(row, statement(row, [refundOp("succeeded", settled)])));
		const decideAt = (generation?: string) => {
			const result = decideRefund(readLedger(row.appliedOperations), PROVIDER, "r1", settled, {
				actor: "model",
				...(generation ? { generation } : {}),
			});
			if (result.ledger) row = apply({ ...row, appliedOperations: writeLedger(result.ledger) }, []);
			return result;
		};
		expect(decideAt().outcome.resolution, `seed ${seed}`).toBe("updated");
		expect([row.refundedAmountMinor, row.pendingRefundAmountMinor], `seed ${seed}`).toEqual([
			settled,
			0,
		]);
		row = apply(row, snapshotFacts(row, statement(row, [refundOp("pending", grown)])));
		expect([row.refundedAmountMinor, row.pendingRefundAmountMinor], `seed ${seed} grown`).toEqual([
			settled,
			grown - claim,
		]);
		const before = row.appliedOperations;
		const retries = between(random, 1, 3);
		for (let attempt = 0; attempt < retries; attempt++) {
			const retry = decideAt();
			expect([retry.outcome.resolution, retry.outcome.requestedMinor], `seed ${seed}`).toEqual([
				"unchanged",
				claim,
			]);
			expect(row.appliedOperations, `seed ${seed}: an exact retry changes nothing`).toBe(before);
		}
		expect(() => decideAt("not the current generation"), `seed ${seed}`).toThrow();
		const entry = readLedger(row.appliedOperations).entries["fake:refunded:r1"];
		const generation = entry?.kind === "refunded" ? entry.money?.generation : undefined;
		const extended = decideAt(generation);
		expect([extended.outcome.resolution, extended.outcome.requestedMinor], `seed ${seed}`).toEqual([
			"updated",
			grown,
		]);
		expect([row.refundedAmountMinor, row.pendingRefundAmountMinor], `seed ${seed}`).toEqual([
			settled,
			0,
		]);
		count("partial retries after growth");
	}
});

// Moyasar: a capture dispute reads the payment's own record beside the invoice copy. A refund either
// source reports is never dropped, and the capture is corroborated only when every figure agrees.
const invoice = m.invoiceFixture("invoice-paid");
const listed = invoice.payments?.[0];
if (!listed) throw new Error("fixture invoice has no payment");
const invPath = `/v1/invoices/${invoice.id}`;
const payPath = `/v1/payments/${listed.id}`;

it("refunds discovered during capture-dispute payment reads are kept, and only full agreement corroborates", async () => {
	const ctx = { ...m.silentContext(), disputedCaptures: new Set([listed.id]) };
	for (let seed = 1; seed <= SEEDS; seed++) {
		const random = prng(seed);
		const gross = listed.amount;
		const refundOf = () => (random() < 0.4 ? 0 : between(random, 1, gross));
		const detailRefund = refundOf();
		const copyRefund = random() < 0.5 ? detailRefund : refundOf();
		const payment = (refunded: number) => ({
			...listed,
			status: refunded > 0 ? "refunded" : "captured",
			captured: gross,
			refunded,
		});
		const status = random() < 0.5 ? "initiated" : "paid";
		const http = m.fakeFetch([
			{
				method: "GET",
				path: invPath,
				body: { ...invoice, status, payments: [payment(copyRefund)] },
			},
			{ method: "GET", path: payPath, body: payment(detailRefund) },
		]);
		const provider = moyasar({
			secretKey: m.TEST_SECRET_KEY,
			webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
			fetch: http.fetch,
		});
		let order: PaymentOrderState | undefined;
		try {
			order = await provider.fetchOrder(invoice.id, ctx);
		} catch (error) {
			// A refusal is typed provider evidence, never an untyped failure.
			expect(error, `seed ${seed}`).toBeInstanceOf(PaymentProviderError);
			count("moyasar capture-dispute reads (typed refusal)");
			continue;
		}
		const largest = Math.max(detailRefund, copyRefund);
		expect(order.refundedAmountMinor, `seed ${seed}: no refund is dropped`).toBeGreaterThanOrEqual(
			largest,
		);
		if (detailRefund !== copyRefund) {
			expect(order.corroboratedCaptures ?? [], `seed ${seed}`).not.toContain(listed.id);
			expect(order.incompleteKind, `seed ${seed}`).toBe("gap");
		} else expect(order.corroboratedCaptures ?? [], `seed ${seed}`).toContain(listed.id);
		count("moyasar capture-dispute reads");
	}
});

it("void replies carrying captures: the order books the capture the reply proves, never a void above it", async () => {
	for (let seed = 1; seed <= 24; seed++) {
		const random = prng(seed);
		const gross = listed.amount;
		const preflight = random() < 0.5 ? 0 : gross;
		const options =
			preflight === 0
				? [gross, between(random, 1, gross)]
				: [0, gross, between(random, 1, gross - 1)];
		const reply = options[Math.floor(random() * options.length)] ?? 0;
		const before = {
			...invoice,
			status: preflight === 0 ? "initiated" : "paid",
			payments: [
				{ ...listed, status: preflight === 0 ? "authorized" : "captured", captured: preflight },
			],
		};
		const { fetch } = m.fakeFetch([
			{ method: "POST", path: "/v1/invoices", body: m.invoiceFixture("invoice-created") },
			{ method: "GET", path: invPath, body: before },
			{ method: "GET", path: invPath, body: before },
			{
				method: "POST",
				path: `${payPath}/void`,
				body: { ...listed, status: "voided", captured: reply },
			},
			{
				method: "GET",
				path: invPath,
				body: {
					...before,
					status: "voided",
					payments: [{ ...listed, status: "voided", captured: reply }],
				},
			},
			{ method: "GET", path: payPath, body: { ...listed, status: "voided", captured: reply } },
		]);
		const provider = moyasar({
			secretKey: m.TEST_SECRET_KEY,
			webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
			fetch,
		});
		const app = await makeInstance({
			providers: { moyasar: provider },
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: (gross / 100).toFixed(2), currency: "SAR" },
					description: "Fixture order",
				}),
			},
		});
		expect(
			(await app.startCheckout({ provider: "moyasar", orderReferenceId: "ord_fixture_1" })).status,
			`seed ${seed}`,
		).toBe(200);
		const admin = (op: string) =>
			app.http("POST", `/gcc-payments/admin/orders/${invoice.id}/${op}`, {
				headers: app.adminHeaders,
				body: {},
			});
		expect((await admin("reconcile")).status, `seed ${seed}`).toBe(200);
		const result = await admin("void");
		expect([200, 409], `seed ${seed}: void answered ${result.status}`).toContain(result.status);
		const row = app.orderRow();
		const booked = Number(row.capturedAmountMinor);
		expect(Number(row.voidedAmountMinor), `seed ${seed}`).toBeLessThanOrEqual(booked);
		// The capture the reply newly proves is carried; a zero-raw reply keeps the preflight capture.
		const conflicting = preflight > 0 && reply > 0 && reply !== preflight;
		if (conflicting) {
			// Two positive captures disagree: the smaller is proven and the operator decides the rest.
			const disputed = readLedger(String(row.appliedOperations)).discrepancy?.captures?.[listed.id];
			expect(disputed?.provenMinor, `seed ${seed}`).toBe(Math.min(reply, preflight));
			count("moyasar void replies (conflicting captures frozen)");
		} else {
			expect(result.status, `seed ${seed}`).toBe(200);
			expect(booked, `seed ${seed}`).toBe(preflight === 0 ? reply : preflight);
			count(
				preflight === 0
					? "moyasar void replies (capture carried)"
					: "moyasar void replies (zero-raw or equal)",
			);
		}
	}
});

it("the outbox refuses to drop a distinct money event that reuses an ID, and skips an exact repeat", () => {
	const totals = { capturedAmountMinor: 900, refundedAmountMinor: 0, voidedAmountMinor: 0 };
	const event = {
		id: "fake:captured:pay_1:moved:1",
		type: "captured" as const,
		operationId: PAYMENT,
		amountMinor: 300,
		currency: "SAR",
		totals,
	};
	const once = appendCallbacks(null, [event]);
	// The same event again (its totals may differ: they belong to the write) is skipped.
	const again = appendCallbacks(once, [
		{ ...event, totals: { ...totals, refundedAmountMinor: 5 } },
	]);
	expect(readCallbacks(again).owed).toHaveLength(1);
	expect(() => appendCallbacks(once, [{ ...event, amountMinor: 400 }])).toThrow(
		/two different events/,
	);
	expect(() => appendCallbacks(null, [event, { ...event, amountMinor: -300 }])).toThrow();
});

it("reports the family counts", () => {
	// Runs last in this file: every family above added its seeds.
	expect(Object.keys(counts).length).toBeGreaterThan(0);
	console.info(`round 22 model counts: ${JSON.stringify(counts)}`);
	const out = process.env.GCC_MODEL_COUNTS;
	if (out) writeFileSync(out, JSON.stringify(counts, null, 1));
});
