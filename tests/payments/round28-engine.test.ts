import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger, writeLedger } from "../../src/payments/plugins/ledger";
import { FakeGateway, fakeProvider, makeInstance } from "./_harness";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });

async function fixture() {
	const gateway = new FakeGateway();
	const fake = fakeProvider("fake", gateway, { capabilities: { refundsCarryRequestKey: true } });
	const t = await makeInstance({ gateway, providers: { fake } });
	const id = String((await t.startCheckout({ orderReferenceId: "review" })).body.providerOrderId);
	const capture = `pay_${id}`;
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	gateway.pay(id, 900);
	await post("reconcile");
	gateway.refundMode = "dropped";
	const sent = await post("refund", { merchantRefundId: "lost", totalAmount: sar(400) });
	expect(sent.status).toBe(409);
	const request = gateway.callsOf("refund")[0]?.args[1] as { idempotencyKey: string };
	const commandId = sent.body.commandId;
	const resolve = (outcome: string, refundId?: string) =>
		post("resolve-command", { commandId, outcome, ...(refundId ? { refundId } : {}) });
	t.ageCommands();
	vi.spyOn(fake, "findRefund").mockResolvedValue({
		status: "inconclusive",
		reason: "incomplete search",
	});
	const split = () =>
		new PaymentProviderError("fake", "copies disagree", {
			captures: [
				{
					id: capture,
					currency: "SAR",
					observations: [
						{ source: "detail", status: "paid", capturedMinor: 100 },
						{ source: "list", status: "paid", capturedMinor: 300 },
					],
				},
			],
		});
	const dispute = async () => {
		vi.spyOn(fake, "fetchOrder").mockRejectedValue(split());
		await post("reconcile");
		const view = await t.http("GET", `/gcc-payments/admin/orders/${id}`, {
			headers: t.adminHeaders,
		});
		const scope = (
			view.body.discrepancy as {
				captures: Record<
					string,
					{
						generation: string;
						releasableMinor?: number;
						refundFloorMinor: number;
						rejectable?: unknown;
					}
				>;
			}
		).captures[capture];
		if (!scope) throw Error("capture dispute missing");
		return scope;
	};
	return { t, gateway, fake, id, key: request.idempotencyKey, resolve, post, capture, dispute };
}

it("lets an operator disown an observed-only dashboard refund after checking that the dispatch was lost", async () => {
	const x = await fixture();
	const dashboard: PaymentMoneyOperation = {
		id: "dashboard",
		kind: "refunded",
		currency: "SAR",
		amountMinor: 120,
		state: "succeeded",
		requestKey: x.key,
		requestKeyAttribution: "observed",
	};
	x.gateway.order(x.id).operations.push(dashboard);
	await x.post("reconcile");
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(readCommands(String(x.t.orderRow().moneyCommands))[0]?.state).toBe("pending");
	expect((await x.resolve("applied", "dashboard")).status).toBe(409);
	// Rewritten expectation (fixer, round 28): a plain `not_applied` still answers 409, because the
	// observed key may be the command's own refund; the release takes the operator's explicit, audited
	// disown of that very refund (`disownRefundIds`), checked against the latest ledger in the same write.
	const plain = await x.resolve("not_applied");
	expect(plain.status).toBe(409);
	expect(String(plain.body.message)).toContain('disownRefundIds: ["dashboard"]');
	const mistyped = await x.post("resolve-command", {
		commandId: readCommands(String(x.t.orderRow().moneyCommands))[0]?.id,
		outcome: "not_applied",
		disownRefundIds: ["dashboard", "other"],
	});
	expect(mistyped.status).toBe(409);
	const commandId = readCommands(String(x.t.orderRow().moneyCommands))[0]?.id;
	const rejection = await x.post("resolve-command", {
		commandId,
		outcome: "not_applied",
		disownRefundIds: ["dashboard"],
	});
	expect(rejection.status).toBe(200);
	expect(rejection.body).toMatchObject({ command: "released", disownedRefundIds: ["dashboard"] });
	expect(readCommands(String(x.t.orderRow().moneyCommands))[0]).toMatchObject({
		state: "released",
		disownedRefundIds: ["dashboard"],
		requestKey: x.key,
	});
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	// A repeat answers from the released record.
	const again = await x.post("resolve-command", {
		commandId,
		outcome: "not_applied",
		disownRefundIds: ["dashboard"],
	});
	expect(again.body).toMatchObject({ command: "unchanged", disownedRefundIds: ["dashboard"] });
	// The reservation is gone, so the next command is no longer blocked.
	x.gateway.refundMode = "succeeded";
	const next = await x.post("refund", { merchantRefundId: "next", totalAmount: sar(100) });
	expect(next.status).toBe(200);
});

it("never disowns a refund whose key a read confirmed, even beside a foreign observed key", async () => {
	const x = await fixture();
	const receipt: PaymentMoneyOperation = {
		id: "real",
		kind: "refunded",
		amountMinor: 120,
		currency: "SAR",
		state: "succeeded",
		requestKey: "foreign",
		requestKeyAttribution: "observed",
	};
	x.gateway.order(x.id).operations.push(receipt);
	await x.post("reconcile");
	receipt.requestKey = x.key;
	receipt.requestKeyAttribution = "confirmed";
	await x.post("reconcile");
	expect(readCommands(String(x.t.orderRow().moneyCommands))[0]?.state).toBe("pending");
	const answer = await x.post("resolve-command", {
		commandId: readCommands(String(x.t.orderRow().moneyCommands))[0]?.id,
		outcome: "not_applied",
		disownRefundIds: ["real"],
	});
	expect(answer.status).toBe(409);
	expect(String(answer.body.message)).toContain("confirmed");
	const entry = Object.values(readLedger(String(x.t.orderRow().appliedOperations)).entries).find(
		(e) => e.id === "real",
	);
	expect(entry).toMatchObject({
		succeeded: {
			requestKey: null,
			requestKeys: [{ key: "foreign", observed: true }, { key: x.key }].sort((a, b) =>
				a.key < b.key ? -1 : 1,
			),
		},
	});
});

it("preserves a verified command hold when neither a receipt nor any capture copy can cover it", async () => {
	const x = await fixture();
	expect((await x.resolve("applied", "verified-on-dashboard")).status).toBe(200);
	const scope = await x.dispute();
	expect(scope.refundFloorMinor).toBe(400);
	// Round 31 (engine important 4, rewritten setup): not_applied now releases a hold whose unrecorded
	// named refund its own read shows without money (a 404). Here that read fails, so nothing shows the
	// named refund moved no money, and the verified hold stays.
	const unreadable = vi
		.spyOn(x.fake, "fetchRefund")
		.mockRejectedValue(new PaymentProviderError("fake", "service unavailable", { status: 503 }));
	expect((await x.resolve("not_applied")).status).toBe(409);
	unreadable.mockRestore();
	const decision = await x.post("resolve-capture", {
		captureId: x.capture,
		generation: scope.generation,
		capturedAmount: sar(400),
	});
	expect({ status: decision.status, range: scope.rejectable }).toEqual({
		status: 200,
		range: { fromMinor: 400, toMinor: 400 },
	});
	expect(x.t.orderRow().capturedAmountMinor).toBe(400);
});

it("can release an expired dispatch without a carrier", async () => {
	const x = await fixture();
	expect((await x.resolve("not_applied")).status).toBe(200);
	expect(readCommands(String(x.t.orderRow().moneyCommands))[0]?.state).toBe("released");
});

it("lets the operator name an observed refund of the right amount", async () => {
	const x = await fixture();
	x.gateway.order(x.id).operations.push({
		id: "receipt",
		kind: "refunded",
		amountMinor: 400,
		currency: "SAR",
		state: "succeeded",
		requestKey: x.key,
		requestKeyAttribution: "observed",
	});
	await x.post("reconcile");
	expect((await x.resolve("applied", "receipt")).status).toBe(200);
	const saved = readCommands(String(x.t.orderRow().moneyCommands))[0];
	expect(saved).toMatchObject({ state: "completed", result: { refundId: "receipt" } });
	expect(saved).not.toHaveProperty("awaiting");
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
});

it("keeps a confirmed request from being denied after an earlier copy named a different key", async () => {
	const x = await fixture();
	const receipt: PaymentMoneyOperation = {
		id: "real",
		kind: "refunded",
		amountMinor: 400,
		currency: "SAR",
		state: "succeeded",
		requestKey: "foreign",
		requestKeyAttribution: "observed",
	};
	x.gateway.order(x.id).operations.push(receipt);
	await x.post("reconcile");
	receipt.requestKey = x.key;
	receipt.requestKeyAttribution = "confirmed";
	await x.post("reconcile");
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect((await x.resolve("not_applied")).status).toBe(409);
});

it("reopens a rejected and amended capture on the first explicit zero report", async () => {
	const x = await fixture();
	await x.resolve("not_applied");
	vi.spyOn(x.fake, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "copies disagree", {
			captures: [
				{
					id: x.capture,
					currency: "SAR",
					observations: [
						{ source: "list", status: "paid", capturedMinor: 10001 },
						{ source: "detail", status: "paid", capturedMinor: 10002 },
					],
				},
			],
		}),
	);
	await x.post("reconcile");
	const view = async () =>
		(await x.t.http("GET", `/gcc-payments/admin/orders/${x.id}`, { headers: x.t.adminHeaders }))
			.body;
	const first = (await view()).discrepancy as { captures: Record<string, { generation: string }> };
	const answer = await x.post("resolve-capture", {
		captureId: x.capture,
		generation: first.captures[x.capture]?.generation,
		capturedAmount: sar(0),
	});
	expect(answer.status).toBe(200);
	const decision = readLedger(String(x.t.orderRow().appliedOperations)).captureDecisions?.at(-1);
	expect(
		(
			await x.post("amend-capture", {
				captureId: x.capture,
				decisionId: decision?.id,
				capturedAmount: sar(400),
				reason: "Verified settlement",
			})
		).status,
	).toBe(200);
	const op = x.gateway.order(x.id).operations.find((o) => o.kind === "captured");
	if (!op) throw Error("capture missing");
	op.amountMinor = 0;
	expect((await x.post("reconcile")).status).toBe(200);
	expect((await view()).discrepancy).toMatchObject({
		captures: { [x.capture]: { observedMinor: [0] } },
	});
});

it("keeps prior impossible copies rejected after the operator rejects a second distinct pair", async () => {
	const x = await fixture();
	await x.resolve("not_applied");
	const read = vi.spyOn(x.fake, "fetchOrder");
	const raise = async (low: number) => {
		read.mockRejectedValueOnce(
			new PaymentProviderError("fake", "disagreement", {
				captures: [
					{
						id: x.capture,
						currency: "SAR",
						observations: [
							{ source: "detail", status: "paid", capturedMinor: low },
							{ source: "list", status: "paid", capturedMinor: low + 1 },
						],
					},
				],
			}),
		);
		await x.post("reconcile");
	};
	const scope = () =>
		readLedger(String(x.t.orderRow().appliedOperations)).discrepancy?.captures?.[x.capture];
	for (const low of [10001, 10003]) {
		await raise(low);
		expect(scope()).toBeDefined();
		expect(
			(
				await x.post("resolve-capture", {
					captureId: x.capture,
					generation: scope()?.generation,
					capturedAmount: sar(0),
				})
			).status,
		).toBe(200);
	}
	await raise(10001);
	expect(scope()).toBeUndefined();
});

it("looks up an observed failure during refresh and releases the dispatch once the lookup confirms failure", async () => {
	const x = await fixture();
	const failed: PaymentMoneyOperation = {
		id: "failed",
		kind: "refunded",
		currency: "SAR",
		amountMinor: 0,
		state: "failed",
		requestKey: x.key,
		requestKeyAttribution: "observed",
	};
	x.gateway.order(x.id).operations.push(failed);
	const lookup = vi.spyOn(x.fake, "findRefund").mockResolvedValue({
		status: "found",
		operation: { ...failed, requestKeyAttribution: "confirmed" },
	});
	await x.t.http("GET", `/gcc-payments/orders/${x.id}?refresh=true`, { headers: x.t.user });
	expect(lookup).toHaveBeenCalledTimes(1);
	expect(readCommands(String(x.t.orderRow().moneyCommands))[0]?.state).toBe("completed");
	expect(x.t.orderRow().refundedAmountMinor).toBe(0);
	expect(x.gateway.callsOf("refund")).toHaveLength(1);
});

it("reconstructs a legacy rejection from an audit that also predates exact copy sets", async () => {
	const x = await fixture();
	await x.resolve("not_applied");
	vi.spyOn(x.fake, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "copies disagree", {
			captures: [
				{
					id: x.capture,
					currency: "SAR",
					observations: [
						{ source: "detail", status: "paid", capturedMinor: 10001 },
						{ source: "list", status: "paid", capturedMinor: 10003 },
					],
				},
			],
		}),
	);
	await x.post("reconcile");
	const ledger = () => readLedger(String(x.t.orderRow().appliedOperations));
	const generation = ledger().discrepancy?.captures?.[x.capture]?.generation;
	expect(
		(await x.post("resolve-capture", { captureId: x.capture, generation, capturedAmount: sar(0) }))
			.status,
	).toBe(200);
	const old = ledger();
	const captured = Object.values(old.entries).find((e) => e.kind === "captured");
	if (captured?.kind !== "captured" || !captured.decision) throw Error("no decision");
	delete captured.decision.rejectedMinor;
	captured.decision.reviewedMinor = 0;
	captured.decision.coveredMinor = 10003;
	for (const decision of old.captureDecisions ?? []) delete decision.rejectedMinor;
	x.t.orderRow().appliedOperations = writeLedger(old);
	const op = x.gateway.order(x.id).operations.find((o) => o.kind === "captured");
	if (!op) throw Error("capture missing");
	op.amountMinor = 350;
	await x.post("reconcile");
	expect(ledger().discrepancy?.captures?.[x.capture]?.observedMinor).toContain(350);
});

it("books an observed refund on a thrown reply attachment without completing the command", async () => {
	const gateway = new FakeGateway();
	const p = fakeProvider("fake", gateway, { capabilities: { refundsCarryRequestKey: true } });
	const t = await makeInstance({ gateway, providers: { fake: p } });
	const id = String(
		(await t.startCheckout({ orderReferenceId: "attachment" })).body.providerOrderId,
	);
	gateway.pay(id, 800);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	await post("reconcile");
	vi.spyOn(p, "findRefund").mockResolvedValue({ status: "inconclusive", reason: "delayed read" });
	const sent = vi.spyOn(p, "refund").mockImplementationOnce(async (_, request) => {
		gateway.order(id).operations.push({
			id: "attached",
			kind: "refunded",
			currency: "SAR",
			amountMinor: 200,
			state: "succeeded",
			requestKey: request.idempotencyKey,
			requestKeyAttribution: "observed",
		});
		throw new PaymentProviderError("fake", "lost reply", {
			order: gateway.snapshot(id),
			discrepancy: true,
		});
	});
	expect(
		(await post("refund", { merchantRefundId: "receipt", totalAmount: sar(200) })).status,
	).toBe(409);
	expect(t.orderRow().refundedAmountMinor).toBe(200);
	expect(readCommands(String(t.orderRow().moneyCommands))[0]?.state).toBe("pending");
	expect(sent).toHaveBeenCalledTimes(1);
});
