import type {
	PaymentAdminRemoteOrder,
	PaymentOrderState,
	PaymentPersistedOrder,
	PaymentRemoteOrder,
} from "../core/types";
import type { OrderRecord } from "./order";

function dateOrNull(value: Date | string | null | undefined): Date | null {
	if (value == null) return null;
	const date = value instanceof Date ? value : new Date(value);
	return Number.isFinite(date.getTime()) ? date : null;
}

function date(value: Date | string): Date {
	return value instanceof Date ? value : new Date(value);
}

// An allowlist, so a new private column can never leak.
export function publicOrder(row: OrderRecord): PaymentPersistedOrder {
	return {
		id: row.id,
		userId: row.userId ?? null,
		provider: row.provider,
		orderReferenceId: row.orderReferenceId,
		providerOrderId: row.providerOrderId ?? null,
		providerCheckoutId: row.providerCheckoutId ?? null,
		providerPaymentId: row.providerPaymentId ?? null,
		status: row.status,
		amountMinor: row.amountMinor,
		currency: row.currency,
		paymentMethod: row.paymentMethod ?? null,
		paymentBrand: row.paymentBrand ?? null,
		paymentLast4: row.paymentLast4 ?? null,
		failureReason: row.failureReason ?? null,
		expiresAt: dateOrNull(row.expiresAt),
		capturedAmountMinor: row.capturedAmountMinor ?? 0,
		refundedAmountMinor: row.refundedAmountMinor ?? 0,
		pendingRefundAmountMinor: row.pendingRefundAmountMinor ?? 0,
		voidedAmountMinor: row.voidedAmountMinor ?? 0,
		canceledAmountMinor: row.canceledAmountMinor ?? 0,
		refundable: row.refundable ?? null,
		partialRefundable: row.partialRefundable ?? null,
		authorisedAt: dateOrNull(row.authorisedAt),
		capturedAt: dateOrNull(row.capturedAt),
		canceledAt: dateOrNull(row.canceledAt),
		metadata: row.metadata ?? null,
		createdAt: date(row.createdAt),
		updatedAt: date(row.updatedAt),
	};
}

export function adminRemote(remote: PaymentOrderState): PaymentAdminRemoteOrder {
	const { raw: _raw, checkoutUrl: _url, requestKey: _key, ...rest } = remote;
	return rest;
}

export function publicRemote(remote: PaymentOrderState): PaymentRemoteOrder {
	const { incomplete: _incomplete, ...rest } = adminRemote(remote);
	return rest;
}
