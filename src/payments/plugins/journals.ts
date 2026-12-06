// Every reader throws on corruption: an unreadable journal must stop money, never read as empty.
import { isRecord } from "../core/guards";
import type { CanonicalStatus } from "../core/status";
import type { PaymentOrderTotals, PaymentRefundState } from "../core/types";
import {
	finite,
	flag,
	int,
	type Loose,
	list,
	oneOf,
	opt,
	part,
	rec,
	type Spec,
	str,
	text,
} from "./field-spec";

export type JournalOperation = "refund" | "void" | "cancel";

export interface CommandTarget {
	operation: JournalOperation;
	providerOrderId: string;
	requestKey: string;
	reference: string;
	amountMinor?: number;
	currency?: string;
	reason?: string;
	reservedAt: number;
}

export interface PendingCommand extends Partial<CommandTarget> {
	key: string;
	hash: string;
	id: string;
	token?: string;
	leaseUntil?: number;
	state: "pending";
}

export interface OperatorHold extends Partial<CommandTarget> {
	refundId?: string;
	refundIds?: string[];
	rejectedRefundIds?: string[];
	reopened?: true;
}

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
	token?: string;
	leaseUntil?: number;
	reservedAt?: number;
	unproven?: true;
	failedTarget?: RefundBinding;
}

export interface ReleasedCommand {
	key: string;
	hash: string;
	id: string;
	state: "released";
	operation?: JournalOperation;
	reference?: string;
	disownedRefundIds?: string[];
	requestKey?: string;
	unshownRefundIds?: string[];
	actor?: string;
}

export type JournalEntry = PendingCommand | CompletedCommand | ReleasedCommand;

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
const optStr = opt(str);
const TARGET: Spec<CommandTarget> = {
	operation: opt(part((value) => OPERATIONS.has(String(value)))),
	providerOrderId: optStr,
	requestKey: optStr,
	reference: optStr,
	currency: optStr,
	reason: optStr,
	amountMinor: opt(int),
	reservedAt: opt(finite),
};
const COMMAND = rec<PendingCommand>({
	key: str,
	hash: str,
	id: text,
	state: part((value) => COMMAND_STATES.has(String(value))),
	token: optStr,
	leaseUntil: opt(finite),
	...TARGET,
});
const RELEASED = rec({
	disownedRefundIds: opt(list(text, 1)),
	unshownRefundIds: opt(list(text, 1)),
	actor: optStr,
});
const BINDING = rec<RefundBinding>({
	providerOrderId: optStr,
	requestKey: optStr,
	reference: str,
	amountMinor: int,
	currency: optStr,
});
const COMPLETED = rec({
	result: part(isRecord),
	awaiting: opt(
		rec<OperatorHold>({
			...TARGET,
			refundId: optStr,
			refundIds: opt(list(text, 1)),
			rejectedRefundIds: opt(list(text)),
			reopened: flag,
		}),
	),
	binding: opt(BINDING),
	unproven: part(
		(value, entry) => value === undefined || (value === true && entry.binding !== undefined),
	),
	failedTarget: part(
		(value, entry) =>
			value === undefined ||
			(BINDING.ok(value) && typeof value.requestKey === "string" && entry.awaiting === undefined),
	),
});

const validEntry = (entry: Loose) =>
	COMMAND.ok(entry) &&
	(entry.state === "released"
		? RELEASED.ok(entry)
		: entry.state !== "completed" || COMPLETED.ok(entry));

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

export type CallbackTotals = PaymentOrderTotals;

interface CallbackBase {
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
			operationId: string;
			amountMinor?: number;
	  })
	| (CallbackBase & { type: "authorized" | "canceled" | "expired" })
	| (CallbackBase & { type: "declined"; reason?: string })
	| (CallbackBase & { type: "statusChange"; from: CanonicalStatus; to: CanonicalStatus });

interface CallbackLease {
	token: string;
	until: number;
}

export interface CallbackOutbox {
	owed: OwedCallback[];
	lease?: CallbackLease;
	failures?: number;
}

const OUTBOX = rec<CallbackOutbox>({
	owed: list(
		rec({
			id: str,
			type: oneOf(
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
			),
			totals: rec({ capturedAmountMinor: int, refundedAmountMinor: int, voidedAmountMinor: int }),
		}),
	),
	lease: opt(rec<CallbackLease>({ token: str, until: finite })),
	failures: opt(int),
});

export function readCallbacks(value?: string | null): CallbackOutbox {
	if (!value) return { owed: [] };
	const parsed: unknown = JSON.parse(value);
	if (!OUTBOX.ok(parsed))
		throw new Error(
			"gcc-payments: invalid callback outbox (rows written by a pre-release build are not supported)",
		);
	return parsed as CallbackOutbox;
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

// The same money callback ID owed for a different event fails: the merchant would dedupe it away.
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
	tokenNonce?: string;
	startedAt?: number;
	result?: SavedCheckoutResult;
	hooked?: boolean;
	processingToken?: string;
	processingUntil?: number;
}

const ATTEMPT = rec<CheckoutAttempt>({
	hash: str,
	requestKey: optStr,
	tokenNonce: optStr,
	startedAt: opt(finite),
	result: opt(
		rec<SavedCheckoutResult>({
			providerOrderId: str,
			providerCheckoutId: str,
			status: str,
			expiresAt: optStr,
			recovered: flag,
		}),
	),
	hooked: opt(part((value) => typeof value === "boolean")),
	processingToken: optStr,
	processingUntil: opt(finite),
});

export function parseCheckoutAttempt(value: string | null | undefined): CheckoutAttempt | null {
	if (!value) return null;
	const attempt: unknown = JSON.parse(value);
	if (!ATTEMPT.ok(attempt)) throw new Error("gcc-payments: invalid checkout attempt journal");
	return attempt as CheckoutAttempt;
}
