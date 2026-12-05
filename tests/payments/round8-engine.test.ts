/**
 * Round 8 engine review (`review-r8-engine.md`): the reviewer's repros, ported, plus the coverage
 * their fixes add. Blocker 1: a dashboard refund under the command's merchant reference must not
 * release the command's reservation or become its answer. Important 1–7, the nit and judgment 9.
 */
import { describe, expect, it } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentProvider, ProviderCapabilities } from "../../src/payments/core/provider";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readCallbacks, readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../src/payments/plugins/order";
import { needsReconcile } from "../../src/payments/plugins/schedule";
import { TAP_CAPABILITIES } from "../../src/payments/providers/tap";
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

/** The instance's fake provider, which tests patch in place. */
function fakeOf(t: Instance): PaymentProvider {
	const provider = t.providers.fake;
	if (!provider) throw new Error("no fake provider");
	return provider;
}

function apply(row: OrderRecord, facts: OrderFact[]): OrderRecord {
	const { patch } = reduceFacts(row, { id: "test" }, facts, {
		owes: () => true,
		logger: { warn() {} },
		now: new Date(0),
	});
	return patch ? { ...row, ...patch, version: (row.version ?? 0) + 1 } : row;
}
function paid(withCommand = false) {
	const row: OrderRecord = {
		id: "order",
		orderReferenceId: "order",
		provider: "test",
		providerOrderId: "p",
		amountMinor: 10000,
		currency: "SAR",
		status: "new",
		capturedAmountMinor: 0,
		refundedAmountMinor: 0,
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};
	const captured = apply(row, [{ kind: "captured", currency: "SAR", amountMinor: 10000, id: "c" }]);
	return withCommand
		? {
				...captured,
				moneyCommands: JSON.stringify([
					{
						id: "cmd",
						key: '["refund","r"]',
						hash: "h",
						state: "pending",
						providerOrderId: "p",
						operation: "refund",
						amountMinor: 3000,
						currency: "SAR",
						requestKey: "k",
						reference: "r",
						reservedAt: 1,
					},
				]),
			}
		: captured;
}

// Pick each unused fact, then independently choose whether to begin a write with it.
function* schedules<T>(left: T[], batches: T[][] = []): Generator<T[][]> {
	if (!left.length) yield batches;
	for (const [i, fact] of left.entries()) {
		const rest = left.filter((_, j) => j !== i);
		yield* schedules(rest, [...batches, [fact]]);
		const last = batches.at(-1);
		if (last) yield* schedules(rest, [...batches.slice(0, -1), [...last, fact]]);
	}
}
function refund(
	id: string,
	amountMinor: number,
	state: "pending" | "succeeded" | "failed",
	key?: string,
): OrderFact {
	return {
		kind: "refund",
		id,
		amountMinor,
		state,
		currency: "SAR",
		reference: "r",
		...(key ? { requestKey: key } : {}),
	};
}
it("conserves booked money and sums signed callbacks across all 192 write schedules", () => {
	let count = 0;
	for (const batches of schedules<OrderFact>([
		refund("refund", 3000, "pending"),
		refund("refund", 1000, "succeeded"),
		{ kind: "voided", id: "provisional" },
		{ kind: "voided", id: "specified", amountMinor: 8000 },
	])) {
		let row = paid();
		for (const facts of batches) {
			const before = readCallbacks(row.callbacks).owed.length;
			row = apply(row, facts);
			expect(apply(row, facts)).toEqual(row);
			const captured = row.capturedAmountMinor ?? 0,
				refunded = row.refundedAmountMinor ?? 0;
			const voided = row.voidedAmountMinor ?? 0,
				pending = row.pendingRefundAmountMinor ?? 0;
			expect(
				Math.min(captured, refunded, voided, pending, refundableMinor(row)),
			).toBeGreaterThanOrEqual(0);
			expect(refunded + voided + pending).toBeLessThanOrEqual(captured);
			const events = readCallbacks(row.callbacks).owed;
			expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
			for (const event of events.slice(before))
				expect(event.totals).toEqual({
					capturedAmountMinor: captured,
					refundedAmountMinor: refunded,
					voidedAmountMinor: voided,
				});
			for (const [type, total] of [
				["captured", captured],
				["refunded", refunded],
				["voided", voided],
			] as const) {
				expect(
					events.reduce((sum, e) => sum + (e.type === type ? (e.amountMinor ?? 0) : 0), 0),
				).toBe(total);
			}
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
		refund("dashboard", 3000, "succeeded"),
		refund("actual", 3000, "succeeded", "k"),
	])) {
		let row = paid(true);
		for (const batch of batches) row = apply(row, batch);
		expect(row.refundedAmountMinor).toBe(6000);
		values.add(refundableMinor(row));
	}
	expect([...values].sort()).toEqual([4000]);
});

it("keeps a disputed operation from answering a pending command on a live report", () => {
	const op = refund("r1", 3000, "pending", "k");
	const facts: OrderFact[] = ["k", "other"].map(
		(key) => ({ ...op, request: { key } }) as OrderFact,
	);
	const row = apply(paid(true), facts);
	expect(readLedger(row.appliedOperations).entries["test:refunded:r1"]).toMatchObject({
		request: null,
	});
	expect(readCommands(row.moneyCommands)[0]).toMatchObject({ state: "pending" });
});

async function tapOrder() {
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
	const start = await t.http("POST", "/gcc-payments/checkout", {
		headers: t.user,
		body: { provider: "tap", orderReferenceId: "review" },
	});
	expect(start.status).toBe(200);
	const admin = (path: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/${path}`, {
			headers: t.adminHeaders,
			body,
		});
	api.show("charge-captured-sar");
	expect((await admin("reconcile")).status).toBe(200);
	return { api, t, admin };
}

it("lets support confirm the real Tap refund when a dashboard refund appeared first", async () => {
	const { api, t, admin } = await tapOrder();
	let sentReference: Record<string, unknown> = {};
	api.onRefund = (body) => {
		sentReference = body.reference as Record<string, unknown>;
		throw new TypeError("response lost");
	};
	const lost = await admin("refund", {
		merchantRefundId: "same",
		totalAmount: { amount: "2.00", currency: "SAR" },
	});
	expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	api.refundOnProvider(2, { merchant: "same" });
	expect((await admin("reconcile")).status).toBe(200);
	// Tap refunds the engine sends always carry its key: a keyless refund under the same merchant
	// reference is not this command's, so the command stays pending and keeps its reservation.
	expect(readCommands(String(t.orderRow().moneyCommands))[0]).toMatchObject({
		id: lost.body.commandId,
		state: "pending",
	});
	const interim = refundableMinor(t.orderRow() as unknown as OrderRecord);
	const actual = api.refundOnProvider(2, sentReference);
	expect((await admin("reconcile")).status).toBe(200);
	const stored = t.orderRow() as unknown as OrderRecord;
	expect(stored.refundedAmountMinor).toBe(400);
	expect(readCommands(stored.moneyCommands)[0]).toMatchObject({
		state: "completed",
		result: { refundId: actual.id },
	});
	const resolution = await admin("resolve-command", {
		commandId: lost.body.commandId,
		outcome: "applied",
		refundId: actual.id,
	});
	// Round 14 (decision 1): the command was answered by a Tap search, whose order is always
	// incomplete, so the order stays due for a confirming read; the money is settled.
	expect(needsReconcile(stored)).toBe(true);
	expect({ interim, available: refundableMinor(stored), status: resolution.status }).toEqual({
		interim: 650,
		available: 650,
		status: 200,
	});
	expect(resolution.body).toMatchObject({ command: "unchanged" });
});

// The Moyasar adapter raises its excessive-money rejection with `discrepancy: true`; the engine side
// is also covered with the fake provider below.
it("records a discrepancy when the Moyasar adapter rejects excessive payment money", async () => {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.00", currency: "SAR" },
				description: "Fixture order",
			}),
		},
	});
	const start = await t.http("POST", "/gcc-payments/checkout", {
		headers: t.user,
		body: { provider: "moyasar", orderReferenceId: "provider-error" },
	});
	expect(start.status).toBe(200);
	api.show("invoice-paid");
	const refresh = () =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/reconcile`, {
			headers: t.adminHeaders,
			body: {},
		});
	expect((await refresh()).status).toBe(200);
	api.patch((invoice) => {
		const payments = invoice.payments as Array<Record<string, unknown>>;
		if (payments[0]) payments[0].refunded = 1100;
	});
	expect((await refresh()).status).toBeGreaterThanOrEqual(400);
	expect(readLedger(String(t.orderRow().appliedOperations)).discrepancy).toMatchObject({
		reason: expect.stringMatching(/payment amounts are inconsistent/),
	});
});

it("records a discrepancy when the Tap adapter rejects refunds beyond the capture", async () => {
	const { api, t, admin } = await tapOrder();
	api.patch((charge) => {
		charge.refunds = { refund: [{ id: "re_excess", amount: 11, status: "REFUNDED" }] };
	});
	expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	expect(readLedger(String(t.orderRow().appliedOperations)).discrepancy).toMatchObject({
		reason: expect.stringMatching(/exceed the captured amount/),
	});
	const refused = await admin("refund", {
		merchantRefundId: "after",
		totalAmount: { amount: "1.00", currency: "SAR" },
	});
	expect([refused.status, refused.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
});

it("records no discrepancy when a Tap read fails for a shape error", async () => {
	const { api, t, admin } = await tapOrder();
	api.patch((charge) => {
		charge.status = "WHATEVER";
	});
	expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	expect(readLedger(String(t.orderRow().appliedOperations)).discrepancy).toBeUndefined();
});

it("keeps a discrepancy caused by named detail until that detail can be verified again", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t);
	const p = fakeOf(t);
	p.fetchRefund = async () => ({
		id: "detail",
		kind: "refunded",
		state: "succeeded",
		amountMinor: 11000,
		currency: "SAR",
	});
	const named = () => t.webhook({ type: "refund", orderId: providerOrderId, refundId: "detail" });
	expect((await named()).status).toBeGreaterThanOrEqual(400);
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	expect(ledger().discrepancy).toBeDefined();
	p.fetchRefund = async () => {
		throw new Error("temporarily unavailable");
	};
	expect((await named()).status).toBeGreaterThanOrEqual(400);
	expect(ledger().discrepancy).toBeDefined();
});

it("refuses rows a pre-release build wrote instead of reading or migrating them (important 7)", () => {
	const persisted = JSON.stringify({
		entries: {
			"test:refunded:r": { kind: "refunded", id: "r", failed: { amounts: [0], requestKey: "k" } },
		},
	});
	const callback = JSON.stringify({
		owed: [
			{
				id: "test:captured:c",
				type: "captured",
				currency: "SAR",
				operationId: "c",
				amountMinor: 10000,
			},
		],
	});
	// Nothing was released with these shapes: an unreadable journal stops money from moving, and the
	// error names the cause instead of treating the row as empty.
	expect(() => readLedger(persisted)).toThrow(/pre-release build/);
	expect(() => readCallbacks(callback)).toThrow(/pre-release build/);
});

it("never calls the void adapter for a retry while a discrepancy is recorded", async () => {
	const t = await makeInstance();
	const { providerOrderId, orderReferenceId } = await settledCheckout(t);
	const admin = (path: string) =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/${path}`, {
			headers: t.adminHeaders,
			body: {},
		});
	let calls = 0;
	fakeOf(t).voidPayment = async () => {
		calls++;
		throw new Error("no reply");
	};
	expect((await admin("void")).body.code).toBe("VOID_OUTCOME_UNKNOWN");
	t.gateway.order(providerOrderId).operations.push({
		id: "excessive",
		kind: "refunded",
		state: "succeeded",
		amountMinor: 11000,
		currency: "SAR",
	});
	expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	expect(readLedger(String(t.orderRow().appliedOperations)).discrepancy).toBeDefined();
	t.ageCommands(orderReferenceId);
	const reply = await admin("void");
	expect({ calls, code: reply.body.code }).toEqual({ calls: 1, code: "PROVIDER_DISCREPANCY" });
});

it("returns the published discrepancy code when the refund resend claim is refused", async () => {
	const t = await makeInstance();
	const { providerOrderId, orderReferenceId } = await settledCheckout(t);
	const admin = (path: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/${path}`, {
			headers: t.adminHeaders,
			body,
		});
	t.gateway.refundMode = "dropped";
	const body = { merchantRefundId: "retry", totalAmount: { amount: "10.00", currency: "SAR" } };
	expect((await admin("refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.gateway.order(providerOrderId).operations.push({
		id: "excessive",
		kind: "refunded",
		state: "succeeded",
		amountMinor: 11000,
		currency: "SAR",
	});
	expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	t.ageCommands(orderReferenceId);
	let calls = 0;
	fakeOf(t).refund = async () => {
		calls++;
		throw new Error("unexpected refund");
	};
	const retry = await admin("refund", body);
	expect({ calls, code: retry.body.code, status: retry.status }).toEqual({
		calls: 0,
		code: "PROVIDER_DISCREPANCY",
		status: 409,
	});
});

it("keeps the verified Moyasar void even if the following invoice read times out", async () => {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.00", currency: "SAR" },
				description: "Fixture order",
			}),
		},
	});
	expect(
		(
			await t.http("POST", "/gcc-payments/checkout", {
				headers: t.user,
				body: { provider: "moyasar", orderReferenceId: "void-review" },
			})
		).status,
	).toBe(200);
	api.show("invoice-paid");
	const admin = (path: string) =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/${path}`, {
			headers: t.adminHeaders,
			body: {},
		});
	expect((await admin("reconcile")).status).toBe(200);
	const send = api.provider.voidPayment.bind(api.provider);
	let verified = 0;
	api.provider.voidPayment = async (...args) => {
		const reply = await send(...args);
		verified = reply.amountMinor ?? 0;
		api.readFailure = new Error("invoice read timed out");
		return reply;
	};
	await admin("void");
	expect(verified).toBe(1000);
	expect(t.orderRow().voidedAmountMinor ?? 0).toBe(1000);
});

it("resolves a standing discrepancy after the remote settles for less than the open amount, on the operator's word", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t);
	const ops = t.gateway.order(providerOrderId).operations;
	const partial = {
		id: "part",
		kind: "refunded" as const,
		state: "pending" as const,
		amountMinor: 3000,
		currency: "SAR" as const,
	};
	ops.push(partial);
	const admin = (path: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/${path}`, {
			headers: t.adminHeaders,
			body,
		});
	expect((await admin("reconcile")).status).toBe(200);
	ops.splice(
		ops.indexOf(partial),
		1,
		{ ...partial, state: "succeeded", amountMinor: 1000 },
		{ ...partial, id: "separate", state: "succeeded", amountMinor: 8000 },
	);
	for (let i = 0; i < 2; i++) expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	const row = t.orderRow() as unknown as OrderRecord;
	expect(readLedger(row.appliedOperations).discrepancy).toBeDefined();
	expect([
		row.pendingRefundAmountMinor,
		readCommands(row.moneyCommands).length,
		needsReconcile(row),
	]).toEqual([3000, 0, true]);
	// Time never releases the rest (P1); the refund is addressable on the admin order instead.
	const view = await t.http("GET", `/gcc-payments/admin/orders/${providerOrderId}`, {
		headers: t.adminHeaders,
	});
	expect(view.body.openRefunds).toEqual([
		{
			refundId: "part",
			state: "pending",
			requestedMinor: 3000,
			settledMinor: 0,
			reservedMinor: 3000,
		},
	]);
	expect(view.body.discrepancy).toMatchObject({ reason: expect.any(String) });
	const settle = (amount: string, refundId = "part") =>
		admin("resolve-refund", { refundId, settledAmount: { amount, currency: "SAR" } });
	expect((await settle("0.00")).body.code).toBe("INVALID_AMOUNT");
	expect((await settle("30.00")).body.code).toBe("INVALID_AMOUNT");
	expect((await settle("10.00", "nope")).status).toBe(404);
	// The operator verified on the dashboard that the provider settled 1,000 and treats it as final.
	const resolved = await settle("10.00");
	expect(resolved.status).toBe(200);
	expect(resolved.body).toMatchObject({
		refund: "updated",
		settledAmountMinor: 1000,
		releasedAmountMinor: 2000,
		order: { refundedAmountMinor: 9000, pendingRefundAmountMinor: 0, discrepancy: null },
	});
	const after = t.orderRow() as unknown as OrderRecord;
	expect(readLedger(after.appliedOperations).discrepancy).toBeUndefined();
	expect([refundableMinor(after), needsReconcile(after)]).toEqual([1000, false]);
	expect((await settle("10.00")).body).toMatchObject({ refund: "unchanged" });
	// Round 21 (Neon blocker 1): the refund is closed (1,000 settled, the rest released), so another
	// amount has nothing to decide (409 NOTHING_TO_RESOLVE; it was MONEY_COMMAND_CONFLICT).
	expect((await settle("20.00")).body.code).toBe("NOTHING_TO_RESOLVE");
});

it("keeps the rest reserved when the provider settles another amount than the operator stated", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t);
	const ops = t.gateway.order(providerOrderId).operations;
	ops.push({ id: "part", kind: "refunded", state: "pending", amountMinor: 3000, currency: "SAR" });
	const admin = (path: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/${path}`, {
			headers: t.adminHeaders,
			body,
		});
	expect((await admin("reconcile")).status).toBe(200);
	const resolved = await admin("resolve-refund", {
		refundId: "part",
		settledAmount: { amount: "10.00", currency: "SAR" },
	});
	expect(resolved.status).toBe(200);
	const op = ops.find((candidate) => candidate.id === "part");
	if (op) Object.assign(op, { state: "succeeded", amountMinor: 1500 });
	expect((await admin("reconcile")).status).toBe(200);
	const row = t.orderRow() as unknown as OrderRecord;
	expect([row.refundedAmountMinor, row.pendingRefundAmountMinor, needsReconcile(row)]).toEqual([
		1500,
		1500,
		true,
	]);
	// The provider reporting more than was settled only books more.
	if (op) op.amountMinor = 3000;
	expect((await admin("reconcile")).status).toBe(200);
	expect(t.orderRow()).toMatchObject({ refundedAmountMinor: 3000, pendingRefundAmountMinor: 0 });
});

it("preserves the owner of pending money when a conflicting reply explicitly names another request", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t);
	const refundCommand = (reference: string) =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/refund`, {
			headers: t.adminHeaders,
			body: { merchantRefundId: reference, totalAmount: { amount: "30.00", currency: "SAR" } },
		});
	t.gateway.refundMode = "pending";
	const first = await refundCommand("first");
	expect(first.status).toBe(200);
	const refundId = String(first.body.refundId);
	fakeOf(t).refund = async (_id, args) => ({
		providerOrderId,
		refundId,
		state: "failed",
		amountMinor: 0,
		raw: {},
		operations: [
			{
				kind: "refunded",
				id: refundId,
				currency: "SAR",
				state: "failed",
				amountMinor: 0,
				reference: "second",
				requestKey: String(args.idempotencyKey),
			},
		],
	});
	expect((await refundCommand("second")).body.code).toBe("MONEY_COMMAND_CONFLICT");
	const row = t.orderRow() as unknown as OrderRecord;
	expect([row.pendingRefundAmountMinor, refundableMinor(row)]).toEqual([3000, 4000]);
});

it("answers a Tap refund with the ID returned by its own completed dispatch", async () => {
	const { api, t, admin } = await tapOrder();
	const entered = deferred(),
		finish = deferred();
	let actual: unknown;
	api.onRefund = async (body) => {
		entered.resolve();
		await finish.promise;
		const reply = api.refundOnProvider(2, body.reference as Record<string, unknown>);
		actual = reply.id;
		return api.json(reply);
	};
	const answer = admin("refund", {
		merchantRefundId: "same",
		totalAmount: { amount: "2.00", currency: "SAR" },
	});
	await entered.promise;
	const dashboard = api.refundOnProvider(2, { merchant: "same" });
	try {
		expect((await admin("reconcile")).status).toBe(200);
	} finally {
		finish.resolve();
	}
	const reply = await answer;
	expect(actual).not.toBe(dashboard.id);
	expect(reply.status).toBe(200);
	expect(t.orderRow().refundedAmountMinor).toBe(400);
	expect(reply.body.refundId).toEqual(actual);
});

it("requires a consistent observation made after the discrepancy opened", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t);
	const provider = fakeOf(t);
	const read = provider.fetchOrder.bind(provider);
	const captured = deferred(),
		resume = deferred();
	let initial = true;
	provider.fetchOrder = async (...args) => {
		const remote = structuredClone(await read(...args));
		if (initial) {
			initial = false;
			captured.resolve();
			await resume.promise;
		}
		return remote;
	};
	const reconcile = () =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/reconcile`, {
			headers: t.adminHeaders,
			body: {},
		});
	const earlier = reconcile();
	await captured.promise;
	try {
		t.gateway.order(providerOrderId).operations.push({
			id: "excess",
			kind: "refunded",
			amountMinor: 11000,
			currency: "SAR",
			state: "succeeded",
		});
		expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
		expect(readLedger(String(t.orderRow().appliedOperations)).discrepancy).toBeDefined();
	} finally {
		resume.resolve();
	}
	await earlier;
	expect(readLedger(String(t.orderRow().appliedOperations)).discrepancy).toBeDefined();
});

it("never binds a Tap refund to a dashboard refund under its reference while the dispatch runs", async () => {
	// Tap declares `refundsCarryRequestKey`: a keyless refund reusing the merchant reference is not
	// the command's, so no provisional match is made and the command's own reply answers it.
	expect(TAP_CAPABILITIES.refundsCarryRequestKey).toBe(true);
	const { api, t, admin } = await tapOrder();
	const entered = deferred(),
		finish = deferred();
	let actual: unknown;
	api.onRefund = async (body) => {
		entered.resolve();
		await finish.promise;
		const reply = api.refundOnProvider(2, body.reference as Record<string, unknown>);
		actual = reply.id;
		return api.json(reply);
	};
	const answer = admin("refund", {
		merchantRefundId: "same",
		totalAmount: { amount: "2.00", currency: "SAR" },
	});
	await entered.promise;
	api.refundOnProvider(2, { merchant: "same" });
	try {
		expect((await admin("reconcile")).status).toBe(200);
		const during = readCommands(String(t.orderRow().moneyCommands))[0];
		expect(during).toMatchObject({ state: "pending" });
		expect(during).not.toHaveProperty("binding");
	} finally {
		finish.resolve();
	}
	const reply = await answer;
	expect(reply.body.refundId).toEqual(actual);
	const row = t.orderRow() as unknown as OrderRecord;
	expect([row.refundedAmountMinor, refundableMinor(row)]).toEqual([400, 650]);
	expect(readCommands(row.moneyCommands)[0]).toMatchObject({
		state: "completed",
		result: { refundId: actual },
	});
	expect(readCommands(row.moneyCommands)[0]).not.toHaveProperty("binding");
});

// ---------------------------------------------------------------------------------------------
// Blocker 1 on any provider: a provisional (reference-only) match, and what supersedes it

const SAME = { merchantRefundId: "same", totalAmount: { amount: "30.00", currency: "SAR" } };

function refundOp(
	id: string,
	extra: Partial<PaymentMoneyOperation> = {},
): PaymentMoneyOperation & { kind: "refunded" } {
	return {
		id,
		kind: "refunded",
		state: "succeeded",
		amountMinor: 3000,
		currency: "SAR",
		...extra,
	} as PaymentMoneyOperation & { kind: "refunded" };
}

async function fakeOrder(capabilities: Partial<ProviderCapabilities> = {}) {
	const gateway = new FakeGateway();
	const t = await makeInstance({
		gateway,
		providers: { fake: fakeProvider("fake", gateway, { capabilities }) },
	});
	const { providerOrderId, orderReferenceId } = await settledCheckout(t);
	const admin = (path: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/${path}`, {
			headers: t.adminHeaders,
			body,
		});
	const ops = t.gateway.order(providerOrderId).operations;
	const row = () => t.orderRow() as unknown as OrderRecord;
	const command = () => readCommands(row().moneyCommands)[0];
	return { t, admin, ops, row, command, providerOrderId, orderReferenceId };
}

/** A refund command whose request never reached the provider, and a dashboard refund under its reference. */
async function provisional(capabilities: Partial<ProviderCapabilities> = {}) {
	const order = await fakeOrder(capabilities);
	order.t.gateway.refundMode = "dropped";
	const lost = await order.admin("refund", SAME);
	expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	const pending = order.command();
	const key = pending?.state === "pending" ? String(pending.requestKey) : "";
	order.ops.push(refundOp("dashboard", { reference: "same" }));
	expect((await order.admin("reconcile")).status).toBe(200);
	// The provisional completion keeps the dispatch's lease and in-flight grace (round 10 I6): age
	// them, as for a pending command, so the operator decisions below are taken after it.
	order.t.ageCommands(order.orderReferenceId);
	return { ...order, commandId: String(lost.body.commandId), key };
}

describe("a provisional match (blocker 1, judgments 4 and 5)", () => {
	it("is superseded by a refund carrying the command's key, in the write that records it", async () => {
		const { admin, ops, row, command, key, commandId } = await provisional();
		// The fake takes several refunds: a reference-only match keeps the command's 3,000 reserved
		// beside the dashboard refund until its key proves it (round 9 important 4).
		expect(command()).toMatchObject({
			state: "completed",
			binding: { reference: "same" },
			unproven: true,
		});
		expect(refundableMinor(row())).toBe(4000);
		ops.push(refundOp("actual", { reference: "same", requestKey: key }));
		expect((await admin("reconcile")).status).toBe(200);
		expect(command()).toMatchObject({ state: "completed", result: { refundId: "actual" } });
		expect(command()).not.toHaveProperty("binding");
		expect(command()).not.toHaveProperty("unproven");
		expect([row().refundedAmountMinor, refundableMinor(row()), needsReconcile(row())]).toEqual([
			6000,
			4000,
			false,
		]);
		const confirmed = await admin("resolve-command", {
			commandId,
			outcome: "applied",
			refundId: "actual",
		});
		expect([confirmed.status, confirmed.body.command]).toEqual([200, "unchanged"]);
	});

	it("is superseded by the command's own reply when a read matched it while the dispatch ran", async () => {
		const { t, admin, ops, row, command, providerOrderId } = await fakeOrder();
		const entered = deferred(),
			finish = deferred();
		fakeOf(t).refund = async (_id, args) => {
			entered.resolve();
			await finish.promise;
			ops.push(refundOp("actual", { reference: String(args.merchantRefundId) }));
			return {
				refundId: "actual",
				providerOrderId,
				amountMinor: 3000,
				state: "succeeded",
				raw: {},
			};
		};
		const answer = admin("refund", SAME);
		await entered.promise;
		ops.push(refundOp("dashboard", { reference: "same" }));
		try {
			expect((await admin("reconcile")).status).toBe(200);
			expect(command()).toMatchObject({ result: { refundId: "dashboard" }, binding: {} });
		} finally {
			finish.resolve();
		}
		const reply = await answer;
		expect([reply.status, reply.body.refundId]).toEqual([200, "actual"]);
		expect(command()).toMatchObject({ result: { refundId: "actual" } });
		expect(command()).not.toHaveProperty("binding");
		expect([row().refundedAmountMinor, refundableMinor(row())]).toEqual([6000, 4000]);
	});

	it("can be corrected by an operator, holding the amount until the verified refund is recorded", async () => {
		const { admin, ops, row, command, commandId } = await provisional();
		const corrected = await admin("resolve-command", {
			commandId,
			outcome: "applied",
			refundId: "actual",
		});
		expect([corrected.status, corrected.body.command]).toEqual([200, "updated"]);
		// While the verified refund is unrecorded the hold reserves the command's amount.
		expect(command()).toMatchObject({ awaiting: { refundId: "actual", amountMinor: 3000 } });
		expect(refundableMinor(row())).toBe(4000);
		expect((corrected.body.order as { commands: unknown }).commands).toMatchObject([
			{ id: commandId, state: "awaiting_reconciliation" },
		]);
		ops.push(refundOp("actual", { reference: "same" }));
		expect((await admin("reconcile")).status).toBe(200);
		expect(command()).toMatchObject({ result: { refundId: "actual", resolvedByOperator: true } });
		expect(command()).not.toHaveProperty("awaiting");
		// Round 14 (decision 1): the operator's lookup read no order with it and left discovery due; the
		// reconcile's complete read confirms that marker, and a second complete read at least
		// DISCOVERY_CONFIRM_MS later clears it. The money is the same either way.
		expect([row().refundedAmountMinor, refundableMinor(row()), needsReconcile(row())]).toEqual([
			6000,
			4000,
			true,
		]);
	});

	it("refuses a correction to a refund another command owns or recorded for another amount", async () => {
		const { admin, ops, commandId } = await provisional();
		ops.push(refundOp("small", { amountMinor: 1000 }));
		expect((await admin("reconcile")).status).toBe(200);
		const wrong = await admin("resolve-command", {
			commandId,
			outcome: "applied",
			refundId: "small",
		});
		expect([wrong.status, wrong.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
	});

	it("accepts an operator's verified not_applied while no refund carries the command's key", async () => {
		const { admin, row, command, commandId } = await provisional();
		const denied = await admin("resolve-command", { commandId, outcome: "not_applied" });
		expect([denied.status, denied.body.command]).toEqual([200, "released"]);
		expect(command()).toMatchObject({ state: "released", id: commandId });
		// The dashboard refund stays booked; the command's claim is gone.
		expect([row().refundedAmountMinor, refundableMinor(row())]).toEqual([3000, 7000]);
	});

	it("refuses not_applied when a refund carrying the command's key contradicts it", async () => {
		const { admin, ops, command, key, commandId } = await provisional();
		ops.push(refundOp("keyed", { amountMinor: 1000, requestKey: key }));
		expect((await admin("reconcile")).status).toBe(200);
		expect(command()).toMatchObject({ unproven: true });
		const denied = await admin("resolve-command", { commandId, outcome: "not_applied" });
		expect([denied.status, denied.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
	});

	it("is counted apart by the sweeper while unproven (judgment 9)", async () => {
		const { t, admin, ops, command, orderReferenceId } = await provisional();
		ops.push(refundOp("other", { reference: "same" }));
		expect((await admin("reconcile")).status).toBe(200);
		expect(command()).toMatchObject({ unproven: true });
		t.orderRow(orderReferenceId).nextReconcileAt = new Date(Date.now() - 1000);
		const swept = await t.sweep();
		expect(swept.unproven).toBe(1);
		expect(swept.commands).toEqual({ settled: 0, unresolved: 0 });
	});
});

describe("a provider whose refunds carry the request key (blocker 1)", () => {
	const keyed = { refundsCarryRequestKey: true };

	it("never matches the command by its merchant reference alone", async () => {
		const { row, command, admin, ops, key } = await provisional(keyed);
		expect(command()).toMatchObject({ state: "pending" });
		expect(refundableMinor(row())).toBe(4000);
		ops.push(refundOp("actual", { reference: "same", requestKey: key }));
		expect((await admin("reconcile")).status).toBe(200);
		expect(command()).toMatchObject({ state: "completed", result: { refundId: "actual" } });
		expect(refundableMinor(row())).toBe(4000);
	});

	it("clears an operator hold only on a named refund carrying the command's key", async () => {
		const { t, row, command, admin, ops, key, commandId, orderReferenceId } =
			await provisional(keyed);
		t.ageCommands(orderReferenceId);
		const named = await admin("resolve-command", {
			commandId,
			outcome: "applied",
			refundId: "dashboard",
		});
		expect(named.status).toBe(200);
		expect(command()).toMatchObject({ awaiting: { refundId: "dashboard" } });
		expect(refundableMinor(row())).toBe(4000);
		ops.push(refundOp("actual", { reference: "same", requestKey: key }));
		expect((await admin("reconcile")).status).toBe(200);
		expect(command()).toMatchObject({ result: { refundId: "actual" } });
		expect(command()).not.toHaveProperty("awaiting");
		expect([row().refundedAmountMinor, refundableMinor(row())]).toEqual([6000, 4000]);
	});
});

// ---------------------------------------------------------------------------------------------
// Important 4 and 3: typed discrepancies from adapters, and what clears a block

describe("the discrepancy lifecycle (important 3 and 4)", () => {
	const ledgerOf = (t: Instance) => readLedger(String(t.orderRow().appliedOperations));

	it("records a block when an adapter read is marked a money discrepancy, and none for a transport error", async () => {
		const { t, admin } = await fakeOrder();
		const provider = fakeOf(t);
		const read = provider.fetchOrder.bind(provider);
		provider.fetchOrder = async () => {
			throw new Error("socket hang up");
		};
		expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
		expect(ledgerOf(t).discrepancy).toBeUndefined();
		provider.fetchOrder = async () => {
			throw new PaymentProviderError("fake", "refunded 11000 of a 10000 capture", {
				discrepancy: true,
			});
		};
		expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
		expect(ledgerOf(t).discrepancy).toMatchObject({ reason: "refunded 11000 of a 10000 capture" });
		expect((await admin("refund", SAME)).body.code).toBe("PROVIDER_DISCREPANCY");
		provider.fetchOrder = read;
		expect((await admin("reconcile")).status).toBe(200);
		expect(ledgerOf(t).discrepancy).toBeUndefined();
	});

	it("keys a block a refund detail reported to that refund, and re-reads it on every pass", async () => {
		const { t, admin, orderReferenceId, providerOrderId } = await fakeOrder();
		const provider = fakeOf(t);
		provider.fetchRefund = async () => {
			throw new PaymentProviderError("fake", "refund larger than its charge", {
				discrepancy: true,
			});
		};
		const named = await t.webhook({ type: "refund", orderId: providerOrderId, refundId: "detail" });
		expect(named.status).toBeGreaterThanOrEqual(400);
		expect(ledgerOf(t).discrepancy).toMatchObject({ refundIds: ["detail"] });
		// A sweep names no refund, yet reads the evidence again; while that read fails the block stays.
		const asked: string[] = [];
		provider.fetchRefund = async (_order, refundId) => {
			asked.push(refundId);
			throw new Error("temporarily unavailable");
		};
		t.orderRow(orderReferenceId).nextReconcileAt = new Date(Date.now() - 1000);
		await t.sweep();
		expect(asked).toContain("detail");
		expect(ledgerOf(t).discrepancy).toBeDefined();
		provider.fetchRefund = async (_order, refundId) => ({
			id: refundId,
			kind: "refunded",
			state: "failed",
			amountMinor: 0,
			currency: "SAR",
		});
		expect((await admin("reconcile")).status).toBe(200);
		expect(ledgerOf(t).discrepancy).toBeUndefined();
	});

	it("never clears a block with a snapshot a caller fetched before the block was raised", async () => {
		const { t, admin, row, providerOrderId } = await fakeOrder();
		const ops = t.gateway.order(providerOrderId).operations;
		ops.push(refundOp("excess", { amountMinor: 11000 }));
		expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
		const blocked = readLedger(row().appliedOperations).discrepancy;
		expect(blocked).toBeDefined();
		ops.pop();
		// A consistent read records its facts but cannot answer the block unless it started later.
		const { reconcileOrder } = await import("../../src/payments/plugins/reconcile");
		const ctx = await t.context();
		const stale = t.gateway.snapshot(providerOrderId);
		// Round 24 (engine blocker 2): a caller's snapshot travels with the plan taken before its read.
		const { evidencePlan } = await import("../../src/payments/plugins/commit");
		await reconcileOrder(ctx, ctx.context.options as never, fakeOf(t), row(), providerOrderId, {
			remote: { snapshot: stale, plan: evidencePlan(row()) },
		}).catch(() => undefined);
		expect(readLedger(row().appliedOperations).discrepancy).toBeDefined();
	});
});

// ---------------------------------------------------------------------------------------------
// Important 5: identity the engine assumed never travels through the conflict path

it("drops an anonymous failure from a conflicting reply instead of releasing the owner's money", async () => {
	const { t, admin, row, providerOrderId } = await fakeOrder();
	t.gateway.refundMode = "pending";
	const first = await admin("refund", {
		merchantRefundId: "first",
		totalAmount: { amount: "30.00", currency: "SAR" },
	});
	expect(first.status).toBe(200);
	const refundId = String(first.body.refundId);
	// The reply carries no operations: the reference on its operation is the engine's assumption.
	fakeOf(t).refund = async () => ({
		providerOrderId,
		refundId,
		state: "failed",
		amountMinor: 0,
		raw: {},
	});
	const second = await admin("refund", {
		merchantRefundId: "second",
		totalAmount: { amount: "30.00", currency: "SAR" },
	});
	expect(second.body.code).toBe("MONEY_COMMAND_CONFLICT");
	expect([row().pendingRefundAmountMinor, refundableMinor(row())]).toEqual([3000, 4000]);
});
