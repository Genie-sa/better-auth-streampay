import {
	type CaptureConflict,
	type ObservedCapture,
	type ObservedMoneyOperation,
	PaymentPluginError,
	PaymentProviderError,
	type UnexplainedMoneyReport,
} from "../../core/errors";
import { isOneOf, isRecord } from "../../core/guards";
import {
	formatAmount,
	isPaymentCurrency,
	type PaymentCurrency,
	parseAmount,
} from "../../core/money";
import { type CanonicalStatus, deriveCapturedStatus } from "../../core/status";
import type {
	PaymentAttempt,
	PaymentCheckoutInput,
	PaymentLocale,
	PaymentMethod,
	PaymentMethodDetails,
	PaymentMoneyOperation,
	PaymentOrderState,
	PaymentWebhookEvent,
} from "../../core/types";
import { type AbsoluteUrl, isAbsoluteUrl } from "../../core/url";
import {
	amountParseCause,
	amountParseReason,
	isCredentialFieldName,
	isUrlValued,
	requestCurrencyLabel,
	scrubDiagnosticDeep,
	scrubDiagnosticText,
} from "../http";
import {
	type FieldRule,
	isBooleanValue,
	isCodeValue,
	isCurrencyCode,
	isMinorUnits,
	isTimestampText,
	nullable,
	oneOf,
	projectEntry,
	projectFields,
	providerId,
	routingText,
	textMatching,
} from "../projection";
import {
	isMoyasarId,
	MOYASAR_ID_PATTERN,
	MOYASAR_INVOICE_STATUSES,
	MOYASAR_PAYMENT_STATUSES,
	moyasarInvoiceEventSchema,
	moyasarPaymentSchema,
} from "./schemas";
import type {
	MoyasarCreateInvoiceRequest,
	MoyasarInvoice,
	MoyasarPayment,
	MoyasarPaymentSource,
} from "./types";

export const MOYASAR_PROVIDER_ID = "moyasar";
/** Invoice metadata key holding the merchant's order reference. Searchable with `metadata[key]=`. */
export const MOYASAR_ORDER_REFERENCE_KEY = "gcc_order_reference";
/** Invoice metadata key holding the engine's request key, so recovery can match the exact request. */
export const MOYASAR_REQUEST_KEY = "gcc_request_key";
/**
 * Invoice metadata key holding the payer's page language (`en` or `ar`), written only when the
 * checkout set one. A fresh read re-applies it, so a replayed page keeps the payer's language.
 */
export const MOYASAR_LOCALE_KEY = "gcc_locale";
/** Metadata keys with this prefix are reserved for the plugin. */
export const MOYASAR_RESERVED_METADATA_PREFIX = "gcc_";
/** Smallest invoice and refund amount Moyasar accepts, in minor units, for every currency. */
export const MOYASAR_MINIMUM_AMOUNT_MINOR = 100;

/** Moyasar's limit per object, including the adapter's own keys. */
const METADATA_MAX_KEYS = 30;
/**
 * The adapter reserves three keys (`gcc_order_reference`, `gcc_request_key`, `gcc_locale`), leaving
 * merchants 27. `gcc_locale` is reserved even when unused, so the budget does not depend on locale.
 */
const ADAPTER_METADATA_KEYS = 3;
export const MOYASAR_MERCHANT_METADATA_MAX_KEYS = METADATA_MAX_KEYS - ADAPTER_METADATA_KEYS;
const METADATA_MAX_KEY_LENGTH = 40;
const METADATA_MAX_VALUE_LENGTH = 500;
/** Upper bound for `expiresInMinutes`; Moyasar documents no maximum, so keep it to a sane year. */
const MAX_EXPIRY_MINUTES = 365 * 24 * 60;

/** Payment statuses that mean money moved, or was held, on the payment. */
const SETTLED_PAYMENT_STATUSES = ["paid", "authorized", "captured", "refunded", "voided"] as const;
type SettledPaymentStatus = (typeof SETTLED_PAYMENT_STATUSES)[number];

/**
 * Moyasar has no refund object or refund ID, and a payment takes exactly one refund. The adapter
 * therefore names that one refund `<paymentId>:refund` wherever it succeeded: refund results,
 * `fetchOrder` operations and webhook events. A failed or unknown request is not that refund and
 * gets its own ID, `<paymentId>:refund-attempt:<requestKey>` (see the provider's `refund`).
 */
export function moyasarRefundId(paymentId: string): string {
	return `${paymentId}:refund`;
}

/** A payment can be voided at most once; its void is named `<paymentId>:void` everywhere. */
export function moyasarVoidId(paymentId: string): string {
	return `${paymentId}:void`;
}

/**
 * Bodies are scrubbed here too: mapping errors carry webhook payloads to merchant code, so they get
 * the diagnostic copy (`scrubMoyasarDiagnostic`). Messages quote values Moyasar sent (a status, an
 * ID), so they are scrubbed like any diagnostic text.
 */
function providerError(message: string, body?: unknown): PaymentProviderError {
	return new PaymentProviderError(
		MOYASAR_PROVIDER_ID,
		`moyasar: ${scrubDiagnosticText(message)}`,
		body === undefined ? undefined : { body: scrubMoyasarDiagnostic(body) },
	);
}

/**
 * Moyasar answered, and its money does not add up (amounts beyond the payment, a status its amounts
 * contradict, two settled payments on one invoice). Marked `discrepancy`, so the engine blocks
 * refunds and voids on the order until a consistent read (P8). Unknown statuses, unsupported
 * currencies, foreign identities and malformed payloads stay ordinary errors.
 *
 * `payments` are the records whose money makes up the inconsistency. Their refund
 * (`<paymentId>:refund`) and void (`<paymentId>:void`) operations are named (`moyasarMoneyIds`), so
 * the engine's block requires each to be read again before it clears (review round 10, blocker),
 * and the money each reports is carried as `evidence` (`moyasarMoneyEvidence`), so a later read must
 * account for that money, not just the ID (review round 11, blockers 1 and 2). Attempt IDs never
 * carry money and are never named. The money of a payment whose ID is not a Moyasar ID can be
 * neither named nor carried as evidence, so it is carried as `unexplained` money
 * (`moyasarUnexplainedMoney`): the engine's block then holds it until an operator lifts it
 * (`admin.resolveDiscrepancy`); no later read releases it (review round 13, finding C; round 14).
 */
function discrepancyError(
	message: string,
	payments: readonly MoyasarPayment[] = [],
): PaymentProviderError {
	return new PaymentProviderError(MOYASAR_PROVIDER_ID, `moyasar: ${scrubDiagnosticText(message)}`, {
		discrepancy: true,
		...moyasarMoneyIds(payments),
		evidence: moyasarMoneyEvidence(payments),
		unexplained: moyasarUnexplainedMoney(payments),
	});
}

/**
 * Two reads of one payment that cannot describe one order (round 18, adapter blocker 1): another
 * payment amount or currency, or a gross capture that changed beside a void. A typed discrepancy
 * (`discrepancyError`) whose evidence carries both observations, so the engine's block requires the
 * payment's refund and void to be read again against the money either read reported.
 *
 * When the copies disagree on the payment's gross capture (round 20, adapter important 5: a purchase
 * of 1,000 beside a manual capture of 500), the error also keeps a sanitized record of every copy
 * (`PaymentProviderError.captures`): the payment ID, the currency, and each copy's source, status and
 * canonical gross capture (`moyasarPaymentMoney`). The engine books only the smaller capture, which
 * every copy supports, and holds the rest disputed until the copies agree. `sources` says where each
 * observation was read; by default the first is the payment's own record (`detail`) and the rest are
 * invoice copies (`list`).
 *
 * `supported` gives each observation's gross capture as its own source independently establishes it
 * (round 22, adapter important 1), when the caller knows more than the record alone: an invoice copy
 * mapped with its invoice's status, or a void whose zero raw capture establishes none (`undefined`:
 * left out of the capture range, while its refund and void stay evidence). The comparison that raised
 * the conflict and the observations it carries then come from the same amounts.
 */
export function moyasarConflictingReads(
	message: string,
	observations: readonly MoyasarPayment[],
	sources?: ReadonlyArray<ObservedCapture["source"]>,
	supported?: ReadonlyArray<number | undefined>,
): PaymentProviderError {
	const error = discrepancyError(message, observations);
	const captures = moyasarCaptureConflicts(observations, sources, supported);
	if (captures.length === 0) return error;
	return new PaymentProviderError(MOYASAR_PROVIDER_ID, error.message, {
		discrepancy: true,
		refundIds: error.refundIds,
		voidIds: error.voidIds,
		evidence: error.evidence,
		unexplained: error.unexplained,
		captures,
	});
}

/**
 * The capture conflicts among copies of payments (`moyasarConflictingReads`): per payment ID with a
 * Moyasar ID and per currency (round 21, adapter important 2: copies in two currencies are an
 * identity contradiction, never one capture range, so foreign minor units stay out of it), every
 * copy whose canonical gross capture can be read, when two of them differ. A copy whose money cannot
 * be read is left out, and so is a payment in an unsupported currency. With `supported`, each copy's
 * capture is the amount given for it, and a copy given none is left out (round 22).
 */
function moyasarCaptureConflicts(
	observations: readonly MoyasarPayment[],
	sources?: ReadonlyArray<ObservedCapture["source"]>,
	supported?: ReadonlyArray<number | undefined>,
): CaptureConflict[] {
	const byPayment = new Map<
		string,
		{ id: string; currency: string; observations: ObservedCapture[] }
	>();
	observations.forEach((payment, index) => {
		if (!isMoyasarId(payment.id) || !isPaymentCurrency(payment.currency)) return;
		let capturedMinor: number;
		if (supported !== undefined) {
			const given = supported[index];
			if (given === undefined) return;
			capturedMinor = given;
		} else
			try {
				capturedMinor = moyasarPaymentMoney(payment).capturedMinor;
			} catch {
				return;
			}
		const source = sources?.[index] ?? (index === 0 ? "detail" : "list");
		const key = JSON.stringify([payment.id, payment.currency]);
		const seen = byPayment.get(key) ?? {
			id: payment.id,
			currency: payment.currency,
			observations: [],
		};
		seen.observations.push({ source, status: payment.status, capturedMinor });
		byPayment.set(key, seen);
	});
	// A payment whose copies name two currencies has no capture range at all.
	const currencies = new Map<string, Set<string>>();
	for (const seen of byPayment.values())
		currencies.set(seen.id, new Set([...(currencies.get(seen.id) ?? []), seen.currency]));
	const conflicts: CaptureConflict[] = [];
	for (const seen of byPayment.values())
		if (
			(currencies.get(seen.id)?.size ?? 0) === 1 &&
			new Set(seen.observations.map((copy) => copy.capturedMinor)).size > 1
		)
			conflicts.push({ id: seen.id, currency: seen.currency, observations: seen.observations });
	return conflicts;
}

/**
 * A discrepancy one payment of `invoice` raised, widened to every payment the invoice holds (all its
 * own, `assertInvoicePayments`): a contradiction in one attempt must not drop the settled payment's
 * refund or void beside it, or the money behind them (review round 11, blocker 1). Any other error
 * is returned as is.
 */
function withInvoiceMoney(
	error: unknown,
	payments: readonly MoyasarPayment[],
	currency: string,
): unknown {
	if (!(error instanceof PaymentProviderError) || !error.discrepancy) return error;
	const ids = moyasarMoneyIds(payments);
	return new PaymentProviderError(MOYASAR_PROVIDER_ID, error.message, {
		...(error.body === undefined ? {} : { body: error.body }),
		discrepancy: true,
		refundIds: [...error.refundIds, ...ids.refundIds],
		voidIds: [...error.voidIds, ...ids.voidIds],
		// Only money in the invoice's currency is evidence about it (round 15, adapter important 4):
		// another currency's minor units are not the order's, wherever the error first counted them.
		// The IDs stay required, so the engine reads them again.
		evidence: [...error.evidence, ...moyasarMoneyEvidence(payments)].filter(
			(entry) => entry.operation.currency === currency,
		),
		// The invoice's own report replaces the payment-level one: the invoice's payments include the
		// ones the error counted, and only here is the invoice's currency known, so unnamed money in
		// another currency is left out and one claim counts once (review round 14, adapter
		// important 5). The payment-level report can only be larger by what those checks drop.
		unexplained: moyasarUnexplainedMoney(payments, currency),
		captures: error.captures,
	});
}

/**
 * The money payments whose ID is not a Moyasar ID (`isMoyasarId`) claim: what each refunded, and
 * what each released when it is `voided`. Such a payment names nothing and carries no evidence
 * (`moyasarMoneyIds`, `moyasarMoneyEvidence`), so a discrepancy about it would otherwise carry no
 * money at all, and a coherent earlier read could clear it while the refund stands (review round
 * 13, finding C). A payment in an unsupported currency reports nothing, as for evidence, and so
 * does one in another currency than `currency` (the invoice's, when known): its minor units are not
 * the order's (review round 14, adapter important 5). Copies of one malformed payment (the same
 * unreadable ID) count once, at the largest amount any copy claims per kind: they cannot be read
 * apart, and adding them would claim the same refund twice.
 */
export function moyasarUnexplainedMoney(
	payments: readonly MoyasarPayment[],
	currency?: string,
): UnexplainedMoneyReport {
	const claims = new Map<string, { refundMinor: number; voidMinor: number }>();
	for (const payment of payments) {
		if (!isPaymentCurrency(payment.currency) || isMoyasarId(payment.id)) continue;
		if (currency !== undefined && payment.currency !== currency) continue;
		const key = typeof payment.id === "string" ? payment.id : JSON.stringify(payment.id ?? null);
		const claim = claims.get(key) ?? { refundMinor: 0, voidMinor: 0 };
		if (payment.refunded > 0) claim.refundMinor = Math.max(claim.refundMinor, payment.refunded);
		const released = payment.captured > 0 ? payment.captured : payment.amount;
		if (payment.status === "voided" && released > 0)
			claim.voidMinor = Math.max(claim.voidMinor, released);
		claims.set(key, claim);
	}
	let refundMinor = 0;
	let voidMinor = 0;
	for (const claim of claims.values()) {
		refundMinor += claim.refundMinor;
		voidMinor += claim.voidMinor;
	}
	return {
		...(refundMinor > 0 ? { refundMinor } : {}),
		...(voidMinor > 0 ? { voidMinor } : {}),
	};
}

/**
 * An ISO 8601 date and time with an explicit offset (`Z` or `±hh:mm`), the only shape Moyasar
 * sends. Anything else (a bare day number, a date without a time, a local time without an offset)
 * would be read by `Date.parse` in the host's timezone or as some arbitrary date, so it is refused
 * (review round 14, adapter nit).
 */
const MOYASAR_TIMESTAMP =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):?(\d{2}))$/;

/** Whether `year-month-day` names a day that exists (`2027-02-30` does not; `Date.UTC` rolls it). */
function isCalendarDate(year: number, month: number, day: number): boolean {
	const date = new Date(Date.UTC(year, month - 1, day));
	return (
		date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
	);
}

/**
 * `value` as ISO 8601 in UTC when it is an unambiguous Moyasar timestamp, else undefined. Every
 * component must exist (round 16, adapter nit): a day past the month's end (`2027-02-30`), an hour
 * past 23, a minute or second past 59, or an offset past 23:59 is refused rather than rolled over.
 */
function strictTimestamp(value: string | null | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	const parts = MOYASAR_TIMESTAMP.exec(value);
	if (!parts) return undefined;
	const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = parts
		.slice(1)
		.map((part) => (part === undefined ? 0 : Number(part))) as [
		number,
		number,
		number,
		number,
		number,
		number,
		number,
		number,
	];
	if (
		!isCalendarDate(year, month, day) ||
		hour > 23 ||
		minute > 59 ||
		second > 59 ||
		offsetHour > 23 ||
		offsetMinute > 59
	)
		return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** A calendar date alone (`2027-01-12`), which Create Invoice accepts as `expired_at`. */
const MOYASAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * An invoice's `expired_at` as ISO 8601 in UTC (round 15, adapter important 2): an unambiguous
 * timestamp with an offset (`strictTimestamp`), or a calendar date alone, which Create Invoice
 * accepts and a read may echo, taken as the start of that day in UTC. Undefined when it is absent,
 * empty or neither, or names a day or time that does not exist. Both the reported deadline and the
 * payability check use this one parser, and the payability check fails closed on undefined;
 * operation timestamps stay strict (`moyasarOperationCreatedAt`).
 *
 * The UTC midnight is an assumption (round 16, adapter nit): Moyasar's Create Invoice documents a
 * date alone as the start of that day without naming the timezone, and every recorded read carries
 * a full timestamp with an offset. Read in Riyadh time (UTC+3), the deadline would fall three hours
 * earlier than this one.
 */
export function moyasarExpiresAt(value: string | null | undefined): string | undefined {
	const strict = strictTimestamp(value);
	if (strict !== undefined || typeof value !== "string") return strict;
	const date = MOYASAR_DATE.exec(value);
	if (!date) return undefined;
	const [, year, month, day] = date.map(Number) as [number, number, number, number];
	// A date that does not exist (`2027-02-30`) rolls over in `Date.UTC`: refused.
	return isCalendarDate(year, month, day)
		? new Date(Date.UTC(year, month - 1, day)).toISOString()
		: undefined;
}

/**
 * The effective time of a Moyasar refund or void, as ISO 8601, from the payment's `refunded_at` or
 * `voided_at`: Moyasar's API describes them as the times the payment was refunded or voided. Both
 * operations are synchronous (the API answers with the refunded or voided payment) and a payment
 * takes one refund, so the time the payment records is when that successful reversal was recorded.
 * It is not when the request began, and carries no ordering guarantee against the merchant's clock
 * (`PaymentMoneyOperation.createdAt` is informational). Only an unambiguous timestamp with an offset
 * is read (`strictTimestamp`); anything else leaves it absent.
 */
export function moyasarOperationCreatedAt(value: string | null | undefined): string | undefined {
	return strictTimestamp(value);
}

/** `createdAt` for an operation spread, when `value` is a readable timestamp. */
function createdAtOf(value: string | null | undefined): Pick<PaymentMoneyOperation, "createdAt"> {
	const createdAt = moyasarOperationCreatedAt(value);
	return createdAt ? { createdAt } : {};
}

/**
 * The money operations a payment record claims, by their stable IDs: its refund when it reports a
 * refunded amount or the `refunded` status, its void when it is `voided`. These are what a
 * discrepancy about the payment must have verified again; the capture is the payment itself. A
 * payment whose ID is not a Moyasar ID (`isMoyasarId`) names nothing.
 */
export function moyasarMoneyIds(payments: readonly MoyasarPayment[]): {
	refundIds: string[];
	voidIds: string[];
} {
	const refundIds: string[] = [];
	const voidIds: string[] = [];
	for (const payment of payments) {
		// A malformed ID is never named: the discrepancy stands without it (review round 12, nit 3).
		if (!isMoyasarId(payment.id)) continue;
		if (payment.status === "refunded" || payment.refunded > 0)
			refundIds.push(moyasarRefundId(payment.id));
		if (payment.status === "voided") voidIds.push(moyasarVoidId(payment.id));
	}
	return { refundIds, voidIds };
}

/**
 * The live money the payment records claim for their refund and void operations, as evidence for a
 * discrepancy (`PaymentProviderError.evidence`): a refund of `refunded` when it is positive (Moyasar
 * refunds are synchronous, so it succeeded), and a void of the money it released when the payment
 * is `voided`. Each is `list` evidence: a payment is read as an entry of its invoice, never as the
 * refund's own record. A payment in an unsupported currency, or whose ID is not a Moyasar ID
 * (`isMoyasarId`), reports nothing.
 */
export function moyasarMoneyEvidence(
	payments: readonly MoyasarPayment[],
): ObservedMoneyOperation[] {
	const evidence: ObservedMoneyOperation[] = [];
	for (const payment of payments) {
		if (!isPaymentCurrency(payment.currency) || !isMoyasarId(payment.id)) continue;
		const currency = payment.currency;
		if (payment.refunded > 0)
			evidence.push({
				operation: {
					id: moyasarRefundId(payment.id),
					kind: "refunded",
					amountMinor: payment.refunded,
					currency,
					state: "succeeded",
					...createdAtOf(payment.refunded_at),
				},
				source: "list",
			});
		const released = payment.captured > 0 ? payment.captured : payment.amount;
		if (payment.status === "voided" && released > 0)
			evidence.push({
				operation: {
					id: moyasarVoidId(payment.id),
					kind: "voided",
					amountMinor: released,
					currency,
					...createdAtOf(payment.voided_at),
				},
				source: "list",
			});
	}
	return evidence;
}

function rejectedPluginError(
	code: ConstructorParameters<typeof PaymentPluginError>[0],
	message: string,
	cause?: unknown,
): PaymentPluginError {
	return new PaymentPluginError(code, `moyasar: ${message}`, cause, { rejected: true });
}

export function isSettledPaymentStatus(status: string): status is SettledPaymentStatus {
	return isOneOf(status, SETTLED_PAYMENT_STATUSES);
}

function requireCurrency(currency: string, what: string): PaymentCurrency {
	if (!isPaymentCurrency(currency)) {
		throw providerError(`${what} currency ${currency} is not a supported payment currency`);
	}
	return currency;
}

/** What is known about a payment beyond its own record. */
export interface MoyasarPaymentContext {
	/**
	 * The status of the invoice the payment was read with (`GET /v1/invoices/:id`), when it was read
	 * as part of one. It tells a voided purchase from a voided authorization (`moyasarPaymentMoney`).
	 */
	invoiceStatus?: string | undefined;
}

/**
 * Whether an invoice status records a completed purchase: Moyasar moves an invoice to `paid` when a
 * purchase pays it, and on to `refunded` or `voided` with that payment (recorded:
 * `invoice-voided.json`). A manual authorization leaves its invoice `initiated`, even once captured
 * (recorded: `invoice-authorized.json`, `invoice-captured.json`), and so does a failed attempt that
 * Moyasar later reverses.
 */
function invoiceRecordsPurchase(status: string | undefined): boolean {
	return status === "paid" || status === "refunded" || status === "voided";
}

/** The money a payment snapshot proves, as native operations with stable IDs. */
export interface MoyasarPaymentMoney {
	currency: PaymentCurrency;
	capturedMinor: number;
	refundedMinor: number;
	voidedMinor: number;
	operations: PaymentMoneyOperation[];
}

/**
 * Derives captured, refunded and voided money from one payment snapshot.
 *
 * Sandbox-verified facts this relies on:
 * - A purchase (`paid`) payment reports `captured: 0`; the charged amount is `amount`.
 *   `captured` is only filled for manual-capture payments.
 * - `refunded` is cumulative and a payment accepts a single refund, so it is one operation.
 * - A `voided` payment looks the same whether it was voided from `authorized` or `paid`: a
 *   hosted-invoice purchase also reports `captured: 0` and `captured_at: null`, so the payment
 *   alone does not tell a voided purchase from a voided authorization (including Moyasar's own
 *   reversal of a `TIMED_OUT` payment that went through). A manual capture fills `captured`.
 * - The invoice does tell them apart (`MoyasarPaymentContext.invoiceStatus`): a purchase moves its
 *   invoice to `paid`, and the invoice follows the payment to `voided` (recorded:
 *   `invoice-voided.json`), while a manual authorization leaves its invoice `initiated` through
 *   authorization and capture (recorded: `invoice-authorized.json`, `invoice-captured.json`).
 *
 * A voided payment yields its void, for the money the void released (`captured` when a manual
 * capture filled it, otherwise `amount`), and the capture it reverses when one is proven: a
 * positive `captured` (a manual capture), or an invoice whose own status records the purchase
 * (`paid`, `refunded` or `voided`). The contract's captured total includes captures later reversed,
 * so a complete snapshot of a voided purchase lists it (review round 13, important 1). Without that
 * proof (a payment read on its own, as a webhook carries it, or an invoice that never recorded a
 * paid purchase) no capture is invented: that would make an `authorized → voided` order, or a `new`
 * order that first learns of an auto-reversed payment, fire `onCaptured` for money the merchant
 * never had. When the ledger already holds the real capture (from `payment_paid` or an earlier
 * fetch), the void reverses it; when it never saw one, the order ends voided with no money. The
 * engine clamps a void to captured − refunded, so the reported amount cannot reverse more than was
 * recorded.
 *
 * A status that precludes a completed capture (`authorized`, `initiated`, `failed`, `verified`,
 * `expired`, `abandoned`, `canceled`) with a positive `captured` contradicts itself: it is a
 * discrepancy, never read as zero capture, since a read that hid the conflict could clear a block.
 * `paid` with `captured: 0` is the ordinary purchase and stays valid.
 */
export function moyasarPaymentMoney(
	payment: MoyasarPayment,
	context: MoyasarPaymentContext = {},
): MoyasarPaymentMoney {
	const currency = requireCurrency(payment.currency, "payment");
	const status = payment.status;
	if (!isOneOf(status, MOYASAR_PAYMENT_STATUSES)) {
		throw providerError(`unknown payment status "${status}"`);
	}
	const observed = [payment];
	if (payment.captured > payment.amount || payment.refunded > payment.amount) {
		throw discrepancyError("payment amounts are inconsistent", observed);
	}
	let capturedMinor = 0;
	let refundedMinor = 0;
	let voidedMinor = 0;
	switch (status) {
		case "paid":
			capturedMinor = payment.amount;
			break;
		case "captured":
			if (payment.captured <= 0)
				throw discrepancyError("captured payment reports no captured amount", observed);
			capturedMinor = payment.captured;
			break;
		case "refunded":
			// Only a payment that moved money can be refunded: a purchase (amount) or a manual capture.
			capturedMinor = payment.captured > 0 ? payment.captured : payment.amount;
			refundedMinor = payment.refunded;
			if (refundedMinor <= 0)
				throw discrepancyError("refunded payment reports no refunded amount", observed);
			break;
		case "voided":
			// The void reverses a proven capture, which stays in the history: a manual capture's
			// `captured`, or a purchase its invoice recorded as paid (see above).
			if (payment.captured > 0) {
				capturedMinor = payment.captured;
				voidedMinor = payment.captured;
			} else {
				voidedMinor = payment.amount;
				if (invoiceRecordsPurchase(context.invoiceStatus)) capturedMinor = payment.amount;
			}
			break;
		case "authorized":
		case "initiated":
		case "failed":
		case "verified":
		case "expired":
		case "abandoned":
		case "canceled":
			if (payment.captured > 0) {
				throw discrepancyError(
					`payment status ${status} contradicts its captured amount`,
					observed,
				);
			}
			break;
	}
	if (status !== "refunded" && payment.refunded > 0) {
		throw discrepancyError(`payment status ${status} contradicts its refunded amount`, observed);
	}
	if (refundedMinor > capturedMinor)
		throw discrepancyError("payment refunded more than it captured", observed);
	const operations: PaymentMoneyOperation[] = [];
	if (capturedMinor > 0) {
		operations.push({ id: payment.id, kind: "captured", amountMinor: capturedMinor, currency });
	}
	if (refundedMinor > 0) {
		operations.push({
			id: moyasarRefundId(payment.id),
			kind: "refunded",
			amountMinor: refundedMinor,
			currency,
			state: "succeeded",
			...createdAtOf(payment.refunded_at),
		});
	}
	if (voidedMinor > 0) {
		operations.push({
			id: moyasarVoidId(payment.id),
			kind: "voided",
			amountMinor: voidedMinor,
			currency,
			...createdAtOf(payment.voided_at),
		});
	}
	return { currency, capturedMinor, refundedMinor, voidedMinor, operations };
}

/**
 * The payment the invoice's money moved on. Moyasar serializes invoice payments (a second payment
 * is refused while one is in process, and a paid invoice refuses new payments), so at most one
 * attempt can be settled. More than one would hide money, so it is an error, never a guess.
 * `fromMoyasarInvoice` checks every payment's owner first (`assertInvoicePayments`), so a foreign
 * payment is an identity error there, not a second settled payment of this invoice.
 */
export function selectSettledPayment(invoice: MoyasarInvoice): MoyasarPayment | undefined {
	const settled = (invoice.payments ?? []).filter((payment) =>
		isSettledPaymentStatus(payment.status),
	);
	if (settled.length > 1) {
		throw discrepancyError(`invoice ${invoice.id} has ${settled.length} settled payments`, settled);
	}
	return settled[0];
}

/** Attempts oldest first. The API lists them newest first, which breaks timestamp ties. */
export function invoiceAttempts(invoice: MoyasarInvoice): MoyasarPayment[] {
	const payments = [...(invoice.payments ?? [])].reverse();
	return payments
		.map((payment, index) => ({ payment, index, at: Date.parse(payment.created_at) }))
		.sort((a, b) => {
			const aTime = Number.isFinite(a.at) ? a.at : 0;
			const bTime = Number.isFinite(b.at) ? b.at : 0;
			return aTime === bTime ? a.index - b.index : aTime - bTime;
		})
		.map(({ payment }) => payment);
}

/**
 * The gateway's free-text result. It is persisted as `failureReason` (on the order and its
 * attempts), so URLs and credential patterns (`Bearer …`, `sk_live_…`) are scrubbed.
 */
function failureMessage(payment: MoyasarPayment): string | undefined {
	const message = payment.source?.message;
	return typeof message === "string" && message.length > 0
		? scrubDiagnosticText(message)
		: undefined;
}

/** Canonical status of a settled payment, measured against the invoice amount. */
export function moyasarSettledStatus(
	status: SettledPaymentStatus,
	money: MoyasarPaymentMoney,
	invoiceAmountMinor: number,
): CanonicalStatus {
	switch (status) {
		case "authorized":
			return "authorised";
		case "paid":
		case "captured":
			return deriveCapturedStatus({
				totalAmountMinor: invoiceAmountMinor,
				cumulativeMinor: money.capturedMinor,
			});
		case "refunded":
			return money.refundedMinor >= money.capturedMinor ? "fully_refunded" : "partially_refunded";
		case "voided":
			return "voided";
	}
}

/** Canonical status of an invoice that has no settled payment. */
export function moyasarUnsettledInvoiceStatus(invoice: MoyasarInvoice): CanonicalStatus {
	const status = invoice.status;
	if (!isOneOf(status, MOYASAR_INVOICE_STATUSES)) {
		throw providerError(`unknown invoice status "${status}"`);
	}
	switch (status) {
		case "initiated":
		// `on_hold`: a payment is still in progress (card 3DS or a pending SADAD bill).
		case "on_hold":
			return "new";
		case "failed":
			return "declined";
		case "canceled":
			return "canceled";
		case "expired":
			return "expired";
		case "paid":
		case "refunded":
		case "voided":
			throw discrepancyError(`invoice ${invoice.id} is ${status} but has no settled payment`);
	}
}

const SOURCE_METHODS: Record<string, PaymentMethod> = {
	applepay: "applepay",
	samsungpay: "samsungpay",
	stcpay: "stcpay",
	sadadbill: "sadad",
	googlepay: "googlepay",
};

/** Maps a payment source to the canonical method. mada is a `creditcard` with `company: "mada"`. */
export function moyasarPaymentMethod(
	source: MoyasarPaymentSource | null | undefined,
): PaymentMethodDetails | undefined {
	if (!source) return undefined;
	const company = typeof source.company === "string" ? source.company : undefined;
	const method =
		source.type === "creditcard"
			? company === "mada"
				? "mada"
				: "card"
			: SOURCE_METHODS[source.type];
	const last4 =
		typeof source.number === "string" ? source.number.match(/(\d{4})$/)?.[1] : undefined;
	return {
		method: method ?? source.type,
		...(company ? { brand: company } : {}),
		...(last4 ? { last4 } : {}),
	};
}

/** SADAD bills cannot be refunded, captured or voided. */
export function isRefundableSource(source: MoyasarPaymentSource | null | undefined): boolean {
	return source?.type !== "sadadbill";
}

function metadataValue(
	metadata: Record<string, string> | null | undefined,
	key: string,
): string | undefined {
	const value = metadata?.[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function orderReferenceOf(metadata: Record<string, string> | null | undefined): string | undefined {
	return metadataValue(metadata, MOYASAR_ORDER_REFERENCE_KEY);
}

/** The engine's request key recorded on the invoice at create time (`gcc_request_key`). */
export function moyasarRequestKeyOf(invoice: Pick<MoyasarInvoice, "metadata">): string | undefined {
	return metadataValue(invoice.metadata, MOYASAR_REQUEST_KEY);
}

/** The page language recorded at create (`gcc_locale`), or undefined for none or a foreign value. */
export function moyasarLocaleOf(
	invoice: Pick<MoyasarInvoice, "metadata">,
): PaymentLocale | undefined {
	const locale = metadataValue(invoice.metadata, MOYASAR_LOCALE_KEY);
	return locale === "en" || locale === "ar" ? locale : undefined;
}

/**
 * The hosted page URL, in `locale`, while the invoice can still be paid: no settled payment,
 * status `initiated` or `on_hold` (a payment in 3DS or a pending SADAD bill, which may still fail
 * back to payable), and not past `expired_at`. Moyasar flips the status on expiry itself, but the
 * clock check keeps a lagging snapshot, or a create whose expiry already passed, from handing out
 * a dead link.
 */
export function moyasarPayableCheckoutUrl(
	invoice: MoyasarInvoice,
	locale: PaymentLocale | undefined,
	now: Date,
): AbsoluteUrl | undefined {
	if (invoice.status !== "initiated" && invoice.status !== "on_hold") return undefined;
	if (selectSettledPayment(invoice)) return undefined;
	// The same parser as the reported deadline (`moyasarExpiresAt`, round 15); a deadline that is set
	// but cannot be read fails closed: no page is handed out. An empty string is set (round 16).
	if (invoice.expired_at !== null && invoice.expired_at !== undefined) {
		const expiresAt = moyasarExpiresAt(invoice.expired_at);
		if (expiresAt === undefined || Date.parse(expiresAt) <= now.getTime()) return undefined;
	}
	return isAbsoluteUrl(invoice.url) ? moyasarCheckoutUrl(invoice.url, locale) : undefined;
}

/**
 * Credentials, card tokens and 3DS authentication data, dropped wherever they appear, whatever
 * their case. `authentication_value` is the 3DS cryptogram (CAVV/AAV) Moyasar's standalone
 * card-auth events carry in `data.result`; `cavv`, `xid` and `cryptogram` are its other names.
 */
const SECRET_FIELDS: ReadonlySet<string> = new Set([
	"shared_secret",
	"secret_token",
	"verification_code",
	"token",
	"authentication_value",
	"authentication_token",
	"cavv",
	"xid",
	"cryptogram",
]);
/**
 * Whether a field's value is dropped as a secret: one of `secretFields` (Moyasar's own, whatever the
 * case) or an ordinary credential or card-data name in any spelling (`isCredentialFieldName`:
 * `password`, `apiKey`, `card_number`, …), which merchant metadata can carry by mistake (review
 * round 12, important 4).
 */
function isSecretField(key: string, secretFields: ReadonlySet<string>): boolean {
	return secretFields.has(key.toLowerCase()) || isCredentialFieldName(key);
}

/**
 * URL fields, dropped whatever they hold (a string, `null`, an array, an object): any key that is
 * `url` or ends in `_url`. That covers the hosted invoice page (`url`), the live 3DS / STC Pay OTP
 * session (`source.transaction_url`), the engine's return URLs (`success_url`, `back_url`,
 * `callback_url`), whose path carries the per-attempt return token, fields Moyasar adds later
 * (`logo_url` on `invoice_canceled`), and merchant metadata such as a list of receipt URLs.
 * Matching the pattern rather than a list keeps a new bearer URL out by default. The one exception
 * is Moyasar's field-error map (see `scrubFieldErrors`), where the key names a request field.
 */
const URL_FIELD = /(^|_)url$/i;

/**
 * The plugin's own metadata keys, kept verbatim inside `metadata`: webhook routing reads the order
 * reference from a stored delivery. Recovery never reads a scrubbed copy; it reads metadata from a
 * fresh API response.
 */
const PLUGIN_METADATA_KEYS: ReadonlySet<string> = new Set([
	MOYASAR_ORDER_REFERENCE_KEY,
	MOYASAR_REQUEST_KEY,
	MOYASAR_LOCALE_KEY,
]);

/**
 * Moyasar's field-error map: `errors` as an object at the top level of an error body, mapping
 * request fields to message lists (`{ "type": "invalid_request_error", "message": "…", "errors":
 * { "callback_url": ["is invalid"] } }`). Its keys name fields, so a URL-named key stays, but a
 * message that is a URL is dropped and a URL inside a message is redacted.
 */
function scrubFieldErrors(
	errors: Record<string, unknown>,
	secretFields: ReadonlySet<string>,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [field, messages] of Object.entries(errors)) {
		if (isSecretField(field, secretFields)) continue;
		const kept = fieldErrorMessages(messages, secretFields);
		if (kept !== undefined) out[field] = kept;
	}
	return out;
}

function fieldErrorMessages(messages: unknown, secretFields: ReadonlySet<string>): unknown {
	if (typeof messages === "string") {
		return isUrlValued(messages) ? undefined : scrubDiagnosticText(messages);
	}
	if (Array.isArray(messages)) {
		return messages.flatMap((message) => {
			const kept = fieldErrorMessages(message, secretFields);
			return kept === undefined ? [] : [kept];
		});
	}
	if (isRecord(messages)) return scrubFieldErrors(messages, secretFields);
	return messages;
}

/** Object IDs (`id`, `invoice_id`, any `*_id`): kept verbatim, like the plugin's metadata keys. */
function isIdField(key: string): boolean {
	return key === "id" || key.endsWith("_id");
}

function scrubValue(
	value: unknown,
	secretFields: ReadonlySet<string> = SECRET_FIELDS,
	inMetadata = false,
	root = true,
	verbatim = false,
): unknown {
	if (typeof value === "string") return verbatim ? value : scrubDiagnosticText(value);
	if (Array.isArray(value)) {
		return value.map((item) => scrubValue(item, secretFields, inMetadata, false, verbatim));
	}
	if (!isRecord(value)) return value;
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value)) {
		if (inMetadata && PLUGIN_METADATA_KEYS.has(key)) {
			out[key] = child;
			continue;
		}
		if (isSecretField(key, secretFields)) continue;
		if (root && key === "errors" && isRecord(child)) {
			out[key] = scrubFieldErrors(child, secretFields);
			continue;
		}
		if (URL_FIELD.test(key)) continue;
		// Merchant metadata gets the same rules: a merchant's `receipt_url` is as much a bearer URL
		// as Moyasar's own, and a URL under any other key (`receipt`) is redacted by value. The
		// copy reaches logs and the webhook inbox.
		out[key] = scrubValue(
			child,
			secretFields,
			inMetadata || key === "metadata",
			false,
			isIdField(key),
		);
	}
	return out;
}

/**
 * A copy of any Moyasar object (invoice, payment, list, webhook delivery, request or error body)
 * without what must never be stored or logged: credentials, card tokens and bearer URLs (see
 * `SECRET_FIELDS` and `URL_FIELD`), and any URL or credential pattern (`Bearer …`, `sk_test_…`,
 * `password=…`) inside another string, such as a gateway's result message, redacted by value. Only
 * what routing reads stays verbatim: the plugin's `gcc_*` metadata and object IDs. The engine
 * never persists `raw`, but `raw` and error bodies reach logs, `cause` chains and merchant code,
 * so they are scrubbed where they are built.
 */
export function scrubMoyasarRaw(value: unknown): unknown {
	return scrubValue(value);
}

/**
 * The copy of a Moyasar object an exception carries (its `body`). Nothing routes on it, so the
 * plugin metadata `scrubMoyasarRaw` keeps verbatim for routing (`gcc_order_reference`, which a
 * merchant can set to a private URL) gets the same URL and credential scrubbing as every other
 * string. Routing and recovery read the original response or a fresh read.
 */
export function scrubMoyasarDiagnostic(value: unknown): unknown {
	return scrubDiagnosticDeep(scrubValue(value));
}

/**
 * Secret fields of the webhook verification request, whose body is `{ code }`: the code proves
 * ownership of the endpoint, so it is dropped as a secret there, while `code` elsewhere stays.
 */
const VERIFICATION_SECRET_FIELDS: ReadonlySet<string> = new Set([...SECRET_FIELDS, "code"]);

/** `scrubMoyasarRaw` for `POST /v1/webhooks/:id/verify` bodies, which also drops `code`. */
export function scrubMoyasarVerificationBody(value: unknown): unknown {
	return scrubValue(value, VERIFICATION_SECRET_FIELDS);
}

/**
 * An ISO 8601 timestamp in UTC, or undefined when Moyasar sent none or one that is not an
 * unambiguous timestamp with an offset (`strictTimestamp`).
 */
export function isoTimestamp(value: string | null | undefined): string | undefined {
	return strictTimestamp(value);
}

export interface FromMoyasarInvoiceOptions {
	/** Clock for the `checkoutUrl` expiry check. Defaults to the current time. */
	now?: (() => Date) | undefined;
	/**
	 * The invoice read the payments in `invoice` came from, when some were put in place from elsewhere
	 * (a payment read on its own, a mutation's reply, two reads joined). Defaults to `invoice` itself.
	 *
	 * An invoice's status vouches only for the payment copies that read contained, exactly as it
	 * contained them (round 29, adapter blocker 2; replaces round 28's `standalonePayments`). Any other
	 * copy is mapped on its own record: a void that reports no capture proves a released authorization,
	 * never a purchase the invoice's status would imply, and a copy put in place carries only the
	 * capture its own sources established (its explicit `captured`).
	 */
	source?: Pick<MoyasarInvoice, "status" | "payments"> | undefined;
}

/** `value` as JSON with every object's keys sorted, so two records compare by content alone. */
function canonicalJson(value: unknown): string {
	return JSON.stringify(value, (_key, inner: unknown) =>
		typeof inner === "object" && inner !== null && !Array.isArray(inner)
			? Object.fromEntries(
					Object.entries(inner as Record<string, unknown>).sort(([a], [b]) =>
						a < b ? -1 : a > b ? 1 : 0,
					),
				)
			: inner,
	);
}

/**
 * The status of `invoice` that applies to `payment`, or undefined (round 29, adapter blocker 2): the
 * invoice's status only when the invoice contained this exact copy of the payment, field for field,
 * as it was in that read. This is the one place an invoice's status is joined to a payment copy:
 * the invoice mapping (`fromMoyasarInvoice`, with `source`), the capture each copy supports
 * (`captureCopy`), the preflight's proven capture, progress checks and every join in the provider all
 * ask it. A copy from another read (the payment's own record, a reply, a join of two reads) is not
 * the invoice's: borrowing the invoice's `paid` for a zero-capture void the invoice never showed
 * would invent a purchase. A voided copy the invoice did contain keeps the purchase the status
 * records.
 */
export function moyasarInvoiceStatusFor(
	invoice: Pick<MoyasarInvoice, "status" | "payments">,
	payment: MoyasarPayment,
): string | undefined {
	const copy = canonicalJson(payment);
	return (invoice.payments ?? []).some((candidate) => canonicalJson(candidate) === copy)
		? invoice.status
		: undefined;
}

/**
 * The checks a full invoice read (`GET /v1/invoices/:id`) must pass before any of its money is
 * assessed. Its `payments` collection must be present: list summaries omit it, but a detail read
 * without it cannot show which payment moved money, so it is a shape error (unmarked, so the read
 * is retried), never an empty collection and never a discrepancy. Every payment must then belong to
 * this invoice: a payment that names another invoice is an identity error (unmarked), not money
 * evidence about this one, so it can neither count as a second settled payment nor block the order.
 */
function assertInvoicePayments(
	invoice: MoyasarInvoice,
): asserts invoice is MoyasarInvoice & { payments: MoyasarPayment[] } {
	if (!Array.isArray(invoice.payments)) {
		throw providerError(`invoice ${invoice.id} was read without its payments collection`);
	}
	for (const payment of invoice.payments) {
		if (payment.invoice_id != null && payment.invoice_id !== invoice.id) {
			throw providerError(`payment ${payment.id} belongs to another invoice`);
		}
	}
}

/**
 * Maps an invoice with its payment attempts to the canonical order state.
 *
 * `totalAmount` is the invoice's own amount and currency, reported faithfully so the engine can
 * compare them with what it expected. Captured money comes from the settled payment's actual
 * amount: a dashboard BIN coupon could make it differ from the invoice amount, and then the order
 * reads as `partially_captured` instead of hiding the difference.
 *
 * `invoice` is a full detail read: its `payments` must be present and all its own
 * (`assertInvoicePayments`), checked before any money is assessed. Moyasar snapshots are never
 * partial (`incomplete` is never set): the detail read carries every payment, and one that cannot
 * be read whole throws instead.
 *
 * Every money discrepancy it raises (a payment's amounts or status, several settled payments, a
 * settled invoice status without a settled payment) names the refund and void of every payment on
 * the invoice and carries their money (`withInvoiceMoney`), whichever payment raised it.
 */
export function fromMoyasarInvoice(
	invoice: MoyasarInvoice,
	options: FromMoyasarInvoiceOptions = {},
): PaymentOrderState {
	assertInvoicePayments(invoice);
	try {
		return invoiceState(invoice, options);
	} catch (error) {
		throw withInvoiceMoney(error, invoice.payments, invoice.currency);
	}
}

/** `fromMoyasarInvoice` once the invoice's payments are known to be present and its own. */
function invoiceState(
	invoice: MoyasarInvoice & { payments: MoyasarPayment[] },
	options: FromMoyasarInvoiceOptions,
): PaymentOrderState {
	const currency = requireCurrency(invoice.currency, "invoice");
	const totalAmount = formatAmount(invoice.amount, currency);
	const attempts = invoiceAttempts(invoice);
	const settled = selectSettledPayment(invoice);
	const orderReferenceId = orderReferenceOf(invoice.metadata);
	const requestKey = moyasarRequestKeyOf(invoice);
	const checkoutUrl = moyasarPayableCheckoutUrl(
		invoice,
		moyasarLocaleOf(invoice),
		options.now?.() ?? new Date(),
	);
	const expiresAt = moyasarExpiresAt(invoice.expired_at);
	const attemptStates: PaymentAttempt[] = attempts.map((payment) => {
		const reason = payment.status === "failed" ? failureMessage(payment) : undefined;
		return { id: payment.id, status: payment.status, ...(reason ? { failureReason: reason } : {}) };
	});
	// Every attempt must have a known status: an unknown one could be money we cannot see.
	for (const payment of attempts) moyasarPaymentMoney(payment);

	const base = {
		providerOrderId: invoice.id,
		...(orderReferenceId ? { orderReferenceId } : {}),
		...(requestKey ? { requestKey } : {}),
		...(checkoutUrl ? { checkoutUrl } : {}),
		...(expiresAt ? { expiresAt } : {}),
		totalAmount,
		...(attemptStates.length > 0 ? { attempts: attemptStates } : {}),
		// Diagnostics only: the routing fields above are read from the invoice itself, so `raw` is a
		// minimal copy without the payer's identity or the merchant's metadata (`moyasarObservedRaw`).
		raw: moyasarObservedRaw(invoice),
	};
	if (!settled) {
		const latestFailure = [...attempts].reverse().find((payment) => payment.status === "failed");
		const failureReason = latestFailure ? failureMessage(latestFailure) : undefined;
		return {
			...base,
			status: moyasarUnsettledInvoiceStatus(invoice),
			capturedAmountMinor: 0,
			refundedAmountMinor: 0,
			voidedAmountMinor: 0,
			operations: [],
			...(failureReason ? { failureReason } : {}),
		};
	}
	if (!isSettledPaymentStatus(settled.status)) {
		throw providerError("settled payment has an unexpected status");
	}
	// The settled payment's money cannot be booked under an ID that is not a Moyasar ID, and must
	// not be dropped either: the snapshot is a discrepancy that names nothing for it, so the order is
	// blocked until a read shows a well-formed payment (review round 12, nit 3). What it refunded or
	// released is carried as unexplained money, so a coherent earlier read cannot clear the block
	// while that money stands (review round 13, finding C).
	if (!isMoyasarId(settled.id)) {
		throw discrepancyError(`the settled payment of invoice ${invoice.id} has an unreadable ID`, [
			settled,
		]);
	}
	if (settled.currency !== invoice.currency) {
		throw providerError(`payment ${settled.id} currency differs from its invoice`);
	}
	// The status of the invoice read the settled payment's copy came from, only when that read contained
	// this very copy (`moyasarInvoiceStatusFor`, round 29): a copy put in place is mapped on its own.
	const money = moyasarPaymentMoney(settled, {
		invoiceStatus: moyasarInvoiceStatusFor(options.source ?? invoice, settled),
	});
	const paymentMethod = moyasarPaymentMethod(settled.source);
	const refundable = isRefundableSource(settled.source);
	return {
		...base,
		status: moyasarSettledStatus(settled.status, money, invoice.amount),
		capturedAmountMinor: money.capturedMinor,
		refundedAmountMinor: money.refundedMinor,
		voidedAmountMinor: money.voidedMinor,
		operations: money.operations,
		providerPaymentId: settled.id,
		...(paymentMethod ? { paymentMethod } : {}),
		refundable,
		partialRefundable: refundable,
		// One refund per payment, and a refunded payment cannot be voided (both sandbox-verified).
		closed: settled.status === "refunded" || settled.status === "voided",
	};
}

/**
 * The diagnostic copy of an invoice kept on an order snapshot's `raw` (round 14, adapter important
 * 2): the invoice's ID, status, amount and currency, and each payment's ID, status, amounts,
 * currency, source type and timestamps. Nothing about the payer (the cardholder's name, card digits,
 * contact details) or the merchant's metadata: the engine never stores or returns `raw`, and nothing
 * reads it but a developer.
 */
export function moyasarObservedRaw(invoice: MoyasarInvoice): Record<string, unknown> {
	return scrubMoyasarDiagnostic({
		id: invoice.id,
		status: invoice.status,
		amount: invoice.amount,
		currency: invoice.currency,
		payments: (invoice.payments ?? []).map(paymentProjection),
	}) as Record<string, unknown>;
}

/** A payment's ID, status, amounts, currency, source type and timestamps: nothing about the payer. */
function paymentProjection(payment: MoyasarPayment): Record<string, unknown> {
	return {
		id: payment.id,
		status: payment.status,
		amount: payment.amount,
		captured: payment.captured,
		refunded: payment.refunded,
		currency: payment.currency,
		...(payment.invoice_id ? { invoice_id: payment.invoice_id } : {}),
		...(payment.source?.type ? { source: { type: payment.source.type } } : {}),
		...(payment.refunded_at ? { refunded_at: payment.refunded_at } : {}),
		...(payment.voided_at ? { voided_at: payment.voided_at } : {}),
		...(payment.captured_at ? { captured_at: payment.captured_at } : {}),
	};
}

/**
 * The diagnostic copy of a payment a mutation result carries as `raw` (round 15, adapter important
 * 3): the same minimal projection as an observed invoice's payments, never the cardholder's name,
 * card digits or the payer's IP.
 */
export function moyasarPaymentRaw(payment: MoyasarPayment): Record<string, unknown> {
	return scrubMoyasarDiagnostic(paymentProjection(payment)) as Record<string, unknown>;
}

export interface ToMoyasarInvoiceOptions {
	supportedCurrencies: readonly PaymentCurrency[];
	supportedMethods: readonly PaymentMethod[];
	now?: () => Date;
}

/**
 * Builds `POST /v1/invoices` from a checkout. Every check runs before dispatch and throws a
 * `rejected` error, so the engine knows nothing reached Moyasar.
 *
 * - No `callback_url`: Moyasar's invoice callback carries no secret, so it could not be verified.
 *   Account webhooks and the engine's verified return redirect cover notifications.
 * - Items and customer are not sent: invoices have no line items, and `phone` triggers an SMS
 *   through the merchant's own Msegat account, which fails the create when not configured.
 * - Invoices have no idempotency (no `given_id`). The order reference and request key go into
 *   metadata so `findCheckoutsByReference` can recover an uncertain create.
 */
export function toMoyasarInvoiceRequest(
	input: PaymentCheckoutInput,
	options: ToMoyasarInvoiceOptions,
): MoyasarCreateInvoiceRequest {
	const currency = input.totalAmount.currency;
	if (!options.supportedCurrencies.includes(currency)) {
		throw rejectedPluginError(
			"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
			`currency ${requestCurrencyLabel(currency)} is not enabled for this Moyasar account`,
		);
	}
	const amountMinor = parseMoneyOrReject(input.totalAmount, "checkout amount");
	if (amountMinor < MOYASAR_MINIMUM_AMOUNT_MINOR) {
		throw rejectedPluginError(
			"AMOUNT_BELOW_MINIMUM",
			`invoices need at least ${MOYASAR_MINIMUM_AMOUNT_MINOR} minor units`,
		);
	}
	for (const item of input.items ?? []) {
		if (item.unitPrice.currency !== currency) {
			throw rejectedPluginError("INVALID_AMOUNT", "item currency differs from the order currency");
		}
		parseMoneyOrReject(item.unitPrice, "an item's unit price");
	}
	if (input.allowedMethods !== undefined) {
		const restricts = options.supportedMethods.some(
			(method) => !input.allowedMethods?.includes(method),
		);
		if (restricts) {
			throw rejectedPluginError(
				"ALLOWED_METHODS_NOT_ENFORCEABLE",
				"hosted invoices offer every method enabled on the account and cannot be restricted",
			);
		}
	}
	const description = input.description.trim();
	if (description.length === 0) {
		throw rejectedPluginError("CHECKOUT_REJECTED", "description is required");
	}
	if (!isAbsoluteUrl(input.urls.return) || !isAbsoluteUrl(input.urls.cancel)) {
		throw rejectedPluginError(
			"INVALID_URL",
			"return and cancel URLs must be absolute HTTP(S) URLs",
		);
	}
	const request: MoyasarCreateInvoiceRequest = {
		amount: amountMinor,
		currency,
		description,
		success_url: input.urls.return,
		back_url: input.urls.cancel,
		metadata: invoiceMetadata(input),
	};
	if (input.expiresInMinutes !== undefined) {
		const minutes = input.expiresInMinutes;
		if (!Number.isFinite(minutes) || minutes <= 0) {
			throw rejectedPluginError("CHECKOUT_REJECTED", "expiresInMinutes must be positive");
		}
		const clamped = Math.min(Math.max(minutes, 1), MAX_EXPIRY_MINUTES);
		const now = options.now?.() ?? new Date();
		request.expired_at = new Date(now.getTime() + Math.ceil(clamped * 60) * 1000).toISOString();
	}
	return request;
}

/**
 * Minor units of a request amount, or a rejected error. The parser quotes the refused value, which a
 * merchant can fill with anything by mistake: the message and cause carry the parse code only
 * (`amountParseCause`, review round 12, important 1).
 */
function parseMoneyOrReject(money: { amount: string; currency: string }, what: string): number {
	try {
		return parseAmount(money);
	} catch (error) {
		const cause = amountParseCause(error);
		if (cause === undefined) throw error;
		throw rejectedPluginError(
			"INVALID_AMOUNT",
			`${what} is invalid: ${amountParseReason(error)}`,
			cause,
		);
	}
}

/**
 * Merchant metadata plus the adapter's keys, written last so they cannot be overwritten:
 * `gcc_order_reference` (recovery by reference), `gcc_request_key` (which attempt an invoice
 * belongs to) and, when the checkout set a language, `gcc_locale`. Merchants get the remaining 27
 * of Moyasar's 30 keys.
 */
function invoiceMetadata(input: PaymentCheckoutInput): Record<string, string> {
	const reference = input.orderReferenceId;
	if (reference.length === 0 || reference.length > METADATA_MAX_VALUE_LENGTH) {
		throw rejectedPluginError(
			"CHECKOUT_REJECTED",
			`orderReferenceId must be 1-${METADATA_MAX_VALUE_LENGTH} characters`,
		);
	}
	// Recovery proves which attempt an invoice belongs to by this key, so it is never optional.
	const requestKey = input.idempotencyKey;
	if (
		typeof requestKey !== "string" ||
		requestKey.length === 0 ||
		requestKey.length > METADATA_MAX_VALUE_LENGTH
	) {
		throw rejectedPluginError(
			"CHECKOUT_REJECTED",
			`idempotencyKey must be 1-${METADATA_MAX_VALUE_LENGTH} characters`,
		);
	}
	const entries = Object.entries(input.metadata ?? {});
	if (entries.length > MOYASAR_MERCHANT_METADATA_MAX_KEYS) {
		throw rejectedPluginError(
			"CHECKOUT_REJECTED",
			`Moyasar allows ${MOYASAR_MERCHANT_METADATA_MAX_KEYS} merchant metadata keys (${METADATA_MAX_KEYS} including the plugin's own ${ADAPTER_METADATA_KEYS})`,
		);
	}
	const metadata: Record<string, string> = {};
	for (const [key, value] of entries) {
		// The key is merchant input and can hold anything (a URL, a credential): the message names the
		// prefix only (review round 11, important 3).
		if (key.startsWith(MOYASAR_RESERVED_METADATA_PREFIX)) {
			throw rejectedPluginError(
				"CHECKOUT_REJECTED",
				`a metadata key uses the reserved "${MOYASAR_RESERVED_METADATA_PREFIX}" prefix`,
			);
		}
		if (key.length === 0 || key.length > METADATA_MAX_KEY_LENGTH) {
			throw rejectedPluginError(
				"CHECKOUT_REJECTED",
				`metadata keys must be 1-${METADATA_MAX_KEY_LENGTH} characters`,
			);
		}
		if (typeof value !== "string" || value.length > METADATA_MAX_VALUE_LENGTH) {
			throw rejectedPluginError(
				"CHECKOUT_REJECTED",
				`metadata values must be strings of at most ${METADATA_MAX_VALUE_LENGTH} characters`,
			);
		}
		metadata[key] = value;
	}
	metadata[MOYASAR_ORDER_REFERENCE_KEY] = reference;
	metadata[MOYASAR_REQUEST_KEY] = requestKey;
	if (input.locale === "en" || input.locale === "ar") metadata[MOYASAR_LOCALE_KEY] = input.locale;
	return metadata;
}

/**
 * The hosted invoice URL with the payer's language. `checkout.moyasar.com/invoices/:id?lang=ar`
 * renders the page right-to-left in Arabic (sandbox-verified).
 */
export function moyasarCheckoutUrl(
	invoiceUrl: string,
	locale: PaymentCheckoutInput["locale"],
): AbsoluteUrl {
	if (!isAbsoluteUrl(invoiceUrl)) throw providerError("invoice URL is not an absolute HTTP(S) URL");
	if (locale === undefined) return invoiceUrl;
	const url = new URL(invoiceUrl);
	url.searchParams.set("lang", locale);
	const result = url.toString();
	if (!isAbsoluteUrl(result)) throw providerError("invoice URL is not an absolute HTTP(S) URL");
	return result;
}

/**
 * The delivery as the plugin may store it: no webhook `secret_token`, no `verification_code`
 * (whatever the event type claims to be), no 3DS `authentication_value` (card-auth events), and
 * nothing `scrubMoyasarRaw` removes from the payment or invoice in `data`, the hosted invoice `url`
 * included.
 */
export function sanitizeMoyasarWebhookPayload(
	payload: Record<string, unknown>,
): Record<string, unknown> {
	return scrubValue(payload) as Record<string, unknown>;
}

/** A Moyasar status or event type: lower-case words joined by `_`. */
const isStatusWord: FieldRule = textMatching(/^[a-z_]{1,64}$/);

/**
 * The plugin's own metadata (`gcc_*`: the order reference, request key and locale), nothing else,
 * each in the domain the plugin writes and reads (round 18, adapter important 2): the reference and
 * key as routing strings (`routingText`), the locale as `en` or `ar`. A value of another type (a
 * structured `gcc_locale`) is dropped. `null` metadata stays `null`.
 */
const PLUGIN_METADATA_RULES: Readonly<Record<string, FieldRule>> = {
	[MOYASAR_ORDER_REFERENCE_KEY]: routingText(METADATA_MAX_VALUE_LENGTH),
	[MOYASAR_REQUEST_KEY]: routingText(METADATA_MAX_VALUE_LENGTH),
	[MOYASAR_LOCALE_KEY]: oneOf(["en", "ar"]),
};

function pluginMetadataOf(value: unknown): Record<string, unknown> | null | undefined {
	if (value === null) return null;
	return projectFields(value, PLUGIN_METADATA_RULES);
}

/**
 * A Moyasar object ID as a projection keeps it (round 19, adapter important 6): a UUID
 * (`MOYASAR_ID_PATTERN`), or the invalid-ID marker in place of anything else (an email, a name),
 * which the mapping refuses or reports like any malformed ID.
 */
const isMoyasarObjectId: FieldRule = providerId(MOYASAR_ID_PATTERN);

/** The payment fields the schema and the mapping read, each checked for its type and domain. */
const PAYMENT_RULES: Readonly<Record<string, FieldRule>> = {
	id: isMoyasarObjectId,
	status: isStatusWord,
	amount: isMinorUnits,
	currency: isCurrencyCode,
	refunded: isMinorUnits,
	captured: isMinorUnits,
	refunded_at: nullable(isTimestampText),
	captured_at: nullable(isTimestampText),
	voided_at: nullable(isTimestampText),
	invoice_id: nullable(isMoyasarObjectId),
	created_at: isTimestampText,
	updated_at: nullable(isTimestampText),
};

/** A payment's money and routing fields: what `moyasarPaymentSchema` and the mapping read. */
function paymentDeliveryProjection(value: unknown): Record<string, unknown> | undefined {
	if (!isRecord(value)) return undefined;
	const payment = projectFields(value, PAYMENT_RULES) ?? {};
	const metadata = pluginMetadataOf(value.metadata);
	// The gateway's `message` is free text that can carry a payer's name (round 17, adapter important
	// 4): only the source's type, card company and response code are kept, each a short token.
	const source = projectFields(value.source, {
		type: isStatusWord,
		company: nullable(textMatching(/^[A-Za-z0-9_-]{1,32}$/)),
		response_code: nullable(isCodeValue),
	});
	const out = {
		...payment,
		...(metadata === undefined ? {} : { metadata }),
		...(source === undefined ? {} : { source }),
	};
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The copy of a verified delivery the plugin persists, maps and hands to `onPayload` (round 16,
 * adapter important 1): what routing and the event mapping read, and nothing about the payer.
 *
 * - The envelope: the event's `id`, `type`, `created_at` and `live` flag.
 * - A payment event: the payment's ID, status, amounts, currency, invoice ID, timestamps, the plugin's
 *   own `gcc_*` metadata, and its source's type, card company and response code. Never the
 *   cardholder's name, the card number, a token, the payer's IP or the gateway's free-text message
 *   (round 17: it can carry a payer's name).
 * - An invoice event: the invoice's ID, status, amount, currency, timestamps and `gcc_*` metadata,
 *   and each of its payments as above. Never its URLs, description or the merchant's metadata.
 * - The verification event: the webhook ID alone (its code is never stored).
 *
 * Each value is built from the fields the plugin consumes, and each scalar is checked for its type
 * and domain before it is copied (round 18, adapter important 2): IDs are short tokens, statuses and
 * types lower-case words, amounts non-negative integers, timestamps ISO 8601 strings, the order
 * reference and request key routing strings with no control characters, and `gcc_locale` `en` or
 * `ar` (a structured value is dropped). A value that fails its rule is dropped, never copied as it
 * came.
 *
 * It is built from the sanitized payload (`sanitizeMoyasarWebhookPayload`), so every string it keeps
 * had its credentials and bearer URLs removed.
 */
export function moyasarWebhookProjection(
	payload: Record<string, unknown>,
): Record<string, unknown> {
	const clean = sanitizeMoyasarWebhookPayload(payload);
	const envelope =
		projectFields(clean, {
			id: isMoyasarObjectId,
			type: isStatusWord,
			created_at: isTimestampText,
			live: isBooleanValue,
		}) ?? {};
	const type = typeof envelope.type === "string" ? envelope.type : "";
	const data = clean.data;
	if (type === "webhook_verification") {
		const verification = projectFields(data, { webhook_id: isMoyasarObjectId });
		return { ...envelope, ...(verification === undefined ? {} : { data: verification }) };
	}
	if (type.startsWith(PAYMENT_EVENT_PREFIX)) {
		const payment = paymentDeliveryProjection(data);
		return { ...envelope, ...(payment === undefined ? {} : { data: payment }) };
	}
	if (!isRecord(data)) return envelope;
	const invoice =
		projectFields(data, {
			id: isMoyasarObjectId,
			status: isStatusWord,
			amount: isMinorUnits,
			currency: isCurrencyCode,
			expired_at: nullable(isTimestampText),
			created_at: isTimestampText,
			updated_at: nullable(isTimestampText),
		}) ?? {};
	const metadata = pluginMetadataOf(data.metadata);
	const invoiceData = {
		...invoice,
		...(metadata === undefined ? {} : { metadata }),
		...(Array.isArray(data.payments)
			? {
					payments: data.payments.map((payment) =>
						projectEntry(payment, paymentDeliveryProjection),
					),
				}
			: {}),
	};
	return Object.keys(invoiceData).length > 0 ? { ...envelope, data: invoiceData } : envelope;
}

const PAYMENT_EVENT_PREFIX = "payment_";

/**
 * Maps a verified, sanitized delivery to canonical events. The engine re-fetches the invoice on
 * every event, so these are triggers plus the money evidence the snapshot carries:
 *
 * - `orderId` is the invoice ID (`data.invoice_id` for payment events). A payment without an
 *   invoice (dashboard or direct API payments on the same account) is not ours: `unknown`, no money.
 * - Money events carry native operation IDs: the payment ID for its capture, `<paymentId>:refund`
 *   and `<paymentId>:void`. The whole snapshot is mapped, so a missed or out-of-order `payment_paid`
 *   is recovered from a later `payment_refunded`. A voided payment maps to the void alone (see
 *   `moyasarPaymentMoney`).
 * - Payment events usually carry no order reference: Moyasar does not copy invoice metadata onto
 *   the invoice's payments (sandbox-verified). The invoice ID routes them.
 * - A failed, abandoned, cancelled or expired payment leaves the invoice payable: `updated`.
 *   Only the invoice's own `invoice_canceled` / `invoice_expired` end the order.
 */
export function moyasarToCanonicalEvents(delivery: Record<string, unknown>): PaymentWebhookEvent[] {
	// Every event carries the minimal projection as `raw` (round 16, adapter important 1), whatever
	// copy the caller passed: never the payer's identity.
	const payload = moyasarWebhookProjection(delivery);
	const eventType = typeof payload.type === "string" ? payload.type : "unknown";
	const unknown = (orderId?: string): PaymentWebhookEvent => ({
		kind: "unknown",
		provider: MOYASAR_PROVIDER_ID,
		...(orderId ? { orderId } : {}),
		eventType,
		raw: payload,
	});
	if (eventType === "invoice_canceled" || eventType === "invoice_expired") {
		const parsed = moyasarInvoiceEventSchema.safeParse(payload.data);
		// The invoice ID routes the event: one that is not a Moyasar ID (a UUID; the stored projection's
		// invalid-ID marker included, round 19) is a malformed payload, never an order ID.
		if (!parsed.success || !isMoyasarId(parsed.data.id))
			throw providerError(`malformed ${eventType} payload`, payload);
		const invoice = parsed.data;
		const orderReferenceId = orderReferenceOf(invoice.metadata);
		return [
			{
				kind: eventType === "invoice_canceled" ? "canceled" : "expired",
				provider: MOYASAR_PROVIDER_ID,
				orderId: invoice.id,
				...(orderReferenceId ? { orderReferenceId } : {}),
				raw: payload,
			},
		];
	}
	if (!eventType.startsWith(PAYMENT_EVENT_PREFIX)) return [unknown()];
	const data = payload.data;
	if (isRecord(data) && (data.invoice_id === null || data.invoice_id === undefined)) {
		return [unknown()];
	}
	const parsed = moyasarPaymentSchema.safeParse(data);
	// The payment ID names the event's capture, refund and void: one that is not a Moyasar ID is a
	// malformed payload, never an operation ID (review round 12, nit 3). The invoice ID routes the
	// event, so one that is not a Moyasar ID (the stored projection's invalid-ID marker included) is
	// malformed too (round 19, adapter important 6).
	if (!parsed.success || !isMoyasarId(parsed.data.invoice_id) || !isMoyasarId(parsed.data.id)) {
		throw providerError(`malformed ${eventType} payload`, payload);
	}
	const payment = parsed.data;
	const orderId = parsed.data.invoice_id;
	const orderReferenceId = orderReferenceOf(payment.metadata);
	const common = {
		provider: MOYASAR_PROVIDER_ID,
		orderId,
		...(orderReferenceId ? { orderReferenceId } : {}),
		raw: payload,
	};
	const money = moyasarPaymentMoney(payment);
	const events: PaymentWebhookEvent[] = [];
	for (const operation of money.operations) {
		switch (operation.kind) {
			case "captured":
				events.push({
					...common,
					kind: "captured",
					captureId: operation.id,
					amountMinor: operation.amountMinor,
					currency: operation.currency,
				});
				break;
			case "refunded":
				events.push({
					...common,
					kind: "refunded",
					refundId: operation.id,
					amountMinor: operation.amountMinor,
					currency: operation.currency,
					state: "succeeded",
				});
				break;
			case "voided":
				events.push({
					...common,
					kind: "voided",
					voidId: operation.id,
					amountMinor: operation.amountMinor,
				});
				break;
		}
	}
	if (payment.status === "authorized") {
		events.push({ ...common, kind: "authorized" });
	}
	if (events.length === 0) events.push({ ...common, kind: "updated" });
	return events;
}
