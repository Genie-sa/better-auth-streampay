import { describe, expect, it, vi } from "vitest";
import { observedOrderOf, PaymentProviderError } from "../../../src/payments/core/errors";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../../src/payments/core/types";
import { readCallbacks, readCommands } from "../../../src/payments/plugins/journals";
import { readLedger, writeLedger } from "../../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../../src/payments/plugins/order";
import { snapshotFacts } from "../../../src/payments/plugins/reconcile";
import { discrepancy } from "../../../src/payments/plugins/validate";
import {
	type AdminAction,
	deferred,
	type Instance,
	ledgerJson,
	makeInstance,
	type PaidOrder,
	paidCheckout,
	paidOrder,
	sar,
} from "../_harness";
import { moyasarOrder } from "../_moyasar-api";
import {
	invoiceFixture,
	moyasarAdapter,
	silentContext,
	timeoutError,
} from "../providers/moyasar/helpers";

function logged() {
	const logs: string[] = [];
	const instance = {
		auth: {
			logger: {
				level: "warn" as const,
				log: (level: string, message: string) => void logs.push(`${level}: ${message}`),
			},
		},
	};
	return { logs, instance };
}

async function paid() {
	const { logs, instance } = logged();
	const order = await paidOrder({ instance });
	order.gateway.calls.length = 0;
	return { ...order, logs };
}

async function unpaid() {
	const { logs, instance } = logged();
	const t = await makeInstance(instance);
	const id = String((await t.startCheckout()).body.providerOrderId);
	t.gateway.calls.length = 0;
	const admin = (action?: AdminAction, body?: Record<string, unknown>) => t.admin(id, action, body);
	return { t, id, logs, admin };
}

/** What a call left behind, with generated IDs replaced so the shape is stable. */
function outcome(
	t: Instance,
	logs: string[],
	res: { status: number; body: Record<string, unknown> },
) {
	const row = t.orderRow();
	const scrub = (text: string) =>
		text
			.replaceAll(String(row.id), "<row>")
			.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
	const { order: _order, ...body } = res.body;
	const commands: Array<{ state: string; key: string; operation?: unknown; result?: unknown }> =
		t.commands();
	return JSON.parse(
		scrub(
			JSON.stringify({
				status: res.status,
				body,
				calls: t.gateway.calls
					.map((call) => call.method)
					.filter((method) => !["createCheckout", "findCheckoutsByReference"].includes(method)),
				logs: logs.filter((line) => line.includes("gcc-payments")),
				order: row.status,
				commands: commands.map((entry) => ({
					state: entry.state,
					operation: entry.operation ?? JSON.parse(entry.key)[0],
					...(entry.result ? { result: entry.result } : {}),
				})),
				voided: t.callbacksOf("onVoided").length,
				canceled: t.callbacksOf("onCanceled").length,
			}),
		),
	);
}

/** A void reply that reports the payment voided without naming the reversal, so only a read verifies it. */
function unnamedVoid(t: Instance, apply = true) {
	t.fake.voidPayment = async (providerOrderId) => {
		t.gateway.calls.push({ method: "voidPayment", args: [providerOrderId] });
		if (apply) t.gateway.voidPayment(providerOrderId);
		return { providerOrderId, status: "voided", raw: {} };
	};
}

/** The first void reaches the provider, then its reply is lost. */
function loseFirstVoidReply(t: Instance) {
	return vi.spyOn(t.fake, "voidPayment").mockImplementationOnce(async (providerOrderId) => {
		t.gateway.voidPayment(providerOrderId);
		throw new TypeError("socket hang up");
	});
}

async function pendingIds(admin: PaidOrder["admin"]) {
	return ((await admin()).body.commands as Array<{ id: string }>).map((command) => command.id);
}

function standingBlock(t: Instance, reason: string) {
	const ledger = t.ledger();
	ledger.discrepancy = { generation: "block", observedAt: "2026-12-04T00:00:00Z", reason };
	t.orderRow().appliedOperations = writeLedger(ledger);
}

const row = (t: Instance) => t.orderRow() as unknown as OrderRecord;

function refunded(id: string, amountMinor: number): PaymentMoneyOperation {
	return { id, kind: "refunded", state: "succeeded", currency: "SAR", amountMinor };
}

describe("admin void", () => {
	it("settles a void the reply verified, then reads once more", async () => {
		const { t, logs, admin } = await paid();
		const res = await admin("void");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "providerOrderId": "ord_1",
			    "status": "voided",
			    "voidId": "pay_ord_1:void",
			  },
			  "calls": [
			    "voidPayment",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "void",
			      "result": {
			        "providerOrderId": "ord_1",
			        "status": "voided",
			        "voidId": "pay_ord_1:void",
			      },
			      "state": "completed",
			    },
			  ],
			  "logs": [],
			  "order": "voided",
			  "status": 200,
			  "voided": 1,
			}
		`);
		expect(t.orderRow()).toMatchObject({ capturedAmountMinor: 10000, voidedAmountMinor: 10000 });
		expect(t.callbacksOf("onVoided").map((c) => c.ctx.event)).toEqual([
			expect.objectContaining({ amountMinor: 10000 }),
		]);
		const retry = await admin("void");
		expect(retry.body).toEqual(res.body);
		const refund = await admin("refund", { merchantRefundId: "r-1", totalAmount: sar(100) });
		expect(refund.body.code).toBe("REFUND_EXCEEDS_CAPTURED");
		expect((await admin("reconcile")).status).toBe(200);
		expect(t.orderRow().status).toBe("voided");
		expect(t.callbacksOf("onVoided")).toHaveLength(1);
	});

	it("keeps a void the reply verified when the follow-up read fails", async () => {
		const { t, logs, admin } = await paid();
		t.gateway.fetchFailure = new Error("read down");
		const res = await admin("void");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "providerOrderId": "ord_1",
			    "status": "voided",
			    "voidId": "pay_ord_1:void",
			  },
			  "calls": [
			    "voidPayment",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "void",
			      "result": {
			        "providerOrderId": "ord_1",
			        "status": "voided",
			        "voidId": "pay_ord_1:void",
			      },
			      "state": "completed",
			    },
			  ],
			  "logs": [
			    "warn: gcc-payments: the void of order <row> (ord_1) is recorded; the follow-up read failed and no further read is scheduled (the order has no open money work): read down",
			  ],
			  "order": "voided",
			  "status": 200,
			  "voided": 1,
			}
		`);
	});

	it("keeps a void its reply's observation settled when the follow-up read fails", async () => {
		const { t, logs, admin } = await paid();
		t.fake.voidPayment = async (providerOrderId) => {
			t.gateway.calls.push({ method: "voidPayment", args: [providerOrderId] });
			t.gateway.voidPayment(providerOrderId);
			const order = t.gateway.snapshot(providerOrderId);
			t.gateway.fetchFailure = new Error("read down");
			return { providerOrderId, status: "voided", order, raw: {} };
		};
		const res = await admin("void");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "providerOrderId": "ord_1",
			    "status": "voided",
			    "voidId": "pay_ord_1:void",
			  },
			  "calls": [
			    "voidPayment",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "void",
			      "result": {
			        "providerOrderId": "ord_1",
			        "status": "voided",
			        "voidId": "pay_ord_1:void",
			      },
			      "state": "completed",
			    },
			  ],
			  "logs": [
			    "warn: gcc-payments: the void of order <row> (ord_1) is settled by the provider's reply; the follow-up read failed and no further read is scheduled (the order has no open money work): read down",
			  ],
			  "order": "voided",
			  "status": 200,
			  "voided": 1,
			}
		`);
	});

	it("verifies a void the reply did not identify from a fresh read", async () => {
		const { t, logs, admin } = await paid();
		unnamedVoid(t);
		const res = await admin("void");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "providerOrderId": "ord_1",
			    "status": "voided",
			    "voidId": "pay_ord_1:void",
			  },
			  "calls": [
			    "voidPayment",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "void",
			      "result": {
			        "providerOrderId": "ord_1",
			        "status": "voided",
			        "voidId": "pay_ord_1:void",
			      },
			      "state": "completed",
			    },
			  ],
			  "logs": [],
			  "order": "voided",
			  "status": 200,
			  "voided": 1,
			}
		`);
	});

	it("answers an unknown outcome when the void is lost, and re-sends it after the grace", async () => {
		const { t, logs, admin } = await paid();
		const original = t.fake.voidPayment?.bind(t.fake);
		if (!original) throw new Error("no void");
		t.fake.voidPayment = async () => {
			t.gateway.calls.push({ method: "voidPayment", args: [] });
			throw new Error("socket hang up");
		};
		const lost = await admin("void");
		expect(outcome(t, logs, lost)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "code": "VOID_OUTCOME_UNKNOWN",
			    "commandId": "<uuid>",
			    "message": "The provider's void outcome is not known yet; retry the same void, or resolve the command, before other money commands run",
			  },
			  "calls": [
			    "voidPayment",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "void",
			      "state": "pending",
			    },
			  ],
			  "logs": [
			    "warn: gcc-payments: the void outcome is unknown; the command stays pending until it is verified: socket hang up",
			  ],
			  "order": "fully_captured",
			  "status": 409,
			  "voided": 0,
			}
		`);
		const busy = await admin("void");
		expect({
			status: busy.status,
			code: busy.body.code,
			message: busy.body.message,
		}).toMatchInlineSnapshot(`
				{
				  "code": "VOID_OUTCOME_UNKNOWN",
				  "message": "The provider's void outcome is not known yet; retry the same void, or resolve the command, before other money commands run (A dispatch of this command may still be in flight; retry shortly)",
				  "status": 409,
				}
			`);
		expect(busy.body.commandId).toBe(lost.body.commandId);
		expect(t.gateway.callsOf("voidPayment")).toHaveLength(1);
		t.fake.voidPayment = original;
		t.ageCommands();
		logs.length = 0;
		t.gateway.calls.length = 0;
		const resent = await admin("void");
		expect(outcome(t, logs, resent)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "providerOrderId": "ord_1",
			    "status": "voided",
			    "voidId": "pay_ord_1:void",
			  },
			  "calls": [
			    "voidPayment",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "void",
			      "result": {
			        "providerOrderId": "ord_1",
			        "status": "voided",
			        "voidId": "pay_ord_1:void",
			      },
			      "state": "completed",
			    },
			  ],
			  "logs": [],
			  "order": "voided",
			  "status": 200,
			  "voided": 1,
			}
		`);
	});

	it("releases a void the provider refused outright", async () => {
		const { t, logs, admin } = await paid();
		t.fake.voidPayment = async () => {
			t.gateway.calls.push({ method: "voidPayment", args: [] });
			throw new PaymentProviderError("fake", "void refused", { status: 400, rejected: true });
		};
		const res = await admin("void");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "code": "VOID_FAILED",
			    "message": "void refused",
			  },
			  "calls": [
			    "voidPayment",
			  ],
			  "canceled": 0,
			  "commands": [],
			  "logs": [
			    "error: gcc-payments: void failed: void refused",
			  ],
			  "order": "fully_captured",
			  "status": 502,
			  "voided": 0,
			}
		`);
	});

	it("verifies a void the provider says is already done", async () => {
		const { t, logs, admin } = await paid();
		t.fake.voidPayment = async (providerOrderId) => {
			t.gateway.calls.push({ method: "voidPayment", args: [providerOrderId] });
			t.gateway.voidPayment(providerOrderId);
			throw new PaymentProviderError("fake", "already voided", {
				status: 400,
				rejected: true,
				body: { message: "Payment has already been voided" },
			});
		};
		const res = await admin("void");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "providerOrderId": "ord_1",
			    "status": "voided",
			    "voidId": "pay_ord_1:void",
			  },
			  "calls": [
			    "voidPayment",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "void",
			      "result": {
			        "providerOrderId": "ord_1",
			        "status": "voided",
			        "voidId": "pay_ord_1:void",
			      },
			      "state": "completed",
			    },
			  ],
			  "logs": [],
			  "order": "voided",
			  "status": 200,
			  "voided": 1,
			}
		`);
	});

	it("leaves the void unresolved when the verifying read fails", async () => {
		const { t, logs, admin } = await paid();
		t.fake.voidPayment = async (providerOrderId) => {
			t.gateway.calls.push({ method: "voidPayment", args: [providerOrderId] });
			t.gateway.fetchFailure = new Error("read down");
			return { providerOrderId, status: "voided", raw: {} };
		};
		const res = await admin("void");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "code": "VOID_OUTCOME_UNKNOWN",
			    "commandId": "<uuid>",
			    "message": "The provider's void outcome is not known yet; retry the same void, or resolve the command, before other money commands run (the provider read that verifies it failed)",
			  },
			  "calls": [
			    "voidPayment",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "void",
			      "state": "pending",
			    },
			  ],
			  "logs": [
			    "warn: gcc-payments: the void outcome is unknown; the command stays pending until it is verified: the provider read that verifies it failed: read down",
			  ],
			  "order": "fully_captured",
			  "status": 409,
			  "voided": 0,
			}
		`);
		t.gateway.fetchFailure = null;
		expect(await pendingIds(admin)).toEqual([res.body.commandId]);
		expect(t.ledger().discrepancy).toBeUndefined();
	});

	it("blocks when the verifying read meets money that does not add up", async () => {
		const { t, logs, admin } = await paid();
		t.fake.voidPayment = async (providerOrderId) => {
			t.gateway.calls.push({ method: "voidPayment", args: [providerOrderId] });
			t.gateway.fetchFailure = discrepancy(new Error("money does not add up"));
			return { providerOrderId, status: "voided", raw: {} };
		};
		const res = await admin("void");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "code": "PROVIDER_DISCREPANCY",
			    "commandId": "<uuid>",
			    "message": "The provider reported money that does not add up; refunds and voids are blocked until a consistent provider read (money does not add up)",
			  },
			  "calls": [
			    "voidPayment",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "void",
			      "state": "pending",
			    },
			  ],
			  "logs": [
			    "warn: gcc-payments: refunds and voids are blocked until a consistent provider read: money does not add up",
			  ],
			  "order": "fully_captured",
			  "status": 409,
			  "voided": 0,
			}
		`);
	});

	it("leaves the void unresolved while the provider does not report it", async () => {
		const { t, logs, admin } = await paid();
		unnamedVoid(t, false);
		const res = await admin("void");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "code": "VOID_OUTCOME_UNKNOWN",
			    "commandId": "<uuid>",
			    "message": "The provider's void outcome is not known yet; retry the same void, or resolve the command, before other money commands run (the provider does not report the payment as voided yet)",
			  },
			  "calls": [
			    "voidPayment",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "void",
			      "state": "pending",
			    },
			  ],
			  "logs": [],
			  "order": "fully_captured",
			  "status": 409,
			  "voided": 0,
			}
		`);
	});

	it("leaves the void unresolved when its reply reports more than the payment holds", async () => {
		const { t, logs, admin } = await paid();
		t.fake.voidPayment = async (providerOrderId) => {
			t.gateway.calls.push({ method: "voidPayment", args: [providerOrderId] });
			t.gateway.voidPayment(providerOrderId);
			return { providerOrderId, status: "voided", voidId: "v_big", amountMinor: 999_999, raw: {} };
		};
		const res = await admin("void");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "code": "VOID_OUTCOME_UNKNOWN",
			    "commandId": "<uuid>",
			    "message": "The provider's void outcome is not known yet; retry the same void, or resolve the command, before other money commands run (the void's reply cannot be verified: the provider reported a void of 999999 minor units on a payment of 10000)",
			  },
			  "calls": [
			    "voidPayment",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "void",
			      "result": {
			        "providerOrderId": "ord_1",
			        "status": "voided",
			        "voidId": "pay_ord_1:void",
			      },
			      "state": "completed",
			    },
			  ],
			  "logs": [],
			  "order": "voided",
			  "status": 409,
			  "voided": 1,
			}
		`);
	});

	it("verifies an order already voided without sending anything", async () => {
		const { t, logs, id, admin } = await paid();
		t.gateway.voidPayment(id);
		await admin("reconcile");
		t.gateway.calls.length = 0;
		const res = await admin("void");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "providerOrderId": "ord_1",
			    "status": "voided",
			    "voidId": "pay_ord_1:void",
			  },
			  "calls": [
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "void",
			      "result": {
			        "providerOrderId": "ord_1",
			        "status": "voided",
			        "voidId": "pay_ord_1:void",
			      },
			      "state": "completed",
			    },
			  ],
			  "logs": [],
			  "order": "voided",
			  "status": 200,
			  "voided": 1,
			}
		`);
	});

	it("sends nothing again for a void whose outcome is unknown unless the request is retried", async () => {
		const { t, ref, admin } = await paidOrder();
		unnamedVoid(t);
		t.gateway.fetchFailure = new Error("offline");
		const voided = await admin("void");
		expect([voided.status, voided.body.code]).toEqual([409, "VOID_OUTCOME_UNKNOWN"]);
		t.gateway.fetchFailure = null;
		t.ageCommands(ref);
		t.orderRow(ref).nextReconcileAt = new Date(Date.now() - 1000);
		// The sweeper's read proves the void landed and settles the command; nothing is sent.
		expect((await t.sweep()).commands).toMatchObject({ settled: 1 });
		expect(t.gateway.callsOf("voidPayment")).toHaveLength(1);
	});

	it("settles a void whose response was lost once a read proves it, from the sweeper", async () => {
		const { t, ref, id, admin } = await paidOrder();
		loseFirstVoidReply(t);
		const lost = await admin("void");
		expect(lost.status).toBeGreaterThanOrEqual(409);
		expect(t.commands(ref)[0]).toMatchObject({
			state: "pending",
			operation: "void",
			providerOrderId: id,
		});
		await t.sweep();
		expect(t.commands(ref)[0]).toMatchObject({ state: "completed" });
		expect(t.orderRow(ref)).toMatchObject({ status: "voided", voidedAmountMinor: 10000 });
	});

	it("settles a lost void on a retry of the same void", async () => {
		const { t, ref, admin } = await paidOrder();
		// A re-send answers from the state the first send reached, as both adapters do.
		loseFirstVoidReply(t).mockImplementation(async (providerOrderId) => {
			const reversal = t.gateway
				.order(providerOrderId)
				.operations.find((operation) => operation.kind === "voided");
			return {
				providerOrderId,
				status: "voided",
				...(reversal ? { voidId: reversal.id, amountMinor: reversal.amountMinor } : {}),
				raw: {},
			};
		});
		expect((await admin("void")).status).toBe(409);
		t.ageCommands(ref);
		const retry = await admin("void");
		expect(retry.status, JSON.stringify(retry.body)).toBe(200);
		expect(retry.body).toMatchObject({ status: "voided" });
		expect(await pendingIds(admin)).toEqual([]);
	});

	it("keeps MONEY_COMMAND_CONFLICT for another command the pending void blocks", async () => {
		const { t, admin } = await paidOrder();
		unnamedVoid(t, false);
		const voided = await admin("void");
		expect((await admin()).body.commands).toEqual([
			expect.objectContaining({ id: voided.body.commandId, operation: "void" }),
		]);
		const refund = await admin("refund", { merchantRefundId: "r-1", totalAmount: sar(1000) });
		expect([refund.status, refund.body.code, refund.body.commandId]).toEqual([
			409,
			"MONEY_COMMAND_CONFLICT",
			voided.body.commandId,
		]);
	});

	it("completes a pending void the operator verified, and holds it until a read shows it", async () => {
		const { t, ref, admin } = await paidOrder();
		unnamedVoid(t);
		t.gateway.fetchFailure = new Error("offline");
		await admin("void");
		t.ageCommands(ref);
		const resolved = await admin("resolve-command", {
			commandId: t.commands(ref)[0]?.id,
			outcome: "applied",
		});
		expect(resolved.status).toBe(200);
		expect(resolved.body).toMatchObject({ command: "completed", operation: "void" });
		// Nothing is refundable from a payment the operator says was voided.
		const refund = await admin("refund", {
			merchantRefundId: "after-void",
			totalAmount: sar(1000),
		});
		expect(refund.body.code).toBe("REFUND_EXCEEDS_CAPTURED");
		t.gateway.fetchFailure = null;
		const retry = await admin("void");
		expect(retry.body).toMatchObject({ status: "voided", resolvedByOperator: true });
		expect(t.gateway.callsOf("voidPayment")).toHaveLength(1);
		t.orderRow(ref).nextReconcileAt = new Date(Date.now() - 1000);
		await t.sweep();
		expect(t.orderRow(ref)).toMatchObject({ status: "voided", nextReconcileAt: null });
		expect(t.commands(ref)[0]).not.toHaveProperty("awaiting");
	});

	it("revalidates a pending void after learning a refund from aggregate evidence", async () => {
		const { t, ref, admin } = await paidOrder();
		const send = vi
			.spyOn(t.fake, "voidPayment")
			.mockRejectedValueOnce(new Error("timeout before effective dispatch"));
		expect((await admin("void")).body.code).toBe("VOID_OUTCOME_UNKNOWN");
		t.gateway.snapshotOverrides.push((s) => ({
			...s,
			refundedAmountMinor: 9000,
			incomplete: "page unavailable",
		}));
		expect((await admin("reconcile")).status).toBe(200);
		t.ageCommands(ref);
		await admin("void");
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("answers a refused void re-send with its unknown-outcome code and keeps the command pending", async () => {
		const { t, ref, id, admin } = await paidOrder();
		const send = vi.spyOn(t.fake, "voidPayment").mockRejectedValueOnce(new Error("timeout"));
		const lost = await admin("void");
		expect(lost.body.code).toBe("VOID_OUTCOME_UNKNOWN");
		t.gateway.order(id).operations.push(refunded("dashboard", 2000));
		await admin("reconcile");
		t.ageCommands(ref);
		const retry = await admin("void");
		expect([retry.status, retry.body.code, retry.body.commandId]).toEqual([
			409,
			"VOID_OUTCOME_UNKNOWN",
			lost.body.commandId,
		]);
		expect(retry.body.message).toMatch(/no longer supports sending it again/);
		expect(send).toHaveBeenCalledTimes(1);
		expect(t.commands(ref).map((entry) => entry.state)).toEqual(["pending"]);
	});

	it("Moyasar never sends a second void after the order has booked a dashboard refund", async () => {
		const { api, t, admin } = await moyasarOrder();
		const send = vi
			.spyOn(api.provider.client, "voidPayment")
			.mockRejectedValue(new Error("transport failed"));
		expect((await admin("void")).body.code).toBe("VOID_OUTCOME_UNKNOWN");
		api.refundOnProvider(600);
		expect((await admin("reconcile")).status).toBe(200);
		expect(t.orderRow().refundedAmountMinor).toBe(600);
		// The retry's preflight reads an earlier, valid paid invoice; this mock never accepts a void.
		api.show("invoice-paid");
		t.ageCommands();
		await admin("void");
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("keeps the verified Moyasar void even if the following invoice read times out", async () => {
		const { api, t, admin } = await moyasarOrder();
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

	it("keeps an order attached to the follow-up read of a void", async () => {
		const { t, id, admin } = await paidOrder();
		vi.spyOn(t.fake, "voidPayment").mockImplementationOnce(async () => {
			t.gateway.order(id).operations.push(refunded("dashboard", 300));
			return { providerOrderId: id, status: "voided", raw: {} };
		});
		vi.spyOn(t.fake, "fetchOrder").mockImplementationOnce(async () => {
			throw new PaymentProviderError("fake", "read failed", { order: t.gateway.snapshot(id) });
		});
		const res = await admin("void");
		expect(res.body.code).toBe("VOID_OUTCOME_UNKNOWN");
		expect(t.orderRow().refundedAmountMinor).toBe(300);
	});

	it("a thrown void attachment that completes the journal answers the saved result", async () => {
		const { t, id, admin } = await paidOrder();
		vi.spyOn(t.fake, "voidPayment").mockImplementation(async () => {
			t.gateway.voidPayment(id);
			throw new PaymentProviderError("fake", "follow-up failed", { order: t.gateway.snapshot(id) });
		});
		const first = await admin("void");
		expect(t.commands()[0]?.state).toBe("completed");
		const retry = await admin("void");
		expect([first.status, first.body.voidId, t.callbacksOf("onVoided").length]).toEqual([
			200,
			retry.body.voidId,
			1,
		]);
	});

	it("replays a settled void 200 with the standing discrepancy while reads fail", async () => {
		const { t, admin } = await paidOrder();
		expect((await admin("void")).status).toBe(200);
		standingBlock(t, "gcc-payments: a later read did not add up");
		vi.spyOn(t.fake, "fetchOrder").mockRejectedValue(new Error("read timed out"));
		const again = await admin("void");
		const standing = again.body.discrepancy as { generation?: string } | undefined;
		expect([again.status, again.body.status, standing?.generation]).toEqual([
			200,
			"voided",
			"block",
		]);
	});

	it("rejects a negative direct void amount before changing a balance", async () => {
		const { t, id, admin } = await paidOrder();
		t.fake.voidPayment = async () => {
			t.gateway.setStatus(id, "voided");
			return {
				providerOrderId: id,
				status: "voided",
				voidId: "native",
				amountMinor: -1000,
				raw: {},
			};
		};
		const reply = await admin("void");
		expect([reply.status, reply.body.code]).toEqual([409, "VOID_OUTCOME_UNKNOWN"]);
		expect(reply.body.commandId).toEqual(expect.any(String));
		// The verifying read reports the void through its status alone, so the reversal books the
		// rest; the reply's negative amount never reaches the ledger.
		expect(t.ledger().entries["fake:voided:native"]).toBeUndefined();
		expect([row(t).voidedAmountMinor, refundableMinor(row(t))]).toEqual([10000, 0]);
	});
});

describe("a void kept unresolved by a discrepancy answers PROVIDER_DISCREPANCY", () => {
	it("when the read after the send is a typed money discrepancy", async () => {
		const { t, ref, admin } = await paidOrder();
		unnamedVoid(t);
		const read = vi
			.spyOn(t.fake, "fetchOrder")
			.mockRejectedValue(
				new PaymentProviderError("fake", "voided more than captured", { discrepancy: true }),
			);
		const reply = await admin("void");
		expect([reply.status, reply.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
		expect(String(reply.body.message)).toMatch(/voided more than captured/);
		expect(await pendingIds(admin)).toEqual([reply.body.commandId]);
		expect(t.ledger().discrepancy).toMatchObject({ reason: "voided more than captured" });
		// Once nothing can be in flight, a retry still answers the block: the claim refuses a re-send.
		t.ageCommands(ref);
		const retry = await admin("void");
		expect([retry.status, retry.body.code, retry.body.commandId]).toEqual([
			409,
			"PROVIDER_DISCREPANCY",
			reply.body.commandId,
		]);
		// A consistent read verifies the void, clears the block and settles the command.
		read.mockRestore();
		expect((await admin("reconcile")).status).toBe(200);
		expect(await pendingIds(admin)).toEqual([]);
	});

	it("when the write that settles it finds the read's money does not add up", async () => {
		const { t, id, admin } = await paidOrder();
		// The read reports the payment voided, and a refund larger than its capture.
		t.fake.voidPayment = async (providerOrderId) => {
			t.gateway.setStatus(providerOrderId, "voided");
			return { providerOrderId, status: "voided", raw: {} };
		};
		t.gateway.order(id).operations.push(refunded("excess", 11000));
		const reply = await admin("void");
		expect([reply.status, reply.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
		expect(String(reply.body.message)).toMatch(/exceed/);
		expect(await pendingIds(admin)).toEqual([reply.body.commandId]);
		expect(t.ledger().discrepancy).toBeDefined();
	});
});

describe("admin cancel", () => {
	it("settles a cancel from the verifying read", async () => {
		const { t, logs, admin } = await unpaid();
		const res = await admin("cancel");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "providerOrderId": "ord_1",
			    "status": "canceled",
			  },
			  "calls": [
			    "cancelCheckout",
			    "fetchOrder",
			  ],
			  "canceled": 1,
			  "commands": [
			    {
			      "operation": "cancel",
			      "result": {
			        "providerOrderId": "ord_1",
			        "status": "canceled",
			      },
			      "state": "completed",
			    },
			  ],
			  "logs": [],
			  "order": "canceled",
			  "status": 200,
			  "voided": 0,
			}
		`);
		const retry = await admin("cancel");
		expect(retry.body).toEqual(res.body);
	});

	it("keeps a cancel its reply's observation settled when the follow-up read fails", async () => {
		const { t, logs, admin } = await unpaid();
		t.fake.cancelCheckout = async (providerOrderId) => {
			t.gateway.calls.push({ method: "cancelCheckout", args: [providerOrderId] });
			t.gateway.setStatus(providerOrderId, "canceled");
			const order = t.gateway.snapshot(providerOrderId);
			t.gateway.fetchFailure = new Error("read down");
			return { providerOrderId, status: "canceled", order, raw: {} };
		};
		const res = await admin("cancel");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "providerOrderId": "ord_1",
			    "status": "canceled",
			  },
			  "calls": [
			    "cancelCheckout",
			    "fetchOrder",
			  ],
			  "canceled": 1,
			  "commands": [
			    {
			      "operation": "cancel",
			      "result": {
			        "providerOrderId": "ord_1",
			        "status": "canceled",
			      },
			      "state": "completed",
			    },
			  ],
			  "logs": [
			    "warn: gcc-payments: the cancel of order <row> (ord_1) is settled by the provider's reply; the follow-up read failed and no further read is scheduled (the order has no open money work): read down",
			  ],
			  "order": "canceled",
			  "status": 200,
			  "voided": 0,
			}
		`);
		const retry = await admin("cancel");
		expect(retry.body).toEqual(res.body);
		expect(t.callbacksOf("onCanceled")).toHaveLength(1);
	});

	it("leaves the cancel unresolved while the checkout is still payable", async () => {
		const { t, logs, admin } = await unpaid();
		t.fake.cancelCheckout = async (providerOrderId) => {
			t.gateway.calls.push({ method: "cancelCheckout", args: [providerOrderId] });
			return { providerOrderId, status: "canceled", raw: {} };
		};
		const res = await admin("cancel");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "code": "CANCEL_OUTCOME_UNKNOWN",
			    "commandId": "<uuid>",
			    "message": "The provider's cancel outcome is not known yet; retry the same cancel, or resolve the command, before other money commands run (the provider still reports the checkout as payable)",
			  },
			  "calls": [
			    "cancelCheckout",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "cancel",
			      "state": "pending",
			    },
			  ],
			  "logs": [],
			  "order": "new",
			  "status": 409,
			  "voided": 0,
			}
		`);
	});

	it("reports a payment that won the race", async () => {
		const { t, logs, admin } = await unpaid();
		t.fake.cancelCheckout = async (providerOrderId) => {
			t.gateway.calls.push({ method: "cancelCheckout", args: [providerOrderId] });
			t.gateway.pay(providerOrderId);
			return { providerOrderId, status: "canceled", raw: {} };
		};
		const res = await admin("cancel");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "providerOrderId": "ord_1",
			    "status": "fully_captured",
			  },
			  "calls": [
			    "cancelCheckout",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "cancel",
			      "result": {
			        "providerOrderId": "ord_1",
			        "status": "fully_captured",
			      },
			      "state": "completed",
			    },
			  ],
			  "logs": [],
			  "order": "fully_captured",
			  "status": 200,
			  "voided": 0,
			}
		`);
	});

	it("answers an unknown outcome when the cancel is lost", async () => {
		const { t, logs, admin } = await unpaid();
		t.fake.cancelCheckout = async () => {
			t.gateway.calls.push({ method: "cancelCheckout", args: [] });
			throw new Error("socket hang up");
		};
		const res = await admin("cancel");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "code": "CANCEL_OUTCOME_UNKNOWN",
			    "commandId": "<uuid>",
			    "message": "The provider's cancel outcome is not known yet; retry the same cancel, or resolve the command, before other money commands run",
			  },
			  "calls": [
			    "cancelCheckout",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "cancel",
			      "state": "pending",
			    },
			  ],
			  "logs": [
			    "warn: gcc-payments: the cancel outcome is unknown; the command stays pending until it is verified: socket hang up",
			  ],
			  "order": "new",
			  "status": 409,
			  "voided": 0,
			}
		`);
		const busy = await admin("cancel");
		expect([busy.status, busy.body.code, busy.body.commandId]).toEqual([
			409,
			"CANCEL_OUTCOME_UNKNOWN",
			res.body.commandId,
		]);
		expect(t.gateway.callsOf("cancelCheckout")).toHaveLength(1);
	});

	it("leaves the cancel unresolved when the verifying read fails", async () => {
		const { t, logs, admin } = await unpaid();
		t.fake.cancelCheckout = async (providerOrderId) => {
			t.gateway.calls.push({ method: "cancelCheckout", args: [providerOrderId] });
			t.gateway.setStatus(providerOrderId, "canceled");
			t.gateway.fetchFailure = new Error("read down");
			return { providerOrderId, status: "canceled", raw: {} };
		};
		const res = await admin("cancel");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "code": "CANCEL_OUTCOME_UNKNOWN",
			    "commandId": "<uuid>",
			    "message": "The provider's cancel outcome is not known yet; retry the same cancel, or resolve the command, before other money commands run (the provider read that verifies it failed)",
			  },
			  "calls": [
			    "cancelCheckout",
			    "fetchOrder",
			  ],
			  "canceled": 0,
			  "commands": [
			    {
			      "operation": "cancel",
			      "state": "pending",
			    },
			  ],
			  "logs": [
			    "warn: gcc-payments: the cancel outcome is unknown; the command stays pending until it is verified: the provider read that verifies it failed: read down",
			  ],
			  "order": "new",
			  "status": 409,
			  "voided": 0,
			}
		`);
	});

	it("releases a cancel the provider refused outright", async () => {
		const { t, logs, admin } = await unpaid();
		t.fake.cancelCheckout = async () => {
			t.gateway.calls.push({ method: "cancelCheckout", args: [] });
			throw new PaymentProviderError("fake", "cancel refused", { status: 400, rejected: true });
		};
		const res = await admin("cancel");
		expect(outcome(t, logs, res)).toMatchInlineSnapshot(`
			{
			  "body": {
			    "code": "CANCEL_FAILED",
			    "message": "cancel refused",
			  },
			  "calls": [
			    "cancelCheckout",
			  ],
			  "canceled": 0,
			  "commands": [],
			  "logs": [
			    "error: gcc-payments: cancel failed: cancel refused",
			  ],
			  "order": "new",
			  "status": 502,
			  "voided": 0,
			}
		`);
	});

	it("a cancel verification that finds a paid order with partial discovery schedules its next read", async () => {
		const { t, id, admin } = await unpaid();
		t.fake.cancelCheckout = async () => {
			t.gateway.pay(id);
			return { providerOrderId: id, status: "fully_captured", raw: {} };
		};
		t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "refund list timed out" }));
		expect((await admin("cancel")).status).toBe(200);
		expect(t.orderRow().capturedAmountMinor).toBe(10000);
		expect(t.ledger().incompleteRead).toBeDefined();
	});

	it("replaying a lost cancel after capture sends no second cancel", async () => {
		const { t, id, admin } = await unpaid();
		const send = vi
			.spyOn(t.fake, "cancelCheckout")
			.mockRejectedValueOnce(new Error("connection lost"));
		expect((await admin("cancel")).body.code).toBe("CANCEL_OUTCOME_UNKNOWN");
		t.ageCommands();
		t.gateway.pay(id);
		expect((await admin("reconcile")).status).toBe(200);
		await admin("cancel");
		expect(send).toHaveBeenCalledTimes(1);
	});

	it("a cancel retried inside its grace under a block answers the block with its commandId", async () => {
		const { t, admin } = await unpaid();
		t.gateway.snapshotOverrides.push((s) => ({ ...s, capturedAmountMinor: 20000 }));
		expect((await admin("reconcile")).status).toBe(409);
		expect(t.ledger().discrepancy).toBeDefined();
		t.gateway.fetchFailure = new Error("invoice read dropped");
		const body = { reason: "e2e cancel under a block" };
		const first = await admin("cancel", body);
		expect([first.status, first.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
		const again = await admin("cancel", body);
		expect([again.status, again.body.code, again.body.commandId]).toEqual([
			409,
			"PROVIDER_DISCREPANCY",
			first.body.commandId,
		]);
		expect(t.gateway.callsOf("cancelCheckout")).toHaveLength(1);
		// After the grace a cancel moves no money, so it may be sent again whatever the block.
		t.gateway.fetchFailure = null;
		t.ageCommands();
		const later = await admin("cancel", body);
		expect(t.gateway.callsOf("cancelCheckout")).toHaveLength(2);
		expect(later.status).not.toBe(500);
	});

	it("answers 200 canceled with the standing discrepancy when a block stands", async () => {
		const { t, id, admin } = await unpaid();
		const reason = "gcc-payments: the invoice read reports paid with no settled payment";
		standingBlock(t, reason);
		// The reply carries the canceled order, as Moyasar's cancel answers with the invoice, and every
		// later read fails.
		vi.spyOn(t.fake, "cancelCheckout").mockImplementation(async (providerOrderId) => {
			t.gateway.setStatus(providerOrderId, "canceled");
			return {
				providerOrderId,
				status: "canceled",
				raw: {},
				order: t.gateway.snapshot(providerOrderId),
			};
		});
		vi.spyOn(t.fake, "fetchOrder").mockRejectedValue(new Error("invoice read timed out"));
		const first = await admin("cancel", { reason: "requested" });
		expect(first.status).toBe(200);
		expect(first.body).toMatchObject({
			providerOrderId: id,
			status: "canceled",
			discrepancy: { reason, generation: "block" },
		});
		expect(t.commands().map((c) => c.state)).toEqual(["completed"]);
		const retry = await admin("cancel", { reason: "requested" });
		expect(retry.body).toMatchObject({ status: "canceled", discrepancy: { generation: "block" } });
	});

	it("returns the completed cancel when the failed follow-up carried its settlement", async () => {
		const { t, id, admin } = await unpaid();
		vi.spyOn(t.fake, "cancelCheckout").mockImplementation(async () => {
			t.gateway.setStatus(id, "canceled");
			return { providerOrderId: id, status: "canceled", raw: {} };
		});
		vi.spyOn(t.fake, "fetchOrder").mockImplementation(async () => {
			throw new PaymentProviderError("fake", "secondary lookup timed out", {
				order: t.gateway.snapshot(id),
			});
		});
		const result = await admin("cancel", { reason: "requested" });
		expect(t.commands().map((c) => c.state)).toEqual(["completed"]);
		expect([result.status, result.body.status]).toEqual([200, "canceled"]);
	});

	it("a cancel that throws after observing cancellation answers the completed journal", async () => {
		const { t, id, admin } = await unpaid();
		vi.spyOn(t.fake, "cancelCheckout").mockImplementation(async () => {
			t.gateway.setStatus(id, "canceled");
			throw new PaymentProviderError("fake", "later read failed", {
				order: t.gateway.snapshot(id),
			});
		});
		const first = await admin("cancel");
		expect(t.commands()[0]?.state).toBe("completed");
		const retry = await admin("cancel");
		expect([first.status, first.body.status, t.callbacksOf("onCanceled").length]).toEqual([
			200,
			retry.body.status,
			1,
		]);
	});

	it("records payment that won the race when Moyasar checks a cancel timeout", async () => {
		const { api, t, admin } = await moyasarOrder({ show: null });
		vi.spyOn(api.provider.client, "cancelInvoice").mockImplementationOnce(async () => {
			api.show("invoice-paid");
			throw new TypeError("response lost");
		});
		const res = await admin("cancel");
		expect([200, 409]).toContain(res.status);
		expect(t.orderRow().capturedAmountMinor).toBe(1000);
	});
});

describe("booking reversals", () => {
	const reduce = (stored: OrderRecord, ...facts: OrderFact[]) =>
		reduceFacts(stored, { id: "fake" }, facts, { owes: () => true, logger: { warn() {} } });
	const apply = (stored: OrderRecord, ...facts: OrderFact[]): OrderRecord => ({
		...stored,
		...reduce(stored, ...facts).patch,
	});
	const reversal = (id: string, amountMinor: number): OrderFact => ({
		kind: "voided",
		id,
		amountMinor,
	});
	const refund = (state: "pending" | "failed" | "succeeded", amountMinor: number): OrderFact => ({
		kind: "refund",
		currency: "SAR",
		id: "native",
		state,
		amountMinor,
	});
	function captured(extra: Partial<OrderRecord> = {}): OrderRecord {
		return {
			id: "local",
			provider: "fake",
			providerOrderId: "payment",
			orderReferenceId: "order",
			status: "fully_captured",
			currency: "SAR",
			amountMinor: 10000,
			capturedAmountMinor: 10000,
			refundedAmountMinor: 0,
			voidedAmountMinor: 0,
			pendingRefundAmountMinor: 0,
			appliedOperations: ledgerJson("fake", [
				{ kind: "captured", id: "payment", amountMinor: 10000, announced: 10000 },
			]),
			version: 1,
			createdAt: new Date(0),
			updatedAt: new Date(0),
			...extra,
		};
	}

	it("books the provider's explicit void amount, not the whole held balance", async () => {
		const { t, id } = await paidOrder();
		const voided = t.gateway.voidPayment(id).operations.at(-1);
		if (!voided) throw new Error("no void");
		voided.amountMinor = 3000;
		expect((await t.webhook({ type: "voided", orderId: id })).status).toBe(200);
		expect(t.orderRow()).toMatchObject({ status: "voided", voidedAmountMinor: 3000 });
		expect(t.callbacksOf("onVoided").map((c) => c.ctx.event)).toEqual([
			expect.objectContaining({ amountMinor: 3000 }),
		]);
	});

	it("records a capture and its void arriving in the same first snapshot", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await paidCheckout(t);
		t.gateway.voidPayment(providerOrderId);
		await t.http("GET", t.returnUrl());
		expect(t.orderRow()).toMatchObject({
			status: "voided",
			capturedAmountMinor: 10000,
			voidedAmountMinor: 10000,
		});
	});

	it("gives onVoided the amount when the snapshot reports the void only through its status", async () => {
		const { t, id, admin } = await paidOrder();
		t.gateway.snapshotOverrides.push(({ voidedAmountMinor: _voided, ...state }) => ({
			...state,
			operations: (state.operations ?? []).filter((op) => op.kind !== "voided"),
		}));
		expect((await admin("void")).status).toBe(200);
		expect(t.callbacksOf("onVoided")[0]?.ctx.event).toMatchObject({
			voidId: `pay_${id}:void`,
			amountMinor: 10000,
		});
		expect(t.orderRow()).toMatchObject({ voidedAmountMinor: 10000 });
		await admin("reconcile");
		expect(t.callbacksOf("onVoided")).toHaveLength(1);
	});

	it("keeps the unexplained part of a partial reversal even when status is voided", async () => {
		const { t, id, admin } = await paidOrder();
		t.gateway
			.order(id)
			.operations.push({ id: "v", kind: "voided", amountMinor: 2000, currency: "SAR" });
		t.gateway.snapshotOverrides.push((s) => ({
			...s,
			status: "voided",
			voidedAmountMinor: 9000,
			incomplete: "second reversal page unavailable",
		}));
		expect((await admin("reconcile")).status).toBe(200);
		expect(refundableMinor(row(t))).toBeLessThanOrEqual(1000);
	});

	it("preserves a status-only read's reported reversal when an explicit smaller reversal arrives later", async () => {
		const { t, id, admin } = await paidOrder();
		t.gateway.snapshotOverrides.push((s) => ({
			...s,
			status: "voided",
			voidedAmountMinor: 9000,
			incomplete: "missing reversals",
		}));
		expect((await admin("reconcile")).status).toBe(200);
		expect(refundableMinor(row(t))).toBe(0);
		t.gateway
			.order(id)
			.operations.push({ kind: "voided", id: "listed", amountMinor: 2000, currency: "SAR" });
		t.gateway.snapshotOverrides.push((s) => ({
			...s,
			status: "voided",
			voidedAmountMinor: 2000,
			incomplete: "older page",
		}));
		expect((await admin("reconcile")).status).toBe(200);
		expect(refundableMinor(row(t))).toBeLessThanOrEqual(1000);
	});

	it("a later sighting of the void ID must explain the reversal amount in a rejected write", async () => {
		const { t, id, admin } = await paidOrder();
		const ops = t.gateway.order(id).operations;
		ops.push({ kind: "voided", id: "v", amountMinor: 9000, currency: "SAR" });
		t.gateway.snapshotOverrides.push((s) => ({ ...s, refundedAmountMinor: 1 }));
		expect((await admin("reconcile")).status).toBe(409);
		expect(t.ledger().discrepancy?.voidIds).toEqual(["v"]);
		ops[ops.length - 1] = { kind: "voided", id: "v", amountMinor: 100, currency: "SAR" };
		await admin("reconcile");
		expect(!!t.ledger().discrepancy || refundableMinor(row(t)) <= 1000).toBe(true);
	});

	it("books the dashboard void that proved a lost Moyasar refund failed", async () => {
		const { api, t, admin } = await moyasarOrder();
		api.onRefund = (paymentId) => {
			api.patch((invoice) => {
				invoice.status = "voided";
				for (const p of invoice.payments as Array<Record<string, unknown>>)
					if (p.id === paymentId) p.status = "voided";
			});
			throw new TypeError("response lost");
		};
		const res = await admin("refund", { merchantRefundId: "own", totalAmount: sar(200) });
		expect(res.body.state).toBe("failed");
		expect([row(t).voidedAmountMinor, refundableMinor(row(t))]).toEqual([1000, 0]);
	});

	it("retains a confirmed Moyasar void when the invoice endpoint still shows the same payment as paid", async () => {
		const { api, t, id, admin } = await moyasarOrder();
		const old = await api.provider.client.getInvoice(id);
		api.onRefund = () => {
			api.patch((invoice) => {
				invoice.status = "voided";
				for (const payment of invoice.payments as Array<Record<string, unknown>>)
					payment.status = "voided";
			});
			vi.spyOn(api.provider.client, "getInvoice").mockResolvedValueOnce(old);
			throw new TypeError("response lost");
		};
		const res = await admin("refund", { merchantRefundId: "own", totalAmount: sar(200) });
		expect(res.body.state).toBe("failed");
		expect([row(t).voidedAmountMinor, refundableMinor(row(t))]).toEqual([1000, 0]);
	});

	it("keeps an authorized payment's void free of any capture through recovery", async () => {
		const paid = invoiceFixture("invoice-paid");
		const payment = paid.payments?.[0];
		if (!payment) throw new Error("fixture needs a purchase");
		const authorized = { ...payment, status: "authorized", captured: 0 };
		const lagging = { ...paid, status: "initiated", payments: [authorized] };
		// The payment's own read shows the void while the invoice still lists the authorization; an
		// authorization establishes no capture.
		const { provider } = moyasarAdapter([
			{ method: "GET", path: `/v1/invoices/${paid.id}`, body: lagging },
			{ method: "POST", path: `/v1/payments/${payment.id}/void`, error: timeoutError() },
			{
				method: "GET",
				path: `/v1/payments/${payment.id}`,
				body: { ...payment, status: "voided", captured: 0 },
			},
			{ method: "GET", path: `/v1/invoices/${paid.id}`, body: lagging },
		]);
		const order = await provider
			.voidPayment(paid.id, { idempotencyKey: "void-recovery" }, silentContext())
			.then((result) => result.order, observedOrderOf);
		expect(order).toMatchObject({ capturedAmountMinor: 0, voidedAmountMinor: 1000 });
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

	it("books a full void's remainder once the refund it overlapped fails, with its own callback", () => {
		const open = apply(captured(), refund("pending", 3000));
		const fullVoid = reversal("void", 10000);
		const failure = refund("failed", 0);
		const voided = apply(open, fullVoid);
		expect(voided).toMatchObject({ status: "voided", voidedAmountMinor: 7000 });
		// Replaying the void while the refund is still pending books nothing more.
		expect(reduce(voided, fullVoid).patch).toBeNull();
		const failed = apply(voided, failure, fullVoid);
		expect([failed.voidedAmountMinor, refundableMinor(failed)]).toEqual([10000, 0]);
		// The failure and the void in one batch converge on the same booking.
		expect(apply(open, failure, fullVoid).voidedAmountMinor).toBe(10000);
		expect(readCallbacks(failed.callbacks).owed.filter((c) => c.type === "voided")).toEqual([
			expect.objectContaining({ id: "fake:voided:void", amountMinor: 7000 }),
			expect.objectContaining({ id: "fake:voided:void:2", amountMinor: 3000 }),
		]);
		const ledger = readLedger(failed.appliedOperations);
		expect(ledger.entries["fake:voided:void"]).toEqual({
			kind: "voided",
			id: "void",
			amountMinor: 10000,
		});
		expect(ledger.announcedVoid).toEqual({ total: 10000, count: 2 });
		expect(reduce(failed, fullVoid).patch).toBeNull();
	});

	it("a void recorded at its full amount books in full on the next write", () => {
		const stale = captured({
			status: "voided",
			voidedAmountMinor: 7000,
			appliedOperations: JSON.stringify({
				entries: {
					"fake:captured:payment": {
						kind: "captured",
						id: "payment",
						amountMinor: 10000,
						announced: 10000,
					},
					"fake:voided:v": { kind: "voided", id: "v", amountMinor: 10000 },
				},
				announcedVoid: { total: 7000, count: 1 },
			}),
		});
		const after = apply(stale, reversal("v", 10000));
		expect(after.voidedAmountMinor).toBe(10000);
		expect(readCallbacks(after.callbacks).owed).toEqual([
			expect.objectContaining({
				type: "voided",
				id: "fake:voided:v:2",
				amountMinor: 3000,
				totals: { capturedAmountMinor: 10000, refundedAmountMinor: 0, voidedAmountMinor: 10000 },
			}),
		]);
	});

	it("booking a remainder and a distinct native void produces one callback per delta", () => {
		const open = apply(captured(), refund("pending", 5000));
		const first = apply(open, reversal("v", 6000));
		const second = apply(first, refund("failed", 0), reversal("v", 6000));
		const last = apply(second, reversal("v:6000", 2000));
		expect(last.voidedAmountMinor).toBe(8000);
		const deltas = readCallbacks(last.callbacks).owed.filter((c) => c.type === "voided");
		expect(deltas.map((c) => c.amountMinor)).toEqual([5000, 1000, 2000]);
		expect(new Set(deltas.map((c) => c.id)).size).toBe(3);
	});

	it("books a 7000 void and a 3000 successful refund in either delivery order", () => {
		const open = apply(captured(), refund("pending", 3000));
		const done = refund("succeeded", 3000);
		const v = reversal("v", 7000);
		const orders = [apply(apply(open, v), done), apply(apply(open, done), v), apply(open, done, v)];
		for (const booked of orders) {
			expect(booked).toMatchObject({
				voidedAmountMinor: 7000,
				refundedAmountMinor: 3000,
				pendingRefundAmountMinor: 0,
				status: "voided",
			});
			expect(refundableMinor(booked)).toBe(0);
		}
	});

	it("a status-only repeat cannot expand the same previously quantified partial reversal", () => {
		const quantified = apply(captured(), reversal("payment", 3000));
		const remote: PaymentOrderState = {
			raw: {},
			providerOrderId: "payment",
			status: "voided",
			totalAmount: { currency: "SAR", amount: "100.00" },
			capturedAmountMinor: 10000,
			refundedAmountMinor: 0,
			operations: [{ id: "payment", kind: "captured", currency: "SAR", amountMinor: 10000 }],
		};
		expect(apply(quantified, ...snapshotFacts(quantified, remote)).voidedAmountMinor).toBe(3000);
		// In the other order the explicit amount still wins over the sparse report.
		const sparseFirst = apply(captured(), ...snapshotFacts(captured(), remote));
		expect(apply(sparseFirst, reversal("payment", 3000)).voidedAmountMinor).toBe(3000);
	});

	it("a void leaves room for a 3000 refund already confirmed by an operator", () => {
		// The command an operator completed, naming `native`, still awaits its record.
		const held = JSON.stringify([
			{
				id: "reservation",
				key: JSON.stringify(["refund", "current"]),
				hash: "hash",
				state: "completed",
				result: {},
				awaiting: {
					operation: "refund",
					currency: "SAR",
					amountMinor: 3000,
					requestKey: "current-key",
					reference: "current",
					providerOrderId: "payment",
					reservedAt: 1,
					refundId: "native",
				},
			},
		]);
		const voided = apply(captured({ moneyCommands: held }), reversal("v", 10000));
		expect(voided.voidedAmountMinor).toBe(7000);
		// The native refund arrives after the provider's gross reversal report.
		const after = apply(voided, refund("succeeded", 3000));
		expect(after).toMatchObject({ refundedAmountMinor: 3000, voidedAmountMinor: 7000 });
		expect(readCommands(after.moneyCommands)[0]).not.toHaveProperty("awaiting");
	});
});
