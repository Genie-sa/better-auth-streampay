import { describe, expect, it, vi } from "vitest";
import {
	discrepancyAbout,
	discrepancyObservation,
	orderWideDiscrepancy,
	PaymentProviderError,
	rejectedBeforeDispatch,
} from "../../../src/payments/core/errors";
import type {
	PaymentMoneyOperation,
	PaymentOrderDiscrepancy,
} from "../../../src/payments/core/types";
import { evidencePlan } from "../../../src/payments/plugins/commit";
import {
	observationEvidence,
	passVerdict,
	readCoversRefund,
	typedEvidence,
} from "../../../src/payments/plugins/discrepancy";
import { type Discrepancy, readLedger, writeLedger } from "../../../src/payments/plugins/ledger";
import {
	type OrderRecord,
	reduceFacts,
	refundAllowanceUsed,
	refundableMinor,
} from "../../../src/payments/plugins/order";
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
import { tapOrder } from "../_tap-api";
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

/** A fake-provider order paid and settled through the payer return. */
async function settled(options: InstanceOptions = {}) {
	const t = await makeInstance(options);
	const { providerOrderId: id, orderReferenceId: ref } = await settledCheckout(t);
	return {
		t,
		id,
		ref,
		admin: (action?: AdminAction, body?: Record<string, unknown>) => t.admin(id, action, body),
		ops: t.gateway.order(id).operations,
		row: () => t.orderRow(ref) as unknown as OrderRecord,
		block: () => t.ledger(ref).discrepancy,
	};
}

/** The fake provider's own refund read, for wrapping. */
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

it("records no discrepancy when a Tap read fails for a shape error", async () => {
	const { api, t, admin } = await tapOrder();
	api.patch((charge) => {
		charge.status = "WHATEVER";
	});
	expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	expect(t.ledger().discrepancy).toBeUndefined();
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

	it("keys a block a refund detail reported to that refund, and re-reads it on every pass", async () => {
		const { t, id, ref, admin, block } = await settled();
		t.fake.fetchRefund = async () => {
			throw new PaymentProviderError("fake", "refund larger than its charge", {
				discrepancy: true,
			});
		};
		const named = await t.webhook({ type: "refund", orderId: id, refundId: "detail" });
		expect(named.status).toBeGreaterThanOrEqual(400);
		expect(block()).toMatchObject({ refundIds: ["detail"] });
		// A sweep names no refund, yet reads the evidence again; while that read fails the block stays.
		const asked: string[] = [];
		t.fake.fetchRefund = async (_order, refundId) => {
			asked.push(refundId);
			throw new Error("temporarily unavailable");
		};
		t.orderRow(ref).nextReconcileAt = new Date(Date.now() - 1000);
		await t.sweep();
		expect(asked).toContain("detail");
		expect(block()).toBeDefined();
		t.fake.fetchRefund = async (_order, refundId) => refund(refundId, 0, "failed");
		expect((await admin("reconcile")).status).toBe(200);
		expect(block()).toBeUndefined();
	});
});

it("answers a reconcile discrepancy with 409 whether the engine or the adapter rejected the money", async () => {
	const { t, admin, ops, block } = await settled();
	ops.push(refund("bad", 11000));
	const engineLevel = await admin("reconcile");
	expect([engineLevel.status, engineLevel.body.code]).toEqual([409, "RECONCILE_FAILED"]);
	expect(block()?.refundIds).toContain("bad");
	ops.pop();
	t.gateway.fetchFailure = new PaymentProviderError("fake", "refund above its charge", {
		discrepancy: true,
		refundIds: ["typed"],
	});
	const typed = await admin("reconcile");
	expect([typed.status, typed.body.code]).toEqual([409, "RECONCILE_FAILED"]);
	expect(block()?.refundIds).toEqual(expect.arrayContaining(["bad", "typed"]));
	// A provider outage stays a 502: a retry may fix it.
	t.gateway.fetchFailure = new PaymentProviderError("fake", "upstream down", { status: 503 });
	const outage = await admin("reconcile");
	expect([outage.status, outage.body.code]).toEqual([502, "RECONCILE_FAILED"]);
});

describe("a typed discrepancy names the refunds and voids in the money it rejected", () => {
	it("the engine keeps a Moyasar block keyed to <paymentId>:refund while the invoice still shows it", async () => {
		const { api, t, admin } = await moyasarOrder();
		const paymentId = String((api.render(api.lastId()).payments as Array<{ id: string }>)[0]?.id);
		api.patch((invoice) => {
			const payments = invoice.payments as Array<Record<string, unknown>>;
			if (payments[0]) payments[0].refunded = 1100;
		});
		expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
		expect(t.ledger().discrepancy?.reason).toMatch(/payment amounts are inconsistent/);
		expect(t.ledger().discrepancy?.refundIds).toContain(`${paymentId}:refund`);
		// The next pass reads that refund on its own, and its read still shows the excess.
		await admin("reconcile");
		expect(t.ledger().discrepancy?.refundIds).toContain(`${paymentId}:refund`);
	});

	it("a block raised from an ID-carrying error survives a complete snapshot that omits the refund", async () => {
		const { t, admin, block } = await settled();
		const readRefund = ownRefundRead(t);
		t.gateway.fetchFailure = new PaymentProviderError(
			"fake",
			"refunds exceed the captured amount",
			{
				discrepancy: true,
				refundIds: ["re_hidden"],
			},
		);
		expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
		expect(block()).toMatchObject({ refundIds: ["re_hidden"] });
		// The snapshot is complete and omits the refund; the refund's own read still shows the excess.
		t.gateway.fetchFailure = null;
		const fetchRefund = vi.fn(
			async (orderId: string, refundId: string, context: Parameters<typeof readRefund>[2]) =>
				refundId === "re_hidden"
					? refund("re_hidden", 1_000_000)
					: readRefund(orderId, refundId, context),
		);
		t.fake.fetchRefund = fetchRefund;
		await admin("reconcile");
		expect(fetchRefund.mock.calls.some(([, id]) => id === "re_hidden")).toBe(true);
		expect(block()).toBeDefined();
		// Nor does a pass whose read of the named refund fails.
		t.fake.fetchRefund = async (orderId, refundId, context) => {
			if (refundId === "re_hidden") throw new Error("unavailable");
			return readRefund(orderId, refundId, context);
		};
		await admin("reconcile");
		expect(block()).toBeDefined();
	});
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
	const detail = { id: "re_d", kind: "refunded", amountMinor: 1100, currency: "SAR" } as const;
	const listed = {
		id: "re_l",
		kind: "refunded",
		amountMinor: 400,
		currency: "SAR",
		state: "pending",
	} as const;
	const observed = [
		{ operation: detail, source: "detail" as const },
		{ operation: listed, source: "list" as const },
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

it("a typed error keeps only live refund and void money as evidence, frozen, with its IDs", () => {
	const error = new PaymentProviderError("fake", "x", {
		discrepancy: true,
		refundIds: ["re_named"],
		evidence: [
			{
				operation: { id: "re_ok", kind: "refunded", amountMinor: 5, currency: "SAR" },
				source: "list",
			},
			{
				operation: { id: "vd_ok", kind: "voided", amountMinor: 7, currency: "SAR" },
				source: "list",
			},
			{
				operation: { id: "chg", kind: "captured", amountMinor: 9, currency: "SAR" },
				source: "list",
			},
			{ operation: refund("re_failed", 5, "failed"), source: "detail" },
			{
				operation: { id: "re_zero", kind: "refunded", amountMinor: 0, currency: "SAR" },
				source: "list",
			},
			{
				operation: { id: "re_frac", kind: "refunded", amountMinor: 1.5, currency: "SAR" },
				source: "list",
			},
			{
				operation: { id: "re_where", kind: "refunded", amountMinor: 5, currency: "SAR" },
				source: "lookup" as "list",
			},
		],
	});
	expect(error.evidence.map((entry) => entry.operation.id)).toEqual(["re_ok", "vd_ok"]);
	expect(error.evidence[0]?.operation.state).toBe("succeeded");
	expect(error.refundIds).toEqual(["re_named", "re_ok"]);
	expect(error.voidIds).toEqual(["vd_ok"]);
	expect(Object.isFrozen(error.evidence) && Object.isFrozen(error.evidence[0])).toBe(true);
	const wrapped = rejectedBeforeDispatch("fake", error);
	expect([wrapped.discrepancy, wrapped.evidence]).toEqual([true, error.evidence]);
	expect(discrepancyObservation(new PaymentProviderError("fake", "plain")).evidence).toEqual([]);
});

it("reads a typed discrepancy's scope before the IDs it names", () => {
	const named = (scope?: "order" | "refund", refundIds: string[] = ["receipt"]) =>
		new PaymentProviderError("custom", "money does not add up", {
			discrepancy: true,
			refundIds,
			...(scope ? { scope } : {}),
		});
	// Unscoped: about the refund when it names nothing or names this refund.
	expect(discrepancyAbout(named(), "receipt")).toBe(true);
	expect(discrepancyAbout(named(undefined, []), "receipt")).toBe(true);
	expect(discrepancyAbout(named(undefined, ["other"]), "receipt")).toBe(false);
	// A custom adapter's scope decides, whatever IDs it names.
	expect(discrepancyAbout(named("order"), "receipt")).toBe(false);
	expect(discrepancyAbout(named("refund", ["other"]), "receipt")).toBe(true);
	const wide = orderWideDiscrepancy(named(undefined, []));
	expect(wide).toMatchObject({ discrepancy: true, scope: "order" });
	expect(discrepancyAbout(wide, "receipt")).toBe(false);
	expect(orderWideDiscrepancy(named("refund"))).toMatchObject({ scope: "refund" });
	const plain = new Error("transport");
	expect(orderWideDiscrepancy(plain)).toBe(plain);
});

it("keeps the IDs a typed refund-reply or refund-read error names in the block", async () => {
	const { t, id, admin, block } = await settled();
	const send = t.fake.refund.bind(t.fake);
	t.fake.refund = async () => {
		throw new PaymentProviderError("fake", "the reply refunds more than was captured", {
			discrepancy: true,
			refundIds: ["reply-refund"],
			voidIds: ["reply-void"],
		});
	};
	const sent = await admin("refund", request);
	expect([sent.status, sent.body.code, typeof sent.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		"string",
	]);
	expect(block()).toMatchObject({ refundIds: ["reply-refund"], voidIds: ["reply-void"] });
	t.fake.refund = send;
	// A refund's own read that names another refund in the same rejected money.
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

it("preserves extra IDs from a typed detail error even when the aggregate settlement write fails", async () => {
	const { t, id, ops, row, block } = await settled();
	ops.push(refund("excess", 11000));
	t.fake.fetchRefund = async () => {
		throw new PaymentProviderError("fake", "detail reports another reversal", {
			discrepancy: true,
			voidIds: ["sibling-void"],
		});
	};
	await expect(
		reconcileOrder(await t.context(), engine, t.fake, row(), id, { refundIds: ["named"] }),
	).rejects.toThrow();
	expect(block()?.refundIds).toEqual(["excess", "named"]);
	expect(block()?.voidIds).toEqual(["sibling-void"]);
});

it("a refused normalized snapshot retains evidence from a simultaneous typed detail error", async () => {
	const { t, id, admin, ops, block } = await settled();
	t.fake.fetchRefund = async () => {
		throw new PaymentProviderError("fake", "unresolved detail", { discrepancy: true });
	};
	ops.push(refund("excess", 11000));
	await t.webhook({ type: "refund", orderId: id, refundId: "detail" });
	// The aggregate write throws first; the typed detail still joins the block, beside every live
	// refund of the rejected observation.
	expect(block()?.refundIds).toEqual(["detail", "excess"]);
	ops.pop();
	await admin("reconcile");
	expect(block()?.refundIds).toEqual(["detail", "excess"]);
});

it("carries a rejected open-refund lookup's sibling evidence and incomplete marker into the block", async () => {
	const { api, t, admin } = await tapOrder();
	const row = () => t.orderRow() as unknown as OrderRecord;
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
	// The charge identifies the sibling. The list and detail temporarily omit the original.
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
	// The next pass sees a coherent prefix after the failure, before the dashboard refund.
	api.show("charge-captured-sar");
	api.patch((c) => {
		const rows = c.refunds as { refund: Array<Record<string, unknown>> };
		rows.refund = rows.refund.filter((r) => r.id === prior.id);
	});
	vi.mocked(api.provider.client.retrieveRefund).mockRestore();
	expect((await admin("reconcile")).status).toBe(200);
	expect([row().refundedAmountMinor, !!t.ledger().discrepancy, !!row().nextReconcileAt]).toSatisfy(
		([money, blocked, due]: [number, boolean, boolean]) => money === 300 || blocked || due,
	);
});

it("keeps a typed money report during recovery of a checkout already bound by webhook", async () => {
	const t = await makeInstance();
	t.gateway.createFailure = "lost";
	t.gateway.onCreated = async (order) => {
		await t.webhook({
			type: "updated",
			orderId: order.providerOrderId,
			orderReferenceId: order.orderReferenceId,
		});
	};
	await t.startCheckout({ orderReferenceId: "bound" });
	expect(t.orderRow("bound").providerOrderId).toBe("ord_1");
	t.gateway.createFailure = null;
	delete t.gateway.onCreated;
	t.lapseClaim("bound");
	vi.spyOn(t.fake, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "unreadable settled ID", {
			unexplained: { refundMinor: 300 },
		}),
	);
	const retry = await t.startCheckout({ orderReferenceId: "bound" });
	expect(retry.status).toBe(409);
	expect(t.ledger("bound").discrepancy?.unexplained?.refunds?.requiredMinor).toBe(300);
});

it("records a typed discrepancy encountered mapping a Tap lookup order", async () => {
	const { api, t, admin } = await tapOrder();
	const mine = { merchantRefundId: "mine", totalAmount: sar("2.00") };
	let key: Record<string, unknown> = {};
	api.onRefund = (body) => {
		key = body.reference as Record<string, unknown>;
		throw new TypeError("dropped");
	};
	expect((await admin("refund", mine)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	api.refundOnProvider(2, key);
	api.patch((charge) => {
		const entries = charge.refunds as { refund: Array<Record<string, unknown>> };
		entries.refund.push({
			...entries.refund[0],
			id: "re_invalid.id",
			amount: 11,
			status: "REFUNDED",
		});
	});
	const error = await api.provider.fetchOrder(api.lastId(), ctx).catch((e) => e);
	expect(error).toBeInstanceOf(PaymentProviderError);
	expect(error.unexplained.refundMinor).toBe(1100);
	const lookup = vi.spyOn(api.provider, "findRefund");
	const reply = await admin("refund", mine);
	// The lookup throws the typed discrepancy its order mapping raised, as `fetchOrder` does.
	const seen = await (lookup.mock.results[0]?.value as Promise<unknown>).catch((e: unknown) => e);
	expect(seen).toMatchObject({ discrepancy: true });
	expect({
		code: reply.body.code,
		held: t.ledger().discrepancy?.unexplained?.refunds?.unexplainedMinor,
	}).toMatchObject({ held: 1100 });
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
	const row = () => t.orderRow(ref) as unknown as OrderRecord;
	const landed = ops.findIndex((op) => op.kind === "refunded");
	const [own] = ops.splice(landed, 1);
	if (!own) throw new Error("expected the lost refund on the provider");
	// The order's lists lag the lost request's refund; a dashboard refund is pending there.
	ops.push(refund("dashboard", 3000, "pending"));
	await admin("reconcile");
	expect(row().pendingRefundAmountMinor).toBe(3000);
	// The dashboard refund fails on the provider; the identity lookup finds the 9,000 refund.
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
	// The next read sees the failure and the refund: the block clears and the 9,000 is booked.
	await admin("reconcile");
	expect([block(), row().refundedAmountMinor, row().pendingRefundAmountMinor]).toEqual([
		undefined,
		9000,
		0,
	]);
});

it("journals a Tap refund reply rejected by the reducer while another refund is still locally pending", async () => {
	const { api, t, admin } = await tapOrder();
	const waiting = deferred(),
		go = deferred();
	api.onRefund = async (body) => {
		waiting.resolve();
		await go.promise;
		return api.json(
			api.refundOnProvider(Number(body.amount), body.reference as Record<string, unknown>),
		);
	};
	const response = admin("refund", { merchantRefundId: "native", totalAmount: sar("9.00") });
	await waiting.promise;
	try {
		const dashboard = api.refundOnProvider(3);
		dashboard.status = "PENDING";
		expect((await admin("reconcile")).status).toBe(200);
		expect(t.orderRow().pendingRefundAmountMinor).toBe(300);
		dashboard.status = "FAILED";
	} finally {
		go.resolve();
	}
	const reply = await response;
	const own = [...api.refunds.values()].find((r) => r.status === "REFUNDED");
	expect(own?.id).toBeTruthy();
	expect([reply.status, reply.body?.code, t.ledger().discrepancy?.refundIds]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		[own?.id],
	]);
});

describe("an inconsistent provider read blocks new money movement", () => {
	/** An order whose provider reports more refunded and pending than it captured. */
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
		// The provider's next read adds up (refund second failed): the block clears in the write that
		// applies it. Every refund the rejected read showed is read again on its own first.
		const second = ops.findIndex((operation) => operation.id === "second");
		ops[second] = refund("second", 0, "failed");
		expect((await admin("reconcile")).status).toBe(200);
		expect(block()).toBeUndefined();
		expect([row().refundedAmountMinor, refundableMinor(row())]).toEqual([9000, 1000]);
		const small = await admin("refund", { merchantRefundId: "after", totalAmount: sar("10.00") });
		expect(small.status).toBe(200);
	});

	it("uses the same snapshot amount checks during command recovery and reconciliation", async () => {
		const { t, id, ref, admin } = await lostRefundCommand({
			without: ["findRefund"],
			refundMinor: 3000,
			merchantRefundId: "ours",
			age: false,
		});
		const snapshot = t.gateway.snapshot(id);
		t.fake.fetchOrder = async () => ({
			...snapshot,
			refundedAmountMinor: 0,
			operations: [
				...(snapshot.operations ?? []),
				{ ...refund("native", 3000), reference: "ours" },
			],
		});
		expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
		const retry = await admin("refund", { merchantRefundId: "ours", totalAmount: sar(3000) });
		expect([retry.status, t.orderRow(ref).refundedAmountMinor]).toEqual([409, 0]);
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

it("answers a pending void's immediate retry with the standing block and its command ID", async () => {
	const { t, admin, block } = await settled();
	const send = vi.spyOn(t.fake, "voidPayment").mockRejectedValue(new Error("socket hang up"));
	const first = await admin("void");
	expect(first.body.code).toBe("VOID_OUTCOME_UNKNOWN");
	t.gateway.fetchFailure = new PaymentProviderError("fake", "contradictory money", {
		discrepancy: true,
	});
	await admin("reconcile");
	t.gateway.fetchFailure = null;
	expect(block()).toBeDefined();
	const retry = await admin("void");
	expect([retry.status, retry.body.code, retry.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		first.body.commandId,
	]);
	expect(send).toHaveBeenCalledTimes(1);
});

it("returns the recorded discrepancy when an apparently lagging void read has excessive money", async () => {
	const { t, id, admin, ops, block } = await settled();
	t.fake.voidPayment = async () => ({ providerOrderId: id, status: "voided", raw: {} });
	ops.push(refund("excess", 11000));
	const result = await admin("void");
	expect(block()).toBeDefined();
	expect([result.status, result.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
});

it("returns the cancel command ID when its verifying fetch throws a typed discrepancy", async () => {
	const t = await makeInstance();
	const id = String((await t.startCheckout()).body.providerOrderId);
	t.gateway.fetchFailure = new PaymentProviderError("fake", "contradictory checkout money", {
		discrepancy: true,
	});
	const result = await t.admin(id, "cancel");
	const saved = t.commands()[0];
	expect(saved?.state).toBe("pending");
	expect([result.status, result.body.code, result.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		saved?.id,
	]);
});

it("answers a cancel its read cannot settle with a standing block and its command ID", async () => {
	const t = await makeInstance();
	const id = String((await t.startCheckout()).body.providerOrderId);
	t.gateway.fetchFailure = new PaymentProviderError("fake", "contradictory checkout money", {
		discrepancy: true,
	});
	await t.admin(id, "reconcile");
	t.gateway.fetchFailure = null;
	// The provider accepts the cancel but still reports the checkout payable.
	t.fake.cancelCheckout = async () => ({ providerOrderId: id, status: "canceled", raw: {} });
	const result = await t.admin(id, "cancel");
	const saved = t.commands()[0];
	expect([result.status, result.body.code, result.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		saved?.id,
	]);
});

it("returns the published discrepancy code when the refund resend claim is refused", async () => {
	const { t, id, ref, admin } = await lostRefundCommand({
		refundMinor: 1000,
		merchantRefundId: "retry",
		age: false,
	});
	t.gateway.order(id).operations.push(refund("excessive", 11000));
	expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
	t.ageCommands(ref);
	const send = vi.spyOn(t.fake, "refund");
	const retry = await admin("refund", { merchantRefundId: "retry", totalAmount: sar(1000) });
	expect({ calls: send.mock.calls.length, code: retry.body.code, status: retry.status }).toEqual({
		calls: 0,
		code: "PROVIDER_DISCREPANCY",
		status: 409,
	});
});

it("returns the discrepancy and the command ID during an unresolved refund's grace period", async () => {
	const { t, id, ref, admin, commandId } = await lostRefundCommand({
		refundMinor: 3000,
		merchantRefundId: "r",
		age: false,
	});
	t.gateway.order(id).operations.push(refund("excess", 11000));
	await admin("reconcile");
	expect(t.ledger(ref).discrepancy).toBeDefined();
	const retry = await admin("refund", request);
	expect([retry.status, retry.body.code, retry.body.commandId]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		commandId,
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

it("blocks on a typed discrepancy in a refund reply and keeps the command reserved", async () => {
	const { t, admin, row, block } = await settled();
	t.fake.refund = async () => {
		throw new PaymentProviderError("fake", "the reply reports more refunded than captured", {
			discrepancy: true,
		});
	};
	const result = await admin("refund", request);
	const [pending] = t.commands();
	expect([result.status, result.body.code, result.body.commandId, pending?.state]).toEqual([
		409,
		"PROVIDER_DISCREPANCY",
		pending?.id,
		"pending",
	]);
	expect(block()).toBeDefined();
	expect(refundableMinor(row())).toBe(7000);
});

it("keeps a discrepancy that only the Tap refund collection can answer when that collection fails", async () => {
	const { api, t, admin } = await tapOrder();
	api.refundOnProvider(11);
	api.patch((charge) => {
		delete charge.refunds;
	});
	await admin("reconcile");
	expect(t.ledger().discrepancy?.reason).toMatch(/exceed/i);
	vi.spyOn(api.provider.client, "listRefunds").mockRejectedValue(
		new Error("collection unavailable"),
	);
	await admin("reconcile");
	const blocked = Boolean(t.ledger().discrepancy);
	const sent = () =>
		api.requests.filter((r) => r.method === "POST" && r.path === "/v2/refunds").length;
	const before = sent();
	await admin("refund", { merchantRefundId: "after-incomplete-read", totalAmount: sar("1.00") });
	expect({ blocked, dispatched: sent() - before }).toEqual({ blocked: true, dispatched: 0 });
});

it("persists a money contradiction first observed during Moyasar's refund preflight", async () => {
	const { api, t, admin } = await moyasarOrder();
	api.patch((invoice) => {
		const payment = (invoice.payments as Array<{ refunded: number }>)[0];
		if (payment) payment.refunded = 1100;
	});
	const send = vi.spyOn(api.provider.client, "refundPayment");
	const result = await admin("refund", { totalAmount: sar("1.00"), merchantRefundId: "preflight" });
	expect(send).not.toHaveBeenCalled();
	expect({
		status: result.status,
		code: result.body.code,
		commandId: result.body.commandId,
		blocked: Boolean(t.ledger().discrepancy),
		// Nothing was sent: the command was released as a refused first dispatch.
		commands: t.commands().length,
	}).toEqual({
		status: 409,
		code: "PROVIDER_DISCREPANCY",
		commandId: undefined,
		blocked: true,
		commands: 0,
	});
});

it("holds an unexplained refunded total against the single refund on a single-refund provider", async () => {
	const { t, admin, row } = await settled({ fake: { capabilities: { multipleRefunds: false } } });
	t.gateway.snapshotOverrides.push((state) => ({
		...state,
		refundedAmountMinor: 4000,
		incomplete: "detail page unavailable",
	}));
	await admin("reconcile");
	// The block holding the unexplained 4,000 refuses the refund before any allowance check.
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
	// The reply carries no operations: the reference on its operation is the engine's assumption.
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

it("shows the block's unexplained money and retained evidence on the admin read", async () => {
	const { t, admin, ops } = await settled();
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 4000,
		incomplete: "refund page 2 unavailable",
	}));
	await admin("reconcile");
	ops.push(refund("big", 9000, "pending"), refund("x", 3000, "pending"));
	expect((await admin("reconcile")).status).toBe(409);
	// A pass that cannot clear the block (the unexplained 4,000 is not listed) books what it read
	// without the retained request; another pending refund keeps this read rejected too.
	ops[ops.length - 1] = refund("x", 500);
	ops.push(refund("y", 1000, "pending"));
	expect((await admin("reconcile")).status).toBe(409);
	const block = (await admin()).body.discrepancy as PaymentOrderDiscrepancy;
	expect(block.unexplained?.refunds).toMatchObject({ requiredMinor: 4000, unexplainedMinor: 4000 });
	// The partial success keeps its larger request beside it, per source.
	expect(block.refundEvidence?.x).toEqual({
		detail: { state: "succeeded", amountMinor: 500, requestedMinor: 3000 },
		list: { state: "succeeded", amountMinor: 500, requestedMinor: 3000 },
	});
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

it("strips covered names while protecting both unexplained parts through rereads", async () => {
	const { t, admin, ops, block } = await settled();
	ops.push(refund("dashboard", 300));
	vi.spyOn(t.fake, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "mixed", {
			refundIds: ["dashboard"],
			unexplained: { refundMinor: 100, voidMinor: 150 },
		}),
	);
	expect((await admin("reconcile")).status).toBe(409);
	for (let pass = 0; pass < 3; pass++) {
		expect((await admin("reconcile")).status).toBe(200);
		expect(block()?.refundIds ?? []).toEqual([]);
		expect([
			block()?.unexplained?.refunds?.unexplainedMinor,
			block()?.unexplained?.voids?.unexplainedMinor,
		]).toEqual([100, 150]);
	}
	const generation = block()?.generation;
	expect((await admin("resolve-discrepancy", { generation, reason: "both checked" })).status).toBe(
		200,
	);
	expect(block()).toBeUndefined();
});

it("keeps a standing hold when an optional detail throws an order carrying a gap", async () => {
	const { t, id, admin, ops, block } = await settled();
	ops.push(refund("open", 200, "pending"));
	await admin("reconcile");
	vi.spyOn(t.fake, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "unexplained", { unexplained: { refundMinor: 300 } }),
	);
	expect((await admin("reconcile")).status).toBe(409);
	const generation = block()?.generation;
	const gap = {
		...t.gateway.snapshot(id),
		incomplete: "refund detail saw additional money",
		incompleteKind: "gap" as const,
	};
	vi.spyOn(t.fake, "fetchRefund").mockRejectedValueOnce(
		new PaymentProviderError("fake", "partial read", { order: gap }),
	);
	const lift = await admin("resolve-discrepancy", { generation, reason: "checking refund" });
	expect([lift.status, block()?.generation]).toEqual([409, generation]);
});

it("a rejected incomplete snapshot keeps its missing money across block clearance", async () => {
	const { t, admin, ops, row } = await settled({ fake: { without: ["fetchRefund"] } });
	ops.push(refund("old", 9500, "pending"));
	expect((await admin("reconcile")).status).toBe(200);
	// Old has failed at the provider. This partial page omits old and the successful 8,500.
	ops.splice(
		-1,
		1,
		refund("old", 9500, "failed"),
		refund("hidden", 8500),
		refund("new", 1500, "pending"),
	);
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		operations: s.operations?.filter((o) => o.id !== "old" && o.id !== "hidden") ?? [],
		refundedAmountMinor: 8500,
		incomplete: "missing refund page",
	}));
	expect((await admin("reconcile")).status).toBe(409);
	ops.splice(-1, 1, refund("new", 1500, "failed"));
	t.gateway.snapshotOverrides.push((s) => ({
		...s,
		refundedAmountMinor: 0,
		operations: s.operations?.filter((o) => o.id !== "hidden") ?? [],
	}));
	expect((await admin("reconcile")).status).toBe(200);
	expect(refundableMinor(row())).toBeLessThanOrEqual(1500);
});

it("the block's write records an incomplete observation and withdraws a confirmation", async () => {
	const { t, admin, ops } = await settled({ fake: { without: ["fetchRefund"] } });
	t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "page unavailable" }));
	expect((await admin("reconcile")).status).toBe(200);
	expect((await admin("reconcile")).status).toBe(200);
	const confirmed = t.ledger().incompleteRead;
	expect(confirmed?.confirmedAt).toBeDefined();
	ops.push(refund("excess", 11000));
	t.gateway.snapshotOverrides.push((s) => ({ ...s, incomplete: "page unavailable" }));
	expect((await admin("reconcile")).status).toBe(409);
	expect(t.ledger().discrepancy).toBeDefined();
	expect(t.ledger().incompleteRead?.confirmedAt).toBeUndefined();
	expect(t.ledger().incompleteRead?.generation).not.toBe(confirmed?.generation);
});

it("keeps a discrepancy caused by named detail until that detail can be verified again", async () => {
	const { t, id, block } = await settled();
	t.fake.fetchRefund = async () => refund("detail", 11000);
	const named = () => t.webhook({ type: "refund", orderId: id, refundId: "detail" });
	expect((await named()).status).toBeGreaterThanOrEqual(400);
	expect(block()).toBeDefined();
	t.fake.fetchRefund = async () => {
		throw new Error("temporarily unavailable");
	};
	expect((await named()).status).toBeGreaterThanOrEqual(400);
	expect(block()).toBeDefined();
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
	// A caller's snapshot travels with the plan taken before its read.
	const context = await t.context();
	const plan = evidencePlan(row());
	const remote = await t.fake.fetchOrder(id, { logger: context.context.logger });
	await reconcileOrder(context, engine, t.fake, row(), id, { remote: { snapshot: remote, plan } });
	expect(block()?.generation).toBe(gen);
	await admin("reconcile");
	expect(block()).toBeUndefined();
});

it("clears a block only by the generation a read planned against, whatever the clocks say", async () => {
	const { admin, row, ops, block } = await settled();
	ops.push(refund("excess", 11000));
	await admin("reconcile");
	const blocked = block();
	expect(blocked?.generation).toEqual(expect.any(String));
	// The provider corrects the impossible refund: its own read now verifies it as failed.
	ops[ops.length - 1] = refund("excess", 0, "failed");
	const consistent = row();
	const options = { owes: () => false, logger: { warn: () => {} } };
	const provider = { id: "fake" };
	// A write planned against another (or no) generation leaves the block, even with a clock far ahead.
	for (const clearsDiscrepancy of [undefined, "an-older-generation"]) {
		const stale = reduceFacts(consistent, provider, [], {
			...options,
			now: new Date(Date.now() + 86_400_000),
			...(clearsDiscrepancy ? { clearsDiscrepancy } : {}),
		});
		expect(stale.patch?.appliedOperations, String(clearsDiscrepancy)).toBeUndefined();
	}
	// The matching generation clears it, even with a clock far behind the block's recording time.
	const cleared = reduceFacts(consistent, provider, [], {
		...options,
		now: new Date(0),
		clearsDiscrepancy: String(blocked?.generation),
	});
	expect(readLedger(String(cleared.patch?.appliedOperations ?? null)).discrepancy).toBeUndefined();
	// The next reconciliation planned from the blocked row clears it at once, with no wait.
	expect((await admin("reconcile")).status).toBe(200);
	expect(block()).toBeUndefined();
	expect(refundableMinor(row())).toBe(10000);
});

it("ignores clock skew in both directions when a block clears", async () => {
	const { t, id, admin, ops, row, block } = await settled();
	const context = await t.context();
	const stale = row();
	ops.push(refund("excess", 11000));
	await admin("reconcile");
	expect(block()).toBeDefined();
	ops[ops.length - 1] = refund("excess", 0, "failed");
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		// A worker whose clock runs an hour ahead, holding a row loaded before the block, whose
		// re-plan cannot verify the required refund: the block stays.
		vi.setSystemTime(Date.now() + 3_600_000);
		const read = ownRefundRead(t);
		t.fake.fetchRefund = async () => {
			throw new Error("detail timed out");
		};
		await reconcileOrder(context, engine, t.fake, stale, id).catch(() => undefined);
		expect(block()).toBeDefined();
		t.fake.fetchRefund = read;
		// A worker whose clock runs two hours behind the block's recording time, planning from the
		// blocked row and verifying every required refund: the block clears at once.
		vi.setSystemTime(Date.now() - 3 * 3_600_000);
		await reconcileOrder(context, engine, t.fake, row(), id);
		expect(block()).toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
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
	// The stale plan read nothing it was not told about; the re-plan read the required refund.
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
		// Meanwhile another observation raises the block again, requiring a refund A never planned.
		await t.webhook({ type: "refund", orderId: id, refundId: "late" });
		expect(block()?.refundIds).toEqual(["excess", "late"]);
		expect(block()?.generation).not.toBe(first?.generation);
		lateDown = true;
	} finally {
		resume.resolve();
	}
	await reconciling;
	// A verified everything the first raise required, but its write met the newer generation; its
	// one re-plan could not verify `late`, so the block stands.
	expect(block()?.refundIds).toEqual(["excess", "late"]);
});

it("a second observation verifies every detail required by the block at commit", async () => {
	const { t, id, block } = await settled();
	const waiting = deferred(),
		resume = deferred();
	let pause = false;
	// The slow delivery pauses in its order read, with its row already loaded, while the named
	// delivery raises the block.
	const readOrder = t.fake.fetchOrder.bind(t.fake);
	t.fake.fetchOrder = async (...args) => {
		if (pause) {
			pause = false;
			waiting.resolve();
			await resume.promise;
		}
		return readOrder(...args);
	};
	pause = true;
	let detailReads = 0;
	t.fake.fetchRefund = async () => {
		detailReads++;
		throw new PaymentProviderError("fake", "inconsistent refund detail", { discrepancy: true });
	};
	const laterRead = t.webhook({ type: "updated", orderId: id, deliveryId: "slow" });
	await waiting.promise;
	try {
		await t.webhook({ type: "refund", orderId: id, refundId: "detail", deliveryId: "named" });
		expect(block()?.refundIds).toEqual(["detail"]);
		// Wait past the strict millisecond boundary. The paused request already loaded its row.
		await new Promise((resolve) => setTimeout(resolve, 6));
	} finally {
		resume.resolve();
	}
	await laterRead;
	expect(block()?.refundIds, `detail fetched ${detailReads} time(s)`).toEqual(["detail"]);
});

it("requires a consistent observation made after the discrepancy opened", async () => {
	const { t, admin, ops, block } = await settled();
	const read = t.fake.fetchOrder.bind(t.fake);
	const captured = deferred(),
		resume = deferred();
	let initial = true;
	t.fake.fetchOrder = async (...args) => {
		const remote = structuredClone(await read(...args));
		if (initial) {
			initial = false;
			captured.resolve();
			await resume.promise;
		}
		return remote;
	};
	const earlier = admin("reconcile");
	await captured.promise;
	try {
		ops.push(refund("excess", 11000));
		expect((await admin("reconcile")).status).toBeGreaterThanOrEqual(400);
		expect(block()).toBeDefined();
	} finally {
		resume.resolve();
	}
	await earlier;
	expect(block()).toBeDefined();
});

it("pairs each retained source with the reads that cover it", () => {
	const op = (state: RefundState, amountMinor: number) => refund("x", amountMinor, state);
	const succeeded = (amountMinor: number) => ({ state: "succeeded" as const, amountMinor });
	const pending = (amountMinor: number) => ({ state: "pending" as const, amountMinor });
	// A readable record of nothing never covers, whatever was retained.
	expect(readCoversRefund(op("unknown", 0), undefined)).toBe(false);
	expect(readCoversRefund(op("pending", 0), undefined)).toBe(false);
	// Without retained money (a typed error's ID), any money evidence covers.
	expect(readCoversRefund(op("failed", 0), undefined)).toBe(true);
	expect(readCoversRefund(op("pending", 100), undefined)).toBe(true);
	// A retained success needs a success of at least its amount.
	expect(readCoversRefund(op("succeeded", 900), { detail: succeeded(900) })).toBe(true);
	expect(readCoversRefund(op("succeeded", 1000), { detail: succeeded(900) })).toBe(true);
	expect(readCoversRefund(op("succeeded", 400), { detail: succeeded(900) })).toBe(false);
	expect(readCoversRefund(op("pending", 900), { detail: succeeded(900) })).toBe(false);
	expect(readCoversRefund(op("unknown", 900), { list: succeeded(900) })).toBe(false);
	// A definitive failure explains a list entry, never the refund's own record of a success.
	expect(readCoversRefund(op("failed", 0), { list: succeeded(900) })).toBe(true);
	expect(readCoversRefund(op("failed", 0), { detail: succeeded(900) })).toBe(false);
	expect(readCoversRefund(op("failed", 0), { detail: succeeded(900), list: succeeded(900) })).toBe(
		false,
	);
	// Retained open money: a failure, at least as much live money, or a (partial) success.
	expect(readCoversRefund(op("failed", 0), { detail: pending(3000) })).toBe(true);
	expect(readCoversRefund(op("pending", 3000), { detail: pending(3000) })).toBe(true);
	expect(readCoversRefund(op("pending", 2000), { detail: pending(3000) })).toBe(false);
	expect(readCoversRefund(op("succeeded", 1000), { detail: pending(3000) })).toBe(true);
});

it("does not use a gross void to prove the net amount of a refund", () => {
	const block: Discrepancy = {
		reason: "test",
		generation: "one",
		observedAt: new Date(0).toISOString(),
		refundIds: ["x"],
		refundEvidence: { x: { detail: { state: "succeeded", amountMinor: 7000 } } },
	};
	const reversal: PaymentMoneyOperation = {
		kind: "voided",
		id: "void",
		currency: "SAR",
		amountMinor: 10000,
	};
	const pass = {
		capturedMinor: 10000,
		readsRefunds: true,
		details: new Map([["x", refund("x", 100)]]),
		snapshot: { operations: [reversal] },
	};
	expect(passVerdict(block, pass).refunds).toHaveLength(1);
});

it("a retained success above the capture is covered by a read of what the capture can hold", async () => {
	const { t, id, admin, ops, row, block } = await settled();
	ops.push(refund("x", 3000), refund("a", 3000), refund("b", 2000), refund("c", 1000));
	ops.push(refund("d", 1000));
	// A corrupt read: x's own record and the order's list both say 10,000; x really settled 3,000.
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
	// The other refunds verified in the pass leave exactly x's 3,000.
	expect((await admin("reconcile")).status).toBe(200);
	expect([block(), row().refundedAmountMinor, refundableMinor(row())]).toEqual([
		undefined,
		10000,
		0,
	]);
});

it("does not clear a block by proof against a capture the write raises", async () => {
	const t = await makeInstance();
	const id = String((await t.startCheckout()).body.providerOrderId);
	const before = t.gateway.snapshot(id);
	t.gateway.pay(id);
	const detail = refund("sample", 200);
	const after = t.gateway.snapshot(id);
	after.operations = [...(after.operations ?? []), detail];
	after.refundedAmountMinor = detail.amountMinor;
	vi.spyOn(t.fake, "fetchOrder").mockResolvedValue(before);
	vi.spyOn(t.fake, "fetchRefund").mockResolvedValue({ ...detail, order: after });
	// No independently unreadable ID: the read itself must not cover the retained 500.
	const row = t.orderRow() as unknown as OrderRecord;
	const ledger = readLedger(row.appliedOperations);
	ledger.discrepancy = {
		generation: "review",
		observedAt: new Date().toISOString(),
		reason: "missing document",
		refundIds: ["sample"],
		refundEvidence: { sample: { detail: { state: "succeeded", amountMinor: 500 } } },
	};
	row.appliedOperations = writeLedger(ledger);
	const pass = await reconcileOrder(await t.context(), engine, t.fake, row, id);
	expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("review");
	expect(pass.verdict?.refunds.map((item) => item.id)).toEqual(["sample"]);
	expect(pass.order.capturedAmountMinor).toBe(10000);
});

it("a lower Tap refund GET cannot explain the successful refund a rejected observation saw", async () => {
	const { api, t, id } = await tapOrder({ reconcile: false });
	const row = () => t.orderRow() as unknown as OrderRecord;
	const block = () => t.ledger().discrepancy;
	const seen = String(api.refundOnProvider(9).id);
	const context = await t.context();
	const list = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockResolvedValue({ refunds: [], has_more: false });
	// The charge GET answers an older version, before capture and refund, while the refund's own GET
	// already reports the 900 success: the write is rejected and the block keeps that evidence.
	api.show("charge-initiated-sar");
	api.patch((charge) => {
		delete charge.refunds;
	});
	await expect(
		reconcileOrder(context, engine, api.provider, row(), id, { refundIds: [seen] }),
	).rejects.toThrow(/exceed/);
	expect(block()?.refundEvidence?.[seen]).toMatchObject({
		detail: { state: "succeeded", amountMinor: 900 },
	});
	// The captured charge, a lagging empty refund list, and a refund GET that answers less than the
	// refund settled: a valid read, but not one that accounts for the 900 the block kept.
	api.show("charge-captured-sar");
	api.patch((charge) => {
		delete charge.refunds;
	});
	const retrieve = api.provider.client.retrieveRefund.bind(api.provider.client);
	const lower = vi
		.spyOn(api.provider.client, "retrieveRefund")
		.mockImplementation(async (refundId) => ({ ...(await retrieve(refundId)), amount: 4 }));
	await reconcileOrder(context, engine, api.provider, row(), id);
	expect(block()).toBeDefined();
	// The full record reads back: the block clears and the refund is booked.
	lower.mockRestore();
	list.mockRestore();
	await reconcileOrder(context, engine, api.provider, row(), id);
	expect([block(), row().refundedAmountMinor, refundableMinor(row())]).toEqual([
		undefined,
		900,
		150,
	]);
});

it("a Tap normalization error that observed a succeeded amount cannot be discharged by a smaller success", async () => {
	const { api, t, admin } = await tapOrder();
	const block = () => t.ledger().discrepancy;
	const native = api.refundOnProvider(9);
	api.patch((charge) => {
		charge.status = "INITIATED";
	});
	expect((await admin("reconcile")).status).toBe(409);
	expect(block()?.refundIds).toContain(native.id);
	api.show("charge-captured-sar");
	api.patch((charge) => {
		delete charge.refunds;
	});
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	const get = api.provider.client.retrieveRefund.bind(api.provider.client);
	vi.spyOn(api.provider.client, "retrieveRefund").mockImplementation(async (refundId) => ({
		...(await get(refundId)),
		amount: 3,
	}));
	await admin("reconcile");
	expect(!!block() || refundableMinor(t.orderRow() as unknown as OrderRecord) <= 150).toBe(true);
});

it("Tap retains a known refund ID when the adapter rejects the charge before returning its snapshot", async () => {
	const { api, t, admin } = await tapOrder();
	const r = api.refundOnProvider(9);
	// A stale charge status beside newer embedded refund data contradicts the charge.
	api.patch((charge) => {
		charge.status = "INITIATED";
	});
	await admin("reconcile");
	expect(t.ledger().discrepancy).toBeDefined();
	api.show("charge-captured-sar");
	api.patch((charge) => {
		delete charge.refunds;
	});
	// A successful but lagging list. GET by ID still returns the verified 900.
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValueOnce({
		refunds: [],
		has_more: false,
	});
	await admin("reconcile");
	expect({
		required: t.ledger().discrepancy?.refundIds,
		available: refundableMinor(t.orderRow() as unknown as OrderRecord),
	}).toSatisfy(
		(s: { required?: string[]; available: number }) =>
			s.required?.includes(String(r.id)) || s.available <= 150,
	);
});

it("retains the block when a previously observed excessive refund drops out of the list", async () => {
	const { api, t, admin } = await tapOrder();
	const excessive = api.refundOnProvider(11);
	api.patch((charge) => {
		delete charge.refunds;
	});
	await admin("reconcile");
	expect(t.ledger().discrepancy?.reason).toMatch(/exceed/i);
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	expect(
		(await api.provider.fetchRefund(api.lastId(), String(excessive.id), ctx)).amountMinor,
	).toBe(1100);
	await admin("reconcile");
	expect(t.ledger().discrepancy).toBeDefined();
});

it.each([
	"excess",
	"duplicate",
])("a withheld refund still needs its own read to clear a sibling %s", async (trigger) => {
	const { api, t, admin } = await tapOrder();
	const excess = api.refundOnProvider(trigger === "excess" ? 11 : 2);
	if (trigger === "duplicate") {
		api.patch((charge) => {
			const entries = (charge.refunds as { refund: { id: unknown }[] }).refund;
			const first = entries.find((row) => row.id === excess.id);
			if (first) entries.push({ ...first });
		});
	}
	const pending = api.refundOnProvider(4);
	pending.status = "PENDING";
	const id = String(pending.id);
	const normalRead = api.provider.client.retrieveRefund.bind(api.provider.client);
	const detail = vi.spyOn(api.provider.client, "retrieveRefund").mockImplementation(async (key) => {
		if (key === id) throw new Error("detail temporarily unavailable");
		return normalRead(key);
	});
	// Same charge, ID and currency in both projections. The list and embedded copy disagree on amount.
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
	if (trigger === "excess") excess.status = "FAILED";
	api.show("charge-captured-sar");
	api.patch((charge) => {
		delete charge.refunds;
	});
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

it("an ID a typed error named without money is covered by a failure, not by an unknown record of nothing", async () => {
	const { t, admin, ops, block } = await settled();
	t.gateway.fetchFailure = new PaymentProviderError("fake", "refund above its charge", {
		discrepancy: true,
		refundIds: ["typed"],
	});
	await admin("reconcile");
	expect(block()).toMatchObject({ refundIds: ["typed"] });
	expect(block()?.refundEvidence).toBeUndefined();
	t.gateway.fetchFailure = null;
	ops.push(refund("typed", 0, "unknown"));
	await admin("reconcile");
	expect(block()?.refundIds).toEqual(["typed"]);
	ops[ops.length - 1] = refund("typed", 0, "failed");
	await admin("reconcile");
	expect(block()).toBeUndefined();
});

it("an older Moyasar invoice that answers unknown/0 cannot explain an observed successful refund", async () => {
	const { api, t, id } = await moyasarOrder({ show: null });
	const row = () => t.orderRow() as unknown as OrderRecord;
	// A refund notification starts the pass before this worker has ever booked the capture.
	// The first invoice GET returns the older created invoice. The detail GET sees the refund.
	const fetchOrder = api.provider.fetchOrder.bind(api.provider);
	vi.spyOn(api.provider, "fetchOrder").mockImplementationOnce(async (...args) => {
		const earlier = await fetchOrder(...args);
		api.show("invoice-paid");
		api.refundOnProvider(900);
		return earlier;
	});
	api.show("invoice-paid");
	const detailId = `${String((api.render(id).payments as { id: string }[])[0]?.id)}:refund`;
	api.show("invoice-created");
	const context = await t.context();
	// The detail read carries the invoice it read, so the same pass books the capture beside the refund.
	await reconcileOrder(context, engine, api.provider, row(), id, { refundIds: [detailId] });
	expect([row().capturedAmountMinor, row().refundedAmountMinor]).toEqual([1000, 900]);
	// An older paid invoice, from after purchase but before the dashboard refund, serves both GETs.
	api.show("invoice-paid");
	await reconcileOrder(context, engine, api.provider, row(), id);
	expect({
		blocked: !!t.ledger().discrepancy,
		available: refundableMinor(row()),
	}).toSatisfy(
		(state: { blocked: boolean; available: number }) => state.blocked || state.available <= 100,
	);
});

it("an unnamed malformed Moyasar refund cannot be disproved by a coherent earlier paid invoice", async () => {
	const { api, t, admin } = await moyasarOrder();
	api.show("invoice-refunded-partial");
	api.patch((invoice) => {
		for (const p of invoice.payments as Array<Record<string, unknown>>) p.id = "unreadable";
	});
	expect((await admin("reconcile")).status).toBe(409);
	expect(t.ledger().discrepancy).toBeDefined();
	api.show("invoice-paid");
	expect((await admin("reconcile")).status).toBe(200);
	expect(
		!!t.ledger().discrepancy || refundableMinor(t.orderRow() as unknown as OrderRecord) <= 700,
	).toBe(true);
});

it("a rejected partial success keeps the larger request from the preceding rejected read", async () => {
	const { admin, row, ops, block } = await settled();
	ops.push(refund("other", 9800, "pending"), refund("x", 3000, "pending"));
	expect((await admin("reconcile")).status).toBe(409);
	expect(block()?.refundEvidence?.x?.detail?.amountMinor).toBe(3000);
	ops[ops.length - 1] = refund("x", 500);
	expect((await admin("reconcile")).status).toBe(409);
	ops[ops.length - 2] = refund("other", 9800, "failed");
	await admin("reconcile");
	expect({ blocked: !!block(), available: refundableMinor(row()) }).toSatisfy(
		(s: { blocked: boolean; available: number }) => s.blocked || s.available <= 7000,
	);
});

it("a second pass cannot silently release a partial reserve that kept the first pass blocked", async () => {
	const { admin, ops, row, block } = await settled();
	ops.push(refund("old", 8000, "pending"), refund("partial", 3000, "pending"));
	expect((await admin("reconcile")).status).toBe(409);
	ops.splice(-2, 2, refund("old", 8000, "failed"), refund("partial", 1000), refund("later", 8500));
	// The arithmetic is sound at the provider after it closes the partial at 1,000.
	const first = await admin("reconcile");
	const resolve = await admin("resolve-refund", {
		refundId: "partial",
		settledAmount: sar("10.00"),
	});
	expect(first.status).toBe(409);
	await admin("reconcile");
	expect(resolve.status === 200 || !!block() || refundableMinor(row()) === 0).toBe(true);
});

it.each([
	"refund",
	"updated",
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
