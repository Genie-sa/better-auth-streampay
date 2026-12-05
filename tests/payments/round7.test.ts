/**
 * Round-7 engine review. Every repro from the review, ported to the live tree and grouped by the
 * principle that closes it, followed by regressions for what each principle adds:
 *
 * - P-A facts are always merged; a saved command result follows the ledger's precedence.
 * - P-B attribution is derived on every write; a reference that stops being unique reserves again.
 * - P-C evidence is atomic: one failure report must be sufficient on its own.
 * - P-D ownership is checked against the freshly loaded row on every settlement path.
 * - P-E the unproven rest of a partial success stays reserved.
 * - P-F an inconsistent provider read blocks new refunds and voids until a consistent one.
 * - P-G callbacks carry the order's booked totals; voids are announced as one order total.
 * - P-H named operations are always read, independently of the identity lookup.
 *
 * One repro is adapted to the live API: the split operator hold is cleared with `refundIds`.
 */
import { getMigrations } from "better-auth/db/migration";
import { describe, expect, it } from "vitest";
import type { PaymentProvider, ProviderCapabilities } from "../../src/payments/core/provider";
import { gccPayments } from "../../src/payments/plugin";
import { admin } from "../../src/payments/plugins/admin";
import { readCallbacks, readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../src/payments/plugins/order";
import { needsReconcile } from "../../src/payments/plugins/schedule";
import {
	deferred,
	FakeGateway,
	fakeProvider,
	type Instance,
	makeInstance,
	settledCheckout,
} from "./_harness";
import { hasNodeSqlite } from "./_node-sqlite";

function write(row: OrderRecord, ...facts: OrderFact[]) {
	const { patch } = reduceFacts(row, { id: "fake" }, facts, {
		owes: () => true,
		logger: { warn() {} },
	});
	return patch ? { ...row, ...patch, version: (row.version ?? 0) + 1 } : row;
}
function capture(id: string, amountMinor: number): OrderFact {
	return { kind: "captured", currency: "SAR", id, amountMinor };
}
function refund(
	state: "succeeded" | "unknown" | "pending" | "failed",
	amountMinor: number,
	id = "native",
	identity: { requestKey?: string; reference?: string } = {},
): OrderFact {
	return { kind: "refund", currency: "SAR", state, id, amountMinor, ...identity };
}
function fresh(): OrderRecord {
	return {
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
	};
}
function claim(id: string, amountMinor = 3000, named?: string) {
	const target = {
		operation: "refund",
		providerOrderId: "payment",
		amountMinor,
		currency: "SAR",
		reference: id,
		requestKey: id,
		reservedAt: 1,
	};
	const common = { id, key: JSON.stringify(["refund", id]), hash: `hash-${id}` };
	return named
		? { ...common, state: "completed", result: {}, awaiting: { ...target, refundId: named } }
		: { ...common, state: "pending", ...target };
}
function paid(...claims: ReturnType<typeof claim>[]) {
	return { ...write(fresh(), capture("pay", 10000)), moneyCommands: JSON.stringify(claims) };
}
function* orders<T>(facts: T[]): Generator<T[]> {
	if (!facts.length) yield [];
	for (const [i, fact] of facts.entries()) {
		for (const tail of orders(facts.filter((_, j) => i !== j))) yield [fact, ...tail];
	}
}
function owed(row: OrderRecord, type: "voided" | "refunded" | "captured" | "refundFailed") {
	return readCallbacks(row.callbacks)
		.owed.filter((c) => c.type === type)
		.map((c) => ({ amountMinor: "amountMinor" in c ? (c.amountMinor ?? 0) : 0 }));
}
function fake(t: Instance): PaymentProvider {
	const provider = t.providers.fake;
	if (!provider) throw new Error("the instance has no fake provider");
	return provider;
}
function row(t: Instance, orderReferenceId: string): OrderRecord {
	return t.orderRow(orderReferenceId) as unknown as OrderRecord;
}
function adminCall(t: Instance, providerOrderId: string, path: string, body: unknown = {}) {
	return t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/${path}`, {
		headers: t.adminHeaders,
		body,
	});
}
const refundBody = (reference: string) => ({
	merchantRefundId: reference,
	totalAmount: { amount: "30.00", currency: "SAR" },
});

describe("controls the review kept", () => {
	it("conserves every intermediate balance across 720 write orders and duplicate deliveries", () => {
		const start = {
			...write(fresh(), capture("pay", 5000)),
			moneyCommands: JSON.stringify([claim("ours", 800), claim("held", 600, "held-id")]),
		};
		const batches: OrderFact[][] = [
			[capture("pay", 6000), capture("second", 4000)],
			[
				refund("unknown", 800, "ours-id", { requestKey: "ours" }),
				refund("pending", 800, "ours-id"),
			],
			[refund("succeeded", 800, "ours-id", { requestKey: "ours" })],
			[refund("pending", 600, "held-id"), refund("succeeded", 600, "held-id")],
			[refund("pending", 300, "external"), refund("failed", 0, "external")],
			[
				{ kind: "voided", id: "sparse" },
				{ kind: "voided", id: "explicit", amountMinor: 3500 },
			],
		];
		for (const sequence of orders(batches)) {
			let current: OrderRecord = start;
			for (const batch of sequence) {
				current = write(current, ...batch);
				expect(write(current, ...batch)).toEqual(current);
				const moved = (current.refundedAmountMinor ?? 0) + (current.voidedAmountMinor ?? 0);
				expect(moved).toBeLessThanOrEqual(current.capturedAmountMinor);
				for (const amount of [
					refundableMinor(current),
					current.pendingRefundAmountMinor ?? 0,
					current.voidedAmountMinor ?? 0,
					current.refundedAmountMinor ?? 0,
				])
					expect(amount).toBeGreaterThanOrEqual(0);
			}
			expect([
				current.capturedAmountMinor,
				current.refundedAmountMinor,
				current.voidedAmountMinor,
				refundableMinor(current),
			]).toEqual([10000, 1400, 3500, 5100]);
			const events = readCallbacks(current.callbacks).owed;
			expect(new Set(events.map((c) => c.id)).size).toBe(events.length);
			for (const [kind, total] of [
				["captured", 10000],
				["refunded", 1400],
				["voided", 3500],
			] as const) {
				expect(owed(current, kind).reduce((sum, c) => sum + c.amountMinor, 0)).toBe(total);
			}
		}
	});

	it.skipIf(!hasNodeSqlite)(
		"lets two SQL writers race to name one native ID for different holds",
		async () => {
			const { DatabaseSync } = await import("node:sqlite");
			const database = new DatabaseSync(":memory:");
			try {
				const gateway = new FakeGateway(),
					providers = { fake: fakeProvider("fake", gateway) };
				const { runMigrations } = await getMigrations({
					database,
					plugins: [gccPayments({ providers, use: [admin({ isAuthorized: () => true })] })],
				});
				await runMigrations();
				const t = await makeInstance({ auth: { database }, gateway, providers });
				const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "sql-claims" });
				const ctx = await t.auth.$context;
				const where = [{ field: "providerOrderId", value: providerOrderId }];
				const journal = ["left", "right"]
					.map((id) => claim(id, 3000, `temp-${id}`))
					.map((entry) => ({
						...entry,
						awaiting: { ...("awaiting" in entry ? entry.awaiting : {}), providerOrderId },
					}));
				await ctx.adapter.update({
					model: "gccPaymentOrder",
					where,
					update: { moneyCommands: JSON.stringify(journal) },
				});
				const resolve = (id: string) =>
					adminCall(t, providerOrderId, "resolve-command", {
						commandId: id,
						outcome: "applied",
						refundId: "native",
					});
				const replies = await Promise.all([resolve("left"), resolve("right")]);
				expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
				expect(replies.find((r) => r.status === 409)?.body.code).toBe("MONEY_COMMAND_CONFLICT");
				gateway.order(providerOrderId).operations.push({
					id: "native",
					kind: "refunded",
					state: "succeeded",
					currency: "SAR",
					amountMinor: 3000,
				});
				await t.webhook({ type: "updated", orderId: providerOrderId });
				const stored = await ctx.adapter.findOne<OrderRecord>({ model: "gccPaymentOrder", where });
				if (!stored) throw new Error("no stored order");
				expect([stored.refundedAmountMinor, refundableMinor(stored)]).toEqual([3000, 4000]);
			} finally {
				database.close();
			}
		},
	);

	it("refuses the retired array ledger and pre-ID command formats", () => {
		expect(() => readLedger(JSON.stringify(["fake:voided:native"]))).toThrow();
		const { id, ...oldCommand } = claim("old");
		expect(id).toBe("old");
		expect(() => readCommands(JSON.stringify([oldCommand]))).toThrow();
	});
});

describe("P-A: verified facts are always merged", () => {
	/** A refund whose direct success arrives after a stale keyed failure completed the command. */
	async function lateDirectSuccess(t: Instance, orderReferenceId: string) {
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId });
		const provider = fake(t);
		const entered = deferred(),
			finish = deferred();
		let requestKey = "";
		const send = provider.refund.bind(provider);
		provider.refund = async (_id, args) => {
			requestKey = args.idempotencyKey;
			entered.resolve();
			await finish.promise;
			return {
				providerOrderId,
				refundId: "native",
				state: "succeeded",
				amountMinor: 3000,
				raw: {},
			};
		};
		const response = t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/refund`, {
			headers: t.adminHeaders,
			body: refundBody("ours"),
		});
		await entered.promise;
		try {
			t.gateway.order(providerOrderId).operations.push({
				kind: "refunded",
				id: "native",
				state: "failed",
				amountMinor: 0,
				currency: "SAR",
				requestKey,
			});
			expect((await t.webhook({ type: "updated", orderId: providerOrderId })).status).toBe(200);
		} finally {
			finish.resolve();
		}
		const answer = await response;
		provider.refund = send;
		return { providerOrderId, answer };
	}

	it("records a direct success arriving after a stale keyed failure completed the command", async () => {
		const t = await makeInstance();
		await lateDirectSuccess(t, "late-direct");
		const current = row(t, "late-direct");
		expect([
			current.refundedAmountMinor,
			refundableMinor(current),
			needsReconcile(current),
		]).toEqual([3000, 7000, false]);
	});

	it("answers and replays the saved result as the ledger now says it: success over failure", async () => {
		const t = await makeInstance();
		const { providerOrderId, answer } = await lateDirectSuccess(t, "late-replay");
		expect(answer.body).toMatchObject({ state: "succeeded", refundId: "native" });
		const retry = await adminCall(t, providerOrderId, "refund", refundBody("ours"));
		expect(retry.body).toMatchObject({
			state: "succeeded",
			operations: [
				expect.objectContaining({ id: "native", state: "succeeded", amountMinor: 3000 }),
			],
		});
	});

	it("updates the persisted void and its callback when a concurrent first dispatch is refused", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "refusal" });
		const provider = fake(t);
		const send = provider.refund.bind(provider);
		const entered = deferred(),
			finish = deferred();
		provider.refund = async (...args) => {
			entered.resolve();
			await finish.promise;
			return send(...args);
		};
		t.gateway.refundMode = "reject";
		const response = adminCall(t, providerOrderId, "refund", refundBody("ours"));
		await entered.promise;
		try {
			t.gateway.voidPayment(providerOrderId);
			expect((await t.webhook({ type: "voided", orderId: providerOrderId })).status).toBe(200);
			expect(t.orderRow("refusal").voidedAmountMinor).toBe(7000);
		} finally {
			finish.resolve();
		}
		await response;
		const current = row(t, "refusal");
		expect([
			current.voidedAmountMinor,
			t.callbacksOf("onVoided").length,
			needsReconcile(current),
		]).toEqual([10000, 2, false]);
	});
});

describe("P-B: attribution is derived on every write", () => {
	it("gives the same reservation for a reference match followed by evidence of ambiguity as for one batch", () => {
		const start = paid(claim("ours"));
		const success = refund("succeeded", 3000, "one", { reference: "ours" });
		const failure = refund("failed", 0, "two", { reference: "ours" });
		const batch = write(start, success, failure);
		const split = write(write(start, success), failure);
		expect(refundableMinor(batch)).toBe(4000);
		expect(refundableMinor(split)).toBe(refundableMinor(batch));
	});

	it("withdraws an inferred attribution, reserves again, and lets an operator confirm it", async () => {
		// A single-refund provider: only there does a unique reference release the claim (round 9
		// important 4); a provider that takes several refunds keeps it reserved from the start.
		const gateway = new FakeGateway();
		const t = await makeInstance({
			gateway,
			providers: {
				fake: fakeProvider("fake", gateway, { capabilities: { multipleRefunds: false } }),
			},
		});
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "weak" });
		t.gateway.refundMode = "lost";
		t.gateway.refundLookup = "inconclusive";
		const lost = await adminCall(t, providerOrderId, "refund", refundBody("ours"));
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		const commandId = String(lost.body.commandId);
		await t.webhook({ type: "updated", orderId: providerOrderId });
		const [command] = readCommands(row(t, "weak").moneyCommands);
		expect(command).toMatchObject({ state: "completed", binding: { reference: "ours" } });
		expect(refundableMinor(row(t, "weak"))).toBe(7000);
		const [refundId] = t.gateway
			.order(providerOrderId)
			.operations.filter((operation) => operation.kind === "refunded")
			.map((operation) => operation.id);
		// Another operation under the same merchant reference: the attribution is no longer unique.
		t.gateway.order(providerOrderId).operations.push({
			kind: "refunded",
			id: "other",
			state: "failed",
			amountMinor: 0,
			currency: "SAR",
			reference: "ours",
		});
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(readCommands(row(t, "weak").moneyCommands)[0]).toMatchObject({ unproven: true });
		expect([refundableMinor(row(t, "weak")), needsReconcile(row(t, "weak"))]).toEqual([4000, true]);
		const listed = await t.http<{ commands: Array<{ id: string; state: string }> }>(
			"GET",
			`/gcc-payments/admin/orders/${providerOrderId}`,
			{ headers: t.adminHeaders },
		);
		expect(listed.body.commands).toEqual([
			expect.objectContaining({ id: commandId, state: "awaiting_reconciliation" }),
		]);
		// The operator confirms the operation on the dashboard: it is now the operator's word. The
		// provisional completion kept the dispatch's in-flight grace (round 10 I6); this is after it.
		t.ageCommands("weak");
		const confirmed = await adminCall(t, providerOrderId, "resolve-command", {
			commandId,
			outcome: "applied",
			refundId,
		});
		expect(confirmed.body).toMatchObject({ command: "updated" });
		const after = row(t, "weak");
		expect([refundableMinor(after), needsReconcile(after)]).toEqual([7000, false]);
		expect(readCommands(after.moneyCommands)[0]).not.toHaveProperty("binding");
	});
});

describe("P-B: a lookup by merchant reference proves no more than the reference", () => {
	async function lostRefund(
		orderReferenceId: string,
		capabilities?: Partial<ProviderCapabilities>,
	) {
		const gateway = new FakeGateway();
		const t = await makeInstance(
			capabilities
				? { gateway, providers: { fake: fakeProvider("fake", gateway, { capabilities }) } }
				: {},
		);
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId });
		t.gateway.refundMode = "lost";
		t.gateway.refundLookup = "inconclusive";
		const lost = await adminCall(t, providerOrderId, "refund", refundBody("ours"));
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		t.gateway.refundMode = "succeeded";
		return { t, providerOrderId };
	}
	const other = {
		kind: "refunded",
		id: "other",
		state: "failed",
		amountMinor: 0,
		currency: "SAR",
		reference: "ours",
	} as const;

	it("keeps an inferred attribution inferred when the identity lookup finds the open refund", async () => {
		const { t, providerOrderId } = await lostRefund("lookup-open");
		const [op] = t.gateway
			.order(providerOrderId)
			.operations.filter((operation) => operation.kind === "refunded");
		if (!op) throw new Error("the lost refund landed");
		op.state = "pending";
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(readCommands(row(t, "lookup-open").moneyCommands)[0]).toMatchObject({
			state: "completed",
			binding: { reference: "ours" },
		});
		// The lookup finds the refund by the command's identity, but the record carries only the
		// merchant reference: the attribution stays derived.
		t.gateway.refundLookup = "complete";
		await t.webhook({ type: "updated", orderId: providerOrderId });
		const entry = Object.values(readLedger(row(t, "lookup-open").appliedOperations).entries).find(
			(candidate) => candidate.kind === "refunded",
		);
		expect(entry).toMatchObject({ request: { key: expect.any(String), inferred: true } });
		t.gateway.order(providerOrderId).operations.push(other);
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(readCommands(row(t, "lookup-open").moneyCommands)[0]).toMatchObject({ unproven: true });
		expect(refundableMinor(row(t, "lookup-open"))).toBe(4000);
	});

	it("completes a recovered command from a reference-only lookup only as the ledger derives it", async () => {
		for (const ambiguous of [false, true]) {
			const reference = ambiguous ? "lookup-ambiguous" : "lookup-unique";
			const { t, providerOrderId } = await lostRefund(reference);
			// The provider's order read does not show the refund yet; only the lookup finds it.
			t.gateway.order(providerOrderId).operations = t.gateway
				.order(providerOrderId)
				.operations.filter((operation) => operation.kind !== "refunded");
			if (ambiguous) t.gateway.order(providerOrderId).operations.push(other);
			await t.webhook({ type: "updated", orderId: providerOrderId });
			fake(t).findRefund = async () => ({
				status: "found",
				operation: {
					kind: "refunded",
					id: "hidden",
					currency: "SAR",
					amountMinor: 3000,
					state: "succeeded",
					reference: "ours",
				},
			});
			const retried = await adminCall(t, providerOrderId, "refund", refundBody("ours"));
			const [command] = readCommands(row(t, reference).moneyCommands);
			if (ambiguous) {
				expect([retried.status, command?.state]).toEqual([409, "pending"]);
				expect(row(t, reference).refundedAmountMinor).toBe(3000);
				expect(refundableMinor(row(t, reference))).toBe(4000);
			} else {
				// Completed as the ledger derives it, but the fake takes several refunds: the reference
				// cannot prove the match, so the command stays reserved beside it (round 9 important 4).
				expect([retried.status, retried.body.refundId]).toEqual([200, "hidden"]);
				expect(command).toMatchObject({
					state: "completed",
					binding: { reference: "ours" },
					unproven: true,
				});
				expect(refundableMinor(row(t, reference))).toBe(4000);
			}
		}
	});
	// Single-refund provider (round 10 I5, the reviewer's verdict on judgment call 3): there the
	// payment's one refund under the reference is the request's outcome. The multi-refund case keeps
	// the hold (next test).
	it("clears an operator hold from a reference-only lookup with a binding it checks again", async () => {
		const { t, providerOrderId } = await lostRefund("lookup-hold", { multipleRefunds: false });
		t.gateway.order(providerOrderId).operations = t.gateway
			.order(providerOrderId)
			.operations.filter((operation) => operation.kind !== "refunded");
		t.ageCommands("lookup-hold");
		const [pending] = readCommands(row(t, "lookup-hold").moneyCommands);
		fake(t).findRefund = async () => ({
			status: "found",
			operation: {
				kind: "refunded",
				id: "hidden",
				currency: "SAR",
				amountMinor: 3000,
				state: "succeeded",
				reference: "ours",
			},
		});
		const resolved = await adminCall(t, providerOrderId, "resolve-command", {
			commandId: pending?.id,
			outcome: "applied",
		});
		expect(resolved.status).toBe(200);
		const [held] = readCommands(row(t, "lookup-hold").moneyCommands);
		expect(held).toMatchObject({ state: "completed", binding: { reference: "ours" } });
		expect(held).not.toHaveProperty("awaiting");
		t.gateway.order(providerOrderId).operations.push(other);
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(readCommands(row(t, "lookup-hold").moneyCommands)[0]).toMatchObject({ unproven: true });
		expect(refundableMinor(row(t, "lookup-hold"))).toBe(4000);
	});

	it("keeps an operator hold that names no refund when only a reference-only lookup answers it on a multi-refund provider", async () => {
		const { t, providerOrderId } = await lostRefund("lookup-hold-multi");
		t.gateway.order(providerOrderId).operations = t.gateway
			.order(providerOrderId)
			.operations.filter((operation) => operation.kind !== "refunded");
		t.ageCommands("lookup-hold-multi");
		const [pending] = readCommands(row(t, "lookup-hold-multi").moneyCommands);
		const hidden = {
			kind: "refunded",
			id: "hidden",
			currency: "SAR",
			amountMinor: 3000,
			state: "succeeded",
			reference: "ours",
		} as const;
		fake(t).findRefund = async () => ({ status: "found", operation: { ...hidden } });
		const resolved = await adminCall(t, providerOrderId, "resolve-command", {
			commandId: pending?.id,
			outcome: "applied",
		});
		expect(resolved.status).toBe(200);
		// The reference may carry an unrelated refund: the hold stays, beside the booked refund.
		const [held] = readCommands(row(t, "lookup-hold-multi").moneyCommands);
		expect(held).toMatchObject({ state: "completed", awaiting: { amountMinor: 3000 } });
		expect(refundableMinor(row(t, "lookup-hold-multi"))).toBe(4000);
		// Naming the refund the operator verified releases it.
		const named = await adminCall(t, providerOrderId, "resolve-command", {
			commandId: pending?.id,
			outcome: "applied",
			refundId: "hidden",
		});
		expect(named.status).toBe(200);
		expect(readCommands(row(t, "lookup-hold-multi").moneyCommands)[0]).not.toHaveProperty(
			"awaiting",
		);
		expect(refundableMinor(row(t, "lookup-hold-multi"))).toBe(7000);
	});
});

describe("P-C: one sufficient report, never a combination", () => {
	it("keeps an attributed anonymous pending refund when a failure explicitly names somebody else", () => {
		const current = write(paid(claim("ours", 3000, "native")), refund("pending", 3000));
		expect(readCommands(current.moneyCommands)[0]).not.toHaveProperty("awaiting");
		expect(readLedger(current.appliedOperations).entries["fake:refunded:native"]).toHaveProperty(
			"request.key",
			"ours",
		);
		const after = write(current, refund("failed", 0, "native", { requestKey: "other" }));
		expect(refundableMinor(after)).toBe(7000);
	});

	it("does not combine an anonymous zero and a wrong-size keyed failure into proof for a hold", () => {
		const after = write(
			paid(claim("ours", 3000, "native")),
			refund("failed", 0),
			refund("failed", 1000, "native", { requestKey: "ours" }),
		);
		expect(refundableMinor(after)).toBe(7000);
	});

	it("tests terminal payment evidence against the method reported in this same write", () => {
		const current = { ...paid(claim("ours", 3000, "native")), refundable: false };
		const after = write(current, { kind: "details", refundable: true }, refund("failed", 0));
		expect(after.refundable).toBe(true);
		expect(refundableMinor(after)).toBe(7000);
	});

	it("releases a hold on one report that carries both the amount and the key", () => {
		const after = write(
			paid(claim("ours", 3000, "native")),
			refund("failed", 0),
			refund("failed", 3000, "native", { requestKey: "ours" }),
		);
		expect(refundableMinor(after)).toBe(10000);
	});
});

describe("P-D: one owner per native ID on every settlement path", () => {
	it("enforces native ownership when the second command receives a direct result", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "ownership" });
		const first = await adminCall(t, providerOrderId, "refund", refundBody("first"));
		expect(first.status).toBe(200);
		fake(t).refund = async () => ({
			providerOrderId,
			refundId: String(first.body.refundId),
			state: "succeeded",
			amountMinor: 3000,
			raw: {},
		});
		const second = await adminCall(t, providerOrderId, "refund", refundBody("second"));
		expect([second.status, refundableMinor(row(t, "ownership"))]).toEqual([409, 4000]);
		expect(second.body).toMatchObject({ code: "MONEY_COMMAND_CONFLICT" });
	});

	it("leaves a recovered refund another command owns unresolved, with its reservation", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "recovered" });
		const first = await adminCall(t, providerOrderId, "refund", refundBody("first"));
		const firstId = String(first.body.refundId);
		t.gateway.refundMode = "dropped";
		const lost = await adminCall(t, providerOrderId, "refund", refundBody("second"));
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		fake(t).findRefund = async (_order, request) => ({
			status: "found",
			operation: {
				kind: "refunded",
				id: firstId,
				amountMinor: 3000,
				currency: "SAR",
				state: "succeeded",
				requestKey: request.idempotencyKey,
			},
		});
		const retry = await adminCall(t, providerOrderId, "refund", refundBody("second"));
		expect(retry.status).toBe(409);
		expect(String(retry.body.message)).toContain("another command");
		expect(refundableMinor(row(t, "recovered"))).toBe(4000);
		expect(readCommands(row(t, "recovered").moneyCommands)).toContainEqual(
			expect.objectContaining({ id: lost.body.commandId, state: "pending" }),
		);
	});

	it("retains conflicting command attributions as disputed", () => {
		const a: OrderFact = {
			kind: "refund",
			id: "native",
			state: "succeeded",
			currency: "SAR",
			amountMinor: 3000,
			request: { key: "a", reference: "left" },
		};
		const z: OrderFact = { ...a, request: { key: "z", reference: "right" } };
		for (const facts of [
			[a, z],
			[z, a],
		]) {
			const after = write(paid(), ...facts);
			const entry = readLedger(after.appliedOperations).entries["fake:refunded:native"];
			expect(entry?.kind === "refunded" && entry.request?.key).toBeUndefined();
			expect(after.refundedAmountMinor).toBe(3000);
		}
	});

	it("never uses a disputed attribution as release proof for a command", () => {
		const failure: OrderFact = {
			kind: "refund",
			id: "native",
			state: "failed",
			currency: "SAR",
			amountMinor: 0,
			request: { key: "a" },
		};
		// Attributed to command "a" alone, the failure releases it.
		expect(refundableMinor(write(paid(claim("a")), failure))).toBe(10000);
		// Reported for two commands, it is disputed: neither command is released.
		for (const facts of [
			[failure, { ...failure, request: { key: "z" } }],
			[{ ...failure, request: { key: "z" } }, failure],
		]) {
			const after = write(paid(claim("a")), ...facts);
			expect(readCommands(after.moneyCommands)[0]).toMatchObject({ state: "pending" });
			expect(refundableMinor(after)).toBe(7000);
		}
	});
});

describe("P-E: the unproven rest of a partial success stays reserved", () => {
	it("retains unaccounted money when a terminal read reports only part of an identified open refund", () => {
		const start = write(
			paid(claim("ours")),
			refund("pending", 3000, "native", { requestKey: "ours" }),
		);
		const partial = write(start, refund("succeeded", 1000, "native", { requestKey: "ours" }));
		const full = write(partial, refund("succeeded", 3000, "native", { requestKey: "ours" }));
		expect(refundableMinor(full)).toBe(7000);
		expect(refundableMinor(partial)).toBe(7000);
	});

	it("keeps the order scheduled until a failure releases the rest, announced once", () => {
		const start = write(
			paid(claim("ours")),
			refund("pending", 3000, "native", { requestKey: "ours" }),
		);
		const partial = write(start, refund("succeeded", 1000, "native", { requestKey: "ours" }));
		expect([partial.pendingRefundAmountMinor, needsReconcile(partial)]).toEqual([2000, true]);
		const released = write(partial, refund("failed", 0, "native", { requestKey: "ours" }));
		expect([
			released.refundedAmountMinor,
			released.pendingRefundAmountMinor,
			refundableMinor(released),
			needsReconcile(released),
		]).toEqual([1000, 0, 9000, false]);
		expect(owed(released, "refundFailed")).toEqual([{ amountMinor: 2000 }]);
		expect(write(released, refund("failed", 0, "native", { requestKey: "ours" }))).toEqual(
			released,
		);
	});
});

describe("P-F: an inconsistent provider read blocks new money movement", () => {
	/** An order whose provider reports more refunded and pending than it captured. */
	async function excessive(t: Instance, orderReferenceId: string) {
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId });
		t.gateway
			.order(providerOrderId)
			.operations.push(
				{ id: "first", kind: "refunded", state: "succeeded", amountMinor: 9000, currency: "SAR" },
				{ id: "second", kind: "refunded", state: "pending", amountMinor: 2000, currency: "SAR" },
			);
		return providerOrderId;
	}

	it("blocks further dispatch after repeated provider evidence exceeds capture", async () => {
		const t = await makeInstance();
		const providerOrderId = await excessive(t, "excess");
		for (let i = 0; i < 2; i++)
			expect((await adminCall(t, providerOrderId, "reconcile")).status).toBeGreaterThanOrEqual(400);
		const current = row(t, "excess");
		expect([current.refundedAmountMinor, refundableMinor(current)]).toEqual([0, 10000]);
		let sends = 0;
		fake(t).refund = async () => {
			sends++;
			throw new Error("stub");
		};
		await adminCall(t, providerOrderId, "refund", refundBody("next"));
		expect(sends).toBe(0);
	});

	it("refuses refunds and voids with PROVIDER_DISCREPANCY until a consistent read clears it", async () => {
		const t = await makeInstance();
		const providerOrderId = await excessive(t, "blocked");
		expect((await adminCall(t, providerOrderId, "reconcile")).status).toBeGreaterThanOrEqual(400);
		expect(readLedger(row(t, "blocked").appliedOperations).discrepancy).toBeDefined();
		expect(needsReconcile(row(t, "blocked"))).toBe(true);
		const refused = await adminCall(t, providerOrderId, "refund", refundBody("next"));
		expect([refused.status, refused.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
		const voided = await adminCall(t, providerOrderId, "void");
		expect([voided.status, voided.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
		// The provider's next read adds up (refund second failed): the block clears in the write that
		// applies it. Every refund the rejected read showed is read again on its own first.
		const operations = t.gateway.order(providerOrderId).operations;
		const second = operations.findIndex((operation) => operation.id === "second");
		const pending = operations[second];
		if (!pending) throw new Error("expected refund second");
		operations[second] = { ...pending, state: "failed", amountMinor: 0 };
		expect((await adminCall(t, providerOrderId, "reconcile")).status).toBe(200);
		const cleared = row(t, "blocked");
		expect(readLedger(cleared.appliedOperations).discrepancy).toBeUndefined();
		expect([cleared.refundedAmountMinor, refundableMinor(cleared)]).toEqual([9000, 1000]);
		const small = await adminCall(t, providerOrderId, "refund", {
			merchantRefundId: "after",
			totalAmount: { amount: "10.00", currency: "SAR" },
		});
		expect(small.status).toBe(200);
	});

	it("uses the same snapshot amount checks during command recovery and reconciliation", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, {
			orderReferenceId: "fallback-validation",
		});
		const provider = fake(t);
		delete provider.findRefund;
		t.gateway.refundMode = "dropped";
		const call = () => adminCall(t, providerOrderId, "refund", refundBody("ours"));
		expect((await call()).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		const snapshot = t.gateway.snapshot(providerOrderId);
		provider.fetchOrder = async () => ({
			...snapshot,
			refundedAmountMinor: 0,
			operations: [
				...(snapshot.operations ?? []),
				{
					kind: "refunded",
					id: "native",
					amountMinor: 3000,
					state: "succeeded",
					currency: "SAR",
					reference: "ours",
				},
			],
		});
		expect((await adminCall(t, providerOrderId, "reconcile")).status).toBeGreaterThanOrEqual(400);
		const retry = await call();
		expect([retry.status, t.orderRow("fallback-validation").refundedAmountMinor]).toEqual([409, 0]);
	});
});

describe("P-G: callbacks carry totals; voids are one order total", () => {
	it("announces exactly the final void when a sparse void is later quantified under another ID", () => {
		const first = write(paid(), { kind: "voided", id: "payment" });
		const final = write(first, { kind: "voided", id: "reversal", amountMinor: 10000 });
		expect(final.voidedAmountMinor).toBe(10000);
		expect(owed(final, "voided").map((c) => c.amountMinor)).toEqual([10000]);
	});

	it("announces a reversal later overlapped by a refund as a negative change", () => {
		const voided = write(paid(), { kind: "voided", id: "payment" });
		const overlapped = write(voided, refund("succeeded", 3000, "dashboard"));
		expect([overlapped.voidedAmountMinor, overlapped.refundedAmountMinor]).toEqual([7000, 3000]);
		const callbacks = readCallbacks(overlapped.callbacks).owed;
		expect(owed(overlapped, "voided").map((c) => c.amountMinor)).toEqual([10000, -3000]);
		expect(new Set(callbacks.map((c) => c.id)).size).toBe(callbacks.length);
		expect(callbacks.at(-1)?.totals).toEqual({
			capturedAmountMinor: 10000,
			refundedAmountMinor: 3000,
			voidedAmountMinor: 7000,
		});
	});

	it("hands every merchant callback the order's booked totals after its write", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "totals" });
		expect(t.callbacksOf("onCaptured")[0]?.ctx.totals).toEqual({
			capturedAmountMinor: 10000,
			refundedAmountMinor: 0,
			voidedAmountMinor: 0,
		});
		await adminCall(t, providerOrderId, "refund", refundBody("ours"));
		expect(t.callbacksOf("onRefunded")[0]?.ctx.totals).toEqual({
			capturedAmountMinor: 10000,
			refundedAmountMinor: 3000,
			voidedAmountMinor: 0,
		});
	});
});

describe("P-H: named operations are always read, independently", () => {
	it("records a webhook-named refund whose detail has advanced beyond the list's failure", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "named-detail" });
		const op = {
			kind: "refunded",
			id: "native",
			currency: "SAR",
			amountMinor: 0,
			state: "failed",
		} as const;
		t.gateway.order(providerOrderId).operations.push(op);
		let reads = 0;
		fake(t).fetchRefund = async () => {
			reads++;
			return { ...op, state: "succeeded", amountMinor: 3000 };
		};
		const receipt = await t.webhook({
			type: "refund",
			orderId: providerOrderId,
			refundId: "native",
		});
		expect([receipt.status, reads, t.orderRow("named-detail").refundedAmountMinor]).toEqual([
			200, 1, 3000,
		]);
	});

	it("consults the independent identity reader when a named detail read fails", async () => {
		const t = await makeInstance();
		t.gateway.refundMode = "pending";
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "named-and-open" });
		const accepted = await adminCall(t, providerOrderId, "refund", refundBody("ours"));
		expect(accepted.body.state).toBe("pending");
		const refundId = String(accepted.body.refundId);
		let lookups = 0;
		const provider = fake(t);
		provider.fetchRefund = async () => {
			throw new Error("unavailable");
		};
		provider.findRefund = async (_order, request) => {
			lookups++;
			return {
				status: "found",
				operation: {
					kind: "refunded",
					id: refundId,
					currency: "SAR",
					amountMinor: 3000,
					state: "succeeded",
					requestKey: request.idempotencyKey,
				},
			};
		};
		await t.webhook({ type: "refund", orderId: providerOrderId, refundId });
		expect([lookups, t.orderRow("named-and-open").refundedAmountMinor]).toEqual([1, 3000]);
	});

	it("applies what it could verify, then fails the webhook so the provider retries it", async () => {
		const t = await makeInstance();
		t.gateway.refundMode = "pending";
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "named-retry" });
		const accepted = await adminCall(t, providerOrderId, "refund", refundBody("ours"));
		const refundId = String(accepted.body.refundId);
		const provider = fake(t);
		const read = provider.fetchRefund?.bind(provider);
		if (!read) throw new Error("the fake provider reads refunds");
		provider.fetchRefund = async () => {
			throw new Error("unavailable");
		};
		t.gateway.settleRefund(providerOrderId, refundId, "succeeded");
		const failed = await t.webhook({ type: "refund", orderId: providerOrderId, refundId });
		expect(failed.status).toBe(500);
		// The snapshot already showed the success: it is recorded although the named read failed.
		expect(t.orderRow("named-retry").refundedAmountMinor).toBe(3000);
		provider.fetchRefund = read;
		const retried = await t.webhook({ type: "refund", orderId: providerOrderId, refundId });
		expect(retried.status).toBe(200);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("accepts a larger quantified success from the detail named in a webhook", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "detail-grows" });
		const op = {
			kind: "refunded",
			id: "native",
			currency: "SAR",
			amountMinor: 1000,
			state: "succeeded",
		} as const;
		t.gateway.order(providerOrderId).operations.push(op);
		await t.webhook({ type: "updated", orderId: providerOrderId });
		fake(t).fetchRefund = async () => ({ ...op, amountMinor: 3000 });
		await t.webhook({ type: "refund", orderId: providerOrderId, refundId: "native" });
		expect([
			t.orderRow("detail-grows").refundedAmountMinor,
			t.callbacksOf("onRefunded").length,
		]).toEqual([3000, 2]);
	});
});

describe("status is a pure function of the facts", () => {
	it("uses the same closed status when a close and full refund are split in either order", () => {
		const start = paid();
		const close: OrderFact = { kind: "status", status: "closed" };
		const reimbursed = refund("succeeded", 10000);
		expect(write(write(start, reimbursed), close).status).toBe(
			write(write(start, close), reimbursed).status,
		);
	});

	it("gives closed precedence over refunds and captures, and voided precedence over closed", () => {
		const close: OrderFact = { kind: "status", status: "closed" };
		for (const money of [[], [refund("succeeded", 3000)], [refund("succeeded", 10000)]]) {
			expect(write(write(paid(), ...money), close).status).toBe("closed");
			expect(write(write(paid(), close), ...money).status).toBe("closed");
		}
		const reversal: OrderFact = { kind: "voided", id: "payment" };
		expect(write(write(paid(), close), reversal).status).toBe("voided");
		expect(write(write(paid(), reversal), close).status).toBe("voided");
	});
});

describe("Important 2: an operator binds a split refund by its parts", () => {
	async function splitHold(t: Instance, orderReferenceId: string) {
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId });
		t.gateway.refundMode = "dropped";
		t.gateway.refundLookup = "inconclusive";
		const lost = await adminCall(t, providerOrderId, "refund", refundBody("ours"));
		expect(lost.status).toBe(409);
		t.ageCommands(orderReferenceId);
		const resolve = (body: Record<string, unknown>) =>
			adminCall(t, providerOrderId, "resolve-command", { commandId: lost.body.commandId, ...body });
		return { providerOrderId, resolve };
	}

	it("can reconcile two anonymous parts of the same operator-confirmed refund", async () => {
		const t = await makeInstance();
		const { providerOrderId, resolve } = await splitHold(t, "split-hold");
		const ops = t.gateway.order(providerOrderId).operations;
		for (const [id, amountMinor] of [
			["part-one", 1000],
			["part-two", 2000],
		] as const)
			ops.push({ id, amountMinor, kind: "refunded", currency: "SAR", state: "succeeded" });
		expect((await resolve({ outcome: "applied" })).status).toBe(200);
		for (const refundId of ["part-one", "part-two"])
			expect((await resolve({ outcome: "applied", refundId })).status).toBe(409);
		expect((await resolve({ outcome: "not_applied" })).status).toBe(409);
		// Adapted to the live API (Important 2): the operator names every part of the split refund.
		expect(row(t, "split-hold").refundedAmountMinor).toBe(3000);
		expect(refundableMinor(row(t, "split-hold"))).toBe(4000);
		expect(
			(await resolve({ outcome: "applied", refundIds: ["part-one", "part-two"] })).status,
		).toBe(200);
		const current = row(t, "split-hold");
		// Round 14 (decision 1): the operator's lookups read no order with them, so the order stays due
		// for a complete read; the money is unchanged.
		expect([
			current.refundedAmountMinor,
			needsReconcile(current),
			refundableMinor(current),
		]).toEqual([3000, true, 7000]);
	});

	it("refuses parts that cannot be the refund, and parts with not_applied", async () => {
		const t = await makeInstance();
		const { providerOrderId, resolve } = await splitHold(t, "split-refused");
		const ops = t.gateway.order(providerOrderId).operations;
		for (const [id, amountMinor] of [
			["part-one", 1000],
			["part-two", 1500],
		] as const)
			ops.push({ id, amountMinor, kind: "refunded", currency: "SAR", state: "succeeded" });
		await t.webhook({ type: "updated", orderId: providerOrderId });
		const notApplied = await resolve({ outcome: "not_applied", refundIds: ["part-one"] });
		expect(notApplied.status).toBe(400);
		const short = await resolve({ outcome: "applied", refundIds: ["part-one", "part-two"] });
		expect([short.status, short.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
		fake(t).refundIdCarriesMoney = (id) => !id.includes("attempt");
		const attempt = await resolve({
			outcome: "applied",
			refundIds: ["part-one", "pay:refund-attempt:x"],
		});
		expect([attempt.status, attempt.body.code]).toEqual([400, "INVALID_RESOURCE_ID"]);
		expect(readCommands(row(t, "split-refused").moneyCommands)).toEqual([
			expect.objectContaining({ state: "pending" }),
		]);
	});
});

describe("Judgment 4: attempt IDs", () => {
	it("keeps an operator-addressable hold for an unknown zero attempt without inventing an open operation", () => {
		const current = write(
			paid(claim("ours", 3000, "pay:refund-attempt:ours")),
			refund("unknown", 0, "pay:refund-attempt:ours", { requestKey: "ours" }),
		);
		expect(Object.keys(readLedger(current.appliedOperations).entries)).toHaveLength(1);
		expect(needsReconcile(current)).toBe(true);
		expect(refundableMinor(current)).toBe(7000);
	});
});
