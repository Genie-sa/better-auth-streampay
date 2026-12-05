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
	/** The provider throttled the request (HTTP 429, or Tap code 1225 sent as HTTP 400). */
	readonly rateLimited: boolean;
	/** Money does not add up. The engine blocks refunds and voids until a consistent read. */
	readonly discrepancy: boolean;
	/** With `discrepancy`: native refund IDs the rejected observation needs explained. */
	readonly refundIds: readonly string[];
	/** With `discrepancy`: native void IDs, like `refundIds`. */
	readonly voidIds: readonly string[];
	/** With `discrepancy`: live refund and void money the rejected read established, with sources. */
	readonly evidence: readonly ObservedMoneyOperation[];
	/** Money the observation saw with no identifiable operation. Only an operator can clear it. */
	readonly unexplained: Readonly<UnexplainedMoneyReport>;
	/** With `discrepancy`: copies of one payment that disagree on its gross capture. */
	readonly captures: readonly CaptureConflict[];
	/** The order the adapter read during the failed operation, so its money is not lost. */
	readonly order?: PaymentObservedOrder | undefined;
	/** The provider answered for another object, order or account. Never implies `rejected`. */
	readonly foreign: boolean;
	/** The named refund does not exist. Never set from a bare 404, which may be about the order. */
	readonly notFound: boolean;
	/** With `discrepancy`: whether it concerns the whole order or the called refund. */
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
			refundIds?: readonly string[] | undefined;
			voidIds?: readonly string[] | undefined;
			evidence?: readonly ObservedMoneyOperation[] | undefined;
			unexplained?: UnexplainedMoneyReport | undefined;
			captures?: readonly CaptureConflict[] | undefined;
			order?: PaymentObservedOrder | undefined;
			foreign?: boolean;
			notFound?: boolean;
			scope?: "order" | "refund" | undefined;
		},
	) {
		super(message);
		brandInstance(this, PROVIDER_ERROR_BRAND);
		this.captures = captureConflicts(init?.captures);
		// An attached order never carries more of a disputed capture than every copy proved.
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
	reportsAlready(states: readonly string[]): boolean {
		if (this.status !== 400 && this.status !== 409 && this.status !== 422) return false;
		const pattern = new RegExp(`\\balready\\s+(?:been\\s+)?(?:${states.join("|")})\\b`, "i");
		return providerMessages(this.body).some((message) => pattern.test(message));
	}
}
recogniseBrand(PaymentProviderError, PROVIDER_ERROR_BRAND);
function nativeIds(ids: readonly unknown[] | undefined): readonly string[] {
	if (!Array.isArray(ids)) return Object.freeze([]);
	const distinct = new Set<string>();
	for (const id of ids) if (typeof id === "string" && id.length > 0) distinct.add(id);
	return Object.freeze([...distinct]);
}

/** One copy's view of a payment's gross capture. */
export interface ObservedCapture {
	source: "detail" | "list";
	status: string;
	capturedMinor: number;
}

/** Copies of one payment that disagree on its gross capture. The smallest is the proven amount. */
export interface CaptureConflict {
	id: string;
	currency: string;
	observations: readonly ObservedCapture[];
}

export function captureConflictRange(conflict: CaptureConflict): {
	provenMinor: number;
	claimedMinor: number;
} {
	const amounts = conflict.observations.map((observation) => observation.capturedMinor);
	return { provenMinor: Math.min(...amounts), claimedMinor: Math.max(...amounts) };
}

/** A conflict applies only when ID and currency both match. The smallest proven amount wins. */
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

const STATUS_WORD = /^[a-z][a-z_]{0,31}$/;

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

/** Money an observation saw without an identifiable operation. */
export interface UnexplainedMoneyReport {
	refundMinor?: number;
	voidMinor?: number;
}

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

/** One money operation a rejected observation established, and where it was read. */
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

/** One schema issue: Zod's issue code and a sanitized path. */
export interface ProviderValidationIssue {
	readonly code: string;
	readonly path: readonly (string | number)[];
}

/** Schema failure cause with paths redacted and no messages: Zod errors can quote secrets. */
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

/** Nothing reached the mutation endpoint. A failed read before it keeps its status and flags. */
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

/** Error names diagnostics may repeat. Any other `name` is free text and shows as `Error`. */
const RECOGNISED_ERROR_NAMES: ReadonlySet<string> = new Set([
	"Error",
	"TypeError",
	"AbortError",
	"TimeoutError",
	"SyntaxError",
	"RangeError",
]);

export function recognisedErrorName(error: unknown): string {
	if (error instanceof PaymentProviderError) return "PaymentProviderError";
	if (error instanceof PaymentPluginError) return "PaymentPluginError";
	if (error instanceof ProviderValidationError) return "ProviderValidationError";
	const name = error instanceof Error ? error.name : undefined;
	return typeof name === "string" && RECOGNISED_ERROR_NAMES.has(name) ? name : "Error";
}

/** Attaches the order an adapter read before giving up. Unknown errors keep only their class name. */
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

/** The nearest order a failed provider call observed, walking the whole `cause` chain. */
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

/** The provider answered about another object, order or account. `fetchRefund` must throw it then. */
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

/** The provider says the named refund does not exist (Tap: HTTP 400 with code 9997 or 1160). */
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

/** A discrepancy that names other refunds but not this one is order-wide. */
export function discrepancyAbout(error: unknown, refundId: string): boolean {
	if (!(error instanceof PaymentProviderError)) return true;
	if (error.scope !== undefined) return error.scope === "refund";
	return error.refundIds.length === 0 || error.refundIds.includes(refundId);
}

export function discrepancyIds(error: unknown): {
	refundIds: readonly string[];
	voidIds: readonly string[];
} {
	const { refundIds, voidIds } = discrepancyObservation(error);
	return { refundIds, voidIds };
}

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

function markedDiscrepancy(error: unknown): boolean {
	return (
		error instanceof Error && Reflect.get(error, Symbol.for("gcc-payments.discrepancy")) === true
	);
}

/** True only when marked `rejected`: a follow-up read may fail after the mutation succeeded. */
export function isDefinitiveRejection(error: unknown): boolean {
	if (error instanceof PaymentPluginError) return error.rejected;
	return error instanceof PaymentProviderError && error.rejected;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
