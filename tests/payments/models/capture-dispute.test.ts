import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import { ledgerKey } from "../../../src/payments/core/ledger";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../../src/payments/core/types";
import {
	type CaptureDecisionScope,
	captureBelowRefundsMessage,
	captureFixedFloor,
	captureRefundFloor,
	decidableCapture,
	decideCapture,
} from "../../../src/payments/plugins/capture-command";
import {
	commitEvidence,
	committedPatch,
	type EvidenceBlock,
	type EvidencePlan,
	ledgerPlan,
} from "../../../src/payments/plugins/commit";
import {
	appendCallbacks,
	type JournalEntry,
	readCallbacks,
} from "../../../src/payments/plugins/journals";
import {
	bookedCaptureMinor,
	captureGeneration,
	type DisputedCapture,
	type Ledger,
	type RefundEntry,
	readLedger,
	writeLedger,
} from "../../../src/payments/plugins/ledger";
import { type CaptureEvent, transitionCapture } from "../../../src/payments/plugins/money-state";
import {
	type OrderFact,
	type OrderRecord,
	type ReduceOptions,
	reduceFacts,
	refundableMinor,
} from "../../../src/payments/plugins/order";
import { decideRefund } from "../../../src/payments/plugins/refund-command";
import { snapshotFacts } from "../../../src/payments/plugins/snapshot";
import {
	adapterInstance,
	captureConflict,
	deferred,
	type Instance,
	makeInstance,
	paidOrder,
	sar,
	silentLogger,
} from "../_harness";
import { invoiceFixture, moyasarAdapter, silentContext } from "../providers/moyasar/helpers";

/** mulberry32, so a failing sequence can be replayed by its seed. */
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

function seeded(seed: number) {
	let state = seed >>> 0;
	const next = (limit: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 2 ** 32) * limit);
	};
	return { next, pick: <T>(items: readonly T[]): T => items[next(items.length)] as T };
}

const PROVIDER = { id: "fake" };
const PAYMENT = "pay_1";
const SEEDS = 96;

function emptyRow(): OrderRecord {
	return {
		id: "local",
		provider: "fake",
		providerOrderId: "ord",
		orderReferenceId: "order",
		status: "new",
		currency: "SAR",
		amountMinor: 10000,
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

const baseOptions: ReduceOptions = { owes: () => true, logger: silentLogger };

function apply(row: OrderRecord, facts: readonly OrderFact[]) {
	const { patch } = reduceFacts(row, PROVIDER, facts, baseOptions);
	return patch ? ({ ...row, ...patch, version: (row.version ?? 0) + 1 } as OrderRecord) : row;
}

const captured = (amountMinor: number): OrderFact => ({
	kind: "captured",
	id: PAYMENT,
	amountMinor,
	currency: "SAR",
});

const planOf = (row: OrderRecord) => ledgerPlan(readLedger(row.appliedOperations));

/** Commits through the guarded commit: capture facts planned under an older revision drop. */
function commitRead(
	row: OrderRecord,
	facts: readonly OrderFact[],
	plan: EvidencePlan,
	block?: EvidenceBlock,
) {
	const patch = committedPatch(commitEvidence(row, PROVIDER, { facts, plan, block }, baseOptions));
	return patch ? ({ ...row, ...patch, version: (row.version ?? 0) + 1 } as OrderRecord) : row;
}

/** Two copies of the payment disagree (`low` proven, `high` claimed): the block freezes the capture. */
function freeze(row: OrderRecord, low: number, high: number): OrderRecord {
	return commitRead(row, low > 0 ? [captured(low)] : [], planOf(row), {
		error: captureConflict(PAYMENT, [low, high], "order"),
		evidence: {},
		bookProven: false,
	});
}

function range(row: OrderRecord) {
	const ledger = readLedger(row.appliedOperations);
	const disputed = ledger.discrepancy?.captures?.[PAYMENT];
	if (!ledger.discrepancy || !disputed) return undefined;
	return { ...disputed, generation: captureGeneration(ledger.discrepancy, disputed) };
}

/** The operator's decision, through the pure function and refund floor `resolve-capture` uses. */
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

function checkCaptureCallbacks(row: OrderRecord, label: string) {
	const byId = new Map<string, number>();
	for (const callback of readCallbacks(row.callbacks).owed) {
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
		const before = planOf(row);
		row = freeze(row, low, high);
		const during = planOf(row);
		const scope = range(row);
		if (!scope) throw new Error(`seed ${seed}: no range`);
		const amount = between(random, scope.provenMinor, scope.claimedMinor);
		row = decide(row, amount, scope.generation).row;
		expect(row.capturedAmountMinor, `seed ${seed}`).toBe(amount);
		checkCaptureCallbacks(row, `seed ${seed} decided`);
		for (const plan of random() < 0.5 ? [before, during] : [during, before]) {
			row = commitRead(row, [captured(high)], plan);
			expect([row.capturedAmountMinor, range(row)], `seed ${seed} stale`).toEqual([
				amount,
				undefined,
			]);
			checkCaptureCallbacks(row, `seed ${seed} stale`);
		}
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
		row = commitRead(row, [captured(wider)], planOf(row));
		const second = range(row);
		expect(second?.claimedMinor, `seed ${seed}`).toBe(wider);
		expect(second?.generation, `seed ${seed}`).not.toBe(first.generation);
		expect(row.capturedAmountMinor, `seed ${seed}: the booking stays`).toBe(bookedBefore);
		checkCaptureCallbacks(row, `seed ${seed} widened`);
		expect(() => decide(row, first.provenMinor, first.generation), `seed ${seed}`).toThrow();
		const amount = between(random, second?.provenMinor ?? 0, wider);
		row = decide(row, amount, second?.generation).row;
		expect([row.capturedAmountMinor, range(row)], `seed ${seed}`).toEqual([amount, undefined]);
		checkCaptureCallbacks(row, `seed ${seed} decided`);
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
		const retry = decide(row, 0, scope.generation);
		expect(retry.result.outcome.resolution, `seed ${seed}`).toBe("unchanged");
	}
});

it("callback-ID uniqueness: random capture histories keep every ID to one event and the deltas equal the booking", () => {
	for (let seed = 1; seed <= SEEDS; seed++) {
		const random = prng(seed);
		let row = apply(emptyRow(), [captured(between(random, 100, 2000))]);
		checkCaptureCallbacks(row, `seed ${seed} start`);
		const steps = between(random, 6, 12);
		for (let step = 0; step < steps; step++) {
			const scope = range(row);
			const roll = random();
			if (scope && roll < 0.45) {
				const floor = captureRefundFloor(row, readLedger(row.appliedOperations), PROVIDER, PAYMENT);
				const from = Math.max(scope.provenMinor, floor);
				if (from <= scope.claimedMinor)
					row = decide(row, between(random, from, scope.claimedMinor), scope.generation).row;
			} else if (!scope && roll < 0.45) {
				const entry = readLedger(row.appliedOperations).entries[`fake:captured:${PAYMENT}`];
				const current = entry?.kind === "captured" ? entry.amountMinor : 0;
				const low = between(random, 0, current);
				row = freeze(row, low, between(random, Math.max(low + 1, current), 9000));
			} else {
				row = commitRead(row, [captured(between(random, 1, 9500))], planOf(row));
			}
			checkCaptureCallbacks(row, `seed ${seed} step ${step}`);
		}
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
	}
});

const invoice = invoiceFixture("invoice-paid");
const listed = invoice.payments?.[0];
if (!listed) throw new Error("fixture invoice has no payment");
const invPath = `/v1/invoices/${invoice.id}`;
const payPath = `/v1/payments/${listed.id}`;

// A Moyasar capture dispute reads the payment's own record beside the invoice copy.
it("refunds discovered during capture-dispute payment reads are kept, and only full agreement corroborates", async () => {
	const ctx = { ...silentContext(), disputedCaptures: new Set([listed.id]) };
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
		const { provider } = moyasarAdapter([
			{
				method: "GET",
				path: invPath,
				body: { ...invoice, status, payments: [payment(copyRefund)] },
			},
			{ method: "GET", path: payPath, body: payment(detailRefund) },
		]);
		let order: PaymentOrderState | undefined;
		try {
			order = await provider.fetchOrder(invoice.id, ctx);
		} catch (error) {
			expect(error, `seed ${seed}`).toBeInstanceOf(PaymentProviderError);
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
		const voided = { ...listed, status: "voided", captured: reply };
		const { provider } = moyasarAdapter([
			{ method: "POST", path: "/v1/invoices", body: invoiceFixture("invoice-created") },
			{ method: "GET", path: invPath, body: before },
			{ method: "GET", path: invPath, body: before },
			{ method: "POST", path: `${payPath}/void`, body: voided },
			{ method: "GET", path: invPath, body: { ...before, status: "voided", payments: [voided] } },
			{ method: "GET", path: payPath, body: voided },
		]);
		const app = await adapterInstance(provider, { amountMinor: gross });
		expect(
			(await app.startCheckout({ provider: "moyasar", orderReferenceId: "ord_fixture_1" })).status,
			`seed ${seed}`,
		).toBe(200);
		expect((await app.admin(invoice.id, "reconcile")).status, `seed ${seed}`).toBe(200);
		const result = await app.admin(invoice.id, "void");
		expect([200, 409], `seed ${seed}: void answered ${result.status}`).toContain(result.status);
		const row = app.orderRow();
		const booked = Number(row.capturedAmountMinor);
		expect(Number(row.voidedAmountMinor), `seed ${seed}`).toBeLessThanOrEqual(booked);
		if (preflight > 0 && reply > 0 && reply !== preflight) {
			// Two positive captures disagree: the smaller is proven and the operator decides the rest.
			const disputed = app.ledger().discrepancy?.captures?.[listed.id];
			expect(disputed?.provenMinor, `seed ${seed}`).toBe(Math.min(reply, preflight));
		} else {
			expect(result.status, `seed ${seed}`).toBe(200);
			expect(booked, `seed ${seed}`).toBe(preflight === 0 ? reply : preflight);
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
	// The totals belong to the write, so a repeat with other totals is still the same event.
	const again = appendCallbacks(once, [
		{ ...event, totals: { ...totals, refundedAmountMinor: 5 } },
	]);
	expect(readCallbacks(again).owed).toHaveLength(1);
	expect(() => appendCallbacks(once, [{ ...event, amountMinor: 400 }])).toThrow(
		/two different events/,
	);
	expect(() => appendCallbacks(null, [event, { ...event, amountMinor: -300 }])).toThrow();
});

const GRID = [0, 100, 200, 300, 400, 500, 600, 700];

it("offers a valid action in every floor state, and the 409 states only its scope's numbers", () => {
	for (const proven of GRID)
		for (const claimed of GRID.filter((value) => value >= proven))
			for (const ceiling of GRID)
				for (const floor of GRID)
					for (const fixed of GRID.filter((value) => value <= floor)) {
						const disputed = { provenMinor: proven, claimedMinor: claimed };
						const range = decidableCapture(disputed, floor, ceiling, fixed);
						const label = JSON.stringify({ proven, claimed, ceiling, floor, fixed, range });
						const kinds = [
							range.decidable !== null,
							range.rejectable !== undefined,
							range.shortfallMinor !== undefined,
						].filter(Boolean);
						expect(kinds, label).toHaveLength(1);
						if (range.decidable) {
							expect(range.decidable.fromMinor, label).toBe(Math.max(proven, floor));
							expect(range.decidable.toMinor, label).toBe(Math.min(claimed, ceiling));
							expect(range.decidable.fromMinor, label).toBeLessThanOrEqual(range.decidable.toMinor);
							continue;
						}
						if (range.rejectable) {
							// The rejection books exactly the floor, only when no copy fits whatever is released.
							expect(range.rejectable, label).toEqual({ fromMinor: floor, toMinor: floor });
							expect(floor, label).toBeLessThanOrEqual(ceiling);
							expect(proven > ceiling || fixed > Math.min(claimed, ceiling), label).toBe(true);
							continue;
						}
						const short = range.shortfallMinor ?? 0;
						expect(short, label).toBeGreaterThan(0);
						expect(range.releasableMinor, label).toBe(floor - fixed);
						const releasable = range.releasableMinor ?? 0;
						const waiting = range.awaitingProviderMinor ?? 0;
						// Only floor beyond the ceiling that no operator can release waits for the provider.
						expect(short, label).toBe(Math.min(short, releasable) + waiting);
						if (waiting > 0) expect(waiting, label).toBe(fixed - ceiling);
						const after = decidableCapture(
							disputed,
							floor - Math.min(short, releasable),
							ceiling,
							fixed,
						);
						if (waiting === 0)
							expect(after.decidable !== null || after.rejectable !== undefined, label).toBe(true);
						else expect(after.awaitingProviderMinor, label).toBe(waiting);
						const scope: CaptureDecisionScope = {
							captureId: "pay-grid",
							generation: "gen",
							provenMinor: proven,
							claimedMinor: claimed,
							observedMinor: [...new Set([proven, claimed])],
							bookedMinor: 0,
							refundFloorMinor: floor,
							ceilingMinor: ceiling,
							...range,
						};
						const message = captureBelowRefundsMessage(scope);
						const allowed = new Set([
							floor,
							short,
							floor - short,
							ceiling,
							proven,
							claimed,
							releasable,
							Math.min(short, releasable),
							waiting,
						]);
						for (const number of message.match(/\d+/g) ?? [])
							expect(allowed.has(Number(number)), `${number} in ${message}`).toBe(true);
						expect(message).toContain(`need ${floor} minor units`);
						expect(message).toContain(`${short} more than the ${floor - short}`);
						expect(message).toContain(`can capture ${ceiling} for it`);
						expect(message).toContain(`claim ${proven} to ${claimed}`);
						if (Math.min(short, releasable) > 0) {
							expect(message).toContain(
								`${releasable} of that floor is held by refund reservations`,
							);
							expect(message).toContain(`release at least ${Math.min(short, releasable)} of them`);
						} else expect(message).toContain("nothing of that floor can be released");
						if (waiting > 0) expect(message).toContain(`the other ${waiting} is held by refunds`);
						else expect(message).not.toContain("the other");
					}
});

const KINDS = [
	"pending",
	"pendingObserved",
	"pendingConfirmed",
	"awaiting",
	"unproven",
	"unprovenConfirmed",
	"settled",
	"providerPending",
	"disputed",
	"omitted",
	"unexplained",
] as const;
type Kind = (typeof KINDS)[number];

/** A floor state split into money an operator can release and money only the provider moves. */
function floorState(kind: Kind, i: number, amount: number, other: number) {
	const key = `key-${i}`;
	const refund = (id: string, fields: Partial<RefundEntry>): [string, RefundEntry] => [
		ledgerKey(PROVIDER, { kind: "refunded", id }),
		{ kind: "refunded", id, ...fields },
	];
	const pending: JournalEntry = {
		key: `["refund","ref-${i}"]`,
		hash: `h${i}`,
		id: `cmd-${i}`,
		state: "pending",
		operation: "refund",
		providerOrderId: "order",
		requestKey: key,
		reference: `ref-${i}`,
		amountMinor: amount,
		currency: "SAR",
		reservedAt: 0,
	};
	const unproven: JournalEntry = {
		key: `["refund","ref-${i}"]`,
		hash: `h${i}`,
		id: `cmd-${i}`,
		state: "completed",
		result: { refundId: `bound-${i}` },
		binding: { reference: `ref-${i}`, amountMinor: amount, requestKey: key, currency: "SAR" },
		unproven: true,
	};
	const carrier = (observed: boolean) =>
		refund(`carrier-${i}`, {
			succeeded: {
				amountMinor: other,
				requestKey: key,
				...(observed ? { keyObserved: true as const } : {}),
			},
		});
	switch (kind) {
		case "pending":
			return { journal: [pending], entries: [], fixed: 0, releasable: amount };
		case "pendingObserved":
			return { journal: [pending], entries: [carrier(true)], fixed: other, releasable: amount };
		case "pendingConfirmed":
			return {
				journal: [pending],
				entries: [carrier(false)],
				fixed: other + amount,
				releasable: 0,
			};
		case "awaiting":
			return {
				journal: [
					{
						key: `["refund","ref-${i}"]`,
						hash: `h${i}`,
						id: `cmd-${i}`,
						state: "completed",
						result: { refundId: `verified-${i}`, resolvedByOperator: true },
						awaiting: {
							operation: "refund",
							providerOrderId: "order",
							requestKey: key,
							reference: `ref-${i}`,
							amountMinor: amount,
							currency: "SAR",
							reservedAt: 0,
							refundId: `verified-${i}`,
						},
					} satisfies JournalEntry,
				],
				entries: [],
				fixed: amount,
				releasable: 0,
			};
		case "unproven":
			return {
				journal: [unproven],
				entries: [
					refund(`bound-${i}`, { succeeded: { amountMinor: amount, reference: `ref-${i}` } }),
				],
				fixed: amount,
				releasable: amount,
			};
		case "unprovenConfirmed":
			return {
				journal: [unproven],
				entries: [
					refund(`bound-${i}`, { succeeded: { amountMinor: amount, reference: `ref-${i}` } }),
					carrier(false),
				],
				fixed: amount + other + amount,
				releasable: 0,
			};
		case "settled":
			return {
				journal: [],
				entries: [refund(`settled-${i}`, { succeeded: { amountMinor: amount } })],
				fixed: amount,
				releasable: 0,
			};
		case "providerPending":
			return {
				journal: [],
				entries: [refund(`open-${i}`, { open: { state: "pending", amountMinor: amount } })],
				fixed: amount,
				releasable: 0,
			};
		case "disputed":
			return {
				journal: [],
				entries: [
					refund(`disputed-${i}`, {
						open: { state: "pending", amountMinor: amount },
						money: { floorMinor: 0, claimMinor: amount, generation: `g${i}`, disputed: true },
					}),
				],
				fixed: 0,
				releasable: amount,
			};
		case "omitted":
			return {
				journal: [],
				entries: [
					refund(`omitted-${i}`, {
						open: { state: "pending", amountMinor: amount },
						money: {
							floorMinor: 0,
							claimMinor: amount,
							generation: `g${i}`,
							omitted: {
								observedAt: "2026-12-01T00:00:00.000Z",
								claimMinor: amount,
								generation: `g${i}`,
							},
						},
					}),
				],
				fixed: 0,
				releasable: amount,
			};
		case "unexplained":
			return { journal: [], entries: [], unexplained: amount, fixed: 0, releasable: amount };
	}
}

it("derives the fixed and releasable floors from journal states, and every state names a valid step", () => {
	for (let seed = 1; seed <= 600; seed++) {
		const r = seeded(seed);
		const kinds = Array.from({ length: 1 + r.next(4) }, () => r.pick(KINDS));
		const journal: JournalEntry[] = [];
		const ledger: Ledger = { entries: {} };
		let fixed = 0;
		let releasable = 0;
		let unexplained = 0;
		kinds.forEach((kind, i) => {
			const amount = 50 * (1 + r.next(20));
			// A carrier of another amount than its command, so it never settles the command on its own.
			const other = amount + 50 * (1 + r.next(4));
			const state = floorState(kind, i, amount, other);
			journal.push(...state.journal);
			for (const [k, entry] of state.entries) ledger.entries[k] = entry;
			fixed += state.fixed;
			releasable += state.releasable;
			unexplained += state.unexplained ?? 0;
		});
		const captureId = "cap";
		ledger.entries[ledgerKey(PROVIDER, { kind: "captured", id: captureId })] = {
			kind: "captured",
			id: captureId,
			amountMinor: 20000,
		};
		// Sometimes another capture books part of what the refunds need.
		const elsewhere = r.next(3) === 0 ? 50 * r.next(30) : 0;
		if (elsewhere > 0)
			ledger.entries[ledgerKey(PROVIDER, { kind: "captured", id: "elsewhere" })] = {
				kind: "captured",
				id: "elsewhere",
				amountMinor: elsewhere,
			};
		if (unexplained > 0)
			ledger.discrepancy = {
				reason: "unexplained refunds",
				observedAt: "2026-12-01T00:00:00.000Z",
				generation: `block-${seed}`,
				unexplained: {
					refunds: {
						requiredMinor: unexplained,
						unexplainedMinor: unexplained,
						raisedAt: "2026-12-01T00:00:00.000Z",
					},
				},
			};
		const order = {
			id: `order-${seed}`,
			amountMinor: 100000,
			moneyCommands: JSON.stringify(journal),
		} as unknown as OrderRecord;
		const label = JSON.stringify({ seed, kinds, elsewhere });
		const floor = captureRefundFloor(order, ledger, PROVIDER, captureId);
		const fixedFloor = captureFixedFloor(order, ledger, PROVIDER, captureId);
		expect(floor, label).toBe(Math.max(0, fixed + releasable - elsewhere));
		expect(fixedFloor, label).toBe(Math.max(0, fixed - elsewhere));

		for (const [proven, claimed, ceiling] of [
			[0, floor, 100000],
			[50, Math.max(50, floor - 100), 100000],
			[Math.max(0, fixedFloor - 50), Math.max(0, fixedFloor - 50), 100000],
			[100, 200, Math.max(0, floor - 50)],
		] as const) {
			const range = decidableCapture(
				{ provenMinor: proven, claimedMinor: Math.max(proven, claimed) },
				floor,
				ceiling,
				fixedFloor,
			);
			const where = `${label} ${JSON.stringify({ proven, claimed, ceiling, range })}`;
			const steps = [
				range.decidable !== null,
				range.rejectable !== undefined,
				range.shortfallMinor !== undefined,
			].filter(Boolean);
			expect(steps, where).toHaveLength(1);
			if (range.shortfallMinor !== undefined) {
				expect(range.releasableMinor, where).toBe(floor - fixedFloor);
				expect(
					Math.min(range.shortfallMinor, range.releasableMinor ?? 0) +
						(range.awaitingProviderMinor ?? 0),
					where,
				).toBe(range.shortfallMinor);
			}
			// What no operator can release above every claim is the floor-preserving rejection.
			if (fixedFloor > Math.min(Math.max(proven, claimed), ceiling) && floor <= ceiling)
				expect(range.rejectable, where).toEqual({ fromMinor: floor, toMinor: floor });
		}
	}
});

// Every input to the generation is a scope field, so a DECISION_STALE scope shows what moved.
it("changes a held capture's generation exactly when a scope field changes", () => {
	for (let seed = 1; seed <= 200; seed++) {
		const { next } = seeded(seed * 2654435761);
		const key = "fake:captured:cap";
		let minted = 0;
		const context = { now: new Date(0), mint: () => `gen-${++minted}` };
		const proven = 100 * next(10);
		const claimed = proven + 100 * (1 + next(10));
		const captures: Record<string, DisputedCapture> = {
			cap: {
				provenMinor: proven,
				claimedMinor: claimed,
				generation: "gen-0",
				observedMinor: [proven, claimed],
			},
		};
		const entries: Ledger["entries"] = {
			[key]: {
				kind: "captured",
				id: "cap",
				amountMinor: next(2) ? proven : Math.max(0, proven - 100),
			},
		};
		const visible = () => {
			const held = captures.cap;
			const entry = entries[key];
			return JSON.stringify([
				held?.provenMinor,
				held?.claimedMinor,
				held?.observedMinor,
				entry?.kind === "captured" ? bookedCaptureMinor(entry) : 0,
			]);
		};
		for (let step = 0; step < 8; step++) {
			const before = { generation: captures.cap?.generation, visible: visible() };
			const pick = next(3);
			const value = 50 * next(50);
			const event: CaptureEvent =
				pick === 0
					? { kind: "report", amountMinor: value }
					: pick === 1
						? {
								kind: "conflict",
								provenMinor: Math.min(value, value + 50 * next(4)),
								claimedMinor: value + 50 * next(4),
								generation: captures.cap?.generation ?? "",
							}
						: { kind: "lower", amountMinor: value };
			transitionCapture({ entries, captures }, key, "cap", event, context);
			const where = JSON.stringify({ seed, step, event, before, after: visible() });
			expect(captures.cap?.generation !== before.generation, where).toBe(
				visible() !== before.visible,
			);
		}
	}
});

/** The capture the order books, and capture callbacks whose unique deltas sum to it. */
function books(t: Instance, amount: number) {
	expect(t.orderRow().capturedAmountMinor).toBe(amount);
	const events = t.callbacksOf("onCaptured").map(
		(c) =>
			c.ctx as {
				callbackId: string;
				event: { amountMinor: number };
				totals: { capturedAmountMinor: number };
			},
	);
	expect(new Set(events.map((event) => event.callbackId)).size).toBe(events.length);
	expect(events.reduce((sum, c) => sum + c.event.amountMinor, 0)).toBe(amount);
	expect(events.at(-1)?.totals.capturedAmountMinor).toBe(amount);
}

interface Scope {
	generation: string;
	decidable: { fromMinor: number; toMinor: number } | null;
	rejectable?: { fromMinor: number; toMinor: number };
	observedMinor?: number[];
}

/** A paid, reconciled order whose reads answer `observation(initial)` until a test changes them. */
async function model(ref: string, initial: number) {
	const order = await paidOrder({ ref, paidMinor: initial });
	const { t, id, capture } = order;
	const base = t.gateway.snapshot(id);
	const observation = (amountMinor: number, corroborated = false) => ({
		...base,
		capturedAmountMinor: amountMinor,
		operations: [{ kind: "captured" as const, id: capture, currency: "SAR" as const, amountMinor }],
		...(corroborated ? { corroboratedCaptures: [capture] } : {}),
	});
	const reads = vi.spyOn(t.fake, "fetchOrder").mockResolvedValue(observation(initial));
	const held = () => t.ledger().discrepancy?.captures?.[capture];
	const reconcile = () => order.admin("reconcile");
	books(t, initial);
	return {
		...order,
		initial,
		gross: Number(t.orderRow().amountMinor),
		observation,
		reads,
		held,
		reconcile,
		webhook: () => t.webhook({ type: "paid", orderId: id }),
		books: (amount: number) => books(t, amount),
		conflict: (values: readonly number[]) => captureConflict(capture, values, "order"),
		decide: (minor: number, generation?: string) =>
			order.admin("resolve-capture", {
				captureId: capture,
				generation,
				capturedAmount: sar(minor),
			}),
		amend: (minor: number) =>
			order.admin("amend-capture", {
				captureId: capture,
				decisionId: t.ledger().captureDecisions?.at(-1)?.id,
				capturedAmount: sar(minor),
				reason: "Matched the settlement statement",
			}),
		view: async () =>
			((await order.admin()).body as { discrepancy?: { captures?: Record<string, Scope> } })
				.discrepancy?.captures?.[capture],
		async freeze(low: number, high: number, scope?: "order") {
			reads.mockRejectedValueOnce(captureConflict(capture, [low, high], scope));
			await reconcile();
			expect([held()?.provenMinor, held()?.claimedMinor]).toEqual([low, high]);
		},
	};
}

type Model = Awaited<ReturnType<typeof model>>;

for (const seed of [1, 2, 3, 4, 5, 6]) {
	it(`capture decisions racing a read and HTTP retries, seed ${seed}`, async () => {
		const m = await model("review", 500);
		await m.freeze(500, 1000, "order");
		const gen = m.held()?.generation;
		const start = deferred(),
			finish = deferred();
		m.reads.mockImplementationOnce(async () => {
			start.resolve();
			await finish.promise;
			return m.observation(1000);
		});
		const delayed = m.reconcile();
		await start.promise;
		const amounts = seed % 2 ? [600 + seed, 900 - seed] : [900 - seed, 600 + seed];
		const results = await Promise.all(amounts.map((amount) => m.decide(amount, gen)));
		finish.resolve();
		await delayed;
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		const winner = amounts[results.findIndex((r) => r.status === 200)];
		if (winner === undefined) throw new Error("expected one winning decision");
		expect((await m.decide(winner, gen)).body.capture).toBe("unchanged");
		expect(m.t.orderRow().capturedAmountMinor).toBe(winner);
		expect(m.t.ledger().captureDecisions).toHaveLength(1);
	});
}

for (let seed = 1; seed <= 16; seed++) {
	it(`HTTP movements, competing decisions and stale reads, seed ${seed}`, async () => {
		const m = await model(`model-${seed}`, 300 + 13 * seed);
		const hi = m.initial + 200,
			wide = hi + seed;
		await m.freeze(0, hi);
		m.books(m.initial);
		const old = m.held()?.generation;
		m.reads.mockResolvedValue(m.observation(wide));
		expect((await m.webhook()).status).toBe(200);
		m.books(m.initial);
		expect(m.held()?.claimedMinor).toBe(wide);
		const gen = m.held()?.generation;
		expect((await m.decide(0, old)).status).toBe(409);
		m.books(m.initial);
		const started = deferred(),
			release = deferred();
		m.reads.mockImplementationOnce(async () => {
			started.resolve();
			await release.promise;
			return m.observation(wide + 1000);
		});
		const delayed = m.reconcile();
		await started.promise;
		const amounts = seed % 2 ? [0, seed] : [seed, 0];
		const race = await Promise.all(amounts.map((a) => m.decide(a, gen)));
		release.resolve();
		await delayed;
		expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
		const winner = amounts[race.findIndex((r) => r.status === 200)];
		if (winner === undefined) throw new Error("no winning decision");
		expect(m.held()).toBeUndefined();
		m.books(winner);
		expect((await m.decide(winner, gen)).body.capture).toBe("unchanged");
		m.books(winner);
		m.reads.mockResolvedValue(m.observation(wide + 1));
		expect((await m.reconcile()).status).toBe(200);
		m.books(winner);
		expect(m.held()?.claimedMinor).toBe(wide + 1);
		expect((await m.decide(m.initial, m.held()?.generation)).status).toBe(200);
		m.books(m.initial);
	});

	it(`a webhook widening fences an older two-source confirmation, seed ${seed}`, async () => {
		const m = await model(`model-${seed}`, 300 + 13 * seed);
		const hi = m.initial + seed;
		await m.freeze(m.initial, hi);
		m.books(m.initial);
		const started = deferred(),
			finish = deferred();
		m.reads.mockImplementationOnce(async () => {
			started.resolve();
			await finish.promise;
			return m.observation(m.initial, true);
		});
		const delayed = m.reconcile();
		await started.promise;
		m.reads.mockResolvedValue(m.observation(hi + 1));
		expect((await m.webhook()).status).toBe(200);
		expect(m.held()?.claimedMinor).toBe(hi + 1);
		const latest = m.held()?.generation;
		m.books(m.initial);
		finish.resolve();
		await delayed;
		m.books(m.initial);
		expect(m.held()?.generation).toBe(latest);
	});
}

for (let seed = 1; seed <= 12; seed++) {
	it(`a replan reads the replacement block, then races a second writer, seed ${seed}`, async () => {
		const m = await model("review", 300 + 13 * seed);
		const start = deferred(),
			resume = deferred(),
			second = deferred(),
			finish = deferred();
		m.reads.mockImplementationOnce(async () => {
			start.resolve();
			await resume.promise;
			return m.observation(m.initial);
		});
		const pending = seed % 2 ? m.reconcile() : m.webhook();
		await start.promise;
		const hi = m.initial + seed;
		await m.freeze(m.initial, hi);
		const token = m.held()?.generation;
		m.reads.mockImplementationOnce(async () => {
			second.resolve();
			await finish.promise;
			return m.observation(m.initial, true);
		});
		resume.resolve();
		await second.promise;
		let expected = m.initial;
		try {
			if (seed % 3 === 0) {
				m.reads.mockResolvedValueOnce(m.observation(hi + 3));
				await m.webhook();
				expect(m.held()?.claimedMinor).toBe(hi + 3);
			} else {
				expected += seed;
				expect((await m.decide(expected, token)).status).toBe(200);
				expect((await m.decide(expected, token)).body.capture).toBe("unchanged");
			}
		} finally {
			finish.resolve();
		}
		expect((await pending).status).toBe(200);
		m.books(expected);
		expect(m.held()?.claimedMinor).toBe(seed % 3 === 0 ? hi + 3 : undefined);
	});
}

for (let seed = 1; seed <= 16; seed++) {
	it(`four cycles of capture corrections and increases, seed ${seed}`, async () => {
		const m = await model(`model-${seed}`, 300 + 13 * seed);
		const { next } = seeded(seed);
		let high = m.initial;
		let booked = m.initial;
		for (let cycle = 0; cycle < 4; cycle++) {
			high += next(80) + 1;
			await m.freeze(0, high);
			m.books(booked);
			let token = m.held()?.generation;
			// An unseen value changes the generation even inside the range; a seen one keeps it.
			const seen = new Set([0, high]);
			for (let i = 0; i < 2; i++) {
				const reported = next(2) ? high + 1 + next(50) : next(high + 1);
				m.reads.mockResolvedValue(m.observation(reported));
				expect((await (next(2) ? m.webhook() : m.reconcile())).status).toBe(200);
				m.books(booked);
				if (reported > high) high = reported;
				if (seen.has(reported)) expect(m.held()?.generation).toBe(token);
				else {
					expect(m.held()?.generation).not.toBe(token);
					token = m.held()?.generation;
				}
				seen.add(reported);
				expect(m.held()?.observedMinor).toEqual([...seen].sort((a, b) => a - b));
				expect(m.held()?.claimedMinor).toBe(high);
			}
			booked = cycle === 0 ? 0 : cycle === 2 ? m.initial : next(high + 1);
			expect((await m.decide(booked, token)).status).toBe(200);
			m.books(booked);
			expect((await m.decide(booked, token)).body.capture).toBe("unchanged");
			m.books(booked);
		}
	});
}

// Each family lands evidence read before a decision or confirmation; it must change nothing.

/** The refund every family's reads report: small, so any decision above it fits. */
const REFUND_MINOR = 10;

/** The capture the race leaves booked: the decision's, or the confirmed proven amount. */
async function race(m: Model, seed: number): Promise<number> {
	if (seed % 2 === 1) {
		const winner = m.initial - seed;
		expect((await m.decide(winner, m.held()?.generation)).status).toBe(200);
		expect(m.held()).toBeUndefined();
		m.books(winner);
		return winner;
	}
	m.reads.mockResolvedValueOnce(m.observation(m.initial, true));
	expect((await m.reconcile()).status).toBe(200);
	expect(m.held()).toBeUndefined();
	m.books(m.initial);
	return m.initial;
}

/** A decision may go below the booking, a confirmation not. */
async function freezeFor(m: Model, seed: number): Promise<{ hi: number }> {
	const hi = m.initial + 100 + seed;
	await m.freeze(seed % 2 === 1 ? 0 : m.initial, hi);
	m.books(m.initial);
	return { hi };
}

/** An order a provider call attached, read before the race: a larger capture beside the refund. */
function staleOrder(m: Model, capturedMinor: number, refundId: string) {
	const seen = m.observation(capturedMinor);
	return {
		...seen,
		refundedAmountMinor: REFUND_MINOR,
		operations: [
			...seen.operations,
			{
				kind: "refunded" as const,
				id: refundId,
				currency: "SAR" as const,
				amountMinor: REFUND_MINOR,
				state: "succeeded" as const,
			},
		],
	};
}

/** A typed conflict read before the race, outside any range the race reviewed. */
const staleConflict = (m: Model, hi: number) => captureConflict(m.capture, [1, hi + 40], "order");

for (let seed = 1; seed <= 16; seed++) {
	const races = seed % 2 === 1 ? "a decision" : "a confirmation";
	const ref = `model-${seed}`;
	const initial = 300 + 13 * seed;

	it(`attachment writer: a failed refund reply's stale order loses to ${races}, seed ${seed}`, async () => {
		const m = await model(ref, initial);
		const started = deferred(),
			finish = deferred();
		let attached: ReturnType<typeof staleOrder> | undefined;
		vi.spyOn(m.fake, "refund").mockImplementation(async () => {
			started.resolve();
			await finish.promise;
			throw new PaymentProviderError("fake", "follow-up read failed", { order: attached });
		});
		const refund = m.admin("refund", { totalAmount: sar(REFUND_MINOR), merchantRefundId: "fam-a" });
		await started.promise;
		const { hi } = await freezeFor(m, seed);
		attached = staleOrder(m, hi + 50, "fam-a-refund");
		const booked = await race(m, seed);
		finish.resolve();
		await refund;
		expect(m.held()).toBeUndefined();
		m.books(booked);
	});

	it(`verification: a named refund read's stale order loses to ${races}, seed ${seed}`, async () => {
		const m = await model(ref, initial);
		const { hi } = await freezeFor(m, seed);
		const started = deferred(),
			finish = deferred();
		vi.spyOn(m.fake, "fetchRefund").mockImplementation(async (_order, id) => {
			started.resolve();
			await finish.promise;
			return {
				kind: "refunded",
				id,
				currency: "SAR",
				amountMinor: REFUND_MINOR,
				state: "succeeded",
				order: staleOrder(m, hi + 50, id),
			};
		});
		const verify = m.admin("verify-refunds", { refundIds: ["fam-b-refund"] });
		await started.promise;
		const booked = await race(m, seed);
		finish.resolve();
		expect((await verify).status).toBe(200);
		expect(m.held()).toBeUndefined();
		expect(m.t.orderRow().refundedAmountMinor).toBe(REFUND_MINOR);
		m.books(booked);
	});

	it(`command reply: a refund success carrying a stale order loses to ${races}, seed ${seed}`, async () => {
		const m = await model(ref, initial);
		const started = deferred(),
			finish = deferred();
		let attached: ReturnType<typeof staleOrder> | undefined;
		vi.spyOn(m.fake, "refund").mockImplementation(async (id, args) => {
			started.resolve();
			await finish.promise;
			return {
				providerOrderId: id,
				refundId: "fam-c-refund",
				state: "succeeded",
				amountMinor: REFUND_MINOR,
				raw: {},
				operations: [
					{
						kind: "refunded",
						id: "fam-c-refund",
						currency: "SAR",
						amountMinor: REFUND_MINOR,
						state: "succeeded",
						requestKey: args.idempotencyKey,
					},
				],
				...(attached ? { order: attached } : {}),
			};
		});
		const refund = m.admin("refund", { totalAmount: sar(REFUND_MINOR), merchantRefundId: "fam-c" });
		await started.promise;
		const { hi } = await freezeFor(m, seed);
		attached = staleOrder(m, hi + 50, "fam-c-refund");
		const booked = await race(m, seed);
		finish.resolve();
		expect((await refund).status).toBe(200);
		expect(m.held()).toBeUndefined();
		expect(m.t.orderRow().refundedAmountMinor).toBe(REFUND_MINOR);
		m.books(booked);
	});

	it(`failed-read attachment: a reconcile's stale attached order loses to ${races}, seed ${seed}`, async () => {
		const m = await model(ref, initial);
		const { hi } = await freezeFor(m, seed);
		const started = deferred(),
			finish = deferred();
		m.reads.mockImplementationOnce(async () => {
			started.resolve();
			await finish.promise;
			throw new PaymentProviderError("fake", "secondary lookup failed", {
				order: m.observation(hi + 50),
			});
		});
		const delayed = m.reconcile();
		await started.promise;
		const booked = await race(m, seed);
		finish.resolve();
		await delayed;
		expect(m.held()).toBeUndefined();
		m.books(booked);
	});

	it(`typed block: a stale typed conflict from a reconcile and a refund read loses to ${races}, seed ${seed}`, async () => {
		const m = await model(ref, initial);
		const { hi } = await freezeFor(m, seed);
		const started = deferred(),
			finish = deferred(),
			detailStarted = deferred();
		m.reads.mockImplementationOnce(async () => {
			started.resolve();
			await finish.promise;
			throw staleConflict(m, hi);
		});
		vi.spyOn(m.fake, "fetchRefund").mockImplementation(async () => {
			detailStarted.resolve();
			await finish.promise;
			throw staleConflict(m, hi);
		});
		const delayed = m.reconcile();
		const verify = m.admin("verify-refunds", { refundIds: ["fam-e-refund"] });
		await Promise.all([started.promise, detailStarted.promise]);
		const booked = await race(m, seed);
		finish.resolve();
		await Promise.all([delayed, verify]);
		expect(m.held()).toBeUndefined();
		m.books(booked);
	});
}

const checkoutId = async (t: Instance, ref: string) =>
	String((await t.startCheckout({ orderReferenceId: ref })).body.providerOrderId);

/** The operator's decision on the dispute's current generation. */
const resolveHeld = (t: Instance, id: string, captureId: string, amount: number) =>
	t.admin(id, "resolve-capture", {
		captureId,
		generation: t.ledger().discrepancy?.captures?.[captureId]?.generation,
		capturedAmount: sar(amount),
	});

/** An order paid 510 whose first read disputes the capture between `low` and `high`. */
async function scenario(low = 410, high = 720) {
	const t = await makeInstance();
	const id = await checkoutId(t, "amendment");
	const capture = `pay_${id}`;
	t.gateway.pay(id, 510);
	const p = t.fake;
	vi.spyOn(p, "fetchOrder").mockRejectedValueOnce(captureConflict(capture, [low, high], "order"));
	await t.admin(id, "reconcile");
	const ledger = () => t.ledger();
	const generation = ledger().discrepancy?.captures?.[capture]?.generation;
	expect(generation).toBeTruthy();
	const set = (
		action: "resolve-capture" | "amend-capture",
		minor: number,
		fields: Record<string, unknown>,
	) => t.admin(id, action, { captureId: capture, capturedAmount: sar(minor), ...fields });
	return {
		t,
		id,
		p,
		capture,
		ledger,
		reconcile: () => t.admin(id, "reconcile"),
		decide: (minor: number) => set("resolve-capture", minor, { generation }),
		amend: (minor: number, decisionId: string | undefined) =>
			set("amend-capture", minor, { decisionId, reason: "Matched the settlement statement" }),
	};
}

for (const path of ["webhook", "reconcile"])
	for (const gross of [350, 650])
		for (const cross of [true, false]) {
			it(`${path}, amended to ${gross}, read in flight = ${cross}`, async () => {
				const x = await scenario();
				expect((await x.decide(510)).status).toBe(200);
				const prior = x.ledger().captureDecisions?.at(-1)?.id;
				const arrived = deferred(),
					release = deferred();
				vi.spyOn(x.p, "fetchOrder").mockImplementationOnce(async () => {
					arrived.resolve();
					await release.promise;
					return x.t.gateway.snapshot(x.id);
				});
				const read = () =>
					path === "webhook" ? x.t.webhook({ type: "paid", orderId: x.id }) : x.reconcile();
				if (!cross) expect((await x.amend(gross, prior)).status).toBe(200);
				const pending = read();
				await arrived.promise;
				try {
					if (cross) expect((await x.amend(gross, prior)).status).toBe(200);
				} finally {
					release.resolve();
				}
				expect((await pending).status).toBe(200);
				books(x.t, gross);
				expect(Boolean(x.ledger().incompleteRead)).toBe(cross);
				if (cross) {
					expect(x.t.orderRow().nextReconcileAt).toBeTruthy();
					expect((await x.reconcile()).status).toBe(200);
					const confirmed = x.ledger().incompleteRead?.confirmedAt;
					expect(confirmed).toBeTruthy();
					vi.useFakeTimers({ toFake: ["Date"] });
					try {
						vi.setSystemTime(Date.parse(String(confirmed)) + 301000);
						expect((await x.reconcile()).status).toBe(200);
						expect(x.ledger().incompleteRead).toBeUndefined();
						expect(x.t.orderRow().nextReconcileAt).toBeNull();
					} finally {
						vi.useRealTimers();
					}
				}
				expect((await x.decide(510)).body.capture).toBe("unchanged");
				expect((await x.amend(gross, prior)).body.capture).toBe("unchanged");
				expect(x.ledger().captureDecisions).toHaveLength(2);
				books(x.t, gross);
			});
		}

for (const first of [350, 650])
	for (const same of [false, true]) {
		it(`concurrent amendments, first ${first}, equal = ${same}`, async () => {
			const x = await scenario();
			expect((await x.decide(510)).status).toBe(200);
			const prior = x.ledger().captureDecisions?.at(-1)?.id;
			const second = same ? first : 1000 - first;
			const answers = await Promise.all([x.amend(first, prior), x.amend(second, prior)]);
			expect(answers.map((r) => r.status).sort()).toEqual(same ? [200, 200] : [200, 409]);
			expect(x.ledger().captureDecisions).toHaveLength(2);
			const winner = x.ledger().captureDecisions?.at(-1);
			expect(winner?.amends).toBe(prior);
			books(x.t, Number(winner?.capturedMinor));
		});
	}

for (const chosen of [0, 10000]) {
	it(`audit and replay an impossible capture reviewed at ${chosen}`, async () => {
		const x = await scenario(10001, 10002);
		// A rejection books only the refund floor; a positive capture needs a separate amend-capture.
		if (chosen) {
			const refused = await x.decide(chosen);
			expect([refused.status, refused.body.code]).toEqual([400, "INVALID_AMOUNT"]);
		}
		expect((await x.decide(0)).status).toBe(200);
		expect((await x.decide(0)).body.capture).toBe("unchanged");
		expect(x.ledger().captureDecisions).toHaveLength(1);
		expect(x.ledger().captureDecisions?.[0]).toMatchObject({
			rejectedEvidence: true,
			provenMinor: 10001,
			claimedMinor: 10002,
			refundFloorMinor: 0,
			ceilingMinor: 10000,
		});
		if (chosen) {
			const rejection = x.ledger().captureDecisions?.[0]?.id;
			expect((await x.amend(chosen, rejection)).status).toBe(200);
			expect((await x.amend(chosen, rejection)).body.capture).toBe("unchanged");
			expect(x.ledger().captureDecisions).toHaveLength(2);
			expect(x.ledger().captureDecisions?.[1]).toMatchObject({
				amends: rejection,
				reason: "Matched the settlement statement",
			});
			books(x.t, chosen);
		} else expect(x.t.callbacksOf("onCaptured")).toHaveLength(0);
	});
}

for (const refundFirst of [true, false])
	for (const proposed of [200, 450]) {
		it(`refund and amendment, refund first = ${refundFirst}, proposal = ${proposed}`, async () => {
			const x = await scenario();
			expect((await x.decide(510)).status).toBe(200);
			const prior = x.ledger().captureDecisions?.at(-1)?.id;
			x.t.gateway.refundMode = "succeeded";
			const refund = () =>
				x.t.admin(x.id, "refund", { merchantRefundId: "statement-01", totalAmount: sar(300) });
			const amend = () => x.amend(proposed, prior);
			const first = await (refundFirst ? refund() : amend());
			expect(first.status).toBe(200);
			const second = await (refundFirst ? amend() : refund());
			if (proposed < 300) expect(second.status).toBeGreaterThanOrEqual(400);
			else expect(second.status).toBe(200);
			const gross = proposed < 300 && refundFirst ? 510 : proposed;
			const refunded = proposed < 300 && !refundFirst ? 0 : 300;
			books(x.t, gross);
			expect(x.t.orderRow().refundedAmountMinor).toBe(refunded);
			expect(x.t.callbacksOf("onRefunded")).toHaveLength(refunded ? 1 : 0);
		});
	}

for (const amendFirst of [true, false]) {
	it(`fresh unreviewed capture conflicts with an amendment, amendment first = ${amendFirst}`, async () => {
		const x = await scenario();
		expect((await x.decide(510)).status).toBe(200);
		const prior = x.ledger().captureDecisions?.at(-1)?.id;
		const read = async () => {
			vi.spyOn(x.p, "fetchOrder").mockRejectedValueOnce(
				captureConflict(x.capture, [250, 800], "order"),
			);
			await x.reconcile();
		};
		if (amendFirst) {
			expect((await x.amend(650, prior)).status).toBe(200);
			await read();
		} else {
			await read();
			const stale = await x.amend(650, prior);
			expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
		}
		expect(x.ledger().discrepancy?.captures?.[x.capture]).toMatchObject({
			provenMinor: 250,
			claimedMinor: 800,
		});
		books(x.t, amendFirst ? 650 : 510);
	});
}

for (const receiptFirst of [false, true]) {
	it(`feasible report and audited rejection, feasible report first = ${receiptFirst}`, async () => {
		const x = await scenario(10001, 10002);
		if (receiptFirst) {
			// The feasible 510 joins the observed values under a new generation, so the old token is stale.
			expect((await x.reconcile()).status).toBe(200);
			const stale = await x.decide(0);
			expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
			expect(x.t.orderRow().capturedAmountMinor).toBe(510);
			const held = x.ledger().discrepancy?.captures?.[x.capture];
			expect(held?.observedMinor).toEqual([510, 10001, 10002]);
			expect((await resolveHeld(x.t, x.id, x.capture, 0)).status).toBe(200);
			expect(x.ledger().captureDecisions?.at(-1)?.rejectedMinor).toEqual([510, 10001, 10002]);
		} else {
			expect((await x.decide(0)).status).toBe(200);
			expect((await x.reconcile()).status).toBe(200);
			const held = x.ledger().discrepancy?.captures?.[x.capture];
			expect(x.t.orderRow().capturedAmountMinor === 510 || held?.claimedMinor === 510).toBe(true);
		}
	});
}

for (const typed of [false, true]) {
	it(`stale read followed by persistent provider reports, typed = ${typed}`, async () => {
		const x = await scenario();
		expect((await x.decide(510)).status).toBe(200);
		const prior = x.ledger().captureDecisions?.at(-1)?.id;
		const arrived = deferred(),
			resume = deferred();
		vi.spyOn(x.p, "fetchOrder").mockImplementationOnce(async () => {
			arrived.resolve();
			await resume.promise;
			if (typed) throw captureConflict(x.capture, [410, 720], "order");
			return x.t.gateway.snapshot(x.id);
		});
		const read = x.reconcile();
		await arrived.promise;
		try {
			expect((await x.amend(650, prior)).status).toBe(200);
		} finally {
			resume.resolve();
		}
		await read;
		if (typed)
			vi.spyOn(x.p, "fetchOrder").mockRejectedValue(
				captureConflict(x.capture, [410, 720], "order"),
			);
		expect(x.ledger().incompleteRead).toBeDefined();
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			for (let retry = 0; retry < 3; retry++) {
				vi.setSystemTime(Date.now() + 301000);
				await x.reconcile();
			}
		} finally {
			vi.useRealTimers();
		}
		expect(Boolean(x.t.orderRow().nextReconcileAt)).toBe(typed);
		expect(Boolean(x.ledger().incompleteRead)).toBe(typed);
		expect(x.ledger().discrepancy).toBeUndefined();
		books(x.t, 650);
	});
}

for (const peak of [0, 800])
	for (const fresh of [101, 810])
		for (const path of ["webhook", "reconcile"]) {
			it(`rejected capture, peak ${peak}, new report ${fresh} by ${path}`, async () => {
				const x = await scenario(10001, 10002);
				expect((await x.decide(0)).status).toBe(200);
				if (peak)
					for (const amount of [peak, 100])
						expect((await x.amend(amount, x.ledger().captureDecisions?.at(-1)?.id)).status).toBe(
							200,
						);
				x.t.gateway.order(x.id).operations = [];
				x.t.gateway.pay(x.id, fresh);
				if (path === "webhook") await x.t.webhook({ type: "paid", orderId: x.id });
				else await x.reconcile();
				expect(
					x.t.orderRow().capturedAmountMinor === fresh ||
						x.ledger().discrepancy?.captures?.[x.capture]?.claimedMinor === fresh,
				).toBe(true);
			});
		}

for (const refund of [0, 110])
	for (const voidFirst of [false, true])
		for (const bottom of [210, 410]) {
			it(`restore voided capture, refund ${refund}, void first ${voidFirst}, bottom ${bottom}`, async () => {
				const x = await scenario();
				expect((await x.decide(510)).status).toBe(200);
				if (refund)
					expect(
						(await x.t.admin(x.id, "refund", { merchantRefundId: "r", totalAmount: sar(refund) }))
							.status,
					).toBe(200);
				const reverse = async () => {
					x.t.gateway.voidPayment(x.id);
					expect((await x.reconcile()).status).toBe(200);
				};
				if (voidFirst) await reverse();
				expect((await x.amend(bottom, x.ledger().captureDecisions?.at(-1)?.id)).status).toBe(200);
				if (!voidFirst) await reverse();
				expect((await x.amend(510, x.ledger().captureDecisions?.at(-1)?.id)).status).toBe(200);
				books(x.t, 510);
				expect(x.t.orderRow().refundedAmountMinor).toBe(refund);
				expect(x.t.orderRow().voidedAmountMinor).toBe(510 - refund);
				const amounts = x.t
					.callbacksOf("onVoided")
					.map((c) => (c.ctx as { event: { amountMinor: number } }).event.amountMinor);
				expect(amounts.reduce((a, b) => a + b, 0)).toBe(510 - refund);
			});
		}

for (const settled of [200, 400])
	for (const maximum of [190, 350])
		for (const repeat of [false, true]) {
			it(`settled floor ${settled}, upper claim ${maximum}, replay ${repeat}`, async () => {
				const x = await scenario();
				expect((await x.decide(510)).status).toBe(200);
				await x.t.admin(x.id, "refund", { merchantRefundId: "r", totalAmount: sar(settled) });
				const conflict = async () => {
					vi.spyOn(x.p, "fetchOrder").mockRejectedValueOnce(
						captureConflict(x.capture, [10, maximum], "order"),
					);
					await x.reconcile();
				};
				await conflict();
				expect((await resolveHeld(x.t, x.id, x.capture, settled)).status).toBe(200);
				if (repeat) await conflict();
				books(x.t, settled);
				expect(x.ledger().discrepancy?.captures?.[x.capture]).toBeUndefined();
				expect(x.t.orderRow().refundedAmountMinor).toBe(settled);
			});
		}

for (const other of [4000, 6500, 10001])
	for (const reverse of [true, false])
		for (const repeat of [true, false]) {
			it(`two minima 5000 and ${other}, reverse ${reverse}, repeat ${repeat}`, async () => {
				const t = await makeInstance();
				const id = await checkoutId(t, "two");
				const captures = [
					...captureConflict("first", [5000, 5100]).captures,
					...captureConflict("second", [other, other + 10]).captures,
				];
				if (reverse) captures.reverse();
				for (let i = 0; i < (repeat ? 2 : 1); i++) {
					vi.spyOn(t.fake, "fetchOrder").mockRejectedValueOnce(
						new PaymentProviderError("fake", "disagreement", { captures }),
					);
					await t.admin(id, "reconcile");
				}
				const expected = other === 4000 ? 9000 : other === 6500 ? 0 : 5000;
				if (expected) expect(t.orderRow().capturedAmountMinor).toBe(expected);
				else {
					expect(t.orderRow().capturedAmountMinor).toBe(0);
					expect(t.callbacksOf("onCaptured")).toHaveLength(0);
				}
				expect((await resolveHeld(t, id, "first", 5000)).status).toBe(200);
				expect((await resolveHeld(t, id, "second", other === 4000 ? other : 0)).status).toBe(200);
				books(t, other === 4000 ? 9000 : 5000);
			});
		}

for (const inline of ["found", "timeout", "typed"])
	for (const sweepFirst of [false, true]) {
		it(`thrown reply inline ${inline}, sweep wins ${sweepFirst}`, async () => {
			const t = await makeInstance();
			const id = await checkoutId(t, "throw");
			t.gateway.pay(id, 500);
			await t.admin(id, "reconcile");
			const refund = {
				kind: "refunded" as const,
				state: "succeeded" as const,
				id: "native-r",
				currency: "SAR" as const,
				amountMinor: 100,
			};
			const sent = vi.spyOn(t.fake, "refund").mockImplementationOnce(async () => {
				t.gateway.order(id).operations.push(refund);
				throw new PaymentProviderError("fake", "lost reply, conflicting capture", {
					order: t.gateway.snapshot(id),
					captures: captureConflict(`pay_${id}`, [300, 500]).captures,
				});
			});
			const entered = deferred(),
				resume = deferred();
			vi.spyOn(t.fake, "findRefund")
				.mockImplementationOnce(async (_id, request) => {
					entered.resolve();
					await resume.promise;
					if (inline === "typed")
						throw new PaymentProviderError("fake", "contradictory receipt", { discrepancy: true });
					if (inline === "timeout") throw Error("lookup timed out");
					return { status: "found", operation: { ...refund, requestKey: request.idempotencyKey } };
				})
				.mockImplementation(async (_id, request) => ({
					status: "found",
					operation: { ...refund, requestKey: request.idempotencyKey },
				}));
			const answer = t.admin(id, "refund", { merchantRefundId: "lost", totalAmount: sar(100) });
			await entered.promise;
			try {
				const row = t.orderRow();
				expect(row.refundedAmountMinor).toBe(100);
				const block = (await t.admin(id)).body.discrepancy as {
					captures: Record<string, { refundFloorMinor: number }>;
				};
				expect(block.captures[`pay_${id}`]?.refundFloorMinor).toBe(200);
				expect(refundableMinor(row as unknown as OrderRecord)).toBe(100);
				if (sweepFirst) {
					vi.useFakeTimers({ toFake: ["Date"] });
					vi.setSystemTime(Date.now() + 24 * 3600_000);
					const pass = await t.sweep();
					expect(pass.commands.settled, JSON.stringify(pass)).toBe(1);
				}
			} finally {
				resume.resolve();
				vi.useRealTimers();
			}
			const response = await answer;
			expect(sent).toHaveBeenCalledTimes(1);
			const completed = sweepFirst || inline === "found";
			expect(t.commands()[0]?.state, String(response.body.message)).toBe(
				completed ? "completed" : "pending",
			);
			expect(t.orderRow().refundedAmountMinor).toBe(100);
			await t.sweep();
			expect(t.callbacksOf("onRefunded")).toHaveLength(1);
			expect(response.status).toBe(completed ? 200 : 409);
		});
	}

/** Disputes the capture at 410..720, then the operator decides 510 or a corroborating read proves 410. */
async function endDispute(t: Instance, id: string, decision: boolean) {
	const capture = `pay_${id}`;
	vi.spyOn(t.fake, "fetchOrder").mockRejectedValueOnce(
		captureConflict(capture, [410, 720], "order"),
	);
	await t.admin(id, "reconcile");
	expect(t.ledger().discrepancy?.captures?.[capture]?.claimedMinor).toBe(720);
	if (decision) expect((await resolveHeld(t, id, capture, 510)).status).toBe(200);
	else {
		vi.spyOn(t.fake, "fetchOrder").mockResolvedValueOnce({
			...t.gateway.snapshot(id),
			corroboratedCaptures: [capture],
		});
		expect((await t.webhook({ type: "paid", orderId: id })).status).toBe(200);
	}
	return decision ? 510 : 410;
}

for (const recovery of [false, true])
	for (const hint of [false, true])
		for (const decide of [false, true]) {
			it(`checkout recovery=${recovery}, webhook reference=${hint}, operator wins=${decide}`, async () => {
				const t = await makeInstance();
				const p = t.fake;
				const read = deferred(),
					resume = deferred();
				const checkout = () => t.startCheckout({ orderReferenceId: "checkout-model" });
				const competingSnapshot = (id: string) => {
					t.gateway.pay(id, 410);
					const base = t.gateway.snapshot(id);
					return {
						...base,
						capturedAmountMinor: 930,
						operations: base.operations?.map((o) => ({ ...o, amountMinor: 930 })) ?? [],
					};
				};
				if (recovery) {
					t.gateway.createFailure = "lost";
					await checkout();
					t.gateway.createFailure = null;
					t.lapseClaim();
					vi.spyOn(p, "findCheckoutsByReference").mockImplementationOnce(async () => {
						const seen = competingSnapshot(t.gateway.last().providerOrderId);
						read.resolve();
						await resume.promise;
						return [seen];
					});
				} else {
					const create = p.createCheckout.bind(p);
					vi.spyOn(p, "createCheckout").mockImplementationOnce(async (...args) => {
						const result = await create(...args);
						const seen = competingSnapshot(result.providerOrderId);
						read.resolve();
						await resume.promise;
						return { ...result, order: seen };
					});
				}
				const pending = checkout(),
					id = await read.promise.then(() => t.gateway.last().providerOrderId);
				let amount: number;
				try {
					const base = t.gateway.snapshot(id);
					const reads = vi.spyOn(p, "fetchOrder");
					if (!hint)
						reads.mockResolvedValueOnce({
							...base,
							capturedAmountMinor: 830,
							operations: base.operations?.map((o) => ({ ...o, amountMinor: 830 })) ?? [],
						});
					const hook = await t.webhook({
						type: "paid",
						orderId: id,
						...(hint ? { orderReferenceId: "checkout-model" } : {}),
					});
					expect(hook.status).toBe(200);
					expect(reads).toHaveBeenCalledTimes(hint ? 1 : 2);
					books(t, 410);
					amount = await endDispute(t, id, decide);
				} finally {
					resume.resolve();
				}
				expect((await pending).status).toBe(200);
				expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
				books(t, amount);
				expect(t.ledger().discrepancy?.captures).toBeUndefined();
			});
		}

for (const action of ["void", "cancel"] as const)
	for (const decide of [false, true]) {
		it(`verified ${action} crosses ${decide ? "decision" : "confirmation"} then replays`, async () => {
			const t = await makeInstance();
			const p = t.fake;
			const id = await checkoutId(t, "command-model");
			t.gateway.pay(id, 410);
			if (action === "void") {
				await t.admin(id, "reconcile");
				vi.spyOn(p, "voidPayment").mockResolvedValue({
					providerOrderId: id,
					status: "voided",
					raw: {},
				});
			} else
				vi.spyOn(p, "cancelCheckout").mockResolvedValue({
					providerOrderId: id,
					status: "canceled",
					raw: {},
				});
			const read = deferred(),
				resume = deferred();
			const base = t.gateway.snapshot(id);
			vi.spyOn(p, "fetchOrder").mockImplementationOnce(async () => {
				read.resolve();
				await resume.promise;
				const operations = (base.operations ?? []).map((o) => ({ ...o, amountMinor: 930 }));
				if (action === "void")
					return {
						...base,
						status: "voided",
						capturedAmountMinor: 930,
						voidedAmountMinor: 150,
						operations: [
							...operations,
							{ kind: "voided", id: "v", currency: "SAR", amountMinor: 150 },
						],
					};
				return { ...base, capturedAmountMinor: 930, operations };
			});
			const command = t.admin(id, action);
			await read.promise;
			let amount: number;
			try {
				amount = await endDispute(t, id, decide);
			} finally {
				resume.resolve();
			}
			expect((await command).status).toBe(200);
			expect((await t.admin(id, action)).status).toBe(200);
			books(t, amount);
			expect(t.orderRow().voidedAmountMinor).toBe(action === "void" ? 150 : 0);
		});
	}

for (const attached of [false, true])
	for (const reversed of [false, true])
		for (const replayBeforeDecision of [false, true]) {
			it(`rejected verification attached=${attached}, reversed=${reversed}, replay before decision=${replayBeforeDecision}`, async () => {
				const t = await makeInstance();
				const id = await checkoutId(t, "rejected-model");
				const cap = `pay_${id}`;
				t.gateway.pay(id, 930);
				const base = t.gateway.snapshot(id);
				vi.spyOn(t.fake, "fetchRefund").mockImplementation(async (_, name) => {
					if (name === "split") throw captureConflict(cap, [410, 720], "order");
					const refund = {
						kind: "refunded" as const,
						id: name,
						state: "succeeded" as const,
						currency: "SAR" as const,
						amountMinor: 900,
					};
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
				const verify = () =>
					t.admin(id, "verify-refunds", { refundIds: reversed ? ["r", "split"] : ["split", "r"] });
				expect((await verify()).status).toBe(409);
				books(t, 410);
				if (replayBeforeDecision) expect((await verify()).status).toBe(409);
				expect((await resolveHeld(t, id, cap, 720)).status).toBe(200);
				expect((await verify()).status).toBe(409);
				books(t, 720);
				expect(t.orderRow().refundedAmountMinor).toBe(0);
				expect(t.callbacksOf("onRefunded")).toHaveLength(0);
			});
		}

for (let seed = 1; seed <= 24; seed++) {
	it(`dispute, decision, amendments and fresh reports, seed ${seed}`, async () => {
		const m = await model(`sequence-${seed}`, 1000 + 37 * seed);
		const { next, pick } = seeded(seed * 7919);
		const G = m.gross;
		// A webhook whose read raises a typed conflict answers 500, so typed reads use reconcile.
		const read = async (typed = false) => {
			const answer = !typed && next(2) ? await m.webhook() : await m.reconcile();
			expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(500);
		};
		const booked = () => Number(m.t.orderRow().capturedAmountMinor);

		const rejecting = next(2) === 1;
		const copies = rejecting
			? [G + 1 + next(50), G + 60 + next(50), ...(next(2) ? [G + 120 + next(50)] : [])]
			: [
					2000 + next(2000),
					...(next(2) ? [4500 + next(1000)] : []),
					next(2) ? G + 1 + next(500) : 6000 + next(G - 6000),
				];
		m.reads.mockRejectedValueOnce(m.conflict(copies));
		await read(true);
		const dispute = m.held();
		if (!dispute) throw new Error("the conflict raised no dispute");
		const observed = [...new Set(copies)].sort((a, b) => a - b);
		expect(dispute.observedMinor).toEqual(observed);

		const view = await m.view();
		if (!view) throw new Error("the view shows no dispute");
		let amount: number;
		if (rejecting) {
			expect(view.rejectable).toEqual({ fromMinor: 0, toMinor: 0 });
			amount = 0;
		} else {
			const range = view.decidable;
			if (!range) throw new Error("a feasible dispute advertised no range");
			amount = range.fromMinor + next(range.toMinor - range.fromMinor + 1);
		}
		expect((await m.decide(amount, view.generation)).status).toBe(200);
		expect(booked()).toBe(amount);
		const decision = m.t.ledger().captureDecisions?.at(-1);
		if (rejecting) expect(decision?.rejectedMinor).toEqual(observed);
		// The range a decision on evidence reviewed, widened by each amendment.
		let low = Math.min(...copies);
		let high = Math.max(...copies);

		for (let i = next(3); i > 0; i--) {
			const target = next(G + 1);
			expect((await m.amend(target)).status).toBe(200);
			amount = target;
			low = Math.min(low, target);
			high = Math.max(high, target);
			expect(booked()).toBe(amount);
		}
		m.reads.mockResolvedValue(m.observation(amount));

		// A repeat of reviewed evidence never reopens.
		const subset = (values: readonly number[]) => {
			const kept = values.filter(() => next(2) === 1);
			return kept.length >= 2 ? kept : values.slice(0, 2);
		};
		const repeat = rejecting
			? pick(["rejected", "booking"] as const)
			: pick(["rejected", "booking", "interior"] as const);
		if (repeat === "rejected") m.reads.mockRejectedValueOnce(m.conflict(subset(copies)));
		else if (repeat === "booking" && amount > 0)
			m.reads.mockResolvedValueOnce(m.observation(amount));
		else if (repeat === "interior") {
			const top = Math.min(high, G);
			m.reads.mockResolvedValueOnce(m.observation(low + next(top - low + 1)));
		}
		const before = m.t.ledger().captureDecisions?.length;
		await read(repeat === "rejected");
		expect(m.held(), `repeat ${repeat} reopened`).toBeUndefined();
		expect(booked()).toBe(amount);
		expect(m.t.ledger().captureDecisions?.length).toBe(before);

		// An unseen feasible value is never absorbed; one clean report is unseen only above the range.
		const typed = next(2) === 1;
		const room = rejecting
			? Array.from({ length: 5 }, () => 1 + next(G)).filter((v) => v !== amount)
			: [
					...(typed && low > 1 ? [1 + next(low - 1)] : []),
					...(high < G ? [high + 1 + next(G - high)] : []),
				];
		const fresh = room[next(room.length)];
		if (fresh === undefined) return;
		if (typed) m.reads.mockRejectedValueOnce(m.conflict([...subset(copies), fresh]));
		else m.reads.mockResolvedValueOnce(m.observation(fresh));
		await read(typed);
		const after = m.held();
		const absorbed = after === undefined && booked() !== fresh;
		expect(absorbed, `fresh ${fresh} absorbed: ${JSON.stringify({ copies, amount, typed })}`).toBe(
			false,
		);
		if (after) expect(after.observedMinor).toContain(fresh);
	});
}

for (let seed = 1; seed <= 32; seed++) {
	it(`fresh reports around a capture decision, seed ${seed}`, async () => {
		const m = await model(`reports-${seed}`, 1000 + 41 * seed);
		const { next, pick } = seeded(seed * 104729);
		const G = m.gross;
		const read = async (typed = false) => {
			const answer = !typed && next(2) ? await m.webhook() : await m.reconcile();
			expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(500);
		};
		const booked = () => Number(m.t.orderRow().capturedAmountMinor);

		const rejecting = next(2) === 1;
		const copies = rejecting
			? [G + 1 + next(50), G + 60 + next(50), ...(next(2) ? [G + 120 + next(50)] : [])]
			: [
					next(3) === 0 ? 0 : 2000 + next(2000),
					...(next(2) ? [4500 + next(1000)] : []),
					6000 + next(G - 6000),
				];
		m.reads.mockRejectedValueOnce(m.conflict(copies));
		await read(true);
		if (!m.held()) throw new Error("the conflict raised no dispute");
		const observed = new Set(copies);
		let claimed = Math.max(...copies);
		expect(m.held()?.observedMinor).toEqual([...observed].sort((a, b) => a - b));

		// The generation changes exactly when a report brings an unseen value, larger claim or booking.
		for (let i = next(3); i > 0; i--) {
			// A clean report never exceeds the order (a larger one is a typed discrepancy).
			const low = Math.min(...observed);
			const top = Math.min(claimed, G);
			const repeats = [...observed].filter((value) => value <= G);
			const options = [
				0,
				...(low < top ? [low + next(top - low)] : []),
				...(claimed < G ? [claimed + 1 + next(G - claimed)] : []),
				...(repeats.length > 0 ? [pick(repeats)] : []),
				1 + next(G),
			];
			const value = pick(options);
			const kind =
				value === 0
					? "zero"
					: observed.has(value)
						? "repeat"
						: value > claimed
							? "above"
							: "inside";
			const before = await m.view();
			if (!before) throw new Error("the dispute vanished");
			const bookedBefore = booked();
			m.reads.mockResolvedValueOnce(m.observation(value));
			await read();
			const after = await m.view();
			if (!after) throw new Error("a clean report cleared the dispute");
			const material = !observed.has(value) || value > claimed || booked() !== bookedBefore;
			observed.add(value);
			claimed = Math.max(claimed, value);
			const where = JSON.stringify({ kind, value, copies, observed: [...observed] });
			expect(after.generation !== before.generation, where).toBe(material);
			expect(after.observedMinor, where).toEqual([...observed].sort((a, b) => a - b));
			if (material) {
				const stale = await m.decide(0, before.generation);
				expect(stale.body.code, where).toBe("DECISION_STALE");
				expect((stale.body.scope as Scope).observedMinor, where).toContain(value);
			}
		}

		const scope = await m.view();
		if (!scope) throw new Error("the view shows no dispute");
		let amount: number;
		let lineage: Set<number> | undefined;
		if (scope.rejectable) {
			amount = scope.rejectable.fromMinor;
			lineage = new Set(observed);
		} else {
			const range = scope.decidable;
			// Fresh reports may leave a dispute only an operator release can fit.
			if (!range) return;
			amount = range.fromMinor + next(range.toMinor - range.fromMinor + 1);
		}
		expect((await m.decide(amount, scope.generation)).status).toBe(200);
		expect(booked()).toBe(amount);
		let low = Math.min(...observed);
		let high = Math.max(...observed);

		// A rejection lineage keeps every value it rejected: reject a second pair, then replay the first.
		if (lineage && next(2) === 1) {
			const second = [G + 300 + next(50), G + 360 + next(50)];
			m.reads.mockRejectedValueOnce(m.conflict(second));
			await read(true);
			const again = await m.view();
			if (!again?.rejectable) throw new Error("a second impossible pair was not rejectable");
			expect((await m.decide(again.rejectable.fromMinor, again.generation)).status).toBe(200);
			amount = again.rejectable.fromMinor;
			for (const value of second) lineage.add(value);
			m.reads.mockRejectedValueOnce(m.conflict(copies.slice(0, 2)));
			const decisions = m.t.ledger().captureDecisions?.length;
			await read(true);
			expect(m.held(), "replaying the first rejected set reopened").toBeUndefined();
			expect(m.t.ledger().captureDecisions?.length).toBe(decisions);
		}

		for (let i = next(3); i > 0; i--) {
			const target = next(G + 1);
			expect((await m.amend(target)).status).toBe(200);
			amount = target;
			low = Math.min(low, target);
			high = Math.max(high, target);
		}
		m.reads.mockResolvedValue(m.observation(amount));
		expect(booked()).toBe(amount);

		// A repeat of reviewed evidence never reopens.
		const decisions = m.t.ledger().captureDecisions?.length;
		if (lineage) {
			const values = [...lineage];
			m.reads.mockRejectedValueOnce(m.conflict(values.length >= 2 ? values : [...values, amount]));
			await read(true);
		} else {
			const top = Math.min(high, G);
			m.reads.mockResolvedValueOnce(m.observation(low + next(top - low + 1)));
			await read();
		}
		expect(m.held(), "a repeat of reviewed evidence reopened").toBeUndefined();
		expect(booked()).toBe(amount);
		expect(m.t.ledger().captureDecisions?.length).toBe(decisions);

		// An unseen value is never silently absorbed, an explicit zero included.
		const typed = next(2) === 1;
		const candidates = lineage
			? [0, 1 + next(G), low + next(Math.max(1, Math.min(high, G) - low))].filter(
					(value) => value !== amount && !lineage.has(value),
				)
			: [
					...(typed && low > 0 ? [0, next(low)] : []),
					...(high < G ? [high + 1 + next(G - high)] : []),
				];
		const fresh = candidates[next(candidates.length)];
		if (fresh === undefined) return;
		if (typed) m.reads.mockRejectedValueOnce(m.conflict([amount, fresh]));
		else m.reads.mockResolvedValueOnce(m.observation(fresh));
		await read(typed);
		const after = m.held();
		const where = JSON.stringify({
			copies,
			amount,
			typed,
			fresh,
			lineage: lineage && [...lineage],
		});
		expect(after === undefined && booked() !== fresh, `fresh ${fresh} absorbed: ${where}`).toBe(
			false,
		);
		if (after) expect(after.observedMinor, where).toContain(fresh);
	});
}
