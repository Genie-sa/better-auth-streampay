/**
 * Immutable payment copies for Moyasar's capture comparisons (round 26, adapter blocker 4). A copy is
 * one source's record of a payment, exactly as that source showed it: the payment's own record
 * (`GET /v1/payments/:id`), the invoice read before a mutation (`preflight-invoice`), or the invoice
 * read now or again after it (`invoice`).
 * A copy is never rewritten with another copy's data. Each one is a deep-frozen clone with its source
 * label, so no later normalisation can change what a source said, and a conflict builder receives the
 * copies the sources sent, never one derived from another. Internal: not part of the package's API.
 */
import type { ObservedCapture, PaymentProviderError } from "../../core/errors";
import { moyasarConflictingReads, moyasarInvoiceStatusFor, moyasarPaymentMoney } from "./adapter";
import type { MoyasarInvoice, MoyasarPayment } from "./types";

/** Which read a copy came from. */
export type CopyOrigin = "detail" | "invoice" | "preflight-invoice";

/**
 * One copy in a capture comparison: the payment as its source showed it (frozen), the gross capture
 * it supports on its own source's evidence (`ownCapture`; undefined when it supports none), the
 * public source label the conflict reports (`detail` for the payment's own record, `list` for an
 * invoice's copy), the read it came from, and the status of the invoice that showed it (an invoice's
 * copy only).
 *
 * Round 27 (adapter blocker 4): `capture` is always computed from this copy and its own source alone
 * (`supportedBy`), never supplied by a caller. A caller cannot hand a copy a capture another copy
 * established, such as the preflight invoice's status applied to the payment's own record.
 */
export interface CaptureCopy {
	readonly payment: Readonly<MoyasarPayment>;
	readonly capture: number | undefined;
	readonly source: ObservedCapture["source"];
	readonly origin: CopyOrigin;
	/** The status of the invoice this copy came from; undefined for the payment's own record. */
	readonly invoiceStatus: string | undefined;
}

/** `value` and everything it holds, frozen in place. */
function deepFreeze<T>(value: T): T {
	if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const inner of Object.values(value)) deepFreeze(inner);
	}
	return value;
}

/**
 * The gross capture a payment record establishes on its own source's evidence (round 22, adapter
 * important 1), or undefined when it establishes none or its money cannot be read. `invoiceStatus` is
 * given only for an invoice's own copy of the payment: that invoice tells a voided purchase from a
 * voided authorization. A void whose raw capture is zero, read on its own record, proves a reversal
 * but no gross capture: borrowing the invoice's status for it would count the invoice twice.
 */
export function ownCapture(
	payment: Readonly<MoyasarPayment>,
	invoiceStatus?: string,
): number | undefined {
	try {
		const { capturedMinor } = moyasarPaymentMoney(payment as MoyasarPayment, { invoiceStatus });
		return payment.status === "voided" && capturedMinor === 0 ? undefined : capturedMinor;
	} catch {
		return undefined;
	}
}

/**
 * A copy of `payment` from `origin`: a deep-frozen clone, so neither the caller's object nor the copy
 * can change afterwards. Its capture is `ownCapture` of the clone under the status of the invoice that
 * showed it (an invoice's copy only: the payment's own record is read without any invoice, whatever
 * the caller passes). Round 27 (adapter blocker 4): no caller supplies a capture. Round 29 (adapter
 * blocker 2): no caller supplies a status either. The caller names the invoice read the copy came
 * from, and its status applies only when that read contained this very copy
 * (`moyasarInvoiceStatusFor`).
 */
export function captureCopy(
	payment: MoyasarPayment,
	origin: CopyOrigin,
	options: { invoice?: Pick<MoyasarInvoice, "status" | "payments"> | undefined } = {},
): CaptureCopy {
	const frozen = deepFreeze(structuredClone(payment));
	const invoiceStatus =
		origin === "detail" || options.invoice === undefined
			? undefined
			: moyasarInvoiceStatusFor(options.invoice, payment);
	return Object.freeze({
		payment: frozen,
		capture: ownCapture(frozen, invoiceStatus),
		source: origin === "detail" ? "detail" : "list",
		origin,
		invoiceStatus,
	});
}

/**
 * The gross capture `copy` supports on its own source alone (round 27): `ownCapture` of its payment
 * under its own invoice's status. Equal to `copy.capture` for every copy `captureCopy` builds; the
 * property tests check it at the public boundary too.
 */
export function supportedBy(
	copy: Pick<CaptureCopy, "payment" | "invoiceStatus">,
): number | undefined {
	return ownCapture(copy.payment, copy.invoiceStatus);
}

/** The distinct positive gross captures `copies` support, ascending. */
export function positiveCaptures(copies: ReadonlyArray<CaptureCopy>): number[] {
	return [
		...new Set(
			copies.flatMap((copy) =>
				copy.capture !== undefined && copy.capture > 0 ? [copy.capture] : [],
			),
		),
	].sort((a, b) => a - b);
}

/**
 * The payment a capture conflict's order carries (round 22, adapter important 2): the smallest gross
 * capture any copy independently supports, with a reversal of no more than it. Each attached
 * operation takes its status and its amount from one source copy, never from two (round 25, adapter
 * blocker 2). A void is attached only from a copy that itself supports that capture and shows it
 * voided: a void another copy shows (a zero-raw void on the payment's own record, which supports no
 * capture, beside a 500 capture on an invoice) is never moved onto that capture, and stays in the
 * conflict's evidence (round 26, adapter blocker 4). A refund any copy shows is money that left
 * (round 23, adapter blocker 1): it stays under its stable ID, the largest refund any copy shows, on
 * that capture, and is never shrunk to fit (round 24, adapter blocker 2): when it exceeds the smallest
 * supported capture, the copy carries that capture with no refund, and the exact refund stays in the
 * evidence. Always a new object: the copies are never changed. Undefined when no copy supports a
 * capture.
 */
export function provenCopy(copies: ReadonlyArray<CaptureCopy>): MoyasarPayment | undefined {
	let smallest: { payment: Readonly<MoyasarPayment>; capture: number } | undefined;
	for (const { payment, capture } of copies)
		if (capture !== undefined && (smallest === undefined || capture < smallest.capture))
			smallest = { payment, capture };
	if (smallest === undefined) return undefined;
	if (smallest.capture === 0) return { ...smallest.payment };
	const capture = smallest.capture;
	const voided = copies.find(
		(copy) => copy.payment.status === "voided" && copy.capture === capture,
	)?.payment;
	if (voided !== undefined) return { ...voided, captured: capture };
	let refunded: Readonly<MoyasarPayment> | undefined;
	for (const { payment } of copies)
		if (
			payment.status === "refunded" &&
			(refunded === undefined || payment.refunded > refunded.refunded)
		)
			refunded = payment;
	if (refunded === undefined) return { ...smallest.payment };
	if (refunded.refunded > smallest.capture) {
		// The settlement the smaller capture cannot hold is left out of the attachment, never booked at
		// another amount under the same ID: a captured copy at that capture, with no refund.
		if (smallest.payment.status !== "refunded") return { ...smallest.payment };
		return {
			...smallest.payment,
			status: "captured",
			captured: smallest.capture,
			refunded: 0,
			refunded_at: null,
		};
	}
	return { ...refunded, captured: smallest.capture };
}

/**
 * The typed capture conflict among `copies` (`moyasarConflictingReads`): every copy as its source
 * showed it, with its public source label and its own supported capture, in the order given.
 */
export function conflictingCopies(
	message: string,
	copies: ReadonlyArray<CaptureCopy>,
): PaymentProviderError {
	return moyasarConflictingReads(
		message,
		copies.map((copy) => copy.payment as MoyasarPayment),
		copies.map((copy) => copy.source),
		copies.map((copy) => copy.capture),
	);
}
