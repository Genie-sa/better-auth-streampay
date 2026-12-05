/**
 * Round-6 adapter review: the Tap and Moyasar findings outside the engine-owned refund paths
 * (findings 2-10, 12 and 13), ported from the review suite with its controls, plus the cases behind
 * each fix. Findings 1 and 11 (Moyasar SADAD source change, stale-attempt identity) live with the
 * engine's refund code and are not here.
 */
import { describe, expect, it, vi } from "vitest";
import { observedOrderOf, PaymentProviderError } from "../../src/payments/core/errors";
import { scrubMoyasarRaw } from "../../src/payments/providers/moyasar/adapter";
import { MoyasarClient } from "../../src/payments/providers/moyasar/client";
import {
	fromTapCharge,
	minorToTapAmount,
	TAP_EXPIRY_METADATA_KEY,
	tapAmountToMinor,
	tapCheckoutExpiresAt,
	toTapChargeRequest,
} from "../../src/payments/providers/tap/adapter";
import { TapClient } from "../../src/payments/providers/tap/client";
import { chargeSearchPeriod, createTapProvider } from "../../src/payments/providers/tap/provider";
import { sanitizeTapPayload } from "../../src/payments/providers/tap/webhook";
import { moyasarApi } from "./_moyasar-api";
import { tapApi } from "./_tap-api";
import { invoiceFixture, silentContext } from "./providers/moyasar/helpers";
import {
	chargeFixture,
	checkoutInput,
	fakeFetch,
	refundFixture,
	TAP_FIXTURE_SECRET_KEY,
	tapError,
} from "./providers/tap/helpers";

const ctx = silentContext();
const HOUR = 3600000;
const DAY = 24 * HOUR;
const MINUTE = 60000;
const request = {
	idempotencyKey: "review",
	merchantRefundId: "merchant",
	currency: "SAR" as const,
	amountMinor: 200,
};
const keyed = () => ({
	...refundFixture("refund-get-sar"),
	reference: { idempotent: "review", merchant: "merchant" },
});
const refundBody = { charge_id: "chg_fixture", amount: 2, currency: "SAR", reason: "requested" };
const tapClient = (fetch: typeof globalThis.fetch) =>
	new TapClient({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch });
const tapProvider = (fetch: typeof globalThis.fetch, now?: () => Date) =>
	createTapProvider({ secretKey: TAP_FIXTURE_SECRET_KEY, fetch }, now === undefined ? {} : { now });

describe("finding 8: error classification reads every entry", () => {
	it("checks the single-code HTTP 400 classification for every published Tap bad-request code", async () => {
		const range = (start: number, end: number) =>
			Array.from({ length: end - start + 1 }, (_, delta) => start + delta);
		for (const code of [
			...range(1100, 1172),
			...range(2100, 2108),
			4100,
			4101,
			4102,
			9998,
			9999,
			1202,
			1225,
		]) {
			const client = tapClient(async () =>
				Response.json({ errors: [{ code, description: "review" }] }, { status: 400 }),
			);
			await expect(client.createRefund(refundBody)).rejects.toMatchObject({
				providerCode: String(code),
				rejected: ![1151, 2101, 9999, 1202, 1225].includes(code),
			});
		}
	});

	it("retains uncertainty when a Tap envelope also reports a gateway timeout", async () => {
		const client = tapClient(async () =>
			Response.json(
				{
					errors: [
						{ code: "1117", description: "Amount is invalid" },
						{ code: "1151", description: "Gateway timed out" },
					],
				},
				{ status: 400 },
			),
		);
		await expect(client.createRefund(refundBody)).rejects.toMatchObject({
			rejected: false,
			providerCode: "1151",
		});
	});

	it("reads a rate limit anywhere in a Tap envelope", async () => {
		const client = tapClient(async () =>
			Response.json(
				{ errors: [{ code: "1117" }, { code: "1225", description: "limit" }] },
				{ status: 400 },
			),
		);
		await expect(client.createRefund(refundBody)).rejects.toMatchObject({
			rejected: false,
			rateLimited: true,
			providerCode: "1225",
		});
	});

	it("reports the first code when no entry is uncertain", async () => {
		const client = tapClient(async () =>
			Response.json({ errors: [{ code: "1117" }, { code: "1156" }] }, { status: 400 }),
		);
		await expect(client.createRefund(refundBody)).rejects.toMatchObject({
			rejected: true,
			providerCode: "1117",
		});
	});

	it("does not read a no-rows code as an empty list when the envelope is also uncertain", async () => {
		const client = tapClient(async () =>
			Response.json(
				{ errors: [{ code: "1251", description: "Refunds not found" }, { code: "9999" }] },
				{ status: 400 },
			),
		);
		await expect(client.listRefunds({ charges: ["chg_fixture"] })).rejects.toMatchObject({
			rejected: false,
			providerCode: "9999",
		});
	});

	it.each([
		["invalid_request_error", 400, true, false],
		["authentication_error", 401, true, false],
		["account_inactive_error", 405, true, false],
		["rate_limit_error", 429, false, true],
		["api_connection_error", 503, false, false],
		["api_error", 404, true, false],
		["api_error", 500, false, false],
		["3ds_auth_error", 400, true, false],
		["api_connection_error", 400, false, false],
		["rate_limit_error", 400, false, true],
	] as const)("Moyasar %s under HTTP %i", async (type, status, rejected, rateLimited) => {
		const client = new MoyasarClient({
			secretKey: "fixture",
			fetch: async () => Response.json({ type, message: "review" }, { status }),
		});
		await expect(client.refundPayment("payment", { amount: 200 })).rejects.toMatchObject({
			providerCode: type,
			rejected,
			rateLimited,
		});
	});
});

describe("finding 3: a continuation that cannot advance is an incomplete search", () => {
	it("rejects a partial Tap checkout search when the advertised next page has no cursor", async () => {
		const { provider } = tapApi();
		const row = chargeFixture("charge-initiated-sar");
		vi.spyOn(provider.client, "listCharges")
			.mockResolvedValueOnce({ charges: [row], has_more: true })
			.mockResolvedValueOnce({ charges: [], has_more: true });
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(row);
		await expect(provider.findCheckoutsByReference("gccpay-fx-1", ctx)).rejects.toThrow();
	});

	it("rejects a Tap checkout search whose next page repeats the cursor", async () => {
		const { provider } = tapApi();
		const row = chargeFixture("charge-initiated-sar");
		vi.spyOn(provider.client, "listCharges").mockResolvedValue({ charges: [row], has_more: true });
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(row);
		await expect(provider.findCheckoutsByReference("gccpay-fx-1", ctx)).rejects.toThrow(
			/incomplete: the list repeated page cursor/,
		);
	});

	it("rejects a Tap charge list answer that has no charges array", async () => {
		const routes = fakeFetch([
			{ method: "POST", path: "/v2/charges/list", body: { object: "list", has_more: false } },
		]);
		await expect(
			tapProvider(routes.fetch).findCheckoutsByReference("gccpay-fx-1", ctx),
		).rejects.toThrow(/unexpected shape/);
	});

	it("keeps Tap's 1249 no-charges answer an empty, complete search", async () => {
		const routes = fakeFetch([
			{
				method: "POST",
				path: "/v2/charges/list",
				status: 400,
				body: tapError("1249", "Charges not found"),
			},
		]);
		await expect(
			tapProvider(routes.fetch).findCheckoutsByReference("gccpay-fx-1", ctx),
		).resolves.toEqual([]);
	});

	it("leaves a Tap refund match inconclusive when another page has no cursor", async () => {
		const { provider } = tapApi();
		const row = keyed();
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
			chargeFixture("charge-captured-sar"),
		);
		vi.spyOn(provider.client, "listRefunds")
			.mockResolvedValueOnce({ refunds: [row], has_more: true })
			.mockResolvedValueOnce({ refunds: [], has_more: true });
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(row);
		expect((await provider.findRefund(row.charge_id, request, ctx)).status).toBe("inconclusive");
	});

	it("leaves a Tap refund match inconclusive when the refund list has no refunds array", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { object: "list" } },
			{ method: "GET", path: /^\/v2\/refunds\//, body: keyed() },
		]);
		const lookup = await tapProvider(routes.fetch).findRefund(charge.id, request, ctx);
		expect(lookup).toMatchObject({
			status: "inconclusive",
			reason: expect.stringContaining("listing refunds failed"),
		});
	});

	it("does not conclude a Moyasar search on an unchanged next_page", async () => {
		const { provider } = moyasarApi();
		const row = invoiceFixture("invoice-created");
		vi.spyOn(provider.client, "listInvoices").mockResolvedValue({
			invoices: [row],
			meta: { current_page: 1, next_page: 1, total_pages: 2, total_count: 2, prev_page: null },
		});
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(row);
		await expect(
			provider.findCheckoutsByReference?.(
				row.metadata?.gcc_order_reference ?? "missing-fixture-reference",
				ctx,
			),
		).rejects.toThrow();
	});

	it("does not conclude a Moyasar search on a backward next_page", async () => {
		const { provider } = moyasarApi();
		const row = invoiceFixture("invoice-created");
		vi.spyOn(provider.client, "listInvoices")
			.mockResolvedValueOnce({ invoices: [row], meta: { current_page: 1, next_page: 2 } })
			.mockResolvedValueOnce({ invoices: [row], meta: { current_page: 2, next_page: 1 } });
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(row);
		await expect(
			provider.findCheckoutsByReference?.(row.metadata?.gcc_order_reference ?? "missing", ctx),
		).rejects.toThrow(/incomplete: page 2 names page 1/);
	});

	it("still reads a Moyasar search to its last page", async () => {
		const { provider } = moyasarApi();
		const row = invoiceFixture("invoice-created");
		vi.spyOn(provider.client, "listInvoices")
			.mockResolvedValueOnce({ invoices: [], meta: { current_page: 1, next_page: 2 } })
			.mockResolvedValueOnce({ invoices: [row], meta: { current_page: 2, next_page: null } });
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(row);
		const states = await provider.findCheckoutsByReference?.(
			row.metadata?.gcc_order_reference ?? "missing",
			ctx,
		);
		expect(states?.map((state) => state.providerOrderId)).toEqual([row.id]);
	});
});

describe("finding 2: a Tap refund is confirmed only on the evidence it was selected by", () => {
	it("leaves two reference matches ambiguous if confirmation loses the deciding request key", async () => {
		const { provider } = tapApi();
		const first = keyed();
		const confirmed = { ...first, reference: { merchant: "merchant" } };
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
			chargeFixture("charge-captured-sar"),
		);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
			refunds: [first, { ...confirmed, id: "re_second" }],
		});
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(confirmed);
		expect((await provider.findRefund(first.charge_id, request, ctx)).status).toBe("inconclusive");
	});

	it("does not confirm a keyed candidate whose authoritative copy shows only the reference", async () => {
		const { provider } = tapApi();
		const first = keyed();
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
			chargeFixture("charge-captured-sar"),
		);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [first] });
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({
			...first,
			reference: { merchant: "merchant" },
		});
		expect(await provider.findRefund(first.charge_id, request, ctx)).toMatchObject({
			status: "inconclusive",
			reason: expect.stringContaining("shows only the merchant reference"),
		});
	});

	it("confirms a reference candidate whose authoritative copy carries the request key", async () => {
		const { provider } = tapApi();
		const listed = { ...keyed(), reference: { merchant: "merchant" } };
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
			chargeFixture("charge-captured-sar"),
		);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [listed] });
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue(keyed());
		expect((await provider.findRefund(listed.charge_id, request, ctx)).status).toBe("found");
	});

	it("never confirms a copy that recorded another key", async () => {
		const { provider } = tapApi();
		const listed = { ...keyed(), reference: { merchant: "merchant" } };
		vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue(
			chargeFixture("charge-captured-sar"),
		);
		vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [listed] });
		vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({
			...keyed(),
			reference: { merchant: "merchant", idempotent: "another" },
		});
		expect((await provider.findRefund(listed.charge_id, request, ctx)).status).toBe("inconclusive");
	});
});

describe("finding 4: refunds need positive identity and mode", () => {
	it("requires a refund identity before counting an embedded refund", () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.refunds = {
			refund: [{ id: charge.id, amount: 2, currency: "SAR", status: "REFUNDED" }],
		};
		expect(() => fromTapCharge(charge)).toThrow();
	});

	it("withholds an embedded refund whose object contradicts its refund ID", () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.refunds = {
			refund: [
				{ id: "re_fixture", object: "charge", amount: 2, currency: "SAR", status: "REFUNDED" },
			],
		};
		// Never booked on that summary, and never a silent drop: the snapshot names the gap (review
		// round 12, contradictory summaries; the provider reads the refund's own record first).
		const state = fromTapCharge(charge);
		expect(state.refundedAmountMinor).toBe(0);
		expect(state.operations?.some((op) => op.id === "re_fixture")).toBe(false);
		expect(state.incomplete).toContain("re_fixture");
	});

	it("does not add a listed refund whose mode contradicts the charge", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{
				method: "POST",
				path: "/v2/refunds/list",
				body: { live_mode: false, refunds: [{ ...keyed(), live_mode: true }] },
			},
		]);
		const state = await tapProvider(routes.fetch).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(0);
	});

	// Round 14 (decision 3): a settled listed refund naming this charge is in the charge's mode (the
	// charge was read with this key; the client refuses a row stating the other mode). A row stating
	// the other mode is still refused (above). Rewritten in the F11-1 fix (live round 11): it is booked
	// without its own read only when the pass corroborates it, here by the charge's own entry.
	const embeddedCopy = (refund: ReturnType<typeof keyed>) => ({
		id: refund.id,
		amount: refund.amount,
		currency: refund.currency,
		status: refund.status,
	});
	it("books a settled listed refund that states no mode without reading it", async () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.refunds = { refund: [embeddedCopy(keyed())] };
		const { live_mode: _mode, ...unstated } = keyed();
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [unstated] } },
			{ method: "GET", path: /^\/v2\/refunds\//, status: 400, body: tapError("9997", "invalid") },
		]);
		const state = await tapProvider(routes.fetch).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(200);
		expect(routes.calls.some((call) => call.path.startsWith("/v2/refunds/re_"))).toBe(false);
	});

	it("books a listed refund that states no mode once its own read confirms it", async () => {
		const charge = chargeFixture("charge-captured-sar");
		const { live_mode: _mode, ...unstated } = keyed();
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [unstated] } },
			{ method: "GET", path: /^\/v2\/refunds\//, body: keyed() },
		]);
		const state = await tapProvider(routes.fetch).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(200);
	});

	it("books a settled listed refund that states the key's mode without another read", async () => {
		const charge = chargeFixture("charge-captured-sar");
		charge.refunds = { refund: [embeddedCopy(keyed())] };
		const routes = fakeFetch([
			{ method: "GET", path: `/v2/charges/${charge.id}`, body: charge },
			{ method: "POST", path: "/v2/refunds/list", body: { refunds: [keyed()] } },
		]);
		const state = await tapProvider(routes.fetch).fetchOrder(charge.id, ctx);
		expect(state.refundedAmountMinor).toBe(200);
		expect(routes.calls).toHaveLength(2);
	});
});

describe("finding 5: the merchant's requested lifetime decides the hosted page", () => {
	const initiated = () => {
		const row = chargeFixture("charge-initiated-sar");
		delete row.transaction?.expiry;
		return row;
	};
	const created = (row: ReturnType<typeof initiated>) => Number(row.transaction?.created);

	it("uses the five minutes requested on a Tap replay when the charge omits its expiry", async () => {
		const row = initiated();
		const routes = fakeFetch([{ method: "POST", path: "/v2/charges", body: row }]);
		const provider = tapProvider(routes.fetch, () => new Date(created(row) + 6 * MINUTE));
		const result = await provider.createCheckout(checkoutInput({ expiresInMinutes: 5 }), ctx);
		expect(routes.calls[0]?.body).toMatchObject({ transaction: { expiry: { period: 5 } } });
		expect(result.checkoutUrl).toBeUndefined();
	});

	it("records the requested lifetime on the charge's metadata", () => {
		expect(toTapChargeRequest(checkoutInput({ expiresInMinutes: 500 })).metadata).toEqual({
			orderReferenceId: "gccpay-fx-1",
			[TAP_EXPIRY_METADATA_KEY]: "60",
		});
		expect(toTapChargeRequest(checkoutInput()).metadata).toEqual({
			orderReferenceId: "gccpay-fx-1",
		});
	});

	it("refuses merchant metadata under the reserved gcc_ prefix", () => {
		expect(() =>
			toTapChargeRequest(checkoutInput({ metadata: { [TAP_EXPIRY_METADATA_KEY]: "60" } })),
		).toThrow(expect.objectContaining({ code: "CHECKOUT_REJECTED", rejected: true }));
	});

	it("keeps the recorded five minutes on a later read that omits the expiry", () => {
		const row = initiated();
		row.metadata = { [TAP_EXPIRY_METADATA_KEY]: "5" };
		const at = (minutes: number) =>
			fromTapCharge(row, [], { now: () => new Date(created(row) + minutes * MINUTE) });
		expect(at(4).checkoutUrl).toBe(row.transaction?.url);
		expect(at(6).checkoutUrl).toBeUndefined();
		expect(at(6).expiresAt).toBe(new Date(created(row) + 5 * MINUTE).toISOString());
	});

	it("does not shorten a recorded hour to Tap's 30-minute default", () => {
		const row = initiated();
		row.metadata = { [TAP_EXPIRY_METADATA_KEY]: "60" };
		expect(tapCheckoutExpiresAt(row)).toBe(new Date(created(row) + HOUR).toISOString());
	});

	it("keeps the earlier of the recorded and the reported lifetime", () => {
		const row = chargeFixture("charge-initiated-sar");
		row.metadata = { [TAP_EXPIRY_METADATA_KEY]: "5" };
		expect(tapCheckoutExpiresAt(row)).toBe(new Date(created(row) + 5 * MINUTE).toISOString());
		// Round 7 (I2): a request asking for longer never lengthens the recorded lifetime.
		expect(tapCheckoutExpiresAt(row, 45)).toBe(new Date(created(row) + 5 * MINUTE).toISOString());
	});

	it("applies Tap's 30-minute default only when the merchant set no lifetime", () => {
		const row = initiated();
		expect(tapCheckoutExpiresAt(row)).toBe(new Date(created(row) + 30 * MINUTE).toISOString());
		row.metadata = { [TAP_EXPIRY_METADATA_KEY]: "five" };
		expect(tapCheckoutExpiresAt(row)).toBeUndefined();
	});
});

describe("finding 6: IN_PROGRESS hands out a page only for Fawry", () => {
	it("does not expose a synchronous KNET result page while processing", () => {
		const row = { ...chargeFixture("charge-declined-at-create-knet"), status: "IN_PROGRESS" };
		expect(
			fromTapCharge(row, [], { now: () => new Date(Number(row.transaction?.created) + 1000) })
				.checkoutUrl,
		).toBeUndefined();
	});

	it.each([
		["src_card", "SAR", "INITIATED"],
		["src_kw.knet", "KWD", "INITIATED"],
		["src_bh.benefit", "BHD", "INITIATED"],
		["src_eg.fawry", "EGP", "IN_PROGRESS"],
		["src_apple_pay", "SAR", "INITIATED"],
	])("checks %s page at both edges of its lifetime", (id, currency, status) => {
		const row = { ...chargeFixture("charge-initiated-sar"), source: { id }, currency, status };
		const deadline = Number(row.transaction?.created) + 30 * 60000;
		expect(fromTapCharge(row, [], { now: () => new Date(deadline - 1) }).checkoutUrl).toBe(
			row.transaction?.url,
		);
		expect(fromTapCharge(row, [], { now: () => new Date(deadline) }).checkoutUrl).toBeUndefined();
	});

	it.each([
		[{ id: "src_all", payment_method: "FAWRY" }, "EGP", true],
		[{ id: "src_bh.benefit", payment_method: "BENEFIT" }, "BHD", false],
		[{ id: "src_card", payment_method: "VISA" }, "SAR", false],
	])("IN_PROGRESS with source %o has a page: %s", (source, currency, payable) => {
		const row = {
			...chargeFixture("charge-initiated-sar"),
			source,
			currency,
			status: "IN_PROGRESS",
		};
		const state = fromTapCharge(row, [], {
			now: () => new Date(Number(row.transaction?.created) + 1000),
		});
		expect(state.checkoutUrl).toBe(payable ? row.transaction?.url : undefined);
	});
});

describe("finding 12: an unusable optional timestamp drops the expiry", () => {
	it("preserves the captured amount when an optional expiry is outside the Date range", () => {
		const row = chargeFixture("charge-captured-sar");
		row.transaction = { ...row.transaction, created: Number.MAX_SAFE_INTEGER };
		const state = fromTapCharge(row);
		expect(state.capturedAmountMinor).toBe(1050);
		expect(state.expiresAt).toBeUndefined();
	});
});

describe("finding 7: the search period allows clock skew at its upper bound", () => {
	const now = Date.parse("2026-12-03T12:00:00Z");

	it("covers an already-created charge stamped 15 seconds ahead of the recovery server", () => {
		// The writer and Tap both run 15s ahead of the reader. The charge already exists.
		const first = now + 15000;
		const period = chargeSearchPeriod(new Date(first).toISOString(), now);
		expect(period.to).toBeGreaterThanOrEqual(first);
	});

	it("never ends before the first request plus the skew allowance", () => {
		for (const offset of [-HOUR, -1, 0, 15000, HOUR - 1, HOUR]) {
			const first = now + offset;
			const period = chargeSearchPeriod(new Date(first).toISOString(), now);
			expect(period.to).toBeGreaterThanOrEqual(first + HOUR);
		}
	});

	// Rewritten control: the review's version asserted the one-millisecond period at `HOUR - 1`,
	// which is the edge this finding removes. The period no longer collapses on either side.
	it("checks period widths at the future skew boundary", () => {
		const at = (offset: number) => chargeSearchPeriod(new Date(now + offset).toISOString(), now);
		expect(at(HOUR - 1)).toEqual({ from: now - 1, to: now + 2 * HOUR - 1 });
		expect(at(HOUR)).toEqual({ from: now, to: now + 2 * HOUR });
		expect(at(HOUR + 1)).toEqual({ from: now + HOUR - 30 * DAY, to: now + HOUR });
		for (const offset of [-2 * DAY, -HOUR, 0, HOUR - 1, HOUR]) {
			const period = at(offset);
			expect(period.to - period.from).toBeGreaterThanOrEqual(2 * HOUR);
			expect(period.to - period.from).toBeLessThanOrEqual(30 * DAY);
		}
	});

	it("reports the search incomplete when Tap refuses a period ending in the future", async () => {
		const routes = fakeFetch([
			{
				method: "POST",
				path: "/v2/charges/list",
				status: 400,
				body: tapError("1174", "invalid period"),
				times: 1,
			},
			{ method: "POST", path: "/v2/charges/list", body: { charges: [], has_more: false } },
		]);
		await expect(
			tapProvider(routes.fetch).findCheckoutsByReference("gccpay-fx-1", ctx, {
				firstRequestedAt: new Date().toISOString(),
			}),
		).rejects.toThrow(/incomplete: Tap refused a period ending in the future/);
		const sent = routes.calls.map(
			(call) => (call.body as { period: { date: { to: number } } }).period.date.to,
		);
		expect(sent).toHaveLength(2);
		expect(sent[1]).toBeLessThan(sent[0] ?? 0);
	});
});

describe("finding 9: URLs are redacted by value in stored copies and diagnostics", () => {
	it.each([
		["Tap", sanitizeTapPayload],
		["Moyasar", scrubMoyasarRaw],
	] as const)("%s removes the opaque receipt URL from its durable copy", (_, sanitize) => {
		const receipt = "https://example.invalid/receipt/opaque-fixture";
		expect(JSON.stringify(sanitize({ metadata: { receipt } }))).not.toContain(receipt);
	});

	it("keeps Tap's routing identifiers verbatim", () => {
		const odd = "ref://kept";
		const copy = sanitizeTapPayload({
			id: "chg_fixture",
			charge_id: odd,
			reference: { order: odd, idempotent: odd },
			metadata: { gcc_expiry_minutes: odd, note: `see ${odd}` },
		});
		expect(copy).toEqual({
			id: "chg_fixture",
			charge_id: odd,
			reference: { order: odd, idempotent: odd },
			metadata: { gcc_expiry_minutes: odd, note: "see [redacted-url]" },
		});
	});

	it("keeps Moyasar's gcc_ metadata and IDs verbatim", () => {
		const odd = "ref://kept";
		expect(
			scrubMoyasarRaw({
				id: odd,
				invoice_id: odd,
				description: `pay at ${odd}`,
				metadata: { gcc_order_reference: odd, receipt: odd },
			}),
		).toEqual({
			id: odd,
			invoice_id: odd,
			description: "pay at [redacted-url]",
			metadata: { gcc_order_reference: odd, receipt: "[redacted-url]" },
		});
	});

	it("scrubs free-text URLs when a 200 response fails schema validation", async () => {
		const receipt = "https://example.invalid/receipt/opaque-fixture";
		const client = tapClient(async () => Response.json({ message: `See ${receipt}` }));
		await expect(client.createRefund(refundBody)).rejects.toMatchObject({
			body: { message: expect.not.stringContaining(receipt) },
		});
	});

	it("scrubs a Moyasar 200 that fails schema validation the same way", async () => {
		const receipt = "https://example.invalid/receipt/opaque-fixture";
		const client = new MoyasarClient({
			secretKey: "fixture",
			fetch: async () => Response.json({ note: `See ${receipt}`, amount: "Bearer inert-marker" }),
		});
		const error = await client.refundPayment("payment", { amount: 200 }).catch((e) => e);
		expect(error).toBeInstanceOf(PaymentProviderError);
		expect(JSON.stringify(error.body)).not.toMatch(/opaque-fixture|inert-marker/);
	});
});

describe("finding 10: credentials are scrubbed from error bodies and messages", () => {
	it("scrubs authorization text from HTTP error diagnostics", async () => {
		const client = tapClient(async () =>
			Response.json(
				{
					errors: [
						{ code: "2107", description: "Rejected Authorization: Bearer inert-review-marker" },
					],
				},
				{ status: 403 },
			),
		);
		await expect(client.createRefund(refundBody)).rejects.toMatchObject({
			message: expect.not.stringContaining("inert-review-marker"),
		});
	});

	it("scrubs the diagnostic body and status text too", async () => {
		const client = new MoyasarClient({
			secretKey: "fixture",
			fetch: async () =>
				new Response("upstream said: sk_live_inertmarker password=hunter2", {
					status: 502,
					statusText: "Bad Gateway Bearer inert-status",
				}),
		});
		const error = await client.refundPayment("payment", { amount: 200 }).catch((e) => e);
		expect(error).toBeInstanceOf(PaymentProviderError);
		const text = `${error.message} ${JSON.stringify(error.body)}`;
		expect(text).not.toMatch(/inertmarker|hunter2|inert-status/);
	});
});

describe("finding 13: a configured Fawry default keeps Fawry's currency", () => {
	it("rejects an explicitly configured Fawry checkout in SAR before dispatch", async () => {
		const routes = fakeFetch([]);
		const provider = createTapProvider({
			secretKey: TAP_FIXTURE_SECRET_KEY,
			defaultSourceId: "src_eg.fawry",
			fetch: routes.fetch,
		});
		await expect(provider.createCheckout(checkoutInput(), ctx)).rejects.toMatchObject({
			rejected: true,
		});
		expect(routes.calls).toHaveLength(0);
	});

	it("refuses a Fawry default when no configured currency is EGP", () => {
		expect(() =>
			createTapProvider({
				secretKey: TAP_FIXTURE_SECRET_KEY,
				defaultSourceId: "src_eg.fawry",
				currencies: ["SAR"],
			}),
		).toThrow(/src_eg\.fawry takes EGP/);
	});

	it("builds a Fawry checkout in EGP", () => {
		const body = toTapChargeRequest(
			checkoutInput({ totalAmount: { amount: "50.00", currency: "EGP" } }),
			{ defaultSourceId: "src_eg.fawry" },
		);
		expect(body.source).toEqual({ id: "src_eg.fawry" });
	});
});

describe("review controls outside the findings", () => {
	it.each([
		"KWD",
		"BHD",
		"OMR",
	] as const)("keeps a single minor unit in %s and detects excess precision", (currency) => {
		expect(minorToTapAmount(1, currency)).toBe(0.001);
		expect(tapAmountToMinor("0.0010", currency)).toBe(1);
		expect(() => tapAmountToMinor("0.0011", currency)).toThrow();
	});

	it.each([
		"initiated",
		"paid",
		"failed",
		"authorized",
		"captured",
		"refunded",
		"voided",
		"verified",
		"expired",
		"abandoned",
		"canceled",
	])("checks post-timeout refund evidence for %s", async (status) => {
		const { provider } = moyasarApi();
		const row = invoiceFixture("invoice-captured");
		const payment = row.payments?.[0];
		if (!payment) throw new Error("captured invoice fixture has no payment");
		vi.spyOn(provider.client, "getInvoice").mockResolvedValue(row);
		vi.spyOn(provider.client, "refundPayment").mockRejectedValue(new TypeError("connection lost"));
		vi.spyOn(provider.client, "getPayment").mockResolvedValue({
			...payment,
			status,
			captured: ["captured", "refunded", "voided"].includes(status) ? 600 : 0,
			refunded: status === "refunded" ? 100 : 0,
		});
		const attempt = provider.refund(
			row.id,
			{ totalAmount: { amount: "1.00", currency: "SAR" }, idempotencyKey: "review" },
			ctx,
		);
		// Changed in round 19 (adapter blocker 4): a payment read as a paid purchase of 1,100 beside the
		// invoice's manual capture of 600 shows it charged in two incompatible ways. The refund answer is
		// a typed discrepancy carrying both reads. Changed again in round 20 (engine blocker 1): its
		// order keeps only the capture both reads prove (600), and the purchase's 1,100 is a disputed
		// capture on the error (`captures`).
		if (status === "paid") {
			const error = await attempt.catch((e: unknown) => e);
			expect(error).toMatchObject({ discrepancy: true });
			expect(observedOrderOf(error)).toMatchObject({ capturedAmountMinor: 600 });
			return;
		}
		const result = await attempt;
		expect(result.state).toBe(
			status === "refunded" ? "succeeded" : status === "voided" ? "failed" : "unknown",
		);
	});
});
