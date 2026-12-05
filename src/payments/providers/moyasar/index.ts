import {
	identityRefusal,
	orderWideDiscrepancy,
	PaymentPluginError,
	PaymentProviderError,
	rejectedBeforeDispatch,
	withObservedOrder,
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
	scrubMoyasarDiagnostic,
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

/**
 * Currencies Moyasar can settle. SAR is the default; AED, BHD, KWD, QAR and USD are available only
 * to aggregation merchants who asked Moyasar to enable them (Visa and Mastercard only). Moyasar does
 * not list OMR. Note the test entity accepts any currency, so the sandbox cannot confirm what a live
 * account allows: opt in only to what Moyasar enabled.
 */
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
	/**
	 * `sk_test_…` or `sk_live_…`. Live secret keys only work from IP addresses allow-listed in the
	 * Moyasar dashboard: serverless hosts need a static egress IP.
	 */
	secretKey: string;
	/** The `shared_secret` of the account webhook (see `ensureWebhook`). */
	webhookSecret: string;
	/** `pk_test_…` / `pk_live_…`, same mode as `secretKey`. Unused by hosted checkout; kept for embedded flows. */
	publishableKey?: string;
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

/**
 * The Moyasar provider. The optional contract methods it always implements are declared present,
 * so `createPaymentClient` types `client.moyasar.voidPayment(…)` without `?.`.
 */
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
	/**
	 * False for a request's attempt ID (`<paymentId>:refund-attempt:<requestKey>`): no money ever
	 * lands under it, so an operator cannot name one as a command's refund.
	 */
	refundIdCarriesMoney(refundId: string): boolean;
	/**
	 * Registers this provider's webhook URL with its `webhookSecret`, idempotently. Deploy the webhook
	 * endpoint first: Moyasar sends the one verification event immediately and never retries it. A
	 * routine call never deletes a webhook; only a rotation (`recreate`) does, after its new webhook
	 * is verified (see `ensureMoyasarWebhook`).
	 */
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

// Moyasar documents only the prefix; the body is matched loosely so a format change cannot lock
// merchants out, while the prefix still decides the mode.
const SECRET_KEY_PATTERN = /^sk_(test|live)_[A-Za-z0-9_-]+$/;
const PUBLISHABLE_KEY_PATTERN = /^pk_(test|live)_[A-Za-z0-9_-]+$/;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_REFERENCE_PAGES = 5;

/** Same error as `tap()`'s, so a misconfigured provider fails the same way whichever it is. */
function invalidOption(message: string): PaymentPluginError {
	return new PaymentPluginError("PROVIDER_NOT_CONFIGURED", `moyasar: ${message}`);
}

function validateOptions(options: MoyasarOptions): {
	mode: "test" | "live";
	currencies: readonly MoyasarCurrency[];
	methods: readonly MoyasarMethod[];
} {
	if (typeof options !== "object" || options === null) throw invalidOption("options are required");
	const secret = typeof options.secretKey === "string" ? options.secretKey : "";
	const mode = SECRET_KEY_PATTERN.exec(secret)?.[1];
	if (mode !== "test" && mode !== "live") {
		throw invalidOption("secretKey must be a Moyasar secret key (sk_test_… or sk_live_…)");
	}
	if (typeof options.webhookSecret !== "string" || options.webhookSecret.trim().length === 0) {
		throw invalidOption("webhookSecret is required");
	}
	if (options.webhookSecret === options.secretKey) {
		throw invalidOption("webhookSecret must not be the API secret key");
	}
	if (options.publishableKey !== undefined) {
		const publishableMode = PUBLISHABLE_KEY_PATTERN.exec(options.publishableKey)?.[1];
		if (!publishableMode)
			throw invalidOption("publishableKey must look like pk_test_… or pk_live_…");
		if (publishableMode !== mode) {
			throw invalidOption("publishableKey and secretKey must both be test or both be live keys");
		}
	}
	if (options.baseUrl !== undefined && !isAbsoluteUrl(options.baseUrl)) {
		throw invalidOption("baseUrl must be an absolute HTTP(S) URL");
	}
	if (options.fetch !== undefined && typeof options.fetch !== "function") {
		throw invalidOption("fetch must be a function");
	}
	if (
		options.timeoutMs !== undefined &&
		(!Number.isInteger(options.timeoutMs) ||
			options.timeoutMs <= 0 ||
			options.timeoutMs > MAX_TIMER_MS)
	) {
		throw invalidOption("timeoutMs must be a positive integer number of milliseconds");
	}
	if (options.autoVerifyWebhooks !== undefined && typeof options.autoVerifyWebhooks !== "boolean") {
		throw invalidOption("autoVerifyWebhooks must be a boolean");
	}
	const currencies = options.currencies ?? ["SAR"];
	if (
		!Array.isArray(currencies) ||
		currencies.length === 0 ||
		!currencies.every((currency) => isOneOf(currency, MOYASAR_CURRENCIES)) ||
		new Set(currencies).size !== currencies.length
	) {
		throw invalidOption(`currencies must be distinct values from ${MOYASAR_CURRENCIES.join(", ")}`);
	}
	const methods = options.methods ?? MOYASAR_METHODS;
	if (
		!Array.isArray(methods) ||
		methods.length === 0 ||
		!methods.every((method) => isOneOf(method, MOYASAR_METHODS)) ||
		new Set(methods).size !== methods.length
	) {
		throw invalidOption(`methods must be distinct values from ${MOYASAR_METHODS.join(", ")}`);
	}
	return { mode, currencies: [...currencies], methods: [...methods] };
}

function rejected(
	code: ConstructorParameters<typeof PaymentPluginError>[0],
	message: string,
	cause?: unknown,
): PaymentPluginError {
	return new PaymentPluginError(code, `moyasar: ${message}`, cause, { rejected: true });
}

/**
 * A preflight refusal carrying the invoice the preflight read (round 14, decision 1): the refusal
 * itself is the `PaymentPluginError` the engine answers with, and its cause carries the checked
 * invoice as `order`, so the engine books what the invoice shows (a dashboard refund that made this
 * request impossible) in the same write that releases the unused reservation.
 */
function refused(
	code: ConstructorParameters<typeof PaymentPluginError>[0],
	message: string,
	order: PaymentOrderState,
): PaymentPluginError {
	return rejected(
		code,
		message,
		new PaymentProviderError(MOYASAR_PROVIDER_ID, `moyasar: ${message}`, { rejected: true, order }),
	);
}

/** A rejected 400 whose message says the payment is already in `state` (matched on code and status). */
function refusedAsAlready(error: unknown, state: string): error is PaymentProviderError {
	return (
		error instanceof PaymentProviderError &&
		error.rejected &&
		error.status === 400 &&
		(error.providerCode === "invalid_request" || error.providerCode === "invalid_request_error") &&
		error.reportsAlready([state])
	);
}

/**
 * A response that is not the object asked for: an identity refusal (`identityRefusal`, round 18), so
 * a refund read refused this way is `foreign` to the operator's `verify-refunds`. The body is the
 * diagnostic copy (`scrubMoyasarDiagnostic`): the merchant's order reference in `gcc_order_reference`
 * can be a private URL, and an error travels to logs and merchant code.
 */
function identityError(message: string, body: unknown): PaymentProviderError {
	return identityRefusal(MOYASAR_PROVIDER_ID, `moyasar: ${scrubDiagnosticText(message)}`, {
		body: scrubMoyasarDiagnostic(body),
	});
}

/**
 * Proves a payment read back after a mutation (its response, or a recovery GET) is the payment the
 * mutation targeted: same ID, same invoice when Moyasar reports one, same amount, currency and
 * source (`sourceContradicts`).
 * Without it, a recovery could accept another payment's refund or void as this request's outcome.
 */
function assertSamePayment(
	current: MoyasarPayment,
	expected: MoyasarPayment,
	invoiceId: string,
	what: string,
	/** The invoice the preflight read: every refusal carries it (round 16, adapter important 9). */
	preflight: PaymentOrderState,
	/** Whether a different source is refused too (the refund recovery reads it as unknown instead). */
	checks: { source: boolean } = { source: true },
): void {
	const refuse = (message: string, body: unknown): never => {
		throw withObservedOrder(MOYASAR_PROVIDER_ID, identityError(message, body), preflight);
	};
	// Another payment's record is never copied, not even into the refusal (round 16).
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

/**
 * Refuses an order ID that cannot name a Moyasar invoice (a UUID) before any request (round 16,
 * engine nit): the ID never reaches a URL path, and is never quoted.
 */
function assertInvoiceId(providerOrderId: string): void {
	if (!isMoyasarId(providerOrderId))
		throw rejected("INVALID_RESOURCE_ID", "the order ID is not a Moyasar invoice ID");
}

/** Provably refused, or throttled: neither applied the mutation, and a re-read would not help. */
function isRefusedOrThrottled(error: unknown): boolean {
	return error instanceof PaymentProviderError && (error.rejected || error.rateLimited);
}

const REFUND_ATTEMPT_SEPARATOR = ":refund-attempt:";

/**
 * The native ID of one refund request's outcome when it is not the payment's refund: failed or
 * unknown. It is unique to the request (`PaymentRefundArgs.idempotencyKey`), so it never names the
 * success (`<paymentId>:refund`) or another request's attempt.
 */
function moyasarRefundAttemptId(paymentId: string, requestKey: string): string {
	return `${paymentId}${REFUND_ATTEMPT_SEPARATOR}${requestKey}`;
}

/** The request key an attempt ID of this payment names, or undefined when it is not one. */
function refundAttemptKey(paymentId: string, refundId: string): string | undefined {
	const prefix = `${paymentId}${REFUND_ATTEMPT_SEPARATOR}`;
	return refundId.startsWith(prefix) && refundId.length > prefix.length
		? refundId.slice(prefix.length)
		: undefined;
}

/** Whether a refund ID is any payment's attempt ID. Moyasar payment IDs are UUIDs, with no `:`. */
function isRefundAttemptId(refundId: string): boolean {
	const at = refundId.indexOf(REFUND_ATTEMPT_SEPARATOR);
	return at > 0 && refundId.length > at + REFUND_ATTEMPT_SEPARATOR.length;
}

/**
 * Whether a payment read back after a mutation names another payment source than the payment the
 * mutation was dispatched against. A payment's source never changes, so a different known source
 * is another version of the record (or another record), never evidence about the mutation. A read
 * that omits the source says nothing either way.
 */
function sourceContradicts(current: MoyasarPayment, expected: MoyasarPayment): boolean {
	const type = current.source?.type;
	return type !== undefined && type !== expected.source?.type;
}

/**
 * How far along its life a payment status is (round 16): 0 for an attempt that moved no money,
 * 1 authorized, 2 paid or captured, 3 reversed (refunded or voided). A read at a later stage is a
 * fresher copy of the same payment; a read at an earlier stage lags it.
 */
function paymentStage(status: string): number {
	if (status === "refunded" || status === "voided") return 3;
	if (status === "paid" || status === "captured") return 2;
	if (status === "authorized") return 1;
	return 0;
}

/** A typed money discrepancy (`PaymentProviderError.discrepancy`): stronger than any fallback. */
function isTypedDiscrepancy(error: unknown): error is PaymentProviderError {
	return error instanceof PaymentProviderError && error.discrepancy;
}

/** A payment that can still take its one refund: paid or captured, and not a SADAD bill. */
function canStillRefund(payment: MoyasarPayment): boolean {
	return (
		(payment.status === "paid" || payment.status === "captured") &&
		isRefundableSource(payment.source)
	);
}

/**
 * Affirmative evidence that a refund of `payment` did not happen and never will, with nothing
 * refunded: the payment is voided, or it is a SADAD bill. A void is terminal and Moyasar refuses to
 * void a refunded payment, so a lost refund request cannot have landed before it or land after it.
 * A SADAD bill can never take a refund, and a payment's source never changes between versions.
 * Moyasar has no refund object, so there is no explicit failed refund to read. A refund's own
 * recovery never relies on the SADAD rule: the refund went to a payment known not to be a SADAD
 * bill, so a read naming one contradicts it (`sourceContradicts`) and leaves the outcome unknown.
 *
 * Every other snapshot that cannot take a refund proves nothing. A read can lag the payment's own
 * history: an `authorized` snapshot with nothing captured, for a payment already seen paid or
 * captured, is an older version, not a reversal, and the refund may still land on the real one.
 */
function refundCannotLand(payment: MoyasarPayment): boolean {
	if (payment.refunded !== 0) return false;
	return payment.status === "voided" || !isRefundableSource(payment.source);
}

/**
 * `refundCannotLand` for a request's named attempt (`<paymentId>:refund-attempt:<key>`): only a
 * verified terminal void with nothing refunded. This provider dispatches a refund only after its
 * SADAD precheck, so the payment an attempt names was not a SADAD bill when the request went out. A
 * later read naming a SADAD source contradicts that (`sourceContradicts`): it is another version of
 * the record, not evidence that the refund failed, and leaves the attempt unresolved. A voided read
 * naming a SADAD source is the same contradiction, since SADAD payments cannot be voided either.
 */
function attemptCannotLand(payment: MoyasarPayment): boolean {
	return (
		payment.refunded === 0 && payment.status === "voided" && isRefundableSource(payment.source)
	);
}

/** Pre-dispatch refund amount checks: they need no invoice read, so a bad amount costs no request. */
function refundAmountOrReject(
	args: PaymentRefundArgs,
	currencies: readonly MoyasarCurrency[],
): number {
	let amountMinor: number;
	try {
		amountMinor = parseAmount(args.totalAmount);
	} catch (cause) {
		// The parser's error quotes the refused value: only its code goes on (review round 12, important 1).
		throw rejected(
			"INVALID_AMOUNT",
			`refund amount is invalid: ${amountParseReason(cause)}`,
			amountParseCause(cause),
		);
	}
	if (!isOneOf(args.totalAmount.currency, currencies)) {
		throw rejected("INVALID_AMOUNT", `refund currency ${args.totalAmount.currency} is not enabled`);
	}
	if (amountMinor <= 0) throw rejected("INVALID_AMOUNT", "refund amount must be positive");
	// Sandbox-verified: Moyasar refuses a refund below 100 minor units with a validation error.
	if (amountMinor < MOYASAR_MINIMUM_AMOUNT_MINOR) {
		throw rejected(
			"AMOUNT_BELOW_MINIMUM",
			`refunds need at least ${MOYASAR_MINIMUM_AMOUNT_MINOR} minor units`,
		);
	}
	return amountMinor;
}

/**
 * The earliest of several deadlines, as ISO 8601 UTC; undefined when none is readable. A deadline
 * one source omits (Moyasar answers `expired_at: null` when it records none) never drops another.
 */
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
 * Moyasar provider for the GCC payments engine.
 *
 * - Checkout is a hosted **invoice**; `providerOrderId` is the invoice ID. Money moves on the
 *   invoice's paid payment, reported as `providerPaymentId`.
 * - One refund per payment (`multipleRefunds: false`); its synthetic ID is `<paymentId>:refund`,
 *   used for the success only. A failed or unknown request is `<paymentId>:refund-attempt:<key>`.
 * - Void reverses a paid payment before settlement; cancel makes an unpaid invoice unpayable.
 * - Webhooks are account-level and verified by the shared secret; see `ensureWebhook`.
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
		if (invoice.id !== invoiceId) throw identityError("fetched invoice identity mismatch", invoice);
		return invoice;
	}

	/**
	 * The invoice with its settled payment. The full mapping runs first: it proves the payment
	 * belongs to this invoice and that every attempt has a known, consistent state.
	 */
	async function readInvoice(
		invoiceId: string,
	): Promise<{ invoice: MoyasarInvoice; state: PaymentOrderState; payment?: MoyasarPayment }> {
		const invoice = await getInvoice(invoiceId);
		const state = fromMoyasarInvoice(invoice);
		const payment = selectSettledPayment(invoice);
		return { invoice, state, ...(payment ? { payment } : {}) };
	}

	/**
	 * The order as a mutation's recovery found it (round 15, engine blocker 1 and adapter blocker 1;
	 * round 16, blocker 1 and important 7): after an uncertain refund or void, the payment read back
	 * (`current`) may show what settled the request (a dashboard void, a refund of another amount).
	 * The invoice is read again and mapped like `fetchOrder`, so that money travels with the answer.
	 *
	 * Before any copy is joined or preferred, every positive gross capture the reads support is compared
	 * (round 23, adapter blocker 1): the read against the preflight's copy exactly as a direct reply is
	 * (`preflightComparison`), then against the fresh invoice's copies. Two that differ are a capture
	 * conflict whose order carries the smaller capture with the refund or void the copies show
	 * (`provenCopy`), so a lost reply never turns the larger claim into booked money.
	 *
	 * The two reads share no snapshot, so they can disagree. When the invoice's copy of the payment
	 * agrees with `current`, or is further along than it in every money figure (`paymentAdvanced`:
	 * read later, it saw the payment move on), the invoice stands, complete. Otherwise (behind
	 * `current`, or contradicting it: still paid while the payment read shows it refunded or voided,
	 * less captured or refunded, another final state) neither read replaces the other: the invoice is
	 * mapped with the two copies joined (`joinedPayment`, round 17: every figure either read
	 * established, the larger capture and the larger refund), and the observation is a `"gap"` naming
	 * the disagreement, so the engine reads again before it trusts the balance.
	 *
	 * When the invoice cannot be read again, the payment's own fact still travels: the invoice read
	 * before the request with `current` in place, marked `"scope"` (the invoice's other payments come
	 * from the earlier read). When even that cannot be mapped, the earlier read, marked a `"gap"`: the
	 * payment's change is not in it. A fresh invoice that no longer lists the payment is evidence too
	 * (round 17, adapter blocker 1): the payment is joined to it, so a second settled payment it shows
	 * raises the ordinary multi-payment discrepancy naming both, and otherwise the joined invoice is a
	 * `"gap"`. A read whose money does not add up (a typed discrepancy, from the fresh invoice or from
	 * either patched copy) is stronger than any of these: it is thrown with its evidence, carrying the
	 * fallback order as `order`.
	 */
	async function recoveredOrder(
		invoiceId: string,
		before: { invoice: MoyasarInvoice; state: PaymentOrderState },
		read: MoyasarPayment,
		ctx: ProviderContext,
	): Promise<PaymentOrderState> {
		// The gross capture the read before the request proved (round 20, adapter blocker 4), taken by a
		// void whose raw capture is the ambiguous zero; a positive capture that disagrees with it is a
		// conflict, thrown with both observations (round 21, adapter blocker 2: `voidObservation`).
		const current = voidObservation(before, read);
		// The direct reply's comparison first (round 23, adapter blocker 1): a lost reply must not change
		// the answer. A positive capture the read shows beside another the preflight proved is the
		// conflict the same body would raise as a reply, thrown before any copy is joined or preferred.
		// It compares the read as Moyasar sent it (round 26, adapter blocker 4): `current` is a join for
		// mapping, never a copy a conflict is built from.
		preflightComparison(before, read);
		const replaced = (invoice: MoyasarInvoice): MoyasarInvoice => withPaymentIn(invoice, current);
		/** The preflight invoice with `current` in place (`"scope"`), or the preflight alone (`"gap"`). */
		const fallback = (): PaymentOrderState => {
			try {
				return {
					// The preflight's status vouches only for the copies that read contained (round 28,
					// adapter blocker 2): the payment read again is mapped on its own record, with the capture
					// the preflight's copy proved (`voidObservation`) when it proved one.
					...fromPlaced(before.invoice, replaced(before.invoice)),
					incomplete: `payment ${current.id} was read again on its own; the invoice's other payments come from the read before the request`,
					incompleteKind: "scope",
				};
			} catch (error) {
				if (isTypedDiscrepancy(error))
					throw withObservedOrder(MOYASAR_PROVIDER_ID, error, {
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
			if (isTypedDiscrepancy(error))
				throw withObservedOrder(MOYASAR_PROVIDER_ID, error, fallback());
			ctx.logger.warn(
				scrubDiagnosticText(
					`moyasar: reading invoice ${invoiceId} again after a recovery failed: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
			return fallback();
		}
		const copies = (fresh.payments ?? []).filter((payment) => payment.id === current.id);
		// Every copy as its source sent it, each with its source label (round 26, adapter blocker 4): the
		// payment's own record (a zero-raw void supports no capture on its own), every copy the fresh
		// invoice shows, and the preflight invoice's copy with the capture it proved. Frozen clones: no
		// copy is rewritten with another's data, and none is dropped because a derived value repeats its
		// amount. Two positive captures that differ are a capture conflict; the fresh invoice travels with
		// the smaller capture and only a reversal a copy itself shows of it (`provenCopy`), while every
		// copy, the record's own reversal included, stays in the conflict's evidence.
		const prior = (before.invoice.payments ?? []).find((payment) => payment.id === current.id);
		const priorCapture = prior ? preflightCapture(before.invoice, prior) : 0;
		const detailCopy = captureCopy(read, "detail");
		// The preflight invoice's copy under the preflight invoice's own status (round 27): the capture it
		// supports is its own, the same amount `preflightCapture` proved for it.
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
		// An invoice that went back to an earlier status than the preflight saw (paid, then initiated)
		// is a gap on every answer this recovery would give as complete (round 20; round 21, adapter
		// important 3: also when the payment's copies already agree with the capture the preflight
		// proved), so the engine reads again before it trusts the balance.
		const regressed = invoiceRegressed(before.invoice.status, fresh.status);
		const unlessRegressed = (order: PaymentOrderState): PaymentOrderState =>
			regressed && order.incompleteKind !== "gap"
				? {
						...order,
						incomplete: `invoice ${invoiceId} read again shows ${fresh.status}, an earlier status than the ${before.invoice.status} the read before the request saw; payment ${current.id} keeps the capture that read proved`,
						incompleteKind: "gap",
					}
				: order;
		// The later copies agree with the payment's own read but lost the capture the preflight proved
		// (round 20, adapter blocker 4): the fresh invoice is mapped with the void carrying it.
		if (
			current !== read &&
			copies.length > 0 &&
			copies.every((copy) => !paymentChanged(copy, read) || paymentAdvanced(copy, read, fresh))
		) {
			try {
				return unlessRegressed(fromPlaced(fresh, { ...fresh, payments: replaced(fresh).payments }));
			} catch (error) {
				if (isTypedDiscrepancy(error))
					throw withObservedOrder(MOYASAR_PROVIDER_ID, error, fallback());
				return fallback();
			}
		}
		if (copies.length === 0) {
			ctx.logger.warn(
				`moyasar: invoice ${invoiceId} read again no longer lists payment ${current.id}`,
			);
			// Both reads are attributable to this invoice (round 17, adapter blocker 1): the payment is
			// joined to the fresh invoice, so a second settled payment there raises the multi-payment
			// discrepancy with both payments' money, never the payment alone as a scoped read.
			try {
				return {
					...fromPlaced(fresh, { ...fresh, payments: [current, ...(fresh.payments ?? [])] }),
					incomplete: `the invoice read again no longer lists payment ${current.id}, which its own read shows ${current.status}: the two reads are joined`,
					incompleteKind: "gap",
				};
			} catch (error) {
				if (isTypedDiscrepancy(error))
					throw withObservedOrder(MOYASAR_PROVIDER_ID, error, fallback());
				return fallback();
			}
		}
		// The invoice was read after the payment: a copy that agrees in amount, currency and canonical
		// money, or that moved further on in every money figure, stands (round 18, adapter blocker 1:
		// the equality check compares the payment amount and the canonical money, never only the raw
		// status and fields).
		if (
			copies.every(
				(copy) => !paymentChanged(copy, current) || paymentAdvanced(copy, current, fresh),
			)
		)
			return unlessRegressed(freshState);
		const [copy] = copies;
		/** The disagreement, logged once the recovery knows whether it joins the reads (round 24, N13-5). */
		const disagrees = `moyasar: invoice ${invoiceId} read again shows payment ${current.id} as ${copy?.status}, which disagrees with its own read (${current.status})`;
		/**
		 * The fresh invoice with `payment` in place (the payment's own read, or the copy that established
		 * the larger gross capture), marked a gap.
		 */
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
		// Copies that cannot be one payment (another amount or currency, a gross capture that changed
		// beside a void, a purchase beside a manual capture of another amount): neither read is joined
		// into the other. A typed discrepancy carries both observations as evidence, and the fresh
		// invoice travels as its order with the payment's own read in place (round 18, adapter blocker
		// 1). When the two only disagree on how the payment was charged, the error keeps both gross
		// captures (`PaymentProviderError.captures`) and the order travels with the copy whose capture is
		// smaller (round 20, engine blocker 1 and adapter important 5): that capture is the one every
		// copy proves, and the engine holds the difference disputed instead of booking it.
		const conflicting = copies.find(
			(candidate) => joinedPayment(current, candidate, fresh) === undefined,
		);
		if (conflicting !== undefined) {
			const why = `the invoice read again and the payment's own read show payment ${current.id} with money that cannot be one payment (${conflictReason(current, conflicting)})`;
			ctx.logger.warn(
				`${disagrees}; the reads cannot be one payment, so a typed conflict carries both`,
			);
			// Each copy's gross capture on its own source's evidence (round 22, adapter important 2): the
			// payment's read with the capture the preflight proved (`voidObservation`) or on its own
			// record, and the fresh invoice's copy with that invoice's status. The order carries the
			// smaller capture and a reversal of no more than it (`provenCopy`); both amounts stay in the
			// conflict's evidence.
			// Round 26 (adapter blocker 4): the copies as their sources sent them, the preflight invoice's
			// included, never the joined `current`.
			const observed: CaptureCopy[] = [
				detailCopy,
				captureCopy(conflicting, "invoice", { invoice: fresh }),
				...preflightCopies,
			];
			throw withObservedOrder(
				MOYASAR_PROVIDER_ID,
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
			if (isTypedDiscrepancy(error))
				throw withObservedOrder(MOYASAR_PROVIDER_ID, error, fallback());
			return fallback();
		}
	}

	/**
	 * The payment's own read joined with the invoice's disagreeing copy of it (round 17, adapter
	 * blocker 2 and residual 5; round 18, adapter blocker 1): the positive money each establishes is
	 * kept, never traded for the other's. Compared in canonical money (`moyasarPaymentMoney`), so an
	 * implicit purchase capture (`paid` with a raw `captured` of zero is the whole amount) counts as
	 * much as an explicit one: the larger canonical capture, the larger refund, and the later stage's
	 * status, with their timestamps. A void carries the gross capture the other copy established, a
	 * purchase's whole amount included (round 19, adapter blocker 3); an authorized payment
	 * establishes none. Copies of one stage with different statuses (paid and captured) and the same
	 * canonical capture leave the payment's own read as it is. Undefined when the copies cannot be one
	 * payment (`conflictReason`): another amount or currency, money either copy cannot map, two
	 * different reversals, a void beside a gross capture the other copy contradicts, or a purchase
	 * beside a manual capture of another amount (`chargedDifferently`, round 19, adapter blocker 4).
	 */
	function joinedPayment(
		current: MoyasarPayment,
		copy: MoyasarPayment,
		/** The invoice read `copy` came from: its status applies to that copy alone (round 29). */
		copyInvoice: MoyasarInvoice,
	): MoyasarPayment | undefined {
		if (conflictReason(current, copy) !== undefined) return undefined;
		if (current.status === "voided" || copy.status === "voided") {
			// A void beside a consistent capture: the void is the later stage, and it keeps the gross
			// capture either copy established, explicitly or as a purchase's whole amount (round 19,
			// adapter blocker 3: a paid purchase read before a void stays captured, whatever the invoice
			// status beside the void). An authorized payment establishes no capture, so its void
			// carries none. Round 29 (adapter blocker 2): each copy's capture under its own source's
			// context only (`ownCapture`): the invoice's copy under that invoice's status when the invoice
			// contained it (a voided purchase the invoice records keeps its amount), the payment's own
			// read on its record alone. The join carries that capture explicitly and is mapped on its own
			// (`fromPlaced`), so no status is borrowed for the joined record.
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
		// The joined status keeps the larger canonical capture: a `paid` purchase's capture is its
		// amount, so a later stage that reports a raw capture keeps the purchase's when it is larger.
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

	/**
	 * The canonical gross capture the invoice read before a mutation proved for `payment`'s ID (round
	 * 20, adapter blocker 4): a paid purchase's amount, or an explicit capture. 0 when the preflight did
	 * not list the payment, listed it authorized or otherwise uncaptured, or its money cannot be read.
	 */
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

	/**
	 * Throws the capture conflict among `copies` (rounds 20 to 23): a typed discrepancy whose
	 * `captures` keep every copy's supported gross capture (`moyasarConflictingReads`), carrying the
	 * order `withCopy` builds around `provenCopy` (the smallest supported capture and the reversal the
	 * copies show), marked a gap. When that order cannot be mapped, `fallback` travels instead.
	 */
	function throwCaptureConflict(
		why: string,
		copies: ReadonlyArray<CaptureCopy>,
		withCopy: (copy: MoyasarPayment | undefined) => MoyasarInvoice,
		fallback: () => PaymentOrderState,
		/** The invoice read `withCopy` builds on: its status vouches only for its own copies (round 28). */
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
		throw withObservedOrder(MOYASAR_PROVIDER_ID, conflictingCopies(why, copies), order);
	}

	/**
	 * The positive-capture comparison a mutation's direct reply and its recovery read share (round 22,
	 * adapter blocker 2; round 23, adapter blocker 1): `observation` (a refund reply, a void reply joined
	 * with the capture the preflight proved by `voidObservation`, which can only equal it, or the payment
	 * read back after a lost reply exactly as Moyasar sent it) against the preflight's copy of the
	 * payment. Each side's capture comes from that side alone (round 27, adapter blocker 4): the
	 * observation is the payment's own record, read without any invoice, so a raw zero-capture void
	 * supports no capture and is compared with nothing. Moyasar captures a payment once, so two positive gross
	 * captures that differ cannot both be true: they are a capture conflict, thrown with both and the
	 * preflight invoice carrying `provenCopy` (the smaller capture, with the refund or void the reply
	 * shows), marked a gap. Answers both captures otherwise.
	 */
	function preflightComparison(
		before: { invoice: MoyasarInvoice; state: PaymentOrderState },
		observation: MoyasarPayment,
	): { prior: number; proven: number } {
		const prior = preflightCapture(before.invoice, observation);
		// The reply's (or the payment record's) own capture, from that record alone (round 27, adapter
		// blocker 4): never under the preflight invoice's status. A zero-raw void proves a reversal and no
		// gross capture on its own, so it is compared with nothing; the join that maps it
		// (`voidObservation`) is not a copy.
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

	/**
	 * `invoice`, read as `source` with payments put in place, mapped (round 28, adapter blocker 2; round
	 * 29, adapter blocker 2): `source`'s status applies only to the copies that read contained, exactly
	 * as it contained them (`moyasarInvoiceStatusFor`), so it never lends a copy put in place a capture
	 * its own sources did not establish. Every provider path that maps an invoice with a copy put in
	 * place or joined goes through here: the recovery's normal and missing-copy joins, a conflict's or
	 * discrepancy's attachment, the preflight fallback, a reply's order and the disputed-capture refresh.
	 */
	function fromPlaced(source: MoyasarInvoice, invoice: MoyasarInvoice): PaymentOrderState {
		return fromMoyasarInvoice(invoice, { source });
	}

	/** `invoice` with `payment` in place of its copy of the same ID. */
	function withPaymentIn(invoice: MoyasarInvoice, payment: MoyasarPayment): MoyasarInvoice {
		return {
			...invoice,
			payments: (invoice.payments ?? []).map((candidate) =>
				candidate.id === payment.id ? payment : candidate,
			),
		};
	}

	/**
	 * The order a validated mutation reply proves (round 22, adapter blocker 2): when the reply shows
	 * another gross capture than the preflight's copy of the payment (another actor captured before the
	 * void executed), the preflight invoice with the reply in place, marked `"scope"` (the invoice's
	 * other payments come from the preflight). The proven capture and the reversal then land in the
	 * same write as the command's outcome, with no further GET. Otherwise the preflight read, unchanged.
	 * Two positive captures that disagree are a conflict (`preflightComparison`, which a recovery read
	 * goes through too), thrown with both and the preflight carrying the smaller (`provenCopy`); a reply
	 * that cannot be mapped beside the preflight is a gap.
	 */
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
			if (isTypedDiscrepancy(error)) throw withObservedOrder(MOYASAR_PROVIDER_ID, error, gap);
			return gap;
		}
	}

	/**
	 * The invoice read beside each disputed capture's own record (round 21, adapter blocker 1 and the
	 * Neon review's important 1): for every payment `disputed` names that the invoice lists, the
	 * payment is read on its own (`GET /v1/payments/:id`). Its identity is checked against the invoice's
	 * copy (same ID, invoice, amount, currency and source). Each source's money is taken on its own
	 * evidence (round 22, adapter important 1: `ownCapture`): the invoice's copy with the invoice's
	 * status, the payment's record alone, so a void whose raw capture is zero proves its reversal but no
	 * gross capture.
	 *
	 * - Both copies agree on every money figure (gross capture, refunded, voided) and both establish the
	 *   capture: the payment is reported in `corroboratedCaptures`.
	 * - Two established gross captures differ: both copies are thrown as a capture conflict whose order
	 *   carries the smaller capture and a reversal of no more than it (`provenCopy`).
	 * - Only the payment's own record establishes a positive capture, which the invoice's mapping lacks
	 *   (round 23, adapter blocker 2: a zero-raw void on an invoice not marked paid), and the reversals
	 *   agree: the record stands in the invoice, so its explicit capture and its reversal keep their
	 *   native IDs, and the snapshot is a gap with no corroboration. This is decided before the
	 *   reversal amounts are compared, which would otherwise pass the invoice's mapping as complete.
	 * - The captures agree (or one source establishes none) but a refund or void differs (round 22,
	 *   adapter blocker 1: a refund made between the two GETs): the copies are joined (`joinedPayment`),
	 *   so the reversal is booked under its stable ID, and the snapshot is a gap with no corroboration.
	 *   A capture block never clears on a read that omitted money the other source shows. Copies that
	 *   cannot be one payment are a typed discrepancy carrying both.
	 * - Everything both sources establish agrees, but the payment's record establishes no capture (a
	 *   zero-raw void beside the invoice's capture, which the order already carries): neither a
	 *   corroboration nor a gap.
	 *
	 * A payment read that fails marks the snapshot a gap, so the pass is not complete and the dispute
	 * stands. The engine clears a dispute only when the corroborated amount is the proven one; two
	 * sources agreeing on more still wait for an operator.
	 */
	async function corroborateCaptures(
		invoiceId: string,
		invoice: MoyasarInvoice,
		state: PaymentOrderState,
		disputed: ReadonlySet<string>,
		ctx: ProviderContext,
	): Promise<PaymentOrderState> {
		const corroborated: string[] = [];
		const unread: string[] = [];
		/** Disputed payments whose copies were joined, and why. */
		const joined = new Map<string, MoyasarPayment>();
		const disagreements: string[] = [];
		/** The invoice with every joined copy, and `attached` (one conflict's copy) in place. */
		const withCopies = (attached?: MoyasarPayment): MoyasarInvoice => ({
			...invoice,
			payments: (invoice.payments ?? []).map((payment) =>
				payment.id === attached?.id ? attached : (joined.get(payment.id) ?? payment),
			),
		});
		/** A conflict between the two copies; `attached` (when given) is the copy its order carries. */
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
						`moyasar: reading disputed payment ${id} of invoice ${invoiceId} failed: ${error instanceof Error ? error.message : String(error)}`,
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
				// Only the payment's own record supports a capture (round 23, adapter blocker 2): the
				// invoice's copy is a zero-raw void its invoice does not mark paid, so its mapping drops the
				// capture. Decided before the reversal amounts are compared, whatever they show (round 24,
				// adapter blocker 3): the record's explicit capture and its reversal stand under their
				// native IDs, the read is a gap, and it corroborates nothing.
				const kept = `payment ${id} of invoice ${invoiceId} reports a gross capture of ${detailMinor} only on its own record (${detail.status}); the invoice's copy (${copy.status}) supports none: the record's capture is kept`;
				if (own.refundedMinor !== listed.refundedMinor || own.voidedMinor !== listed.voidedMinor)
					// The two reversals differ too (a partial capture voided for 500 on the record, a release
					// of the whole 1,000 on the invoice): a typed discrepancy keeps both reversal observations
					// as evidence and leaves the dispute open, while its order carries the only supported
					// capture and the record's reversal of it (`provenCopy`). No capture range: one source
					// supports a capture.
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
				// The joined copies do not add up beside the invoice: a typed discrepancy carries the
				// invoice as it was read, marked a gap; anything else leaves the invoice as read.
				const gap = {
					...state,
					incomplete: disagreements.join("; "),
					incompleteKind: "gap" as const,
				};
				if (isTypedDiscrepancy(error)) throw withObservedOrder(MOYASAR_PROVIDER_ID, error, gap);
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

	/**
	 * A void read as one observation (round 21, adapter blocker 2 and important 1). A void's raw capture
	 * of zero is ambiguous (Moyasar records voids that way): it takes the gross capture the read before
	 * the request proved (`preflightCapture`, round 20), so the reversal carries what was captured. A
	 * positive raw capture is evidence: when it disagrees with a positive preflight capture, neither
	 * overwrites the other. Both observations are thrown as a capture conflict
	 * (`moyasarConflictingReads`), and the order that travels with it is the preflight invoice with the
	 * copy whose capture is smaller, marked a gap. Any other read is returned as it is.
	 */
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

	/**
	 * Whether an invoice read again shows an earlier lifecycle status than the read before the request
	 * (round 20): a `paid` invoice back at `initiated`. Moyasar moves an invoice forward only.
	 */
	function invoiceRegressed(earlier: string, later: string): boolean {
		const stage = (status: string) => (status === "paid" ? 2 : status === "initiated" ? 1 : 0);
		return stage(later) > 0 && stage(later) < stage(earlier);
	}

	/**
	 * When two reads of one payment show it charged in incompatible ways (round 19, adapter blocker
	 * 4): one a purchase (`paid`, its whole amount captured) and the other a manual capture
	 * (`captured`) of another amount. Answers the copy whose gross capture is larger; the order that
	 * travels with the discrepancy keeps the other, smaller one (round 20); undefined when the reads
	 * are compatible.
	 */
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

	/**
	 * Why two reads of one payment cannot describe one payment (round 18, adapter blocker 1), or
	 * undefined: another payment amount or currency; money either copy cannot map; a purchase beside a
	 * manual capture of another amount (round 19); two reversals
	 * (refunded and voided) that contradict each other; or a void whose explicit gross capture
	 * (`captured`) differs from the capture the other copy established (an explicit capture, or a
	 * purchase's whole amount), or that reports none while the other copy captured explicitly.
	 */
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

	/**
	 * Whether a payment read back after a mutation differs from the one read before it (round 18,
	 * adapter blocker 1): in its status, payment amount or currency, raw money fields, or canonical
	 * money (`moyasarPaymentMoney`; money either copy cannot map counts as a difference).
	 */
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

	/**
	 * Whether `later` is strictly further along than `earlier` in every money figure (rounds 16 to
	 * 18): the same payment amount and currency, at least as much captured and refunded in canonical
	 * money (`moyasarPaymentMoney`: a capture never shrinks), and either a later stage of the
	 * payment's life (`paymentStage`: unsettled, authorized, paid, reversed) or, within the same
	 * status, more refunded on the same capture (a further partial refund). A smaller capture beside a
	 * later stage is a contradiction, not progress (round 17, adapter blocker 2). A void releases the
	 * capture, but its explicit gross capture must stay what the earlier copy established (round 18,
	 * adapter blocker 1: `conflictReason`): a void reporting a smaller `captured` than an explicit
	 * capture of 800 is a contradiction. The later copy's money is mapped with the status of the invoice
	 * that contained it (`moyasarInvoiceStatusFor(laterInvoice, later)`, round 19, adapter blocker 3;
	 * round 29), so a void beside an invoice not marked paid
	 * that drops a purchase the earlier read established is not progress either: the reads are joined. Two reversals (refunded, voided) are never further along
	 * than each other: they contradict. A copy whose money cannot be mapped is never further along.
	 */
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
		// A void keeps the gross capture it reverses (round 19, adapter blocker 3): compared with the
		// later read's invoice context, a void mapped without the purchase the earlier read established
		// (an implicit capture beside an invoice not marked paid) is not progress, so the reads are
		// joined and the purchase is carried into the void.
		if (after.capturedMinor < before.capturedMinor) return false;
		const laterStage = paymentStage(later.status);
		const earlierStage = paymentStage(earlier.status);
		if (laterStage !== earlierStage) return laterStage > earlierStage;
		// The same stage: only the same status with more refunded on the same capture moved on.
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

	/**
	 * A refund request's result. Only a success is the payment's one refund, `<paymentId>:refund`;
	 * any other outcome is named after the request (`moyasarRefundAttemptId`) and carries its key,
	 * so a failed or unknown attempt never shares a native ID with the refund or another attempt.
	 */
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
			// A minimal copy (round 15): never the cardholder's name, card digits or the payer's IP.
			raw: isPaymentRecord(raw) ? moyasarPaymentRaw(raw) : raw,
			order,
		};
	}

	/** Whether a `raw` value is a payment record (it carries an ID and a status). */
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
			// Not idempotent: Moyasar invoices have no `given_id`. The engine journals the intent before
			// this call and recovers an uncertain create through `findCheckoutsByReference`.
			const invoice = await client.createInvoice(request);
			if (
				invoice.amount !== request.amount ||
				invoice.currency !== request.currency ||
				invoice.metadata?.[MOYASAR_ORDER_REFERENCE_KEY] !== input.orderReferenceId ||
				// Moyasar echoes create metadata (live-verified), so a different request key would be
				// another attempt's invoice. A missing one is not such evidence and is tolerated.
				(moyasarRequestKeyOf(invoice) !== undefined &&
					moyasarRequestKeyOf(invoice) !== input.idempotencyKey) ||
				invoice.status !== "initiated" ||
				(invoice.payments?.length ?? 0) > 0
			) {
				throw identityError("created invoice does not match the request", invoice);
			}
			if (!isAbsoluteUrl(invoice.url)) {
				throw identityError("created invoice has no absolute hosted page URL", invoice);
			}
			// The deadline is the earlier of the one this request sent and the one Moyasar reports:
			// a response with `expired_at: null` (Moyasar's default when it records none) or a later
			// one never drops or extends what was asked. The same payability check as a fresh read
			// then applies to it: a deadline already past (a clock skew, or a very short expiry)
			// must not hand the payer a dead page.
			const now = new Date();
			const expiresAt = earliestDeadline(request.expired_at, invoice.expired_at);
			const payable = moyasarPayableCheckoutUrl(invoice, input.locale, now);
			const checkoutUrl =
				payable && (expiresAt === undefined || Date.parse(expiresAt) > now.getTime())
					? payable
					: undefined;
			// The invoice ID only: the merchant's order reference (a URL with an order token, say) is
			// merchant data and never reaches a log line (review round 8, important 2).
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
			// The whole ID, before any request (round 15): an invoice ID is a UUID.
			assertInvoiceId(providerOrderId);
			const invoice = await getInvoice(providerOrderId);
			const state = fromMoyasarInvoice(invoice);
			const disputed = ctx?.disputedCaptures;
			// An ordinary read is the invoice alone; only a standing capture dispute costs more.
			if (!disputed || disputed.size === 0) return state;
			return corroborateCaptures(providerOrderId, invoice, state, disputed, ctx);
		},

		async refund(
			providerOrderId: string,
			args: PaymentRefundArgs,
			ctx: ProviderContext,
		): Promise<PaymentRefundResult> {
			// The key names this request's outcome when it is not the payment's refund
			// (`<paymentId>:refund-attempt:<key>`): without one, a lost response would leave an ID
			// that names no request and that `fetchRefund` cannot read back.
			if (typeof args.idempotencyKey !== "string" || args.idempotencyKey.trim() === "") {
				throw rejected("REFUND_FAILED", "idempotencyKey is required");
			}
			assertInvoiceId(providerOrderId);
			const amountMinor = refundAmountOrReject(args, currencies);
			// The invoice read before the request travels with every answer (round 14, decision 1),
			// unless the recovery read a newer one (round 15).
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
				// Moyasar refunds have no idempotency. The one-refund-per-payment rule is the backstop: a
				// duplicate dispatch is refused with "already refunded" instead of refunding twice.
				response = await client.refundPayment(payment.id, { amount: amountMinor });
			} catch (error) {
				if (refusedAsAlready(error, "refunded")) {
					throw rejected(
						"REFUND_LIMIT_REACHED",
						`payment ${payment.id} has already been refunded`,
						withObservedOrder(MOYASAR_PROVIDER_ID, error, state),
					);
				}
				// A refusal, or a throttled request: the recovery read would be throttled too, and the
				// engine answers a rate limit as such instead of reporting an unknown outcome.
				if (isRefusedOrThrottled(error)) throw withObservedOrder(MOYASAR_PROVIDER_ID, error, state);
				// Uncertain (timeout, network, 5xx): read the payment once to learn the outcome.
				let current: MoyasarPayment;
				try {
					current = await client.getPayment(payment.id);
				} catch {
					ctx.logger.warn(`moyasar: refund of ${payment.id} has an unknown outcome`);
					// The error is reduced to name and scrubbed message: `raw` reaches logs and hooks.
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
				// Identity first (round 16, adapter important 9): a read answering for another payment, or
				// another invoice, amount or currency, is refused before anything of it is copied, and the
				// refusal carries the preflight read.
				assertSamePayment(current, payment, providerOrderId, "refund recovery", state, {
					source: false,
				});
				// The refund went to the payment read before dispatch, which was not a SADAD bill (that is
				// refused above). A read naming another source, SADAD included, is another version of the
				// record: it says nothing about this request, and must never fail it.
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
				// What the recovery read travels with every answer from here (round 15): a void or a
				// refund it found is booked beside this request's outcome.
				const observed = paymentChanged(current, payment)
					? await recoveredOrder(providerOrderId, { invoice: before, state }, current, ctx)
					: state;
				if (current.status === "refunded") {
					if (current.refunded !== amountMinor) {
						// Another refund (a dashboard refund of another amount) took the payment's one
						// refund: this request's outcome is unknown, but that refund is money.
						throw withObservedOrder(
							MOYASAR_PROVIDER_ID,
							identityError("payment was refunded with a different amount", current),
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
				// Affirmative evidence of failure only: a verified void with nothing refunded (see
				// `attemptCannotLand`). A paid payment may still take the lost request, and any other
				// snapshot (an older `authorized` version, a status that regressed) proves nothing.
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
				// The request stays uncertain, but the identity-checked response is an observation of this
				// payment (round 17, adapter important 1): a refund of another amount, or a void, it shows
				// travels with the error, mapped like a recovery's read.
				const observed = paymentChanged(response, payment)
					? await recoveredOrder(providerOrderId, { invoice: before, state }, response, ctx)
					: state;
				throw withObservedOrder(
					MOYASAR_PROVIDER_ID,
					identityError("refund response does not confirm the requested refund", response),
					observed,
				);
			}
			ctx.logger.info(`moyasar: refunded ${amountMinor} on payment ${payment.id}`);
			// The reply carries the capture it refunded: one the preflight did not show travels with the
			// refund (round 22, adapter blocker 2: `replyOrder`).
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
			// The invoice read before the request travels with every answer (round 14, decision 1).
			const { invoice, state, payment } = await loadForMutation(providerOrderId);
			if (!payment) throw refused("VOID_FAILED", "the invoice has no payment to void", state);
			// The command's amount and the reversal the answer carries come from one observation (round 21,
			// adapter important 1): the attached order's reversal of this payment when it has one, and
			// otherwise the void read with the capture the preflight proved (`voidObservation`).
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
				const observed = withObservedOrder(MOYASAR_PROVIDER_ID, error, state);
				const recheck = refusedAsAlready(error, "voided") || !isRefusedOrThrottled(error);
				if (!recheck) throw observed;
				// Already voided, or an uncertain outcome: the payment's own state decides.
				let current: MoyasarPayment;
				try {
					current = await client.getPayment(payment.id);
				} catch {
					throw observed;
				}
				assertSamePayment(current, payment, providerOrderId, "void recovery", state);
				// What the recovery read travels with the answer (round 15): a payment that was paid
				// meanwhile, refunded instead, or voided is booked whatever this void's outcome is.
				const recovered = paymentChanged(current, payment)
					? await recoveredOrder(providerOrderId, { invoice, state }, current, ctx)
					: state;
				if (current.status !== "voided")
					throw withObservedOrder(MOYASAR_PROVIDER_ID, error, recovered);
				return voided(current, moyasarPaymentRaw(current), recovered);
			}
			assertSamePayment(response, payment, providerOrderId, "void response", state);
			if (response.status !== "voided") {
				// An identity-checked response that shows another outcome (a refund instead of the void)
				// is an observation of this payment (round 17, adapter important 1): it travels with the
				// error, mapped like a recovery's read.
				const observed = paymentChanged(response, payment)
					? await recoveredOrder(providerOrderId, { invoice, state }, response, ctx)
					: state;
				throw withObservedOrder(
					MOYASAR_PROVIDER_ID,
					identityError("void response does not confirm the void", response),
					observed,
				);
			}
			ctx.logger.info(`moyasar: voided payment ${payment.id}`);
			// A direct reply is one observation too: a capture that disagrees with the preflight's is a
			// conflict (`voidObservation`), never a void of either amount alone. A capture the reply newly
			// proves (another actor captured before the void executed) travels with its reversal in the
			// attached order (round 22, adapter blocker 2: `replyOrder`), so the settlement write books
			// both even when every follow-up read fails.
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
			// The invoice a cancel's response or its recovery read, mapped like `fetchOrder` (round 15,
			// engine important 6 and adapter important 1): a payment that won the race, or a refund on
			// it, travels with the answer. A typed discrepancy is thrown with its evidence (round 16,
			// adapter important 7): the engine blocks on it. Any other mapping failure leaves the
			// invoice out (logged).
			const mapped = (invoice: MoyasarInvoice): PaymentOrderState | undefined => {
				try {
					return fromMoyasarInvoice(invoice);
				} catch (error) {
					if (isTypedDiscrepancy(error)) throw error;
					ctx.logger.warn(
						scrubDiagnosticText(
							`moyasar: the invoice read while cancelling ${providerOrderId} cannot be mapped: ${error instanceof Error ? error.message : String(error)}`,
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
				if (invoice.status !== "canceled")
					throw withObservedOrder(MOYASAR_PROVIDER_ID, error, order);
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
				// "Cancel failed. The Invoice is already canceled." or an uncertain outcome: re-read.
				// Paid and on_hold invoices are refused (rejected 400) and stay refused.
				if (refusedAsAlready(error, "canceled") || !isRefusedOrThrottled(error)) {
					return confirmCanceled(error);
				}
				throw error;
			}
			if (invoice.id !== providerOrderId || invoice.status !== "canceled") {
				throw identityError("cancel response does not confirm the cancellation", invoice);
			}
			ctx.logger.info(`moyasar: canceled invoice ${providerOrderId}`);
			// A cancel response that carries the payments collection is an observation too.
			const order = Array.isArray(invoice.payments) ? mapped(invoice) : undefined;
			return {
				providerOrderId,
				status: "canceled",
				raw: moyasarObservedRaw(invoice),
				...(order ? { order } : {}),
			};
		},

		/**
		 * Reads `<paymentId>:refund` or a request's `<paymentId>:refund-attempt:<requestKey>` from a
		 * fresh invoice read. The payment the ID names is looked up among all the invoice's attempts,
		 * and must belong to this invoice and its currency; an ID naming none of them is an identity
		 * error. An attempt never carries money (a refund that landed is the payment's refund), so it
		 * reads `failed` or `unknown` with 0 and its request key. `failed` needs affirmative evidence
		 * that the refund did not happen and never will. For an attempt that is a verified terminal
		 * void with nothing refunded (`attemptCannotLand`): a read naming a SADAD source contradicts
		 * the request, which was sent only to a payment that was not a SADAD bill, so it leaves the
		 * attempt `unknown` (review round 8, important 5). For `<paymentId>:refund` it is a void or
		 * a SADAD bill with nothing refunded (`refundCannotLand`). A paid payment with nothing refunded is
		 * `unknown`, not failed: a refund that timed out can still land, and reporting it failed
		 * first would fire `onRefundFailed` and then `onRefunded` for the same refund. Any other
		 * snapshot without a refund (an older `authorized` version, a status that regressed) is
		 * `unknown` too, so the reservation stays for reconciliation or an operator. So is a payment
		 * the invoice shows only as an unsettled attempt (initiated, failed, verified, expired,
		 * abandoned, canceled): a read can lag the payment's own history, and an older version of the
		 * refunded payment proves nothing about its refund.
		 *
		 * Every answer carries the invoice it read as `order` (`PaymentRefundDetail`, round 16): the
		 * named refund alone would hide a void or a capture the same read shows.
		 */
		async fetchRefund(providerOrderId: string, refundId: string): Promise<PaymentRefundDetail> {
			assertInvoiceId(providerOrderId);
			// The invoice is read and checked before the refund ID is looked up: an inconsistency it
			// raises is about the invoice as a whole (round 19, engine blocker 4), so the engine never
			// makes the caller's ID, which may not even exist, a requirement of the block.
			const {
				invoice,
				state,
				payment: settled,
			} = await readInvoice(providerOrderId).catch((error: unknown) => {
				throw orderWideDiscrepancy(error);
			});
			// The whole invoice was read and checked to answer: it travels as `order` with the answer and
			// with every refusal below (round 16, adapter important 3), so a void or refund it shows is
			// booked in the same pass. The caller's refund ID is never quoted (adapter important 6).
			const refuse = (message: string, body: unknown): never => {
				throw withObservedOrder(MOYASAR_PROVIDER_ID, identityError(message, body), state);
			};
			const named = (invoice.payments ?? []).filter(
				(attempt) =>
					moyasarRefundId(attempt.id) === refundId ||
					refundAttemptKey(attempt.id, refundId) !== undefined,
			);
			// The settled payment itself wins should the invoice list its ID twice.
			const payment = settled && named.includes(settled) ? settled : named[0];
			// Round 32 (adapter important 1): Moyasar's "no such refund". The invoice it read lists no
			// payment for the ID (a typo, or a payment of another invoice): refused as foreign, and marked
			// not found (`refundNotFound`), so the plugin's reads treat it like any adapter's typed answer.
			// An invoice that cannot be read (a 404 with another account's keys) is neither.
			if (!payment)
				throw withObservedOrder(
					MOYASAR_PROVIDER_ID,
					new PaymentProviderError(
						MOYASAR_PROVIDER_ID,
						"moyasar: the refund ID does not belong to any payment of this invoice",
						{ foreign: true, notFound: true },
					),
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
			// An unsettled attempt: a stale version of the payment, or an attempt that never moved money.
			// Neither shows whether a refund happened.
			if (payment !== settled) return { ...operation, amountMinor: 0, state: "unknown" };
			if (requestKey === undefined && money.refundedMinor > 0) {
				// The same effective time the invoice mapping and the lookup report (round 14, nit).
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

		/**
		 * A request's attempt ID names a failed or unknown request, never money: a refund that lands
		 * is the payment's refund, `<paymentId>:refund`.
		 */
		refundIdCarriesMoney(refundId: string): boolean {
			return !isRefundAttemptId(refundId);
		},

		/**
		 * Moyasar has one refund per payment and no refund ID, so the only question is whether the
		 * payment's single refund is this request's. Refunds are synchronous (the API answers with the
		 * refunded payment), so a fresh read of the invoice settles it:
		 *
		 * - refunded with the requested amount and currency → `found`, as `<paymentId>:refund`.
		 *   Moyasar records no merchant reference, so this is matched on amount alone, and a
		 *   same-amount refund made elsewhere (the dashboard) is indistinguishable. That is
		 *   deliberate: a payment takes exactly one refund, so a refund of the requested amount is
		 *   economically this request's outcome whoever sent it, and it lands on the same ledger key
		 *   either way, so nothing is counted twice or lost.
		 * - paid or captured, refundable, and `refunded === 0` → `absent`: the one allowance is
		 *   unused, so this request did not refund anything.
		 * - anything else (refunded with another amount, voided, no paid payment, a failed or
		 *   unreadable read) → `inconclusive`, and the money stays reserved for an operator.
		 * - a read whose money does not add up throws its typed discrepancy, so the engine blocks the
		 *   order before any re-send.
		 *
		 * Every answer made from a read carries that read as `order` (round 13, finding A): it is a
		 * full invoice read, complete like every Moyasar snapshot, so the engine books the money it
		 * shows in the same write as the lookup's outcome and needs no further read for discovery.
		 */
		async findRefund(
			providerOrderId: string,
			request: PaymentRefundLookupRequest,
		): Promise<PaymentRefundLookup> {
			// An ID that is not a Moyasar ID is never read or quoted (round 14, adapter nit).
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
				// Impossible money is not a lookup failure: the engine records it as a block before it
				// considers a re-send.
				if (error instanceof PaymentProviderError && error.discrepancy) throw error;
				return {
					status: "inconclusive",
					reason: `moyasar: could not read invoice ${providerOrderId}: ${scrubDiagnosticText(error instanceof Error ? error.message : String(error))}`,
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

		/**
		 * `GET /v1/invoices?metadata[key]=value` filters server-side, and several `metadata[...]`
		 * filters combine with AND (both sandbox-verified). With `idempotencyKey`, only the invoice of
		 * that exact attempt can match, so an earlier attempt of the same order (expired, cancelled)
		 * is never mistaken for the uncertain one. Matches are re-checked exactly and re-fetched one by
		 * one, because list items carry no payments. Every page must answer as the page asked for,
		 * name the following page (or none) as the next, and, when it names none, not report more
		 * pages in `total_pages`; anything else is an incomplete search, which throws.
		 */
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
				// Pages must be read one after another (`moyasarNextPage`): a page answering as
				// another, a `next_page` that skips or goes back, or a terminal page whose own
				// `total_pages` says more exist leaves invoices unread, and reading what was seen as
				// the whole answer would turn a partial search into a complete one. The messages
				// name pages, never the merchant's reference (review round 8, important 2).
				const continuation = moyasarNextPage(page, response.meta);
				if ("incomplete" in continuation) {
					throw new PaymentProviderError(
						MOYASAR_PROVIDER_ID,
						`moyasar: the invoice search is incomplete: ${continuation.incomplete}`,
					);
				}
				for (const invoice of response.invoices) if (matches(invoice)) ids.push(invoice.id);
				page = continuation.next;
			}
			if (page !== null) {
				throw new PaymentProviderError(
					MOYASAR_PROVIDER_ID,
					`moyasar: more than ${MAX_REFERENCE_PAGES} pages of invoices carry the searched reference`,
				);
			}
			const states: PaymentOrderState[] = [];
			for (const id of [...new Set(ids)]) {
				const invoice = await getInvoice(id);
				if (!matches(invoice)) {
					throw identityError(`invoice ${id} no longer carries the searched reference`, invoice);
				}
				states.push(fromMoyasarInvoice(invoice));
			}
			return states;
		},

		// No `resolveWebhookTarget`: the shared secret authenticates the whole Moyasar body (including
		// `invoice_id`), and the engine re-fetches the invoice by that ID anyway.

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
