export const CANONICAL_STATUSES = [
	"new",
	"approved",
	"authorised",
	"declined",
	"expired",
	"canceled",
	"updated",
	"partially_captured",
	"fully_captured",
	"partially_refunded",
	"fully_refunded",
	"voided",
	"closed",
] as const;
export type CanonicalStatus = (typeof CANONICAL_STATUSES)[number];
export const isCanonicalStatus = (s: string): s is CanonicalStatus => {
	for (const status of CANONICAL_STATUSES) {
		if (status === s) return true;
	}
	return false;
};
export const APPROVED_STATUSES: ReadonlySet<CanonicalStatus> = new Set(["approved", "authorised"]);
/** Final for the order lifecycle, but not sinks: `fully_refunded` and `closed` can still take refunds. */
export const TERMINAL_STATUSES: ReadonlySet<CanonicalStatus> = new Set([
	"declined",
	"expired",
	"canceled",
	"fully_refunded",
	"voided",
	"closed",
]);
export interface PartialFullDerivationContext {
	totalAmountMinor: number | null;
	cumulativeMinor?: number | null;
}
export function deriveCapturedStatus(ctx: PartialFullDerivationContext): CanonicalStatus {
	if (ctx.totalAmountMinor == null || ctx.cumulativeMinor == null) {
		return "partially_captured";
	}
	return ctx.cumulativeMinor >= ctx.totalAmountMinor ? "fully_captured" : "partially_captured";
}
export function deriveRefundedStatus(ctx: PartialFullDerivationContext): CanonicalStatus {
	if (ctx.totalAmountMinor == null || ctx.cumulativeMinor == null) {
		return "partially_refunded";
	}
	return ctx.cumulativeMinor >= ctx.totalAmountMinor ? "fully_refunded" : "partially_refunded";
}
interface OrderBalances {
	amountMinor: number;
	captured: number;
	refunded: number;
	canceled: number;
}
export function statusFromBalances(
	native: CanonicalStatus,
	balances: OrderBalances,
): CanonicalStatus {
	if (balances.refunded > 0)
		return deriveRefundedStatus({
			totalAmountMinor:
				balances.captured > 0 ? balances.captured : balances.amountMinor - balances.canceled,
			cumulativeMinor: balances.refunded,
		});
	if (native === "closed" || native === "voided") return native;
	if (balances.captured > 0)
		return deriveCapturedStatus({
			totalAmountMinor: balances.amountMinor - balances.canceled,
			cumulativeMinor: balances.captured,
		});
	// `updated` carries no money evidence of its own, so it never implies an authorisation.
	return native;
}
const STATUS_TRANSITIONS: Readonly<Record<CanonicalStatus, ReadonlySet<CanonicalStatus>>> = {
	new: new Set([
		"approved",
		"authorised",
		"declined",
		"expired",
		"canceled",
		"partially_captured",
		"fully_captured",
		"partially_refunded",
		"fully_refunded",
		"closed",
		"voided",
	]),
	approved: new Set([
		"authorised",
		"declined",
		"expired",
		"canceled",
		"partially_captured",
		"fully_captured",
		"partially_refunded",
		"fully_refunded",
		"closed",
		"voided",
	]),
	authorised: new Set([
		"expired",
		"canceled",
		"voided",
		"partially_captured",
		"fully_captured",
		"partially_refunded",
		"fully_refunded",
		"closed",
	]),
	partially_captured: new Set([
		"fully_captured",
		"partially_refunded",
		"fully_refunded",
		"canceled",
		"closed",
		"voided",
	]),
	fully_captured: new Set(["partially_refunded", "fully_refunded", "voided", "closed"]),
	partially_refunded: new Set(["fully_refunded", "closed"]),
	// Verified money outranks a failure status: a retried invoice or a payment completed at expiry
	// still reads as paid.
	declined: new Set([
		"authorised",
		"partially_captured",
		"fully_captured",
		"partially_refunded",
		"fully_refunded",
	]),
	expired: new Set([
		"authorised",
		"partially_captured",
		"fully_captured",
		"partially_refunded",
		"fully_refunded",
	]),
	canceled: new Set(),
	fully_refunded: new Set(["partially_refunded"]),
	voided: new Set(),
	closed: new Set(["partially_refunded", "fully_refunded"]),
	updated: new Set(),
};
export function canTransition(
	from: CanonicalStatus | string,
	to: CanonicalStatus | string,
): boolean {
	if (from === to) return true;
	if (!isCanonicalStatus(to)) return false;
	if (!isCanonicalStatus(from)) return true;
	return STATUS_TRANSITIONS[from].has(to);
}
