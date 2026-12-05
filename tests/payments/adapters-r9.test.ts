/**
 * Round-9 adapter review: the reviewer's adapter-side repros, ported (the first block), and further
 * cases for each fix (the `describe` blocks after it). The mixed-version Moyasar deletion (B1) is a
 * deployment condition, documented in docs/providers/moyasar.md, so its repro is not ported. The
 * two engine-path repros (Tap discovery clearing a block, Moyasar's preflight discrepancy) belong
 * to the engine; their adapter halves are covered here: the Tap snapshot reports `incomplete`, and
 * Moyasar's preflight throws with a discrepancy-marked cause. See docs/providers/tap.md and
 * docs/providers/moyasar.md, "Review round 9".
 */
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isDefinitiveRejection, PaymentProviderError } from "../../src/payments/core/errors";
import {
	fromMoyasarInvoice,
	MOYASAR_ORDER_REFERENCE_KEY,
	moyasarPaymentMoney,
	moyasarToCanonicalEvents,
} from "../../src/payments/providers/moyasar/adapter";
import type { MoyasarWebhook } from "../../src/payments/providers/moyasar/types";
import { ensureMoyasarWebhook } from "../../src/payments/providers/moyasar/webhook";
import { fromTapCharge, TAP_BENEFITPAY_SOURCE_ID } from "../../src/payments/providers/tap/adapter";
import { createTapProvider, TAP_CAPABILITIES } from "../../src/payments/providers/tap/provider";
import type { TapRefund } from "../../src/payments/providers/tap/types";
import { makeInstance } from "./_harness";
import { moyasarApi } from "./_moyasar-api";
import { tapApi } from "./_tap-api";
import {
	apiBody,
	createdInvoiceBody,
	invoiceFixture,
	checkoutInput as invoiceInput,
	paymentFixture,
	silentContext,
} from "./providers/moyasar/helpers";
import {
	chargeFixture,
	checkoutInput,
	fakeFetch,
	fixtureClock,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
} from "./providers/tap/helpers";

const ctx = silentContext();
function tap(routes: ReturnType<typeof fakeFetch>) {
	return createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: routes.fetch },
		{ now: fixtureClock },
	);
}

// ---------------------------------------------------------------------------------------------
// The reviewer's repros
// ---------------------------------------------------------------------------------------------

it("reports a Tap snapshot incomplete when the refund collection that showed a discrepancy fails", async () => {
	const charge = chargeFixture("charge-captured-sar");
	delete charge.refunds;
	const excess: TapRefund = { ...refundFixture("refund-get-sar"), id: "re_excess", amount: 11 };
	const listed = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", body: { refunds: [excess], has_more: false } },
		// Changed in the F11-1 fix (live round 11): a settled row the charge does not embed is booked
		// from its own read.
		{ method: "GET", path: `/v2/refunds/${excess.id}`, body: excess },
	]);
	await expect(tap(listed).fetchOrder(charge.id, ctx)).rejects.toMatchObject({
		discrepancy: true,
	});
	const failing = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{ method: "POST", path: "/v2/refunds/list", error: new Error("collection unavailable") },
	]);
	const snapshot = await tap(failing).fetchOrder(charge.id, ctx);
	// The refunds it shows are still facts, but it proves nothing about the ones it could not read.
	expect(snapshot.refundedAmountMinor).toBe(0);
	expect(snapshot.incomplete).toMatch(/listing refunds failed/);
});

it("rejects an empty Moyasar attempt key before sending a direct refund", async () => {
	const { provider } = moyasarApi();
	const invoice = invoiceFixture("invoice-paid");
	vi.spyOn(provider.client, "getInvoice").mockResolvedValue(invoice);
	const send = vi
		.spyOn(provider.client, "refundPayment")
		.mockRejectedValue(new Error("connection lost"));
	vi.spyOn(provider.client, "getPayment").mockRejectedValue(new Error("read unavailable"));
	const result = await provider
		.refund(
			invoice.id,
			{
				idempotencyKey: "",
				totalAmount: { amount: "2.00", currency: "SAR" },
			},
			silentContext(),
		)
		.catch(() => undefined);
	const readable = result
		? await provider.fetchRefund(invoice.id, result.refundId).then(
				() => true,
				() => false,
			)
		: undefined;
	expect({ sends: send.mock.calls.length, readable }).toEqual({ sends: 0, readable: undefined });
});

it("treats a missing Moyasar payments collection as incomplete evidence", () => {
	const invoice = invoiceFixture("invoice-paid");
	delete invoice.payments;
	expect(() => fromMoyasarInvoice(invoice)).toThrowError(
		expect.objectContaining({ discrepancy: false }),
	);
});

it("checks the owners before counting two settled Moyasar payments", () => {
	const invoice = invoiceFixture("invoice-paid");
	const own = paymentFixture("payment-paid");
	invoice.payments = [
		{ ...own, invoice_id: invoice.id },
		{
			...own,
			id: "33b2ada9-c3fe-486e-9f3c-c2a9e9cb5cdf",
			invoice_id: "88d20b66-53a8-4559-af2f-fb049c310af1",
		},
	];
	expect(() => fromMoyasarInvoice(invoice)).toThrowError(
		expect.objectContaining({ discrepancy: false }),
	);
});

it.each([
	"authorized",
	"failed",
	"initiated",
])("marks a positive captured amount on a %s Moyasar payment", (status) => {
	const payment = { ...paymentFixture("payment-paid"), status, captured: 100 };
	expect(() => moyasarPaymentMoney(payment)).toThrowError(
		expect.objectContaining({ discrepancy: true }),
	);
});

it("does not treat a foreign Tap refund as evidence of money on an uncaptured charge", () => {
	const charge = chargeFixture("charge-initiated-sar");
	charge.refunds = { refund: [{ ...refundFixture("refund-get-sar"), charge_id: "chg_other" }] };
	try {
		const state = fromTapCharge(charge);
		expect(state.refundedAmountMinor).toBe(0);
	} catch (error) {
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect((error as PaymentProviderError).discrepancy).toBe(false);
	}
});

it("keeps merchant routing URLs out of a Tap adapter identity error body", async () => {
	const charge = chargeFixture("charge-initiated-sar");
	const reference = "https://merchant.example/order/private-order-marker";
	charge.reference = { ...charge.reference, order: reference };
	const routes = fakeFetch([{ method: "POST", path: "/v2/charges", body: charge }]);
	const p = createTapProvider(
		{ secretKey: TAP_FIXTURE_SECRET_KEY, fetch: routes.fetch },
		{ now: fixtureClock },
	);
	const error = await p
		.createCheckout(
			checkoutInput({
				orderReferenceId: reference,
				allowedMethods: ["mada"],
			}),
			silentContext(),
		)
		.catch((cause: unknown) => cause);
	expect(error).toBeInstanceOf(PaymentProviderError);
	expect(JSON.stringify((error as PaymentProviderError).body)).not.toContain(
		"private-order-marker",
	);
});

it("enforces the documented BHD restriction on the configured BenefitPay hosted source", () => {
	expect(() =>
		createTapProvider({
			secretKey: TAP_FIXTURE_SECRET_KEY,
			defaultSourceId: "src_benefitpay",
			currencies: ["SAR"],
		}),
	).toThrow();
});

const root = "tests/fixtures/tap";
const jsonFiles = readdirSync(root, { recursive: true, encoding: "utf8" })
	.filter((f) => f.endsWith(".json"))
	.sort();

it("covers every Tap recording and distinguishes API responses from webhook deliveries", () => {
	expect(jsonFiles).toHaveLength(30);
	expect(jsonFiles.filter((f) => f.startsWith("webhooks/"))).toHaveLength(8);
	for (const path of jsonFiles.filter((f) => !f.startsWith("webhooks/"))) {
		const object = JSON.parse(readFileSync(join(root, path), "utf8"));
		expect(object.rawBody, path).toBeUndefined();
		expect(object.headers?.hashstring, path).toBeUndefined();
	}
});

it.each(jsonFiles.filter((f) => f.startsWith("webhooks/")))("independently verifies %s", (path) => {
	const { rawBody, headers } = JSON.parse(readFileSync(join(root, path), "utf8"));
	const body = JSON.parse(rawBody);
	const places = ["KWD", "BHD", "OMR", "JOD"].includes(body.currency) ? 3 : 2;
	const [whole, fraction = ""] = String(body.amount).split(".");
	expect(fraction.length).toBeLessThanOrEqual(places);
	const amount = `${whole}.${fraction.padEnd(places, "0")}`;
	const created = body.object === "refund" ? body.created : body.transaction.created;
	const fields = [
		"x_id",
		body.id,
		"x_amount",
		amount,
		"x_currency",
		body.currency,
		"x_gateway_reference",
		body.reference?.gateway ?? "",
		"x_payment_reference",
		body.reference?.payment ?? "",
		"x_status",
		body.status,
		"x_created",
		created,
	];
	const digest = createHmac("sha256", TAP_FIXTURE_SECRET_KEY).update(fields.join("")).digest("hex");
	expect(digest).toBe(headers.hashstring);
});

it("throws Moyasar's refund preflight discrepancy with its mark intact and sends nothing", async () => {
	const { provider } = moyasarApi();
	const invoice = invoiceFixture("invoice-paid");
	const [payment] = invoice.payments ?? [];
	if (!payment) throw new Error("fixture has no payment");
	payment.refunded = 1100;
	vi.spyOn(provider.client, "getInvoice").mockResolvedValue(invoice);
	const send = vi.spyOn(provider.client, "refundPayment");
	const error = await provider
		.refund(
			invoice.id,
			{ idempotencyKey: "preflight", totalAmount: { amount: "1.00", currency: "SAR" } },
			ctx,
		)
		.catch((cause: unknown) => cause);
	expect(send).not.toHaveBeenCalled();
	// Nothing left the process (rejected), and the cause the engine's wrapper receives is the
	// discrepancy the read proved. Carrying the mark to the top level is the wrapper's job
	// (core/errors.ts `rejectedBeforeDispatch`); nothing in the provider strips it.
	expect(isDefinitiveRejection(error)).toBe(true);
	const cause = (error as PaymentProviderError).cause;
	expect(cause).toBeInstanceOf(PaymentProviderError);
	expect((cause as PaymentProviderError).discrepancy).toBe(true);
});

it("counts an old webhook already removed by a parallel rotation as gone", async () => {
	const { client } = moyasarApi().provider;
	const old = apiBody<MoyasarWebhook>("webhook-verify-ok");
	const next = { ...old, id: "11df7046-83fb-4783-a641-124d6372455a", verified: true };
	vi.spyOn(client, "listWebhooks").mockResolvedValue({ webhooks: [old] });
	vi.spyOn(client, "createWebhook").mockResolvedValue(next);
	vi.spyOn(client, "deleteWebhook").mockRejectedValue(
		new PaymentProviderError("moyasar", "Not found", { status: 404 }),
	);
	const result = await ensureMoyasarWebhook({
		client,
		url: old.url,
		events: old.events,
		sharedSecret: "new",
		recreate: true,
	});
	expect(result.retained).toEqual([]);
});

it("dispatches the same Tap refund key on recovery and performs only reads on operator resolution", async () => {
	const api = tapApi();
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Review order",
				customer: { email: "buyer@test.com", name: "Sara Ahmed" },
			}),
		},
	});
	expect(
		(
			await t.http("POST", "/gcc-payments/checkout", {
				headers: t.user,
				body: { provider: "tap", orderReferenceId: "key-preservation" },
			})
		).status,
	).toBe(200);
	const admin = (path: string, body = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${api.lastId()}/${path}`, {
			headers: t.adminHeaders,
			body,
		});
	api.show("charge-captured-sar");
	expect((await admin("reconcile")).status).toBe(200);
	const body = { totalAmount: { amount: "2.00", currency: "SAR" }, merchantRefundId: "key-test" };
	api.onRefund = () => {
		throw new Error("response lost");
	};
	const lost = await admin("refund", body);
	expect(lost.body.code).toBe("REFUND_OUTCOME_UNKNOWN");
	t.ageCommands();
	await admin("refund", body);
	const sends = () => api.requests.filter((r) => r.method === "POST" && r.path === "/v2/refunds");
	const keys = sends().map((r) => (r.body?.reference as { idempotent: string }).idempotent);
	expect(keys).toHaveLength(2);
	expect(keys[0]).toMatch(/^gccp-/);
	expect(keys[1]).toBe(keys[0]);
	t.ageCommands();
	const actual = api.refundOnProvider(2, { merchant: "key-test", idempotent: keys[0] });
	expect(
		(
			await admin("resolve-command", {
				outcome: "applied",
				commandId: lost.body.commandId,
				refundId: actual.id,
			})
		).status,
	).toBe(200);
	expect(sends()).toHaveLength(2);
	expect(t.orderRow().refundedAmountMinor).toBe(200);
});

it("preserves a verified refund from a readable Tap page when the continuation is unavailable", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const refund = refundFixture("refund-get-sar");
	const firstPage = [
		refund,
		...Array.from({ length: 49 }, (_, i) => ({
			...refund,
			id: `re_declined_${i}`,
			status: "DECLINED",
		})),
	];
	charge.refunds = { refund: firstPage.slice(1) };
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{
			method: "POST",
			path: "/v2/refunds/list",
			times: 1,
			body: { refunds: firstPage, has_more: true },
		},
		{ method: "POST", path: "/v2/refunds/list", status: 503, body: {} },
		{ method: "GET", path: `/v2/refunds/${refund.id}`, body: refund },
	]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: routes.fetch,
	});
	const snapshot = await provider.fetchOrder(charge.id, silentContext()).catch(() => undefined);
	expect(routes.calls.filter((r) => r.path === "/v2/refunds/list")).toHaveLength(2);
	expect((await provider.fetchRefund(charge.id, refund.id, silentContext())).amountMinor).toBe(200);
	// Failure is also valid. Returning a successful snapshot at zero conceals a known refund.
	if (snapshot) expect(snapshot.refundedAmountMinor).toBe(200);
});

it("resolves two conflicting unembedded Tap copies through their available individual GET", async () => {
	const charge = chargeFixture("charge-captured-sar");
	const refund = refundFixture("refund-get-sar");
	delete charge.refunds;
	const routes = fakeFetch([
		{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
		{
			method: "POST",
			path: "/v2/refunds/list",
			body: { refunds: [refund, { ...refund, currency: "KWD" }], has_more: false },
		},
		{ method: "GET", path: `/v2/refunds/${refund.id}`, body: refund },
	]);
	const provider = createTapProvider({
		secretKey: TAP_FIXTURE_SECRET_KEY,
		fetch: routes.fetch,
	});
	const snapshot = await provider.fetchOrder(charge.id, silentContext());
	expect(snapshot.refundedAmountMinor).toBe(200);
});

// ---------------------------------------------------------------------------------------------
// B2 and I4: Tap discovery marks a partial snapshot `incomplete` and keeps what it read
// ---------------------------------------------------------------------------------------------

describe("blocker 2 / important 4: a partial Tap refund discovery is reported, not hidden", () => {
	function captured() {
		const charge = chargeFixture("charge-captured-sar");
		delete charge.refunds;
		return charge;
	}

	it("reports no `incomplete` when every page was read and every row booked", async () => {
		const charge = captured();
		const refund = refundFixture("refund-get-sar");
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [refund], has_more: false } },
			// Changed in the F11-1 fix (live round 11): the settled row is booked from its own read.
			{ method: "GET", path: `/v2/refunds/${refund.id}`, body: refund },
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		expect(snapshot.refundedAmountMinor).toBe(200);
		expect(snapshot.incomplete).toBeUndefined();
	});

	it("keeps the first page and names the failed continuation", async () => {
		const charge = captured();
		const refund = refundFixture("refund-get-sar");
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				times: 1,
				body: { refunds: [refund], has_more: true },
			},
			{ method: "POST", path: "/v2/refunds/list", error: new Error("connection reset") },
			// Changed in the F11-1 fix (live round 11): the settled row is booked from its own read.
			{ method: "GET", path: `/v2/refunds/${refund.id}`, body: refund },
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		expect(snapshot.refundedAmountMinor).toBe(200);
		expect(snapshot.operations?.map((op) => op.id)).toContain(refund.id);
		expect(snapshot.incomplete).toMatch(/listing refunds failed on page 2/);
	});

	it("marks a list that says more follow but gives no rows to continue from", async () => {
		const charge = captured();
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [], has_more: true } },
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		expect(snapshot.incomplete).toMatch(/cannot continue/);
	});

	it("marks a snapshot that withholds an embedded refund it could not verify", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const refund = refundFixture("refund-get-sar");
		charge.refunds = { refund: [{ ...refund, charge_id: "chg_somewhere_else" }] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${refund.id}`, status: 503, body: {} },
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		expect(snapshot.refundedAmountMinor).toBe(0);
		expect(snapshot.incomplete).toContain(`refund ${refund.id} withheld`);
	});

	it("marks a snapshot from `fromTapCharge` that names withheld refunds", () => {
		const charge = chargeFixture("charge-captured-sar");
		const refund = refundFixture("refund-get-sar");
		charge.refunds = { refund: [refund] };
		const state = fromTapCharge(charge, [], { withheldRefundIds: new Set([refund.id]) });
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.incomplete).toMatch(/withheld until a consistent read/);
		expect(fromTapCharge(charge).incomplete).toBeUndefined();
	});

	// Round 14 (decision 3): a settled row naming this charge is the charge's refund, in its mode
	// (the charge was read with this key). Rewritten in the F11-1 fix (live round 11): a settled row
	// the charge does not embed is booked without its own read only when the pass corroborates it.
	// Here the charge's entry corroborates it, so no read is made; without the entry, its failed read
	// leaves it out as a gap.
	it("books an unlisted settled row that states no mode without re-reading it", async () => {
		const charge = captured();
		const refund = refundFixture("refund-get-sar");
		const modeless = { ...refund, live_mode: undefined };
		charge.refunds = {
			refund: [
				{ id: refund.id, amount: refund.amount, currency: refund.currency, status: refund.status },
			],
		};
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [modeless], has_more: false } },
			{ method: "GET", path: `/v2/refunds/${refund.id}`, status: 503, body: {} },
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		expect(snapshot.refundedAmountMinor).toBe(200);
		expect(snapshot.incomplete).toBeUndefined();
		expect(routes.calls.filter((call) => call.method === "GET")).toHaveLength(1);
		const bare = captured();
		const unread = await tap(
			fakeFetch([
				{ method: "GET", path: `/v2/charges/${bare.id}`, body: bare },
				{
					method: "POST",
					path: "/v2/refunds/list",
					body: { refunds: [modeless], has_more: false },
				},
				{ method: "GET", path: `/v2/refunds/${refund.id}`, status: 503, body: {} },
			]),
		).fetchOrder(bare.id, ctx);
		expect(unread.refundedAmountMinor).toBe(0);
		expect(unread.incompleteKind).toBe("gap");
	});
});

// ---------------------------------------------------------------------------------------------
// I9: a mixed same-ID group goes through the individual read
// ---------------------------------------------------------------------------------------------

describe("important 9: one contradictory Tap copy never hides a plausible one", () => {
	it("leaves a mixed group out, and says so, when its individual read fails", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const refund = refundFixture("refund-get-sar");
		delete charge.refunds;
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { refunds: [refund, { ...refund, object: "charge" }], has_more: false },
			},
			{ method: "GET", path: `/v2/refunds/${refund.id}`, status: 503, body: {} },
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		expect(routes.calls.some((call) => call.path === `/v2/refunds/${refund.id}`)).toBe(true);
		expect(snapshot.refundedAmountMinor).toBe(0);
		expect(snapshot.incomplete).toContain(`refund ${refund.id} was left out`);
	});

	// Review round 10, important 7 reverses the skip: a plausible refund ID gets one bounded read, and
	// the gap stays only when that read cannot settle the row (here, no detail is available).
	it("reads a lone copy in another currency once, and reports the gap when the read fails", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const refund = refundFixture("refund-get-sar");
		delete charge.refunds;
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { refunds: [{ ...refund, currency: "KWD" }], has_more: false },
			},
		]);
		const snapshot = await tap(routes).fetchOrder(charge.id, ctx);
		const reads = routes.calls.filter((call) => call.path.startsWith("/v2/refunds/re_"));
		// One read (with the client's bounded GET retries), of this refund only.
		expect(new Set(reads.map((call) => call.path))).toEqual(new Set([`/v2/refunds/${refund.id}`]));
		expect(snapshot.refundedAmountMinor).toBe(0);
		expect(snapshot.incomplete).toMatch(/currency mismatch/);
	});
});

// ---------------------------------------------------------------------------------------------
// I8: only owned Tap refunds are money evidence
// ---------------------------------------------------------------------------------------------

describe("important 8: a foreign embedded refund is an identity problem, not money", () => {
	it("withholds the foreign entry on an uncaptured charge and reports the snapshot incomplete", () => {
		const charge = chargeFixture("charge-initiated-sar");
		const refund = refundFixture("refund-get-sar");
		charge.refunds = { refund: [{ ...refund, charge_id: "chg_other" }] };
		const state = fromTapCharge(charge);
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.operations?.some((op) => op.kind === "refunded")).toBe(false);
		expect(state.incomplete).toContain(refund.id);
	});

	it("still marks an owned refund on an uncaptured charge as a discrepancy", () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.refunds = { refund: [refundFixture("refund-get-sar")] };
		expect(() => fromTapCharge(charge)).toThrowError(
			expect.objectContaining({ discrepancy: true }),
		);
	});

	it("treats an entry stating the other mode like a foreign one", () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.refunds = { refund: [{ ...refundFixture("refund-get-sar"), live_mode: true }] };
		expect(fromTapCharge(charge, [], { liveMode: false }).refundedAmountMinor).toBe(0);
	});
});

// ---------------------------------------------------------------------------------------------
// I2: exception bodies carry the diagnostic copy
// ---------------------------------------------------------------------------------------------

describe("important 2: identity errors never carry a merchant's private URL", () => {
	const reference = "https://merchant.example/order/private-order-marker";

	it("scrubs `gcc_order_reference` in a Moyasar identity error body", async () => {
		const { provider } = moyasarApi();
		const input = invoiceInput({ orderReferenceId: reference });
		const created = createdInvoiceBody(input.idempotencyKey);
		vi.spyOn(provider.client, "createInvoice").mockResolvedValue({
			...created,
			amount: created.amount + 100,
			metadata: { ...created.metadata, [MOYASAR_ORDER_REFERENCE_KEY]: reference },
		});
		const error = await provider.createCheckout(input, ctx).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(PaymentProviderError);
		const body = JSON.stringify((error as PaymentProviderError).body);
		expect(body).toContain(MOYASAR_ORDER_REFERENCE_KEY);
		expect(body).not.toContain("private-order-marker");
	});

	it("scrubs a Moyasar mapping error body too", () => {
		const payload = {
			type: "invoice_canceled",
			// No invoice ID: the event cannot be routed, so the mapping throws with the payload.
			data: { metadata: { [MOYASAR_ORDER_REFERENCE_KEY]: reference } },
		};
		let caught: unknown;
		try {
			moyasarToCanonicalEvents(payload);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(PaymentProviderError);
		const body = JSON.stringify((caught as PaymentProviderError).body);
		expect(body).toContain(MOYASAR_ORDER_REFERENCE_KEY);
		expect(body).not.toContain("private-order-marker");
	});

	it("scrubs Tap's discrepancy body, which quotes the charge", () => {
		const charge = chargeFixture("charge-initiated-sar");
		charge.reference = { ...charge.reference, order: reference };
		charge.refunds = { refund: [refundFixture("refund-get-sar")] };
		let caught: unknown;
		try {
			fromTapCharge(charge);
		} catch (error) {
			caught = error;
		}
		expect((caught as PaymentProviderError).discrepancy).toBe(true);
		expect(JSON.stringify((caught as PaymentProviderError).body)).not.toContain(
			"private-order-marker",
		);
	});

	it("keeps the routing copy verbatim: a snapshot still names the merchant's reference", () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.reference = { ...charge.reference, order: reference };
		expect(fromTapCharge(charge).orderReferenceId).toBe(reference);
	});
});

// ---------------------------------------------------------------------------------------------
// I3: BenefitPay settles only in BHD
// ---------------------------------------------------------------------------------------------

describe("important 3: BenefitPay is BHD-only", () => {
	it("accepts BenefitPay as the default source on a provider that enables BHD", () => {
		const provider = createTapProvider({
			secretKey: TAP_FIXTURE_SECRET_KEY,
			defaultSourceId: TAP_BENEFITPAY_SOURCE_ID,
			currencies: ["BHD", "SAR"],
		});
		expect(provider.supportedCurrencies).toEqual(["BHD", "SAR"]);
	});

	it("refuses a SAR checkout on its BenefitPay page before any request", async () => {
		const routes = fakeFetch([]);
		const provider = createTapProvider(
			{
				secretKey: TAP_FIXTURE_SECRET_KEY,
				fetch: routes.fetch,
				defaultSourceId: TAP_BENEFITPAY_SOURCE_ID,
				currencies: ["BHD", "SAR"],
			},
			{ now: fixtureClock },
		);
		const error = await provider
			.createCheckout(checkoutInput(), ctx)
			.catch((cause: unknown) => cause);
		expect(isDefinitiveRejection(error)).toBe(true);
		expect(routes.calls).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------------------------
// I1, I6, I7: Moyasar refund keys, capture statuses and the payments collection
// ---------------------------------------------------------------------------------------------

describe("important 1: a Moyasar refund needs a readable request key", () => {
	it("rejects a whitespace key before reading or sending anything", async () => {
		const { provider } = moyasarApi();
		const read = vi.spyOn(provider.client, "getInvoice");
		const send = vi.spyOn(provider.client, "refundPayment");
		const error = await provider
			.refund(
				"invoice",
				{ idempotencyKey: "   ", totalAmount: { amount: "2.00", currency: "SAR" } },
				ctx,
			)
			.catch((cause: unknown) => cause);
		expect(isDefinitiveRejection(error)).toBe(true);
		expect(read).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	});
});

describe("important 6: a status that precludes capture cannot report one", () => {
	it.each([
		"verified",
		"expired",
		"abandoned",
		"canceled",
	])("marks a positive captured amount on a %s payment too", (status) => {
		const payment = { ...paymentFixture("payment-paid"), status, captured: 100 };
		expect(() => moyasarPaymentMoney(payment)).toThrowError(
			expect.objectContaining({ discrepancy: true }),
		);
	});

	it("keeps the ordinary purchase: paid with nothing in the manual-capture field", () => {
		const payment = { ...paymentFixture("payment-paid"), status: "paid", captured: 0 };
		expect(moyasarPaymentMoney(payment).capturedMinor).toBe(payment.amount);
	});

	it("reads an authorized payment with nothing captured as no capture", () => {
		const payment = { ...paymentFixture("payment-paid"), status: "authorized", captured: 0 };
		expect(moyasarPaymentMoney(payment).capturedMinor).toBe(0);
	});
});

describe("important 7: a full Moyasar invoice read proves its payments before its money", () => {
	it("fails a detail read without `payments` as a retryable shape error", async () => {
		const { provider } = moyasarApi();
		const invoice = invoiceFixture("invoice-paid");
		delete invoice.payments;
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(invoice);
		const error = await provider.fetchOrder(invoice.id, ctx).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect((error as PaymentProviderError).discrepancy).toBe(false);
		expect(isDefinitiveRejection(error)).toBe(false);
	});

	it("reads an explicitly empty collection as no payment", () => {
		const invoice = { ...invoiceFixture("invoice-created"), payments: [] };
		expect(fromMoyasarInvoice(invoice).capturedAmountMinor).toBe(0);
	});

	it("names a foreign payment as an identity error even when it is the only settled one", () => {
		const invoice = invoiceFixture("invoice-paid");
		invoice.payments = (invoice.payments ?? []).map((payment) => ({
			...payment,
			invoice_id: "88d20b66-53a8-4559-af2f-fb049c310af1",
		}));
		expect(() => fromMoyasarInvoice(invoice)).toThrowError(
			expect.objectContaining({
				discrepancy: false,
				message: expect.stringMatching(/another invoice/),
			}),
		);
	});

	it("still marks two settled payments of this invoice as a discrepancy", () => {
		const invoice = invoiceFixture("invoice-paid");
		const own = paymentFixture("payment-paid");
		invoice.payments = [
			{ ...own, invoice_id: invoice.id },
			{ ...own, id: "33b2ada9-c3fe-486e-9f3c-c2a9e9cb5cdf", invoice_id: invoice.id },
		];
		expect(() => fromMoyasarInvoice(invoice)).toThrowError(
			expect.objectContaining({ discrepancy: true }),
		);
	});

	it("never reports a Moyasar snapshot incomplete: a whole read or a throw", async () => {
		const { provider } = moyasarApi();
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(invoiceFixture("invoice-paid"));
		const snapshot = await provider.fetchOrder(invoiceFixture("invoice-paid").id, ctx);
		expect(snapshot.incomplete).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------------------------
// N1 and the refund-key qualification
// ---------------------------------------------------------------------------------------------

describe("nit 1: a webhook a concurrent rotation already deleted is gone", () => {
	it("reports the 404 webhook as deleted and keeps a refused one", async () => {
		const { client } = moyasarApi().provider;
		const old = apiBody<MoyasarWebhook>("webhook-verify-ok");
		const other = { ...old, id: "5a0bb0e2-4d38-4a05-8f0f-2f0c64f0a7b1" };
		const next = { ...old, id: "11df7046-83fb-4783-a641-124d6372455a", verified: true };
		vi.spyOn(client, "listWebhooks").mockResolvedValue({ webhooks: [old, other] });
		vi.spyOn(client, "createWebhook").mockResolvedValue(next);
		vi.spyOn(client, "deleteWebhook").mockImplementation(async (id) => {
			if (id === old.id) {
				throw new PaymentProviderError("moyasar", "Not found", {
					status: 404,
					providerCode: "record_not_found",
				});
			}
			throw new PaymentProviderError("moyasar", "Forbidden", { status: 403 });
		});
		const result = await ensureMoyasarWebhook({
			client,
			url: old.url,
			events: old.events,
			sharedSecret: "new",
			recreate: true,
		});
		expect(result.deleted).toEqual([old.id]);
		expect(result.retained).toEqual([other.id]);
	});
});

it("keeps Tap's strict refund key policy", () => {
	expect(TAP_CAPABILITIES.refundsCarryRequestKey).toBe(true);
});
