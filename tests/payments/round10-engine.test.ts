/**
 * Round 10 engine review: the reviewer's reproductions (ported from round10-review.test.ts, 17 tests,
 * 11 of them failing before the fixes) and the regressions for each fix. Money is in minor units.
 */
import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { evidencePlan } from "../../src/payments/plugins/commit";
import { readCoversRefund } from "../../src/payments/plugins/discrepancy";
import { readCommands } from "../../src/payments/plugins/journals";
import { type Ledger, readLedger, writeLedger } from "../../src/payments/plugins/ledger";
import {
	type OrderRecord,
	refundAllowanceUsed,
	refundableMinor,
} from "../../src/payments/plugins/order";
import { reconcileOrder } from "../../src/payments/plugins/reconcile";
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

/** The audit fields these tests read from a `resolve-discrepancy` answer. */
type Audit = { unexplained: unknown; refunds: Array<{ refundId: string }>; covered?: boolean };

const refund = (
	id: string,
	amountMinor: number,
	extra: Partial<PaymentMoneyOperation> = {},
): PaymentMoneyOperation => ({
	kind: "refunded",
	id,
	amountMinor,
	currency: "SAR",
	state: "succeeded",
	...extra,
});
const amount = (value: string) => ({ amount: value, currency: "SAR" });
const request = { merchantRefundId: "r", totalAmount: amount("30.00") };
function admin(t: Instance, id: string) {
	return (path: string, body: unknown = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${path}`, {
			headers: t.adminHeaders,
			body,
		});
}
function fake(t: Instance) {
	const provider = t.providers.fake;
	if (!provider) throw new Error("expected the fake provider");
	return provider;
}
async function fixture(t: Instance) {
	const { orderReferenceId, providerOrderId } = await settledCheckout(t);
	const row = () => t.orderRow(orderReferenceId) as unknown as OrderRecord;
	return {
		post: admin(t, providerOrderId),
		row,
		block: () => readLedger(row().appliedOperations).discrepancy,
		ops: t.gateway.order(providerOrderId).operations,
		orderReferenceId,
		providerOrderId,
	};
}
const succeeded = (amountMinor: number) => ({ state: "succeeded" as const, amountMinor });
const pending = (amountMinor: number) => ({ state: "pending" as const, amountMinor });

it("an older Moyasar invoice that answers unknown/0 cannot explain an observed successful refund", async () => {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: amount("10.00") as { amount: string; currency: "SAR" },
				description: "Fixture order",
			}),
		},
	});
	expect((await t.startCheckout({ provider: "moyasar", orderReferenceId: "r10-m" })).status).toBe(
		200,
	);
	const id = api.lastId();
	const row = () => t.orderRow() as unknown as OrderRecord;
	// A refund notification starts the pass before this worker has ever booked the capture.
	// The first invoice GET returns the older created invoice. The detail GET sees the refund.
	const fetchOrder = api.provider.fetchOrder.bind(api.provider);
	let detailId = "";
	vi.spyOn(api.provider, "fetchOrder").mockImplementationOnce(async (...args) => {
		const earlier = await fetchOrder(...args);
		api.show("invoice-paid");
		api.refundOnProvider(900);
		return earlier;
	});
	api.show("invoice-paid");
	detailId = `${String((api.render(id).payments as { id: string }[])[0]?.id)}:refund`;
	api.show("invoice-created");
	const ctx = await t.context();
	// Round 16 (engine important 2 / adapter important 3): the detail read now carries the invoice it
	// read, so the same pass books the capture beside the refund instead of rejecting a refund that
	// exceeds a capture it never saw. The refund is booked either way; the rest of this test still
	// pins that an older invoice cannot explain it away.
	await reconcileOrder(ctx, { callbacks: undefined }, api.provider, row(), id, {
		refundIds: [detailId],
	});
	expect([row().capturedAmountMinor, row().refundedAmountMinor]).toEqual([1000, 900]);
	// An older paid invoice, from after purchase but before the dashboard refund, serves both GETs.
	api.show("invoice-paid");
	await reconcileOrder(ctx, { callbacks: undefined }, api.provider, row(), id);
	expect({
		blocked: !!readLedger(row().appliedOperations).discrepancy,
		available: refundableMinor(row()),
	}).toSatisfy(
		(state: { blocked: boolean; available: number }) => state.blocked || state.available <= 100,
	);
});

async function tapFixture() {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Fixture order",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "r10-t" })).status).toBe(200);
	api.show("charge-captured-sar");
	const row = () => t.orderRow() as unknown as OrderRecord;
	return { api, t, row, post: admin(t, api.lastId()) };
}

it("a partial Tap collection on first capture schedules another read for the missing refund", async () => {
	const { api, t, row, post } = await tapFixture();
	api.refundOnProvider(9);
	api.patch((charge) => {
		delete charge.refunds;
	});
	const list = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new Error("service unavailable"));
	expect((await post("reconcile")).status).toBe(200);
	expect(list).toHaveBeenCalled();
	expect(t.callbacks.filter((c) => c.type === "onRefunded")).toHaveLength(0);
	expect({
		refunded: row().refundedAmountMinor ?? 0,
		scheduled: row().nextReconcileAt != null,
	}).toEqual({ refunded: 0, scheduled: true });
});

it("Tap retains a known refund ID when the adapter rejects the charge before returning its snapshot", async () => {
	const { api, row, post } = await tapFixture();
	await post("reconcile");
	const r = api.refundOnProvider(9);
	// A stale charge status beside newer embedded refund data contradicts the charge.
	api.patch((charge) => {
		charge.status = "INITIATED";
	});
	await post("reconcile");
	expect(readLedger(row().appliedOperations).discrepancy).toBeDefined();
	api.show("charge-captured-sar");
	api.patch((charge) => {
		delete charge.refunds;
	});
	// A successful but lagging list. GET by ID still returns the verified 900.
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValueOnce({
		refunds: [],
		has_more: false,
	});
	await post("reconcile");
	expect({
		required: readLedger(row().appliedOperations).discrepancy?.refundIds,
		available: refundableMinor(row()),
	}).toSatisfy(
		(s: { required?: string[]; available: number }) =>
			s.required?.includes(String(r.id)) || s.available <= 150,
	);
});

it("an operator who verified application without naming a refund cannot spend a second dashboard refund", async () => {
	const t = await makeInstance();
	const { post, ops, row, orderReferenceId } = await fixture(t);
	t.gateway.refundMode = "lost";
	const lost = await post("refund", request);
	// The original refund exists on the dashboard. Keep it out of the lagging API views.
	const dashboardActual = ops.pop();
	expect(dashboardActual?.amountMinor).toBe(3000);
	t.gateway.refundLookup = "inconclusive";
	t.ageCommands(orderReferenceId);
	expect(
		(await post("resolve-command", { commandId: lost.body.commandId, outcome: "applied" })).status,
	).toBe(200);
	ops.push(refund("dashboard", 3000, { reference: "r" }));
	await post("reconcile");
	expect(refundableMinor(row())).toBe(4000);
});

it("allows support to repair a final amount entered too high once the lower actual success is known", async () => {
	const t = await makeInstance();
	const { post, ops, row } = await fixture(t);
	ops.push(refund("partial", 3000, { state: "pending" }));
	await post("reconcile");
	const resolve = (value: string) =>
		post("resolve-refund", { refundId: "partial", settledAmount: amount(value) });
	expect((await resolve("15.00")).status).toBe(200);
	ops[ops.length - 1] = refund("partial", 1000);
	await post("reconcile");
	const correction = await resolve("10.00");
	expect([correction.status, row().pendingRefundAmountMinor]).toEqual([200, 0]);
});

it.each([
	false,
	true,
])("reference-only release follows single-refund capability when key guarantee is %s", async (keyed) => {
	for (const single of [false, true]) {
		const g = new FakeGateway();
		const provider = fakeProvider("fake", g, {
			capabilities: { multipleRefunds: !single, refundsCarryRequestKey: keyed },
		});
		const t = await makeInstance({ gateway: g, providers: { fake: provider } });
		const { ops, post, row } = await fixture(t);
		g.refundMode = "dropped";
		await post("refund", request);
		ops.push(refund("dashboard", 3000, { reference: "r" }));
		await post("reconcile");
		expect(refundableMinor(row())).toBe(!keyed && single ? 7000 : 4000);
		expect(readCommands(row().moneyCommands)[0]?.state).toBe(keyed ? "pending" : "completed");
	}
});

type Fact = "increase" | "second" | "reversal";

// Grow the ordered batches directly. Each unused fact can share the current write
// or start a new one. This generates each ordered partition exactly once.
function* writes(left: Fact[], batches: Fact[][] = []): Generator<Fact[][]> {
	if (!left.length) {
		yield batches;
		return;
	}
	for (const fact of left) {
		const rest = left.filter((other) => other !== fact);
		yield* writes(rest, [...batches, [fact]]);
		const last = batches.at(-1);
		if (last) yield* writes(rest, [...batches.slice(0, -1), [...last, fact]]);
	}
}

it("partitions verified facts across operator denial or correction, corrected final amounts and blocked writes", async () => {
	const t = await makeInstance();
	let runs = 0,
		downward = 0;
	for (const batches of writes(["increase", "second", "reversal"])) {
		for (const deny of [false, true]) {
			const { post, row, ops, orderReferenceId, block } = await fixture(t);
			t.gateway.refundMode = "dropped";
			const lost = await post("refund", request);
			const entry = readCommands(row().moneyCommands)[0];
			if (entry?.state !== "pending") throw new Error("expected pending command");
			const key = entry.requestKey;
			ops.push(
				refund("candidate", 3000, { reference: "r" }),
				refund("partial", 2000, { state: "pending" }),
			);
			expect((await post("reconcile")).status).toBe(200);
			ops[ops.length - 1] = refund("partial", 500);
			const finish = (value: string) =>
				post("resolve-refund", { refundId: "partial", settledAmount: amount(value) });
			expect((await finish("5.00")).status).toBe(200);
			t.ageCommands(orderReferenceId);
			const choose = () =>
				post("resolve-command", {
					commandId: lost.body.commandId,
					outcome: deny ? "not_applied" : "applied",
					...(deny ? {} : { refundId: "actual" }),
				});
			// Before the second fact arrives, the provisional match accounts for only one of two exposures.
			expect(refundableMinor(row())).toBe(3500);
			const verify = () => {
				const r = row();
				const c = r.capturedAmountMinor ?? 0,
					f = r.refundedAmountMinor ?? 0,
					v = r.voidedAmountMinor ?? 0,
					p = r.pendingRefundAmountMinor ?? 0;
				expect(Math.min(c, f, v, p, refundableMinor(r))).toBeGreaterThanOrEqual(0);
				expect(f + v + p).toBeLessThanOrEqual(c);
				const callbacks = t.callbacks.filter((cb) => cb.ctx.orderReferenceId === orderReferenceId);
				const sums = new Map<string, number>();
				for (const cb of callbacks)
					sums.set(
						cb.type,
						(sums.get(cb.type) ?? 0) +
							Number((cb.ctx.event as { amountMinor?: number } | undefined)?.amountMinor ?? 0),
					);
				expect(new Set(callbacks.map((cb) => cb.ctx.callbackId)).size).toBe(callbacks.length);
				expect(["onCaptured", "onRefunded", "onVoided"].map((kind) => sums.get(kind) ?? 0)).toEqual(
					[c, f, v],
				);
			};
			verify();
			// Resolve the inaccurate reference attribution with a denial or a positive ID.
			expect((await choose()).status).toBe(200);
			verify();
			for (const [i, batch] of batches.entries()) {
				if (i === Math.floor(batches.length / 2)) {
					t.gateway.fetchFailure = new PaymentProviderError("fake", "disputed read", {
						discrepancy: true,
					});
					await post("reconcile");
					expect(block()).toBeDefined();
					t.gateway.fetchFailure = null;
					verify();
				}
				for (const fact of batch) {
					if (fact === "increase")
						ops[ops.findIndex((op) => op.id === "partial")] = refund("partial", 750);
					if (fact === "second")
						ops.push(refund("actual", 3000, deny ? {} : { requestKey: String(key) }));
					if (fact === "reversal")
						ops.push({ kind: "voided", id: "reversal", amountMinor: 9000, currency: "SAR" });
				}
				const before = t.callbacks.length;
				expect((await post("reconcile")).status).toBe(200);
				expect(block()).toBeUndefined();
				for (const cb of t.callbacks.slice(before)) {
					expect(cb.ctx.totals).toEqual({
						capturedAmountMinor: 10000,
						refundedAmountMinor: row().refundedAmountMinor ?? 0,
						voidedAmountMinor: row().voidedAmountMinor ?? 0,
					});
					if (
						cb.type === "onVoided" &&
						Number((cb.ctx.event as { amountMinor: number }).amountMinor) < 0
					)
						downward++;
				}
				verify();
				const count = t.callbacks.length;
				await post("reconcile");
				expect(t.callbacks).toHaveLength(count);
				if (batch.includes("increase")) {
					expect(row().pendingRefundAmountMinor).toBe(1250);
					const corrected = await finish("7.50");
					expect([corrected.status, corrected.body.refund, row().pendingRefundAmountMinor]).toEqual(
						[200, "corrected", 0],
					);
					verify();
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

it("journals a Tap refund reply rejected by the reducer while another refund is still locally pending", async () => {
	const { api, row, post } = await tapFixture();
	expect((await post("reconcile")).status).toBe(200);
	const waiting = deferred(),
		go = deferred();
	api.onRefund = async (body) => {
		waiting.resolve();
		await go.promise;
		return api.json(
			api.refundOnProvider(Number(body.amount), body.reference as Record<string, unknown>),
		);
	};
	const response = post("refund", { merchantRefundId: "native", totalAmount: amount("9.00") });
	await waiting.promise;
	try {
		const dashboard = api.refundOnProvider(3);
		dashboard.status = "PENDING";
		expect((await post("reconcile")).status).toBe(200);
		expect(row().pendingRefundAmountMinor).toBe(300);
		dashboard.status = "FAILED";
	} finally {
		go.resolve();
	}
	const reply = await response;
	const own = [...api.refunds.values()].find((r) => r.status === "REFUNDED");
	expect(own?.id).toBeTruthy();
	const block = readLedger(row().appliedOperations).discrepancy;
	expect([reply.status, reply.body?.code, block?.refundIds]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		[own?.id],
	]);
});

it("keeps the dispatch grace when an unrelated refund provisionally completes an in-flight command", async () => {
	const t = await makeInstance();
	const { ops, post, row } = await fixture(t);
	const provider = fake(t);
	const send = provider.refund.bind(provider),
		waiting = deferred(),
		go = deferred();
	provider.refund = async (...args) => {
		waiting.resolve();
		await go.promise;
		return send(...args);
	};
	const running = post("refund", request);
	await waiting.promise;
	let denial: Awaited<ReturnType<typeof post>> | undefined;
	try {
		ops.push(refund("dashboard", 3000, { reference: "r" }));
		await post("reconcile");
		const id = readCommands(row().moneyCommands)[0]?.id;
		// A dashboard check is still too early while the original HTTP request is in flight.
		denial = await post("resolve-command", { commandId: id, outcome: "not_applied" });
	} finally {
		go.resolve();
		await running;
	}
	expect(denial?.status).toBe(409);
});

it("returns the standing block for a cancel whose verification GET times out", async () => {
	const t = await makeInstance();
	const start = await t.startCheckout();
	const post = admin(t, String(start.body.providerOrderId));
	t.gateway.fetchFailure = new PaymentProviderError("fake", "inconsistent order", {
		discrepancy: true,
	});
	await post("reconcile");
	t.gateway.fetchFailure = new Error("timeout");
	const cancel = await post("cancel");
	expect([cancel.status, cancel.body.code, typeof cancel.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		"string",
	]);
});

it("an order collection used by findRefund does not bypass a required detail GET that returned 404", async () => {
	const t = await makeInstance();
	const { row, post, block } = await fixture(t);
	t.gateway.refundMode = "pending";
	const sent = await post("refund", request);
	expect(sent.status).toBe(200);
	const id = String(sent.body.refundId);
	const provider = fake(t);
	provider.fetchRefund = async () => {
		throw new PaymentProviderError("fake", "bad detail", { discrepancy: true });
	};
	await post("reconcile");
	expect(block()?.refundIds).toContain(id);
	provider.fetchRefund = async () => {
		throw new PaymentProviderError("fake", "unavailable", { status: 404 });
	};
	// Identity lookup sees the same real pending record in the collection, but has no own detail GET.
	provider.findRefund = async () => ({
		status: "found",
		operation: refund(id, 3000, { state: "pending" }),
	});
	await post("reconcile");
	expect(row().pendingRefundAmountMinor).toBe(3000);
	expect(block()).toBeDefined();
});

it("keeps the block on repeated missing detail or caller-supplied evidence, then clears on the engine's own full read", async () => {
	const t = await makeInstance();
	const { row, post, ops, block } = await fixture(t);
	const provider = fake(t),
		ctx = await t.context(),
		engine = { callbacks: undefined };
	const id = String(row().providerOrderId);
	ops.push(refund("bad", 11000));
	await post("reconcile");
	const gen = block()?.generation;
	expect(gen).toBeTruthy();
	ops.pop();
	for (let i = 0; i < 3; i++) {
		await post("reconcile");
		expect(block()?.generation).toBe(gen);
	}
	ops.push(refund("bad", 0, { state: "failed" }));
	// Round 24 (engine blocker 2): a caller's snapshot travels with the plan taken before its read.
	const plan = evidencePlan(row());
	const remote = await provider.fetchOrder(id, { logger: ctx.context.logger });
	await reconcileOrder(ctx, engine, provider, row(), id, { remote: { snapshot: remote, plan } });
	expect(block()?.generation).toBe(gen);
	await post("reconcile");
	expect(block()).toBeUndefined();
});

it("exposes Tap's incomplete reason only on the admin refresh and books the missing refund on a later complete read", async () => {
	const { api, t, row, post } = await tapFixture();
	api.refundOnProvider(9);
	api.patch((charge) => {
		delete charge.refunds;
	});
	const failure = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValue(new Error("temporary outage"));
	const path = `/orders/${api.lastId()}?refresh=true`;
	const staff = await t.http("GET", `/gcc-payments/admin${path}`, { headers: t.adminHeaders });
	const buyer = await t.http("GET", `/gcc-payments${path}`, { headers: t.user });
	expect(staff.body.remote).toHaveProperty("incomplete");
	expect(buyer.body.remote).toHaveProperty("capturedAmountMinor", 1050);
	expect(buyer.body.remote).not.toHaveProperty("incomplete");
	failure.mockRestore();
	await post("reconcile");
	await post("reconcile");
	expect([
		row().refundedAmountMinor,
		t.callbacks.filter((c) => c.type === "onRefunded").length,
	]).toEqual([900, 1]);
});

it("does not dispatch above the remaining balance a partial snapshot explicitly reports", async () => {
	const t = await makeInstance();
	const { post, row } = await fixture(t);
	t.gateway.snapshotOverrides.push((state) => ({
		...state,
		refundedAmountMinor: 9000,
		incomplete: "detail page unavailable",
	}));
	const read = await post("reconcile");
	expect(read.status).toBe(200);
	const sent = t.gateway.callsOf("refund").length;
	t.gateway.refundMode = "reject"; // Stand in for the PSP's final balance check.
	await post("refund", request);
	expect({
		available: refundableMinor(row()),
		dispatched: t.gateway.callsOf("refund").length - sent,
	}).toSatisfy((s: { dispatched: number }) => s.dispatched === 0);
});

it.skipIf(!hasNodeSqlite)(
	"unions concurrent SQLite raises and only the current generation can clear the union",
	async () => {
		const { DatabaseSync } = await import("node:sqlite");
		const { getMigrations } = await import("better-auth/db/migration");
		const { gccPayments } = await import("../../src/payments/plugin");
		const { admin: adminPlugin } = await import("../../src/payments/plugins/admin");
		// Round 24 (single writer): blocks are written only through the guarded commit (`commitBlock`).
		const { commitBlock, evidencePlan: planOf } = await import("../../src/payments/plugins/commit");
		const { orderById } = await import("../../src/payments/plugins/order");
		const database = new DatabaseSync(":memory:");
		try {
			const gateway = new FakeGateway(),
				providers = { fake: fakeProvider("fake", gateway) };
			const { runMigrations } = await getMigrations({
				database,
				plugins: [gccPayments({ providers, use: [adminPlugin({ isAuthorized: () => true })] })],
			});
			await runMigrations();
			const t = await makeInstance({ auth: { database }, gateway, providers });
			const { providerOrderId } = await settledCheckout(t);
			const ctx = await t.context();
			const read = async () => {
				const row = await ctx.context.adapter.findOne<OrderRecord>({
					model: "gccPaymentOrder",
					where: [{ field: "providerOrderId", value: providerOrderId }],
				});
				if (!row) throw new Error("missing fixture");
				return row;
			};
			const original = await read();
			const raises = await Promise.all(
				["a", "b"].map((id) =>
					commitBlock(
						ctx,
						{ engine: { callbacks: undefined }, provider: providers.fake },
						orderById(original.id),
						new Error(id),
						{ refundIds: [id], voidIds: [`v${id}`] },
						planOf(original),
					),
				),
			);
			const blocked = readLedger((await read()).appliedOperations).discrepancy;
			expect(blocked?.refundIds).toEqual(["a", "b"]);
			expect(blocked?.voidIds).toEqual(["va", "vb"]);
			expect(new Set(raises).size).toBe(2);
			expect(raises).toContain(blocked?.generation);
			await reconcileOrder(
				ctx,
				{ callbacks: undefined },
				providers.fake,
				original,
				providerOrderId,
			);
			expect(readLedger((await read()).appliedOperations).discrepancy).toEqual(blocked);
			const ops = gateway.order(providerOrderId).operations;
			for (const id of ["a", "b"])
				ops.push(refund(id, 0, { state: "failed" }), {
					kind: "voided",
					id: `v${id}`,
					currency: "SAR",
					amountMinor: 100,
				});
			await reconcileOrder(
				ctx,
				{ callbacks: undefined },
				providers.fake,
				await read(),
				providerOrderId,
			);
			expect(readLedger((await read()).appliedOperations).discrepancy).toBeUndefined();
		} finally {
			database.close();
		}
	},
);

// Changed expectation: the reviewer's repro accepted a repeated decision with 0 released and at
// most the reserve as pending release. Neon's round-9 review asks for more: newer provider money
// already passed the decision, so repeating it contradicts the provider and answers 409
// MONEY_COMMAND_CONFLICT (no release amounts at all). The pending-release bound itself is checked
// where a 200 still reports it: the decision's own response, after its follow-up read shows more.
it("a superseded resolution never reports more pending release than the refund still reserves", async () => {
	const { ops, post, row } = await fixture(await makeInstance());
	ops.push(refund("p", 3000, { state: "pending" }));
	await post("reconcile");
	const decide = () => post("resolve-refund", { refundId: "p", settledAmount: amount("10.00") });
	expect((await decide()).body).toMatchObject({
		refund: "updated",
		pendingReleaseAmountMinor: 2000,
	});
	ops[ops.length - 1] = refund("p", 1500);
	await post("reconcile");
	const repeat = await decide();
	expect(row().pendingRefundAmountMinor).toBe(1500);
	expect([repeat.status, repeat.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
	// A decision whose own follow-up read already shows more money than it states: 200, nothing
	// released, nothing it could still release.
	ops.push(refund("q", 3000, { state: "pending" }));
	await post("reconcile");
	ops[ops.length - 1] = refund("q", 1500);
	const late = await post("resolve-refund", { refundId: "q", settledAmount: amount("10.00") });
	expect(late.body).toMatchObject({
		refund: "updated",
		releasedAmountMinor: 0,
		pendingReleaseAmountMinor: 0,
	});
});

// ---------------------------------------------------------------------------------------------
// B1 (and N2): a block keeps the money each required refund showed, and only evidence that accounts
// for that money covers it.

it("pairs each retained source with the reads that cover it", () => {
	const op = (state: NonNullable<PaymentMoneyOperation["state"]>, amountMinor: number) =>
		refund("x", amountMinor, { state });
	// A readable record of nothing never covers, whatever was retained.
	expect(readCoversRefund(op("unknown", 0), undefined)).toBe(false);
	expect(readCoversRefund(op("pending", 0), undefined)).toBe(false);
	// Without retained money (a typed error's ID), any money evidence covers.
	expect(readCoversRefund(op("failed", 0), undefined)).toBe(true);
	expect(readCoversRefund(op("pending", 100), undefined)).toBe(true);
	// A retained success needs a success of at least its amount.
	expect(readCoversRefund(op("succeeded", 900), { detail: succeeded(900) })).toBe(true);
	expect(readCoversRefund(op("succeeded", 1000), { detail: succeeded(900) })).toBe(true);
	expect(readCoversRefund(op("succeeded", 400), { detail: succeeded(900) })).toBe(false);
	expect(readCoversRefund(op("pending", 900), { detail: succeeded(900) })).toBe(false);
	expect(readCoversRefund(op("unknown", 900), { list: succeeded(900) })).toBe(false);
	// A definitive failure explains a list entry, never the refund's own record of a success.
	expect(readCoversRefund(op("failed", 0), { list: succeeded(900) })).toBe(true);
	expect(readCoversRefund(op("failed", 0), { detail: succeeded(900) })).toBe(false);
	expect(readCoversRefund(op("failed", 0), { detail: succeeded(900), list: succeeded(900) })).toBe(
		false,
	);
	// Retained open money: a failure, at least as much live money, or a (partial) success.
	expect(readCoversRefund(op("failed", 0), { detail: pending(3000) })).toBe(true);
	expect(readCoversRefund(op("pending", 3000), { detail: pending(3000) })).toBe(true);
	expect(readCoversRefund(op("pending", 2000), { detail: pending(3000) })).toBe(false);
	expect(readCoversRefund(op("succeeded", 1000), { detail: pending(3000) })).toBe(true);
});

it("a lower Tap refund GET cannot explain the successful refund a rejected observation saw", async () => {
	const { api, t, row } = await tapFixture();
	const id = api.lastId();
	const seen = String(api.refundOnProvider(9).id);
	const ctx = await t.context();
	const engine = { callbacks: undefined };
	const block = () => readLedger(row().appliedOperations).discrepancy;
	const list = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockResolvedValue({ refunds: [], has_more: false });
	// The charge GET answers an older version, before capture and refund, while the refund's own GET
	// already reports the 900 success: the write is rejected and the block keeps that evidence.
	api.show("charge-initiated-sar");
	api.patch((charge) => {
		delete charge.refunds;
	});
	await expect(
		reconcileOrder(ctx, engine, api.provider, row(), id, { refundIds: [seen] }),
	).rejects.toThrow(/exceed/);
	expect(block()?.refundEvidence?.[seen]).toMatchObject({ detail: succeeded(900) });
	// The captured charge, a lagging empty refund list, and a refund GET that answers less than the
	// refund settled: a valid read, but not one that accounts for the 900 the block kept.
	api.show("charge-captured-sar");
	api.patch((charge) => {
		delete charge.refunds;
	});
	const retrieve = api.provider.client.retrieveRefund.bind(api.provider.client);
	const lower = vi
		.spyOn(api.provider.client, "retrieveRefund")
		.mockImplementation(async (refundId) => ({ ...(await retrieve(refundId)), amount: 4 }));
	await reconcileOrder(ctx, engine, api.provider, row(), id);
	expect(block()).toBeDefined();
	// The full record reads back: the block clears and the refund is booked.
	lower.mockRestore();
	list.mockRestore();
	await reconcileOrder(ctx, engine, api.provider, row(), id);
	expect([block(), row().refundedAmountMinor, refundableMinor(row())]).toEqual([
		undefined,
		900,
		150,
	]);
});

it("a definitive refund failure explains a list-only success, never one the refund's own read reported", async () => {
	for (const source of ["list", "detail"] as const) {
		const t = await makeInstance();
		const { post, ops, block, providerOrderId } = await fixture(t);
		ops.push(refund("x", 11000));
		// A list entry alone, or the refund's own read as well (a trigger names it).
		if (source === "list") await post("reconcile");
		else await t.webhook({ type: "refund", orderId: providerOrderId, refundId: "x" });
		expect(block()?.refundEvidence?.x, source).toEqual(
			source === "list"
				? { list: succeeded(11000) }
				: { detail: succeeded(11000), list: succeeded(11000) },
		);
		ops[ops.length - 1] = refund("x", 0, { state: "failed" });
		await post("reconcile");
		await post("reconcile");
		expect(Boolean(block()), source).toBe(source === "detail");
	}
});

it("an ID a typed error named without money is covered by a failure, not by an unknown record of nothing", async () => {
	const t = await makeInstance();
	const { post, ops, block } = await fixture(t);
	t.gateway.fetchFailure = new PaymentProviderError("fake", "refund above its charge", {
		discrepancy: true,
		refundIds: ["typed"],
	});
	await post("reconcile");
	expect(block()).toMatchObject({ refundIds: ["typed"] });
	expect(block()?.refundEvidence).toBeUndefined();
	t.gateway.fetchFailure = null;
	ops.push(refund("typed", 0, { state: "unknown" }));
	await post("reconcile");
	expect(block()?.refundIds).toEqual(["typed"]);
	ops[ops.length - 1] = refund("typed", 0, { state: "failed" });
	await post("reconcile");
	expect(block()).toBeUndefined();
});

it("keeps the unsettled rest of a required refund reserved when it settles partly after the block", async () => {
	const t = await makeInstance();
	const { post, ops, row, block, providerOrderId } = await fixture(t);
	ops.push(
		refund("big", 6000),
		refund("y", 2000, { state: "pending" }),
		refund("x", 3000, { state: "pending" }),
	);
	await t.webhook({ type: "refund", orderId: providerOrderId, refundId: "x" });
	expect(block()?.refundEvidence?.x).toEqual({ detail: pending(3000), list: pending(3000) });
	ops.splice(-2, 2, refund("y", 0, { state: "failed" }), refund("x", 1000));
	await post("reconcile");
	// x asked for 3,000 and settled 1,000: the rest stays reserved as for any partial settlement.
	expect(block()).toBeUndefined();
	expect({
		refunded: row().refundedAmountMinor,
		pending: row().pendingRefundAmountMinor,
		available: refundableMinor(row()),
	}).toEqual({ refunded: 7000, pending: 2000, available: 1000 });
	const final = await post("resolve-refund", { refundId: "x", settledAmount: amount("10.00") });
	expect([final.status, final.body.releasedAmountMinor, refundableMinor(row())]).toEqual([
		200, 2000, 3000,
	]);
});

it("never clears a block on weaker refund reads across generated schedules", async () => {
	const t = await makeInstance();
	const provider = fake(t);
	const original = provider.fetchOrder.bind(provider);
	const originalDetail = provider.fetchRefund?.bind(provider);
	if (!originalDetail) throw new Error("expected refund reads");
	const ctx = await t.context();
	const engine = { callbacks: undefined };
	/** A refund GET that answers an older or partial version of the record. */
	type Weak = "unknown" | "lower" | "pending";
	interface Step {
		stale?: true;
		list: "current" | "previous" | "omit-a" | "none";
		down?: readonly string[];
		named?: readonly string[];
		weak?: Weak;
	}
	const kinds: Record<string, Step> = {
		fresh: { list: "current" },
		// Round 9's rejected pass: b is seen while a's read times out.
		"omit-a,a-down,name-b": { list: "omit-a", down: ["a"], named: ["b"] },
		"none,weak-unknown": { list: "none", weak: "unknown" },
		"none,weak-lower": { list: "none", weak: "lower" },
		"stale,previous,weak-pending": { stale: true, list: "previous", weak: "pending" },
	};
	const weaken = (op: PaymentMoneyOperation, weak: Weak | undefined): PaymentMoneyOperation => {
		const state = op.state ?? "succeeded";
		if (weak === "unknown") return { ...op, state: "unknown", amountMinor: 0 };
		if (weak === "lower" && state !== "failed")
			return { ...op, amountMinor: Math.floor(op.amountMinor / 2) };
		if (weak === "pending" && state === "succeeded") return { ...op, state: "pending" };
		return op;
	};
	const names = Object.keys(kinds);
	let runs = 0;
	let blocked = 0;
	for (const a of names)
		for (const b of names)
			for (const c of names)
				for (const d of names) {
					const plan = [a, b, c, d];
					provider.fetchOrder = original;
					provider.fetchRefund = originalDetail;
					const { row, ops, providerOrderId } = await fixture(t);
					const live = new Map<string, number>();
					const failed = new Set<string>();
					const see = (op: PaymentMoneyOperation) => {
						if (op.kind !== "refunded") return;
						if ((op.state ?? "succeeded") === "failed") failed.add(op.id);
						else live.set(op.id, Math.max(live.get(op.id) ?? 0, op.amountMinor));
					};
					let listView = ops.map((op) => ({ ...op }));
					let down: readonly string[] = [];
					let weak: Weak | undefined;
					provider.fetchOrder = async (orderId, c) => {
						const state = await original(orderId, c);
						const operations = listView.map((op) => ({ ...op }));
						for (const op of operations) see(op);
						return {
							...state,
							operations,
							refundedAmountMinor: operations
								.filter((op) => op.kind === "refunded" && (op.state ?? "succeeded") === "succeeded")
								.reduce((sum, op) => sum + op.amountMinor, 0),
						};
					};
					provider.fetchRefund = async (orderId, refundId, c) => {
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
						for (const [id, amountMinor] of live) if (!failed.has(id)) known += amountMinor;
						const standing = readLedger(order.appliedOperations).discrepancy;
						if (standing) blocked++;
						const available = standing ? 0 : refundableMinor(order);
						expect(available, label).toBeLessThanOrEqual(Math.max(0, captured - known));
					};
					// The provider: a 3,000 refund opens, then fails; then a separate 9,000 refund succeeds.
					const events = [
						() => ops.push(refund("a", 3000, { state: "pending" })),
						() => {
							ops[ops.findIndex((op) => op.id === "a")] = refund("a", 0, { state: "failed" });
						},
						() => ops.push(refund("b", 9000)),
					];
					let cached = row();
					for (const [index, name] of plan.entries()) {
						const step = kinds[name] as Step;
						const previous = ops.map((op) => ({ ...op }));
						events[index]?.();
						const views = {
							current: ops,
							previous,
							"omit-a": ops.filter((op) => op.id !== "a"),
							none: ops.filter((op) => op.kind !== "refunded"),
						};
						listView = views[step.list].map((op) => ({ ...op }));
						down = step.down ?? [];
						weak = step.weak;
						const planned = step.stale ? cached : row();
						cached = row();
						await reconcileOrder(ctx, engine, provider, planned, providerOrderId, {
							refundIds: (step.named ?? []).filter((id) => ops.some((op) => op.id === id)),
						}).catch(() => undefined);
						check(`${plan.join(" | ")} step ${index}`);
					}
					// Lists and refund reads catch up: the order converges, and the block clears.
					listView = ops.map((op) => ({ ...op }));
					down = [];
					weak = undefined;
					for (let i = 0; i < 2; i++)
						await reconcileOrder(ctx, engine, provider, row(), providerOrderId).catch(
							() => undefined,
						);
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
	provider.fetchOrder = original;
	provider.fetchRefund = originalDetail;
	expect(runs).toBe(names.length ** 4);
	expect(blocked).toBeGreaterThan(0);
}, 240000);

it("keeps the IDs a typed refund-reply or refund-read error names in the block", async () => {
	const t = await makeInstance();
	const { post, block, providerOrderId } = await fixture(t);
	const provider = fake(t);
	const send = provider.refund.bind(provider);
	provider.refund = async () => {
		throw new PaymentProviderError("fake", "the reply refunds more than was captured", {
			discrepancy: true,
			refundIds: ["reply-refund"],
			voidIds: ["reply-void"],
		});
	};
	const sent = await post("refund", request);
	expect([sent.status, sent.body.code, typeof sent.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		"string",
	]);
	expect(block()).toMatchObject({ refundIds: ["reply-refund"], voidIds: ["reply-void"] });
	provider.refund = send;
	// A refund's own read that names another refund in the same rejected money.
	provider.fetchRefund = async (_order, refundId) => {
		throw new PaymentProviderError("fake", "the refund contradicts its charge", {
			discrepancy: true,
			refundIds: [refundId, "sibling"],
		});
	};
	await t.webhook({ type: "refund", orderId: providerOrderId, refundId: "named" });
	expect(block()?.refundIds).toEqual(["named", "reply-refund", "sibling"]);
	expect(block()?.voidIds).toEqual(["reply-void"]);
});

// ---------------------------------------------------------------------------------------------
// I1: a verified refund outcome the stored money cannot take records a block, never a 500.

it("records a block when a recovered refund outcome meets a stale local reservation", async () => {
	const t = await makeInstance();
	const { post, ops, row, block, orderReferenceId } = await fixture(t);
	t.gateway.refundMode = "lost";
	const big = { merchantRefundId: "big", totalAmount: amount("90.00") };
	const lost = await post("refund", big);
	expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	const landed = ops.findIndex((op) => op.kind === "refunded");
	const [own] = ops.splice(landed, 1);
	if (!own) throw new Error("expected the lost refund on the provider");
	// The order's lists lag the lost request's refund; a dashboard refund is pending there.
	ops.push(refund("dashboard", 3000, { state: "pending" }));
	await post("reconcile");
	expect(row().pendingRefundAmountMinor).toBe(3000);
	// The dashboard refund fails on the provider; the identity lookup finds the 9,000 refund.
	ops.splice(-1, 1, own, refund("dashboard", 0, { state: "failed" }));
	t.ageCommands(orderReferenceId);
	t.gateway.refundMode = "succeeded";
	const retry = await post("refund", big);
	expect([retry.status, retry.body.code, retry.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		lost.body.commandId,
	]);
	expect(block()?.refundIds).toEqual([own.id]);
	expect(readCommands(row().moneyCommands)[0]).toMatchObject({ state: "pending" });
	expect(t.gateway.callsOf("refund")).toHaveLength(1);
	// The next read sees the failure and the refund: the block clears and the 9,000 is booked.
	await post("reconcile");
	expect([block(), row().refundedAmountMinor, row().pendingRefundAmountMinor]).toEqual([
		undefined,
		9000,
		0,
	]);
});

// ---------------------------------------------------------------------------------------------
// I2: incomplete discovery keeps the order scheduled, with backoff, until a complete read.

it("re-reads an incomplete Tap discovery with backoff until a complete read books the missing refund", async () => {
	const { api, t, row, post } = await tapFixture();
	api.refundOnProvider(9);
	api.patch((charge) => {
		delete charge.refunds;
	});
	const list = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValue(new Error("service unavailable"));
	expect((await post("reconcile")).status).toBe(200);
	const marker = () => readLedger(row().appliedOperations).incompleteRead;
	const first = marker();
	expect(first).toBeDefined();
	expect(row().nextReconcileAt).not.toBeNull();
	const due = () => {
		(t.orderRow() as Record<string, unknown>).nextReconcileAt = new Date(Date.now() - 1000);
	};
	const delays: number[] = [];
	for (let attempt = 1; attempt <= 3; attempt++) {
		due();
		const before = Date.now();
		const swept = await t.sweep();
		expect(swept.checked).toBe(1);
		// Nothing changed: the marker keeps its generation, and the sweeper backs off.
		expect(marker()).toEqual(first);
		expect(row().reconcileAttempts).toBe(attempt);
		delays.push(new Date(String(row().nextReconcileAt)).getTime() - before);
	}
	expect(delays[0]).toBeGreaterThanOrEqual(4 * 60_000);
	expect(delays[1]).toBeGreaterThan(delays[0] ?? 0);
	expect(delays[2]).toBeGreaterThan(delays[1] ?? 0);
	// Not due yet: the sweeper leaves it.
	expect((await t.sweep()).checked).toBe(0);
	list.mockRestore();
	due();
	await t.sweep();
	// Changed for round 11 I1: the first complete read books the refund and confirms the marker; the
	// order stays scheduled for one more complete read at least DISCOVERY_CONFIRM_MS later, which
	// clears it.
	expect(row().refundedAmountMinor).toBe(900);
	expect(marker()?.confirmedAt).toBeDefined();
	expect(row().nextReconcileAt).not.toBeNull();
	const stored = t.orderRow() as Record<string, unknown>;
	const ledger = readLedger(String(stored.appliedOperations));
	if (ledger.incompleteRead)
		ledger.incompleteRead.confirmedAt = new Date(Date.now() - 6 * 60_000).toISOString();
	stored.appliedOperations = writeLedger(ledger);
	due();
	await t.sweep();
	expect(marker()).toBeUndefined();
	expect([row().refundedAmountMinor, row().nextReconcileAt ?? null]).toEqual([900, null]);
	expect(t.callbacks.filter((c) => c.type === "onRefunded")).toHaveLength(1);
});

// ---------------------------------------------------------------------------------------------
// I4: explicit totals an incomplete snapshot cannot explain limit spending.

it("limits spending to what an incomplete snapshot's totals leave, and money moved later never hides in them", async () => {
	const t = await makeInstance();
	const { post, row } = await fixture(t);
	t.gateway.snapshotOverrides.push((state) => ({
		...state,
		refundedAmountMinor: 9000,
		incomplete: "detail page unavailable",
	}));
	expect((await post("reconcile")).status).toBe(200);
	// Round 13: the unexplained 9,000 is held by a discrepancy block (it replaced the spending bound).
	const held = readLedger(row().appliedOperations).discrepancy;
	expect(held?.unexplained?.refunds).toMatchObject({ requiredMinor: 9000, unexplainedMinor: 9000 });
	expect(refundableMinor(row())).toBe(1000);
	// While the money is unexplained, refunds and voids wait, whatever their amount.
	expect((await post("void")).body.code).toBe("PROVIDER_DISCREPANCY");
	const small = await post("refund", { merchantRefundId: "small", totalAmount: amount("10.00") });
	expect(small.body.code).toBe("PROVIDER_DISCREPANCY");
	expect(t.gateway.callsOf("refund")).toHaveLength(0);
	// A complete read that lists nothing does not explain it; only the operator's lift does, and the
	// audit records the waived amount.
	expect((await post("reconcile")).status).toBe(200);
	const lift = await post("resolve-discrepancy", {
		generation: held?.generation,
		reason: "support confirmed no refund was made",
	});
	expect([lift.status, lift.body.outcome, (lift.body.resolution as Audit).unexplained]).toEqual([
		200,
		"lifted",
		{ refunds: { requiredMinor: 9000, countedMinor: 0 } },
	]);
	expect(refundableMinor(row())).toBe(10000);
});

it("clears the unexplained hold once a complete read lists the refunds the totals stood for", async () => {
	const t = await makeInstance();
	const { post, row, ops } = await fixture(t);
	t.gateway.snapshotOverrides.push((state) => ({
		...state,
		refundedAmountMinor: 9000,
		incomplete: "detail page unavailable",
	}));
	await post("reconcile");
	ops.push(refund("dashboard", 9000));
	await post("reconcile");
	// Round 14 (decision 2): the complete read books the listed 9,000 but no longer clears the hold
	// on its own (no read can tell which money explains it); the operator checks and lifts it.
	const held = readLedger(row().appliedOperations).discrepancy;
	expect(held?.unexplained?.refunds).toMatchObject({ requiredMinor: 9000, unexplainedMinor: 9000 });
	expect([row().refundedAmountMinor, refundableMinor(row())]).toEqual([9000, 0]);
	const lifted = await post("resolve-discrepancy", {
		generation: held?.generation,
		reason: "the dashboard refund is the 9,000",
	});
	expect([lifted.status, lifted.body.outcome]).toEqual([200, "lifted"]);
	expect(
		(lifted.body.resolution as { unexplained: { refunds?: unknown } }).unexplained.refunds,
	).toEqual({
		requiredMinor: 9000,
		countedMinor: 9000,
	});
	expect(readLedger(row().appliedOperations).discrepancy).toBeUndefined();
	// Counted once: the listed refund, not the listed refund and the earlier total.
	expect([row().refundedAmountMinor, refundableMinor(row())]).toEqual([9000, 1000]);
});

it("holds an unexplained refunded total against the single refund on a single-refund provider", async () => {
	const g = new FakeGateway();
	const t = await makeInstance({
		gateway: g,
		providers: { fake: fakeProvider("fake", g, { capabilities: { multipleRefunds: false } }) },
	});
	const { post } = await fixture(t);
	g.snapshotOverrides.push((state) => ({
		...state,
		refundedAmountMinor: 4000,
		incomplete: "detail page unavailable",
	}));
	await post("reconcile");
	// Round 13: the block holding the unexplained 4,000 refuses the refund before any allowance check.
	const sent = await post("refund", { merchantRefundId: "rest", totalAmount: amount("60.00") });
	expect(sent.body.code).toBe("PROVIDER_DISCREPANCY");
	expect(refundAllowanceUsed(t.orderRow() as unknown as OrderRecord)).toBe(true);
	expect(g.callsOf("refund")).toHaveLength(0);
});

// ---------------------------------------------------------------------------------------------
// I6: a provisional completion keeps the dispatch's protection for every operator decision.

it("refuses an operator confirmation of a provisional match while its own dispatch may be in flight", async () => {
	const t = await makeInstance();
	const { ops, post, row } = await fixture(t);
	const provider = fake(t);
	const send = provider.refund.bind(provider),
		waiting = deferred(),
		go = deferred();
	provider.refund = async (...args) => {
		waiting.resolve();
		await go.promise;
		return send(...args);
	};
	const running = post("refund", request);
	await waiting.promise;
	let confirmation: Awaited<ReturnType<typeof post>> | undefined;
	try {
		ops.push(refund("dashboard", 3000, { reference: "r" }));
		await post("reconcile");
		const [entry] = readCommands(row().moneyCommands);
		expect(entry).toMatchObject({ state: "completed", binding: { reference: "r" } });
		// Confirming the dashboard refund as the command's would withdraw its reservation.
		confirmation = await post("resolve-command", {
			commandId: entry?.id,
			outcome: "applied",
			refundId: "dashboard",
		});
		expect(refundableMinor(row())).toBe(4000);
	} finally {
		go.resolve();
	}
	expect((await running).status).toBe(200);
	expect(confirmation?.status).toBe(409);
	// The command's own reply superseded the provisional match: both refunds are booked.
	expect([row().refundedAmountMinor, refundableMinor(row())]).toEqual([6000, 4000]);
});

// ---------------------------------------------------------------------------------------------
// I7: an operator's final amount entered too high can be corrected down to the recorded success.

it("corrects a final amount entered too high only to the recorded success, keeping the audit trail", async () => {
	const t = await makeInstance();
	const { post, ops, row } = await fixture(t);
	ops.push(refund("partial", 3000, { state: "pending" }));
	await post("reconcile");
	const resolve = (value: string) =>
		post("resolve-refund", { refundId: "partial", settledAmount: amount(value) });
	expect((await resolve("15.00")).body.refund).toBe("updated");
	ops[ops.length - 1] = refund("partial", 1000);
	await post("reconcile");
	// Repeating the too-high decision is still a decision a later success could match.
	expect((await resolve("15.00")).body.refund).toBe("unchanged");
	// Any amount but the recorded success contradicts the evidence.
	for (const value of ["12.00", "5.00"])
		expect((await resolve(value)).body.code, value).toBe("MONEY_COMMAND_CONFLICT");
	const corrected = await resolve("10.00");
	expect(corrected.body).toMatchObject({
		refund: "corrected",
		previousSettledAmountMinor: 1500,
		releasedAmountMinor: 2000,
		pendingReleaseAmountMinor: 0,
	});
	const entry = Object.values(readLedger(row().appliedOperations).entries).find(
		(candidate) => candidate.id === "partial",
	);
	// Round 20: operator decisions live on the refund's one money state (`money.decision`).
	expect(entry).toMatchObject({ money: { decision: { settledMinor: 1000, superseded: [1500] } } });
	expect([row().pendingRefundAmountMinor, refundableMinor(row())]).toEqual([0, 9000]);
});

// ---------------------------------------------------------------------------------------------
// Stored shapes.

it("stores retained refund evidence and the incomplete-discovery marker canonically and strictly", () => {
	const ledger: Ledger = {
		entries: {},
		discrepancy: {
			reason: "refunds would exceed",
			observedAt: "2026-12-01T00:00:00.000Z",
			generation: "g-1",
			refundIds: ["b", "a"],
			refundEvidence: {
				b: { list: succeeded(900), detail: succeeded(900) },
				a: { list: pending(3000) },
			},
		},
		// Round 11: the marker carries a confirmation. Round 13: unexplained money is on the block.
		incompleteRead: {
			generation: "i-1",
			observedAt: "2026-12-01T00:00:00.000Z",
			confirmedAt: "2026-12-01T00:01:00.000Z",
		},
	};
	if (ledger.discrepancy)
		ledger.discrepancy.unexplained = {
			refunds: {
				requiredMinor: 9000,
				unexplainedMinor: 9000,
				raisedAt: "2026-12-01T00:00:00.000Z",
			},
		};
	const written = String(writeLedger(ledger));
	expect(writeLedger(readLedger(written))).toBe(written);
	expect(readLedger(written)).toMatchObject({
		discrepancy: {
			refundIds: ["a", "b"],
			refundEvidence: ledger.discrepancy?.refundEvidence,
			unexplained: ledger.discrepancy?.unexplained,
		},
		incompleteRead: ledger.incompleteRead,
	});
	const corrupt = (mutate: (parsed: Record<string, Record<string, unknown>>) => void) => {
		const parsed = JSON.parse(written);
		mutate(parsed);
		return () => readLedger(JSON.stringify(parsed));
	};
	// Evidence for an ID the block does not require, money of 0, an unknown state, a marker without a
	// generation: refused like any other invalid stored data.
	expect(
		corrupt((p) => {
			(p.discrepancy as { refundEvidence: Record<string, unknown> }).refundEvidence.c = {
				list: succeeded(1),
			};
		}),
	).toThrow(/invalid money ledger/);
	expect(
		corrupt((p) => {
			(p.discrepancy as { refundEvidence: Record<string, unknown> }).refundEvidence.a = {
				list: pending(0),
			};
		}),
	).toThrow(/invalid money ledger/);
	expect(
		corrupt((p) => {
			(p.discrepancy as { refundEvidence: Record<string, unknown> }).refundEvidence.a = {
				list: { state: "failed", amountMinor: 5 },
			};
		}),
	).toThrow(/invalid money ledger/);
	expect(
		corrupt((p) => {
			delete p.incompleteRead?.generation;
		}),
	).toThrow(/invalid money ledger/);
	// A pre-release marker that still carries spending amounts is refused, never silently dropped.
	expect(
		corrupt((p) => {
			(p.incompleteRead as Record<string, unknown>).unexplainedRefundedMinor = 9000;
		}),
	).toThrow(/invalid money ledger/);
	// A hold without its time, or an unexplained amount above its requirement.
	const hold = (p: Record<string, Record<string, unknown>>) =>
		(p.discrepancy?.unexplained as { refunds: Record<string, unknown> }).refunds;
	expect(
		corrupt((p) => {
			delete hold(p).raisedAt;
		}),
	).toThrow(/invalid money ledger/);
	expect(
		corrupt((p) => {
			hold(p).requiredMinor = 100;
		}),
	).toThrow(/invalid money ledger/);
	// A pre-release spending bound is refused, never dropped (dropping it would release money).
	expect(
		corrupt((p) => {
			p.spendingBound = {
				observedAt: "2026-12-01T00:00:00.000Z",
				unexplainedRefundedMinor: 9000,
				reportedRefundedMinor: 9000,
			};
		}),
	).toThrow(/invalid money ledger/);
});

it("answers a reconcile discrepancy with 409 whether the engine or the adapter rejected the money", async () => {
	const t = await makeInstance();
	const { post, ops, block } = await fixture(t);
	// The engine refuses the snapshot: refunds beyond the capture.
	ops.push(refund("bad", 11000));
	const engineLevel = await post("reconcile");
	expect([engineLevel.status, engineLevel.body.code]).toEqual([409, "RECONCILE_FAILED"]);
	expect(block()?.refundIds).toContain("bad");
	ops.pop();
	// The adapter types the same kind of rejection: the same 409, and the block keeps its IDs.
	t.gateway.fetchFailure = new PaymentProviderError("fake", "refund above its charge", {
		discrepancy: true,
		refundIds: ["typed"],
	});
	const typed = await post("reconcile");
	expect([typed.status, typed.body.code]).toEqual([409, "RECONCILE_FAILED"]);
	expect(block()?.refundIds).toEqual(expect.arrayContaining(["bad", "typed"]));
	// A provider outage stays a 502: a retry may fix it.
	t.gateway.fetchFailure = new PaymentProviderError("fake", "upstream down", { status: 503 });
	const outage = await post("reconcile");
	expect([outage.status, outage.body.code]).toEqual([502, "RECONCILE_FAILED"]);
});
