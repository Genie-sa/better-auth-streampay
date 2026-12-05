import { expect, it, vi } from "vitest";
import type { PaymentProviderError } from "../../src/payments/core/errors";
import { readCommands } from "../../src/payments/plugins/journals";
import { moyasar } from "../../src/payments/providers/moyasar";
import { captureCopy } from "../../src/payments/providers/moyasar/copies";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import type { TapEmbeddedRefund, TapRefund } from "../../src/payments/providers/tap/types";
import { makeInstance } from "./_harness";
import { tapApi } from "./_tap-api";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = m.silentContext();
const charge = t.chargeFixture("charge-captured-sar");
const row = { ...t.refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };
const key = row.reference?.idempotent;
if (!key) throw new Error("fixture missing request identity");
const request = {
	idempotencyKey: key,
	amountMinor: 100,
	currency: "SAR" as const,
};
const other = { ...row, id: "re_second", reference: { idempotent: "independent" } };

function fixture(entries: TapEmbeddedRefund[], rows: TapRefund[]) {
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
	const detail = vi
		.spyOn(provider.client, "retrieveRefund")
		.mockImplementation(async (id) => (id === row.id ? row : other));
	return { provider, get, list, detail, find: () => provider.findRefund(charge.id, request, ctx) };
}

it("finds a single confirmed owner with one detail GET", async () => {
	const { find, detail } = fixture([row, other], [row, other]);
	expect((await find()).status).toBe("found");
	expect(detail.mock.calls).toEqual([[row.id]]);
});

it("retains a conflicting first charge entry when the charge is read again", async () => {
	const { get, find } = fixture([], [row, other]);
	get.mockResolvedValueOnce({
		...charge,
		status: "INITIATED",
		refunds: { refund: [{ ...other, reference: row.reference }] },
	});
	const answer = await find();
	expect(get).toHaveBeenCalledTimes(2);
	expect(answer.status).toBe("inconclusive");
	expect(answer.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
});

it("keeps a lookup open when discovery cannot read a list-only sibling", async () => {
	const { find, detail } = fixture([row], [row, { ...other, reference: {} }]);
	detail.mockImplementation(async (id) => {
		if (id === row.id) return row;
		throw new Error("detail unavailable");
	});
	const answer = await find();
	expect(detail).toHaveBeenCalledWith(other.id);
	expect(answer.order?.incompleteKind).toBe("gap");
	expect(answer.status).toBe("inconclusive");
	expect(answer.order?.operations?.find((op) => op.id === row.id)?.requestKey).toBeUndefined();
});

it("withholds attribution on repeated pages across parent and currency summary shapes", async () => {
	const { charge_id: _parent, ...summary } = other;
	for (const parent of [undefined, charge.id, "chg_foreign"]) {
		for (const currency of ["KWD", "SAR"]) {
			for (const fails of [false, true]) {
				const entry = {
					...summary,
					...(parent ? { charge_id: parent } : {}),
					currency,
					amount: currency === "KWD" ? 0.1 : 1,
				};
				const { list, find, detail } = fixture([row, entry], [row]);
				list.mockResolvedValueOnce({ refunds: [row], has_more: true }).mockResolvedValue({
					refunds: [row, { ...other, charge_id: "chg_foreign", reference: row.reference }],
					has_more: false,
				});
				if (fails) detail.mockRejectedValue(new Error("detail unavailable"));
				const answer = await find();
				expect(answer.status).toBe("inconclusive");
				expect(
					answer.order?.operations?.find((op) => op.id === row.id)?.requestKey,
				).toBeUndefined();
				const ops = answer.order?.operations?.filter((op) => op.kind === "refunded") ?? [];
				expect(new Set(ops.map((op) => op.id)).size).toBe(ops.length);
				expect(ops.every((op) => op.currency === "SAR")).toBe(true);
			}
		}
	}
});

async function pendingCommand() {
	const api = tapApi();
	const app = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: "10.50", currency: "SAR" },
				description: "Fixture order",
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
	expect((await refresh()).status).toBe(200);
	let reference: Record<string, unknown> = {};
	api.onRefund = (body) => {
		reference = body.reference as Record<string, unknown>;
		throw new Error("lost refund reply");
	};
	await app.http("POST", `/gcc-payments/admin/orders/${id}/refund`, {
		headers: app.adminHeaders,
		body: { totalAmount: { amount: "2.00", currency: "SAR" }, merchantRefundId: "round27" },
	});
	const states = () => readCommands(String(app.orderRow().moneyCommands)).map((c) => c.state);
	expect(states()).toEqual(["pending"]);
	return { api, app, id, reference, refresh, states };
}

it("keeps an unexecuted command pending on refresh when the detail attributes the refund elsewhere", async () => {
	const { api, app, id, reference, refresh, states } = await pendingCommand();
	api.refundOnProvider(2, { idempotent: "independent" });
	const list = api.provider.client.listRefunds.bind(api.provider.client);
	vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (args) => {
		const page = await list(args);
		return { ...page, refunds: page.refunds.map((refund) => ({ ...refund, reference })) };
	});
	expect(
		(
			await api.provider.findRefund(
				id,
				{ idempotencyKey: String(reference.idempotent), amountMinor: 200, currency: "SAR" },
				ctx,
			)
		).status,
	).toBe("inconclusive");
	expect((await refresh()).status).toBe(200);
	expect(app.orderRow().refundedAmountMinor).toBe(200);
	expect(states()).toEqual(["pending"]);
});

it.each([
	"routing",
	"named detail",
] as const)("keeps a contested command open when only the %s read supplies attribution", async (source) => {
	const { api, app, id, reference, states } = await pendingCommand();
	api.refundOnProvider(2, { idempotent: "independent" });
	const list = api.provider.client.listRefunds.bind(api.provider.client);
	vi.spyOn(api.provider.client, "listRefunds").mockImplementation(async (args) => {
		const page = await list(args);
		const first = page.refunds[0];
		if (!first) throw new Error("fixture missing refund");
		const local = { ...first, reference };
		return { ...page, refunds: [local, { ...local, id: "re_foreign", charge_id: "chg_foreign" }] };
	});
	const detail = api.provider.client.retrieveRefund.bind(api.provider.client);
	vi.spyOn(api.provider.client, "retrieveRefund").mockImplementation(async (refundId) => ({
		...(await detail(refundId)),
		reference,
	}));
	// Isolate which read supplies the disputed attribution.
	if (source === "routing") {
		const fetch = api.provider.fetchRefund.bind(api.provider);
		vi.spyOn(api.provider, "fetchRefund").mockImplementation(async (...args) => {
			const { requestKey, reference, ...operation } = await fetch(...args);
			return operation;
		});
	} else {
		if (!api.provider.resolveWebhookTarget) throw new Error("missing webhook resolver");
		const route = api.provider.resolveWebhookTarget.bind(api.provider);
		vi.spyOn(api.provider, "resolveWebhookTarget").mockImplementation(async (...args) => {
			const target = await route(...args);
			return target && { providerOrderId: target.providerOrderId };
		});
	}
	const lookup = await api.provider.findRefund(
		id,
		{ idempotencyKey: String(reference.idempotent), amountMinor: 200, currency: "SAR" },
		ctx,
	);
	expect(lookup.status).toBe("inconclusive");
	expect(
		lookup.order?.operations?.find((op) => op.kind === "refunded")?.requestKey,
	).toBeUndefined();
	const first = api.webhook("refund-sar");
	const result = await app.http("POST", "/gcc-payments/webhooks/tap", first);
	expect(result.status).toBe(200);
	expect(app.orderRow().refundedAmountMinor).toBe(200);
	expect(states()).toEqual(["pending"]);
});

it("never attributes the preflight invoice status to the payment GET in capture evidence", async () => {
	const invoice = m.invoiceFixture("invoice-paid");
	const payment = invoice.payments?.[0];
	if (!payment) throw new Error("fixture missing payment");
	const before = { ...invoice, payments: [{ ...payment, status: "captured", captured: 500 }] };
	const own = { ...payment, status: "voided", captured: 0 };
	const after = { ...before, payments: [{ ...payment, status: "captured", captured: 800 }] };
	const invoicePath = `/v1/invoices/${invoice.id}`;
	const paymentPath = `/v1/payments/${payment.id}`;
	const http = m.fakeFetch([
		{ method: "GET", path: invoicePath, body: before },
		{ method: "POST", path: `${paymentPath}/void`, error: m.timeoutError() },
		{ method: "GET", path: paymentPath, body: own },
		{ method: "GET", path: invoicePath, body: after },
	]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	if (!provider.voidPayment) throw new Error("missing void method");
	const error = await provider
		.voidPayment(invoice.id, { idempotencyKey: "round27" }, ctx)
		.catch((e: PaymentProviderError) => e);
	expect(error).toMatchObject({ discrepancy: true });
	expect((error as PaymentProviderError).captures?.[0]?.observations).toEqual(
		expect.arrayContaining([
			{ source: "list", status: "captured", capturedMinor: 500 },
			{ source: "list", status: "captured", capturedMinor: 800 },
		]),
	);
	expect(
		(error as PaymentProviderError).captures?.[0]?.observations.some((o) => o.source === "detail"),
	).toBe(false);
});

it("freezes an independent nested Moyasar source copy", () => {
	const invoice = m.invoiceFixture("invoice-paid");
	const payment = invoice.payments?.[0];
	if (!payment) throw new Error("fixture missing payment");
	// Round 29 (adapter blocker 2): a copy names the invoice read it came from, never a bare status
	// (`moyasarInvoiceStatusFor`); this payment is that invoice's own copy, so the meaning is unchanged.
	const copy = captureCopy(payment, "invoice", { invoice });
	expect(copy.payment.source).not.toBe(payment.source);
	expect(Object.isFrozen(copy.payment.source)).toBe(true);
	if (!payment.source || !copy.payment.source) throw new Error("fixture lacks a source");
	const name = copy.payment.source.type;
	Object.assign(payment.source, { type: "changed" });
	expect(copy.payment.source.type).toBe(name);
	expect(Reflect.set(copy.payment.source, "type", "changed")).toBe(false);
});
