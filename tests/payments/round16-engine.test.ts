import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { readCallbacks } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../src/payments/plugins/order";
import { type Instance, makeInstance, settledCheckout } from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { hasNodeSqlite } from "./_node-sqlite";
import { tapApi } from "./_tap-api";
import { chargeFixture, logs, refundFixture, withOwnKey } from "./providers/tap/helpers";

function required<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("missing review fixture");
	return value;
}

const sar = (amount: string) => ({ currency: "SAR" as const, amount });
const row = (t: Instance) => t.orderRow() as unknown as OrderRecord;
const post = (t: Instance, id: string, path: string, body = {}) =>
	t.http("POST", `/gcc-payments/admin/orders/${id}/${path}`, { headers: t.adminHeaders, body });
const request = { merchantRefundId: "r16", totalAmount: sar("2.00") };

async function paid(api: ReturnType<typeof tapApi> | ReturnType<typeof moyasarApi>) {
	const provider = api.provider.id;
	const t = await makeInstance({
		providers: { [provider]: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: sar(provider === "tap" ? "10.50" : "10.00"),
				description: "Review",
			}),
		},
	});
	expect(await t.startCheckout({ provider, orderReferenceId: "r16" })).toHaveProperty(
		"status",
		200,
	);
	const id = api.lastId();
	api.show(provider === "tap" ? "charge-captured-sar" : "invoice-paid");
	expect((await post(t, id, "reconcile")).status).toBe(200);
	return { t, id };
}

it("retains a confirmed Moyasar void when the invoice endpoint still shows the same payment as paid", async () => {
	const api = moyasarApi();
	const { t, id } = await paid(api);
	const old = await api.provider.client.getInvoice(id);
	api.onRefund = () => {
		api.patch((invoice) => {
			invoice.status = "voided";
			for (const payment of invoice.payments as Array<Record<string, unknown>>)
				payment.status = "voided";
		});
		vi.spyOn(api.provider.client, "getInvoice").mockResolvedValueOnce(old);
		throw new TypeError("response lost");
	};
	expect((await post(t, id, "refund", request)).body.state).toBe("failed");
	expect([row(t).voidedAmountMinor, refundableMinor(row(t)), !!row(t).nextReconcileAt]).toEqual([
		1000,
		0,
		expect.any(Boolean),
	]);
});

it("keeps a routed Tap refund when the following charge GET is unavailable", async () => {
	const api = tapApi();
	const { t } = await paid(api);
	api.refundOnProvider(2);
	vi.spyOn(api.provider.client, "retrieveCharge").mockRejectedValueOnce(
		new TypeError("unavailable"),
	);
	const result = await t.http("POST", "/gcc-payments/webhooks/tap", api.webhook("refund-sar"));
	expect(result.body.code).toBe("WEBHOOK_HANDLER_FAILED");
	expect(row(t).refundedAmountMinor).toBe(200);
});

it("retains a same-pass Tap summary gap when the follow-up charge comes from a lagging view", async () => {
	const api = tapApi();
	const { t, id } = await paid(api);
	api.onRefund = () => {
		throw new TypeError("response lost");
	};
	const big = { ...request, totalAmount: sar("8.00") };
	expect((await post(t, id, "refund", big)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.ageCommands();
	const old = await api.provider.client.retrieveCharge(id);
	api.refundOnProvider(4, { merchant: "dashboard" });
	api.patch((charge) => {
		charge.refunds = {
			summary: {
				charge_amount: 10.5,
				refund_amount: 4,
				refunded_count: 1,
				remaing_amount: 6.5,
			},
		};
	});
	const newer = await api.provider.client.retrieveCharge(id);
	vi.spyOn(api.provider.client, "retrieveCharge")
		.mockResolvedValueOnce(newer)
		.mockResolvedValue(old);
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	const lookup = vi.spyOn(api.provider, "findRefund");
	const sends = vi.spyOn(api.provider.client, "createRefund");
	api.onRefund = () =>
		api.json({ errors: [{ code: "9997", description: "insufficient balance" }] }, 400);
	await post(t, id, "refund", big);
	expect((await lookup.mock.results[0]?.value)?.order?.incompleteKind).toBe("gap");
	expect(sends).toHaveBeenCalledTimes(0);
});

it("keeps a row newly visible below the same head during Tap pagination", async () => {
	const { provider } = tapApi();
	const charge = chargeFixture("charge-captured-sar");
	const template = refundFixture("refund-get-sar");
	const rows = Array.from({ length: 51 }, (_, i) => ({
		...template,
		id: `re_old_${i}`,
		created: String(1796244026000 - 2000 * i),
		status: "FAILED",
		amount: 1,
	}));
	const fresh = {
		...template,
		id: "re_delayed",
		created: "1796244025000",
		status: "REFUNDED",
		amount: 2,
	};
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
	vi.spyOn(provider.client, "listRefunds")
		.mockResolvedValueOnce({ refunds: rows.slice(0, 50), has_more: true })
		.mockResolvedValueOnce({ refunds: rows.slice(50), has_more: false })
		.mockResolvedValueOnce({
			refunds: [required(rows[0]), fresh, ...rows.slice(1, 49)],
			has_more: true,
		});
	// Changed in the F11-1 fix (live round 11): the settled row the charge does not embed is booked
	// from its own read.
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({ ...fresh });
	const result = await provider.fetchOrder(charge.id, logs().ctx);
	expect([result.refundedAmountMinor, result.incompleteKind]).toEqual([200, "gap"]);
});

it("records the capture as well as the refund seen on the named Moyasar invoice read", async () => {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: {
			resolveCheckout: () => ({ totalAmount: sar("10.00"), description: "Review" }),
		},
	});
	expect((await t.startCheckout({ provider: "moyasar", orderReferenceId: "r16" })).status).toBe(
		200,
	);
	const id = api.lastId();
	const old = await api.provider.client.getInvoice(id);
	api.show("invoice-refunded-partial");
	vi.spyOn(api.provider.client, "getInvoice").mockResolvedValueOnce(old);
	const detail = vi.spyOn(api.provider, "fetchRefund");
	const res = await t.http(
		"POST",
		"/gcc-payments/webhooks/moyasar",
		api.webhook("payment-refunded"),
	);
	expect((await detail.mock.results[0]?.value)?.amountMinor).toBe(300);
	expect([res.status, row(t).capturedAmountMinor, row(t).refundedAmountMinor]).toEqual([
		200, 1000, 300,
	]);
});

it("applies the order attached to a failed per-refund detail read", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const provider = required(t.providers.fake);
	const pending = {
		kind: "refunded" as const,
		id: "native",
		amountMinor: 100,
		currency: "SAR" as const,
		state: "pending" as const,
	};
	t.gateway.order(id).operations.push(pending);
	await post(t, id, "reconcile");
	const old = t.gateway.snapshot(id);
	t.gateway
		.order(id)
		.operations.push({ ...pending, id: "sibling", state: "succeeded", amountMinor: 300 });
	const seen = t.gateway.snapshot(id);
	vi.spyOn(provider, "fetchOrder").mockResolvedValue(old);
	vi.spyOn(provider, "fetchRefund").mockRejectedValue(
		new PaymentProviderError("fake", "unavailable", { order: seen }),
	);
	await post(t, id, "reconcile");
	expect(row(t).refundedAmountMinor).toBe(300);
});

function* partitions(facts: OrderFact[], writes: OrderFact[][] = []): Generator<OrderFact[][]> {
	if (!facts.length) {
		yield writes;
		return;
	}
	for (const [i, fact] of facts.entries()) {
		const rest = facts.filter((_, j) => j !== i);
		yield* partitions(rest, [...writes, [fact]]);
		if (writes.length)
			yield* partitions(rest, [...writes.slice(0, -1), [...required(writes.at(-1)), fact]]);
	}
}
it("preserves refund reservations, replay idempotence and callback sums at every generated write", async () => {
	const t = await makeInstance();
	await settledCheckout(t);
	const initial = row(t);
	const refund = (
		id: string,
		state: "unknown" | "succeeded" | "failed",
		amountMinor: number,
	): OrderFact => ({ kind: "refund", id, state, amountMinor, currency: "SAR" });
	const events = [
		refund("partial", "unknown", 700),
		refund("partial", "succeeded", 200),
		refund("other", "failed", 0),
		refund("other", "unknown", 300),
		{ kind: "voided" as const, id: "v", amountMinor: 50 },
	];
	const options = { owes: () => true, logger: { warn() {} }, now: new Date(0) };
	let cases = 0;
	for (const writes of partitions(events)) {
		let current = initial;
		const seen: OrderFact[] = [];
		for (const batch of writes) {
			seen.push(...batch);
			const apply = () => reduceFacts(current, { id: "fake" }, batch, options).patch;
			current = { ...current, ...apply() };
			expect(apply()).toBeNull();
			const has = (id: string, state: string) =>
				seen.some((f) => f.kind === "refund" && f.id === id && f.state === state);
			const booked = has("partial", "succeeded") ? 200 : 0;
			const reserved =
				(has("partial", "unknown") ? 700 - booked : 0) +
				(has("other", "unknown") && !has("other", "failed") ? 300 : 0);
			const voided = seen.some((f) => f.kind === "voided") ? 50 : 0;
			const owed = readCallbacks(current.callbacks).owed;
			const sum = (type: string) =>
				owed
					.filter((c) => c.type === type)
					.reduce((n, c) => n + ("amountMinor" in c ? (c.amountMinor ?? 0) : 0), 0);
			expect([
				current.refundedAmountMinor,
				current.pendingRefundAmountMinor ?? 0,
				current.voidedAmountMinor ?? 0,
				refundableMinor(current),
				sum("refunded"),
				sum("voided"),
				new Set(owed.map((c) => c.id)).size,
			]).toEqual([
				booked,
				reserved,
				voided,
				10000 - booked - reserved - voided,
				booked,
				voided,
				owed.length,
			]);
		}
		cases++;
	}
	expect(cases).toBe(1920);
}, 60_000);

// Round 32: 60 s like the property above. It takes about 5 s alone and over 10 s under full-suite load.
it("can finish an audited review of a stable 1,001-row Tap order whose summary includes the last row", async () => {
	const api = tapApi();
	const { t, id } = await paid(api);
	vi.spyOn(api.provider, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("tap", "unidentified refund", {
			unexplained: { refundMinor: 1 },
		}),
	);
	expect((await post(t, id, "reconcile")).status).toBe(409);
	const generation = readLedger(row(t).appliedOperations).discrepancy?.generation;
	const template = refundFixture("refund-get-sar");
	// Each refund has its own request key (round 24, adapter blocker 1: `withOwnKey`): copies of two
	// refunds that state one key contest it, and the read is a gap.
	const history = Array.from({ length: 1001 }, (_, i) =>
		withOwnKey({
			...template,
			id: `re_history_${i}`,
			charge_id: id,
			status: "REFUNDED",
			amount: 0.01,
			created: String(1796244026000 - i * 1000),
		}),
	);
	// Round 19 (adapter important 3): the charge's summary no longer corroborates list-only rows; a
	// settled row is booked without its own read only when the charge embeds it. The charge embeds the
	// 1,000 rows the list can reach, so the pass identifies them without 1,000 detail reads.
	api.patch((charge) => {
		charge.refunds = {
			refund: history.slice(0, 1000),
			summary: {
				charge_amount: 10.5,
				refund_amount: 10.01,
				refunded_count: 1001,
				remaing_amount: 0.49,
			},
		};
	});
	vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
		const offset = starting_after ? history.findIndex((r) => r.id === starting_after) + 1 : 0;
		return { refunds: history.slice(offset, offset + 50), has_more: offset + 50 < history.length };
	});
	await post(t, id, "reconcile");
	const resolution = await post(t, id, "resolve-discrepancy", {
		generation,
		reason: "checked all 1,001 records",
	});
	// Rewritten for the round-16 decisions on adapter important 5 and engine item 3: a summary above
	// what a read cut at the page bound identifies is "limit" (the unread tail explains it), so the
	// audited lift succeeds. No resume cursor was added: every read starts at the head, so the last
	// unit on page 21 stays unbooked (1,000, not 1,001). That is the documented limit; Tap's own
	// ceiling refuses any refund the missing unit would make excessive.
	expect([resolution.status, row(t).refundedAmountMinor]).toEqual([200, 1000]);
}, 60_000);

it("preserves an independently valid order carried by a discrepant identity lookup", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	t.gateway.refundMode = "dropped";
	expect((await post(t, id, "refund", request)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.gateway.order(id).operations.push({
		kind: "refunded",
		id: "sibling",
		amountMinor: 300,
		currency: "SAR",
		state: "succeeded",
	});
	vi.spyOn(required(t.providers.fake), "findRefund").mockRejectedValue(
		new PaymentProviderError("fake", "another operation is inconsistent", {
			discrepancy: true,
			unexplained: { refundMinor: 50 },
			order: t.gateway.snapshot(id),
		}),
	);
	const res = await post(t, id, "refund", request);
	expect(res.body.code).toBe("PROVIDER_DISCREPANCY");
	expect(row(t).refundedAmountMinor).toBe(300);
});

it("keeps an order attached to the follow-up read of a void", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const provider = required(t.providers.fake);
	vi.spyOn(provider, "voidPayment").mockImplementationOnce(async () => {
		t.gateway.order(id).operations.push({
			kind: "refunded",
			id: "dashboard",
			amountMinor: 300,
			currency: "SAR",
			state: "succeeded",
		});
		return { providerOrderId: id, status: "voided", raw: {} };
	});
	vi.spyOn(provider, "fetchOrder").mockImplementationOnce(async () => {
		throw new PaymentProviderError("fake", "read failed", { order: t.gateway.snapshot(id) });
	});
	const res = await post(t, id, "void");
	expect(res.body.code).toBe("VOID_OUTCOME_UNKNOWN");
	expect(row(t).refundedAmountMinor).toBe(300);
});

it.skipIf(!hasNodeSqlite)(
	"commits two concurrent SQLite reads of the same refund and owes its amount once",
	async () => {
		const { DatabaseSync } = await import("node:sqlite");
		const { getMigrations } = await import("better-auth/db/migration");
		const { gccPayments } = await import("../../src/payments/plugin");
		const { admin } = await import("../../src/payments/plugins/admin");
		const { fakeProvider, FakeGateway, deferred } = await import("./_harness");
		const db = new DatabaseSync(":memory:");
		try {
			const gateway = new FakeGateway();
			const provider = fakeProvider("fake", gateway);
			const providers = { fake: provider };
			await (
				await getMigrations({
					database: db,
					plugins: [gccPayments({ providers, use: [admin({ isAuthorized: () => true })] })],
				})
			).runMigrations();
			const t = await makeInstance({ auth: { database: db }, gateway, providers });
			const { providerOrderId: id } = await settledCheckout(t);
			gateway.order(id).operations.push({
				kind: "refunded",
				id: "dashboard",
				state: "succeeded",
				currency: "SAR",
				amountMinor: 313,
			});
			const both = deferred();
			let readers = 0;
			vi.spyOn(provider, "fetchOrder").mockImplementation(async () => {
				const snapshot = gateway.snapshot(id);
				if (++readers === 2) both.resolve();
				await both.promise;
				return snapshot;
			});
			const results = await Promise.all([post(t, id, "reconcile"), post(t, id, "reconcile")]);
			expect(results.map((r) => r.status)).toEqual([200, 200]);
			expect(
				db.prepare("SELECT refundedAmountMinor FROM gccPaymentOrder").get()?.refundedAmountMinor,
			).toBe(313);
			expect(t.callbacksOf("onRefunded").map((hook) => hook.ctx.event)).toEqual([
				expect.objectContaining({ amountMinor: 313 }),
			]);
		} finally {
			db.close();
		}
	},
);

it("keeps a standing hold when an optional detail throws an order carrying a gap", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const provider = required(t.providers.fake);
	t.gateway.order(id).operations.push({
		kind: "refunded",
		id: "open",
		amountMinor: 200,
		currency: "SAR",
		state: "pending",
	});
	await post(t, id, "reconcile");
	vi.spyOn(provider, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "unexplained", {
			unexplained: { refundMinor: 300 },
		}),
	);
	expect((await post(t, id, "reconcile")).status).toBe(409);
	const generation = readLedger(row(t).appliedOperations).discrepancy?.generation;
	const gap = {
		...t.gateway.snapshot(id),
		incomplete: "refund detail saw additional money",
		incompleteKind: "gap" as const,
	};
	vi.spyOn(provider, "fetchRefund").mockRejectedValueOnce(
		new PaymentProviderError("fake", "partial read", { order: gap }),
	);
	const lift = await post(t, id, "resolve-discrepancy", { generation, reason: "checking refund" });
	expect([lift.status, readLedger(row(t).appliedOperations).discrepancy?.generation]).toEqual([
		409,
		generation,
	]);
});

it("requires enough verified balance to resend when Tap's unread tail carries a dashboard refund", async () => {
	const api = tapApi();
	const { t, id } = await paid(api);
	api.onRefund = () => {
		throw new TypeError("lost");
	};
	const body = { ...request, totalAmount: sar("8.00") };
	expect((await post(t, id, "refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.ageCommands();
	const template = refundFixture("refund-get-sar");
	// Each refund has its own request key (round 24, adapter blocker 1: `withOwnKey`): copies of two
	// refunds that state one key contest it, and the read is a gap rather than the bound's limit.
	const history = Array.from({ length: 1001 }, (_, i) =>
		withOwnKey({
			...template,
			id: `re_cap_${i}`,
			charge_id: id,
			amount: i === 1000 ? 4 : 0.01,
			status: i === 1000 ? "REFUNDED" : "FAILED",
			created: String(1796244026000 - i * 1000),
		}),
	);
	// Round 19 (adapter important 3): a list-only failure is booked without its own read only when the
	// engine already books it or the charge embeds it. The charge embeds the 1,000 failures the list
	// reaches (not the dashboard refund on the unread page), so the read is still cut at the bound.
	api.patch((charge) => {
		charge.refunds = { refund: history.slice(0, 1000) };
	});
	vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
		const offset = starting_after ? history.findIndex((r) => r.id === starting_after) + 1 : 0;
		return { refunds: history.slice(offset, offset + 50), has_more: offset + 50 < history.length };
	});
	const verify = vi.spyOn(api.provider, "fetchOrder");
	const sends = vi.spyOn(api.provider.client, "createRefund");
	api.onRefund = () =>
		api.json({ errors: [{ code: "9997", description: "insufficient balance" }] }, 400);
	await post(t, id, "refund", body);
	expect((await verify.mock.results[0]?.value)?.incompleteKind).toBe("limit");
	expect(sends).toHaveBeenCalledTimes(0);
}, 60_000); // ~4 s alone (1,001-row Tap reads); can pass 10 s under a loaded full run

it("keeps a Tap success listed for this charge when its detail still says pending", async () => {
	const api = tapApi();
	const { t, id } = await paid(api);
	const recorded = api.refundOnProvider(2);
	api.patch((charge) => {
		const entries = (charge.refunds as { refund: Array<Record<string, unknown>> }).refund;
		for (const entry of entries) entry.status = "PENDING";
	});
	const detail = await api.provider.client.retrieveRefund(String(recorded.id));
	vi.spyOn(api.provider.client, "retrieveRefund").mockResolvedValue({
		...detail,
		status: "PENDING",
	});
	const fetch = vi.spyOn(api.provider, "fetchOrder");
	expect((await post(t, id, "reconcile")).status).toBe(200);
	expect([
		row(t).refundedAmountMinor,
		row(t).pendingRefundAmountMinor,
		(await fetch.mock.results[0]?.value)?.incompleteKind,
	]).toEqual([200, 0, "gap"]);
});

it("preserves a typed discrepancy from the fresh invoice in Moyasar recovery", async () => {
	const api = moyasarApi();
	const { t, id } = await paid(api);
	api.onRefund = () => {
		api.refundOnProvider(300);
		api.patch((invoice) => {
			const payments = invoice.payments as Array<Record<string, unknown>>;
			payments.push({ ...payments[0], id: "253528a1-6c7a-4efa-b948-299ef062b1b2" });
		});
		throw new TypeError("lost");
	};
	const result = await post(t, id, "refund", request);
	expect([result.body.code, !!readLedger(row(t).appliedOperations).discrepancy]).toEqual([
		"PROVIDER_DISCREPANCY",
		true,
	]);
});

it("books a checked order carried by failed checkout recovery after webhook binding", async () => {
	const t = await makeInstance();
	t.gateway.createFailure = "lost";
	t.gateway.onCreated = async (order) => {
		await t.webhook({
			type: "updated",
			orderId: order.providerOrderId,
			orderReferenceId: order.orderReferenceId,
		});
	};
	await t.startCheckout({ orderReferenceId: "r16-bound" });
	const id = String(row(t).providerOrderId);
	expect(id).toBe("ord_1");
	t.gateway.createFailure = null;
	delete t.gateway.onCreated;
	t.lapseClaim("r16-bound");
	t.gateway.pay(id);
	vi.spyOn(required(t.providers.fake), "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "inconsistent sibling", {
			unexplained: { refundMinor: 100 },
			order: t.gateway.snapshot(id),
		}),
	);
	const retry = await t.startCheckout({ orderReferenceId: "r16-bound" });
	expect(retry.status).toBe(409);
	expect(readLedger(row(t).appliedOperations).discrepancy).toBeDefined();
	expect(row(t).capturedAmountMinor).toBe(10000);
});

it("keeps payer metadata out of the successful Tap refund diagnostic", async () => {
	const api = tapApi();
	const { id } = await paid(api);
	api.onRefund = (body) => {
		const refund = api.refundOnProvider(2, body.reference as Record<string, unknown>);
		return api.json({ ...refund, metadata: { email: "buyer@example.test" } });
	};
	const result = await api.provider.refund(
		id,
		{ totalAmount: sar("2.00"), idempotencyKey: "round16" },
		logs().ctx,
	);
	expect(JSON.stringify(result.raw)).not.toContain("buyer@example.test");
});

it("refuses an invalid Moyasar order ID before the named refund read", async () => {
	const api = moyasarApi();
	await expect(api.provider.fetchRefund("wrong-resource", "unknown", logs().ctx)).rejects.toThrow();
	expect(api.requests).toHaveLength(0);
});

it.skipIf(!hasNodeSqlite)(
	"records a sibling discrepancy by the time SQLite publishes a reconciled release",
	async () => {
		const { DatabaseSync } = await import("node:sqlite");
		const { getMigrations } = await import("better-auth/db/migration");
		const { gccPayments } = await import("../../src/payments/plugin");
		const { admin } = await import("../../src/payments/plugins/admin");
		const { FakeGateway, fakeProvider } = await import("./_harness");
		const db = new DatabaseSync(":memory:");
		try {
			const gateway = new FakeGateway();
			const provider = fakeProvider("fake", gateway);
			const providers = { fake: provider };
			await (
				await getMigrations({
					database: db,
					plugins: [gccPayments({ providers, use: [admin({ isAuthorized: () => true })] })],
				})
			).runMigrations();
			const t = await makeInstance({ auth: { database: db }, gateway, providers });
			const { providerOrderId: id } = await settledCheckout(t);
			const operations = gateway.order(id).operations;
			const a = {
				id: "a",
				kind: "refunded" as const,
				state: "pending" as const,
				currency: "SAR" as const,
				amountMinor: 300,
			};
			operations.push(a, { ...a, id: "b", amountMinor: 200 });
			expect((await post(t, id, "reconcile")).status).toBe(200);
			db.exec(`CREATE TABLE releases (blocked INTEGER);
      CREATE TRIGGER on_release AFTER UPDATE ON gccPaymentOrder
      WHEN OLD.pendingRefundAmountMinor = 500 AND NEW.pendingRefundAmountMinor = 200
      BEGIN INSERT INTO releases VALUES(json_type(NEW.appliedOperations,'$.discrepancy') IS NOT NULL); END;`);
			operations[operations.indexOf(a)] = { ...a, state: "failed", amountMinor: 0 };
			vi.spyOn(provider, "fetchRefund").mockRejectedValueOnce(
				new PaymentProviderError("fake", "unidentified refund", {
					unexplained: { refundMinor: 100 },
				}),
			);
			expect((await post(t, id, "reconcile")).status).toBe(409);
			expect(db.prepare("SELECT blocked FROM releases").all()).toEqual([{ blocked: 1 }]);
		} finally {
			db.close();
		}
	},
);

it("preserves a Tap lookup's failed-list gap when its charge GET still shows the unpaid version", async () => {
	const api = tapApi();
	const { t, id } = await paid(api);
	api.show("charge-initiated-sar");
	const old = await api.provider.client.retrieveCharge(id);
	api.show("charge-captured-sar");
	api.onRefund = (body) => {
		const item = api.refundOnProvider(2, body.reference as Record<string, unknown>);
		item.status = "PENDING";
		return api.json(item);
	};
	expect((await post(t, id, "refund", request)).status).toBe(200);
	const read = api.provider.fetchOrder.bind(api.provider);
	const fetch = vi.spyOn(api.provider, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("tap", "unidentified refund", {
			unexplained: { refundMinor: 300 },
		}),
	);
	expect((await post(t, id, "reconcile")).status).toBe(409);
	const generation = readLedger(row(t).appliedOperations).discrepancy?.generation;
	fetch.mockImplementationOnce(async (...args) => {
		const primary = await read(...args);
		vi.spyOn(api.provider.client, "retrieveCharge").mockResolvedValueOnce(old);
		vi.spyOn(api.provider.client, "listRefunds").mockRejectedValueOnce(
			new TypeError("unavailable"),
		);
		return primary;
	});
	const lookup = vi.spyOn(api.provider, "findRefund");
	const lift = await post(t, id, "resolve-discrepancy", { generation, reason: "checking refund" });
	const searched = await lookup.mock.results[0]?.value;
	expect(searched).toMatchObject({
		status: "inconclusive",
		reason: expect.stringContaining("listing refunds failed"),
	});
	expect([
		searched?.order?.incompleteKind,
		lift.status,
		!!readLedger(row(t).appliedOperations).discrepancy,
	]).toEqual(["gap", 409, true]);
});
