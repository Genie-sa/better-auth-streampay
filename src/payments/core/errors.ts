import { brandInstance, recogniseBrand } from "./guards";
import type { PaymentMoneyOperation, PaymentObservedOrder, PaymentRefundState } from "./types";

function definePaymentErrorCodes<const T extends Record<string, string>>(
	messages: T,
): {
	readonly [K in keyof T]: {
		readonly code: K & string;
		readonly message: T[K];
	};
} {
	return Object.fromEntries(
		Object.entries(messages).map(([code, message]) => [code, { code, message }]),
	) as {
		readonly [K in keyof T]: {
			readonly code: K & string;
			readonly message: T[K];
		};
	};
}
export const PAYMENT_ERROR_CODES = definePaymentErrorCodes({
	AUTH_REQUIRED: "You must be logged in to perform this action",
	ANONYMOUS_USER_NOT_ALLOWED: "Anonymous users cannot checkout",
	PROVIDER_NOT_CONFIGURED: "The requested payment provider is not configured on this plugin",
	OPERATION_NOT_SUPPORTED: "This operation is not supported by the order's provider",
	CHECKOUT_CREATION_FAILED: "Payment checkout creation failed",
	CHECKOUT_REJECTED: "Provider rejected this checkout",
	CHECKOUT_CONFLICT: "Checkout reference conflicts with an existing or uncertain checkout",
	CHECKOUT_CLIENT_FIELDS_FORBIDDEN:
		"Amount, description, metadata, expiry and redirect fields are set by resolveCheckout, not the browser",
	MONEY_COMMAND_CONFLICT: "Order operation conflicts with an existing or uncertain command",
	MONEY_COMMAND_NOT_FOUND: "The order has no money command with this command ID",
	REFUND_NOT_FOUND: "The order records no provider refund with this refund ID",
	CAPTURE_NOT_FOUND: "The order records no provider capture with this capture ID",
	PROVIDER_DISCREPANCY:
		"The provider reported money that does not add up; refunds and voids are blocked until a consistent provider read",
	DISCREPANCY_NOT_FOUND: "The order has no standing discrepancy block",
	DISCREPANCY_CHANGED:
		"The discrepancy block changed since it was read; read the order again and resolve its current generation",
	DISCREPANCY_UNRESOLVED:
		"The provider's current reads cannot lift the block: a read reported a gap, the order read was incomplete for a reason other than the provider's documented read limit, a required refund or void could not be read, or its money still does not add up",
	INVALID_URL: "URL must be an absolute HTTP(S) URL",
	INVALID_RESOURCE_ID: "Provider resource ID must be nonempty and cannot be a dot segment",
	RESOLVE_CHECKOUT_INCOMPLETE: "resolveCheckout must return a valid totalAmount and description",
	ORDER_NOT_FOUND: "Order not found",
	ORDER_AMBIGUOUS:
		"The provider order ID matches several orders; look the order up by its reference",
	REFERENCE_ID_REQUIRED: "referenceId is required",
	ADMIN_AUTHORIZATION_REQUIRED:
		"admin(): `isAuthorized` callback is required to use admin endpoints",
	ADMIN_FORBIDDEN: "You are not authorized to perform this admin action",
	REFUND_FAILED: "Provider refund failed",
	CANCEL_FAILED: "Provider cancel failed",
	VOID_FAILED: "Provider void failed",
	RECONCILE_FAILED: "Provider reconcile failed",
	WEBHOOK_PROVIDER_UNKNOWN: "Webhook URL did not specify a configured provider",
	WEBHOOK_REQUEST_REQUIRED: "The webhook endpoint needs the provider's HTTP request",
	WEBHOOK_INVALID_SIGNATURE: "Webhook signature/token is invalid",
	WEBHOOK_UNKNOWN_SHAPE: "Webhook payload shape is not recognized",
	WEBHOOK_HANDLER_FAILED: "Webhook handler threw",
	WEBHOOK_PROCESSING: "Webhook event is already being processed",
	WEBHOOK_PERSIST_FAILED: "Failed to record the webhook event before processing",
	WEBHOOK_EVENT_NOT_FOUND: "Webhook event not found",
	WEBHOOK_EVENT_NOT_REDELIVERABLE:
		"Webhook event cannot be redelivered — its stored payload is missing or unparseable",
	INVALID_AMOUNT: "Amount is not a valid payment money value",
	CURRENCY_NOT_SUPPORTED_BY_PROVIDER: "This currency is not supported by the requested provider",
	AMOUNT_BELOW_MINIMUM: "Amount is below the provider's minimum for this currency",
	CUSTOMER_CONTACT_REQUIRED: "This provider needs the customer's first name and an email or phone",
	REFUND_LIMIT_REACHED: "This provider allows only one refund per payment, and it has been used",
	REFUND_EXCEEDS_CAPTURED: "Refund amount exceeds the captured amount still refundable",
	WEBHOOK_HANDSHAKE_FAILED: "Provider webhook handshake could not be completed",
	PROVIDER_RATE_LIMITED: "The provider is throttling requests; try again shortly",
	UNDERPAID: "The provider captured less than the order total; the order was not completed",
	AMOUNT_MISMATCH:
		"The provider reports a different amount or currency than the order expected; it was not marked paid",
	ALLOWED_METHODS_NOT_ENFORCEABLE:
		"This provider's hosted checkout cannot be restricted to the requested payment methods",
	REFUND_NOT_SUPPORTED_FOR_METHOD: "This payment's method cannot be refunded, or not partially",
	CHECKOUT_RESOLVER_REQUIRED:
		"checkout(): `resolveCheckout` is required so the server, not the browser, sets the price",
	REFUND_OUTCOME_UNKNOWN:
		"The provider's refund outcome is not known yet; the amount stays reserved until it is reconciled",
	VOID_OUTCOME_UNKNOWN:
		"The provider's void outcome is not known yet; retry the same void, or resolve the command, before other money commands run",
	CANCEL_OUTCOME_UNKNOWN:
		"The provider's cancel outcome is not known yet; retry the same cancel, or resolve the command, before other money commands run",
	DECISION_STALE:
		"The dispute or omission this decision names is not the one standing now; read the order and decide again",
	NOTHING_TO_RESOLVE:
		"Nothing is left to decide: no dispute, omission or reserved remainder stands for it",
	CAPTURE_BELOW_REFUNDS:
		"Refunds booked and reserved on this order exceed every gross capture this dispute allows; verify or resolve those refunds, unresolved refund commands or unexplained-refund holds first",
	BALANCE_INVARIANT:
		"This decision would leave the order's refunds above its captured money; nothing was changed",
});
export type PaymentErrorCode = keyof typeof PAYMENT_ERROR_CODES;
const PLUGIN_ERROR_BRAND = Symbol.for("better-auth-gcc-payments.PaymentPluginError");
const PROVIDER_ERROR_BRAND = Symbol.for("better-auth-gcc-payments.PaymentProviderError");
const VALIDATION_ERROR_BRAND = Symbol.for("better-auth-gcc-payments.ProviderValidationError");
export class PaymentPluginError extends Error {
	readonly code: PaymentErrorCode;
	/** Validation failed before any provider request was sent. */
	readonly rejected: boolean;
	override readonly cause?: unknown;
	constructor(
		code: PaymentErrorCode,
		message?: string,
		cause?: unknown,
		init?: { rejected?: boolean },
	) {
		super(message ?? PAYMENT_ERROR_CODES[code].message);
		brandInstance(this, PLUGIN_ERROR_BRAND);
		this.name = "PaymentPluginError";
		this.code = code;
		this.cause = cause;
		this.rejected = init?.rejected === true;
	}
}
recogniseBrand(PaymentPluginError, PLUGIN_ERROR_BRAND);
export const isPaymentPluginError = (e: unknown): e is PaymentPluginError =>
	e instanceof PaymentPluginError;
export class PaymentProviderError extends Error {
	readonly provider: string;
	readonly status?: number | undefined;
	readonly body?: unknown;
	/** The provider's own error code (Tap `errors[0].code` such as `1202`, Moyasar `type`). */
	readonly providerCode?: string | undefined;
	/** The provider answered and provably did not apply the operation, whatever the HTTP status. */
	readonly rejected: boolean;
	/** The provider throttled the request (HTTP 429, Tap code 1225). Combine with `rejected`. */
	readonly rateLimited: boolean;
	/**
	 * The provider answered, and its money does not add up: more refunded than captured, totals that
	 * contradict the operations, an amount the payment cannot hold. Set by an adapter whose
	 * normalizer rejects such a record (an ordinary transport or parsing failure leaves it false).
	 * The engine records a discrepancy block on the order (P8) when a read throws it, so refunds and
	 * voids stop until a consistent read; any other error stays an ordinary, retryable failure.
	 */
	readonly discrepancy: boolean;
	/**
	 * With `discrepancy`: the native refund IDs the rejected observation needs explained. The ones
	 * whose money makes up the inconsistency the adapter rejected (refunds above the capture, refunds
	 * on a charge that captured nothing, a refund listed twice), and every refund in `evidence`. The
	 * engine adds them to the block it records (P8), so a later pass must verify each one on its own
	 * before the block can clear: a list that later omits one is not proof it went away. Empty when
	 * the adapter cannot name them, and on every other error.
	 */
	readonly refundIds: readonly string[];
	/**
	 * With `discrepancy`: the native void (reversal) IDs in the rejected observation, like
	 * `refundIds`: those in the inconsistency and every void in `evidence`.
	 */
	readonly voidIds: readonly string[];
	/**
	 * With `discrepancy`: the money the rejected observation established, so a block does not forget
	 * it with the rejected snapshot (review round 11, blockers 1 and 2). Every refund or void of this
	 * order the observation read with live money (positive, and `succeeded`, `pending` or `unknown`),
	 * siblings of the operation that triggered the throw included, each with where it was read
	 * (`ObservedMoneyOperation.source`). Never a capture, a failure or an ID that cannot carry money
	 * (Moyasar's refund-attempt IDs). The engine records it exactly like the operations of a snapshot
	 * it rejected itself (`observationEvidence`): each refund's money joins the block's
	 * `refundEvidence` per source, so only a later read at least as strong covers it. Its IDs are
	 * already in `refundIds` and `voidIds`. An entry the constructor cannot read as such an operation
	 * is dropped. Empty when the adapter established identity alone, and on every other error.
	 */
	readonly evidence: readonly ObservedMoneyOperation[];
	/**
	 * Money the observation saw that no operation it could identify explains (round 13): refunded or
	 * voided money behind a record whose ID it cannot read (a Moyasar settled payment with a malformed
	 * ID reporting 300 refunded, a Tap success with a malformed ID). Frozen; each amount a positive safe
	 * integer, anything else dropped. An error that carries any is a discrepancy (`discrepancy` is set).
	 * The engine adds it to the block as unexplained money (`PaymentOrderDiscrepancy.unexplained`),
	 * which holds it until an operator checks the provider and lifts the block
	 * (`admin.resolveDiscrepancy`): no later read clears it on its own. Empty (`{}`) on every other
	 * error.
	 */
	readonly unexplained: Readonly<UnexplainedMoneyReport>;
	/**
	 * With `discrepancy`: copies of one payment that disagree on its gross capture (round 20, a purchase
	 * of 1,000 beside a manual capture of 500), each copy's observation kept: its source, status and
	 * gross capture, with the capture's native ID and currency (`CaptureConflict`). The engine books
	 * the proven capture (the smallest observation: every copy supports it) for refundable money and
	 * capture callbacks, keeps the difference disputed, and holds the block (round 21: freeze and
	 * decide) until a complete pass in which the provider's sources agree on exactly the proven amount
	 * (`PaymentOrderState.corroboratedCaptures`, read because `ProviderContext.disputedCaptures` named
	 * the capture), or an operator states the gross capture (`admin.resolveCapture`). A lift never
	 * decides it. Observations are grouped by capture ID and currency: copies in two currencies are no
	 * capture range at all. An adapter that attaches an order (`order`) attaches it with the proven
	 * capture. Frozen; malformed entries are dropped. Empty on every other error.
	 */
	readonly captures: readonly CaptureConflict[];
	/**
	 * The order the adapter read while performing the failed operation (round 14,
	 * `PaymentObservedOrder`): the invoice a preflight checked before refusing a refund or void, the
	 * charge and refunds a recovery search read before giving up. The engine books it in the write
	 * that records the failure's outcome (releasing a refused command's reservation, or keeping an
	 * uncertain one), so money it shows is never lost with the error. Its own `incomplete` keeps the
	 * order's discovery due. Undefined when the adapter read no order.
	 */
	readonly order?: PaymentObservedOrder | undefined;
	/**
	 * The provider answered for something other than what was asked (round 18): another object or
	 * ID, a refund of another charge or invoice, another merchant account or mode. Set by an adapter's
	 * identity check (`identityRefusal`), such as `fetchRefund` refusing a refund whose parent or
	 * merchant is not the order's. The operator's `verify-refunds` reports a refund read refused this
	 * way as `foreign`; a transport failure or an unreadable body leaves it false (`unreadable`).
	 * Never `rejected` on its own: a refusal of identity proves nothing about a mutation.
	 */
	readonly foreign: boolean;
	/**
	 * The provider answered that the refund a `fetchRefund` call named does not exist (round 32): an ID
	 * it never issued, such as an operator's typo. Set by an adapter's `refundNotFound`, never by an
	 * HTTP status alone: a 404 can be about the order the adapter read to answer (Moyasar reads the
	 * invoice), which says nothing about the refund. The plugin counts such a read as a complete read
	 * of the refund, and as proof that the refund holds no money when an operator releases a hold that
	 * names it (`not_applied`). Never `rejected` on its own.
	 */
	readonly notFound: boolean;
	/**
	 * With `discrepancy`, what the inconsistency is about (round 19, engine blocker 4): `"order"` when
	 * the adapter rejected the order or invoice as a whole before it associated the inconsistency with
	 * any one refund (Moyasar's invoice money that does not add up, read before the refund ID is looked
	 * up), `"refund"` when it is about the refund the call named (its own record, or the refund that
	 * record attributes the inconsistency to). The operator's `verify-refunds` requires the named ID
	 * on the block only for a `"refund"` discrepancy, so an order-wide error never makes a mistyped or
	 * nonexistent ID mandatory. Undefined: the engine infers it (a discrepancy that names refunds but
	 * not the called one is order-wide; one that names none is about the called refund). Set it in a
	 * custom adapter's `fetchRefund` whenever the scope is known.
	 */
	readonly scope?: "order" | "refund" | undefined;
	override readonly cause?: unknown;
	constructor(
		provider: string,
		message: string,
		init?: {
			status?: number;
			body?: unknown;
			cause?: unknown;
			rejected?: boolean;
			providerCode?: string | undefined;
			rateLimited?: boolean;
			discrepancy?: boolean;
			/** Native refund IDs in the rejected money (see `refundIds`). */
			refundIds?: readonly string[] | undefined;
			/** Native void IDs in the rejected money (see `voidIds`). */
			voidIds?: readonly string[] | undefined;
			/** The money the rejected observation established (see `evidence`). */
			evidence?: readonly ObservedMoneyOperation[] | undefined;
			/** Money it saw without an identifiable operation (see `unexplained`). */
			unexplained?: UnexplainedMoneyReport | undefined;
			/** Copies of one payment that disagree on its gross capture (see `captures`). */
			captures?: readonly CaptureConflict[] | undefined;
			/** The order the adapter read while performing the operation (see `order`). */
			order?: PaymentObservedOrder | undefined;
			/** The provider answered for another object, parent or account (see `foreign`). */
			foreign?: boolean;
			/** The provider answered that the refund named does not exist (see `notFound`). */
			notFound?: boolean;
			/** What a discrepancy is about: the whole order, or the called refund (see `scope`). */
			scope?: "order" | "refund" | undefined;
		},
	) {
		super(message);
		brandInstance(this, PROVIDER_ERROR_BRAND);
		this.captures = captureConflicts(init?.captures);
		// An attached order never carries more of a disputed capture than every copy proved (round 20,
		// engine blocker 1), whoever attached it: the engine books what the order shows.
		if (init?.order !== undefined) this.order = provenOrder(init.order, this.captures);
		this.providerCode = init?.providerCode;
		this.rateLimited = init?.rateLimited === true;
		this.unexplained = unexplainedMoney(init?.unexplained);
		this.discrepancy =
			init?.discrepancy === true ||
			this.unexplained.refundMinor !== undefined ||
			this.unexplained.voidMinor !== undefined ||
			this.captures.length > 0;
		this.evidence = observedMoney(init?.evidence);
		const evidenceIds = (kind: ObservedMoneyOperation["operation"]["kind"]) =>
			this.evidence
				.filter((entry) => entry.operation.kind === kind)
				.map((entry) => entry.operation.id);
		this.refundIds = nativeIds([...(init?.refundIds ?? []), ...evidenceIds("refunded")]);
		this.voidIds = nativeIds([...(init?.voidIds ?? []), ...evidenceIds("voided")]);
		this.name = "PaymentProviderError";
		this.provider = provider;
		this.status = init?.status;
		this.body = init?.body;
		this.cause = init?.cause;
		this.rejected = init?.rejected === true;
		this.foreign = init?.foreign === true;
		this.notFound = init?.notFound === true;
		if (init?.scope === "order" || init?.scope === "refund") this.scope = init.scope;
	}
	get isAlreadyInTargetState(): boolean {
		return this.reportsAlready([
			"authorised",
			"authorized",
			"captured",
			"refunded",
			"canceled",
			"cancelled",
			"closed",
		]);
	}
	/** True when the provider refused because the order is already in one of `states`. */
	reportsAlready(states: readonly string[]): boolean {
		if (this.status !== 400 && this.status !== 409 && this.status !== 422) return false;
		const pattern = new RegExp(`\\balready\\s+(?:been\\s+)?(?:${states.join("|")})\\b`, "i");
		return providerMessages(this.body).some((message) => pattern.test(message));
	}
}
recogniseBrand(PaymentProviderError, PROVIDER_ERROR_BRAND);
/** Distinct non-empty string IDs, frozen; anything else is dropped. */
function nativeIds(ids: readonly unknown[] | undefined): readonly string[] {
	if (!Array.isArray(ids)) return Object.freeze([]);
	const distinct = new Set<string>();
	for (const id of ids) if (typeof id === "string" && id.length > 0) distinct.add(id);
	return Object.freeze([...distinct]);
}

/**
 * One copy's view of a payment's gross capture (round 20, `CaptureConflict`): where it was read
 * (`detail`, the payment's own record; `list`, the copy its order or invoice embeds), the provider's
 * status word for that copy, and the gross capture it establishes in minor units.
 */
export interface ObservedCapture {
	source: "detail" | "list";
	status: string;
	capturedMinor: number;
}

/**
 * Copies of one payment that disagree on its gross capture (`PaymentProviderError.captures`, round
 * 20): the capture operation's native ID (the ID the adapter's `captured` operation uses), its
 * currency, and every copy's observation. Proven: the smallest observation; claimed: the largest.
 */
export interface CaptureConflict {
	id: string;
	currency: string;
	observations: readonly ObservedCapture[];
}

/** The smallest and largest gross capture a conflict's copies report. */
export function captureConflictRange(conflict: CaptureConflict): {
	provenMinor: number;
	claimedMinor: number;
} {
	const amounts = conflict.observations.map((observation) => observation.capturedMinor);
	return { provenMinor: Math.min(...amounts), claimedMinor: Math.max(...amounts) };
}

/**
 * `order` with each disputed capture (`CaptureConflict`) it lists capped at the proven amount, and its
 * captured total reduced by what was cut. Unchanged when nothing is cut. A conflict applies to a
 * captured operation only when both the native ID and the currency match (round 22, engine important
 * 3: another currency's minor units are not this capture's), and every applicable conflict counts:
 * the operation is capped at the smallest proven amount among them.
 */
function provenOrder(
	order: PaymentObservedOrder,
	captures: readonly CaptureConflict[],
): PaymentObservedOrder {
	if (captures.length === 0 || !Array.isArray(order.operations)) return order;
	let cut = 0;
	const operations = order.operations.map((operation) => {
		if (operation.kind !== "captured") return operation;
		const applicable = captures.filter(
			(capture) => capture.id === operation.id && capture.currency === operation.currency,
		);
		if (applicable.length === 0) return operation;
		const provenMinor = Math.min(
			...applicable.map((conflict) => captureConflictRange(conflict).provenMinor),
		);
		if (operation.amountMinor <= provenMinor) return operation;
		cut += operation.amountMinor - provenMinor;
		return { ...operation, amountMinor: provenMinor };
	});
	if (cut === 0) return order;
	return {
		...order,
		operations,
		capturedAmountMinor: Math.max(0, order.capturedAmountMinor - cut),
	};
}

/** Provider status words a capture observation may keep: short lowercase words only. */
const STATUS_WORD = /^[a-z][a-z_]{0,31}$/;

/**
 * The well-formed capture conflicts of `value` (`PaymentProviderError.captures`), frozen: a native ID,
 * a currency code and at least two observations with a source, a short status word and a
 * non-negative safe-integer capture, of which at least two differ. Anything else is dropped.
 */
function captureConflicts(value: unknown): readonly CaptureConflict[] {
	if (!Array.isArray(value)) return Object.freeze([]);
	const kept: CaptureConflict[] = [];
	for (const entry of value) {
		if (!isErrorBody(entry) || !Array.isArray(entry.observations)) continue;
		const { id, currency } = entry;
		if (typeof id !== "string" || id.length === 0 || id.length > 128) continue;
		if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) continue;
		const observations: ObservedCapture[] = [];
		for (const seen of entry.observations) {
			if (!isErrorBody(seen)) continue;
			const { source, status, capturedMinor } = seen;
			if (source !== "detail" && source !== "list") continue;
			if (typeof status !== "string" || !STATUS_WORD.test(status)) continue;
			if (
				typeof capturedMinor !== "number" ||
				!Number.isSafeInteger(capturedMinor) ||
				capturedMinor < 0
			)
				continue;
			observations.push(Object.freeze({ source, status, capturedMinor }));
		}
		if (new Set(observations.map((seen) => seen.capturedMinor)).size < 2) continue;
		kept.push(Object.freeze({ id, currency, observations: Object.freeze(observations) }));
	}
	return Object.freeze(kept);
}

/** Money an observation saw without an identifiable operation (`PaymentProviderError.unexplained`). */
export interface UnexplainedMoneyReport {
	/** Refunded money, in minor units. */
	refundMinor?: number;
	/** Voided (reversed) money, in minor units. */
	voidMinor?: number;
}

/** The positive safe-integer amounts of an unexplained-money report, frozen; anything else dropped. */
function unexplainedMoney(value: unknown): Readonly<UnexplainedMoneyReport> {
	if (!isErrorBody(value)) return Object.freeze({});
	const amount = (field: unknown) =>
		typeof field === "number" && Number.isSafeInteger(field) && field > 0 ? field : undefined;
	const refundMinor = amount(value.refundMinor);
	const voidMinor = amount(value.voidMinor);
	return Object.freeze({
		...(refundMinor !== undefined ? { refundMinor } : {}),
		...(voidMinor !== undefined ? { voidMinor } : {}),
	});
}

/** Two unexplained-money reports joined: the larger amount per kind. */
export function joinUnexplained(
	...reports: ReadonlyArray<Readonly<UnexplainedMoneyReport> | undefined>
): UnexplainedMoneyReport {
	let refundMinor = 0;
	let voidMinor = 0;
	for (const report of reports) {
		refundMinor = Math.max(refundMinor, report?.refundMinor ?? 0);
		voidMinor = Math.max(voidMinor, report?.voidMinor ?? 0);
	}
	return {
		...(refundMinor > 0 ? { refundMinor } : {}),
		...(voidMinor > 0 ? { voidMinor } : {}),
	};
}

/**
 * One money operation a rejected observation established, and where it was read: `detail` for the
 * provider's own record of that operation (Tap's `GET /v2/refunds/:id`), `list` for an entry of an
 * order snapshot, a list row or an embedded summary. The engine weighs the two as it weighs its own
 * reads (P8): a success the provider's own record reported is never explained away by a failure.
 */
export interface ObservedMoneyOperation {
	operation: PaymentMoneyOperation;
	source: "detail" | "list";
}

const LIVE_REFUND_STATES: ReadonlySet<unknown> = new Set([
	undefined,
	"succeeded",
	"pending",
	"unknown",
]);

/**
 * The entries of `evidence` that are live refund or void money (see `PaymentProviderError.evidence`),
 * copied with their money fields only and frozen, each distinct entry once; anything else is
 * dropped.
 */
function observedMoney(
	evidence: readonly unknown[] | undefined,
): readonly ObservedMoneyOperation[] {
	if (!Array.isArray(evidence)) return Object.freeze([]);
	const kept: ObservedMoneyOperation[] = [];
	const seen = new Set<string>();
	for (const entry of evidence) {
		if (!isErrorBody(entry) || !isErrorBody(entry.operation)) continue;
		const { source } = entry;
		const { id, kind, amountMinor, currency, state } = entry.operation;
		if (source !== "detail" && source !== "list") continue;
		if (typeof id !== "string" || id.length === 0 || typeof currency !== "string") continue;
		if (kind !== "refunded" && kind !== "voided") continue;
		if (typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor <= 0)
			continue;
		if (kind === "refunded" && !LIVE_REFUND_STATES.has(state)) continue;
		const operation = Object.freeze({
			id,
			kind,
			amountMinor,
			currency,
			...(kind === "refunded" ? { state: (state ?? "succeeded") as PaymentRefundState } : {}),
		}) as PaymentMoneyOperation;
		const key = JSON.stringify([source, id, kind, amountMinor, currency, operation.state ?? null]);
		if (seen.has(key)) continue;
		seen.add(key);
		kept.push(Object.freeze({ operation, source }));
	}
	return Object.freeze(kept);
}

function isErrorBody(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function providerMessages(body: unknown): string[] {
	if (!isErrorBody(body)) return [];
	const nested = Array.isArray(body.errors)
		? body.errors.flatMap((error) => (isErrorBody(error) ? [error.message, error.description] : []))
		: [];
	return [body.message, body.error, ...nested].filter(
		(message): message is string => typeof message === "string",
	);
}
export const isPaymentProviderError = (e: unknown): e is PaymentProviderError =>
	e instanceof PaymentProviderError;

/** One schema issue as a validation cause keeps it: Zod's issue code and a sanitized path. */
export interface ProviderValidationIssue {
	readonly code: string;
	readonly path: readonly (string | number)[];
}

/**
 * The `cause` a provider error carries when a request or response failed its schema, instead of the
 * raw `ZodError`, whose paths and messages can quote merchant keys and values verbatim (a metadata
 * key can be a private URL or a credential). The adapters build it from the schema failure with
 * every path segment that is not a short plain field name (or one a credential pattern matches)
 * redacted, and no issue messages; its own message lists the codes and those paths. Branded like
 * the other payment errors, so `instanceof` and `isProviderValidationError` recognise a cause
 * created by any entry point of the package (`./tap`, `./moyasar`, `./payments`).
 */
export class ProviderValidationError extends Error {
	readonly issues: readonly ProviderValidationIssue[];
	/** Issues beyond the kept ones, counted but not kept. */
	readonly omitted: number;
	constructor(issues: readonly ProviderValidationIssue[], omitted = 0) {
		const kept = Object.freeze(
			issues.map((issue) =>
				Object.freeze({ code: issue.code, path: Object.freeze([...issue.path]) }),
			),
		);
		const listed = kept
			.map((issue) => `${issue.code} at ${issue.path.length > 0 ? issue.path.join(".") : "(root)"}`)
			.join("; ");
		const total = kept.length + omitted;
		super(
			`${total} validation ${total === 1 ? "issue" : "issues"}: ${listed}${omitted > 0 ? `; and ${omitted} more` : ""}`,
		);
		brandInstance(this, VALIDATION_ERROR_BRAND);
		this.name = "ProviderValidationError";
		this.issues = kept;
		this.omitted = omitted;
	}
}
recogniseBrand(ProviderValidationError, VALIDATION_ERROR_BRAND);
export const isProviderValidationError = (e: unknown): e is ProviderValidationError =>
	e instanceof ProviderValidationError;

/**
 * Nothing reached the provider's mutation endpoint, so whatever failed had no effect. A provider
 * error from a preparatory read keeps its status, code and throttling flag, so a throttled read
 * still surfaces as `PROVIDER_RATE_LIMITED`, and its `discrepancy` flag with the refund and void IDs
 * it named and the money it established (`evidence`): a preflight read that saw money that does not
 * add up still blocks the order (P8), on the same evidence, although this request was never sent.
 */
export function rejectedBeforeDispatch(provider: string, cause: unknown): PaymentProviderError {
	const read = cause instanceof PaymentProviderError ? cause : undefined;
	return new PaymentProviderError(
		provider,
		cause instanceof Error ? cause.message : "request was not sent",
		{
			cause,
			rejected: true,
			...(read?.status !== undefined ? { status: read.status } : {}),
			...(read?.providerCode !== undefined ? { providerCode: read.providerCode } : {}),
			rateLimited: read?.rateLimited === true,
			discrepancy: read?.discrepancy === true || markedDiscrepancy(cause),
			...(read !== undefined
				? {
						refundIds: read.refundIds,
						voidIds: read.voidIds,
						evidence: read.evidence,
						unexplained: read.unexplained,
						captures: read.captures,
					}
				: {}),
			...(observedOrderOf(cause) !== undefined ? { order: observedOrderOf(cause) } : {}),
		},
	);
}

/**
 * The exception class names a diagnostic may repeat (round 16, adapter nit): the platform's own
 * transport and parsing failures. Any other `name` (a library's, or one a caller set to anything,
 * a key-shaped string included) is reported as `Error`.
 */
const RECOGNISED_ERROR_NAMES: ReadonlySet<string> = new Set([
	"Error",
	"TypeError",
	"AbortError",
	"TimeoutError",
	"SyntaxError",
	"RangeError",
]);

/**
 * The class name a thrown value may expose in a message or a bounded cause: this package's own
 * error classes (recognised by their brand, never by the `name` string), one of the recognised
 * platform names (`RECOGNISED_ERROR_NAMES`), otherwise `Error`. A thrown value's `name` is free text.
 */
export function recognisedErrorName(error: unknown): string {
	if (error instanceof PaymentProviderError) return "PaymentProviderError";
	if (error instanceof PaymentPluginError) return "PaymentPluginError";
	if (error instanceof ProviderValidationError) return "ProviderValidationError";
	const name = error instanceof Error ? error.name : undefined;
	return typeof name === "string" && RECOGNISED_ERROR_NAMES.has(name) ? name : "Error";
}

/**
 * `error` with the order an adapter read before giving up attached (round 14,
 * `PaymentObservedOrder`). A `PaymentProviderError` is copied with `order` set, keeping its message,
 * status, body, provider code, classification, money report and its own `cause` (round 15: so
 * `isProviderValidationError(error.cause)` still recognises a validation failure). A
 * `PaymentPluginError` keeps its code, message and `rejected` flag, and carries the order on its
 * `cause`, where `observedOrderOf` reads it (round 16): a provider-error cause is copied with the
 * order set, any other cause is wrapped in a `PaymentProviderError` that carries the order and keeps
 * the original as its own `cause`. An error that already carries an order (on itself or its causes)
 * is returned unchanged: an order the call read later is never replaced by an earlier one. Any other
 * error becomes a non-rejected `PaymentProviderError`, so an uncertain outcome stays uncertain; its
 * message names only the thrown value's class (`recognisedErrorName`), and its `cause` is `{ name }`
 * alone (round 15): a thrown value outside the provider's own HTTP layer can carry anything, request
 * headers included. Unchanged too when there is no order.
 */
export function withObservedOrder(
	provider: string,
	error: unknown,
	order: PaymentObservedOrder | undefined,
): unknown {
	if (order === undefined || observedOrderOf(error) !== undefined) return error;
	if (error instanceof PaymentPluginError) {
		const cause =
			error.cause instanceof PaymentProviderError
				? withObservedOrder(provider, error.cause, order)
				: new PaymentProviderError(provider, error.message, {
						...(error.cause === undefined ? {} : { cause: error.cause }),
						rejected: error.rejected,
						order,
					});
		return new PaymentPluginError(error.code, error.message, cause, { rejected: error.rejected });
	}
	if (error instanceof PaymentProviderError) {
		return new PaymentProviderError(error.provider, error.message, {
			...(error.status === undefined ? {} : { status: error.status }),
			body: error.body,
			cause: error.cause,
			rejected: error.rejected,
			providerCode: error.providerCode,
			rateLimited: error.rateLimited,
			discrepancy: error.discrepancy,
			refundIds: error.refundIds,
			voidIds: error.voidIds,
			evidence: error.evidence,
			unexplained: error.unexplained,
			captures: error.captures,
			order,
			foreign: error.foreign,
			notFound: error.notFound,
			scope: error.scope,
		});
	}
	const name = recognisedErrorName(error);
	return new PaymentProviderError(
		provider,
		`${provider}: the provider call failed (${name}) and its outcome is not known`,
		{ cause: Object.freeze({ name }), order },
	);
}

/**
 * The order a failed provider call observed (`PaymentProviderError.order`), on the error itself or
 * on a `PaymentProviderError` in its `cause` chain (an adapter's refusal wraps the provider error
 * that carries what its preflight read). The nearest one wins, and the whole chain is walked
 * (round 17, engine important 5): any number of contextual wrappers around the provider error keeps
 * its order visible, so `withObservedOrder` never attaches an earlier one over it. A chain that loops
 * back on itself stops at the first repeat. Undefined when none carries one.
 */
export function observedOrderOf(error: unknown): PaymentObservedOrder | undefined {
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current instanceof Error && !seen.has(current)) {
		seen.add(current);
		if (current instanceof PaymentProviderError && current.order !== undefined)
			return current.order;
		current = (current as { cause?: unknown }).cause;
	}
	return undefined;
}

/**
 * An adapter's identity refusal (round 18): the provider answered, but for another object, another
 * parent order (a refund of another charge or invoice), or another merchant account or mode. A
 * non-rejected `PaymentProviderError` marked `foreign`, so the operator's `verify-refunds` reports
 * the refund as `foreign` rather than `unreadable`. `body` is a diagnostic copy the adapter already
 * scrubbed. Exported for custom adapters: `fetchRefund` must throw one when the provider's record of
 * the refund names another order or account.
 */
export function identityRefusal(
	provider: string,
	message: string,
	init: {
		body?: unknown;
		cause?: unknown;
		order?: PaymentObservedOrder | undefined;
	} = {},
): PaymentProviderError {
	return new PaymentProviderError(provider, message, {
		...(init.body === undefined ? {} : { body: init.body }),
		...(init.cause === undefined ? {} : { cause: init.cause }),
		...(init.order === undefined ? {} : { order: init.order }),
		foreign: true,
	});
}

/**
 * An adapter's "no such refund" answer (round 32): the provider says the refund `fetchRefund` named
 * does not exist. A non-rejected `PaymentProviderError` marked `notFound`. Throw it only when the
 * provider's answer is about the refund itself (Tap answers an unknown refund ID with HTTP 400 and code
 * 9997 or 1160, not 404); a failed read of the order or invoice the adapter reads to answer is not one.
 * The plugin also recognises it as the `cause` of another error (`isRefundNotFound`). Exported for
 * custom adapters.
 */
export function refundNotFound(
	provider: string,
	message: string,
	init: { body?: unknown; cause?: unknown; order?: PaymentObservedOrder | undefined } = {},
): PaymentProviderError {
	return new PaymentProviderError(provider, message, {
		...(init.body === undefined ? {} : { body: init.body }),
		...(init.cause === undefined ? {} : { cause: init.cause }),
		...(init.order === undefined ? {} : { order: init.order }),
		notFound: true,
	});
}

/**
 * Whether `error`, or a `PaymentProviderError` in its `cause` chain, is a "no such refund" answer
 * (`PaymentProviderError.notFound`, `refundNotFound`, round 32), walked as `isIdentityRefusal` walks it.
 */
export function isRefundNotFound(error: unknown): boolean {
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current instanceof Error && !seen.has(current)) {
		seen.add(current);
		if (current instanceof PaymentProviderError && current.notFound) return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

/**
 * Whether `error`, or a `PaymentProviderError` in its `cause` chain, is an identity refusal
 * (`PaymentProviderError.foreign`, round 18). The chain is walked as `observedOrderOf` walks it, so a
 * contextual wrapper keeps the marker visible; a loop stops at the first repeat.
 */
export function isIdentityRefusal(error: unknown): boolean {
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current instanceof Error && !seen.has(current)) {
		seen.add(current);
		if (current instanceof PaymentProviderError && current.foreign) return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

/**
 * `error` marked as a discrepancy about the whole order (`PaymentProviderError.scope: "order"`,
 * round 19), when it is a typed discrepancy without a scope; anything else is returned unchanged. For
 * an adapter whose refund read checks the order before it looks the refund up.
 */
export function orderWideDiscrepancy(error: unknown): unknown {
	if (!(error instanceof PaymentProviderError) || !error.discrepancy || error.scope !== undefined)
		return error;
	return new PaymentProviderError(error.provider, error.message, {
		...(error.status === undefined ? {} : { status: error.status }),
		body: error.body,
		cause: error.cause,
		rejected: error.rejected,
		providerCode: error.providerCode,
		rateLimited: error.rateLimited,
		discrepancy: true,
		refundIds: error.refundIds,
		voidIds: error.voidIds,
		evidence: error.evidence,
		unexplained: error.unexplained,
		captures: error.captures,
		order: error.order,
		foreign: error.foreign,
		scope: "order",
	});
}

/**
 * Whether a typed discrepancy a read of refund `refundId` raised is about that refund (round 18,
 * engine important 1; round 19, engine blocker 4): the adapter's own `scope` when it set one
 * (`PaymentProviderError.scope`); otherwise it names the refund, or names no refund at all (the read
 * was about that refund alone). A discrepancy that names other refunds but not this one is
 * order-wide. Any error that is not a `PaymentProviderError` is about the refund.
 */
export function discrepancyAbout(error: unknown, refundId: string): boolean {
	if (!(error instanceof PaymentProviderError)) return true;
	if (error.scope !== undefined) return error.scope === "refund";
	return error.refundIds.length === 0 || error.refundIds.includes(refundId);
}

/**
 * The native refund and void IDs a typed discrepancy names (`PaymentProviderError.refundIds` and
 * `voidIds`), for the engine to add to the block it records. Empty for any other error.
 */
export function discrepancyIds(error: unknown): {
	refundIds: readonly string[];
	voidIds: readonly string[];
} {
	const { refundIds, voidIds } = discrepancyObservation(error);
	return { refundIds, voidIds };
}

/**
 * Everything a typed discrepancy carries for the block the engine records (P8): the IDs it names,
 * the money its rejected observation established (`PaymentProviderError.evidence`) and the money it
 * saw without an identifiable operation (`PaymentProviderError.unexplained`). Empty for any other
 * error.
 */
export function discrepancyObservation(error: unknown): {
	refundIds: readonly string[];
	voidIds: readonly string[];
	evidence: readonly ObservedMoneyOperation[];
	unexplained: Readonly<UnexplainedMoneyReport>;
	captures: readonly CaptureConflict[];
} {
	if (!(error instanceof PaymentProviderError) || !error.discrepancy)
		return { refundIds: [], voidIds: [], evidence: [], unexplained: {}, captures: [] };
	return {
		refundIds: error.refundIds,
		voidIds: error.voidIds,
		evidence: error.evidence,
		unexplained: error.unexplained,
		captures: error.captures,
	};
}

/** An error the engine marked as a money discrepancy (`plugins/validate.ts`, same registry symbol). */
function markedDiscrepancy(error: unknown): boolean {
	return (
		error instanceof Error && Reflect.get(error, Symbol.for("gcc-payments.discrepancy")) === true
	);
}

/**
 * True only for errors explicitly marked `rejected`: validation failed before any request, or the
 * mutation's own response proves the provider refused it. A bare HTTP status is never enough,
 * because a provider method may fail on a follow-up read after its mutation succeeded. Callers that
 * can verify through GET treat "already in target state" refusals as recoverable instead.
 */
export function isDefinitiveRejection(error: unknown): boolean {
	if (error instanceof PaymentPluginError) return error.rejected;
	return error instanceof PaymentProviderError && error.rejected;
}
