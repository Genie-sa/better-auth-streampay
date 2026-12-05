/**
 * Parsers for the JSON journals kept on `gccPaymentOrder`. This module imports nothing from the
 * rest of the engine, so the store, the reducer and the scheduler can all read the journals
 * without import cycles. Every reader validates the shape and throws on corruption: a journal the
 * engine cannot read must stop money from moving, never be treated as empty. Only the current
 * format is read: rows a pre-release build wrote (a callback without `totals`, an older journal
 * shape) are refused, never migrated, since nothing was released with them.
 */
import { isRecord } from "../core/guards";
import type { CanonicalStatus } from "../core/status";
import type { PaymentOrderTotals, PaymentRefundState } from "../core/types";

// ---------------------------------------------------------------------------------------------
// Money command journal

export type JournalOperation = "refund" | "void" | "cancel";

/** What a command targets and how the provider knows it, persisted before dispatch. */
export interface CommandTarget {
	operation: JournalOperation;
	/** The provider order the command acts on. Part of the command's identity. */
	providerOrderId: string;
	/** The provider request key sent with the command. */
	requestKey: string;
	/** The merchant reference (`merchantRefundId` for refunds). */
	reference: string;
	amountMinor?: number;
	currency?: string;
	/** The refund reason sent, so a re-send is the identical request. */
	reason?: string;
	/**
	 * Epoch ms of the reservation, which immediately precedes the first dispatch. It anchors the
	 * provider's replay window and never moves: a replay does not extend the provider's key lifetime.
	 */
	reservedAt: number;
}

export interface PendingCommand extends Partial<CommandTarget> {
	key: string;
	hash: string;
	/**
	 * The reservation's own ID. A reference freed by a release can name a new command later, so an
	 * operator resolves a command by this ID, never by its reference.
	 */
	id: string;
	/**
	 * Ownership of the latest dispatch. Every send first claims it in a guarded write, so exactly one
	 * worker sends, and evidence read for an older dispatch can never resolve a newer one.
	 */
	token?: string;
	/**
	 * Epoch ms until which a dispatch may still be running. The sending worker renews it while the
	 * provider call is open and sets it to the end time when the call returns, so no other worker acts
	 * on the command while it is live, nor within the in-flight grace after it.
	 */
	leaseUntil?: number;
	state: "pending";
}

/**
 * What an operator confirmed applied before any provider read recorded it: the command's target,
 * plus the native refund ID when the operator named one. While it is set, a refund's amount stays
 * reserved and the order stays scheduled; the write that records the provider operation clears it
 * and saves that operation's verified native ID in the command's result.
 */
export interface OperatorHold extends Partial<CommandTarget> {
	refundId?: string;
	/**
	 * Several native refund IDs the operator named for one refund the provider split into parts
	 * recorded without the request's identity. Together they must carry the held amount.
	 */
	refundIds?: string[];
	/**
	 * The refunds a provisional, reference-only match had named, which the operator corrected away
	 * from: they never answer this hold, by the operator's named IDs or by identity.
	 */
	rejectedRefundIds?: string[];
	/**
	 * Round 30 (engine important 2): the engine reopened a refund command it had saved as failed,
	 * because a live refund later carried the command's confirmed request key (see
	 * `CompletedCommand.failedTarget`). No operator applied it: its result says `resolvedByOperator`
	 * only once an operator names its refunds or assigns them.
	 */
	reopened?: true;
}

/**
 * The request a completed refund command was attributed to by its merchant reference alone (P5).
 * Such an attribution rests on the reference being unique among the operations the order has seen,
 * which a later read can disprove, so every write checks it again.
 */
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
	/** Set while an operator-applied command waits for a provider read to record its operation. */
	awaiting?: OperatorHold;
	/** Set when the command's operations were attributed to it by merchant reference alone. */
	binding?: RefundBinding;
	/**
	 * The dispatch fields of a command a read completed provisionally (a `binding`) while its own
	 * request may still be on the wire: the dispatch token, the lease its sending worker renews, and
	 * the reservation time. Operator decisions on the command wait out the lease and in-flight grace
	 * exactly as for a pending command; the command's own reply or other evidence drops them. Round 31
	 * (engine important 1): a read that completes a refund command by evidence while its dispatch may
	 * still be active keeps them too (a result saved as failed, its reopened hold), so neither
	 * `resolve-command` nor `resolve-refund-owner` decides on it while its request may be on the wire.
	 */
	token?: string;
	leaseUntil?: number;
	reservedAt?: number;
	/**
	 * Derived on every write: the `binding` does not single out the command's operations (another
	 * candidate carries the reference, or the provider takes several refunds, so a reference can carry
	 * an independent refund while the command's own request still lands). The command's amount is then
	 * reserved again beside the money its operations book, until the reference is unique again on a
	 * single-refund provider, or the command's key, its own reply or an operator's named ID proves it.
	 */
	unproven?: true;
	/**
	 * Round 30 (engine important 2): the target of a refund command saved as failed (its request key,
	 * amount, reference). A failure under the confirmed key proves the request failed only while no part
	 * of it moved money. When a live refund later carries the same confirmed key (a provider that split
	 * the request and reported the failed part first), the saved failure contradicts the books: the
	 * command is reopened as a hold on this target (`OperatorHold.reopened`), which reserves its amount
	 * again until the parts add up or an operator names or assigns them. An operator naming refunds on
	 * such a result corrects it the same way. Round 31 (engine important 3): a split saved at its live
	 * parts, below the command's amount, keeps it too, so a live part under the key that the result does
	 * not name (one the operator missed) reopens the command the same way.
	 */
	failedTarget?: RefundBinding;
}

/**
 * A command an operator released. It no longer holds its reference (its key is derived from its
 * ID), and it is kept so that repeating the resolution answers from it instead of acting on a
 * newer command that reuses the reference.
 */
export interface ReleasedCommand {
	key: string;
	hash: string;
	id: string;
	state: "released";
	operation?: JournalOperation;
	reference?: string;
	/**
	 * Round 28 (engine blocker 2): live refunds that carried the command's request key only as observed,
	 * which the operator disowned when releasing it (`resolve-command` `not_applied` with
	 * `disownRefundIds`), sorted. Audit only: the refunds stay booked under their native IDs.
	 */
	disownedRefundIds?: string[];
	/** With `disownedRefundIds`: the request key the disowned refunds carried. */
	requestKey?: string;
	/**
	 * Round 32 (engine nit 1): the refunds the released hold named that the order never recorded and
	 * whose own provider read, made for the release, showed no money (`unshownHeldRefunds`), sorted.
	 * Audit only, with the operator who released it (`actor`).
	 */
	unshownRefundIds?: string[];
	/** With `unshownRefundIds`: the authenticated admin user who released the command. */
	actor?: string;
}

export type JournalEntry = PendingCommand | CompletedCommand | ReleasedCommand;

/**
 * After a dispatch ends (or its lease lapses), its request may still be in flight at the provider.
 * Within this grace no other worker re-sends it or resolves it from a lookup.
 */
export const IN_FLIGHT_GRACE_MS = 60_000;

/**
 * Whether a dispatch of the command may still be running or in flight: its lease is live, or it
 * ended less than `IN_FLIGHT_GRACE_MS` ago. Elapsed time only gates when a re-send or a lookup may
 * be acted on; it never settles money. A completed command carries the dispatch fields only when a
 * read completed it while its own request may still be on the wire (`CompletedCommand.token`).
 */
export function dispatchMayBeActive(
	entry: { leaseUntil?: number | undefined; reservedAt?: number | undefined },
	now = Date.now(),
): boolean {
	const quietFrom = entry.leaseUntil ?? entry.reservedAt;
	return quietFrom !== undefined && now < quietFrom + IN_FLIGHT_GRACE_MS;
}

/** The journal key of a released command, which can never collide with a live command's key. */
export function releasedKey(id: string): string {
	return `released:${id}`;
}

/**
 * The completed journal entry for `entry`, keeping its reservation ID. A refund command whose result
 * is a failure keeps its target (`failedTarget`, round 30), unless an operator hold waits on it.
 */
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

/**
 * The target a refund command saved as failed keeps (`CompletedCommand.failedTarget`, round 30), or
 * undefined: only a refund command with a request key, an amount and a reference whose result is a
 * failure, or (round 31) a split settled at its live parts for less than the command's amount.
 */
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

/** The target fields a pending command or an operator hold carries. */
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

/** A `RefundBinding`, or undefined. */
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

/** Every entry carries the ID it was reserved with; an entry without one is a corrupt journal. */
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

/** Completed commands an operator confirmed whose provider operation no read has recorded yet. */
export function awaitingCommands(
	value?: string | null,
): Array<CompletedCommand & { awaiting: OperatorHold }> {
	return readCommands(value).filter(
		(entry): entry is CompletedCommand & { awaiting: OperatorHold } =>
			entry.state === "completed" && entry.awaiting !== undefined,
	);
}

/** Refund money an operator confirmed that no provider read has recorded yet. */
export function operatorHeldRefundMinor(value?: string | null): number {
	return awaitingCommands(value)
		.filter((entry) => entry.awaiting.operation === "refund")
		.reduce((sum, entry) => sum + (entry.awaiting.amountMinor ?? 0), 0);
}

// ---------------------------------------------------------------------------------------------
// Callback outbox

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

/** The order's booked money after the write that owed a callback (P-G). Authoritative. */
export type CallbackTotals = PaymentOrderTotals;

interface CallbackBase {
	/**
	 * Stable across redeliveries: merchants dedupe on it, since delivery is at-least-once. Built by
	 * `operationCallbackId` and `orderCallbackId` in the ledger module, whose encoding cannot collide
	 * with any native ID.
	 */
	id: string;
	/** The order's booked totals once the write that owed this callback committed. */
	totals: CallbackTotals;
}

export type OwedCallback =
	| (CallbackBase & {
			type: "captured";
			operationId: string;
			/** The change in the capture's booked amount: negative only for a `correction`. */
			amountMinor: number;
			currency: string;
			/**
			 * An operator's decision lowered the booked capture below what was announced (round 21,
			 * `resolve-capture`): `amountMinor` is negative and `totals` carry the corrected amounts.
			 */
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
			/** The reversal that books most of the order's void total now (ties: lowest ledger key). */
			operationId: string;
			/**
			 * The change in the order's booked void total since the previous `voided` callback: positive
			 * when a reversal books money, negative when a later report reduced what reversals book.
			 * Informational; `totals.voidedAmountMinor` is authoritative.
			 */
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
	/** Consecutive failed deliveries of the head callback, for backoff. */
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

/** A callback as the reducer builds it, before the write's totals are attached. */
export type OwedCallbackInput = OwedCallback extends infer Callback
	? Callback extends OwedCallback
		? Omit<Callback, "totals">
		: never
	: never;

/** A callback's event without the totals its write attached, keys sorted: what an ID must name. */
function callbackEvent(entry: OwedCallback): string {
	const { totals: _totals, ...event } = entry;
	return JSON.stringify(
		Object.fromEntries(Object.entries(event).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
	);
}

/** Money callbacks: their IDs come from the operation and its amounts (`operationCallbackId`). */
const MONEY_CALLBACKS: ReadonlySet<OwedCallback["type"]> = new Set([
	"captured",
	"refunded",
	"refundPending",
	"refundFailed",
	"voided",
]);

/**
 * Appends newly owed callbacks, skipping IDs that are already waiting. A money callback's ID names
 * exactly one event (round 22, engine blocker 3): the same ID owed again for a different money event
 * would be dropped here and deduplicated away by the merchant, so it fails the write instead of
 * losing money silently. A status callback's ID carries the order version of the write that owed it
 * (`orderCallbackId`), which every guarded write advances, so a repeat is a replay of that write.
 */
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

// ---------------------------------------------------------------------------------------------
// Checkout attempt

/**
 * What the provider returned for the order's checkout. The hosted payment URL is a bearer link and
 * is never stored: a replay reads it fresh from the provider.
 */
export interface SavedCheckoutResult {
	providerOrderId: string;
	providerCheckoutId: string;
	status: CanonicalStatus;
	expiresAt?: string;
	/** Found again through recovery after the create response was lost. */
	recovered?: true;
}

/** The order's one provider checkout, from reservation to its integration hook. */
export interface CheckoutAttempt {
	hash: string;
	/** The provider request key (`PaymentCheckoutInput.idempotencyKey`). */
	requestKey?: string;
	/** Seeds the return token, so a replayed create carries the same return URL. */
	tokenNonce?: string;
	/** Epoch ms of the reservation, just before the first create: anchors a replayable create. */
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
