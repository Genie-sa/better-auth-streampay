/**
 * Round-8 follow-ups on the engine: unknown void and cancel outcomes answer 409 with the command's
 * ID, unknown outcomes are logged as warnings, the earliest checkout deadline wins, an unpaid
 * `closed` checkout is not paid, and the operator's `resolveCommand` body is a discriminated union
 * that refuses refund IDs which can never carry money.
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import { PAYMENT_ERROR_CODES, PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentProvider } from "../../src/payments/core/provider";
import type { AdminResolveCommandBody } from "../../src/payments/plugins/admin";
import { earlierExpiry } from "../../src/payments/plugins/order";
import {
	BASE_URL,
	FakeGateway,
	fakeProvider,
	type InstanceOptions,
	makeInstance,
	paidCheckout,
	settledCheckout,
} from "./_harness";

type Log = { level: string; message: string };

/** An instance whose Better Auth logger records every line the engine writes. */
async function loggedInstance(options: InstanceOptions = {}) {
	const logs: Log[] = [];
	const t = await makeInstance({
		...options,
		auth: {
			...options.auth,
			logger: {
				level: "debug",
				log: (level, message) => {
					logs.push({ level, message });
				},
			},
		},
	});
	return { t, logs };
}

function admin(t: Awaited<ReturnType<typeof makeInstance>>, path: string, body?: unknown) {
	return t.http("POST", `/gcc-payments/admin/orders/${path}`, {
		headers: t.adminHeaders,
		...(body !== undefined ? { body } : {}),
	});
}

async function pendingCommands(t: Awaited<ReturnType<typeof makeInstance>>, id: string) {
	const order = await t.http<{ commands: Array<{ id: string; operation: string }> }>(
		"GET",
		`/gcc-payments/admin/orders/${id}`,
		{ headers: t.adminHeaders },
	);
	return order.body.commands;
}

/**
 * A provider whose void or cancel reaches the gateway, then loses its response once. Sent again,
 * it answers idempotently from the state it already reached, as both real adapters do.
 */
function lossyProvider(gateway: FakeGateway, lose: "voidPayment" | "cancelCheckout") {
	const provider = fakeProvider("fake", gateway);
	const original = provider[lose]?.bind(provider) as (...args: unknown[]) => Promise<unknown>;
	let lost = false;
	(provider as unknown as Record<string, unknown>)[lose] = async (
		providerOrderId: string,
		...rest: unknown[]
	) => {
		if (!lost) {
			lost = true;
			await original(providerOrderId, ...rest);
			throw new TypeError("socket hang up");
		}
		const order = gateway.order(providerOrderId);
		if (lose === "voidPayment" && order.status === "voided") {
			const voidOp = order.operations.find((operation) => operation.kind === "voided");
			return {
				providerOrderId,
				status: "voided",
				...(voidOp ? { voidId: voidOp.id, amountMinor: voidOp.amountMinor } : {}),
				raw: {},
			};
		}
		return original(providerOrderId, ...rest);
	};
	return provider;
}

describe("an unknown void or cancel outcome names its command", () => {
	it("answers a lost void response with 409 VOID_OUTCOME_UNKNOWN and the commandId", async () => {
		const gateway = new FakeGateway();
		const { t, logs } = await loggedInstance({
			gateway,
			providers: { fake: lossyProvider(gateway, "voidPayment") },
		});
		const { providerOrderId, orderReferenceId } = await settledCheckout(t);
		const voided = await admin(t, `${providerOrderId}/void`, {});
		expect(voided.status).toBe(409);
		expect(voided.body).toMatchObject({ code: "VOID_OUTCOME_UNKNOWN" });
		const [command] = await pendingCommands(t, providerOrderId);
		expect(command).toMatchObject({ operation: "void" });
		expect(voided.body.commandId).toBe(command?.id);
		// The pending void blocks other money commands, and the 409 names it there too.
		const refund = await admin(t, `${providerOrderId}/refund`, {
			totalAmount: { amount: "10.00", currency: "SAR" },
			merchantRefundId: "r-1",
		});
		expect(refund.status).toBe(409);
		expect(refund.body.commandId).toBe(command?.id);
		// Logged as an unknown outcome, never as a failure.
		expect(
			logs.some((log) => log.level === "warn" && /void outcome is unknown/.test(log.message)),
		).toBe(true);
		expect(logs.some((log) => log.level === "error" && /void failed/.test(log.message))).toBe(
			false,
		);
		// The operator resolves it by that ID, once no dispatch can still be in flight.
		t.ageCommands(orderReferenceId);
		const resolved = await admin(t, `${providerOrderId}/resolve-command`, {
			commandId: command?.id,
			outcome: "applied",
		});
		expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
		expect(await pendingCommands(t, providerOrderId)).toEqual([]);
	});

	it("settles a lost void on a retry of the same void", async () => {
		const gateway = new FakeGateway();
		const { t } = await loggedInstance({
			gateway,
			providers: { fake: lossyProvider(gateway, "voidPayment") },
		});
		const { providerOrderId, orderReferenceId } = await settledCheckout(t);
		expect((await admin(t, `${providerOrderId}/void`, {})).status).toBe(409);
		t.ageCommands(orderReferenceId);
		const retry = await admin(t, `${providerOrderId}/void`, {});
		expect(retry.status, JSON.stringify(retry.body)).toBe(200);
		expect(retry.body).toMatchObject({ status: "voided" });
		expect(await pendingCommands(t, providerOrderId)).toEqual([]);
	});

	it("keeps a definitive void refusal a VOID_FAILED error that releases the command", async () => {
		const gateway = new FakeGateway();
		const provider = fakeProvider("fake", gateway);
		provider.voidPayment = async () => {
			throw new PaymentProviderError("fake", "too late to void", { status: 400, rejected: true });
		};
		const { t, logs } = await loggedInstance({ gateway, providers: { fake: provider } });
		const { providerOrderId } = await settledCheckout(t);
		const voided = await admin(t, `${providerOrderId}/void`, {});
		expect(voided.status).toBe(502);
		expect(voided.body).toMatchObject({ code: "VOID_FAILED" });
		expect(voided.body.commandId).toBeUndefined();
		expect(await pendingCommands(t, providerOrderId)).toEqual([]);
		expect(logs.some((log) => log.level === "error" && /void failed/.test(log.message))).toBe(true);
	});

	it("answers a lost cancel response with 409 CANCEL_OUTCOME_UNKNOWN and the commandId", async () => {
		const gateway = new FakeGateway();
		const { t, logs } = await loggedInstance({
			gateway,
			providers: { fake: lossyProvider(gateway, "cancelCheckout") },
		});
		const created = await t.startCheckout();
		const providerOrderId = String(created.body.providerOrderId);
		const canceled = await admin(t, `${providerOrderId}/cancel`, {});
		expect(canceled.status).toBe(409);
		expect(canceled.body).toMatchObject({ code: "CANCEL_OUTCOME_UNKNOWN" });
		const [command] = await pendingCommands(t, providerOrderId);
		expect(command).toMatchObject({ operation: "cancel" });
		expect(canceled.body.commandId).toBe(command?.id);
		expect(
			logs.some((log) => log.level === "warn" && /cancel outcome is unknown/.test(log.message)),
		).toBe(true);
		expect(logs.some((log) => log.level === "error" && /cancel failed/.test(log.message))).toBe(
			false,
		);
	});

	it("declares the new codes beside REFUND_OUTCOME_UNKNOWN", () => {
		expect(PAYMENT_ERROR_CODES.VOID_OUTCOME_UNKNOWN.code).toBe("VOID_OUTCOME_UNKNOWN");
		expect(PAYMENT_ERROR_CODES.CANCEL_OUTCOME_UNKNOWN.code).toBe("CANCEL_OUTCOME_UNKNOWN");
	});
});

describe("unknown refund outcomes are warnings", () => {
	const refundBody = { totalAmount: { amount: "10.00", currency: "SAR" }, merchantRefundId: "r-1" };

	it("warns, and logs no error, when a refund's response is lost (a thrown error)", async () => {
		const { t, logs } = await loggedInstance();
		const { providerOrderId } = await settledCheckout(t);
		t.gateway.refundMode = "lost";
		const refund = await admin(t, `${providerOrderId}/refund`, refundBody);
		expect(refund.status).toBe(409);
		expect(refund.body).toMatchObject({ code: "REFUND_OUTCOME_UNKNOWN" });
		expect(
			logs.some((log) => log.level === "warn" && /refund outcome is unknown/.test(log.message)),
		).toBe(true);
		expect(logs.some((log) => log.level === "error" && /refund failed/.test(log.message))).toBe(
			false,
		);
	});

	it("warns the same way when the provider answers `unknown` (Moyasar's shape)", async () => {
		const gateway = new FakeGateway();
		const provider = fakeProvider("fake", gateway);
		provider.refund = async (providerOrderId, args) => ({
			refundId: `${providerOrderId}:refund-attempt:${args.idempotencyKey}`,
			providerOrderId,
			amountMinor: 1000,
			state: "unknown",
			raw: {},
		});
		const { t, logs } = await loggedInstance({ gateway, providers: { fake: provider } });
		const { providerOrderId } = await settledCheckout(t);
		const refund = await admin(t, `${providerOrderId}/refund`, refundBody);
		expect(refund.status).toBe(409);
		expect(
			logs.some((log) => log.level === "warn" && /refund outcome is unknown/.test(log.message)),
		).toBe(true);
		expect(logs.some((log) => log.level === "error")).toBe(false);
	});

	it("keeps a definitive refusal at error level", async () => {
		const { t, logs } = await loggedInstance();
		const { providerOrderId } = await settledCheckout(t);
		t.gateway.refundMode = "reject";
		const refund = await admin(t, `${providerOrderId}/refund`, refundBody);
		expect(refund.status).toBe(502);
		expect(logs.some((log) => log.level === "error" && /refund failed/.test(log.message))).toBe(
			true,
		);
	});
});

describe("the earliest checkout deadline wins", () => {
	it("keeps the earlier of the stored and reported expiry", () => {
		const early = new Date("2026-12-03T10:00:00Z");
		const late = new Date("2026-12-03T11:00:00Z");
		expect(earlierExpiry(early, late.toISOString())).toBeUndefined();
		expect(earlierExpiry(late, early.toISOString())).toEqual(early);
		expect(earlierExpiry(early.toISOString(), early)).toBeUndefined();
		expect(earlierExpiry(null, late)).toEqual(late);
		expect(earlierExpiry("not a date", late)).toEqual(late);
		expect(earlierExpiry(early, "not a date")).toBeUndefined();
		expect(earlierExpiry(early, undefined)).toBeUndefined();
	});

	it("never extends the stored deadline on a refresh, and lowers it to an earlier one", async () => {
		const t = await makeInstance();
		const provider = t.providers.fake as PaymentProvider;
		const created = Date.now() + 30 * 60_000;
		const create = provider.createCheckout.bind(provider);
		provider.createCheckout = async (...args) => ({
			...(await create(...args)),
			expiresAt: new Date(created).toISOString(),
		});
		const checkout = await t.startCheckout({ orderReferenceId: "deadline" });
		const providerOrderId = String(checkout.body.providerOrderId);
		const stored = () => new Date(t.orderRow("deadline").expiresAt as Date).getTime();
		expect(stored()).toBe(created);

		const later = new Date(created + 60 * 60_000).toISOString();
		t.gateway.snapshotOverrides.push((state) => ({ ...state, expiresAt: later }));
		expect((await admin(t, `${providerOrderId}/reconcile`)).status).toBe(200);
		expect(stored()).toBe(created);

		const earlier = created - 10 * 60_000;
		t.gateway.snapshotOverrides.push((state) => ({
			...state,
			expiresAt: new Date(earlier).toISOString(),
		}));
		expect((await admin(t, `${providerOrderId}/reconcile`)).status).toBe(200);
		expect(stored()).toBe(earlier);
	});
});

describe("an unpaid closed checkout is not paid", () => {
	const page = (path: string, ref: string) => `${BASE_URL}${path}?orderReferenceId=${ref}`;

	it("sends the payer to failure, not UNDERPAID, and still settles the order", async () => {
		const t = await makeInstance();
		const created = await t.startCheckout({ orderReferenceId: "closed-unpaid" });
		t.gateway.setStatus(String(created.body.providerOrderId), "closed");
		const back = await t.http("GET", t.returnUrl());
		expect(back.location).toBe(page("/payment/failure", "closed-unpaid"));
		expect(t.orderRow("closed-unpaid")).toMatchObject({ status: "closed", capturedAmountMinor: 0 });
		// Settled: a second return skips the provider read.
		const reads = t.gateway.callsOf("fetchOrder").length;
		expect((await t.http("GET", t.returnUrl())).location).toBe(
			page("/payment/failure", "closed-unpaid"),
		);
		expect(t.gateway.callsOf("fetchOrder")).toHaveLength(reads);
	});

	it("never sends an unpaid closed checkout to success, whatever the partial-payment policy", async () => {
		const t = await makeInstance({ checkout: { acceptPartialPayment: true } });
		const created = await t.startCheckout({ orderReferenceId: "closed-policy" });
		t.gateway.setStatus(String(created.body.providerOrderId), "closed");
		expect((await t.http("GET", t.returnUrl())).location).toBe(
			page("/payment/failure", "closed-policy"),
		);
	});

	it("still sends a closed checkout that holds money to success", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "closed-paid" });
		t.gateway.setStatus(providerOrderId, "closed");
		expect((await t.http("GET", t.returnUrl())).location).toBe(
			page("/payment/success", "closed-paid"),
		);
	});
});

describe("resolveCommand", () => {
	async function stuckRefund(options: InstanceOptions = {}) {
		const t = await makeInstance(options);
		const { providerOrderId, orderReferenceId } = await settledCheckout(t);
		t.gateway.refundMode = "lost";
		t.gateway.refundLookup = "inconclusive";
		const refund = await admin(t, `${providerOrderId}/refund`, {
			totalAmount: { amount: "10.00", currency: "SAR" },
			merchantRefundId: "r-1",
		});
		expect(refund.status).toBe(409);
		t.ageCommands(orderReferenceId);
		return { t, providerOrderId, commandId: String(refund.body.commandId) };
	}

	it("answers an unknown command ID with a message about the command ID", async () => {
		const { t, providerOrderId } = await stuckRefund();
		const missing = await admin(t, `${providerOrderId}/resolve-command`, {
			commandId: "no-such-command",
			outcome: "not_applied",
		});
		expect(missing.status).toBe(404);
		expect(missing.body).toMatchObject({
			code: "MONEY_COMMAND_NOT_FOUND",
			message: "The order has no money command with this command ID",
		});
	});

	it("refuses a refundId with outcome not_applied (400), and leaves the command pending", async () => {
		const { t, providerOrderId, commandId } = await stuckRefund();
		const refused = await admin(t, `${providerOrderId}/resolve-command`, {
			commandId,
			outcome: "not_applied",
			refundId: "re_1",
		});
		expect(refused.status).toBe(400);
		expect(JSON.stringify(refused.body)).toContain(
			'refundId applies only to outcome \\"applied\\"',
		);
		expect(await pendingCommands(t, providerOrderId)).toHaveLength(1);
		const released = await admin(t, `${providerOrderId}/resolve-command`, {
			commandId,
			outcome: "not_applied",
		});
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

	describe("a refund ID the adapter says can never carry money", () => {
		const attemptAware = (gateway: FakeGateway) => {
			const provider = fakeProvider("fake", gateway);
			provider.refundIdCarriesMoney = (refundId) => !refundId.includes(":refund-attempt:");
			return provider;
		};

		it("is refused with 400 when an operator names it as applied", async () => {
			const gateway = new FakeGateway();
			const { t, providerOrderId, commandId } = await stuckRefund({
				gateway,
				providers: { fake: attemptAware(gateway) },
			});
			const refused = await admin(t, `${providerOrderId}/resolve-command`, {
				commandId,
				outcome: "applied",
				refundId: "pay_1:refund-attempt:rk_1",
			});
			expect(refused.status).toBe(400);
			expect(refused.body).toMatchObject({ code: "INVALID_RESOURCE_ID" });
			expect(String(refused.body.message)).toMatch(/never carries money/);
			expect(await pendingCommands(t, providerOrderId)).toHaveLength(1);
			// An ID that can carry money is accepted.
			const resolved = await admin(t, `${providerOrderId}/resolve-command`, {
				commandId,
				outcome: "applied",
				refundId: "pay_1:refund",
			});
			expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
		});

		it("is refused when correcting an outstanding hold too", async () => {
			const gateway = new FakeGateway();
			const { t, providerOrderId, commandId } = await stuckRefund({
				gateway,
				providers: { fake: attemptAware(gateway) },
			});
			const applied = await admin(t, `${providerOrderId}/resolve-command`, {
				commandId,
				outcome: "applied",
			});
			expect(applied.status, JSON.stringify(applied.body)).toBe(200);
			const corrected = await admin(t, `${providerOrderId}/resolve-command`, {
				commandId,
				outcome: "applied",
				refundId: "pay_1:refund-attempt:rk_1",
			});
			expect(corrected.status).toBe(400);
			expect(corrected.body).toMatchObject({ code: "INVALID_RESOURCE_ID" });
		});

		it("is not checked for providers that do not declare it", async () => {
			const { t, providerOrderId, commandId } = await stuckRefund();
			const resolved = await admin(t, `${providerOrderId}/resolve-command`, {
				commandId,
				outcome: "applied",
				refundId: "pay_1:refund-attempt:rk_1",
			});
			expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
		});
	});
});
