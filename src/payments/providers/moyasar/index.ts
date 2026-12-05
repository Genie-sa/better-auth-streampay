import {
	errorMessage,
	orderWideDiscrepancy,
	type PaymentErrorCode,
	type PaymentPluginError,
	PaymentProviderError,
	rejectedBeforeDispatch,
} from "../../core/errors";
import { isOneOf } from "../../core/guards";
import { type PaymentCurrency, parseAmount } from "../../core/money";
import type {
	PaymentProvider,
	ProviderCapabilities,
	ProviderContext,
	ProviderDisplay,
	ProviderFetch,
	WebhookRequest,
} from "../../core/provider";
import type {
	PaymentCancelCheckoutResult,
	PaymentCheckoutInput,
	PaymentCheckoutResult,
	PaymentMethod,
	PaymentMoneyOperation,
	PaymentOrderState,
	PaymentRefundArgs,
	PaymentRefundDetail,
	PaymentRefundLookup,
	PaymentRefundLookupRequest,
	PaymentRefundResult,
	PaymentVerifyWebhookResult,
	PaymentVoidArgs,
	PaymentVoidResult,
	PaymentWebhookEvent,
} from "../../core/types";
import { isAbsoluteUrl } from "../../core/url";
import { amountParseCause, amountParseReason, boundedError, scrubDiagnosticText } from "../http";
import {
	errors,
	fromMoyasarInvoice,
	isRefundableSource,
	MOYASAR_MINIMUM_AMOUNT_MINOR,
	MOYASAR_ORDER_REFERENCE_KEY,
	MOYASAR_PROVIDER_ID,
	MOYASAR_REQUEST_KEY,
	moyasarExpiresAt,
	moyasarInvoiceStatusFor,
	moyasarObservedRaw,
	moyasarOperationCreatedAt,
	moyasarPayableCheckoutUrl,
	moyasarPaymentMoney,
	moyasarPaymentRaw,
	moyasarRefundId,
	moyasarRequestKeyOf,
	moyasarToCanonicalEvents,
	moyasarVoidId,
	moyasarWebhookProjection,
	selectSettledPayment,
	toMoyasarInvoiceRequest,
} from "./adapter";
import { MoyasarClient, moyasarNextPage } from "./client";
import {
	type CaptureCopy,
	captureCopy,
	conflictingCopies,
	ownCapture,
	positiveCaptures,
	provenCopy,
} from "./copies";
import { isMoyasarId } from "./schemas";
import type { MoyasarInvoice, MoyasarPayment } from "./types";
import {
	type EnsureMoyasarWebhookOptions,
	type EnsureMoyasarWebhookResult,
	ensureMoyasarWebhook,
	handleMoyasarWebhookHandshake,
	readMoyasarHandshakeCode,
	verifyMoyasarWebhook,
} from "./webhook";

/** Currencies Moyasar can settle; all but SAR need Moyasar to enable them on the account. */
export const MOYASAR_CURRENCIES = [
	"SAR",
	"AED",
	"BHD",
	"KWD",
	"QAR",
	"USD",
] as const satisfies readonly PaymentCurrency[];
export type MoyasarCurrency = (typeof MOYASAR_CURRENCIES)[number];

/** Methods a hosted invoice page can show, depending on what is enabled on the account. */
export const MOYASAR_METHODS = [
	"card",
	"mada",
	"applepay",
	"stcpay",
	"samsungpay",
	"sadad",
] as const satisfies readonly PaymentMethod[];
export type MoyasarMethod = (typeof MOYASAR_METHODS)[number];

export interface MoyasarOptions {
	/** `sk_test_…` or `sk_live_…`. Live keys work only from IPs allow-listed in the dashboard. */
	secretKey: string;
	/** The `shared_secret` of the account webhook (see `ensureWebhook`). */
	webhookSecret: string;
	baseUrl?: string;
	fetch?: ProviderFetch;
	timeoutMs?: number;
	display?: Partial<ProviderDisplay>;
	/** Post the `webhook_verification` code back automatically. Default true. */
	autoVerifyWebhooks?: boolean;
	/** Currencies enabled on the account. Default `["SAR"]`. */
	currencies?: readonly MoyasarCurrency[];
	/** Methods enabled on the account's hosted invoice page. Default: all of `MOYASAR_METHODS`. */
	methods?: readonly MoyasarMethod[];
}

/** The Moyasar provider; the optional methods it implements are declared present. */
export interface MoyasarProvider extends PaymentProvider<"moyasar"> {
	readonly client: MoyasarClient;
	readonly mode: "test" | "live";
	voidPayment(
		providerOrderId: string,
		args: PaymentVoidArgs,
		ctx: ProviderContext,
	): Promise<PaymentVoidResult>;
	cancelCheckout(
		providerOrderId: string,
		ctx: ProviderContext,
	): Promise<PaymentCancelCheckoutResult>;
	fetchRefund(
		providerOrderId: string,
		refundId: string,
		ctx?: ProviderContext,
	): Promise<PaymentRefundDetail>;
	findRefund(
		providerOrderId: string,
		request: PaymentRefundLookupRequest,
		ctx?: ProviderContext,
	): Promise<PaymentRefundLookup>;
	findCheckoutsByReference(
		orderReferenceId: string,
		ctx?: ProviderContext,
		filter?: MoyasarFindCheckoutsOptions,
	): Promise<PaymentOrderState[]>;
	/** False for a request's attempt ID: no money ever lands under it. */
	refundIdCarriesMoney(refundId: string): boolean;
	/** Registers the webhook URL idempotently. Deploy the endpoint first. */
	ensureWebhook(
		options: Pick<
			EnsureMoyasarWebhookOptions,
			"url" | "events" | "recreate" | "verificationTimeoutMs" | "logger"
		>,
	): Promise<EnsureMoyasarWebhookResult>;
}

const DEFAULT_DISPLAY: ProviderDisplay = {
	displayName: "Moyasar",
	tagline: "Pay with mada, Visa, Mastercard, Apple Pay or STC Pay",
};

const CAPABILITIES: ProviderCapabilities = {
	partialRefund: true,
	// Sandbox-verified: a second refund of any amount returns "Payment is already refunded."
	multipleRefunds: false,
	// Hosted invoices always capture; authorize-only needs direct payments (not in v1).
	manualCapture: false,
	partialCapture: false,
	void: true,
	cancelPendingCheckout: true,
	// The invoice API has no method filter: the page shows every method enabled on the account.
	enforcesAllowedMethods: false,
	refundNotificationUrl: false,
	operationReferences: false,
};

// Moyasar documents only the prefix, so the rest is matched loosely.
const SECRET_KEY_PATTERN = /^sk_(test|live)_[A-Za-z0-9_-]+$/;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_REFERENCE_PAGES = 5;

function validateOptions(options: MoyasarOptions): {
	mode: "test" | "live";
	currencies: readonly MoyasarCurrency[];
	methods: readonly MoyasarMethod[];
} {
	if (typeof options !== "object" || options === null)
		throw errors.notConfigured("options are required");
	const secret = typeof options.secretKey === "string" ? options.secretKey : "";
	const mode = SECRET_KEY_PATTERN.exec(secret)?.[1];
	if (mode !== "test" && mode !== "live") {
		throw errors.notConfigured("secretKey must be a Moyasar secret key (sk_test_… or sk_live_…)");
	}
	if (typeof options.webhookSecret !== "string" || options.webhookSecret.trim().length === 0) {
		throw errors.notConfigured("webhookSecret is required");
	}
	if (options.webhookSecret === options.secretKey) {
		throw errors.notConfigured("webhookSecret must not be the API secret key");
	}
	if (options.baseUrl !== undefined && !isAbsoluteUrl(options.baseUrl)) {
		throw errors.notConfigured("baseUrl must be an absolute HTTP(S) URL");
	}
	if (options.fetch !== undefined && typeof options.fetch !== "function") {
		throw errors.notConfigured("fetch must be a function");
	}
	if (
		options.timeoutMs !== undefined &&
		(!Number.isInteger(options.timeoutMs) ||
			options.timeoutMs <= 0 ||
			options.timeoutMs > MAX_TIMER_MS)
	) {
		throw errors.notConfigured("timeoutMs must be a positive integer number of milliseconds");
	}
	if (options.autoVerifyWebhooks !== undefined && typeof options.autoVerifyWebhooks !== "boolean") {
		throw errors.notConfigured("autoVerifyWebhooks must be a boolean");
	}
	const currencies = options.currencies ?? ["SAR"];
	if (
		!Array.isArray(currencies) ||
		currencies.length === 0 ||
		!currencies.every((currency) => isOneOf(currency, MOYASAR_CURRENCIES)) ||
		new Set(currencies).size !== currencies.length
	) {
		throw errors.notConfigured(
			`currencies must be distinct values from ${MOYASAR_CURRENCIES.join(", ")}`,
		);
	}
	const methods = options.methods ?? MOYASAR_METHODS;
	if (
		!Array.isArray(methods) ||
		methods.length === 0 ||
		!methods.every((method) => isOneOf(method, MOYASAR_METHODS)) ||
		new Set(methods).size !== methods.length
	) {
		throw errors.notConfigured(
			`methods must be distinct values from ${MOYASAR_METHODS.join(", ")}`,
		);
	}
	return { mode, currencies: [...currencies], methods: [...methods] };
}

function refused(
	code: PaymentErrorCode,
	message: string,
	order: PaymentOrderState,
): PaymentPluginError {
	const cause = errors.plain(message, { rejected: true, order });
	return errors.rejected(code, message, cause);
}

function refusedAsAlready(error: unknown, state: string): error is PaymentProviderError {
	return (
		error instanceof PaymentProviderError &&
		error.rejected &&
		error.status === 400 &&
		(error.providerCode === "invalid_request" || error.providerCode === "invalid_request_error") &&
		error.reportsAlready([state])
	);
}

/** Proves a payment read after a mutation is the payment the mutation targeted. */
function assertSamePayment(
	current: MoyasarPayment,
	expected: MoyasarPayment,
	invoiceId: string,
	what: string,
	preflight: PaymentOrderState,
	checks: { source: boolean } = { source: true },
): void {
	const refuse = (message: string, body: unknown): never => {
		throw errors.observed(errors.identity(message, body), preflight);
	};
	if (current.id !== expected.id)
		refuse(`${what} answered for another payment than ${expected.id}`, undefined);
	if (current.invoice_id != null && current.invoice_id !== invoiceId) {
		refuse(`${what}: payment ${current.id} belongs to another invoice`, current);
	}
	if (current.currency !== expected.currency || current.amount !== expected.amount) {
		refuse(`${what}: payment ${current.id} amount or currency changed`, current);
	}
	if (checks.source && sourceContradicts(current, expected)) {
		refuse(`${what}: payment ${current.id} reports another source`, current);
	}
}

function assertInvoiceId(providerOrderId: string): void {
	if (!isMoyasarId(providerOrderId))
		throw errors.rejected("INVALID_RESOURCE_ID", "the order ID is not a Moyasar invoice ID");
}

function isRefusedOrThrottled(error: unknown): boolean {
	return error instanceof PaymentProviderError && (error.rejected || error.rateLimited);
}

const REFUND_ATTEMPT_SEPARATOR = ":refund-attempt:";

function moyasarRefundAttemptId(paymentId: string, requestKey: string): string {
	return `${paymentId}${REFUND_ATTEMPT_SEPARATOR}${requestKey}`;
}

function refundAttemptKey(paymentId: string, refundId: string): string | undefined {
	const prefix = `${paymentId}${REFUND_ATTEMPT_SEPARATOR}`;
	return refundId.startsWith(prefix) && refundId.length > prefix.length
		? refundId.slice(prefix.length)
		: undefined;
}

/** Whether a refund ID is an attempt ID. Moyasar payment IDs are UUIDs, with no `:`. */
function isRefundAttemptId(refundId: string): boolean {
	const at = refundId.indexOf(REFUND_ATTEMPT_SEPARATOR);
	return at > 0 && refundId.length > at + REFUND_ATTEMPT_SEPARATOR.length;
}

/** A payment's source never changes, so another source means another record. */
function sourceContradicts(current: MoyasarPayment, expected: MoyasarPayment): boolean {
	const type = current.source?.type;
	return type !== undefined && type !== expected.source?.type;
}

function paymentStage(status: string): number {
	if (status === "refunded" || status === "voided") return 3;
	if (status === "paid" || status === "captured") return 2;
	if (status === "authorized") return 1;
	return 0;
}

function isTypedDiscrepancy(error: unknown): error is PaymentProviderError {
	return error instanceof PaymentProviderError && error.discrepancy;
}

function canStillRefund(payment: MoyasarPayment): boolean {
	return (
		(payment.status === "paid" || payment.status === "captured") &&
		isRefundableSource(payment.source)
	);
}

/**
 * Evidence a refund never landed: the payment is voided (a refunded payment cannot be voided) or is
 * a SADAD bill. A lagging `authorized` snapshot proves nothing.
 */
function refundCannotLand(payment: MoyasarPayment): boolean {
	if (payment.refunded !== 0) return false;
	return payment.status === "voided" || !isRefundableSource(payment.source);
}

/** Only a verified void: the request went out after the SADAD precheck. */
function attemptCannotLand(payment: MoyasarPayment): boolean {
	return (
		payment.refunded === 0 && payment.status === "voided" && isRefundableSource(payment.source)
	);
}

function refundAmountOrReject(
	args: PaymentRefundArgs,
	currencies: readonly MoyasarCurrency[],
): number {
	let amountMinor: number;
	try {
		amountMinor = parseAmount(args.totalAmount);
	} catch (cause) {
		throw errors.rejected(
			"INVALID_AMOUNT",
			`refund amount is invalid: ${amountParseReason(cause)}`,
			amountParseCause(cause),
		);
	}
	if (!isOneOf(args.totalAmount.currency, currencies)) {
		throw errors.rejected(
			"INVALID_AMOUNT",
			`refund currency ${args.totalAmount.currency} is not enabled`,
		);
	}
	if (amountMinor <= 0) throw errors.rejected("INVALID_AMOUNT", "refund amount must be positive");
	// Sandbox-verified: Moyasar refuses a refund below 100 minor units with a validation error.
	if (amountMinor < MOYASAR_MINIMUM_AMOUNT_MINOR) {
		throw errors.rejected(
			"AMOUNT_BELOW_MINIMUM",
			`refunds need at least ${MOYASAR_MINIMUM_AMOUNT_MINOR} minor units`,
		);
	}
	return amountMinor;
}

function earliestDeadline(...deadlines: Array<string | null | undefined>): string | undefined {
	const times = deadlines
		.map((deadline) => moyasarExpiresAt(deadline))
		.filter((deadline): deadline is string => deadline !== undefined)
		.map((deadline) => Date.parse(deadline));
	return times.length > 0 ? new Date(Math.min(...times)).toISOString() : undefined;
}

/** Options the engine passes to `findCheckoutsByReference`. */
export interface MoyasarFindCheckoutsOptions {
	/** Narrows the search to the attempt created with this request key (`gcc_request_key`). */
	idempotencyKey?: string;
}

/**
 * Moyasar provider for the GCC payments engine. Checkout is a hosted invoice. A payment takes one
 * refund, `<paymentId>:refund`; a failed or unknown request is `<paymentId>:refund-attempt:<key>`.
 */
export function moyasar(options: MoyasarOptions): MoyasarProvider {
	const { mode, currencies, methods } = validateOptions(options);
	const client = new MoyasarClient({
		secretKey: options.secretKey,
		...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
		...(options.fetch === undefined ? {} : { fetch: options.fetch }),
		...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
	});
	const display: ProviderDisplay = { ...DEFAULT_DISPLAY, ...options.display };
	const autoVerify = options.autoVerifyWebhooks ?? true;
	const webhookSecret = options.webhookSecret;
	const minimumAmountMinor: Partial<Record<PaymentCurrency, number>> = Object.fromEntries(
		currencies.map((currency) => [currency, MOYASAR_MINIMUM_AMOUNT_MINOR]),
	);

	async function getInvoice(invoiceId: string): Promise<MoyasarInvoice> {
		const invoice = await client.getInvoice(invoiceId);
		if (invoice.id !== invoiceId)
			throw errors.identity("fetched invoice identity mismatch", invoice);
		return invoice;
	}

	async function readInvoice(
		invoiceId: string,
	): Promise<{ invoice: MoyasarInvoice; state: PaymentOrderState; payment?: MoyasarPayment }> {
		const invoice = await getInvoice(invoiceId);
		const state = fromMoyasarInvoice(invoice);
		const payment = selectSettledPayment(invoice);
		return { invoice, state, ...(payment ? { payment } : {}) };
	}

	/** The order a mutation's recovery found; disagreeing copies are joined and marked a gap. */
	async function recoveredOrder(
		invoiceId: string,
		before: { invoice: MoyasarInvoice; state: PaymentOrderState },
		read: MoyasarPayment,
		ctx: ProviderContext,
	): Promise<PaymentOrderState> {
		const current = voidObservation(before, read);
		// The direct reply's comparison first: a lost reply must not change the answer.
		preflightComparison(before, read);
		const replaced = (invoice: MoyasarInvoice): MoyasarInvoice => withPaymentIn(invoice, current);
		const fallback = (): PaymentOrderState => {
			try {
				return {
					...fromPlaced(before.invoice, replaced(before.invoice)),
					incomplete: `payment ${current.id} was read again on its own; the invoice's other payments come from the read before the request`,
					incompleteKind: "scope",
				};
			} catch (error) {
				if (isTypedDiscrepancy(error))
					throw errors.observed(error, {
						...before.state,
						incomplete: `payment ${current.id} changed after the request and its money does not add up`,
						incompleteKind: "gap",
					});
				return {
					...before.state,
					incomplete: `payment ${current.id} changed after the request and the invoice could not be read again`,
					incompleteKind: "gap",
				};
			}
		};
		let fresh: MoyasarInvoice;
		let freshState: PaymentOrderState;
		try {
			({ invoice: fresh, state: freshState } = await readInvoice(invoiceId));
		} catch (error) {
			if (isTypedDiscrepancy(error)) throw errors.observed(error, fallback());
			ctx.logger.warn(
				scrubDiagnosticText(
					`moyasar: reading invoice ${invoiceId} again after a recovery failed: ${errorMessage(error)}`,
				),
			);
			return fallback();
		}
		const copies = (fresh.payments ?? []).filter((payment) => payment.id === current.id);
		const prior = (before.invoice.payments ?? []).find((payment) => payment.id === current.id);
		const priorCapture = prior ? preflightCapture(before.invoice, prior) : 0;
		const detailCopy = captureCopy(read, "detail");
		const preflightCopies =
			prior && priorCapture > 0
				? [captureCopy(prior, "preflight-invoice", { invoice: before.invoice })]
				: [];
		const compared: CaptureCopy[] = [
			detailCopy,
			...copies.map((copy) => captureCopy(copy, "invoice", { invoice: fresh })),
			...preflightCopies,
		];
		const captures = positiveCaptures(compared);
		if (captures.length > 1)
			throwCaptureConflict(
				`the reads of payment ${current.id} after the request show gross captures of ${captures.join(" and ")} minor units`,
				compared,
				(copy) => withPaymentIn(fresh, copy ?? current),
				fallback,
				fresh,
			);
		// An invoice back at an earlier status than the preflight saw is a gap.
		const regressed = invoiceRegressed(before.invoice.status, fresh.status);
		const unlessRegressed = (order: PaymentOrderState): PaymentOrderState =>
			regressed && order.incompleteKind !== "gap"
				? {
						...order,
						incomplete: `invoice ${invoiceId} read again shows ${fresh.status}, an earlier status than the ${before.invoice.status} the read before the request saw; payment ${current.id} keeps the capture that read proved`,
						incompleteKind: "gap",
					}
				: order;
		if (
			current !== read &&
			copies.length > 0 &&
			copies.every((copy) => !paymentChanged(copy, read) || paymentAdvanced(copy, read, fresh))
		) {
			try {
				return unlessRegressed(fromPlaced(fresh, { ...fresh, payments: replaced(fresh).payments }));
			} catch (error) {
				if (isTypedDiscrepancy(error)) throw errors.observed(error, fallback());
				return fallback();
			}
		}
		if (copies.length === 0) {
			ctx.logger.warn(
				`moyasar: invoice ${invoiceId} read again no longer lists payment ${current.id}`,
			);
			try {
				return {
					...fromPlaced(fresh, { ...fresh, payments: [current, ...(fresh.payments ?? [])] }),
					incomplete: `the invoice read again no longer lists payment ${current.id}, which its own read shows ${current.status}: the two reads are joined`,
					incompleteKind: "gap",
				};
			} catch (error) {
				if (isTypedDiscrepancy(error)) throw errors.observed(error, fallback());
				return fallback();
			}
		}
		if (
			copies.every(
				(copy) => !paymentChanged(copy, current) || paymentAdvanced(copy, current, fresh),
			)
		)
			return unlessRegressed(freshState);
		const [copy] = copies;
		const disagrees = `moyasar: invoice ${invoiceId} read again shows payment ${current.id} as ${copy?.status}, which disagrees with its own read (${current.status})`;
		const withPayment = (payment: MoyasarPayment, why: string): PaymentOrderState => {
			try {
				return {
					...fromPlaced(fresh, withPaymentIn(fresh, payment)),
					incomplete: why,
					incompleteKind: "gap",
				};
			} catch {
				return fallback();
			}
		};
		// Copies that cannot be one payment: the order carries the smaller capture.
		const conflicting = copies.find(
			(candidate) => joinedPayment(current, candidate, fresh) === undefined,
		);
		if (conflicting !== undefined) {
			const why = `the invoice read again and the payment's own read show payment ${current.id} with money that cannot be one payment (${conflictReason(current, conflicting)})`;
			ctx.logger.warn(
				`${disagrees}; the reads cannot be one payment, so a typed conflict carries both`,
			);
			const observed: CaptureCopy[] = [
				detailCopy,
				captureCopy(conflicting, "invoice", { invoice: fresh }),
				...preflightCopies,
			];
			throw errors.observed(
				conflictingCopies(why, observed),
				withPayment(provenCopy(observed) ?? current, why),
			);
		}
		ctx.logger.warn(`${disagrees}; the two reads are joined`);
		try {
			return {
				...fromPlaced(fresh, {
					...fresh,
					payments: (fresh.payments ?? []).map((payment) =>
						payment.id === current.id
							? (joinedPayment(current, payment, fresh) ?? current)
							: payment,
					),
				}),
				incomplete: `the invoice read again shows payment ${current.id} as ${copy?.status ?? "unknown"}, while the payment's own read shows it ${current.status}: what each read established is kept`,
				incompleteKind: "gap",
			};
		} catch (error) {
			if (isTypedDiscrepancy(error)) throw errors.observed(error, fallback());
			return fallback();
		}
	}

	/** The copies joined, keeping the larger capture and refund; undefined on conflict. */
	function joinedPayment(
		current: MoyasarPayment,
		copy: MoyasarPayment,
		copyInvoice: MoyasarInvoice,
	): MoyasarPayment | undefined {
		if (conflictReason(current, copy) !== undefined) return undefined;
		if (current.status === "voided" || copy.status === "voided") {
			// Each copy's capture comes from its own source only, so no status is borrowed.
			const voided = current.status === "voided" ? current : copy;
			const other = voided === current ? copy : current;
			const established = (payment: MoyasarPayment): number =>
				ownCapture(
					payment,
					payment === copy ? moyasarInvoiceStatusFor(copyInvoice, copy) : undefined,
				) ?? 0;
			return {
				...voided,
				captured: Math.max(voided.captured, established(voided), established(other)),
			};
		}
		const currentStage = paymentStage(current.status);
		const copyStage = paymentStage(copy.status);
		if (currentStage === copyStage && current.status !== copy.status) return current;
		const later = copyStage > currentStage ? copy : current;
		const currentMoney = moyasarPaymentMoney(current);
		const copyMoney = moyasarPaymentMoney(copy);
		const captured = copyMoney.capturedMinor > currentMoney.capturedMinor ? copy : current;
		const capturedMinor = Math.max(currentMoney.capturedMinor, copyMoney.capturedMinor);
		const refunded = copy.refunded > current.refunded ? copy : current;
		const raw = later.status === "paid" ? 0 : capturedMinor;
		return {
			...current,
			status: later.status,
			captured: raw,
			captured_at: captured.captured_at,
			refunded: refunded.refunded,
			refunded_at: refunded.refunded_at,
		};
	}

	function preflightCapture(invoice: MoyasarInvoice, payment: MoyasarPayment): number {
		const prior = (invoice.payments ?? []).find((candidate) => candidate.id === payment.id);
		if (!prior || prior.status === "voided") return 0;
		try {
			return moyasarPaymentMoney(prior, {
				invoiceStatus: moyasarInvoiceStatusFor(invoice, prior),
			}).capturedMinor;
		} catch {
			return 0;
		}
	}

	function throwCaptureConflict(
		why: string,
		copies: ReadonlyArray<CaptureCopy>,
		withCopy: (copy: MoyasarPayment | undefined) => MoyasarInvoice,
		fallback: () => PaymentOrderState,
		source: MoyasarInvoice,
	): never {
		let order: PaymentOrderState;
		try {
			order = {
				...fromPlaced(source, withCopy(provenCopy(copies))),
				incomplete: why,
				incompleteKind: "gap",
			};
		} catch {
			order = { ...fallback(), incomplete: why, incompleteKind: "gap" };
		}
		throw errors.observed(conflictingCopies(why, copies), order);
	}

	/** Moyasar captures a payment once: two positive captures that differ are a conflict. */
	function preflightComparison(
		before: { invoice: MoyasarInvoice; state: PaymentOrderState },
		observation: MoyasarPayment,
	): { prior: number; proven: number } {
		const prior = preflightCapture(before.invoice, observation);
		// A zero-raw void proves no capture on its own, so it is compared with nothing.
		const proven = ownCapture(observation) ?? 0;
		if (prior > 0 && proven > 0 && prior !== proven) {
			const listed = (before.invoice.payments ?? []).find(
				(candidate) => candidate.id === observation.id,
			);
			throwCaptureConflict(
				`the reply for payment ${observation.id} reports a gross capture of ${proven} minor units, while the read before the request proved ${prior}`,
				[
					captureCopy(observation, "detail"),
					...(listed
						? [captureCopy(listed, "preflight-invoice", { invoice: before.invoice })]
						: []),
				],
				(copy) => withPaymentIn(before.invoice, copy ?? observation),
				() => before.state,
				before.invoice,
			);
		}
		return { prior, proven };
	}

	function fromPlaced(source: MoyasarInvoice, invoice: MoyasarInvoice): PaymentOrderState {
		return fromMoyasarInvoice(invoice, { source });
	}

	function withPaymentIn(invoice: MoyasarInvoice, payment: MoyasarPayment): MoyasarInvoice {
		return {
			...invoice,
			payments: (invoice.payments ?? []).map((candidate) =>
				candidate.id === payment.id ? payment : candidate,
			),
		};
	}

	function replyOrder(
		before: { invoice: MoyasarInvoice; state: PaymentOrderState },
		reply: MoyasarPayment,
	): PaymentOrderState {
		const { prior, proven } = preflightComparison(before, reply);
		if (proven === prior) return before.state;
		try {
			return {
				...fromPlaced(before.invoice, withPaymentIn(before.invoice, reply)),
				incomplete: `payment ${reply.id} is as the reply reports it; the invoice's other payments come from the read before the request`,
				incompleteKind: "scope",
			};
		} catch (error) {
			const gap = {
				...before.state,
				incomplete: `the reply for payment ${reply.id} cannot be mapped beside the invoice read before the request`,
				incompleteKind: "gap" as const,
			};
			if (isTypedDiscrepancy(error)) throw errors.observed(error, gap);
			return gap;
		}
	}

	/** Reads each disputed capture's own record beside the invoice; a failed read leaves a gap. */
	async function corroborateCaptures(
		invoiceId: string,
		invoice: MoyasarInvoice,
		state: PaymentOrderState,
		disputed: ReadonlySet<string>,
		ctx: ProviderContext,
	): Promise<PaymentOrderState> {
		const corroborated: string[] = [];
		const unread: string[] = [];
		const joined = new Map<string, MoyasarPayment>();
		const disagreements: string[] = [];
		const withCopies = (attached?: MoyasarPayment): MoyasarInvoice => ({
			...invoice,
			payments: (invoice.payments ?? []).map((payment) =>
				payment.id === attached?.id ? attached : (joined.get(payment.id) ?? payment),
			),
		});
		const conflict = (
			why: string,
			observed: ReadonlyArray<CaptureCopy>,
			attached: "proven" | undefined,
		): never =>
			throwCaptureConflict(
				why,
				observed,
				(copy) => withCopies(attached === "proven" ? copy : undefined),
				() => state,
				invoice,
			);
		for (const id of [...disputed].sort()) {
			const copy = (invoice.payments ?? []).find((payment) => payment.id === id);
			if (!copy || !isMoyasarId(id)) continue;
			let detail: MoyasarPayment;
			try {
				detail = await client.getPayment(id);
			} catch (error) {
				ctx.logger.warn(
					scrubDiagnosticText(
						`moyasar: reading disputed payment ${id} of invoice ${invoiceId} failed: ${errorMessage(error)}`,
					),
				);
				unread.push(id);
				continue;
			}
			assertSamePayment(detail, copy, invoiceId, "disputed capture read", state);
			const money = (payment: MoyasarPayment, invoiceStatus?: string) => {
				try {
					return moyasarPaymentMoney(payment, { invoiceStatus });
				} catch {
					return undefined;
				}
			};
			const own = money(detail);
			const listed = money(copy, moyasarInvoiceStatusFor(invoice, copy));
			const observed: CaptureCopy[] = [
				captureCopy(detail, "detail"),
				captureCopy(copy, "invoice", { invoice }),
			];
			const [detailMinor, copyMinor] = observed.map((entry) => entry.capture);
			if (own === undefined || listed === undefined)
				conflict(
					`payment ${id} of invoice ${invoiceId} reports money that cannot be read on ${own === undefined ? "its own record" : "the invoice"}`,
					observed,
					undefined,
				);
			else if (detailMinor !== undefined && copyMinor !== undefined && detailMinor !== copyMinor)
				conflict(
					`payment ${id} of invoice ${invoiceId} reports a gross capture of ${detailMinor} on its own record and ${copyMinor} on the invoice`,
					observed,
					"proven",
				);
			else if (
				detailMinor !== undefined &&
				detailMinor > 0 &&
				copyMinor === undefined &&
				listed.capturedMinor !== detailMinor
			) {
				// Decided before the reversal amounts are compared, whatever they show.
				const kept = `payment ${id} of invoice ${invoiceId} reports a gross capture of ${detailMinor} only on its own record (${detail.status}); the invoice's copy (${copy.status}) supports none: the record's capture is kept`;
				if (own.refundedMinor !== listed.refundedMinor || own.voidedMinor !== listed.voidedMinor)
					conflict(
						`${kept}; it reports ${own.refundedMinor} refunded and ${own.voidedMinor} voided on its own record and ${listed.refundedMinor} refunded and ${listed.voidedMinor} voided on the invoice`,
						observed,
						"proven",
					);
				joined.set(id, detail);
				disagreements.push(kept);
			} else if (
				own.refundedMinor !== listed.refundedMinor ||
				own.voidedMinor !== listed.voidedMinor
			) {
				const why = `payment ${id} of invoice ${invoiceId} reports ${own.refundedMinor} refunded and ${own.voidedMinor} voided on its own record (${detail.status}) and ${listed.refundedMinor} refunded and ${listed.voidedMinor} voided on the invoice (${copy.status}): what each established is kept`;
				const both = joinedPayment(detail, copy, invoice);
				if (both === undefined) conflict(why, observed, undefined);
				else {
					joined.set(id, both);
					disagreements.push(why);
				}
			} else if (detailMinor !== undefined && copyMinor !== undefined) corroborated.push(id);
		}
		let order = state;
		if (joined.size > 0)
			try {
				order = fromPlaced(invoice, withCopies());
			} catch (error) {
				const gap = {
					...state,
					incomplete: disagreements.join("; "),
					incompleteKind: "gap" as const,
				};
				if (isTypedDiscrepancy(error)) throw errors.observed(error, gap);
			}
		const notes = [
			...disagreements,
			...(unread.length > 0
				? [
						`the own record of disputed payment ${unread.join(", ")} could not be read beside the invoice`,
					]
				: []),
		];
		return {
			...order,
			...(corroborated.length > 0 ? { corroboratedCaptures: corroborated } : {}),
			...(notes.length > 0 ? { incomplete: notes.join("; "), incompleteKind: "gap" as const } : {}),
		};
	}

	/** A void's zero raw capture is ambiguous, so it takes the capture the preflight proved. */
	function voidObservation(
		before: { invoice: MoyasarInvoice; state: PaymentOrderState },
		read: MoyasarPayment,
	): MoyasarPayment {
		if (read.status !== "voided") return read;
		const proven = preflightCapture(before.invoice, read);
		if (proven <= 0 || read.captured === proven) return read;
		if (read.captured === 0) return { ...read, captured: proven };
		const prior = (before.invoice.payments ?? []).find((candidate) => candidate.id === read.id);
		return throwCaptureConflict(
			`the void of payment ${read.id} reports a gross capture of ${read.captured} minor units, while the read before the request proved ${proven}`,
			[
				captureCopy(read, "detail"),
				...(prior ? [captureCopy(prior, "preflight-invoice", { invoice: before.invoice })] : []),
			],
			(copy) => withPaymentIn(before.invoice, copy ?? read),
			() => before.state,
			before.invoice,
		);
	}

	/** Moyasar moves an invoice forward only, so an earlier status than before is a gap. */
	function invoiceRegressed(earlier: string, later: string): boolean {
		const stage = (status: string) => (status === "paid" ? 2 : status === "initiated" ? 1 : 0);
		return stage(later) > 0 && stage(later) < stage(earlier);
	}

	function chargedDifferently(
		current: MoyasarPayment,
		copy: MoyasarPayment,
	): MoyasarPayment | undefined {
		const statuses = new Set([current.status, copy.status]);
		if (!statuses.has("paid") || !statuses.has("captured")) return undefined;
		try {
			const currentCapture = moyasarPaymentMoney(current).capturedMinor;
			const copyCapture = moyasarPaymentMoney(copy).capturedMinor;
			if (currentCapture === copyCapture) return undefined;
			return copyCapture > currentCapture ? copy : current;
		} catch {
			return undefined;
		}
	}

	function conflictReason(current: MoyasarPayment, copy: MoyasarPayment): string | undefined {
		if (copy.amount !== current.amount) return "another payment amount";
		if (copy.currency !== current.currency) return "another currency";
		let currentMoney: ReturnType<typeof moyasarPaymentMoney>;
		let copyMoney: ReturnType<typeof moyasarPaymentMoney>;
		try {
			currentMoney = moyasarPaymentMoney(current);
			copyMoney = moyasarPaymentMoney(copy);
		} catch {
			return "money one of the reads cannot map";
		}
		const voided =
			current.status === "voided" ? current : copy.status === "voided" ? copy : undefined;
		if (voided === undefined)
			return chargedDifferently(current, copy) === undefined
				? undefined
				: "a purchase and a manual capture of different amounts";
		const other = voided === current ? copy : current;
		if (other.status === "refunded") return "a void beside a refund";
		if (other.status === "voided")
			return voided.captured === other.captured
				? undefined
				: "two voids with different gross captures";
		const otherCapture = (other === current ? currentMoney : copyMoney).capturedMinor;
		if (voided.captured > 0)
			return otherCapture > 0 && voided.captured !== otherCapture
				? "a void whose gross capture differs from the other read's"
				: undefined;
		return other.captured > 0 ? "a void that drops the other read's explicit capture" : undefined;
	}

	function paymentChanged(current: MoyasarPayment, before: MoyasarPayment): boolean {
		if (
			current.status !== before.status ||
			current.amount !== before.amount ||
			current.currency !== before.currency ||
			current.refunded !== before.refunded ||
			current.captured !== before.captured
		)
			return true;
		try {
			const after = moyasarPaymentMoney(current);
			const earlier = moyasarPaymentMoney(before);
			return (
				after.capturedMinor !== earlier.capturedMinor ||
				after.refundedMinor !== earlier.refundedMinor ||
				after.voidedMinor !== earlier.voidedMinor
			);
		} catch {
			return true;
		}
	}

	/** Whether `later` is further along in every money figure; two reversals contradict. */
	function paymentAdvanced(
		later: MoyasarPayment,
		earlier: MoyasarPayment,
		laterInvoice: MoyasarInvoice,
	): boolean {
		if (conflictReason(earlier, later) !== undefined) return false;
		let after: ReturnType<typeof moyasarPaymentMoney>;
		let before: ReturnType<typeof moyasarPaymentMoney>;
		try {
			after = moyasarPaymentMoney(later, {
				invoiceStatus: moyasarInvoiceStatusFor(laterInvoice, later),
			});
			before = moyasarPaymentMoney(earlier);
		} catch {
			return false;
		}
		if (after.refundedMinor < before.refundedMinor) return false;
		if (after.capturedMinor < before.capturedMinor) return false;
		const laterStage = paymentStage(later.status);
		const earlierStage = paymentStage(earlier.status);
		if (laterStage !== earlierStage) return laterStage > earlierStage;
		return (
			later.status === earlier.status &&
			after.capturedMinor === before.capturedMinor &&
			after.refundedMinor > before.refundedMinor
		);
	}

	/** Reads the invoice before a mutation; a failure here means nothing was sent. */
	async function loadForMutation(invoiceId: string): ReturnType<typeof readInvoice> {
		try {
			return await readInvoice(invoiceId);
		} catch (cause) {
			throw rejectedBeforeDispatch(MOYASAR_PROVIDER_ID, cause);
		}
	}

	function refundResult(
		providerOrderId: string,
		payment: MoyasarPayment,
		amountMinor: number,
		state: PaymentRefundResult["state"],
		raw: unknown,
		requestKey: string,
		order: PaymentOrderState,
	): PaymentRefundResult {
		const refundId =
			state === "succeeded"
				? moyasarRefundId(payment.id)
				: moyasarRefundAttemptId(payment.id, requestKey);
		const createdAt =
			state === "succeeded" ? moyasarOperationCreatedAt(payment.refunded_at) : undefined;
		const operation: PaymentMoneyOperation = {
			id: refundId,
			kind: "refunded",
			amountMinor,
			currency: moyasarPaymentMoney(payment).currency,
			state,
			...(state === "succeeded" ? {} : { requestKey }),
			...(createdAt ? { createdAt } : {}),
		};
		return {
			refundId,
			providerOrderId,
			amountMinor,
			state,
			operations: [operation],
			raw: isPaymentRecord(raw) ? moyasarPaymentRaw(raw) : raw,
			order,
		};
	}

	function isPaymentRecord(value: unknown): value is MoyasarPayment {
		return (
			typeof value === "object" &&
			value !== null &&
			typeof (value as { id?: unknown }).id === "string" &&
			typeof (value as { status?: unknown }).status === "string"
		);
	}

	return {
		id: "moyasar",
		display,
		capabilities: CAPABILITIES,
		supportedCurrencies: currencies,
		supportedMethods: methods,
		minimumAmountMinor,
		client,
		mode,

		async createCheckout(
			input: PaymentCheckoutInput,
			ctx: ProviderContext,
		): Promise<PaymentCheckoutResult> {
			const request = toMoyasarInvoiceRequest(input, {
				supportedCurrencies: currencies,
				supportedMethods: methods,
			});
			// Not idempotent (no `given_id`): an uncertain create is recovered by reference.
			const invoice = await client.createInvoice(request);
			if (
				invoice.amount !== request.amount ||
				invoice.currency !== request.currency ||
				invoice.metadata?.[MOYASAR_ORDER_REFERENCE_KEY] !== input.orderReferenceId ||
				// Moyasar echoes metadata: another request key means another attempt.
				(moyasarRequestKeyOf(invoice) !== undefined &&
					moyasarRequestKeyOf(invoice) !== input.idempotencyKey) ||
				invoice.status !== "initiated" ||
				(invoice.payments?.length ?? 0) > 0
			) {
				throw errors.identity("created invoice does not match the request", invoice);
			}
			if (!isAbsoluteUrl(invoice.url)) {
				throw errors.identity("created invoice has no absolute hosted page URL", invoice);
			}
			// The earlier deadline wins: Moyasar answers `expired_at: null` when it records none.
			const now = new Date();
			const expiresAt = earliestDeadline(request.expired_at, invoice.expired_at);
			const payable = moyasarPayableCheckoutUrl(invoice, input.locale, now);
			const checkoutUrl =
				payable && (expiresAt === undefined || Date.parse(expiresAt) > now.getTime())
					? payable
					: undefined;
			// The invoice ID only: the merchant's order reference never reaches a log line.
			ctx.logger.info(
				checkoutUrl
					? `moyasar: created invoice ${invoice.id}`
					: `moyasar: created invoice ${invoice.id}, already past its expiry`,
			);
			return {
				providerOrderId: invoice.id,
				providerCheckoutId: invoice.id,
				...(checkoutUrl ? { checkoutUrl } : {}),
				status: "new",
				...(expiresAt ? { expiresAt } : {}),
				raw: moyasarObservedRaw(invoice),
			};
		},

		async fetchOrder(providerOrderId: string, ctx?: ProviderContext): Promise<PaymentOrderState> {
			assertInvoiceId(providerOrderId);
			const invoice = await getInvoice(providerOrderId);
			const state = fromMoyasarInvoice(invoice);
			const disputed = ctx?.disputedCaptures;
			if (!disputed || disputed.size === 0) return state;
			return corroborateCaptures(providerOrderId, invoice, state, disputed, ctx);
		},

		async refund(
			providerOrderId: string,
			args: PaymentRefundArgs,
			ctx: ProviderContext,
		): Promise<PaymentRefundResult> {
			// Without a key, `fetchRefund` could not read a lost response back.
			if (typeof args.idempotencyKey !== "string" || args.idempotencyKey.trim() === "") {
				throw errors.rejected("REFUND_FAILED", "idempotencyKey is required");
			}
			assertInvoiceId(providerOrderId);
			const amountMinor = refundAmountOrReject(args, currencies);
			const { invoice: before, state, payment } = await loadForMutation(providerOrderId);
			if (!payment) {
				throw refused(
					"REFUND_EXCEEDS_CAPTURED",
					"the invoice has no paid payment to refund",
					state,
				);
			}
			if (args.totalAmount.currency !== payment.currency) {
				throw refused("INVALID_AMOUNT", "refund currency differs from the payment currency", state);
			}
			if (!isRefundableSource(payment.source)) {
				throw refused(
					"REFUND_NOT_SUPPORTED_FOR_METHOD",
					"SADAD payments cannot be refunded",
					state,
				);
			}
			if (payment.status === "refunded") {
				throw refused(
					"REFUND_LIMIT_REACHED",
					`payment ${payment.id} has already been refunded`,
					state,
				);
			}
			if (payment.status !== "paid" && payment.status !== "captured") {
				throw refused(
					"REFUND_EXCEEDS_CAPTURED",
					`payment ${payment.id} is ${payment.status} and has nothing to refund`,
					state,
				);
			}
			if (amountMinor > state.capturedAmountMinor) {
				throw refused("REFUND_EXCEEDS_CAPTURED", "refund exceeds the paid amount", state);
			}
			let response: MoyasarPayment;
			try {
				// No refund idempotency: a duplicate is refused as "already refunded".
				response = await client.refundPayment(payment.id, { amount: amountMinor });
			} catch (error) {
				if (refusedAsAlready(error, "refunded")) {
					throw errors.rejected(
						"REFUND_LIMIT_REACHED",
						`payment ${payment.id} has already been refunded`,
						errors.observed(error, state),
					);
				}
				if (isRefusedOrThrottled(error)) throw errors.observed(error, state);
				let current: MoyasarPayment;
				try {
					current = await client.getPayment(payment.id);
				} catch {
					ctx.logger.warn(`moyasar: refund of ${payment.id} has an unknown outcome`);
					return refundResult(
						providerOrderId,
						payment,
						amountMinor,
						"unknown",
						{ error: boundedError(error) },
						args.idempotencyKey,
						state,
					);
				}
				// Identity first: another payment's read is refused before it is copied.
				assertSamePayment(current, payment, providerOrderId, "refund recovery", state, {
					source: false,
				});
				// Another source is another version of the record: it must never fail this request.
				if (sourceContradicts(current, payment)) {
					ctx.logger.warn(
						scrubDiagnosticText(
							`moyasar: refund of ${payment.id} has an unknown outcome: the payment read back with source ${current.source?.type}, not ${payment.source?.type ?? "none"}`,
						),
					);
					return refundResult(
						providerOrderId,
						payment,
						amountMinor,
						"unknown",
						current,
						args.idempotencyKey,
						state,
					);
				}
				const observed = paymentChanged(current, payment)
					? await recoveredOrder(providerOrderId, { invoice: before, state }, current, ctx)
					: state;
				if (current.status === "refunded") {
					if (current.refunded !== amountMinor) {
						// Another refund took the one refund: an unknown outcome, but real money.
						throw errors.observed(
							errors.identity("payment was refunded with a different amount", current),
							observed,
						);
					}
					return refundResult(
						providerOrderId,
						current,
						amountMinor,
						"succeeded",
						current,
						args.idempotencyKey,
						observed,
					);
				}
				// Failure needs affirmative evidence: a paid payment may still take the refund.
				if (attemptCannotLand(current)) {
					ctx.logger.warn(
						scrubDiagnosticText(
							`moyasar: refund of ${payment.id} failed: the payment is now ${current.status}`,
						),
					);
					return refundResult(
						providerOrderId,
						current,
						0,
						"failed",
						current,
						args.idempotencyKey,
						observed,
					);
				}
				ctx.logger.warn(
					scrubDiagnosticText(
						canStillRefund(current)
							? `moyasar: refund of ${payment.id} has an unknown outcome`
							: `moyasar: refund of ${payment.id} has an unknown outcome: the payment read back as ${current.status}, which proves nothing`,
					),
				);
				return refundResult(
					providerOrderId,
					current,
					amountMinor,
					"unknown",
					current,
					args.idempotencyKey,
					observed,
				);
			}
			assertSamePayment(response, payment, providerOrderId, "refund response", state);
			if (response.status !== "refunded" || response.refunded !== amountMinor) {
				const observed = paymentChanged(response, payment)
					? await recoveredOrder(providerOrderId, { invoice: before, state }, response, ctx)
					: state;
				throw errors.observed(
					errors.identity("refund response does not confirm the requested refund", response),
					observed,
				);
			}
			ctx.logger.info(`moyasar: refunded ${amountMinor} on payment ${payment.id}`);
			return refundResult(
				providerOrderId,
				response,
				amountMinor,
				"succeeded",
				response,
				args.idempotencyKey,
				replyOrder({ invoice: before, state }, response),
			);
		},

		async voidPayment(
			providerOrderId: string,
			_args: PaymentVoidArgs,
			ctx: ProviderContext,
		): Promise<PaymentVoidResult> {
			assertInvoiceId(providerOrderId);
			const { invoice, state, payment } = await loadForMutation(providerOrderId);
			if (!payment) throw refused("VOID_FAILED", "the invoice has no payment to void", state);
			const voided = (
				current: MoyasarPayment,
				raw: Record<string, unknown>,
				order: PaymentOrderState = state,
			): PaymentVoidResult => {
				const voidId = moyasarVoidId(current.id);
				const reversal = order.operations?.find(
					(operation) => operation.kind === "voided" && operation.id === voidId,
				);
				return {
					providerOrderId,
					status: "voided",
					voidId,
					amountMinor:
						reversal?.amountMinor ??
						moyasarPaymentMoney(voidObservation({ invoice, state }, current)).voidedMinor,
					raw,
					order,
				};
			};
			if (payment.status === "voided") return voided(payment, moyasarObservedRaw(invoice));
			if (!isRefundableSource(payment.source)) {
				throw refused("VOID_FAILED", "SADAD payments cannot be voided", state);
			}
			if (!["paid", "authorized", "captured"].includes(payment.status)) {
				throw refused(
					"VOID_FAILED",
					`payment ${payment.id} is ${payment.status} and cannot be voided`,
					state,
				);
			}
			let response: MoyasarPayment;
			try {
				response = await client.voidPayment(payment.id);
			} catch (error) {
				const observed = errors.observed(error, state);
				const recheck = refusedAsAlready(error, "voided") || !isRefusedOrThrottled(error);
				if (!recheck) throw observed;
				let current: MoyasarPayment;
				try {
					current = await client.getPayment(payment.id);
				} catch {
					throw observed;
				}
				assertSamePayment(current, payment, providerOrderId, "void recovery", state);
				const recovered = paymentChanged(current, payment)
					? await recoveredOrder(providerOrderId, { invoice, state }, current, ctx)
					: state;
				if (current.status !== "voided") throw errors.observed(error, recovered);
				return voided(current, moyasarPaymentRaw(current), recovered);
			}
			assertSamePayment(response, payment, providerOrderId, "void response", state);
			if (response.status !== "voided") {
				const observed = paymentChanged(response, payment)
					? await recoveredOrder(providerOrderId, { invoice, state }, response, ctx)
					: state;
				throw errors.observed(
					errors.identity("void response does not confirm the void", response),
					observed,
				);
			}
			ctx.logger.info(`moyasar: voided payment ${payment.id}`);
			const observation = voidObservation({ invoice, state }, response);
			return voided(
				observation,
				moyasarPaymentRaw(response),
				replyOrder({ invoice, state }, observation),
			);
		},

		async cancelCheckout(
			providerOrderId: string,
			ctx: ProviderContext,
		): Promise<PaymentCancelCheckoutResult> {
			assertInvoiceId(providerOrderId);
			const mapped = (invoice: MoyasarInvoice): PaymentOrderState | undefined => {
				try {
					return fromMoyasarInvoice(invoice);
				} catch (error) {
					if (isTypedDiscrepancy(error)) throw error;
					ctx.logger.warn(
						scrubDiagnosticText(
							`moyasar: the invoice read while cancelling ${providerOrderId} cannot be mapped: ${errorMessage(error)}`,
						),
					);
					return undefined;
				}
			};
			const confirmCanceled = async (error: unknown): Promise<PaymentCancelCheckoutResult> => {
				let invoice: MoyasarInvoice;
				try {
					invoice = await getInvoice(providerOrderId);
				} catch {
					throw error;
				}
				const order = mapped(invoice);
				if (invoice.status !== "canceled") throw errors.observed(error, order);
				return {
					providerOrderId,
					status: "canceled",
					raw: moyasarObservedRaw(invoice),
					...(order ? { order } : {}),
				};
			};
			let invoice: MoyasarInvoice;
			try {
				invoice = await client.cancelInvoice(providerOrderId);
			} catch (error) {
				// "Already canceled" or uncertain: re-read. Paid and on_hold invoices stay refused.
				if (refusedAsAlready(error, "canceled") || !isRefusedOrThrottled(error)) {
					return confirmCanceled(error);
				}
				throw error;
			}
			if (invoice.id !== providerOrderId || invoice.status !== "canceled") {
				throw errors.identity("cancel response does not confirm the cancellation", invoice);
			}
			ctx.logger.info(`moyasar: canceled invoice ${providerOrderId}`);
			const order = Array.isArray(invoice.payments) ? mapped(invoice) : undefined;
			return {
				providerOrderId,
				status: "canceled",
				raw: moyasarObservedRaw(invoice),
				...(order ? { order } : {}),
			};
		},

		/**
		 * A paid payment with nothing refunded is `unknown`, not failed: a timed-out refund can
		 * still land, and reporting it failed first would fire `onRefundFailed` and then
		 * `onRefunded`.
		 */
		async fetchRefund(providerOrderId: string, refundId: string): Promise<PaymentRefundDetail> {
			assertInvoiceId(providerOrderId);
			// Check the invoice first, so the caller's ID never becomes a requirement of a block.
			const {
				invoice,
				state,
				payment: settled,
			} = await readInvoice(providerOrderId).catch((error: unknown) => {
				throw orderWideDiscrepancy(error);
			});
			const refuse = (message: string, body: unknown): never => {
				throw errors.observed(errors.identity(message, body), state);
			};
			const named = (invoice.payments ?? []).filter(
				(attempt) =>
					moyasarRefundId(attempt.id) === refundId ||
					refundAttemptKey(attempt.id, refundId) !== undefined,
			);
			const payment = settled && named.includes(settled) ? settled : named[0];
			// No payment for the ID: foreign and not found. An unreadable invoice is neither.
			if (!payment)
				throw errors.observed(
					errors.plain("the refund ID does not belong to any payment of this invoice", {
						foreign: true,
						notFound: true,
					}),
					state,
				);
			if (payment.invoice_id != null && payment.invoice_id !== providerOrderId) {
				refuse(`the refund ID's payment ${payment.id} belongs to another invoice`, payment);
			}
			if (payment.currency !== invoice.currency) {
				refuse(
					`the refund ID's payment ${payment.id}: its currency differs from its invoice`,
					payment,
				);
			}
			const requestKey = refundAttemptKey(payment.id, refundId);
			const money = moyasarPaymentMoney(payment);
			const operation = {
				id: refundId,
				kind: "refunded" as const,
				currency: money.currency,
				...(requestKey !== undefined ? { requestKey } : {}),
				order: state,
			};
			if (payment !== settled) return { ...operation, amountMinor: 0, state: "unknown" };
			if (requestKey === undefined && money.refundedMinor > 0) {
				const createdAt = moyasarOperationCreatedAt(payment.refunded_at);
				return {
					...operation,
					amountMinor: money.refundedMinor,
					state: "succeeded",
					...(createdAt ? { createdAt } : {}),
				};
			}
			const cannotLand =
				requestKey === undefined ? refundCannotLand(payment) : attemptCannotLand(payment);
			return { ...operation, amountMinor: 0, state: cannotLand ? "failed" : "unknown" };
		},

		refundIdCarriesMoney(refundId: string): boolean {
			return !isRefundAttemptId(refundId);
		},

		/** Matched on amount alone: Moyasar records no merchant reference on a refund. */
		async findRefund(
			providerOrderId: string,
			request: PaymentRefundLookupRequest,
		): Promise<PaymentRefundLookup> {
			if (!isMoyasarId(providerOrderId))
				return {
					status: "inconclusive",
					reason: "moyasar: the order ID is not a Moyasar invoice ID",
				};
			let payment: MoyasarPayment | undefined;
			let order: PaymentOrderState;
			try {
				({ payment, state: order } = await readInvoice(providerOrderId));
			} catch (error) {
				if (error instanceof PaymentProviderError && error.discrepancy) throw error;
				return {
					status: "inconclusive",
					reason: `moyasar: could not read invoice ${providerOrderId}: ${errors.describe(error)}`,
				};
			}
			if (payment?.status === "refunded") {
				if (payment.refunded !== request.amountMinor || payment.currency !== request.currency) {
					return {
						status: "inconclusive",
						reason: `moyasar: payment ${payment.id} was refunded ${payment.refunded} ${payment.currency}, not the requested amount`,
						order,
					};
				}
				const createdAt = moyasarOperationCreatedAt(payment.refunded_at);
				return {
					status: "found",
					operation: {
						id: moyasarRefundId(payment.id),
						kind: "refunded",
						amountMinor: payment.refunded,
						currency: request.currency,
						state: "succeeded",
						...(createdAt ? { createdAt } : {}),
					},
					order,
				};
			}
			if (payment && payment.refunded === 0 && canStillRefund(payment))
				return { status: "absent", order };
			return {
				status: "inconclusive",
				reason: `moyasar: invoice ${providerOrderId} has no refundable payment (${payment?.status ?? "none"})`,
				order,
			};
		},

		/** `metadata[...]` filters combine with AND (sandbox-verified). */
		async findCheckoutsByReference(
			orderReferenceId: string,
			_ctx?: ProviderContext,
			findOptions?: MoyasarFindCheckoutsOptions,
		): Promise<PaymentOrderState[]> {
			if (orderReferenceId.length === 0) return [];
			const requestKey = findOptions?.idempotencyKey;
			if (requestKey !== undefined && requestKey.length === 0) return [];
			const filter: Record<string, string> = { [MOYASAR_ORDER_REFERENCE_KEY]: orderReferenceId };
			if (requestKey !== undefined) filter[MOYASAR_REQUEST_KEY] = requestKey;
			const matches = (invoice: Pick<MoyasarInvoice, "metadata">): boolean =>
				invoice.metadata?.[MOYASAR_ORDER_REFERENCE_KEY] === orderReferenceId &&
				(requestKey === undefined || moyasarRequestKeyOf(invoice) === requestKey);
			const ids: string[] = [];
			let page: number | null = 1;
			for (let fetched = 0; page !== null && fetched < MAX_REFERENCE_PAGES; fetched++) {
				const response = await client.listInvoices({ page, metadata: filter });
				// Pages are read in order so a partial search never passes as complete.
				const continuation = moyasarNextPage(page, response.meta);
				if ("incomplete" in continuation) {
					throw errors.plain(`the invoice search is incomplete: ${continuation.incomplete}`);
				}
				for (const invoice of response.invoices) if (matches(invoice)) ids.push(invoice.id);
				page = continuation.next;
			}
			if (page !== null) {
				throw errors.plain(
					`more than ${MAX_REFERENCE_PAGES} pages of invoices carry the searched reference`,
				);
			}
			const states: PaymentOrderState[] = [];
			for (const id of [...new Set(ids)]) {
				const invoice = await getInvoice(id);
				if (!matches(invoice)) {
					throw errors.identity(`invoice ${id} no longer carries the searched reference`, invoice);
				}
				states.push(fromMoyasarInvoice(invoice));
			}
			return states;
		},

		// No `resolveWebhookTarget`: the shared secret authenticates the whole body.

		async verifyWebhook(req: WebhookRequest): Promise<PaymentVerifyWebhookResult> {
			const result = verifyMoyasarWebhook(req, { secret: webhookSecret, live: mode === "live" });
			if (!result.ok) return result;
			return {
				ok: true,
				payload: result.payload,
				deliveryId: result.deliveryId,
				eventType: result.eventType,
				...(result.handshake ? { handshake: { ...result.handshake } } : {}),
			};
		},

		handleWebhookHandshake(
			payload: Record<string, unknown>,
			ctx: ProviderContext,
			handshake?: Record<string, unknown>,
		) {
			return handleMoyasarWebhookHandshake(payload, {
				client,
				handshake: readMoyasarHandshakeCode(handshake),
				autoVerify,
				logger: ctx.logger,
			});
		},

		projectWebhookPayload(payload: Record<string, unknown>): Record<string, unknown> {
			return moyasarWebhookProjection(payload);
		},

		toCanonicalEvents(payload: Record<string, unknown>): PaymentWebhookEvent[] {
			return moyasarToCanonicalEvents(payload);
		},

		ensureWebhook(ensureOptions) {
			return ensureMoyasarWebhook({ ...ensureOptions, sharedSecret: webhookSecret, client });
		},
	};
}

export type { FromMoyasarInvoiceOptions } from "./adapter";
export {
	fromMoyasarInvoice,
	MOYASAR_LOCALE_KEY,
	MOYASAR_MERCHANT_METADATA_MAX_KEYS,
	MOYASAR_MINIMUM_AMOUNT_MINOR,
	MOYASAR_ORDER_REFERENCE_KEY,
	MOYASAR_PROVIDER_ID,
	MOYASAR_REQUEST_KEY,
	moyasarPaymentMethod,
	moyasarPaymentMoney,
	moyasarRefundId,
	moyasarRequestKeyOf,
	moyasarToCanonicalEvents,
	moyasarVoidId,
	sanitizeMoyasarWebhookPayload,
	scrubMoyasarRaw,
	toMoyasarInvoiceRequest,
} from "./adapter";
export type {
	MoyasarClientConfig,
	MoyasarListInvoicesQuery,
	MoyasarListPaymentsQuery,
} from "./client";
export { MOYASAR_DEFAULT_BASE_URL, MoyasarClient } from "./client";
export type { MoyasarInvoiceStatus, MoyasarPaymentStatus } from "./schemas";
export type {
	MoyasarAmountRequest,
	MoyasarCreateInvoiceRequest,
	MoyasarCreateWebhookRequest,
	MoyasarInvoice,
	MoyasarInvoiceList,
	MoyasarMetadata,
	MoyasarPaginationMeta,
	MoyasarPayment,
	MoyasarPaymentList,
	MoyasarPaymentSource,
	MoyasarWebhook,
	MoyasarWebhookList,
} from "./types";
export type {
	EnsureMoyasarWebhookOptions,
	EnsureMoyasarWebhookResult,
	MoyasarWebhookVerifyConfig,
} from "./webhook";
export {
	ensureMoyasarWebhook,
	handleMoyasarWebhookHandshake,
	MOYASAR_ORDER_WEBHOOK_EVENTS,
	MOYASAR_WEBHOOK_VERIFICATION_EVENT,
	moyasarSecretsEqual,
	readMoyasarHandshakeCode,
	verifyMoyasarWebhook,
} from "./webhook";
