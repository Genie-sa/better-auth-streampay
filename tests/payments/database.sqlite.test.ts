/**
 * Finding 15: the races the engine relies on the database to settle, run against real SQL adapters
 * (Better Auth's Kysely adapter over node:sqlite, and Postgres when STREAMPAY_TEST_DATABASE_URL is
 * set). The schema comes from the plugin through Better Auth's own migrations, so these tests also
 * prove the unique constraints exist where it matters.
 */
import type { BetterAuthOptions, GenericEndpointContext } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { describe, expect, it } from "vitest";
import { isUniqueConstraintError } from "../../src/payments/core/unique";
import { gccPayments } from "../../src/payments/plugin";
import { admin } from "../../src/payments/plugins/admin";
import { checkout } from "../../src/payments/plugins/checkout";
import type { OrderRecord } from "../../src/payments/plugins/order";
import {
	insertUnique,
	ORDER_MODEL,
	WEBHOOK_EVENT_MODEL,
} from "../../src/payments/plugins/order-store";
import { orders } from "../../src/payments/plugins/orders";
import {
	claimWebhookEvent,
	markWebhookEventProcessed,
	recordWebhookEvent,
	type StoredWebhookEvent,
} from "../../src/payments/plugins/webhook-events";
import { webhooks } from "../../src/payments/plugins/webhooks";
import {
	FakeGateway,
	type FakeProviderOptions,
	fakeProvider,
	type Instance,
	makeInstance,
} from "./_harness";

const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split(".").map(Number);
const hasNodeSqlite = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 5);
const POSTGRES_URL = process.env.STREAMPAY_TEST_DATABASE_URL;

type Database = NonNullable<BetterAuthOptions["database"]>;

interface Backend {
	name: string;
	enabled: boolean;
	open: () => Promise<{ database: Database; close: () => Promise<void> }>;
}

const BACKENDS: Backend[] = [
	{
		name: "node:sqlite",
		enabled: hasNodeSqlite,
		async open() {
			const { DatabaseSync } = (await import("node:sqlite")) as {
				DatabaseSync: new (path: string) => { close(): void };
			};
			const database = new DatabaseSync(":memory:");
			return {
				database: database as unknown as Database,
				close: async () => database.close(),
			};
		},
	},
	{
		name: "postgres",
		enabled: Boolean(POSTGRES_URL),
		async open() {
			const { Pool } = await import("pg");
			const schema = `gccp_test_${Math.random().toString(36).slice(2, 10)}`;
			const admin = new Pool({ connectionString: POSTGRES_URL });
			await admin.query(`CREATE SCHEMA ${schema}`);
			const pool = new Pool({
				connectionString: POSTGRES_URL,
				options: `-c search_path=${schema}`,
			});
			return {
				database: pool as unknown as Database,
				close: async () => {
					await pool.end();
					await admin.query(`DROP SCHEMA ${schema} CASCADE`);
					await admin.end();
				},
			};
		},
	},
];

const resolveCheckout = () => ({
	totalAmount: { amount: "100.00", currency: "SAR" as const },
	description: "x",
});

/** Creates the plugin's tables with Better Auth's migrations, then builds the test instance on them. */
async function sqlInstance(
	backend: Backend,
	options: FakeProviderOptions = {},
): Promise<{ t: Instance; close: () => Promise<void> }> {
	const { database, close } = await backend.open();
	const schemaOptions: BetterAuthOptions = {
		baseURL: "http://localhost:3000",
		secret: "better-auth-secret-that-is-long-enough-for-validation-test",
		database,
		emailAndPassword: { enabled: true },
		logger: { disabled: true },
		plugins: [
			gccPayments({
				providers: { fake: fakeProvider("fake", new FakeGateway()) },
				use: [
					checkout({ resolveCheckout }),
					webhooks(),
					orders(),
					admin({ isAuthorized: () => true }),
				],
			}),
		],
	};
	const { runMigrations } = await getMigrations(schemaOptions);
	await runMigrations();
	const gateway = new FakeGateway();
	const t = await makeInstance({
		auth: { database },
		gateway,
		providers: { fake: fakeProvider("fake", gateway, options) },
	});
	return { t, close };
}

async function engineContext(t: Instance): Promise<GenericEndpointContext> {
	return t.context();
}

async function ordersOf(t: Instance, orderReferenceId: string): Promise<OrderRecord[]> {
	const ctx = await t.auth.$context;
	return ctx.adapter.findMany<OrderRecord>({
		model: ORDER_MODEL,
		where: [{ field: "orderReferenceId", value: orderReferenceId }],
	});
}

async function orderOf(t: Instance, orderReferenceId: string): Promise<OrderRecord> {
	const [row] = await ordersOf(t, orderReferenceId);
	if (!row) throw new Error(`no order ${orderReferenceId}`);
	return row;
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

for (const backend of BACKENDS) {
	describe.skipIf(!backend.enabled)(`races on ${backend.name} (finding 15)`, () => {
		it("enforces the plugin's unique columns in the migrated schema", async () => {
			const { t, close } = await sqlInstance(backend);
			try {
				const ctx = await t.auth.$context;
				await ctx.adapter.create({
					model: ORDER_MODEL,
					data: orderData("dup", { returnTokenHash: "h1" }),
				});
				for (const data of [orderData("dup"), orderData("other", { returnTokenHash: "h1" })]) {
					const error = await ctx.adapter.create({ model: ORDER_MODEL, data }).then(
						() => null,
						(caught: unknown) => caught,
					);
					expect(error, JSON.stringify(data)).not.toBeNull();
					expect(isUniqueConstraintError(error)).toBe(true);
				}
				const event = {
					provider: "fake",
					eventKind: "none",
					eventType: "none",
					dedupKey: "k1",
					receivedAt: new Date(),
					status: "received",
					attempts: 0,
				};
				await ctx.adapter.create({ model: WEBHOOK_EVENT_MODEL, data: event });
				const duplicate = await ctx.adapter
					.create({ model: WEBHOOK_EVENT_MODEL, data: event })
					.then(
						() => null,
						(caught: unknown) => caught,
					);
				expect(isUniqueConstraintError(duplicate)).toBe(true);
			} finally {
				await close();
			}
		});

		it("treats a unique violation as a lost race: two writers that both missed a key share one row", async () => {
			const { t, close } = await sqlInstance(backend);
			try {
				const ctx = await engineContext(t);
				const key = [{ field: "orderReferenceId", value: "same-ref" }];
				const results = await Promise.all([
					insertUnique<OrderRecord>(
						ctx,
						ORDER_MODEL,
						orderData("same-ref", { metadata: "a" }),
						key,
					),
					insertUnique<OrderRecord>(
						ctx,
						ORDER_MODEL,
						orderData("same-ref", { metadata: "b" }),
						key,
					),
				]);
				expect(results.filter((result) => result.won)).toHaveLength(1);
				const ids = new Set(results.map((result) => result.row?.id));
				expect(ids.size).toBe(1);
				expect(await ordersOf(t, "same-ref")).toHaveLength(1);
			} finally {
				await close();
			}
		});

		it("creates one provider checkout for two simultaneous starts of one reference", async () => {
			const { t, close } = await sqlInstance(backend);
			try {
				const [a, b] = await Promise.all([
					t.startCheckout({ orderReferenceId: "twin-start" }),
					t.startCheckout({ orderReferenceId: "twin-start" }),
				]);
				expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
				expect(await ordersOf(t, "twin-start")).toHaveLength(1);
				const ok = [a, b].filter((res) => res.status === 200);
				expect(ok.length).toBeGreaterThanOrEqual(1);
				for (const res of [a, b])
					if (res.status !== 200) expect(res.body.code).toMatch(/CHECKOUT_(IN_PROGRESS|CONFLICT)/);
				const retry = await t.startCheckout({ orderReferenceId: "twin-start" });
				expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
			} finally {
				await close();
			}
		});

		it("records one inbox row and one capture for concurrent copies of one delivery", async () => {
			const { t, close } = await sqlInstance(backend);
			try {
				const started = await t.startCheckout({ orderReferenceId: "wh-race" });
				const id = String(started.body.providerOrderId);
				t.gateway.pay(id);
				const raw = JSON.stringify({ id: "evt_race", type: "paid", orderId: id });
				const send = () =>
					t.http("POST", "/gcc-payments/webhooks/fake", {
						raw,
						headers: { "x-fake-signature": "valid" },
					});
				const results = await Promise.all([send(), send(), send()]);
				for (const res of results) expect([200, 503]).toContain(res.status);
				const ctx = await t.auth.$context;
				const rows = await ctx.adapter.findMany<StoredWebhookEvent>({ model: WEBHOOK_EVENT_MODEL });
				expect(rows).toHaveLength(1);
				expect(await orderOf(t, "wh-race")).toMatchObject({ capturedAmountMinor: 10000 });
				expect(t.callbacksOf("onCaptured")).toHaveLength(1);
			} finally {
				await close();
			}
		});

		it("applies racing deliveries of one payment once", async () => {
			const { t, close } = await sqlInstance(backend);
			try {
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
			} finally {
				await close();
			}
		});

		it("never lets a stale worker finish a delivery after another took over its lease", async () => {
			const { t, close } = await sqlInstance(backend);
			try {
				const ctx = await engineContext(t);
				const recorded = await recordWebhookEvent(ctx, {
					provider: "fake",
					deliveryId: "evt_lease",
					events: [],
					payload: { id: "evt_lease" },
				});
				if (recorded.outcome === "infra-error") throw recorded.error;
				const stale = await claimWebhookEvent(ctx, recorded.row);
				if (!stale) throw new Error("first claim failed");
				// The first worker stalls past its lease.
				await ctx.context.adapter.update({
					model: WEBHOOK_EVENT_MODEL,
					where: [{ field: "id", value: stale.id }],
					update: { processingUntil: new Date(Date.now() - 1000) },
				});
				const lapsed = await ctx.context.adapter.findOne<StoredWebhookEvent>({
					model: WEBHOOK_EVENT_MODEL,
					where: [{ field: "id", value: stale.id }],
				});
				if (!lapsed) throw new Error("row vanished");
				const fresh = await claimWebhookEvent(ctx, lapsed);
				expect(fresh).not.toBeNull();
				await expect(markWebhookEventProcessed(ctx, stale)).rejects.toThrow(/lease was lost/);
				if (fresh) await markWebhookEventProcessed(ctx, fresh);
				const final = await ctx.context.adapter.findOne<StoredWebhookEvent>({
					model: WEBHOOK_EVENT_MODEL,
					where: [{ field: "id", value: stale.id }],
				});
				expect(final).toMatchObject({ status: "processed", attempts: 2 });
			} finally {
				await close();
			}
		});

		it("never lets a copy read before a renewal take over the renewed lease", async () => {
			const { t, close } = await sqlInstance(backend);
			try {
				const ctx = await engineContext(t);
				const recorded = await recordWebhookEvent(ctx, {
					provider: "fake",
					deliveryId: "evt_renewed",
					events: [],
					payload: { id: "evt_renewed" },
				});
				if (recorded.outcome === "infra-error") throw recorded.error;
				const holder = await claimWebhookEvent(ctx, recorded.row);
				if (!holder) throw new Error("first claim failed");
				// A delayed worker's copy shows a deadline that has passed; the holder has renewed since.
				const copy = { ...holder, processingUntil: new Date(Date.now() - 1000) };
				await ctx.context.adapter.update({
					model: WEBHOOK_EVENT_MODEL,
					where: [{ field: "id", value: holder.id }],
					update: { processingUntil: new Date(Date.now() + 60_000) },
				});
				expect(await claimWebhookEvent(ctx, copy)).toBeNull();
				await markWebhookEventProcessed(ctx, holder);
				const final = await ctx.context.adapter.findOne<StoredWebhookEvent>({
					model: WEBHOOK_EVENT_MODEL,
					where: [{ field: "id", value: holder.id }],
				});
				expect(final).toMatchObject({ status: "processed", attempts: 1 });
			} finally {
				await close();
			}
		});

		it("dispatches one refund for concurrent retries and answers each with the winner's result", async () => {
			const { t, close } = await sqlInstance(backend);
			try {
				const started = await t.startCheckout({ orderReferenceId: "refund-race" });
				const id = String(started.body.providerOrderId);
				t.gateway.pay(id);
				await t.http("GET", t.returnUrl());
				const send = () =>
					t.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
						body: { totalAmount: { amount: "30.00", currency: "SAR" }, merchantRefundId: "r-1" },
						headers: t.adminHeaders,
					});
				const results = await Promise.all([send(), send(), send()]);
				expect(t.gateway.callsOf("refund")).toHaveLength(1);
				const succeeded = results.filter((res) => res.status === 200);
				expect(succeeded.length).toBeGreaterThanOrEqual(1);
				for (const res of succeeded) expect(res.body).toEqual(succeeded[0]?.body);
				for (const res of results)
					if (res.status !== 200) expect(res.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
				const replay = await send();
				expect(replay.body).toEqual(succeeded[0]?.body);
				expect(await orderOf(t, "refund-race")).toMatchObject({ refundedAmountMinor: 3000 });
			} finally {
				await close();
			}
		});

		it("replays a lost refund once for concurrent retries", async () => {
			const { t, close } = await sqlInstance(backend, {
				capabilities: { replayableRefundWindowMs: 24 * 3_600_000 },
			});
			try {
				const started = await t.startCheckout({ orderReferenceId: "resend-race" });
				const id = String(started.body.providerOrderId);
				t.gateway.pay(id);
				await t.http("GET", t.returnUrl());
				const send = () =>
					t.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
						body: { totalAmount: { amount: "30.00", currency: "SAR" }, merchantRefundId: "r-1" },
						headers: t.adminHeaders,
					});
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
				const ctx = await t.auth.$context;
				await ctx.adapter.update({
					model: ORDER_MODEL,
					where: [{ field: "id", value: row.id }],
					update: { moneyCommands: JSON.stringify(aged) },
				});
				t.gateway.refundMode = "succeeded";
				const results = await Promise.all([send(), send(), send()]);
				const refunds = t.gateway.order(id).operations.filter((op) => op.kind === "refunded");
				expect(refunds).toHaveLength(1);
				expect(results.some((res) => res.status === 200)).toBe(true);
				for (const res of results) expect([200, 409]).toContain(res.status);
				expect(await orderOf(t, "resend-race")).toMatchObject({ refundedAmountMinor: 3000 });
			} finally {
				await close();
			}
		});
	});
}

describe("races on the memory adapter (reviewer finding 11)", () => {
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
