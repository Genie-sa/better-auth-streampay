import { afterEach, describe, expect, it, vi } from "vitest";
import { PaymentProviderError, withObservedOrder } from "../../../src/payments/core/errors";
import type {
	PaymentMoneyOperation,
	PaymentOrderState,
	PaymentRefundLookup,
} from "../../../src/payments/core/types";
import { readCoversRefund } from "../../../src/payments/plugins/discrepancy";
import { readCallbacks, readCommands } from "../../../src/payments/plugins/journals";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../../src/payments/plugins/order";
import { snapshotFacts } from "../../../src/payments/plugins/reconcile";
import {
	findRefundByIdentity,
	lookupRefundCommand,
	resultOperations,
	safeResend,
} from "../../../src/payments/plugins/refund-command";
import { needsReconcile } from "../../../src/payments/plugins/schedule";
import type { TapRefund } from "../../../src/payments/providers/tap/types";
import {
	adapterInstance,
	captureConflict,
	deferred,
	type HttpResult,
	type Instance,
	type LostRefundOptions,
	lostRefundCommand,
	makeInstance,
	type PaidOrder,
	paidOrder,
	refundEntries,
	sar,
	silentLogger,
} from "../_harness";
import { moyasarOrder } from "../_moyasar-api";
import { type TapApi, tapOrder } from "../_tap-api";
import * as m from "../providers/moyasar/helpers";
import {
	chargeFixture,
	refundFixture,
	tapAdapter,
	tapReads,
	withOwnKey,
} from "../providers/tap/helpers";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REPLAYABLE = { replayableRefundWindowMs: DAY };
const SINGLE_REFUND = { multipleRefunds: false };
const KEYED = { refundsCarryRequestKey: true };
const MINE = refundBody(200, "mine");

afterEach(() => {
	vi.useRealTimers();
});

function refundBody(minor: number, merchantRefundId = "r-1") {
	return { merchantRefundId, totalAmount: sar(minor) };
}

function refunded(
	id: string,
	amountMinor: number,
	extra: Partial<PaymentMoneyOperation> = {},
): PaymentMoneyOperation {
	return { id, kind: "refunded", currency: "SAR", state: "succeeded", amountMinor, ...extra };
}

/** The order as the gateway shows it, plus a refund the gateway never recorded. */
function withRefund(order: PaidOrder, refund: PaymentMoneyOperation): PaymentOrderState {
	const base = order.gateway.snapshot(order.id);
	return {
		...base,
		refundedAmountMinor: refund.state === "succeeded" ? refund.amountMinor : 0,
		operations: [...(base.operations ?? []), refund],
	};
}

function record(t: Instance): OrderRecord {
	return t.orderRow() as unknown as OrderRecord;
}

/** Makes the order due for the sweeper now, skipping any backoff. */
function due(t: Instance) {
	t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
}

function refresh(t: Instance, id: string) {
	return t.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: t.user });
}

function refundPosts(api: TapApi) {
	return api.requests.filter((r) => r.path === "/v2/refunds").length;
}

/** Either the order booked `minor` refunded, or it keeps a read due to find the rest. */
function bookedOrDue(t: Instance, minor: number) {
	const row = t.orderRow();
	return row.refundedAmountMinor === minor || !!row.nextReconcileAt;
}

function pendingKey(t: Instance): string {
	const [command] = t.commands();
	if (command?.state !== "pending" || !command.requestKey) throw new Error("no pending command");
	return command.requestKey;
}

/** A lost refund command (30.00, "r-1" by default); the gateway answers normally afterwards. */
async function lostRefund(options: LostRefundOptions = {}) {
	const { refundMinor = 3000, merchantRefundId = "r-1" } = options;
	const order = await lostRefundCommand({ ...options, refundMinor, merchantRefundId });
	order.gateway.refundMode = "succeeded";
	const retry = () => order.admin("refund", refundBody(refundMinor, merchantRefundId));
	return { ...order, retry };
}

type LostOrder = Awaited<ReturnType<typeof lostRefund>>;

/** The first request lands after all, under the command's request key. */
function landLate(x: LostOrder) {
	return x.fake.refund(
		x.id,
		{ totalAmount: sar(3000), merchantRefundId: "r-1", idempotencyKey: x.key },
		{ logger: silentLogger },
	);
}

const SNAPSHOT: PaymentOrderState = {
	raw: {},
	providerOrderId: "payment",
	status: "fully_captured",
	totalAmount: { amount: "100.00", currency: "SAR" },
	capturedAmountMinor: 10000,
	refundedAmountMinor: 0,
	operations: [{ kind: "captured", id: "payment", amountMinor: 10000, currency: "SAR" }],
};
const TARGET = {
	operation: "refund",
	currency: "SAR",
	amountMinor: 3000,
	requestKey: "new",
	reference: "current",
	providerOrderId: "payment",
	reservedAt: 1,
};
/** A list entry under our reference, with no state of its own. */
const LISTED: PaymentMoneyOperation = {
	id: "refund",
	kind: "refunded",
	currency: "SAR",
	amountMinor: 3000,
	reference: "current",
};
const FAILED = {
	id: "native",
	kind: "refunded",
	currency: "SAR",
	amountMinor: 0,
	state: "failed",
} as const;

function write(row: OrderRecord, ...facts: OrderFact[]): OrderRecord {
	const { patch } = reduceFacts(row, { id: "fake" }, facts, {
		owes: () => true,
		logger: { warn() {} },
	});
	return patch ? { ...row, ...patch, version: (row.version ?? 0) + 1 } : row;
}

function refundFact(
	state: "succeeded" | "pending" | "failed",
	amountMinor: number,
	identity: { requestKey?: string; reference?: string } = {},
): OrderFact {
	return { kind: "refund", currency: "SAR", state, id: "native", amountMinor, ...identity };
}

/** A pending refund claim, or with `named` an operator hold awaiting that refund. */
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

/** A captured 100.00 order row holding these money commands. */
function paidRow(...claims: ReturnType<typeof claim>[]): OrderRecord {
	const fresh: OrderRecord = {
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
	const captured = write(fresh, {
		kind: "captured",
		currency: "SAR",
		id: "payment",
		amountMinor: 10000,
	});
	return { ...captured, moneyCommands: JSON.stringify(claims) };
}

/** A provider read of the order that adds these operations to the capture. */
function readInto(row: OrderRecord, operations: PaymentMoneyOperation[]): OrderRecord {
	const remote = { ...SNAPSHOT, operations: [...(SNAPSHOT.operations ?? []), ...operations] };
	return write(row, ...snapshotFacts(row, remote));
}

describe("pending refunds", () => {
	it("reserves a pending refund and settles it once", async () => {
		const { t, gateway, id, admin } = await paidOrder();
		gateway.refundMode = "pending";
		const res = await admin("refund", refundBody(4000));
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ state: "pending" });
		expect(t.orderRow()).toMatchObject({
			pendingRefundAmountMinor: 4000,
			refundedAmountMinor: 0,
			status: "fully_captured",
		});
		const over = await admin("refund", refundBody(7000, "r-2"));
		expect(over.body.code).toBe("REFUND_EXCEEDS_CAPTURED");
		gateway.settleRefund(id, String(res.body.refundId), "succeeded");
		await admin("reconcile");
		await admin("reconcile");
		expect(t.orderRow()).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 4000,
			status: "partially_refunded",
		});
		expect(t.callbacksOf("onRefundPending")).toHaveLength(1);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("releases a pending refund that failed, using the reserved amount", async () => {
		const { t, gateway, id, admin } = await paidOrder();
		gateway.refundMode = "pending";
		const res = await admin("refund", refundBody(4000));
		gateway.settleRefund(id, String(res.body.refundId), "failed");
		await admin("reconcile");
		expect(t.orderRow()).toMatchObject({
			pendingRefundAmountMinor: 0,
			refundedAmountMinor: 0,
			status: "fully_captured",
		});
		expect(t.callbacksOf("onRefundFailed")[0]?.ctx.event).toMatchObject({
			amountMinor: 4000,
			state: "failed",
		});
		gateway.refundMode = "succeeded";
		expect((await admin("refund", refundBody(10000, "r-2"))).status).toBe(200);
	});

	it("settles pending refunds from the sweeper", async () => {
		const { t, gateway, id, admin } = await paidOrder();
		gateway.refundMode = "pending";
		const res = await admin("refund", refundBody(2500));
		gateway.settleRefund(id, String(res.body.refundId), "succeeded");
		due(t);
		expect(await t.sweep()).toMatchObject({ checked: 1, changed: 1, failed: [] });
		expect(t.orderRow()).toMatchObject({ refundedAmountMinor: 2500, pendingRefundAmountMinor: 0 });
	});

	it("an identified pending refund can settle on a provider offering only identity lookup", async () => {
		const { t, gateway, fake, id, admin } = await paidOrder({ without: ["fetchRefund"] });
		const paid = gateway.snapshot(id);
		fake.fetchOrder = async () => paid;
		gateway.refundMode = "pending";
		const created = await admin("refund", refundBody(3000, "refund"));
		expect(created.body.state).toBe("pending");
		gateway.settleRefund(id, String(created.body.refundId), "succeeded");
		due(t);
		expect((await t.sweep()).checked).toBe(1);
		expect(t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("settles an identified pending record through findRefund when its individual read stays unavailable", async () => {
		const { t, gateway, fake, admin } = await paidOrder();
		gateway.refundMode = "pending";
		const accepted = await admin("refund", refundBody(3000, "current"));
		expect(accepted.body.state).toBe("pending");
		fake.fetchRefund = async () => {
			throw new Error("refund detail unavailable");
		};
		fake.findRefund = async (_order, request) => ({
			status: "found",
			operation: refunded(String(accepted.body.refundId), 3000, {
				requestKey: request.idempotencyKey,
			}),
		});
		await admin("reconcile");
		expect(t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("consults the independent identity reader when a named detail read fails", async () => {
		const { t, gateway, fake, id, admin } = await paidOrder();
		gateway.refundMode = "pending";
		const accepted = await admin("refund", refundBody(3000, "ours"));
		expect(accepted.body.state).toBe("pending");
		const refundId = String(accepted.body.refundId);
		let lookups = 0;
		fake.fetchRefund = async () => {
			throw new Error("unavailable");
		};
		fake.findRefund = async (_order, request) => {
			lookups++;
			return {
				status: "found",
				operation: refunded(refundId, 3000, { requestKey: request.idempotencyKey }),
			};
		};
		await t.webhook({ type: "refund", orderId: id, refundId });
		expect([lookups, t.orderRow().refundedAmountMinor]).toEqual([1, 3000]);
	});

	it("applies what it could verify, then fails the webhook so the provider retries it", async () => {
		const { t, gateway, fake, id, admin } = await paidOrder();
		gateway.refundMode = "pending";
		const refundId = String((await admin("refund", refundBody(3000, "ours"))).body.refundId);
		const read = fake.fetchRefund?.bind(fake);
		if (!read) throw new Error("the fake provider reads refunds");
		fake.fetchRefund = async () => {
			throw new Error("unavailable");
		};
		gateway.settleRefund(id, refundId, "succeeded");
		const failed = await t.webhook({ type: "refund", orderId: id, refundId });
		expect(failed.status).toBe(500);
		// The snapshot already showed the success: it is recorded although the named read failed.
		expect(t.orderRow().refundedAmountMinor).toBe(3000);
		fake.fetchRefund = read;
		const retried = await t.webhook({ type: "refund", orderId: id, refundId });
		expect(retried.status).toBe(200);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("an order collection used by findRefund does not bypass a required detail GET that returned 404", async () => {
		const { t, gateway, fake, admin } = await paidOrder();
		gateway.refundMode = "pending";
		const sent = await admin("refund", refundBody(3000, "r"));
		expect(sent.status).toBe(200);
		const refundId = String(sent.body.refundId);
		fake.fetchRefund = async () => {
			throw new PaymentProviderError("fake", "bad detail", { discrepancy: true });
		};
		await admin("reconcile");
		expect(t.ledger().discrepancy?.refundIds).toContain(refundId);
		fake.fetchRefund = async () => {
			throw new PaymentProviderError("fake", "unavailable", { status: 404 });
		};
		// The identity lookup sees the same pending record in the collection, but has no detail GET.
		fake.findRefund = async () => ({
			status: "found",
			operation: refunded(refundId, 3000, { state: "pending" }),
		});
		await admin("reconcile");
		expect(t.orderRow().pendingRefundAmountMinor).toBe(3000);
		expect(t.ledger().discrepancy).toBeDefined();
	});
});

describe("refunds named by a webhook or read", () => {
	it("records a webhook-named refund whose detail has advanced beyond the list's failure", async () => {
		const { t, fake, gateway, id } = await paidOrder();
		const failed = refunded("native", 0, { state: "failed" });
		gateway.order(id).operations.push(failed);
		let reads = 0;
		fake.fetchRefund = async () => {
			reads++;
			return { ...failed, state: "succeeded", amountMinor: 3000 };
		};
		const receipt = await t.webhook({ type: "refund", orderId: id, refundId: "native" });
		expect([receipt.status, reads, t.orderRow().refundedAmountMinor]).toEqual([200, 1, 3000]);
	});

	it("accepts a larger quantified success from the detail named in a webhook", async () => {
		const { t, fake, gateway, id } = await paidOrder();
		const op = refunded("native", 1000);
		gateway.order(id).operations.push(op);
		await t.webhook({ type: "updated", orderId: id });
		fake.fetchRefund = async () => ({ ...op, amountMinor: 3000 });
		await t.webhook({ type: "refund", orderId: id, refundId: "native" });
		expect([t.orderRow().refundedAmountMinor, t.callbacksOf("onRefunded").length]).toEqual([
			3000, 2,
		]);
	});

	it("reads the named ID when the list still holds a terminal failure under it", async () => {
		const { t, gateway, fake, id, admin } = await paidOrder();
		gateway
			.order(id)
			.operations.push(refunded("native", 1000, { state: "failed", reference: "older" }));
		await t.webhook({ type: "updated", orderId: id });
		gateway.refundMode = "dropped";
		gateway.refundLookup = "inconclusive";
		const lost = await admin("refund", refundBody(3000, "current"));
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		t.ageCommands();
		fake.fetchRefund = async () => refunded("native", 3000, { reference: "current" });
		const response = await admin("resolve-command", {
			commandId: lost.body.commandId,
			refundId: "native",
			outcome: "applied",
		});
		expect(response.status).toBe(200);
		// The detail's success contradicts the list's failure under one native ID, so the refund is
		// frozen with its claim reserved; the operator's decision books the money.
		expect(response.body.order).toMatchObject({
			refundedAmountMinor: 0,
			pendingRefundAmountMinor: 3000,
			commands: [],
		});
		const open = (
			(await admin()).body.openRefunds as Array<{ refundId: string; generation?: string }>
		).find((refund) => refund.refundId === "native");
		const decided = await admin("resolve-refund", {
			refundId: "native",
			settledAmount: sar(3000),
			generation: open?.generation,
		});
		expect(decided.status).toBe(200);
		expect(t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("applies the order attached to a failed per-refund detail read", async () => {
		const { t, gateway, fake, id, admin } = await paidOrder();
		const pending = refunded("native", 100, { state: "pending" });
		gateway.order(id).operations.push(pending);
		await admin("reconcile");
		const old = gateway.snapshot(id);
		gateway
			.order(id)
			.operations.push({ ...pending, id: "sibling", state: "succeeded", amountMinor: 300 });
		const seen = gateway.snapshot(id);
		vi.spyOn(fake, "fetchOrder").mockResolvedValue(old);
		vi.spyOn(fake, "fetchRefund").mockRejectedValue(
			new PaymentProviderError("fake", "unavailable", { order: seen }),
		);
		await admin("reconcile");
		expect(t.orderRow().refundedAmountMinor).toBe(300);
	});

	it("records the capture as well as the refund seen on the named Moyasar invoice read", async () => {
		const { api, t, id } = await moyasarOrder({ show: null });
		const old = await api.provider.client.getInvoice(id);
		api.show("invoice-refunded-partial");
		vi.spyOn(api.provider.client, "getInvoice").mockResolvedValueOnce(old);
		const detail = vi.spyOn(api.provider, "fetchRefund");
		const res = await t.http(
			"POST",
			"/gcc-payments/webhooks/moyasar",
			api.webhook("payment-refunded"),
		);
		expect((await detail.mock.results[0]?.value)?.amountMinor).toBe(300);
		expect([
			res.status,
			t.orderRow().capturedAmountMinor,
			t.orderRow().refundedAmountMinor,
		]).toEqual([200, 1000, 300]);
	});
});

describe("lost refund replies", () => {
	it("keeps an uncertain refund reserved and proves it from provider history on retry", async () => {
		const x = await lostRefund({ mode: "lost", age: false });
		// Another refund cannot slip in while this one is unresolved.
		expect((await x.admin("refund", refundBody(1000, "r-2"))).status).toBe(409);
		// Identity evidence settles it at once, even while the lost dispatch is within its grace.
		const retry = await x.retry();
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({ amountMinor: 3000, state: "succeeded" });
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("never takes a same-amount dashboard refund as proof that a lost command landed", async () => {
		const x = await lostRefund({ age: false });
		x.gateway.order(x.id).operations.push(refunded("re_dash", 3000));
		await x.admin("reconcile");
		// The dashboard refund is money and is recorded; the command stays unresolved.
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
		expect(x.t.commands()[0]).toMatchObject({ state: "pending" });
		const early = await x.retry();
		expect([early.status, early.body.code]).toEqual([409, "REFUND_OUTCOME_UNKNOWN"]);
		// Past the grace the lookup still finds nothing, but this provider takes several refunds and
		// has no replay window: re-sending could refund twice, so only an operator can decide.
		x.t.ageCommands();
		const late = await x.retry();
		expect(late.status).toBe(409);
		expect(String(late.body.message)).toMatch(/operator/);
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("without a refund lookup, keeps the command unresolved instead of guessing", async () => {
		const x = await lostRefund({ without: ["findRefund"] });
		x.gateway.order(x.id).operations.push(refunded("re_dash", 3000));
		const retry = await x.retry();
		expect([retry.status, retry.body.code]).toEqual([409, "REFUND_OUTCOME_UNKNOWN"]);
		expect((await x.t.sweep()).commands).toEqual({ settled: 0, unresolved: 1 });
		expect(x.t.commands()[0]).toMatchObject({ state: "pending" });
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
	});

	it("proves a lost command from the provider's record of its reference", async () => {
		const x = await lostRefundCommand({
			without: ["findRefund"],
			mode: "lost",
			refundMinor: 3000,
			age: false,
		});
		expect((await x.t.sweep()).commands.unresolved).toBe(0);
		expect(x.t.commands()[0]).toMatchObject({ state: "completed" });
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("settles a lost command the provider finds by request key, from the sweeper", async () => {
		const x = await lostRefund({ mode: "lost", age: false });
		expect((await x.t.sweep()).commands).toEqual({ settled: 1, unresolved: 0 });
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
		expect((await x.retry()).body).toMatchObject({ amountMinor: 3000, state: "succeeded" });
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("a found lookup that returns the order it read books the sibling in the recovery write", async () => {
		const x = await lostRefund({
			capabilities: REPLAYABLE,
			mode: "lost",
			age: false,
			refundMinor: 2000,
			merchantRefundId: "ours",
		});
		const { gateway, fake, id } = x;
		gateway.order(id).operations.push(refunded("dashboard", 3000));
		const find = fake.findRefund?.bind(fake);
		if (!find) throw new Error("expected findRefund");
		vi.spyOn(fake, "findRefund").mockImplementation(async (orderId, request, ctx) => ({
			...(await find(orderId, request, ctx)),
			order: gateway.snapshot(orderId),
		}));
		// Every later order read lags behind the lookup: only the lookup saw the sibling.
		vi.spyOn(fake, "fetchOrder").mockImplementation(async (orderId) => {
			const seen = gateway.snapshot(orderId);
			return {
				...seen,
				operations: seen.operations?.filter((o) => o.id !== "dashboard") ?? [],
				refundedAmountMinor: 2000,
			};
		});
		expect((await x.retry()).status).toBe(200);
		expect(x.t.orderRow().refundedAmountMinor).toBe(5000);
		// A complete observation needs no follow-up for discovery.
		expect(x.t.ledger().incompleteRead).toBeUndefined();
	});

	it("a found lookup without the order keeps discovery due after the recovery", async () => {
		const x = await lostRefund({
			mode: "lost",
			age: false,
			refundMinor: 2000,
			merchantRefundId: "ours",
		});
		expect((await x.retry()).status).toBe(200);
		expect(x.t.orderRow().refundedAmountMinor).toBe(2000);
		expect(x.t.ledger().incompleteRead).toBeDefined();
		expect(x.t.orderRow().nextReconcileAt).toBeTruthy();
	});

	it("accounts for both refunds when Tap finds the lost response by key", async () => {
		const { api, t, admin } = await tapOrder();
		const body = refundBody(200, "r13");
		let reference: Record<string, unknown> = {};
		api.onRefund = (sent) => {
			reference = sent.reference as Record<string, unknown>;
			throw new TypeError("lost response");
		};
		expect((await admin("refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		api.onRefund = null;
		api.refundOnProvider(2, reference);
		api.refundOnProvider(3, { merchant: "dashboard" });
		expect((await admin("refund", body)).status).toBe(200);
		expect(refundPosts(api)).toBe(1);
		expect(bookedOrDue(t, 500)).toBe(true);
	});

	it("books the sibling Tap saw while recovering the original POST inside the adapter", async () => {
		const { api, t, admin } = await tapOrder();
		api.onRefund = (body) => {
			api.refundOnProvider(2, body.reference as Record<string, unknown>);
			api.refundOnProvider(3, { merchant: "dashboard" });
			throw new TypeError("response lost after commit");
		};
		expect((await admin("refund", MINE)).status).toBe(200);
		expect(refundPosts(api)).toBe(1);
		expect(api.requests.some((r) => r.path === "/v2/refunds/list")).toBe(true);
		expect(bookedOrDue(t, 500)).toBe(true);
	});

	it("books the refunded invoice Moyasar read when a new refund is refused", async () => {
		const { api, t, admin } = await moyasarOrder();
		api.show("invoice-refunded-partial");
		expect((await admin("refund", MINE)).body.code).toBe("REFUND_LIMIT_REACHED");
		expect(bookedOrDue(t, 300)).toBe(true);
	});

	it("a signed Tap refund books while both list views lag, and confirms the command once they catch up", async () => {
		const { api, t, id, admin } = await tapOrder();
		api.onRefund = () => {
			throw new TypeError("response lost");
		};
		expect((await admin("refund", refundBody(200, "local-command"))).body.code).toBe(
			"REFUND_OUTCOME_UNKNOWN",
		);
		api.refundOnProvider(2, { merchant: "local-command", idempotent: pendingKey(t) });
		let lagging = true;
		api.patch((charge) => {
			if (lagging) delete charge.refunds;
		});
		const list = vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({
			refunds: [],
			has_more: false,
		});
		expect(
			(await t.http("POST", "/gcc-payments/webhooks/tap", api.webhook("refund-sar"))).status,
		).toBe(200);
		expect(t.orderRow().refundedAmountMinor).toBe(200);
		// The routing read is one copy of the refund, so its key is only observed: the money books at
		// once, but the command completes only from a confirmed attribution.
		expect(t.commands()[0]).toMatchObject({ state: "pending" });
		lagging = false;
		list.mockRestore();
		expect((await refresh(t, id)).status).toBe(200);
		expect(t.orderRow().refundedAmountMinor).toBe(200);
		expect(t.commands()[0]).toMatchObject({ state: "completed" });
		api.onRefund = null;
		expect((await admin("refund", refundBody(100, "second"))).body.code).not.toBe(
			"MONEY_COMMAND_CONFLICT",
		);
	});

	it("dispatches the same Tap refund key on recovery and performs only reads on operator resolution", async () => {
		const { api, t, admin } = await tapOrder();
		const body = refundBody(200, "key-test");
		api.onRefund = () => {
			throw new Error("response lost");
		};
		const lost = await admin("refund", body);
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		t.ageCommands();
		await admin("refund", body);
		const sends = () => api.requests.filter((r) => r.method === "POST" && r.path === "/v2/refunds");
		const keys = sends().map((r) => (r.body?.reference as { idempotent: string }).idempotent);
		expect(keys).toHaveLength(2);
		expect(keys[0]).toMatch(/^gccp-/);
		expect(keys[1]).toBe(keys[0]);
		t.ageCommands();
		const actual = api.refundOnProvider(2, { merchant: "key-test", idempotent: keys[0] });
		const resolved = await admin("resolve-command", {
			outcome: "applied",
			commandId: lost.body.commandId,
			refundId: actual.id,
		});
		expect(resolved.status).toBe(200);
		expect(sends()).toHaveLength(2);
		expect(t.orderRow().refundedAmountMinor).toBe(200);
	});
});

describe("reservations released only on proof", () => {
	it("re-reads after a refused re-send: a duplicate refusal means the first refund landed", async () => {
		const x = await lostRefund({ mode: "lost", capabilities: SINGLE_REFUND });
		x.gateway.rejectsRepeatedRefundAmount = true;
		// The lookup lags once: it misses the refund the lost request created.
		const find = x.fake.findRefund?.bind(x.fake);
		if (!find) throw new Error("no refund lookup");
		x.fake.findRefund = async () => {
			x.fake.findRefund = find;
			return { status: "absent" };
		};
		// So does the read that verifies the balance before a re-send: a read that showed the refund
		// would settle the command before any re-send.
		x.gateway.snapshotOverrides.push((s) => ({
			...s,
			refundedAmountMinor: 0,
			operations: s.operations?.filter((o) => o.kind !== "refunded") ?? [],
		}));
		const retry = await x.retry();
		expect(retry.status, JSON.stringify(retry.body)).toBe(200);
		expect(x.gateway.callsOf("refund")).toHaveLength(2);
		// The refused re-send was followed by a fresh lookup, which found the first refund.
		expect(x.gateway.callsOf("findRefund")).toHaveLength(1);
		expect(x.gateway.order(x.id).operations.filter((o) => o.kind === "refunded")).toHaveLength(1);
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("a refused re-send keeps the reservation even when a lookup finds nothing", async () => {
		const x = await lostRefund({ capabilities: SINGLE_REFUND });
		x.gateway.refundMode = "reject";
		const refused = await x.retry();
		expect([refused.status, refused.body.code]).toEqual([409, "REFUND_OUTCOME_UNKNOWN"]);
		expect(refused.body.commandId).toBe(x.commandId);
		expect(x.gateway.callsOf("findRefund")).toHaveLength(2);
		expect(x.t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
		// The refusal said nothing about the first request, which lands after all.
		x.gateway.refundMode = "succeeded";
		await landLate(x);
		x.t.ageCommands();
		expect((await x.retry()).status).toBe(200);
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
		expect(x.gateway.order(x.id).operations.filter((o) => o.kind === "refunded")).toHaveLength(1);
	});

	it("a throttled re-send keeps the reservation; the first request lands later", async () => {
		const x = await lostRefund({ capabilities: SINGLE_REFUND });
		x.gateway.refundMode = "rateLimited";
		expect((await x.retry()).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(x.t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
		// Nothing else can refund the money the first request may still move.
		x.gateway.refundMode = "succeeded";
		expect((await x.admin("refund", refundBody(1000, "r-2"))).body.code).toBe(
			"MONEY_COMMAND_CONFLICT",
		);
	});

	it("never releases on time passing: a refund that lands late is still recorded once", async () => {
		const x = await lostRefund({ age: false });
		x.t.ageCommands(x.ref, 7 * DAY);
		due(x.t);
		expect((await x.t.sweep()).commands).toMatchObject({ unresolved: 1 });
		const landed = await landLate(x);
		due(x.t);
		expect((await x.t.sweep()).commands).toMatchObject({ settled: 1 });
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
		expect(x.t.callbacksOf("onRefundFailed")).toHaveLength(0);
		expect((await x.retry()).body).toMatchObject({ refundId: landed.refundId });
	});

	it("never lets the sweeper release a reservation on inconclusive evidence", async () => {
		const x = await lostRefund({ lookup: "inconclusive" });
		expect((await x.t.sweep()).commands).toEqual({ settled: 0, unresolved: 1 });
		due(x.t);
		expect((await x.t.sweep()).commands).toEqual({ settled: 0, unresolved: 1 });
		expect(x.t.commands()).toHaveLength(1);
		// A different refund is still blocked while this one is unresolved.
		expect((await x.admin("refund", refundBody(1000, "r-2"))).status).toBe(409);
	});

	it("never releases a command the provider reports absent; an operator resolves it", async () => {
		const x = await lostRefund({ age: false });
		expect((await x.t.sweep()).commands.unresolved).toBe(1);
		x.t.ageCommands(x.ref, 30 * DAY);
		due(x.t);
		// However long ago it was sent, `absent` frees nothing and sends nothing.
		expect((await x.t.sweep()).commands).toEqual({ settled: 0, unresolved: 1 });
		expect(x.t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
		const resolved = await x.resolve("not_applied");
		expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
		expect(resolved.body).toMatchObject({ command: "released", outcome: "not_applied" });
		expect(x.t.commands()).toEqual([expect.objectContaining({ state: "released" })]);
		expect((await x.retry()).status).toBe(200);
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("a Moyasar retry refused by its throttled preparatory read keeps the reservation", async () => {
		const { api, t, id, admin } = await moyasarOrder();
		const body = refundBody(300, "r3-local");
		const refundCalls = () => api.requests.filter((r) => r.path.endsWith("/refund"));
		api.onRefund = () => {
			throw new TypeError("response lost");
		};
		expect((await admin("refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		t.ageCommands();
		const get = api.provider.client.getInvoice.bind(api.provider.client);
		vi.spyOn(api.provider.client, "getInvoice")
			.mockImplementationOnce(get)
			.mockRejectedValueOnce(
				new PaymentProviderError("moyasar", "throttled", { status: 429, rateLimited: true }),
			)
			.mockImplementation(get);
		expect((await admin("refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(refundCalls()).toHaveLength(1);
		expect(t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
		// The first request lands after all: it is recorded once, against the reservation.
		api.refundOnProvider(300);
		await refresh(t, id);
		expect(t.orderRow().refundedAmountMinor).toBe(300);
		t.ageCommands();
		const settled = await admin("refund", body);
		expect(settled.status).toBe(200);
		expect(settled.body).toMatchObject({ amountMinor: 300, state: "succeeded" });
		expect(refundCalls()).toHaveLength(1);
		expect(t.orderRow().refundedAmountMinor).toBe(300);
	});

	it.each([
		"grace",
		"expired replay",
	] as const)("applies an inconclusive Tap lookup during %s", async (phase) => {
		const { api, t, admin } = await tapOrder();
		api.onRefund = () => {
			throw new TypeError("connection closed");
		};
		expect((await admin("refund", MINE)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		if (phase === "expired replay") t.ageCommands(undefined, 7 * DAY);
		api.refundOnProvider(3, { merchant: "dashboard" });
		const lookup = vi.spyOn(api.provider, "findRefund");
		expect((await admin("refund", MINE)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect((await lookup.mock.results[0]?.value)?.order?.refundedAmountMinor).toBe(300);
		expect(refundPosts(api)).toBe(1);
		expect(t.orderRow().refundedAmountMinor).toBe(300);
	});

	it("books the fresh named order carried by a lookup transport exception", async () => {
		const x = await lostRefund({ refundMinor: 200, age: false });
		x.gateway.order(x.id).operations.push(refunded("dashboard", 300));
		vi.spyOn(x.fake, "findRefund").mockRejectedValue(
			withObservedOrder("fake", new TypeError("transport"), x.gateway.snapshot(x.id)),
		);
		expect((await x.retry()).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(x.t.orderRow().refundedAmountMinor).toBe(300);
	});

	it("preserves an independently valid order carried by a discrepant identity lookup", async () => {
		const x = await lostRefund({ refundMinor: 200, age: false });
		x.gateway.order(x.id).operations.push(refunded("sibling", 300));
		vi.spyOn(x.fake, "findRefund").mockRejectedValue(
			new PaymentProviderError("fake", "another operation is inconsistent", {
				discrepancy: true,
				unexplained: { refundMinor: 50 },
				order: x.gateway.snapshot(x.id),
			}),
		);
		expect((await x.retry()).body.code).toBe("PROVIDER_DISCREPANCY");
		expect(x.t.orderRow().refundedAmountMinor).toBe(300);
	});
});

describe("refund lookups", () => {
	it("a fallback refund lookup requires the snapshot to belong to the requested order", async () => {
		const t = await makeInstance({ fake: { without: ["findRefund"] } });
		t.fake.fetchOrder = async () => ({
			...SNAPSHOT,
			providerOrderId: "different-payment",
			refundedAmountMinor: 3000,
			operations: [LISTED],
		});
		expect((await lookupRefundCommand(await t.context(), t.fake, TARGET)).kind).toBe(
			"inconclusive",
		);
	});

	it("a fallback lookup requires the snapshot to carry the order's checkout request key", async () => {
		const { t, fake, id } = await paidOrder({ without: ["findRefund"] });
		const claimed = { ...TARGET, providerOrderId: id };
		fake.fetchOrder = async () => ({
			...SNAPSHOT,
			providerOrderId: id,
			requestKey: "another-checkout",
			refundedAmountMinor: 3000,
			operations: [...(SNAPSHOT.operations ?? []), LISTED],
		});
		const context = await t.context();
		expect((await lookupRefundCommand(context, fake, claimed, record(t))).kind).toBe(
			"inconclusive",
		);
		// Without the order to check, the same snapshot of the right provider order is used.
		expect((await lookupRefundCommand(context, fake, claimed)).kind).toBe("found");
	});

	it("a refund lookup derived from a foreign checkout cannot establish a match or absence", async () => {
		const order = await paidOrder();
		const operation = refunded("receipt", 125, { requestKey: "local-refund" });
		const foreign = { ...withRefund(order, operation), requestKey: "different-checkout" };
		vi.spyOn(order.fake, "findRefund")
			.mockResolvedValueOnce({ status: "found", operation, order: foreign })
			.mockResolvedValueOnce({ status: "absent", order: foreign });
		const read = async () =>
			(
				await findRefundByIdentity(
					await order.t.context(),
					order.fake,
					{
						providerOrderId: order.id,
						currency: "SAR",
						amountMinor: 125,
						requestKey: "local-refund",
					},
					record(order.t),
				)
			).kind;
		expect([await read(), await read()]).toEqual(["inconclusive", "inconclusive"]);
	});

	it("preserves a checked lookup order when the adapter's separate match fails validation", async () => {
		const x = await lostRefund({ refundMinor: 200, merchantRefundId: "mine", age: false });
		x.gateway.order(x.id).operations.push(refunded("sibling", 300));
		vi.spyOn(x.fake, "findRefund").mockResolvedValue({
			status: "found",
			order: x.gateway.snapshot(x.id),
			operation: refunded("invalid", -1),
		});
		const checked = await findRefundByIdentity(
			await x.t.context(),
			x.fake,
			{
				providerOrderId: x.id,
				requestKey: "mine",
				reference: "mine",
				amountMinor: 200,
				currency: "SAR",
			},
			record(x.t),
		);
		expect.soft(checked.snapshot?.refundedAmountMinor).toBe(300);
		expect((await x.retry()).status).toBe(409);
		expect(x.t.orderRow().refundedAmountMinor).toBe(300);
	});
});

describe("re-sending a lost refund", () => {
	it("replays the identical request inside the provider's idempotency window", async () => {
		const x = await lostRefund({ without: ["findRefund"], capabilities: REPLAYABLE });
		expect((await x.retry()).status).toBe(200);
		const [first, second] = x.gateway.callsOf("refund").map((call) => call.args[1]);
		expect(second).toEqual(first);
	});

	it("replays inside the idempotency window even when the lookup answers absent", async () => {
		const x = await lostRefund({ capabilities: REPLAYABLE });
		expect((await x.retry()).status).toBe(200);
		const [first, second] = x.gateway.callsOf("refund").map((call) => call.args[1]);
		// The same request key: if the first send did land, the provider deduplicates it.
		expect(second).toEqual(first);
	});

	it("the replay window runs from the first dispatch, and a replay never extends it", async () => {
		const x = await lostRefund({ capabilities: REPLAYABLE, age: false });
		const [first] = x.t.commands();
		if (first?.state !== "pending" || first.reservedAt === undefined) throw new Error("no command");
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(first.reservedAt + 23 * HOUR);
		x.gateway.refundMode = "dropped";
		// The replay at hour 23 is lost too.
		expect((await x.retry()).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(x.gateway.callsOf("refund")).toHaveLength(2);
		expect(x.t.commands()[0]).toMatchObject({ reservedAt: first.reservedAt });
		vi.setSystemTime(first.reservedAt + 25 * HOUR);
		x.gateway.refundMode = "succeeded";
		const late = await x.retry();
		expect(late.status).toBe(409);
		expect(String(late.body.message)).toMatch(/operator/);
		expect(x.gateway.callsOf("refund")).toHaveLength(2);
	});

	it("Tap's replay closes at the first dispatch's deadline, with margin", () => {
		const { provider } = tapAdapter();
		expect(safeResend(provider, { reservedAt: HOUR }, DAY)).toBe("replay");
		expect(safeResend(provider, { reservedAt: HOUR }, 25 * HOUR - 60_000)).toBeUndefined();
		expect(safeResend(provider, { reservedAt: HOUR }, 26 * HOUR)).toBeUndefined();
		expect(safeResend(m.moyasarAdapter().provider, { reservedAt: HOUR }, 100 * HOUR)).toBe(
			"single-refund",
		);
	});

	it("the sweeper re-sends a lost refund on a single-refund provider, once", async () => {
		const x = await lostRefund({ capabilities: SINGLE_REFUND });
		due(x.t);
		expect((await x.t.sweep()).commands).toEqual({ settled: 1, unresolved: 0 });
		due(x.t);
		await x.t.sweep();
		expect(x.gateway.callsOf("refund")).toHaveLength(2);
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
		expect((await x.retry()).status).toBe(200);
	});

	it("the sweeper replays a lost refund inside the idempotency window, once", async () => {
		const x = await lostRefund({ capabilities: REPLAYABLE });
		due(x.t);
		expect((await x.t.sweep()).commands).toEqual({ settled: 1, unresolved: 0 });
		due(x.t);
		await x.t.sweep();
		expect(x.gateway.callsOf("refund")).toHaveLength(2);
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
		expect((await x.retry()).body).toMatchObject({ state: "succeeded", amountMinor: 3000 });
	});

	it("two admin retries that both read absent dispatch the replay once", async () => {
		const x = await lostRefund({ capabilities: REPLAYABLE });
		const lookup = x.fake.findRefund?.bind(x.fake);
		if (!lookup) throw new Error("no refund lookup");
		// Both retries read "absent" before either claims the dispatch.
		const bothRead = deferred();
		let arrivals = 0;
		x.fake.findRefund = async (...args) => {
			const evidence = await lookup(...args);
			if (++arrivals === 2) bothRead.resolve();
			await bothRead.promise;
			return evidence;
		};
		const results = await Promise.all([x.retry(), x.retry()]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(results.find((r) => r.status === 409)?.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(x.gateway.callsOf("refund")).toHaveLength(2);
		expect(x.gateway.order(x.id).operations.filter((o) => o.kind === "refunded")).toHaveLength(1);
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("the sweeper keeps the reservation while a recovery dispatch is in flight", async () => {
		const x = await lostRefund({ capabilities: REPLAYABLE });
		const send = x.fake.refund.bind(x.fake);
		const started = deferred();
		const finish = deferred();
		x.fake.refund = async (...args) => {
			started.resolve();
			await finish.promise;
			return send(...args);
		};
		const retry = x.retry();
		await started.promise;
		due(x.t);
		const swept = await x.t.sweep();
		finish.resolve();
		const response = await retry;
		expect(swept.commands).toMatchObject({ settled: 0, unresolved: 1 });
		expect(response.status).toBe(200);
		expect(x.gateway.callsOf("refund")).toHaveLength(2);
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("never re-sends a refund the latest balance no longer supports, and keeps it reserved", async () => {
		const x = await lostRefund({ capabilities: REPLAYABLE, refundMinor: 8000 });
		// While the command was unresolved, the merchant refunded 60.00 from the dashboard.
		x.gateway.order(x.id).operations.push(refunded("external", 6000));
		await x.t.webhook({ type: "updated", orderId: x.id });
		expect(x.t.orderRow().refundedAmountMinor).toBe(6000);
		const retry = await x.retry();
		expect([retry.status, retry.body.code]).toEqual([409, "REFUND_OUTCOME_UNKNOWN"]);
		expect(String(retry.body.message)).toMatch(/no longer supports/);
		// Read-only: the earlier dispatch is still unproven, so the command keeps its reservation.
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
		expect(x.t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
		due(x.t);
		expect((await x.t.sweep()).commands).toMatchObject({ unresolved: 1 });
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
	});

	it.each([
		"listed",
		"failed write",
	] as const)("recovery honors the just-read balance (%s)", async (mode) => {
		const x = await lostRefund({
			without: ["findRefund"],
			capabilities: REPLAYABLE,
			refundMinor: 2000,
			merchantRefundId: "retry",
		});
		const adapter = (await x.t.context()).context.adapter;
		const write = vi.spyOn(adapter, "incrementOne");
		if (mode === "listed") x.gateway.order(x.id).operations.push(refunded("dashboard", 9000));
		else {
			x.gateway.snapshotOverrides.push((s) => ({
				...s,
				incomplete: "unavailable",
				refundedAmountMinor: 9000,
			}));
			write.mockRejectedValueOnce(new Error("database temporarily busy"));
		}
		try {
			await x.retry();
			if (mode === "failed write")
				expect(write.mock.calls[0]?.[0].set).toHaveProperty("appliedOperations");
			expect(x.gateway.callsOf("refund")).toHaveLength(1);
		} finally {
			write.mockRestore();
		}
	});

	it.each([
		"absent",
		"inconclusive",
	] as const)("books a %s lookup's complete order before an eligible refund replay", async (status) => {
		const x = await lostRefund({
			capabilities: REPLAYABLE,
			refundMinor: 200,
			merchantRefundId: "mine",
		});
		x.gateway.order(x.id).operations.push(refunded("dashboard", 300));
		vi.spyOn(x.fake, "findRefund").mockImplementation(async () => ({
			status,
			reason: "unmatched",
			order: x.gateway.snapshot(x.id),
		}));
		expect((await x.retry()).status).toBe(200);
		expect(x.t.orderRow().refundedAmountMinor).toBe(500);
		expect(x.t.ledger().incompleteRead).toBeUndefined();
	});

	it("a refund recovery defers dispatch when a scheduled balance-verification read fails", async () => {
		const { t, gateway, fake, id, admin } = await paidOrder({ capabilities: REPLAYABLE });
		gateway.order(id).operations.push(refunded("dashboard", 100, { state: "pending" }));
		expect((await admin("reconcile")).status).toBe(200);
		const body = refundBody(9000, "lost");
		gateway.refundMode = "dropped";
		expect((await admin("refund", body)).status).toBe(409);
		t.ageCommands();
		gateway.refundMode = "succeeded";
		const detail = vi
			.spyOn(fake, "fetchRefund")
			.mockRejectedValueOnce(
				new PaymentProviderError("fake", "detail unavailable", { status: 503 }),
			);
		const retry = await admin("refund", body);
		expect(detail).toHaveBeenCalledWith(id, "dashboard", expect.anything());
		expect([gateway.callsOf("refund").length, retry.status]).toEqual([1, 409]);
	});

	it.each([
		false,
		true,
	])("re-send books its fresh snapshot after a capture revision during lookup = %s", async (change) => {
		const x = await lostRefund({
			capabilities: REPLAYABLE,
			paidMinor: 500,
			refundMinor: 125,
			merchantRefundId: "resend",
		});
		const { gateway, fake, id } = x;
		const start = deferred();
		const resume = deferred();
		const base = gateway.snapshot(id);
		vi.spyOn(fake, "findRefund").mockImplementationOnce(async () => {
			start.resolve();
			await resume.promise;
			return { status: "absent", order: base };
		});
		const send = fake.refund.bind(fake);
		vi.spyOn(fake, "refund").mockImplementationOnce(async (...args) => {
			const response = await send(...args);
			const capture = gateway.order(id).operations.find((op) => op.kind === "captured");
			if (!capture) throw new Error("fixture capture missing");
			capture.amountMinor = 600;
			return { ...response, order: gateway.snapshot(id) };
		});
		const retry = x.retry();
		await start.promise;
		try {
			if (change) {
				vi.spyOn(fake, "fetchOrder")
					.mockRejectedValueOnce(captureConflict(x.capture, [500, 550], "order"))
					.mockResolvedValueOnce({ ...base, corroboratedCaptures: [x.capture] });
				await x.admin("reconcile");
				expect((await x.admin("reconcile")).status).toBe(200);
				expect(x.t.ledger().discrepancy).toBeUndefined();
			}
		} finally {
			resume.resolve();
		}
		expect((await retry).status).toBe(200);
		expect(x.t.orderRow().refundedAmountMinor).toBe(125);
		expect(gateway.callsOf("refund")).toHaveLength(2);
		expect({
			booked: x.t.orderRow().capturedAmountMinor,
			nextReadDue: x.t.orderRow().nextReconcileAt != null,
			events: x.t.callbacksOf("onCaptured").length,
		}).toEqual({ booked: 600, events: 2, nextReadDue: false });
	});

	it("Tap does not resend 2.00 after recovery sees 9.00 already refunded on 10.50", async () => {
		const { api, t, admin } = await tapOrder();
		const body = refundBody(200, "retry");
		api.onRefund = () => {
			throw new TypeError("request dropped");
		};
		expect((await admin("refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		api.refundOnProvider(9, { merchant: "dashboard" });
		t.ageCommands();
		const offset = api.requests.length;
		// Keep the gateway from moving any more money, and count the POSTs actually sent.
		api.onRefund = () => api.json({ errors: [{ code: "1202", description: "Rejected" }] }, 400);
		await admin("refund", body);
		const paths = api.requests.slice(offset).map((r) => r.path);
		expect(paths).toContain("/v2/refunds/list");
		expect(paths).not.toContain("/v2/refunds");
	});

	it("checks an ordinary list-only Tap refund before replaying a request that never landed", async () => {
		const { api, t, admin } = await tapOrder();
		const body = refundBody(800, "mine");
		api.onRefund = () => {
			throw new TypeError("connection dropped");
		};
		expect((await admin("refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		t.ageCommands();
		api.refundOnProvider(3, { merchant: "dashboard" });
		api.patch((charge) => {
			delete charge.refunds;
		});
		// The filtered list returns the dashboard row; the provider refuses an excessive refund.
		api.onRefund = () =>
			api.json({ errors: [{ code: "9997", description: "insufficient balance" }] }, 400);
		const before = refundPosts(api);
		await admin("refund", body);
		expect([t.orderRow().refundedAmountMinor, refundPosts(api) - before]).toEqual([300, 0]);
	});

	it("verifying a Tap retry with an older complete snapshot cannot erase a sibling the lookup saw", async () => {
		const { api, t, admin } = await tapOrder();
		const body = refundBody(200, "r13");
		api.onRefund = () => {
			throw new TypeError("dropped");
		};
		expect((await admin("refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		t.ageCommands();
		api.refundOnProvider(3, { merchant: "dashboard" });
		// Both projections see the dashboard refund during the lookup; the next pair of reads is a
		// coherent prefix from before it.
		let chargeReads = 0;
		let listReads = 0;
		api.patch((charge) => {
			if (++chargeReads === 2) delete charge.refunds;
		});
		const original = api.provider.client.listRefunds.bind(api.provider.client);
		vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (...args) =>
			++listReads === 2 ? { refunds: [], has_more: false } : original(...args),
		);
		api.onRefund = null;
		expect((await admin("refund", body)).status).toBe(200);
		// A Tap search never proves the order complete, so the balance check before the re-send reads
		// the order again: that older pair cannot erase the sibling the lookup booked.
		expect(listReads).toBe(2);
		expect((await admin("reconcile")).status).toBe(200);
		expect(listReads).toBeGreaterThanOrEqual(3);
		expect(bookedOrDue(t, 500)).toBe(true);
	});

	it("requires enough verified balance to resend when Tap's unread tail carries a dashboard refund", async () => {
		const { api, t, id, admin } = await tapOrder();
		const body = refundBody(800, "r16");
		api.onRefund = () => {
			throw new TypeError("lost");
		};
		expect((await admin("refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		t.ageCommands();
		const template = refundFixture("refund-get-sar");
		// Each refund has its own request key: copies of two refunds that state one key contest it.
		const history = Array.from({ length: 1001 }, (_, i) =>
			withOwnKey({
				...template,
				id: `re_cap_${i}`,
				charge_id: id,
				amount: i === 1000 ? 4 : 0.01,
				status: i === 1000 ? "REFUNDED" : "FAILED",
				created: String(1796244026000 - i * 1000),
			}),
		);
		// The charge embeds the 1,000 failures the list reaches, not the dashboard refund on the
		// unread page, so the read is cut at the bound.
		api.patch((charge) => {
			charge.refunds = { refund: history.slice(0, 1000) };
		});
		vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
			const offset = starting_after ? history.findIndex((r) => r.id === starting_after) + 1 : 0;
			return {
				refunds: history.slice(offset, offset + 50),
				has_more: offset + 50 < history.length,
			};
		});
		const verify = vi.spyOn(api.provider, "fetchOrder");
		const sends = vi.spyOn(api.provider.client, "createRefund");
		api.onRefund = () =>
			api.json({ errors: [{ code: "9997", description: "insufficient balance" }] }, 400);
		await admin("refund", body);
		expect((await verify.mock.results[0]?.value)?.incompleteKind).toBe("limit");
		expect(sends).toHaveBeenCalledTimes(0);
	}, 60_000);
});

describe("replies that carry the order", () => {
	/** A Moyasar refund whose reply is lost and whose recovery read reports another gross capture. */
	async function moyasarLostReply(lookup: "refunded" | "unread") {
		const invoice = m.invoiceFixture("invoice-paid");
		const payment = invoice.payments?.[0];
		if (!payment) throw new Error("fixture lacks a payment");
		const invoicePath = `/v1/invoices/${invoice.id}`;
		const paymentPath = `/v1/payments/${payment.id}`;
		const gross = payment.amount;
		const paid = {
			...invoice,
			status: "paid",
			payments: [{ ...payment, status: "paid", captured: gross, refunded: 0 }],
		};
		const refundedPayment = {
			...payment,
			status: "refunded",
			captured: gross,
			refunded: 100,
			refunded_at: "2026-12-04T10:00:00.000Z",
		};
		const { provider, http } = m.moyasarAdapter([
			{ method: "POST", path: "/v1/invoices", body: m.invoiceFixture("invoice-created") },
			{ method: "GET", path: invoicePath, body: paid },
			{ method: "GET", path: invoicePath, body: paid },
			{ method: "POST", path: `${paymentPath}/refund`, error: m.timeoutError() },
			// The recovery read of the payment reports another gross capture, so the adapter throws a
			// capture conflict before it reads the invoice again.
			{ method: "GET", path: paymentPath, body: { ...refundedPayment, captured: 300 } },
			// The sweep's lookup, run at once by the reply path.
			lookup === "refunded"
				? { method: "GET", path: invoicePath, body: { ...paid, payments: [refundedPayment] } }
				: { method: "GET", path: invoicePath, error: m.timeoutError() },
		]);
		const t = await adapterInstance(provider, { amountMinor: gross });
		const started = await t.startCheckout({
			provider: "moyasar",
			orderReferenceId: "ord_fixture_1",
		});
		expect(started.status).toBe(200);
		expect((await t.admin(invoice.id, "reconcile")).status).toBe(200);
		expect(t.orderRow().capturedAmountMinor).toBe(gross);
		const answer = await t.admin(invoice.id, "refund", refundBody(100, "refund-n14-1"));
		const refundCalls = () =>
			http.calls.filter((call) => call.method === "POST" && call.path.endsWith("/refund"));
		return { t, http, answer, gross, invoice, payment, refundCalls };
	}

	it("answers the saved result when the provider's records prove a refund a thrown reply's attachment booked", async () => {
		const { t, http, answer, gross, invoice, payment, refundCalls } =
			await moyasarLostReply("refunded");
		expect(answer.status).toBe(200);
		expect(answer.body).toMatchObject({ refundId: `${payment.id}:refund`, state: "succeeded" });
		const row = t.orderRow();
		expect(row.refundedAmountMinor).toBe(100);
		expect(t.commands().map((command) => command.state)).toEqual(["completed"]);
		// The command's reservation is gone: the 100 counts once.
		expect(row.pendingRefundAmountMinor ?? 0).toBe(0);
		const view = (await t.admin(invoice.id)).body as {
			discrepancy?: { captures?: Record<string, { refundFloorMinor: number }> } | null;
		};
		// The capture conflict still stands for the operator, and its floor counts the refund once.
		expect(view.discrepancy?.captures?.[payment.id]?.refundFloorMinor).toBe(100);
		expect(t.ledger().discrepancy?.captures?.[payment.id]).toBeDefined();
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		expect(refundCalls()).toHaveLength(1);
		expect(row.capturedAmountMinor).toBeLessThanOrEqual(gross);
		expect(http.pending()).toEqual([]);
	});

	it("keeps the 409 and the reservation when the lookup cannot prove the request, and never re-sends", async () => {
		const { t, http, answer, refundCalls } = await moyasarLostReply("unread");
		expect([answer.status, answer.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
		expect(answer.body.commandId).toBeTruthy();
		expect(t.commands().map((command) => command.state)).toEqual(["pending"]);
		expect(refundCalls()).toHaveLength(1);
		expect(http.pending()).toEqual([]);
	});

	it("answers a refund the provider's reply settled 200 when every later read fails", async () => {
		const { t, fake, admin } = await paidOrder();
		vi.spyOn(fake, "fetchOrder").mockRejectedValue(new Error("read timed out"));
		const answer = await admin("refund", refundBody(3000, "rf-1"));
		expect([answer.status, answer.body.state]).toEqual([200, "succeeded"]);
		expect(t.orderRow().refundedAmountMinor).toBe(3000);
	});

	it("returns the refund already settled by an uncertain reply's attached order", async () => {
		const x = await paidOrder({ paidMinor: 500 });
		vi.spyOn(x.fake, "refund").mockImplementation(async (id, args) => ({
			providerOrderId: id,
			refundId: "receipt",
			amountMinor: 125,
			state: "unknown",
			raw: {},
			order: withRefund(x, refunded("receipt", 125, { requestKey: args.idempotencyKey })),
		}));
		const body = refundBody(125, "r22-refund");
		const result = await x.admin("refund", body);
		expect(x.t.commands().map((c) => c.state)).toEqual(["completed"]);
		expect(x.t.orderRow().refundedAmountMinor).toBe(125);
		const retry = await x.admin("refund", body);
		expect([result.status, retry.status, result.body.refundId]).toEqual([200, 200, "receipt"]);
	});

	it("a thrown refund reply returns the saved settlement its attachment proved", async () => {
		const x = await paidOrder({ paidMinor: 500 });
		vi.spyOn(x.fake, "refund").mockImplementation(async (_id, args) => {
			throw new PaymentProviderError("fake", "follow-up read failed", {
				order: withRefund(x, refunded("receipt", 125, { requestKey: args.idempotencyKey })),
			});
		});
		const body = refundBody(125, "attached-error");
		const first = await x.admin("refund", body);
		expect(x.t.commands().map((c) => c.state)).toEqual(["completed"]);
		const again = await x.admin("refund", body);
		expect(x.t.orderRow().refundedAmountMinor).toBe(125);
		expect(again.status).toBe(200);
		expect([first.status, first.body.refundId]).toEqual([200, "receipt"]);
	});

	it("a refund reply with opposite finals answers the refund state it booked", async () => {
		const x = await paidOrder({ paidMinor: 500 });
		vi.spyOn(x.fake, "refund").mockImplementation(async (id, args) => ({
			providerOrderId: id,
			refundId: "receipt",
			state: "succeeded",
			amountMinor: 125,
			raw: {},
			operations: [refunded("receipt", 125, { requestKey: args.idempotencyKey })],
			order: withRefund(
				x,
				refunded("receipt", 125, { state: "failed", requestKey: args.idempotencyKey }),
			),
		}));
		const result = await x.admin("refund", refundBody(125, "r22-reply"));
		const entry = x.t.ledger().entries["fake:refunded:receipt"];
		expect(entry?.kind === "refunded" ? entry.money?.disputed : undefined).toBe(true);
		expect([x.t.orderRow().refundedAmountMinor, x.t.orderRow().pendingRefundAmountMinor]).toEqual([
			0, 125,
		]);
		expect(result.body.state).not.toBe("succeeded");
	});

	it.each([
		false,
		true,
	])("a thrown keyed refund attachment answers the saved result on resend = %s", async (resend) => {
		const { t, gateway, fake, id, admin } = await paidOrder({ capabilities: SINGLE_REFUND });
		const send = fake.refund.bind(fake);
		const refund = vi.spyOn(fake, "refund");
		if (resend) refund.mockRejectedValueOnce(new Error("timeout"));
		refund.mockImplementation(async (...args) => {
			const result = await send(...args);
			const seen = gateway.snapshot(id);
			throw new PaymentProviderError("fake", "later lookup failed", {
				order: {
					...seen,
					operations:
						seen.operations?.map((op) =>
							op.id === result.refundId ? { ...op, requestKey: args[1].idempotencyKey } : op,
						) ?? [],
				},
			});
		});
		const request = () => admin("refund", refundBody(125, "attached"));
		if (resend) {
			expect((await request()).status).toBe(409);
			t.ageCommands();
		}
		const answer = await request();
		expect(t.commands()[0]?.state).toBe("completed");
		const retry = await request();
		expect([
			answer.status,
			answer.body.refundId,
			t.orderRow().refundedAmountMinor,
			t.callbacksOf("onRefunded").length,
		]).toEqual([200, retry.body.refundId, 125, 1]);
	});

	it.each([
		false,
		true,
	])("balance verification returns its completed refund when the read throws = %s", async (throws) => {
		const x = await lostRefundCommand({ capabilities: REPLAYABLE, mode: "lost", refundMinor: 125 });
		const base = x.gateway.snapshot(x.id);
		const attachment = {
			...base,
			operations:
				base.operations?.map((op) =>
					op.kind === "refunded" ? { ...op, requestKey: x.key } : op,
				) ?? [],
		};
		vi.spyOn(x.fake, "findRefund").mockResolvedValueOnce({ status: "absent" });
		const read = vi.spyOn(x.fake, "fetchOrder");
		if (throws)
			read.mockRejectedValueOnce(
				new PaymentProviderError("fake", "follow-up timed out", { order: attachment }),
			);
		else read.mockResolvedValueOnce(attachment);
		const refund = () => x.admin("refund", refundBody(125, "lost"));
		const result = await refund();
		expect(read).toHaveBeenCalled();
		expect(x.t.commands()[0]?.state).toBe("completed");
		const replay = await refund();
		expect([
			result.status,
			result.body.refundId,
			x.t.orderRow().refundedAmountMinor,
			x.t.callbacksOf("onRefunded").length,
			x.gateway.callsOf("refund").length,
		]).toEqual([200, replay.body.refundId, 125, 1, 1]);
	});

	it("names a refund the recovery lookup froze on its 409, with no discrepancy block", async () => {
		const x = await lostRefundCommand({
			capabilities: REPLAYABLE,
			refundMinor: 125,
			merchantRefundId: "frozen",
		});
		const frozen = refunded("re_other_frozen", 5, { state: "pending", disputed: true });
		vi.spyOn(x.fake, "findRefund").mockResolvedValueOnce({
			status: "inconclusive",
			reason: "the search could not single the refund out",
			order: withRefund(x, frozen),
		});
		const retry = await x.admin("refund", refundBody(125, "frozen"));
		const entry = x.t.ledger().entries["fake:refunded:re_other_frozen"];
		const generation = entry?.kind === "refunded" ? entry.money?.generation : undefined;
		expect(generation).toBeTruthy();
		expect(x.t.ledger().discrepancy).toBeUndefined();
		expect([retry.status, retry.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
		expect(retry.body.disputedRefunds).toEqual([{ refundId: "re_other_frozen", generation }]);
		expect(retry.body.commandId).toBe(x.commandId);
	});

	it("returns the saved refund when the sweep wins a failed inline lookup", async () => {
		const x = await paidOrder({ paidMinor: 500 });
		const native = refunded("native", 100);
		const send = vi.spyOn(x.fake, "refund").mockImplementationOnce(async () => {
			x.gateway.order(x.id).operations.push(native);
			throw new PaymentProviderError("fake", "capture copies", {
				order: x.gateway.snapshot(x.id),
				captures: captureConflict(x.capture, [300, 500]).captures,
			});
		});
		const entered = deferred();
		const resume = deferred();
		vi.spyOn(x.fake, "findRefund")
			.mockImplementationOnce(async () => {
				entered.resolve();
				await resume.promise;
				throw new PaymentProviderError("fake", "inconsistent lookup", { discrepancy: true });
			})
			.mockImplementation(async (_id, request) => ({
				status: "found",
				operation: { ...native, requestKey: request.idempotencyKey },
			}));
		const call = x.admin("refund", refundBody(100, "racing"));
		await entered.promise;
		try {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.now() + DAY);
			expect((await x.t.sweep()).commands.settled).toBe(1);
		} finally {
			vi.useRealTimers();
			resume.resolve();
		}
		const answer = await call;
		expect(send).toHaveBeenCalledTimes(1);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
		expect(x.t.commands()[0]?.state).toBe("completed");
		expect([answer.status, answer.body.refundId]).toEqual([200, "native"]);
	});

	for (const typed of [false, true]) {
		it(`books sibling money from a hold lookup attachment, typed discrepancy ${typed}`, async () => {
			const x = await lostRefundCommand({ capabilities: KEYED, paidMinor: 900 });
			const attached = withRefund(x, refunded("dashboard-sibling", 120));
			const lookup = vi.spyOn(x.fake, "findRefund");
			if (typed)
				lookup.mockRejectedValue(
					new PaymentProviderError("fake", "unresolved capture copies", {
						discrepancy: true,
						order: attached,
					}),
				);
			else
				lookup.mockResolvedValue({
					status: "inconclusive",
					reason: "incomplete search",
					order: attached,
				});
			expect((await x.resolve("applied", { refundId: "awaited-receipt" })).status).toBe(200);
			expect(lookup).toHaveBeenCalled();
			expect(x.t.commands()[0]).toHaveProperty("awaiting");
			expect.soft(x.t.orderRow().refundedAmountMinor).toBe(120);
			expect.soft(x.t.callbacksOf("onRefunded")).toHaveLength(1);
		});
	}
});

describe("concurrent completion", () => {
	it("recovers a refund the provider accepted when the local commit failed, without a second dispatch", async () => {
		const { t, gateway, fake, admin } = await paidOrder();
		const increment = vi.spyOn((await t.context()).context.adapter, "incrementOne");
		const send = fake.refund.bind(fake);
		fake.refund = async (...args) => {
			const result = await send(...args);
			increment.mockRejectedValueOnce(new Error("connection reset during commit"));
			return result;
		};
		const failed = await admin("refund", refundBody(3000));
		expect(failed.status).toBeGreaterThanOrEqual(500);
		expect(t.orderRow().refundedAmountMinor).toBe(0);
		const retry = await admin("refund", refundBody(3000));
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({ amountMinor: 3000, state: "succeeded" });
		expect(gateway.callsOf("refund")).toHaveLength(1);
		expect(t.orderRow().refundedAmountMinor).toBe(3000);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("keeps the command's result when a webhook applies the refund before the command settles", async () => {
		const { t, fake, id, admin } = await paidOrder();
		const send = fake.refund.bind(fake);
		fake.refund = async (...args) => {
			const result = await send(...args);
			await t.webhook({ type: "refund", orderId: id, refundId: result.refundId });
			return result;
		};
		const res = await admin("refund", refundBody(3000));
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ amountMinor: 3000, state: "succeeded" });
		expect(t.orderRow()).toMatchObject({ refundedAmountMinor: 3000, pendingRefundAmountMinor: 0 });
		expect(t.commands()).toEqual([expect.objectContaining({ state: "completed" })]);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		expect((await admin("refund", refundBody(3000))).body).toEqual(res.body);
	});

	it("answers a concurrent retry with the winner's saved result", async () => {
		const { t, gateway, fake, admin } = await paidOrder();
		const send = fake.refund.bind(fake);
		let retried: HttpResult | undefined;
		fake.refund = async (...args) => {
			const result = await send(...args);
			// The first worker stalls after dispatch; a retry finds the refund by request key and
			// completes the command first.
			retried = await admin("refund", refundBody(3000));
			return { ...result, raw: { stalled: true } };
		};
		const first = await admin("refund", refundBody(3000));
		expect(retried?.status).toBe(200);
		// The stalled worker's settlement answers with the saved result and records nothing twice.
		expect(first.status).toBe(200);
		expect(first.body).toEqual(retried?.body);
		expect(t.orderRow().refundedAmountMinor).toBe(3000);
		expect(gateway.callsOf("refund")).toHaveLength(1);
		expect(gateway.callsOf("findRefund")).toHaveLength(1);
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		expect((await admin("refund", refundBody(3000))).body).toEqual(first.body);
	});

	it("a read that saw only the failed first refund cannot release the second one", async () => {
		const { t, gateway, fake, id, admin } = await paidOrder();
		gateway.refundIds = "moyasar";
		gateway.refundMode = "pending";
		const first = await admin("refund", refundBody(3000));
		const refundId = String(first.body.refundId);
		gateway.settleRefund(id, refundId, "failed");
		await t.webhook({ type: "refund", orderId: id, refundId });
		// Hold a snapshot read that saw only the failed first refund.
		const read = fake.fetchOrder.bind(fake);
		const started = deferred();
		const finish = deferred();
		fake.fetchOrder = async (...args) => {
			const snapshot = await read(...args);
			started.resolve();
			await finish.promise;
			fake.fetchOrder = read;
			return snapshot;
		};
		const stale = t.webhook({ type: "updated", orderId: id });
		await started.promise;
		// The second refund has its own native ID; the stale read knows nothing about it.
		const second = await admin("refund", refundBody(4000, "r-2"));
		expect(second.status).toBe(200);
		expect(second.body.refundId).not.toBe(refundId);
		expect(t.orderRow().pendingRefundAmountMinor).toBe(4000);
		finish.resolve();
		await stale;
		expect(t.orderRow().pendingRefundAmountMinor).toBe(4000);
	});

	/** A refund whose direct success arrives after a stale keyed failure completed the command. */
	async function lateDirectSuccess() {
		const order = await paidOrder();
		const { t, gateway, fake, id, admin } = order;
		const entered = deferred();
		const finish = deferred();
		let requestKey = "";
		const send = fake.refund.bind(fake);
		fake.refund = async (_id, args) => {
			requestKey = args.idempotencyKey;
			entered.resolve();
			await finish.promise;
			return {
				providerOrderId: id,
				refundId: "native",
				state: "succeeded",
				amountMinor: 3000,
				raw: {},
			};
		};
		const response = admin("refund", refundBody(3000, "ours"));
		await entered.promise;
		try {
			gateway.order(id).operations.push(refunded("native", 0, { state: "failed", requestKey }));
			expect((await t.webhook({ type: "updated", orderId: id })).status).toBe(200);
		} finally {
			finish.resolve();
		}
		const answer = await response;
		fake.refund = send;
		return { ...order, answer };
	}

	it("records a direct success arriving after a stale keyed failure completed the command", async () => {
		const { t } = await lateDirectSuccess();
		const current = record(t);
		expect([
			current.refundedAmountMinor,
			refundableMinor(current),
			needsReconcile(current),
		]).toEqual([3000, 7000, false]);
	});

	it("answers and replays the saved result as the ledger now says it: success over failure", async () => {
		const { admin, answer } = await lateDirectSuccess();
		expect(answer.body).toMatchObject({ state: "succeeded", refundId: "native" });
		expect((await admin("refund", refundBody(3000, "ours"))).body).toMatchObject({
			state: "succeeded",
			operations: [
				expect.objectContaining({ id: "native", state: "succeeded", amountMinor: 3000 }),
			],
		});
	});

	it("updates the persisted void and its callback when a concurrent first dispatch is refused", async () => {
		const { t, gateway, fake, id, admin } = await paidOrder();
		const send = fake.refund.bind(fake);
		const entered = deferred();
		const finish = deferred();
		fake.refund = async (...args) => {
			entered.resolve();
			await finish.promise;
			return send(...args);
		};
		gateway.refundMode = "reject";
		const response = admin("refund", refundBody(3000, "ours"));
		await entered.promise;
		try {
			gateway.voidPayment(id);
			expect((await t.webhook({ type: "voided", orderId: id })).status).toBe(200);
			expect(t.orderRow().voidedAmountMinor).toBe(7000);
		} finally {
			finish.resolve();
		}
		await response;
		const current = record(t);
		expect([
			current.voidedAmountMinor,
			t.callbacksOf("onVoided").length,
			needsReconcile(current),
		]).toEqual([10000, 2, false]);
	});
});

describe("unknown refunds", () => {
	function refundRecord(t: Instance) {
		const [entry] = refundEntries(t.orderRow());
		if (!entry) throw new Error("no refund record");
		return entry;
	}

	/** A Moyasar-style refund the provider keeps reporting `unknown`. */
	async function unknownRefund(logs?: string[]) {
		const order = await paidOrder({
			capabilities: SINGLE_REFUND,
			...(logs
				? {
						instance: {
							auth: {
								logger: {
									level: "info" as const,
									log: (_level: string, message: string) => void logs.push(message),
								},
							},
						},
					}
				: {}),
		});
		order.gateway.refundIds = "moyasar";
		order.gateway.refundMode = "pending";
		const refundId = String((await order.admin("refund", refundBody(3000))).body.refundId);
		order.gateway.settleRefund(order.id, refundId, "unknown");
		await order.admin("reconcile");
		expect(refundRecord(order.t)).toMatchObject({
			state: "unknown",
			amountMinor: 3000,
			request: { reference: "r-1" },
		});
		return { ...order, refundId };
	}

	it("keeps an unknown refund reserved when findRefund reports the request absent", async () => {
		const logs: string[] = [];
		const { t, gateway, id, refundId, admin } = await unknownRefund(logs);
		// The provider has no record of the request under its key.
		gateway.order(id).refundKeys.delete(refundId);
		await admin("reconcile");
		expect(t.orderRow()).toMatchObject({ pendingRefundAmountMinor: 3000, refundedAmountMinor: 0 });
		expect(refundRecord(t)).toMatchObject({ state: "unknown" });
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
		expect(logs.some((message) => message.includes("stays unknown and reserved (absent)"))).toBe(
			true,
		);
	});

	it("releases an unknown refund once the provider reports it failed", async () => {
		const { t, gateway, id, refundId, admin } = await unknownRefund();
		gateway.settleRefund(id, refundId, "failed");
		await admin("reconcile");
		expect(t.orderRow()).toMatchObject({ pendingRefundAmountMinor: 0, refundedAmountMinor: 0 });
		expect(t.callbacksOf("onRefundFailed").map((c) => c.ctx.event)).toEqual([
			expect.objectContaining({ amountMinor: 3000 }),
		]);
	});

	it("settles an unknown refund that findRefund finds by its request key", async () => {
		const { t, fake, admin } = await unknownRefund();
		const find = fake.findRefund?.bind(fake);
		if (!find) throw new Error("fake provider has no findRefund");
		// The refund list still says unknown; the lookup by request key sees it succeeded.
		fake.findRefund = async (...args) => {
			const answer = await find(...args);
			return answer.status === "found"
				? { status: "found", operation: { ...answer.operation, state: "succeeded" } }
				: answer;
		};
		await admin("reconcile");
		expect(t.orderRow()).toMatchObject({ pendingRefundAmountMinor: 0, refundedAmountMinor: 3000 });
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	});

	it("keeps the refund unknown while findRefund is inconclusive", async () => {
		const { t, gateway, admin } = await unknownRefund();
		gateway.refundLookup = "inconclusive";
		await admin("reconcile");
		expect(t.orderRow().pendingRefundAmountMinor).toBe(3000);
		expect(refundRecord(t)).toMatchObject({ state: "unknown" });
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
	});

	it("leaves a record written without a request identity unknown for an operator, and says so", async () => {
		const logs: string[] = [];
		const { t, gateway, admin } = await unknownRefund(logs);
		const row = t.orderRow();
		const stored = JSON.parse(String(row.appliedOperations)) as {
			entries: Record<string, Record<string, unknown>>;
		};
		for (const entry of Object.values(stored.entries))
			if (entry.kind === "refunded") delete entry.request;
		row.appliedOperations = JSON.stringify(stored);
		const lookups = gateway.callsOf("findRefund").length;
		await admin("reconcile");
		expect(gateway.callsOf("findRefund")).toHaveLength(lookups);
		expect(t.orderRow().pendingRefundAmountMinor).toBe(3000);
		expect(refundRecord(t)).toMatchObject({ state: "unknown" });
		expect(logs.some((message) => message.includes("no recorded request identity"))).toBe(true);
	});

	it("reconciles an unknown refund by identity on a provider with findRefund alone", async () => {
		const { t, gateway, fake, id, admin } = await paidOrder({ without: ["fetchRefund"] });
		gateway.refundMode = "pending";
		const send = fake.refund.bind(fake);
		fake.refund = async (...args) => {
			const result = await send(...args);
			gateway.settleRefund(id, result.refundId, "unknown");
			throw new Error("response lost");
		};
		await admin("refund", refundBody(3000, "refund-1"));
		await t.webhook({ type: "updated", orderId: id });
		const [entry] = refundEntries(t.orderRow());
		expect(entry?.request?.key).toBeTruthy();
		fake.findRefund = async () => ({
			status: "found",
			operation: refunded(String(entry?.id), 3000),
		});
		await t.webhook({ type: "updated", orderId: id });
		expect(t.orderRow().refundedAmountMinor).toBe(3000);
	});
});

describe("failed refund replies", () => {
	it("settles a failed result with amount 0 as not applied, failing an open record once", async () => {
		const { t, gateway, fake, id, capture, admin } = await paidOrder();
		const refundId = `${capture}:refund`;
		// A refund the provider recorded without our identity, still open: reserved by a read.
		gateway.order(id).operations.push(refunded(refundId, 2000, { state: "pending" }));
		await admin("reconcile");
		expect(t.orderRow().pendingRefundAmountMinor).toBe(2000);
		fake.refund = async () => ({
			refundId,
			providerOrderId: id,
			amountMinor: 0,
			state: "failed",
			operations: [refunded(refundId, 0, { state: "failed" })],
			raw: {},
		});
		const res = await admin("refund", refundBody(3000));
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body).toMatchObject({ refundId, state: "failed", amountMinor: 3000 });
		expect(t.commands()).toEqual([expect.objectContaining({ state: "completed" })]);
		// The provider says that refund failed: what was reserved for it is released, once.
		expect(t.orderRow()).toMatchObject({ pendingRefundAmountMinor: 0, refundedAmountMinor: 0 });
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(1);
		expect(t.callbacksOf("onRefundFailed")[0]?.ctx.event).toMatchObject({ amountMinor: 2000 });
		expect((await admin("refund", refundBody(3000))).body).toEqual(res.body);
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(1);
	});

	it("keeps a failed result for another provider order pending", async () => {
		const { t, fake, admin } = await paidOrder();
		fake.refund = async () => ({
			refundId: "re_x",
			providerOrderId: "someone-else",
			amountMinor: 0,
			state: "failed",
			raw: {},
		});
		const res = await admin("refund", refundBody(3000));
		expect([res.status, res.body.code]).toEqual([409, "REFUND_OUTCOME_UNKNOWN"]);
		expect(t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
	});

	it("recognizes the adapter's affirmative zero-amount refund failure", async () => {
		const { t, fake, id, admin } = await paidOrder();
		fake.refund = async () => ({
			providerOrderId: id,
			refundId: "native-failure",
			state: "failed",
			amountMinor: 0,
			operations: [refunded("native-failure", 0, { state: "failed" })],
			raw: {},
		});
		const response = await admin("refund", refundBody(3000, "refund-1"));
		expect(response.body.code).not.toBe("REFUND_OUTCOME_UNKNOWN");
		expect(t.commands()).not.toContainEqual(expect.objectContaining({ state: "pending" }));
	});

	it("Moyasar's proof of failure while refunding completes the command as failed", async () => {
		const { api, t, admin } = await moyasarOrder();
		const body = refundBody(300, "r3-local");
		api.onRefund = () => {
			api.patch((invoice) => {
				invoice.status = "voided";
				const [payment] = invoice.payments as Array<Record<string, unknown>>;
				if (payment) payment.status = "voided";
			});
			throw new TypeError("response lost");
		};
		const failed = await admin("refund", body);
		expect(failed.status).toBe(200);
		expect(failed.body).toMatchObject({ state: "failed" });
		expect(t.commands()).toEqual([expect.objectContaining({ state: "completed" })]);
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
		expect((await admin("refund", body)).body).toEqual(failed.body);
	});

	it("accepts a failed direct reply at zero or the full amount; a split failure stays unknown", () => {
		const failed = {
			state: "failed" as const,
			providerOrderId: "payment",
			refundId: "native",
			raw: {},
		};
		expect(resultOperations({ ...failed, amountMinor: 3000 }, TARGET)).toHaveLength(1);
		expect(resultOperations({ ...failed, amountMinor: 0 }, TARGET)).toHaveLength(1);
		expect(resultOperations({ ...failed, amountMinor: 1000 }, TARGET)).toBeNull();
		const split = {
			...failed,
			amountMinor: 3000,
			operations: [
				{ id: "native", kind: "refunded" as const, amountMinor: 1000, currency: "SAR" as const },
				{ id: "native-2", kind: "refunded" as const, amountMinor: 2000, currency: "SAR" as const },
			],
		};
		// Each failed operation must itself report 0 or the whole request, so partial failures prove
		// nothing and the command stays reserved for later evidence.
		expect(resultOperations(split, TARGET)).toBeNull();
		expect(
			resultOperations({ ...split, operations: split.operations.slice(0, 1) }, TARGET),
		).toBeNull();
	});
});

describe("failure reports", () => {
	it("keeps a named hold when a zero failure explicitly names another request key", () => {
		const after = readInto(paidRow(claim("ours", 3000, "native")), [
			{ ...FAILED, requestKey: "other" },
		]);
		expect(refundableMinor(after)).toBe(7000);
		expect(readCommands(after.moneyCommands)[0]).toHaveProperty("awaiting");
	});

	it("retains an exact-key pending refund's 3000 beside an earlier 1000 failure report for its ID", () => {
		const row = {
			...write(paidRow(), refundFact("failed", 1000)),
			moneyCommands: JSON.stringify([claim("ours")]),
		};
		const after = readInto(row, [
			{ ...FAILED, amountMinor: 3000, state: "pending", requestKey: "ours" },
		]);
		// The command completes in the same write that books the operation it names.
		expect(readCommands(after.moneyCommands)[0]).toMatchObject({
			state: "completed",
			result: { refundId: "native", state: "pending" },
		});
		expect(after.pendingRefundAmountMinor).toBe(3000);
		expect(refundableMinor(after)).toBe(7000);
	});

	it("keeps an open refund when a later zero failure names a different request key", () => {
		const open = readInto(paidRow(claim("ours")), [
			{ ...FAILED, amountMinor: 3000, state: "pending", requestKey: "ours" },
		]);
		expect(open.pendingRefundAmountMinor).toBe(3000);
		const after = readInto(open, [{ ...FAILED, requestKey: "other" }]);
		expect(after.pendingRefundAmountMinor).toBe(3000);
		expect(refundableMinor(after)).toBe(7000);
	});

	it("keeps an attributed anonymous pending refund when a failure explicitly names somebody else", () => {
		const current = write(paidRow(claim("ours", 3000, "native")), refundFact("pending", 3000));
		expect(readCommands(current.moneyCommands)[0]).not.toHaveProperty("awaiting");
		const entry = refundEntries(current)[0];
		expect(entry?.request?.key).toBe("ours");
		const after = write(current, refundFact("failed", 0, { requestKey: "other" }));
		expect(refundableMinor(after)).toBe(7000);
	});

	it("does not combine an anonymous zero and a wrong-size keyed failure into proof for a hold", () => {
		const after = write(
			paidRow(claim("ours", 3000, "native")),
			refundFact("failed", 0),
			refundFact("failed", 1000, { requestKey: "ours" }),
		);
		expect(refundableMinor(after)).toBe(7000);
	});

	it("tests terminal payment evidence against the method reported in this same write", () => {
		const current = { ...paidRow(claim("ours", 3000, "native")), refundable: false };
		const after = write(current, { kind: "details", refundable: true }, refundFact("failed", 0));
		expect(after.refundable).toBe(true);
		expect(refundableMinor(after)).toBe(7000);
	});

	it("releases a hold on one report that carries both the amount and the key", () => {
		const after = write(
			paidRow(claim("ours", 3000, "native")),
			refundFact("failed", 0),
			refundFact("failed", 3000, { requestKey: "ours" }),
		);
		expect(refundableMinor(after)).toBe(10000);
	});

	it("retains unaccounted money when a terminal read reports only part of an identified open refund", () => {
		const start = write(
			paidRow(claim("ours")),
			refundFact("pending", 3000, { requestKey: "ours" }),
		);
		const partial = write(start, refundFact("succeeded", 1000, { requestKey: "ours" }));
		const full = write(partial, refundFact("succeeded", 3000, { requestKey: "ours" }));
		expect(refundableMinor(full)).toBe(7000);
		expect(refundableMinor(partial)).toBe(7000);
	});

	it("keeps the order scheduled until a failure releases the rest, announced once", () => {
		const start = write(
			paidRow(claim("ours")),
			refundFact("pending", 3000, { requestKey: "ours" }),
		);
		const partial = write(start, refundFact("succeeded", 1000, { requestKey: "ours" }));
		expect([partial.pendingRefundAmountMinor, needsReconcile(partial)]).toEqual([2000, true]);
		const released = write(partial, refundFact("failed", 0, { requestKey: "ours" }));
		expect([
			released.refundedAmountMinor,
			released.pendingRefundAmountMinor,
			refundableMinor(released),
			needsReconcile(released),
		]).toEqual([1000, 0, 9000, false]);
		const announced = readCallbacks(released.callbacks)
			.owed.filter((c) => c.type === "refundFailed")
			.map((c) => ("amountMinor" in c ? c.amountMinor : undefined));
		expect(announced).toEqual([2000]);
		expect(write(released, refundFact("failed", 0, { requestKey: "ours" }))).toEqual(released);
	});

	it("books a known full void when the refund failure arrives alone", () => {
		const open = write(paidRow(), refundFact("pending", 3000));
		const partlyVoided = write(open, { kind: "voided", id: "v", amountMinor: 10000 });
		expect(partlyVoided).toMatchObject({ voidedAmountMinor: 7000, status: "voided" });
		expect(refundableMinor(partlyVoided)).toBe(0);
		const after = write(partlyVoided, refundFact("failed", 0));
		expect(needsReconcile(after)).toBe(false);
		expect(after.voidedAmountMinor).toBe(10000);
		expect(refundableMinor(after)).toBe(0);
	});

	it("a failure that cannot settle the original open amount does not clear its reserve", async () => {
		const { t, gateway, id, admin } = await paidOrder();
		const ops = gateway.order(id).operations;
		ops.push(
			refunded("other", 8000, { state: "pending" }),
			refunded("x", 3000, { state: "pending" }),
		);
		expect((await admin("reconcile")).status).toBe(409);
		ops.splice(
			-2,
			2,
			refunded("other", 8000, { state: "failed" }),
			refunded("x", 100, { state: "failed" }),
		);
		await admin("reconcile");
		expect(!!t.ledger().discrepancy || refundableMinor(record(t)) <= 7000).toBe(true);
	});

	it("a definitive refund failure explains a list-only success, never one the refund's own read reported", async () => {
		for (const source of ["list", "detail"] as const) {
			const { t, gateway, id, admin } = await paidOrder();
			const ops = gateway.order(id).operations;
			ops.push(refunded("x", 11000));
			// A list entry alone, or the refund's own read as well (a trigger names it).
			if (source === "list") await admin("reconcile");
			else await t.webhook({ type: "refund", orderId: id, refundId: "x" });
			const success = { state: "succeeded", amountMinor: 11000 };
			expect(t.ledger().discrepancy?.refundEvidence?.x, source).toEqual(
				source === "list" ? { list: success } : { detail: success, list: success },
			);
			ops[ops.length - 1] = refunded("x", 0, { state: "failed" });
			await admin("reconcile");
			await admin("reconcile");
			expect(Boolean(t.ledger().discrepancy), source).toBe(source === "detail");
		}
	});

	it("only zero or a whole request can rebut list-only success, and neither can rebut detail success", () => {
		for (const amount of [0, 100, 500, 2500, 3000]) {
			const failed = refunded("partial", amount, { state: "failed" });
			const success = {
				state: "succeeded" as const,
				amountMinor: 500,
				open: { state: "pending" as const, amountMinor: 3000 },
			};
			expect(readCoversRefund(failed, { list: success })).toBe(amount === 0 || amount === 3000);
			expect(readCoversRefund(failed, { detail: success })).toBe(false);
		}
	});
});

describe("inline lookups on reads", () => {
	/** A captured Tap order whose 2.00 refund Tap created, with the reply lost. */
	async function lostTapReply() {
		const { api, t, id, admin } = await tapOrder({ ref: "gccpay-fx-1" });
		let reference: Record<string, unknown> = {};
		api.onRefund = (body) => {
			reference = body.reference as Record<string, unknown>;
			throw new Error("lost reply");
		};
		await admin("refund", refundBody(200, "round28"));
		expect(t.commands()[0]?.state).toBe("pending");
		const native = api.refundOnProvider(2, reference);
		const lookup = vi.spyOn(api.provider, "findRefund");
		const get = vi.spyOn(api.provider.client, "retrieveCharge");
		const list = vi.spyOn(api.provider.client, "listRefunds");
		const detail = vi.spyOn(api.provider.client, "retrieveRefund");
		const create = vi.spyOn(api.provider.client, "createRefund");
		return {
			api,
			t,
			native,
			lookup,
			detail,
			refresh: () => refresh(t, id),
			command: () => t.commands()[0],
			counts: () => [lookup, get, list, detail, create].map((spy) => spy.mock.calls.length),
		};
	}

	it.each([
		"refresh",
		"charge webhook",
		"refund webhook",
	] as const)("measures the inline lookup for one pending command on %s", async (path) => {
		const x = await lostTapReply();
		const response =
			path === "refresh"
				? await x.refresh()
				: await x.t.http(
						"POST",
						"/gcc-payments/webhooks/tap",
						x.api.webhook(path === "charge webhook" ? "charge-captured-sar" : "refund-sar"),
					);
		expect(response.status).toBe(200);
		expect(x.command()?.state).toBe("completed");
		expect(x.counts()).toEqual([1, 2, 2, path === "refund webhook" ? 3 : 1, 0]);
	});

	it("runs the confirming lookup on a newly visible failed refund before leaving its command reserved", async () => {
		const x = await lostTapReply();
		x.native.status = "FAILED";
		expect((await x.refresh()).status).toBe(200);
		expect.soft(x.lookup).toHaveBeenCalledTimes(1);
		expect(x.command()?.state).toBe("completed");
	});

	it("repeats one lookup on each refresh while an observed live key remains unconfirmed", async () => {
		const x = await lostTapReply();
		x.detail.mockRejectedValue(new Error("detail unavailable"));
		for (let pass = 1; pass <= 2; pass++) {
			expect((await x.refresh()).status).toBe(200);
			expect(x.command()?.state).toBe("pending");
			expect(x.counts()).toEqual([pass, 2 * pass, 2 * pass, pass, 0]);
		}
	});

	it("keeps a command pending when its lookup is inconclusive on opposite final states at the same amount", async () => {
		const x = await lostTapReply();
		x.detail.mockImplementation(
			async () =>
				({ ...refundFixture("refund-get-sar"), ...x.native, status: "FAILED" }) as TapRefund,
		);
		expect((await x.refresh()).status).toBe(200);
		expect(x.lookup).toHaveBeenCalledTimes(1);
		const answer: PaymentRefundLookup | undefined = await x.lookup.mock.results[0]?.value;
		expect(answer?.status).toBe("inconclusive");
		expect(answer?.order?.operations?.find((op) => op.id === x.native.id)?.disputed).toBe(true);
		expect(x.command()?.state).toBe("pending");
	});

	it("confirms a sibling on a lookup attachment when discovery independently reads its own record", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const owner = { ...refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };
		const sibling = { ...owner, id: "re_review_sibling", reference: { idempotent: "another" } };
		const idempotencyKey = owner.reference?.idempotent;
		if (!idempotencyKey) throw new Error("fixture lacks request key");
		const { provider, detail } = tapReads({
			entries: [owner, { ...sibling, status: "PENDING" }],
			rows: [owner, sibling],
		});
		const result = await provider.findRefund(
			charge.id,
			{ idempotencyKey, currency: "SAR", amountMinor: 100 },
			m.silentContext(),
		);
		expect(result.status).toBe("found");
		expect(detail.mock.calls.map((call) => call[0]).sort()).toEqual([owner.id, sibling.id].sort());
		const other = result.order?.operations?.find((op) => op.id === sibling.id);
		expect(other?.requestKey).toBe(sibling.reference.idempotent);
		expect(other?.requestKeyAttribution ?? "confirmed").toBe("confirmed");
	});

	it("looks up an observed failure during refresh and releases the dispatch once the lookup confirms failure", async () => {
		const x = await lostRefundCommand({
			capabilities: KEYED,
			paidMinor: 900,
			lookup: "inconclusive",
		});
		const failed = x.receipt("failed", 0, { state: "failed", attribution: "observed" });
		const lookup = vi.spyOn(x.fake, "findRefund").mockResolvedValue({
			status: "found",
			operation: { ...failed, requestKeyAttribution: "confirmed" },
		});
		await refresh(x.t, x.id);
		expect(lookup).toHaveBeenCalledTimes(1);
		expect(x.t.commands()[0]?.state).toBe("completed");
		expect(x.t.orderRow().refundedAmountMinor).toBe(0);
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
	});
});
