import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaymentOrderState } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { lookupRefundCommand } from "../../src/payments/plugins/money-command";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../src/payments/plugins/order";
import { snapshotFacts } from "../../src/payments/plugins/reconcile";
import { resultOperations } from "../../src/payments/plugins/refund-command";
import {
	claimWebhookEvent,
	type StoredWebhookEvent,
} from "../../src/payments/plugins/webhook-events";
import {
	deferred,
	type Instance,
	ledgerJson,
	ledgerOf,
	makeInstance,
	refundEntries,
	settledCheckout,
} from "./_harness";

afterEach(() => vi.useRealTimers());

function fake(t: Instance) {
	const provider = t.providers.fake;
	if (!provider) throw new Error("no fake provider");
	return provider;
}

it("omits a hosted URL that expires while the checkout-created hook is running", async () => {
	const now = Date.now();
	const t = await makeInstance({
		checkout: {
			onCheckoutCreated: () => {
				vi.setSystemTime(now + 5_000);
			},
		},
	});
	const provider = fake(t);
	const create = provider.createCheckout.bind(provider);
	provider.createCheckout = async (...args) => ({
		...(await create(...args)),
		expiresAt: new Date(now + 2_000).toISOString(),
	});
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(now);
	const reply = await t.startCheckout({ orderReferenceId: "slow-hook" });
	expect(reply.body).toMatchObject({ outcome: "pending" });
	expect(reply.body.checkoutUrl).toBeUndefined();
});

it("a payer return learns a create-time decline was superseded by a capture", async () => {
	const t = await makeInstance();
	const provider = fake(t);
	const create = provider.createCheckout.bind(provider);
	provider.createCheckout = async (...args) => {
		const result = await create(...args);
		t.gateway.setStatus(result.providerOrderId, "declined");
		return { ...result, status: "declined" };
	};
	const created = await t.startCheckout({ orderReferenceId: "late-return" });
	expect(created.body.outcome).toBe("closed");
	t.gateway.pay(String(created.body.providerOrderId));
	expect((await t.http("GET", t.returnUrl())).location).toContain("/payment/success");
});

it("keeps a newly unresolved cancel on the normal schedule after checkout parking", async () => {
	const t = await makeInstance();
	const { body } = await t.startCheckout({ orderReferenceId: "park" });
	const row = t.orderRow("park");
	row.checkoutAttempt = JSON.stringify({
		...JSON.parse(String(row.checkoutAttempt)),
		startedAt: Date.now() - 35 * 86400000,
	});
	row.nextReconcileAt = new Date(Date.now() - 1000);
	expect((await t.sweep()).checked).toBe(1);
	const parked = new Date(t.orderRow("park").nextReconcileAt as Date).getTime();
	expect(parked).toBeGreaterThan(Date.now() + 6 * 86400000);
	fake(t).cancelCheckout = async () => {
		throw new Error("response unavailable");
	};
	await t.http("POST", `/gcc-payments/admin/orders/${body.providerOrderId}/cancel`, {
		body: {},
		headers: t.adminHeaders,
	});
	expect(JSON.parse(String(t.orderRow("park").moneyCommands))[0].state).toBe("pending");
	expect(new Date(t.orderRow("park").nextReconcileAt as Date).getTime()).toBeLessThan(parked);
});

it("uses the merchant's partial-payment policy for the balance retained after a partial void", async () => {
	const t = await makeInstance({ checkout: { acceptPartialPayment: true } });
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "partial-void" });
	const remote = t.gateway.voidPayment(providerOrderId);
	const voidOperation = remote.operations.at(-1);
	if (!voidOperation) throw new Error("no void operation");
	voidOperation.amountMinor = 3000;
	expect((await t.webhook({ type: "voided", orderId: providerOrderId })).status).toBe(200);
	expect((await t.startCheckout({ orderReferenceId: "partial-void" })).body.outcome).toBe("paid");
	expect((await t.http("GET", t.returnUrl())).location).toContain("/payment/success");
});

it("retains scheduled verification after an operator confirms a refund during a read outage", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "needs-read" });
	const adminPath = `/gcc-payments/admin/orders/${providerOrderId}`;
	t.gateway.refundMode = "lost";
	await t.http("POST", `${adminPath}/refund`, {
		body: { totalAmount: { currency: "SAR", amount: "30.00" }, merchantRefundId: "refund-1" },
		headers: t.adminHeaders,
	});
	t.ageCommands("needs-read");
	t.gateway.fetchFailure = new Error("unavailable");
	const resolved = await t.http("POST", `${adminPath}/resolve-command`, {
		body: {
			commandId: JSON.parse(String(t.orderRow("needs-read").moneyCommands))[0].id,
			outcome: "applied",
		},
		headers: t.adminHeaders,
	});
	expect(resolved.body.command).toBe("completed");
	t.gateway.fetchFailure = null;
	await t.sweep();
	expect(t.orderRow("needs-read").refundedAmountMinor).toBe(3000);
});

it("recognizes the adapter's affirmative zero-amount refund failure", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "failed-zero" });
	fake(t).refund = async () => ({
		providerOrderId,
		refundId: "native-failure",
		state: "failed",
		amountMinor: 0,
		operations: [
			{ id: "native-failure", kind: "refunded", amountMinor: 0, currency: "SAR", state: "failed" },
		],
		raw: {},
	});
	const response = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/refund`, {
		body: { totalAmount: { currency: "SAR", amount: "30.00" }, merchantRefundId: "refund-1" },
		headers: t.adminHeaders,
	});
	expect(response.body.code).not.toBe("REFUND_OUTCOME_UNKNOWN");
	expect(JSON.parse(String(t.orderRow("failed-zero").moneyCommands ?? "[]"))).not.toContainEqual(
		expect.objectContaining({ state: "pending" }),
	);
});

it("a delivery retry does not start a second onPayload while the first is healthy", async () => {
	const entered = deferred();
	const finish = deferred();
	let calls = 0;
	const t = await makeInstance({
		webhooks: {
			onPayload: async () => {
				if (++calls === 1) {
					entered.resolve();
					await finish.promise;
				}
			},
		},
	});
	const { body } = await t.startCheckout({ orderReferenceId: "payload-lease" });
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	const event = { id: "same-delivery", type: "updated", orderId: body.providerOrderId };
	const first = t.webhook(event);
	await entered.promise;
	try {
		await vi.advanceTimersByTimeAsync(6 * 60_000);
		await t.webhook(event);
		expect(calls).toBe(1);
	} finally {
		finish.resolve();
		await first;
	}
});

it("a checkout retry does not start a second onCheckoutCreated while the first is healthy", async () => {
	const entered = deferred();
	const finish = deferred();
	let calls = 0;
	const t = await makeInstance({
		checkout: {
			onCheckoutCreated: async () => {
				if (++calls === 1) {
					entered.resolve();
					await finish.promise;
				}
			},
		},
	});
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	const input = { orderReferenceId: "hook-lease" };
	const first = t.startCheckout(input);
	await entered.promise;
	try {
		await vi.advanceTimersByTimeAsync(6 * 60_000);
		await t.startCheckout(input);
		expect(calls).toBe(1);
	} finally {
		finish.resolve();
		await first;
	}
});

it("reconciles an unknown refund by identity on a provider with findRefund alone", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "identity-read" });
	const provider = fake(t);
	delete provider.fetchRefund;
	t.gateway.refundMode = "pending";
	const send = provider.refund.bind(provider);
	provider.refund = async (...args) => {
		const result = await send(...args);
		t.gateway.settleRefund(providerOrderId, result.refundId, "unknown");
		throw new Error("response lost");
	};
	await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/refund`, {
		body: { totalAmount: { currency: "SAR", amount: "30.00" }, merchantRefundId: "refund-1" },
		headers: t.adminHeaders,
	});
	await t.webhook({ type: "updated", orderId: providerOrderId });
	const [record] = refundEntries(t.orderRow("identity-read"));
	if (!record) throw new Error("no refund record");
	expect(record.request?.key).toBeTruthy();
	provider.findRefund = async () => ({
		status: "found",
		operation: {
			kind: "refunded",
			id: record.id,
			amountMinor: 3000,
			currency: "SAR",
			state: "succeeded",
		},
	});
	await t.webhook({ type: "updated", orderId: providerOrderId });
	expect(t.orderRow("identity-read").refundedAmountMinor).toBe(3000);
});

it("I13 retains previously recorded capture columns without an attempt balance journal", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "existing-money" });
	expect(t.orderRow("existing-money")).not.toHaveProperty("attemptBalances");
	await t.webhook({ type: "updated", orderId: providerOrderId });
	expect(t.orderRow("existing-money").capturedAmountMinor).toBe(10000);
});

it("M2 leaves both real inbox index columns empty on a failed authoritative lookup", async () => {
	const t = await makeInstance();
	const { body } = await t.startCheckout({ orderReferenceId: "hint" });
	fake(t).resolveWebhookTarget = async () => {
		throw new Error("read failed");
	};
	await t.webhook({ type: "updated", orderId: body.providerOrderId, orderReferenceId: "hint" });
	const row = t.rows("gccPaymentWebhookEvent")[0];
	if (!row) throw new Error("no inbox row");
	expect(row.status).toBe("failed");
	expect(row.providerOrderId ?? null).toBeNull();
	expect(row.providerOrderReferenceId ?? null).toBeNull();
});

function capturedRow(extra: Partial<OrderRecord> = {}): OrderRecord {
	return {
		id: "order",
		provider: "fake",
		providerOrderId: "payment",
		orderReferenceId: "reference",
		status: "fully_captured",
		currency: "SAR",
		amountMinor: 10000,
		capturedAmountMinor: 10000,
		pendingRefundAmountMinor: 0,
		refundedAmountMinor: 0,
		canceledAmountMinor: 0,
		voidedAmountMinor: 0,
		// The ledger the columns are derived from: one capture of the whole amount, announced.
		appliedOperations: ledgerJson("fake", [
			{ kind: "captured", id: "capture", amountMinor: 10000, announced: 10000 },
		]),
		version: 1,
		createdAt: new Date(),
		updatedAt: new Date(),
		...extra,
	};
}

/** Reduces facts onto a row the way the store does. */
function applyFacts(row: OrderRecord, facts: OrderFact[]): OrderRecord {
	const { patch } = reduceFacts(row, { id: "fake" }, facts, {
		owes: () => false,
		logger: { warn() {} },
	});
	return patch ? ({ ...row, ...patch } as OrderRecord) : row;
}

const target = {
	operation: "refund",
	currency: "SAR",
	amountMinor: 3000,
	requestKey: "new",
	reference: "current",
	providerOrderId: "payment",
	reservedAt: 1,
};
const command = { id: "reservation", key: JSON.stringify(["refund", "current"]), hash: "input" };
const snapshot: PaymentOrderState = {
	raw: {},
	providerOrderId: "payment",
	status: "fully_captured",
	totalAmount: { amount: "100.00", currency: "SAR" },
	capturedAmountMinor: 10000,
	refundedAmountMinor: 0,
	operations: [{ kind: "captured", id: "capture", amountMinor: 10000, currency: "SAR" }],
};

it("a failure recorded for another request cannot discharge the operator hold naming its ID", () => {
	const row = capturedRow({
		appliedOperations: ledgerJson("fake", [
			{ kind: "captured", id: "capture", amountMinor: 10000, announced: 10000 },
			{ kind: "refunded", id: "native", failed: [{ amountMinor: 1000, reference: "earlier" }] },
		]),
		moneyCommands: JSON.stringify([
			{ ...command, state: "completed", result: {}, awaiting: { ...target, refundId: "native" } },
		]),
	});
	const reconciled = applyFacts(row, snapshotFacts(row, snapshot));
	expect(readCommands(reconciled.moneyCommands ?? null)[0]).toHaveProperty("awaiting");
	expect(refundableMinor(reconciled)).toBe(7000);
});

it("an explicitly full reversal converges after a separately reported pending refund fails", () => {
	const apply = applyFacts;
	const open = apply(capturedRow(), [
		{ kind: "refund", id: "refund", amountMinor: 3000, currency: "SAR", state: "pending" },
	]);
	const fullVoid: OrderFact = { kind: "voided", id: "void", amountMinor: 10000 };
	const failure: OrderFact = {
		kind: "refund",
		id: "refund",
		amountMinor: 0,
		currency: "SAR",
		state: "failed",
	};
	const deferredFailure = apply(apply(open, [fullVoid]), [failure, fullVoid]);
	const together = apply(open, [failure, fullVoid]);
	expect(deferredFailure.voidedAmountMinor).toBe(together.voidedAmountMinor);
	expect(refundableMinor(deferredFailure)).toBe(0);
});

it("P5 requires one reference-only candidate even when one of two candidates failed", () => {
	const row = capturedRow({
		moneyCommands: JSON.stringify([{ ...command, ...target, state: "pending" }]),
	});
	const operation = {
		kind: "refunded" as const,
		amountMinor: 3000,
		currency: "SAR" as const,
		reference: "current",
	};
	const read = {
		...snapshot,
		refundedAmountMinor: 3000,
		operations: [
			...(snapshot.operations ?? []),
			{ ...operation, id: "one", state: "failed" as const },
			{ ...operation, id: "two", state: "succeeded" as const },
		],
	};
	const reconciled = applyFacts(row, snapshotFacts(row, read));
	// Two operations carry the reference: neither proves this command, which stays reserved.
	expect(readCommands(reconciled.moneyCommands ?? null)).toEqual([
		expect.objectContaining({ id: command.id, state: "pending" }),
	]);
	expect(reconciled.refundedAmountMinor).toBe(3000);
	expect(refundableMinor(reconciled)).toBe(4000);
});

it("lists every reservation with the ID an operator resolves it by", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "listed" });
	t.gateway.refundMode = "dropped";
	t.gateway.refundLookup = "inconclusive";
	const lost = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/refund`, {
		headers: t.adminHeaders,
		body: { totalAmount: { currency: "SAR", amount: "30.00" }, merchantRefundId: "current" },
	});
	expect(lost.body.commandId).toEqual(expect.any(String));
	const reply = await t.http("GET", `/gcc-payments/admin/orders/${providerOrderId}`, {
		headers: t.adminHeaders,
	});
	expect(reply.status).toBe(200);
	expect(reply.body.commands).toEqual([
		expect.objectContaining({ reference: "current", id: lost.body.commandId }),
	]);
	// A journal entry without its ID is not a shape this engine writes; it refuses to read one.
	t.orderRow("listed").moneyCommands = JSON.stringify([
		{ ...target, providerOrderId, key: command.key, hash: command.hash, state: "pending" },
	]);
	const corrupt = await t.http("GET", `/gcc-payments/admin/orders/${providerOrderId}`, {
		headers: t.adminHeaders,
	});
	expect(corrupt.status).toBe(500);
});

it("an operator-supplied native ID reconciles a refund visible only to the individual read", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "native-read" });
	const base = `/gcc-payments/admin/orders/${providerOrderId}`;
	t.gateway.refundMode = "dropped";
	t.gateway.refundLookup = "inconclusive";
	const initial = await t.http("POST", `${base}/refund`, {
		headers: t.adminHeaders,
		body: { totalAmount: { currency: "SAR", amount: "30.00" }, merchantRefundId: "current" },
	});
	t.ageCommands("native-read");
	const provider = fake(t);
	provider.fetchRefund = async () => ({
		id: "native",
		kind: "refunded",
		amountMinor: 3000,
		currency: "SAR",
		state: "succeeded",
	});
	const decision = { commandId: initial.body.commandId, outcome: "applied", refundId: "native" };
	for (let pass = 0; pass < 2; pass++) {
		expect(
			(await t.http("POST", `${base}/resolve-command`, { headers: t.adminHeaders, body: decision }))
				.status,
		).toBe(200);
	}
	t.orderRow("native-read").nextReconcileAt = new Date(Date.now() - 1000);
	expect((await t.sweep()).checked).toBe(1);
	expect(t.orderRow("native-read").refundedAmountMinor).toBe(3000);
});

it("a fallback refund lookup requires the snapshot to belong to the requested order", async () => {
	const t = await makeInstance();
	const provider = fake(t);
	delete provider.findRefund;
	provider.fetchOrder = async () => ({
		...snapshot,
		providerOrderId: "different-payment",
		refundedAmountMinor: 3000,
		operations: [
			{ id: "refund", kind: "refunded", currency: "SAR", amountMinor: 3000, reference: "current" },
		],
	});
	const lookup = await lookupRefundCommand(await t.context(), provider, target);
	expect(lookup.kind).toBe("inconclusive");
});

it("the return uses a reversal already committed while its capture callback was delivering", async () => {
	const entered = deferred();
	const finished = deferred();
	const t = await makeInstance({
		webhooks: {
			onCaptured: async () => {
				entered.resolve();
				await finished.promise;
			},
		},
	});
	const checkout = await t.startCheckout({ orderReferenceId: "return-while-delivering" });
	const id = String(checkout.body.providerOrderId);
	t.gateway.pay(id);
	const returning = t.http("GET", t.returnUrl());
	await entered.promise;
	try {
		t.gateway.voidPayment(id);
		expect((await t.webhook({ type: "voided", orderId: id })).status).toBe(200);
		expect(t.orderRow("return-while-delivering").voidedAmountMinor).toBe(10000);
	} finally {
		finished.resolve();
	}
	expect((await returning).location).toContain("/payment/failure");
});

it("a saved copy of the inbox row cannot replace a lease the current hook has renewed", async () => {
	const entered = deferred();
	const finish = deferred();
	const t = await makeInstance({
		webhooks: {
			onPayload: async () => {
				entered.resolve();
				await finish.promise;
			},
		},
	});
	const { body } = await t.startCheckout({ orderReferenceId: "renewed-inbox" });
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	const running = t.webhook({
		id: "renewed-delivery",
		type: "updated",
		orderId: body.providerOrderId,
	});
	await entered.promise;
	try {
		const initial = { ...t.rows("gccPaymentWebhookEvent")[0] } as unknown as StoredWebhookEvent;
		await vi.advanceTimersByTimeAsync(6 * 60_000);
		expect(
			new Date(String(t.rows("gccPaymentWebhookEvent")[0]?.processingUntil)).getTime(),
		).toBeGreaterThan(Date.now());
		expect(await claimWebhookEvent(await t.context(), initial)).toBeNull();
	} finally {
		finish.resolve();
		await running;
	}
});

it("an identified pending refund can settle on a provider offering only identity lookup", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "pending-lookup" });
	const provider = fake(t);
	delete provider.fetchRefund;
	const paid = t.gateway.snapshot(providerOrderId);
	provider.fetchOrder = async () => paid;
	t.gateway.refundMode = "pending";
	const created = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/refund`, {
		body: { totalAmount: { currency: "SAR", amount: "30.00" }, merchantRefundId: "refund" },
		headers: t.adminHeaders,
	});
	expect(created.body.state).toBe("pending");
	t.gateway.settleRefund(providerOrderId, String(created.body.refundId), "succeeded");
	t.orderRow("pending-lookup").nextReconcileAt = new Date(Date.now() - 1000);
	expect((await t.sweep()).checked).toBe(1);
	expect(t.orderRow("pending-lookup").refundedAmountMinor).toBe(3000);
});

it("the cancel retry observes the same in-flight grace as the void retry", async () => {
	const t = await makeInstance();
	const { body } = await t.startCheckout({ orderReferenceId: "cancel-grace" });
	const cancel = vi.fn(async () => {
		throw new Error("no dispatch acknowledgement");
	});
	fake(t).cancelCheckout = cancel;
	const send = () =>
		t.http("POST", `/gcc-payments/admin/orders/${body.providerOrderId}/cancel`, {
			headers: t.adminHeaders,
			body: {},
		});
	await send();
	expect((await send()).status).toBe(409);
	expect(cancel).toHaveBeenCalledTimes(1);
});

it("P2 accepts a failed direct reply only at zero or the requested amount", async () => {
	const { resultOperations } = await import("../../src/payments/plugins/refund-command");
	const reply = {
		state: "failed" as const,
		providerOrderId: "payment",
		refundId: "native",
		amountMinor: 1000,
		raw: {},
	};
	expect(resultOperations(reply, target)).toBeNull();
});

it("an unresolved operator hold can use a corrected native ID when the read records the refund", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "correction" });
	const base = `/gcc-payments/admin/orders/${providerOrderId}`;
	t.gateway.refundMode = "dropped";
	t.gateway.refundLookup = "inconclusive";
	const pending = await t.http("POST", `${base}/refund`, {
		headers: t.adminHeaders,
		body: { merchantRefundId: "refund", totalAmount: { amount: "30.00", currency: "SAR" } },
	});
	const resolve = (refundId: string) =>
		t.http("POST", `${base}/resolve-command`, {
			headers: t.adminHeaders,
			body: { commandId: pending.body.commandId, outcome: "applied", refundId },
		});
	t.ageCommands("correction");
	await resolve("transcribed-id");
	t.gateway.order(providerOrderId).operations.push({
		id: "verified-id",
		kind: "refunded",
		amountMinor: 3000,
		currency: "SAR",
		state: "succeeded",
	});
	const corrected = await resolve("verified-id");
	expect(corrected.body.order).toMatchObject({ refundedAmountMinor: 3000, commands: [] });
});

// ---------------------------------------------------------------------------------------------
// Beyond the review's repros: the edges of the round-5 fixes.

type Journal = Array<Record<string, unknown> & { id: string; state: string }>;

function journal(t: Instance, reference: string): Journal {
	return JSON.parse(String(t.orderRow(reference).moneyCommands ?? "[]")) as Journal;
}

function adminRefund(t: Instance, providerOrderId: string, amount: string, reference: string) {
	return t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/refund`, {
		headers: t.adminHeaders,
		body: { totalAmount: { currency: "SAR", amount }, merchantRefundId: reference },
	});
}

function resolveCommand(t: Instance, providerOrderId: string, body: Record<string, unknown>) {
	return t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/resolve-command`, {
		headers: t.adminHeaders,
		body,
	});
}

/** A refund command whose request never reached the provider, aged past its in-flight grace. */
async function droppedRefund(
	t: Instance,
	providerOrderId: string,
	reference: string,
	amount = "30.00",
) {
	t.gateway.refundMode = "dropped";
	t.gateway.refundLookup = "inconclusive";
	const lost = await adminRefund(t, providerOrderId, amount, reference);
	expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.ageCommands();
	return String(lost.body.commandId);
}

describe("round 5 follow-ups: a native ID names one refund", () => {
	it("refuses an operator ID a failed refund of another command owns, then binds the new refund's ID", async () => {
		const t = await makeInstance();
		t.gateway.refundIds = "moyasar";
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "owned-id" });
		// An earlier refund under the payment's refund ID fails.
		t.gateway.refundMode = "pending";
		const first = await adminRefund(t, providerOrderId, "10.00", "earlier");
		const nativeId = String(first.body.refundId);
		t.gateway.settleRefund(providerOrderId, nativeId, "failed");
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(t.orderRow("owned-id").pendingRefundAmountMinor).toBe(0);
		// The next refund's response is lost. The failed refund's ID belongs to the earlier command.
		const commandId = await droppedRefund(t, providerOrderId, "current");
		const refused = await resolveCommand(t, providerOrderId, {
			commandId,
			outcome: "applied",
			refundId: nativeId,
		});
		expect(refused.status).toBe(409);
		expect(refused.body).toMatchObject({ code: "MONEY_COMMAND_CONFLICT", commandId });
		expect(journal(t, "owned-id").find((entry) => entry.id === commandId)?.state).toBe("pending");
		// The operator names the ID the provider gave the new refund; the hold waits for its record.
		const newId = `${nativeId}:2`;
		const resolved = await resolveCommand(t, providerOrderId, {
			commandId,
			outcome: "applied",
			refundId: newId,
		});
		expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
		expect(resolved.body.order).toMatchObject({
			refundedAmountMinor: 0,
			commands: [expect.objectContaining({ id: commandId, state: "awaiting_reconciliation" })],
		});
		t.gateway.order(providerOrderId).operations.push({
			id: newId,
			kind: "refunded",
			amountMinor: 3000,
			currency: "SAR",
			state: "succeeded",
		});
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(t.orderRow("owned-id")).toMatchObject({ refundedAmountMinor: 3000 });
		const settled = journal(t, "owned-id").find((entry) => entry.id === commandId);
		expect(settled).not.toHaveProperty("awaiting");
		expect(settled?.result).toMatchObject({ refundId: newId });
		expect(refundableMinor(t.orderRow("owned-id") as unknown as OrderRecord)).toBe(7000);
	});

	it("a pending refund freezes on a failure report carrying another amount, in any order", () => {
		const open = applyFacts(capturedRow(), [
			{ kind: "refund", id: "native", amountMinor: 3000, currency: "SAR", state: "pending" },
		]);
		expect(open.pendingRefundAmountMinor).toBe(3000);
		const stale: OrderFact = {
			kind: "refund",
			id: "native",
			amountMinor: 1000,
			currency: "SAR",
			state: "failed",
		};
		const larger: OrderFact = { ...stale, amountMinor: 5000 };
		const disputed = (row: OrderRecord) => {
			const entry = readLedger(row.appliedOperations).entries["fake:refunded:native"];
			return entry?.kind === "refunded" && entry.money?.disputed === true;
		};
		// Round 21 (freeze and decide) changed this test (it used to ignore the reports): a failure
		// that accounts for neither the whole claim nor the whole-failure sentinel (0) contradicts the
		// refund, so it is frozen as a dispute. The claim stays reserved exactly as before, but now
		// only an operator's decision releases it, not a later sentinel failure.
		const frozen = applyFacts(open, [stale, larger]);
		expect(frozen).toMatchObject({ pendingRefundAmountMinor: 3000, refundedAmountMinor: 0 });
		expect(refundEntries(frozen)[0]).toMatchObject({ state: "pending", amountMinor: 3000 });
		expect(refundableMinor(frozen)).toBe(7000);
		expect(disputed(frozen)).toBe(true);
		const failure: OrderFact = { ...stale, amountMinor: 0 };
		expect(applyFacts(open, [failure]).pendingRefundAmountMinor).toBe(0);
		expect(applyFacts(frozen, [failure]).pendingRefundAmountMinor).toBe(3000);
		// The same facts reported before the open refund, in one write, freeze it the same way.
		const reversed = applyFacts(capturedRow(), [
			failure,
			larger,
			stale,
			{ kind: "refund", id: "native", amountMinor: 3000, currency: "SAR", state: "pending" },
		]);
		expect(reversed.pendingRefundAmountMinor).toBe(3000);
		expect(refundableMinor(reversed)).toBe(7000);
		expect(disputed(reversed)).toBe(true);
	});
});

describe("round 5 follow-ups: operator corrections", () => {
	it("answers updated when an outstanding hold learns its native refund ID", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "learn-id" });
		const commandId = await droppedRefund(t, providerOrderId, "refund-1");
		expect(
			(await resolveCommand(t, providerOrderId, { commandId, outcome: "applied" })).body,
		).toMatchObject({ command: "completed" });
		const learned = await resolveCommand(t, providerOrderId, {
			commandId,
			outcome: "applied",
			refundId: "re_learned",
		});
		expect(learned.body).toMatchObject({ command: "updated" });
		expect(journal(t, "learn-id")[0]).toMatchObject({
			result: { refundId: "re_learned" },
			awaiting: { refundId: "re_learned" },
		});
		// Repeating the same ID changes nothing.
		expect(
			(
				await resolveCommand(t, providerOrderId, {
					commandId,
					outcome: "applied",
					refundId: "re_learned",
				})
			).body,
		).toMatchObject({ command: "unchanged" });
	});

	it("refuses a native ID the order records with another amount", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "other-amount" });
		t.gateway.order(providerOrderId).operations.push({
			id: "re_dashboard",
			kind: "refunded",
			amountMinor: 1000,
			currency: "SAR",
			state: "succeeded",
		});
		await t.webhook({ type: "updated", orderId: providerOrderId });
		const commandId = await droppedRefund(t, providerOrderId, "refund-1");
		const refused = await resolveCommand(t, providerOrderId, {
			commandId,
			outcome: "applied",
			refundId: "re_dashboard",
		});
		expect(refused.status).toBe(409);
		expect(refused.body).toMatchObject({ code: "MONEY_COMMAND_CONFLICT", commandId });
		expect(journal(t, "other-amount").find((entry) => entry.id === commandId)?.state).toBe(
			"pending",
		);
	});

	it("refuses a native ID another command already answers with", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "taken-id" });
		const settled = await adminRefund(t, providerOrderId, "20.00", "refund-1");
		expect(settled.body.state).toBe("succeeded");
		const commandId = await droppedRefund(t, providerOrderId, "refund-2");
		const refused = await resolveCommand(t, providerOrderId, {
			commandId,
			outcome: "applied",
			refundId: String(settled.body.refundId),
		});
		expect(refused.status).toBe(409);
		expect(refused.body.message).toContain("another command already answers with it");
	});

	it("a recorded result refuses a refund ID it does not name", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "recorded" });
		const settled = await adminRefund(t, providerOrderId, "30.00", "refund-1");
		const [entry] = journal(t, "recorded");
		const decide = (refundId: string) =>
			resolveCommand(t, providerOrderId, { commandId: entry?.id, outcome: "applied", refundId });
		expect((await decide(String(settled.body.refundId))).body).toMatchObject({
			command: "unchanged",
		});
		const contradicted = await decide("re_elsewhere");
		expect(contradicted.status).toBe(409);
		expect(contradicted.body.code).toBe("MONEY_COMMAND_CONFLICT");
	});

	it("releases a reservation by the ID the admin order lists", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "legacy-resolve" });
		const commandId = await droppedRefund(t, providerOrderId, "current");
		const listed = await t.http("GET", `/gcc-payments/admin/orders/${providerOrderId}`, {
			headers: t.adminHeaders,
		});
		const id = String((listed.body.commands as Array<{ id: string }>)[0]?.id);
		expect(id).toBe(commandId);
		const released = await resolveCommand(t, providerOrderId, {
			commandId: id,
			outcome: "not_applied",
		});
		expect(released.body).toMatchObject({ command: "released", commandId: id });
		expect(journal(t, "legacy-resolve")).toEqual([
			expect.objectContaining({ id, state: "released" }),
		]);
	});
});

describe("round 5 follow-ups: reversals and replies", () => {
	it("books a full void's remainder once the refund it overlapped fails, with its own callback", () => {
		const owes = () => true;
		const apply = (row: OrderRecord, facts: OrderFact[]) => ({
			...row,
			...reduceFacts(row, { id: "fake" }, facts, { owes, logger: { warn() {} } }).patch,
		});
		const open = apply(capturedRow(), [
			{ kind: "refund", id: "refund", amountMinor: 3000, currency: "SAR", state: "pending" },
		]);
		const fullVoid: OrderFact = { kind: "voided", id: "void", amountMinor: 10000 };
		const voided = apply(open, [fullVoid]);
		expect(voided).toMatchObject({ status: "voided", voidedAmountMinor: 7000 });
		// Replaying the void while the refund is still pending books nothing more.
		expect(
			reduceFacts(voided, { id: "fake" }, [fullVoid], { owes, logger: { warn() {} } }).patch,
		).toBeNull();
		const failed = apply(voided, [
			{ kind: "refund", id: "refund", amountMinor: 0, currency: "SAR", state: "failed" },
			fullVoid,
		]);
		expect(failed.voidedAmountMinor).toBe(10000);
		const owed = JSON.parse(String(failed.callbacks)).owed as Array<Record<string, unknown>>;
		// Round 7 (P-G): one order-level void total; a follow-up's ID carries its sequence number.
		expect(owed.filter((callback) => callback.type === "voided")).toEqual([
			expect.objectContaining({ id: "fake:voided:void", amountMinor: 7000 }),
			expect.objectContaining({ id: "fake:voided:void:2", amountMinor: 3000 }),
		]);
		expect(ledgerOf(failed)["fake:voided:void"]).toEqual({
			kind: "voided",
			id: "void",
			amountMinor: 10000,
		});
		expect(readLedger(String(failed.appliedOperations)).announcedVoid).toEqual({
			total: 10000,
			count: 2,
		});
		expect(
			reduceFacts(failed, { id: "fake" }, [fullVoid], { owes, logger: { warn() {} } }).patch,
		).toBeNull();
	});

	it("accepts a failed direct reply at zero or the full amount; a split failure stays unknown", () => {
		const failed = {
			state: "failed" as const,
			providerOrderId: "payment",
			refundId: "native",
			raw: {},
		};
		expect(resultOperations({ ...failed, amountMinor: 3000 }, target)).toHaveLength(1);
		expect(resultOperations({ ...failed, amountMinor: 0 }, target)).toHaveLength(1);
		expect(resultOperations({ ...failed, amountMinor: 1000 }, target)).toBeNull();
		const split = {
			...failed,
			amountMinor: 3000,
			operations: [
				{ id: "native", kind: "refunded" as const, amountMinor: 1000, currency: "SAR" as const },
				{ id: "native-2", kind: "refunded" as const, amountMinor: 2000, currency: "SAR" as const },
			],
		};
		// Each failed operation must itself report 0 or the whole request (the one validator), so
		// partial failures prove nothing and the command stays reserved for later evidence.
		expect(resultOperations(split, target)).toBeNull();
		expect(
			resultOperations({ ...split, operations: split.operations.slice(0, 1) }, target),
		).toBeNull();
	});

	it("the checkout answer uses a reversal committed while its capture callback was delivering", async () => {
		const entered = deferred();
		const finished = deferred();
		let block = true;
		const t = await makeInstance({
			webhooks: {
				onCaptured: async () => {
					if (!block) return;
					entered.resolve();
					await finished.promise;
				},
			},
		});
		const input = { orderReferenceId: "answer-while-delivering" };
		const checkout = await t.startCheckout(input);
		const id = String(checkout.body.providerOrderId);
		t.gateway.pay(id);
		const replay = t.startCheckout(input);
		await entered.promise;
		try {
			block = false;
			t.gateway.voidPayment(id);
			expect((await t.webhook({ type: "voided", orderId: id })).status).toBe(200);
		} finally {
			finished.resolve();
		}
		expect((await replay).body).toMatchObject({ outcome: "closed", status: "voided" });
	});

	it("a fallback lookup requires the snapshot to carry the order's checkout request key", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "fallback-key" });
		const provider = fake(t);
		delete provider.findRefund;
		const order = t.orderRow("fallback-key") as unknown as OrderRecord;
		const claim = { ...target, providerOrderId };
		provider.fetchOrder = async () => ({
			...snapshot,
			providerOrderId,
			requestKey: "another-checkout",
			refundedAmountMinor: 3000,
			operations: [
				...(snapshot.operations ?? []),
				{
					id: "refund",
					kind: "refunded",
					currency: "SAR",
					amountMinor: 3000,
					reference: "current",
				},
			],
		});
		const context = await t.context();
		expect((await lookupRefundCommand(context, provider, claim, order)).kind).toBe("inconclusive");
		// Without the order to check, the same snapshot of the right provider order is used.
		expect((await lookupRefundCommand(context, provider, claim)).kind).toBe("found");
	});
});
