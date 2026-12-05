// Races the engine leaves to the database, on real SQL adapters: node:sqlite, and Postgres when
// STREAMPAY_TEST_DATABASE_URL is set. The schema comes from Better Auth's migrations of the plugin.
import type { DatabaseSync } from "node:sqlite";
import type { BetterAuthOptions } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import type { PaymentMoneyOperation, PaymentRefundState } from "../../../src/payments/core/types";
import { isUniqueConstraintError } from "../../../src/payments/core/unique";
import { gccPayments } from "../../../src/payments/plugin";
import { admin } from "../../../src/payments/plugins/admin";
import { checkout } from "../../../src/payments/plugins/checkout";
import { commitBlock, evidencePlan } from "../../../src/payments/plugins/commit";
import { readLedger } from "../../../src/payments/plugins/ledger";
import { type OrderRecord, orderById, refundableMinor } from "../../../src/payments/plugins/order";
import {
	insertUnique,
	ORDER_MODEL,
	WEBHOOK_EVENT_MODEL,
} from "../../../src/payments/plugins/order-store";
import { orders } from "../../../src/payments/plugins/orders";
import { reconcileOrder } from "../../../src/payments/plugins/reconcile";
import {
	claimWebhookEvent,
	markWebhookEventProcessed,
	recordWebhookEvent,
	type StoredWebhookEvent,
} from "../../../src/payments/plugins/webhook-events";
import { webhooks } from "../../../src/payments/plugins/webhooks";
import {
	deferred,
	FakeGateway,
	type FakeProviderOptions,
	fakeProvider,
	type Instance,
	makeInstance,
	sar,
	settledCheckout,
} from "../_harness";
import { hasNodeSqlite } from "../_node-sqlite";

type Database = NonNullable<BetterAuthOptions["database"]>;

interface Backend {
	name: string;
	enabled: boolean;
	open(): Promise<{ database: Database; sqlite?: DatabaseSync; close(): Promise<void> }>;
}

const POSTGRES_URL = process.env.STREAMPAY_TEST_DATABASE_URL;

const SQLITE: Backend = {
	name: "node:sqlite",
	enabled: hasNodeSqlite,
	async open() {
		const sqlite = new (await import("node:sqlite")).DatabaseSync(":memory:");
		return { database: sqlite, sqlite, close: async () => sqlite.close() };
	},
};

const POSTGRES: Backend = {
	name: "postgres",
	enabled: Boolean(POSTGRES_URL),
	async open() {
		const { Pool } = await import("pg");
		const schema = `gccp_test_${Math.random().toString(36).slice(2, 10)}`;
		const owner = new Pool({ connectionString: POSTGRES_URL });
		await owner.query(`CREATE SCHEMA ${schema}`);
		const pool = new Pool({ connectionString: POSTGRES_URL, options: `-c search_path=${schema}` });
		return {
			database: pool as unknown as Database,
			close: async () => {
				await pool.end();
				await owner.query(`DROP SCHEMA ${schema} CASCADE`);
				await owner.end();
			},
		};
	},
};

/** Migrates the plugin's tables on the backend and builds the instance on them; closes after the test. */
async function sqlInstance(backend: Backend, fake: FakeProviderOptions = {}) {
	const { database, sqlite, close } = await backend.open();
	onTestFinished(close);
	const plugin = gccPayments({
		providers: { fake: fakeProvider("fake", new FakeGateway()) },
		use: [
			checkout({ resolveCheckout: () => ({ totalAmount: sar("100.00"), description: "x" }) }),
			webhooks(),
			orders(),
			admin({ isAuthorized: () => true }),
		],
	});
	await (await getMigrations({ database, plugins: [plugin] })).runMigrations();
	return { t: await makeInstance({ auth: { database }, fake }), sqlite };
}

async function ordersOf(t: Instance, orderReferenceId: string): Promise<OrderRecord[]> {
	const { adapter } = await t.auth.$context;
	return adapter.findMany<OrderRecord>({
		model: ORDER_MODEL,
		where: [{ field: "orderReferenceId", value: orderReferenceId }],
	});
}

async function orderOf(t: Instance, orderReferenceId: string): Promise<OrderRecord> {
	const [row] = await ordersOf(t, orderReferenceId);
	if (!row) throw new Error(`no order ${orderReferenceId}`);
	return row;
}

/** A node:sqlite instance with one checkout paid and settled through the return redirect. */
async function settledSqlite() {
	const { t, sqlite } = await sqlInstance(SQLITE);
	if (!sqlite) throw new Error("expected node:sqlite");
	const { providerOrderId: id, orderReferenceId: ref } = await settledCheckout(t);
	const row = () => orderOf(t, ref);
	return { t, sqlite, id, row, ledger: async () => readLedger((await row()).appliedOperations) };
}

function orderData(orderReferenceId: string, extra: Record<string, unknown> = {}) {
	return {
		provider: "fake",
		orderReferenceId,
		status: "new",
		amountMinor: 1000,
		currency: "SAR",
		capturedAmountMinor: 0,
		refundedAmountMinor: 0,
		pendingRefundAmountMinor: 0,
		voidedAmountMinor: 0,
		canceledAmountMinor: 0,
		version: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
		...extra,
	};
}

const refund = (
	id: string,
	amountMinor: number,
	state: PaymentRefundState = "succeeded",
): PaymentMoneyOperation => ({ kind: "refunded", id, amountMinor, currency: "SAR", state });

const ENGINE = { callbacks: undefined };

/** Spies on fetchOrder; `hold()` makes the next read wait, after reading the provider, until released. */
function readGate(t: Instance) {
	const read = t.fake.fetchOrder.bind(t.fake);
	const spy = vi.spyOn(t.fake, "fetchOrder");
	return {
		spy,
		hold() {
			const started = deferred();
			const released = deferred();
			spy.mockImplementationOnce(async (...args) => {
				const snapshot = await read(...args);
				started.resolve();
				await released.promise;
				return snapshot;
			});
			return { started: started.promise, release: released.resolve };
		},
	};
}

/** Records, for each order update matching `when`, whether the written row already holds a block. */
function auditUpdates(sqlite: DatabaseSync, when: string) {
	sqlite.exec(`CREATE TABLE audit (blocked INTEGER);
		CREATE TRIGGER audit_update AFTER UPDATE ON gccPaymentOrder WHEN ${when}
		BEGIN INSERT INTO audit VALUES(json_type(NEW.appliedOperations, '$.discrepancy') IS NOT NULL); END;`);
	return () => sqlite.prepare("SELECT blocked FROM audit").all();
}

for (const backend of [SQLITE, POSTGRES]) {
	describe.skipIf(!backend.enabled)(`races on ${backend.name}`, () => {
		it("enforces the plugin's unique columns in the migrated schema", async () => {
			const { t } = await sqlInstance(backend);
			const { adapter } = await t.auth.$context;
			const refusal = (model: string, data: Record<string, unknown>) =>
				adapter.create({ model, data }).then(
					() => null,
					(caught: unknown) => caught,
				);
			await adapter.create({
				model: ORDER_MODEL,
				data: orderData("dup", { returnTokenHash: "h1" }),
			});
			for (const data of [orderData("dup"), orderData("other", { returnTokenHash: "h1" })])
				expect(
					isUniqueConstraintError(await refusal(ORDER_MODEL, data)),
					JSON.stringify(data),
				).toBe(true);
			const event = {
				provider: "fake",
				eventKind: "none",
				eventType: "none",
				dedupKey: "k1",
				receivedAt: new Date(),
				status: "received",
				attempts: 0,
			};
			await adapter.create({ model: WEBHOOK_EVENT_MODEL, data: event });
			expect(isUniqueConstraintError(await refusal(WEBHOOK_EVENT_MODEL, event))).toBe(true);
		});

		it("treats a unique violation as a lost race: two writers that both missed a key share one row", async () => {
			const { t } = await sqlInstance(backend);
			const ctx = await t.context();
			const key = [{ field: "orderReferenceId", value: "same-ref" }];
			const results = await Promise.all(
				["a", "b"].map((metadata) =>
					insertUnique<OrderRecord>(ctx, ORDER_MODEL, orderData("same-ref", { metadata }), key),
				),
			);
			expect(results.filter((result) => result.won)).toHaveLength(1);
			expect(new Set(results.map((result) => result.row?.id)).size).toBe(1);
			expect(await ordersOf(t, "same-ref")).toHaveLength(1);
		});

		it("creates one provider checkout for two simultaneous starts of one reference", async () => {
			const { t } = await sqlInstance(backend);
			const starts = await Promise.all([
				t.startCheckout({ orderReferenceId: "twin-start" }),
				t.startCheckout({ orderReferenceId: "twin-start" }),
			]);
			expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
			expect(await ordersOf(t, "twin-start")).toHaveLength(1);
			expect(starts.filter((res) => res.status === 200).length).toBeGreaterThanOrEqual(1);
			for (const res of starts)
				if (res.status !== 200) expect(res.body.code).toMatch(/CHECKOUT_(IN_PROGRESS|CONFLICT)/);
			const retry = await t.startCheckout({ orderReferenceId: "twin-start" });
			expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
		});

		it("records one inbox row and one capture for concurrent copies of one delivery", async () => {
			const { t } = await sqlInstance(backend);
			const started = await t.startCheckout({ orderReferenceId: "wh-race" });
			const id = String(started.body.providerOrderId);
			t.gateway.pay(id);
			const raw = JSON.stringify({ id: "evt_race", type: "paid", orderId: id });
			const send = () =>
				t.http("POST", "/gcc-payments/webhooks/fake", {
					raw,
					headers: { "x-fake-signature": "valid" },
				});
			for (const res of await Promise.all([send(), send(), send()]))
				expect([200, 503]).toContain(res.status);
			const { adapter } = await t.auth.$context;
			expect(await adapter.findMany({ model: WEBHOOK_EVENT_MODEL })).toHaveLength(1);
			expect(await orderOf(t, "wh-race")).toMatchObject({ capturedAmountMinor: 10000 });
			expect(t.callbacksOf("onCaptured")).toHaveLength(1);
		});

		it("applies racing deliveries of one payment once", async () => {
			const { t } = await sqlInstance(backend);
			const started = await t.startCheckout({ orderReferenceId: "delta-race" });
			const id = String(started.body.providerOrderId);
			t.gateway.pay(id);
			await Promise.all([
				t.webhook({ type: "paid", orderId: id }),
				t.webhook({ type: "paid", orderId: id }),
				t.http("GET", t.returnUrl()),
			]);
			expect(await orderOf(t, "delta-race")).toMatchObject({
				capturedAmountMinor: 10000,
				status: "fully_captured",
			});
			expect(t.callbacksOf("onCaptured")).toHaveLength(1);
		});

		it("never lets a stale worker finish a delivery after another took over its lease", async () => {
			const { t } = await sqlInstance(backend);
			const ctx = await t.context();
			const { adapter } = ctx.context;
			const recorded = await recordWebhookEvent(ctx, {
				provider: "fake",
				deliveryId: "evt_lease",
				events: [],
				payload: { id: "evt_lease" },
			});
			if (recorded.outcome === "infra-error") throw recorded.error;
			const stale = await claimWebhookEvent(ctx, recorded.row);
			if (!stale) throw new Error("first claim failed");
			const where = [{ field: "id", value: stale.id }];
			// The first worker stalls past its lease.
			await adapter.update({
				model: WEBHOOK_EVENT_MODEL,
				where,
				update: { processingUntil: new Date(Date.now() - 1000) },
			});
			const lapsed = await adapter.findOne<StoredWebhookEvent>({
				model: WEBHOOK_EVENT_MODEL,
				where,
			});
			if (!lapsed) throw new Error("row vanished");
			const fresh = await claimWebhookEvent(ctx, lapsed);
			expect(fresh).not.toBeNull();
			await expect(markWebhookEventProcessed(ctx, stale)).rejects.toThrow(/lease was lost/);
			if (fresh) await markWebhookEventProcessed(ctx, fresh);
			expect(await adapter.findOne({ model: WEBHOOK_EVENT_MODEL, where })).toMatchObject({
				status: "processed",
				attempts: 2,
			});
		});

		it("never lets a copy read before a renewal take over the renewed lease", async () => {
			const { t } = await sqlInstance(backend);
			const ctx = await t.context();
			const { adapter } = ctx.context;
			const recorded = await recordWebhookEvent(ctx, {
				provider: "fake",
				deliveryId: "evt_renewed",
				events: [],
				payload: { id: "evt_renewed" },
			});
			if (recorded.outcome === "infra-error") throw recorded.error;
			const holder = await claimWebhookEvent(ctx, recorded.row);
			if (!holder) throw new Error("first claim failed");
			const where = [{ field: "id", value: holder.id }];
			// A delayed worker's copy shows a deadline that has passed; the holder has renewed since.
			const copy = { ...holder, processingUntil: new Date(Date.now() - 1000) };
			await adapter.update({
				model: WEBHOOK_EVENT_MODEL,
				where,
				update: { processingUntil: new Date(Date.now() + 60_000) },
			});
			expect(await claimWebhookEvent(ctx, copy)).toBeNull();
			await markWebhookEventProcessed(ctx, holder);
			expect(await adapter.findOne({ model: WEBHOOK_EVENT_MODEL, where })).toMatchObject({
				status: "processed",
				attempts: 1,
			});
		});

		it("dispatches one refund for concurrent retries and answers each with the winner's result", async () => {
			const { t } = await sqlInstance(backend);
			const { providerOrderId: id } = await settledCheckout(t, { orderReferenceId: "refund-race" });
			const send = () =>
				t.admin(id, "refund", { totalAmount: sar("30.00"), merchantRefundId: "r-1" });
			const results = await Promise.all([send(), send(), send()]);
			expect(t.gateway.callsOf("refund")).toHaveLength(1);
			const succeeded = results.filter((res) => res.status === 200);
			expect(succeeded.length).toBeGreaterThanOrEqual(1);
			for (const res of succeeded) expect(res.body).toEqual(succeeded[0]?.body);
			for (const res of results)
				if (res.status !== 200) expect(res.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
			expect((await send()).body).toEqual(succeeded[0]?.body);
			expect(await orderOf(t, "refund-race")).toMatchObject({ refundedAmountMinor: 3000 });
		});

		it("replays a lost refund once for concurrent retries", async () => {
			const { t } = await sqlInstance(backend, {
				capabilities: { replayableRefundWindowMs: 24 * 3_600_000 },
			});
			const { providerOrderId: id } = await settledCheckout(t, { orderReferenceId: "resend-race" });
			const send = () =>
				t.admin(id, "refund", { totalAmount: sar("30.00"), merchantRefundId: "r-1" });
			t.gateway.refundMode = "dropped";
			expect((await send()).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
			// Age the dispatch past the in-flight grace, so a retry may replay it inside the window.
			const row = await orderOf(t, "resend-race");
			const aged = JSON.parse(String(row.moneyCommands)).map(
				(entry: { reservedAt: number; leaseUntil: number }) => ({
					...entry,
					reservedAt: entry.reservedAt - 300_000,
					leaseUntil: entry.leaseUntil - 300_000,
				}),
			);
			await (await t.auth.$context).adapter.update({
				model: ORDER_MODEL,
				where: [{ field: "id", value: row.id }],
				update: { moneyCommands: JSON.stringify(aged) },
			});
			t.gateway.refundMode = "succeeded";
			const results = await Promise.all([send(), send(), send()]);
			expect(t.gateway.order(id).operations.filter((op) => op.kind === "refunded")).toHaveLength(1);
			expect(results.some((res) => res.status === 200)).toBe(true);
			for (const res of results) expect([200, 409]).toContain(res.status);
			expect(await orderOf(t, "resend-race")).toMatchObject({ refundedAmountMinor: 3000 });
		});
	});
}

describe("races on the memory adapter", () => {
	it("creates one provider checkout for two simultaneous starts of one reference", async () => {
		const t = await makeInstance();
		await Promise.all([
			t.startCheckout({ orderReferenceId: "mem-twin" }),
			t.startCheckout({ orderReferenceId: "mem-twin" }),
		]);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
		expect(
			t.rows("gccPaymentOrder").filter((row) => row.orderReferenceId === "mem-twin"),
		).toHaveLength(1);
	});
});

it.skipIf(!hasNodeSqlite)(
	"unions concurrent SQLite raises and only the current generation can clear the union",
	async () => {
		const { t, id, row, ledger } = await settledSqlite();
		const ctx = await t.context();
		const original = await row();
		const raises = await Promise.all(
			["a", "b"].map((name) =>
				commitBlock(
					ctx,
					{ engine: ENGINE, provider: t.fake },
					orderById(original.id),
					new Error(name),
					{ refundIds: [name], voidIds: [`v${name}`] },
					evidencePlan(original),
				),
			),
		);
		const blocked = (await ledger()).discrepancy;
		expect(blocked?.refundIds).toEqual(["a", "b"]);
		expect(blocked?.voidIds).toEqual(["va", "vb"]);
		expect(new Set(raises).size).toBe(2);
		expect(raises).toContain(blocked?.generation);
		await reconcileOrder(ctx, ENGINE, t.fake, original, id);
		expect((await ledger()).discrepancy).toEqual(blocked);
		for (const name of ["a", "b"])
			t.gateway.order(id).operations.push(refund(name, 0, "failed"), {
				kind: "voided",
				id: `v${name}`,
				currency: "SAR",
				amountMinor: 100,
			});
		await reconcileOrder(ctx, ENGINE, t.fake, await row(), id);
		expect((await ledger()).discrepancy).toBeUndefined();
	},
);

it.skipIf(!hasNodeSqlite)(
	"counts one claimant on SQLite while two writes add refund money from different sources",
	async () => {
		const { t, id, row, ledger } = await settledSqlite();
		const ctx = await t.context();
		const before = await row();
		const raises = await Promise.all(
			(["list", "detail"] as const).map((source) =>
				commitBlock(
					ctx,
					{ engine: ENGINE, provider: t.fake },
					orderById(before.id),
					new Error(source),
					{
						refundIds: ["shared"],
						refundEvidence: {
							shared: {
								[source]:
									source === "list"
										? { state: "pending", amountMinor: 3000 }
										: { state: "succeeded", amountMinor: 500 },
							},
						},
					},
					evidencePlan(before),
				),
			),
		);
		expect(new Set(raises).size).toBe(2);
		await reconcileOrder(ctx, ENGINE, t.fake, before, id);
		expect((await ledger()).discrepancy?.refundEvidence?.shared).toEqual({
			detail: { state: "succeeded", amountMinor: 500 },
			list: { state: "pending", amountMinor: 3000 },
		});
		t.gateway.order(id).operations.push(refund("shared", 500));
		await reconcileOrder(ctx, ENGINE, t.fake, await row(), id);
		const stored = await row();
		expect([
			readLedger(stored.appliedOperations).discrepancy,
			stored.refundedAmountMinor,
			stored.pendingRefundAmountMinor,
			refundableMinor(stored),
		]).toEqual([undefined, 500, 2500, 7000]);
	},
);

it.skipIf(!hasNodeSqlite)(
	"a clearing pass cannot reinstate an operator decision corrected after it planned",
	async () => {
		const { t, id, row } = await settledSqlite();
		const ops = t.gateway.order(id).operations;
		ops.push(refund("old", 9800, "pending"), refund("partial", 3000, "pending"));
		expect((await t.admin(id, "reconcile")).status).toBe(409);
		ops.splice(-1, 1, refund("partial", 500));
		expect((await t.admin(id, "reconcile")).status).toBe(409);
		const decide = (amount: string) =>
			t.admin(id, "resolve-refund", { refundId: "partial", settledAmount: sar(amount) });
		const reads = readGate(t);
		reads.spy.mockRejectedValueOnce(new Error("follow-up offline"));
		expect((await decide("9.00")).status).toBe(200);
		ops.splice(-2, 2, refund("old", 9800, "failed"), refund("partial", 900));
		const gate = reads.hold();
		const clearing = t.admin(id, "reconcile");
		try {
			await gate.started;
			reads.spy.mockRejectedValueOnce(new Error("follow-up offline"));
			const corrected = await decide("5.00");
			expect([corrected.status, corrected.body.previousSettledAmountMinor]).toEqual([200, 900]);
		} finally {
			gate.release();
		}
		await clearing;
		const stored = await row();
		expect({
			available: refundableMinor(stored),
			blocked: readLedger(stored.appliedOperations).discrepancy !== undefined,
		}).toSatisfy((s: { available: number; blocked: boolean }) => s.blocked || s.available <= 7000);
	},
);

it.skipIf(!hasNodeSqlite)(
	"records one SQLite audit when two operators lift the same generation",
	async () => {
		const { t, id, ledger } = await settledSqlite();
		const ops = t.gateway.order(id).operations;
		ops.push(refund("x", 11000));
		expect((await t.admin(id, "reconcile")).status).toBe(409);
		const generation = (await ledger()).discrepancy?.generation;
		ops.splice(-1, 1, refund("x", 2000));
		const gate = readGate(t).hold();
		const slow = t.admin(id, "resolve-discrepancy", { generation, reason: "first caller" });
		await gate.started;
		try {
			const second = await t.admin(id, "resolve-discrepancy", {
				generation,
				reason: "second caller",
			});
			expect(second.status).toBe(200);
		} finally {
			gate.release();
		}
		const late = await slow;
		const { discrepancyResolutions } = await ledger();
		expect(discrepancyResolutions?.map((audit) => audit.reason)).toEqual(["second caller"]);
		expect([late.status, late.body.code]).toEqual([409, "DISCREPANCY_CHANGED"]);
		expect(discrepancyResolutions?.[0]?.actor).toMatch(/./);
	},
);

it.skipIf(!hasNodeSqlite)(
	"SQLite keeps a larger anonymous hold raised during a stale operator read",
	async () => {
		const { t, id, ledger } = await settledSqlite();
		t.gateway.snapshotOverrides.push((s) => ({
			...s,
			refundedAmountMinor: 200,
			incomplete: "missing details",
		}));
		await t.admin(id, "reconcile");
		const generation = (await ledger()).discrepancy?.generation;
		const gate = readGate(t).hold();
		const late = t.admin(id, "resolve-discrepancy", {
			generation,
			reason: "reviewed initial amount",
		});
		await gate.started;
		try {
			t.gateway.snapshotOverrides.push((s) => ({
				...s,
				refundedAmountMinor: 400,
				incomplete: "second amount",
			}));
			expect((await t.admin(id, "reconcile")).status).toBe(200);
		} finally {
			gate.release();
		}
		const result = await late;
		expect([result.status, result.body.code]).toEqual([409, "DISCREPANCY_CHANGED"]);
		const final = await ledger();
		expect(final.discrepancy?.generation).not.toBe(generation);
		expect(final.discrepancy?.unexplained?.refunds?.requiredMinor).toBe(400);
		expect(final.discrepancyResolutions ?? []).toHaveLength(0);
	},
);

it.skipIf(!hasNodeSqlite)(
	"commits the block by the time SQLite publishes a refusal releasing the command",
	async () => {
		const { t, sqlite, id, ledger } = await settledSqlite();
		const audit = auditUpdates(
			sqlite,
			"OLD.moneyCommands IS NOT NULL AND NEW.moneyCommands IS NULL",
		);
		vi.spyOn(t.fake, "refund").mockRejectedValueOnce(
			new PaymentProviderError("fake", "refused", {
				rejected: true,
				order: { ...t.gateway.snapshot(id), refundedAmountMinor: 9000 },
			}),
		);
		await t.admin(id, "refund", { merchantRefundId: "own", totalAmount: sar("2.00") });
		expect((await ledger()).discrepancy).toBeDefined();
		expect(audit()).toEqual([{ blocked: 1 }]);
	},
);

it.skipIf(!hasNodeSqlite)(
	"commits two concurrent SQLite reads of the same refund and owes its amount once",
	async () => {
		const { t, id, row } = await settledSqlite();
		t.gateway.order(id).operations.push(refund("dashboard", 313));
		const both = deferred();
		let readers = 0;
		vi.spyOn(t.fake, "fetchOrder").mockImplementation(async () => {
			const snapshot = t.gateway.snapshot(id);
			if (++readers === 2) both.resolve();
			await both.promise;
			return snapshot;
		});
		const results = await Promise.all([t.admin(id, "reconcile"), t.admin(id, "reconcile")]);
		expect(results.map((res) => res.status)).toEqual([200, 200]);
		expect((await row()).refundedAmountMinor).toBe(313);
		expect(t.callbacksOf("onRefunded").map((hook) => hook.ctx.event)).toEqual([
			expect.objectContaining({ amountMinor: 313 }),
		]);
	},
);

it.skipIf(!hasNodeSqlite)(
	"records a sibling discrepancy by the time SQLite publishes a reconciled release",
	async () => {
		const { t, sqlite, id } = await settledSqlite();
		const operations = t.gateway.order(id).operations;
		const a = refund("a", 300, "pending");
		operations.push(a, refund("b", 200, "pending"));
		expect((await t.admin(id, "reconcile")).status).toBe(200);
		const audit = auditUpdates(
			sqlite,
			"OLD.pendingRefundAmountMinor = 500 AND NEW.pendingRefundAmountMinor = 200",
		);
		operations[operations.indexOf(a)] = { ...a, state: "failed", amountMinor: 0 };
		vi.spyOn(t.fake, "fetchRefund").mockRejectedValueOnce(
			new PaymentProviderError("fake", "unidentified refund", {
				unexplained: { refundMinor: 100 },
			}),
		);
		expect((await t.admin(id, "reconcile")).status).toBe(409);
		expect(audit()).toEqual([{ blocked: 1 }]);
	},
);

it.skipIf(!hasNodeSqlite)(
	"lets two SQL writers race to name one native ID for different holds",
	async () => {
		const { t, id, row } = await settledSqlite();
		const journal = ["left", "right"].map((name) => ({
			id: name,
			key: JSON.stringify(["refund", name]),
			hash: `hash-${name}`,
			state: "completed",
			result: {},
			awaiting: {
				operation: "refund",
				providerOrderId: id,
				amountMinor: 3000,
				currency: "SAR",
				reference: name,
				requestKey: name,
				reservedAt: 1,
				refundId: `temp-${name}`,
			},
		}));
		await (await t.auth.$context).adapter.update({
			model: ORDER_MODEL,
			where: [{ field: "providerOrderId", value: id }],
			update: { moneyCommands: JSON.stringify(journal) },
		});
		const replies = await Promise.all(
			["left", "right"].map((commandId) =>
				t.admin(id, "resolve-command", { commandId, outcome: "applied", refundId: "native" }),
			),
		);
		expect(replies.map((res) => res.status).sort()).toEqual([200, 409]);
		expect(replies.find((res) => res.status === 409)?.body.code).toBe("MONEY_COMMAND_CONFLICT");
		t.gateway.order(id).operations.push(refund("native", 3000));
		await t.webhook({ type: "updated", orderId: id });
		const stored = await row();
		expect([stored.refundedAmountMinor, refundableMinor(stored)]).toEqual([3000, 4000]);
	},
);
