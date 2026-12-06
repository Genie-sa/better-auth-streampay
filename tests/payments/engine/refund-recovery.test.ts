import { afterEach, describe, expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import type {
	PaymentMoneyOperation,
	PaymentOrderState,
	PaymentRefundLookup,
} from "../../../src/payments/core/types";
import { readCallbacks, readCommands } from "../../../src/payments/plugins/journals";
import { type OrderFact, refundableMinor } from "../../../src/payments/plugins/order";
import {
	findRefundByIdentity,
	lookupRefundCommand,
} from "../../../src/payments/plugins/refund-command";
import { needsReconcile } from "../../../src/payments/plugins/schedule";
import type { TapRefund } from "../../../src/payments/providers/tap/types";
import {
	adapterInstance,
	captureConflict,
	capturedRow,
	deferred,
	type Instance,
	type LostRefundOptions,
	lostRefundCommand,
	makeInstance,
	type PaidOrder,
	paidOrder,
	refundClaim,
	refundEntries,
	refundOp,
	sar,
	silentLogger,
	writeFacts,
} from "../_harness";
import { moyasarOrder } from "../_moyasar-api";
import { tapOrder } from "../_tap-api";
import * as m from "../providers/moyasar/helpers";
import { refundFixture } from "../providers/tap/helpers";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REPLAYABLE = { replayableRefundWindowMs: DAY };
const SINGLE_REFUND = { multipleRefunds: false };
const KEYED = { refundsCarryRequestKey: true };

afterEach(() => {
	vi.useRealTimers();
});

function refundBody(minor: number, merchantRefundId = "r-1") {
	return { merchantRefundId, totalAmount: sar(minor) };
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

function due(t: Instance) {
	t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
}

function bookedOrDue(t: Instance, minor: number) {
	const row = t.orderRow();
	return row.refundedAmountMinor === minor || !!row.nextReconcileAt;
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

/** A Tap order whose first refund of `body` never answered; the refund POST keeps failing. */
async function lostTapRefund(body: ReturnType<typeof refundBody>) {
	const order = await tapOrder();
	order.api.onRefund = () => {
		throw new TypeError("response lost");
	};
	const lost = await order.admin("refund", body);
	if (lost.body.code !== "REFUND_OUTCOME_UNKNOWN")
		throw new Error(`refund answered ${lost.status}`);
	return { ...order, lost };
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

function refundFact(
	state: "succeeded" | "pending" | "failed",
	amountMinor: number,
	identity: { requestKey?: string; reference?: string } = {},
): OrderFact {
	return { kind: "refund", currency: "SAR", state, id: "native", amountMinor, ...identity };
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
			operation: refundOp(String(accepted.body.refundId), 3000, {
				requestKey: request.idempotencyKey,
			}),
		});
		await admin("reconcile");
		expect(t.orderRow().refundedAmountMinor).toBe(3000);
	});
});

describe("refunds named by a webhook or read", () => {
	it("reads the named ID when the list still holds a terminal failure under it", async () => {
		const { t, gateway, fake, id, admin } = await paidOrder();
		gateway
			.order(id)
			.operations.push(refundOp("native", 1000, { state: "failed", reference: "older" }));
		await t.webhook({ type: "updated", orderId: id });
		gateway.refundMode = "dropped";
		gateway.refundLookup = "inconclusive";
		const lost = await admin("refund", refundBody(3000, "current"));
		expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		t.ageCommands();
		fake.fetchRefund = async () => refundOp("native", 3000, { reference: "current" });
		const response = await admin("resolve-command", {
			commandId: lost.body.commandId,
			refundId: "native",
			outcome: "applied",
		});
		expect(response.status).toBe(200);
		// The detail's success contradicts the list's failure, so the refund stays frozen until decided.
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
		x.gateway.order(x.id).operations.push(refundOp("re_dash", 3000));
		await x.admin("reconcile");
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
		expect(x.t.commands()[0]).toMatchObject({ state: "pending" });
		const early = await x.retry();
		expect([early.status, early.body.code]).toEqual([409, "REFUND_OUTCOME_UNKNOWN"]);
		// Past the grace, re-sending could refund twice on this provider, so only an operator can decide.
		x.t.ageCommands();
		const late = await x.retry();
		expect(late.status).toBe(409);
		expect(String(late.body.message)).toMatch(/operator/);
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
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
		gateway.order(id).operations.push(refundOp("dashboard", 3000));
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

	it("dispatches the same Tap refund key on recovery and performs only reads on operator resolution", async () => {
		const body = refundBody(200, "key-test");
		const { api, t, admin, lost } = await lostTapRefund(body);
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
		// So does the balance read before the re-send, which would otherwise settle the command.
		x.gateway.snapshotOverrides.push((s) => ({
			...s,
			refundedAmountMinor: 0,
			operations: s.operations?.filter((o) => o.kind !== "refunded") ?? [],
		}));
		const retry = await x.retry();
		expect(retry.status, JSON.stringify(retry.body)).toBe(200);
		expect(x.gateway.callsOf("refund")).toHaveLength(2);
		expect(x.gateway.callsOf("findRefund")).toHaveLength(1);
		expect(x.gateway.order(x.id).operations.filter((o) => o.kind === "refunded")).toHaveLength(1);
		expect(x.t.orderRow().refundedAmountMinor).toBe(3000);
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

	it("never releases a command the provider reports absent; an operator resolves it", async () => {
		const x = await lostRefund({ age: false });
		expect((await x.t.sweep()).commands.unresolved).toBe(1);
		x.t.ageCommands(x.ref, 30 * DAY);
		due(x.t);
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

	it("preserves an independently valid order carried by a discrepant identity lookup", async () => {
		const x = await lostRefund({ refundMinor: 200, age: false });
		x.gateway.order(x.id).operations.push(refundOp("sibling", 300));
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

	it("a refund lookup derived from a foreign checkout cannot establish a match or absence", async () => {
		const order = await paidOrder();
		const operation = refundOp("receipt", 125, { requestKey: "local-refund" });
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
					order.t.record(),
				)
			).kind;
		expect([await read(), await read()]).toEqual(["inconclusive", "inconclusive"]);
	});
});

describe("re-sending a lost refund", () => {
	it.each([
		["replays the identical request inside the provider's idempotency window", true],
	])("%s", async (_title, without) => {
		const x = await lostRefund({
			capabilities: REPLAYABLE,
			...(without ? { without: ["findRefund" as const] } : {}),
		});
		expect((await x.retry()).status).toBe(200);
		const [first, second] = x.gateway.callsOf("refund").map((call) => call.args[1]);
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
		x.gateway.order(x.id).operations.push(refundOp("external", 6000));
		await x.t.webhook({ type: "updated", orderId: x.id });
		expect(x.t.orderRow().refundedAmountMinor).toBe(6000);
		const retry = await x.retry();
		expect([retry.status, retry.body.code]).toEqual([409, "REFUND_OUTCOME_UNKNOWN"]);
		expect(String(retry.body.message)).toMatch(/no longer supports/);
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
		expect(x.t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
		due(x.t);
		expect((await x.t.sweep()).commands).toMatchObject({ unresolved: 1 });
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
	});

	it.each([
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
		const body = refundBody(200, "retry");
		const { api, t, admin } = await lostTapRefund(body);
		api.refundOnProvider(9, { merchant: "dashboard" });
		t.ageCommands();
		const offset = api.requests.length;
		api.onRefund = () => api.json({ errors: [{ code: "1202", description: "Rejected" }] }, 400);
		await admin("refund", body);
		const paths = api.requests.slice(offset).map((r) => r.path);
		expect(paths).toContain("/v2/refunds/list");
		expect(paths).not.toContain("/v2/refunds");
	});

	it("verifying a Tap retry with an older complete snapshot cannot erase a sibling the lookup saw", async () => {
		const body = refundBody(200, "r13");
		const { api, t, admin } = await lostTapRefund(body);
		t.ageCommands();
		api.refundOnProvider(3, { merchant: "dashboard" });
		// The lookup sees the dashboard refund; the next pair of reads is an older coherent prefix.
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
		// A Tap search never proves the order complete, so the balance check reads the order again.
		expect(listReads).toBe(2);
		expect((await admin("reconcile")).status).toBe(200);
		expect(listReads).toBeGreaterThanOrEqual(3);
		expect(bookedOrDue(t, 500)).toBe(true);
	});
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
			// Another gross capture: the adapter throws a capture conflict before rereading the invoice.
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
		expect(row.pendingRefundAmountMinor ?? 0).toBe(0);
		const view = (await t.admin(invoice.id)).body as {
			discrepancy?: { captures?: Record<string, { refundFloorMinor: number }> } | null;
		};
		// The capture conflict still stands, and its floor counts the refund once.
		expect(view.discrepancy?.captures?.[payment.id]?.refundFloorMinor).toBe(100);
		expect(t.ledger().discrepancy?.captures?.[payment.id]).toBeDefined();
		expect(t.callbacksOf("onRefunded")).toHaveLength(1);
		expect(refundCalls()).toHaveLength(1);
		expect(row.capturedAmountMinor).toBeLessThanOrEqual(gross);
		expect(http.pending()).toEqual([]);
	});

	it.each([
		["returns the refund already settled by an uncertain reply's attached order", false],
	])("%s", async (_title, throws) => {
		const x = await paidOrder({ paidMinor: 500 });
		vi.spyOn(x.fake, "refund").mockImplementation(async (id, args) => {
			const order = withRefund(x, refundOp("receipt", 125, { requestKey: args.idempotencyKey }));
			if (throws) throw new PaymentProviderError("fake", "follow-up read failed", { order });
			return {
				providerOrderId: id,
				refundId: "receipt",
				amountMinor: 125,
				state: "unknown",
				raw: {},
				order,
			};
		});
		const body = refundBody(125, "attached");
		const result = await x.admin("refund", body);
		expect(x.t.commands().map((c) => c.state)).toEqual(["completed"]);
		expect(x.t.orderRow().refundedAmountMinor).toBe(125);
		const retry = await x.admin("refund", body);
		expect([result.status, retry.status, result.body.refundId]).toEqual([200, 200, "receipt"]);
	});

	it("a refund reply with opposite finals answers the refund state it booked", async () => {
		const x = await paidOrder({ paidMinor: 500 });
		vi.spyOn(x.fake, "refund").mockImplementation(async (id, args) => ({
			providerOrderId: id,
			refundId: "receipt",
			state: "succeeded",
			amountMinor: 125,
			raw: {},
			operations: [refundOp("receipt", 125, { requestKey: args.idempotencyKey })],
			order: withRefund(
				x,
				refundOp("receipt", 125, { state: "failed", requestKey: args.idempotencyKey }),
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

	it("returns the saved refund when the sweep wins a failed inline lookup", async () => {
		const x = await paidOrder({ paidMinor: 500 });
		const native = refundOp("native", 100);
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
		const second = await admin("refund", refundBody(4000, "r-2"));
		expect(second.status).toBe(200);
		expect(second.body.refundId).not.toBe(refundId);
		expect(t.orderRow().pendingRefundAmountMinor).toBe(4000);
		finish.resolve();
		await stale;
		expect(t.orderRow().pendingRefundAmountMinor).toBe(4000);
	});

	it("records a direct success arriving after a stale keyed failure completed the command", async () => {
		const { t, gateway, fake, id, admin } = await paidOrder();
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
			gateway.order(id).operations.push(refundOp("native", 0, { state: "failed", requestKey }));
			expect((await t.webhook({ type: "updated", orderId: id })).status).toBe(200);
		} finally {
			finish.resolve();
		}
		const answer = await response;
		fake.refund = send;
		const current = t.record();
		expect([
			current.refundedAmountMinor,
			refundableMinor(current),
			needsReconcile(current),
		]).toEqual([3000, 7000, false]);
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
		const current = t.record();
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
});

describe("failed refund replies", () => {
	it("settles a failed result with amount 0 as not applied, failing an open record once", async () => {
		const { t, gateway, fake, id, capture, admin } = await paidOrder();
		const refundId = `${capture}:refund`;
		// A refund the provider recorded without our identity, still open: reserved by a read.
		gateway.order(id).operations.push(refundOp(refundId, 2000, { state: "pending" }));
		await admin("reconcile");
		expect(t.orderRow().pendingRefundAmountMinor).toBe(2000);
		fake.refund = async () => ({
			refundId,
			providerOrderId: id,
			amountMinor: 0,
			state: "failed",
			operations: [refundOp(refundId, 0, { state: "failed" })],
			raw: {},
		});
		const res = await admin("refund", refundBody(3000));
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body).toMatchObject({ refundId, state: "failed", amountMinor: 3000 });
		expect(t.commands()).toEqual([expect.objectContaining({ state: "completed" })]);
		expect(t.orderRow()).toMatchObject({ pendingRefundAmountMinor: 0, refundedAmountMinor: 0 });
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(1);
		expect(t.callbacksOf("onRefundFailed")[0]?.ctx.event).toMatchObject({ amountMinor: 2000 });
		expect((await admin("refund", refundBody(3000))).body).toEqual(res.body);
		expect(t.callbacksOf("onRefundFailed")).toHaveLength(1);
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
});

describe("failure reports", () => {
	const OURS = refundClaim("ours");
	const HOLD = refundClaim("ours", 3000, "native");
	const keyed = (state: "succeeded" | "pending" | "failed", amountMinor: number) =>
		refundFact(state, amountMinor, { requestKey: "ours" });
	const partlySettled = () =>
		writeFacts(
			writeFacts(capturedRow("payment", OURS), keyed("pending", 3000)),
			keyed("succeeded", 1000),
		);

	it("keeps an attributed anonymous pending refund when a failure explicitly names somebody else", () => {
		const current = writeFacts(capturedRow("payment", HOLD), refundFact("pending", 3000));
		expect(readCommands(current.moneyCommands)[0]).not.toHaveProperty("awaiting");
		const entry = refundEntries(current)[0];
		expect(entry?.request?.key).toBe("ours");
		const after = writeFacts(current, refundFact("failed", 0, { requestKey: "other" }));
		expect(refundableMinor(after)).toBe(7000);
	});

	it("does not combine an anonymous zero and a wrong-size keyed failure into proof for a hold", () => {
		const after = writeFacts(
			capturedRow("payment", HOLD),
			refundFact("failed", 0),
			keyed("failed", 1000),
		);
		expect(refundableMinor(after)).toBe(7000);
	});

	it("releases a hold on one report that carries both the amount and the key", () => {
		const after = writeFacts(
			capturedRow("payment", HOLD),
			refundFact("failed", 0),
			keyed("failed", 3000),
		);
		expect(refundableMinor(after)).toBe(10000);
	});

	it("retains unaccounted money when a terminal read reports only part of an identified open refund", () => {
		const partial = partlySettled();
		expect(refundableMinor(partial)).toBe(7000);
		expect(refundableMinor(writeFacts(partial, keyed("succeeded", 3000)))).toBe(7000);
	});

	it("keeps the order scheduled until a failure releases the rest, announced once", () => {
		const partial = partlySettled();
		expect([partial.pendingRefundAmountMinor, needsReconcile(partial)]).toEqual([2000, true]);
		const released = writeFacts(partial, keyed("failed", 0));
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
		expect(writeFacts(released, keyed("failed", 0))).toEqual(released);
	});

	it("a definitive refund failure explains a list-only success, never one the refund's own read reported", async () => {
		for (const source of ["list", "detail"] as const) {
			const { t, gateway, id, admin } = await paidOrder();
			const ops = gateway.order(id).operations;
			ops.push(refundOp("x", 11000));
			// A list entry alone, or the refund's own read as well (a trigger names it).
			if (source === "list") await admin("reconcile");
			else await t.webhook({ type: "refund", orderId: id, refundId: "x" });
			const success = { state: "succeeded", amountMinor: 11000 };
			expect(t.ledger().discrepancy?.refundEvidence?.x, source).toEqual(
				source === "list" ? { list: success } : { detail: success, list: success },
			);
			ops[ops.length - 1] = refundOp("x", 0, { state: "failed" });
			await admin("reconcile");
			await admin("reconcile");
			expect(Boolean(t.ledger().discrepancy), source).toBe(source === "detail");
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
			refresh: () => t.refresh(id),
			command: () => t.commands()[0],
			counts: () => [lookup, get, list, detail, create].map((spy) => spy.mock.calls.length),
		};
	}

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
		await x.t.refresh(x.id);
		expect(lookup).toHaveBeenCalledTimes(1);
		expect(x.t.commands()[0]?.state).toBe("completed");
		expect(x.t.orderRow().refundedAmountMinor).toBe(0);
		expect(x.gateway.callsOf("refund")).toHaveLength(1);
	});
});
