import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import type { PaymentRefundLookup } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { moyasar } from "../../src/payments/providers/moyasar";
import { fromTapCharge, fromTapRefund } from "../../src/payments/providers/tap";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type { TapEmbeddedRefund, TapRefund } from "../../src/payments/providers/tap/types";
import { makeInstance } from "./_harness";
import { tapApi } from "./_tap-api";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = m.silentContext();
const charge = t.chargeFixture("charge-captured-sar");
const owner = { ...t.refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };
const sibling = { ...owner, id: "re_review_sibling", reference: { idempotent: "another" } };
const idempotencyKey = owner.reference?.idempotent;
if (!idempotencyKey) throw new Error("fixture lacks request key");
const request = {
	idempotencyKey,
	currency: "SAR" as const,
	amountMinor: 100,
};

function tapPass(entries: TapEmbeddedRefund[], rows: TapRefund[]) {
	const provider = createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		fetch: t.fakeFetch([]).fetch,
	});
	const get = vi
		.spyOn(provider.client, "retrieveCharge")
		.mockResolvedValue({ ...charge, refunds: { refund: entries } });
	const list = vi
		.spyOn(provider.client, "listRefunds")
		.mockResolvedValue({ refunds: rows, has_more: false });
	const detail = vi.spyOn(provider.client, "retrieveRefund").mockImplementation(async (id) => {
		const row = rows.find((refund) => refund.id === id);
		if (!row) throw new Error("missing detail");
		return row;
	});
	return {
		provider,
		get,
		list,
		detail,
		lookup: () => provider.findRefund(charge.id, request, ctx),
	};
}

it("treats a failed sibling read as a scan gap even when the sibling stays booked", async () => {
	const dashboard = { ...sibling, reference: {} };
	const { lookup, detail } = tapPass(
		[owner, { ...dashboard, status: "PENDING" }],
		[owner, dashboard],
	);
	detail.mockImplementation(async (id) => {
		if (id === owner.id) return owner;
		throw new Error("temporary refund read failure");
	});
	const result = await lookup();
	expect(detail).toHaveBeenCalledWith(dashboard.id);
	expect(result.order?.operations?.find((op) => op.id === dashboard.id)?.amountMinor).toBe(100);
	expect(result.status).toBe("inconclusive");
});

it("observes ordinary refund keys, confirms the lookup owner, and reads each only when needed", async () => {
	const { provider, lookup, detail, list, get } = tapPass([owner, sibling], [owner, sibling]);
	const order = await provider.fetchOrder(charge.id, ctx);
	expect(
		order.operations?.filter((op) => op.kind === "refunded").map((op) => op.requestKeyAttribution),
	).toEqual(["observed", "observed"]);
	expect(detail).toHaveBeenCalledTimes(0);
	expect(list).toHaveBeenCalledTimes(1);
	expect(get).toHaveBeenCalledTimes(1);
	const result = await lookup();
	expect(result.status).toBe("found");
	if (result.status !== "found") throw new Error("owner missing");
	expect(result.operation.requestKey).toBe(request.idempotencyKey);
	expect(result.operation.requestKeyAttribution ?? "confirmed").toBe("confirmed");
	expect(result.order?.operations?.find((op) => op.id === sibling.id)?.requestKeyAttribution).toBe(
		"observed",
	);
	expect(detail.mock.calls).toEqual([[owner.id]]);
	expect(list).toHaveBeenCalledTimes(2);
	expect(get).toHaveBeenCalledTimes(2);
});

it("keeps native money and drops all key evidence on a typed money discrepancy", async () => {
	const tooLarge = { ...owner, amount: Number(charge.amount) + 10 };
	const { provider } = tapPass([tooLarge], [tooLarge]);
	const error = await provider.fetchOrder(charge.id, ctx).then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(PaymentProviderError);
	if (!(error instanceof PaymentProviderError)) throw new Error("expected a discrepancy");
	expect(error.discrepancy).toBe(true);
	expect(error.evidence.map((e) => [e.operation.id, e.operation.requestKey])).toEqual([
		[owner.id, undefined],
	]);
});

it("confirms the refund POST's own reply without any discovery reads", async () => {
	const { provider, get, list, detail } = tapPass([], []);
	vi.spyOn(provider.client, "createRefund").mockResolvedValue(owner);
	const result = await provider.refund(
		charge.id,
		{ idempotencyKey: request.idempotencyKey, totalAmount: { amount: "1.00", currency: "SAR" } },
		ctx,
	);
	expect(result.operations?.[0]?.requestKey).toBe(request.idempotencyKey);
	expect(result.operations?.[0]?.requestKeyAttribution ?? "confirmed").toBe("confirmed");
	expect([get, list, detail].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
});

async function voidAfterTimeout(invoiceStatus: string) {
	const invoice = { ...m.invoiceFixture("invoice-authorized"), status: invoiceStatus };
	const payment = invoice.payments?.[0];
	if (!payment) throw new Error("fixture lacks payment");
	const inv = `/v1/invoices/${invoice.id}`;
	const pay = `/v1/payments/${payment.id}`;
	const http = m.fakeFetch([
		{ method: "GET", path: inv, body: invoice },
		{ method: "POST", path: `${pay}/void`, error: m.timeoutError() },
		{ method: "GET", path: pay, body: { ...payment, status: "voided", captured: 0 } },
		{ method: "GET", path: inv, error: m.timeoutError() },
	]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	if (!provider.voidPayment) throw new Error("provider lacks voidPayment");
	const result = await provider.voidPayment(invoice.id, { idempotencyKey: "review-void" }, ctx);
	expect(http.pending()).toEqual([]);
	expect(result.amountMinor).toBe(payment.amount);
	return result.order;
}

it("keeps a recovered authorization release at zero gross capture when the invoice GET fails", async () => {
	expect((await voidAfterTimeout("initiated"))?.capturedAmountMinor).toBe(0);
});

it("does not lend the paid preflight's status to the void detail in a scoped fallback", async () => {
	expect((await voidAfterTimeout("paid"))?.capturedAmountMinor).toBe(0);
});

it("reads one invoice and no payment detail for an ordinary Moyasar order", async () => {
	const invoice = m.invoiceFixture("invoice-paid");
	const path = `/v1/invoices/${invoice.id}`;
	const http = m.fakeFetch([{ method: "GET", path, body: invoice }]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	expect((await provider.fetchOrder(invoice.id, ctx)).capturedAmountMinor).toBe(invoice.amount);
	expect(http.calls.map((c) => [c.method, c.path])).toEqual([["GET", path]]);
});

it("preserves observed attribution in public mappers given a listed refund", () => {
	const state = fromTapCharge({ ...charge, refunds: { refund: [owner] } }, [owner]);
	const operations = [fromTapRefund(owner), state.operations?.find((op) => op.id === owner.id)];
	expect(operations.map((op) => op?.requestKey)).toEqual([
		request.idempotencyKey,
		request.idempotencyKey,
	]);
	expect(operations.map((op) => op?.requestKeyAttribution)).toEqual(["observed", "observed"]);
});

it("refuses a JOD refund finer than Tap's published refund request precision before POST", async () => {
	const { provider } = tapPass([], []);
	const create = vi
		.spyOn(provider.client, "createRefund")
		.mockResolvedValue({ ...owner, amount: 1.001, currency: "JOD" });
	await provider
		.refund(
			charge.id,
			{ idempotencyKey: request.idempotencyKey, totalAmount: { amount: "1.001", currency: "JOD" } },
			ctx,
		)
		.catch(() => undefined);
	expect(create.mock.calls.length).toBe(0);
});

async function pending() {
	const api = tapApi();
	const app = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Test order",
				customer: { name: "Buyer", email: "buyer@example.com" },
			}),
		},
	});
	expect(
		(await app.startCheckout({ provider: "tap", orderReferenceId: "gccpay-fx-1" })).status,
	).toBe(200);
	api.show("charge-captured-sar");
	const id = api.lastId();
	const refresh = () =>
		app.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: app.user });
	await refresh();
	let ref: Record<string, unknown> = {};
	api.onRefund = (body) => {
		ref = body.reference as Record<string, unknown>;
		throw new Error("lost reply");
	};
	await app.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
		headers: app.adminHeaders,
		body: { totalAmount: { amount: "2.00", currency: "SAR" }, merchantRefundId: "round28" },
	});
	const command = () => readCommands(String(app.orderRow().moneyCommands))[0];
	expect(command()?.state).toBe("pending");
	const native = api.refundOnProvider(2, ref);
	const lookup = vi.spyOn(api.provider, "findRefund");
	const get = vi.spyOn(api.provider.client, "retrieveCharge");
	const list = vi.spyOn(api.provider.client, "listRefunds");
	const detail = vi.spyOn(api.provider.client, "retrieveRefund");
	const create = vi.spyOn(api.provider.client, "createRefund");
	return { api, app, refresh, command, native, lookup, get, list, detail, create };
}

it.each([
	"refresh",
	"charge webhook",
	"refund webhook",
] as const)("measures the inline lookup for one pending command on %s", async (path) => {
	const { api, app, refresh, command, lookup, get, list, detail, create } = await pending();
	const response =
		path === "refresh"
			? await refresh()
			: await app.http(
					"POST",
					"/gcc-payments/webhooks/tap",
					api.webhook(path === "charge webhook" ? "charge-captured-sar" : "refund-sar"),
				);
	expect(response.status).toBe(200);
	expect(command()?.state).toBe("completed");
	expect([lookup, get, list, detail, create].map((spy) => spy.mock.calls.length)).toEqual([
		1,
		2,
		2,
		path === "refund webhook" ? 3 : 1,
		0,
	]);
});

it("runs the confirming lookup on a newly visible failed refund before leaving its command reserved", async () => {
	const { refresh, command, lookup, native } = await pending();
	native.status = "FAILED";
	expect((await refresh()).status).toBe(200);
	expect.soft(lookup).toHaveBeenCalledTimes(1);
	expect(command()?.state).toBe("completed");
});

it("repeats one lookup on each refresh while an observed live key remains unconfirmed", async () => {
	const { refresh, command, get, list, detail, lookup, create } = await pending();
	detail.mockRejectedValue(new Error("detail unavailable"));
	for (let pass = 1; pass <= 2; pass++) {
		expect((await refresh()).status).toBe(200);
		expect(command()?.state).toBe("pending");
		expect([lookup, get, list, detail, create].map((spy) => spy.mock.calls.length)).toEqual([
			pass,
			2 * pass,
			2 * pass,
			pass,
			0,
		]);
	}
});

it("confirms a sibling on a lookup attachment when discovery independently reads its own record", async () => {
	const { lookup, detail } = tapPass([owner, { ...sibling, status: "PENDING" }], [owner, sibling]);
	const result = await lookup();
	expect(result.status).toBe("found");
	expect(detail.mock.calls.map((call) => call[0]).sort()).toEqual([owner.id, sibling.id].sort());
	const other = result.order?.operations?.find((op) => op.id === sibling.id);
	expect(other?.requestKey).toBe(sibling.reference.idempotent);
	expect(other?.requestKeyAttribution ?? "confirmed").toBe("confirmed");
});

it("keeps a command pending when its lookup is inconclusive on opposite final states at the same amount", async () => {
	const { refresh, command, detail, native, lookup } = await pending();
	detail.mockImplementation(
		async () =>
			({ ...t.refundFixture("refund-get-sar"), ...native, status: "FAILED" }) as TapRefund,
	);
	expect((await refresh()).status).toBe(200);
	expect(lookup).toHaveBeenCalledTimes(1);
	const answer: PaymentRefundLookup | undefined = await lookup.mock.results[0]?.value;
	expect(answer?.status).toBe("inconclusive");
	const booked = answer?.order?.operations?.find((op) => op.id === native.id);
	expect(booked?.disputed).toBe(true);
	const saved = command();
	const reportedState = saved?.state === "completed" ? saved.result.state : undefined;
	expect(saved?.state, `saved refund state: ${reportedState ?? "none"}`).toBe("pending");
});
