import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { deferred, FakeGateway, fakeProvider, makeInstance } from "./_harness";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });

// Extends the round-27 endpoint model's split / decide / replay and paused lookup schedules.
async function order() {
	const gateway = new FakeGateway();
	const p = fakeProvider("fake", gateway, { capabilities: { refundsCarryRequestKey: true } });
	const t = await makeInstance({ gateway, providers: { fake: p } });
	const id = String((await t.startCheckout({ orderReferenceId: "schedule" })).body.providerOrderId);
	const capture = `pay_${id}`;
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	const scope = () => ledger().discrepancy?.captures?.[capture];
	const decide = (amount: number, generation?: string) =>
		post("resolve-capture", { captureId: capture, generation, capturedAmount: sar(amount) });
	const split = (...values: number[]) =>
		new PaymentProviderError("fake", "capture copies disagree", {
			captures: [
				{
					id: capture,
					currency: "SAR",
					observations: values.map((capturedMinor, i) => ({
						source: i ? ("list" as const) : ("detail" as const),
						status: "paid",
						capturedMinor,
					})),
				},
			],
		});
	const command = () => readCommands(String(t.orderRow().moneyCommands))[0];
	const read = (path: string) =>
		path === "refresh"
			? t.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: t.user })
			: post("reconcile");
	gateway.pay(id, 900);
	expect((await post("reconcile")).status).toBe(200);
	return { t, p, gateway, id, capture, post, scope, decide, split, command, read };
}

async function lost() {
	const x = await order();
	x.gateway.refundMode = "lost";
	expect((await x.post("refund", { merchantRefundId: "lost", totalAmount: sar(400) })).status).toBe(
		409,
	);
	const request = x.gateway.callsOf("refund")[0]?.args[1] as { idempotencyKey: string };
	const key = request.idempotencyKey;
	const op = x.gateway.order(x.id).operations.find((o) => o.kind === "refunded");
	if (!op) throw Error("refund missing");
	op.requestKey = key;
	op.requestKeyAttribution = "observed";
	const lookup = vi
		.spyOn(x.p, "findRefund")
		.mockResolvedValue({ status: "inconclusive", reason: "scan incomplete" });
	return { ...x, key, op, lookup };
}

for (const path of ["refresh", "reconcile"])
	for (const key of ["same", "foreign"])
		for (const middle of ["absent", "repeat"]) {
			it(`observed ${key} then confirmed after ${middle}, via ${path}`, async () => {
				const x = await lost();
				if (key === "foreign") x.op.requestKey = "foreign";
				await x.read(path);
				expect(x.command()?.state).toBe("pending");
				if (middle === "absent") delete x.op.requestKey;
				await x.read(path);
				expect(x.command()?.state).toBe("pending");
				x.op.requestKey = x.key;
				x.op.requestKeyAttribution = "confirmed";
				await x.read(path);
				expect(x.t.orderRow().refundedAmountMinor).toBe(400);
				expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
				if (key === "same") expect(x.command()?.state).toBe("completed");
				else {
					x.t.ageCommands();
					const answer = await x.post("resolve-command", {
						commandId: x.command()?.id,
						outcome: "not_applied",
					});
					expect(answer.status).toBe(409);
				}
			});
		}

for (const path of ["refresh", "reconcile"])
	for (const late of ["inconclusive", "found", "typed"]) {
		it(`sweep settles during ${path}, inline answer ${late}`, async () => {
			const x = await lost(),
				entered = deferred(),
				resume = deferred();
			const operation: PaymentMoneyOperation = { ...x.op, requestKeyAttribution: "confirmed" };
			x.lookup
				.mockImplementationOnce(async () => {
					entered.resolve();
					await resume.promise;
					if (late === "typed")
						throw new PaymentProviderError("fake", "conflict", { discrepancy: true });
					return late === "found"
						? { status: "found", operation }
						: { status: "inconclusive", reason: "timeout" };
				})
				.mockResolvedValue({ status: "found", operation });
			const active = x.read(path);
			await entered.promise;
			try {
				vi.useFakeTimers({ toFake: ["Date"] });
				vi.setSystemTime(Date.now() + 86400000);
				expect((await x.t.sweep()).commands.settled).toBe(1);
			} finally {
				resume.resolve();
				vi.useRealTimers();
			}
			await active;
			expect(x.command()).toMatchObject({ state: "completed", result: { refundId: x.op.id } });
			expect(x.gateway.callsOf("refund")).toHaveLength(1);
			expect(x.lookup).toHaveBeenCalledTimes(2);
			expect(x.t.orderRow().refundedAmountMinor).toBe(400);
			expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
		});
	}

for (const amount of [0, 500, 10001])
	for (const path of ["refresh", "reconcile"]) {
		it(`operator reviews two copies, ${path} brings ${amount}`, async () => {
			const x = await order();
			vi.spyOn(x.p, "fetchOrder").mockRejectedValueOnce(x.split(10001, 10002));
			await x.post("reconcile");
			const token = x.scope()?.generation;
			expect(token).toBeTruthy();
			const receipt = x.gateway.order(x.id).operations[0];
			if (!receipt) throw Error("capture missing");
			receipt.amountMinor = amount;
			if (amount === 10001)
				vi.spyOn(x.p, "fetchOrder").mockRejectedValueOnce(x.split(10001, 10002));
			await x.read(path);
			if (amount === 10001) {
				expect(x.scope()?.generation).toBe(token);
				expect((await x.decide(0, token)).status).toBe(200);
			} else {
				const stale = await x.decide(0, token);
				expect(stale.body.code).toBe("DECISION_STALE");
				expect(x.scope()?.observedMinor).toContain(amount);
			}
		});
	}

for (const pending of [350, 500])
	for (const ceiling of [200, 300])
		for (const repeat of [false, true]) {
			it(`pending receipt ${pending} above ${ceiling}, replay ${repeat}`, async () => {
				const x = await order();
				x.gateway.refundMode = "pending";
				expect(
					(await x.post("refund", { merchantRefundId: "open", totalAmount: sar(pending) })).status,
				).toBe(200);
				vi.spyOn(x.p, "fetchOrder").mockRejectedValue(x.split(100, ceiling));
				await x.post("reconcile");
				expect((await x.decide(pending, x.scope()?.generation)).status).toBe(200);
				if (repeat) await x.post("reconcile");
				expect(x.scope()).toBeUndefined();
				expect(x.t.orderRow().capturedAmountMinor).toBe(pending);
				expect(x.t.orderRow().pendingRefundAmountMinor).toBe(pending);
				const events = x.t
					.callbacksOf("onCaptured")
					.map((c) => c.ctx as { callbackId: string; event: { amountMinor: number } });
				expect(new Set(events.map((e) => e.callbackId)).size).toBe(events.length);
				expect(events.reduce((sum, e) => sum + e.event.amountMinor, 0)).toBe(pending);
			});
		}
