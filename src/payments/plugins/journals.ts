// Parsers for the JSON journals on `gccPaymentOrder`. Imports nothing from the engine, to avoid cycles.
// Every reader throws on corruption: an unreadable journal must stop money, never read as empty.
import { isRecord } from "../core/guards";
import type { CanonicalStatus } from "../core/status";
import type { PaymentOrderTotals, PaymentRefundState } from "../core/types";

export type JournalOperation = "refund" | "void" | "cancel";

export interface CommandTarget {
	operation: JournalOperation;
	providerOrderId: string;
	requestKey: string;
	reference: string;
	amountMinor?: number;
	currency?: string;
	reason?: string;
	// Anchors the provider's replay window and never moves.
	reservedAt: number;
}

export interface PendingCommand extends Partial<CommandTarget> {
	key: string;
	hash: string;
	// A released reference can name a new command, so an operator resolves by this ID, never by reference.
	id: string;
	// Every send first claims the token in a guarded write, so one worker sends and evidence read for an
	// older dispatch never resolves a newer one.
	token?: string;
	// Renewed while the provider call is open. No other worker acts before it, or within the in-flight
	// grace after it.
	leaseUntil?: number;
	state: "pending";
}

// While set, a refund's amount stays reserved and the order stays scheduled.
export interface OperatorHold extends Partial<CommandTarget> {
	refundId?: string;
	// Together they must carry the held amount.
	refundIds?: string[];
	// Refunds the operator corrected away from. They never answer this hold.
	rejectedRefundIds?: string[];
	// The engine reopened a failed refund command after a live refund carried its confirmed key.
	reopened?: true;
}

// A reference-only attribution rests on the reference staying unique, so every write checks it again.
export interface RefundBinding {
	providerOrderId?: string;
	requestKey?: string;
	reference: string;
	amountMinor: number;
	currency?: string;
}

export interface CompletedCommand {
	key: string;
	hash: string;
	id: string;
	state: "completed";
	result: Record<string, unknown>;
	awaiting?: OperatorHold;
	binding?: RefundBinding;
	// Kept while the command's own request may still be on the wire, so operator decisions wait out the
	// lease and in-flight grace.
	token?: string;
	leaseUntil?: number;
	reservedAt?: number;
	// Derived on every write: the binding does not single out the command's operations, so the command's
	// amount is reserved again beside them.
	unproven?: true;
	// A failure under the confirmed key holds only while no part of the request moved money. A live refund
	// carrying that key later reopens the command as a hold on this target.
	failedTarget?: RefundBinding;
}

// Kept so that repeating the resolution answers from it, not from a newer command reusing the reference.
export interface ReleasedCommand {
	key: string;
	hash: string;
	id: string;
	state: "released";
	operation?: JournalOperation;
	reference?: string;
	// Audit only: the refunds stay booked under their native IDs.
	disownedRefundIds?: string[];
	requestKey?: string;
	unshownRefundIds?: string[];
	actor?: string;
}

export type JournalEntry = PendingCommand | CompletedCommand | ReleasedCommand;

// A dispatch's request may still be in flight after it ends. Within this grace nobody re-sends it or
// resolves it from a lookup.
export const IN_FLIGHT_GRACE_MS = 60_000;

// Elapsed time only gates when a re-send or a lookup may act. It never settles money.
export function dispatchMayBeActive(
	entry: { leaseUntil?: number | undefined; reservedAt?: number | undefined },
	now = Date.now(),
): boolean {
	const quietFrom = entry.leaseUntil ?? entry.reservedAt;
	return quietFrom !== undefined && now < quietFrom + IN_FLIGHT_GRACE_MS;
}

export function releasedKey(id: string): string {
	return `released:${id}`;
}

export function completedEntry(
	entry: Pick<JournalEntry, "key" | "hash" | "id"> & Partial<CommandTarget>,
	result: Record<string, unknown>,
	awaiting?: OperatorHold,
	binding?: RefundBinding,
): CompletedCommand {
	const failedTarget = awaiting ? undefined : failedRefundTarget(entry, result);
	return {
		key: entry.key,
		hash: entry.hash,
		id: entry.id,
		state: "completed",
		result,
		...(awaiting ? { awaiting } : {}),
		...(binding ? { binding } : {}),
		...(failedTarget ? { failedTarget } : {}),
	};
}

export function failedRefundTarget(
	target: Partial<CommandTarget>,
	result: Record<string, unknown>,
): RefundBinding | undefined {
	if (target.operation !== "refund") return undefined;
	const { requestKey, amountMinor, reference, providerOrderId, currency } = target;
	if (requestKey === undefined || amountMinor === undefined || reference === undefined)
		return undefined;
	const short = typeof result.amountMinor === "number" && result.amountMinor < amountMinor;
	if (result.state !== "failed" && !short) return undefined;
	return {
		reference,
		amountMinor,
		requestKey,
		...(providerOrderId !== undefined ? { providerOrderId } : {}),
		...(currency !== undefined ? { currency } : {}),
	};
}

const OPERATIONS: ReadonlySet<string> = new Set<JournalOperation>(["refund", "void", "cancel"]);
const COMMAND_STATES: ReadonlySet<string> = new Set(["pending", "completed", "released"]);

function optionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

function optionalNumber(value: unknown): boolean {
	return value === undefined || Number.isFinite(value);
}

function validTarget(entry: Record<string, unknown>): boolean {
	return (
		(entry.operation === undefined || OPERATIONS.has(String(entry.operation))) &&
		optionalString(entry.providerOrderId) &&
		optionalString(entry.requestKey) &&
		optionalString(entry.reference) &&
		optionalString(entry.currency) &&
		optionalString(entry.reason) &&
		(entry.amountMinor === undefined || Number.isSafeInteger(entry.amountMinor)) &&
		optionalNumber(entry.reservedAt)
	);
}

function validEntry(entry: unknown): boolean {
	if (
		!isRecord(entry) ||
		typeof entry.key !== "string" ||
		typeof entry.hash !== "string" ||
		typeof entry.id !== "string" ||
		entry.id.length === 0 ||
		!COMMAND_STATES.has(String(entry.state)) ||
		!optionalString(entry.token) ||
		!optionalNumber(entry.leaseUntil) ||
		!validTarget(entry)
	)
		return false;
	if (entry.state === "released")
		return (
			[entry.disownedRefundIds, entry.unshownRefundIds].every(
				(ids) =>
					ids === undefined ||
					(Array.isArray(ids) &&
						ids.length > 0 &&
						ids.every((id) => typeof id === "string" && id.length > 0)),
			) && optionalString(entry.actor)
		);
	if (entry.state !== "completed") return true;
	const { awaiting, binding } = entry;
	return (
		isRecord(entry.result) &&
		(awaiting === undefined ||
			(isRecord(awaiting) &&
				validTarget(awaiting) &&
				optionalString(awaiting.refundId) &&
				(awaiting.refundIds === undefined ||
					(Array.isArray(awaiting.refundIds) &&
						awaiting.refundIds.length > 0 &&
						awaiting.refundIds.every((id) => typeof id === "string" && id.length > 0))) &&
				(awaiting.rejectedRefundIds === undefined ||
					(Array.isArray(awaiting.rejectedRefundIds) &&
						awaiting.rejectedRefundIds.every((id) => typeof id === "string" && id.length > 0))) &&
				(awaiting.reopened === undefined || awaiting.reopened === true))) &&
		validBinding(binding) &&
		(entry.unproven === undefined || (entry.unproven === true && binding !== undefined)) &&
		(entry.failedTarget === undefined ||
			(validBinding(entry.failedTarget) &&
				isRecord(entry.failedTarget) &&
				typeof entry.failedTarget.requestKey === "string" &&
				awaiting === undefined))
	);
}

function validBinding(binding: unknown): boolean {
	return (
		binding === undefined ||
		(isRecord(binding) &&
			typeof binding.reference === "string" &&
			Number.isSafeInteger(binding.amountMinor) &&
			optionalString(binding.providerOrderId) &&
			optionalString(binding.requestKey) &&
			optionalString(binding.currency))
	);
}

export function readCommands(value?: string | null): JournalEntry[] {
	if (!value) return [];
	const parsed: unknown = JSON.parse(value);
	if (!Array.isArray(parsed) || !parsed.every(validEntry))
		throw new Error(
			"gcc-payments: invalid money command journal (rows written by a pre-release build are not supported)",
		);
	const entries = parsed as JournalEntry[];
	if (new Set(entries.map((entry) => entry.key)).size !== entries.length)
		throw new Error("gcc-payments: duplicate money commands");
	if (new Set(entries.map((entry) => entry.id)).size !== entries.length)
		throw new Error("gcc-payments: duplicate money command IDs");
	return entries;
}

export function pendingCommands(value?: string | null): PendingCommand[] {
	return readCommands(value).filter((entry): entry is PendingCommand => entry.state === "pending");
}

export function awaitingCommands(
	value?: string | null,
): Array<CompletedCommand & { awaiting: OperatorHold }> {
	return readCommands(value).filter(
		(entry): entry is CompletedCommand & { awaiting: OperatorHold } =>
			entry.state === "completed" && entry.awaiting !== undefined,
	);
}

export type CallbackType =
	| "authorized"
	| "captured"
	| "refunded"
	| "refundPending"
	| "refundFailed"
	| "voided"
	| "canceled"
	| "expired"
	| "declined"
	| "statusChange";

export const CALLBACK_TYPES: ReadonlySet<CallbackType> = new Set([
	"authorized",
	"captured",
	"refunded",
	"refundPending",
	"refundFailed",
	"voided",
	"canceled",
	"expired",
	"declined",
	"statusChange",
]);

export type CallbackTotals = PaymentOrderTotals;

interface CallbackBase {
	// Stable across redeliveries: merchants dedupe on it, since delivery is at-least-once.
	id: string;
	totals: CallbackTotals;
}

export type OwedCallback =
	| (CallbackBase & {
			type: "captured";
			operationId: string;
			// Negative only for a `correction`.
			amountMinor: number;
			currency: string;
			correction?: true;
	  })
	| (CallbackBase & {
			type: "refunded" | "refundPending" | "refundFailed";
			operationId: string;
			amountMinor: number;
			currency: string;
			state: PaymentRefundState;
	  })
	| (CallbackBase & {
			type: "voided";
			// Ties go to the lowest ledger key.
			operationId: string;
			// Informational: `totals.voidedAmountMinor` is authoritative.
			amountMinor?: number;
	  })
	| (CallbackBase & { type: "authorized" | "canceled" | "expired" })
	| (CallbackBase & { type: "declined"; reason?: string })
	| (CallbackBase & { type: "statusChange"; from: CanonicalStatus; to: CanonicalStatus });

export interface CallbackLease {
	token: string;
	until: number;
}

export interface CallbackOutbox {
	owed: OwedCallback[];
	lease?: CallbackLease;
	failures?: number;
}

export function readCallbacks(value?: string | null): CallbackOutbox {
	if (!value) return { owed: [] };
	const parsed: unknown = JSON.parse(value);
	if (
		!isRecord(parsed) ||
		!Array.isArray(parsed.owed) ||
		parsed.owed.some(
			(entry) =>
				!isRecord(entry) ||
				typeof entry.id !== "string" ||
				typeof entry.type !== "string" ||
				!CALLBACK_TYPES.has(entry.type as CallbackType) ||
				!isRecord(entry.totals) ||
				!Number.isSafeInteger(entry.totals.capturedAmountMinor) ||
				!Number.isSafeInteger(entry.totals.refundedAmountMinor) ||
				!Number.isSafeInteger(entry.totals.voidedAmountMinor),
		) ||
		(parsed.lease !== undefined &&
			(!isRecord(parsed.lease) ||
				typeof parsed.lease.token !== "string" ||
				!Number.isFinite(parsed.lease.until))) ||
		(parsed.failures !== undefined && !Number.isSafeInteger(parsed.failures))
	)
		throw new Error(
			"gcc-payments: invalid callback outbox (rows written by a pre-release build are not supported)",
		);
	return parsed as unknown as CallbackOutbox;
}

export function writeCallbacks(outbox: CallbackOutbox): string | null {
	if (outbox.owed.length === 0 && !outbox.lease) return null;
	return JSON.stringify({
		owed: outbox.owed,
		...(outbox.lease ? { lease: outbox.lease } : {}),
		...(outbox.failures ? { failures: outbox.failures } : {}),
	});
}

export type OwedCallbackInput = OwedCallback extends infer Callback
	? Callback extends OwedCallback
		? Omit<Callback, "totals">
		: never
	: never;

function callbackEvent(entry: OwedCallback): string {
	const { totals: _totals, ...event } = entry;
	return JSON.stringify(
		Object.fromEntries(Object.entries(event).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
	);
}

const MONEY_CALLBACKS: ReadonlySet<OwedCallback["type"]> = new Set([
	"captured",
	"refunded",
	"refundPending",
	"refundFailed",
	"voided",
]);

// A money callback's ID names exactly one event. The same ID owed again for a different event fails
// the write, since the merchant would deduplicate it away.
export function appendCallbacks(
	value: string | null | undefined,
	owed: OwedCallback[],
): string | null {
	const outbox = readCallbacks(value);
	const known = new Map(outbox.owed.map((entry) => [entry.id, callbackEvent(entry)]));
	const added: OwedCallback[] = [];
	for (const entry of owed) {
		const event = callbackEvent(entry);
		const seen = known.get(entry.id);
		if (seen !== undefined && seen !== event && MONEY_CALLBACKS.has(entry.type))
			throw new Error(
				`gcc-payments: callback ${entry.id} was owed for two different events; refusing to drop one`,
			);
		if (seen !== undefined) continue;
		known.set(entry.id, event);
		added.push(entry);
	}
	return writeCallbacks({ ...outbox, owed: [...outbox.owed, ...added] });
}

// The hosted payment URL is a bearer link and is never stored.
export interface SavedCheckoutResult {
	providerOrderId: string;
	providerCheckoutId: string;
	status: CanonicalStatus;
	expiresAt?: string;
	recovered?: true;
}

export interface CheckoutAttempt {
	hash: string;
	requestKey?: string;
	// Seeds the return token, so a replayed create carries the same return URL.
	tokenNonce?: string;
	startedAt?: number;
	result?: SavedCheckoutResult;
	hooked?: boolean;
	processingToken?: string;
	processingUntil?: number;
}

function isSavedResult(value: unknown): value is SavedCheckoutResult {
	return (
		isRecord(value) &&
		typeof value.providerOrderId === "string" &&
		typeof value.providerCheckoutId === "string" &&
		typeof value.status === "string" &&
		optionalString(value.expiresAt) &&
		(value.recovered === undefined || value.recovered === true)
	);
}

export function parseCheckoutAttempt(value: string | null | undefined): CheckoutAttempt | null {
	if (!value) return null;
	const attempt: unknown = JSON.parse(value);
	if (
		!isRecord(attempt) ||
		typeof attempt.hash !== "string" ||
		!optionalString(attempt.requestKey) ||
		!optionalString(attempt.tokenNonce) ||
		!optionalNumber(attempt.startedAt) ||
		!optionalString(attempt.processingToken) ||
		!optionalNumber(attempt.processingUntil) ||
		(attempt.hooked !== undefined && typeof attempt.hooked !== "boolean") ||
		(attempt.result !== undefined && !isSavedResult(attempt.result))
	)
		throw new Error("gcc-payments: invalid checkout attempt journal");
	return attempt as unknown as CheckoutAttempt;
}
