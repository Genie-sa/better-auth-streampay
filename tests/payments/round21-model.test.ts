// Uses the fixer's seeded PRNG, row fixture and snapshot builder. The expected balances and
// callback deltas below come from the generated inputs, independent of the ledger projection.
import { expect, it } from "vitest";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../src/payments/core/types";
import { readCallbacks } from "../../src/payments/plugins/journals";
import { readLedger, writeLedger } from "../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	type ReduceOptions,
	reduceFacts,
} from "../../src/payments/plugins/order";
import { decideRefund } from "../../src/payments/plugins/refund-command";
import { snapshotFacts } from "../../src/payments/plugins/snapshot";
import { operationFact } from "../../src/payments/plugins/validate";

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

/** A provider snapshot listing `copies`, with totals that add up and an optional incompleteness. */
function snapshot(
	row: OrderRecord,
	copies: readonly PaymentMoneyOperation[],
	complete: boolean,
	random: () => number,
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
		capturedAmountMinor: row.capturedAmountMinor,
		refundedAmountMinor: refunded,
		operations: [
			{ kind: "captured", id: PAYMENT, currency: "SAR", amountMinor: row.capturedAmountMinor },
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

const op = (
	state: NonNullable<PaymentMoneyOperation["state"]>,
	amountMinor: number,
): PaymentMoneyOperation => ({ kind: "refunded", id: "r1", currency: "SAR", amountMinor, state });

function check(row: OrderRecord, floor: number, reserved: number, seed: number) {
	const callbacks = readCallbacks(row.callbacks).owed;
	const deltas = callbacks.reduce((sum, c) => sum + (c.type === "refunded" ? c.amountMinor : 0), 0);
	expect([row.refundedAmountMinor, row.pendingRefundAmountMinor, deltas], `seed ${seed}`).toEqual([
		floor,
		reserved,
		floor,
	]);
}

for (const path of [
	"stale refund plan",
	"contested failure after decision",
	"verification with opposite attachment",
	"stale capture plan",
] as const) {
	it(path, () => {
		for (let seed = 1; seed <= 96; seed++) {
			const random = prng(seed);
			const claim = 50 + Math.floor(random() * 100);
			const growth = claim + 1 + Math.floor(random() * 200);
			let row = freshRow(1000);
			const read = (ops: PaymentMoneyOperation[], plan = readLedger(row.appliedOperations)) =>
				snapshotFacts(row, snapshot(row, ops, true, random), {
					planned: plan,
					complete: !ops.some((o) => o.disputed),
				});
			const attached = (op: PaymentMoneyOperation) =>
				snapshotFacts(row, snapshot(row, [op], true, random));
			if (path === "verification with opposite attachment") {
				const success = op("succeeded", claim);
				const failure = op("failed", claim);
				const reverse = random() < 0.5;
				row = apply(row, [
					...attached(reverse ? success : failure),
					operationFact(row, reverse ? failure : success),
				]);
				check(row, 0, claim, seed);
			} else if (path === "stale capture plan") {
				const plan = readLedger(row.appliedOperations);
				const statement = snapshot(row, [], true, random);
				statement.operations = [
					{ kind: "captured", id: PAYMENT, currency: "SAR", amountMinor: 1000 + growth },
				];
				statement.capturedAmountMinor = 1000 + growth;
				const facts = snapshotFacts(row, statement, { planned: plan, complete: true });
				const blocked = readLedger(row.appliedOperations);
				blocked.discrepancy = {
					generation: "new",
					observedAt: new Date(0).toISOString(),
					reason: "different gross captures",
					captures: { [PAYMENT]: { provenMinor: 1000, claimedMinor: 1000 + growth } },
				};
				row = apply({ ...row, appliedOperations: writeLedger(blocked) }, facts);
				expect(row.capturedAmountMinor, `seed ${seed}`).toBe(1000);
			} else {
				const contested = { ...op("pending", claim), disputed: true as const };
				row = apply(row, [...read([contested]), operationFact(row, op("failed", growth))]);
				check(row, 0, claim, seed);
				const plan = readLedger(row.appliedOperations);
				if (path === "stale refund plan") {
					const stale = read([op("failed", claim)], plan);
					row = apply(row, [
						...attached(op("pending", growth)),
						operationFact(row, op("succeeded", growth)),
					]);
					row = apply(row, stale);
					check(row, 0, growth, seed);
				} else {
					const entry = plan.entries["fake:refunded:r1"];
					if (entry?.kind !== "refunded" || !entry.money?.disputed)
						throw new Error("missing generated dispute");
					const floor = Math.floor(random() * claim);
					const result = decideRefund(plan, PROVIDER, "r1", floor, {
						actor: "review",
						disputeGeneration: entry.money.generation,
					});
					if (!result.ledger) throw new Error("expected decision to commit");
					row = apply({ ...row, appliedOperations: writeLedger(result.ledger) }, []);
					check(row, floor, 0, seed);
					row = apply(row, read([op("pending", growth)]));
					check(row, floor, growth - claim, seed);
				}
			}
		}
	});
}
