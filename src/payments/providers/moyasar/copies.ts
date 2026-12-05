/** Capture-comparison copies: deep-frozen clones, never rewritten with another copy's data. */
import type { ObservedCapture, PaymentProviderError } from "../../core/errors";
import { moyasarConflictingReads, moyasarInvoiceStatusFor, moyasarPaymentMoney } from "./adapter";
import type { MoyasarInvoice, MoyasarPayment } from "./types";

export type CopyOrigin = "detail" | "invoice" | "preflight-invoice";

/** `capture` comes from this copy and its own source alone. */
export interface CaptureCopy {
	readonly payment: Readonly<MoyasarPayment>;
	readonly capture: number | undefined;
	readonly source: ObservedCapture["source"];
	readonly origin: CopyOrigin;
	readonly invoiceStatus: string | undefined;
}

function deepFreeze<T>(value: T): T {
	if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const inner of Object.values(value)) deepFreeze(inner);
	}
	return value;
}

/** A zero-raw-capture void read on its own record proves a reversal but no gross capture. */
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

export function supportedBy(
	copy: Pick<CaptureCopy, "payment" | "invoiceStatus">,
): number | undefined {
	return ownCapture(copy.payment, copy.invoiceStatus);
}

export function positiveCaptures(copies: ReadonlyArray<CaptureCopy>): number[] {
	return [
		...new Set(
			copies.flatMap((copy) =>
				copy.capture !== undefined && copy.capture > 0 ? [copy.capture] : [],
			),
		),
	].sort((a, b) => a - b);
}

/** The smallest supported capture, each operation from one copy; a refund is never shrunk. */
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
