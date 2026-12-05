import { afterEach, describe, expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import { moneyParseMessage, parseAmount } from "../../../src/payments/core/money";
import type { PaymentMoneyOperation, PaymentRefundArgs } from "../../../src/payments/core/types";
import {
	commandInputHash,
	deriveIdempotencyKey,
} from "../../../src/payments/plugins/command-input";
import {
	dispatchMayBeActive,
	IN_FLIGHT_GRACE_MS,
	type PendingCommand,
} from "../../../src/payments/plugins/journals";
import { DISPATCH_LEASE_MS } from "../../../src/payments/plugins/money-command";
import {
	deferred,
	lostRefundCommand,
	makeInstance,
	type PaidOrder,
	type PaidOrderOptions,
	paidOrder,
	sar,
	settledCheckout,
} from "../_harness";

const DAY = 24 * 3_600_000;

afterEach(() => {
	vi.useRealTimers();
});

function refund(
	order: Pick<PaidOrder, "admin">,
	amount: number | string,
	merchantRefundId: string,
) {
	return order.admin("refund", { totalAmount: sar(amount), merchantRefundId });
}

/** Holds the next refund call open until `release`; it then answers as the provider would. */
function holdRefund(order: PaidOrder) {
	const entered = deferred();
	const release = deferred();
	const send = order.fake.refund.bind(order.fake);
	vi.spyOn(order.fake, "refund").mockImplementationOnce(async (...args) => {
		entered.resolve();
		await release.promise;
		return send(...args);
	});
	return { entered: entered.promise, release: release.resolve };
}

describe("issuing a refund", () => {
	it("refunds, replays a retry without a second provider call, and notifies once", async () => {
		const o = await paidOrder();
		const first = await refund(o, "100.00", "r-1");
		expect(first.status).toBe(200);
		expect(first.body).toMatchObject({ amountMinor: 10000, state: "succeeded" });
		expect((await refund(o, "100.00", "r-1")).body).toEqual(first.body);
		expect(o.gateway.callsOf("refund")).toHaveLength(1);
		expect(o.t.orderRow()).toMatchObject({
			status: "fully_refunded",
			refundedAmountMinor: 10000,
			pendingRefundAmountMinor: 0,
		});
		expect(o.t.callbacksOf("onRefunded")).toHaveLength(1);
		const args = o.gateway.callsOf("refund")[0]?.args[1] as PaymentRefundArgs;
		expect(args.idempotencyKey).toMatch(/^gccp-[0-9a-f]{48}$/);
	});

	it("is admin-only", async () => {
		const { t, id } = await paidOrder();
		const res = await t.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
			body: { totalAmount: sar("1.00"), merchantRefundId: "x" },
			headers: t.user,
		});
		expect([res.status, res.body.code]).toEqual([403, "ADMIN_FORBIDDEN"]);
	});

	it("refuses more than the refundable balance", async () => {
		const o = await paidOrder();
		await refund(o, "60.00", "r-a");
		const over = await refund(o, "50.00", "r-b");
		expect([over.status, over.body.code]).toEqual([400, "REFUND_EXCEEDS_CAPTURED"]);
	});

	it("lets a Moyasar-style partial refund use up the single-refund allowance", async () => {
		const o = await paidOrder({ capabilities: { multipleRefunds: false } });
		o.gateway.refundIds = "moyasar";
		const partial = await refund(o, "30.00", "r-1");
		expect(partial.body).toMatchObject({ refundId: "pay_ord_1:refund", state: "succeeded" });
		const second = await refund(o, "10.00", "r-2");
		expect([second.status, second.body.code]).toEqual([400, "REFUND_LIMIT_REACHED"]);
		expect(o.gateway.callsOf("refund")).toHaveLength(1);
	});

	it("maps a definitive provider refusal to REFUND_FAILED and frees the reference", async () => {
		const o = await paidOrder();
		o.gateway.rejectsRepeatedRefundAmount = true;
		expect((await refund(o, "20.00", "r-1")).status).toBe(200);
		const repeat = await refund(o, "20.00", "r-2");
		expect([repeat.status, repeat.body.code]).toEqual([502, "REFUND_FAILED"]);
		expect((await refund(o, "20.01", "r-2")).status).toBe(200);
	});

	it("respects non-refundable and full-refund-only methods", async () => {
		const o = await paidOrder();
		o.gateway.order(o.id).partialRefundable = false;
		await o.admin("reconcile");
		expect((await refund(o, "10.00", "r-p")).body.code).toBe("REFUND_NOT_SUPPORTED_FOR_METHOD");
		o.gateway.order(o.id).refundable = false;
		await o.admin("reconcile");
		expect((await refund(o, "100.00", "r-f")).body.code).toBe("REFUND_NOT_SUPPORTED_FOR_METHOD");
		expect(o.gateway.callsOf("refund")).toHaveLength(0);
	});

	it("replays a completed refund while the provider is unreachable", async () => {
		const o = await paidOrder();
		const original = await refund(o, "30.00", "refund-1");
		expect(original.status).toBe(200);
		o.gateway.fetchFailure = new Error("offline");
		const replay = await refund(o, "30.00", "refund-1");
		expect(replay.status).toBe(200);
		expect(replay.body).toEqual(original.body);
	});

	it("refuses a malformed amount without quoting it", async () => {
		const { admin } = await paidOrder();
		for (const amount of ["9.9.9e981bdc", "1.23456", "99999999999999999999.99"]) {
			const res = await admin("refund", { totalAmount: sar(amount) });
			expect(res.status, amount).toBe(400);
			expect(JSON.stringify(res.body), amount).not.toContain(amount);
		}
		for (const [money, code] of [
			[{ amount: "secret-token-1", currency: "SAR" }, "INVALID_FORMAT"],
			[{ amount: "1.234", currency: "SAR" }, "TOO_MANY_DECIMALS"],
			[{ amount: "99999999999999999999.99", currency: "SAR" }, "AMOUNT_TOO_LARGE"],
			[{ amount: "1.00", currency: "https://private.example/x" }, "UNKNOWN_CURRENCY"],
		] as const) {
			const message = moneyParseMessage(code);
			expect(() => parseAmount(money)).toThrow(expect.objectContaining({ message }));
			expect(message).not.toContain(money.amount);
			expect(message).not.toContain("private.example");
		}
	});

	it("reports throttling as PROVIDER_RATE_LIMITED and frees the reference", async () => {
		const o = await paidOrder();
		o.gateway.rejectsRepeatedRefundAmount = true;
		o.gateway.refundMode = "rateLimited";
		const limited = await refund(o, "30.00", "r-1");
		expect([limited.status, limited.body.code]).toEqual([429, "PROVIDER_RATE_LIMITED"]);
		expect(o.t.commands()).toHaveLength(0);
		o.gateway.refundMode = "succeeded";
		expect((await refund(o, "30.00", "r-1")).status).toBe(200);
	});
});

describe("a command's identity binds its target, body and key", () => {
	it("derives a different provider key for the same reference and body on another target", () => {
		const body = { merchantRefundId: "common", totalAmount: sar("2.00") };
		const keyFor = (providerOrderId: string) =>
			deriveIdempotencyKey("refund", "ref", commandInputHash({ ...body, providerOrderId }));
		expect(keyFor("ord_a")).not.toBe(keyFor("ord_b"));
	});

	it("one reference on two orders is two refunds, each answering for itself", async () => {
		const t = await makeInstance();
		const a = (await settledCheckout(t, { orderReferenceId: "p4-a" })).providerOrderId;
		const b = (await settledCheckout(t, { orderReferenceId: "p4-b" })).providerOrderId;
		const body = { totalAmount: sar("20.00"), merchantRefundId: "common" };
		const one = await t.admin(a, "refund", body);
		const two = await t.admin(b, "refund", body);
		expect([one.status, two.status]).toEqual([200, 200]);
		expect(two.body).toMatchObject({ providerOrderId: b });
		expect(two.body.refundId).not.toBe(one.body.refundId);
		const keys = t.gateway
			.callsOf("refund")
			.map((call) => (call.args[1] as PaymentRefundArgs).idempotencyKey);
		expect(new Set(keys).size).toBe(2);
	});

	it("refuses a reference already used with another body or another target", async () => {
		const o = await paidOrder();
		expect((await refund(o, "20.00", "r-1")).status).toBe(200);
		const changed = await refund(o, "25.00", "r-1");
		expect([changed.status, changed.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
		// A pending entry recorded for another provider order never answers for this one.
		o.gateway.refundMode = "dropped";
		await refund(o, "10.00", "r-2");
		const row = o.t.orderRow();
		row.moneyCommands = JSON.stringify(
			(JSON.parse(String(row.moneyCommands)) as Array<Record<string, unknown>>).map((entry) =>
				entry.state === "pending" ? { ...entry, providerOrderId: "ord_elsewhere" } : entry,
			),
		);
		const retargeted = await refund(o, "10.00", "r-2");
		expect([retargeted.status, retargeted.body.code]).toEqual([409, "MONEY_COMMAND_CONFLICT"]);
		expect(o.gateway.callsOf("refund")).toHaveLength(2);
	});
});

describe("an unknown refund outcome", () => {
	type Log = { level: string; message: string };

	async function loggedOrder(options: PaidOrderOptions = {}) {
		const logs: Log[] = [];
		const order = await paidOrder({
			...options,
			instance: {
				auth: {
					logger: {
						level: "debug",
						log: (level, message) => {
							logs.push({ level, message });
						},
					},
				},
			},
		});
		const logged = (level: string, pattern?: RegExp) =>
			logs.some((log) => log.level === level && (!pattern || pattern.test(log.message)));
		return { ...order, logged };
	}

	it("persists the command's identity before dispatch and schedules its recovery", async () => {
		const o = await paidOrder();
		o.gateway.refundMode = "dropped";
		expect((await refund(o, "30.00", "r-1")).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(o.t.commands()[0]).toMatchObject({
			state: "pending",
			operation: "refund",
			reference: "r-1",
			providerOrderId: o.id,
			amountMinor: 3000,
			currency: "SAR",
			requestKey: expect.stringMatching(/^gccp-/),
			reservedAt: expect.any(Number),
		});
		expect(o.t.orderRow().nextReconcileAt).toBeInstanceOf(Date);
	});

	it("never infers a duplicate-amount refusal the provider did not report", async () => {
		const o = await paidOrder();
		await refund(o, "20.00", "r-1");
		o.gateway.refundMode = "dropped";
		expect((await refund(o, "20.00", "r-2")).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		expect(o.t.commands().some((entry) => entry.state === "pending")).toBe(true);
	});

	it("answers 409 for a first dispatch that throws, and the same 409 on recovery", async () => {
		const o = await paidOrder();
		o.gateway.refundMode = "dropped";
		for (let i = 0; i < 2; i++) {
			const res = await refund(o, "30.00", "r-1");
			expect([res.status, res.body.code]).toEqual([409, "REFUND_OUTCOME_UNKNOWN"]);
		}
	});

	it("answers 409 for a provider error that does not prove a refusal", async () => {
		const o = await paidOrder();
		vi.spyOn(o.fake, "refund").mockRejectedValue(
			new PaymentProviderError("fake", "upstream timeout", { status: 504 }),
		);
		const res = await refund(o, "30.00", "r-1");
		expect([res.status, res.body.code]).toEqual([409, "REFUND_OUTCOME_UNKNOWN"]);
		expect(String(res.body.message)).toContain("upstream timeout");
	});

	it("warns, and logs no error, when a refund's response is lost (a thrown error)", async () => {
		const o = await loggedOrder();
		o.gateway.refundMode = "lost";
		const res = await refund(o, "10.00", "r-1");
		expect([res.status, res.body.code]).toEqual([409, "REFUND_OUTCOME_UNKNOWN"]);
		expect(o.logged("warn", /refund outcome is unknown/)).toBe(true);
		expect(o.logged("error", /refund failed/)).toBe(false);
	});

	it("warns the same way when the provider answers `unknown` (Moyasar's shape)", async () => {
		const o = await loggedOrder();
		vi.spyOn(o.fake, "refund").mockImplementation(async (providerOrderId, args) => ({
			refundId: `${providerOrderId}:refund-attempt:${args.idempotencyKey}`,
			providerOrderId,
			amountMinor: 1000,
			state: "unknown",
			raw: {},
		}));
		expect((await refund(o, "10.00", "r-1")).status).toBe(409);
		expect(o.logged("warn", /refund outcome is unknown/)).toBe(true);
		expect(o.logged("error")).toBe(false);
	});

	it("keeps a definitive refusal at error level", async () => {
		const o = await loggedOrder();
		o.gateway.refundMode = "reject";
		expect((await refund(o, "10.00", "r-1")).status).toBe(502);
		expect(o.logged("error", /refund failed/)).toBe(true);
	});
});

describe("the dispatch lease and in-flight grace", () => {
	it("keeps a refund dispatch that runs for minutes under its renewed lease", async () => {
		const o = await paidOrder({ capabilities: { replayableRefundWindowMs: DAY } });
		const held = holdRefund(o);
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		const sending = refund(o, "30.00", "r-1");
		await held.entered;
		await vi.advanceTimersByTimeAsync(3 * 60_000);
		expect((o.t.commands()[0] as PendingCommand).leaseUntil).toBeGreaterThan(Date.now());
		o.t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
		// The sweeper neither releases nor re-sends a command whose owner is still sending it.
		expect((await o.t.sweep()).commands).toEqual({ settled: 0, unresolved: 1 });
		held.release();
		expect((await sending).status).toBe(200);
		expect(o.gateway.callsOf("refund")).toHaveLength(1);
		expect(o.t.orderRow()).toMatchObject({ refundedAmountMinor: 3000 });
	});

	it("ends the lease when the dispatch ends, so the in-flight grace starts from its end", async () => {
		const o = await lostRefundCommand({ age: false });
		const entry = o.t.commands()[0] as PendingCommand;
		expect(entry.leaseUntil).toBeLessThanOrEqual(Date.now());
		expect(entry.leaseUntil).toBeGreaterThanOrEqual(entry.reservedAt ?? Number.POSITIVE_INFINITY);
	});

	it("keeps the dispatch grace when an unrelated refund provisionally completes an in-flight command", async () => {
		const o = await paidOrder();
		const held = holdRefund(o);
		const running = refund(o, "30.00", "r");
		await held.entered;
		let denial: Awaited<typeof running> | undefined;
		try {
			o.gateway.order(o.id).operations.push({
				id: "dashboard",
				kind: "refunded",
				amountMinor: 3000,
				currency: "SAR",
				state: "succeeded",
				reference: "r",
			});
			await o.admin("reconcile");
			// A dashboard check is still too early while the original HTTP request is in flight.
			denial = await o.admin("resolve-command", {
				commandId: o.t.commands()[0]?.id,
				outcome: "not_applied",
			});
		} finally {
			held.release();
			await running;
		}
		expect(denial?.status).toBe(409);
	});

	it("a read that completes a command whose dispatch is quiet drops the dispatch fields", async () => {
		const x = await lostRefundCommand({
			paidMinor: 3000,
			merchantRefundId: "split",
			lookup: "inconclusive",
		});
		const leg = x.receipt("failed-leg", 280, { state: "pending" });
		await x.admin("reconcile");
		leg.state = "failed";
		leg.amountMinor = 0;
		await x.admin("reconcile");
		const [command] = x.t.commands();
		expect(command).toMatchObject({ state: "completed", result: { state: "failed" } });
		expect(command).not.toHaveProperty("token");
		expect(command).not.toHaveProperty("leaseUntil");
		expect((await x.assign(["failed-leg"])).status).toBe(200);
	});

	it("dispatch fields kept after the reply expire within one lease and one grace", async () => {
		const o = await paidOrder({ paidMinor: 3000 });
		o.gateway.refundLookup = "inconclusive";
		const entered = deferred();
		const release = deferred();
		vi.spyOn(o.fake, "refund").mockImplementationOnce(async (providerOrderId, args) => {
			entered.resolve();
			await release.promise;
			const failed: PaymentMoneyOperation = {
				id: "failed-leg",
				kind: "refunded",
				currency: "SAR",
				state: "failed",
				amountMinor: 0,
				requestKey: args.idempotencyKey,
			};
			return {
				providerOrderId,
				refundId: "failed-leg",
				state: "failed",
				amountMinor: 0,
				operations: [failed],
				raw: {},
			};
		});
		const sending = refund(o, 400, "split");
		await entered.promise;
		const command = o.t.commands()[0] as PendingCommand;
		const ops = o.gateway.order(o.id).operations;
		const leg: PaymentMoneyOperation = {
			id: "failed-leg",
			kind: "refunded",
			currency: "SAR",
			state: "pending",
			amountMinor: 280,
			...(command.requestKey ? { requestKey: command.requestKey } : {}),
		};
		ops.push(leg);
		await o.admin("reconcile");
		leg.state = "failed";
		leg.amountMinor = 0;
		await o.admin("reconcile");
		ops.push({ ...leg, id: "paid-leg", state: "succeeded", amountMinor: 120 });
		await o.admin("reconcile");
		const inFlight = async () =>
			((await o.admin()).body.commands as Array<{ id: string; inFlight: boolean }>).find(
				(entry) => entry.id === command.id,
			)?.inFlight;
		expect(await inFlight()).toBe(true);
		release.resolve();
		await sending;
		const entry = o.t.commands()[0] as PendingCommand;
		const now = Date.now();
		expect(entry.leaseUntil).toBeLessThanOrEqual(now + DISPATCH_LEASE_MS);
		expect(dispatchMayBeActive(entry, now + DISPATCH_LEASE_MS + IN_FLIGHT_GRACE_MS + 1)).toBe(
			false,
		);
		o.t.ageCommands();
		expect(await inFlight()).toBe(false);
		const named = await o.admin("resolve-command", {
			commandId: command.id,
			outcome: "applied",
			refundIds: ["failed-leg", "paid-leg"],
		});
		expect(named.status).toBe(200);
	});

	it("re-checks the refund replay window after the dispatch claim, immediately before sending", async () => {
		const o = await lostRefundCommand({
			capabilities: { replayableRefundWindowMs: DAY },
			refundMinor: 3000,
			merchantRefundId: "r-1",
			age: false,
		});
		o.gateway.refundMode = "succeeded";
		const reservedAt = Number((o.t.commands()[0] as PendingCommand).reservedAt);
		vi.useFakeTimers({ toFake: ["Date"] });
		// Inside the window and its margin when recovery starts...
		vi.setSystemTime(reservedAt + DAY - 5 * 60_000 - 30_000);
		const ctx = await o.t.auth.$context;
		const adapter = ctx.adapter as unknown as Record<string, (...args: unknown[]) => unknown>;
		const increment = adapter.incrementOne?.bind(adapter);
		if (!increment) throw new Error("adapter has no incrementOne");
		let slow = true;
		adapter.incrementOne = async (...args: unknown[]) => {
			// ...but the claim write is slow, and the margin has passed when it returns. The lookup's
			// discovery marker is written first, so only a write to the journal is the claim.
			const write = args[0] as { set?: Record<string, unknown> } | undefined;
			if (slow && write?.set?.moneyCommands !== undefined) {
				slow = false;
				vi.setSystemTime(Date.now() + 60_000);
			}
			return increment(...args);
		};
		const retry = await refund(o, "30.00", "r-1");
		expect(retry.status).toBe(409);
		expect(String(retry.body.message)).toMatch(/replay window closed/);
		expect(o.gateway.callsOf("refund")).toHaveLength(1);
		expect(o.t.commands()).toEqual([expect.objectContaining({ state: "pending" })]);
	});
});
