import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { FakeGateway, fakeProvider, makeInstance } from "./_harness";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });

async function fixture(splitFinalLeg?: "succeeded" | "failed") {
	const gateway = new FakeGateway();
	const fake = fakeProvider("fake", gateway, { capabilities: { refundsCarryRequestKey: true } });
	const t = await makeInstance({ gateway, providers: { fake } });
	const id = String((await t.startCheckout({ orderReferenceId: "review" })).body.providerOrderId);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	gateway.pay(id, 900);
	await post("reconcile");
	gateway.refundMode = "dropped";
	if (splitFinalLeg) {
		vi.spyOn(fake, "refund").mockImplementationOnce(async (_, request) => {
			const common = {
				kind: "refunded" as const,
				currency: "SAR" as const,
				requestKey: request.idempotencyKey,
				requestKeyAttribution: "confirmed" as const,
			};
			gateway
				.order(id)
				.operations.push(
					{ ...common, id: "part-paid", amountMinor: 120, state: "succeeded" },
					{ ...common, id: "part-rest", amountMinor: 280, state: splitFinalLeg },
				);
			throw new Error("connection lost after the request was processed");
		});
	}
	const sent = await post("refund", { merchantRefundId: "lost", totalAmount: sar(400) });
	expect(sent.status).toBe(409);
	const request = readCommands(String(t.orderRow().moneyCommands))[0];
	if (request?.state !== "pending" || !request.requestKey) throw Error("missing pending request");
	const commandId = sent.body.commandId;
	const resolve = (outcome: string, refundId?: string) =>
		post("resolve-command", { commandId, outcome, ...(refundId ? { refundId } : {}) });
	t.ageCommands();
	vi.spyOn(fake, "findRefund").mockResolvedValue({
		status: "inconclusive",
		reason: "incomplete search",
	});
	return { t, gateway, fake, id, key: request.requestKey, resolve, post, commandId };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
function receipt(x: Fixture, id: string, amountMinor: number, key = x.key): PaymentMoneyOperation {
	const op: PaymentMoneyOperation = {
		kind: "refunded",
		id,
		state: "succeeded",
		currency: "SAR",
		amountMinor,
		requestKey: key,
		requestKeyAttribution: "observed",
	};
	x.gateway.order(x.id).operations.push(op);
	return op;
}

for (const count of [2, 51]) {
	it(`can disown the entire recorded set of ${count} observed-only refunds`, async () => {
		const x = await fixture();
		const ids = Array.from({ length: count }, (_, i) => receipt(x, `dashboard-${i}`, 1).id);
		await x.post("reconcile");
		const release = (names: string[]) =>
			x.post("resolve-command", {
				commandId: x.commandId,
				outcome: "not_applied",
				disownRefundIds: names,
			});
		expect((await release(ids.slice(1))).status).toBe(409);
		expect(x.t.orderRow().refundedAmountMinor).toBe(count);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(count);
		const capture = `pay_${x.id}`;
		vi.spyOn(x.fake, "fetchOrder").mockRejectedValueOnce(
			new PaymentProviderError("fake", "copies disagree", {
				captures: [
					{
						id: capture,
						currency: "SAR",
						observations: [
							{ source: "list", status: "paid", capturedMinor: 100 },
							{ source: "detail", status: "paid", capturedMinor: 300 },
						],
					},
				],
			}),
		);
		await x.post("reconcile");
		const view = await x.t.http("GET", `/gcc-payments/admin/orders/${x.id}`, {
			headers: x.t.adminHeaders,
		});
		expect(view.body.discrepancy).toMatchObject({
			captures: { [capture]: { refundFloorMinor: 400 + count, releasableMinor: 400 } },
		});
		const done = await release(ids);
		expect(done.status).toBe(200);
		expect(readCommands(String(x.t.orderRow().moneyCommands))[0]).toMatchObject({
			state: "released",
			disownedRefundIds: [...ids].sort(),
		});
		expect(x.t.orderRow().refundedAmountMinor).toBe(count);
	});
}

it("keeps an unowned refund with two confirmed keys for an operator even after a found lookup", async () => {
	const x = await fixture();
	const op = receipt(x, "conflict", 400, "foreign");
	op.requestKeyAttribution = "confirmed";
	await x.post("reconcile");
	vi.spyOn(x.fake, "findRefund").mockResolvedValue({
		status: "found",
		operation: { ...op, requestKey: x.key },
	});
	const retry = await x.post("refund", { merchantRefundId: "lost", totalAmount: sar(400) });
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	expect(retry.status).toBe(409);
	expect(readCommands(String(x.t.orderRow().moneyCommands))[0]?.state).toBe("pending");
});

it("can adjudicate a false second key when the receipt already belongs to the first command", async () => {
	const x = await fixture();
	const op = receipt(x, "sole-receipt", 400);
	op.requestKeyAttribution = "confirmed";
	await x.post("reconcile");
	expect(readCommands(String(x.t.orderRow().moneyCommands))[0]?.state).toBe("completed");
	const next = await x.post("refund", { merchantRefundId: "second", totalAmount: sar(400) });
	expect(next.status).toBe(409);
	const second = x.gateway.callsOf("refund")[1]?.args[1] as { idempotencyKey: string };
	op.requestKey = second.idempotencyKey;
	await x.post("reconcile");
	x.t.ageCommands();
	const resolve = (fields: Record<string, unknown>) =>
		x.post("resolve-command", { commandId: next.body.commandId, ...fields });
	expect((await resolve({ outcome: "applied", refundId: op.id })).status).toBe(409);
	expect((await resolve({ outcome: "not_applied" })).status).toBe(409);
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	expect((await resolve({ outcome: "not_applied", disownRefundIds: [op.id] })).status).toBe(409);
	// The operator explicitly names the winner. A subsequent denial of the losing claim
	// should consult that adjudication, while retaining both historical key reports.
	expect((await x.resolve("applied", op.id)).status).toBe(200);
	expect((await resolve({ outcome: "not_applied" })).status).toBe(200);
});

it("an inconclusive attachment books the refund once and waits for independent confirmation", async () => {
	const x = await fixture();
	const op = receipt(x, "attached", 400);
	op.requestKeyAttribution = "confirmed";
	const attached = x.gateway.snapshot(x.id);
	vi.spyOn(x.fake, "findRefund").mockResolvedValue({
		status: "inconclusive",
		reason: "incomplete search",
		order: attached,
	});
	const retry = await x.post("refund", { merchantRefundId: "lost", totalAmount: sar(400) });
	expect(retry.status).toBe(409);
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(readCommands(String(x.t.orderRow().moneyCommands))[0]?.state).toBe("pending");
	expect(
		Object.values(readLedger(String(x.t.orderRow().appliedOperations)).entries).find(
			(e) => e.id === op.id,
		),
	).toMatchObject({ succeeded: { keyObserved: true } });
	await x.post("reconcile");
	expect(readCommands(String(x.t.orderRow().moneyCommands))[0]?.state).toBe("completed");
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

for (const typed of [false, true]) {
	it(`books sibling money from a hold lookup attachment, typed discrepancy ${typed}`, async () => {
		const x = await fixture();
		const attached = x.gateway.snapshot(x.id);
		attached.operations = [
			...(attached.operations ?? []),
			{
				id: "dashboard-sibling",
				kind: "refunded",
				state: "succeeded",
				amountMinor: 120,
				currency: "SAR",
			},
		];
		attached.refundedAmountMinor = 120;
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
		expect((await x.resolve("applied", "awaited-receipt")).status).toBe(200);
		expect(lookup).toHaveBeenCalled();
		expect(readCommands(String(x.t.orderRow().moneyCommands))[0]).toHaveProperty("awaiting");
		expect.soft(x.t.orderRow().refundedAmountMinor).toBe(120);
		expect.soft(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	});
}

for (const sameId of [true, false]) {
	it(`same-input reissue with a later confirmed receipt, previously disowned ID ${sameId}`, async () => {
		const x = await fixture();
		const dashboard = receipt(x, "dashboard", 400);
		await x.post("reconcile");
		expect(
			(
				await x.post("resolve-command", {
					commandId: x.commandId,
					outcome: "not_applied",
					disownRefundIds: [dashboard.id],
				})
			).status,
		).toBe(200);
		const body = { merchantRefundId: "lost", totalAmount: sar(400) };
		expect((await x.post("refund", body)).status).toBe(409);
		const calls = x.gateway.callsOf("refund");
		expect(calls).toHaveLength(2);
		const reissued = calls[1]?.args[1] as { idempotencyKey: string };
		expect(reissued.idempotencyKey === x.key).toBe(true);
		const reported = sameId ? dashboard : receipt(x, "new-receipt", 400);
		reported.requestKeyAttribution = "confirmed";
		await x.post("reconcile");
		const journal = readCommands(String(x.t.orderRow().moneyCommands));
		expect(journal[0]).toMatchObject({ state: "released", disownedRefundIds: [dashboard.id] });
		expect(x.t.orderRow().refundedAmountMinor).toBe(sameId ? 400 : 800);
		expect(x.t.callbacksOf("onRefunded")).toHaveLength(sameId ? 1 : 2);
		expect(journal[1]?.state).toBe(sameId ? "pending" : "completed");
	});
}

it("two observed keys keep the refund booked without assigning either owner", async () => {
	const x = await fixture();
	const op = receipt(x, "shared", 400, "z-foreign");
	await x.post("reconcile");
	op.requestKey = x.key;
	await x.post("reconcile");
	expect(readCommands(String(x.t.orderRow().moneyCommands))[0]?.state).toBe("pending");
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("a same-key retry still waits when the disowned receipt remains observed", async () => {
	const x = await fixture();
	const op = receipt(x, "dashboard", 400);
	await x.post("reconcile");
	const disown = (commandId: unknown) =>
		x.post("resolve-command", { commandId, outcome: "not_applied", disownRefundIds: [op.id] });
	expect((await disown(x.commandId)).status).toBe(200);
	const next = await x.post("refund", { merchantRefundId: "lost", totalAmount: sar(400) });
	expect(next.status).toBe(409);
	await x.post("reconcile");
	x.t.ageCommands();
	expect(readCommands(String(x.t.orderRow().moneyCommands))[1]?.state).toBe("pending");
	expect((await disown(next.body.commandId)).status).toBe(200);
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

for (const parts of [51, 52]) {
	it(`binds all ${parts} ordinary native parts of a refund after a lost reply`, async () => {
		const gateway = new FakeGateway();
		const p = fakeProvider("fake", gateway, {
			capabilities: { refundsCarryRequestKey: false, multipleRefunds: true },
		});
		const t = await makeInstance({ gateway, providers: { fake: p } });
		const id = String((await t.startCheckout({ orderReferenceId: "split" })).body.providerOrderId);
		const post = (action: string, body: Record<string, unknown> = {}) =>
			t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, {
				headers: t.adminHeaders,
				body,
			});
		gateway.pay(id, 900);
		await post("reconcile");
		const ids = Array.from({ length: parts }, (_, i) => `part-${i}`);
		vi.spyOn(p, "refund").mockImplementationOnce(async () => {
			for (const refundId of ids)
				gateway.order(id).operations.push({
					id: refundId,
					kind: "refunded",
					state: "succeeded",
					currency: "SAR",
					amountMinor: 1,
				});
			throw new Error("response lost");
		});
		vi.spyOn(p, "findRefund").mockResolvedValue({
			status: "inconclusive",
			reason: "receipts carry no request identity",
		});
		const sent = await post("refund", { merchantRefundId: "split", totalAmount: sar(parts) });
		expect(sent.status).toBe(409);
		await post("reconcile");
		t.ageCommands();
		expect(t.orderRow().refundedAmountMinor).toBe(parts);
		expect(t.callbacksOf("onRefunded")).toHaveLength(parts);
		const verify = (names: string[]) =>
			post("resolve-command", {
				commandId: sent.body.commandId,
				outcome: "applied",
				refundId: names[0],
				refundIds: names.slice(1),
			});
		expect((await verify(ids.slice(1))).status).toBe(409);
		expect((await verify(ids)).status).toBe(200);
		const command = readCommands(String(t.orderRow().moneyCommands))[0];
		expect(command?.state).toBe("completed");
		expect(command).not.toHaveProperty("awaiting");
		expect(t.orderRow().refundedAmountMinor).toBe(parts);
		expect(t.callbacksOf("onRefunded")).toHaveLength(parts);
	});
}

for (const finalLeg of ["succeeded", "failed"] as const) {
	it(`can close a verified split command whose final leg ${finalLeg}`, async () => {
		const x = await fixture(finalLeg);
		await x.post("reconcile");
		const paid = finalLeg === "failed" ? 120 : 400;
		expect(x.t.orderRow().refundedAmountMinor).toBe(paid);
		// The dashboard and the native records agree on both terminal parts of the 400 request.
		const done = await x.post("resolve-command", {
			commandId: x.commandId,
			outcome: "applied",
			refundIds: ["part-paid", "part-rest"],
		});
		expect(done.status).toBe(200);
		const command = readCommands(String(x.t.orderRow().moneyCommands))[0];
		expect(command?.state).toBe("completed");
		expect(command).not.toHaveProperty("awaiting");
		expect(x.t.orderRow().refundedAmountMinor).toBe(paid);
	});
}
