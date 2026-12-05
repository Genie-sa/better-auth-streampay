import type { PaymentCurrency } from "./money";
import type { PaymentProvider } from "./provider";
import type { PaymentMoneyOperation, PaymentWebhookEvent } from "./types";

export interface LedgerOperation {
	kind: PaymentMoneyOperation["kind"];
	id: string;
	orderId: string;
	amountMinor: number;
	currency: PaymentCurrency;
}

/**
 * The persisted identity of a native money operation. Webhook deliveries, return-page fetches,
 * admin commands and reconciles all record operations under this key, so it depends only on the
 * provider and the operation's native ID, never on how the evidence arrived. It must stay
 * byte-stable across releases.
 */
export function ledgerKey(
	provider: Pick<PaymentProvider, "id">,
	operation: Pick<LedgerOperation, "kind" | "id">,
): string {
	return `${provider.id}:${operation.kind}:${operation.id}`;
}

export function ledgerKeyForEvent(
	provider: Pick<PaymentProvider, "id">,
	event: Extract<PaymentWebhookEvent, { kind: "captured" | "refunded" | "voided" }>,
): string {
	switch (event.kind) {
		case "captured":
			return ledgerKey(provider, { kind: "captured", id: event.captureId });
		case "refunded":
			return ledgerKey(provider, { kind: "refunded", id: event.refundId });
		case "voided":
			return ledgerKey(provider, { kind: "voided", id: event.voidId });
	}
}
