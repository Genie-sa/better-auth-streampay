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

/**
 * The order as every endpoint returns it. An allowlist, so a new private column can never leak:
 * journals, the return-token hash, redirect destinations and the provider summary are never part
 * of it. Dates are `Date` objects, as in Better Auth's own models: JSON
 * responses carry them as ISO strings and the Better Auth client revives them.
 */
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

/** A provider snapshot for admin endpoints: without its raw payload, hosted URL or request key. */
export function adminRemote(remote: PaymentOrderState): PaymentAdminRemoteOrder {
	const { raw: _raw, checkoutUrl: _url, requestKey: _key, ...rest } = remote;
	return rest;
}

/** A provider snapshot for the buyer: the admin view without the adapter's `incomplete` reason. */
export function publicRemote(remote: PaymentOrderState): PaymentRemoteOrder {
	const { incomplete: _incomplete, ...rest } = adminRemote(remote);
	return rest;
}
