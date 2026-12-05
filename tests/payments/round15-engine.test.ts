import { expect, it, vi } from "vitest";
import { PaymentProviderError, withObservedOrder } from "../../src/payments/core/errors";
import { readCallbacks } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import {
	DISCOVERY_CONFIRM_MS,
	type OrderFact,
	type OrderRecord,
	reduceFacts,
	refundableMinor,
} from "../../src/payments/plugins/order";
import { type Instance, makeInstance, settledCheckout } from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { hasNodeSqlite } from "./_node-sqlite";
import { tapApi } from "./_tap-api";
import { chargeFixture, logs, refundFixture } from "./providers/tap/helpers";

/** The value, or a thrown error naming what was missing from a fixture (lint: no `!`). */
function must<T>(value: T | null | undefined, what: string): T {
	if (value === null || value === undefined) throw new Error(`missing ${what}`);
	return value;
}
const sar = (amount: string) => ({ currency: "SAR" as const, amount });
const row = (t: Instance) => t.orderRow() as unknown as OrderRecord;
const post = (t: Instance, id: string, route: string, body = {}) =>
	t.http("POST", `/gcc-payments/admin/orders/${id}/${route}`, { headers: t.adminHeaders, body });
const req = { merchantRefundId: "own", totalAmount: sar("2.00") };

async function start(api: ReturnType<typeof moyasarApi> | ReturnType<typeof tapApi>, paid = true) {
	const provider = api.provider.id;
	const t = await makeInstance({
		providers: { [provider]: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: sar(provider === "tap" ? "10.50" : "10.00"),
				description: "Order",
				customer: { name: "Sara Ahmed", email: "buyer@test.com" },
			}),
		},
	});
	expect((await t.startCheckout({ provider, orderReferenceId: "review15" })).status).toBe(200);
	const id = api.lastId();
	if (paid) {
		api.show(provider === "tap" ? "charge-captured-sar" : "invoice-paid");
		expect((await post(t, id, "reconcile")).status).toBe(200);
	}
	return { t, id };
}

it("books the dashboard void that proved a lost Moyasar refund failed", async () => {
	const api = moyasarApi();
	const { t, id } = await start(api);
	api.onRefund = (paymentId) => {
		api.patch((invoice) => {
			invoice.status = "voided";
			for (const p of invoice.payments as Array<Record<string, unknown>>)
				if (p.id === paymentId) p.status = "voided";
		});
		throw new TypeError("response lost");
	};
	const res = await post(t, id, "refund", req);
	expect(res.body.state).toBe("failed");
	expect([row(t).voidedAmountMinor, refundableMinor(row(t)), !!row(t).nextReconcileAt]).toEqual([
		1000,
		0,
		expect.any(Boolean),
	]);
});

it("records payment that won the race when Moyasar checks a cancel timeout", async () => {
	const api = moyasarApi();
	const { t, id } = await start(api, false);
	vi.spyOn(api.provider.client, "cancelInvoice").mockImplementationOnce(async () => {
		api.show("invoice-paid");
		throw new TypeError("response lost");
	});
	const res = await post(t, id, "cancel");
	expect([200, 409]).toContain(res.status);
	expect(row(t).capturedAmountMinor).toBe(1000);
});

it("suspends a Tap replay when the fresh order still shows missing refunds", async () => {
	const api = tapApi();
	const { t, id } = await start(api);
	const body = { ...req, totalAmount: sar("8.00") };
	api.onRefund = () => {
		throw new TypeError("dropped");
	};
	expect((await post(t, id, "refund", body)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.ageCommands();
	api.refundOnProvider(4, { merchant: "dashboard" });
	api.patch((c) => {
		c.refunds = {
			summary: { charge_amount: 10.5, refund_amount: 4, refunded_count: 1, remaing_amount: 6.5 },
		};
	});
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	api.onRefund = () =>
		api.json({ errors: [{ code: "9997", description: "insufficient balance" }] }, 400);
	const count = () => api.requests.filter((r) => r.path === "/v2/refunds").length;
	const before = count();
	await post(t, id, "refund", body);
	expect(readLedger(row(t).appliedOperations).incompleteRead).toBeDefined();
	expect(count() - before).toBe(0);
});

it("uses changed rows on a stable Tap head page when classifying completeness", async () => {
	const api = tapApi();
	const { provider } = api;
	const charge = chargeFixture("charge-captured-sar");
	const template = refundFixture("refund-get-sar");
	const a = { ...template, id: "re_first", status: "PENDING", amount: 2 };
	const b = { ...template, id: "re_last", status: "REFUNDED", amount: 2 };
	charge.refunds = { refund: [{ ...a }] };
	const fillers = Array.from({ length: 49 }, (_, i) => ({
		...a,
		id: `re_fill_${i}`,
		status: "FAILED",
	}));
	let after = false;
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(charge);
	vi.spyOn(provider.client, "listRefunds").mockImplementation(async ({ starting_after }) => {
		if (starting_after) {
			after = true;
			return { refunds: [b], has_more: false };
		}
		return {
			refunds: [{ ...a, status: after ? "REFUNDED" : "PENDING" }, ...fillers],
			has_more: true,
		};
	});
	const remote = await provider.fetchOrder(charge.id, logs().ctx);
	expect(remote.refundedAmountMinor === 400 || !!remote.incomplete).toBe(true);
});

it("books the fresh named order carried by a lookup transport exception", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	t.gateway.refundMode = "dropped";
	await post(t, id, "refund", req);
	t.gateway.order(id).operations.push({
		kind: "refunded",
		id: "dashboard",
		state: "succeeded",
		currency: "SAR",
		amountMinor: 300,
	});
	const provider = must(t.providers.fake, "fake provider");
	const error = withObservedOrder("fake", new TypeError("transport"), t.gateway.snapshot(id));
	vi.spyOn(provider, "findRefund").mockRejectedValue(error);
	expect((await post(t, id, "refund", req)).body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	expect(row(t).refundedAmountMinor).toBe(300);
});

it("preserves 502 for a wrapped reconcile transport error", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	vi.spyOn(must(t.providers.fake, "fake provider"), "fetchOrder").mockRejectedValueOnce(
		withObservedOrder("fake", new TypeError("transport"), t.gateway.snapshot(id)),
	);
	const res = await post(t, id, "reconcile");
	expect([res.status, res.body.code]).toEqual([502, "RECONCILE_FAILED"]);
});

it("ends discovery after a recovered ordinary Tap refund and two spaced complete reads", async () => {
	const api = tapApi();
	const { t, id } = await start(api);
	api.onRefund = (body) => {
		api.refundOnProvider(2, body.reference as Record<string, unknown>);
		api.refundOnProvider(3, { merchant: "dashboard" });
		throw new TypeError("committed");
	};
	expect((await post(t, id, "refund", req)).status).toBe(200);
	expect(row(t).refundedAmountMinor).toBe(500);
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		expect((await post(t, id, "reconcile")).status).toBe(200);
		expect(readLedger(row(t).appliedOperations).incompleteRead?.confirmedAt).toBeTruthy();
		vi.setSystemTime(Date.now() + DISCOVERY_CONFIRM_MS + 1);
		expect((await post(t, id, "reconcile")).status).toBe(200);
		expect(readLedger(row(t).appliedOperations).incompleteRead).toBeUndefined();
		expect(row(t).nextReconcileAt).toBeFalsy();
	} finally {
		vi.useRealTimers();
	}
});

it("checks signed callback totals across all fact orders and commit boundaries", async () => {
	const t = await makeInstance();
	await settledCheckout(t);
	const initial = row(t);
	const facts: OrderFact[] = [
		{ kind: "refund", id: "one", state: "pending", currency: "SAR", amountMinor: 1300 },
		{ kind: "refund", id: "one", state: "succeeded", currency: "SAR", amountMinor: 1300 },
		{ kind: "refund", id: "two", state: "succeeded", currency: "SAR", amountMinor: 201 },
		{ kind: "voided", id: "reversal", amountMinor: 9500 },
		{ kind: "refund", id: "two", state: "succeeded", currency: "SAR", amountMinor: 201 },
	];
	let count = 0;
	// Enumerate in mixed radix. Each digit selects one of the remaining observations.
	for (let rank = 0; rank < 120; rank++) {
		let digits = rank;
		const left = [...facts],
			sorted: OrderFact[] = [];
		while (left.length) {
			const n = left.length;
			sorted.push(...left.splice(digits % n, 1));
			digits = Math.floor(digits / n);
		}
		for (let mask = 0; mask < 16; mask++) {
			let current = initial,
				batch: OrderFact[] = [];
			for (const [i, fact] of sorted.entries()) {
				batch.push(fact);
				if (i < 4 && !(mask & (1 << i))) continue;
				const apply = () =>
					reduceFacts(current, { id: "fake" }, batch, {
						owes: () => true,
						logger: { warn() {} },
						now: new Date(0),
					});
				current = { ...current, ...apply().patch };
				expect(apply().patch).toBeNull();
				const callbacks = readCallbacks(current.callbacks).owed;
				expect(new Set(callbacks.map((c) => c.id)).size).toBe(callbacks.length);
				for (const [kind, amount] of [
					["refunded", current.refundedAmountMinor],
					["voided", current.voidedAmountMinor ?? 0],
				] as const) {
					expect(
						callbacks.reduce((s, c) => s + (c.type === kind ? (c.amountMinor ?? 0) : 0), 0),
					).toBe(amount);
				}
				const amounts = [
					current.refundedAmountMinor,
					current.voidedAmountMinor ?? 0,
					current.pendingRefundAmountMinor ?? 0,
					refundableMinor(current),
				];
				expect(Math.min(...amounts)).toBeGreaterThanOrEqual(0);
				expect(amounts.reduce((a, b) => a + b, 0)).toBe(10000);
				batch = [];
			}
			expect([current.refundedAmountMinor, current.voidedAmountMinor]).toEqual([1501, 8499]);
			count++;
		}
	}
	expect(count).toBe(1920);
}, 60_000);

it("retains the four refunds on a same-key Tap checkout replay despite a lagging verification", async () => {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: sar("10.50"),
				description: "Order",
				customer: { name: "Sara Ahmed", email: "buyer@test.com" },
			}),
		},
	});
	const body = { provider: "tap", orderReferenceId: "review15" };
	api.createFailure = "lost";
	expect((await t.startCheckout(body)).status).toBeGreaterThanOrEqual(500);
	t.lapseClaim();
	api.show("charge-partially-refunded-sar");
	vi.spyOn(api.provider.client, "listCharges").mockRejectedValue(new TypeError("list down"));
	const read = api.provider.client.retrieveCharge.bind(api.provider.client);
	vi.spyOn(api.provider.client, "retrieveCharge").mockImplementationOnce(async (...args) => {
		api.show("charge-captured-sar");
		return read(...args);
	});
	expect((await t.startCheckout(body)).status).toBe(200);
	expect(api.requests.filter((r) => r.path === "/v2/charges")).toHaveLength(2);
	expect([
		row(t).capturedAmountMinor,
		row(t).refundedAmountMinor,
		!!row(t).nextReconcileAt,
	]).toEqual([1050, 750, expect.any(Boolean)]);
});

it("retains the successful refund read while routing a signed Tap webhook", async () => {
	const api = tapApi();
	const { t } = await start(api);
	api.refundOnProvider(2);
	api.patch((charge) => {
		delete charge.refunds;
	});
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	const read = api.provider.client.retrieveRefund.bind(api.provider.client);
	vi.spyOn(api.provider.client, "retrieveRefund")
		.mockImplementationOnce(read)
		.mockImplementation(async (...args) => ({
			...(await read(...args)),
			status: "PENDING",
		}));
	const res = await t.http("POST", "/gcc-payments/webhooks/tap", api.webhook("refund-sar"));
	expect(res.status).toBe(200);
	expect([row(t).refundedAmountMinor, row(t).pendingRefundAmountMinor]).toEqual([200, 0]);
});

it("lets an operator lift after every one of 26 list-only pending Tap refunds has a healthy detail", async () => {
	const api = tapApi();
	const { t, id } = await start(api);
	for (let i = 0; i < 26; i++) api.refundOnProvider(0.1).status = "PENDING";
	api.patch((c) => {
		delete c.refunds;
	});
	vi.spyOn(api.provider, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("tap", "one unreadable refund", { unexplained: { refundMinor: 10 } }),
	);
	expect((await post(t, id, "reconcile")).status).toBe(409);
	for (let i = 0; i < 2; i++) expect((await post(t, id, "reconcile")).status).toBe(200);
	expect(row(t).pendingRefundAmountMinor).toBe(260);
	const generation = readLedger(row(t).appliedOperations).discrepancy?.generation;
	const lift = await post(t, id, "resolve-discrepancy", {
		generation,
		reason: "all 26 pending refunds checked",
	});
	expect([lift.status, lift.body.code]).toEqual([200, undefined]);
});

it.skipIf(!hasNodeSqlite)(
	"commits the block by the time SQLite publishes a refusal releasing the command",
	async () => {
		const { DatabaseSync } = await import("node:sqlite");
		const { getMigrations } = await import("better-auth/db/migration");
		const { gccPayments } = await import("../../src/payments/plugin");
		const { admin } = await import("../../src/payments/plugins/admin");
		const { FakeGateway, fakeProvider } = await import("./_harness");
		const db = new DatabaseSync(":memory:");
		try {
			const gateway = new FakeGateway(),
				provider = fakeProvider("fake", gateway);
			const providers = { fake: provider };
			await (
				await getMigrations({
					database: db,
					plugins: [gccPayments({ providers, use: [admin({ isAuthorized: () => true })] })],
				})
			).runMigrations();
			const t = await makeInstance({ auth: { database: db }, gateway, providers });
			const { providerOrderId: id } = await settledCheckout(t);
			db.exec(`CREATE TABLE releaseAudit(blocked INTEGER);
      CREATE TRIGGER inspectRelease AFTER UPDATE OF moneyCommands ON gccPaymentOrder
      WHEN OLD.moneyCommands IS NOT NULL AND NEW.moneyCommands IS NULL
      BEGIN INSERT INTO releaseAudit VALUES(json_type(NEW.appliedOperations,'$.discrepancy') IS NOT NULL); END;`);
			vi.spyOn(provider, "refund").mockRejectedValueOnce(
				new PaymentProviderError("fake", "refused", {
					rejected: true,
					order: { ...gateway.snapshot(id), refundedAmountMinor: 9000 },
				}),
			);
			await post(t, id, "refund", req);
			const saved = db.prepare("SELECT appliedOperations FROM gccPaymentOrder").get();
			expect(readLedger(String(saved?.appliedOperations)).discrepancy).toBeDefined();
			expect(db.prepare("SELECT blocked FROM releaseAudit").all()).toEqual([{ blocked: 1 }]);
		} finally {
			db.close();
		}
	},
);

it("strips covered names while protecting both unexplained parts through rereads", async () => {
	const t = await makeInstance();
	const { providerOrderId: id } = await settledCheckout(t);
	t.gateway.order(id).operations.push({
		kind: "refunded",
		id: "dashboard",
		state: "succeeded",
		currency: "SAR",
		amountMinor: 300,
	});
	vi.spyOn(must(t.providers.fake, "fake provider"), "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("fake", "mixed", {
			refundIds: ["dashboard"],
			unexplained: { refundMinor: 100, voidMinor: 150 },
		}),
	);
	expect((await post(t, id, "reconcile")).status).toBe(409);
	for (let pass = 0; pass < 3; pass++) {
		expect((await post(t, id, "reconcile")).status).toBe(200);
		const block = readLedger(row(t).appliedOperations).discrepancy;
		expect(block?.refundIds ?? []).toEqual([]);
		expect([
			block?.unexplained?.refunds?.unexplainedMinor,
			block?.unexplained?.voids?.unexplainedMinor,
		]).toEqual([100, 150]);
	}
	const generation = readLedger(row(t).appliedOperations).discrepancy?.generation;
	expect(
		(await post(t, id, "resolve-discrepancy", { generation, reason: "both checked" })).status,
	).toBe(200);
	expect(readLedger(row(t).appliedOperations).discrepancy).toBeUndefined();
});

it("keeps a hold when the operator pass itself detects missing refunds after its primary read", async () => {
	const api = tapApi();
	const { t, id } = await start(api);
	api.onRefund = (body) => {
		const item = api.refundOnProvider(2, body.reference as Record<string, unknown>);
		item.status = "PENDING";
		return api.json(item);
	};
	expect((await post(t, id, "refund", req)).status).toBe(200);
	const read = api.provider.fetchOrder.bind(api.provider);
	const fetch = vi.spyOn(api.provider, "fetchOrder").mockRejectedValueOnce(
		new PaymentProviderError("tap", "one unreadable refund", {
			unexplained: { refundMinor: 300 },
		}),
	);
	expect((await post(t, id, "reconcile")).status).toBe(409);
	const generation = readLedger(row(t).appliedOperations).discrepancy?.generation;
	fetch.mockImplementationOnce(async (...args) => {
		const primary = await read(...args);
		api.patch((c) => {
			const refunds = c.refunds as Record<string, unknown>;
			refunds.summary = {
				charge_amount: 10.5,
				refund_amount: 3,
				refunded_count: 1,
				remaing_amount: 7.5,
			};
		});
		return primary;
	});
	const lookup = vi.spyOn(api.provider, "findRefund");
	const lift = await post(t, id, "resolve-discrepancy", { generation, reason: "checking" });
	const auxiliary = await lookup.mock.results[0]?.value;
	expect(auxiliary?.order?.incomplete).toMatch(/refund summary reports more/);
	expect([lift.status, !!readLedger(row(t).appliedOperations).discrepancy]).toEqual([409, true]);
});

it("books a different-amount dashboard refund seen by Moyasar timeout recovery without attributing it to this command", async () => {
	const api = moyasarApi();
	const { t, id } = await start(api);
	api.onRefund = () => {
		api.refundOnProvider(300);
		throw new TypeError("timeout");
	};
	const res = await post(t, id, "refund", req);
	expect(res.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	expect(row(t).refundedAmountMinor).toBe(300);
});
