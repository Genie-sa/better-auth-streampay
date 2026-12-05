import { describe, expect, it } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import type { PaymentMoneyOperation } from "../../../src/payments/core/types";
import { readCallbacks } from "../../../src/payments/plugins/journals";
import { readLedger, writeLedger } from "../../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	type ReducerProvider,
	reduceFacts,
	refundableMinor,
} from "../../../src/payments/plugins/order";
import { reconcileOrder } from "../../../src/payments/plugins/reconcile";
import { isDiscrepancy } from "../../../src/payments/plugins/validate";
import {
	type AdminAction,
	type CallbackRecord,
	type Instance,
	makeInstance,
	sar,
	settledCheckout,
} from "../_harness";

const provider: ReducerProvider = { id: "fake" };
/** A provider whose refunds always carry the request key (Tap): no reference-only attribution. */
const keyedProvider: ReducerProvider = {
	id: "fake",
	capabilities: { refundsCarryRequestKey: true },
};
const options = { owes: () => true, logger: { warn() {} } };
/** Fixed clock: a command reserved at 1 ms is still inside its in-flight grace. */
const fixed = { ...options, now: new Date(0) };
const ENGINE = { callbacks: undefined };

/** A row stored without a version or the optional money columns. */
const bare = (): OrderRecord => ({
	id: "local",
	provider: "fake",
	providerOrderId: "payment",
	orderReferenceId: "order",
	status: "new",
	currency: "SAR",
	amountMinor: 10000,
	capturedAmountMinor: 0,
	refundedAmountMinor: 0,
	createdAt: new Date(0),
	updatedAt: new Date(0),
});

const fresh = (): OrderRecord => ({
	...bare(),
	voidedAmountMinor: 0,
	canceledAmountMinor: 0,
	pendingRefundAmountMinor: 0,
	version: 0,
});

function write(
	row: OrderRecord,
	facts: OrderFact[],
	by: ReducerProvider = provider,
	opts: typeof options = options,
): OrderRecord {
	const { patch } = reduceFacts(row, by, facts, opts);
	return patch ? ({ ...row, ...patch, version: (row.version ?? 0) + 1 } as OrderRecord) : row;
}

function run(
	writes: OrderFact[][],
	start: Partial<OrderRecord> = {},
	by: ReducerProvider = provider,
): OrderRecord {
	return writes.reduce((row, facts) => write(row, facts, by), { ...fresh(), ...start });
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

/** A refund command journal entry: pending, or completed and awaiting the refund ID it named. */
function command(
	id: string,
	amountMinor: number,
	{
		named,
		requestKey = id,
		reference = id,
	}: { named?: string; requestKey?: string; reference?: string } = {},
) {
	const target = {
		operation: "refund",
		providerOrderId: "payment",
		amountMinor,
		currency: "SAR",
		reference,
		requestKey,
		reservedAt: 1,
	};
	const common = { id, key: JSON.stringify(["refund", reference]), hash: `hash-${id}` };
	return named
		? { ...common, state: "completed", result: {}, awaiting: { ...target, refundId: named } }
		: { ...common, state: "pending", ...target };
}
const claims = (...entries: ReturnType<typeof command>[]): Partial<OrderRecord> => ({
	moneyCommands: JSON.stringify(entries),
});
const pendingClaim = (id: string, amountMinor: number) => claims(command(id, amountMinor));

/** A row captured in full by the reducer, on the fixed clock. */
const paidRow = (start: Partial<OrderRecord> = {}): OrderRecord => ({
	...write(bare(), [capture("c", 10000)], provider, fixed),
	...start,
});

/** An order row the engine wrote for a checkout paid in full. */
async function settledRow(): Promise<OrderRecord> {
	const t = await makeInstance();
	const { orderReferenceId } = await settledCheckout(t);
	return t.orderRow(orderReferenceId) as unknown as OrderRecord;
}

function owedSum(row: OrderRecord, type: string): number {
	return readCallbacks(row.callbacks)
		.owed.filter((callback) => callback.type === type)
		.reduce((sum, callback) => sum + (("amountMinor" in callback && callback.amountMinor) || 0), 0);
}

/**
 * One reducer write on the fixed clock, checking what every write keeps: a replay changes nothing,
 * callback IDs are unique, refund and void callbacks sum to the booked totals, new callbacks carry
 * those totals, and no balance goes negative or past the capture.
 */
function checkedWrite(row: OrderRecord, facts: OrderFact[]): OrderRecord {
	const prior = readCallbacks(row.callbacks).owed.length;
	const next = write(row, facts, provider, fixed);
	expect(reduceFacts(next, provider, facts, fixed).patch).toBeNull();
	const owed = readCallbacks(next.callbacks).owed;
	expect(new Set(owed.map((callback) => callback.id)).size).toBe(owed.length);
	const totals = {
		capturedAmountMinor: next.capturedAmountMinor,
		refundedAmountMinor: next.refundedAmountMinor,
		voidedAmountMinor: next.voidedAmountMinor ?? 0,
	};
	expect(owedSum(next, "refunded")).toBe(totals.refundedAmountMinor);
	expect(owedSum(next, "voided")).toBe(totals.voidedAmountMinor);
	for (const callback of owed.slice(prior)) expect(callback.totals).toEqual(totals);
	const pending = next.pendingRefundAmountMinor ?? 0;
	expect(
		Math.min(totals.refundedAmountMinor, totals.voidedAmountMinor, pending, refundableMinor(next)),
	).toBeGreaterThanOrEqual(0);
	expect(totals.refundedAmountMinor + totals.voidedAmountMinor + pending).toBeLessThanOrEqual(
		next.capturedAmountMinor,
	);
	return next;
}

/** Booked, reserved, voided and spendable money together. */
const accounted = (row: OrderRecord) =>
	row.refundedAmountMinor +
	(row.pendingRefundAmountMinor ?? 0) +
	(row.voidedAmountMinor ?? 0) +
	refundableMinor(row);

function permutations<T>(items: readonly T[]): T[][] {
	if (items.length <= 1) return [items.slice()];
	const result: T[][] = [];
	items.forEach((item, index) => {
		const rest = [...items.slice(0, index), ...items.slice(index + 1)];
		for (const tail of permutations(rest)) result.push([item, ...tail]);
	});
	return result;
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

/** Every order of the items, split into writes at every boundary. */
const schedules = <T>(items: readonly T[]): T[][][] => permutations(items).flatMap(splits);

const op = (
	id: string,
	amountMinor: number,
	extra: Partial<PaymentMoneyOperation> = {},
): PaymentMoneyOperation => ({
	id,
	amountMinor,
	kind: "refunded",
	currency: "SAR",
	state: "succeeded",
	...extra,
});

/** A checkout paid and settled through the return redirect, on a shared instance. */
async function settled(t: Instance) {
	const { providerOrderId: id, orderReferenceId: ref } = await settledCheckout(t);
	return {
		id,
		ref,
		row: () => t.orderRow(ref) as unknown as OrderRecord,
		ops: t.gateway.order(id).operations,
		post: (action: AdminAction, body?: Record<string, unknown>) => t.admin(id, action, body),
	};
}

/**
 * The order's balances stay non-negative and within the capture, and its callbacks have unique IDs
 * and sum to the booked captured, refunded and voided totals.
 */
function assertBooked(t: Instance, ref: string) {
	const row = t.orderRow(ref) as unknown as OrderRecord;
	const captured = row.capturedAmountMinor;
	const refunded = row.refundedAmountMinor;
	const voided = row.voidedAmountMinor ?? 0;
	const pending = row.pendingRefundAmountMinor ?? 0;
	expect(
		Math.min(captured, refunded, voided, pending, refundableMinor(row)),
	).toBeGreaterThanOrEqual(0);
	expect(refunded + voided + pending).toBeLessThanOrEqual(captured);
	const callbacks = t.callbacks.filter((cb) => cb.ctx.orderReferenceId === ref);
	expect(new Set(callbacks.map((cb) => cb.ctx.callbackId)).size).toBe(callbacks.length);
	const sum = (type: string) =>
		callbacks
			.filter((cb) => cb.type === type)
			.reduce(
				(total, cb) =>
					total + Number((cb.ctx.event as { amountMinor?: number } | undefined)?.amountMinor ?? 0),
				0,
			);
	expect([sum("onCaptured"), sum("onRefunded"), sum("onVoided")]).toEqual([
		captured,
		refunded,
		voided,
	]);
}

/** Reconciles; every callback the pass fires carries the booked totals. Returns those callbacks. */
async function reconcileOnce(t: Instance, id: string, ref: string): Promise<CallbackRecord[]> {
	const before = t.callbacks.length;
	expect((await t.admin(id, "reconcile")).status).toBe(200);
	const row = t.orderRow(ref) as unknown as OrderRecord;
	const fired = t.callbacks.slice(before);
	for (const cb of fired)
		expect(cb.ctx.totals).toEqual({
			capturedAmountMinor: row.capturedAmountMinor,
			refundedAmountMinor: row.refundedAmountMinor ?? 0,
			voidedAmountMinor: row.voidedAmountMinor ?? 0,
		});
	return fired;
}

/** A repeated reconcile announces nothing. */
async function reconcileQuietly(t: Instance, id: string) {
	const count = t.callbacks.length;
	await t.admin(id, "reconcile");
	expect(t.callbacks).toHaveLength(count);
}

const negativeVoids = (fired: CallbackRecord[]) =>
	fired.filter(
		(cb) =>
			cb.type === "onVoided" && Number((cb.ctx.event as { amountMinor: number }).amountMinor) < 0,
	).length;

/**
 * One reconciliation of a read schedule: whether it plans from the row loaded before the previous
 * step, what the provider's list shows, which refund reads time out or answer a weaker copy of the
 * record, and which refunds a trigger names.
 */
interface ReadStep {
	stale?: true;
	list: "current" | "previous" | "omit-a" | "none";
	down?: readonly string[];
	named?: readonly string[];
	weak?: "unknown" | "lower" | "pending";
}

function weaken(op: PaymentMoneyOperation, weak: ReadStep["weak"]): PaymentMoneyOperation {
	const state = op.state ?? "succeeded";
	if (weak === "unknown") return { ...op, state: "unknown", amountMinor: 0 };
	if (weak === "lower" && state !== "failed")
		return { ...op, amountMinor: Math.floor(op.amountMinor / 2) };
	if (weak === "pending" && state === "succeeded") return { ...op, state: "pending" };
	return op;
}

/**
 * Runs every four-step plan over `kinds` while the provider opens a 3,000 refund, fails it, then
 * books a separate 9,000 refund. After every step the order never spends money a read has shown;
 * once lists and refund reads catch up it converges and the block clears.
 */
async function runReadSchedules(kinds: Record<string, ReadStep>) {
	const t = await makeInstance();
	const fake = t.fake;
	const original = fake.fetchOrder.bind(fake);
	const originalDetail = fake.fetchRefund?.bind(fake);
	if (!originalDetail) throw new Error("expected refund reads");
	const ctx = await t.context();
	const names = Object.keys(kinds);
	const plans = names.flatMap((a) =>
		names.flatMap((b) => names.flatMap((c) => names.map((d) => [a, b, c, d]))),
	);
	let runs = 0;
	let blocked = 0;
	for (const plan of plans) {
		fake.fetchOrder = original;
		fake.fetchRefund = originalDetail;
		const { id, row, ops } = await settled(t);
		// What the engine has seen, from any read, accepted or rejected.
		const live = new Map<string, number>();
		const failed = new Set<string>();
		const see = (seen: PaymentMoneyOperation) => {
			if (seen.kind !== "refunded") return;
			if ((seen.state ?? "succeeded") === "failed") failed.add(seen.id);
			else live.set(seen.id, Math.max(live.get(seen.id) ?? 0, seen.amountMinor));
		};
		let listView = ops.map((o) => ({ ...o }));
		let down: readonly string[] = [];
		let weak: ReadStep["weak"];
		fake.fetchOrder = async (orderId, c) => {
			const state = await original(orderId, c);
			const operations = listView.map((o) => ({ ...o }));
			for (const o of operations) see(o);
			return {
				...state,
				operations,
				refundedAmountMinor: operations
					.filter((o) => o.kind === "refunded" && (o.state ?? "succeeded") === "succeeded")
					.reduce((sum, o) => sum + o.amountMinor, 0),
			};
		};
		fake.fetchRefund = async (orderId, refundId, c) => {
			if (down.includes(refundId)) throw new Error("detail timed out");
			const shown = weaken(await originalDetail(orderId, refundId, c), weak);
			see(shown);
			return shown;
		};
		const check = (label: string) => {
			const order = row();
			const { capturedAmountMinor: captured, refundedAmountMinor: refunded } = order;
			const open = order.pendingRefundAmountMinor ?? 0;
			const voided = order.voidedAmountMinor ?? 0;
			expect(refunded + open + voided, label).toBeLessThanOrEqual(captured);
			let known = 0;
			for (const [refundId, amountMinor] of live) if (!failed.has(refundId)) known += amountMinor;
			const standing = readLedger(order.appliedOperations).discrepancy;
			if (standing) blocked++;
			const available = standing ? 0 : refundableMinor(order);
			expect(available, label).toBeLessThanOrEqual(Math.max(0, captured - known));
		};
		const events = [
			() => ops.push(op("a", 3000, { state: "pending" })),
			() => {
				ops[ops.findIndex((o) => o.id === "a")] = op("a", 0, { state: "failed" });
			},
			() => ops.push(op("b", 9000)),
		];
		let cached = row();
		for (const [index, name] of plan.entries()) {
			const step = kinds[name] as ReadStep;
			const previous = ops.map((o) => ({ ...o }));
			events[index]?.();
			const views = {
				current: ops,
				previous,
				"omit-a": ops.filter((o) => o.id !== "a"),
				none: ops.filter((o) => o.kind !== "refunded"),
			};
			listView = views[step.list].map((o) => ({ ...o }));
			down = step.down ?? [];
			weak = step.weak;
			const planned = step.stale ? cached : row();
			cached = row();
			await reconcileOrder(ctx, ENGINE, fake, planned, id, {
				refundIds: (step.named ?? []).filter((named) => ops.some((o) => o.id === named)),
			}).catch(() => undefined);
			check(`${plan.join(" | ")} step ${index}`);
		}
		listView = ops.map((o) => ({ ...o }));
		down = [];
		weak = undefined;
		for (let i = 0; i < 2; i++)
			await reconcileOrder(ctx, ENGINE, fake, row(), id).catch(() => undefined);
		check(`${plan.join(" | ")} final`);
		expect(
			{
				blocked: Boolean(readLedger(row().appliedOperations).discrepancy),
				refunded: row().refundedAmountMinor,
				pending: row().pendingRefundAmountMinor ?? 0,
				available: refundableMinor(row()),
			},
			plan.join(" | "),
		).toEqual({ blocked: false, refunded: 9000, pending: 0, available: 1000 });
		runs++;
	}
	return { runs, plans: plans.length, blocked };
}

/**
 * The callback totals invariant: the `voided` deltas sum to the final booked void total, and the
 * last callback carries the order's final booked totals.
 */
function assertTotals(row: OrderRecord, label: string): void {
	const owed = readCallbacks(row.callbacks).owed;
	expect(owedSum(row, "voided"), label).toBe(row.voidedAmountMinor ?? 0);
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

/** Money announced per callback type and operation (voids per order), once IDs are known unique. */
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

interface Scenario {
	name: string;
	/** Always the first write: a read that reports a refund also reports the capture it refunds. */
	captures: OrderFact[];
	facts: OrderFact[];
	expected: Partial<ReturnType<typeof outcome>>;
	/**
	 * Callback types whose sums depend on what was seen in between (refundPending, statusChange, or
	 * refundFailed when a failure precedes a partial success under the same ID).
	 */
	transitional?: string[];
	start?: Partial<OrderRecord>;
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
		// Both refunds are booked; the command is answered by its own keyed refund and its claim released.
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
		// The command's request has not landed, so its claim stays beside the dashboard money.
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
			const splitOrders =
				orders.length <= SPLIT_ORDERS
					? orders
					: Array.from({ length: SPLIT_ORDERS }, () => shuffled(scenario.facts, next));
			for (const order of splitOrders)
				for (const writes of splits(order)) check([scenario.captures, ...writes]);
		});
	}
});

describe("inconsistent provider reads", () => {
	// Refund b briefly shows pending beside a 9,000 success: more refund money than was captured.
	// The next read shows b failed. Reads are cumulative, like snapshots.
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
				// Only a read planned against the standing generation clears it; no clock decides.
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

it("conserves every intermediate balance across 720 write orders and duplicate deliveries", () => {
	const start = {
		...write(bare(), [capture("pay", 5000)]),
		...claims(command("ours", 800), command("held", 600, { named: "held-id" })),
	};
	const batches: OrderFact[][] = [
		[capture("pay", 6000), capture("second", 4000)],
		[keyed("ours-id", "unknown", 800, { requestKey: "ours" }), refund("ours-id", "pending", 800)],
		[keyed("ours-id", "succeeded", 800, { requestKey: "ours" })],
		[refund("held-id", "pending", 600), refund("held-id", "succeeded", 600)],
		[refund("external", "pending", 300), refund("external", "failed", 0)],
		[reversal("sparse"), reversal("explicit", 3500)],
	];
	for (const sequence of permutations(batches)) {
		let current: OrderRecord = start;
		for (const batch of sequence) {
			current = write(current, batch);
			expect(reduceFacts(current, provider, batch, options).patch).toBeNull();
			const voided = current.voidedAmountMinor ?? 0;
			expect(current.refundedAmountMinor + voided).toBeLessThanOrEqual(current.capturedAmountMinor);
			for (const amount of [
				refundableMinor(current),
				current.pendingRefundAmountMinor ?? 0,
				voided,
				current.refundedAmountMinor,
			])
				expect(amount).toBeGreaterThanOrEqual(0);
		}
		expect([
			current.capturedAmountMinor,
			current.refundedAmountMinor,
			current.voidedAmountMinor,
			refundableMinor(current),
		]).toEqual([10000, 1400, 3500, 5100]);
		const owed = readCallbacks(current.callbacks).owed;
		expect(new Set(owed.map((callback) => callback.id)).size).toBe(owed.length);
		expect([
			owedSum(current, "captured"),
			owedSum(current, "refunded"),
			owedSum(current, "voided"),
		]).toEqual([10000, 1400, 3500]);
	}
});

it("conserves booked money and sums signed callbacks across all 192 write schedules", () => {
	let count = 0;
	for (const batches of schedules([
		keyed("refund", "pending", 3000, { reference: "r" }),
		keyed("refund", "succeeded", 1000, { reference: "r" }),
		reversal("provisional"),
		reversal("specified", 8000),
	])) {
		let row = paidRow();
		for (const facts of batches) {
			row = checkedWrite(row, facts);
			expect(owedSum(row, "captured")).toBe(row.capturedAmountMinor);
		}
		expect([row.refundedAmountMinor, row.pendingRefundAmountMinor, row.voidedAmountMinor]).toEqual([
			1000, 2000, 7000,
		]);
		count++;
	}
	expect(count).toBe(192);
});

it("settles the same two refunds to the same spendable balance across all four schedules", () => {
	const values = new Set<number>();
	for (const batches of schedules([
		keyed("dashboard", "succeeded", 3000, { reference: "r" }),
		keyed("actual", "succeeded", 3000, { reference: "r", requestKey: "k" }),
	])) {
		const row = batches.reduce(
			(current, batch) => write(current, batch, provider, fixed),
			paidRow(claims(command("cmd", 3000, { requestKey: "k", reference: "r" }))),
		);
		expect(row.refundedAmountMinor).toBe(6000);
		values.add(refundableMinor(row));
	}
	expect([...values]).toEqual([4000]);
});

it("conserves callback deltas and reservations across all orderings and write cuts", async () => {
	const base = await settledRow();
	const facts: OrderFact[] = [
		refund("partial", "pending", 2400),
		refund("partial", "succeeded", 700),
		reversal("v", 9500),
		// Money a read reported beyond what it listed, held by a block.
		{ kind: "unexplained", refundedMinor: 800, voidedMinor: 0, reason: "unlisted refunds" },
	];
	let runs = 0;
	let negative = 0;
	for (const batches of schedules(facts)) {
		let row = base;
		for (const batch of batches) {
			row = checkedWrite(row, batch);
			if (
				readCallbacks(row.callbacks).owed.some(
					(callback) => callback.type === "voided" && (callback.amountMinor ?? 0) < 0,
				)
			)
				negative++;
		}
		expect([
			row.refundedAmountMinor,
			row.pendingRefundAmountMinor,
			row.voidedAmountMinor,
			refundableMinor(row),
		]).toEqual([700, 1700, 7600, 0]);
		runs++;
	}
	expect(runs).toBe(192);
	expect(negative).toBeGreaterThan(0);
});

it("conserves signed callbacks and replay identity for each committed partition", async () => {
	const initial = await settledRow();
	const facts: OrderFact[] = [
		refund("partial", "pending", 3200),
		refund("partial", "succeeded", 900),
		{ kind: "refund", id: "partial", state: "failed", currency: "SAR", amountMinor: 2300 },
		reversal("v", 9800),
	];
	let runs = 0;
	let consistent = 0;
	let frozen = 0;
	for (const batches of schedules(facts)) {
		let row = initial;
		for (const batch of batches) {
			row = checkedWrite(row, batch);
			expect(accounted(row)).toBe(10000);
		}
		// The 2300 failure accounts for the 3200 claim only beside the 900 success. A write that judges
		// it while only one of the claim and the success is known freezes the refund as a dispute: the
		// floor stays what was settled before, the claim stays reserved, and the void books the rest.
		const batchOf = (fact: OrderFact | undefined) =>
			batches.findIndex((batch) => fact !== undefined && batch.includes(fact));
		const [pending, success, failure] = [facts[0], facts[1], facts[2]].map(batchOf) as [
			number,
			number,
			number,
		];
		const judgedWhole = ![pending, success, failure].some((at) => {
			const known = (index: number) => index <= at;
			return known(failure) && known(pending) !== known(success);
		});
		const balances = [row.refundedAmountMinor, row.pendingRefundAmountMinor, row.voidedAmountMinor];
		if (judgedWhole) {
			expect(balances).toEqual([900, 0, 9100]);
			consistent++;
		} else {
			expect([900, 0]).toContain(row.refundedAmountMinor);
			expect(balances).toEqual([row.refundedAmountMinor, 3200 - row.refundedAmountMinor, 6800]);
			frozen++;
		}
		runs++;
	}
	expect({ runs, consistent, frozen }).toEqual({ runs: 192, consistent: 120, frozen: 72 });
});

it("conserves booked callbacks at every boundary with two refund IDs and a reversal", async () => {
	const initial = await settledRow();
	const facts = [
		refund("X", "pending", 2100),
		refund("X", "succeeded", 2100),
		refund("Y", "succeeded", 1300),
		reversal("V", 8300),
	];
	let runs = 0;
	for (const batches of schedules(facts)) {
		let row = initial;
		for (const batch of batches) {
			row = checkedWrite(row, batch);
			expect(accounted(row)).toBe(10000);
		}
		expect([row.refundedAmountMinor, row.voidedAmountMinor, row.pendingRefundAmountMinor]).toEqual([
			3400, 6600, 0,
		]);
		runs++;
	}
	expect(runs).toBe(192);
});

it("checks signed callback totals across all fact orders and commit boundaries", async () => {
	const initial = await settledRow();
	const facts = [
		refund("one", "pending", 1300),
		refund("one", "succeeded", 1300),
		refund("two", "succeeded", 201),
		reversal("reversal", 9500),
		refund("two", "succeeded", 201),
	];
	let runs = 0;
	for (const batches of schedules(facts)) {
		let row = initial;
		for (const batch of batches) {
			row = checkedWrite(row, batch);
			expect(accounted(row)).toBe(10000);
		}
		expect([row.refundedAmountMinor, row.voidedAmountMinor]).toEqual([1501, 8499]);
		runs++;
	}
	expect(runs).toBe(1920);
}, 60_000);

it("preserves refund reservations, replay idempotence and callback sums at every generated write", async () => {
	const initial = await settledRow();
	const events = [
		refund("partial", "unknown", 700),
		refund("partial", "succeeded", 200),
		refund("other", "failed", 0),
		refund("other", "unknown", 300),
		reversal("v", 50),
	];
	let cases = 0;
	for (const writes of schedules(events)) {
		let row = initial;
		const seen: OrderFact[] = [];
		for (const batch of writes) {
			seen.push(...batch);
			row = checkedWrite(row, batch);
			const has = (id: string, state: string) =>
				seen.some((fact) => fact.kind === "refund" && fact.id === id && fact.state === state);
			const booked = has("partial", "succeeded") ? 200 : 0;
			const reserved =
				(has("partial", "unknown") ? 700 - booked : 0) +
				(has("other", "unknown") && !has("other", "failed") ? 300 : 0);
			const voided = seen.some((fact) => fact.kind === "voided") ? 50 : 0;
			expect([
				row.refundedAmountMinor,
				row.pendingRefundAmountMinor ?? 0,
				row.voidedAmountMinor ?? 0,
				refundableMinor(row),
			]).toEqual([booked, reserved, voided, 10000 - booked - reserved - voided]);
		}
		cases++;
	}
	expect(cases).toBe(1920);
}, 60_000);

it("partitions verified facts across operator denial or correction, corrected final amounts and blocked writes", async () => {
	const t = await makeInstance();
	let runs = 0;
	let downward = 0;
	for (const batches of schedules(["increase", "second", "reversal"] as const)) {
		for (const deny of [false, true]) {
			const { id, ref, row, ops, post } = await settled(t);
			t.gateway.refundMode = "dropped";
			const lost = await post("refund", { merchantRefundId: "r", totalAmount: sar("30.00") });
			const entry = t.commands(ref)[0];
			if (entry?.state !== "pending") throw new Error("expected pending command");
			const key = entry.requestKey;
			ops.push(
				op("candidate", 3000, { reference: "r" }),
				op("partial", 2000, { state: "pending" }),
			);
			expect((await post("reconcile")).status).toBe(200);
			ops[ops.length - 1] = op("partial", 500);
			const finish = (amount: string) =>
				post("resolve-refund", { refundId: "partial", settledAmount: sar(amount) });
			expect((await finish("5.00")).status).toBe(200);
			t.ageCommands(ref);
			// Before the second fact arrives, the provisional match accounts for only one of two exposures.
			expect(refundableMinor(row())).toBe(3500);
			assertBooked(t, ref);
			const choice = await post("resolve-command", {
				commandId: lost.body.commandId,
				outcome: deny ? "not_applied" : "applied",
				...(deny ? {} : { refundId: "actual" }),
			});
			expect(choice.status).toBe(200);
			assertBooked(t, ref);
			for (const [i, batch] of batches.entries()) {
				if (i === Math.floor(batches.length / 2)) {
					t.gateway.fetchFailure = new PaymentProviderError("fake", "disputed read", {
						discrepancy: true,
					});
					await post("reconcile");
					expect(t.ledger(ref).discrepancy).toBeDefined();
					t.gateway.fetchFailure = null;
					assertBooked(t, ref);
				}
				for (const fact of batch) {
					if (fact === "increase")
						ops[ops.findIndex((o) => o.id === "partial")] = op("partial", 750);
					if (fact === "second")
						ops.push(op("actual", 3000, deny ? {} : { requestKey: String(key) }));
					if (fact === "reversal")
						ops.push({ kind: "voided", id: "reversal", amountMinor: 9000, currency: "SAR" });
				}
				const fired = await reconcileOnce(t, id, ref);
				expect(t.ledger(ref).discrepancy).toBeUndefined();
				downward += negativeVoids(fired);
				assertBooked(t, ref);
				await reconcileQuietly(t, id);
				if (batch.includes("increase")) {
					expect(row().pendingRefundAmountMinor).toBe(1250);
					const corrected = await finish("7.50");
					expect([corrected.status, corrected.body.refund, row().pendingRefundAmountMinor]).toEqual(
						[200, "corrected", 0],
					);
					assertBooked(t, ref);
				}
			}
			expect(row()).toMatchObject({
				refundedAmountMinor: 6750,
				voidedAmountMinor: 3250,
				pendingRefundAmountMinor: 0,
			});
			runs++;
		}
	}
	expect(runs).toBe(48);
	expect(downward).toBeGreaterThan(0);
}, 60000);

it("permutes settlement growth, a named refund and a reversal across writes and operator decisions", async () => {
	const t = await makeInstance();
	let runs = 0;
	let negative = 0;
	for (const batches of schedules(["raiseSuccess", "addRefund", "void"] as const))
		for (const denied of [false, true]) {
			const { id, ref, row, ops, post } = await settled(t);
			const decideFinal = (amount: string) =>
				post("resolve-refund", { refundId: "partial", settledAmount: sar(amount) });
			t.gateway.refundMode = "dropped";
			const lost = await post("refund", { merchantRefundId: "r", totalAmount: sar("10.00") });
			expect(lost.status).toBe(409);
			ops.push(
				op("candidate", 1000, { reference: "r" }),
				op("partial", 2400, { state: "pending" }),
			);
			// The inconsistent aggregate rejects these facts and must keep their money.
			t.gateway.snapshotOverrides.push((s) => ({
				...s,
				refundedAmountMinor: s.refundedAmountMinor + 1,
			}));
			expect((await post("reconcile")).status).toBe(409);
			expect(t.ledger(ref).discrepancy?.refundEvidence?.partial?.detail?.amountMinor).toBe(2400);
			t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "next page unavailable" }));
			expect((await post("reconcile")).status).toBe(200);
			expect(t.ledger(ref).incompleteRead).toBeDefined();
			expect(t.ledger(ref).discrepancy).toBeDefined();
			expect((await post("reconcile")).status).toBe(200);
			expect(t.ledger(ref).discrepancy).toBeUndefined();
			// One complete read right after an incomplete one confirms the discovery marker instead of
			// dropping it. The marker limits no spending.
			expect(t.ledger(ref).incompleteRead?.confirmedAt).toBeDefined();
			expect(refundableMinor(row())).toBe(5600);
			expect((await decideFinal("9.00")).status).toBe(200);
			ops[ops.findIndex((o) => o.id === "partial")] = op("partial", 500);
			await post("reconcile");
			const down = await decideFinal("5.00");
			expect([
				down.status,
				down.body.previousSettledAmountMinor,
				down.body.releasedAmountMinor,
			]).toEqual([200, 900, 1900]);
			t.ageCommands(ref);
			const choice = await post("resolve-command", {
				commandId: lost.body.commandId,
				outcome: denied ? "not_applied" : "applied",
				...(denied ? {} : { refundId: "actual" }),
			});
			expect(choice.status).toBe(200);
			assertBooked(t, ref);
			for (const batch of batches) {
				for (const change of batch) {
					if (change === "raiseSuccess")
						ops[ops.findIndex((o) => o.id === "partial")] = op("partial", 800);
					if (change === "addRefund") ops.push(op("actual", 1000));
					if (change === "void")
						ops.push({ id: "v", kind: "voided", amountMinor: 9500, currency: "SAR" });
				}
				negative += negativeVoids(await reconcileOnce(t, id, ref));
				assertBooked(t, ref);
				if (batch.includes("raiseSuccess")) {
					expect(row().pendingRefundAmountMinor).toBe(1600);
					expect((await decideFinal("5.00")).status).toBe(409);
					const up = await decideFinal("8.00");
					expect([
						up.status,
						up.body.previousSettledAmountMinor,
						up.body.releasedAmountMinor,
					]).toEqual([200, 500, 1600]);
				}
				assertBooked(t, ref);
				await reconcileQuietly(t, id);
			}
			expect([row().refundedAmountMinor, row().voidedAmountMinor, refundableMinor(row())]).toEqual([
				2800, 7200, 0,
			]);
			runs++;
		}
	expect(runs).toBe(48);
	expect(negative).toBeGreaterThan(0);
}, 120000);

it("conserves money across grouped facts, corrections, partial resolutions and block transitions", async () => {
	const t = await makeInstance();
	let runs = 0;
	for (const batches of schedules(["actual", "partial", "void"] as const)) {
		// Rotate both operator actions across write boundaries, including before and after the facts.
		for (const phase of [0, 1]) {
			const { id, ref, row, ops, post } = await settled(t);
			t.gateway.refundMode = "dropped";
			const lost = await post("refund", { merchantRefundId: "r", totalAmount: sar("30.00") });
			expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
			const pending = t.commands(ref)[0];
			if (pending?.state !== "pending") throw new Error("expected a reserved command");
			const key = String(pending.requestKey);
			ops.push(op("dashboard", 3000, { reference: "r" }), op("p", 2000, { state: "pending" }));
			expect((await post("reconcile")).status).toBe(200);
			const facts = {
				actual: op("actual", 3000, { requestKey: key, reference: "r" }),
				partial: op("p", 500),
				void: { id: "v", currency: "SAR", kind: "voided", amountMinor: 7000 } as const,
			};
			for (let i = 0; i <= batches.length; i++) {
				if (i === (phase === 0 ? 0 : batches.length)) {
					// Past the in-flight grace a provisional completion keeps.
					t.ageCommands(ref);
					const corrected = await post("resolve-command", {
						commandId: lost.body.commandId,
						outcome: "applied",
						refundId: "actual",
					});
					expect(corrected.status).toBe(200);
					assertBooked(t, ref);
				}
				if (i === Math.floor(batches.length / 2)) {
					t.gateway.fetchFailure = new PaymentProviderError("fake", "inconsistent read", {
						discrepancy: true,
					});
					await post("reconcile");
					t.gateway.fetchFailure = null;
					expect(t.ledger(ref).discrepancy).toBeDefined();
					const decision = await post("resolve-refund", {
						refundId: "p",
						settledAmount: sar("5.00"),
					});
					expect(decision.status).toBe(200);
					assertBooked(t, ref);
					await new Promise((resolve) => setTimeout(resolve, 2));
					await post("reconcile");
					expect(t.ledger(ref).discrepancy).toBeUndefined();
				}
				const batch = batches[i];
				if (!batch) break;
				for (const fact of batch) {
					if (fact === "partial")
						ops.splice(
							ops.findIndex((o) => o.id === "p"),
							1,
						);
					ops.push(facts[fact]);
				}
				await reconcileOnce(t, id, ref);
				assertBooked(t, ref);
				await reconcileQuietly(t, id);
			}
			expect(row()).toMatchObject({
				refundedAmountMinor: 6500,
				voidedAmountMinor: 3500,
				pendingRefundAmountMinor: 0,
			});
			expect(t.commands(ref)[0]).toMatchObject({
				state: "completed",
				result: { refundId: "actual" },
			});
			runs++;
		}
	}
	expect(runs).toBe(48);
}, 60000);

it("never forgets observed refund money across generated block raises, stale rows and lagging lists", async () => {
	const { runs, plans, blocked } = await runReadSchedules({
		fresh: { list: "current" },
		// b is seen while a's read times out, and the pass that names b is rejected.
		"omit-a,a-down,name-b": { list: "omit-a", down: ["a"], named: ["b"] },
		"none,b-down": { list: "none", down: ["b"] },
		none: { list: "none" },
		"stale,none": { stale: true, list: "none" },
		"stale,none,b-down": { stale: true, list: "none", down: ["b"] },
		"previous,all-down": { list: "previous", down: ["a", "b"] },
	});
	expect(runs).toBe(plans);
	// The schedules do raise blocks: the invariants were checked under them.
	expect(blocked).toBeGreaterThan(0);
}, 180000);

it("never clears a block on weaker refund reads across generated schedules", async () => {
	const { runs, plans, blocked } = await runReadSchedules({
		fresh: { list: "current" },
		"omit-a,a-down,name-b": { list: "omit-a", down: ["a"], named: ["b"] },
		"none,weak-unknown": { list: "none", weak: "unknown" },
		"none,weak-lower": { list: "none", weak: "lower" },
		"stale,previous,weak-pending": { stale: true, list: "previous", weak: "pending" },
	});
	expect(runs).toBe(plans);
	expect(blocked).toBeGreaterThan(0);
}, 240000);
