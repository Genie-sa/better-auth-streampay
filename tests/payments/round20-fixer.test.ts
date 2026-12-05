/**
 * Round 20 fixer checks beside the review's own repro files (`round20-engine.test.ts`,
 * `adapters-r20.test.ts`): the per-refund money state's operator paths (Neon important 1 and nit 2),
 * and a seeded model check that drives the real reducer (`reduceFacts`), snapshot mapping
 * (`snapshotFacts`) and operator decision (`decideRefund`) through randomized sequences of provider
 * copies, complete and incomplete passes, stale plans, operator decisions, lifts, `verify-refunds`
 * reads, acknowledgements and capture conflicts, asserting the money invariants after every step.
 */
import { describe, expect, it, vi } from "vitest";
import { refundNotFound } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../src/payments/core/types";
import { decideCapture } from "../../src/payments/plugins/capture-command";
import { passVerdict, verdictCovers } from "../../src/payments/plugins/discrepancy";
import { readCallbacks } from "../../src/payments/plugins/journals";
import {
	bookedCaptureMinor,
	captureGeneration,
	cloneLedger,
	type Ledger,
	type RefundEntry,
	readLedger,
	refundView,
	settledMinor,
	writeLedger,
} from "../../src/payments/plugins/ledger";
import { bookCapture } from "../../src/payments/plugins/money-state";
import {
	type OrderFact,
	type OrderRecord,
	type ReduceOptions,
	reduceFacts,
	refundableMinor,
} from "../../src/payments/plugins/order";
import { decideRefund } from "../../src/payments/plugins/refund-command";
import { snapshotFacts } from "../../src/payments/plugins/snapshot";
import { operationFact } from "../../src/payments/plugins/validate";
import { makeInstance, settledCheckout } from "./_harness";

// ---------------------------------------------------------------------------------------------
// Operator paths through the admin API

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
	const detail = vi
		.spyOn(provider, "fetchRefund")
		.mockRejectedValue(new Error("detail unavailable"));
	const post = (action: string, body: Record<string, unknown>) =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/${action}`, {
			headers: t.adminHeaders,
			body,
		});
	const show = async (operation?: PaymentMoneyOperation) => {
		fetch.mockResolvedValue(statement(operation));
		expect((await post("reconcile", {})).status).toBe(200);
	};
	const open = async () => {
		const read = await t.http("GET", `/gcc-payments/admin/orders/${providerOrderId}`, {
			headers: t.adminHeaders,
		});
		const refunds = (read.body as { openRefunds?: Array<Record<string, unknown>> }).openRefunds;
		return refunds?.find((entry) => entry.refundId === "receipt");
	};
	return { t, show, post, open, detail };
}

describe("operator decisions on the per-refund money state", () => {
	it("answers a repeated zero decision on an omitted refund as unchanged (Neon important 1)", async () => {
		const x = await setup();
		// Round 21 (engine blocker 7): only a pass complete as a whole marks an omission, so a refund
		// read that fails keeps the pass from deciding absence. Here the provider answers that the
		// refund does not exist, which is a complete read of it. Round 32 (adapter important 1): that
		// answer is the adapter's typed `refundNotFound`, no longer a bare 404.
		x.detail.mockRejectedValue(refundNotFound("fake", "no such refund"));
		await x.show(refund(125, "pending"));
		await x.show();
		// Round 21 (Neon blocker 1): the decision names the omission's generation; a retry of the same
		// decision on the same generation answers unchanged.
		const generation = (await x.open())?.generation;
		expect(generation).toEqual(expect.any(String));
		const decide = () =>
			x.post("resolve-refund", {
				refundId: "receipt",
				settledAmount: { amount: "0.00", currency: "SAR" },
				generation,
			});
		const first = await decide();
		expect(first.status).toBe(200);
		expect(first.body).toMatchObject({ refund: "updated", basis: "omitted" });
		const again = await decide();
		expect(again.status).toBe(200);
		expect(again.body).toMatchObject({ refund: "unchanged", basis: "omitted" });
	});

	it("states the decidable range of a dispute and the uncovered part of a later claim (Neon nit 2)", async () => {
		const x = await setup();
		await x.show({ ...refund(125, "pending"), disputed: true });
		const disputed = await x.open();
		expect(disputed?.disputed).toMatchObject({
			claimedMinor: 125,
			settledBeforeMinor: 0,
			decidable: { fromMinor: 0, toMinor: 125 },
		});
		const generation = (disputed?.disputed as { generation: string }).generation;
		const decided = await x.post("resolve-refund", {
			refundId: "receipt",
			settledAmount: { amount: "0.00", currency: "SAR" },
			disputeGeneration: generation,
		});
		expect(decided.status).toBe(200);
		await x.show(refund(250, "pending"));
		expect(await x.open()).toMatchObject({
			requestedMinor: 250,
			reservedMinor: 125,
			coveredMinor: 125,
			uncoveredMinor: 125,
		});
	});
});

// ---------------------------------------------------------------------------------------------
// Seeded model check of the money invariants (round 21: freeze and decide)
//
// The model drives the real reducer (`reduceFacts`), snapshot mapping (`snapshotFacts`), pass
// verdict (`passVerdict`) and operator decisions (`decideRefund`, `decideCapture`). Its expectations
// come from the generated inputs and the state before each step, never from the projection under
// test: a dispute is released only by the operator's decision on its current generation, a frozen
// refund's floor never moves and its claim only grows, an omission is marked only by a pass complete
// as a whole, a disputed capture is never booked higher, and it clears only on two sources agreeing
// on the proven amount with no booking change, or on the operator's decision.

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

const PROVIDER = { id: "fake" };
const PAYMENT = "pay_1";
const CAPTURE_KEY = `fake:captured:${PAYMENT}`;
const REFUND_IDS = ["r1", "r2"] as const;
const AMOUNTS = [50, 100, 125, 200, 250];
const ORDER_MINOR = 10000;

function freshRow(captured: number): OrderRecord {
	const row: OrderRecord = {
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
	return apply(row, [{ kind: "captured", id: PAYMENT, amountMinor: captured, currency: "SAR" }]);
}

const baseOptions: ReduceOptions = { owes: () => true, logger: { warn() {} } };

function apply(row: OrderRecord, facts: OrderFact[], options: Partial<ReduceOptions> = {}) {
	const { patch } = reduceFacts(row, PROVIDER, facts, { ...baseOptions, ...options });
	return patch ? ({ ...row, ...patch, version: (row.version ?? 0) + 1 } as OrderRecord) : row;
}

function refundEntry(ledger: Ledger, id: string): RefundEntry | undefined {
	const entry = ledger.entries[`fake:refunded:${id}`];
	return entry?.kind === "refunded" ? entry : undefined;
}

function bookedCapture(ledger: Ledger): number {
	const entry = ledger.entries[CAPTURE_KEY];
	return entry?.kind === "captured" ? bookedCaptureMinor(entry) : 0;
}

type Step =
	/** A provider pass: `whole` when it is complete as a whole (every read of it). */
	| { kind: "read"; whole: boolean; ops: Map<string, PaymentMoneyOperation[]> }
	| { kind: "decide"; id: string; amount: number; generation?: string | undefined }
	/** An operator's lift, with the complete read of its own pass. */
	| { kind: "lift"; ops: Map<string, PaymentMoneyOperation[]> }
	| { kind: "verify"; ops: Map<string, PaymentMoneyOperation[]> }
	| { kind: "conflict" }
	/** A pass whose order read and payment read both show the capture at `agreed`. */
	| { kind: "agree"; agreed: number }
	| { kind: "captureDecide"; amount: number; generation?: string | undefined };

/** One random provider copy of a refund: absent, or a state and amount, sometimes disputed. */
function randomCopy(random: () => number, id: string): PaymentMoneyOperation | undefined {
	const roll = random();
	if (roll < 0.2) return undefined;
	const amountMinor = AMOUNTS[Math.floor(random() * AMOUNTS.length)] ?? 100;
	const state =
		roll < 0.45 ? "pending" : roll < 0.7 ? "succeeded" : roll < 0.9 ? "failed" : "unknown";
	return {
		kind: "refunded",
		id,
		currency: "SAR",
		amountMinor: state === "unknown" ? 0 : amountMinor,
		state,
		...(state === "pending" && random() < 0.35 ? { disputed: true } : {}),
	};
}

/** A provider snapshot listing `copies`, with totals that add up and an optional incompleteness. */
function snapshot(
	row: OrderRecord,
	copies: readonly PaymentMoneyOperation[],
	complete: boolean,
	random: () => number,
	captured = row.capturedAmountMinor,
): PaymentOrderState {
	const refunded = copies
		.filter((copy) => copy.state === "succeeded")
		.reduce((sum, copy) => sum + copy.amountMinor, 0);
	const disputed = copies.some((copy) => copy.disputed);
	const kind = random() < 0.5 ? ("limit" as const) : ("gap" as const);
	return {
		raw: {},
		providerOrderId: "ord",
		status: "fully_captured",
		totalAmount: { amount: "100.00", currency: "SAR" },
		capturedAmountMinor: captured,
		refundedAmountMinor: refunded,
		operations: [
			{ kind: "captured", id: PAYMENT, currency: "SAR", amountMinor: captured },
			...copies,
		],
		...(!complete || disputed
			? {
					incomplete: disputed ? "opposite finals" : "bounded",
					incompleteKind: disputed ? "gap" : kind,
				}
			: {}),
	};
}

/** Every copy of each refund one step brought, by refund ID. */
function copiesById(...lists: (readonly PaymentMoneyOperation[])[]) {
	const ops = new Map<string, PaymentMoneyOperation[]>();
	for (const list of lists) for (const op of list) ops.set(op.id, [...(ops.get(op.id) ?? []), op]);
	return ops;
}

interface Observed {
	floors: Map<string, number>;
	settled: Map<string, number>;
	totals: number;
	captured: number;
	callbacks: number;
}

/** The money a refund reserves, read from its view. */
function reservedOf(entry: RefundEntry): number {
	const view = refundView(entry);
	return view.state === "succeeded"
		? view.remainderMinor
		: view.state === "failed"
			? 0
			: view.amountMinor;
}

function currentOmission(entry: RefundEntry | undefined) {
	const money = entry?.money;
	return money?.omitted && money.omitted.generation === money.generation
		? money.omitted
		: undefined;
}

/** Asserts every invariant on the row after `step`, given the row and observations before it. */
function check(
	label: string,
	before: OrderRecord,
	after: OrderRecord,
	step: Step,
	seen: Observed,
	applied: boolean,
): void {
	const prior = readLedger(before.appliedOperations);
	const ledger = readLedger(after.appliedOperations);
	let floorSum = 0;
	let reservedSum = 0;
	for (const id of REFUND_IDS) {
		const entry = refundEntry(ledger, id);
		const previous = refundEntry(prior, id);
		const was = previous?.money;
		if (!entry) continue;
		const view = refundView(entry);
		const state = entry.money;
		const floor = state?.floorMinor ?? settledMinor(view);
		const settled = settledMinor(view);
		// The floor never decreases, neither does what the refund books settled, and they agree.
		expect(floor, `${label}: floor of ${id}`).toBeGreaterThanOrEqual(seen.floors.get(id) ?? 0);
		expect(settled, `${label}: settled ${id}`).toBeGreaterThanOrEqual(seen.settled.get(id) ?? 0);
		expect(settled, `${label}: settled is the floor of ${id}`).toBe(floor);
		floorSum += floor;
		const reserved = reservedOf(entry);
		reservedSum += reserved;
		if (state?.disputed) {
			// Reserved = the claim above the floor and above what an earlier decision covered.
			const decided = Math.max(floor, state.resolvedMinor ?? 0);
			expect(reserved, `${label}: reserved ${id}`).toBe(Math.max(0, view.requestedMinor - decided));
			expect(state.claimMinor, `${label}: stored claim ${id}`).toBeGreaterThanOrEqual(
				state.floorMinor,
			);
		}
		const decidedHere = step.kind === "decide" && step.id === id && applied;
		// Frozen: while a dispute stands, nothing but the operator moves its floor; its claim and what
		// it reserves only grow, and its generation changes exactly when the claim grows.
		if (was?.disputed && state?.disputed && !decidedHere) {
			expect(state.floorMinor, `${label}: frozen floor ${id}`).toBe(was.floorMinor);
			expect(state.claimMinor, `${label}: frozen claim ${id}`).toBeGreaterThanOrEqual(
				was.claimMinor,
			);
			expect(reserved, `${label}: frozen reservation ${id}`).toBeGreaterThanOrEqual(
				previous ? reservedOf(previous) : 0,
			);
			expect(state.generation !== was.generation, `${label}: generation of ${id}`).toBe(
				state.claimMinor > was.claimMinor,
			);
			if (state.generation !== was.generation) coverage.extended++;
			else coverage.frozenSteps++;
		}
		// A dispute is released only by an operator's decision naming its current generation.
		if (was?.disputed && !state?.disputed) {
			expect(decidedHere, `${label}: release of ${id} by ${step.kind}`).toBe(true);
			if (step.kind === "decide")
				expect(step.generation, `${label}: released generation ${id}`).toBe(was.generation);
		}
		// An omission is marked only by a pass complete as a whole.
		if (!currentOmission(previous) && currentOmission(entry))
			expect(
				(step.kind === "read" && step.whole) || step.kind === "lift" || step.kind === "agree",
				`${label}: omission of ${id} by ${step.kind}`,
			).toBe(true);
		// Opposite final copies of one amount in one write, for a refund with no earlier decision and
		// no larger claim, freeze it (the reviewer's opposite-attachment family, in every sequence).
		const ops = "ops" in step ? (step.ops.get(id) ?? []) : [];
		const succeeded = ops.filter((op) => op.state === "succeeded").map((op) => op.amountMinor);
		const failed = ops.filter((op) => op.state === "failed").map((op) => op.amountMinor);
		const opposite = succeeded.some((amount) => amount > 0 && failed.includes(amount));
		if (
			opposite &&
			was?.resolvedMinor === undefined &&
			view.requestedMinor === Math.max(...succeeded) &&
			Math.max(...succeeded) >
				(was?.floorMinor ?? settledMinor(previous ? refundView(previous) : view))
		) {
			expect(state?.disputed, `${label}: opposite finals freeze ${id}`).toBe(true);
			coverage.oppositeFrozen++;
		}
	}
	if (step.kind === "decide" && applied) {
		// A decision applies only to something to decide, on its generation, within its range.
		const previous = refundEntry(prior, step.id);
		const was = previous?.money;
		const omission = currentOmission(previous);
		const reservedBefore = previous ? reservedOf(previous) : 0;
		if (was?.disputed) {
			expect(step.generation, `${label}: dispute decision generation`).toBe(was.generation);
			const claim = refundView(previous as RefundEntry).requestedMinor;
			expect(step.amount, `${label}: dispute decision range`).toBeGreaterThanOrEqual(
				was.floorMinor,
			);
			expect(step.amount, `${label}: dispute decision range`).toBeLessThanOrEqual(claim);
			expect(refundEntry(ledger, step.id)?.money?.floorMinor, `${label}: decided floor`).toBe(
				step.amount,
			);
			coverage.disputeDecisions++;
		} else if (omission) {
			expect(step.generation, `${label}: omission decision generation`).toBe(omission.generation);
			expect(step.amount, `${label}: omission decision amount`).toBe(was?.floorMinor ?? 0);
			coverage.omissionDecisions++;
		} else {
			// A partial decision (P6): no generation, on a refund that still reserves money.
			expect(step.generation, `${label}: partial decision generation`).toBeUndefined();
			expect(reservedBefore, `${label}: partial decision on reserving refund`).toBeGreaterThan(0);
			expect(step.amount, `${label}: partial decision amount`).toBeGreaterThan(0);
			coverage.partialDecisions++;
		}
	}
	// Settled totals equal the sum of the floors; callback totals never decrease, except a capture
	// correction an operator decided, which says so.
	expect(after.refundedAmountMinor, `${label}: refunded total`).toBe(floorSum);
	const owed = readCallbacks(after.callbacks).owed;
	for (const callback of owed.slice(seen.callbacks)) {
		const totals = callback.totals;
		expect(totals.refundedAmountMinor, `${label}: refund callback totals`).toBeGreaterThanOrEqual(
			seen.totals,
		);
		if (totals.capturedAmountMinor < seen.captured) {
			expect(step.kind, `${label}: captured total went down`).toBe("captureDecide");
			expect(callback.type === "captured" && callback.correction, `${label}: correction`).toBe(
				true,
			);
			coverage.corrections++;
		}
		seen.totals = totals.refundedAmountMinor;
		seen.captured = totals.capturedAmountMinor;
	}
	seen.callbacks = owed.length;
	if (owed.length > 0)
		expect(owed.at(-1)?.totals.refundedAmountMinor, `${label}: last totals`).toBe(floorSum);
	// Captures: no path raises a disputed capture's booking, refundable money uses the proven amount,
	// and the dispute clears only on agreement at the proven amount (no booking change) or the
	// operator's decision.
	const disputed = ledger.discrepancy?.captures?.[PAYMENT];
	const wasDisputed = prior.discrepancy?.captures?.[PAYMENT];
	const booked = bookedCapture(ledger);
	const priorBooked = bookedCapture(prior);
	if (disputed && wasDisputed)
		expect(booked, `${label}: disputed capture booking`).toBeLessThanOrEqual(
			Math.max(wasDisputed.provenMinor, priorBooked),
		);
	const spendable = disputed ? Math.min(booked, disputed.provenMinor) : booked;
	expect(refundableMinor(after), `${label}: capacity`).toBeLessThanOrEqual(
		Math.max(0, spendable - floorSum - reservedSum),
	);
	if (wasDisputed && !disputed) {
		if (step.kind === "agree") {
			expect(step.agreed, `${label}: agreed at the proven amount`).toBe(wasDisputed.provenMinor);
			expect([priorBooked, booked], `${label}: clearing books nothing new`).toEqual([
				wasDisputed.provenMinor,
				wasDisputed.provenMinor,
			]);
			coverage.agreedCleared++;
		} else {
			expect(step.kind, `${label}: capture dispute released by ${step.kind}`).toBe("captureDecide");
			if (step.kind === "captureDecide") {
				expect(step.generation, `${label}: capture decision generation`).toBe(
					captureGeneration(prior.discrepancy as NonNullable<Ledger["discrepancy"]>, wasDisputed),
				);
				expect(step.amount, `${label}: capture decision range`).toBeGreaterThanOrEqual(
					wasDisputed.provenMinor,
				);
				expect(step.amount, `${label}: capture decision range`).toBeLessThanOrEqual(
					wasDisputed.claimedMinor,
				);
				expect(booked, `${label}: decided capture booked`).toBe(step.amount);
				coverage.captureDecisions++;
			}
		}
	}
	if (wasDisputed && disputed && step.kind === "agree") coverage.agreedRefused++;
	for (const id of REFUND_IDS) {
		const entry = refundEntry(ledger, id);
		if (!entry) continue;
		seen.floors.set(id, entry.money?.floorMinor ?? settledMinor(refundView(entry)));
		seen.settled.set(id, settledMinor(refundView(entry)));
	}
}

/** How often each path ran across all sequences, so the model provably exercised it. */
const coverage = {
	disputes: 0,
	frozenSteps: 0,
	extended: 0,
	oppositeFrozen: 0,
	disputeDecisions: 0,
	omissionDecisions: 0,
	partialDecisions: 0,
	refusedDecisions: 0,
	omitted: 0,
	lifts: 0,
	acknowledged: 0,
	captureDisputes: 0,
	agreedCleared: 0,
	agreedRefused: 0,
	captureDecisions: 0,
	corrections: 0,
};

function tally(before: OrderRecord, after: OrderRecord, step: Step, applied: boolean): void {
	const prior = readLedger(before.appliedOperations);
	const ledger = readLedger(after.appliedOperations);
	for (const id of REFUND_IDS) {
		const was = refundEntry(prior, id);
		const now = refundEntry(ledger, id);
		if (!was?.money?.disputed && now?.money?.disputed) coverage.disputes++;
		if (!currentOmission(was) && currentOmission(now)) coverage.omitted++;
		if (!was?.money?.acknowledged && now?.money?.acknowledged) coverage.acknowledged++;
	}
	if (step.kind === "decide" && !applied) coverage.refusedDecisions++;
	if (step.kind === "lift" && prior.discrepancy && !ledger.discrepancy) coverage.lifts++;
	if (!prior.discrepancy?.captures?.[PAYMENT] && ledger.discrepancy?.captures?.[PAYMENT])
		coverage.captureDisputes++;
}

function runSequence(seed: number, steps: number): number {
	const random = prng(seed);
	const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
	let row = freshRow(random() < 0.5 ? 1000 : 600);
	const seen: Observed = {
		floors: new Map(),
		settled: new Map(),
		totals: 0,
		captured: row.capturedAmountMinor,
		callbacks: readCallbacks(row.callbacks).owed.length,
	};
	const generations: string[] = [];
	let generated = 0;
	const mint = () => `g${seed}-${++generated}`;
	let ran = 0;
	for (let n = 0; n < steps; n++) {
		const before = row;
		const label = `seed ${seed} step ${n}`;
		const roll = random();
		let step: Step;
		let applied = false;
		const ledger = readLedger(row.appliedOperations);
		for (const id of REFUND_IDS) {
			const generation = refundEntry(ledger, id)?.money?.generation;
			if (generation) generations.push(generation);
		}
		try {
			if (roll < 0.4) {
				const complete = random() < 0.6;
				const copies = REFUND_IDS.flatMap((id) => {
					const copy = randomCopy(random, id);
					return copy ? [copy] : [];
				});
				const remote = snapshot(row, copies, complete, random);
				const detailOps = REFUND_IDS.flatMap((id) => {
					if (random() < 0.5) return [];
					const copy = randomCopy(random, id);
					if (!copy) return [];
					const { disputed: _flag, ...plain } = copy;
					return [plain];
				});
				// A refund read that failed keeps the pass from being complete as a whole.
				const unread = random() < 0.15;
				const whole = complete && !copies.some((copy) => copy.disputed) && !unread;
				step = { kind: "read", whole, ops: copiesById(copies, detailOps) };
				row = apply(row, [
					...snapshotFacts(row, remote, {
						planned: readLedger(row.appliedOperations),
						complete: whole,
					}),
					...detailOps.map((op) => operationFact(row, op)),
				]);
			} else if (roll < 0.6) {
				const id = pick(REFUND_IDS);
				const entry = refundEntry(ledger, id);
				const money = entry?.money;
				const current = money?.disputed
					? money.generation
					: currentOmission(entry)
						? money?.generation
						: undefined;
				const choice = random();
				const generation =
					choice < 0.6
						? current
						: choice < 0.75 && generations.length > 0
							? pick(generations)
							: choice < 0.85
								? "stale-generation"
								: undefined;
				// An omitted refund settles exactly its floor: offered often, so the path runs.
				const amount =
					currentOmission(entry) && random() < 0.6
						? (money?.floorMinor ?? 0)
						: pick([0, 50, 100, 125, 200, 250]);
				step = { kind: "decide", id, amount, generation };
				try {
					const result = decideRefund(
						ledger,
						PROVIDER,
						id,
						amount,
						{ actor: "model", generation },
						mint,
					);
					if (result.ledger) {
						applied = true;
						row = apply({ ...row, appliedOperations: writeLedger(result.ledger) }, []);
					}
				} catch {
					// A refused decision changes nothing.
				}
			} else if (roll < 0.7) {
				const copies = REFUND_IDS.flatMap((id) => {
					const copy = randomCopy(random, id);
					return copy && !copy.disputed ? [copy] : [];
				});
				step = { kind: "lift", ops: copiesById(copies) };
				const block = ledger.discrepancy;
				if (block)
					row = apply(
						row,
						snapshotFacts(row, snapshot(row, copies, true, random), {
							planned: readLedger(row.appliedOperations),
							complete: true,
						}),
						{
							clearsDiscrepancy: block.generation,
							coveredCaptures: new Set(),
							resolution: {
								id: mint(),
								generation: block.generation,
								blockReason: block.reason,
								reason: "model lift",
								actor: "model",
								resolvedAt: new Date(0).toISOString(),
							},
						},
					);
			} else if (roll < 0.78) {
				const copies = REFUND_IDS.flatMap((id) => {
					const copy = randomCopy(random, id);
					return copy && !copy.disputed ? [copy] : [];
				});
				step = { kind: "verify", ops: copiesById(copies) };
				row = apply(
					row,
					copies.map((copy) => operationFact(row, copy)),
				);
			} else if (roll < 0.86) {
				step = { kind: "conflict" };
				const booked = bookedCapture(ledger);
				// Sometimes the order booked more before the conflict was seen (round 21 blocker 3).
				const proven = random() < 0.3 ? Math.max(100, booked - 200) : booked;
				const claimed = Math.min(ORDER_MINOR, booked + pick([400, 900]));
				ledger.discrepancy = {
					reason: "capture copies disagree",
					observedAt: new Date(0).toISOString(),
					generation: mint(),
					...ledger.discrepancy,
					captures: {
						...ledger.discrepancy?.captures,
						[PAYMENT]: { provenMinor: proven, claimedMinor: claimed, generation: mint() },
					},
				};
				row = apply({ ...row, appliedOperations: writeLedger(ledger) }, [
					{ kind: "captured", id: PAYMENT, amountMinor: claimed, currency: "SAR" },
				]);
			} else if (roll < 0.94) {
				const disputed = ledger.discrepancy?.captures?.[PAYMENT];
				const agreed = disputed
					? random() < 0.6
						? disputed.provenMinor
						: disputed.claimedMinor
					: bookedCapture(ledger);
				step = { kind: "agree", agreed };
				const remote = {
					...snapshot(row, [], true, random, agreed),
					corroboratedCaptures: [PAYMENT],
				};
				const facts = snapshotFacts(row, remote, {
					planned: readLedger(row.appliedOperations),
					complete: true,
				});
				const block = ledger.discrepancy;
				let options: Partial<ReduceOptions> = {};
				if (block) {
					// The pass's verdict, as reconciliation judges it: the gross capture the clearing write
					// would book, every disputed capture the pass corroborated at its proven amount.
					const committed = cloneLedger(ledger);
					bookCapture(committed, CAPTURE_KEY, PAYMENT, agreed);
					const verdict = passVerdict(block, {
						details: new Map(),
						snapshot: remote,
						readsRefunds: true,
						captures: new Map([[PAYMENT, bookedCapture(committed)]]),
					});
					if (verdictCovers(verdict))
						options = {
							clearsDiscrepancy: block.generation,
							coveredCaptures: new Set(
								Object.keys(block.captures ?? {}).filter(
									(id) => !(verdict.captures ?? []).includes(id),
								),
							),
						};
				}
				row = apply(row, facts, options);
			} else {
				const disputed = ledger.discrepancy?.captures?.[PAYMENT];
				const block = ledger.discrepancy;
				const current = block && disputed ? captureGeneration(block, disputed) : undefined;
				const generation = random() < 0.8 ? current : "stale-generation";
				const amount = disputed
					? pick([
							disputed.provenMinor,
							disputed.claimedMinor,
							Math.round((disputed.provenMinor + disputed.claimedMinor) / 2),
							disputed.provenMinor - 50,
							disputed.claimedMinor + 50,
						])
					: bookedCapture(ledger);
				step = { kind: "captureDecide", amount, generation };
				try {
					const result = decideCapture(
						ledger,
						PROVIDER,
						PAYMENT,
						amount,
						{ actor: "model", generation },
						mint,
					);
					if (result.ledger) {
						applied = true;
						row = apply({ ...row, appliedOperations: writeLedger(result.ledger) }, []);
					}
				} catch {
					// A refused decision changes nothing.
				}
			}
		} catch (error) {
			// The reducer refuses a state its money cannot hold (refunds beyond the capture): such a
			// read is a discrepancy, and the order stays as it was.
			if (!(error instanceof Error)) throw error;
			row = before;
			continue;
		}
		check(label, before, row, step, seen, applied);
		tally(before, row, step, applied);
		ran++;
	}
	return ran;
}

describe("seeded model of the per-refund money state", () => {
	it("keeps every money invariant across randomized sequences", () => {
		const SEQUENCES = 4000;
		const STEPS = 14;
		let steps = 0;
		for (let seed = 1; seed <= SEQUENCES; seed++) steps += runSequence(seed, STEPS);
		// 4,000 sequences of up to 14 steps each; refused reads are skipped, so slightly fewer steps run.
		expect(steps).toBeGreaterThan(SEQUENCES * STEPS * 0.5);
		console.info(`round 21 seeded model: ${steps} steps`, JSON.stringify(coverage));
		// Every path the invariants are about actually ran.
		for (const [path, count] of Object.entries(coverage))
			expect(count, `model coverage of ${path}`).toBeGreaterThan(20);
	}, 300_000); // 4,000 seeded sequences: ~7 s alone, over 60 s on Node 20 under a loaded full run
});
