/**
 * Round 29 (engine review): the explicit, audited ownership decision (`resolve-refund-owner`) and the
 * limits it shares with `resolve-command`. These are the fixer's controls beside the reviewer's
 * reproductions (`round29-engine.test.ts`, `round29-model.test.ts`) and the generated histories
 * (`round29-attribution.test.ts`).
 */
import { expect, it, vi } from "vitest";
import type { ProviderCapabilities } from "../../src/payments/core/provider";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger, refundView } from "../../src/payments/plugins/ledger";
import { FakeGateway, fakeProvider, makeInstance } from "./_harness";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });

async function fixture(capabilities: Partial<ProviderCapabilities> = {}) {
	const gateway = new FakeGateway();
	const fake = fakeProvider("fake", gateway, {
		capabilities: { refundsCarryRequestKey: true, ...capabilities },
	});
	const t = await makeInstance({ gateway, providers: { fake } });
	const id = String((await t.startCheckout({ orderReferenceId: "owner" })).body.providerOrderId);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	gateway.pay(id, 900);
	await post("reconcile");
	vi.spyOn(fake, "findRefund").mockResolvedValue({
		status: "inconclusive",
		reason: "incomplete search",
	});
	const journal = () => readCommands(String(t.orderRow().moneyCommands));
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	const owner = (refundIds: string[], commandId: string | null, reason = "Dashboard checked") =>
		post("resolve-refund-owner", { refundIds, commandId, reason });
	return { t, gateway, fake, id, post, journal, ledger, owner };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A refund command whose dispatch never reached the provider (`dropped`). */
async function dropped(x: Fixture, reference = "lost", amount = 400) {
	x.gateway.refundMode = "dropped";
	const sent = await x.post("refund", { merchantRefundId: reference, totalAmount: sar(amount) });
	expect(sent.status).toBe(409);
	const commandId = String(sent.body.commandId);
	const entry = x.journal().find((candidate) => candidate.id === commandId);
	if (entry?.state !== "pending" || !entry.requestKey) throw new Error("missing pending command");
	x.t.ageCommands();
	const resolve = (fields: Record<string, unknown>) =>
		x.post("resolve-command", { commandId, ...fields });
	return { commandId, key: entry.requestKey, resolve };
}

function receipt(x: Fixture, id: string, amountMinor: number, key: string, confirmed: boolean) {
	const op: PaymentMoneyOperation = {
		kind: "refunded",
		id,
		state: "succeeded",
		currency: "SAR",
		amountMinor,
		requestKey: key,
		requestKeyAttribution: confirmed ? "confirmed" : "observed",
	};
	x.gateway.order(x.id).operations.push(op);
	return op;
}

it("releases a command whose key a read confirmed on a refund the operator assigns to no command", async () => {
	const x = await fixture();
	const command = await dropped(x);
	// A short dashboard refund that a read reports under the command's key, confirmed.
	receipt(x, "dashboard", 120, command.key, true);
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("pending");
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	// A confirmed carrier refuses both the denial and an ordinary disown.
	expect((await command.resolve({ outcome: "not_applied" })).status).toBe(409);
	expect(
		(await command.resolve({ outcome: "not_applied", disownRefundIds: ["dashboard"] })).status,
	).toBe(409);
	const decided = await x.owner(["dashboard"], null, "Refunded by support, not by this command");
	expect(decided.status).toBe(200);
	expect(decided.body).toMatchObject({
		ownership: "updated",
		commandId: null,
		refundIds: ["dashboard"],
		overruledKeys: [command.key],
	});
	// The decision is audited and shown on the admin order.
	expect((decided.body.order as { refundOwnership?: unknown }).refundOwnership).toEqual([
		expect.objectContaining({
			commandId: null,
			refundIds: ["dashboard"],
			overruledKeys: [command.key],
			reason: "Refunded by support, not by this command",
		}),
	]);
	// The same decision again changes nothing.
	expect((await x.owner(["dashboard"], null)).body.ownership).toBe("unchanged");
	expect(x.ledger().refundOwnership).toHaveLength(1);
	// The command no longer counts the refund, so the denial goes through; the refund stays booked.
	const released = await command.resolve({ outcome: "not_applied" });
	expect(released.status).toBe(200);
	expect(x.journal()[0]?.state).toBe("released");
	expect(x.t.orderRow().refundedAmountMinor).toBe(120);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	// Naming the refund for the command afterwards contradicts the recorded decision.
	const again = await dropped(x, "after-decision", 120);
	expect((await again.resolve({ outcome: "applied", refundId: "dashboard" })).status).toBe(409);
});

it("completes a pending command in the same write when the operator assigns it a refund recorded for another request", async () => {
	const x = await fixture();
	const command = await dropped(x);
	receipt(x, "foreign-key", 400, "foreign", true);
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("pending");
	// Naming it is refused: the provider recorded it for another request.
	expect((await command.resolve({ outcome: "applied", refundId: "foreign-key" })).status).toBe(409);
	const decided = await x.owner(["foreign-key"], command.commandId);
	expect(decided.status).toBe(200);
	expect(decided.body).toMatchObject({ ownership: "updated", overruledKeys: ["foreign"] });
	const entry = x.journal()[0];
	expect(entry?.state).toBe("completed");
	expect(entry).not.toHaveProperty("awaiting");
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
	expect(x.ledger().refundOwnership?.[0]).toMatchObject({
		commandId: command.commandId,
		requestKey: command.key,
		refundIds: ["foreign-key"],
		overruledKeys: ["foreign"],
	});
});

it("refuses an ownership decision against another command's verified result until the operator changes that result's owner", async () => {
	const x = await fixture();
	const first = await dropped(x, "first");
	const op = receipt(x, "sole-receipt", 400, first.key, true);
	await x.post("reconcile");
	expect(x.journal()[0]?.state).toBe("completed");
	const second = await dropped(x, "second");
	op.requestKey = second.key;
	await x.post("reconcile");
	expect(x.journal()[1]?.state).toBe("pending");
	// The first command's result names the receipt: the decision has to start there.
	const refused = await x.owner(["sole-receipt"], second.commandId);
	expect(refused.status).toBe(409);
	expect(refused.body.message).toContain(first.commandId);
	expect((await x.owner(["sole-receipt"], null)).status).toBe(409);
	// The first command keeps the receipt; the second command's confirmed key is overruled.
	const kept = await x.owner(["sole-receipt"], first.commandId);
	expect(kept.status).toBe(200);
	expect(kept.body.overruledKeys).toEqual([second.key]);
	expect((await second.resolve({ outcome: "not_applied" })).status).toBe(200);
	expect(x.journal().map((entry) => entry.state)).toEqual(["completed", "released"]);
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("answers 404 for an unknown command and 409 for an unrecorded refund or a released command", async () => {
	const x = await fixture();
	const command = await dropped(x);
	receipt(x, "seen", 120, "foreign", true);
	await x.post("reconcile");
	expect((await x.owner(["seen"], "no-such-command")).status).toBe(404);
	expect((await x.owner(["never-recorded"], command.commandId)).status).toBe(409);
	expect((await command.resolve({ outcome: "not_applied" })).status).toBe(200);
	expect((await x.owner(["seen"], command.commandId)).status).toBe(409);
	expect(x.ledger().refundOwnership).toBeUndefined();
});

it("takes up to 1000 named refunds in either field combination and refuses more with 400", async () => {
	const x = await fixture();
	const command = await dropped(x);
	const ids = (n: number) => Array.from({ length: n }, (_, i) => `r-${i}`);
	// One more than the limit is refused before the engine runs, in the array or the scalar field.
	expect((await command.resolve({ outcome: "applied", refundIds: ids(1001) })).status).toBe(400);
	expect(
		(await command.resolve({ outcome: "applied", refundId: "extra", refundIds: ids(1000) })).status,
	).toBe(400);
	expect(
		(await command.resolve({ outcome: "not_applied", disownRefundIds: ids(1001) })).status,
	).toBe(400);
	expect((await x.owner(ids(1001), command.commandId)).status).toBe(400);
	expect(
		(
			await x.post("resolve-refund-owner", {
				refundId: "extra",
				refundIds: ids(1000),
				commandId: command.commandId,
				reason: "Dashboard checked",
			})
		).status,
	).toBe(400);
	expect(x.journal()[0]?.state).toBe("pending");
	// At the limit the request is well formed and the engine judges the evidence: none of these
	// refunds is recorded, so there is no carrier to disown and no recorded refund to assign (409).
	expect(
		(await command.resolve({ outcome: "not_applied", disownRefundIds: ids(1000) })).status,
	).toBe(409);
	expect((await x.owner(ids(1000), command.commandId)).status).toBe(409);
	// Naming refunds no read recorded yet is an operator hold that waits for them.
	expect((await command.resolve({ outcome: "applied", refundIds: ids(1000) })).status).toBe(200);
	const entry = x.journal()[0];
	if (entry?.state !== "completed" || !entry.awaiting) throw new Error("expected a hold");
	expect(entry.awaiting.refundIds).toHaveLength(1000);
});

it("closes a split whose every part failed at zero refunded", async () => {
	const x = await fixture({ multipleRefunds: true });
	vi.spyOn(x.fake, "refund").mockImplementationOnce(async (_, request) => {
		for (const [id, amountMinor] of [
			["part-a", 120],
			["part-b", 280],
		] as const)
			x.gateway.order(x.id).operations.push({
				id,
				kind: "refunded",
				state: "failed",
				currency: "SAR",
				amountMinor,
				requestKey: request.idempotencyKey,
				requestKeyAttribution: "confirmed",
			});
		throw new Error("connection lost after the request was processed");
	});
	const sent = await x.post("refund", { merchantRefundId: "split", totalAmount: sar(400) });
	expect(sent.status).toBe(409);
	await x.post("reconcile");
	x.t.ageCommands();
	// Neither failure reports 0 or the requested 400, so neither proves the request failed on its own.
	expect(x.journal()[0]?.state).toBe("pending");
	const done = await x.post("resolve-command", {
		commandId: sent.body.commandId,
		outcome: "applied",
		refundIds: ["part-a", "part-b"],
	});
	expect(done.status).toBe(200);
	const entry = x.journal()[0];
	expect(entry?.state).toBe("completed");
	expect(entry).not.toHaveProperty("awaiting");
	if (entry?.state !== "completed") throw new Error("not completed");
	expect(entry.result).toMatchObject({ amountMinor: 0, state: "failed" });
	expect(x.t.orderRow().refundedAmountMinor).toBe(0);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(0);
});

it("names a refund disowned for an earlier command after a same-key reissue", async () => {
	const x = await fixture();
	const first = await dropped(x);
	const dashboard = receipt(x, "dashboard", 400, first.key, false);
	await x.post("reconcile");
	expect(
		(await first.resolve({ outcome: "not_applied", disownRefundIds: ["dashboard"] })).status,
	).toBe(200);
	const reissue = await dropped(x);
	expect(reissue.key).toBe(first.key);
	dashboard.requestKeyAttribution = "confirmed";
	await x.post("reconcile");
	// The confirmation lands on a refund already disowned for this key: the reissue waits.
	expect(x.journal()[1]?.state).toBe("pending");
	// The provider deduplicated the same-key request onto that refund: the operator names it.
	const named = await reissue.resolve({ outcome: "applied", refundId: "dashboard" });
	expect(named.status).toBe(200);
	expect(x.journal()[1]?.state).toBe("completed");
	expect(x.journal()[1]).not.toHaveProperty("awaiting");
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});

it("keeps a direct reply's key on a receipt another confirmed key claims, so it cannot be disowned", async () => {
	const x = await fixture({ replayableRefundWindowMs: 86_400_000 });
	x.gateway.refundMode = "lost";
	const body = { merchantRefundId: "replied", totalAmount: sar(400) };
	const sent = await x.post("refund", body);
	expect(sent.status).toBe(409);
	const op = x.gateway.order(x.id).operations.find((o) => o.kind === "refunded");
	if (!op) throw new Error("the lost refund left nothing on the provider");
	op.requestKey = "foreign";
	op.requestKeyAttribution = "confirmed";
	await x.post("reconcile");
	// A re-send inside the replay window answers with the same refund: the provider's own answer to
	// this request, while a read confirmed another request's key on that refund.
	vi.spyOn(x.fake, "refund").mockResolvedValue({
		refundId: op.id,
		providerOrderId: x.id,
		amountMinor: 400,
		state: "succeeded",
		raw: { replayed: true },
	});
	x.t.ageCommands();
	expect((await x.post("refund", body)).status).toBe(409);
	const entry = Object.values(x.ledger().entries).find((candidate) => candidate.id === op.id);
	if (entry?.kind !== "refunded") throw new Error("missing refund entry");
	const key = readCommands(String(x.t.orderRow().moneyCommands))[0];
	if (key?.state !== "pending" || !key.requestKey) throw new Error("command not pending");
	expect(refundView(entry).identity.requestKeys).toEqual(
		expect.arrayContaining([{ key: "foreign" }, { key: key.requestKey }]),
	);
	x.t.ageCommands();
	const resolve = (fields: Record<string, unknown>) =>
		x.post("resolve-command", { commandId: sent.body.commandId, ...fields });
	expect((await resolve({ outcome: "not_applied", disownRefundIds: [op.id] })).status).toBe(409);
	const named = await resolve({ outcome: "applied", refundId: op.id });
	expect(named.status).toBe(200);
	expect(named.body.overruledKeys).toEqual(["foreign"]);
	expect(x.journal()[0]?.state).toBe("completed");
	expect(x.t.orderRow().refundedAmountMinor).toBe(400);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
});
