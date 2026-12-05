import { expect, it } from "vitest";
import type { PaymentOrderState } from "../../src/payments/core/types";
import { snapshotFacts } from "../../src/payments/plugins/reconcile";
import { statusVoidId } from "../../src/payments/plugins/snapshot";

it("names a status-only void apart from the capture that shares the payment ID", () => {
	const remote: PaymentOrderState = {
		raw: {},
		providerOrderId: "payment",
		status: "voided",
		totalAmount: { currency: "SAR", amount: "100.00" },
		capturedAmountMinor: 10000,
		refundedAmountMinor: 0,
		operations: [{ id: "payment", kind: "captured", currency: "SAR", amountMinor: 10000 }],
	};
	const order = {
		id: "o1",
		provider: "fake",
		providerOrderId: "payment",
		amountMinor: 10000,
		currency: "SAR",
		status: "fully_captured",
		capturedAmountMinor: 10000,
	} as unknown as Parameters<typeof snapshotFacts>[0];
	const money = snapshotFacts(order, remote).filter(
		(fact): fact is Extract<typeof fact, { kind: "voided" }> => fact.kind === "voided",
	);
	expect(money).toEqual([{ kind: "voided", id: statusVoidId("payment") }]);
	expect(statusVoidId("payment")).not.toBe("payment");
});
