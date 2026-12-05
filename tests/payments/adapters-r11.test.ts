import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	discrepancyObservation,
	isProviderValidationError,
	PaymentProviderError,
	ProviderValidationError,
	rejectedBeforeDispatch,
} from "../../src/payments/core/errors";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { observationEvidence, typedEvidence } from "../../src/payments/plugins/discrepancy";
import { readLedger } from "../../src/payments/plugins/ledger";
import { validationCause } from "../../src/payments/providers/http";
import {
	fromMoyasarInvoice,
	moyasarPaymentMoney,
} from "../../src/payments/providers/moyasar/adapter";
import type { MoyasarPayment, MoyasarWebhook } from "../../src/payments/providers/moyasar/types";
import { ensureMoyasarWebhook } from "../../src/payments/providers/moyasar/webhook";
import { fromTapCharge } from "../../src/payments/providers/tap/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { FakeGateway, fakeProvider, makeInstance, settledCheckout } from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { tapApi } from "./_tap-api";
import { apiBody, invoiceFixture, paymentFixture } from "./providers/moyasar/helpers";
import type { FakeRoute } from "./providers/tap/helpers";
import {
	chargeFixture,
	checkoutInput,
	fakeFetch,
	fixtureClock,
	logs,
	noSleep,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	withOwnKey,
} from "./providers/tap/helpers";

const row = () => refundFixture("refund-get-sar");
const captured = () => chargeFixture("charge-captured-sar");
function reader(charge: ReturnType<typeof captured>, rows: unknown[], extra: FakeRoute[] = []) {
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: rows, has_more: false } },
		...extra,
	]);
	const provider = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: network.fetch },
		{ sleep: noSleep, now: fixtureClock },
	);
	return { fetch: () => provider.fetchOrder(charge.id, logs().ctx), calls: network.calls };
}

it.each([
	1, 2,
])("matching copies of %i refunds need no detail read and leave no gap", async (count) => {
	const charge = captured();
	// Each refund has its own request key (round 24, adapter blocker 1: `withOwnKey`): copies of two
	// refunds that state one key contest it, and the read is a gap.
	const rows = Array.from({ length: count }, (_, i) =>
		withOwnKey({ ...row(), id: `re_matching_${i}` }),
	);
	charge.refunds = { refund: rows };
	const r = reader(charge, rows);
	const state = await r.fetch();
	expect(state.refundedAmountMinor).toBe(200 * count);
	expect(state.incomplete).toBeUndefined();
	expect(r.calls).toHaveLength(2);
});

it.each([
	"REFUNDED",
	"FAILED",
])("a transition to %s beside an unchanged refund closes the snapshot", async (status) => {
	const charge = captured();
	// Its own request key (round 24, adapter blocker 1: `withOwnKey`): a shared key is contested.
	const first = row(),
		second = withOwnKey({ ...row(), id: "re_next", status });
	charge.refunds = { refund: [first, { ...second, status: "PENDING" }] };
	const r = reader(
		charge,
		[first, second],
		[{ method: "GET", path: "/v2/refunds/re_next", body: second }],
	);
	const state = await r.fetch();
	expect(state.refundedAmountMinor).toBe(status === "REFUNDED" ? 400 : 200);
	// Rewritten in round 15 (engine important 5): the detail read only moved the embedded PENDING
	// copy forward (same amount), a fresher observation of the same refund. A complete snapshot may
	// combine such reads (states lag toward pending, never the reverse), so it stays complete. Round
	// 13 marked it incomplete as two moments; a contradicting read still does (adapters-r13).
	expect(state.incomplete).toBeUndefined();
	expect(r.calls).toHaveLength(3);
});

it("an embedded entry missing status fails charge validation before discovery", async () => {
	const charge = captured();
	const summary = { ...row() };
	Reflect.deleteProperty(summary, "status");
	charge.refunds = { refund: [summary] };
	const r = reader(charge, [row()]);
	await expect(r.fetch()).rejects.toMatchObject({
		cause: { name: "ProviderValidationError" },
		discrepancy: false,
	});
	expect(r.calls).toHaveLength(1);
});

it("returns the unexpired card redirect on create and fetch for a PENDING hosted card", async () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	charge.source = { ...charge.source, id: "src_card" };
	const network = fakeFetch([
		{ method: "POST", path: "/v2/charges", body: charge },
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
	]);
	const provider = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, defaultSourceId: "src_card", fetch: network.fetch },
		{ now: fixtureClock },
	);
	const created = await provider.createCheckout(checkoutInput(), logs().ctx);
	const fetched = await provider.fetchOrder(charge.id, logs().ctx);
	expect([created.status, fetched.status, fetched.capturedAmountMinor]).toEqual(["new", "new", 0]);
	expect([created.checkoutUrl, fetched.checkoutUrl]).toEqual([
		charge.transaction?.url,
		charge.transaction?.url,
	]);
});

async function capturedOrder() {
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
	const create = await t.http("POST", "/gcc-payments/checkout", {
		headers: t.user,
		body: { provider: "tap", orderReferenceId: "adapter-review" },
	});
	expect(create.status).toBe(200);
	api.show("charge-captured-sar");
	const reconcile = () =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/reconcile`, {
			headers: t.adminHeaders,
			body: {},
		});
	expect((await reconcile()).status).toBe(200);
	api.patch((charge) => {
		delete charge.refunds;
	});
	return { api, reconcile, ledger: () => readLedger(String(t.orderRow().appliedOperations)) };
}

it("keeps a separately observed pending refund when excess succeeded money rejects the same observation", async () => {
	const { api, reconcile, ledger } = await capturedOrder();
	const excess = api.refundOnProvider(11);
	const pending = api.refundOnProvider(4);
	pending.status = "PENDING";
	expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
	expect(ledger().discrepancy?.refundIds).toContain(excess.id);
	// Its own GET confirms a failure for the disputed list entry. The other refund remains pending.
	excess.status = "FAILED";
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	await reconcile();
	const after = ledger();
	// The ledger keys entries `<provider>:<kind>:<id>` (`ledgerKey`); the review's repro looked the
	// refund up by its bare native ID, which no entry ever has.
	const entry = after.entries[`tap:refunded:${String(pending.id)}`];
	expect(after.discrepancy !== undefined || entry !== undefined).toBe(true);
	if (after.discrepancy === undefined)
		expect(entry).toMatchObject({ open: { state: "pending", amountMinor: 400 } });
});

it("requires a subsequent detail read to explain the amount of a previously verified success", async () => {
	const { api, reconcile, ledger } = await capturedOrder();
	const excess = api.refundOnProvider(11);
	// Round 14 (decision 3): a list row naming this charge is in its mode whether or not it states
	// one, so the excessive amount is reported from the list without an individual read.
	const listCopy = { ...row(), id: String(excess.id), charge_id: api.lastId(), amount: 11 };
	Reflect.deleteProperty(listCopy, "live_mode");
	const list = vi
		.spyOn(api.provider.client, "listRefunds")
		.mockResolvedValue({ refunds: [listCopy], has_more: false });
	expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
	expect(ledger().discrepancy?.refundIds).toContain(excess.id);
	list.mockResolvedValue({ refunds: [], has_more: false });
	excess.amount = 1;
	await reconcile();
	expect(ledger().discrepancy).toBeDefined();
});

it("keeps a succeeded listed refund beside an embedded duplicate", async () => {
	const charge = captured();
	const first = row(),
		other = { ...row(), id: "re_independent", amount: 11 };
	charge.refunds = { refund: [first, first] };
	await expect(reader(charge, [first, other]).fetch()).rejects.toMatchObject({
		discrepancy: true,
		refundIds: expect.arrayContaining([first.id, other.id]),
	});
});

it.each([
	"foreign first",
	"owned first",
])("mixed ownership with consistent available detail gives the same complete refund (%s)", async (order) => {
	const charge = captured(),
		owned = row(),
		foreign = { ...owned, charge_id: "chg_foreign" };
	charge.refunds = { refund: order === "foreign first" ? [foreign, owned] : [owned, foreign] };
	const r = reader(
		charge,
		[owned],
		[{ method: "GET", path: `/v2/refunds/${owned.id}`, body: owned }],
	);
	const state = await r.fetch();
	expect(state.refundedAmountMinor).toBe(200);
	// Rewritten in round 26 (one key decision): the available detail still books the same money in
	// either order, but the entry naming another charge states the refund's key, which leaves the key
	// unresolved (residual y1). The key stays off the booking and the read is a gap, in either order.
	expect(state.incompleteKind).toBe("gap");
	expect(state.operations?.find((op) => op.id === owned.id)?.requestKey).toBeUndefined();
});

it("bounds rotation wait when the last webhook read is still in flight", async () => {
	const { client } = moyasarApi().provider;
	const old = apiBody<MoyasarWebhook>("webhook-verify-ok");
	const replacement = { ...old, id: "11df7046-83fb-4783-a641-124d6372455a", verified: false };
	vi.spyOn(client, "listWebhooks").mockResolvedValue({ webhooks: [old] });
	vi.spyOn(client, "createWebhook").mockResolvedValue(replacement);
	const remove = vi.spyOn(client, "deleteWebhook").mockResolvedValue(undefined);
	vi.useFakeTimers();
	try {
		vi.spyOn(client, "getWebhook").mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 6000));
			return { ...replacement, verified: true };
		});
		let finished = false;
		const run = ensureMoyasarWebhook({
			client,
			url: old.url,
			events: old.events,
			recreate: true,
			sharedSecret: "new",
			verificationTimeoutMs: 2000,
		}).then((result) => {
			finished = true;
			return result;
		});
		await vi.advanceTimersByTimeAsync(2001);
		const finishedAtDeadline = finished;
		await vi.advanceTimersByTimeAsync(6000);
		expect((await run).retained).toContain(old.id);
		expect(remove).not.toHaveBeenCalled();
		expect(finishedAtDeadline).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});

it("keeps credential-shaped metadata keys out of request validation diagnostics", async () => {
	const p = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: fakeFetch([]).fetch,
	});
	const marker = "sk_test_fixtureExampleOnly";
	const err = await p.client
		.createCharge({
			amount: 1,
			currency: "SAR",
			source: { id: "src_card" },
			customer: { first_name: "Test", email: "test@example.com" },
			redirect: { url: "https://example.com" },
			metadata: { [marker]: "a".repeat(1000) },
		})
		.catch((error: Error & { body?: unknown; cause?: Error }) => error);
	if (!(err instanceof Error)) throw new Error("expected schema failure");
	expect(JSON.stringify(err.body)).not.toContain(marker);
	expect(JSON.stringify(err.cause)).not.toContain(marker);
	expect(err.cause?.message).not.toContain(marker);
});

const dir = "tests/fixtures/tap";
const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) =>
	f.endsWith(".json"),
);
const deliveries = files
	.map((f) => ({ f, data: JSON.parse(readFileSync(join(dir, f), "utf8")) }))
	.filter(({ data }) => data.rawBody || data.headers?.hashstring);
it("inventories every Tap fixture", () => {
	expect([files.length, deliveries.length]).toEqual([30, 8]);
});
it.each(deliveries)("independent hashstring for $f", ({ data }) => {
	const p = JSON.parse(data.rawBody);
	const exponent = new Intl.NumberFormat("en", {
		style: "currency",
		currency: p.currency,
	}).resolvedOptions().minimumFractionDigits;
	const pairs = [
		["id", p.id],
		["amount", Number(p.amount).toFixed(exponent)],
		["currency", p.currency],
		["gateway_reference", p.reference?.gateway ?? ""],
		["payment_reference", p.reference?.payment ?? ""],
		["status", p.status],
		["created", p.object === "refund" ? p.created : p.transaction.created],
	];
	const str = pairs.map(([key, value]) => `x_${key}${value}`).join("");
	expect(createHmac("sha256", TAP_FIXTURE_SECRET_KEY).update(str).digest("hex")).toBe(
		data.headers.hashstring,
	);
});

it.each([
	"refund",
	"void",
])("a contradiction in an earlier failed attempt preserves the settled payment's %s ID", (kind) => {
	const invoice = invoiceFixture(kind === "refund" ? "invoice-refunded-full" : "invoice-voided");
	const settled = invoice.payments?.[0];
	if (!settled) throw new Error("expected settled fixture");
	const failed = {
		...paymentFixture("payment-paid"),
		id: "aabbccdd-77ab-43cd-8dec-000000000010",
		invoice_id: invoice.id,
		status: "failed",
		captured: 1,
		refunded: 0,
		created_at: "2001-01-01T00:00:00Z",
	};
	invoice.payments = [settled, failed];
	const field = kind === "refund" ? "refundIds" : "voidIds";
	expect(() => fromMoyasarInvoice(invoice)).toThrow(
		expect.objectContaining({ discrepancy: true, [field]: [`${settled.id}:${kind}`] }),
	);
});

it("preserves valid new money from a continuation that repeats its cursor", async () => {
	const charge = captured();
	delete charge.refunds;
	const first = row(),
		second = { ...row(), id: "re_new_on_second_page", amount: 3 };
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{
			method: "POST",
			path: "/v2/refunds/list",
			times: 1,
			body: { refunds: [first], has_more: true },
		},
		{
			method: "POST",
			path: "/v2/refunds/list",
			body: { refunds: [first, second], has_more: false },
		},
		// Changed in the F11-1 fix (live round 11): settled rows the charge does not embed are booked
		// only from their own reads.
		{ method: "GET", path: `/v2/refunds/${first.id}`, body: first },
		{ method: "GET", path: `/v2/refunds/${second.id}`, body: second },
	]);
	const p = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: network.fetch },
		{ sleep: noSleep },
	);
	const state = await p.fetchOrder(charge.id, logs().ctx);
	expect(state.incomplete).toMatch(/cursor/);
	expect(state.refundedAmountMinor).toBe(500);
});

// Changed in the F11-1 fix (live round 11), and again in round 19 (adapter blocker 1): the charge's
// refund summary proves an amount, never which refund carries it, so it no longer corroborates new
// list-only rows. Each row is read on its own, even when the summary covers both (2 + 3 SAR).
it("a list-only pair the charge's refund summary covers is still read row by row", async () => {
	const charge = captured();
	charge.refunds = { summary: { refund_amount: 5, charge_amount: 10.5, refunded_count: 2 } };
	const first = row();
	// Its own request key (round 24, adapter blocker 1: `withOwnKey`): a shared key is contested.
	const second = withOwnKey({ ...row(), id: "re_second", amount: 3 });
	const r = reader(
		charge,
		[first, second],
		[
			{ method: "GET", path: `/v2/refunds/${first.id}`, body: first },
			{ method: "GET", path: `/v2/refunds/${second.id}`, body: second },
		],
	);
	const state = await r.fetch();
	expect([state.refundedAmountMinor, state.incomplete, r.calls.length]).toEqual([
		500,
		undefined,
		4,
	]);
});

it.each([
	"tap",
	"moyasar",
])("%s excludes the user-supplied metadata key from the reserved-prefix rejection", async (name) => {
	const p =
		name === "tap"
			? createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: fakeFetch([]).fetch })
			: moyasarApi().provider;
	const failure = await p
		.createCheckout(
			checkoutInput({ metadata: { "gcc_ https://order.example/private-path": "1" } }),
			logs().ctx,
		)
		.then(
			() => undefined,
			(error: Error) => error,
		);
	expect(failure?.message).toMatch(/reserved/);
	expect(failure?.message).not.toContain("private-path");
});

it("keeps malformed invoice IDs out of Moyasar's checkout log", async () => {
	const api = moyasarApi({ firstId: "https://order.example/private-response-id" });
	const log = logs();
	await api.provider.createCheckout(checkoutInput(), log.ctx).catch(() => undefined);
	expect(JSON.stringify(log.info)).not.toContain("private-response-id");
});

// ---------------------------------------------------------------------------------------------
// Round 11 fixes beyond the review's repros: error-carried evidence (B1/B2) on every marked exit,
// its equivalence with a rejected snapshot in the engine, I4's single read, and the contract.
// ---------------------------------------------------------------------------------------------

const money = (error: unknown) =>
	(error as PaymentProviderError).evidence.map(({ operation, source }) => ({
		id: operation.id,
		kind: operation.kind,
		amountMinor: operation.amountMinor,
		state: operation.state,
		source,
	}));

function thrown(run: () => unknown): PaymentProviderError {
	try {
		run();
	} catch (error) {
		if (error instanceof PaymentProviderError) return error;
		throw error;
	}
	throw new Error("expected a provider error");
}

async function rejection(run: Promise<unknown>): Promise<PaymentProviderError> {
	const error = await run.then(
		() => undefined,
		(failure: unknown) => failure,
	);
	if (!(error instanceof PaymentProviderError)) throw new Error("expected a provider error");
	return error;
}

// Round 15 (engine important 8): a pending listed refund whose copies agree is no longer read on its
// own, so its money is carried from the list (`source: "list"`), not from a detail read.
it("Tap's excess exit carries the sibling pending refund's money and the listed success", async () => {
	const charge = captured();
	delete charge.refunds;
	const excess = { ...row(), id: "re_excess", amount: 11 };
	const pending = { ...row(), id: "re_pending", amount: 4, status: "PENDING" };
	// Changed in the F11-1 fix (live round 11): the settled list-only row is booked only from its own
	// read, so its money now comes from that read (`source: "detail"`). Round 19 (adapter important
	// 3): the list-only pending row is read on its own too, so its money also comes from its read.
	const error = await rejection(
		reader(
			charge,
			[excess, pending],
			[
				{ method: "GET", path: "/v2/refunds/re_pending", body: pending },
				{ method: "GET", path: "/v2/refunds/re_excess", body: excess },
			],
		).fetch(),
	);
	expect(error).toMatchObject({ discrepancy: true });
	expect([...error.refundIds].sort()).toEqual(["re_excess", "re_pending"]);
	expect(money(error).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
		{ id: "re_excess", kind: "refunded", amountMinor: 1100, state: "succeeded", source: "detail" },
		{ id: "re_pending", kind: "refunded", amountMinor: 400, state: "pending", source: "detail" },
	]);
});

it("Tap's duplicate exit carries both copies' money and the independent listed success", async () => {
	const charge = captured();
	const first = row(),
		other = { ...row(), id: "re_independent", amount: 11 };
	charge.refunds = { refund: [first, first] };
	// Changed in the F11-1 fix (live round 11): the independent settled row the charge does not embed
	// is booked only from its own read (`source: "detail"`).
	const error = await rejection(
		reader(
			charge,
			[first, other],
			[{ method: "GET", path: `/v2/refunds/${other.id}`, body: other }],
		).fetch(),
	);
	expect(money(error)).toEqual(
		expect.arrayContaining([
			{ id: first.id, kind: "refunded", amountMinor: 200, state: "succeeded", source: "list" },
			{ id: other.id, kind: "refunded", amountMinor: 1100, state: "succeeded", source: "detail" },
		]),
	);
});

it("Tap's uncaptured exit carries an owned embedded success's money, not only its ID", () => {
	const charge = chargeFixture("charge-initiated-sar");
	const embedded = { ...row(), id: "re_owned", amount: 9 };
	charge.refunds = { refund: [embedded] };
	const error = thrown(() => fromTapCharge(charge));
	expect(error.refundIds).toEqual(["re_owned"]);
	expect(money(error)).toEqual([
		{ id: "re_owned", kind: "refunded", amountMinor: 900, state: "succeeded", source: "list" },
	]);
});

it.each([
	[3, "keeps"],
	[9, "clears"],
])("an uncaptured Tap charge's 900 success: a later %i read of the same refund %s the block", async (major, outcome) => {
	const { api, reconcile, ledger } = await capturedOrder();
	// A stale charge status beside newer embedded refund data (round-11 engine review, I2).
	api.show("charge-captured-sar");
	api.patch((charge) => {
		charge.status = "INITIATED";
	});
	const refund = api.refundOnProvider(9);
	expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
	expect(ledger().discrepancy?.refundEvidence?.[String(refund.id)]).toMatchObject({
		list: { state: "succeeded", amountMinor: 900 },
	});
	api.show("charge-captured-sar");
	api.patch((charge) => {
		delete charge.refunds;
	});
	refund.amount = major;
	vi.spyOn(api.provider.client, "listRefunds").mockResolvedValue({ refunds: [], has_more: false });
	await reconcile();
	if (outcome === "keeps") expect(ledger().discrepancy).toBeDefined();
	else expect(ledger().discrepancy).toBeUndefined();
});

it.each([
	"foreign first",
	"owned first",
])("a contested embedded ID is read once and booked once (%s)", async (order) => {
	const charge = captured(),
		owned = row(),
		foreign = { ...owned, charge_id: "chg_foreign" };
	charge.refunds = { refund: order === "foreign first" ? [foreign, owned] : [owned, foreign] };
	const r = reader(
		charge,
		[owned],
		[{ method: "GET", path: `/v2/refunds/${owned.id}`, body: owned }],
	);
	const state = await r.fetch();
	expect(state.operations?.filter((operation) => operation.kind === "refunded")).toHaveLength(1);
	expect(r.calls.filter((call) => call.path === `/v2/refunds/${owned.id}`)).toHaveLength(1);
});

it("a contested embedded ID without a consistent read stays withheld whichever copy comes first", async () => {
	for (const order of ["foreign first", "owned first"]) {
		const charge = captured(),
			owned = row(),
			foreign = { ...owned, charge_id: "chg_foreign" };
		charge.refunds = { refund: order === "foreign first" ? [foreign, owned] : [owned, foreign] };
		const state = await reader(charge, [owned]).fetch();
		expect([state.refundedAmountMinor, state.incomplete]).toEqual([0, expect.any(String)]);
	}
});

it("a PENDING charge on a source other than the card keeps its page withheld", () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	charge.source = { ...charge.source, id: "src_sa.mada" };
	expect(fromTapCharge(charge, [], { now: fixtureClock }).checkoutUrl).toBeUndefined();
	charge.source = { ...charge.source, id: "src_card" };
	expect(fromTapCharge(charge, [], { now: fixtureClock }).checkoutUrl).toBe(
		charge.transaction?.url,
	);
});

it.each<[string, Partial<MoyasarPayment>, string[]]>([
	["refunded beyond its amount", { status: "refunded", refunded: 1100 }, ["refund:1100"]],
	["captured with nothing captured", { status: "captured", refunded: 500 }, ["refund:500"]],
	["refunded with nothing refunded", { status: "refunded", refunded: 0 }, []],
	[
		"authorized with a capture",
		{ status: "authorized", captured: 1000, refunded: 100 },
		["refund:100"],
	],
	["paid with a refund", { status: "paid", refunded: 300 }, ["refund:300"]],
	[
		"refunded beyond its capture",
		{ status: "refunded", captured: 500, refunded: 800 },
		["refund:800"],
	],
	["voided with a refund", { status: "voided", refunded: 300 }, ["refund:300", "void:1000"]],
])("Moyasar's check for a payment %s carries the payment's refund and void money", (_, patch, expected) => {
	const payment = { ...paymentFixture("payment-paid"), ...patch };
	const error = thrown(() => moyasarPaymentMoney(payment));
	expect(error.discrepancy).toBe(true);
	expect(
		money(error).map(
			(entry) => `${entry.kind === "voided" ? "void" : "refund"}:${entry.amountMinor}`,
		),
	).toEqual(expected);
	expect(money(error).every((entry) => entry.source === "list")).toBe(true);
	if (patch.status === "refunded") expect(error.refundIds).toContain(`${payment.id}:refund`);
});

it("Moyasar's multiple-settled exit carries every settled payment's money", () => {
	const invoice = invoiceFixture("invoice-refunded-full");
	const [settled] = invoice.payments ?? [];
	if (!settled) throw new Error("expected settled fixture");
	const voided = {
		...paymentFixture("payment-voided"),
		id: "aabbccdd-77ab-43cd-8dec-000000000011",
		invoice_id: invoice.id,
		currency: settled.currency,
	};
	invoice.payments = [settled, voided];
	const error = thrown(() => fromMoyasarInvoice(invoice));
	expect(money(error).map((entry) => entry.id)).toEqual([
		`${settled.id}:refund`,
		`${voided.id}:void`,
	]);
});

it("Moyasar's failed-attempt exit carries the settled payment's refund money, never an attempt ID", () => {
	const invoice = invoiceFixture("invoice-refunded-full");
	const [settled] = invoice.payments ?? [];
	if (!settled) throw new Error("expected settled fixture");
	invoice.payments = [
		settled,
		{
			...paymentFixture("payment-paid"),
			id: "aabbccdd-77ab-43cd-8dec-000000000010",
			invoice_id: invoice.id,
			status: "failed",
			captured: 1,
			created_at: "2001-01-01T00:00:00Z",
		},
	];
	const error = thrown(() => fromMoyasarInvoice(invoice));
	expect(money(error)).toEqual([
		{
			id: `${settled.id}:refund`,
			kind: "refunded",
			amountMinor: settled.refunded,
			state: "succeeded",
			source: "list",
		},
	]);
	expect(error.refundIds.some((id) => id.includes(":refund-attempt:"))).toBe(false);
});

it("evidence carried by a typed error and a snapshot the engine rejects record the same block", async () => {
	const operations = (currency: "SAR"): PaymentMoneyOperation[] => [
		{ id: "re_excess", kind: "refunded", amountMinor: 12000, currency, state: "succeeded" },
		{ id: "re_open", kind: "refunded", amountMinor: 400, currency, state: "pending" },
		{ id: "re_failed", kind: "refunded", amountMinor: 0, currency, state: "failed" },
		{ id: "vd_1", kind: "voided", amountMinor: 3000, currency },
	];
	async function blockAfter(arrange: (gateway: FakeGateway) => void) {
		const gateway = new FakeGateway();
		const t = await makeInstance({
			gateway,
			providers: {
				fake: fakeProvider("fake", gateway, { without: ["fetchRefund", "findRefund"] }),
			},
		});
		const { providerOrderId, orderReferenceId } = await settledCheckout(t);
		arrange(gateway);
		const res = await t.http("POST", `/gcc-payments/admin/orders/${providerOrderId}/reconcile`, {
			headers: t.adminHeaders,
			body: {},
		});
		expect(res.status).toBeGreaterThanOrEqual(400);
		const block = readLedger(String(t.orderRow(orderReferenceId).appliedOperations)).discrepancy;
		return {
			refundIds: [...(block?.refundIds ?? [])].sort(),
			voidIds: [...(block?.voidIds ?? [])].sort(),
			refundEvidence: block?.refundEvidence,
		};
	}
	const fromSnapshot = await blockAfter((gateway) => {
		gateway.snapshotOverrides.push((state) => ({
			...state,
			refundedAmountMinor: 12000,
			voidedAmountMinor: 3000,
			operations: [...(state.operations ?? []), ...operations("SAR")],
		}));
	});
	const fromError = await blockAfter((gateway) => {
		gateway.fetchFailure = new PaymentProviderError("fake", "money does not add up", {
			discrepancy: true,
			evidence: operations("SAR").map((operation) => ({ operation, source: "list" as const })),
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
	expect(typedEvidence(error)).toEqual(observationEvidence(undefined, observed, ["re_trigger"]));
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
			{
				operation: {
					id: "re_failed",
					kind: "refunded",
					amountMinor: 5,
					currency: "SAR",
					state: "failed",
				},
				source: "detail",
			},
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

it("a validation cause is a branded ProviderValidationError another bundled copy recognises", () => {
	const cause = validationCause({
		issues: [{ code: "too_big", path: ["metadata", "sk_live_abc123"] }],
	});
	expect(isProviderValidationError(cause) && cause instanceof ProviderValidationError).toBe(true);
	expect(cause.issues[0]?.path).toEqual(["metadata", "[redacted]"]);
	expect(cause.message).not.toContain("sk_live");
	// Another entry point's copy of the class brands its instances with the same registered symbol.
	const foreign = new Error("copy");
	Object.defineProperty(foreign, Symbol.for("better-auth-gcc-payments.ProviderValidationError"), {
		value: true,
	});
	expect(isProviderValidationError(foreign)).toBe(true);
	expect(isProviderValidationError(new Error("plain"))).toBe(false);
});
