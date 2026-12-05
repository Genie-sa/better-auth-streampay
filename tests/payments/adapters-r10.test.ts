import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	discrepancyIds,
	PaymentProviderError,
	rejectedBeforeDispatch,
} from "../../src/payments/core/errors";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readLedger } from "../../src/payments/plugins/ledger";
import { requestProviderJson, validationCause } from "../../src/payments/providers/http";
import {
	fromMoyasarInvoice,
	moyasarPaymentMoney,
	selectSettledPayment,
} from "../../src/payments/providers/moyasar/adapter";
import type { MoyasarWebhook } from "../../src/payments/providers/moyasar/types";
import { ensureMoyasarWebhook } from "../../src/payments/providers/moyasar/webhook";
import { fromTapCharge } from "../../src/payments/providers/tap/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { makeInstance, settledCheckout } from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { tapApi } from "./_tap-api";
import {
	apiBody,
	invoiceFixture,
	paymentFixture,
	silentContext,
} from "./providers/moyasar/helpers";
import type { FakeRoute } from "./providers/tap/helpers";
import {
	chargeFixture,
	fakeFetch,
	fixture,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
} from "./providers/tap/helpers";

const captured = () => chargeFixture("charge-captured-sar");
const refund = () => refundFixture("refund-get-sar");
const ctx = silentContext();
const empty = { refunds: [], has_more: false };
const listPath = "/v2/refunds/list";

async function snapshot(
	charge: ReturnType<typeof captured>,
	rows: FakeRoute[],
	context = silentContext(),
) {
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		...rows,
	]);
	const provider = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: routes.fetch },
		{ sleep: async () => {} },
	);
	return provider.fetchOrder(charge.id, context);
}

it.each([
	"empty-200",
	"empty-1251",
	"embedded-only-1251",
	"list-only",
	"both",
])("complete common read: %s", async (kind) => {
	const charge = captured(),
		row = refund();
	const hasEntry = kind.startsWith("embedded") || kind === "both";
	if (hasEntry)
		charge.refunds = {
			refund: [{ id: row.id, currency: row.currency, amount: row.amount, status: row.status }],
		};
	else delete charge.refunds;
	const hasList = kind === "list-only" || kind === "both";
	const noMatches = kind.endsWith("1251");
	const state = await snapshot(charge, [
		{
			method: "POST",
			path: listPath,
			status: noMatches ? 400 : 200,
			body: noMatches
				? fixture("error-1251-refunds-not-found")
				: { refunds: hasList ? [row] : [], has_more: false },
		},
		// Changed in the F11-1 fix (live round 11): a settled listed row the charge does not embed is
		// booked only from its own read, so the list-only case now reads it once.
		...(kind === "list-only"
			? [{ method: "GET" as const, path: `/v2/refunds/${row.id}`, body: row }]
			: []),
	]);
	expect(state.incomplete).toBeUndefined();
	expect(state.refundedAmountMinor).toBe(hasEntry || hasList ? 200 : 0);
});

it("reconciles a refund that completed between the charge read and the list read", async () => {
	const charge = captured(),
		row = refund();
	charge.refunds = { refund: [{ ...row, status: "PENDING" }] };
	const state = await snapshot(charge, [
		{ method: "POST", path: listPath, body: { refunds: [row], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${row.id}`, body: row },
	]);
	expect(state.refundedAmountMinor).toBe(200);
});

it("retains the block when a previously observed excessive refund drops out of the list", async () => {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Receipt",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	const started = await t.http("POST", "/gcc-payments/checkout", {
		headers: t.user,
		body: { provider: "tap", orderReferenceId: "r10-visibility" },
	});
	expect(started.status).toBe(200);
	api.show("charge-captured-sar");
	const reconcile = () =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/reconcile`, {
			headers: t.adminHeaders,
			body: {},
		});
	const block = () => readLedger(String(t.orderRow().appliedOperations)).discrepancy;
	await reconcile();
	const row = api.refundOnProvider(11);
	api.patch((charge) => {
		delete charge.refunds;
	});
	await reconcile();
	expect(block()?.reason).toMatch(/exceed/i);
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue(empty);
	expect((await api.provider.fetchRefund(api.lastId(), String(row.id), ctx)).amountMinor).toBe(
		1100,
	);
	await reconcile();
	expect(block()).toBeDefined();
});

// Rewritten in round 15 (engine important 8), and again in round 19 (adapter important 3 and residual
// r3): a new list-only pending row the charge does not embed is no longer booked on the list's word.
// It could reserve refundable money for a refund Tap does not have, so it is read on its own first;
// the failed read leaves it out, and the snapshot is a gap so the next pass reads it again.
it("reads a new list-only pending refund on its own and leaves it out as a gap when that read fails", async () => {
	const charge = captured(),
		row = refund();
	delete charge.refunds;
	const state = await snapshot(charge, [
		{
			method: "POST",
			path: listPath,
			body: { refunds: [{ ...row, status: "PENDING" }], has_more: false },
		},
		{ method: "GET", path: `/v2/refunds/${row.id}`, status: 503, body: {} },
	]);
	expect(state.operations?.some((op) => op.id === row.id)).toBe(false);
	expect(state.incompleteKind).toBe("gap");
});

it("does not raise a money discrepancy for two copies explicitly belonging to another charge", () => {
	const charge = captured(),
		row = { ...refund(), charge_id: "chg_elsewhere" };
	charge.refunds = { refund: [row, row] };
	try {
		expect(fromTapCharge(charge).incomplete).toBeTruthy();
	} catch (error) {
		expect(error).toMatchObject({ discrepancy: false });
	}
});

it("books the confirmed refund despite the embedded copy's wrong currency", async () => {
	const charge = captured(),
		row = refund();
	charge.refunds = { refund: [{ ...row, currency: "KWD", amount: 1 }] };
	const state = await snapshot(charge, [
		{ method: "POST", path: listPath, body: { refunds: [row], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${row.id}`, body: row },
	]);
	expect(state.refundedAmountMinor).toBe(200);
	// Rewritten in round 26 (one key decision): the confirmed read still books the money, but the
	// embedded copy in another currency states the refund's key, and a claim counts whatever its
	// usability. The key stays off the booking and the read is a gap while that copy is shown.
	expect(state.incompleteKind).toBe("gap");
	expect(state.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
});

it("rejects STC Pay as the default source for hosted checkouts", () => {
	expect(() =>
		createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY, defaultSourceId: "src_sa.stcpay" }),
	).toThrow();
});

it("ends a rotation at the configured verification deadline including read time", async () => {
	const { client } = moyasarApi().provider;
	const old = apiBody<MoyasarWebhook>("webhook-verify-ok");
	const replacement = { ...old, id: "11df7046-83fb-4783-a641-124d6372455a", verified: false };
	vi.spyOn(client, "listWebhooks").mockResolvedValue({ webhooks: [old] });
	vi.spyOn(client, "createWebhook").mockResolvedValue(replacement);
	const remove = vi.spyOn(client, "deleteWebhook").mockResolvedValue(undefined);
	let elapsed = 0;
	const clock = vi.spyOn(Date, "now").mockImplementation(() => 2_000_000_000_000 + elapsed);
	try {
		vi.spyOn(client, "getWebhook").mockImplementation(async () => {
			elapsed += 1700;
			return { ...replacement, verified: elapsed > 3000 };
		});
		await ensureMoyasarWebhook({
			client,
			url: old.url,
			sharedSecret: "new",
			events: old.events,
			recreate: true,
			verificationTimeoutMs: 3000,
			now: () => new Date(Date.now()),
			sleep: async (ms) => {
				elapsed += ms;
			},
		});
		expect(remove).not.toHaveBeenCalled();
	} finally {
		clock.mockRestore();
	}
});

it("keeps diagnostic snapshot raw free of private routing URLs", () => {
	const privateRef = "https://shop.example/orders/private-order-marker";
	const invoice = invoiceFixture("invoice-paid");
	invoice.metadata = { gcc_order_reference: privateRef };
	const charge = captured();
	charge.reference = { ...charge.reference, order: privateRef };
	const states = [fromMoyasarInvoice(invoice), fromTapCharge(charge)];
	expect(states.map((s) => s.orderReferenceId)).toEqual([privateRef, privateRef]);
	expect(states.map((s) => JSON.stringify(s.raw).includes("private-order-marker"))).toEqual([
		false,
		false,
	]);
});

it("keeps a private parent URL out of the warning when a refund's parent field is malformed", async () => {
	const charge = captured(),
		row = refund(),
		context = silentContext();
	charge.refunds = {
		refund: [{ ...row, charge_id: "https://shop.example/orders/private-order-marker" }],
	};
	await snapshot(
		charge,
		[
			{ method: "POST", path: listPath, body: empty },
			{ method: "GET", path: `/v2/refunds/${row.id}`, status: 404, body: {} },
		],
		context,
	);
	expect(JSON.stringify(context.messages)).not.toContain("private-order-marker");
});

it("keeps the order reference out of the engine warning for a partial Tap snapshot", async () => {
	const api = tapApi();
	const reference = "https://shop.example/orders/ordinary-private-reference";
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Receipt",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	const started = await t.http("POST", "/gcc-payments/checkout", {
		headers: t.user,
		body: { provider: "tap", orderReferenceId: reference },
	});
	expect(started.status).toBe(200);
	api.show("charge-captured-sar");
	vi.spyOn(api.provider.client, "listRefunds").mockRejectedValue(new Error("unavailable"));
	const warn = vi.spyOn((await t.context()).context.logger, "warn");
	const response = await t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/reconcile`, {
		headers: t.adminHeaders,
		body: {},
	});
	expect(response.status).toBe(200);
	const partial = warn.mock.calls.find(([message]) =>
		String(message).includes("incomplete snapshot"),
	);
	expect(partial).toBeDefined();
	expect(JSON.stringify(partial)).not.toContain("ordinary-private-reference");
});

it("a Tap client validation error keeps private field names out of its diagnostic cause", async () => {
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: fakeFetch([]).fetch,
	});
	const error = await provider.client
		.createCharge({
			amount: 10,
			currency: "SAR",
			customer: { first_name: "Sara", email: "test@example.com" },
			source: { id: "src_all" },
			redirect: { url: "https://shop.example/return" },
			metadata: { "https://shop.example/orders/private-field-name": "x".repeat(1000) },
		})
		.then(
			() => undefined,
			(cause: Error & { cause?: Error }) => cause,
		);
	expect(error).toBeDefined();
	expect(error?.cause?.message).not.toContain("private-field-name");
});

const root = "tests/fixtures/tap";
const paths = readdirSync(root, { recursive: true, encoding: "utf8" })
	.filter((p) => p.endsWith(".json"))
	.sort();
const signed = paths.filter(
	(p) => JSON.parse(readFileSync(join(root, p), "utf8")).headers?.hashstring,
);
it("inventories all recorded API responses and signed deliveries", () => {
	expect(paths).toHaveLength(30);
	expect(signed).toHaveLength(8);
	for (const path of paths.filter((p) => !signed.includes(p))) {
		expect(JSON.parse(readFileSync(join(root, path), "utf8")).rawBody).toBeUndefined();
	}
});
it.each(signed)("independent hashstring matches %s", (path) => {
	const delivery = JSON.parse(readFileSync(join(root, path), "utf8"));
	const p = JSON.parse(delivery.rawBody);
	// ISO currency formatting from ICU, independent of the payment adapters.
	const digits = new Intl.NumberFormat("en", {
		style: "currency",
		currency: p.currency,
	}).resolvedOptions().minimumFractionDigits;
	const amount = Number(p.amount).toFixed(digits);
	const text =
		"x_id" +
		p.id +
		"x_amount" +
		amount +
		"x_currency" +
		p.currency +
		"x_gateway_reference" +
		(p.reference?.gateway ?? "") +
		"x_payment_reference" +
		(p.reference?.payment ?? "") +
		"x_status" +
		p.status +
		"x_created" +
		(p.object === "refund" ? p.created : p.transaction.created);
	expect(createHmac("sha256", TAP_FIXTURE_SECRET_KEY).update(text).digest("hex")).toBe(
		delivery.headers.hashstring,
	);
});

it("uses available detail to repair a single wrong-currency list row", async () => {
	const charge = captured(),
		row = refund();
	delete charge.refunds;
	const state = await snapshot(charge, [
		{
			method: "POST",
			path: listPath,
			body: { refunds: [{ ...row, currency: "KWD" }], has_more: false },
		},
		{ method: "GET", path: `/v2/refunds/${row.id}`, body: row },
	]);
	// Rewritten in round 26 (one key decision): the available detail still books the money, but the
	// wrong-currency list row states the key, and a claim counts whatever its usability. The key stays
	// off the booking and the read is a gap while that row is listed.
	expect({ amount: state.refundedAmountMinor, kind: state.incompleteKind }).toEqual({
		amount: 200,
		kind: "gap",
	});
	expect(state.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
});

it("can represent the initial PENDING card charge described in Tap's card-payments guide", () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	const state = fromTapCharge(charge);
	expect(state.status).toBe("new");
	expect(state.capturedAmountMinor).toBe(0);
});

// Round 14 (decision 3) and round 15 (important 8): a row naming this charge whose copies agree
// needs no read of its own, settled or not, so the rows are contested here (another currency):
// those are still read, and the cap still stops the reads.
it("summarizes refund discovery gaps without logging every ID beyond the read cap", async () => {
	const charge = captured();
	delete charge.refunds;
	const rows = Array.from({ length: 50 }, (_, index) => ({
		...refund(),
		id: `re_review_number_${index}`,
		live_mode: false,
		currency: "KWD",
	}));
	const list = rows.map(({ live_mode, ...row }) => row);
	const state = await snapshot(charge, [
		{ method: "POST", path: listPath, body: { has_more: false, refunds: list } },
		...rows.map((row) => ({ method: "GET", path: `/v2/refunds/${row.id}`, body: row })),
	]);
	expect(state.incomplete).toContain("read cap");
	// Two causes (read and refused for its currency; past the read cap), at most five IDs each.
	expect(state.incomplete?.match(/re_review_number_/g)?.length ?? 0).toBeLessThanOrEqual(10);
});

// ---------------------------------------------------------------------------------------------
// Fixes beyond the review's repros
// ---------------------------------------------------------------------------------------------

describe("blocker: a typed discrepancy names the refunds and voids in the money it rejected", () => {
	it("PaymentProviderError carries distinct native IDs, empty by default, through the pre-dispatch wrapper", () => {
		const plain = new PaymentProviderError("p", "m");
		expect([plain.refundIds, plain.voidIds]).toEqual([[], []]);
		const typed = new PaymentProviderError("p", "m", {
			discrepancy: true,
			refundIds: ["re_1", "re_1", "", "re_2"],
			voidIds: ["v_1"],
		});
		expect([typed.refundIds, typed.voidIds]).toEqual([["re_1", "re_2"], ["v_1"]]);
		expect(Object.isFrozen(typed.refundIds)).toBe(true);
		const wrapped = rejectedBeforeDispatch("p", typed);
		expect(wrapped).toMatchObject({ rejected: true, discrepancy: true });
		expect([wrapped.refundIds, wrapped.voidIds]).toEqual([["re_1", "re_2"], ["v_1"]]);
		expect(discrepancyIds(typed)).toEqual({ refundIds: ["re_1", "re_2"], voidIds: ["v_1"] });
		// IDs on an error that is not a discrepancy are no block evidence.
		expect(discrepancyIds(new PaymentProviderError("p", "m", { refundIds: ["re_1"] }))).toEqual({
			refundIds: [],
			voidIds: [],
		});
		expect(discrepancyIds(new Error("x"))).toEqual({ refundIds: [], voidIds: [] });
	});

	it("Tap names every refund of the charge in its money discrepancies", () => {
		const charge = captured(),
			row = refund();
		// Refunds beyond the capture: the listed (unembedded) refund that makes up the excess.
		delete charge.refunds;
		const excess = { ...row, amount: 11 };
		expect(() => fromTapCharge(charge, [excess])).toThrow(
			expect.objectContaining({ discrepancy: true, refundIds: [row.id] }),
		);
		// Engine review I3: an uncaptured charge embedding a refund of its own names that refund.
		const initiated = chargeFixture("charge-initiated-sar");
		initiated.refunds = {
			refund: [{ id: row.id, amount: 2, currency: "SAR", status: "REFUNDED" }],
		};
		expect(() => fromTapCharge(initiated)).toThrow(
			expect.objectContaining({ discrepancy: true, refundIds: [row.id] }),
		);
		// A refund of this charge listed twice names that refund.
		const twice = captured();
		twice.refunds = { refund: [{ ...row }, { ...row }] };
		expect(() => fromTapCharge(twice)).toThrow(
			expect.objectContaining({ discrepancy: true, refundIds: [row.id] }),
		);
	});

	it("Moyasar names <paymentId>:refund and <paymentId>:void, never attempt IDs", () => {
		const refunded = paymentFixture("payment-refunded-full");
		const excessive = { ...refunded, refunded: refunded.amount + 100 };
		expect(() => moyasarPaymentMoney(excessive)).toThrow(
			expect.objectContaining({
				discrepancy: true,
				refundIds: [`${refunded.id}:refund`],
				voidIds: [],
			}),
		);
		const voided = {
			...paymentFixture("payment-voided"),
			id: "4f1e7d2a-0000-4000-8000-000000000001",
		};
		const invoice = { ...invoiceFixture("invoice-refunded-full") };
		invoice.payments = [
			{ ...refunded, invoice_id: invoice.id },
			{ ...voided, invoice_id: invoice.id },
		];
		let thrown: unknown;
		try {
			selectSettledPayment(invoice);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({
			discrepancy: true,
			refundIds: [`${refunded.id}:refund`],
			voidIds: [`${voided.id}:void`],
		});
		expect(JSON.stringify(thrown)).not.toContain("refund-attempt");
	});

	it("the engine keeps a Moyasar block keyed to <paymentId>:refund while the invoice still shows it", async () => {
		const api = moyasarApi();
		const t = await makeInstance({
			providers: { moyasar: api.provider },
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "10.00", currency: "SAR" },
					description: "Fixture order",
				}),
			},
		});
		const start = await t.http("POST", "/gcc-payments/checkout", {
			headers: t.user,
			body: { provider: "moyasar", orderReferenceId: "r10-moyasar-ids" },
		});
		expect(start.status).toBe(200);
		api.show("invoice-paid");
		const reconcile = () =>
			t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/reconcile`, {
				headers: t.adminHeaders,
				body: {},
			});
		expect((await reconcile()).status).toBe(200);
		const paymentId = String((api.render(api.lastId()).payments as Array<{ id: string }>)[0]?.id);
		api.patch((invoice) => {
			const payments = invoice.payments as Array<Record<string, unknown>>;
			if (payments[0]) payments[0].refunded = 1100;
		});
		expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
		const block = () => readLedger(String(t.orderRow().appliedOperations)).discrepancy;
		expect(block()?.refundIds).toContain(`${paymentId}:refund`);
		// The next pass must read that refund on its own, and its read still shows the excess.
		await reconcile();
		expect(block()?.refundIds).toContain(`${paymentId}:refund`);
	});

	it("a block raised from an ID-carrying error survives a complete snapshot that omits the refund", async () => {
		const t = await makeInstance();
		const { providerOrderId, orderReferenceId } = await settledCheckout(t);
		const provider = t.providers.fake;
		if (!provider?.fetchRefund) throw new Error("expected the fake provider with fetchRefund");
		const read = provider.fetchOrder.bind(provider);
		const readRefund = provider.fetchRefund.bind(provider);
		const reconcile = () =>
			t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/reconcile`, {
				headers: t.adminHeaders,
				body: {},
			});
		const block = () =>
			readLedger(String(t.orderRow(orderReferenceId).appliedOperations)).discrepancy;
		provider.fetchOrder = async () => {
			throw new PaymentProviderError("fake", "refunds exceed the captured amount", {
				discrepancy: true,
				refundIds: ["re_hidden"],
			});
		};
		expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
		expect(block()).toMatchObject({ refundIds: ["re_hidden"] });
		// The snapshot is complete and omits the refund; the refund's own read still shows the excess.
		provider.fetchOrder = read;
		const hidden: PaymentMoneyOperation = {
			id: "re_hidden",
			kind: "refunded",
			amountMinor: 1_000_000,
			currency: "SAR",
			state: "succeeded",
		};
		const fetchRefund = vi.fn(
			async (orderId: string, refundId: string, ctx: Parameters<typeof readRefund>[2]) =>
				refundId === "re_hidden" ? hidden : readRefund(orderId, refundId, ctx),
		);
		provider.fetchRefund = fetchRefund;
		await reconcile();
		expect(fetchRefund.mock.calls.some(([, id]) => id === "re_hidden")).toBe(true);
		expect(block()).toBeDefined();
		// Nor does a pass whose read of the named refund fails.
		provider.fetchRefund = async (orderId, refundId, ctx) => {
			if (refundId === "re_hidden") throw new Error("unavailable");
			return readRefund(orderId, refundId, ctx);
		};
		await reconcile();
		expect(block()).toBeDefined();
		// When such a block may clear is the engine's rule (P8, per-refund evidence); this test only
		// pins that the ID reaches the block and that the omission cannot clear it.
	});
});

describe("important 1: refund states compared across reads", () => {
	// Round 16 (engine item 4) replaced the rule this test pinned: a refund's state only moves
	// forward, so when one checked copy is final and the other still pending, the final one stands
	// and the snapshot stays complete. Opposite final states are still kept reserved (a gap).
	it("books the final state when the copies disagree only as pending and settled and the read fails", async () => {
		const charge = captured(),
			row = refund();
		charge.refunds = {
			refund: [{ id: row.id, amount: row.amount, currency: row.currency, status: "PENDING" }],
		};
		const state = await snapshot(charge, [
			{ method: "POST", path: listPath, body: { refunds: [row], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${row.id}`, status: 503, body: {} },
		]);
		expect(state.operations?.find((op) => op.id === row.id)?.state).toBe("succeeded");
		expect(state.refundedAmountMinor).toBeGreaterThan(0);
		expect(state.incomplete).toBeUndefined();
	});

	it("keeps an embedded refund reserved, as a gap, when the copies show opposite final states and the read fails", async () => {
		const charge = captured(),
			row = refund();
		charge.refunds = {
			refund: [{ id: row.id, amount: row.amount, currency: row.currency, status: "FAILED" }],
		};
		const state = await snapshot(charge, [
			{ method: "POST", path: listPath, body: { refunds: [row], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${row.id}`, status: 503, body: {} },
		]);
		expect(state.operations?.find((op) => op.id === row.id)?.state).toBe("pending");
		expect(state.refundedAmountMinor).toBe(0);
		expect(state).toMatchObject({ incompleteKind: "gap" });
		expect(state.incomplete).toContain("opposite final states");
	});

	it("a copy that says succeeded still counts toward refunds beyond the capture", () => {
		const charge = captured(),
			row = { ...refund(), amount: 11 };
		charge.refunds = { refund: [{ id: row.id, amount: 11, currency: "SAR", status: "PENDING" }] };
		expect(() => fromTapCharge(charge, [row])).toThrow(
			expect.objectContaining({ discrepancy: true, refundIds: [row.id] }),
		);
	});
});

describe("important 6: ownership before duplicates", () => {
	it("withholds one foreign copy beside an owned one instead of booking either", () => {
		const charge = captured(),
			row = refund();
		charge.refunds = { refund: [{ ...row }, { ...row, charge_id: "chg_elsewhere" }] };
		const state = fromTapCharge(charge);
		expect(state.operations?.some((op) => op.id === row.id)).toBe(false);
		expect(state.incomplete).toContain(row.id);
	});
});

describe("important 3: validation causes keep codes and safe paths only", () => {
	it("redacts URL-like and unusual path segments and drops messages", () => {
		const schema = z.object({
			metadata: z.record(z.string(), z.string().max(3)),
			amount: z.number(),
		});
		const result = schema.safeParse({
			metadata: {
				"https://shop.example/orders/private-field-name": "long value",
				plain_key: "toolong",
			},
			amount: "x",
		});
		expect(result.success).toBe(false);
		const cause = validationCause(result.error);
		expect(cause.message).not.toContain("private-field-name");
		expect(cause.issues).toEqual(
			expect.arrayContaining([
				{ code: "too_big", path: ["metadata", "[redacted]"] },
				{ code: "too_big", path: ["metadata", "plain_key"] },
				{ code: "invalid_type", path: ["amount"] },
			]),
		);
	});

	it("a response that fails its schema carries the sanitized cause too", async () => {
		const error = await requestProviderJson({
			provider: "acme",
			providerName: "Acme",
			baseUrl: "https://api.acme.test",
			fetchImpl: (async () =>
				new Response(
					JSON.stringify({ metadata: { "https://shop.example/orders/private-field-name": 1 } }),
					{ status: 200 },
				)) as unknown as typeof globalThis.fetch,
			method: "GET",
			path: "/v1/things/1",
			headers: {},
			schema: z.object({ metadata: z.record(z.string(), z.string()) }),
			label: "getThing",
			sleep: async () => {},
		}).then(
			() => undefined,
			(failure: Error & { cause?: Error }) => failure,
		);
		expect(error?.cause?.name).toBe("ProviderValidationError");
		expect(JSON.stringify(error?.cause)).not.toContain("private-field-name");
		expect(error?.cause?.message).not.toContain("private-field-name");
	});
});

describe("important 4: hosted defaults the checkout builder cannot complete", () => {
	it.each(["src_sa.stcpay", "src_stcpay"])("refuses %s at setup", (defaultSourceId) => {
		expect(() => createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY, defaultSourceId })).toThrow(
			/cannot back a hosted checkout/,
		);
	});

	it("still accepts src_all and single-method hosted sources", () => {
		for (const defaultSourceId of ["src_all", "src_card", "src_sa.mada"])
			expect(() =>
				createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY, defaultSourceId }),
			).not.toThrow();
	});
});

describe("important 5: rotation deadline", () => {
	it("still deletes once the replacement verifies within the deadline, reads included", async () => {
		const { client } = moyasarApi().provider;
		const old = apiBody<MoyasarWebhook>("webhook-verify-ok");
		const replacement = { ...old, id: "11df7046-83fb-4783-a641-124d6372455a", verified: false };
		vi.spyOn(client, "listWebhooks").mockResolvedValue({ webhooks: [old] });
		vi.spyOn(client, "createWebhook").mockResolvedValue(replacement);
		const remove = vi.spyOn(client, "deleteWebhook").mockResolvedValue(undefined);
		let elapsed = 0;
		vi.spyOn(client, "getWebhook").mockImplementation(async () => {
			elapsed += 400;
			return { ...replacement, verified: elapsed > 1000 };
		});
		const result = await ensureMoyasarWebhook({
			client,
			url: old.url,
			sharedSecret: "new",
			events: old.events,
			recreate: true,
			verificationTimeoutMs: 3000,
			now: () => new Date(2_000_000_000_000 + elapsed),
			sleep: async (ms) => {
				elapsed += ms;
			},
		});
		expect(remove).toHaveBeenCalledWith(old.id);
		expect(result.deleted).toEqual([old.id]);
	});

	it("deletes nothing when the verified read itself returns after the deadline", async () => {
		const { client } = moyasarApi().provider;
		const old = apiBody<MoyasarWebhook>("webhook-verify-ok");
		const replacement = { ...old, id: "11df7046-83fb-4783-a641-124d6372455a", verified: false };
		vi.spyOn(client, "listWebhooks").mockResolvedValue({ webhooks: [old] });
		vi.spyOn(client, "createWebhook").mockResolvedValue(replacement);
		const remove = vi.spyOn(client, "deleteWebhook").mockResolvedValue(undefined);
		let elapsed = 0;
		vi.spyOn(client, "getWebhook").mockImplementation(async () => {
			elapsed += 5000;
			return { ...replacement, verified: true };
		});
		const result = await ensureMoyasarWebhook({
			client,
			url: old.url,
			sharedSecret: "new",
			events: old.events,
			recreate: true,
			verificationTimeoutMs: 3000,
			now: () => new Date(2_000_000_000_000 + elapsed),
			sleep: async (ms) => {
				elapsed += ms;
			},
		});
		expect(remove).not.toHaveBeenCalled();
		expect(result.retained).toEqual([old.id]);
	});
});

it("important 8: a PENDING card charge keeps its ID, captures nothing and hands out no page", () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	const state = fromTapCharge(charge, [], { now: () => new Date(0) });
	expect(state).toMatchObject({
		providerOrderId: charge.id,
		status: "new",
		capturedAmountMinor: 0,
	});
	expect(state.checkoutUrl).toBeUndefined();
});
