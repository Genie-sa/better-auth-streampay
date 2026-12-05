import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { PaymentOrderState } from "../../src/payments/core/types";
import { readLedger } from "../../src/payments/plugins/ledger";
import { assertSnapshotTotals, snapshotMoney } from "../../src/payments/plugins/snapshot";
import {
	fromMoyasarInvoice,
	scrubMoyasarDiagnostic,
} from "../../src/payments/providers/moyasar/adapter";
import type { MoyasarWebhook } from "../../src/payments/providers/moyasar/types";
import { ensureMoyasarWebhook } from "../../src/payments/providers/moyasar/webhook";
import { fromTapCharge, tapAmountToMinor } from "../../src/payments/providers/tap/adapter";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { tapDiagnosticPayload } from "../../src/payments/providers/tap/webhook";
import { makeInstance } from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { tapApi } from "./_tap-api";
import { apiBody, apiFixture, invoiceFixture } from "./providers/moyasar/helpers";
import {
	chargeFixture,
	checkoutInput,
	fakeFetch,
	fixtureClock,
	logs,
	noSleep,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	tapError,
	withOwnKey,
} from "./providers/tap/helpers";

/**
 * What a snapshot lists: its succeeded refunds and its reversals, each ID once, as the engine reads
 * them (`snapshotMoney`, round 13). A complete snapshot whose listed operations cover its totals
 * holds no unexplained money, so it raises no hold on the engine's block.
 */
function listedMoney(state: PaymentOrderState): { refunded: number; voided: number } {
	const money = snapshotMoney(state);
	expect([money.unexplainedRefundedMinor, money.unexplainedVoidedMinor]).toEqual([0, 0]);
	return { refunded: money.listedRefundedMinor, voided: money.listedVoidedMinor };
}

function checkBalances(
	state: PaymentOrderState,
	captured: number,
	refund: number,
	reversal: number,
) {
	expect(state.incomplete).toBeUndefined();
	assertSnapshotTotals({ currency: state.totalAmount.currency }, state);
	const listed = listedMoney(state);
	expect([
		state.capturedAmountMinor,
		state.refundedAmountMinor,
		listed.refunded,
		listed.voided,
	]).toEqual([captured, refund, refund, reversal]);
	if (state.voidedAmountMinor !== undefined) expect(state.voidedAmountMinor).toBe(reversal);
	expect(new Set(state.operations?.map((op) => op.id)).size).toBe(state.operations?.length);
}

it.each<[string, number, number, number]>([
	["invoice-paid", 1000, 0, 0],
	["invoice-authorized", 0, 0, 0],
	["invoice-captured", 600, 0, 0],
	["invoice-refunded-partial", 1000, 300, 0],
	["invoice-refunded-full", 2000, 2000, 0],
	// Review round 13, important 1: the voided purchase keeps its capture in the history.
	["invoice-voided", 1500, 0, 1500],
	["invoice-failed-then-refunded", 3000, 1000, 0],
	["invoice-paid-after-retry", 2500, 0, 0],
])("Moyasar %s covers every reported unit", (name, capture, refund, reversal) =>
	checkBalances(fromMoyasarInvoice(invoiceFixture(name)), capture, refund, reversal));

it("Moyasar's recorded second-refund response refuses the second refund", () => {
	const second = apiFixture("refund-again-error");
	expect(second.status).toBe(400);
	expect(second.body.message).toMatch(/already refunded/i);
});

it.each<[string, number, number]>([
	["charge-captured-sar", 0, 0],
	["charge-partially-refunded-sar", 1, 200],
	["charge-partially-refunded-sar", 2, 400],
	["charge-partially-refunded-sar", 4, 750],
	["charge-fully-refunded-sar", 5, 1050],
])("Tap %s with %i refunds covers its prior spending bound", async (file, count, amount) => {
	const charge = chargeFixture(file);
	const summaries = charge.refunds?.refund?.slice(0, count) ?? [];
	charge.refunds = { refund: summaries };
	// Each refund has its own request key (round 24, adapter blocker 1: `withOwnKey`): copies of two
	// refunds that state one key contest it, and the read is a gap.
	const rows = summaries.map((summary) =>
		withOwnKey({ ...refundFixture("refund-get-sar"), ...summary }),
	);
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: rows, has_more: false } },
	]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: network.fetch,
	});
	checkBalances(await provider.fetchOrder(charge.id, logs().ctx), 1050, amount, 0);
	expect(network.calls).toHaveLength(2);
});

it.each(["charge", "authorize"])("Tap VOID on %s accounts for the release", (object) => {
	const charge = {
		...chargeFixture("charge-captured-sar"),
		id: object === "charge" ? "chg_one" : "auth_one",
		object,
		status: "VOID",
	};
	checkBalances(fromTapCharge(charge), 0, 0, object === "authorize" ? 1050 : 0);
});

it.each(["KWD", "BHD", "OMR"] as const)("Tap preserves three decimals in %s", (currency) => {
	const charge = { ...chargeFixture("charge-captured-sar"), amount: 1.234, currency };
	const refund = { ...refundFixture("refund-get-sar"), amount: 0.001, currency };
	checkBalances(fromTapCharge(charge, [refund]), 1234, 1, 0);
	expect(() => tapAmountToMinor("1.2341", currency)).toThrow();
});

it.each([
	"TIMEDOUT",
	"UNKNOWN",
])("a Tap %s charge retains the documented failure reason", (status) => {
	const charge = chargeFixture("charge-failed");
	charge.status = status;
	charge.response =
		status === "TIMEDOUT"
			? { code: "801", message: "Timed Out" }
			: { code: "901", message: "Unknown" };
	expect(fromTapCharge(charge).failureReason).toContain(charge.response.code);
});

it.each([
	"excess",
	"duplicate",
])("a withheld refund still needs its own read to clear a sibling %s", async (trigger) => {
	const api = tapApi();
	const app = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Order",
				customer: { email: "buyer@test.com", name: "Test Buyer" },
			}),
		},
	});
	expect(
		(
			await app.http("POST", "/gcc-payments/checkout", {
				headers: app.user,
				body: { provider: "tap", orderReferenceId: "r12-withheld" },
			})
		).status,
	).toBe(200);
	const reconcile = () =>
		app.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/reconcile`, {
			headers: app.adminHeaders,
			body: {},
		});
	const ledger = () => readLedger(String(app.orderRow().appliedOperations));
	api.show("charge-captured-sar");
	expect((await reconcile()).status).toBe(200);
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
	expect((await reconcile()).status).toBeGreaterThanOrEqual(400);
	expect(detail).toHaveBeenCalledWith(id);
	expect(ledger().discrepancy?.refundIds).toContain(excess.id);
	if (trigger === "excess") excess.status = "FAILED";
	api.show("charge-captured-sar");
	api.patch((charge) => {
		delete charge.refunds;
	});
	list.mockResolvedValue({ refunds: [], has_more: false });
	detail.mockRestore();
	await reconcile();
	const after = ledger();
	expect(await api.provider.fetchRefund(api.lastId(), id, logs().ctx)).toMatchObject({
		state: "pending",
		amountMinor: 400,
	});
	const entry = after.entries[`tap:refunded:${id}`];
	expect(
		after.discrepancy !== undefined ||
			(entry?.kind === "refunded" && entry.open?.amountMinor === 400),
	).toBe(true);
});

it("Moyasar drops explicitly labelled password metadata from validation error bodies", async () => {
	const client = moyasarApi().provider.client;
	const error = await client
		.createInvoice({
			amount: 1,
			currency: "SAR",
			description: "Test",
			metadata: { password: "r12-private-marker" },
		})
		.catch((error: unknown) => error);
	expect(error).toMatchObject({ rejected: true });
	expect(JSON.stringify(error)).not.toContain("r12-private-marker");
});

it("Tap scrubs the provider code field as well as the error body", async () => {
	const marker = "sk_test_Round12DiagnosticMarker";
	const network = fakeFetch([
		{
			method: "GET",
			path: "/v2/charges/chg_probe",
			status: 400,
			body: { errors: [{ code: marker, description: "Invalid parameter" }] },
		},
	]);
	const client = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: network.fetch },
		{ sleep: noSleep },
	).client;
	const error = await client.retrieveCharge("chg_probe").catch((error: unknown) => error);
	expect(error).toMatchObject({ status: 400 });
	expect(JSON.stringify(error)).not.toContain(marker);
});

const root = "tests/fixtures/tap";
const json = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((p) =>
	p.endsWith(".json"),
);
const signed = json
	.map((name) => ({ name, record: JSON.parse(readFileSync(join(root, name), "utf8")) }))
	.filter(({ record }) => record.headers?.hashstring || record.rawBody);
it("inventories all recorded Tap JSON", () =>
	expect([json.length, signed.length]).toEqual([30, 8]));
it.each(signed)("checks the recorded hashstring in $name independently", ({ record }) => {
	const p = JSON.parse(record.rawBody);
	const precision = new Intl.NumberFormat("en", {
		style: "currency",
		currency: p.currency,
	}).resolvedOptions().minimumFractionDigits;
	const created = p.object === "refund" ? p.created : p.transaction.created;
	const s =
		`x_id${p.id}x_amount${Number(p.amount).toFixed(precision)}x_currency${p.currency}` +
		`x_gateway_reference${p.reference?.gateway ?? ""}x_payment_reference${p.reference?.payment ?? ""}` +
		`x_status${p.status}x_created${created}`;
	expect(createHmac("sha256", TAP_FIXTURE_SECRET_KEY).update(s).digest("hex")).toBe(
		record.headers.hashstring,
	);
});

it("a positive half-second verification wait checks a replacement that verified after create", async () => {
	const client = moyasarApi().provider.client;
	const old = apiBody<MoyasarWebhook>("webhook-verify-ok");
	const created = { ...old, id: "6b5d0731-3e1c-41a8-9cef-246ee68515ce", verified: false };
	vi.spyOn(client, "listWebhooks").mockResolvedValue({ webhooks: [old] });
	vi.spyOn(client, "createWebhook").mockResolvedValue(created);
	const get = vi.spyOn(client, "getWebhook").mockResolvedValue({ ...created, verified: true });
	vi.spyOn(client, "deleteWebhook").mockResolvedValue(undefined);
	vi.useFakeTimers();
	try {
		const run = ensureMoyasarWebhook({
			client,
			url: old.url,
			events: old.events,
			recreate: true,
			verificationTimeoutMs: 500,
			sharedSecret: "fixture-only",
		});
		await vi.advanceTimersByTimeAsync(500);
		const result = await run;
		expect([get.mock.calls.length > 0, result.deleted]).toEqual([true, [old.id]]);
	} finally {
		vi.useRealTimers();
	}
});

it.each([
	"moyasar",
	"tap",
])("%s keeps rejected amount text out of its public error and cause", async (name) => {
	const provider =
		name === "moyasar"
			? moyasarApi().provider
			: createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: fakeFetch([]).fetch });
	const input = checkoutInput({
		totalAmount: { currency: "SAR", amount: "https://example.test/private-fixture-marker" },
	});
	const error = await provider.createCheckout(input, logs().ctx).then(
		() => undefined,
		(e: Error) => e,
	);
	expect(error).toBeInstanceOf(Error);
	expect(String(error) + JSON.stringify(error)).not.toContain("private-fixture-marker");
});

it("a Tap missing-notification warning scrubs an invalid caller-supplied order ID", async () => {
	const log = logs();
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: fakeFetch([]).fetch,
	});
	await provider
		.refund(
			"chg_https://example.test/private-marker",
			{ totalAmount: { currency: "SAR", amount: "2" }, idempotencyKey: "r12" },
			log.ctx,
		)
		.catch(() => undefined);
	expect(JSON.stringify(log.warn)).not.toContain("private-marker");
});

it("a pending 3DS charge that identifies the selected card method retains its unexpired page", () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	charge.source = chargeFixture("charge-captured-sar").source;
	const state = fromTapCharge(charge, [], { now: fixtureClock });
	expect(state.checkoutUrl).toBe(charge.transaction?.url);
});

it.each([
	"PENDING",
	"ACCEPTED",
	"FAILED",
	"REJECTED",
	"UNKNOWN",
])("Tap excludes a sibling %s refund from the succeeded total", (status) => {
	const charge = chargeFixture("charge-captured-sar");
	const first = refundFixture("refund-get-sar");
	const sibling = { ...first, id: "re_second", amount: 3, status };
	charge.refunds = { refund: [first, sibling] };
	const state = fromTapCharge(charge, [first, sibling]);
	expect(state.operations?.filter((op) => op.kind === "refunded")).toHaveLength(2);
	checkBalances(state, 1050, 200, 0);
});

it.each([
	"moyasar",
	"tap",
])("%s excludes malformed private identifiers from discrepancy evidence", (name) => {
	const marker = "private-id-marker";
	const error = (() => {
		try {
			if (name === "moyasar") {
				const invoice = invoiceFixture("invoice-refunded-full");
				const payment = invoice.payments?.[0];
				if (!payment) throw new Error("missing payment fixture");
				payment.id = "https://example.test/private-id-marker";
				payment.refunded = payment.amount + 1;
				fromMoyasarInvoice(invoice);
			} else {
				const charge = chargeFixture("charge-captured-sar");
				const refund = {
					...refundFixture("refund-get-sar"),
					amount: 11,
					id: "re_https://example.test/private-id-marker",
				};
				charge.refunds = { refund: [refund] };
				fromTapCharge(charge);
			}
		} catch (error) {
			return error;
		}
		throw new Error("expected the invalid response to fail");
	})();
	expect(error).toBeInstanceOf(Error);
	const diagnostic = error as { refundIds?: readonly string[]; evidence?: readonly unknown[] };
	expect(JSON.stringify([diagnostic.refundIds, diagnostic.evidence])).not.toContain(marker);
});

it.each([
	"currency",
	"object",
])("an embedded-only refund with a contradictory %s is repairable from its own record", async (field) => {
	const charge = chargeFixture("charge-captured-sar");
	const refund = refundFixture("refund-get-sar");
	charge.refunds = { refund: [{ ...refund, [field]: field === "object" ? "charge" : "KWD" }] };
	const detailPath = `/v2/refunds/${refund.id}`;
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [], has_more: false } },
		{ method: "GET", path: detailPath, body: refund },
	]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: network.fetch,
	});
	const result = await provider.fetchOrder(charge.id, logs().ctx).catch((error: Error) => error);
	expect([network.calls.filter((call) => call.path === detailPath).length, result]).toEqual([
		1,
		expect.objectContaining({ refundedAmountMinor: 200 }),
	]);
});

// -------------------------------------------------------------------------------------------------
// Fixer's round-12 coverage beyond the reviewer's red tests.
// -------------------------------------------------------------------------------------------------

it("names an owned withheld sibling on every marked exit, but never a foreign-only one", () => {
	const owned = {
		...refundFixture("refund-get-sar"),
		id: "re_owned_pending",
		amount: 4,
		status: "PENDING",
	};
	const foreign = { ...owned, id: "re_foreign_only", charge_id: "chg_someone_else" };
	const excess = { ...refundFixture("refund-get-sar"), id: "re_excess", amount: 11 };
	const failed = { ...excess, id: "re_failed_sibling", amount: 3, status: "FAILED" };
	const exits = {
		excess: () => {
			const charge = chargeFixture("charge-captured-sar");
			charge.refunds = { refund: [excess, owned, foreign, failed] };
			return charge;
		},
		duplicate: () => {
			const charge = chargeFixture("charge-captured-sar");
			const twice = { ...excess, amount: 1 };
			charge.refunds = { refund: [twice, twice, owned, foreign, failed] };
			return charge;
		},
		uncaptured: () => {
			const charge = chargeFixture("charge-initiated-sar");
			charge.refunds = { refund: [{ ...excess, amount: 1 }, owned, foreign, failed] };
			return charge;
		},
	};
	for (const [exit, build] of Object.entries(exits)) {
		const charge = build();
		let error: unknown;
		try {
			fromTapCharge(charge, [], { withheldRefundIds: new Set([owned.id, foreign.id]) });
		} catch (caught) {
			error = caught;
		}
		expect(error, exit).toMatchObject({ discrepancy: true });
		const marked = error as {
			refundIds: readonly string[];
			evidence: { operation: { id: string } }[];
		};
		expect([...marked.refundIds].sort(), exit).toEqual([excess.id, failed.id, owned.id].sort());
		// The withheld amount is disputed: named, but it carries no money.
		expect(
			marked.evidence.map((entry) => entry.operation.id),
			exit,
		).not.toContain(owned.id);
	}
});

it("keeps a contradictory embedded summary as a named gap when its own read fails", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const good = { ...refundFixture("refund-get-sar"), id: "re_good" };
	const odd = { ...refundFixture("refund-get-sar"), id: "re_odd_summary", currency: "KWD" };
	charge.refunds = { refund: [good, odd] };
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${odd.id}`, status: 404, body: {} },
	]);
	const provider = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: network.fetch },
		{ sleep: noSleep },
	);
	const state = await provider.fetchOrder(charge.id, logs().ctx);
	expect(state.refundedAmountMinor).toBe(200);
	expect(state.operations?.map((op) => op.id)).toEqual([charge.id, good.id]);
	expect(state.incomplete).toContain(odd.id);
});

it("reads a refund whose embedded summary contradicts its listed copy's object, then books it", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const refund = refundFixture("refund-get-sar");
	charge.refunds = { refund: [{ ...refund, object: "charge" }] };
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [refund], has_more: false } },
		{ method: "GET", path: `/v2/refunds/${refund.id}`, body: refund },
	]);
	const provider = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: network.fetch },
		{ sleep: noSleep },
	);
	const state = await provider.fetchOrder(charge.id, logs().ctx);
	// Rewritten in round 26 (one key decision): the refund's own read still books the money, but its
	// summary of another object contradicts it (and states its key), so the key stays off the booking
	// and the read is a gap while that summary is shown.
	expect([state.refundedAmountMinor, state.incompleteKind]).toEqual([200, "gap"]);
	expect(state.operations?.find((op) => op.id === refund.id)?.requestKey).toBeUndefined();
});

it("keeps the money of a Tap refund with an unreadable ID as an unnamed gap", async () => {
	const marker = "private-id-marker";
	const charge = chargeFixture("charge-captured-sar");
	const unreadable = { ...refundFixture("refund-get-sar"), id: `re_${marker}.example`, amount: 3 };
	charge.refunds = { refund: [unreadable] };
	const state = fromTapCharge(charge);
	// Its success counts in the total (and the excess check), but nothing is booked or named.
	expect([state.refundedAmountMinor, state.operations?.map((op) => op.id)]).toEqual([
		300,
		[charge.id],
	]);
	expect(state.incomplete).toMatch(/not a Tap refund ID/);
	expect(JSON.stringify([state.operations, state.incomplete])).not.toContain(marker);
	// A listed row with an unreadable ID is counted in a fetch, never named or read. Since review
	// round 13 (important 4) its claimed success counts in the total like an embedded one.
	const listed = chargeFixture("charge-captured-sar");
	delete listed.refunds;
	const row = { ...refundFixture("refund-get-sar"), id: `re_https://example.test/${marker}` };
	const network = fakeFetch([
		{ method: "GET", path: `/v2/charges/${listed.id}`, body: listed },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [row], has_more: false } },
	]);
	const log = logs();
	const fetched = await createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: network.fetch },
		{ sleep: noSleep },
	).fetchOrder(listed.id, log.ctx);
	expect(network.calls).toHaveLength(2);
	expect(fetched.incomplete).toMatch(/1 listed refund not named/);
	expect(fetched.refundedAmountMinor).toBe(200);
	expect(JSON.stringify([fetched, log.warn])).not.toContain(marker);
});

it("treats a Moyasar settled payment with an unreadable ID as an unnamed discrepancy", () => {
	const invoice = invoiceFixture("invoice-paid");
	const payment = invoice.payments?.[0];
	if (!payment) throw new Error("missing payment fixture");
	payment.id = "pay-private-marker";
	let error: unknown;
	try {
		fromMoyasarInvoice(invoice);
	} catch (caught) {
		error = caught;
	}
	expect(error).toMatchObject({ discrepancy: true, refundIds: [], voidIds: [], evidence: [] });
	expect(String(error)).not.toContain("private-marker");
});

it("rejects a malformed Tap charge ID before any log line or request", async () => {
	const log = logs();
	const network = fakeFetch([]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: network.fetch,
	});
	const error = await provider
		.refund(
			"chg_private.marker",
			{ totalAmount: { currency: "SAR", amount: "2" }, idempotencyKey: "r12" },
			log.ctx,
		)
		.catch((caught: unknown) => caught);
	expect(error).toMatchObject({ code: "INVALID_RESOURCE_ID", rejected: true });
	expect(network.calls).toHaveLength(0);
	expect(JSON.stringify([log.warn, log.info, String(error)])).not.toContain("private.marker");
});

it("keeps a Tap TIMEDOUT charge open, without a page, and scrubs the reason", () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "TIMEDOUT";
	charge.response = { code: "801", message: "Timed Out at https://example.test/private-marker" };
	const state = fromTapCharge(charge, [], { now: fixtureClock });
	expect([state.status, state.checkoutUrl, state.attempts?.[0]?.status]).toEqual([
		"new",
		undefined,
		"initiated",
	]);
	expect(state.failureReason).toContain("(801)");
	expect(state.failureReason).not.toContain("private-marker");
	// A code that is not a short plain one is left out of the reason.
	charge.response = { code: "sk_test_Round12Marker", message: "Timed Out" };
	expect(fromTapCharge(charge).failureReason).toBe("Timed Out");
});

// Review round 13, important 2: a mada token is a token-funded card, so its PENDING page is
// actionable now (adapters-r13); whether it answers the requested method is a separate check.
it.each([
	["a wallet token", { object: "token", id: "tok_wallet", payment_method: "APPLE_PAY" }],
	["a card scheme on a hosted source", { object: "source", id: "src_all", payment_method: "VISA" }],
	["a scheme without a token ID", { object: "token", id: "src_card_x", payment_method: "VISA" }],
])("keeps a pending page withheld on %s", (_name, source) => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	charge.source = source;
	expect(fromTapCharge(charge, [], { now: fixtureClock }).checkoutUrl).toBeUndefined();
});

it("refuses a pending card-token page for a request limited to another method", async () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.status = "PENDING";
	charge.source = chargeFixture("charge-captured-sar").source;
	const network = fakeFetch([{ method: "POST", path: "/v2/charges", body: charge }]);
	const provider = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: network.fetch },
		{ sleep: noSleep, now: fixtureClock },
	);
	const mada = await provider
		.createCheckout(checkoutInput({ allowedMethods: ["mada"] }), logs().ctx)
		.catch((caught: unknown) => caught);
	expect(mada).toBeInstanceOf(Error);
	expect(String(mada)).toMatch(/authenticates a card/);
	const card = fakeFetch([{ method: "POST", path: "/v2/charges", body: charge }]);
	const result = await createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: card.fetch },
		{ sleep: noSleep, now: fixtureClock },
	).createCheckout(checkoutInput({ allowedMethods: ["card"] }), logs().ctx);
	expect(result.checkoutUrl).toBe(charge.transaction?.url);
});

it("drops credential fields in any spelling from both providers' diagnostics", () => {
	const marker = "r12-credential-marker";
	const body = {
		id: "chg_x",
		metadata: {
			Password: marker,
			passwd: marker,
			apiKey: marker,
			"API-KEY": marker,
			Card_Number: marker,
			cvv: marker,
			client_secret: marker,
			note: `password=${marker}`,
			kept: "visible",
		},
	};
	const copies = [tapDiagnosticPayload(body), scrubMoyasarDiagnostic(body)];
	expect(JSON.stringify(copies)).not.toContain(marker);
	expect(JSON.stringify(copies)).toContain("visible");
});

it("keeps a valid provider code verbatim and redacts a malformed one", async () => {
	const network = fakeFetch([
		{
			method: "GET",
			path: "/v2/charges/chg_valid",
			status: 400,
			body: tapError("1143", "Invalid"),
		},
		{
			method: "GET",
			path: "/v2/charges/chg_odd",
			status: 400,
			body: { errors: [{ code: "https://example.test/private", description: "Invalid" }] },
		},
	]);
	const client = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: network.fetch },
		{ sleep: noSleep },
	).client;
	expect(await client.retrieveCharge("chg_valid").catch((e: unknown) => e)).toMatchObject({
		providerCode: "1143",
	});
	const odd = await client.retrieveCharge("chg_odd").catch((e: unknown) => e);
	expect(odd).toMatchObject({ providerCode: "[redacted]", status: 400 });
	expect(JSON.stringify(odd)).not.toContain("example.test");
});

it.each([
	["checkout item", "item"],
	["Moyasar refund", "refund"],
])("keeps rejected amount text out of a %s error", async (_name, kind) => {
	const marker = "https://example.test/private-amount-marker";
	const provider = moyasarApi().provider;
	const run =
		kind === "item"
			? provider.createCheckout(
					checkoutInput({
						items: [{ name: "x", quantity: 1, unitPrice: { currency: "SAR", amount: marker } }],
					}),
					logs().ctx,
				)
			: provider.refund(
					"9b6e3c0e-1f0e-4d9a-9a54-6f2f7c1f2a10",
					{ totalAmount: { currency: "SAR", amount: marker }, idempotencyKey: "r12" },
					logs().ctx,
				);
	const error = await run.then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toMatchObject({ code: "INVALID_AMOUNT", rejected: true });
	const cause = (error as { cause?: { code?: string; input?: unknown } }).cause;
	expect([cause?.code, cause?.input]).toEqual(["INVALID_FORMAT", undefined]);
	expect(String(error) + JSON.stringify(error)).not.toContain("private-amount-marker");
});

it("makes no verification read for a zero budget", async () => {
	const client = moyasarApi().provider.client;
	const old = apiBody<MoyasarWebhook>("webhook-verify-ok");
	const created = { ...old, id: "6b5d0731-3e1c-41a8-9cef-246ee68515ce", verified: false };
	vi.spyOn(client, "listWebhooks").mockResolvedValue({ webhooks: [old] });
	vi.spyOn(client, "createWebhook").mockResolvedValue(created);
	const get = vi.spyOn(client, "getWebhook").mockResolvedValue({ ...created, verified: true });
	const remove = vi.spyOn(client, "deleteWebhook").mockResolvedValue(undefined);
	const result = await ensureMoyasarWebhook({
		client,
		url: old.url,
		events: old.events,
		recreate: true,
		verificationTimeoutMs: 0,
		sharedSecret: "fixture-only",
	});
	expect([get.mock.calls.length, remove.mock.calls.length, result.retained]).toEqual([
		0,
		0,
		[old.id],
	]);
});

it("names a voided authorization's release beside its refunds on a marked exit", () => {
	const authorization = {
		...chargeFixture("charge-initiated-sar"),
		id: "auth_r12_void",
		object: "authorize",
		status: "VOID",
		refunds: { refund: [{ id: "re_on_void", amount: 2, currency: "SAR", status: "REFUNDED" }] },
	};
	let error: unknown;
	try {
		fromTapCharge(authorization);
	} catch (caught) {
		error = caught;
	}
	expect(error).toMatchObject({
		discrepancy: true,
		refundIds: ["re_on_void"],
		voidIds: ["auth_r12_void"],
	});
	const evidence = (error as { evidence: { operation: { id: string; amountMinor: number } }[] })
		.evidence;
	expect(
		evidence.find((entry) => entry.operation.id === "auth_r12_void")?.operation.amountMinor,
	).toBe(1050);
});
