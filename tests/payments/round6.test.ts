/**
 * Round-6 review repros, ported to the derived ledger. Each test names the finding it proves; the
 * table in the round-7 report maps findings to these tests. Under the unique-operation-ID contract
 * (`PaymentMoneyOperation.id`) a native ID never names two refunds, so the old "generation" and
 * "baseline" vocabulary is gone: evidence under one ID is merged, and a report that cannot be about
 * the request (another key, another reference, an impossible amount) is not evidence about it.
 */
import { expect, it } from "vitest";
import type { PaymentMoneyOperation, PaymentOrderState } from "../../src/payments/core/types";
import { readCallbacks, readCommands } from "../../src/payments/plugins/journals";
import { writeLedger } from "../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../src/payments/plugins/order";
import { snapshotFacts } from "../../src/payments/plugins/reconcile";
import { needsReconcile } from "../../src/payments/plugins/schedule";
import { deferred, ledgerJson, ledgerOf, makeInstance, settledCheckout } from "./_harness";

const provider = { id: "fake" };
const target = {
	operation: "refund",
	currency: "SAR",
	amountMinor: 3000,
	requestKey: "current-key",
	reference: "current",
	providerOrderId: "payment",
	reservedAt: 1,
};
const entry = { id: "reservation", key: JSON.stringify(["refund", "current"]), hash: "hash" };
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
function apply(row: OrderRecord, ...facts: OrderFact[]): OrderRecord {
	return {
		...row,
		...reduceFacts(row, provider, facts, { owes: () => true, logger: { warn() {} } }).patch,
	};
}
function reversal(id: string, amountMinor: number): OrderFact {
	return { kind: "voided", id, amountMinor };
}
function refund(state: "pending" | "failed" | "succeeded", amountMinor: number): OrderFact {
	return { kind: "refund", currency: "SAR", id: "native", state, amountMinor };
}
/** A provider read of the order: the reducer records it and settles the claims it proves. */
function reconcile(
	row: OrderRecord,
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
	return apply(row, ...snapshotFacts(row, remote));
}
/** An operator hold: the command completed by an operator, naming `native`, awaiting its record. */
function held(extra: Record<string, unknown> = {}) {
	return JSON.stringify([
		{
			...entry,
			state: "completed",
			result: {},
			awaiting: { ...target, refundId: "native", ...extra },
		},
	]);
}
const failed = {
	id: "native",
	kind: "refunded",
	currency: "SAR",
	amountMinor: 0,
	state: "failed",
} as const;

// Blocker 3: a different request's failure releases reserved money.
it("keeps a named hold when a zero failure explicitly names another request key", () => {
	const after = reconcile(captured({ moneyCommands: held() }), [
		{ ...failed, requestKey: "other-key" },
	]);
	expect(refundableMinor(after)).toBe(7000);
	expect(readCommands(after.moneyCommands)[0]).toHaveProperty("awaiting");
});

// Blocker 2: the journal can complete before the reducer books the identified refund.
it("retains an exact-key pending refund's 3000 beside an earlier 1000 failure report for its ID", () => {
	const old = apply(captured(), refund("failed", 1000));
	const row = {
		...old,
		moneyCommands: JSON.stringify([{ ...entry, ...target, state: "pending" }]),
	};
	const after = reconcile(row, [
		{ ...failed, amountMinor: 3000, state: "pending", requestKey: target.requestKey },
	]);
	// The command completes in the same write that books the operation it names.
	expect(readCommands(after.moneyCommands)[0]).toMatchObject({
		state: "completed",
		result: { refundId: "native", state: "pending" },
	});
	expect(after.pendingRefundAmountMinor).toBe(3000);
	expect(refundableMinor(after)).toBe(7000);
});

// Blocker 3.
it("keeps an open refund when a later zero failure names a different request key", () => {
	const row = {
		...captured(),
		moneyCommands: JSON.stringify([{ ...entry, ...target, state: "pending" }]),
	};
	const open = reconcile(row, [
		{ ...failed, amountMinor: 3000, state: "pending", requestKey: target.requestKey },
	]);
	expect(open.pendingRefundAmountMinor).toBe(3000);
	const after = reconcile(open, [{ ...failed, requestKey: "other-key" }]);
	expect(after.pendingRefundAmountMinor).toBe(3000);
	expect(refundableMinor(after)).toBe(7000);
});

// Blocker 4: a void's remaining amount is lost unless the provider repeats it.
it("books a known full void when the refund failure arrives alone", () => {
	const open = apply(captured(), refund("pending", 3000));
	const partlyVoided = apply(open, reversal("v", 10000));
	expect(partlyVoided).toMatchObject({ voidedAmountMinor: 7000, status: "voided" });
	expect(refundableMinor(partlyVoided)).toBe(0);
	const after = apply(partlyVoided, refund("failed", 0));
	expect(needsReconcile(after)).toBe(false);
	expect(after.voidedAmountMinor).toBe(10000);
	expect(refundableMinor(after)).toBe(0);
});

// Blocker 4, second half. The pre-upgrade bare key is gone with the old ledger; what remains is
// that a recorded void books what its amount allows on any write, whatever the columns said.
// Round 7 (P-G): reversals are announced as one order total, so the ledger keeps what the last
// `voided` callback reported, and a follow-up's ID carries its sequence number.
it("a void recorded at its full amount books in full on the next write", () => {
	const stale = captured({
		status: "voided",
		voidedAmountMinor: 7000,
		appliedOperations: JSON.stringify({
			entries: {
				"fake:captured:payment": {
					kind: "captured",
					id: "payment",
					amountMinor: 10000,
					announced: 10000,
				},
				"fake:voided:v": { kind: "voided", id: "v", amountMinor: 10000 },
			},
			announcedVoid: { total: 7000, count: 1 },
		}),
	});
	const after = apply(stale, reversal("v", 10000));
	expect(after.voidedAmountMinor).toBe(10000);
	expect(readCallbacks(after.callbacks).owed).toEqual([
		expect.objectContaining({
			type: "voided",
			id: "fake:voided:v:2",
			amountMinor: 3000,
			totals: { capturedAmountMinor: 10000, refundedAmountMinor: 0, voidedAmountMinor: 10000 },
		}),
	]);
});

// Important: two void callbacks share one callback ID.
it("booking a remainder and a distinct native void produces one callback per delta", () => {
	const open = apply(captured(), refund("pending", 5000));
	const first = apply(open, reversal("v", 6000));
	const second = apply(first, refund("failed", 0), reversal("v", 6000));
	const last = apply(second, reversal("v:6000", 2000));
	expect(last.voidedAmountMinor).toBe(8000);
	const deltas = readCallbacks(last.callbacks).owed.filter((c) => c.type === "voided");
	expect(deltas.map((c) => c.amountMinor)).toEqual([5000, 1000, 2000]);
	expect(new Set(deltas.map((c) => c.id)).size).toBe(3);
});

// Blocker 1: a single native refund can discharge two operator holds.
it("lets one command own a native ID; a second claim on it answers 409", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "two-holds" });
	const base = `/gcc-payments/admin/orders/${providerOrderId}`;
	t.gateway.refundMode = "dropped";
	t.gateway.refundLookup = "inconclusive";
	const row = t.orderRow("two-holds");
	row.appliedOperations = writeLedger({
		entries: {
			...ledgerOf(row),
			"fake:refunded:native": { kind: "refunded", id: "native", failed: [{ amountMinor: 1000 }] },
		},
	});
	async function confirm(reference: string) {
		const req = await t.http("POST", `${base}/refund`, {
			headers: t.adminHeaders,
			body: { merchantRefundId: reference, totalAmount: { amount: "30.00", currency: "SAR" } },
		});
		expect(req.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
		t.ageCommands();
		return t.http("POST", `${base}/resolve-command`, {
			headers: t.adminHeaders,
			body: { commandId: req.body.commandId, outcome: "applied", refundId: "native" },
		});
	}
	expect((await confirm("first")).status).toBe(200);
	const other = await confirm("second");
	expect(other.status).toBe(409);
	expect(other.body.code).toBe("MONEY_COMMAND_CONFLICT");
	t.gateway
		.order(providerOrderId)
		.operations.push({ ...failed, state: "succeeded", amountMinor: 3000 });
	await t.webhook({ type: "updated", orderId: providerOrderId });
	// Round 21 (freeze and decide) changed this expectation: the planted failure of 1000 does not
	// account for a refund that settled 3000 in full, so the success freezes the refund as a dispute
	// (it used to book 3000 at once). The claim stays reserved and the refused command still reserves
	// its 3000, so availability is the same; the operator's decision books the 3000.
	expect(t.orderRow("two-holds")).toMatchObject({
		refundedAmountMinor: 0,
		pendingRefundAmountMinor: 3000,
	});
	expect(refundableMinor(t.orderRow("two-holds") as unknown as OrderRecord)).toBe(4000);
	expect((await decideDispute(t, providerOrderId, "native", "30.00")).status).toBe(200);
	expect(t.orderRow("two-holds").refundedAmountMinor).toBe(3000);
	expect(refundableMinor(t.orderRow("two-holds") as unknown as OrderRecord)).toBe(4000);
});

/** An operator's decision on a disputed refund, naming the generation the order view shows. */
async function decideDispute(
	t: Awaited<ReturnType<typeof makeInstance>>,
	providerOrderId: string,
	refundId: string,
	amount: string,
) {
	const base = `/gcc-payments/admin/orders/${providerOrderId}`;
	const order = await t.http("GET", base, { headers: t.adminHeaders });
	const open = (order.body.openRefunds as Array<{ refundId: string; generation?: string }>).find(
		(refund) => refund.refundId === refundId,
	);
	return t.http("POST", `${base}/resolve-refund`, {
		headers: t.adminHeaders,
		body: {
			refundId,
			settledAmount: { amount, currency: "SAR" },
			generation: open?.generation,
		},
	});
}

// Blocker 3 / round-5 finding 11: the identity lookup accepts an impossible failure amount.
it("identity lookup refuses a 1000-unit failure for a pending 3000-unit dispatch", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "lookup" });
	const fake = t.providers.fake;
	if (!fake) throw new Error("no fake provider");
	t.gateway.refundMode = "dropped";
	const req = () =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/refund`, {
			headers: t.adminHeaders,
			body: { merchantRefundId: "ref", totalAmount: { amount: "30.00", currency: "SAR" } },
		});
	expect((await req()).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	fake.findRefund = async (_id, args) => ({
		status: "found",
		operation: { ...failed, requestKey: args.idempotencyKey, amountMinor: 1000 },
	});
	expect((await req()).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	expect(refundableMinor(t.orderRow("lookup") as unknown as OrderRecord)).toBe(7000);
});

// Important: a partial-payment decision can outlive the money it evaluates.
it("reads the committed full reversal after a slow partial-payment decision", async () => {
	const entered = deferred();
	const finish = deferred();
	const t = await makeInstance({
		checkout: {
			acceptPartialPayment: async () => {
				entered.resolve();
				await finish.promise;
				return true;
			},
		},
	});
	const res = await t.startCheckout({ orderReferenceId: "slow-policy" });
	const id = String(res.body.providerOrderId);
	t.gateway.pay(id, 5000);
	const returning = t.http("GET", t.returnUrl());
	await entered.promise;
	try {
		t.gateway.voidPayment(id);
		expect((await t.webhook({ type: "voided", orderId: id })).status).toBe(200);
		expect(t.orderRow("slow-policy").voidedAmountMinor).toBe(5000);
	} finally {
		finish.resolve();
	}
	expect((await returning).location).toContain("/payment/failure");
});

// Round-5 finding 6 control. Legacy IDs are gone (no old journals exist); every reservation has a
// UUID from the start, and it keeps working across concurrent resolutions and reference reuse.
it("command IDs survive concurrent resolutions and later reference reuse", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "ids" });
	const base = `/gcc-payments/admin/orders/${providerOrderId}`;
	t.gateway.refundMode = "dropped";
	t.gateway.refundLookup = "inconclusive";
	const body = {
		totalAmount: { amount: "30.00", currency: "SAR" },
		merchantRefundId: target.reference,
	};
	const lost = await t.http("POST", `${base}/refund`, { headers: t.adminHeaders, body });
	const id = String(lost.body.commandId);
	expect(id).toMatch(/^[0-9a-f-]{36}$/);
	t.ageCommands();
	const resolve = () =>
		t.http("POST", `${base}/resolve-command`, {
			headers: t.adminHeaders,
			body: { commandId: id, outcome: "not_applied" },
		});
	expect((await Promise.all([resolve(), resolve()])).map((r) => r.body.command).sort()).toEqual([
		"released",
		"unchanged",
	]);
	await t.http("POST", `${base}/refund`, { headers: t.adminHeaders, body });
	expect((await resolve()).body.command).toBe("unchanged");
	const active = readCommands(String(t.orderRow("ids").moneyCommands)).find(
		(c) => c.state === "pending",
	);
	expect(active).toBeDefined();
	expect(active?.id).not.toBe(id);
});

// Important: stronger provider evidence can be unreachable (a terminal list entry suppressed the
// individual read).
it("reads the named ID when the list still holds a terminal failure under it", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "lagging-list" });
	const base = `/gcc-payments/admin/orders/${providerOrderId}`;
	const previous = { ...failed, reference: "older", amountMinor: 1000 };
	t.gateway.order(providerOrderId).operations.push(previous);
	await t.webhook({ type: "updated", orderId: providerOrderId });
	t.gateway.refundMode = "dropped";
	t.gateway.refundLookup = "inconclusive";
	const lost = await t.http("POST", `${base}/refund`, {
		headers: t.adminHeaders,
		body: { merchantRefundId: "current", totalAmount: { currency: "SAR", amount: "30.00" } },
	});
	expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.ageCommands();
	const fake = t.providers.fake;
	if (!fake) throw new Error("no fake provider");
	fake.fetchRefund = async () => ({
		...failed,
		amountMinor: 3000,
		state: "succeeded",
		reference: "current",
	});
	const response = await t.http("POST", `${base}/resolve-command`, {
		headers: t.adminHeaders,
		body: { commandId: lost.body.commandId, refundId: "native", outcome: "applied" },
	});
	expect(response.status).toBe(200);
	// Round 21 (freeze and decide) changed this expectation: the named read is made, and its success
	// under reference "current" contradicts the list's failure under reference "older" for the same
	// native ID (one native ID names one refund), so the refund is frozen with its 3000 claim reserved
	// instead of booked at once. The command is answered; the operator's decision books the money.
	expect(response.body.order).toMatchObject({
		refundedAmountMinor: 0,
		pendingRefundAmountMinor: 3000,
		commands: [],
	});
	expect((await decideDispute(t, providerOrderId, "native", "30.00")).status).toBe(200);
	expect(t.orderRow("lagging-list").refundedAmountMinor).toBe(3000);
});

// Important: a genuinely identified failure can never replace its baseline.
it("an identified zero failure releases the hold beside an earlier failure report", () => {
	const old = apply(captured(), {
		...failed,
		kind: "refund",
		amountMinor: 1000,
		reference: "prior",
	});
	const after = reconcile({ ...old, moneyCommands: held() }, [
		{ ...failed, requestKey: target.requestKey, reference: target.reference },
	]);
	expect(refundableMinor(after)).toBe(10000);
	expect(readCommands(after.moneyCommands)[0]).not.toHaveProperty("awaiting");
});

// Blocker 5: successful refunds and voids do not commute.
it("books a 7000 void and a 3000 successful refund in either delivery order", () => {
	const open = apply(captured(), refund("pending", 3000));
	const done = refund("succeeded", 3000);
	const v = reversal("v", 7000);
	const orders = [apply(apply(open, v), done), apply(apply(open, done), v), apply(open, done, v)];
	for (const row of orders) {
		expect(row).toMatchObject({
			voidedAmountMinor: 7000,
			refundedAmountMinor: 3000,
			pendingRefundAmountMinor: 0,
			status: "voided",
		});
		expect(refundableMinor(row)).toBe(0);
	}
});

// Important: a sparse status report can expand a quantified partial void.
it("a status-only repeat cannot expand the same previously quantified partial reversal", () => {
	const row = apply(captured(), reversal("payment", 3000));
	const remote: PaymentOrderState = {
		raw: {},
		providerOrderId: "payment",
		status: "voided",
		totalAmount: { currency: "SAR", amount: "100.00" },
		capturedAmountMinor: 10000,
		refundedAmountMinor: 0,
		operations: [{ id: "payment", kind: "captured", currency: "SAR", amountMinor: 10000 }],
	};
	expect(apply(row, ...snapshotFacts(row, remote)).voidedAmountMinor).toBe(3000);
	// In the other order the explicit amount still wins over the sparse report.
	const sparseFirst = apply(captured(), ...snapshotFacts(captured(), remote));
	expect(apply(sparseFirst, reversal("payment", 3000)).voidedAmountMinor).toBe(3000);
});

// Important: resolution replay returns an incorrect native ID.
it("an operator's original typo cannot remain the recorded ID after identity proves another", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "proof-after-typo" });
	t.gateway.refundMode = "dropped";
	t.gateway.refundLookup = "inconclusive";
	const base = `/gcc-payments/admin/orders/${providerOrderId}`;
	const post = (endpoint: string, body: Record<string, unknown>) =>
		t.http("POST", base + endpoint, { headers: t.adminHeaders, body });
	const body = { merchantRefundId: "current", totalAmount: { currency: "SAR", amount: "30.00" } };
	const lost = await post("/refund", body);
	t.ageCommands();
	const resolve = (refundId: string) =>
		post("/resolve-command", { commandId: lost.body.commandId, outcome: "applied", refundId });
	expect((await resolve("typo")).status).toBe(200);
	// Identity that outranks the operator's named ID: the command's own request key (round 9
	// important 5). A merchant reference alone never replaces a named correction.
	const [held] = readCommands(String(t.orderRow("proof-after-typo").moneyCommands));
	const requestKey = held?.state === "completed" ? String(held.awaiting?.requestKey) : "";
	t.gateway.order(providerOrderId).operations.push({
		...failed,
		id: "verified",
		amountMinor: 3000,
		reference: "current",
		requestKey,
		state: "succeeded",
	});
	await t.webhook({ type: "updated", orderId: providerOrderId });
	expect(t.orderRow("proof-after-typo").refundedAmountMinor).toBe(3000);
	const replay = await post("/refund", body);
	const correction = await resolve("verified");
	expect({ id: replay.body.refundId, correctionStatus: correction.status }).toEqual({
		id: "verified",
		correctionStatus: 200,
	});
});

// Important: known ambiguity disappears between reads.
it("keeps reference-only attribution ambiguous across overlapping partial reads", () => {
	const earlier = apply(captured(), {
		kind: "refund",
		id: "old",
		state: "failed",
		amountMinor: 3000,
		currency: "SAR",
		reference: "current",
	});
	const row = {
		...earlier,
		moneyCommands: JSON.stringify([{ ...target, ...entry, state: "pending" }]),
	};
	const after = reconcile(row, [
		{ ...failed, id: "new", amountMinor: 3000, state: "pending", reference: "current" },
	]);
	expect(after.pendingRefundAmountMinor).toBe(3000);
	expect(readCommands(after.moneyCommands)[0]?.state).toBe("pending");
	expect(refundableMinor(after)).toBe(4000);
});

// Blocker 6: a first local observation cannot identify an anonymous failure.
it("refuses an anonymous zero failure under the hold's ID without identity or a terminal fact", () => {
	const after = reconcile(captured({ moneyCommands: held() }), [failed]);
	expect(refundableMinor(after)).toBe(7000);
	expect(readCommands(after.moneyCommands)[0]).toHaveProperty("awaiting");
});

// Blocker 6, the accepted evidence: a payment-wide terminal fact with nothing refunded.
it("releases the hold on an anonymous zero failure once the whole payment is reversed", () => {
	const after = reconcile(
		captured({ moneyCommands: held() }),
		[failed, { kind: "voided", id: "v", amountMinor: 10000, currency: "SAR" }],
		"voided",
	);
	expect(readCommands(after.moneyCommands)[0]).not.toHaveProperty("awaiting");
	expect(after).toMatchObject({ voidedAmountMinor: 10000, refundedAmountMinor: 0 });
	expect(refundableMinor(after)).toBe(0);
});

// Important: an identified pending record stays reserved when the individual reader fails.
it("settles an identified pending record through findRefund when its individual read stays unavailable", async () => {
	const t = await makeInstance();
	t.gateway.refundMode = "pending";
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "pending-lookup" });
	const base = `/gcc-payments/admin/orders/${providerOrderId}`;
	const accepted = await t.http("POST", `${base}/refund`, {
		headers: t.adminHeaders,
		body: { totalAmount: { currency: "SAR", amount: "30.00" }, merchantRefundId: "current" },
	});
	expect(accepted.body.state).toBe("pending");
	const fake = t.providers.fake;
	if (!fake) throw new Error("no fake provider");
	fake.fetchRefund = async () => {
		throw new Error("refund detail unavailable");
	};
	fake.findRefund = async (_order, request) => ({
		status: "found",
		operation: {
			...failed,
			id: String(accepted.body.refundId),
			requestKey: request.idempotencyKey,
			amountMinor: 3000,
			state: "succeeded",
		},
	});
	await t.http("POST", `${base}/reconcile`, { headers: t.adminHeaders, body: {} });
	expect(t.orderRow("pending-lookup").refundedAmountMinor).toBe(3000);
});

// Important: an invalid direct void amount corrupts the ledger.
it("rejects a negative direct void amount before changing a balance", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "bad-amount" });
	const fake = t.providers.fake;
	if (!fake) throw new Error("no fake provider");
	fake.voidPayment = async () => {
		t.gateway.setStatus(providerOrderId, "voided");
		return { providerOrderId, status: "voided", voidId: "native", amountMinor: -1000, raw: {} };
	};
	const reply = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/void`, {
		headers: t.adminHeaders,
		body: {},
	});
	expect(reply.status).toBe(409);
	expect(reply.body.code).toBe("VOID_OUTCOME_UNKNOWN");
	expect(reply.body.commandId).toEqual(expect.any(String));
	const row = t.orderRow("bad-amount") as unknown as OrderRecord;
	// Round 7 (P-A): the read the void was verified against is still recorded. It reports the
	// payment voided through its status alone, so the reversal books the rest; the reply's negative
	// amount never reaches the ledger under its native ID.
	expect(ledgerOf(row)["fake:voided:native"]).toBeUndefined();
	expect([row.voidedAmountMinor, refundableMinor(row)]).toEqual([10000, 0]);
});

// Blocker 5, second half: the void calculation ignored operator holds.
it("a void leaves room for a 3000 refund already confirmed by an operator", () => {
	const row = captured({ moneyCommands: held() });
	const voided = apply(row, reversal("v", 10000));
	expect(voided.voidedAmountMinor).toBe(7000);
	// The native refund arrives after the provider's gross reversal report.
	const after = apply(voided, refund("succeeded", 3000));
	expect(after).toMatchObject({ refundedAmountMinor: 3000, voidedAmountMinor: 7000 });
	expect(readCommands(after.moneyCommands)[0]).not.toHaveProperty("awaiting");
});

// Judgment call: a different merchant reference on the named ID.
it("a named refund carrying another merchant reference cannot clear a hold via findRefund", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "foreign-ref" });
	const base = `/gcc-payments/admin/orders/${providerOrderId}`;
	t.gateway.refundMode = "dropped";
	const lost = await t.http("POST", `${base}/refund`, {
		headers: t.adminHeaders,
		body: { totalAmount: { amount: "30.00", currency: "SAR" }, merchantRefundId: "current" },
	});
	t.ageCommands();
	const fake = t.providers.fake;
	if (!fake) throw new Error("no fake provider");
	fake.findRefund = async () => ({
		status: "found",
		operation: { ...failed, amountMinor: 0, reference: "previous-ref" },
	});
	const resolution = await t.http("POST", `${base}/resolve-command`, {
		headers: t.adminHeaders,
		body: { commandId: lost.body.commandId, outcome: "applied", refundId: "native" },
	});
	expect(resolution.status).toBe(200);
	expect(refundableMinor(t.orderRow("foreign-ref") as unknown as OrderRecord)).toBe(7000);
});

// Judgment call control: multiple callbacks for one void, one per booked delta.
it("delivers one delta per booking across independent failures and repeated webhook reads", async () => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "three-deltas" });
	const remote = t.gateway.order(providerOrderId);
	remote.operations.push(
		{ ...failed, id: "a", state: "pending", amountMinor: 1000 },
		{ ...failed, id: "b", state: "pending", amountMinor: 2000 },
	);
	t.gateway.voidPayment(providerOrderId);
	async function readTwice() {
		for (let pass = 0; pass < 2; pass++) {
			expect((await t.webhook({ type: "updated", orderId: providerOrderId })).status).toBe(200);
		}
	}
	await readTwice();
	t.gateway.settleRefund(providerOrderId, "a", "failed");
	await readTwice();
	t.gateway.settleRefund(providerOrderId, "b", "failed");
	await readTwice();
	const callbacks = t.callbacksOf("onVoided");
	expect(callbacks.map((c) => c.ctx.event)).toEqual(
		[7000, 1000, 2000].map((amountMinor) => expect.objectContaining({ amountMinor })),
	);
	expect(new Set(callbacks.map((c) => c.ctx.callbackId)).size).toBe(3);
	expect(t.orderRow("three-deltas").voidedAmountMinor).toBe(10000);
});
