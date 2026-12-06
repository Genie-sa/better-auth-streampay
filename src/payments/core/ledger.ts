import type { PaymentProvider } from "./provider";
import type { PaymentMoneyOperation } from "./types";

/** Persisted key of a native money operation. It must stay byte-stable across releases. */
export function ledgerKey(
	provider: Pick<PaymentProvider, "id">,
	operation: Pick<PaymentMoneyOperation, "kind" | "id">,
): string {
	return `${provider.id}:${operation.kind}:${operation.id}`;
}
