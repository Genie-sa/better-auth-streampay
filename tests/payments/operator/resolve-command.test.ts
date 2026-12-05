import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
	identityRefusal,
	isRefundNotFound,
	PaymentProviderError,
	refundNotFound,
} from "../../../src/payments/core/errors";
import type { ProviderCapabilities } from "../../../src/payments/core/provider";
import type {
	PaymentMoneyOperation,
	PaymentOrderDisputedCapture,
	PaymentOrderState,
} from "../../../src/payments/core/types";
import type { AdminResolveCommandBody } from "../../../src/payments/plugins/admin";
import { type JournalEntry, readCommands } from "../../../src/payments/plugins/journals";
import { readLedger } from "../../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../../src/payments/plugins/order";
import { MAX_HELD_REFUND_READS } from "../../../src/payments/plugins/reconcile";
import { needsReconcile } from "../../../src/payments/plugins/schedule";
import { snapshotFacts } from "../../../src/payments/plugins/snapshot";
import type { TapRefund } from "../../../src/payments/providers/tap/types";
import {
	captureConflict,
	deferred,
	type HttpResult,
	type Instance,
	ledgerJson,
	lostRefundCommand,
	type PaidOrder,
	paidOrder,
	sar,
} from "../_harness";
import { moyasarOrder } from "../_moyasar-api";
import { tapOrder } from "../_tap-api";
import { silentContext } from "../providers/moyasar/helpers";
import { refundFixture } from "../providers/tap/helpers";

const ctx = silentContext();
/** A 400 refund lost on a 3000 capture; lookups stay inconclusive. */
const HELD = { paidMinor: 3000, lookup: "inconclusive" } as const;
/** A 400 refund lost on a 900 capture, on a provider whose refunds carry the request key. */
const KEYED = {
	capabilities: { refundsCarryRequestKey: true },
	paidMinor: 900,
	lookup: "inconclusive",
} as const;

const row = (t: Instance) => t.orderRow() as unknown as OrderRecord;
const available = (t: Instance) => refundableMinor(row(t));
const due = (t: Instance) => {
	t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
};
const terminal = (entry: JournalEntry | undefined) =>
	entry?.state === "released" || (entry?.state === "completed" && entry.awaiting === undefined);
const refundOp = (
	id: string,
	amountMinor: number,
	extra: Partial<PaymentMoneyOperation> = {},
): PaymentMoneyOperation => ({
	id,
	kind: "refunded",
	currency: "SAR",
	state: "succeeded",
	amountMinor,
	...extra,
});

async function adminCommands(order: Pick<PaidOrder, "admin">) {
	return (await order.admin()).body.commands as Array<Record<string, unknown> & { id: string }>;
}

/** A refund command whose request never reached the provider, aged past its in-flight grace. */
async function dropRefund(order: PaidOrder, merchantRefundId: string) {
	order.gateway.refundMode = "dropped";
	order.gateway.refundLookup = "inconclusive";
	const lost = await order.admin("refund", { totalAmount: sar(3000), merchantRefundId });
	expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	order.t.ageCommands();
	return String(lost.body.commandId);
}

/** A dropped 3000 refund matched by its merchant reference to a dashboard refund of the same amount. */
async function provisional(capabilities: Partial<ProviderCapabilities> = {}, age = true) {
	const x = await lostRefundCommand({
		capabilities,
		refundMinor: 3000,
		merchantRefundId: "same",
		age: false,
	});
	x.gateway.order(x.id).operations.push(refundOp("dashboard", 3000, { reference: "same" }));
	expect((await x.admin("reconcile")).status).toBe(200);
	if (age) x.t.ageCommands();
	return x;
}

/** A 400 lost refund with an operator hold naming `ghost`, which no read has recorded. */
async function heldGhost() {
	const x = await lostRefundCommand(HELD);
	expect((await x.resolve("applied", { refundIds: ["ghost"] })).status).toBe(200);
	return x;
}

const fetchFailed = (): never => {
	throw new TypeError("fetch failed");
};

/** A 400 refund on a real adapter whose request failed in transit, aged past its in-flight grace. */
async function loseAdapterRefund<O extends Pick<PaidOrder, "t" | "id" | "admin">>(
	order: O,
	failRefunds: (fail: boolean) => void,
) {
	failRefunds(true);
	await order.admin("refund", { totalAmount: sar(400), merchantRefundId: "r32" });
	failRefunds(false);
	const command = order.t.commands()[0];
	if (command?.state !== "pending" || command.operation !== "refund")
		throw new Error("no pending refund command");
	order.t.ageCommands();
	const resolve = (body: Record<string, unknown>) =>
		order.admin("resolve-command", { commandId: command.id, ...body });
	return {
		...order,
		name: (refundIds: string[]) => resolve({ outcome: "applied", refundIds }),
		notApplied: () => resolve({ outcome: "not_applied" }),
	};
}

async function lostTapRefund() {
	const order = await tapOrder({ customer: { email: "buyer@example.com" } });
	return loseAdapterRefund(order, (fail) => {
		order.api.onRefund = fail ? fetchFailed : null;
	});
}

async function lostMoyasarRefund() {
	const order = await moyasarOrder();
	const paymentId = String((order.api.render(order.id).payments as Array<{ id: string }>)[0]?.id);
	const lost = await loseAdapterRefund(order, (fail) => {
		order.api.onRefund = fail ? fetchFailed : null;
	});
	return { ...lost, paymentId };
}

const target = {
	operation: "refund",
	currency: "SAR",
	amountMinor: 3000,
	requestKey: "current-key",
	reference: "current",
	providerOrderId: "payment",
	reservedAt: 1,
};
const failed = {
	id: "native",
	kind: "refunded",
	currency: "SAR",
	amountMinor: 0,
	state: "failed",
} as const;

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

function apply(order: OrderRecord, ...facts: OrderFact[]): OrderRecord {
	return {
		...order,
		...reduceFacts(order, { id: "fake" }, facts, { owes: () => true, logger: { warn() {} } }).patch,
	};
}

/** A provider read of the order beside its 10000 capture. */
function read(
	order: OrderRecord,
	operations: PaymentMoneyOperation[],
	status: PaymentOrderState["status"] = "fully_captured",
): OrderRecord {
	const remote: PaymentOrderState = {
		raw: {},
		providerOrderId: "payment",
		status,
		totalAmount: { currency: "SAR", amount: "100.00" },
		capturedAmountMinor: 10000,
		refundedAmountMinor: 0,
		operations: [
			{ kind: "captured", id: "payment", amountMinor: 10000, currency: "SAR" },
			...operations,
		],
	};
	return apply(order, ...snapshotFacts(order, remote));
}

/** An operator hold: the command completed by an operator, naming `native`, awaiting its record. */
function held(extra: Record<string, unknown> = {}) {
	return JSON.stringify([
		{
			id: "reservation",
			key: JSON.stringify(["refund", "current"]),
			hash: "hash",
			state: "completed",
			result: {},
			awaiting: { ...target, refundId: "native", ...extra },
		},
	]);
}

describe("command IDs and the admin view", () => {
	it("lists the stuck command on the admin order, and names it on the 409", async () => {
		const x = await paidOrder();
		x.gateway.refundMode = "dropped";
		const lost = await x.admin("refund", { totalAmount: sar(3000), merchantRefundId: "r-1" });
		const [listed] = await adminCommands(x);
		expect(listed).toEqual({
			id: expect.any(String),
			operation: "refund",
			reference: "r-1",
			state: "pending",
			amountMinor: 3000,
			currency: "SAR",
			reservedAt: expect.any(String),
			inFlight: true,
		});
		expect(lost.body.commandId).toBe(listed?.id);
		const blocked = await x.admin("refund", { totalAmount: sar(1000), merchantRefundId: "r-2" });
		expect(blocked.body).toMatchObject({ code: "MONEY_COMMAND_CONFLICT", commandId: listed?.id });
	});

	it("lists every reservation with the ID an operator resolves it by", async () => {
		const x = await lostRefundCommand({
			refundMinor: 3000,
			merchantRefundId: "current",
			lookup: "inconclusive",
			age: false,
		});
		expect(await adminCommands(x)).toEqual([
			expect.objectContaining({ reference: "current", id: x.commandId }),
		]);
		// A journal entry without its ID is not a shape this engine writes; it refuses to read one.
		const [entry] = JSON.parse(String(x.t.orderRow().moneyCommands)) as Array<
			Record<string, unknown>
		>;
		const { id: _id, ...unnamed } = entry ?? {};
		x.t.orderRow().moneyCommands = JSON.stringify([unnamed]);
		expect((await x.admin()).status).toBe(500);
	});

	it("the admin view identifies a provisional command still in its dispatch grace", async () => {
		const x = await provisional({}, false);
		expect((await x.resolve("not_applied")).status).toBe(409);
		const view = await x.admin();
		expect(view.status).toBe(200);
		expect(view.body.commands).toContainEqual(
			expect.objectContaining({ id: x.commandId, inFlight: true }),
		);
	});

	it("command IDs survive concurrent resolutions and later reference reuse", async () => {
		const x = await lostRefundCommand({
			refundMinor: 3000,
			merchantRefundId: "current",
			lookup: "inconclusive",
		});
		expect(x.commandId).toMatch(/^[0-9a-f-]{36}$/);
		const both = await Promise.all([x.resolve("not_applied"), x.resolve("not_applied")]);
		expect(both.map((r) => r.body.command).sort()).toEqual(["released", "unchanged"]);
		await x.admin("refund", { totalAmount: sar(3000), merchantRefundId: "current" });
		expect((await x.resolve("not_applied")).body.command).toBe("unchanged");
		const active = x.t.commands().find((c) => c.state === "pending");
		expect(active).toBeDefined();
		expect(active?.id).not.toBe(x.commandId);
	});

	it("answers MONEY_COMMAND_NOT_FOUND for an unknown command ID", async () => {
		const x = await paidOrder();
		for (const outcome of ["applied", "not_applied"]) {
			const missing = await x.admin("resolve-command", { commandId: "nope", outcome });
			expect(missing.status).toBe(404);
			expect(missing.body).toMatchObject({
				code: "MONEY_COMMAND_NOT_FOUND",
				message: "The order has no money command with this command ID",
			});
		}
		expect((await x.admin("resolve-command", { outcome: "applied" })).status).toBe(400);
	});

	it("refuses a refundId with outcome not_applied (400), and leaves the command pending", async () => {
		const x = await lostRefundCommand({ mode: "lost", refundMinor: 1000, lookup: "inconclusive" });
		const refused = await x.resolve("not_applied", { refundId: "re_1" });
		expect(refused.status).toBe(400);
		expect(JSON.stringify(refused.body)).toContain(
			'refundId applies only to outcome \\"applied\\"',
		);
		expect(await adminCommands(x)).toHaveLength(1);
		const released = await x.resolve("not_applied");
		expect(released.status, JSON.stringify(released.body)).toBe(200);
		expect(released.body).toMatchObject({ command: "released" });
	});

	it("types refundId as allowed only with applied", () => {
		expectTypeOf<{
			commandId: string;
			outcome: "applied";
			refundId: string;
		}>().toMatchTypeOf<AdminResolveCommandBody>();
		expectTypeOf<{
			commandId: string;
			outcome: "not_applied";
		}>().toMatchTypeOf<AdminResolveCommandBody>();
		expectTypeOf<{
			commandId: string;
			outcome: "not_applied";
			refundId: string;
		}>().not.toMatchTypeOf<AdminResolveCommandBody>();
	});
});

describe("a refund ID the adapter says can never carry money", () => {
	async function attemptAware() {
		const x = await lostRefundCommand({ mode: "lost", refundMinor: 1000, lookup: "inconclusive" });
		x.fake.refundIdCarriesMoney = (refundId) => !refundId.includes(":refund-attempt:");
		return x;
	}

	it("is refused with 400 when an operator names it as applied", async () => {
		const x = await attemptAware();
		const refused = await x.resolve("applied", { refundId: "pay_1:refund-attempt:rk_1" });
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({ code: "INVALID_RESOURCE_ID" });
		expect(String(refused.body.message)).toMatch(/never carries money/);
		expect(await adminCommands(x)).toHaveLength(1);
		const resolved = await x.resolve("applied", { refundId: "pay_1:refund" });
		expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
	});

	it("is refused when correcting an outstanding hold too", async () => {
		const x = await attemptAware();
		const applied = await x.resolve("applied");
		expect(applied.status, JSON.stringify(applied.body)).toBe(200);
		const corrected = await x.resolve("applied", { refundId: "pay_1:refund-attempt:rk_1" });
		expect(corrected.status).toBe(400);
		expect(corrected.body).toMatchObject({ code: "INVALID_RESOURCE_ID" });
	});

	it("is not checked for providers that do not declare it", async () => {
		const x = await lostRefundCommand({ mode: "lost", refundMinor: 1000, lookup: "inconclusive" });
		const resolved = await x.resolve("applied", { refundId: "pay_1:refund-attempt:rk_1" });
		expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
	});

	it("an attempt ID can never be named, so it never reaches the resolution read", async () => {
		const x = await lostMoyasarRefund();
		expect((await x.name([`${x.paymentId}:refund-attempt:anything`])).status).toBe(400);
	});
});

describe("a dispatch that may still be in flight", () => {
	it("refuses while a dispatch may still be in flight", async () => {
		const x = await lostRefundCommand({ refundMinor: 3000, age: false });
		const [stuck] = await adminCommands(x);
		expect(stuck?.inFlight).toBe(true);
		const early = await x.resolve("not_applied");
		expect(early.status).toBe(409);
		expect(early.body.code).toBe("MONEY_COMMAND_CONFLICT");
		expect(x.t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
	});

	it("refuses an operator confirmation of a provisional match while its own dispatch may be in flight", async () => {
		const x = await paidOrder();
		const send = x.fake.refund.bind(x.fake);
		const waiting = deferred();
		const go = deferred();
		x.fake.refund = async (...args) => {
			waiting.resolve();
			await go.promise;
			return send(...args);
		};
		const running = x.admin("refund", { merchantRefundId: "r", totalAmount: sar(3000) });
		await waiting.promise;
		let confirmation: HttpResult | undefined;
		try {
			x.gateway.order(x.id).operations.push(refundOp("dashboard", 3000, { reference: "r" }));
			await x.admin("reconcile");
			const [entry] = x.t.commands();
			expect(entry).toMatchObject({ state: "completed", binding: { reference: "r" } });
			// Confirming the dashboard refund as the command's would withdraw its reservation.
			confirmation = await x.admin("resolve-command", {
				commandId: entry?.id,
				outcome: "applied",
				refundId: "dashboard",
			});
			expect(available(x.t)).toBe(4000);
		} finally {
			go.resolve();
		}
		expect((await running).status).toBe(200);
		expect(confirmation?.status).toBe(409);
		// The command's own reply superseded the provisional match: both refunds are booked.
		expect([x.t.orderRow().refundedAmountMinor, available(x.t)]).toEqual([6000, 4000]);
	});

	it("resolve-command refuses while the command's own dispatch may be in flight", async () => {
		const x = await paidOrder({ capabilities: { refundsCarryRequestKey: true }, paidMinor: 3000 });
		x.gateway.order(x.id).operations.push(refundOp("dash", 400));
		await x.admin("reconcile");
		const entered = deferred();
		const release = deferred();
		const real = x.fake.refund.bind(x.fake);
		vi.spyOn(x.fake, "refund").mockImplementationOnce(async (providerOrderId, args, context) => {
			entered.resolve();
			await release.promise;
			return real(providerOrderId, args, context);
		});
		const sending = x.admin("refund", { merchantRefundId: "r1", totalAmount: sar(400) });
		await entered.promise;
		const named = await x.admin("resolve-command", {
			commandId: x.t.commands()[0]?.id,
			outcome: "applied",
			refundId: "dash",
		});
		expect(named.status).toBe(409);
		release.resolve();
		const sent = await sending;
		expect(sent.status).toBe(200);
		expect(sent.body.refundId).not.toBe("dash");
		expect(x.t.orderRow().refundedAmountMinor).toBe(800);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(2);
	});
});

describe("applied", () => {
	it("keeps an applied refund reserved and scheduled until a read records it", async () => {
		const x = await lostRefundCommand({ refundMinor: 3000, merchantRefundId: "r-1" });
		// The operator found the refund on the dashboard, recorded without our identity.
		x.receipt("re_dashboard", 3000, { key: null });
		const body = { commandId: x.commandId, outcome: "applied", refundId: "re_dashboard" };
		const resolved = await x.admin("resolve-command", body);
		expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
		expect(resolved.body).toMatchObject({
			resolved: true,
			commandId: x.commandId,
			operation: "refund",
			reference: "r-1",
			outcome: "applied",
			command: "completed",
			// The read recorded the named refund and cleared the hold in the same write.
			order: { refundedAmountMinor: 3000, commands: [] },
		});
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
		const retry = await x.admin("refund", { totalAmount: sar(3000), merchantRefundId: "r-1" });
		expect(retry.body).toMatchObject({
			amountMinor: 3000,
			refundId: "re_dashboard",
			resolvedByOperator: true,
		});
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
		expect((await x.admin("resolve-command", body)).body).toMatchObject({ command: "unchanged" });
		expect((await x.resolve("not_applied")).status).toBe(409);
	});

	// On a single-refund provider an applied hold that names no refund settles on the payment's one
	// refund under its reference.
	it("an applied refund survives a read outage and settles on the next sweep", async () => {
		const x = await lostRefundCommand({
			capabilities: { multipleRefunds: false },
			mode: "lost",
			refundMinor: 3000,
			merchantRefundId: "refund-1",
		});
		x.gateway.fetchFailure = new Error("unavailable");
		x.gateway.refundLookup = "inconclusive";
		const resolved = await x.resolve("applied");
		expect(resolved.body).toMatchObject({
			command: "completed",
			order: { commands: [expect.objectContaining({ state: "awaiting_reconciliation" })] },
		});
		expect(x.t.orderRow().nextReconcileAt).not.toBeNull();
		expect(available(x.t)).toBe(7000);
		x.gateway.refundMode = "succeeded";
		const second = await x.admin("refund", {
			totalAmount: sar(2000),
			merchantRefundId: "refund-2",
		});
		expect(second.body.code).toBe("REFUND_LIMIT_REACHED");
		x.gateway.fetchFailure = null;
		x.gateway.refundLookup = "complete";
		due(x.t);
		expect((await x.t.sweep()).commands).toMatchObject({ settled: 1, unresolved: 0 });
		expect(x.t.orderRow()).toMatchObject({ refundedAmountMinor: 3000 });
		expect(x.t.commands()[0]).not.toHaveProperty("awaiting");
		// The lookup that settled the command read no order, so the order stays due for a complete read.
		expect(x.t.orderRow().nextReconcileAt).not.toBeNull();
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("a repeated applied resolution runs the follow-up read too", async () => {
		const x = await lostRefundCommand({
			capabilities: { multipleRefunds: false },
			mode: "lost",
			refundMinor: 3000,
		});
		x.gateway.fetchFailure = new Error("unavailable");
		x.gateway.refundLookup = "inconclusive";
		expect((await x.resolve("applied")).body.command).toBe("completed");
		x.gateway.fetchFailure = null;
		x.gateway.refundLookup = "complete";
		expect((await x.resolve("applied")).body).toMatchObject({
			command: "unchanged",
			order: { refundedAmountMinor: 3000, commands: [] },
		});
	});

	it("retains scheduled verification after an operator confirms a refund during a read outage", async () => {
		const x = await lostRefundCommand({ mode: "lost", refundMinor: 3000 });
		x.gateway.fetchFailure = new Error("unavailable");
		x.gateway.refundLookup = "inconclusive";
		expect((await x.resolve("applied")).body.command).toBe("completed");
		x.gateway.fetchFailure = null;
		x.gateway.refundLookup = "complete";
		due(x.t);
		await x.t.sweep();
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("an operator who verified application without naming a refund cannot spend a second dashboard refund", async () => {
		const x = await lostRefundCommand({
			mode: "lost",
			refundMinor: 3000,
			merchantRefundId: "r",
			lookup: "inconclusive",
		});
		// The refund exists on the dashboard but not yet in the lagging API views.
		expect(x.gateway.order(x.id).operations.pop()?.amountMinor).toBe(3000);
		expect((await x.resolve("applied")).status).toBe(200);
		x.gateway.order(x.id).operations.push(refundOp("dashboard", 3000, { reference: "r" }));
		await x.admin("reconcile");
		expect(available(x.t)).toBe(4000);
	});

	it("an operator-supplied native ID reconciles a refund visible only to the individual read", async () => {
		const x = await lostRefundCommand({
			refundMinor: 3000,
			merchantRefundId: "current",
			lookup: "inconclusive",
		});
		x.fake.fetchRefund = async () => refundOp("native", 3000);
		for (let pass = 0; pass < 2; pass++)
			expect((await x.resolve("applied", { refundId: "native" })).status).toBe(200);
		due(x.t);
		expect((await x.t.sweep()).checked).toBe(1);
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("lets the operator name an observed refund of the right amount", async () => {
		const x = await lostRefundCommand(KEYED);
		x.receipt("receipt", 400, { attribution: "observed" });
		await x.admin("reconcile");
		expect((await x.resolve("applied", { refundId: "receipt" })).status).toBe(200);
		const saved = x.t.commands()[0];
		expect(saved).toMatchObject({ state: "completed", result: { refundId: "receipt" } });
		expect(saved).not.toHaveProperty("awaiting");
		expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	});

	it("lets support confirm the real Tap refund when a dashboard refund appeared first", async () => {
		const { api, t, admin } = await tapOrder();
		let sentReference: Record<string, unknown> = {};
		api.onRefund = (body) => {
			sentReference = body.reference as Record<string, unknown>;
			throw new TypeError("response lost");
		};
		const lost = await admin("refund", { merchantRefundId: "same", totalAmount: sar(200) });
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		api.refundOnProvider(2, { merchant: "same" });
		expect((await admin("reconcile")).status).toBe(200);
		// Tap refunds the engine sends always carry its key: a keyless refund under the same merchant
		// reference is not this command's.
		expect(t.commands()[0]).toMatchObject({ id: lost.body.commandId, state: "pending" });
		const interim = available(t);
		const actual = api.refundOnProvider(2, sentReference);
		expect((await admin("reconcile")).status).toBe(200);
		const stored = row(t);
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
		// A Tap search answered the command, and its order is always incomplete, so a confirming read stays due.
		expect(needsReconcile(stored)).toBe(true);
		expect({ interim, available: refundableMinor(stored), status: resolution.status }).toEqual({
			interim: 650,
			available: 650,
			status: 200,
		});
		expect(resolution.body).toMatchObject({ command: "unchanged" });
	});

	it("a named refund carrying another merchant reference cannot clear a hold via findRefund", async () => {
		const x = await lostRefundCommand({ refundMinor: 3000, merchantRefundId: "current" });
		x.fake.findRefund = async () => ({
			status: "found",
			operation: { ...failed, reference: "previous-ref" },
		});
		expect((await x.resolve("applied", { refundId: "native" })).status).toBe(200);
		expect(available(x.t)).toBe(7000);
	});
});

describe("correcting the named refund", () => {
	it("answers updated when an outstanding hold learns its native refund ID", async () => {
		const x = await lostRefundCommand({ refundMinor: 3000, lookup: "inconclusive" });
		expect((await x.resolve("applied")).body).toMatchObject({ command: "completed" });
		const learned = await x.resolve("applied", { refundId: "re_learned" });
		expect(learned.body).toMatchObject({ command: "updated" });
		expect(x.t.commands()[0]).toMatchObject({
			result: { refundId: "re_learned" },
			awaiting: { refundId: "re_learned" },
		});
		expect((await x.resolve("applied", { refundId: "re_learned" })).body).toMatchObject({
			command: "unchanged",
		});
	});

	it("an unresolved operator hold can use a corrected native ID when the read records the refund", async () => {
		const x = await lostRefundCommand({ refundMinor: 3000, lookup: "inconclusive" });
		await x.resolve("applied", { refundId: "transcribed-id" });
		x.receipt("verified-id", 3000, { key: null });
		const corrected = await x.resolve("applied", { refundId: "verified-id" });
		expect(corrected.body.order).toMatchObject({ refundedAmountMinor: 3000, commands: [] });
	});

	it("an operator's original typo cannot remain the recorded ID after identity proves another", async () => {
		const x = await lostRefundCommand({
			refundMinor: 3000,
			merchantRefundId: "current",
			lookup: "inconclusive",
		});
		expect((await x.resolve("applied", { refundId: "typo" })).status).toBe(200);
		// The command's own request key outranks the operator's named ID; a merchant reference alone does not.
		x.gateway
			.order(x.id)
			.operations.push(refundOp("verified", 3000, { reference: "current", requestKey: x.key }));
		await x.t.webhook({ type: "updated", orderId: x.id });
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
		const replay = await x.admin("refund", { merchantRefundId: "current", totalAmount: sar(3000) });
		const correction = await x.resolve("applied", { refundId: "verified" });
		expect({ id: replay.body.refundId, correctionStatus: correction.status }).toEqual({
			id: "verified",
			correctionStatus: 200,
		});
	});

	it("refuses a native ID the order records with another amount", async () => {
		const x = await paidOrder();
		x.gateway.order(x.id).operations.push(refundOp("re_dashboard", 1000));
		await x.t.webhook({ type: "updated", orderId: x.id });
		const commandId = await dropRefund(x, "refund-1");
		const refused = await x.admin("resolve-command", {
			commandId,
			outcome: "applied",
			refundId: "re_dashboard",
		});
		expect(refused.status).toBe(409);
		expect(refused.body).toMatchObject({ code: "MONEY_COMMAND_CONFLICT", commandId });
		expect(x.t.commands().find((entry) => entry.id === commandId)?.state).toBe("pending");
	});

	it("refuses a native ID another command already answers with", async () => {
		const x = await paidOrder();
		const settled = await x.admin("refund", {
			totalAmount: sar(2000),
			merchantRefundId: "refund-1",
		});
		expect(settled.body.state).toBe("succeeded");
		const commandId = await dropRefund(x, "refund-2");
		const refused = await x.admin("resolve-command", {
			commandId,
			outcome: "applied",
			refundId: String(settled.body.refundId),
		});
		expect(refused.status).toBe(409);
		expect(refused.body.message).toContain("another command already answers with it");
	});

	it("a recorded result refuses a refund ID it does not name", async () => {
		const x = await paidOrder();
		const settled = await x.admin("refund", {
			totalAmount: sar(3000),
			merchantRefundId: "refund-1",
		});
		const commandId = x.t.commands()[0]?.id;
		const decide = (refundId: string) =>
			x.admin("resolve-command", { commandId, outcome: "applied", refundId });
		expect((await decide(String(settled.body.refundId))).body).toMatchObject({
			command: "unchanged",
		});
		const contradicted = await decide("re_elsewhere");
		expect(contradicted.status).toBe(409);
		expect(contradicted.body.code).toBe("MONEY_COMMAND_CONFLICT");
	});

	it("the failed-result correction refuses another command's refund and one recorded for another request", async () => {
		const x = await lostRefundCommand(HELD);
		const leg = x.receipt("failed-leg", 280, { state: "pending" });
		await x.admin("reconcile");
		leg.state = "failed";
		leg.amountMinor = 0;
		await x.admin("reconcile");
		expect(x.t.commands()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
		const second = await x.admin("refund", { merchantRefundId: "other", totalAmount: sar(120) });
		expect(second.status).toBe(409);
		x.t.ageCommands();
		const other = await x.admin("resolve-command", {
			commandId: String(second.body.commandId),
			outcome: "applied",
			refundIds: ["paid-leg"],
		});
		expect(other.status).toBe(200);
		x.receipt("paid-leg", 120, { key: null });
		x.receipt("foreign-leg", 280, { key: "another-request" });
		await x.admin("reconcile");
		expect(x.t.commands()[0]).toMatchObject({ result: { state: "failed" } });
		const owned = await x.resolve("applied", { refundIds: ["failed-leg", "paid-leg"] });
		expect(owned.status).toBe(409);
		expect(String(owned.body.message)).toContain("another command already answers");
		const foreign = await x.resolve("applied", { refundIds: ["failed-leg", "foreign-leg"] });
		expect(foreign.status).toBe(409);
		expect(String(foreign.body.message)).toContain("for another request");
		expect(x.t.commands()[0]).toMatchObject({ result: { state: "failed" } });
		expect(x.t.commands()[0]).not.toHaveProperty("awaiting");
	});
});

describe("a provisional match", () => {
	it("can be corrected by an operator, holding the amount until the verified refund is recorded", async () => {
		const x = await provisional();
		const corrected = await x.resolve("applied", { refundId: "actual" });
		expect([corrected.status, corrected.body.command]).toEqual([200, "updated"]);
		expect(x.t.commands()[0]).toMatchObject({
			awaiting: { refundId: "actual", amountMinor: 3000 },
		});
		expect(available(x.t)).toBe(4000);
		expect((corrected.body.order as { commands: unknown }).commands).toMatchObject([
			{ id: x.commandId, state: "awaiting_reconciliation" },
		]);
		x.gateway.order(x.id).operations.push(refundOp("actual", 3000, { reference: "same" }));
		expect((await x.admin("reconcile")).status).toBe(200);
		expect(x.t.commands()[0]).toMatchObject({
			result: { refundId: "actual", resolvedByOperator: true },
		});
		expect(x.t.commands()[0]).not.toHaveProperty("awaiting");
		// The operator's lookup read no order, so discovery stays due after one complete read.
		expect([x.t.orderRow().refundedAmountMinor, available(x.t), needsReconcile(row(x.t))]).toEqual([
			6000,
			4000,
			true,
		]);
	});

	it("refuses a correction to a refund another command owns or recorded for another amount", async () => {
		const x = await provisional();
		x.gateway.order(x.id).operations.push(refundOp("small", 1000));
		expect((await x.admin("reconcile")).status).toBe(200);
		const wrong = await x.resolve("applied", { refundId: "small" });
		expect([wrong.status, wrong.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
	});

	it("a subsequent reference-only report does not replace the operator's named correction", async () => {
		const x = await provisional();
		expect((await x.resolve("applied", { refundId: "verified" })).status).toBe(200);
		x.gateway
			.order(x.id)
			.operations.push(refundOp("another-dashboard", 3000, { reference: "same" }));
		await x.admin("reconcile");
		expect({ available: available(x.t), command: x.t.commands()[0] }).toMatchObject({
			available: 1000,
			command: { awaiting: { refundId: "verified", rejectedRefundIds: ["dashboard"] } },
		});
	});

	it("accepts an operator's verified not_applied while no refund carries the command's key", async () => {
		const x = await provisional();
		const denied = await x.resolve("not_applied");
		expect([denied.status, denied.body.command]).toEqual([200, "released"]);
		expect(x.t.commands()[0]).toMatchObject({ state: "released", id: x.commandId });
		// The dashboard refund stays booked; the command's claim is gone.
		expect([x.t.orderRow().refundedAmountMinor, available(x.t)]).toEqual([3000, 7000]);
	});

	it("refuses not_applied when a refund carrying the command's key contradicts it", async () => {
		const x = await provisional();
		x.receipt("keyed", 1000);
		expect((await x.admin("reconcile")).status).toBe(200);
		expect(x.t.commands()[0]).toMatchObject({ unproven: true });
		const denied = await x.resolve("not_applied");
		expect([denied.status, denied.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
	});

	describe("on a provider whose refunds carry the request key", () => {
		it("clears an operator hold only on a named refund carrying the command's key", async () => {
			const x = await provisional({ refundsCarryRequestKey: true });
			expect((await x.resolve("applied", { refundId: "dashboard" })).status).toBe(200);
			expect(x.t.commands()[0]).toMatchObject({ awaiting: { refundId: "dashboard" } });
			expect(available(x.t)).toBe(4000);
			x.gateway
				.order(x.id)
				.operations.push(refundOp("actual", 3000, { reference: "same", requestKey: x.key }));
			expect((await x.admin("reconcile")).status).toBe(200);
			expect(x.t.commands()[0]).toMatchObject({ result: { refundId: "actual" } });
			expect(x.t.commands()[0]).not.toHaveProperty("awaiting");
			expect([x.t.orderRow().refundedAmountMinor, available(x.t)]).toEqual([6000, 4000]);
		});
	});
});

describe("not_applied", () => {
	it("releases a command verified as not applied, once, and frees its reference", async () => {
		const x = await lostRefundCommand({ refundMinor: 3000, merchantRefundId: "r-1" });
		const [stuck] = await adminCommands(x);
		const body = { commandId: stuck?.id, outcome: "not_applied" };
		expect((await x.admin("resolve-command", body)).body).toMatchObject({
			command: "released",
			commandId: x.commandId,
		});
		expect((await x.admin("resolve-command", body)).body).toMatchObject({ command: "unchanged" });
		expect(x.t.commands()).toEqual([
			expect.objectContaining({ id: x.commandId, state: "released" }),
		]);
		x.gateway.refundMode = "succeeded";
		const again = await x.admin("refund", { totalAmount: sar(3000), merchantRefundId: "r-1" });
		expect(again.status).toBe(200);
		expect((await x.admin("resolve-command", { ...body, outcome: "applied" })).status).toBe(409);
	});

	it("a repeated resolution never acts on a newer command that reuses the reference", async () => {
		const x = await lostRefundCommand({ refundMinor: 3000, merchantRefundId: "r-1" });
		expect((await x.resolve("not_applied")).body.command).toBe("released");
		// The freed reference names a new command, whose outcome is lost too.
		await x.admin("refund", { totalAmount: sar(3000), merchantRefundId: "r-1" });
		x.t.ageCommands();
		const [second] = await adminCommands(x);
		expect(second?.id).not.toBe(x.commandId);
		expect((await x.resolve("not_applied")).body).toMatchObject({
			command: "unchanged",
			commandId: x.commandId,
		});
		expect(x.t.commands().find((entry) => entry.id === second?.id)).toMatchObject({
			state: "pending",
		});
	});

	it("can release an expired dispatch without a carrier", async () => {
		const x = await lostRefundCommand(KEYED);
		expect((await x.resolve("not_applied")).status).toBe(200);
		expect(x.t.commands()[0]?.state).toBe("released");
	});

	it("keeps an unresolved keyed command when the operator denial contradicts its native refund", async () => {
		const x = await lostRefundCommand({
			capabilities: { refundsCarryRequestKey: true },
			refundMinor: 3000,
			age: false,
		});
		x.receipt("part", 1000);
		await x.admin("reconcile");
		expect(available(x.t)).toBe(6000);
		x.t.ageCommands();
		const denied = await x.resolve("not_applied");
		expect([denied.status, available(x.t)]).toEqual([409, 6000]);
	});

	it("keeps a confirmed request from being denied after an earlier copy named a different key", async () => {
		const x = await lostRefundCommand(KEYED);
		const receipt = x.receipt("real", 400, { key: "foreign", attribution: "observed" });
		await x.admin("reconcile");
		receipt.requestKey = x.key;
		receipt.requestKeyAttribution = "confirmed";
		await x.admin("reconcile");
		expect(x.t.orderRow().refundedAmountMinor).toBe(400);
		expect((await x.resolve("not_applied")).status).toBe(409);
	});

	it("the confirmed-carrier 409 on not_applied points to resolve-refund-owner", async () => {
		const x = await lostRefundCommand(KEYED);
		x.receipt("dashboard", 120, { attribution: "confirmed" });
		await x.admin("reconcile");
		const refused = await x.resolve("not_applied");
		expect(refused.status).toBe(409);
		expect(JSON.stringify(refused.body)).toContain(
			"record an ownership decision with resolve-refund-owner first, then retry not_applied",
		);
	});

	it("a pending command whose only refund failed without a key can still be released", async () => {
		const x = await lostRefundCommand(HELD);
		x.receipt("dash-1", 400, { state: "failed", key: null });
		await x.admin("reconcile");
		expect((await x.resolve("applied", { refundIds: ["dash-1"] })).status).toBe(409);
		expect((await x.resolve("not_applied")).status).toBe(200);
		expect(x.t.commands()[0]?.state).toBe("released");
	});
});

describe("releasing an operator hold", () => {
	it("a hold whose named refund failed reporting another amount can be released, never while a live refund carries its key", async () => {
		const x = await lostRefundCommand(HELD);
		// A failure reporting 280 proves nothing about the 400 request.
		expect((await x.resolve("applied", { refundIds: ["dash-1"] })).status).toBe(200);
		x.receipt("dash-1", 280, { state: "failed", key: null });
		x.receipt("keyed", 120);
		await x.admin("reconcile");
		expect(x.t.commands()[0]).toMatchObject({ awaiting: { refundId: "dash-1" } });
		const refused = await x.resolve("not_applied");
		expect(refused.status).toBe(409);
		expect(JSON.stringify(refused.body)).toContain("keyed");
		expect((await x.assign(["keyed"], null)).status).toBe(200);
		expect((await x.resolve("not_applied")).status).toBe(200);
		expect(x.t.commands()[0]?.state).toBe("released");
		expect(x.t.orderRow().refundedAmountMinor).toBe(120);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
		x.gateway.refundMode = "succeeded";
		const rest = await x.admin("refund", { merchantRefundId: "rest", totalAmount: sar(2880) });
		expect(rest.status).toBe(200);
	});

	it("a hold whose named refund is still live keeps the operator's verified word", async () => {
		const x = await lostRefundCommand(HELD);
		expect((await x.resolve("applied", { refundIds: ["slow"] })).status).toBe(200);
		x.receipt("slow", 280, { state: "pending", key: null });
		await x.admin("reconcile");
		expect(x.t.commands()[0]).toMatchObject({ awaiting: { refundId: "slow" } });
		const release = await x.resolve("not_applied");
		expect(release.status).toBe(409);
		expect(JSON.stringify(release.body)).toContain("verified result");
	});

	it("a hold naming a failed part and a live part cannot be released", async () => {
		const x = await lostRefundCommand(HELD);
		const a = x.receipt("a", 280, { state: "pending", key: null });
		x.receipt("b", 50, { key: null });
		await x.admin("reconcile");
		a.state = "failed";
		a.amountMinor = 0;
		await x.admin("reconcile");
		// A third part the operator saw on the dashboard is not recorded yet.
		expect((await x.resolve("applied", { refundIds: ["a", "b", "c"] })).status).toBe(200);
		expect(x.t.commands()[0]).toHaveProperty("awaiting");
		const released = await x.resolve("not_applied");
		expect(released.status).toBe(409);
		expect(String(released.body.message)).toContain("verified result");
		expect(x.t.commands()[0]).toHaveProperty("awaiting");
		expect(x.t.orderRow().refundedAmountMinor).toBe(50);
	});

	it("the single-failure refusal says a hold waiting on other named refunds needs the refund named again", async () => {
		const x = await lostRefundCommand(HELD);
		expect((await x.resolve("applied", { refundIds: ["a", "ghost"] })).status).toBe(200);
		x.receipt("a", 0, { state: "failed", key: null });
		await x.admin("reconcile");
		const alone = await x.resolve("applied", { refundIds: ["a"] });
		expect(alone.status).toBe(409);
		expect(String(alone.body.message)).toContain("resolve-refund-owner");
		expect(String(alone.body.message)).toContain("name this refund again");
		expect((await x.assign(["a"])).status).toBe(200);
		expect(terminal(x.t.commands()[0])).toBe(false);
		expect((await x.resolve("applied", { refundIds: ["a"] })).status).toBe(200);
		expect(x.t.commands()[0]).toMatchObject({ state: "completed", result: { state: "failed" } });
		expect(terminal(x.t.commands()[0])).toBe(true);
	});

	it("a hold naming a failed refund and an unrecorded one is released only while no live refund carries the key", async () => {
		const x = await lostRefundCommand(HELD);
		expect((await x.resolve("applied", { refundIds: ["a", "ghost"] })).status).toBe(200);
		x.receipt("a", 0, { state: "failed", key: null });
		x.receipt("live", 120);
		await x.admin("reconcile");
		expect(x.t.commands()[0]).toHaveProperty("awaiting");
		const refused = await x.resolve("not_applied");
		expect(refused.status).toBe(409);
		expect(String(refused.body.message)).toContain("live");
		expect((await x.assign(["live"], null)).status).toBe(200);
		expect((await x.resolve("not_applied")).status).toBe(200);
		expect(x.t.commands()[0]?.state).toBe("released");
		expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	});

	it("preserves a verified command hold when neither a receipt nor any capture copy can cover it", async () => {
		const x = await lostRefundCommand(KEYED);
		expect((await x.resolve("applied", { refundId: "verified-on-dashboard" })).status).toBe(200);
		// Every read fails with the disagreeing capture copies, so the dispute stays open.
		vi.spyOn(x.fake, "fetchOrder").mockRejectedValue(captureConflict(x.capture, [100, 300]));
		await x.admin("reconcile");
		const view = (await x.admin()).body.discrepancy as {
			captures: Record<string, PaymentOrderDisputedCapture>;
		};
		const scope = view.captures[x.capture];
		expect(scope?.refundFloorMinor).toBe(400);
		// The named refund's own read fails, so nothing shows it moved no money.
		const unreadable = vi
			.spyOn(x.fake, "fetchRefund")
			.mockRejectedValue(new PaymentProviderError("fake", "service unavailable", { status: 503 }));
		expect((await x.resolve("not_applied")).status).toBe(409);
		unreadable.mockRestore();
		const decision = await x.admin("resolve-capture", {
			captureId: x.capture,
			generation: scope?.generation,
			capturedAmount: sar(400),
		});
		expect({ status: decision.status, range: scope?.rejectable }).toEqual({
			status: 200,
			range: { fromMinor: 400, toMinor: 400 },
		});
		expect(x.t.orderRow().capturedAmountMinor).toBe(400);
	});

	describe("naming refunds no read recorded", () => {
		it("a hold on a refund ID the provider never records can be released", async () => {
			const x = await heldGhost();
			await x.admin("reconcile");
			due(x.t);
			await x.t.sweep();
			// Every pass reads the named ID, and the provider answers that it has no such refund.
			const ghostReads = x.gateway
				.callsOf("fetchRefund")
				.filter((call) => call.args[1] === "ghost");
			expect(ghostReads.length).toBeGreaterThanOrEqual(2);
			expect((await x.assign(["ghost"], null)).status).toBe(409);
			expect((await x.resolve("applied", { refundIds: ["ghost"] })).status).toBe(200);
			expect(x.t.commands()[0]).toHaveProperty("awaiting");
			const released = await x.resolve("not_applied");
			expect(x.t.orderRow().refundedAmountMinor).toBe(0);
			expect(released.status).toBe(200);
		});

		it("a Moyasar-shaped hold on the unrecorded refund ID clears on the request's key-proven failure", async () => {
			const x = await lostRefundCommand({ ...HELD, capabilities: { multipleRefunds: false } });
			expect((await x.resolve("applied", { refundIds: ["pay:refund"] })).status).toBe(200);
			// The request failed: the adapter records it only under the request's attempt ID, with its key.
			x.receipt(`pay:refund-attempt:${x.key}`, 0, { state: "failed" });
			await x.admin("reconcile");
			expect(x.t.orderRow().refundedAmountMinor).toBe(0);
			// A read never overrides the operator's named ID; the operator's not_applied releases it.
			expect(terminal(x.t.commands()[0])).toBe(false);
			const released = await x.resolve("not_applied");
			expect(released.status).toBe(200);
			expect(released.body.command).toBe("released");
			expect(terminal(x.t.commands()[0])).toBe(true);
			expect(x.t.orderRow().refundedAmountMinor).toBe(0);
		});

		it("a hold naming an unrecorded refund stays when the refund's own read fails", async () => {
			const x = await heldGhost();
			vi.spyOn(x.fake, "fetchRefund").mockRejectedValue(
				new PaymentProviderError("fake", "service unavailable", { status: 503 }),
			);
			const released = await x.resolve("not_applied");
			expect(released.status).toBe(409);
			expect(String(released.body.message)).toContain("own read shows money or could not be made");
			expect(x.t.commands()[0]).toHaveProperty("awaiting");
		});

		it("a hold naming an unrecorded refund stays when the refund's own read shows money", async () => {
			const x = await heldGhost();
			vi.spyOn(x.fake, "fetchRefund").mockResolvedValue(refundOp("ghost", 400));
			expect((await x.resolve("not_applied")).status).toBe(409);
		});

		it("a named refund whose read at the call shows money keeps the hold", async () => {
			const x = await heldGhost();
			vi.spyOn(x.fake, "fetchRefund").mockImplementation(async (_order, refundId) =>
				refundOp(refundId, 400, { state: "pending" }),
			);
			// The follow-up read books the 400 pending refund, so the hold waits on it.
			expect((await x.resolve("not_applied")).status).toBe(409);
			expect(x.t.commands()[0]).toHaveProperty("awaiting");
		});

		it("a refund read that answers with another refund ID carrying money does not count as unshown", async () => {
			const x = await heldGhost();
			vi.spyOn(x.fake, "fetchRefund").mockResolvedValue(refundOp("alias-of-ghost", 400));
			expect((await x.resolve("not_applied")).status).toBe(409);
		});

		it("an answer under another refund ID that shows no money still counts as unshown", async () => {
			const x = await heldGhost();
			vi.spyOn(x.fake, "fetchRefund").mockResolvedValue(
				refundOp("alias-of-ghost", 0, { state: "failed" }),
			);
			expect((await x.resolve("not_applied")).status).toBe(200);
			expect(x.t.commands()[0]?.state).toBe("released");
		});

		it("a custom adapter's bare 404 for a named refund no longer releases the hold; its typed signal does", async () => {
			const x = await heldGhost();
			const lookup = vi
				.spyOn(x.fake, "fetchRefund")
				.mockRejectedValue(new PaymentProviderError("fake", "not found", { status: 404 }));
			expect((await x.resolve("not_applied")).status).toBe(409);
			expect(x.t.commands()[0]).toHaveProperty("awaiting");
			lookup.mockRejectedValue(refundNotFound("fake", "no such refund"));
			expect((await x.resolve("not_applied")).status).toBe(200);
			// The released record keeps the unrecorded IDs its reads overrode, and who released it.
			const record = x.t.commands()[0] as unknown as Record<string, unknown>;
			expect(record).toMatchObject({ state: "released", unshownRefundIds: ["ghost"] });
			expect(record.actor).toEqual(expect.any(String));
		});

		it("a hold naming another order's refund is released when its own read refuses it as foreign", async () => {
			const x = await lostRefundCommand(HELD);
			expect((await x.resolve("applied", { refundIds: ["elsewhere"] })).status).toBe(200);
			vi.spyOn(x.fake, "fetchRefund").mockRejectedValue(
				identityRefusal("fake", "the refund belongs to another charge"),
			);
			expect((await x.resolve("not_applied")).status).toBe(200);
			expect(x.t.commands()[0]?.state).toBe("released");
			expect(x.t.orderRow().refundedAmountMinor).toBe(0);
		});

		it("a hold naming more than 50 unrecorded refunds is not read at the call, and is refused", async () => {
			const x = await lostRefundCommand(HELD);
			const ids = Array.from({ length: 51 }, (_, index) => `ghost-${index}`);
			expect((await x.resolve("applied", { refundIds: ids })).status).toBe(200);
			const before = x.gateway.callsOf("fetchRefund").length;
			expect((await x.resolve("not_applied")).status).toBe(409);
			expect(x.gateway.callsOf("fetchRefund").length - before).toBeLessThanOrEqual(50);
			// Renaming the hold to the IDs that matter, then releasing, is the route out.
			expect((await x.resolve("applied", { refundIds: ["ghost-0"] })).status).toBe(200);
			expect((await x.resolve("not_applied")).status).toBe(200);
		});

		it(`a hold naming many unrecorded refunds reads at most ${MAX_HELD_REFUND_READS} of them per pass, in rotation`, async () => {
			const x = await lostRefundCommand(HELD);
			const ids = Array.from({ length: 120 }, (_, i) => `held-${String(i).padStart(3, "0")}`);
			expect((await x.resolve("applied", { refundIds: ids })).status).toBe(200);
			const fetchRefund = vi.fn(async (_: string, refundId: string) => {
				throw new Error(`refund ${refundId} is not recorded yet`);
			});
			x.fake.fetchRefund = fetchRefund as never;
			const seen = new Set<string>();
			for (let pass = 0; pass < 3; pass++) {
				fetchRefund.mockClear();
				await x.admin("reconcile");
				const calls = fetchRefund.mock.calls.map((call) => call[1]);
				expect(calls.length).toBeLessThanOrEqual(MAX_HELD_REFUND_READS);
				for (const id of calls) seen.add(id);
			}
			expect(seen.size).toBe(120);
			expect(x.t.commands()[0]).toHaveProperty("awaiting");
		});
	});

	describe("on the real adapters", () => {
		it("a Tap hold naming a refund ID Tap never issued is released by not_applied", async () => {
			const x = await lostTapRefund();
			const typo = "re_TS_REVIEW32_TYPO";
			expect((await x.name([typo])).status).toBe(200);
			expect(x.t.commands()[0]).toMatchObject({ state: "completed", awaiting: { refundId: typo } });
			// Tap answers ORDER_NOT_FOUND and carries the typed not-found signal the release reads.
			const error = await x.api.provider
				.fetchRefund(x.id, typo, ctx)
				.catch((caught: unknown) => caught);
			expect(error).toMatchObject({ code: "ORDER_NOT_FOUND" });
			expect(isRefundNotFound(error)).toBe(true);
			expect((await x.admin("reconcile")).status).toBe(200);
			const released = await x.notApplied();
			expect({ status: released.status, state: x.t.commands()[0]?.state }).toEqual({
				status: 200,
				state: "released",
			});
		});

		it("a Tap hold naming another charge's refund is released (refused as foreign)", async () => {
			const x = await lostTapRefund();
			const foreign = "re_TS_REVIEW32_FOREIGN";
			expect((await x.name([foreign])).status).toBe(200);
			const client = x.api.provider.client;
			const real = client.retrieveRefund.bind(client);
			const detail = vi.spyOn(client, "retrieveRefund").mockImplementation(async (refundId) =>
				refundId === foreign
					? ({
							...refundFixture("refund-get-sar"),
							id: foreign,
							charge_id: "chg_TS_ANOTHER_CHARGE",
							amount: 4,
							reference: { idempotent: "review32-owner" },
						} as TapRefund)
					: real(refundId),
			);
			const released = await x.notApplied();
			expect({ status: released.status, state: x.t.commands()[0]?.state }).toEqual({
				status: 200,
				state: "released",
			});
			// One read of the named ID for the decision; the follow-up order read reads no refund on its own.
			expect(detail.mock.calls.filter(([refundId]) => refundId === foreign)).toHaveLength(1);
		});

		it("a Tap hold naming this charge's pending refund, unrecorded, is not released", async () => {
			const x = await lostTapRefund();
			const late = x.api.refundOnProvider(4, {});
			late.status = "PENDING";
			const lateId = String(late.id);
			// The charge and the list do not show it yet; only its own GET does.
			const client = x.api.provider.client;
			const realCharge = client.retrieveCharge.bind(client);
			vi.spyOn(client, "retrieveCharge").mockImplementation(async (chargeId) => {
				const body = await realCharge(chargeId);
				return {
					...body,
					refunds: { refund: (body.refunds?.refund ?? []).filter((item) => item.id !== lateId) },
				};
			});
			const realList = client.listRefunds.bind(client);
			vi.spyOn(client, "listRefunds").mockImplementation(async (body) => {
				const page = await realList(body);
				return { ...page, refunds: page.refunds.filter((entry) => entry.id !== lateId) };
			});
			const realRefund = client.retrieveRefund.bind(client);
			let hide = true;
			vi.spyOn(client, "retrieveRefund").mockImplementation(async (refundId) => {
				if (refundId === lateId && hide)
					throw new PaymentProviderError("tap", "not found", { status: 404 });
				return realRefund(refundId);
			});
			expect((await x.name([lateId])).status).toBe(200);
			hide = false;
			expect((await x.notApplied()).status).toBe(409);
			expect(x.t.commands()[0]?.state).toBe("completed");
		});

		it("a Moyasar hold naming <paymentId>:refund of a paid, never-refunded payment is released", async () => {
			const x = await lostMoyasarRefund();
			const named = `${x.paymentId}:refund`;
			expect((await x.name([named])).status).toBe(200);
			// `fetchRefund` answers `unknown` with 0 for a paid payment with nothing refunded.
			const detail = await x.api.provider.fetchRefund(x.id, named, ctx);
			expect({ amount: detail.amountMinor, state: detail.state }).toEqual({
				amount: 0,
				state: "unknown",
			});
			const released = await x.notApplied();
			expect({ status: released.status, state: x.t.commands()[0]?.state }).toEqual({
				status: 200,
				state: "released",
			});
			expect(x.t.orderRow().refundedAmountMinor ?? 0).toBe(0);
			// Nothing is booked from the read made for the decision.
			expect(
				Object.values(x.t.ledger().entries).filter((entry) => entry.kind === "refunded"),
			).toEqual([]);
		});

		it("a Moyasar hold naming a payment that is not on the invoice is released (foreign)", async () => {
			const x = await lostMoyasarRefund();
			expect((await x.name(["44444444-4444-4444-8444-444444444444:refund"])).status).toBe(200);
			const released = await x.notApplied();
			expect({ status: released.status, state: x.t.commands()[0]?.state }).toEqual({
				status: 200,
				state: "released",
			});
		});

		it("a Moyasar hold whose <paymentId>:refund later landed is never released", async () => {
			const x = await lostMoyasarRefund();
			expect((await x.name([`${x.paymentId}:refund`])).status).toBe(200);
			// The lost request lands after all; the next read records it and binds the hold.
			x.api.refundOnProvider(400);
			await x.admin("reconcile");
			expect((await x.notApplied()).status).toBe(409);
			expect(x.t.orderRow().refundedAmountMinor).toBe(400);
		});

		it("a Moyasar invoice read that answers 404 does not release a hold whose refund landed", async () => {
			const x = await lostMoyasarRefund();
			expect((await x.name([`${x.paymentId}:refund`])).status).toBe(200);
			// Moyasar has no refund resource, so this 404 is about the invoice (keys of another account).
			x.api.refundOnProvider(400);
			vi.spyOn(x.api.provider.client, "getInvoice").mockRejectedValue(
				new PaymentProviderError("moyasar", "moyasar: not found", {
					status: 404,
					providerCode: "record_not_found",
					rejected: true,
				}),
			);
			expect((await x.notApplied()).status).toBe(409);
		});

		it("the Moyasar hold on <paymentId>:refund for a request that moved no money is released by the real adapter", async () => {
			const x = await lostMoyasarRefund();
			expect((await x.name([`${x.paymentId}:refund`])).status).toBe(200);
			expect((await x.admin("reconcile")).status).toBe(200);
			const released = await x.notApplied();
			expect(released.status).toBe(200);
			expect(released.body.command).toBe("released");
			expect(x.t.orderRow().refundedAmountMinor).toBe(0);
		});
	});
});

describe("a provider read against an operator hold", () => {
	it("a failure recorded for another request cannot discharge the operator hold naming its ID", () => {
		const order = captured({
			appliedOperations: ledgerJson("fake", [
				{ kind: "captured", id: "payment", amountMinor: 10000, announced: 10000 },
				{ kind: "refunded", id: "native", failed: [{ amountMinor: 1000, reference: "earlier" }] },
			]),
			moneyCommands: held(),
		});
		const after = read(order, []);
		expect(readCommands(after.moneyCommands)[0]).toHaveProperty("awaiting");
		expect(refundableMinor(after)).toBe(7000);
	});

	it("an identified zero failure releases the hold beside an earlier failure report", () => {
		const old = apply(captured(), {
			...failed,
			kind: "refund",
			amountMinor: 1000,
			reference: "prior",
		});
		const after = read({ ...old, moneyCommands: held() }, [
			{ ...failed, requestKey: target.requestKey, reference: target.reference },
		]);
		expect(refundableMinor(after)).toBe(10000);
		expect(readCommands(after.moneyCommands)[0]).not.toHaveProperty("awaiting");
	});

	it("refuses an anonymous zero failure under the hold's ID without identity or a terminal fact", () => {
		const after = read(captured({ moneyCommands: held() }), [failed]);
		expect(refundableMinor(after)).toBe(7000);
		expect(readCommands(after.moneyCommands)[0]).toHaveProperty("awaiting");
	});

	it("releases the hold on an anonymous zero failure once the whole payment is reversed", () => {
		const after = read(
			captured({ moneyCommands: held() }),
			[failed, { kind: "voided", id: "v", amountMinor: 10000, currency: "SAR" }],
			"voided",
		);
		expect(readCommands(after.moneyCommands)[0]).not.toHaveProperty("awaiting");
		expect(after).toMatchObject({ voidedAmountMinor: 10000, refundedAmountMinor: 0 });
		expect(refundableMinor(after)).toBe(0);
	});

	it("keeps an operator-addressable hold for an unknown zero attempt without inventing an open operation", () => {
		const attempt = "pay:refund-attempt:ours";
		// A row with no pending-refund column: the hold alone must keep it scheduled.
		const order = captured({
			moneyCommands: held({ refundId: attempt }),
			pendingRefundAmountMinor: null,
		});
		const after = apply(order, {
			kind: "refund",
			currency: "SAR",
			state: "unknown",
			id: attempt,
			amountMinor: 0,
			requestKey: target.requestKey,
		});
		expect(Object.keys(readLedger(after.appliedOperations).entries)).toHaveLength(1);
		expect(needsReconcile(after)).toBe(true);
		expect(refundableMinor(after)).toBe(7000);
	});
});
