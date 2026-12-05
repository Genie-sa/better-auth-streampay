/**
 * Review round 13 (engine). The reviewer's 21 tests, ported, plus the engine side of the round's
 * design changes: lookups carry the order they read (A), the block's write records an incomplete
 * observation (B), unexplained money is held by a discrepancy block instead of a spending bound (C),
 * and the operator exit's evidence, capacity, precedence, generation and audit rules (D).
 *
 * Changed from the reviewer's file: "a covering lift preserves attainable thresholds" asserted the
 * removed spending bound; it now asserts the block's unexplained-money hold with the same money
 * intent (the 2,000 stays held until a read lists it or the operator lifts it). Tests that pass on the
 * reviewer's file are kept verbatim; several gained stronger assertions after the reviewer's own.
 */
import { getMigrations } from "better-auth/db/migration";
import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { gccPayments } from "../../src/payments/plugin";
import { admin } from "../../src/payments/plugins/admin";
import {
	countedMoney,
	joinEvidence,
	observationEvidence,
	passVerdict,
	refundCapacity,
	retainedRequestFacts,
} from "../../src/payments/plugins/discrepancy";
import { readCallbacks } from "../../src/payments/plugins/journals";
import { type Discrepancy, readLedger } from "../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../src/payments/plugins/order";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import {
	deferred,
	FakeGateway,
	fakeProvider,
	type Instance,
	makeInstance,
	settledCheckout,
} from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { hasNodeSqlite } from "./_node-sqlite";
import { tapApi } from "./_tap-api";
import {
	chargeFixture,
	fakeFetch,
	logs,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	withOwnKey,
} from "./providers/tap/helpers";

/** The audit fields these tests read from a `resolve-discrepancy` answer. */
type Audit = { unexplained: unknown; refunds: Array<{ refundId: string }>; covered?: boolean };

const sar = (amount: string) => ({ amount, currency: "SAR" as const });
const rowOf = (t: Instance) => t.orderRow() as unknown as OrderRecord;
const refund = (
	id: string,
	amountMinor: number,
	state: PaymentMoneyOperation["state"] = "succeeded",
): PaymentMoneyOperation => ({ kind: "refunded", currency: "SAR", id, amountMinor, state });
const postTo =
	(t: Instance, id: string) =>
	(route: string, body = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${route}`, { body, headers: t.adminHeaders });
const blockOf = (t: Instance) => readLedger(rowOf(t).appliedOperations).discrepancy;
const baseBlock = { reason: "test", generation: "one", observedAt: new Date(0).toISOString() };

it("accounts for both refunds when Tap finds the lost response by key", async () => {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: sar("10.50"),
				description: "Order",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "tap-r13" })).status).toBe(
		200,
	);
	const post = postTo(t, api.lastId());
	api.show("charge-captured-sar");
	expect((await post("reconcile")).status).toBe(200);
	const request = { totalAmount: sar("2.00"), merchantRefundId: "r13" };
	let reference: Record<string, unknown> = {};
	api.onRefund = (body) => {
		reference = body.reference as Record<string, unknown>;
		throw new TypeError("lost response");
	};
	expect((await post("refund", request)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	api.onRefund = null;
	api.refundOnProvider(2, reference);
	api.refundOnProvider(3, { merchant: "dashboard" });
	expect((await post("refund", request)).status).toBe(200);
	expect(api.requests.filter((r) => r.path === "/v2/refunds")).toHaveLength(1);
	const row = rowOf(t);
	expect({ booked: row.refundedAmountMinor, scheduled: !!row.nextReconcileAt }).toSatisfy(
		(r: { booked: number; scheduled: boolean }) => r.booked === 500 || r.scheduled,
	);
});

// Rewritten in round 15 (engine finding 8): listed pending rows are no longer read on their own, so
// the asynchronous detail reads this test staged never happen. The list's pending copies stand (their
// money stays reserved) and the snapshot is complete: states may lag toward pending, never the
// reverse. A read that contradicts a copy is still a gap (adapters-r13, "a second copy with another
// amount").
// Changed in round 19 (adapter important 3): a new list-only pending row is booked only from its own
// identity-checked read, so each row is read once; the detail may run ahead of the list (B settled),
// and the pass stays complete.
it("books new listed pending rows from their own reads, complete", async () => {
	const charge = chargeFixture("charge-captured-sar");
	charge.refunds = { refund: [] };
	const a = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		id: "re_A",
		amount: 2,
		status: "PENDING",
	};
	// Its own request key (round 24, adapter blocker 1: `withOwnKey`): two refunds whose copies state
	// one key contest it, and the read is a gap.
	const b = withOwnKey({ ...a, id: "re_B" });
	// Both pending at list and first detail. Then A settles, then B settles.
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [a, b], has_more: false } },
		{ method: "GET", path: "/v2/refunds/re_A", body: a },
		{ method: "GET", path: "/v2/refunds/re_B", body: { ...b, status: "REFUNDED" } },
	]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: network.fetch,
	});
	const state = await provider.fetchOrder(charge.id, logs().ctx);
	expect(
		state.operations?.filter((o) => o.kind === "refunded").map((o) => [o.id, o.state]),
	).toEqual([
		["re_A", "pending"],
		["re_B", "succeeded"],
	]);
	expect(network.calls.filter((call) => call.path.startsWith("/v2/refunds/re_"))).toHaveLength(2);
	expect(state.incomplete).toBeUndefined();
});

it("keeps a newer unlisted amount when a complete older prefix arrives", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	t.gateway.order(id).operations.push(refund("older", 3000));
	expect((await post("reconcile")).status).toBe(200);
	t.gateway.order(id).operations.push(refund("newer", 3000));
	// A partial projection only sees the newer money as an unattributed subtotal.
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((o) => o.kind !== "refunded") ?? [],
		refundedAmountMinor: 3000,
		incomplete: "partial projection",
	}));
	expect((await post("reconcile")).status).toBe(200);
	expect(refundableMinor(rowOf(t))).toBe(4000);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((o) => o.id !== "newer") ?? [],
		refundedAmountMinor: 3000,
	}));
	expect((await post("reconcile")).status).toBe(200);
	expect(refundableMinor(rowOf(t))).toBeLessThanOrEqual(4000);
});

function* orderings<T>(facts: T[]): Generator<T[]> {
	if (!facts.length) {
		yield [];
		return;
	}
	for (const [index, fact] of facts.entries())
		for (const rest of orderings(facts.filter((_, i) => i !== index))) yield [fact, ...rest];
}

function* writeBatches<T>(facts: T[]): Generator<T[][]> {
	for (let mask = 0; mask < 2 ** (facts.length - 1); mask++) {
		let batch: T[] = [];
		const batches: T[][] = [];
		for (const [i, fact] of facts.entries()) {
			batch.push(fact);
			if (mask & (1 << i) || i === facts.length - 1) {
				batches.push(batch);
				batch = [];
			}
		}
		yield batches;
	}
}

it("keeps an open request when a larger rejected success from the same source is waived", () => {
	const observations = [
		refund("x", 3000, "pending"),
		refund("x", 9000),
		refund("x", 1500, "unknown"),
	];
	let lost = 0,
		runs = 0;
	for (const facts of orderings(observations))
		for (const batches of writeBatches(facts)) {
			let evidence = joinEvidence();
			for (const operations of batches)
				evidence = joinEvidence(evidence, observationEvidence({ operations }));
			const block: Discrepancy = {
				...baseBlock,
				refundIds: ["x"],
				refundEvidence: { ...evidence.refundEvidence },
			};
			const pass = {
				capturedMinor: 10000,
				readsRefunds: true,
				details: new Map([["x", refund("x", 500)]]),
			};
			expect(passVerdict(block, pass).refunds).toHaveLength(1);
			const retained = retainedRequestFacts(block, pass);
			if (retained.operations[0]?.amountMinor !== 3000) lost++;
			runs++;
		}
	expect({ runs, lost }).toEqual({ runs: 24, lost: 0 });
});

it("does not use a gross void to prove the net amount of a refund", () => {
	const block: Discrepancy = {
		...baseBlock,
		refundIds: ["x"],
		refundEvidence: { x: { detail: { state: "succeeded", amountMinor: 7000 } } },
	};
	const reversal: PaymentMoneyOperation = {
		kind: "voided",
		id: "void",
		currency: "SAR",
		amountMinor: 10000,
	};
	const pass = {
		capturedMinor: 10000,
		readsRefunds: true,
		details: new Map([["x", refund("x", 100)]]),
		snapshot: { operations: [reversal] },
	};
	expect(passVerdict(block, pass).refunds).toHaveLength(1);
});

it("conserves signed callbacks and replay identity for each committed partition", async () => {
	const t = await makeInstance();
	await settledCheckout(t);
	const initial = rowOf(t);
	const facts: OrderFact[] = [
		{ kind: "refund", id: "partial", state: "pending", currency: "SAR", amountMinor: 3200 },
		{ kind: "refund", id: "partial", state: "succeeded", currency: "SAR", amountMinor: 900 },
		{ kind: "refund", id: "partial", state: "failed", currency: "SAR", amountMinor: 2300 },
		{ kind: "voided", id: "v", amountMinor: 9800 },
	];
	let runs = 0,
		consistent = 0,
		frozen = 0;
	for (const order of orderings(facts))
		for (const batches of writeBatches(order)) {
			let row = { ...initial };
			for (const batch of batches) {
				const apply = (row: OrderRecord) =>
					reduceFacts(row, { id: "fake" }, batch, {
						owes: () => true,
						logger: { warn() {} },
						now: new Date(0),
					});
				const previousCount = readCallbacks(row.callbacks).owed.length;
				row = { ...row, ...apply(row).patch };
				expect(apply(row).patch).toBeNull();
				const callbacks = readCallbacks(row.callbacks).owed;
				expect(new Set(callbacks.map((c) => c.id)).size).toBe(callbacks.length);
				for (const [type, amount] of [
					["refunded", row.refundedAmountMinor],
					["voided", row.voidedAmountMinor ?? 0],
				] as const)
					expect(
						callbacks.reduce((sum, c) => sum + (c.type === type ? (c.amountMinor ?? 0) : 0), 0),
					).toBe(amount);
				for (const c of callbacks.slice(previousCount))
					expect(c.totals).toEqual({
						capturedAmountMinor: 10000,
						refundedAmountMinor: row.refundedAmountMinor,
						voidedAmountMinor: row.voidedAmountMinor ?? 0,
					});
				const parts = [
					row.refundedAmountMinor,
					row.pendingRefundAmountMinor ?? 0,
					row.voidedAmountMinor ?? 0,
					refundableMinor(row),
				];
				expect(Math.min(...parts)).toBeGreaterThanOrEqual(0);
				expect(parts.reduce((a, b) => a + b, 0)).toBe(10000);
			}
			// Round 21 (freeze and decide): the failure of 2300 accounts for the claim only beside the
			// 900 success and the 3200 claim. A write that judges it while only one of them is known (the
			// write brings the failure, the success or the claim) sees a failure that does not account
			// for the claim, which freezes the refund as a dispute (the operator decides it): the floor
			// stays what was settled before that write, the claim (3200) stays reserved, and the void
			// books only what is left. Every partition still conserves callbacks and totals (checked
			// above); the consistent ones reach the provider's money exactly.
			const batchOf = (fact: OrderFact | undefined) =>
				batches.findIndex((batch) => fact !== undefined && batch.includes(fact));
			const [pending, success, failure] = [facts[0], facts[1], facts[2]].map(batchOf) as [
				number,
				number,
				number,
			];
			const judgedWhole = ![pending, success, failure].some((write) => {
				const known = (at: number) => at <= write;
				return known(failure) && known(pending) !== known(success);
			});
			const balances = [
				row.refundedAmountMinor,
				row.pendingRefundAmountMinor,
				row.voidedAmountMinor,
			];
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

it("has an operator path when a rejected success exceeds a confirmed final settlement", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	const ops = t.gateway.order(id).operations;
	ops.push(refund("x", 8000, "pending"), refund("other", 6000));
	expect((await post("reconcile")).status).toBe(409);
	ops.splice(-2, 1, refund("x", 7000));
	expect((await post("reconcile")).status).toBe(409);
	ops.splice(-2, 1, refund("x", 4000));
	const lift = () =>
		post("resolve-discrepancy", {
			generation: blockOf(t)?.generation,
			reason: "Provider confirmed 40.00 final",
		});
	const first = await lift();
	const decide = await post("resolve-refund", { refundId: "x", settledAmount: sar("40.00") });
	const second = await lift();
	expect(!blockOf(t), JSON.stringify([first.body.code, decide.body.code, second.body.code])).toBe(
		true,
	);
	// Round 13 B6: the decision is held on the block although a rejected read claimed 7,000, and the
	// clearing write applies it: X final at 4,000, its remaining 4,000 released by that decision.
	expect(decide.status).toBe(200);
	const row = rowOf(t);
	const x = Object.values(readLedger(row.appliedOperations).entries).find((e) => e.id === "x");
	// Round 20: operator decisions live on the refund's one money state (`money.decision`).
	expect(x).toMatchObject({ money: { decision: { settledMinor: 4000 } } });
	expect([row.refundedAmountMinor, row.pendingRefundAmountMinor, refundableMinor(row)]).toEqual([
		10000, 0, 0,
	]);
});

it("requires a readable invoice before an unnamed Moyasar block clears", async () => {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: { resolveCheckout: () => ({ totalAmount: sar("10.00"), description: "Order" }) },
	});
	expect((await t.startCheckout({ provider: "moyasar", orderReferenceId: "unnamed" })).status).toBe(
		200,
	);
	const post = postTo(t, api.lastId());
	api.show("invoice-paid");
	api.patch((invoice) => {
		for (const p of invoice.payments as Array<Record<string, unknown>>) p.id = "unreadable";
	});
	expect((await post("reconcile")).status).toBe(409);
	expect(blockOf(t)).toBeDefined();
	expect(blockOf(t)?.refundIds ?? []).toEqual([]);
	expect(
		(await post("resolve-discrepancy", { generation: blockOf(t)?.generation, reason: "review" }))
			.body.code,
	).toBe("DISCREPANCY_UNRESOLVED");
	api.show("invoice-paid");
	expect((await post("reconcile")).status).toBe(200);
	expect(blockOf(t)).toBeUndefined();
	expect(rowOf(t).capturedAmountMinor).toBe(1000);
});

it.skipIf(!hasNodeSqlite)(
	"records one SQLite audit when two operators lift the same generation",
	async () => {
		const { DatabaseSync } = await import("node:sqlite");
		const database = new DatabaseSync(":memory:");
		const gateway = new FakeGateway();
		const provider = fakeProvider("fake", gateway);
		const providers = { fake: provider };
		try {
			await (
				await getMigrations({
					database,
					plugins: [gccPayments({ providers, use: [admin({ isAuthorized: () => true })] })],
				})
			).runMigrations();
			const t = await makeInstance({ auth: { database }, providers, gateway });
			const { providerOrderId: id } = await settledCheckout(t);
			const post = postTo(t, id);
			const ops = gateway.order(id).operations;
			ops.push(refund("x", 11000));
			expect((await post("reconcile")).status).toBe(409);
			const read = async () => {
				const row = await (await t.context()).context.adapter.findOne<OrderRecord>({
					model: "gccPaymentOrder",
					where: [{ field: "providerOrderId", value: id }],
				});
				if (!row) throw new Error("order missing");
				return readLedger(row.appliedOperations);
			};
			const generation = (await read()).discrepancy?.generation;
			ops.splice(-1, 1, refund("x", 2000));
			const started = deferred(),
				resume = deferred();
			const original = provider.fetchOrder.bind(provider);
			vi.spyOn(provider, "fetchOrder").mockImplementationOnce(async (...args) => {
				const snap = await original(...args);
				started.resolve();
				await resume.promise;
				return snap;
			});
			const slow = post("resolve-discrepancy", { generation, reason: "first caller" });
			await started.promise;
			try {
				expect(
					(await post("resolve-discrepancy", { generation, reason: "second caller" })).status,
				).toBe(200);
			} finally {
				resume.resolve();
			}
			const late = await slow;
			const ledger = await read();
			expect(ledger.discrepancyResolutions?.map((a) => a.reason)).toEqual(["second caller"]);
			expect(
				late.body.resolved !== true ||
					(late.body.resolution as { reason: string }).reason === "first caller",
			).toBe(true);
			// Round 13 I6: the slower caller finds another caller's resolution and is told so; the audit
			// names the admin whose write landed.
			expect([late.status, late.body.code]).toEqual([409, "DISCREPANCY_CHANGED"]);
			expect(ledger.discrepancyResolutions?.[0]?.actor).toEqual(expect.any(String));
			expect(ledger.discrepancyResolutions?.[0]?.actor.length).toBeGreaterThan(0);
		} finally {
			database.close();
		}
	},
);

it("a list-only unreadable Tap success contributes to the reported spending floor", async () => {
	const charge = chargeFixture("charge-captured-sar");
	delete charge.refunds;
	const row = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		id: "re_opaque.invalid",
		amount: 3,
		status: "REFUNDED",
		live_mode: false,
	};
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [row], has_more: false } },
	]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: network.fetch,
	});
	const state = await provider.fetchOrder(charge.id, logs().ctx);
	expect(state.incomplete).toBeDefined();
	expect(state.refundedAmountMinor).toBe(300);
});

it("an unnamed malformed Moyasar refund cannot be disproved by a coherent earlier paid invoice", async () => {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: { resolveCheckout: () => ({ totalAmount: sar("10.00"), description: "Order" }) },
	});
	expect(
		(await t.startCheckout({ provider: "moyasar", orderReferenceId: "unnamed-refund" })).status,
	).toBe(200);
	const post = postTo(t, api.lastId());
	api.show("invoice-paid");
	expect((await post("reconcile")).status).toBe(200);
	api.show("invoice-refunded-partial");
	api.patch((invoice) => {
		for (const p of invoice.payments as Array<Record<string, unknown>>) p.id = "unreadable";
	});
	expect((await post("reconcile")).status).toBe(409);
	expect(blockOf(t)).toBeDefined();
	api.show("invoice-paid");
	expect((await post("reconcile")).status).toBe(200);
	expect(!!blockOf(t) || refundableMinor(rowOf(t)) <= 700).toBe(true);
});

it.each([
	true,
	false,
])("a covering lift preserves attainable holds (rejected total matches its rows: %s)", async (matching) => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 2000,
		incomplete: "missing page",
	}));
	expect((await post("reconcile")).status).toBe(200);
	const ops = t.gateway.order(id).operations;
	ops.push(refund("x", 11000));
	if (!matching) t.gateway.snapshotOverrides.push((s) => ({ ...s, refundedAmountMinor: 0 }));
	expect((await post("reconcile")).status).toBe(409);
	// Round 13: the 2,000 is held by the block; the impossible rejected total adds nothing to it (it
	// lists what it totals, or contradicts itself), so the requirement stays attainable.
	expect(blockOf(t)?.unexplained?.refunds?.requiredMinor).toBe(2000);
	ops.splice(-1, 1, refund("x", 2000));
	const lifted = await post("resolve-discrepancy", {
		generation: blockOf(t)?.generation,
		reason: "support confirmed x",
	});
	expect(lifted.status).toBe(200);
	expect(rowOf(t).refundedAmountMinor).toBe(2000);
	// The read lists 2,000. Round 14 (decision 2): every unexplained hold the operator lifts is in the
	// audit with what the read counted, reached or not; x's retained success was waived.
	expect((lifted.body.resolution as Audit).unexplained).toEqual({
		refunds: { requiredMinor: 2000, countedMinor: 2000 },
	});
	expect(
		(lifted.body.resolution as Audit).refunds.map((r: { refundId: string }) => r.refundId),
	).toEqual(["x"]);
	expect(blockOf(t)).toBeUndefined();
});

it("an operator call for an obsolete generation leaves the replacement to its own pass", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	const ops = t.gateway.order(id).operations;
	const provider = t.providers.fake;
	if (!provider) throw new Error("expected the fake provider");
	ops.push(refund("x", 11000));
	expect((await post("reconcile")).status).toBe(409);
	const generation = blockOf(t)?.generation;
	const started = deferred(),
		resume = deferred();
	const original = provider.fetchOrder.bind(provider);
	ops.splice(-1, 1, refund("x", 10000));
	vi.spyOn(provider, "fetchOrder").mockImplementationOnce(async (...args) => {
		const snapshot = await original(...args);
		started.resolve();
		await resume.promise;
		return snapshot;
	});
	const lift = post("resolve-discrepancy", { generation, reason: "checked first generation" });
	await started.promise;
	let replacement: string | undefined;
	try {
		ops.splice(-1, 1, refund("x", 12000));
		expect((await post("reconcile")).status).toBe(409);
		replacement = blockOf(t)?.generation;
		expect(replacement).not.toBe(generation);
		ops.splice(-1, 1, refund("x", 10000));
	} finally {
		resume.resolve();
	}
	const result = await lift;
	expect({ code: result.body.code, standing: blockOf(t)?.generation }).toEqual({
		code: "DISCREPANCY_CHANGED",
		standing: replacement,
	});
});

it("a verified sibling failure cannot lower the capacity as an open request", async () => {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, { without: ["fetchRefund"] });
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	const ops = gateway.order(id).operations;
	ops.push(refund("y", 9000, "failed"));
	expect((await post("reconcile")).status).toBe(200);
	// A rejected observation preserved x's larger success. It did not book it.
	ops.push(refund("x", 7000));
	gateway.snapshotOverrides.push((s) => ({ ...s, capturedAmountMinor: 10001 }));
	expect((await post("reconcile")).status).toBe(409);
	expect(blockOf(t)?.refundEvidence?.x?.list?.amountMinor).toBe(7000);
	// One coherent earlier snapshot, before y failed and before x finished settling.
	ops.splice(-2, 2, refund("y", 9000, "pending"), refund("x", 1000));
	expect((await post("reconcile")).status).toBe(200);
	const row = rowOf(t);
	expect({ blocked: !!blockOf(t), available: refundableMinor(row) }).toSatisfy(
		(s: { blocked: boolean; available: number }) => s.blocked || s.available <= 3000,
	);
});

it("a rejected success waived on an order cannot erase its previous open request", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	const ops = t.gateway.order(id).operations;
	ops.push(refund("x", 3000, "pending"), refund("y", 9000, "pending"));
	expect((await post("reconcile")).status).toBe(409);
	ops.splice(-2, 1, refund("x", 9000));
	expect((await post("reconcile")).status).toBe(409);
	ops.splice(-2, 2, refund("x", 500), refund("y", 9000, "failed"));
	const res = await post("resolve-discrepancy", {
		generation: blockOf(t)?.generation,
		reason: "Support confirms 5.00 settled so far",
	});
	expect(res.status).toBe(200);
	const row = rowOf(t);
	expect([row.refundedAmountMinor, row.pendingRefundAmountMinor, refundableMinor(row)]).toEqual([
		500, 2500, 7000,
	]);
});

it("verifying a Tap retry with an older complete snapshot cannot erase a sibling the lookup saw", async () => {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: sar("10.50"),
				description: "Order",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "r13-older" })).status).toBe(
		200,
	);
	const post = postTo(t, api.lastId());
	api.show("charge-captured-sar");
	expect((await post("reconcile")).status).toBe(200);
	const req = { merchantRefundId: "r13", totalAmount: sar("2.00") };
	api.onRefund = () => {
		throw new TypeError("dropped");
	};
	expect((await post("refund", req)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.ageCommands();
	api.refundOnProvider(3, { merchant: "dashboard" });
	// Both projections see the dashboard refund during lookup. The next pair of reads
	// returns an internally coherent prefix from before that refund.
	let chargeReads = 0,
		listReads = 0;
	api.patch((c) => {
		if (++chargeReads === 2) delete c.refunds;
	});
	const original = api.provider.client.listRefunds.bind(api.provider.client);
	vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (...args) =>
		++listReads === 2 ? { refunds: [], has_more: false } : original(...args),
	);
	api.onRefund = null;
	expect((await post("refund", req)).status).toBe(200);
	// Round 14 (decision 1): the lookup's order is applied first, but a Tap search never proves the
	// order complete, so the balance check before the re-send reads the order again: that is the older
	// pair, on the refund path. It cannot erase the sibling the lookup booked.
	expect(listReads).toBe(2);
	expect((await post("reconcile")).status).toBe(200);
	expect(listReads).toBeGreaterThanOrEqual(3);
	const row = rowOf(t);
	expect({ booked: row.refundedAmountMinor, scheduled: !!row.nextReconcileAt }).toSatisfy(
		(s: { booked: number; scheduled: boolean }) => s.booked === 500 || s.scheduled,
	);
});

it("lifting a discrepancy preserves an unrelated command until its operator resolves it", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	t.gateway.refundMode = "dropped";
	const lost = await post("refund", { merchantRefundId: "ours", totalAmount: sar("20.00") });
	expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	const ops = t.gateway.order(id).operations;
	ops.push(refund("external", 11000));
	expect((await post("reconcile")).status).toBe(409);
	ops.splice(-1, 1, refund("external", 1000));
	expect(
		(
			await post("resolve-discrepancy", {
				generation: blockOf(t)?.generation,
				reason: "support confirmed external refund",
			})
		).status,
	).toBe(200);
	expect(refundableMinor(rowOf(t))).toBe(7000);
	t.ageCommands();
	expect(
		(await post("resolve-command", { commandId: lost.body.commandId, outcome: "not_applied" }))
			.status,
	).toBe(200);
	expect(refundableMinor(rowOf(t))).toBe(9000);
	expect(t.gateway.callsOf("refund")).toHaveLength(1);
});

it("preserves a new unlisted Tap refund when a complete old charge returns", async () => {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: sar("10.50"),
				description: "Order",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "r13-partial" })).status).toBe(
		200,
	);
	const post = postTo(t, api.lastId());
	api.show("charge-captured-sar");
	const old = api.refundOnProvider(3);
	expect((await post("reconcile")).status).toBe(200);
	const newer = api.refundOnProvider(3);
	let partial = true;
	api.patch((c) => {
		const refunds = c.refunds as { refund: Array<Record<string, unknown>> };
		refunds.refund = partial
			? refunds.refund
					.filter((r) => r.id === newer.id)
					.map((r) => ({ ...r, id: "re_unreadable.id" }))
			: refunds.refund.filter((r) => r.id === old.id);
	});
	const list = vi.spyOn(api.provider.client, "listRefunds");
	list
		.mockRejectedValueOnce(new TypeError("partial index"))
		.mockResolvedValue({ refunds: [], has_more: false });
	expect((await post("reconcile")).status).toBe(200);
	expect(refundableMinor(rowOf(t))).toBe(450);
	partial = false;
	expect((await post("reconcile")).status).toBe(200);
	expect(refundableMinor(rowOf(t))).toBeLessThanOrEqual(450);
});

it("a rejected partial read still starts discovery for operations that never had an ID on the page", async () => {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, { without: ["fetchRefund"] });
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	const ops = gateway.order(id).operations;
	ops.push(refund("prior", 8000, "pending"));
	expect((await post("reconcile")).status).toBe(200);
	ops.splice(
		-1,
		1,
		refund("prior", 8000, "failed"),
		refund("visible", 3000),
		refund("unseen", 1000),
	);
	gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 3000,
		operations: s.operations?.filter((o) => o.id !== "prior" && o.id !== "unseen") ?? [],
		incomplete: "page unavailable",
	}));
	expect((await post("reconcile")).status).toBe(409);
	gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 3000,
		operations: s.operations?.filter((o) => o.id !== "unseen") ?? [],
	}));
	expect((await post("reconcile")).status).toBe(200);
	const row = rowOf(t);
	expect({
		blocked: !!blockOf(t),
		booked: row.refundedAmountMinor,
		due: !!row.nextReconcileAt,
	}).toSatisfy(
		(s: { blocked: boolean; booked: number; due: boolean }) =>
			s.blocked || s.booked === 4000 || s.due,
	);
});

it("Tap keeps refund discovery scheduled after a partial page conflicts with an older reservation", async () => {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: sar("10.50"),
				description: "Order",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	expect(
		(await t.startCheckout({ provider: "tap", orderReferenceId: "r13-rejected-gap" })).status,
	).toBe(200);
	const post = postTo(t, api.lastId());
	api.show("charge-captured-sar");
	const prior = api.refundOnProvider(8);
	prior.status = "PENDING";
	expect((await post("reconcile")).status).toBe(200);
	expect(rowOf(t).pendingRefundAmountMinor).toBe(800);
	prior.status = "FAILED";
	const visible = api.refundOnProvider(3);
	const hidden = api.refundOnProvider(1);
	let partial = true;
	api.patch((c) => {
		const refunds = c.refunds as { refund: Array<Record<string, unknown>> };
		refunds.refund = refunds.refund.filter((r) =>
			partial ? r.id === visible.id : r.id !== hidden.id,
		);
	});
	const original = api.provider.client.listRefunds.bind(api.provider.client);
	vi.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new Error("index offline"))
		.mockImplementation(async (...args) => {
			const page = await original(...args);
			return { ...page, refunds: page.refunds.filter((r) => r.id !== hidden.id) };
		});
	vi.spyOn(api.provider.client, "retrieveRefund").mockRejectedValueOnce(
		new Error("detail offline"),
	);
	expect((await post("reconcile")).status).toBe(409);
	partial = false;
	expect((await post("reconcile")).status).toBe(200);
	const row = rowOf(t);
	expect({ booked: row.refundedAmountMinor, due: !!row.nextReconcileAt }).toSatisfy(
		(s: { booked: number; due: boolean }) => s.booked === 400 || s.due,
	);
});

// ---------------------------------------------------------------------------------------------
// Round 13 engine design: A (lookup observations), B (completeness in the block's write), C
// (unexplained money), D (operator exit).

it("A: a found lookup that returns the order it read books the sibling in the recovery write", async () => {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		capabilities: { replayableRefundWindowMs: 24 * 60 * 60_000 },
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	gateway.refundMode = "lost";
	expect(
		(await post("refund", { merchantRefundId: "ours", totalAmount: sar("20.00") })).body.code,
	).toBe("REFUND_OUTCOME_UNKNOWN");
	gateway.refundMode = "succeeded";
	gateway.order(id).operations.push(refund("dashboard", 3000));
	const find = provider.findRefund?.bind(provider);
	if (!find) throw new Error("expected findRefund");
	vi.spyOn(provider, "findRefund").mockImplementation(async (orderId, request, ctx) => ({
		...(await find(orderId, request, ctx)),
		order: gateway.snapshot(orderId),
	}));
	// Every later order read lags behind the lookup: only the lookup saw the sibling.
	vi.spyOn(provider, "fetchOrder").mockImplementation(async (orderId) => ({
		...gateway.snapshot(orderId),
		operations: gateway.snapshot(orderId).operations?.filter((o) => o.id !== "dashboard") ?? [],
		refundedAmountMinor: 2000,
	}));
	expect(
		(await post("refund", { merchantRefundId: "ours", totalAmount: sar("20.00") })).status,
	).toBe(200);
	const row = rowOf(t);
	expect(row.refundedAmountMinor).toBe(5000);
	// A complete observation needs no follow-up for discovery.
	expect(readLedger(row.appliedOperations).incompleteRead).toBeUndefined();
});

it("A: a found lookup without the order keeps discovery due after the recovery", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	t.gateway.refundMode = "lost";
	await post("refund", { merchantRefundId: "ours", totalAmount: sar("20.00") });
	t.gateway.refundMode = "succeeded";
	expect(
		(await post("refund", { merchantRefundId: "ours", totalAmount: sar("20.00") })).status,
	).toBe(200);
	const row = rowOf(t);
	expect(row.refundedAmountMinor).toBe(2000);
	expect(readLedger(row.appliedOperations).incompleteRead).toBeDefined();
	expect(row.nextReconcileAt).toBeTruthy();
});

it("B: the block's write records an incomplete observation and withdraws a confirmation", async () => {
	const gateway = new FakeGateway();
	const t = await makeInstance({
		gateway,
		providers: { fake: fakeProvider("fake", gateway, { without: ["fetchRefund"] }) },
	});
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	const ledger = () => readLedger(rowOf(t).appliedOperations);
	gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "page unavailable" }));
	expect((await post("reconcile")).status).toBe(200);
	expect((await post("reconcile")).status).toBe(200);
	const confirmed = ledger().incompleteRead;
	expect(confirmed?.confirmedAt).toBeDefined();
	gateway.order(id).operations.push(refund("excess", 11000));
	gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "page unavailable" }));
	expect((await post("reconcile")).status).toBe(409);
	expect(ledger().discrepancy).toBeDefined();
	expect(ledger().incompleteRead?.confirmedAt).toBeUndefined();
	expect(ledger().incompleteRead?.generation).not.toBe(confirmed?.generation);
});

it("C: a typed error's unexplained money is held until the operator lifts it", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	const provider = t.providers.fake;
	if (!provider) throw new Error("expected the fake provider");
	const error = new PaymentProviderError("fake", "a settled payment with an unreadable ID", {
		unexplained: { refundMinor: 300, voidMinor: 0 },
	});
	expect([error.discrepancy, error.unexplained]).toEqual([true, { refundMinor: 300 }]);
	const spy = vi.spyOn(provider, "fetchOrder").mockRejectedValueOnce(error);
	expect((await post("reconcile")).status).toBe(409);
	expect(blockOf(t)?.unexplained?.refunds).toMatchObject({
		requiredMinor: 300,
		unexplainedMinor: 300,
	});
	// A coherent read from before the refund cannot disprove it.
	expect((await post("reconcile")).status).toBe(200);
	expect(blockOf(t)).toBeDefined();
	expect(refundableMinor(rowOf(t))).toBe(9700);
	// The corrected read lists the refund. Round 14 (decision 2): it books the refund but does not lift
	// the hold on its own; the operator does, after checking the provider.
	t.gateway.order(id).operations.push(refund("readable", 300));
	expect((await post("reconcile")).status).toBe(200);
	expect(blockOf(t)?.unexplained?.refunds?.requiredMinor).toBe(300);
	const lifted = await post("resolve-discrepancy", {
		generation: blockOf(t)?.generation,
		reason: "the readable refund is the unnamed 300",
	});
	expect(lifted.status).toBe(200);
	expect(blockOf(t)).toBeUndefined();
	expect(refundableMinor(rowOf(t))).toBe(9700);
	spy.mockRestore();
});

// Round 14 (decision 2): creation times and command reservations no longer decide what counts, since
// no count clears a hold; the operator's audit lists every settled refund once at its largest amount.
it("C: the operator's count lists every settled refund once, whatever its creation time", () => {
	const before = { ...refund("before", 300), createdAt: "2026-12-03T09:59:59.000Z" };
	const after = { ...refund("after", 300), createdAt: "2026-12-03T10:00:01.000Z" };
	const unreadable = { ...refund("unreadable", 300), createdAt: "yesterday" };
	const timeless = refund("timeless", 300);
	const repeated = refund("timeless", 200);
	expect(countedMoney([before, after, unreadable, timeless, repeated], "refunds")).toBe(1200);
	expect(countedMoney([{ ...refund("keyed", 300), requestKey: "k" }], "refunds")).toBe(300);
});

it("C: a requirement above the order ceiling stands until the operator lifts it, and the audit waives it", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	t.gateway.order(id).operations.push(refund("booked", 6000));
	expect((await post("reconcile")).status).toBe(200);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((o) => o.kind !== "refunded") ?? [],
		refundedAmountMinor: 6000,
		incomplete: "refund list failed",
	}));
	expect((await post("reconcile")).status).toBe(200);
	// The read cannot say whether its 6,000 is the booked refund: 6,000 booked + 6,000 required.
	expect(blockOf(t)?.unexplained?.refunds?.requiredMinor).toBe(12000);
	expect((await post("reconcile")).status).toBe(200);
	expect(blockOf(t)).toBeDefined();
	const lift = await post("resolve-discrepancy", {
		generation: blockOf(t)?.generation,
		reason: "support confirmed only the booked refund",
	});
	expect([lift.status, lift.body.outcome, (lift.body.resolution as Audit).unexplained]).toEqual([
		200,
		"lifted",
		{ refunds: { requiredMinor: 12000, countedMinor: 6000 } },
	]);
	expect(refundableMinor(rowOf(t))).toBe(4000);
});

it("D: the capacity counts only other refunds' settled money, never a pending request or a reversal", () => {
	const pass = {
		capturedMinor: 10000,
		readsRefunds: true,
		details: new Map([
			["y", refund("y", 9000, "pending")],
			["z", refund("z", 2000)],
		]),
		booked: new Map([
			["w", 1000],
			["z", 1500],
		]),
		snapshot: {
			operations: [
				{ kind: "voided" as const, id: "v", currency: "SAR" as const, amountMinor: 10000 },
				refund("y", 9000, "pending"),
			],
		},
	};
	// Round 22 (engine blocker 4) changed this expectation: the capacity counts only what the write's
	// own reducer books (`booked`). A read's raw success (z's 2000 here) counts once the ledger books
	// it, never on its own.
	expect(refundCapacity(pass, "x")).toBe(10000 - 1000 - 1500);
});

it("D: a fully covered pass under the operator option is an ordinary clear, labelled as one", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	const ops = t.gateway.order(id).operations;
	ops.push(refund("x", 11000));
	expect((await post("reconcile")).status).toBe(409);
	ops.splice(-1, 1, refund("x", 11000, "failed"));
	const res = await post("resolve-discrepancy", {
		generation: blockOf(t)?.generation,
		reason: "checked",
	});
	expect([res.status, res.body.outcome, (res.body.resolution as Audit).covered]).toEqual([
		200,
		"covered",
		true,
	]);
	expect([
		(res.body.resolution as Audit).refunds,
		(res.body.resolution as Audit).unexplained,
	]).toEqual([[], {}]);
	expect(blockOf(t)).toBeUndefined();
});

it("D: a lift whose block an ordinary reconciliation cleared meanwhile answers 404", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = postTo(t, id);
	const ops = t.gateway.order(id).operations;
	const provider = t.providers.fake;
	if (!provider) throw new Error("expected the fake provider");
	ops.push(refund("x", 11000));
	expect((await post("reconcile")).status).toBe(409);
	const generation = blockOf(t)?.generation;
	ops.splice(-1, 1, refund("x", 1000));
	const started = deferred(),
		resume = deferred();
	const original = provider.fetchOrder.bind(provider);
	vi.spyOn(provider, "fetchOrder").mockImplementationOnce(async (...args) => {
		started.resolve();
		await resume.promise;
		return original(...args);
	});
	const lift = post("resolve-discrepancy", { generation, reason: "checking" });
	await started.promise;
	try {
		ops.splice(-1, 1, refund("x", 11000, "failed"));
		expect((await post("reconcile")).status).toBe(200);
		expect(blockOf(t)).toBeUndefined();
	} finally {
		resume.resolve();
	}
	const result = await lift;
	expect([result.status, result.body.code]).toEqual([404, "DISCREPANCY_NOT_FOUND"]);
	expect(readLedger(rowOf(t).appliedOperations).discrepancyResolutions).toBeUndefined();
});
