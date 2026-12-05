import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { type OrderRecord, reduceFacts, refundableMinor } from "../../src/payments/plugins/order";
import { assertSnapshotTotals } from "../../src/payments/plugins/snapshot";
import {
	deferred,
	FakeGateway,
	fakeProvider,
	type Instance,
	makeInstance,
	settledCheckout,
} from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { tapApi } from "./_tap-api";

function refund(
	id: string,
	amountMinor: number,
	extra: Partial<PaymentMoneyOperation> = {},
): PaymentMoneyOperation {
	return { id, amountMinor, kind: "refunded", currency: "SAR", state: "succeeded", ...extra };
}
const command = { merchantRefundId: "r", totalAmount: { amount: "30.00", currency: "SAR" } };
const finalAmount = (refundId: string, amount: string) => ({
	refundId,
	settledAmount: { amount, currency: "SAR" },
});

function fake(t: Instance) {
	const provider = t.providers.fake;
	if (!provider) throw new Error("expected the fake provider");
	return provider;
}

async function fixture(t: Instance) {
	const { providerOrderId, orderReferenceId } = await settledCheckout(t);
	const post = (path: string, body: unknown = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/${path}`, {
			headers: t.adminHeaders,
			body,
		});
	const row = () => t.orderRow(orderReferenceId) as unknown as OrderRecord;
	const block = () => readLedger(row().appliedOperations).discrepancy;
	const ops = t.gateway.order(providerOrderId).operations;
	return { t, providerOrderId, orderReferenceId, post, row, ops, block };
}

it("a second observation verifies every detail required by the block at commit", async () => {
	const waiting = deferred(),
		resume = deferred();
	let pause = false;
	// Round 16 moved `onPayload` after the money write, so the pause sits in the slow delivery's
	// order read instead: its row is already loaded, as before, when the other delivery blocks it.
	const t = await makeInstance();
	const { providerOrderId, block } = await fixture(t);
	const provider = fake(t);
	const readOrder = provider.fetchOrder.bind(provider);
	provider.fetchOrder = async (...args) => {
		if (pause) {
			pause = false;
			waiting.resolve();
			await resume.promise;
		}
		return readOrder(...args);
	};
	pause = true;
	let detailReads = 0;
	provider.fetchRefund = async () => {
		detailReads++;
		throw new PaymentProviderError("fake", "inconsistent refund detail", { discrepancy: true });
	};
	const laterRead = t.webhook({ type: "updated", orderId: providerOrderId, deliveryId: "slow" });
	await waiting.promise;
	try {
		await t.webhook({
			type: "refund",
			orderId: providerOrderId,
			refundId: "detail",
			deliveryId: "named",
		});
		expect(block()?.refundIds).toEqual(["detail"]);
		// Wait past the strict millisecond boundary. The paused request already loaded its row.
		await new Promise((resolve) => setTimeout(resolve, 6));
	} finally {
		resume.resolve();
	}
	await laterRead;
	expect(block()?.refundIds, `detail fetched ${detailReads} time(s)`).toEqual(["detail"]);
});

it("a refused normalized snapshot retains evidence from a simultaneous typed detail error", async () => {
	const { t, providerOrderId, ops, block, post } = await fixture(await makeInstance());
	fake(t).fetchRefund = async () => {
		throw new PaymentProviderError("fake", "unresolved detail", { discrepancy: true });
	};
	ops.push(refund("excess", 11000));
	await t.webhook({ type: "refund", orderId: providerOrderId, refundId: "detail" });
	// The aggregate write throws first; the typed detail still joins the block, beside every live
	// refund of the rejected observation (round 9 blocker: list refunds are required evidence too).
	expect(block()?.refundIds).toEqual(["detail", "excess"]);
	ops.pop();
	await post("reconcile");
	expect(block()?.refundIds).toEqual(["detail", "excess"]);
});

it("clears a block only by the generation a read planned against, whatever the clocks say", async () => {
	const { t, row, ops, post } = await fixture(await makeInstance());
	ops.push(refund("excess", 11000));
	await post("reconcile");
	const blocked = readLedger(row().appliedOperations).discrepancy;
	expect(blocked?.generation).toEqual(expect.any(String));
	// The provider corrects the impossible refund: its own read now verifies it as failed.
	ops[ops.length - 1] = refund("excess", 0, { state: "failed" });
	const consistent = row();
	const options = { owes: () => false, logger: { warn: () => {} } };
	const provider = { id: "fake" };
	// A write planned against another (or no) generation leaves the block, even with a clock far ahead.
	for (const clearsDiscrepancy of [undefined, "an-older-generation"]) {
		const stale = reduceFacts(consistent, provider, [], {
			...options,
			now: new Date(Date.now() + 86_400_000),
			...(clearsDiscrepancy ? { clearsDiscrepancy } : {}),
		});
		expect(stale.patch?.appliedOperations, String(clearsDiscrepancy)).toBeUndefined();
	}
	// The matching generation clears it, even with a clock far behind the block's recording time.
	const cleared = reduceFacts(consistent, provider, [], {
		...options,
		now: new Date(0),
		clearsDiscrepancy: String(blocked?.generation),
	});
	expect(readLedger(String(cleared.patch?.appliedOperations ?? null)).discrepancy).toBeUndefined();
	// End to end: the next reconciliation planned from the blocked row clears it at once, with no wait.
	expect((await post("reconcile")).status).toBe(200);
	expect(readLedger(row().appliedOperations).discrepancy).toBeUndefined();
	expect(refundableMinor(row())).toBe(10000);
	void t;
});

it("reports only the amount actually released by a partial settlement", async () => {
	const { post, ops, row } = await fixture(await makeInstance());
	ops.push(refund("p", 3000, { state: "pending" }));
	await post("reconcile");
	const result = await post("resolve-refund", finalAmount("p", "10.00"));
	expect([result.status, row().pendingRefundAmountMinor, result.body.releasedAmountMinor]).toEqual([
		200, 3000, 0,
	]);
});

it("allows a corrected final settlement when new provider money invalidates the old one", async () => {
	const { post, ops, row } = await fixture(await makeInstance());
	ops.push(refund("p", 3000, { state: "pending" }));
	await post("reconcile");
	ops[ops.length - 1] = refund("p", 1000);
	await post("reconcile");
	await post("resolve-refund", finalAmount("p", "10.00"));
	expect(row().pendingRefundAmountMinor ?? 0).toBe(0);
	ops[ops.length - 1] = refund("p", 1500);
	await post("reconcile");
	expect(row().pendingRefundAmountMinor).toBe(1500);
	const correction = await post("resolve-refund", finalAmount("p", "15.00"));
	expect([correction.status, row().pendingRefundAmountMinor]).toEqual([200, 0]);
});

it("keeps an unresolved keyed command when the operator denial contradicts its native refund", async () => {
	const g = new FakeGateway();
	const { t, post, row, ops, orderReferenceId } = await fixture(
		await makeInstance({
			gateway: g,
			providers: {
				fake: fakeProvider("fake", g, { capabilities: { refundsCarryRequestKey: true } }),
			},
		}),
	);
	g.refundMode = "dropped";
	const lost = await post("refund", command);
	const pending = readCommands(row().moneyCommands)[0];
	if (pending?.state !== "pending") throw new Error("expected pending");
	ops.push(refund("part", 1000, { requestKey: String(pending.requestKey) }));
	await post("reconcile");
	expect(refundableMinor(row())).toBe(6000);
	t.ageCommands(orderReferenceId);
	const denied = await post("resolve-command", {
		commandId: lost.body.commandId,
		outcome: "not_applied",
	});
	expect([denied.status, refundableMinor(row())]).toEqual([409, 6000]);
});

it("returns the discrepancy and the command ID during an unresolved refund's grace period", async () => {
	const { post, t, ops, block } = await fixture(await makeInstance());
	t.gateway.refundMode = "dropped";
	const first = await post("refund", command);
	ops.push(refund("excess", 11000));
	await post("reconcile");
	expect(block()).toBeDefined();
	const retry = await post("refund", command);
	expect([retry.status, retry.body.code, retry.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		first.body.commandId,
	]);
});

it("reserves an in-flight request beside a different refund under a reusable reference", async () => {
	const { post, t, ops, row } = await fixture(await makeInstance());
	const entered = deferred(),
		resume = deferred();
	const provider = fake(t);
	const send = provider.refund.bind(provider);
	provider.refund = async (...args) => {
		entered.resolve();
		await resume.promise;
		return send(...args);
	};
	const inFlight = post("refund", command);
	await entered.promise;
	let during = 0;
	try {
		ops.push(refund("dashboard", 3000, { reference: "r" }));
		await post("reconcile");
		during = refundableMinor(row());
	} finally {
		resume.resolve();
	}
	const reply = await inFlight;
	expect(reply.status).toBe(200);
	expect([during, row().refundedAmountMinor, refundableMinor(row())]).toEqual([4000, 6000, 4000]);
});

it("a subsequent reference-only report does not replace the operator's named correction", async () => {
	const { post, t, ops, row } = await fixture(await makeInstance());
	t.gateway.refundMode = "dropped";
	const lost = await post("refund", command);
	ops.push(refund("dashboard", 3000, { reference: "r" }));
	await post("reconcile");
	// Past the dispatch's in-flight grace, which a provisional completion keeps (round 10 I6).
	t.ageCommands();
	const corrected = await post("resolve-command", {
		commandId: lost.body.commandId,
		outcome: "applied",
		refundId: "verified",
	});
	expect(corrected.status).toBe(200);
	ops.push(refund("another-dashboard", 3000, { reference: "r" }));
	await post("reconcile");
	expect({
		available: refundableMinor(row()),
		command: readCommands(row().moneyCommands)[0],
	}).toMatchObject({
		available: 1000,
		command: { awaiting: { refundId: "verified", rejectedRefundIds: ["dashboard"] } },
	});
});

it("a keyed provider's anonymous identity lookup cannot settle a keyed reservation", async () => {
	const g = new FakeGateway();
	const provider = fakeProvider("fake", g, { capabilities: { refundsCarryRequestKey: true } });
	const { post, row } = await fixture(
		await makeInstance({ gateway: g, providers: { fake: provider } }),
	);
	g.refundMode = "dropped";
	await post("refund", command);
	provider.findRefund = async () => ({ status: "found", operation: refund("keyless", 3000) });
	const retry = await post("refund", command);
	expect([retry.status, readCommands(row().moneyCommands)[0]?.state]).toEqual([409, "pending"]);
});

it("keeps a typed identity-lookup discrepancy from permitting a first effective re-send", async () => {
	const g = new FakeGateway();
	const provider = fakeProvider("fake", g, {
		capabilities: { replayableRefundWindowMs: 86400000 },
	});
	const { post, t, block, orderReferenceId } = await fixture(
		await makeInstance({ gateway: g, providers: { fake: provider } }),
	);
	g.refundMode = "dropped";
	await post("refund", command);
	t.ageCommands(orderReferenceId);
	provider.findRefund = async () => {
		throw new PaymentProviderError("fake", "inconsistent refund evidence", { discrepancy: true });
	};
	const before = g.calls.filter((c) => c.method === "refund").length;
	const retry = await post("refund", command);
	expect([
		g.calls.filter((c) => c.method === "refund").length - before,
		!!block(),
		retry.body.code,
	]).toEqual([0, true, "PROVIDER_DISCREPANCY"]);
});

it("shows the actual reserve beside a partial-settlement decision on a pending Tap refund", async () => {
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
	const start = await t.startCheckout({ provider: "tap", orderReferenceId: "tap-pending" });
	expect(start.status).toBe(200);
	api.show("charge-captured-sar");
	const post = (path: string, body: unknown = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/${path}`, {
			body,
			headers: t.adminHeaders,
		});
	const pending = api.refundOnProvider(3);
	pending.status = "PENDING";
	expect((await post("reconcile")).status).toBe(200);
	expect(t.orderRow().pendingRefundAmountMinor).toBe(300);
	const decision = await post("resolve-refund", finalAmount(String(pending.id), "1.00"));
	expect([
		decision.status,
		t.orderRow().pendingRefundAmountMinor,
		decision.body.releasedAmountMinor,
	]).toEqual([200, 300, 0]);
});

// Enumerate permutations by inserting each item at every position, then independently enumerate
// every bit mask of cuts between adjacent items.
function schedules<T>(items: T[]) {
	let permutations: T[][] = [[]];
	for (const item of items)
		permutations = permutations.flatMap((sequence) =>
			Array.from({ length: sequence.length + 1 }, (_, i) => [
				...sequence.slice(0, i),
				item,
				...sequence.slice(i),
			]),
		);
	return permutations.flatMap((sequence) =>
		Array.from({ length: 2 ** (sequence.length - 1) }, (_, mask) => {
			const batches: T[][] = [];
			for (const [i, item] of sequence.entries()) {
				if (i === 0 || mask & (1 << (i - 1))) batches.push([]);
				batches[batches.length - 1]?.push(item);
			}
			return batches;
		}),
	);
}

it("conserves money across grouped facts, corrections, partial resolutions and block transitions", async () => {
	const t = await makeInstance();
	let runs = 0;
	for (const batches of schedules(["actual", "partial", "void"] as const)) {
		// Rotate both operator actions across write boundaries, including before and after the facts.
		for (const phase of [0, 1]) {
			const { post, row, ops, block } = await fixture(t);
			const firstCallback = t.callbacks.findIndex(
				(c) => c.ctx.orderReferenceId === row().orderReferenceId,
			);
			t.gateway.refundMode = "dropped";
			const lost = await post("refund", command);
			expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
			const pending = readCommands(row().moneyCommands)[0];
			if (pending?.state !== "pending") throw new Error("expected a reserved command");
			const key = String(pending.requestKey);
			ops.push(
				refund("dashboard", 3000, { reference: "r" }),
				refund("p", 2000, { state: "pending" }),
			);
			expect((await post("reconcile")).status).toBe(200);
			const verify = () => {
				const order = row();
				const {
					capturedAmountMinor: c = 0,
					refundedAmountMinor: r = 0,
					voidedAmountMinor: v = 0,
					pendingRefundAmountMinor: p = 0,
				} = order;
				expect(
					Math.min(c ?? 0, r ?? 0, v ?? 0, p ?? 0, refundableMinor(order)),
				).toBeGreaterThanOrEqual(0);
				expect((r ?? 0) + (v ?? 0) + (p ?? 0)).toBeLessThanOrEqual(c ?? 0);
				const callbacks = t.callbacks
					.slice(firstCallback)
					.filter((e) => e.ctx.orderReferenceId === order.orderReferenceId);
				expect(new Set(callbacks.map((e) => e.ctx.callbackId)).size).toBe(callbacks.length);
				const amounts = { onCaptured: 0, onRefunded: 0, onVoided: 0 };
				for (const cb of callbacks) {
					if (cb.type in amounts)
						amounts[cb.type as keyof typeof amounts] += Number(
							(cb.ctx.event as { amountMinor?: number }).amountMinor ?? 0,
						);
				}
				expect(Object.values(amounts)).toEqual([c ?? 0, r ?? 0, v ?? 0]);
			};
			const facts = {
				actual: refund("actual", 3000, { requestKey: key, reference: "r" }),
				partial: refund("p", 500),
				void: { id: "v", currency: "SAR", kind: "voided", amountMinor: 7000 } as const,
			};
			for (let i = 0; i <= batches.length; i++) {
				if (i === (phase === 0 ? 0 : batches.length)) {
					// Past the in-flight grace a provisional completion keeps (round 10 I6).
					t.ageCommands(row().orderReferenceId);
					const corrected = await post("resolve-command", {
						commandId: lost.body.commandId,
						outcome: "applied",
						refundId: "actual",
					});
					expect(corrected.status).toBe(200);
					verify();
				}
				if (i === Math.floor(batches.length / 2)) {
					t.gateway.fetchFailure = new PaymentProviderError("fake", "inconsistent read", {
						discrepancy: true,
					});
					await post("reconcile");
					t.gateway.fetchFailure = null;
					expect(block()).toBeDefined();
					const decision = await post("resolve-refund", finalAmount("p", "5.00"));
					expect(decision.status).toBe(200);
					verify();
					await new Promise((resolve) => setTimeout(resolve, 2));
					await post("reconcile");
					expect(block()).toBeUndefined();
				}
				const batch = batches[i];
				if (!batch) break;
				for (const fact of batch) {
					if (fact === "partial")
						ops.splice(
							ops.findIndex((op) => op.id === "p"),
							1,
						);
					ops.push(facts[fact]);
				}
				const before = t.callbacks.length;
				expect((await post("reconcile")).status).toBe(200);
				const order = row();
				for (const callback of t.callbacks.slice(before))
					expect(callback.ctx.totals).toEqual({
						capturedAmountMinor: order.capturedAmountMinor,
						refundedAmountMinor: order.refundedAmountMinor ?? 0,
						voidedAmountMinor: order.voidedAmountMinor ?? 0,
					});
				verify();
				const after = t.callbacks.length;
				await post("reconcile");
				expect(t.callbacks.length).toBe(after);
			}
			expect(row()).toMatchObject({
				refundedAmountMinor: 6500,
				voidedAmountMinor: 3500,
				pendingRefundAmountMinor: 0,
			});
			expect(readCommands(row().moneyCommands)[0]).toMatchObject({
				state: "completed",
				result: { refundId: "actual" },
			});
			runs++;
		}
	}
	expect(runs).toBe(48);
}, 60000);

it.each([
	"cached local row",
	"matching list and detail",
] as const)("keeps a Tap refund protected across lagging lists (%s)", async (mode) => {
	const api = tapApi();
	const provider = api.provider;
	const t = await makeInstance({
		providers: { tap: provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Fixture order",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	expect(
		(await t.startCheckout({ provider: "tap", orderReferenceId: "tap-list-race" })).status,
	).toBe(200);
	api.show("charge-captured-sar");
	const id = api.lastId();
	const first = api.refundOnProvider(3);
	first.status = "PENDING";
	const reconcile = () =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/reconcile`, {
			headers: t.adminHeaders,
			body: {},
		});
	expect((await reconcile()).status).toBe(200);
	const row = () => t.orderRow() as unknown as OrderRecord;
	expect(row().pendingRefundAmountMinor).toBe(300);
	const beforeBlock = structuredClone(row());

	// The 300 refund failed before the 900 refund succeeded. Both provider balances fit the charge.
	first.status = "FAILED";
	const second = api.refundOnProvider(9);
	let includeSecond = mode === "matching list and detail";
	const readOrder = provider.fetchOrder.bind(provider);
	provider.fetchOrder = async (...args) => {
		// Serve an older view in both lists. Individual GETs still see the current refunds.
		const current = [...api.refunds];
		api.refunds.clear();
		if (includeSecond) api.refunds.set(String(second.id), second);
		try {
			return await readOrder(...args);
		} finally {
			for (const [key, value] of current) api.refunds.set(key, value);
		}
	};
	let firstDetailOffline = true;
	const detailReads: string[] = [];
	const readDetail = provider.fetchRefund.bind(provider);
	provider.fetchRefund = async (...args) => {
		detailReads.push(args[1]);
		if (args[1] === first.id && firstDetailOffline) throw new Error("detail timed out");
		return readDetail(...args);
	};
	const ctx = await t.context();
	const { reconcileOrder } = await import("../../src/payments/plugins/reconcile");
	const engine = { callbacks: undefined };
	await expect(
		reconcileOrder(ctx, engine, provider, row(), id, { refundIds: [String(second.id)] }),
	).rejects.toThrow(/exceed/);
	expect(readLedger(row().appliedOperations).discrepancy).toBeDefined();
	if (mode === "cached local row")
		expect(readLedger(row().appliedOperations).discrepancy?.refundIds).toContain(second.id);
	includeSecond = false;
	firstDetailOffline = false;
	detailReads.length = 0;
	await new Promise((resolve) => setTimeout(resolve, 5));
	// The webhook dispatcher can retain this row across onPayload before calling reconcileOrder.
	await reconcileOrder(
		ctx,
		engine,
		provider,
		mode === "cached local row" ? beforeBlock : row(),
		id,
	);
	const current = row();
	if (readLedger(current.appliedOperations).discrepancy) return;
	expect({
		available: refundableMinor(current),
		secondDetailRead: detailReads.includes(String(second.id)),
	}).toEqual({
		available: 150,
		secondDetailRead: true,
	});
});

it("returns the recorded discrepancy when an apparently lagging void read has excessive money", async () => {
	const { post, providerOrderId, t, ops, block } = await fixture(await makeInstance());
	fake(t).voidPayment = async () => ({ providerOrderId, status: "voided", raw: {} });
	ops.push(refund("excess", 11000));
	const result = await post("void");
	expect(block()).toBeDefined();
	expect([result.status, result.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
});

it("returns the cancel command ID when its verifying fetch throws a typed discrepancy", async () => {
	const t = await makeInstance();
	const pending = await t.startCheckout();
	const id = String(pending.body.providerOrderId);
	t.gateway.fetchFailure = new PaymentProviderError("fake", "contradictory checkout money", {
		discrepancy: true,
	});
	const result = await t.http("POST", `/gcc-payments/admin/orders/${id}/cancel`, {
		headers: t.adminHeaders,
		body: {},
	});
	const saved = readCommands(String(t.orderRow().moneyCommands))[0];
	expect(saved?.state).toBe("pending");
	expect([result.status, result.body.code, result.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		saved?.id,
	]);
});

// ---------------------------------------------------------------------------------------------
// Adapter review B2 and I5, engine side: an incomplete snapshot never answers a block, and a typed
// discrepancy a refund preflight saw is persisted although nothing was sent.

it("keeps a discrepancy that only the Tap refund collection can answer when that collection fails", async () => {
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
	const started = await t.http("POST", "/gcc-payments/checkout", {
		headers: t.user,
		body: { provider: "tap", orderReferenceId: "incomplete-discovery" },
	});
	expect(started.status).toBe(200);
	api.show("charge-captured-sar");
	const admin = (action: string, body = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/${action}`, {
			headers: t.adminHeaders,
			body,
		});
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	expect((await admin("reconcile")).status).toBe(200);
	api.refundOnProvider(11);
	api.patch((charge) => {
		delete charge.refunds;
	});
	await admin("reconcile");
	expect(ledger().discrepancy?.reason).toMatch(/exceed/i);
	vi.spyOn(api.provider.client, "listRefunds").mockRejectedValue(
		new Error("collection unavailable"),
	);
	await admin("reconcile");
	const blocked = Boolean(ledger().discrepancy);
	const before = api.requests.filter((r) => r.method === "POST" && r.path === "/v2/refunds").length;
	await admin("refund", {
		merchantRefundId: "after-incomplete-read",
		totalAmount: { amount: "1.00", currency: "SAR" },
	});
	const after = api.requests.filter((r) => r.method === "POST" && r.path === "/v2/refunds").length;
	expect({ blocked, dispatched: after - before }).toEqual({ blocked: true, dispatched: 0 });
});

it("persists a money contradiction first observed during Moyasar's refund preflight", async () => {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.00", currency: "SAR" },
				description: "Review order",
			}),
		},
	});
	const start = await t.http("POST", "/gcc-payments/checkout", {
		headers: t.user,
		body: { provider: "moyasar", orderReferenceId: "preflight" },
	});
	expect(start.status).toBe(200);
	api.show("invoice-paid");
	const command = (action: string, body = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/${action}`, {
			headers: t.adminHeaders,
			body,
		});
	expect((await command("reconcile")).status).toBe(200);
	api.patch((invoice) => {
		const payment = (invoice.payments as Array<{ refunded: number }>)[0];
		if (payment) payment.refunded = 1100;
	});
	const send = vi.spyOn(api.provider.client, "refundPayment");
	const result = await command("refund", {
		totalAmount: { amount: "1.00", currency: "SAR" },
		merchantRefundId: "preflight",
	});
	expect(send).not.toHaveBeenCalled();
	const row = t.orderRow() as unknown as OrderRecord;
	expect({
		status: result.status,
		code: result.body.code,
		commandId: result.body.commandId,
		blocked: Boolean(readLedger(row.appliedOperations).discrepancy),
		// Nothing was sent: the command was released as a refused first dispatch.
		commands: readCommands(row.moneyCommands).length,
	}).toEqual({
		status: 409,
		code: "PROVIDER_DISCREPANCY",
		commandId: undefined,
		blocked: true,
		commands: 0,
	});
});

// ---------------------------------------------------------------------------------------------
// Incomplete snapshots (adapter review B2): what they list is booked, they never answer a block.

it("books what an incomplete snapshot lists but never clears a block with it", async () => {
	const { t, providerOrderId, ops, row, post, block } = await fixture(await makeInstance());
	ops.push(refund("excess", 11000));
	await post("reconcile");
	const raised = block();
	expect(raised?.refundIds).toEqual(["excess"]);
	// The provider corrects the impossible refund and records a new one, but its refund list fails:
	// the adapter marks the snapshot incomplete, and its totals report more than it lists.
	ops[ops.length - 1] = refund("excess", 0, { state: "failed" });
	ops.push(refund("listed", 1000));
	t.gateway.snapshotOverrides.push((state) => ({
		...state,
		refundedAmountMinor: state.refundedAmountMinor + 4000,
		incomplete: "refund list page 2 failed",
	}));
	expect((await post("reconcile")).status).toBe(200);
	// Booked, and not cleared. Round 13: the 4,000 the read reported beyond its list joins the
	// standing block as unexplained money (booked 1,000 + 4,000 required), under a new generation, so
	// a pass planned before it cannot clear it.
	const held = block();
	expect(row().refundedAmountMinor).toBe(1000);
	expect(held?.generation).not.toBe(raised?.generation);
	expect(held?.unexplained?.refunds).toMatchObject({ requiredMinor: 5000, unexplainedMinor: 4000 });
	// A complete read that lists only 1,000 is an older projection: the block stands, holding the
	// 4,000 still unexplained (5,000 available is captured less booked less held), and refunds wait.
	expect((await post("reconcile")).status).toBe(200);
	expect([block()?.generation, refundableMinor(row())]).toEqual([held?.generation, 5000]);
	void providerOrderId;
});

it("never lets an incomplete snapshot cover a required refund on a provider without refund reads", async () => {
	const g = new FakeGateway();
	const provider = fakeProvider("fake", g);
	delete provider.fetchRefund;
	const { t, ops, post, block } = await fixture(
		await makeInstance({ gateway: g, providers: { fake: provider } }),
	);
	ops.push(refund("excess", 11000));
	await post("reconcile");
	expect(block()?.refundIds).toEqual(["excess"]);
	ops[ops.length - 1] = refund("excess", 0, { state: "failed" });
	// It lists the required refund, but it is incomplete: it covers nothing.
	t.gateway.snapshotOverrides.push((state) => ({ ...state, incomplete: "capped" }));
	await post("reconcile");
	expect(block()).toBeDefined();
	// Without refund reads, a complete snapshot that lists every required refund covers them.
	await post("reconcile");
	expect(block()).toBeUndefined();
});

it("still rejects an incomplete snapshot that lists more money than its totals", () => {
	const order = { currency: "SAR" } as Pick<OrderRecord, "currency">;
	const remote = {
		providerOrderId: "p",
		status: "partially_refunded" as const,
		totalAmount: { amount: "100.00", currency: "SAR" as const },
		capturedAmountMinor: 10000,
		refundedAmountMinor: 1000,
		operations: [
			{ id: "c", kind: "captured" as const, amountMinor: 10000, currency: "SAR" as const },
			refund("r", 2000),
		],
		incomplete: "list failed",
		raw: {},
	};
	expect(() => assertSnapshotTotals(order, remote)).toThrow(/disagree/);
	expect(() => assertSnapshotTotals(order, { ...remote, refundedAmountMinor: 3000 })).not.toThrow();
	const { incomplete: _partial, ...complete } = remote;
	expect(() => assertSnapshotTotals(order, { ...complete, refundedAmountMinor: 3000 })).toThrow(
		/disagree/,
	);
});

// ---------------------------------------------------------------------------------------------
// Error precedence under a standing block (nit), typed replies, and operator input order.

it("answers a pending void's immediate retry with the standing block and its command ID", async () => {
	const { t, post, block } = await fixture(await makeInstance());
	fake(t).voidPayment = async () => {
		throw new Error("socket hang up");
	};
	const first = await post("void");
	expect(first.body.code).toBe("VOID_OUTCOME_UNKNOWN");
	t.gateway.fetchFailure = new PaymentProviderError("fake", "contradictory money", {
		discrepancy: true,
	});
	await post("reconcile");
	t.gateway.fetchFailure = null;
	expect(block()).toBeDefined();
	const before = t.gateway.calls.length;
	const retry = await post("void");
	expect([retry.status, retry.body.code, retry.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		first.body.commandId,
	]);
	expect(t.gateway.calls.slice(before).some((call) => call.method === "voidPayment")).toBe(false);
});

it("answers a cancel its read cannot settle with a standing block and its command ID", async () => {
	const t = await makeInstance();
	const pending = await t.startCheckout();
	const id = String(pending.body.providerOrderId);
	const cancel = () =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/cancel`, {
			headers: t.adminHeaders,
			body: {},
		});
	t.gateway.fetchFailure = new PaymentProviderError("fake", "contradictory checkout money", {
		discrepancy: true,
	});
	await t.http("POST", `/gcc-payments/admin/orders/${id}/reconcile`, {
		headers: t.adminHeaders,
		body: {},
	});
	t.gateway.fetchFailure = null;
	// The provider accepts the cancel but still reports the checkout payable.
	fake(t).cancelCheckout = async () => ({ providerOrderId: id, status: "canceled", raw: {} });
	const result = await cancel();
	const saved = readCommands(String(t.orderRow().moneyCommands))[0];
	expect([result.status, result.body.code, result.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		saved?.id,
	]);
});

it("blocks on a typed discrepancy in a refund reply and keeps the command reserved", async () => {
	const { t, post, row, block } = await fixture(await makeInstance());
	fake(t).refund = async () => {
		throw new PaymentProviderError("fake", "the reply reports more refunded than captured", {
			discrepancy: true,
		});
	};
	const result = await post("refund", command);
	const [pending] = readCommands(row().moneyCommands);
	expect([result.status, result.body.code, result.body.commandId, pending?.state]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		pending?.id,
		"pending",
	]);
	expect(block()).toBeDefined();
	expect(refundableMinor(row())).toBe(7000);
});

it("validates a final settlement's amount before the refund's state (400, not 409)", async () => {
	const { post, ops } = await fixture(await makeInstance());
	ops.push(refund("done", 3000));
	await post("reconcile");
	const zero = await post("resolve-refund", finalAmount("done", "0.00"));
	expect([zero.status, zero.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	const whole = await post("resolve-refund", finalAmount("done", "30.00"));
	expect([whole.status, whole.body.code]).toEqual([400, "INVALID_AMOUNT"]);
	// A valid amount on a refund that reserves nothing is a conflict with its state. Round 21 (Neon
	// blocker 1) gave it its own code: with no dispute, omission or reserved rest there is nothing to
	// decide (it was the generic MONEY_COMMAND_CONFLICT).
	const valid = await post("resolve-refund", finalAmount("done", "10.00"));
	expect([valid.status, valid.body.code]).toEqual([409, "NOTHING_TO_RESOLVE"]);
});

it("records both decisions when a final settlement is corrected, and refuses an uninvalidated change", async () => {
	const { post, ops, row } = await fixture(await makeInstance());
	ops.push(refund("p", 3000, { state: "pending" }));
	await post("reconcile");
	const first = await post("resolve-refund", finalAmount("p", "10.00"));
	expect(first.body).toMatchObject({
		refund: "updated",
		releasedAmountMinor: 0,
		pendingReleaseAmountMinor: 2000,
	});
	// No newer money: changing the decision contradicts the operator's earlier word.
	expect((await post("resolve-refund", finalAmount("p", "12.00"))).body.code).toBe(
		"MONEY_COMMAND_CONFLICT",
	);
	ops[ops.length - 1] = refund("p", 1500);
	await post("reconcile");
	const corrected = await post("resolve-refund", finalAmount("p", "15.00"));
	expect(corrected.body).toMatchObject({
		refund: "corrected",
		previousSettledAmountMinor: 1000,
		releasedAmountMinor: 1500,
		pendingReleaseAmountMinor: 0,
	});
	const entry = Object.values(readLedger(row().appliedOperations).entries).find(
		(candidate) => candidate.id === "p",
	);
	// Round 20: operator decisions live on the refund's one money state (`money.decision`).
	expect(entry).toMatchObject({ money: { decision: { settledMinor: 1500, superseded: [1000] } } });
	expect((await post("resolve-refund", finalAmount("p", "15.00"))).body.refund).toBe("unchanged");
});

it("logs the direct void's follow-up failure with the schedule the order actually has", async () => {
	const { t, post, row } = await fixture(await makeInstance());
	const ctx = await t.context();
	const warn = vi.spyOn(ctx.context.logger, "warn");
	t.gateway.fetchFailure = new Error("read unavailable");
	const result = await post("void");
	t.gateway.fetchFailure = null;
	expect([result.status, row().status]).toEqual([200, "voided"]);
	const message = warn.mock.calls.map((call) => String(call[0])).find((m) => m.includes("void of"));
	expect(message).toMatch(/no further read is scheduled/);
});

// ---------------------------------------------------------------------------------------------
// Clock skew and stale rows (round 9 important 2): only the plan's generation decides.

it("ignores clock skew in both directions when a block clears", async () => {
	const { t, providerOrderId, ops, row, block, post } = await fixture(await makeInstance());
	const provider = fake(t);
	const ctx = await t.context();
	const engine = { callbacks: undefined } as never;
	const { reconcileOrder } = await import("../../src/payments/plugins/reconcile");
	const stale = row();
	ops.push(refund("excess", 11000));
	await post("reconcile");
	expect(block()).toBeDefined();
	ops[ops.length - 1] = refund("excess", 0, { state: "failed" });
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		// A worker whose clock runs an hour ahead, holding a row loaded before the block, whose
		// re-plan cannot verify the required refund: the block stays.
		vi.setSystemTime(Date.now() + 3_600_000);
		const read = provider.fetchRefund?.bind(provider);
		if (!read) throw new Error("expected refund reads");
		provider.fetchRefund = async () => {
			throw new Error("detail timed out");
		};
		await reconcileOrder(ctx, engine, provider, stale, providerOrderId).catch(() => undefined);
		expect(block()).toBeDefined();
		provider.fetchRefund = read;
		// A worker whose clock runs two hours behind the block's recording time, planning from the
		// blocked row and verifying every required refund: the block clears at once.
		vi.setSystemTime(Date.now() - 3 * 3_600_000);
		await reconcileOrder(ctx, engine, provider, row(), providerOrderId);
		expect(block()).toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
});

it("re-plans once when a clean read meets a block its row did not carry", async () => {
	const { t, providerOrderId, ops, row, block, post } = await fixture(await makeInstance());
	const provider = fake(t);
	const ctx = await t.context();
	const { reconcileOrder } = await import("../../src/payments/plugins/reconcile");
	const stale = row();
	ops.push(refund("excess", 11000));
	await post("reconcile");
	ops[ops.length - 1] = refund("excess", 0, { state: "failed" });
	const asked: string[] = [];
	const read = provider.fetchRefund?.bind(provider);
	provider.fetchRefund = async (order, refundId, c) => {
		asked.push(refundId);
		if (!read) throw new Error("no reads");
		return read(order, refundId, c);
	};
	await reconcileOrder(ctx, { callbacks: undefined } as never, provider, stale, providerOrderId);
	// The stale plan read nothing it was not told about; the re-plan read the required refund.
	expect([asked, block()]).toEqual([["excess"], undefined]);
});

// ---------------------------------------------------------------------------------------------
// Generated interleavings of block raises and clears (round 9 blocker).

it("never forgets observed refund money across generated block raises, stale rows and lagging lists", async () => {
	const t = await makeInstance();
	const provider = fake(t);
	const original = provider.fetchOrder.bind(provider);
	const originalDetail = provider.fetchRefund?.bind(provider);
	if (!originalDetail) throw new Error("expected refund reads");
	const ctx = await t.context();
	const engine = { callbacks: undefined } as never;
	const { reconcileOrder } = await import("../../src/payments/plugins/reconcile");
	/**
	 * One reconciliation: which row it plans from (`stale`: loaded before the previous step), what
	 * the provider's list shows, which refund reads time out, and which refunds a trigger names.
	 */
	interface Step {
		stale?: true;
		list: "current" | "previous" | "omit-a" | "none";
		down?: readonly string[];
		named?: readonly string[];
	}
	const kinds: Record<string, Step> = {
		fresh: { list: "current" },
		// The rejected pass of the review's blocker: b is seen while a's read times out.
		"omit-a,a-down,name-b": { list: "omit-a", down: ["a"], named: ["b"] },
		"none,b-down": { list: "none", down: ["b"] },
		none: { list: "none" },
		"stale,none": { stale: true, list: "none" },
		"stale,none,b-down": { stale: true, list: "none", down: ["b"] },
		"previous,all-down": { list: "previous", down: ["a", "b"] },
	};
	const names = Object.keys(kinds);
	const plans: string[][] = [];
	for (const a of names)
		for (const b of names) for (const c of names) for (const d of names) plans.push([a, b, c, d]);
	let runs = 0;
	let blocked = 0;
	for (const plan of plans) {
		// Each run starts its own order with the provider's ordinary reads.
		provider.fetchOrder = original;
		provider.fetchRefund = originalDetail;
		const { row, ops, providerOrderId } = await fixture(t);
		// What the engine has seen, from any read, accepted or rejected.
		const live = new Map<string, number>();
		const failed = new Set<string>();
		const see = (op: PaymentMoneyOperation) => {
			if (op.kind !== "refunded") return;
			if ((op.state ?? "succeeded") === "failed") failed.add(op.id);
			else live.set(op.id, Math.max(live.get(op.id) ?? 0, op.amountMinor));
		};
		let listView = ops.map((op) => ({ ...op }));
		let down: readonly string[] = [];
		provider.fetchOrder = async (id, c) => {
			const state = await original(id, c);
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
		provider.fetchRefund = async (id, refundId, c) => {
			if (down.includes(refundId)) throw new Error("detail timed out");
			const op = await originalDetail(id, refundId, c);
			see(op);
			return op;
		};
		const check = (label: string) => {
			const order = row();
			const { capturedAmountMinor: c, refundedAmountMinor: r } = order;
			const p = order.pendingRefundAmountMinor ?? 0;
			const v = order.voidedAmountMinor ?? 0;
			expect(r + p + v, label).toBeLessThanOrEqual(c);
			let known = 0;
			for (const [id, amount] of live) if (!failed.has(id)) known += amount;
			const block = readLedger(order.appliedOperations).discrepancy;
			if (block) blocked++;
			const available = block ? 0 : refundableMinor(order);
			expect(available, label).toBeLessThanOrEqual(Math.max(0, c - known));
		};
		// The provider: a 3,000 refund opens, then fails; then a separate 9,000 refund succeeds.
		const events = [
			() => ops.push(refund("a", 3000, { state: "pending" })),
			() => {
				const index = ops.findIndex((op) => op.id === "a");
				ops[index] = refund("a", 0, { state: "failed" });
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
		for (let i = 0; i < 2; i++)
			await reconcileOrder(ctx, engine, provider, row(), providerOrderId).catch(() => undefined);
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
	// The schedules do raise blocks: the invariants were checked under them.
	expect(blocked).toBeGreaterThan(0);
}, 180000);

it("never clears a newer raise that landed between a read's plan and its write", async () => {
	const { t, providerOrderId, ops, block, post } = await fixture(await makeInstance());
	const provider = fake(t);
	ops.push(refund("excess", 11000));
	await post("reconcile");
	const first = block();
	expect(first?.refundIds).toEqual(["excess"]);
	ops[ops.length - 1] = refund("excess", 0, { state: "failed" });
	const read = provider.fetchOrder.bind(provider);
	const detail = provider.fetchRefund?.bind(provider);
	if (!detail) throw new Error("expected refund reads");
	const planned = deferred(),
		resume = deferred();
	let pause = true;
	provider.fetchOrder = async (...args) => {
		if (pause) {
			pause = false;
			planned.resolve();
			await resume.promise;
		}
		return read(...args);
	};
	let lateDown = false;
	provider.fetchRefund = async (order, refundId, c) => {
		if (refundId === "late") {
			if (lateDown) throw new Error("detail timed out");
			throw new PaymentProviderError("fake", "refund larger than its charge", {
				discrepancy: true,
			});
		}
		return detail(order, refundId, c);
	};
	// Worker A plans against the first raise and pauses inside its snapshot read.
	const reconciling = post("reconcile");
	await planned.promise;
	try {
		// Meanwhile another observation raises the block again, requiring a refund A never planned.
		await t.webhook({ type: "refund", orderId: providerOrderId, refundId: "late" });
		expect(block()?.refundIds).toEqual(["excess", "late"]);
		expect(block()?.generation).not.toBe(first?.generation);
		lateDown = true;
	} finally {
		resume.resolve();
	}
	await reconciling;
	// A verified everything the first raise required, but its write met the newer generation; its
	// one re-plan could not verify `late`, so the block stands.
	expect(block()?.refundIds).toEqual(["excess", "late"]);
});
