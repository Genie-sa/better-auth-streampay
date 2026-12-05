/**
 * A void or cancel whose own outcome is unknown answers its operation's code
 * (`VOID_OUTCOME_UNKNOWN`, `CANCEL_OUTCOME_UNKNOWN`) with the command's `commandId` on every path:
 * a failed or lagging read after the send, a reply the checks cannot verify, and a retry while the
 * earlier dispatch may still be in flight. A discrepancy block that keeps the command unresolved
 * answers `PROVIDER_DISCREPANCY`, and another command blocked by it answers
 * `MONEY_COMMAND_CONFLICT`.
 */
import { describe, expect, it } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentProvider } from "../../src/payments/core/provider";
import { readLedger } from "../../src/payments/plugins/ledger";
import { type Instance, makeInstance, settledCheckout } from "./_harness";

function fakeOf(t: Instance): PaymentProvider {
	const provider = t.providers.fake;
	if (!provider) throw new Error("no fake provider");
	return provider;
}

function post(t: Instance, providerOrderId: string, path: string, body: unknown = {}) {
	return t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/${path}`, {
		headers: t.adminHeaders,
		body,
	});
}

async function pendingIds(t: Instance, providerOrderId: string): Promise<string[]> {
	const order = await t.http<{ commands: Array<{ id: string }> }>(
		"GET",
		`/gcc-payments/admin/orders/${providerOrderId}`,
		{ headers: t.adminHeaders },
	);
	return order.body.commands.map((command) => command.id);
}

/** A void the gateway applies whose reply names no reversal, so only a read can verify it. */
function unnamedVoid(t: Instance, apply = true): void {
	fakeOf(t).voidPayment = async (providerOrderId) => {
		if (apply) t.gateway.voidPayment(providerOrderId);
		return { providerOrderId, status: "voided", raw: {} };
	};
}

describe("a void whose outcome is unknown answers VOID_OUTCOME_UNKNOWN", () => {
	it("when the read after the send fails", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		unnamedVoid(t);
		t.gateway.fetchFailure = new Error("offline");
		const reply = await post(t, providerOrderId, "void");
		t.gateway.fetchFailure = null;
		expect([reply.status, reply.body.code]).toEqual([409, "VOID_OUTCOME_UNKNOWN"]);
		expect(await pendingIds(t, providerOrderId)).toEqual([reply.body.commandId]);
		expect(readLedger(String(t.orderRow().appliedOperations)).discrepancy).toBeUndefined();
	});

	it("when the read does not show the void yet", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		unnamedVoid(t, false);
		const reply = await post(t, providerOrderId, "void");
		expect([reply.status, reply.body.code]).toEqual([409, "VOID_OUTCOME_UNKNOWN"]);
		expect(String(reply.body.message)).toMatch(/does not report the payment as voided yet/);
		expect(await pendingIds(t, providerOrderId)).toEqual([reply.body.commandId]);
	});

	it("when a retry arrives while the earlier dispatch may still be in flight", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		let calls = 0;
		fakeOf(t).voidPayment = async () => {
			calls++;
			throw new Error("socket hang up");
		};
		const first = await post(t, providerOrderId, "void");
		expect(first.body.code).toBe("VOID_OUTCOME_UNKNOWN");
		const retry = await post(t, providerOrderId, "void");
		expect([retry.status, retry.body.code, retry.body.commandId]).toEqual([
			409,
			"VOID_OUTCOME_UNKNOWN",
			first.body.commandId,
		]);
		expect(String(retry.body.message)).toMatch(/may still be in flight/);
		expect(calls).toBe(1);
	});

	it("keeps MONEY_COMMAND_CONFLICT for another command the pending void blocks", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		unnamedVoid(t, false);
		const voided = await post(t, providerOrderId, "void");
		const refund = await post(t, providerOrderId, "refund", {
			merchantRefundId: "r-1",
			totalAmount: { amount: "10.00", currency: "SAR" },
		});
		expect([refund.status, refund.body.code, refund.body.commandId]).toEqual([
			409,
			"MONEY_COMMAND_CONFLICT",
			voided.body.commandId,
		]);
	});
});

describe("a void kept unresolved by a discrepancy answers PROVIDER_DISCREPANCY", () => {
	it("when the read after the send is a typed money discrepancy", async () => {
		const t = await makeInstance();
		const { providerOrderId, orderReferenceId } = await settledCheckout(t);
		unnamedVoid(t);
		const provider = fakeOf(t);
		const read = provider.fetchOrder.bind(provider);
		provider.fetchOrder = async () => {
			throw new PaymentProviderError("fake", "voided more than captured", { discrepancy: true });
		};
		const reply = await post(t, providerOrderId, "void");
		expect([reply.status, reply.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
		expect(String(reply.body.message)).toMatch(/voided more than captured/);
		expect(await pendingIds(t, providerOrderId)).toEqual([reply.body.commandId]);
		expect(readLedger(String(t.orderRow().appliedOperations)).discrepancy).toMatchObject({
			reason: "voided more than captured",
		});
		// A retry once nothing can be in flight still answers the block: the claim refuses a re-send.
		t.ageCommands(orderReferenceId);
		const retry = await post(t, providerOrderId, "void");
		expect([retry.status, retry.body.code, retry.body.commandId]).toEqual([
			409,
			"PROVIDER_DISCREPANCY",
			reply.body.commandId,
		]);
		// A consistent read verifies the void, clears the block and settles the command.
		provider.fetchOrder = read;
		expect((await post(t, providerOrderId, "reconcile")).status).toBe(200);
		expect(await pendingIds(t, providerOrderId)).toEqual([]);
	});

	it("when the write that settles it finds the read's money does not add up", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t);
		// The read reports the payment voided, and a refund larger than its capture.
		fakeOf(t).voidPayment = async (id) => {
			t.gateway.setStatus(id, "voided");
			return { providerOrderId: id, status: "voided", raw: {} };
		};
		t.gateway.order(providerOrderId).operations.push({
			id: "excess",
			kind: "refunded",
			state: "succeeded",
			amountMinor: 11000,
			currency: "SAR",
		});
		const reply = await post(t, providerOrderId, "void");
		expect([reply.status, reply.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
		expect(String(reply.body.message)).toMatch(/exceed/);
		expect(await pendingIds(t, providerOrderId)).toEqual([reply.body.commandId]);
		expect(readLedger(String(t.orderRow().appliedOperations)).discrepancy).toBeDefined();
	});
});

describe("a cancel whose outcome is unknown answers CANCEL_OUTCOME_UNKNOWN", () => {
	async function unpaid() {
		const t = await makeInstance();
		const created = await t.startCheckout();
		return { t, providerOrderId: String(created.body.providerOrderId) };
	}

	it("when the read after the send fails", async () => {
		const { t, providerOrderId } = await unpaid();
		t.gateway.fetchFailure = new Error("offline");
		const reply = await post(t, providerOrderId, "cancel");
		t.gateway.fetchFailure = null;
		expect([reply.status, reply.body.code]).toEqual([409, "CANCEL_OUTCOME_UNKNOWN"]);
		expect(await pendingIds(t, providerOrderId)).toEqual([reply.body.commandId]);
	});

	it("when the read still shows the checkout payable", async () => {
		const { t, providerOrderId } = await unpaid();
		fakeOf(t).cancelCheckout = async (id) => ({ providerOrderId: id, status: "canceled", raw: {} });
		const reply = await post(t, providerOrderId, "cancel");
		expect([reply.status, reply.body.code]).toEqual([409, "CANCEL_OUTCOME_UNKNOWN"]);
		expect(String(reply.body.message)).toMatch(/still reports the checkout as payable/);
		expect(await pendingIds(t, providerOrderId)).toEqual([reply.body.commandId]);
	});

	it("when a retry arrives while the earlier dispatch may still be in flight", async () => {
		const { t, providerOrderId } = await unpaid();
		let calls = 0;
		fakeOf(t).cancelCheckout = async () => {
			calls++;
			throw new Error("socket hang up");
		};
		const first = await post(t, providerOrderId, "cancel");
		expect(first.body.code).toBe("CANCEL_OUTCOME_UNKNOWN");
		const retry = await post(t, providerOrderId, "cancel");
		expect([retry.status, retry.body.code, retry.body.commandId]).toEqual([
			409,
			"CANCEL_OUTCOME_UNKNOWN",
			first.body.commandId,
		]);
		expect(calls).toBe(1);
	});
});
