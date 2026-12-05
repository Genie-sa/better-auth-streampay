import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation, PaymentOrderDiscrepancy } from "../../src/payments/core/types";
import { readLedger } from "../../src/payments/plugins/ledger";
import { type OrderRecord, refundableMinor } from "../../src/payments/plugins/order";
import { reconcileOrder } from "../../src/payments/plugins/reconcile";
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

const amount = (value: string) => ({ amount: value, currency: "SAR" });
const op = (
	id: string,
	n: number,
	state: PaymentMoneyOperation["state"] = "succeeded",
): PaymentMoneyOperation => ({ id, kind: "refunded", state, currency: "SAR", amountMinor: n });
function fake(t: Instance) {
	const provider = t.providers.fake;
	if (!provider) throw new Error("expected the fake provider");
	return provider;
}
function admin(t: Instance, id: string) {
	return (route: string, body = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${route}`, { headers: t.adminHeaders, body });
}
async function fixture(t: Instance) {
	const { providerOrderId: id, orderReferenceId: ref } = await settledCheckout(t);
	const post = admin(t, id);
	const row = () => t.orderRow(ref) as unknown as OrderRecord;
	return {
		id,
		ref,
		post,
		row,
		ledger: () => readLedger(row().appliedOperations),
		ops: t.gateway.order(id).operations,
	};
}
async function tapOrder() {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Order",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "r11-tap" })).status).toBe(
		200,
	);
	const id = api.lastId();
	return { api, t, id, post: admin(t, id), row: () => t.orderRow() as unknown as OrderRecord };
}

it("Tap books a failed pending refund after its named read raced the initial capture", async () => {
	const { t, api, id, row, post } = await tapOrder();
	api.show("charge-initiated-sar");
	const fetch = api.provider.fetchOrder.bind(api.provider);
	const refund = api.refundOnProvider(9);
	const native = String(refund.id);
	api.refunds.delete(native);
	// The charge GET precedes capture. The webhook's named refund GET follows it.
	vi.spyOn(api.provider, "fetchOrder").mockImplementationOnce(async (...args) => {
		const old = await fetch(...args);
		api.show("charge-captured-sar");
		refund.status = "PENDING";
		api.refunds.set(native, refund);
		return old;
	});
	const ctx = await t.context();
	await expect(
		reconcileOrder(ctx, { callbacks: undefined }, api.provider, row(), id, { refundIds: [native] }),
	).rejects.toThrow(/exceed/);
	expect(readLedger(row().appliedOperations).discrepancy?.refundEvidence?.[native]?.detail).toEqual(
		{ state: "pending", amountMinor: 900 },
	);
	refund.status = "FAILED";
	expect((await post("reconcile")).status).toBe(200);
	expect([readLedger(row().appliedOperations).discrepancy, refundableMinor(row())]).toEqual([
		undefined,
		1050,
	]);
});

it("Tap keeps discovery scheduled when its refund list recovers before the new refund is visible", async () => {
	const { t, api, row, post } = await tapOrder();
	api.show("charge-captured-sar");
	const native = api.refundOnProvider(9);
	api.patch((charge) => {
		delete charge.refunds;
	});
	const list = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new Error("list unavailable"))
		.mockResolvedValueOnce({ refunds: [], has_more: false });
	await post("reconcile");
	expect(readLedger(row().appliedOperations).incompleteRead).toBeDefined();
	const sweep = () => {
		t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
		return t.sweep();
	};
	await sweep();
	list.mockRestore();
	expect(api.refunds.get(String(native.id))?.status).toBe("REFUNDED");
	expect({ booked: row().refundedAmountMinor, scheduled: row().nextReconcileAt != null }).toSatisfy(
		(s: { booked: number; scheduled: boolean }) => s.booked === 900 || s.scheduled,
	);
});

it("a stale internally complete read cannot spend the refund amount missing from a preceding incomplete page", async () => {
	const t = await makeInstance();
	const { post, row, ops } = await fixture(t);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 9000,
		incomplete: "page unavailable",
	}));
	await post("reconcile");
	expect(refundableMinor(row())).toBe(1000);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 0,
		incomplete: "still incomplete",
	}));
	await post("reconcile");
	expect(refundableMinor(row())).toBe(1000);
	// The provider has the dashboard refund. Its next snapshot is an older, complete projection.
	ops.push(op("dashboard", 9000));
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((x) => x.kind !== "refunded") ?? [],
		refundedAmountMinor: 0,
		status: "fully_captured",
	}));
	await post("reconcile");
	await post("refund", { merchantRefundId: "extra", totalAmount: amount("20.00") });
	expect(t.gateway.callsOf("refund")).toHaveLength(0);
});

it("a rejected partial success keeps the larger request from the preceding rejected read", async () => {
	const t = await makeInstance();
	const { post, row, ops, ledger } = await fixture(t);
	ops.push(op("other", 9800, "pending"), op("x", 3000, "pending"));
	expect((await post("reconcile")).status).toBe(409);
	expect(ledger().discrepancy?.refundEvidence?.x?.detail?.amountMinor).toBe(3000);
	ops[ops.length - 1] = op("x", 500);
	expect((await post("reconcile")).status).toBe(409);
	ops[ops.length - 2] = op("other", 9800, "failed");
	await post("reconcile");
	expect({ blocked: !!ledger().discrepancy, available: refundableMinor(row()) }).toSatisfy(
		(s: { blocked: boolean; available: number }) => s.blocked || s.available <= 7000,
	);
});

it("a failure that cannot settle the original open amount does not clear its reserve", async () => {
	const t = await makeInstance();
	const { post, row, ops, ledger } = await fixture(t);
	ops.push(op("other", 8000, "pending"), op("x", 3000, "pending"));
	expect((await post("reconcile")).status).toBe(409);
	ops.splice(-2, 2, op("other", 8000, "failed"), op("x", 100, "failed"));
	await post("reconcile");
	expect(!!ledger().discrepancy || refundableMinor(row()) <= 7000).toBe(true);
});

it("collects sibling IDs from every typed refund detail error in a single pass", async () => {
	const t = await makeInstance();
	const { id, ledger } = await fixture(t);
	const provider = fake(t);
	provider.fetchRefund = async (_id, refundId) => {
		throw new PaymentProviderError("fake", "contradictory money", {
			discrepancy: true,
			refundIds: [refundId, `sibling-${refundId}`],
			voidIds: [`v-${refundId}`],
		});
	};
	const row = t.orderRow() as unknown as OrderRecord;
	await expect(
		reconcileOrder(await t.context(), { callbacks: undefined }, provider, row, id, {
			refundIds: ["a", "b"],
		}),
	).rejects.toThrow();
	expect(ledger().discrepancy?.refundIds).toEqual(["a", "b", "sibling-a", "sibling-b"]);
	expect(ledger().discrepancy?.voidIds).toEqual(["v-a", "v-b"]);
});

it.each([
	"aggregate",
	"recorded",
])("revalidates a pending void after learning a refund from %s evidence", async (evidence) => {
	const t = await makeInstance();
	const { post, ref, ops } = await fixture(t);
	const provider = fake(t);
	const send = vi
		.spyOn(provider, "voidPayment")
		.mockRejectedValueOnce(new Error("timeout before effective dispatch"));
	expect((await post("void")).body.code).toBe("VOID_OUTCOME_UNKNOWN");
	if (evidence === "aggregate") {
		t.gateway.snapshotOverrides.push((s) => ({
			...s,
			refundedAmountMinor: 9000,
			incomplete: "page unavailable",
		}));
	} else ops.push(op("dashboard", 9000));
	expect((await post("reconcile")).status).toBe(200);
	t.ageCommands(ref);
	await post("void");
	expect(send).toHaveBeenCalledTimes(1);
});

type Change = "raiseSuccess" | "addRefund" | "void";
function* orderings<T>(items: readonly T[]): Generator<T[]> {
	if (!items.length) yield [];
	for (const [index, item] of items.entries()) {
		const rest = items.filter((_, i) => i !== index);
		for (const tail of orderings(rest)) yield [item, ...tail];
	}
}
function* partitions<T>(ordered: readonly T[]): Generator<T[][]> {
	for (let mask = 0; mask < 2 ** (ordered.length - 1); mask++) {
		const batches: T[][] = [];
		for (const [i, item] of ordered.entries()) {
			if (!i || mask & (1 << (i - 1))) batches.push([]);
			batches[batches.length - 1]?.push(item);
		}
		yield batches;
	}
}

it("permutes settlement growth, a named refund and a reversal across writes and operator decisions", async () => {
	const t = await makeInstance();
	let runs = 0,
		negativeVoids = 0;
	for (const order of orderings<Change>(["raiseSuccess", "addRefund", "void"])) {
		for (const batches of partitions(order))
			for (const denied of [false, true]) {
				const { ref, row, post, ledger, ops } = await fixture(t);
				const reconcile = () => post("reconcile");
				const decideFinal = (value: string) =>
					post("resolve-refund", { refundId: "partial", settledAmount: amount(value) });
				t.gateway.refundMode = "dropped";
				const lost = await post("refund", { merchantRefundId: "r", totalAmount: amount("10.00") });
				expect(lost.status).toBe(409);
				ops.push({ ...op("candidate", 1000), reference: "r" }, op("partial", 2400, "pending"));
				// The inconsistent aggregate rejects these facts and must keep their money.
				t.gateway.snapshotOverrides.push((s) => ({
					...s,
					refundedAmountMinor: s.refundedAmountMinor + 1,
				}));
				expect((await reconcile()).status).toBe(409);
				expect(ledger().discrepancy?.refundEvidence?.partial?.detail?.amountMinor).toBe(2400);
				t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "next page unavailable" }));
				expect((await reconcile()).status).toBe(200);
				expect(ledger().incompleteRead).toBeDefined();
				expect(ledger().discrepancy).toBeDefined();
				expect((await reconcile()).status).toBe(200);
				expect(ledger().discrepancy).toBeUndefined();
				// Changed for round 11 I1: one complete read right after an incomplete one confirms the
				// discovery marker instead of dropping it; a complete read at least DISCOVERY_CONFIRM_MS
				// later clears it. The marker limits no spending, so every money assertion is unchanged.
				expect(ledger().incompleteRead?.confirmedAt).toBeDefined();
				expect(ledger().discrepancy?.unexplained).toBeUndefined();
				expect(refundableMinor(row())).toBe(5600);
				expect((await decideFinal("9.00")).status).toBe(200);
				ops[ops.findIndex((o) => o.id === "partial")] = op("partial", 500);
				await reconcile();
				const down = await decideFinal("5.00");
				expect([
					down.status,
					down.body.previousSettledAmountMinor,
					down.body.releasedAmountMinor,
				]).toEqual([200, 900, 1900]);
				t.ageCommands(ref);
				expect(
					(
						await post("resolve-command", {
							commandId: lost.body.commandId,
							outcome: denied ? "not_applied" : "applied",
							...(denied ? {} : { refundId: "actual" }),
						})
					).status,
				).toBe(200);
				const verify = () => {
					const r = row();
					const c = r.capturedAmountMinor,
						f = r.refundedAmountMinor,
						v = r.voidedAmountMinor ?? 0,
						p = r.pendingRefundAmountMinor ?? 0;
					expect(Math.min(c, f, v, p, refundableMinor(r))).toBeGreaterThanOrEqual(0);
					expect(f + p + v).toBeLessThanOrEqual(c);
					const events = t.callbacks.filter((cb) => cb.ctx.orderReferenceId === ref);
					expect(new Set(events.map((cb) => cb.ctx.callbackId)).size).toBe(events.length);
					for (const [kind, total] of [
						["onCaptured", c],
						["onRefunded", f],
						["onVoided", v],
					] as const)
						expect(
							events
								.filter((cb) => cb.type === kind)
								.reduce(
									(sum, cb) => sum + Number((cb.ctx.event as { amountMinor: number }).amountMinor),
									0,
								),
						).toBe(total);
				};
				verify();
				for (const batch of batches) {
					for (const change of batch) {
						if (change === "raiseSuccess")
							ops[ops.findIndex((o) => o.id === "partial")] = op("partial", 800);
						if (change === "addRefund") ops.push(op("actual", 1000));
						if (change === "void")
							ops.push({ id: "v", kind: "voided", amountMinor: 9500, currency: "SAR" });
					}
					const before = t.callbacks.length;
					expect((await reconcile()).status).toBe(200);
					for (const cb of t.callbacks.slice(before)) {
						expect(cb.ctx.totals).toEqual({
							capturedAmountMinor: 10000,
							refundedAmountMinor: row().refundedAmountMinor,
							voidedAmountMinor: row().voidedAmountMinor ?? 0,
						});
						if (
							cb.type === "onVoided" &&
							Number((cb.ctx.event as { amountMinor: number }).amountMinor) < 0
						)
							negativeVoids++;
					}
					verify();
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
					verify();
					const count = t.callbacks.length;
					await reconcile();
					expect(t.callbacks).toHaveLength(count);
				}
				expect([
					row().refundedAmountMinor,
					row().voidedAmountMinor,
					refundableMinor(row()),
				]).toEqual([2800, 7200, 0]);
				runs++;
			}
	}
	expect(runs).toBe(48);
	expect(negativeVoids).toBeGreaterThan(0);
}, 120000);

it("keeps the unexplained part of a partial reversal even when status is voided", async () => {
	const t = await makeInstance();
	const { post, row, ops } = await fixture(t);
	ops.push({ id: "v", kind: "voided", amountMinor: 2000, currency: "SAR" });
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		status: "voided",
		voidedAmountMinor: 9000,
		incomplete: "second reversal page unavailable",
	}));
	expect((await post("reconcile")).status).toBe(200);
	expect(refundableMinor(row())).toBeLessThanOrEqual(1000);
});

it("the admin view identifies a provisional command still in its dispatch grace", async () => {
	const t = await makeInstance();
	const { id, post, ops } = await fixture(t);
	t.gateway.refundMode = "dropped";
	const lost = await post("refund", { merchantRefundId: "r", totalAmount: amount("30.00") });
	ops.push({ ...op("candidate", 3000), reference: "r" });
	await post("reconcile");
	const denial = await post("resolve-command", {
		commandId: lost.body.commandId,
		outcome: "not_applied",
	});
	expect(denial.status).toBe(409);
	const adminRead = await t.http("GET", `/gcc-payments/admin/orders/${id}`, {
		headers: t.adminHeaders,
	});
	expect(adminRead.status).toBe(200);
	expect(adminRead.body.commands).toContainEqual(
		expect.objectContaining({ id: lost.body.commandId, inFlight: true }),
	);
});

it("Moyasar never sends a second void after the order has booked a dashboard refund", async () => {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.00", currency: "SAR" },
				description: "Order",
			}),
		},
	});
	const ref = "r11-retry-void";
	await t.startCheckout({ provider: "moyasar", orderReferenceId: ref });
	const post = admin(t, api.lastId());
	api.show("invoice-paid");
	expect((await post("reconcile")).status).toBe(200);
	const send = vi
		.spyOn(api.provider.client, "voidPayment")
		.mockRejectedValue(new Error("transport failed"));
	expect((await post("void")).body.code).toBe("VOID_OUTCOME_UNKNOWN");
	api.refundOnProvider(600);
	expect((await post("reconcile")).status).toBe(200);
	expect(t.orderRow(ref).refundedAmountMinor).toBe(600);
	// The retry preflight receives an earlier, valid paid invoice. Never accept a void in this mock.
	api.show("invoice-paid");
	t.ageCommands(ref);
	await post("void");
	expect(send).toHaveBeenCalledTimes(1);
});

it("a second pass cannot silently release a partial reserve that kept the first pass blocked", async () => {
	const t = await makeInstance();
	const { post, ops, ledger, row } = await fixture(t);
	ops.push(op("old", 8000, "pending"), op("partial", 3000, "pending"));
	expect((await post("reconcile")).status).toBe(409);
	ops.splice(-2, 2, op("old", 8000, "failed"), op("partial", 1000), op("later", 8500));
	// The arithmetic is sound at the provider after it closes the partial at 1,000.
	const first = await post("reconcile");
	const resolve = await post("resolve-refund", {
		refundId: "partial",
		settledAmount: amount("10.00"),
	});
	expect(first.status).toBe(409);
	await post("reconcile");
	expect(resolve.status === 200 || !!ledger().discrepancy || refundableMinor(row()) === 0).toBe(
		true,
	);
});

it("fallback recovery applies a newly read incomplete spending bound before the first effective refund", async () => {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		without: ["findRefund"],
		capabilities: { replayableRefundWindowMs: 24 * 60 * 60 * 1000 },
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const { post, ref } = await fixture(t);
	const request = { merchantRefundId: "retry", totalAmount: amount("20.00") };
	gateway.refundMode = "dropped";
	expect((await post("refund", request)).status).toBe(409);
	t.ageCommands(ref);
	gateway.snapshotOverrides.push((s) => ({
		...s,
		incomplete: "missing refund page",
		refundedAmountMinor: 9000,
	}));
	gateway.refundMode = "succeeded";
	await post("refund", request);
	expect(gateway.callsOf("refund")).toHaveLength(1);
});

it.skipIf(!hasNodeSqlite)(
	"counts one claimant on SQLite while two writes add refund money from different sources",
	async () => {
		const { DatabaseSync } = await import("node:sqlite");
		const { getMigrations } = await import("better-auth/db/migration");
		const { gccPayments } = await import("../../src/payments/plugin");
		const { admin: plugin } = await import("../../src/payments/plugins/admin");
		// Round 24 (single writer): blocks are written only through the guarded commit (`commitBlock`).
		const { commitBlock, evidencePlan: planOf } = await import("../../src/payments/plugins/commit");
		const { orderById } = await import("../../src/payments/plugins/order");
		const database = new DatabaseSync(":memory:");
		try {
			const gateway = new FakeGateway(),
				provider = fakeProvider("fake", gateway),
				providers = { fake: provider };
			await (
				await getMigrations({
					database,
					plugins: [gccPayments({ providers, use: [plugin({ isAuthorized: () => true })] })],
				})
			).runMigrations();
			const t = await makeInstance({ auth: { database }, gateway, providers });
			const { providerOrderId: id } = await settledCheckout(t);
			const ctx = await t.context();
			const load = async () => {
				const order = await ctx.context.adapter.findOne<OrderRecord>({
					model: "gccPaymentOrder",
					where: [{ field: "providerOrderId", value: id }],
				});
				if (!order) throw new Error("Missing order");
				return order;
			};
			const before = await load();
			const raises = await Promise.all(
				(["list", "detail"] as const).map((source) =>
					commitBlock(
						ctx,
						{ engine: { callbacks: undefined }, provider },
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
						planOf(before),
					),
				),
			);
			expect(new Set(raises).size).toBe(2);
			await reconcileOrder(ctx, { callbacks: undefined }, provider, before, id);
			const standing = readLedger((await load()).appliedOperations).discrepancy;
			expect(standing?.refundEvidence?.shared).toEqual({
				detail: { state: "succeeded", amountMinor: 500 },
				list: { state: "pending", amountMinor: 3000 },
			});
			gateway.order(id).operations.push(op("shared", 500));
			await reconcileOrder(ctx, { callbacks: undefined }, provider, await load(), id);
			const stored = await load();
			expect([
				readLedger(stored.appliedOperations).discrepancy,
				stored.refundedAmountMinor,
				stored.pendingRefundAmountMinor,
				refundableMinor(stored),
			]).toEqual([undefined, 500, 2500, 7000]);
		} finally {
			database.close();
		}
	},
);

it("a later sighting of the void ID must explain the reversal amount in a rejected write", async () => {
	const t = await makeInstance();
	const { post, ops, row, ledger } = await fixture(t);
	ops.push({ kind: "voided", id: "v", amountMinor: 9000, currency: "SAR" });
	t.gateway.snapshotOverrides.push((s) => ({ ...s, refundedAmountMinor: 1 }));
	expect((await post("reconcile")).status).toBe(409);
	expect(ledger().discrepancy?.voidIds).toEqual(["v"]);
	ops[ops.length - 1] = { kind: "voided", id: "v", amountMinor: 100, currency: "SAR" };
	await post("reconcile");
	expect(!!ledger().discrepancy || refundableMinor(row()) <= 1000).toBe(true);
});

it("gives the documented reconcile gateway error on an ordinary adapter network exception", async () => {
	const t = await makeInstance();
	const { post } = await fixture(t);
	t.gateway.fetchFailure = new TypeError("fetch failed");
	const reply = await post("reconcile");
	expect([reply.status, reply.body.code]).toEqual([502, "RECONCILE_FAILED"]);
});

it("can resolve a final partial refund known only through a rejected direct reply on an adapter without detail reads", async () => {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, { without: ["fetchRefund"] });
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const { post, ops, ledger } = await fixture(t);
	const { deferred } = await import("./_harness");
	const started = deferred(),
		resume = deferred();
	const refund = provider.refund.bind(provider);
	provider.refund = async (...args) => {
		started.resolve();
		await resume.promise;
		return refund(...args);
	};
	gateway.refundMode = "pending";
	const dispatched = post("refund", { merchantRefundId: "partial", totalAmount: amount("30.00") });
	await started.promise;
	try {
		ops.push(op("old", 8000, "pending"));
		expect((await post("reconcile")).status).toBe(200);
	} finally {
		resume.resolve();
	}
	expect((await dispatched).body.code).toBe("PROVIDER_DISCREPANCY");
	const original = ops.at(-1);
	if (!original) throw new Error("expected the reply's refund");
	expect(ledger().discrepancy?.refundEvidence?.[original.id]?.detail?.amountMinor).toBe(3000);
	ops.splice(
		-2,
		2,
		op("old", 8000, "failed"),
		{ ...original, amountMinor: 1000, state: "succeeded" },
		op("later", 8500),
	);
	for (let i = 0; i < 3; i++) expect((await post("reconcile")).status).toBe(409);
	expect(ledger().discrepancy).toBeDefined();
	const decision = await post("resolve-refund", {
		refundId: original.id,
		settledAmount: amount("10.00"),
	});
	expect([decision.status, (await post("reconcile")).status]).toEqual([200, 200]);
});

it.each([
	false,
	true,
])("a key guarantee of %s governs a reference-only operator hold on both provider classes", async (keyed) => {
	for (const single of [false, true]) {
		const gateway = new FakeGateway(),
			provider = fakeProvider("fake", gateway, {
				capabilities: { multipleRefunds: !single, refundsCarryRequestKey: keyed },
			});
		const t = await makeInstance({ gateway, providers: { fake: provider } });
		const { post, ref, ops, row } = await fixture(t);
		gateway.refundMode = "dropped";
		const lost = await post("refund", { merchantRefundId: "hold", totalAmount: amount("30.00") });
		t.ageCommands(ref);
		expect(
			(await post("resolve-command", { commandId: lost.body.commandId, outcome: "applied" }))
				.status,
		).toBe(200);
		ops.push({ ...op("dashboard", 3000), reference: "hold" });
		await post("reconcile");
		expect(refundableMinor(row())).toBe(single && !keyed ? 7000 : 4000);
	}
});

it("a Tap normalization error that observed a succeeded amount cannot be discharged by a smaller success", async () => {
	const { api, row, post } = await tapOrder();
	api.show("charge-captured-sar");
	await post("reconcile");
	const native = api.refundOnProvider(9);
	api.patch((charge) => {
		charge.status = "INITIATED";
	});
	expect((await post("reconcile")).status).toBe(409);
	const block = () => readLedger(row().appliedOperations).discrepancy;
	expect(block()?.refundIds).toContain(native.id);
	api.show("charge-captured-sar");
	api.patch((charge) => {
		delete charge.refunds;
	});
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	const get = api.provider.client.retrieveRefund.bind(api.provider.client);
	vi.spyOn(api.provider.client, "retrieveRefund").mockImplementation(async (id) => ({
		...(await get(id)),
		amount: 3,
	}));
	await post("reconcile");
	expect(!!block() || refundableMinor(row()) <= 150).toBe(true);
});

it("holds discovered money through successive incomplete pages and restores the remainder on a complete read", async () => {
	const t = await makeInstance();
	const { post, ops, row } = await fixture(t);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 9000,
		incomplete: "missing page",
	}));
	await post("reconcile");
	ops.push(op("dashboard", 9000));
	for (let i = 0; i < 3; i++) {
		t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "other page still unavailable" }));
		await post("reconcile");
		// Round 13: the block holds the unexplained 9,000 as a fixed amount (the booked refund may not be
		// the money behind it), and only a complete read clears it, so refunds wait.
		expect([row().refundedAmountMinor, refundableMinor(row())]).toEqual([9000, 0]);
		expect(
			(await post("refund", { merchantRefundId: "remaining", totalAmount: amount("10.00") })).body
				.code,
		).toBe("PROVIDER_DISCREPANCY");
	}
	await post("reconcile");
	// Round 14 (decision 2): the complete read does not lift the hold on its own; the operator does.
	expect(refundableMinor(row())).toBe(0);
	const generation = readLedger(row().appliedOperations).discrepancy?.generation;
	expect(
		(await post("resolve-discrepancy", { generation, reason: "dashboard refund confirmed" }))
			.status,
	).toBe(200);
	expect(refundableMinor(row())).toBe(1000);
	expect(
		(await post("refund", { merchantRefundId: "remaining", totalAmount: amount("10.00") })).status,
	).toBe(200);
});

it("preserves extra IDs from a typed detail error even when the aggregate settlement write fails", async () => {
	const t = await makeInstance();
	const { id, ops, row, ledger } = await fixture(t);
	ops.push(op("excess", 11000));
	const provider = fake(t);
	provider.fetchRefund = async () => {
		throw new PaymentProviderError("fake", "detail reports another reversal", {
			discrepancy: true,
			voidIds: ["sibling-void"],
		});
	};
	await expect(
		reconcileOrder(await t.context(), { callbacks: undefined }, provider, row(), id, {
			refundIds: ["named"],
		}),
	).rejects.toThrow();
	expect(ledger().discrepancy?.refundIds).toEqual(["excess", "named"]);
	expect(ledger().discrepancy?.voidIds).toEqual(["sibling-void"]);
});

// ---------------------------------------------------------------------------------------------
// Fixer additions (round 11): behavior the fixes introduced beyond the review's repros.

it("shows the block's unexplained money and retained evidence on the admin read", async () => {
	const t = await makeInstance();
	const { id, post, ops } = await fixture(t);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 4000,
		incomplete: "refund page 2 unavailable",
	}));
	await post("reconcile");
	ops.push(op("big", 9000, "pending"), op("x", 3000, "pending"));
	expect((await post("reconcile")).status).toBe(409);
	// Round 13: a pass that cannot clear the block (the unexplained 4,000 is not listed) books what it
	// read without the retained request; another pending refund keeps this read rejected too.
	ops[ops.length - 1] = op("x", 500);
	ops.push(op("y", 1000, "pending"));
	expect((await post("reconcile")).status).toBe(409);
	const read = await t.http("GET", `/gcc-payments/admin/orders/${id}`, { headers: t.adminHeaders });
	expect(read.body.spendingBound).toBeUndefined();
	// The partial success keeps its larger request beside it (B3), per source.
	const block = read.body.discrepancy as PaymentOrderDiscrepancy;
	expect(block.unexplained?.refunds).toMatchObject({ requiredMinor: 4000, unexplainedMinor: 4000 });
	expect(block.refundEvidence?.x).toEqual({
		detail: { state: "succeeded", amountMinor: 500, requestedMinor: 3000 },
		list: { state: "succeeded", amountMinor: 500, requestedMinor: 3000 },
	});
});

it("withdraws a discovery confirmation when another incomplete read follows it", async () => {
	const t = await makeInstance();
	const { post, ledger, row } = await fixture(t);
	t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "page unavailable" }));
	await post("reconcile");
	const first = ledger().incompleteRead;
	await post("reconcile");
	expect(ledger().incompleteRead).toMatchObject({
		generation: first?.generation,
		confirmedAt: expect.any(String),
	});
	t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "page unavailable again" }));
	await post("reconcile");
	const withdrawn = ledger().incompleteRead;
	expect(withdrawn?.confirmedAt).toBeUndefined();
	expect(withdrawn?.generation).not.toBe(first?.generation);
	// The next complete read starts the confirmation over: it confirms the new generation only.
	await post("reconcile");
	expect(ledger().incompleteRead?.confirmedAt).toBeDefined();
	expect(row().nextReconcileAt).not.toBeNull();
});

// Round 12 B6 changed this expectation. A status-only reversal books the rest of the payment only
// until an explicit reversal amount supersedes it, so the voided total an incomplete read reported
// must be held: it is now a bound like any unlisted total. It costs nothing while the status-only
// reversal books the rest, and the first complete read listing the reversal lifts it.
it("holds an incomplete status-only voided total until a complete read lists the reversal", async () => {
	const t = await makeInstance();
	const { id, post, ledger, row, ops } = await fixture(t);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		status: "voided",
		voidedAmountMinor: 10000,
		incomplete: "reversal page unavailable",
	}));
	expect((await post("reconcile")).status).toBe(200);
	// Round 13: the status books a reversal of the rest, which is not counted as booked money, and the
	// reported total is held by a block until a complete read lists the reversals behind it.
	expect(ledger().discrepancy?.unexplained?.voids).toMatchObject({
		requiredMinor: 10000,
		unexplainedMinor: 10000,
	});
	expect(ledger().incompleteRead).toBeDefined();
	expect(refundableMinor(row())).toBe(0);
	// The complete read lists the reversal behind the total. Round 14 (decision 2): the hold stays
	// until the operator lifts it, recording what the read counted.
	ops.push({ id: "v", kind: "voided", amountMinor: 10000, currency: "SAR" });
	t.gateway.setStatus(id, "voided");
	expect((await post("reconcile")).status).toBe(200);
	expect(ledger().discrepancy?.unexplained?.voids).toMatchObject({ requiredMinor: 10000 });
	const lifted = await post("resolve-discrepancy", {
		generation: ledger().discrepancy?.generation,
		reason: "the listed reversal is the reported total",
	});
	expect(lifted.status).toBe(200);
	expect(
		(lifted.body.resolution as { unexplained: { voids?: unknown } }).unexplained.voids,
	).toEqual({
		requiredMinor: 10000,
		countedMinor: 10000,
	});
	expect(ledger().discrepancy).toBeUndefined();
	expect([row().voidedAmountMinor, refundableMinor(row())]).toEqual([10000, 0]);
});

it("audits a corrected block-held final decision onto the refund once the block clears", async () => {
	const t = await makeInstance();
	const { post, ops, ledger, row } = await fixture(t);
	ops.push(op("old", 8000, "pending"), op("partial", 3000, "pending"));
	expect((await post("reconcile")).status).toBe(409);
	ops.splice(-2, 2, op("old", 8000, "failed"), op("partial", 1000), op("later", 8500));
	expect((await post("reconcile")).status).toBe(409);
	const decide = (value: string) =>
		post("resolve-refund", { refundId: "partial", settledAmount: amount(value) });
	// Entered too high: held on the block; the clearing write cannot release on it (exact match).
	const high = await decide("20.00");
	expect([high.status, high.body.refund, high.body.releasedAmountMinor]).toEqual([
		200,
		"updated",
		0,
	]);
	expect(ledger().discrepancy?.refundEvidence?.partial?.finalSettled).toBe(2000);
	expect((await post("reconcile")).status).toBe(409);
	// A correction must be exactly the recorded success, as for a ledger entry.
	expect((await decide("15.00")).body.code).toBe("MONEY_COMMAND_CONFLICT");
	const corrected = await decide("10.00");
	expect([
		corrected.status,
		corrected.body.refund,
		corrected.body.previousSettledAmountMinor,
	]).toEqual([200, "corrected", 2000]);
	expect((await post("reconcile")).status).toBe(200);
	const entry = Object.values(ledger().entries).find((candidate) => candidate.id === "partial");
	// Round 20: operator decisions live on the refund's one money state (`money.decision`).
	expect(entry).toMatchObject({ money: { decision: { settledMinor: 1000, superseded: [2000] } } });
	expect([ledger().discrepancy, row().refundedAmountMinor, refundableMinor(row())]).toEqual([
		undefined,
		9500,
		500,
	]);
});

it("answers a refused void re-send with its unknown-outcome code and keeps the command pending", async () => {
	const t = await makeInstance();
	const { post, ref, ops, row } = await fixture(t);
	vi.spyOn(fake(t), "voidPayment").mockRejectedValueOnce(new Error("timeout"));
	const lost = await post("void");
	expect(lost.body.code).toBe("VOID_OUTCOME_UNKNOWN");
	ops.push(op("dashboard", 2000));
	await post("reconcile");
	t.ageCommands(ref);
	const retry = await post("void");
	expect([retry.status, retry.body.code, retry.body.commandId]).toEqual([
		409,
		"VOID_OUTCOME_UNKNOWN",
		lost.body.commandId,
	]);
	expect(retry.body.message).toMatch(/no longer supports sending it again/);
	const commands = JSON.parse(String(row().moneyCommands)) as Array<{ state: string }>;
	expect(commands.map((entry) => entry.state)).toEqual(["pending"]);
});
