/**
 * Round 12 engine review: the reviewer's reproductions (ported from round12-review.test.ts, 16 tests,
 * 11 of them failing before the fixes; the five controls, including the 192-schedule generator, are
 * kept unchanged), the live-sandbox findings F9-1, F9-2 and F72P, and the operator exit
 * (`resolve-discrepancy`). Money is in minor units.
 *
 * One expectation changed: B4 ("a later refund alone cannot explain an earlier unlisted total on a
 * lagging collection"). Round 12 tightened what a complete snapshot promises (`PaymentOrderState
 * .incomplete`): it is the provider's record as of one moment and never lists an operation while
 * omitting an older one. The reviewer's final page breaks that promise, so the engine cannot be
 * asked to detect it; the ported test shows the contract-honoring adapter marking such a page
 * incomplete, which keeps the bound.
 */
import { expect, it, vi } from "vitest";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readCallbacks } from "../../src/payments/plugins/journals";
import { readLedger, writeLedger } from "../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../src/payments/plugins/order";
import {
	FakeGateway,
	fakeProvider,
	type Instance,
	makeInstance,
	settledCheckout,
} from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { hasNodeSqlite } from "./_node-sqlite";
import { tapApi } from "./_tap-api";

const sar = (amount: string) => ({ amount, currency: "SAR" as const });
const retry = { merchantRefundId: "retry", totalAmount: sar("20.00") };
const refund = (
	id: string,
	amountMinor: number,
	state: PaymentMoneyOperation["state"] = "succeeded",
): PaymentMoneyOperation => ({ id, kind: "refunded", currency: "SAR", amountMinor, state });
const routes =
	(t: Instance, id: string) =>
	(route: string, body = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${route}`, { headers: t.adminHeaders, body });
const stored = (t: Instance) => t.orderRow() as unknown as OrderRecord;
function fake(t: Instance) {
	const provider = t.providers.fake;
	if (!provider) throw new Error("expected the fake provider");
	return provider;
}
function defined<T>(value: T | undefined, what: string): T {
	if (value === undefined) throw new Error(`expected ${what}`);
	return value;
}

async function tapOrder() {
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
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "r12" })).status).toBe(200);
	const post = routes(t, api.lastId());
	api.show("charge-captured-sar");
	expect((await post("reconcile")).status).toBe(200);
	return { api, t, post };
}

it("Tap does not resend 2.00 after recovery sees 9.00 already refunded on 10.50", async () => {
	const { api, t, post } = await tapOrder();
	const request = { ...retry, totalAmount: sar("2.00") };
	api.onRefund = () => {
		throw new TypeError("request dropped");
	};
	expect((await post("refund", request)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	api.refundOnProvider(9, { merchant: "dashboard" });
	t.ageCommands();
	const offset = api.requests.length;
	// Keep the gateway from moving any more money. Count POSTs actually sent.
	api.onRefund = () => api.json({ errors: [{ code: "1202", description: "Rejected" }] }, 400);
	await post("refund", request);
	const paths = api.requests.slice(offset).map((r) => r.path);
	expect(paths).toContain("/v2/refunds/list");
	expect(paths).not.toContain("/v2/refunds");
});

it.each([
	"listed",
	"failed write",
] as const)("recovery honors the just-read balance (%s)", async (mode) => {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		without: ["findRefund"],
		capabilities: { replayableRefundWindowMs: 86_400_000 },
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const { providerOrderId: id } = await settledCheckout(t);
	const post = routes(t, id);
	gateway.refundMode = "dropped";
	expect((await post("refund", retry)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.ageCommands();
	const adapter = (await t.context()).context.adapter;
	const write = vi.spyOn(adapter, "incrementOne");
	if (mode === "listed") gateway.order(id).operations.push(refund("dashboard", 9000));
	else {
		gateway.snapshotOverrides.push((s) => ({
			...s,
			incomplete: "unavailable",
			refundedAmountMinor: 9000,
		}));
		write.mockRejectedValueOnce(new Error("database temporarily busy"));
	}
	try {
		await post("refund", retry);
		if (mode === "failed write")
			expect(write.mock.calls[0]?.[0].set).toHaveProperty("appliedOperations");
		expect(gateway.callsOf("refund")).toHaveLength(1);
	} finally {
		write.mockRestore();
	}
});

it("preserves a status-only read's reported reversal when an explicit smaller reversal arrives later", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = routes(t, id);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		status: "voided",
		voidedAmountMinor: 9000,
		incomplete: "missing reversals",
	}));
	expect((await post("reconcile")).status).toBe(200);
	expect(refundableMinor(stored(t))).toBe(0);
	t.gateway
		.order(id)
		.operations.push({ kind: "voided", id: "listed", amountMinor: 2000, currency: "SAR" });
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		status: "voided",
		voidedAmountMinor: 2000,
		incomplete: "older page",
	}));
	expect((await post("reconcile")).status).toBe(200);
	expect(refundableMinor(stored(t))).toBeLessThanOrEqual(1000);
});

it("resolving a final amount also considers a larger request retained only on the block", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = routes(t, id),
		ops = t.gateway.order(id).operations;
	ops.push(refund("partial", 500));
	expect((await post("reconcile")).status).toBe(200);
	ops.splice(-1, 1, refund("partial", 3000, "pending"), refund("other", 9000));
	expect((await post("reconcile")).status).toBe(409);
	ops.splice(-2, 1, refund("partial", 500));
	expect((await post("reconcile")).status).toBe(409);
	expect(
		(await post("resolve-refund", { refundId: "partial", settledAmount: sar("5.00") })).status,
	).toBe(200);
	expect((await post("reconcile")).status).toBe(200);
	expect([readLedger(stored(t).appliedOperations).discrepancy, refundableMinor(stored(t))]).toEqual(
		[undefined, 500],
	);
});

it("a rejected incomplete snapshot keeps its missing money across block clearance", async () => {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, { without: ["fetchRefund"] });
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const { providerOrderId: id } = await settledCheckout(t);
	const post = routes(t, id),
		ops = gateway.order(id).operations;
	ops.push(refund("old", 9500, "pending"));
	expect((await post("reconcile")).status).toBe(200);
	// Old has failed at the provider. This partial page omits old and the successful 8,500.
	ops.splice(
		-1,
		1,
		refund("old", 9500, "failed"),
		refund("hidden", 8500),
		refund("new", 1500, "pending"),
	);
	gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((o) => o.id !== "old" && o.id !== "hidden") ?? [],
		refundedAmountMinor: 8500,
		incomplete: "missing refund page",
	}));
	expect((await post("reconcile")).status).toBe(409);
	ops.splice(-1, 1, refund("new", 1500, "failed"));
	gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 0,
		operations: s.operations?.filter((o) => o.id !== "hidden") ?? [],
	}));
	expect((await post("reconcile")).status).toBe(200);
	expect(refundableMinor(stored(t))).toBeLessThanOrEqual(1500);
});

it("conserves callback deltas and reservations across all orderings and write cuts", async () => {
	const t = await makeInstance();
	await settledCheckout(t);
	const base = stored(t);
	const facts: OrderFact[] = [
		{ kind: "refund", id: "partial", amountMinor: 2400, state: "pending", currency: "SAR" },
		{ kind: "refund", id: "partial", amountMinor: 700, state: "succeeded", currency: "SAR" },
		{ kind: "voided", id: "v", amountMinor: 9500 },
		// Round 13: money a read reported beyond what it listed, held by a block.
		{ kind: "unexplained", refundedMinor: 800, voidedMinor: 0, reason: "unlisted refunds" },
	];
	let runs = 0,
		negative = 0;
	for (let rank = 0; rank < 24; rank++) {
		let n = rank;
		const pool = [...facts],
			ordered: OrderFact[] = [];
		while (pool.length) {
			const divisor = pool.length;
			ordered.push(defined(pool.splice(n % divisor, 1)[0], "a fact"));
			n = Math.floor(n / divisor);
		}
		for (let cuts = 0; cuts < 8; cuts++) {
			let row = { ...base },
				batch: OrderFact[] = [];
			for (const [i, fact] of ordered.entries()) {
				batch.push(fact);
				if (i !== 3 && !(cuts & (1 << i))) continue;
				const reduce = (r: OrderRecord) =>
					reduceFacts(r, { id: "fake" }, batch, {
						owes: () => true,
						logger: { warn() {} },
						now: new Date(0),
					});
				const alreadyOwed = readCallbacks(row.callbacks).owed.length;
				row = { ...row, ...reduce(row).patch };
				expect(reduce(row).patch).toBeNull();
				const {
					refundedAmountMinor: f,
					voidedAmountMinor: v = 0,
					pendingRefundAmountMinor: p = 0,
				} = row;
				expect(Math.min(f, v ?? 0, p ?? 0, refundableMinor(row))).toBeGreaterThanOrEqual(0);
				expect(f + (p ?? 0) + (v ?? 0)).toBeLessThanOrEqual(10000);
				const callbacks = readCallbacks(row.callbacks).owed;
				expect(new Set(callbacks.map((e) => e.id)).size).toBe(callbacks.length);
				for (const e of callbacks.slice(alreadyOwed))
					expect(e.totals).toEqual({
						capturedAmountMinor: 10000,
						refundedAmountMinor: f,
						voidedAmountMinor: v ?? 0,
					});
				for (const [type, total] of [
					["refunded", f],
					["voided", v ?? 0],
				] as const)
					expect(
						callbacks.reduce((sum, e) => sum + (e.type === type ? (e.amountMinor ?? 0) : 0), 0),
					).toBe(total);
				if (callbacks.some((e) => e.type === "voided" && (e.amountMinor ?? 0) < 0)) negative++;
				batch = [];
			}
			expect([
				row.refundedAmountMinor,
				row.pendingRefundAmountMinor,
				row.voidedAmountMinor,
				refundableMinor(row),
			]).toEqual([700, 1700, 7600, 0]);
			runs++;
		}
	}
	expect(runs).toBe(192);
	expect(negative).toBeGreaterThan(0);
});

it("Tap keeps an observed dashboard refund accounted for after a valid replay succeeds", async () => {
	const { api, t, post } = await tapOrder();
	const request = { ...retry, totalAmount: sar("2.00") };
	api.onRefund = () => {
		throw new TypeError("request dropped");
	};
	expect((await post("refund", request)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	api.refundOnProvider(3, { merchant: "dashboard" });
	t.ageCommands();
	api.onRefund = null;
	expect((await post("refund", request)).status).toBe(200);
	expect(api.refunds.size).toBe(2);
	expect({
		booked: stored(t).refundedAmountMinor,
		scheduled: !!stored(t).nextReconcileAt,
	}).toSatisfy((s: { booked: number; scheduled: boolean }) => s.booked === 500 || s.scheduled);
});

it("a slow Tap read started before confirmation cannot provide the later freshness check", async () => {
	const { api, t, post } = await tapOrder();
	api.refundOnProvider(3);
	api.patch((charge) => {
		delete charge.refunds;
	});
	const list = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new Error("outage"))
		.mockResolvedValue({ refunds: [], has_more: false });
	expect((await post("reconcile")).status).toBe(200);
	expect(readLedger(stored(t).appliedOperations).incompleteRead).toBeDefined();
	let captured!: () => void, deliver!: () => void;
	const ready = new Promise<void>((resolve) => {
		captured = resolve;
	});
	const hold = new Promise<void>((resolve) => {
		deliver = resolve;
	});
	const read = api.provider.fetchOrder.bind(api.provider);
	const fetch = vi.spyOn(api.provider, "fetchOrder").mockImplementationOnce(async (...args) => {
		const older = await read(...args);
		captured();
		await hold;
		return older;
	});
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const slow = post("reconcile");
		await ready;
		expect((await post("reconcile")).status).toBe(200);
		expect(readLedger(stored(t).appliedOperations).incompleteRead?.confirmedAt).toBeDefined();
		list.mockRestore();
		vi.setSystemTime(Date.now() + 360_000);
		deliver();
		expect((await slow).status).toBe(200);
		expect([stored(t).refundedAmountMinor, !!stored(t).nextReconcileAt]).toEqual([0, true]);
	} finally {
		deliver();
		vi.useRealTimers();
		fetch.mockRestore();
		list.mockRestore();
	}
});

it("a later refund alone cannot explain an earlier unlisted total on a lagging collection", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = routes(t, id);
	const ops = t.gateway.order(id).operations;
	const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
	ops.push({ ...refund("earlier-dashboard", 3000), createdAt: at(-60_000) });
	const lagging = (incomplete?: string) =>
		t.gateway.snapshotOverrides.push((s) => ({
			...s,
			operations: s.operations?.filter((o) => o.id !== "earlier-dashboard") ?? [],
			refundedAmountMinor: (s.refundedAmountMinor ?? 0) - 3000,
			...(incomplete ? { incomplete } : {}),
		}));
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((o) => o.id !== "earlier-dashboard") ?? [],
		refundedAmountMinor: 3000,
		incomplete: "dashboard refund not indexed",
	}));
	expect((await post("reconcile")).status).toBe(200);
	// Round 13: the unlisted 3,000 is held by a block, and refunds wait for it.
	const held = readLedger(stored(t).appliedOperations).discrepancy;
	expect(held?.unexplained?.refunds?.requiredMinor).toBe(3000);
	expect(
		(await post("refund", { merchantRefundId: "later", totalAmount: sar("30.00") })).body.code,
	).toBe("PROVIDER_DISCREPANCY");
	expect(refundableMinor(stored(t))).toBe(7000);
	// A later dashboard refund of the same amount, created after the hold rose, is indexed first and a
	// page that claims to be complete lists only it. It cannot be the money behind the hold.
	ops.push({ ...refund("later-dashboard", 3000), createdAt: at(60_000) });
	lagging();
	expect((await post("reconcile")).status).toBe(200);
	expect(readLedger(stored(t).appliedOperations).discrepancy?.generation).toBe(held?.generation);
	expect(refundableMinor(stored(t))).toBeLessThanOrEqual(4000);
	// Once the index catches up, a complete page lists both refunds. Round 14 (decision 2): that read
	// still does not clear the hold on its own; the operator checks the provider and lifts it.
	expect((await post("reconcile")).status).toBe(200);
	const standing = readLedger(stored(t).appliedOperations).discrepancy;
	expect(standing?.unexplained?.refunds?.requiredMinor).toBe(3000);
	expect(
		(
			await post("resolve-discrepancy", {
				generation: standing?.generation,
				reason: "both dashboard refunds confirmed",
			})
		).status,
	).toBe(200);
	expect([readLedger(stored(t).appliedOperations).discrepancy, refundableMinor(stored(t))]).toEqual(
		[undefined, 4000],
	);
});

it.each([
	true,
	false,
])("reference attribution and named holds under multipleRefunds=%s", async (multipleRefunds) => {
	for (const refundsCarryRequestKey of [true, false]) {
		const gateway = new FakeGateway();
		const provider = fakeProvider("fake", gateway, {
			capabilities: { multipleRefunds, refundsCarryRequestKey },
		});
		const t = await makeInstance({ gateway, providers: { fake: provider } });
		const { providerOrderId: id } = await settledCheckout(t);
		const post = routes(t, id),
			ops = gateway.order(id).operations;
		gateway.refundMode = "dropped";
		const lost = await post("refund", retry);
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		ops.push({ ...refund("dashboard", 2000), reference: "retry" });
		expect((await post("reconcile")).status).toBe(200);
		expect(refundableMinor(stored(t))).toBe(
			multipleRefunds || refundsCarryRequestKey ? 6000 : 8000,
		);
		t.ageCommands();
		const decision = await post("resolve-command", {
			commandId: lost.body.commandId,
			outcome: "applied",
			refundId: "dashboard",
		});
		expect(decision.status).toBe(200);
		expect(refundableMinor(stored(t))).toBe(refundsCarryRequestKey ? 6000 : 8000);
	}
});

it.skipIf(!hasNodeSqlite)(
	"a clearing pass cannot reinstate an operator decision corrected after it planned",
	async () => {
		const { deferred } = await import("./_harness");
		const { DatabaseSync } = await import("node:sqlite");
		const { getMigrations } = await import("better-auth/db/migration");
		const { gccPayments } = await import("../../src/payments/plugin");
		const { admin } = await import("../../src/payments/plugins/admin");
		const database = new DatabaseSync(":memory:");
		try {
			const gateway = new FakeGateway();
			const providers = { fake: fakeProvider("fake", gateway) };
			await (
				await getMigrations({
					database,
					plugins: [gccPayments({ providers, use: [admin({ isAuthorized: () => true })] })],
				})
			).runMigrations();
			const t = await makeInstance({ auth: { database }, gateway, providers });
			const { providerOrderId: id } = await settledCheckout(t);
			const post = routes(t, id),
				ops = t.gateway.order(id).operations;
			const provider = fake(t);
			ops.push(refund("old", 9800, "pending"), refund("partial", 3000, "pending"));
			expect((await post("reconcile")).status).toBe(409);
			ops.splice(-1, 1, refund("partial", 500));
			expect((await post("reconcile")).status).toBe(409);
			const decide = (value: string) =>
				post("resolve-refund", { refundId: "partial", settledAmount: sar(value) });
			const read = provider.fetchOrder.bind(provider);
			const spy = vi
				.spyOn(provider, "fetchOrder")
				.mockRejectedValueOnce(new Error("follow-up offline"));
			expect((await decide("9.00")).status).toBe(200);
			ops.splice(-2, 2, refund("old", 9800, "failed"), refund("partial", 900));
			const planned = deferred(),
				resume = deferred();
			spy.mockImplementationOnce(async (...args) => {
				const snapshot = await read(...args);
				planned.resolve();
				await resume.promise;
				return snapshot;
			});
			const clearing = post("reconcile");
			try {
				await planned.promise;
				spy.mockRejectedValueOnce(new Error("follow-up offline"));
				const corrected = await decide("5.00");
				expect([corrected.status, corrected.body.previousSettledAmountMinor]).toEqual([200, 900]);
			} finally {
				resume.resolve();
			}
			await clearing;
			spy.mockRestore();
			const row = await (await t.context()).context.adapter.findOne<OrderRecord>({
				model: "gccPaymentOrder",
				where: [{ field: "providerOrderId", value: id }],
			});
			if (!row) throw new Error("Missing SQLite order");
			const ledger = readLedger(row.appliedOperations);
			expect({
				available: refundableMinor(row),
				blocked: !!ledger.discrepancy,
				entries: Object.values(ledger.entries),
			}).toSatisfy(
				(s: { available: number; blocked: boolean }) => s.blocked || s.available <= 7000,
			);
		} finally {
			database.close();
		}
	},
);

it("a cancel verification that finds a paid order with partial discovery schedules its next read", async () => {
	const t = await makeInstance();
	const create = await t.startCheckout();
	const id = String(create.body.providerOrderId),
		post = routes(t, id);
	fake(t).cancelCheckout = async () => {
		t.gateway.pay(id);
		return { providerOrderId: id, status: "fully_captured", raw: {} };
	};
	t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "refund list timed out" }));
	expect((await post("cancel")).status).toBe(200);
	expect(stored(t).capturedAmountMinor).toBe(10000);
	expect(readLedger(stored(t).appliedOperations).incompleteRead).toBeDefined();
});

it("replaying a lost cancel after capture sends no second cancel", async () => {
	const t = await makeInstance();
	const create = await t.startCheckout();
	const id = String(create.body.providerOrderId),
		post = routes(t, id);
	const send = vi
		.spyOn(fake(t), "cancelCheckout")
		.mockRejectedValueOnce(new Error("connection lost"));
	expect((await post("cancel")).body.code).toBe("CANCEL_OUTCOME_UNKNOWN");
	t.ageCommands();
	t.gateway.pay(id);
	expect((await post("reconcile")).status).toBe(200);
	await post("cancel");
	expect(send).toHaveBeenCalledTimes(1);
});

it("only zero or a whole request can rebut list-only success, and neither can rebut detail success", async () => {
	const { readCoversRefund } = await import("../../src/payments/plugins/discrepancy");
	for (const amount of [0, 100, 500, 2500, 3000]) {
		const failed = refund("partial", amount, "failed");
		const success = {
			state: "succeeded" as const,
			amountMinor: 500,
			open: { state: "pending" as const, amountMinor: 3000 },
		};
		expect(readCoversRefund(failed, { list: success })).toBe(amount === 0 || amount === 3000);
		expect(readCoversRefund(failed, { detail: success })).toBe(false);
	}
});

// ---------------------------------------------------------------------------------------------
// Live findings and the operator exit

const exit = (t: Instance, id: string, body: Record<string, unknown>) =>
	t.http("POST", `/gcc-payments/admin/orders/${id}/resolve-discrepancy`, {
		headers: t.adminHeaders,
		body,
	});
const block = (t: Instance) => readLedger(stored(t).appliedOperations).discrepancy;

/**
 * F9-1's shape on the fake gateway: refund `x` once read above what the capture allows beside the
 * other refunds, so the block retains an impossible success for it. `real` is x's actual amount.
 */
async function impossibleRetainedSuccess(real: number) {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = routes(t, id),
		ops = t.gateway.order(id).operations;
	ops.push(refund("x", real), refund("a", 3000), refund("b", 2000), refund("c", 1000));
	ops.push(refund("d", 1000));
	// A corrupt read: x's own record and the order's list both say 10,000.
	const corrupt = (o: PaymentMoneyOperation) => (o.id === "x" ? { ...o, amountMinor: 10000 } : o);
	t.gateway.snapshotOverrides.push((s) => {
		const operations = (s.operations ?? []).map(corrupt);
		return { ...s, operations, refundedAmountMinor: s.refundedAmountMinor - real + 10000 };
	});
	const provider = fake(t);
	const read = defined(provider.fetchRefund, "fetchRefund").bind(provider);
	vi.spyOn(provider, "fetchRefund").mockImplementationOnce(async (...args) =>
		corrupt(await read(...args)),
	);
	expect((await t.webhook({ type: "refund", orderId: id, refundId: "x" })).status).not.toBe(200);
	expect(block(t)?.refundEvidence?.x).toEqual({
		detail: { state: "succeeded", amountMinor: 10000 },
		list: { state: "succeeded", amountMinor: 10000 },
	});
	return { t, id, post, ops };
}

it("F9-1: a retained success above the capture is covered by a read of what the capture can hold", async () => {
	// x really settled 3,000: the other refunds verified in the pass leave exactly that.
	const { t, post } = await impossibleRetainedSuccess(3000);
	expect((await post("reconcile")).status).toBe(200);
	expect([block(t), stored(t).refundedAmountMinor, refundableMinor(stored(t))]).toEqual([
		undefined,
		10000,
		0,
	]);
});

it("F9-1: below the capacity the block stands until an operator lifts it, with an audit", async () => {
	// x really settled 2,000. The other refunds leave 3,000, so a read of 2,000 could be an older
	// record of a refund that took all of it: the cap alone does not clear (see the report).
	const { t, id, post } = await impossibleRetainedSuccess(2000);
	expect((await post("reconcile")).status).toBe(200);
	expect((await post("reconcile")).status).toBe(200);
	const generation = block(t)?.generation;
	expect(generation).toEqual(expect.any(String));
	expect((await post("refund", retry)).body.code).toBe("PROVIDER_DISCREPANCY");
	// Support confirms the real amounts; the operator lifts the block.
	const lifted = await exit(t, id, { generation, reason: "Provider support confirmed x is 20.00" });
	expect(lifted.status, JSON.stringify(lifted.body)).toBe(200);
	expect(lifted.body.resolution).toMatchObject({
		generation,
		reason: "Provider support confirmed x is 20.00",
		refunds: [
			{
				refundId: "x",
				retained: {
					detail: { state: "succeeded", amountMinor: 10000 },
					list: { state: "succeeded", amountMinor: 10000 },
				},
				read: { state: "succeeded", amountMinor: 2000 },
			},
		],
		voids: [],
	});
	expect(block(t)).toBeUndefined();
	expect([stored(t).refundedAmountMinor, refundableMinor(stored(t))]).toEqual([9000, 1000]);
	const order = (lifted.body.order as { discrepancyResolutions: unknown[] }).discrepancyResolutions;
	expect(order).toHaveLength(1);
	// The audit persists on the order, and repeating the call finds no block.
	expect(readLedger(stored(t).appliedOperations).discrepancyResolutions).toHaveLength(1);
	expect((await exit(t, id, { generation, reason: "again" })).body.code).toBe(
		"DISCREPANCY_NOT_FOUND",
	);
	expect((await post("refund", { ...retry, totalAmount: sar("10.00") })).status).toBe(200);
});

it("the operator exit keeps every open request the block retained and moves no money", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = routes(t, id),
		ops = t.gateway.order(id).operations;
	ops.push(refund("x", 2000), refund("a", 3000), refund("p", 3000, "pending"));
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: (s.operations ?? []).map((o) => (o.id === "x" ? { ...o, amountMinor: 10000 } : o)),
		refundedAmountMinor: 13000,
	}));
	expect((await post("reconcile")).status).toBe(409);
	// p's record now answers an older, smaller request: a valid read that covers nothing retained.
	ops.splice(-1, 1, refund("p", 1000, "pending"));
	expect((await post("reconcile")).status).toBe(200);
	const generation = block(t)?.generation;
	expect(generation).toEqual(expect.any(String));
	const lifted = await exit(t, id, { generation, reason: "x confirmed at 20.00" });
	expect(lifted.status, JSON.stringify(lifted.body)).toBe(200);
	expect(
		(lifted.body.resolution as { refunds: Array<{ refundId: string }> }).refunds.map(
			(r) => r.refundId,
		),
	).toEqual(["p", "x"]);
	// p keeps its 3,000 reserved; only what the reads show is booked.
	expect([
		stored(t).refundedAmountMinor,
		stored(t).pendingRefundAmountMinor,
		refundableMinor(stored(t)),
	]).toEqual([5000, 3000, 2000]);
});

it("the operator exit answers 404 without a block and 409 for a stale generation or an unusable read", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = routes(t, id),
		ops = t.gateway.order(id).operations;
	expect((await exit(t, id, { generation: "none", reason: "r" })).status).toBe(404);
	ops.push(refund("x", 11000));
	expect((await post("reconcile")).status).toBe(409);
	const generation = String(block(t)?.generation);
	const stale = await exit(t, id, { generation: "older", reason: "r" });
	expect([stale.status, stale.body.code]).toEqual([409, "DISCREPANCY_CHANGED"]);
	// The fresh read is incomplete: nothing it omits can be audited.
	ops.splice(-1, 1, refund("x", 4000));
	t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "refund page unavailable" }));
	const partial = await exit(t, id, { generation, reason: "r" });
	expect([partial.status, partial.body.code]).toEqual([409, "DISCREPANCY_UNRESOLVED"]);
	// The fresh read still does not add up: it raises a newer block and lifts nothing.
	ops.splice(-1, 1, refund("x", 12000));
	const inconsistent = await exit(t, id, { generation, reason: "r" });
	expect([inconsistent.status, inconsistent.body.code]).toEqual([409, "DISCREPANCY_UNRESOLVED"]);
	expect(block(t)?.generation).not.toBe(generation);
	// A required refund that cannot be read keeps the block too. Changed in the F11-1 fix (live round
	// 11): the order books x settled (4,000, from the partial read's listed operation), and the
	// complete read no longer shows it, so that pass also raises the unshown-refund hold under a newer
	// generation (409 DISCREPANCY_CHANGED). Against that generation x still cannot be verified.
	const newer = String(block(t)?.generation);
	ops.splice(-1, 1);
	const moved = await exit(t, id, { generation: newer, reason: "r" });
	expect([moved.status, moved.body.code]).toEqual([409, "DISCREPANCY_CHANGED"]);
	expect(block(t)?.unshown?.refundIds).toEqual(["x"]);
	const unread = await exit(t, id, { generation: String(block(t)?.generation), reason: "r" });
	expect([unread.status, unread.body.code]).toEqual([409, "DISCREPANCY_UNRESOLVED"]);
	expect(unread.body.message).toMatch(/could not verify x/);
	expect(readLedger(stored(t).appliedOperations).discrepancyResolutions).toBeUndefined();
	// Buyers and missing reasons are refused before anything is read.
	const buyer = await t.http("POST", `/gcc-payments/admin/orders/${id}/resolve-discrepancy`, {
		headers: t.user,
		body: { generation: newer, reason: "r" },
	});
	expect(buyer.status).toBe(403);
	expect((await exit(t, id, { generation: newer, reason: "  " })).status).toBe(400);
});

it("F72P: a Moyasar block on an impossible refunded amount stays until the operator lifts it", async () => {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.00", currency: "SAR" as const },
				description: "Order",
			}),
		},
	});
	expect(
		(await t.startCheckout({ provider: "moyasar", orderReferenceId: "r12-f72p" })).status,
	).toBe(200);
	const id = api.lastId();
	const post = routes(t, id);
	api.show("invoice-paid");
	expect((await post("reconcile")).status).toBe(200);
	// One corrupt read: refunded above the payment on a payment nothing refunded.
	api.patch((invoice) => {
		for (const payment of invoice.payments as Array<Record<string, unknown>>)
			payment.refunded = 1200;
	});
	expect((await post("reconcile")).status).not.toBe(200);
	const generation = block(t)?.generation;
	const [refundId] = block(t)?.refundIds ?? [];
	expect(block(t)?.refundEvidence?.[String(refundId)]).toEqual({
		list: { state: "succeeded", amountMinor: 1200 },
	});
	// Honest reads: a paid payment with nothing refunded answers its refund `unknown`/0 (it may still
	// land). The cap lowers the retained 1,200 to the payment's 1,000, which that read does not show.
	api.show("invoice-paid");
	expect((await post("reconcile")).status).toBe(200);
	expect((await post("reconcile")).status).toBe(200);
	expect(block(t)?.generation).toBe(generation);
	const lifted = await exit(t, id, { generation, reason: "Moyasar confirmed no refund" });
	expect(lifted.status, JSON.stringify(lifted.body)).toBe(200);
	expect(lifted.body.resolution).toMatchObject({
		refunds: [
			{
				refundId,
				retained: { list: { state: "succeeded", amountMinor: 1200 } },
				read: { state: "unknown", amountMinor: 0 },
			},
		],
	});
	expect([block(t), refundableMinor(stored(t))]).toEqual([undefined, 1000]);
});

it("F9-2: a cancel retried inside its grace under a block answers the block with its commandId", async () => {
	const t = await makeInstance();
	const create = await t.startCheckout();
	const id = String(create.body.providerOrderId),
		post = routes(t, id);
	t.gateway.snapshotOverrides.push((s) => ({ ...s, capturedAmountMinor: 20000 }));
	expect((await post("reconcile")).status).toBe(409);
	expect(block(t)).toBeDefined();
	t.gateway.fetchFailure = new Error("invoice read dropped");
	const first = await post("cancel", { reason: "e2e cancel under a block" });
	expect([first.status, first.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
	const again = await post("cancel", { reason: "e2e cancel under a block" });
	expect([again.status, again.body.code, again.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		first.body.commandId,
	]);
	expect(t.gateway.callsOf("cancelCheckout")).toHaveLength(1);
	// After the grace a cancel moves no money, so it may be sent again whatever the block.
	t.gateway.fetchFailure = null;
	t.ageCommands();
	const later = await post("cancel", { reason: "e2e cancel under a block" });
	expect(t.gateway.callsOf("cancelCheckout")).toHaveLength(2);
	expect(later.status).not.toBe(500);
});

it("stores operator resolutions canonically and refuses malformed ones", () => {
	const resolution = {
		id: "call-1",
		generation: "g1",
		blockReason: "refunds would exceed the money captured",
		reason: "confirmed",
		actor: "admin-user",
		resolvedAt: "2026-12-03T00:00:00.000Z",
		refunds: [
			{
				id: "x",
				retained: { list: { state: "succeeded" as const, amountMinor: 1200 } },
				read: { state: "unknown" as const, amountMinor: 0 },
			},
		],
	};
	const json = writeLedger({ entries: {}, discrepancyResolutions: [resolution] });
	expect(readLedger(json).discrepancyResolutions).toEqual([resolution]);
	for (const broken of [
		{ ...resolution, reason: "" },
		{ ...resolution, generation: undefined },
		{
			...resolution,
			refunds: [{ ...resolution.refunds[0], read: { state: "lost", amountMinor: 0 } }],
		},
		{ ...resolution, voids: [{ id: "v", retainedMinor: -1, readMinor: 0 }] },
		// Round 13: every resolution names its call and the admin who made it.
		{ ...resolution, actor: undefined },
		{ ...resolution, id: "" },
		{ ...resolution, covered: false },
		{ ...resolution, unexplained: { refunds: { requiredMinor: 100 } } },
	])
		expect(() =>
			readLedger(JSON.stringify({ entries: {}, discrepancyResolutions: [broken] })),
		).toThrow(/invalid money ledger/);
	expect(() => readLedger(JSON.stringify({ entries: {}, discrepancyResolutions: [] }))).toThrow(
		/invalid money ledger/,
	);
});
