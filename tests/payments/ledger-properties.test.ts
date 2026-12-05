/**
 * Order independence of the derived ledger. Each scenario is a set of provider facts about one
 * payment; every permutation (or a seeded sample of them), with duplicates and with the facts split
 * into writes at every possible boundary (exhaustively for small scenarios, sampled otherwise), must
 * reach the same balances, status and refundable amount, and must announce the same money under
 * collision-free callback IDs.
 *
 * Captures always arrive in the first write: a provider read that reports a refund also reports the
 * capture it refunds, and the reducer refuses a state whose refunds exceed its captures. A read the
 * reducer rejects as inconsistent is covered separately, with cumulative reads.
 *
 * Callback sums are compared for money callbacks: captured and refunded per operation, voided as
 * one order total (P-G: a `voided` callback carries the signed change in the order's booked void
 * total, so its sum is always the final void total). Transitional callbacks (refundPending,
 * statusChange) depend on what was seen in between by design, and so does refundFailed when a
 * failure precedes a partial success under the same ID (success outranks failure, and a positive
 * callback cannot take back the release it announced); scenarios list those in `transitional`. Every
 * run also checks the totals invariant: the last callback carries the final booked totals.
 */
import { describe, expect, it } from "vitest";
import { readCallbacks } from "../../src/payments/plugins/journals";
import { readLedger, writeLedger } from "../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	type ReducerProvider,
	reduceFacts,
	refundableMinor,
} from "../../src/payments/plugins/order";
import { isDiscrepancy } from "../../src/payments/plugins/validate";

const provider: ReducerProvider = { id: "fake" };
/** A provider whose refunds always carry the request key (Tap): no reference-only attribution. */
const keyedProvider: ReducerProvider = {
	id: "fake",
	capabilities: { refundsCarryRequestKey: true },
};
const options = { owes: () => true, logger: { warn() {} } };

function fresh(): OrderRecord {
	return {
		id: "local",
		provider: "fake",
		providerOrderId: "payment",
		orderReferenceId: "order",
		status: "new",
		currency: "SAR",
		amountMinor: 10000,
		capturedAmountMinor: 0,
		refundedAmountMinor: 0,
		voidedAmountMinor: 0,
		canceledAmountMinor: 0,
		pendingRefundAmountMinor: 0,
		version: 0,
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};
}

function write(row: OrderRecord, facts: OrderFact[], by: ReducerProvider = provider): OrderRecord {
	const { patch } = reduceFacts(row, by, facts, options);
	return patch ? ({ ...row, ...patch, version: (row.version ?? 0) + 1 } as OrderRecord) : row;
}

function run(
	writes: OrderFact[][],
	start: Partial<OrderRecord> = {},
	by: ReducerProvider = provider,
): OrderRecord {
	return writes.reduce((row, facts) => write(row, facts, by), { ...fresh(), ...start });
}

/**
 * The callback totals invariant (P-G): the `voided` deltas sum to the final booked void total (so
 * they never exceed it), and the last callback carries the order's final booked totals.
 */
function assertTotals(row: OrderRecord, label: string): void {
	const owed = readCallbacks(row.callbacks).owed;
	const voids = owed
		.filter((callback) => callback.type === "voided")
		.reduce((sum, callback) => sum + (("amountMinor" in callback && callback.amountMinor) || 0), 0);
	expect(voids, label).toBe(row.voidedAmountMinor ?? 0);
	expect(owed.at(-1)?.totals, label).toEqual(
		owed.length === 0
			? undefined
			: {
					capturedAmountMinor: row.capturedAmountMinor,
					refundedAmountMinor: row.refundedAmountMinor,
					voidedAmountMinor: row.voidedAmountMinor ?? 0,
				},
	);
}

function outcome(row: OrderRecord) {
	return {
		captured: row.capturedAmountMinor,
		refunded: row.refundedAmountMinor,
		pendingRefund: row.pendingRefundAmountMinor,
		voided: row.voidedAmountMinor,
		canceled: row.canceledAmountMinor ?? 0,
		status: row.status,
		refundable: refundableMinor(row),
	};
}

const MONEY_CALLBACKS: ReadonlySet<string> = new Set([
	"captured",
	"refunded",
	"refundFailed",
	"voided",
]);

/**
 * Money announced per callback type and operation (voids per order), after checking every callback
 * ID is unique.
 */
function announced(row: OrderRecord, transitional: readonly string[] = []): Record<string, number> {
	const owed = readCallbacks(row.callbacks).owed;
	const ids = owed.map((callback) => callback.id);
	expect(new Set(ids).size, `duplicate callback IDs in ${ids.join(", ")}`).toBe(ids.length);
	const sums: Record<string, number> = {};
	for (const callback of owed) {
		if (!MONEY_CALLBACKS.has(callback.type) || transitional.includes(callback.type)) continue;
		if (!("operationId" in callback)) continue;
		const key = callback.type === "voided" ? "voided" : `${callback.type}:${callback.operationId}`;
		sums[key] = (sums[key] ?? 0) + (("amountMinor" in callback && callback.amountMinor) || 0);
	}
	return sums;
}

/** Every way to split an ordered list into contiguous, non-empty writes. */
function splits<T>(items: readonly T[]): T[][][] {
	if (items.length === 0) return [[]];
	const result: T[][][] = [];
	for (let mask = 0; mask < 2 ** (items.length - 1); mask++) {
		const writes: T[][] = [];
		let current: T[] = [];
		items.forEach((item, index) => {
			current.push(item);
			if (index === items.length - 1 || (mask >> index) & 1) {
				writes.push(current);
				current = [];
			}
		});
		result.push(writes);
	}
	return result;
}

/** Deterministic PRNG (mulberry32), so a failure reproduces. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function permutations<T>(items: readonly T[]): T[][] {
	if (items.length <= 1) return [items.slice()];
	const result: T[][] = [];
	items.forEach((item, index) => {
		const rest = [...items.slice(0, index), ...items.slice(index + 1)];
		for (const tail of permutations(rest)) result.push([item, ...tail]);
	});
	return result;
}

function shuffled<T>(items: readonly T[], next: () => number): T[] {
	const copy = items.slice();
	for (let i = copy.length - 1; i > 0; i--) {
		const j = Math.floor(next() * (i + 1));
		[copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
	}
	return copy;
}

/** The facts with some repeated at random later positions. */
function withDuplicates<T>(items: readonly T[], next: () => number): T[] {
	const result = items.slice();
	for (const item of items)
		if (next() < 0.5) result.splice(Math.floor(next() * (result.length + 1)), 0, item);
	return result;
}

/** Contiguous writes of random sizes. */
function batched<T>(items: readonly T[], next: () => number): T[][] {
	const writes: T[][] = [];
	let current: T[] = [];
	for (const item of items) {
		current.push(item);
		if (next() < 0.4) {
			writes.push(current);
			current = [];
		}
	}
	if (current.length > 0) writes.push(current);
	return writes;
}

const capture = (id: string, amountMinor: number): OrderFact => ({
	kind: "captured",
	id,
	amountMinor,
	currency: "SAR",
});
const refund = (
	id: string,
	state: "pending" | "unknown" | "succeeded" | "failed",
	amountMinor: number,
): OrderFact => ({ kind: "refund", id, state, amountMinor, currency: "SAR" });
const reversal = (id: string, amountMinor?: number): OrderFact =>
	amountMinor === undefined ? { kind: "voided", id } : { kind: "voided", id, amountMinor };
const keyed = (
	id: string,
	state: "pending" | "unknown" | "succeeded" | "failed",
	amountMinor: number,
	identity: { requestKey?: string; reference?: string; request?: { key: string } },
): OrderFact => ({ ...refund(id, state, amountMinor), ...identity });

/** A pending refund command the start row holds, attributed by its key or merchant reference. */
function pendingClaim(id: string, amountMinor: number): Partial<OrderRecord> {
	return {
		moneyCommands: JSON.stringify([
			{
				id,
				key: JSON.stringify(["refund", id]),
				hash: `hash-${id}`,
				state: "pending",
				operation: "refund",
				providerOrderId: "payment",
				requestKey: id,
				reference: id,
				amountMinor,
				currency: "SAR",
				reservedAt: 1,
			},
		]),
	};
}

interface Scenario {
	name: string;
	captures: OrderFact[];
	facts: OrderFact[];
	expected: Partial<ReturnType<typeof outcome>>;
	/** Callback types whose sums depend on what was seen in between (see the header). */
	transitional?: string[];
	/** The row the facts are applied to, beside its captures (money commands, for attribution). */
	start?: Partial<OrderRecord>;
	/** The provider the facts come from (its capabilities rule attribution). */
	provider?: ReducerProvider;
}

const SCENARIOS: Scenario[] = [
	{
		name: "refunds in every state",
		captures: [capture("cap", 10000)],
		facts: [
			refund("a", "pending", 3000),
			refund("a", "succeeded", 3000),
			refund("b", "unknown", 2000),
			refund("b", "pending", 2000),
			refund("b", "failed", 0),
			refund("c", "succeeded", 1000),
		],
		expected: {
			refunded: 4000,
			pendingRefund: 0,
			voided: 0,
			status: "partially_refunded",
			refundable: 6000,
		},
	},
	{
		name: "split captures with an open and a settled refund",
		captures: [capture("cap-1", 4000), capture("cap-2", 6000)],
		facts: [
			refund("a", "pending", 5000),
			refund("a", "succeeded", 5000),
			refund("b", "unknown", 1000),
		],
		expected: {
			captured: 10000,
			refunded: 5000,
			pendingRefund: 1000,
			status: "partially_refunded",
			refundable: 4000,
		},
	},
	{
		name: "a full void overlapping a refund that fails",
		captures: [capture("cap", 10000)],
		facts: [refund("a", "pending", 3000), refund("a", "failed", 0), reversal("v", 10000)],
		expected: { refunded: 0, pendingRefund: 0, voided: 10000, status: "voided", refundable: 0 },
	},
	{
		name: "a void and a refund that partition the capture (mixed status)",
		captures: [capture("cap", 10000)],
		facts: [refund("a", "pending", 3000), refund("a", "succeeded", 3000), reversal("v", 7000)],
		expected: { refunded: 3000, voided: 7000, status: "voided", refundable: 0 },
	},
	{
		name: "two refunds that fail beside a status-only void",
		captures: [capture("cap", 10000)],
		facts: [
			refund("a", "pending", 1000),
			refund("b", "pending", 2000),
			reversal("v"),
			refund("a", "failed", 0),
			refund("b", "failed", 2000),
		],
		expected: { refunded: 0, pendingRefund: 0, voided: 10000, status: "voided", refundable: 0 },
	},
	{
		name: "a full void overlapping a refund that succeeds (refunds count first)",
		captures: [capture("cap", 10000)],
		facts: [refund("a", "pending", 3000), refund("a", "succeeded", 3000), reversal("v", 10000)],
		expected: { refunded: 3000, voided: 7000, status: "voided", refundable: 0 },
	},
	{
		name: "an explicit void amount wins over a sparse report of the same void",
		captures: [capture("cap", 10000)],
		facts: [refund("a", "succeeded", 3000), reversal("payment"), reversal("payment", 7000)],
		expected: { refunded: 3000, voided: 7000, status: "voided", refundable: 0 },
	},
	{
		name: "sparse reports of other voids beside an explicit one",
		captures: [capture("cap", 10000)],
		facts: [
			reversal("s"),
			reversal("t"),
			reversal("x", 4000),
			refund("a", "succeeded", 1000),
			refund("b", "pending", 500),
			refund("b", "failed", 500),
		],
		// A partial void leaves the payment holding the rest, which stays refundable.
		expected: {
			refunded: 1000,
			pendingRefund: 0,
			voided: 4000,
			status: "voided",
			refundable: 5000,
		},
	},
	{
		name: "an authorisation voided before capture, the authorised report arriving late",
		captures: [],
		facts: [{ kind: "status", status: "authorised" }, reversal("payment")],
		expected: { captured: 0, voided: 0, canceled: 10000, status: "voided", refundable: 0 },
	},
	{
		name: "a sparse void quantified later under another ID (P-G)",
		captures: [capture("cap", 10000)],
		facts: [reversal("payment"), reversal("reversal", 10000), reversal("payment")],
		expected: { voided: 10000, status: "voided", refundable: 0 },
	},
	{
		name: "a sparse void quantified below what it booked, beside a refund (P-G)",
		captures: [capture("cap", 10000)],
		facts: [reversal("payment"), reversal("reversal", 6000), refund("a", "succeeded", 3000)],
		expected: { refunded: 3000, voided: 6000, status: "voided", refundable: 1000 },
	},
	{
		name: "a partial success completed by a later, fuller report (P-E)",
		captures: [capture("cap", 10000)],
		start: pendingClaim("ours", 3000),
		facts: [
			keyed("native", "pending", 3000, { requestKey: "ours" }),
			keyed("native", "succeeded", 1000, { requestKey: "ours" }),
			keyed("native", "succeeded", 3000, { requestKey: "ours" }),
		],
		expected: { refunded: 3000, pendingRefund: 0, status: "partially_refunded", refundable: 7000 },
	},
	{
		name: "a partial success whose rest a failure releases (P-E)",
		captures: [capture("cap", 10000)],
		start: pendingClaim("ours", 3000),
		facts: [
			keyed("native", "pending", 3000, { requestKey: "ours" }),
			keyed("native", "succeeded", 1000, { requestKey: "ours" }),
			keyed("native", "failed", 0, { requestKey: "ours" }),
		],
		expected: { refunded: 1000, pendingRefund: 0, status: "partially_refunded", refundable: 9000 },
		transitional: ["refundFailed"],
	},
	{
		name: "a merchant reference that stops being unique reserves the command again (P-B)",
		captures: [capture("cap", 10000)],
		start: pendingClaim("ours", 3000),
		facts: [
			keyed("one", "succeeded", 3000, { reference: "ours" }),
			keyed("two", "failed", 0, { reference: "ours" }),
		],
		expected: { refunded: 3000, pendingRefund: 0, refundable: 4000 },
	},
	{
		// Blocker 1 of round 8: a dashboard refund reusing the command's merchant reference, and the
		// command's own refund carrying its key. Final availability is the provider's money: both
		// refunds booked, the command answered by its own refund and its claim released.
		name: "a dashboard refund under the command's reference beside its keyed refund",
		captures: [capture("cap", 10000)],
		start: pendingClaim("ours", 3000),
		facts: [
			keyed("dashboard", "succeeded", 3000, { reference: "ours" }),
			keyed("actual", "pending", 3000, { requestKey: "ours", reference: "ours" }),
			keyed("actual", "succeeded", 3000, { requestKey: "ours", reference: "ours" }),
		],
		expected: { refunded: 6000, pendingRefund: 0, refundable: 4000 },
	},
	{
		name: "the same refunds from a provider whose refunds carry the request key",
		captures: [capture("cap", 10000)],
		start: pendingClaim("ours", 3000),
		provider: keyedProvider,
		facts: [
			keyed("dashboard", "succeeded", 3000, { reference: "ours" }),
			keyed("actual", "pending", 3000, { requestKey: "ours", reference: "ours" }),
			keyed("actual", "succeeded", 3000, { requestKey: "ours", reference: "ours" }),
		],
		expected: { refunded: 6000, pendingRefund: 0, refundable: 4000 },
	},
	{
		// The command's request has not landed: on a provider whose refunds carry the key, the
		// dashboard refund never answers it, so its claim stays beside the dashboard money (P1).
		name: "a dashboard refund alone never answers a keyed provider's command",
		captures: [capture("cap", 10000)],
		start: pendingClaim("ours", 3000),
		provider: keyedProvider,
		facts: [
			keyed("dashboard", "pending", 3000, { reference: "ours" }),
			keyed("dashboard", "succeeded", 3000, { reference: "ours" }),
		],
		expected: { refunded: 3000, pendingRefund: 0, refundable: 4000 },
	},
	{
		name: "a refund reported for two commands is booked once (P-D)",
		captures: [capture("cap", 10000)],
		facts: [
			keyed("native", "succeeded", 3000, { request: { key: "a" } }),
			keyed("native", "succeeded", 3000, { request: { key: "z" } }),
		],
		expected: { refunded: 3000, refundable: 7000 },
	},
	{
		name: "a provider close and a full refund in either order (status precedence)",
		captures: [capture("cap", 10000)],
		facts: [{ kind: "status", status: "closed" }, refund("a", "succeeded", 10000)],
		expected: { refunded: 10000, status: "closed", refundable: 0 },
	},
];

const EXHAUSTIVE = 6;
const SAMPLES = 300;

/** Orders whose every write split is checked exhaustively; larger scenarios sample their orders. */
const SPLIT_ORDERS = 24;

describe("ledger order independence", () => {
	for (const scenario of SCENARIOS) {
		it(`${scenario.name}: every order, duplicate and write split agrees`, () => {
			const next = random(0x5eed + scenario.name.length);
			const orders =
				scenario.facts.length <= EXHAUSTIVE
					? permutations(scenario.facts)
					: Array.from({ length: SAMPLES }, () => shuffled(scenario.facts, next));
			const by = scenario.provider ?? provider;
			const reference = run([scenario.captures, scenario.facts], scenario.start, by);
			expect(outcome(reference)).toMatchObject(scenario.expected);
			const referenceCallbacks = announced(reference, scenario.transitional);
			assertTotals(reference, "reference");
			const all = [...scenario.captures, ...scenario.facts];
			// Replaying every fact once more changes nothing.
			expect(reduceFacts(reference, by, all, options).patch).toBeNull();
			const check = (writes: OrderFact[][]) => {
				const row = run(writes, scenario.start, by);
				const label = JSON.stringify(writes);
				expect(outcome(row), label).toEqual(outcome(reference));
				expect(announced(row, scenario.transitional), label).toEqual(referenceCallbacks);
				assertTotals(row, label);
				expect(reduceFacts(row, by, all, options).patch, label).toBeNull();
			};
			for (const order of orders) {
				check([scenario.captures, ...order.map((fact) => [fact])]);
				check([scenario.captures, ...batched(withDuplicates(order, next), next)]);
				check([[...scenario.captures, ...withDuplicates(order, next)]]);
			}
			// Write boundaries: the same facts in the same order, split into writes at every possible
			// boundary, for every order (small scenarios) or a sample of orders.
			const splitOrders =
				orders.length <= SPLIT_ORDERS
					? orders
					: Array.from({ length: SPLIT_ORDERS }, () => shuffled(scenario.facts, next));
			for (const order of splitOrders)
				for (const writes of splits(order)) check([scenario.captures, ...writes]);
		});
	}
});

describe("inconsistent provider reads (P-F)", () => {
	// The provider briefly reports refund b as pending beside a 9,000 success: more refund money
	// than was captured. Its next read reports b failed. Reads are cumulative, like snapshots.
	const facts = [
		refund("a", "succeeded", 9000),
		refund("b", "pending", 2000),
		refund("b", "failed", 0),
	];
	const generation = "block-1";
	const blocked = (row: OrderRecord): OrderRecord => {
		const ledger = readLedger(row.appliedOperations);
		ledger.discrepancy = {
			reason: "refunds would exceed the capture",
			observedAt: "2026-01-01T00:00:00.000Z",
			generation,
			refundIds: ["a", "b"],
		};
		return { ...row, appliedOperations: writeLedger(ledger) };
	};

	it("rejects every read whose money does not add up, then converges on the consistent one", () => {
		const reference = run([[capture("cap", 10000), ...facts]]);
		expect(outcome(reference)).toMatchObject({
			refunded: 9000,
			pendingRefund: 0,
			refundable: 1000,
		});
		for (const order of permutations(facts)) {
			let row = run([[capture("cap", 10000)]]);
			let rejected = false;
			for (let seen = 1; seen <= order.length; seen++) {
				const read = order.slice(0, seen);
				try {
					row = write(row, read);
				} catch (error) {
					// The reducer refuses the whole read; reconciliation records a block beside it.
					expect(isDiscrepancy(error), JSON.stringify(read)).toBe(true);
					rejected = true;
					row = blocked(row);
				}
			}
			expect(outcome(row), JSON.stringify(order)).toEqual(outcome(reference));
			assertTotals(row, JSON.stringify(order));
			if (rejected) {
				// Only a read planned against the standing generation clears it (P8); no clock decides.
				expect(readLedger(row.appliedOperations).discrepancy).toBeDefined();
				for (const clearsDiscrepancy of [undefined, "block-0", "block-2"]) {
					const stale = reduceFacts(row, provider, facts, {
						...options,
						...(clearsDiscrepancy !== undefined ? { clearsDiscrepancy } : {}),
					});
					expect(stale.patch?.appliedOperations, String(clearsDiscrepancy)).toBeUndefined();
				}
				const cleared = reduceFacts(row, provider, facts, {
					...options,
					clearsDiscrepancy: generation,
				});
				expect(readLedger(String(cleared.patch?.appliedOperations)).discrepancy).toBeUndefined();
			}
		}
	});
});
