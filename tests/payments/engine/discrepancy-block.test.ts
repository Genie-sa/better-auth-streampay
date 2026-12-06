import { describe, expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import type { PaymentMoneyOperation } from "../../../src/payments/core/types";
import { evidencePlan } from "../../../src/payments/plugins/commit";
import {
	observationEvidence,
	readCoversRefund,
	typedEvidence,
} from "../../../src/payments/plugins/discrepancy";
import { refundAllowanceUsed, refundableMinor } from "../../../src/payments/plugins/order";
import { reconcileOrder } from "../../../src/payments/plugins/reconcile";
import { needsReconcile } from "../../../src/payments/plugins/schedule";
import {
	type AdminAction,
	deferred,
	type FakeGateway,
	type Instance,
	type InstanceOptions,
	lostRefundCommand,
	makeInstance,
	paidOrder,
	sar,
	settledCheckout,
	silentLogger,
} from "../_harness";
import { moyasarOrder } from "../_moyasar-api";
import { type TapApi, tapOrder } from "../_tap-api";
import { refundFixture } from "../providers/tap/helpers";

type RefundState = NonNullable<PaymentMoneyOperation["state"]>;

const refund = (
	id: string,
	amountMinor: number,
	state: RefundState = "succeeded",
): PaymentMoneyOperation => ({ id, kind: "refunded", currency: "SAR", amountMinor, state });
const request = { merchantRefundId: "r", totalAmount: sar("30.00") };
const engine = { callbacks: undefined };
const ctx = { logger: silentLogger };

async function settled(options: InstanceOptions = {}) {
	const t = await makeInstance(options);
	const { providerOrderId: id, orderReferenceId: ref } = await settledCheckout(t);
	return {
		t,
		id,
		ref,
		admin: (action?: AdminAction, body?: Record<string, unknown>) => t.admin(id, action, body),
		ops: t.gateway.order(id).operations,
		row: () => t.record(ref),
		block: () => t.ledger(ref).discrepancy,
	};
}

/** Serves the charge with no embedded refunds, so only the refund list and GETs show them. */
function showWithoutRefunds(api: TapApi, fixture: string) {
	api.show(fixture);
	api.patch((charge) => {
		delete charge.refunds;
	});
}

function ownRefundRead(t: Instance) {
	const read = t.fake.fetchRefund?.bind(t.fake);
	if (!read) throw new Error("the fake provider reads refunds");
	return read;
}

it("records a discrepancy when the Tap adapter rejects refunds beyond the capture", async () => {
	const { api, t, admin } = await tapOrder();
	api.patch((charge) => {
		charge.refunds = { refund: [{ id: "re_excess", amount: 11, status: "REFUNDED" }] };
	});
	expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	expect(t.ledger().discrepancy).toMatchObject({
		reason: expect.stringMatching(/exceed the captured amount/),
	});
	const refused = await admin("refund", { merchantRefundId: "after", totalAmount: sar("1.00") });
	expect([refused.status, refused.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
});

describe("the discrepancy lifecycle", () => {
	it("records a block when an adapter read is marked a money discrepancy, and none for a transport error", async () => {
		const { t, admin, block } = await settled();
		t.gateway.fetchFailure = new Error("socket hang up");
		expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
		expect(block()).toBeUndefined();
		t.gateway.fetchFailure = new PaymentProviderError("fake", "refunded 11000 of a 10000 capture", {
			discrepancy: true,
		});
		expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
		expect(block()).toMatchObject({ reason: "refunded 11000 of a 10000 capture" });
		expect((await admin("refund", request)).body.code).toBe("PROVIDER_DISCREPANCY");
		t.gateway.fetchFailure = null;
		expect((await admin("reconcile")).status).toBe(200);
		expect(block()).toBeUndefined();
	});
});

it("records no discrepancy when a Tap read fails for a shape error", async () => {
	const { api, t, admin } = await tapOrder();
	api.patch((charge) => {
		charge.status = "WHATEVER";
	});
	expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	expect(t.ledger().discrepancy).toBeUndefined();
});

it("evidence carried by a typed error and a snapshot the engine rejects record the same block", async () => {
	const operations = (): PaymentMoneyOperation[] => [
		refund("re_excess", 12000),
		refund("re_open", 400, "pending"),
		refund("re_failed", 0, "failed"),
		{ id: "vd_1", kind: "voided", amountMinor: 3000, currency: "SAR" },
	];
	async function blockAfter(arrange: (gateway: FakeGateway) => void) {
		const { t, admin, block } = await settled({ fake: { without: ["fetchRefund", "findRefund"] } });
		arrange(t.gateway);
		expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
		return {
			refundIds: [...(block()?.refundIds ?? [])].sort(),
			voidIds: [...(block()?.voidIds ?? [])].sort(),
			refundEvidence: block()?.refundEvidence,
		};
	}
	const fromSnapshot = await blockAfter((gateway) => {
		gateway.snapshotOverrides.push((state) => ({
			...state,
			refundedAmountMinor: 12000,
			voidedAmountMinor: 3000,
			operations: [...(state.operations ?? []), ...operations()],
		}));
	});
	const fromError = await blockAfter((gateway) => {
		gateway.fetchFailure = new PaymentProviderError("fake", "money does not add up", {
			discrepancy: true,
			evidence: operations().map((operation) => ({ operation, source: "list" as const })),
		});
	});
	expect(fromSnapshot.refundEvidence).toBeDefined();
	expect(fromError).toEqual(fromSnapshot);
});

it("typed evidence joins the block through the same rule as observed operations, sources included", () => {
	const observed = [
		{
			operation: { id: "re_d", kind: "refunded", amountMinor: 1100, currency: "SAR" } as const,
			source: "detail" as const,
		},
		{ operation: refund("re_l", 400, "pending"), source: "list" as const },
	];
	const error = new PaymentProviderError("fake", "x", {
		discrepancy: true,
		refundIds: ["re_trigger"],
		evidence: observed,
	});
	const expected = {
		refundIds: ["re_trigger", "re_d", "re_l"],
		refundEvidence: {
			re_d: { detail: { state: "succeeded", amountMinor: 1100 } },
			re_l: { list: { state: "pending", amountMinor: 400 } },
		},
		voidIds: [],
		voidEvidence: {},
	};
	expect(typedEvidence(error)).toEqual(expected);
	expect(observationEvidence(undefined, observed, ["re_trigger"])).toEqual(expected);
});

it("keeps the IDs a typed refund-reply or refund-read error names in the block", async () => {
	const { t, id, admin, row, block } = await settled();
	const send = t.fake.refund.bind(t.fake);
	t.fake.refund = async () => {
		throw new PaymentProviderError("fake", "the reply refunds more than was captured", {
			discrepancy: true,
			refundIds: ["reply-refund"],
			voidIds: ["reply-void"],
		});
	};
	const sent = await admin("refund", request);
	const [pending] = t.commands();
	expect([sent.status, sent.body.code, sent.body.commandId, pending?.state]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		pending?.id,
		"pending",
	]);
	expect(block()).toMatchObject({ refundIds: ["reply-refund"], voidIds: ["reply-void"] });
	expect(refundableMinor(row())).toBe(7000);
	t.fake.refund = send;
	t.fake.fetchRefund = async (_order, refundId) => {
		throw new PaymentProviderError("fake", "the refund contradicts its charge", {
			discrepancy: true,
			refundIds: [refundId, "sibling"],
		});
	};
	await t.webhook({ type: "refund", orderId: id, refundId: "named" });
	expect(block()?.refundIds).toEqual(["named", "reply-refund", "sibling"]);
	expect(block()?.voidIds).toEqual(["reply-void"]);
});

it("collects sibling IDs from every typed refund detail error in a single pass", async () => {
	const { t, id, row, block } = await settled();
	t.fake.fetchRefund = async (_id, refundId) => {
		throw new PaymentProviderError("fake", "contradictory money", {
			discrepancy: true,
			refundIds: [refundId, `sibling-${refundId}`],
			voidIds: [`v-${refundId}`],
		});
	};
	await expect(
		reconcileOrder(await t.context(), engine, t.fake, row(), id, { refundIds: ["a", "b"] }),
	).rejects.toThrow();
	expect(block()?.refundIds).toEqual(["a", "b", "sibling-a", "sibling-b"]);
	expect(block()?.voidIds).toEqual(["v-a", "v-b"]);
});

it("carries a rejected open-refund lookup's sibling evidence and incomplete marker into the block", async () => {
	const { api, t, admin } = await tapOrder();
	api.onRefund = (body) => {
		const created = api.refundOnProvider(8, body.reference as Record<string, unknown>);
		created.status = "PENDING";
		return api.json(created);
	};
	expect(
		(await admin("refund", { merchantRefundId: "mine", totalAmount: sar("8.00") })).status,
	).toBe(200);
	const prior = [...api.refunds.values()][0];
	if (!prior) throw new Error("expected the prior refund");
	const old = await api.provider.fetchOrder(api.lastId(), ctx);
	vi.spyOn(api.provider, "fetchOrder").mockResolvedValueOnce(old);
	prior.status = "FAILED";
	const sibling = api.refundOnProvider(3, { merchant: "dashboard" });
	// The charge identifies the sibling; the list and detail omit the original.
	api.patch((c) => {
		const rows = c.refunds as { refund: Array<Record<string, unknown>> };
		rows.refund = rows.refund.filter((r) => r.id !== prior.id);
	});
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	vi.spyOn(api.provider.client, "retrieveRefund").mockRejectedValue(
		new Error("detail unavailable"),
	);
	expect((await admin("reconcile")).status).toBe(409);
	expect
		.soft([t.ledger().discrepancy?.refundIds, !!t.ledger().incompleteRead])
		.toEqual([expect.arrayContaining([sibling.id]), true]);
	api.show("charge-captured-sar");
	api.patch((c) => {
		const rows = c.refunds as { refund: Array<Record<string, unknown>> };
		rows.refund = rows.refund.filter((r) => r.id === prior.id);
	});
	vi.mocked(api.provider.client.retrieveRefund).mockRestore();
	expect((await admin("reconcile")).status).toBe(200);
	const row = t.record();
	expect([row.refundedAmountMinor, !!t.ledger().discrepancy, !!row.nextReconcileAt]).toSatisfy(
		([money, blocked, due]: [number, boolean, boolean]) => money === 300 || blocked || due,
	);
});

it("preserves a typed discrepancy from the fresh invoice in Moyasar recovery", async () => {
	const { api, t, admin } = await moyasarOrder();
	api.onRefund = () => {
		api.refundOnProvider(300);
		api.patch((invoice) => {
			const payments = invoice.payments as Array<Record<string, unknown>>;
			payments.push({ ...payments[0], id: "253528a1-6c7a-4efa-b948-299ef062b1b2" });
		});
		throw new TypeError("lost");
	};
	const result = await admin("refund", { merchantRefundId: "r16", totalAmount: sar("2.00") });
	expect([result.body.code, !!t.ledger().discrepancy]).toEqual(["PROVIDER_DISCREPANCY", true]);
});

it("says a 409's block was recorded only when its write succeeded", async () => {
	const { t, admin, block } = await settled();
	vi.spyOn(t.fake, "fetchRefund").mockResolvedValue(refund("huge", 999_999));
	const response = await admin("verify-refunds", { refundIds: ["huge"] });
	expect(response.status).toBe(409);
	expect(String(response.body.message)).toContain("a discrepancy block now records the reads");
	expect(block()?.refundIds).toContain("huge");
	expect(t.ledger().refundVerifications).toBeUndefined();
});

it("leaves an order-wide discrepancy that names other refunds without the caller's ID", async () => {
	const { t, admin, block } = await settled();
	vi.spyOn(t.fake, "fetchRefund").mockRejectedValue(
		new PaymentProviderError("fake", "two settled payments", {
			discrepancy: true,
			refundIds: ["pay_a:refund", "pay_b:refund"],
		}),
	);
	expect((await admin("verify-refunds", { refundIds: ["typo"] })).status).toBe(200);
	const required = block()?.refundIds ?? [];
	expect(required).toEqual(expect.arrayContaining(["pay_a:refund", "pay_b:refund"]));
	expect(required).not.toContain("typo");
});

it("records a block when a recovered refund outcome meets a stale local reservation", async () => {
	const { t, id, ref, admin, commandId } = await lostRefundCommand({
		mode: "lost",
		refundMinor: 9000,
		merchantRefundId: "big",
		age: false,
	});
	const ops = t.gateway.order(id).operations;
	const block = () => t.ledger(ref).discrepancy;
	const row = () => t.record(ref);
	const landed = ops.findIndex((op) => op.kind === "refunded");
	const [own] = ops.splice(landed, 1);
	if (!own) throw new Error("expected the lost refund on the provider");
	// The lists lag the lost refund; a dashboard refund is pending there.
	ops.push(refund("dashboard", 3000, "pending"));
	await admin("reconcile");
	expect(row().pendingRefundAmountMinor).toBe(3000);
	ops.splice(-1, 1, own, refund("dashboard", 0, "failed"));
	t.ageCommands(ref);
	t.gateway.refundMode = "succeeded";
	const retry = await admin("refund", { merchantRefundId: "big", totalAmount: sar(9000) });
	expect([retry.status, retry.body.code, retry.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		commandId,
	]);
	expect(block()?.refundIds).toEqual([own.id]);
	expect(t.commands(ref)[0]).toMatchObject({ state: "pending" });
	expect(t.gateway.callsOf("refund")).toHaveLength(1);
	await admin("reconcile");
	expect([block(), row().refundedAmountMinor, row().pendingRefundAmountMinor]).toEqual([
		undefined,
		9000,
		0,
	]);
});

describe("an inconsistent provider read blocks new money movement", () => {
	async function excessive() {
		const order = await settled();
		order.ops.push(refund("first", 9000), refund("second", 2000, "pending"));
		return order;
	}

	it("refuses refunds and voids with PROVIDER_DISCREPANCY until a consistent read clears it", async () => {
		const { t, admin, ops, row, block } = await excessive();
		for (let i = 0; i < 2; i++)
			expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
		expect(block()).toBeDefined();
		expect(needsReconcile(row())).toBe(true);
		expect([row().refundedAmountMinor, refundableMinor(row())]).toEqual([0, 10000]);
		const refused = await admin("refund", { ...request, merchantRefundId: "next" });
		expect([refused.status, refused.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
		const voided = await admin("void");
		expect([voided.status, voided.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
		expect(t.gateway.callsOf("refund")).toHaveLength(0);
		const second = ops.findIndex((operation) => operation.id === "second");
		ops[second] = refund("second", 0, "failed");
		expect((await admin("reconcile")).status).toBe(200);
		expect(block()).toBeUndefined();
		expect([row().refundedAmountMinor, refundableMinor(row())]).toEqual([9000, 1000]);
		const small = await admin("refund", { merchantRefundId: "after", totalAmount: sar("10.00") });
		expect(small.status).toBe(200);
	});
});

it("never calls the void adapter for a retry while a discrepancy is recorded", async () => {
	const { t, ref, admin, ops, block } = await settled();
	const send = vi.spyOn(t.fake, "voidPayment").mockRejectedValue(new Error("no reply"));
	expect((await admin("void")).body.code).toBe("VOID_OUTCOME_UNKNOWN");
	ops.push(refund("excessive", 11000));
	expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	expect(block()).toBeDefined();
	t.ageCommands(ref);
	const reply = await admin("void");
	expect({ calls: send.mock.calls.length, code: reply.body.code }).toEqual({
		calls: 1,
		code: "PROVIDER_DISCREPANCY",
	});
});

it.each<[string, (t: Instance, id: string) => Promise<void> | void]>([
	[
		"answers a cancel its read cannot settle with a standing block and its command ID",
		async (t, id) => {
			await t.admin(id, "reconcile");
			t.gateway.fetchFailure = null;
			// The provider accepts the cancel but still reports the checkout payable.
			t.fake.cancelCheckout = async () => ({ providerOrderId: id, status: "canceled", raw: {} });
		},
	],
])("%s", async (_title, arrange) => {
	const t = await makeInstance();
	const id = String((await t.startCheckout()).body.providerOrderId);
	t.gateway.fetchFailure = new PaymentProviderError("fake", "contradictory checkout money", {
		discrepancy: true,
	});
	await arrange(t, id);
	const result = await t.admin(id, "cancel");
	const saved = t.commands()[0];
	expect([result.status, result.body.code, result.body.commandId, saved?.state]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		saved?.id,
		"pending",
	]);
});

it("keeps a typed identity-lookup discrepancy from permitting a first effective re-send", async () => {
	const { t, ref, admin } = await lostRefundCommand({
		capabilities: { replayableRefundWindowMs: 86400000 },
		refundMinor: 3000,
		merchantRefundId: "r",
	});
	t.fake.findRefund = async () => {
		throw new PaymentProviderError("fake", "inconsistent refund evidence", { discrepancy: true });
	};
	const before = t.gateway.callsOf("refund").length;
	const retry = await admin("refund", request);
	expect([
		t.gateway.callsOf("refund").length - before,
		!!t.ledger(ref).discrepancy,
		retry.body.code,
	]).toEqual([0, true, "PROVIDER_DISCREPANCY"]);
});

it("holds an unexplained refunded total against the single refund on a single-refund provider", async () => {
	const { t, admin, row } = await settled({ fake: { capabilities: { multipleRefunds: false } } });
	t.gateway.snapshotOverrides.push((state) => ({
		...state,
		refundedAmountMinor: 4000,
		incomplete: "detail page unavailable",
	}));
	await admin("reconcile");
	const sent = await admin("refund", { merchantRefundId: "rest", totalAmount: sar("60.00") });
	expect(sent.body.code).toBe("PROVIDER_DISCREPANCY");
	expect(refundAllowanceUsed(row())).toBe(true);
	expect(t.gateway.callsOf("refund")).toHaveLength(0);
});

it("drops an anonymous failure from a conflicting reply instead of releasing the owner's money", async () => {
	const { t, id, admin, row } = await settled();
	t.gateway.refundMode = "pending";
	const first = await admin("refund", { ...request, merchantRefundId: "first" });
	expect(first.status).toBe(200);
	const refundId = String(first.body.refundId);
	// The reply carries no operations, so the reference on its operation is only assumed.
	t.fake.refund = async () => ({
		providerOrderId: id,
		refundId,
		state: "failed",
		amountMinor: 0,
		raw: {},
	});
	const second = await admin("refund", { ...request, merchantRefundId: "second" });
	expect(second.body.code).toBe("MONEY_COMMAND_CONFLICT");
	expect([row().pendingRefundAmountMinor, refundableMinor(row())]).toEqual([3000, 4000]);
});

it("keeps an operator-resolvable block when booked plus unexplained exceeds safe integer precision", async () => {
	const { t, admin, block } = await settled();
	expect(
		(await admin("refund", { merchantRefundId: "mine", totalAmount: sar("2.00") })).status,
	).toBe(200);
	vi.spyOn(t.fake, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "anonymous total", {
			unexplained: { refundMinor: Number.MAX_SAFE_INTEGER },
		}),
	);
	expect((await admin("reconcile")).status).toBe(409);
	expect(block()).toBeDefined();
	const lifted = await admin("resolve-discrepancy", {
		generation: block()?.generation,
		reason: "confirmed the real refund",
	});
	expect(lifted.status).toBe(200);
});

it("keeps the block on repeated missing detail or caller-supplied evidence, then clears on the engine's own full read", async () => {
	const { t, id, admin, ops, row, block } = await settled();
	ops.push(refund("bad", 11000));
	await admin("reconcile");
	const gen = block()?.generation;
	expect(gen).toBeTruthy();
	ops.pop();
	for (let i = 0; i < 3; i++) {
		await admin("reconcile");
		expect(block()?.generation).toBe(gen);
	}
	ops.push(refund("bad", 0, "failed"));
	const context = await t.context();
	const plan = evidencePlan(row());
	const remote = await t.fake.fetchOrder(id, { logger: context.context.logger });
	await reconcileOrder(context, engine, t.fake, row(), id, { remote: { snapshot: remote, plan } });
	expect(block()?.generation).toBe(gen);
	await admin("reconcile");
	expect(block()).toBeUndefined();
});

it("re-plans once when a clean read meets a block its row did not carry", async () => {
	const { t, id, admin, ops, row, block } = await settled();
	const stale = row();
	ops.push(refund("excess", 11000));
	await admin("reconcile");
	ops[ops.length - 1] = refund("excess", 0, "failed");
	const read = ownRefundRead(t);
	const asked: string[] = [];
	t.fake.fetchRefund = async (order, refundId, context) => {
		asked.push(refundId);
		return read(order, refundId, context);
	};
	await reconcileOrder(await t.context(), engine, t.fake, stale, id);
	expect([asked, block()]).toEqual([["excess"], undefined]);
});

it("never clears a newer raise that landed between a read's plan and its write", async () => {
	const { t, id, admin, ops, block } = await settled();
	ops.push(refund("excess", 11000));
	await admin("reconcile");
	const first = block();
	expect(first?.refundIds).toEqual(["excess"]);
	ops[ops.length - 1] = refund("excess", 0, "failed");
	const read = t.fake.fetchOrder.bind(t.fake);
	const detail = ownRefundRead(t);
	const planned = deferred(),
		resume = deferred();
	let pause = true;
	t.fake.fetchOrder = async (...args) => {
		if (pause) {
			pause = false;
			planned.resolve();
			await resume.promise;
		}
		return read(...args);
	};
	let lateDown = false;
	t.fake.fetchRefund = async (order, refundId, context) => {
		if (refundId === "late") {
			if (lateDown) throw new Error("detail timed out");
			throw new PaymentProviderError("fake", "refund larger than its charge", {
				discrepancy: true,
			});
		}
		return detail(order, refundId, context);
	};
	// Worker A plans against the first raise and pauses inside its snapshot read.
	const reconciling = admin("reconcile");
	await planned.promise;
	try {
		await t.webhook({ type: "refund", orderId: id, refundId: "late" });
		expect(block()?.refundIds).toEqual(["excess", "late"]);
		expect(block()?.generation).not.toBe(first?.generation);
		lateDown = true;
	} finally {
		resume.resolve();
	}
	await reconciling;
	expect(block()?.refundIds).toEqual(["excess", "late"]);
});

it("pairs each retained source with the reads that cover it", () => {
	const op = (state: RefundState, amountMinor: number) => refund("x", amountMinor, state);
	const succeeded = (amountMinor: number) => ({ state: "succeeded" as const, amountMinor });
	const pending = (amountMinor: number) => ({ state: "pending" as const, amountMinor });
	expect(readCoversRefund(op("unknown", 0), undefined)).toBe(false);
	expect(readCoversRefund(op("pending", 0), undefined)).toBe(false);
	expect(readCoversRefund(op("failed", 0), undefined)).toBe(true);
	expect(readCoversRefund(op("pending", 100), undefined)).toBe(true);
	expect(readCoversRefund(op("succeeded", 900), { detail: succeeded(900) })).toBe(true);
	expect(readCoversRefund(op("succeeded", 1000), { detail: succeeded(900) })).toBe(true);
	expect(readCoversRefund(op("succeeded", 400), { detail: succeeded(900) })).toBe(false);
	expect(readCoversRefund(op("pending", 900), { detail: succeeded(900) })).toBe(false);
	expect(readCoversRefund(op("unknown", 900), { list: succeeded(900) })).toBe(false);
	// A failure explains a list entry, never the refund's own record of a success.
	expect(readCoversRefund(op("failed", 0), { list: succeeded(900) })).toBe(true);
	expect(readCoversRefund(op("failed", 0), { detail: succeeded(900) })).toBe(false);
	expect(readCoversRefund(op("failed", 0), { detail: succeeded(900), list: succeeded(900) })).toBe(
		false,
	);
	expect(readCoversRefund(op("failed", 0), { detail: pending(3000) })).toBe(true);
	expect(readCoversRefund(op("pending", 3000), { detail: pending(3000) })).toBe(true);
	expect(readCoversRefund(op("pending", 2000), { detail: pending(3000) })).toBe(false);
	expect(readCoversRefund(op("succeeded", 1000), { detail: pending(3000) })).toBe(true);
});

it("a retained success above the capture is covered by a read of what the capture can hold", async () => {
	const { t, id, admin, ops, row, block } = await settled();
	ops.push(refund("x", 3000), refund("a", 3000), refund("b", 2000), refund("c", 1000));
	ops.push(refund("d", 1000));
	// x's own record and the order's list both say 10,000; x really settled 3,000.
	const corrupt = (o: PaymentMoneyOperation) => (o.id === "x" ? { ...o, amountMinor: 10000 } : o);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: (s.operations ?? []).map(corrupt),
		refundedAmountMinor: s.refundedAmountMinor - 3000 + 10000,
	}));
	const read = ownRefundRead(t);
	vi.spyOn(t.fake, "fetchRefund").mockImplementationOnce(async (...args) =>
		corrupt(await read(...args)),
	);
	expect((await t.webhook({ type: "refund", orderId: id, refundId: "x" })).status).not.toBe(200);
	expect(block()?.refundEvidence?.x).toEqual({
		detail: { state: "succeeded", amountMinor: 10000 },
		list: { state: "succeeded", amountMinor: 10000 },
	});
	expect((await admin("reconcile")).status).toBe(200);
	expect([block(), row().refundedAmountMinor, refundableMinor(row())]).toEqual([
		undefined,
		10000,
		0,
	]);
});

it("a lower Tap refund GET cannot explain the successful refund a rejected observation saw", async () => {
	const { api, t, id } = await tapOrder({ reconcile: false });
	const row = () => t.record();
	const block = () => t.ledger().discrepancy;
	const seen = String(api.refundOnProvider(9).id);
	const context = await t.context();
	const list = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockResolvedValue({ refunds: [], has_more: false });
	// The charge GET answers a version from before capture; the refund's GET already reports 900.
	showWithoutRefunds(api, "charge-initiated-sar");
	await expect(
		reconcileOrder(context, engine, api.provider, row(), id, { refundIds: [seen] }),
	).rejects.toThrow(/exceed/);
	expect(block()?.refundEvidence?.[seen]).toMatchObject({
		detail: { state: "succeeded", amountMinor: 900 },
	});
	// A valid read whose refund GET answers less than the 900 the block kept.
	showWithoutRefunds(api, "charge-captured-sar");
	const retrieve = api.provider.client.retrieveRefund.bind(api.provider.client);
	const lower = vi
		.spyOn(api.provider.client, "retrieveRefund")
		.mockImplementation(async (refundId) => ({ ...(await retrieve(refundId)), amount: 4 }));
	await reconcileOrder(context, engine, api.provider, row(), id);
	expect(block()).toBeDefined();
	lower.mockRestore();
	list.mockRestore();
	await reconcileOrder(context, engine, api.provider, row(), id);
	expect([block(), row().refundedAmountMinor, refundableMinor(row())]).toEqual([
		undefined,
		900,
		150,
	]);
});

it("a withheld refund still needs its own read to clear a sibling excess", async () => {
	const { api, t, admin } = await tapOrder();
	const excess = api.refundOnProvider(11);
	const pending = api.refundOnProvider(4);
	pending.status = "PENDING";
	const id = String(pending.id);
	const normalRead = api.provider.client.retrieveRefund.bind(api.provider.client);
	const detail = vi.spyOn(api.provider.client, "retrieveRefund").mockImplementation(async (key) => {
		if (key === id) throw new Error("detail temporarily unavailable");
		return normalRead(key);
	});
	// The list and embedded copy disagree on amount for the same refund.
	const list = vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({
		has_more: false,
		refunds: [
			{
				...refundFixture("refund-get-sar"),
				id,
				charge_id: api.lastId(),
				status: "PENDING",
				amount: 3,
			},
		],
	});
	expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	expect(detail).toHaveBeenCalledWith(id);
	expect(t.ledger().discrepancy?.refundIds).toContain(excess.id);
	excess.status = "FAILED";
	showWithoutRefunds(api, "charge-captured-sar");
	list.mockResolvedValue({ refunds: [], has_more: false });
	detail.mockRestore();
	await admin("reconcile");
	const after = t.ledger();
	expect(await api.provider.fetchRefund(api.lastId(), id, ctx)).toMatchObject({
		state: "pending",
		amountMinor: 400,
	});
	const entry = after.entries[`tap:refunded:${id}`];
	expect(
		after.discrepancy !== undefined ||
			(entry?.kind === "refunded" && entry.open?.amountMinor === 400),
	).toBe(true);
});

it.each([
	"refund",
])("a routing receipt from before a block cannot cover its failed detail read on a %s event", async (type) => {
	const { t, id, fake, admin } = await paidOrder({ paidMinor: 500 });
	const received = deferred(),
		resume = deferred();
	const receipt = refund("r", 125);
	fake.resolveWebhookTarget = async () => {
		received.resolve();
		await resume.promise;
		return { providerOrderId: id, refund: receipt };
	};
	const hook = t.webhook({ type, orderId: id, ...(type === "refund" ? { refundId: "r" } : {}) });
	await received.promise;
	let generation: string | undefined;
	try {
		vi.spyOn(fake, "fetchOrder").mockRejectedValueOnce(
			new PaymentProviderError("fake", "rejected listing", {
				discrepancy: true,
				evidence: [{ source: "list", operation: { ...receipt, state: "pending" } }],
			}),
		);
		await admin("reconcile");
		generation = t.ledger().discrepancy?.generation;
		expect(generation).toBeTruthy();
		vi.spyOn(fake, "fetchRefund").mockRejectedValueOnce(
			new PaymentProviderError("fake", "detail unavailable", { status: 503 }),
		);
	} finally {
		resume.resolve();
	}
	await hook;
	expect(fake.fetchRefund).toHaveBeenCalledWith(id, "r", expect.anything());
	expect(t.orderRow().refundedAmountMinor).toBe(125);
	expect(t.ledger().discrepancy?.generation).toBe(generation);
});
