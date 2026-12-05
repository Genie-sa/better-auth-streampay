import { getMigrations } from "better-auth/db/migration";
import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { moneyParseMessage, parseAmount } from "../../src/payments/core/money";
import { gccPayments } from "../../src/payments/plugin";
import { admin as adminPlugin } from "../../src/payments/plugins/admin";
import { readCallbacks } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import {
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../src/payments/plugins/order";
import {
	deferred,
	FakeGateway,
	fakeProvider,
	type Instance,
	makeInstance,
	settledCheckout,
} from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { hasNodeSqlite } from "./_node-sqlite";
import { tapApi } from "./_tap-api";

/** The value, or a thrown error naming what was missing from a fixture. */
function must<T>(value: T | null | undefined, what: string): T {
	if (value === null || value === undefined) throw new Error(`missing ${what}`);
	return value;
}
const sar = (amount: string) => ({ currency: "SAR" as const, amount });
const row = (t: Instance) => t.orderRow() as unknown as OrderRecord;
const ledger = (t: Instance) => readLedger(row(t).appliedOperations);
const admin =
	(t: Instance, id: string) =>
	(route: string, body = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${route}`, { headers: t.adminHeaders, body });
const request = { merchantRefundId: "mine", totalAmount: sar("2.00") };
async function tapOrder() {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: sar("10.50"),
				description: "Order",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "review" })).status).toBe(200);
	api.show("charge-captured-sar");
	const post = admin(t, api.lastId());
	expect((await post("reconcile")).status).toBe(200);
	return { api, t, post };
}

it("books the sibling Tap saw while recovering the original POST inside the adapter", async () => {
	const { api, t, post } = await tapOrder();
	api.onRefund = (body) => {
		api.refundOnProvider(2, body.reference as Record<string, unknown>);
		api.refundOnProvider(3, { merchant: "dashboard" });
		throw new TypeError("response lost after commit");
	};
	expect((await post("refund", request)).status).toBe(200);
	expect(api.requests.filter((r) => r.path === "/v2/refunds")).toHaveLength(1);
	expect(api.requests.some((r) => r.path === "/v2/refunds/list")).toBe(true);
	expect([row(t).refundedAmountMinor, !!row(t).nextReconcileAt]).toSatisfy(
		([booked, due]: [number, boolean]) => booked === 500 || due,
	);
});

it("books the refunded invoice Moyasar read when a new refund is refused", async () => {
	const api = moyasarApi();
	const t = await makeInstance({
		providers: { moyasar: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: sar("10.00"),
				description: "Order",
			}),
		},
	});
	expect((await t.startCheckout({ provider: "moyasar", orderReferenceId: "review" })).status).toBe(
		200,
	);
	const post = admin(t, api.lastId());
	api.show("invoice-paid");
	expect((await post("reconcile")).status).toBe(200);
	api.show("invoice-refunded-partial");
	expect((await post("refund", request)).body.code).toBe("REFUND_LIMIT_REACHED");
	expect([row(t).refundedAmountMinor, !!row(t).nextReconcileAt]).toSatisfy(
		([booked, due]: [number, boolean]) => booked === 300 || due,
	);
});

it.each([
	"grace",
	"expired replay",
] as const)("applies an inconclusive Tap lookup during %s", async (phase) => {
	const { api, t, post } = await tapOrder();
	api.onRefund = () => {
		throw new TypeError("connection closed");
	};
	const lost = await post("refund", request);
	expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	if (phase === "expired replay") t.ageCommands(undefined, 7 * 24 * 3600_000);
	api.refundOnProvider(3, { merchant: "dashboard" });
	const lookup = vi.spyOn(api.provider, "findRefund");
	expect((await post("refund", request)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	expect((await lookup.mock.results[0]?.value)?.order?.refundedAmountMinor).toBe(300);
	expect(api.requests.filter((r) => r.path === "/v2/refunds")).toHaveLength(1);
	expect(row(t).refundedAmountMinor).toBe(300);
});

it("a Tap refund already listed pending beside missing settled money cannot later explain that money", async () => {
	const { api, t, post } = await tapOrder();
	const own = api.refundOnProvider(3);
	own.status = "PENDING";
	const missing = api.refundOnProvider(3);
	let partial = true;
	api.patch((c) => {
		const rows = c.refunds as { refund: Array<Record<string, unknown>> };
		rows.refund = partial
			? rows.refund.map((r) => (r.id === missing.id ? { ...r, id: "re_bad.id" } : r))
			: rows.refund.filter((r) => r.id !== missing.id);
	});
	const list = api.provider.client.listRefunds.bind(api.provider.client);
	vi.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new Error("timeout"))
		.mockImplementation(async (...args) => {
			const page = await list(...args);
			return { ...page, refunds: page.refunds.filter((r) => r.id !== missing.id) };
		});
	expect((await post("reconcile")).status).toBe(200);
	expect([
		row(t).pendingRefundAmountMinor,
		ledger(t).discrepancy?.unexplained?.refunds?.requiredMinor,
	]).toEqual([300, 300]);
	own.status = "REFUNDED";
	partial = false;
	expect((await post("reconcile")).status).toBe(200);
	expect([row(t).refundedAmountMinor, refundableMinor(row(t)), !!ledger(t).discrepancy]).toEqual([
		300,
		450,
		true,
	]);
});

it("keeps an operator-resolvable block when booked plus unexplained exceeds safe integer precision", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = admin(t, id);
	expect((await post("refund", request)).status).toBe(200);
	const provider = must(t.providers.fake, "fake provider");
	vi.spyOn(provider, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "anonymous total", {
			unexplained: { refundMinor: Number.MAX_SAFE_INTEGER },
		}),
	);
	expect((await post("reconcile")).status).toBe(409);
	expect(ledger(t).discrepancy).toBeDefined();
	const lifted = await post("resolve-discrepancy", {
		generation: ledger(t).discrepancy?.generation,
		reason: "confirmed the real refund",
	});
	expect(lifted.status).toBe(200);
});

// Insert each new fact at every position, then recursively choose how many facts land per write.
function permutations<T>(xs: T[]): T[][] {
	if (!xs.length) return [[]];
	const [first, ...rest] = xs as [T, ...T[]];
	return permutations(rest).flatMap((seq) =>
		Array.from({ length: seq.length + 1 }, (_, i) => [...seq.slice(0, i), first, ...seq.slice(i)]),
	);
}
function partitions<T>(xs: T[]): T[][][] {
	if (!xs.length) return [[]];
	return xs.flatMap((_, i) =>
		partitions(xs.slice(i + 1)).map((tail) => [xs.slice(0, i + 1), ...tail]),
	);
}

it("conserves booked callbacks at every boundary with two refund IDs and a reversal", async () => {
	const t = await makeInstance();
	await settledCheckout(t);
	const facts: OrderFact[] = [
		{ kind: "refund", id: "X", state: "pending", currency: "SAR", amountMinor: 2100 },
		{ kind: "refund", id: "X", state: "succeeded", currency: "SAR", amountMinor: 2100 },
		{ kind: "refund", id: "Y", state: "succeeded", currency: "SAR", amountMinor: 1300 },
		{ kind: "voided", id: "V", amountMinor: 8300 },
	];
	let schedules = 0;
	for (const order of permutations(facts))
		for (const batches of partitions(order)) {
			let current = row(t);
			for (const batch of batches) {
				const apply = () =>
					reduceFacts(current, { id: "fake" }, batch, {
						owes: () => true,
						logger: { warn() {} },
						now: new Date(0),
					});
				const prior = readCallbacks(current.callbacks).owed.length;
				current = { ...current, ...apply().patch };
				expect(apply().patch).toBeNull();
				const cbs = readCallbacks(current.callbacks).owed;
				expect(new Set(cbs.map((c) => c.id)).size).toBe(cbs.length);
				for (const [kind, total] of [
					["refunded", current.refundedAmountMinor],
					["voided", current.voidedAmountMinor ?? 0],
				] as const)
					expect(cbs.reduce((s, c) => s + (c.type === kind ? (c.amountMinor ?? 0) : 0), 0)).toBe(
						total,
					);
				for (const c of cbs.slice(prior))
					expect(c.totals).toEqual({
						capturedAmountMinor: 10000,
						refundedAmountMinor: current.refundedAmountMinor,
						voidedAmountMinor: current.voidedAmountMinor ?? 0,
					});
				const parts = [
					current.refundedAmountMinor,
					current.voidedAmountMinor ?? 0,
					current.pendingRefundAmountMinor ?? 0,
					refundableMinor(current),
				];
				expect(Math.min(...parts)).toBeGreaterThanOrEqual(0);
				expect(parts.reduce((s, n) => s + n, 0)).toBe(10000);
			}
			expect([
				current.refundedAmountMinor,
				current.voidedAmountMinor,
				current.pendingRefundAmountMinor,
			]).toEqual([3400, 6600, 0]);
			schedules++;
		}
	expect(schedules).toBe(192);
});

it("a complete earlier Tap prefix cannot explain an as-yet-unbooked different refund", async () => {
	const { api, t, post } = await tapOrder();
	const older = api.refundOnProvider(3),
		missing = api.refundOnProvider(3);
	let partial = true;
	api.patch((c) => {
		const entries = c.refunds as { refund: Array<Record<string, unknown>> };
		entries.refund = partial
			? entries.refund.filter((r) => r.id === missing.id).map((r) => ({ ...r, id: "re_bad.id" }))
			: entries.refund.filter((r) => r.id === older.id);
	});
	vi.spyOn(api.provider.client, "listRefunds")
		.mockRejectedValueOnce(new Error("index unavailable"))
		.mockResolvedValue({ refunds: [], has_more: false });
	expect((await post("reconcile")).status).toBe(200);
	expect(ledger(t).discrepancy?.unexplained?.refunds?.requiredMinor).toBe(300);
	partial = false;
	expect((await post("reconcile")).status).toBe(200);
	expect([row(t).refundedAmountMinor, refundableMinor(row(t)), !!ledger(t).discrepancy]).toEqual([
		300,
		450,
		true,
	]);
});

it("carries a rejected open-refund lookup's sibling evidence and incomplete marker into the block", async () => {
	const { api, t, post } = await tapOrder();
	const req = { ...request, totalAmount: sar("8.00") };
	api.onRefund = (body) => {
		const ref = api.refundOnProvider(8, body.reference as Record<string, unknown>);
		ref.status = "PENDING";
		return api.json(ref);
	};
	expect((await post("refund", req)).status).toBe(200);
	const prior = must([...api.refunds.values()][0], "prior refund");
	const old = await api.provider.fetchOrder(api.lastId(), {
		logger: { info() {}, warn() {}, error() {} },
	});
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
	expect((await post("reconcile")).status).toBe(409);
	expect
		.soft([ledger(t).discrepancy?.refundIds, !!ledger(t).incompleteRead])
		.toEqual([expect.arrayContaining([sibling.id]), true]);
	// Next pass sees a coherent prefix after the failure, before the dashboard refund.
	api.show("charge-captured-sar");
	api.patch((c) => {
		const rows = c.refunds as { refund: Array<Record<string, unknown>> };
		rows.refund = rows.refund.filter((r) => r.id === prior.id);
	});
	vi.mocked(api.provider.client.retrieveRefund).mockRestore();
	expect((await post("reconcile")).status).toBe(200);
	expect([row(t).refundedAmountMinor, !!ledger(t).discrepancy, !!row(t).nextReconcileAt]).toSatisfy(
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
	vi.spyOn(must(t.providers.fake, "fake provider"), "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "unreadable settled ID", {
			unexplained: { refundMinor: 300 },
		}),
	);
	const retry = await t.startCheckout({ orderReferenceId: "bound" });
	expect(retry.status).toBe(409);
	expect(ledger(t).discrepancy?.unexplained?.refunds?.requiredMinor).toBe(300);
});

it("checks an ordinary list-only Tap refund before replaying a request that never landed", async () => {
	const { api, t, post } = await tapOrder();
	const req = { ...request, totalAmount: sar("8.00") };
	api.onRefund = () => {
		throw new TypeError("connection dropped");
	};
	expect((await post("refund", req)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.ageCommands();
	api.refundOnProvider(3, { merchant: "dashboard" });
	api.patch((charge) => {
		delete charge.refunds;
	});
	// The filtered list returns the dashboard row. Model the provider refusing an excessive refund.
	api.onRefund = () =>
		api.json({ errors: [{ code: "9997", description: "insufficient balance" }] }, 400);
	const before = api.requests.filter((r) => r.path === "/v2/refunds").length;
	await post("refund", req);
	expect([
		row(t).refundedAmountMinor,
		api.requests.filter((r) => r.path === "/v2/refunds").length - before,
	]).toEqual([300, 0]);
});

it("records a typed discrepancy encountered mapping a Tap lookup order", async () => {
	const { api, t, post } = await tapOrder();
	let key: Record<string, unknown> = {};
	api.onRefund = (body) => {
		key = body.reference as Record<string, unknown>;
		throw new TypeError("dropped");
	};
	expect((await post("refund", request)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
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
	const error = await api.provider
		.fetchOrder(api.lastId(), { logger: { info() {}, warn() {}, error() {} } })
		.catch((e) => e);
	expect(error).toBeInstanceOf(PaymentProviderError);
	expect(error.unexplained.refundMinor).toBe(1100);
	const lookup = vi.spyOn(api.provider, "findRefund");
	const reply = await post("refund", request);
	// Adapted to round 14 (adapter important 6): the lookup throws the typed discrepancy its order
	// mapping raised, as `fetchOrder` does, instead of resolving without it.
	const seen = await (lookup.mock.results[0]?.value as Promise<unknown>).catch((e: unknown) => e);
	expect(seen).toMatchObject({ discrepancy: true });
	expect({
		code: reply.body.code,
		held: ledger(t).discrepancy?.unexplained?.refunds?.unexplainedMinor,
	}).toMatchObject({ held: 1100 });
});

it.skipIf(!hasNodeSqlite)(
	"SQLite keeps a larger anonymous hold raised during a stale operator read",
	async () => {
		const { DatabaseSync } = await import("node:sqlite");
		const database = new DatabaseSync(":memory:");
		try {
			const gateway = new FakeGateway();
			const provider = fakeProvider("fake", gateway);
			const providers = { fake: provider };
			await (
				await getMigrations({
					database,
					plugins: [gccPayments({ providers, use: [adminPlugin({ isAuthorized: () => true })] })],
				})
			).runMigrations();
			const t = await makeInstance({ auth: { database }, gateway, providers });
			const { providerOrderId: id } = await settledCheckout(t);
			const post = admin(t, id);
			const read = async () => {
				const order = await (await t.context()).context.adapter.findOne<OrderRecord>({
					model: "gccPaymentOrder",
					where: [{ field: "providerOrderId", value: id }],
				});
				if (!order) throw new Error("missing order");
				return readLedger(order.appliedOperations);
			};
			gateway.snapshotOverrides.push((s) => ({
				...s,
				refundedAmountMinor: 200,
				incomplete: "missing details",
			}));
			await post("reconcile");
			const generation = (await read()).discrepancy?.generation;
			const started = deferred(),
				resume = deferred();
			const original = provider.fetchOrder.bind(provider);
			vi.spyOn(provider, "fetchOrder").mockImplementationOnce(async (...args) => {
				const result = await original(...args);
				started.resolve();
				await resume.promise;
				return result;
			});
			const late = post("resolve-discrepancy", { generation, reason: "reviewed initial amount" });
			await started.promise;
			try {
				gateway.snapshotOverrides.push((s) => ({
					...s,
					refundedAmountMinor: 400,
					incomplete: "second amount",
				}));
				expect((await post("reconcile")).status).toBe(200);
			} finally {
				resume.resolve();
			}
			const result = await late;
			expect([result.status, result.body.code]).toEqual([409, "DISCREPANCY_CHANGED"]);
			const final = await read();
			expect(final.discrepancy?.generation).not.toBe(generation);
			expect(final.discrepancy?.unexplained?.refunds?.requiredMinor).toBe(400);
			expect(final.discrepancyResolutions ?? []).toHaveLength(0);
		} finally {
			database.close();
		}
	},
);

it.each([
	"absent",
	"inconclusive",
] as const)("books a %s lookup's complete order before an eligible refund replay", async (status) => {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		capabilities: { replayableRefundWindowMs: 86400000 },
	});
	const t = await makeInstance({ gateway, providers: { fake: provider } });
	const { providerOrderId: id } = await settledCheckout(t);
	const post = admin(t, id);
	gateway.refundMode = "dropped";
	expect((await post("refund", request)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.ageCommands();
	gateway.order(id).operations.push({
		id: "dashboard",
		kind: "refunded",
		currency: "SAR",
		state: "succeeded",
		amountMinor: 300,
	});
	vi.spyOn(provider, "findRefund").mockImplementation(async () => ({
		status,
		reason: "unmatched",
		order: gateway.snapshot(id),
	}));
	gateway.refundMode = "succeeded";
	expect((await post("refund", request)).status).toBe(200);
	expect(row(t).refundedAmountMinor).toBe(500);
	expect(ledger(t).incompleteRead).toBeUndefined();
});

it("can resolve a held Tap order after all refund details are healthy beyond the per-pass read cap", async () => {
	const { api, t, post } = await tapOrder();
	for (let i = 0; i < 26; i++) {
		const item = api.refundOnProvider(0.1);
		delete item.live_mode;
	}
	let first = true;
	api.patch((c) => {
		if (first) {
			const rows = c.refunds as { refund: Array<Record<string, unknown>> };
			rows.refund = [{ ...rows.refund[0], id: "re_bad.id" }];
		}
		// Changed in the F11-1 fix (live round 11): the healthy charge embeds its 26 refunds, as Tap's
		// does, and that corroborates the settled rows. Before, the charge embedded none here; 26
		// uncorroborated settled rows would now need 26 reads, past the per-pass cap of 25.
	});
	vi.spyOn(api.provider.client, "listRefunds").mockRejectedValueOnce(new Error("unavailable"));
	expect((await post("reconcile")).status).toBe(200);
	expect(ledger(t).discrepancy?.unexplained?.refunds?.requiredMinor).toBe(10);
	first = false;
	const checked = await api.provider.fetchOrder(api.lastId(), {
		logger: { info() {}, warn() {}, error() {} },
	});
	// Round 14 (decision 3): settled rows naming this charge need no read of their own, whatever
	// mode they state, once the pass corroborates them (F11-1: here the charge's entries), so the
	// healthy order reads completely in one pass: all 26 refunds.
	expect(checked.incomplete).toBeUndefined();
	expect(checked.refundedAmountMinor).toBe(260);
	const lift = await post("resolve-discrepancy", {
		generation: ledger(t).discrepancy?.generation,
		reason: "verified the 26 dashboard refunds",
	});
	expect([
		lift.status,
		lift.body.code,
		row(t).refundedAmountMinor,
		!!ledger(t).discrepancy,
	]).toEqual([200, undefined, 260, false]);
});

it("keeps discovery when a detail settles an open refund beside an inconclusive lookup without an order", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = admin(t, id);
	t.gateway.refundMode = "pending";
	expect((await post("refund", request)).status).toBe(200);
	const provider = must(t.providers.fake, "fake provider");
	const old = t.gateway.snapshot(id);
	const op = must(
		t.gateway.order(id).operations.find((o) => o.kind === "refunded"),
		"refund operation",
	);
	op.state = "succeeded";
	vi.spyOn(provider, "fetchOrder").mockResolvedValueOnce(old);
	const find = vi
		.spyOn(provider, "findRefund")
		.mockResolvedValue({ status: "inconclusive", reason: "could not return a complete search" });
	expect((await post("reconcile")).status).toBe(200);
	expect(find).toHaveBeenCalled();
	expect(row(t).refundedAmountMinor).toBe(200);
	expect([!!ledger(t).incompleteRead, !!row(t).nextReconcileAt]).toEqual([true, true]);
});

it("preserves a checked lookup order when the adapter's separate match fails validation", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = admin(t, id);
	t.gateway.refundMode = "dropped";
	await post("refund", request);
	t.gateway.order(id).operations.push({
		kind: "refunded",
		id: "sibling",
		state: "succeeded",
		currency: "SAR",
		amountMinor: 300,
	});
	const provider = must(t.providers.fake, "fake provider");
	vi.spyOn(provider, "findRefund").mockResolvedValue({
		status: "found",
		order: t.gateway.snapshot(id),
		operation: {
			kind: "refunded",
			id: "invalid",
			state: "succeeded",
			currency: "SAR",
			amountMinor: -1,
		},
	});
	const { findRefundByIdentity } = await import("../../src/payments/plugins/money-command");
	const checked = await findRefundByIdentity(
		await t.context(),
		provider,
		{
			providerOrderId: id,
			requestKey: "mine",
			reference: "mine",
			amountMinor: 200,
			currency: "SAR",
		},
		row(t),
	);
	expect.soft(checked.snapshot?.refundedAmountMinor).toBe(300);
	const retry = await post("refund", request);
	expect(retry.status).toBe(409);
	expect(row(t).refundedAmountMinor).toBe(300);
});

// ---------------------------------------------------------------------------------------------
// Live sandbox round 10, F10-2: an amount the API refuses is never echoed back.

it("refuses a malformed amount without quoting it", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = admin(t, id);
	for (const amount of ["9.9.9e981bdc", "1.23456", "99999999999999999999.99"]) {
		const res = await post("refund", { totalAmount: { amount, currency: "SAR" } });
		expect(res.status, amount).toBe(400);
		expect(JSON.stringify(res.body), amount).not.toContain(amount);
	}
	for (const [money, code] of [
		[{ amount: "secret-token-1", currency: "SAR" }, "INVALID_FORMAT"],
		[{ amount: "1.234", currency: "SAR" }, "TOO_MANY_DECIMALS"],
		[{ amount: "99999999999999999999.99", currency: "SAR" }, "AMOUNT_TOO_LARGE"],
		[{ amount: "1.00", currency: "https://private.example/x" }, "UNKNOWN_CURRENCY"],
	] as const) {
		const error = (() => {
			try {
				parseAmount(money);
				return undefined;
			} catch (caught) {
				return caught as Error;
			}
		})();
		expect(error?.message).toBe(moneyParseMessage(code));
		expect(error?.message).not.toContain(money.amount);
		expect(error?.message).not.toContain("private.example");
	}
});

// ---------------------------------------------------------------------------------------------
// Neon round 13, item 1: an operator decision on a refund judged only against the open request and
// the booked money, never a disputed success kept only on the block (no resolveRefund deadlock).

it("resolves a refund whose disputed detail success is kept only on the block, then lifts", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	const post = admin(t, id);
	const ops = t.gateway.order(id).operations;
	ops.push({
		id: "other",
		kind: "refunded",
		amountMinor: 6000,
		currency: "SAR",
		state: "succeeded",
	});
	expect((await post("reconcile")).status).toBe(200);
	expect(row(t).refundedAmountMinor).toBe(6000);
	// A rejected read: re_1 listed pending at 5,000 and its detail succeeded at 8,000 (6,000 + 8,000
	// is more than the 10,000 capture). Nothing is booked for re_1.
	t.gateway.fetchFailure = new PaymentProviderError("fake", "refunds exceed capture", {
		discrepancy: true,
		refundIds: ["re_1"],
		evidence: [
			{
				source: "list",
				operation: {
					id: "re_1",
					kind: "refunded",
					amountMinor: 5000,
					currency: "SAR",
					state: "pending",
				},
			},
			{
				source: "detail",
				operation: {
					id: "re_1",
					kind: "refunded",
					amountMinor: 8000,
					currency: "SAR",
					state: "succeeded",
				},
			},
		],
	});
	await post("reconcile");
	t.gateway.fetchFailure = null;
	const generation = must(ledger(t).discrepancy, "block").generation;
	expect(row(t).refundedAmountMinor).toBe(6000);
	// Support confirms re_1 settled for 3,000, final; the provider now shows it.
	ops.push({
		id: "re_1",
		kind: "refunded",
		amountMinor: 3000,
		currency: "SAR",
		state: "succeeded",
	});
	const decided = await post("resolve-refund", { refundId: "re_1", settledAmount: sar("30.00") });
	// Judged against the open request and the booked money only: 3,000 settled, nothing booked to
	// release, and the decision is held on the block for the clearing write.
	expect([decided.status, decided.body.code]).toEqual([200, undefined]);
	expect(decided.body).toMatchObject({ settledAmountMinor: 3000, releasedAmountMinor: 0 });
	expect(ledger(t).discrepancy?.refundEvidence?.re_1).toMatchObject({ finalSettled: 3000 });
	const lifted = await post("resolve-discrepancy", {
		generation,
		reason: "support confirmed re_1 final at 30.00",
	});
	expect([lifted.status, lifted.body.outcome]).toEqual([200, "lifted"]);
	expect(ledger(t).discrepancy).toBeUndefined();
	expect([row(t).refundedAmountMinor, refundableMinor(row(t))]).toEqual([9000, 1000]);
});
