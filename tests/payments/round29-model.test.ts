import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { deferred, FakeGateway, fakeProvider, makeInstance } from "./_harness";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });

// These schedules extend the cumulative 286 endpoint schedules through round 28.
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

for (const path of ["refresh", "reconcile"]) {
	for (const amount of [120, 400]) {
		it(`disown loses a guarded write to confirmation of ${amount} via ${path}`, async () => {
			const x = await lost();
			x.op.amountMinor = amount;
			await x.read(path);
			x.t.ageCommands();
			const adapter = (await x.t.context()).context.adapter;
			const increment = adapter.incrementOne.bind(adapter);
			const entered = deferred();
			const resume = deferred();
			let lostWrite = false;
			const guard = vi.spyOn(adapter, "incrementOne").mockImplementationOnce(async (args) => {
				entered.resolve();
				await resume.promise;
				const result = await increment(args);
				lostWrite = !result;
				return result;
			});
			const release = x.post("resolve-command", {
				commandId: x.command()?.id,
				outcome: "not_applied",
				disownRefundIds: [x.op.id],
			});
			await entered.promise;
			try {
				x.op.requestKeyAttribution = "confirmed";
				await x.read(path);
			} finally {
				resume.resolve();
			}
			expect((await release).status).toBe(409);
			guard.mockRestore();
			expect(lostWrite).toBe(true);
			expect(x.command()?.state).toBe(amount === 400 ? "completed" : "pending");
			expect(x.t.orderRow().refundedAmountMinor).toBe(amount);
			expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
		});
	}
	for (const lookup of [false, true]) {
		it(`two confirmed keys for one native refund, lookup ${lookup} via ${path}`, async () => {
			const x = await lost();
			x.op.requestKey = "foreign";
			x.op.requestKeyAttribution = "confirmed";
			await x.read(path);
			x.op.requestKey = x.key;
			if (lookup) {
				x.lookup.mockResolvedValue({ status: "found", operation: { ...x.op } });
				await x.post("refund", { merchantRefundId: "lost", totalAmount: sar(400) });
			} else await x.read(path);
			expect(x.t.orderRow().refundedAmountMinor).toBe(400);
			expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
			expect(x.command()?.state).toBe("pending");
			x.t.ageCommands();
			expect(
				(
					await x.post("resolve-command", {
						commandId: x.command()?.id,
						outcome: "applied",
						refundId: x.op.id,
					})
				).status,
			).toBe(200);
			expect(x.command()).not.toHaveProperty("awaiting");
		});
	}
	for (const amount of [350, 500]) {
		it(`verified hold for ${amount} survives capture decision and late receipt via ${path}`, async () => {
			const x = await order();
			x.gateway.refundMode = "dropped";
			const sent = await x.post("refund", { merchantRefundId: "hold", totalAmount: sar(amount) });
			x.t.ageCommands();
			expect(
				(
					await x.post("resolve-command", {
						commandId: sent.body.commandId,
						outcome: "applied",
						refundId: "receipt",
					})
				).status,
			).toBe(200);
			vi.spyOn(x.p, "fetchOrder").mockRejectedValueOnce(x.split(100, 300));
			await x.post("reconcile");
			expect((await x.decide(amount, x.scope()?.generation)).status).toBe(200);
			expect(x.command()).toHaveProperty("awaiting");
			const request = x.gateway.callsOf("refund")[0]?.args[1] as { idempotencyKey: string };
			const native = x.gateway.order(x.id);
			const capture = native.operations.find((op) => op.kind === "captured");
			if (!capture) throw new Error("missing capture");
			capture.amountMinor = amount;
			native.operations.push({
				id: "receipt",
				kind: "refunded",
				state: "succeeded",
				currency: "SAR",
				amountMinor: amount,
				requestKey: request.idempotencyKey,
			});
			await x.read(path);
			await x.read(path);
			expect(x.command()).not.toHaveProperty("awaiting");
			expect(x.t.orderRow()).toMatchObject({
				capturedAmountMinor: amount,
				refundedAmountMinor: amount,
			});
			expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
		});
	}
	for (const target of [0, 200]) {
		it(`explicit zero after amendments to 400 and ${target} via ${path}`, async () => {
			const x = await order();
			vi.spyOn(x.p, "fetchOrder").mockRejectedValueOnce(x.split(10001, 10003));
			await x.post("reconcile");
			expect((await x.decide(0, x.scope()?.generation)).status).toBe(200);
			for (const amount of [400, target]) {
				const decision = readLedger(String(x.t.orderRow().appliedOperations)).captureDecisions?.at(
					-1,
				);
				expect(
					(
						await x.post("amend-capture", {
							captureId: x.capture,
							decisionId: decision?.id,
							capturedAmount: sar(amount),
							reason: "Verified statement",
						})
					).status,
				).toBe(200);
			}
			const capture = x.gateway.order(x.id).operations.find((op) => op.kind === "captured");
			if (!capture) throw new Error("missing capture");
			capture.amountMinor = 0;
			await x.read(path);
			const token = x.scope()?.generation;
			await x.read(path);
			if (target) expect(x.scope()?.observedMinor).toEqual([0]);
			else expect(x.scope()).toBeUndefined();
			expect(x.scope()?.generation).toBe(token);
			expect(x.t.orderRow().capturedAmountMinor).toBe(target);
			const callbacks = x.t
				.callbacksOf("onCaptured")
				.map((c) => c.ctx as { callbackId: string; event: { amountMinor: number } });
			expect(new Set(callbacks.map((c) => c.callbackId)).size).toBe(callbacks.length);
			expect(callbacks.reduce((sum, c) => sum + c.event.amountMinor, 0)).toBe(target);
		});
	}
}
