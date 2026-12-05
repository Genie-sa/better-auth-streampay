import { describe, expect, it, vi } from "vitest";
import {
	identityRefusal,
	observedOrderOf,
	PaymentProviderError,
} from "../../src/payments/core/errors";
import { incompleteFields } from "../../src/payments/core/incomplete";
import { readLedger, writeLedger } from "../../src/payments/plugins/ledger";
import { type OrderFact, type OrderRecord, reduceFacts } from "../../src/payments/plugins/order";
import { judgePassReads, reconcileOrder } from "../../src/payments/plugins/reconcile";
import { makeInstance, settledCheckout } from "./_harness";

import { tapApi } from "./_tap-api";
import { chargeFixture, logs, refundFixture } from "./providers/tap/helpers";

const refund = (id: string, amountMinor: number) => ({
	id,
	kind: "refunded" as const,
	state: "succeeded" as const,
	amountMinor,
	currency: "SAR" as const,
});

async function setup() {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t);
	const provider = t.providers.fake;
	if (!provider?.fetchRefund) throw new Error("fixture needs a refund reader");
	const snapshot = () => t.gateway.snapshot(providerOrderId);
	const row = () => t.orderRow() as unknown as OrderRecord;
	const verify = (id: string) =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/verify-refunds`, {
			headers: t.adminHeaders,
			body: { refundIds: [id] },
		});
	return { t, providerOrderId, provider, snapshot, row, verify };
}

it.each([
	"returned",
	"attached",
] as const)("accounts for the invoice %s by a named refund read", async (mode) => {
	const { t, providerOrderId, provider, snapshot, row, verify } = await setup();
	const named = refund("named", 125);
	const sibling = refund("sibling", 75);
	t.gateway.order(providerOrderId).operations.push(named, sibling);
	const order = snapshot();
	vi.spyOn(provider, "fetchRefund").mockImplementation(async () => {
		if (mode === "attached")
			throw new PaymentProviderError(provider.id, "refund detail unavailable", { order });
		return { ...named, order };
	});
	expect((await verify(named.id)).status).toBe(200);
	expect(row().refundedAmountMinor).toBe(200);
});

it("schedules discovery for an incomplete invoice observed during verification", async () => {
	const { provider, snapshot, row, verify } = await setup();
	const named = refund("named", 125);
	const current = snapshot();
	const order = {
		...current,
		operations: [...(current.operations ?? []), named],
		refundedAmountMinor: 125,
		incomplete: "refund history truncated",
		incompleteKind: "limit" as const,
	};
	vi.spyOn(provider, "fetchRefund").mockResolvedValue({ ...named, order });
	expect((await verify(named.id)).status).toBe(200);
	expect(row().refundedAmountMinor).toBe(125);
	expect(readLedger(row().appliedOperations).incompleteRead).toBeDefined();
});

it("reports a zero-amount unknown observation without claiming a ledger booking", async () => {
	const { provider, row, verify } = await setup();
	vi.spyOn(provider, "fetchRefund").mockResolvedValue({
		...refund("unsettled", 0),
		state: "unknown",
	});
	const response = await verify("unsettled");
	expect(response.status).toBe(200);
	expect(
		Object.values(readLedger(row().appliedOperations).entries).some((e) => e.id === "unsettled"),
	).toBe(false);
	expect(response.body.refunds).not.toContainEqual(expect.objectContaining({ outcome: "booked" }));
});

it("converges to one booking when a named verification overlaps an ordinary reconcile", async () => {
	const { t, providerOrderId, row, verify } = await setup();
	t.gateway.order(providerOrderId).operations.push(refund("receipt", 125));
	const [response, reconciled] = await Promise.all([
		verify("receipt"),
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/reconcile`, {
			headers: t.adminHeaders,
			body: {},
		}),
	]);
	expect(reconciled.status).toBe(200);
	expect(t.callbacksOf("onRefunded")).toHaveLength(1);
	expect(response.status).toBe(200);
	expect(row().refundedAmountMinor).toBe(125);
	expect(readLedger(row().appliedOperations).refundVerifications).toHaveLength(1);
	expect(t.gateway.callsOf("refund")).toHaveLength(0);
});

it("reports each distinct reason for bounded reads", async () => {
	const { snapshot } = await setup();
	const bounded = (reason: string) => ({
		...snapshot(),
		incomplete: reason,
		incompleteKind: "limit" as const,
	});
	expect(
		judgePassReads(bounded("pages"), [bounded("detail budget"), bounded("pages")]),
	).toMatchObject({
		complete: false,
		bounded: true,
		limit: "pages; detail budget",
	});
});

it("terminates on a cycle of ordinary error causes", () => {
	const first = new Error("first");
	const second = new Error("second", { cause: first });
	first.cause = second;
	expect(observedOrderOf(first)).toBeUndefined();
});

it("records which named document raised a discrepancy even when the error lists no IDs", async () => {
	const { provider, row, verify } = await setup();
	vi.spyOn(provider, "fetchRefund").mockRejectedValue(
		new PaymentProviderError("fake", "inconsistent document", { discrepancy: true }),
	);
	const response = await verify("statement-item");
	expect(response.status).toBe(200);
	const block = readLedger(row().appliedOperations).discrepancy;
	expect(block).toBeDefined();
	expect(block?.refundIds ?? []).toContain("statement-item");
});

it("keeps the reservation on a blocked statement with disputed settlement evidence", async () => {
	const { t, providerOrderId, provider, row, snapshot } = await setup();
	const pending = { ...refund("disputed", 125), state: "pending" as const };
	const current = snapshot();
	const local = row();
	const ledger = readLedger(local.appliedOperations);
	ledger.discrepancy = {
		reason: "independent unresolved balance",
		observedAt: new Date().toISOString(),
		generation: "hold",
		unexplained: {
			refunds: { requiredMinor: 1, unexplainedMinor: 1, raisedAt: new Date().toISOString() },
		},
	};
	local.appliedOperations = writeLedger(ledger);
	// Round 18 DECISION (engine blocker 1): the dispute travels as structured evidence on the
	// operation (`disputed: true`, what the Tap adapter now sets for opposite finals), not only in
	// the free-text reason. The reviewer's draft snapshot carried the reason alone.
	vi.spyOn(provider, "fetchOrder").mockResolvedValue({
		...current,
		operations: [...(current.operations ?? []), { ...pending, disputed: true }],
		incomplete: "disputed shows opposite final states",
		incompleteKind: "gap",
	});
	vi.spyOn(provider, "fetchRefund").mockResolvedValue({ ...pending, state: "failed" });
	const pass = await reconcileOrder(
		await t.context(),
		{ callbacks: undefined },
		provider,
		local,
		providerOrderId,
	);
	expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("hold");
	expect(pass.order.pendingRefundAmountMinor).toBe(125);
});

it("reaches each independently readable known omission across successive detail budgets", async () => {
	const { provider } = tapApi();
	const charge = chargeFixture("charge-captured-sar");
	const receipt = refundFixture("refund-get-sar");
	const knownRefunds = new Map(
		Array.from(
			{ length: 26 },
			(_, i) => [`re_archive_${i}`, { state: "succeeded" as const, amountMinor: 1 }] as const,
		),
	);
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	const read = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => ({
		...receipt,
		id,
		charge_id: charge.id,
		amount: 0.01,
		status: "REFUNDED",
	}));
	for (let pass = 0; pass < 2; pass++)
		await provider.fetchOrder(charge.id, { ...logs().ctx, knownRefunds });
	expect(new Set(read.mock.calls.map(([id]) => id)).size).toBe(26);
});

it.each([
	"primary",
	"secondary",
] as const)("keeps a %s scope in the decision when the primary is bounded", async (location) => {
	const { snapshot } = await setup();
	const limit = { reason: "order history limit", kind: "limit" as const };
	const scope = { reason: "partial view", kind: "scope" as const };
	const primary = {
		...snapshot(),
		...incompleteFields(location === "primary" ? [limit, scope] : [limit]),
	};
	const secondary =
		location === "secondary" ? [{ ...snapshot(), ...incompleteFields([scope]) }] : [];
	// Round 18 DECISION (engine important 4): a PRIMARY scope refuses the lift even beside a limit;
	// a bounded primary plus a routine lookup scope may be lifted, with both reasons recorded for the
	// audit's `partialRead` (`scope`). The reviewer's draft expected `bounded: false` for both.
	expect(judgePassReads(primary, secondary)).toMatchObject(
		location === "primary"
			? { complete: false, bounded: false, partialKinds: ["limit", "scope"] }
			: { complete: false, bounded: true, limit: "order history limit", scope: "partial view" },
	);
});

// ---------------------------------------------------------------------------------------------
// Round 18 fixes beyond the reviewer's repros (fixer's regressions).

const disputedPending = {
	...refund("disputed", 125),
	state: "pending" as const,
	disputed: true as const,
};

it("holds terminal callbacks while a refund is disputed, and settles on the operator's decision", async () => {
	const { t, providerOrderId, provider, snapshot, row } = await setup();
	const current = snapshot();
	const reconcile = () =>
		t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/reconcile`, {
			headers: t.adminHeaders,
			body: {},
		});
	const fetchOrder = vi.spyOn(provider, "fetchOrder").mockResolvedValue({
		...current,
		operations: [...(current.operations ?? []), disputedPending],
		incomplete: "disputed shows opposite final states",
		incompleteKind: "gap",
	});
	vi.spyOn(provider, "fetchRefund").mockResolvedValue({ ...disputedPending, state: "failed" });
	expect((await reconcile()).status).toBe(200);
	expect(row().pendingRefundAmountMinor).toBe(125);
	expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
	// Every copy now agrees on the failure. Round 21 (freeze and decide) changed this expectation: a
	// gap-free read no longer settles the dispute (it used to release the money here); the refund
	// stays frozen until an operator who checked the provider decides it on its current generation,
	// and only that decision releases the money and owes the terminal callback, once.
	const { disputed: _was, ...failed } = { ...disputedPending, state: "failed" as const };
	fetchOrder.mockResolvedValue({ ...current, operations: [...(current.operations ?? []), failed] });
	expect((await reconcile()).status).toBe(200);
	expect(row().pendingRefundAmountMinor).toBe(125);
	expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
	const order = await t.http("GET", `/gcc-payments/admin/orders/${providerOrderId}`, {
		headers: t.adminHeaders,
	});
	const open = (order.body.openRefunds as Array<{ refundId: string; generation?: string }>).find(
		(refund) => refund.refundId === "disputed",
	);
	expect(open).toMatchObject({ disputed: { decidable: { fromMinor: 0, toMinor: 125 } } });
	const decision = await t.http(
		"POST",
		`/gcc-payments/admin/orders/${providerOrderId}/resolve-refund`,
		{
			headers: t.adminHeaders,
			body: {
				refundId: "disputed",
				settledAmount: { amount: "0.00", currency: "SAR" },
				generation: open?.generation,
			},
		},
	);
	expect(decision.status).toBe(200);
	expect(row().pendingRefundAmountMinor).toBe(0);
	expect(t.callbacksOf("onRefundFailed")).toHaveLength(1);
});

it("keeps a disputed refund reserved through a routing read and a named verification", async () => {
	const { t, providerOrderId, provider, snapshot, row, verify } = await setup();
	const current = snapshot();
	vi.spyOn(provider, "fetchOrder").mockResolvedValue({
		...current,
		operations: [...(current.operations ?? []), disputedPending],
		incomplete: "disputed shows opposite final states",
		incompleteKind: "gap",
	});
	const failed = { ...refund("disputed", 125), state: "failed" as const };
	vi.spyOn(provider, "fetchRefund").mockResolvedValue(failed);
	await reconcileOrder(
		await t.context(),
		{ callbacks: undefined },
		provider,
		row(),
		providerOrderId,
		{
			refundReads: [failed],
		},
	);
	expect(row().pendingRefundAmountMinor).toBe(125);
	const response = await verify("disputed");
	expect(response.status).toBe(200);
	expect(response.body.refunds).toEqual([
		{ refundId: "disputed", outcome: "booked", state: "failed", amountMinor: 125 },
	]);
	expect(row().pendingRefundAmountMinor).toBe(125);
	expect(t.callbacksOf("onRefundFailed")).toHaveLength(0);
});

it("maps an adapter's identity refusal to a foreign outcome", async () => {
	const { provider, row, verify } = await setup();
	vi.spyOn(provider, "fetchRefund").mockRejectedValue(
		identityRefusal("fake", "the refund belongs to another merchant"),
	);
	const response = await verify("elsewhere");
	expect(response.body.refunds).toEqual([
		expect.objectContaining({ refundId: "elsewhere", outcome: "foreign" }),
	]);
	expect(readLedger(row().appliedOperations).refundVerifications?.[0]?.refunds).toEqual([
		{ id: "elsewhere", outcome: "foreign" },
	]);
});

it("blocks in the batch write when the attached order does not add up, and still audits", async () => {
	const { provider, snapshot, row, verify } = await setup();
	const named = refund("named", 125);
	const current = snapshot();
	vi.spyOn(provider, "fetchRefund").mockResolvedValue({
		...named,
		// Refunds beyond the capture: the observation cannot be applied.
		order: { ...current, operations: [...(current.operations ?? []), refund("huge", 999_999)] },
	});
	const response = await verify(named.id);
	expect(response.status).toBe(200);
	const ledger = readLedger(row().appliedOperations);
	expect(ledger.discrepancy).toBeDefined();
	expect(ledger.incompleteRead).toBeDefined();
	expect(ledger.refundVerifications).toHaveLength(1);
});

it("says a 409's block was recorded only when its write succeeded", async () => {
	const { provider, row, verify } = await setup();
	vi.spyOn(provider, "fetchRefund").mockResolvedValue(refund("huge", 999_999));
	const response = await verify("huge");
	expect(response.status).toBe(409);
	expect(String(response.body.message)).toContain("a discrepancy block now records the reads");
	expect(readLedger(row().appliedOperations).discrepancy?.refundIds).toContain("huge");
	expect(readLedger(row().appliedOperations).refundVerifications).toBeUndefined();
});

it("leaves an order-wide discrepancy that names other refunds without the caller's ID", async () => {
	const { provider, row, verify } = await setup();
	vi.spyOn(provider, "fetchRefund").mockRejectedValue(
		new PaymentProviderError("fake", "two settled payments", {
			discrepancy: true,
			refundIds: ["pay_a:refund", "pay_b:refund"],
		}),
	);
	expect((await verify("typo")).status).toBe(200);
	const required = readLedger(row().appliedOperations).discrepancy?.refundIds ?? [];
	expect(required).toEqual(expect.arrayContaining(["pay_a:refund", "pay_b:refund"]));
	expect(required).not.toContain("typo");
});

describe("dispute markers in the reducer", () => {
	const options = {
		owes: () => true,
		logger: { warn() {} },
		now: new Date("2026-12-04T00:00:00Z"),
	};
	const base = (appliedOperations?: string): OrderRecord => ({
		id: "o1",
		provider: "fake",
		orderReferenceId: "ref",
		providerOrderId: "ord",
		status: "new",
		amountMinor: 10000,
		currency: "SAR",
		capturedAmountMinor: 0,
		refundedAmountMinor: 0,
		pendingRefundAmountMinor: 0,
		voidedAmountMinor: 0,
		canceledAmountMinor: 0,
		version: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
		...(appliedOperations !== undefined ? { appliedOperations } : {}),
	});
	const capture: OrderFact = { kind: "captured", id: "pay_1", amountMinor: 10000, currency: "SAR" };
	const raise: OrderFact = {
		kind: "refund",
		id: "d",
		amountMinor: 125,
		currency: "SAR",
		state: "pending",
		dispute: "raise",
	};
	const clearFailed: OrderFact = {
		kind: "refund",
		id: "d",
		amountMinor: 125,
		currency: "SAR",
		state: "failed",
		// Round 21 (freeze and decide) removed the resolve directive: no read resolves a dispute, so
		// the clear is now a plain failed copy in the same write.
	};

	it("keeps a raise over a clear in the same write, in either order", () => {
		for (const facts of [
			[capture, raise, clearFailed],
			[capture, clearFailed, raise],
		]) {
			const { patch } = reduceFacts(base(), { id: "fake" }, facts, options);
			expect(patch?.pendingRefundAmountMinor).toBe(125);
		}
	});

	// Round 19 (engine blockers 1 and 2): an operator's lift settled a dispute when the lift's pass
	// planned against that very generation. Round 20 (engine blocker 6) changed this expectation: a lift
	// touches only the named block's requirements, so it never resolves a dispute, whatever the plan;
	// only a complete pass whose copies agree, or the refund's own decision (`resolve-refund`), does.
	it("never resolves a dispute in an operator's lift of a block", () => {
		const raised = reduceFacts(base(), { id: "fake" }, [capture, raise, clearFailed], options);
		const ledger = readLedger(String(raised.patch?.appliedOperations));
		ledger.discrepancy = { reason: "hold", observedAt: "2026-12-04T00:00:00Z", generation: "g" };
		const blocked = {
			...base(),
			...raised.patch,
			appliedOperations: writeLedger(ledger),
		} as OrderRecord;
		const reread: OrderFact = {
			kind: "refund",
			id: "d",
			amountMinor: 125,
			currency: "SAR",
			state: "failed",
		};
		// Round 21 removed the lift's plan option (no read resolves a dispute), so one lift is checked.
		const lift = () =>
			reduceFacts(blocked, { id: "fake" }, [reread], {
				...options,
				clearsDiscrepancy: "g",
				resolution: {
					id: "r",
					generation: "g",
					blockReason: "hold",
					reason: "checked on the dashboard",
					actor: "admin",
					resolvedAt: "2026-12-04T00:00:00Z",
				},
			});
		const lifted = lift();
		expect(lifted.patch?.pendingRefundAmountMinor).toBeUndefined();
		expect(readLedger(String(lifted.patch?.appliedOperations)).discrepancy).toBeUndefined();
	});
});
