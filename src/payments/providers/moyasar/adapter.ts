import {
	type CaptureConflict,
	type ObservedCapture,
	type ObservedMoneyOperation,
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
import { createScrubber, providerErrors, type ScrubPolicy } from "../errors";
import {
	amountParseCause,
	amountParseReason,
	requestCurrencyLabel,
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
/** Metadata key for the merchant's order reference; searchable with `metadata[key]=`. */
export const MOYASAR_ORDER_REFERENCE_KEY = "gcc_order_reference";
/** Metadata key for the engine's request key, so recovery can match the exact request. */
export const MOYASAR_REQUEST_KEY = "gcc_request_key";
/** Metadata key for the payer's page language (`en` or `ar`), written only when set. */
export const MOYASAR_LOCALE_KEY = "gcc_locale";
export const MOYASAR_RESERVED_METADATA_PREFIX = "gcc_";
/** Smallest invoice and refund amount Moyasar accepts, in minor units, for every currency. */
export const MOYASAR_MINIMUM_AMOUNT_MINOR = 100;

const METADATA_MAX_KEYS = 30;
/** Metadata keys left for merchants; `gcc_locale` is reserved even when unused. */
const ADAPTER_METADATA_KEYS = 3;
export const MOYASAR_MERCHANT_METADATA_MAX_KEYS = METADATA_MAX_KEYS - ADAPTER_METADATA_KEYS;
const METADATA_MAX_KEY_LENGTH = 40;
const METADATA_MAX_VALUE_LENGTH = 500;
const MAX_EXPIRY_MINUTES = 365 * 24 * 60;

const SETTLED_PAYMENT_STATUSES = ["paid", "authorized", "captured", "refunded", "voided"] as const;
type SettledPaymentStatus = (typeof SETTLED_PAYMENT_STATUSES)[number];

/** A payment takes one refund and Moyasar has no refund ID, so a refund is `<paymentId>:refund`. */
export function moyasarRefundId(paymentId: string): string {
	return `${paymentId}:refund`;
}

/** A payment can be voided at most once; its void is `<paymentId>:void`. */
export function moyasarVoidId(paymentId: string): string {
	return `${paymentId}:void`;
}

const PLUGIN_METADATA_KEYS: ReadonlySet<string> = new Set([
	MOYASAR_ORDER_REFERENCE_KEY,
	MOYASAR_REQUEST_KEY,
	MOYASAR_LOCALE_KEY,
]);

const MOYASAR_SCRUB: ScrubPolicy = {
	routing: (key) => key === "id" || key.endsWith("_id"),
	// Kept verbatim: webhook routing reads the order reference from a stored delivery.
	keep: (key, child, _parentKey, inMetadata) =>
		inMetadata && PLUGIN_METADATA_KEYS.has(key) ? child : undefined,
};

export const errors = providerErrors(MOYASAR_PROVIDER_ID, MOYASAR_SCRUB);

function discrepancyError(
	message: string,
	payments: readonly MoyasarPayment[] = [],
): PaymentProviderError {
	return errors.discrepancy(message, {
		...moyasarMoneyIds(payments),
		evidence: moyasarMoneyEvidence(payments),
		unexplained: moyasarUnexplainedMoney(payments),
	});
}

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

/** One attempt's contradiction must not drop the settled payment's refund or void beside it. */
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
		// Only money in the invoice's currency is evidence; the IDs stay required.
		evidence: [...error.evidence, ...moyasarMoneyEvidence(payments)].filter(
			(entry) => entry.operation.currency === currency,
		),
		unexplained: moyasarUnexplainedMoney(payments, currency),
		captures: error.captures,
	});
}

/** Money of payments with malformed IDs: it names nothing, so only an operator lifts the block. */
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

/** Moyasar always sends an offset; anything else would be read in the host's timezone. */
const MOYASAR_TIMESTAMP =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):?(\d{2}))$/;

function isCalendarDate(year: number, month: number, day: number): boolean {
	const date = new Date(Date.UTC(year, month - 1, day));
	return (
		date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
	);
}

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

const MOYASAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A date alone is taken as UTC midnight: Moyasar does not name the timezone. */
export function moyasarExpiresAt(value: string | null | undefined): string | undefined {
	const strict = strictTimestamp(value);
	if (strict !== undefined || typeof value !== "string") return strict;
	const date = MOYASAR_DATE.exec(value);
	if (!date) return undefined;
	const [, year, month, day] = date.map(Number) as [number, number, number, number];
	return isCalendarDate(year, month, day)
		? new Date(Date.UTC(year, month - 1, day)).toISOString()
		: undefined;
}

/** Refunds and voids are synchronous: `refunded_at` / `voided_at` is when the reversal landed. */
export function moyasarOperationCreatedAt(value: string | null | undefined): string | undefined {
	return strictTimestamp(value);
}

function createdAtOf(value: string | null | undefined): Pick<PaymentMoneyOperation, "createdAt"> {
	const createdAt = moyasarOperationCreatedAt(value);
	return createdAt ? { createdAt } : {};
}

export function moyasarMoneyIds(payments: readonly MoyasarPayment[]): {
	refundIds: string[];
	voidIds: string[];
} {
	const refundIds: string[] = [];
	const voidIds: string[] = [];
	for (const payment of payments) {
		if (!isMoyasarId(payment.id)) continue;
		if (payment.status === "refunded" || payment.refunded > 0)
			refundIds.push(moyasarRefundId(payment.id));
		if (payment.status === "voided") voidIds.push(moyasarVoidId(payment.id));
	}
	return { refundIds, voidIds };
}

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

export function isSettledPaymentStatus(status: string): status is SettledPaymentStatus {
	return isOneOf(status, SETTLED_PAYMENT_STATUSES);
}

function requireCurrency(currency: string, what: string): PaymentCurrency {
	if (!isPaymentCurrency(currency)) {
		throw errors.provider(`${what} currency ${currency} is not a supported payment currency`);
	}
	return currency;
}

export interface MoyasarPaymentContext {
	/** Tells a voided purchase from a voided authorization. */
	invoiceStatus?: string | undefined;
}

/** A purchase moves its invoice to `paid`; a manual authorization leaves it `initiated`. */
function invoiceRecordsPurchase(status: string | undefined): boolean {
	return status === "paid" || status === "refunded" || status === "voided";
}

export interface MoyasarPaymentMoney {
	currency: PaymentCurrency;
	capturedMinor: number;
	refundedMinor: number;
	voidedMinor: number;
	operations: PaymentMoneyOperation[];
}

/**
 * Derives captured, refunded and voided money from one payment snapshot. Sandbox-verified: a
 * purchase reports `captured: 0` and charges `amount`, and a voided purchase looks like a voided
 * authorization, so a capture is reported only when `captured` or the invoice status proves it.
 */
export function moyasarPaymentMoney(
	payment: MoyasarPayment,
	context: MoyasarPaymentContext = {},
): MoyasarPaymentMoney {
	const currency = requireCurrency(payment.currency, "payment");
	const status = payment.status;
	if (!isOneOf(status, MOYASAR_PAYMENT_STATUSES)) {
		throw errors.provider(`unknown payment status "${status}"`);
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
			capturedMinor = payment.captured > 0 ? payment.captured : payment.amount;
			refundedMinor = payment.refunded;
			if (refundedMinor <= 0)
				throw discrepancyError("refunded payment reports no refunded amount", observed);
			break;
		case "voided":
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

/** Moyasar serializes invoice payments: two settled payments would hide money, so they throw. */
export function selectSettledPayment(invoice: MoyasarInvoice): MoyasarPayment | undefined {
	const settled = (invoice.payments ?? []).filter((payment) =>
		isSettledPaymentStatus(payment.status),
	);
	if (settled.length > 1) {
		throw discrepancyError(`invoice ${invoice.id} has ${settled.length} settled payments`, settled);
	}
	return settled[0];
}

/** Attempts oldest first; the API lists them newest first. */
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

function failureMessage(payment: MoyasarPayment): string | undefined {
	const message = payment.source?.message;
	return typeof message === "string" && message.length > 0
		? scrubDiagnosticText(message)
		: undefined;
}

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

export function moyasarUnsettledInvoiceStatus(invoice: MoyasarInvoice): CanonicalStatus {
	const status = invoice.status;
	if (!isOneOf(status, MOYASAR_INVOICE_STATUSES)) {
		throw errors.provider(`unknown invoice status "${status}"`);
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

export function moyasarLocaleOf(
	invoice: Pick<MoyasarInvoice, "metadata">,
): PaymentLocale | undefined {
	const locale = metadataValue(invoice.metadata, MOYASAR_LOCALE_KEY);
	return locale === "en" || locale === "ar" ? locale : undefined;
}

/** The hosted page URL while the invoice is payable; the clock check catches a lagging snapshot. */
export function moyasarPayableCheckoutUrl(
	invoice: MoyasarInvoice,
	locale: PaymentLocale | undefined,
	now: Date,
): AbsoluteUrl | undefined {
	if (invoice.status !== "initiated" && invoice.status !== "on_hold") return undefined;
	if (selectSettledPayment(invoice)) return undefined;
	// A deadline that is set but cannot be read fails closed.
	if (invoice.expired_at !== null && invoice.expired_at !== undefined) {
		const expiresAt = moyasarExpiresAt(invoice.expired_at);
		if (expiresAt === undefined || Date.parse(expiresAt) <= now.getTime()) return undefined;
	}
	return isAbsoluteUrl(invoice.url) ? moyasarCheckoutUrl(invoice.url, locale) : undefined;
}

/** A copy of a Moyasar object without credentials, card tokens or bearer URLs. */
export function scrubMoyasarRaw(value: unknown): unknown {
	return errors.scrub(value);
}

/** `gcc_*` metadata is scrubbed too here: a merchant can set it to a private URL. */
export const scrubMoyasarDiagnostic = errors.diagnostic;

/** `code` proves endpoint ownership, so it is a secret in the verification body only. */
export const scrubMoyasarVerificationBody = createScrubber({
	...MOYASAR_SCRUB,
	secretKeys: new Set(["code"]),
});

export function isoTimestamp(value: string | null | undefined): string | undefined {
	return strictTimestamp(value);
}

export interface FromMoyasarInvoiceOptions {
	/** Clock for the `checkoutUrl` expiry check. Defaults to the current time. */
	now?: (() => Date) | undefined;
	/** The read the payments came from, when some were put in place. Defaults to `invoice`. */
	source?: Pick<MoyasarInvoice, "status" | "payments"> | undefined;
}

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

/** The invoice's status, only when that read contained this exact copy of the payment. */
export function moyasarInvoiceStatusFor(
	invoice: Pick<MoyasarInvoice, "status" | "payments">,
	payment: MoyasarPayment,
): string | undefined {
	const copy = canonicalJson(payment);
	return (invoice.payments ?? []).some((candidate) => canonicalJson(candidate) === copy)
		? invoice.status
		: undefined;
}

function assertInvoicePayments(
	invoice: MoyasarInvoice,
): asserts invoice is MoyasarInvoice & { payments: MoyasarPayment[] } {
	if (!Array.isArray(invoice.payments)) {
		throw errors.provider(`invoice ${invoice.id} was read without its payments collection`);
	}
	for (const payment of invoice.payments) {
		if (payment.invoice_id != null && payment.invoice_id !== invoice.id) {
			throw errors.provider(`payment ${payment.id} belongs to another invoice`);
		}
	}
}

/** Maps an invoice with its payment attempts to the canonical order state. */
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
	for (const payment of attempts) moyasarPaymentMoney(payment);

	const base = {
		providerOrderId: invoice.id,
		...(orderReferenceId ? { orderReferenceId } : {}),
		...(requestKey ? { requestKey } : {}),
		...(checkoutUrl ? { checkoutUrl } : {}),
		...(expiresAt ? { expiresAt } : {}),
		totalAmount,
		...(attemptStates.length > 0 ? { attempts: attemptStates } : {}),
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
		throw errors.provider("settled payment has an unexpected status");
	}
	// A malformed settled payment ID can be neither booked nor dropped: it is a discrepancy.
	if (!isMoyasarId(settled.id)) {
		throw discrepancyError(`the settled payment of invoice ${invoice.id} has an unreadable ID`, [
			settled,
		]);
	}
	if (settled.currency !== invoice.currency) {
		throw errors.provider(`payment ${settled.id} currency differs from its invoice`);
	}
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

export function moyasarObservedRaw(invoice: MoyasarInvoice): Record<string, unknown> {
	return scrubMoyasarDiagnostic({
		id: invoice.id,
		status: invoice.status,
		amount: invoice.amount,
		currency: invoice.currency,
		payments: (invoice.payments ?? []).map(paymentProjection),
	}) as Record<string, unknown>;
}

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

export function moyasarPaymentRaw(payment: MoyasarPayment): Record<string, unknown> {
	return scrubMoyasarDiagnostic(paymentProjection(payment)) as Record<string, unknown>;
}

export interface ToMoyasarInvoiceOptions {
	supportedCurrencies: readonly PaymentCurrency[];
	supportedMethods: readonly PaymentMethod[];
	now?: () => Date;
}

/**
 * Builds `POST /v1/invoices`; every check throws `rejected` before dispatch. No `callback_url`
 * (Moyasar does not sign it) and no customer (`phone` triggers an SMS that fails the create when
 * not configured).
 */
export function toMoyasarInvoiceRequest(
	input: PaymentCheckoutInput,
	options: ToMoyasarInvoiceOptions,
): MoyasarCreateInvoiceRequest {
	const currency = input.totalAmount.currency;
	if (!options.supportedCurrencies.includes(currency)) {
		throw errors.rejected(
			"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
			`currency ${requestCurrencyLabel(currency)} is not enabled for this Moyasar account`,
		);
	}
	const amountMinor = parseMoneyOrReject(input.totalAmount, "checkout amount");
	if (amountMinor < MOYASAR_MINIMUM_AMOUNT_MINOR) {
		throw errors.rejected(
			"AMOUNT_BELOW_MINIMUM",
			`invoices need at least ${MOYASAR_MINIMUM_AMOUNT_MINOR} minor units`,
		);
	}
	for (const item of input.items ?? []) {
		if (item.unitPrice.currency !== currency) {
			throw errors.rejected("INVALID_AMOUNT", "item currency differs from the order currency");
		}
		parseMoneyOrReject(item.unitPrice, "an item's unit price");
	}
	if (input.allowedMethods !== undefined) {
		const restricts = options.supportedMethods.some(
			(method) => !input.allowedMethods?.includes(method),
		);
		if (restricts) {
			throw errors.rejected(
				"ALLOWED_METHODS_NOT_ENFORCEABLE",
				"hosted invoices offer every method enabled on the account and cannot be restricted",
			);
		}
	}
	const description = input.description.trim();
	if (description.length === 0) {
		throw errors.rejected("CHECKOUT_REJECTED", "description is required");
	}
	if (!isAbsoluteUrl(input.urls.return) || !isAbsoluteUrl(input.urls.cancel)) {
		throw errors.rejected("INVALID_URL", "return and cancel URLs must be absolute HTTP(S) URLs");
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
			throw errors.rejected("CHECKOUT_REJECTED", "expiresInMinutes must be positive");
		}
		const clamped = Math.min(Math.max(minutes, 1), MAX_EXPIRY_MINUTES);
		const now = options.now?.() ?? new Date();
		request.expired_at = new Date(now.getTime() + Math.ceil(clamped * 60) * 1000).toISOString();
	}
	return request;
}

function parseMoneyOrReject(money: { amount: string; currency: string }, what: string): number {
	try {
		return parseAmount(money);
	} catch (error) {
		const cause = amountParseCause(error);
		if (cause === undefined) throw error;
		throw errors.rejected(
			"INVALID_AMOUNT",
			`${what} is invalid: ${amountParseReason(error)}`,
			cause,
		);
	}
}

function invoiceMetadata(input: PaymentCheckoutInput): Record<string, string> {
	const reference = input.orderReferenceId;
	if (reference.length === 0 || reference.length > METADATA_MAX_VALUE_LENGTH) {
		throw errors.rejected(
			"CHECKOUT_REJECTED",
			`orderReferenceId must be 1-${METADATA_MAX_VALUE_LENGTH} characters`,
		);
	}
	// Recovery matches an invoice to its attempt by this key, so it is never optional.
	const requestKey = input.idempotencyKey;
	if (
		typeof requestKey !== "string" ||
		requestKey.length === 0 ||
		requestKey.length > METADATA_MAX_VALUE_LENGTH
	) {
		throw errors.rejected(
			"CHECKOUT_REJECTED",
			`idempotencyKey must be 1-${METADATA_MAX_VALUE_LENGTH} characters`,
		);
	}
	const entries = Object.entries(input.metadata ?? {});
	if (entries.length > MOYASAR_MERCHANT_METADATA_MAX_KEYS) {
		throw errors.rejected(
			"CHECKOUT_REJECTED",
			`Moyasar allows ${MOYASAR_MERCHANT_METADATA_MAX_KEYS} merchant metadata keys (${METADATA_MAX_KEYS} including the plugin's own ${ADAPTER_METADATA_KEYS})`,
		);
	}
	const metadata: Record<string, string> = {};
	for (const [key, value] of entries) {
		// Merchant input can hold anything: the message names the prefix only.
		if (key.startsWith(MOYASAR_RESERVED_METADATA_PREFIX)) {
			throw errors.rejected(
				"CHECKOUT_REJECTED",
				`a metadata key uses the reserved "${MOYASAR_RESERVED_METADATA_PREFIX}" prefix`,
			);
		}
		if (key.length === 0 || key.length > METADATA_MAX_KEY_LENGTH) {
			throw errors.rejected(
				"CHECKOUT_REJECTED",
				`metadata keys must be 1-${METADATA_MAX_KEY_LENGTH} characters`,
			);
		}
		if (typeof value !== "string" || value.length > METADATA_MAX_VALUE_LENGTH) {
			throw errors.rejected(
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

/** `?lang=ar` renders the hosted page right-to-left in Arabic (sandbox-verified). */
export function moyasarCheckoutUrl(
	invoiceUrl: string,
	locale: PaymentCheckoutInput["locale"],
): AbsoluteUrl {
	if (!isAbsoluteUrl(invoiceUrl))
		throw errors.provider("invoice URL is not an absolute HTTP(S) URL");
	if (locale === undefined) return invoiceUrl;
	const url = new URL(invoiceUrl);
	url.searchParams.set("lang", locale);
	const result = url.toString();
	if (!isAbsoluteUrl(result)) throw errors.provider("invoice URL is not an absolute HTTP(S) URL");
	return result;
}

/** The delivery as the plugin may store it: no secret token, verification code or 3DS data. */
export function sanitizeMoyasarWebhookPayload(
	payload: Record<string, unknown>,
): Record<string, unknown> {
	return errors.scrub(payload) as Record<string, unknown>;
}

const isStatusWord: FieldRule = textMatching(/^[a-z_]{1,64}$/);

const PLUGIN_METADATA_RULES: Readonly<Record<string, FieldRule>> = {
	[MOYASAR_ORDER_REFERENCE_KEY]: routingText(METADATA_MAX_VALUE_LENGTH),
	[MOYASAR_REQUEST_KEY]: routingText(METADATA_MAX_VALUE_LENGTH),
	[MOYASAR_LOCALE_KEY]: oneOf(["en", "ar"]),
};

function pluginMetadataOf(value: unknown): Record<string, unknown> | null | undefined {
	if (value === null) return null;
	return projectFields(value, PLUGIN_METADATA_RULES);
}

const isMoyasarObjectId: FieldRule = providerId(MOYASAR_ID_PATTERN);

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

function paymentDeliveryProjection(value: unknown): Record<string, unknown> | undefined {
	if (!isRecord(value)) return undefined;
	const payment = projectFields(value, PAYMENT_RULES) ?? {};
	const metadata = pluginMetadataOf(value.metadata);
	// The gateway's `message` can carry a payer's name: only short tokens are kept.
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

/** What the plugin persists and maps from a delivery: routing fields, nothing about the payer. */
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
 * Maps a verified, sanitized delivery to canonical events. Moyasar does not copy invoice metadata
 * onto payments (sandbox-verified), so the invoice ID routes payment events.
 */
export function moyasarToCanonicalEvents(delivery: Record<string, unknown>): PaymentWebhookEvent[] {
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
		if (!parsed.success || !isMoyasarId(parsed.data.id))
			throw errors.provider(`malformed ${eventType} payload`, payload);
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
	if (!parsed.success || !isMoyasarId(parsed.data.invoice_id) || !isMoyasarId(parsed.data.id)) {
		throw errors.provider(`malformed ${eventType} payload`, payload);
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
