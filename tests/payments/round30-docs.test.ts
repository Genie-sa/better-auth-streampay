/**
 * Round 30 (docs review, Neon R29 nits N1 to N5): the public surface and operator messages the
 * review asked for. N2 is README text only; the README sample check covers it.
 */
import { expect, it, vi } from "vitest";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import {
	type FromMoyasarInvoiceOptions,
	fromMoyasarInvoice,
} from "../../src/payments/providers/moyasar";
import * as tapEntry from "../../src/payments/providers/tap";
import { FakeGateway, fakeProvider, makeInstance } from "./_harness";
import * as m from "./providers/moyasar/helpers";

it("N1: the tap entry exports the TapClient precision helpers", () => {
	expect([
		tapEntry.tapChargeRequestDecimals("JOD"),
		tapEntry.tapRefundRequestDecimals("JOD"),
		tapEntry.tapRefundRequestDecimals("KWD"),
		tapEntry.tapRefundRequestDecimals("SAR"),
	]).toEqual([3, 2, 3, 2]);
});

it("N5: FromMoyasarInvoiceOptions takes an explicit undefined for now and source", () => {
	const invoice = m.invoiceFixture("invoice-paid");
	const maybeSource: Parameters<typeof fromMoyasarInvoice>[0] | undefined = undefined;
	// Compiles under exactOptionalPropertyTypes (the type check is the test); maps like no options.
	const options: FromMoyasarInvoiceOptions = { now: undefined, source: maybeSource };
	expect(fromMoyasarInvoice(invoice, options)).toEqual(fromMoyasarInvoice(invoice));
});

async function dashboardCarrier() {
	const gateway = new FakeGateway();
	const fake = fakeProvider("fake", gateway, { capabilities: { refundsCarryRequestKey: true } });
	const t = await makeInstance({ gateway, providers: { fake } });
	const id = String((await t.startCheckout({ orderReferenceId: "docs30" })).body.providerOrderId);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	gateway.pay(id, 900);
	await post("reconcile");
	vi.spyOn(fake, "findRefund").mockResolvedValue({
		status: "inconclusive",
		reason: "incomplete search",
	});
	gateway.refundMode = "dropped";
	const sent = await post("refund", {
		merchantRefundId: "docs30",
		totalAmount: { currency: "SAR", amount: "4.00" },
	});
	expect(sent.status).toBe(409);
	const commandId = String(sent.body.commandId);
	const entry = readCommands(String(t.orderRow().moneyCommands))[0];
	if (entry?.state !== "pending" || !entry.requestKey) throw new Error("missing pending command");
	t.ageCommands();
	// A short dashboard refund a read reports under the command's key, confirmed.
	const op: PaymentMoneyOperation = {
		kind: "refunded",
		id: "dashboard",
		state: "succeeded",
		currency: "SAR",
		amountMinor: 120,
		requestKey: entry.requestKey,
		requestKeyAttribution: "confirmed",
	};
	gateway.order(id).operations.push(op);
	await post("reconcile");
	return { post, commandId, key: entry.requestKey };
}

it("N3: the confirmed-carrier 409 on not_applied points to resolve-refund-owner", async () => {
	const { post, commandId } = await dashboardCarrier();
	const refused = await post("resolve-command", { commandId, outcome: "not_applied" });
	expect(refused.status).toBe(409);
	expect(JSON.stringify(refused.body)).toContain(
		"record an ownership decision with resolve-refund-owner first, then retry not_applied",
	);
});

it("N4: an unchanged repeat of resolve-refund-owner answers overruledKeys empty", async () => {
	const { post, key } = await dashboardCarrier();
	const decide = () =>
		post("resolve-refund-owner", {
			refundIds: ["dashboard"],
			commandId: null,
			reason: "Refunded by support",
		});
	expect((await decide()).body).toMatchObject({ ownership: "updated", overruledKeys: [key] });
	expect((await decide()).body).toMatchObject({ ownership: "unchanged", overruledKeys: [] });
});
