/**
 * Live sandbox round 14 (e2e R14 on the r27 build), note N14-1: a Moyasar refund whose reply is lost,
 * and whose recovery read disagrees with the preflight about the capture, throws a typed capture
 * conflict whose attachment books the refund. Moyasar refunds carry no request key, so nothing in the
 * attachment names the request: the command stayed pending, the call answered 409 with `commandId`,
 * and until the sweep the same 100 counted twice (the booked refund and the command's reservation).
 * The reply path now runs the sweep's own lookup at once, never re-sending.
 */
import { expect, it } from "vitest";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { moyasar } from "../../src/payments/providers/moyasar";
import { makeInstance } from "./_harness";
import * as m from "./providers/moyasar/helpers";

const invoice = m.invoiceFixture("invoice-paid");
const payment = invoice.payments?.[0];
if (!payment) throw new Error("fixture lacks a payment");
const invPath = `/v1/invoices/${invoice.id}`;
const payPath = `/v1/payments/${payment.id}`;

async function lostReply(recoveryCapture: number, findRefund: "refunded" | "unread") {
	const gross = payment?.amount ?? 0;
	const paid = {
		...invoice,
		status: "paid",
		payments: [{ ...payment, status: "paid", captured: gross, refunded: 0 }],
	};
	const refundedPayment = {
		...payment,
		status: "refunded",
		captured: gross,
		refunded: 100,
		refunded_at: "2026-12-04T10:00:00.000Z",
	};
	const refunded = { ...paid, payments: [refundedPayment] };
	const http = m.fakeFetch([
		{ method: "POST", path: "/v1/invoices", body: m.invoiceFixture("invoice-created") },
		{ method: "GET", path: invPath, body: paid },
		{ method: "GET", path: invPath, body: paid },
		{ method: "POST", path: `${payPath}/refund`, error: m.timeoutError() },
		// The recovery read of the payment itself reports another gross capture: the adapter throws the
		// capture conflict before it reads the invoice again.
		{ method: "GET", path: payPath, body: { ...refundedPayment, captured: recoveryCapture } },
		// The sweep's lookup (`findRefund`), now run by the reply path.
		...(findRefund === "refunded"
			? [{ method: "GET" as const, path: invPath, body: refunded }]
			: [{ method: "GET" as const, path: invPath, error: m.timeoutError() }]),
	]);
	const provider = moyasar({
		secretKey: m.TEST_SECRET_KEY,
		webhookSecret: m.FIXTURE_WEBHOOK_SECRET,
		fetch: http.fetch,
	});
	const app = await makeInstance({
		providers: { moyasar: provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { amount: (gross / 100).toFixed(2), currency: "SAR" },
				description: "Fixture order",
			}),
		},
	});
	expect(
		(await app.startCheckout({ provider: "moyasar", orderReferenceId: "ord_fixture_1" })).status,
	).toBe(200);
	const admin = (op: string, body: Record<string, unknown> = {}) =>
		app.http("POST", `/gcc-payments/admin/orders/${invoice.id}/${op}`, {
			headers: app.adminHeaders,
			body,
		});
	expect((await admin("reconcile")).status).toBe(200);
	expect(app.orderRow().capturedAmountMinor).toBe(gross);
	const answer = await admin("refund", {
		merchantRefundId: "refund-n14-1",
		totalAmount: { currency: "SAR", amount: "1.00" },
	});
	return { app, http, answer, gross };
}

it("answers the saved result when the provider's records prove a refund a thrown reply's attachment booked", async () => {
	const { app, http, answer, gross } = await lostReply(300, "refunded");
	expect(answer.status).toBe(200);
	expect(answer.body).toMatchObject({ refundId: `${payment.id}:refund`, state: "succeeded" });
	const row = app.orderRow();
	expect(row.refundedAmountMinor).toBe(100);
	const commands = readCommands(String(row.moneyCommands));
	expect(commands.map((command) => command.state)).toEqual(["completed"]);
	// The command's reservation is gone: the 100 counts once.
	expect(row.pendingRefundAmountMinor ?? 0).toBe(0);
	const view = await app.http("GET", `/gcc-payments/admin/orders/${invoice.id}`, {
		headers: app.adminHeaders,
	});
	const disputed = (
		view.body as {
			discrepancy?: { captures?: Record<string, { refundFloorMinor: number }> } | null;
		}
	).discrepancy?.captures?.[payment.id];
	// The capture conflict still stands for the operator, and its floor counts the refund once.
	expect(disputed?.refundFloorMinor).toBe(100);
	expect(
		readLedger(String(row.appliedOperations)).discrepancy?.captures?.[payment.id],
	).toBeDefined();
	expect(app.callbacksOf("onRefunded")).toHaveLength(1);
	// No re-send: one refund POST in all.
	expect(
		http.calls.filter((call) => call.method === "POST" && call.path.endsWith("/refund")),
	).toHaveLength(1);
	expect(row.capturedAmountMinor).toBeLessThanOrEqual(gross);
	expect(http.pending()).toEqual([]);
});

it("keeps the 409 and the reservation when the lookup cannot prove the request, and never re-sends", async () => {
	const { app, http, answer } = await lostReply(300, "unread");
	expect([answer.status, answer.body.code]).toEqual([409, "PROVIDER_DISCREPANCY"]);
	expect(answer.body.commandId).toBeTruthy();
	const commands = readCommands(String(app.orderRow().moneyCommands));
	expect(commands.map((command) => command.state)).toEqual(["pending"]);
	expect(
		http.calls.filter((call) => call.method === "POST" && call.path.endsWith("/refund")),
	).toHaveLength(1);
	expect(http.pending()).toEqual([]);
});
