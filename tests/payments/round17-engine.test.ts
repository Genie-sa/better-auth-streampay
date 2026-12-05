import { expect, it, vi } from "vitest";
import {
	observedOrderOf,
	PaymentPluginError,
	PaymentProviderError,
	withObservedOrder,
} from "../../src/payments/core/errors";
import type { PaymentOrderState } from "../../src/payments/core/types";
import { readLedger, writeLedger } from "../../src/payments/plugins/ledger";
import type { OrderRecord } from "../../src/payments/plugins/order";
import { reconcileOrder } from "../../src/payments/plugins/reconcile";
import {
	type StoredWebhookEvent,
	whileHoldingWebhookClaim,
} from "../../src/payments/plugins/webhook-events";
import { makeInstance, settledCheckout } from "./_harness";
import { tapApi } from "./_tap-api";
import { chargeFixture, logs, refundFixture } from "./providers/tap/helpers";

const snapshot: PaymentOrderState = {
	providerOrderId: "sample",
	raw: {},
	status: "new",
	totalAmount: { currency: "SAR", amount: "1.00" },
	capturedAmountMinor: 0,
	refundedAmountMinor: 0,
};

it.each([1, 5])("retains the later observation under %i layers of contextual errors", (depth) => {
	const earlier = { ...snapshot, incomplete: "preflight" };
	let error: Error = new PaymentProviderError("sample", "later observation", { order: snapshot });
	for (let i = 0; i < depth; i++) error = new PaymentPluginError("REFUND_FAILED", "context", error);
	expect(observedOrderOf(withObservedOrder("sample", error, earlier))).toBe(snapshot);
});

it.each([
	"limit",
	"gap",
	"scope",
] as const)("classifies the pass when a detail reports %s", async (kind) => {
	const t = await makeInstance();
	const { providerOrderId } = await settledCheckout(t);
	const provider = t.providers.fake;
	if (!provider?.fetchRefund) throw new Error("missing fake detail reader");
	const row = t.orderRow() as unknown as OrderRecord;
	const ledger = readLedger(row.appliedOperations);
	ledger.discrepancy = {
		generation: "review",
		observedAt: new Date().toISOString(),
		reason: "missing document",
		refundIds: ["unavailable"],
	};
	row.appliedOperations = writeLedger(ledger);
	vi.spyOn(provider, "fetchRefund").mockImplementation(async (_order, id) => {
		if (id === "unavailable") throw new Error("document unavailable");
		return {
			kind: "refunded",
			id,
			state: "failed",
			amountMinor: 0,
			currency: "SAR",
			order: {
				...t.gateway.snapshot(providerOrderId),
				incomplete: "detail coverage",
				incompleteKind: kind,
			},
		};
	});
	const pass = await reconcileOrder(
		await t.context(),
		{ callbacks: undefined },
		provider,
		row,
		providerOrderId,
		{ refundIds: ["sample-detail"] },
	);
	expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("review");
	expect(pass.verdict?.complete).toBe(kind === "scope");
});

it("checks the webhook claim before entering merchant code after prior processing", async () => {
	const t = await makeInstance();
	const run = vi.fn(async () => undefined);
	const unowned: StoredWebhookEvent = {
		id: "no-owner",
		provider: "fake",
		eventKind: "sample",
		eventType: "sample",
		dedupKey: "sample",
		receivedAt: new Date(),
		attempts: 1,
		processingToken: "expired",
		status: "processing",
	};
	await whileHoldingWebhookClaim(await t.context(), unowned, run).catch(() => undefined);
	expect(run).not.toHaveBeenCalled();
});

it.each([false, true])("projects the replayed payload, legacy row = %s", async (legacy) => {
	const api = tapApi();
	const payloads: Record<string, unknown>[] = [];
	const t = await makeInstance({
		providers: { tap: api.provider },
		checkout: {
			resolveCheckout: () => ({
				totalAmount: { currency: "SAR", amount: "10.50" },
				description: "Sample",
			}),
		},
		webhooks: {
			onPayload: ({ payload }) => {
				payloads.push(payload);
				if (payloads.length === 1) throw new Error("retry");
			},
		},
	});
	expect((await t.startCheckout({ provider: "tap", orderReferenceId: "review" })).status).toBe(200);
	api.show("charge-captured-sar");
	const incoming = api.webhook("charge-captured-sar");
	expect((await t.http("POST", "/gcc-payments/webhooks/tap", incoming)).status).toBe(500);
	const row = t.rows("gccPaymentWebhookEvent")[0];
	if (!row) throw new Error("missing inbox row");
	if (legacy)
		row.payload = JSON.stringify({
			...JSON.parse(String(row.payload)),
			metadata: { fixture: "sample" },
		});
	const retry = await t.http("POST", "/gcc-payments/webhooks/tap", incoming);
	expect(retry.status).toBe(200);
	expect(payloads).toHaveLength(2);
	expect(payloads[1]).toEqual(payloads[0]);
});

it("uses the capture committed with the detail when reporting a coverage shortfall", async () => {
	const t = await makeInstance();
	const checkout = await t.startCheckout();
	expect(checkout.status).toBe(200);
	const id = String(checkout.body.providerOrderId);
	const before = t.gateway.snapshot(id);
	t.gateway.pay(id);
	const detail = {
		kind: "refunded",
		id: "sample",
		state: "succeeded",
		amountMinor: 200,
		currency: "SAR",
	} as const;
	const after = t.gateway.snapshot(id);
	after.operations = [...(after.operations ?? []), detail];
	after.refundedAmountMinor = detail.amountMinor;

	const provider = t.providers.fake;
	if (!provider?.fetchRefund) throw new Error("missing fake reader");
	vi.spyOn(provider, "fetchOrder").mockResolvedValue(before);
	vi.spyOn(provider, "fetchRefund").mockImplementation(async (_order, refundId) => {
		if (refundId !== detail.id) throw new Error("document unavailable");
		return { ...detail, order: after };
	});
	const row = t.orderRow() as unknown as OrderRecord;
	const ledger = readLedger(row.appliedOperations);
	// The unavailable document keeps this fixture blocked regardless of the sample's verdict.
	ledger.discrepancy = {
		generation: "review",
		reason: "inconsistent documents",
		observedAt: new Date().toISOString(),
		refundIds: ["sample", "unavailable"],
		refundEvidence: { sample: { detail: { state: "succeeded", amountMinor: 500 } } },
	};
	row.appliedOperations = writeLedger(ledger);
	const pass = await reconcileOrder(await t.context(), { callbacks: undefined }, provider, row, id);
	expect(readLedger(pass.order.appliedOperations).discrepancy?.generation).toBe("review");
	expect(pass.order.capturedAmountMinor).toBe(after.capturedAmountMinor);
	expect(pass.order.refundedAmountMinor).toBe(200);
	expect(pass.verdict?.refunds.map((item) => item.id)).toContain("sample");
});

it("marks a missing known refund as a gap when its individual read is unavailable", async () => {
	const { provider } = tapApi();
	const charge = chargeFixture("charge-captured-sar");
	const newer = { ...refundFixture("refund-get-sar"), charge_id: charge.id, amount: 1 };
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [newer] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({ refunds: [newer], has_more: false });
	vi.spyOn(provider.client, "retrieveRefund").mockRejectedValue(new Error("offline"));
	const seen = await provider.fetchOrder(charge.id, {
		...logs().ctx,
		knownRefunds: new Map([["re_older", { state: "succeeded", amountMinor: 200 } as const]]),
	});
	expect(seen.incompleteKind).toBe("gap");
});

it("reserves a contested refund when an individual read reports the opposite terminal state", async () => {
	const { provider } = tapApi();
	const charge = chargeFixture("charge-captured-sar");
	const listed = {
		...refundFixture("refund-get-sar"),
		charge_id: charge.id,
		amount: 1,
		status: "REFUNDED",
	};
	vi.spyOn(provider.client, "retrieveCharge").mockResolvedValue({
		...charge,
		refunds: { refund: [{ ...listed, status: "PENDING" }] },
	});
	vi.spyOn(provider.client, "listRefunds").mockResolvedValue({
		refunds: [listed],
		has_more: false,
	});
	vi.spyOn(provider.client, "retrieveRefund").mockResolvedValue({ ...listed, status: "FAILED" });
	const seen = await provider.fetchOrder(charge.id, logs().ctx);
	expect(seen.incompleteKind).toBe("gap");
	expect(seen.operations?.find((op) => op.id === listed.id)?.state).toBe("pending");
});
