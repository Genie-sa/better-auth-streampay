/**
 * Round 32 fixer controls: the edges of the typed "no such refund" signal (`refundNotFound`, adapter
 * important 1 and nit 1), the released record's audit (engine nit 1) and the foreign-read rule (engine
 * nit 2). Offline only. Amounts are minor units.
 */
import { expect, it, vi } from "vitest";
import {
	isIdentityRefusal,
	isRefundNotFound,
	observedOrderOf,
	PaymentProviderError,
	refundNotFound,
	withObservedOrder,
} from "../../src/payments/core/errors";
import { readCommands } from "../../src/payments/plugins/journals";
import { moyasar } from "../../src/payments/providers/moyasar";
import { createTapProvider } from "../../src/payments/providers/tap/provider";
import { FakeGateway, fakeProvider, makeInstance } from "./_harness";
import * as m from "./providers/moyasar/helpers";
import * as t from "./providers/tap/helpers";

const ctx = m.silentContext();
const charge = t.chargeFixture("charge-captured-sar");
const tapError = (code: string, description: string) => ({ errors: [{ code, description }] });

it.each([
	["1160 (refund id not found)", 400, tapError("1160", "Refund id not found"), true],
	["9997 (provided id is invalid)", 400, tapError("9997", "Provided id is invalid"), true],
	["a bare 404", 404, {}, true],
	["1144 (charge not found)", 400, tapError("1144", "Charge not found"), false],
] as const)("Tap fetchRefund: %s answers ORDER_NOT_FOUND, typed not found only for a refund's own answer", async (_label, status, body, typed) => {
	const provider = createTapProvider({
		secretKey: t.TAP_FIXTURE_SECRET_KEY,
		fetch: t.fakeFetch([{ method: "GET", path: /\/v2\/refunds\//, status, body }]).fetch,
	});
	const error = await provider
		.fetchRefund(charge.id, "re_TS_FIXER32_TYPO", ctx)
		.catch((caught: unknown) => caught);
	expect(error).toMatchObject({ code: "ORDER_NOT_FOUND" });
	expect(isRefundNotFound(error)).toBe(typed);
});

it("Moyasar fetchRefund: an ID naming no payment of the invoice is foreign and not found, with the invoice attached", async () => {
	const invoice = m.invoiceFixture("invoice-paid");
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: m.fakeFetch([{ method: "GET", path: `/v1/invoices/${invoice.id}`, body: invoice }])
			.fetch,
	});
	const error = await provider
		.fetchRefund(invoice.id, "44444444-4444-4444-8444-444444444444:refund", ctx)
		.catch((caught: unknown) => caught);
	expect(isIdentityRefusal(error)).toBe(true);
	expect(isRefundNotFound(error)).toBe(true);
	expect(observedOrderOf(error)?.providerOrderId).toBe(invoice.id);
});

it("the signal survives withObservedOrder and a wrapping cause; a bare 404 is not the signal", () => {
	const order = { providerOrderId: "order-1", status: "paid" } as never;
	expect(isRefundNotFound(withObservedOrder("fake", refundNotFound("fake", "none"), order))).toBe(
		true,
	);
	expect(isRefundNotFound(new Error("wrapped", { cause: refundNotFound("fake", "none") }))).toBe(
		true,
	);
	expect(isRefundNotFound(new PaymentProviderError("fake", "not found", { status: 404 }))).toBe(
		false,
	);
	expect(refundNotFound("fake", "none")).toMatchObject({ notFound: true, rejected: false });
});

/** A lost 400 refund on the fake provider, aged, with an operator hold naming `ghost`. */
async function heldGhost() {
	const gateway = new FakeGateway();
	const provider = fakeProvider("fake", gateway, {
		capabilities: { multipleRefunds: true, refundsCarryRequestKey: false },
	});
	const app = await makeInstance({ gateway, providers: { fake: provider } });
	const id = String(
		(await app.startCheckout({ orderReferenceId: "fixer-32" })).body.providerOrderId,
	);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		app.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, {
			headers: app.adminHeaders,
			body,
		});
	gateway.pay(id, 3000);
	expect((await post("reconcile")).status).toBe(200);
	vi.spyOn(provider, "findRefund").mockResolvedValue({ status: "inconclusive", reason: "lost" });
	gateway.refundMode = "dropped";
	const body = { merchantRefundId: "fixer", totalAmount: { currency: "SAR", amount: "4.00" } };
	expect((await post("refund", body)).status).toBe(409);
	const journal = () => readCommands(String(app.orderRow().moneyCommands));
	const commandId = String(journal()[0]?.id);
	app.ageCommands();
	const resolve = (extra: Record<string, unknown>) =>
		post("resolve-command", { commandId, ...extra });
	expect((await resolve({ outcome: "applied", refundIds: ["ghost"] })).status).toBe(200);
	return { provider, journal, notApplied: () => resolve({ outcome: "not_applied" }) };
}

it("a custom adapter's bare 404 for a named refund no longer releases the hold; its typed signal does", async () => {
	const x = await heldGhost();
	const read = vi
		.spyOn(x.provider, "fetchRefund")
		.mockRejectedValue(new PaymentProviderError("fake", "not found", { status: 404 }));
	expect((await x.notApplied()).status).toBe(409);
	expect(x.journal()[0]).toHaveProperty("awaiting");
	read.mockRejectedValue(refundNotFound("fake", "no such refund"));
	expect((await x.notApplied()).status).toBe(200);
	const record = x.journal()[0] as unknown as Record<string, unknown>;
	// Engine nit 1: the release keeps the unrecorded IDs its reads overrode, and who released it.
	expect(record).toMatchObject({ state: "released", unshownRefundIds: ["ghost"] });
	expect(record.actor).toEqual(expect.any(String));
});

it("an answer under another refund ID that shows no money still counts as unshown (engine nit 2 control)", async () => {
	const x = await heldGhost();
	vi.spyOn(x.provider, "fetchRefund").mockImplementation(async () => ({
		id: "alias-of-ghost",
		kind: "refunded",
		currency: "SAR",
		state: "failed",
		amountMinor: 0,
	}));
	expect((await x.notApplied()).status).toBe(200);
	expect(x.journal()[0]?.state).toBe("released");
});
