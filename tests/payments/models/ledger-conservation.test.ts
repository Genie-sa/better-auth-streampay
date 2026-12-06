import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../../src/payments/core/types";
import { decideCapture } from "../../../src/payments/plugins/capture-command";
import { passVerdict, verdictCovers } from "../../../src/payments/plugins/discrepancy";
import { readCallbacks } from "../../../src/payments/plugins/journals";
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
} from "../../../src/payments/plugins/ledger";
import { bookCapture } from "../../../src/payments/plugins/money-state";
import {
	type OrderFact,
	type OrderRecord,
	type ReduceOptions,
	type ReducerProvider,
	reduceFacts,
	refundableMinor,
} from "../../../src/payments/plugins/order";
import { reconcileOrder } from "../../../src/payments/plugins/reconcile";
import { decideRefund } from "../../../src/payments/plugins/refund-command";
import { snapshotFacts } from "../../../src/payments/plugins/snapshot";
import { isDiscrepancy, operationFact } from "../../../src/payments/plugins/validate";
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
	opts: ReduceOptions = options,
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

/** One reducer write on the fixed clock, checking the invariants every write keeps. */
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

/** Every way to split an ordered list into contiguous writes. */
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

/** Balances stay within the capture and callbacks, unique by ID, sum to the booked totals. */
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

/** One reconcile: stale plan, list view, refund reads down or weaker, and the refunds named. */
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

/** Every four-step plan while a 3,000 refund opens and fails and a 9,000 refund books. */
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

/** Void deltas sum to the booked void total, and the last callback carries the final totals. */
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
	/** Callback types whose sums depend on what was seen in between. */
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
		name: "a sparse void quantified later under another ID",
		captures: [capture("cap", 10000)],
		facts: [reversal("payment"), reversal("reversal", 10000), reversal("payment")],
		expected: { voided: 10000, status: "voided", refundable: 0 },
	},
	{
		name: "a sparse void quantified below what it booked, beside a refund",
		captures: [capture("cap", 10000)],
		facts: [reversal("payment"), reversal("reversal", 6000), refund("a", "succeeded", 3000)],
		expected: { refunded: 3000, voided: 6000, status: "voided", refundable: 1000 },
	},
	{
		name: "a partial success completed by a later, fuller report",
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
		name: "a partial success whose rest a failure releases",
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
		name: "a merchant reference that stops being unique reserves the command again",
		captures: [capture("cap", 10000)],
		start: pendingClaim("ours", 3000),
		facts: [
			keyed("one", "succeeded", 3000, { reference: "ours" }),
			keyed("two", "failed", 0, { reference: "ours" }),
		],
		expected: { refunded: 3000, pendingRefund: 0, refundable: 4000 },
	},
	{
		// Both refunds book; the command is answered by its own keyed refund and its claim released.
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
		name: "a refund reported for two commands is booked once",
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
	// Refund b briefly shows pending beside a 9,000 success, more than was captured, then fails.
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
		// Judging the 2300 failure with only one of the claim and the success known freezes a dispute.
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
		expect([row.refundedAmountMinor, row.voidedAmountMinor, row.pendingRefundAmountMinor]).toEqual([
			1501, 8499, 0,
		]);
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
			// Before the second fact, the provisional match accounts for one of two exposures.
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
			// A complete read after an incomplete one confirms the discovery marker (no spending limit).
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

const PAYMENT = "pay_1";
const CAPTURE_KEY = `fake:captured:${PAYMENT}`;
const REFUND_IDS = ["r1", "r2"] as const;
const AMOUNTS = [50, 100, 125, 200, 250];

const freshRow = (captured: number) => write(fresh(), [capture(PAYMENT, captured)]);

function refundEntry(ledger: Ledger, id: string): RefundEntry | undefined {
	const entry = ledger.entries[`fake:refunded:${id}`];
	return entry?.kind === "refunded" ? entry : undefined;
}

function bookedCapture(ledger: Ledger): number {
	const entry = ledger.entries[CAPTURE_KEY];
	return entry?.kind === "captured" ? bookedCaptureMinor(entry) : 0;
}

type Step =
	/** `whole`: every read of the pass was complete. */
	| { kind: "read"; whole: boolean; ops: Map<string, PaymentMoneyOperation[]> }
	| { kind: "decide"; id: string; amount: number; generation?: string | undefined }
	| { kind: "lift"; ops: Map<string, PaymentMoneyOperation[]> }
	| { kind: "verify"; ops: Map<string, PaymentMoneyOperation[]> }
	| { kind: "conflict" }
	/** A pass whose order read and payment read both show the capture at `agreed`. */
	| { kind: "agree"; agreed: number }
	| { kind: "captureDecide"; amount: number; generation?: string | undefined };

function randomCopy(next: () => number, id: string): PaymentMoneyOperation | undefined {
	const roll = next();
	if (roll < 0.2) return undefined;
	const amountMinor = AMOUNTS[Math.floor(next() * AMOUNTS.length)] ?? 100;
	const state =
		roll < 0.45 ? "pending" : roll < 0.7 ? "succeeded" : roll < 0.9 ? "failed" : "unknown";
	return {
		kind: "refunded",
		id,
		currency: "SAR",
		amountMinor: state === "unknown" ? 0 : amountMinor,
		state,
		...(state === "pending" && next() < 0.35 ? { disputed: true } : {}),
	};
}

function snapshot(
	row: OrderRecord,
	copies: readonly PaymentMoneyOperation[],
	complete: boolean,
	next: () => number,
	captured = row.capturedAmountMinor,
): PaymentOrderState {
	const refunded = copies
		.filter((copy) => copy.state === "succeeded")
		.reduce((sum, copy) => sum + copy.amountMinor, 0);
	const disputed = copies.some((copy) => copy.disputed);
	const kind = next() < 0.5 ? ("limit" as const) : ("gap" as const);
	return {
		raw: {},
		providerOrderId: "payment",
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
		expect(floor, `${label}: floor of ${id}`).toBeGreaterThanOrEqual(seen.floors.get(id) ?? 0);
		expect(settled, `${label}: settled ${id}`).toBeGreaterThanOrEqual(seen.settled.get(id) ?? 0);
		expect(settled, `${label}: settled is the floor of ${id}`).toBe(floor);
		floorSum += floor;
		const reserved = reservedOf(entry);
		reservedSum += reserved;
		if (state?.disputed) {
			const decided = Math.max(floor, state.resolvedMinor ?? 0);
			expect(reserved, `${label}: reserved ${id}`).toBe(Math.max(0, view.requestedMinor - decided));
			expect(state.claimMinor, `${label}: stored claim ${id}`).toBeGreaterThanOrEqual(
				state.floorMinor,
			);
		}
		const decidedHere = step.kind === "decide" && step.id === id && applied;
		// While a dispute stands only the operator moves its floor; claim and reservation only grow.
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
		if (was?.disputed && !state?.disputed) {
			expect(decidedHere, `${label}: release of ${id} by ${step.kind}`).toBe(true);
			if (step.kind === "decide")
				expect(step.generation, `${label}: released generation ${id}`).toBe(was.generation);
		}
		if (!currentOmission(previous) && currentOmission(entry))
			expect(
				(step.kind === "read" && step.whole) || step.kind === "lift" || step.kind === "agree",
				`${label}: omission of ${id} by ${step.kind}`,
			).toBe(true);
		// Opposite finals of one amount freeze a refund that has no earlier decision or larger claim.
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
			expect(step.generation, `${label}: partial decision generation`).toBeUndefined();
			expect(reservedBefore, `${label}: partial decision on reserving refund`).toBeGreaterThan(0);
			expect(step.amount, `${label}: partial decision amount`).toBeGreaterThan(0);
			coverage.partialDecisions++;
		}
	}
	// Callback totals never decrease, except a capture correction the operator decided.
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
	// A disputed booking never rises; agreement at the proven amount or a decision clears it.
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
	const next = random(seed);
	const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
	let row = freshRow(next() < 0.5 ? 1000 : 600);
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
		const roll = next();
		let step: Step;
		let applied = false;
		const ledger = readLedger(row.appliedOperations);
		for (const id of REFUND_IDS) {
			const generation = refundEntry(ledger, id)?.money?.generation;
			if (generation) generations.push(generation);
		}
		try {
			if (roll < 0.4) {
				const complete = next() < 0.6;
				const copies = REFUND_IDS.flatMap((id) => {
					const copy = randomCopy(next, id);
					return copy ? [copy] : [];
				});
				const remote = snapshot(row, copies, complete, next);
				const detailOps = REFUND_IDS.flatMap((id) => {
					if (next() < 0.5) return [];
					const copy = randomCopy(next, id);
					if (!copy) return [];
					const { disputed: _flag, ...plain } = copy;
					return [plain];
				});
				// A refund read that failed keeps the pass from being complete as a whole.
				const unread = next() < 0.15;
				const whole = complete && !copies.some((copy) => copy.disputed) && !unread;
				step = { kind: "read", whole, ops: copiesById(copies, detailOps) };
				row = write(row, [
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
				const choice = next();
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
					currentOmission(entry) && next() < 0.6
						? (money?.floorMinor ?? 0)
						: pick([0, 50, 100, 125, 200, 250]);
				step = { kind: "decide", id, amount, generation };
				try {
					const result = decideRefund(
						ledger,
						provider,
						id,
						amount,
						{ actor: "model", generation },
						mint,
					);
					if (result.ledger) {
						applied = true;
						row = write({ ...row, appliedOperations: writeLedger(result.ledger) }, []);
					}
				} catch {
					// A refused decision changes nothing.
				}
			} else if (roll < 0.7) {
				const copies = REFUND_IDS.flatMap((id) => {
					const copy = randomCopy(next, id);
					return copy && !copy.disputed ? [copy] : [];
				});
				step = { kind: "lift", ops: copiesById(copies) };
				const block = ledger.discrepancy;
				if (block)
					row = write(
						row,
						snapshotFacts(row, snapshot(row, copies, true, next), {
							planned: readLedger(row.appliedOperations),
							complete: true,
						}),
						provider,
						{
							...options,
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
					const copy = randomCopy(next, id);
					return copy && !copy.disputed ? [copy] : [];
				});
				step = { kind: "verify", ops: copiesById(copies) };
				row = write(
					row,
					copies.map((copy) => operationFact(row, copy)),
				);
			} else if (roll < 0.86) {
				step = { kind: "conflict" };
				const booked = bookedCapture(ledger);
				// Sometimes the order booked more before the conflict was seen.
				const proven = next() < 0.3 ? Math.max(100, booked - 200) : booked;
				const claimed = Math.min(10000, booked + pick([400, 900]));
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
				row = write({ ...row, appliedOperations: writeLedger(ledger) }, [
					{ kind: "captured", id: PAYMENT, amountMinor: claimed, currency: "SAR" },
				]);
			} else if (roll < 0.94) {
				const disputed = ledger.discrepancy?.captures?.[PAYMENT];
				const agreed = disputed
					? next() < 0.6
						? disputed.provenMinor
						: disputed.claimedMinor
					: bookedCapture(ledger);
				step = { kind: "agree", agreed };
				const remote = {
					...snapshot(row, [], true, next, agreed),
					corroboratedCaptures: [PAYMENT],
				};
				const facts = snapshotFacts(row, remote, {
					planned: readLedger(row.appliedOperations),
					complete: true,
				});
				const block = ledger.discrepancy;
				let extra: Partial<ReduceOptions> = {};
				if (block) {
					// The verdict reconciliation would reach for this pass.
					const committed = cloneLedger(ledger);
					bookCapture(committed, CAPTURE_KEY, PAYMENT, agreed, {
						now: new Date(),
						mint: randomUUID,
					});
					const verdict = passVerdict(block, {
						details: new Map(),
						snapshot: remote,
						readsRefunds: true,
						captures: new Map([[PAYMENT, bookedCapture(committed)]]),
					});
					if (verdictCovers(verdict))
						extra = {
							clearsDiscrepancy: block.generation,
							coveredCaptures: new Set(
								Object.keys(block.captures ?? {}).filter(
									(id) => !(verdict.captures ?? []).includes(id),
								),
							),
						};
				}
				row = write(row, facts, provider, { ...options, ...extra });
			} else {
				const disputed = ledger.discrepancy?.captures?.[PAYMENT];
				const block = ledger.discrepancy;
				const current = block && disputed ? captureGeneration(block, disputed) : undefined;
				const generation = next() < 0.8 ? current : "stale-generation";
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
						provider,
						PAYMENT,
						amount,
						{ actor: "model", generation },
						mint,
					);
					if (result.ledger) {
						applied = true;
						row = write({ ...row, appliedOperations: writeLedger(result.ledger) }, []);
					}
				} catch {
					// A refused decision changes nothing.
				}
			}
		} catch (error) {
			// The reducer refuses refunds beyond the capture: the order stays as it was.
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
		// Refused reads are skipped, so slightly fewer steps run.
		expect(steps).toBeGreaterThan(SEQUENCES * STEPS * 0.5);
		for (const [path, count] of Object.entries(coverage))
			expect(count, `model coverage of ${path}`).toBeGreaterThan(20);
	}, 300_000);
});

const refundOp = (
	state: NonNullable<PaymentMoneyOperation["state"]>,
	amountMinor: number,
): PaymentMoneyOperation => ({ kind: "refunded", id: "r1", currency: "SAR", amountMinor, state });

/** The expected balances and callback deltas come from the generated inputs, not the ledger. */
function balances(row: OrderRecord, floor: number, reserved: number, seed: number) {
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
			const next = random(seed);
			const claim = 50 + Math.floor(next() * 100);
			const growth = claim + 1 + Math.floor(next() * 200);
			let row = freshRow(1000);
			const read = (ops: PaymentMoneyOperation[], plan = readLedger(row.appliedOperations)) =>
				snapshotFacts(row, snapshot(row, ops, true, next), {
					planned: plan,
					complete: !ops.some((o) => o.disputed),
				});
			const attached = (op: PaymentMoneyOperation) =>
				snapshotFacts(row, snapshot(row, [op], true, next));
			if (path === "verification with opposite attachment") {
				const success = refundOp("succeeded", claim);
				const failure = refundOp("failed", claim);
				const reverse = next() < 0.5;
				row = write(row, [
					...attached(reverse ? success : failure),
					operationFact(row, reverse ? failure : success),
				]);
				balances(row, 0, claim, seed);
			} else if (path === "stale capture plan") {
				const plan = readLedger(row.appliedOperations);
				const statement = snapshot(row, [], true, next);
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
				row = write({ ...row, appliedOperations: writeLedger(blocked) }, facts);
				expect(row.capturedAmountMinor, `seed ${seed}`).toBe(1000);
			} else {
				const contested = { ...refundOp("pending", claim), disputed: true as const };
				row = write(row, [...read([contested]), operationFact(row, refundOp("failed", growth))]);
				balances(row, 0, claim, seed);
				const plan = readLedger(row.appliedOperations);
				if (path === "stale refund plan") {
					const stale = read([refundOp("failed", claim)], plan);
					row = write(row, [
						...attached(refundOp("pending", growth)),
						operationFact(row, refundOp("succeeded", growth)),
					]);
					row = write(row, stale);
					balances(row, 0, growth, seed);
				} else {
					const entry = plan.entries["fake:refunded:r1"];
					if (entry?.kind !== "refunded" || !entry.money?.disputed)
						throw new Error("missing generated dispute");
					const floor = Math.floor(next() * claim);
					const result = decideRefund(plan, provider, "r1", floor, {
						actor: "review",
						disputeGeneration: entry.money.generation,
					});
					if (!result.ledger) throw new Error("expected decision to commit");
					row = write({ ...row, appliedOperations: writeLedger(result.ledger) }, []);
					balances(row, floor, 0, seed);
					row = write(row, read([refundOp("pending", growth)]));
					balances(row, floor, growth - claim, seed);
				}
			}
		}
	});
}
