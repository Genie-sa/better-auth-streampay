import { randomUUID } from "node:crypto";
import type { Where } from "better-auth";
import { PaymentPluginError } from "../core/errors";
import { ledgerKey } from "../core/ledger";
import type { PaymentProvider } from "../core/provider";
import { type CanonicalStatus, canTransition } from "../core/status";
import type { PaymentRefundState } from "../core/types";
import {
	type AttributionRules,
	attributionRules,
	bindHold,
	type ClaimMatch,
	commandRefundRequest,
	disownedFor,
	liveCarrier,
	matchClaim,
	matchOperations,
	ownersOf,
	type RefundClaim,
	refundImpossible,
	refundResponse,
	resultRefundIds,
	splitRefundResponse,
} from "./attribution";
import {
	appendCallbacks,
	type CallbackTotals,
	type CallbackType,
	type CompletedCommand,
	completedEntry,
	dispatchMayBeActive,
	failedRefundTarget,
	type JournalEntry,
	type OperatorHold,
	type OwedCallback,
	type OwedCallbackInput,
	type RefundBinding,
	readCommands,
} from "./journals";
import {
	bookedCaptureMinor,
	bookedForRequirement,
	cloneLedger,
	type DiscrepancyResolution,
	type DisputedCapture,
	deriveMoney,
	deriveStatus,
	distinctMinor,
	type IncompleteRead,
	isOpenRefund,
	type Ledger,
	type Money,
	operationCallbackId,
	orderCallbackId,
	type RefundEntry,
	type RefundRequest,
	raiseUnexplained,
	readLedger,
	recordFact,
	refundPlan,
	refundView,
	type ShownRefunds,
	type UnexplainedReport,
	type UnshownHold,
	type UnshownReport,
	unshownRefunds,
	writeLedger,
} from "./ledger";
import {
	bookCapture,
	type RefundTransitionInput,
	transitionCapture,
	transitionRefund,
} from "./money-state";
import { discrepancy } from "./validate";

export interface OrderRecord {
	id: string;
	userId?: string | null;
	provider: string;
	orderReferenceId: string;
	providerOrderId?: string | null;
	providerCheckoutId?: string | null;
	providerPaymentId?: string | null;
	status: string;
	amountMinor: number;
	currency: string;
	paymentMethod?: string | null;
	paymentBrand?: string | null;
	paymentLast4?: string | null;
	failureReason?: string | null;
	expiresAt?: Date | string | null;
	authorisedAt?: Date | string | null;
	capturedAt?: Date | string | null;
	canceledAt?: Date | string | null;
	capturedAmountMinor: number;
	refundedAmountMinor: number;
	pendingRefundAmountMinor?: number | null;
	voidedAmountMinor?: number | null;
	canceledAmountMinor?: number | null;
	refundable?: boolean | null;
	partialRefundable?: boolean | null;
	metadata?: string | null;
	returnTokenHash?: string | null;
	redirectUrls?: string | null;
	providerSummary?: string | null;
	checkoutAttempt?: string | null;
	moneyCommands?: string | null;
	/** The money ledger (`ledger.ts`): every provider operation's latest known state. */
	appliedOperations?: string | null;
	callbacks?: string | null;
	callbacksDueAt?: Date | string | null;
	nextReconcileAt?: Date | string | null;
	reconcileAttempts?: number | null;
	version?: number | null;
	createdAt: Date | string;
	updatedAt: Date | string;
}

export function orderWhere(provider: string, providerOrderId: string): Where[] {
	return [
		{ field: "provider", value: provider },
		{ field: "providerOrderId", value: providerOrderId },
	];
}

export function orderById(id: string): () => Where[] {
	return () => [{ field: "id", value: id }];
}

export type OrderFact =
	| {
			kind: "captured";
			id: string;
			amountMinor: number;
			currency: string;
	  }
	| {
			kind: "refund";
			id: string;
			amountMinor: number;
			currency: string;
			state: PaymentRefundState;
			reference?: string;
			requestKey?: string;
			/** The read only observed `requestKey`: it books the money but never completes a command. */
			keyObserved?: true;
			request?: RefundRequest;
			dispute?: "raise";
			/** A clearing block's retained open request: it takes no part in whether the copies agree on a dispute. */
			retained?: true;
	  }
	| { kind: "voided"; id: string; amountMinor?: number }
	| ({ kind: "unexplained" } & UnexplainedReport)
	| ({ kind: "shown" } & ShownRefunds)
	| {
			kind: "finalSettled";
			id: string;
			amountMinor: number;
			requestedMinor: number;
			superseded?: readonly number[];
			scope?: string;
	  }
	| {
			kind: "status";
			status: Extract<
				CanonicalStatus,
				"approved" | "authorised" | "declined" | "expired" | "canceled" | "closed"
			>;
			reason?: string;
	  }
	| {
			kind: "details";
			providerPaymentId?: string;
			paymentMethod?: string;
			paymentBrand?: string;
			paymentLast4?: string;
			failureReason?: string;
			refundable?: boolean;
			partialRefundable?: boolean;
			expiresAt?: string;
	  };

export interface Balances {
	captured: number;
	refunded: number;
	pendingRefund: number;
	voided: number;
	canceled: number;
}

export function orderMoney(order: OrderRecord): Money {
	return deriveMoney(order, readLedger(order.appliedOperations), readCommands(order.moneyCommands));
}

export function balances(order: OrderRecord): Balances {
	const { captured, refunded, pendingRefund, voided, canceled } = orderMoney(order);
	return { captured, refunded, pendingRefund, voided, canceled };
}

// A fixed amount: money booked later never shrinks it, so a refund booked while the block stands may count
// twice until the block clears.
export function heldUnexplained(ledger: Pick<Ledger, "discrepancy">): {
	refunds: number;
	voids: number;
} {
	const held = ledger.discrepancy?.unexplained;
	return {
		refunds: held?.refunds?.unexplainedMinor ?? 0,
		voids: held?.voids?.unexplainedMinor ?? 0,
	};
}

export function refundableMinor(order: OrderRecord): number {
	const journal = readCommands(order.moneyCommands);
	if (journal.some((entry) => entry.state === "completed" && entry.awaiting?.operation === "void"))
		return 0;
	const ledger = readLedger(order.appliedOperations);
	const money = deriveMoney(order, ledger, journal);
	const unexplained = heldUnexplained(ledger);
	return Math.max(
		0,
		money.captured -
			// Booked above what a standing capture dispute proves: not refundable meanwhile.
			money.unprovenCaptured -
			refundReservedMinor(ledger, money) -
			money.voided -
			unexplained.voids,
	);
}

// Where a claim and booked money may overlap, both count until a read or an operator settles it.
export function refundReservedMinor(
	ledger: Pick<Ledger, "discrepancy">,
	money: Pick<Money, "refunded" | "pendingRefund" | "claimed">,
): number {
	return money.refunded + money.pendingRefund + money.claimed + heldUnexplained(ledger).refunds;
}

export function refundAllowanceUsed(order: OrderRecord): boolean {
	const ledger = readLedger(order.appliedOperations);
	const journal = readCommands(order.moneyCommands);
	const money = deriveMoney(order, ledger, journal);
	return (
		money.refunded > 0 ||
		money.pendingRefund > 0 ||
		money.claimed > 0 ||
		// A provider read reported refunded money the ledger cannot book yet: the one refund is spent.
		heldUnexplained(ledger).refunds > 0 ||
		Object.values(ledger.entries).some(
			(entry) => entry.kind === "refunded" && refundView(entry).state !== "failed",
		) ||
		journal.some((entry) => entry.state === "pending" && entry.operation === "refund")
	);
}

// `closed` is not one: a provider closes a checkout with or without money.
const PAID_STATUSES: ReadonlySet<string> = new Set([
	"authorised",
	"partially_captured",
	"fully_captured",
	"partially_refunded",
	"fully_refunded",
]);

export function isPaidStatus(status: string): boolean {
	return PAID_STATUSES.has(status);
}

export function isSettledStatus(status: string): boolean {
	return (
		isPaidStatus(status) ||
		["declined", "expired", "canceled", "voided", "closed", "fully_refunded"].includes(status)
	);
}

const DEAD_STATUSES: ReadonlySet<string> = new Set(["expired", "declined", "canceled"]);

export function isDeadCheckout(order: OrderRecord): boolean {
	return DEAD_STATUSES.has(order.status) && balances(order).captured === 0;
}

// A fully voided payment is not paid; refunds do not reduce it.
export function isPaidOrder(order: OrderRecord): boolean {
	const { captured, voided } = balances(order);
	return captured - voided > 0 || order.status === "authorised";
}

export interface ReduceOptions {
	owes: (type: CallbackType) => boolean;
	logger: { warn: (msg: string) => void };
	now?: Date;
	/** The block generation this observation answers: the write clears the block only while it still stands. */
	clearsDiscrepancy?: string;
	resolution?: DiscrepancyResolution;
	coveredCaptures?: ReadonlySet<string>;
	loweredCaptures?: ReadonlyMap<string, number>;
	incompleteRead?: IncompleteReport;
	/** Cleared only by a read that started `DISCOVERY_CONFIRM_MS` after the confirmation; commit time does not matter. */
	clearsIncompleteRead?: PlannedDiscovery;
}

export interface IncompleteReport {
	generation: string;
}

export interface PlannedDiscovery {
	generation: string;
	confirmedAt?: string | undefined;
	startedAt: number;
}

export type DiscoveryOptions = Pick<ReduceOptions, "incompleteRead" | "clearsIncompleteRead">;

/** A list that recovered from an outage gets one more look, at the sweeper's first backoff step. */
export const DISCOVERY_CONFIRM_MS = 5 * 60_000;

// Unchanged while one stands unconfirmed, so repeated incomplete reads write nothing and the sweeper backs off.
export function raiseIncompleteRead(
	current: IncompleteRead | undefined,
	report: IncompleteReport,
	now: Date,
): IncompleteRead {
	if (current && current.confirmedAt === undefined) return current;
	return { generation: report.generation, observedAt: current?.observedAt ?? now.toISOString() };
}

// A read that planned before the confirmation (a stale list arriving late) neither confirms nor clears it.
function completeRead(
	current: IncompleteRead | undefined,
	planned: PlannedDiscovery,
	now: Date,
): IncompleteRead | undefined {
	if (!current || current.generation !== planned.generation) return current;
	if (current.confirmedAt === undefined) return { ...current, confirmedAt: now.toISOString() };
	if (planned.confirmedAt !== current.confirmedAt) return current;
	const confirmed = Date.parse(current.confirmedAt);
	return Number.isFinite(confirmed) && planned.startedAt - confirmed >= DISCOVERY_CONFIRM_MS
		? undefined
		: current;
}

export type ReducerProvider = Pick<PaymentProvider, "id"> & {
	capabilities?:
		| Partial<Pick<PaymentProvider["capabilities"], "refundsCarryRequestKey" | "multipleRefunds">>
		| undefined;
};

export interface ReduceResult {
	patch: Record<string, unknown> | null;
	status: string;
}

const DETAIL_FIELDS = [
	"providerPaymentId",
	"paymentMethod",
	"paymentBrand",
	"paymentLast4",
	"failureReason",
	"refundable",
	"partialRefundable",
] as const;

function assertMoney(amountMinor: number): void {
	if (!Number.isSafeInteger(amountMinor) || amountMinor < 0)
		throw new Error("gcc-payments: operation amount must be a non-negative safe integer");
}

function assertCurrency(order: OrderRecord, currency: string): void {
	if (currency !== order.currency)
		throw new PaymentPluginError(
			"AMOUNT_MISMATCH",
			`gcc-payments: provider reported ${currency} for a ${order.currency} order`,
		);
}

const BALANCE_FAILURES = new WeakSet<object>();

export function isBalanceFailure(error: unknown): error is Error {
	return typeof error === "object" && error !== null && BALANCE_FAILURES.has(error);
}

// Voids need no check: they book only what the payment still holds.
function assertBalances(order: OrderRecord, money: Money): void {
	const fail = (error: Error): never => {
		const marked = discrepancy(error);
		BALANCE_FAILURES.add(marked);
		throw marked;
	};
	if (money.captured + money.canceled > order.amountMinor)
		fail(
			new PaymentPluginError(
				"AMOUNT_MISMATCH",
				`gcc-payments: captured money would exceed the amount of order ${order.id}`,
			),
		);
	if (money.refunded + money.pendingRefund > money.captured)
		fail(new Error(`gcc-payments: refunds would exceed the money captured on order ${order.id}`));
}

// A later report never extends payability: a replay or a lagging read can omit a shorter lifetime.
export function earlierExpiry(
	stored: Date | string | null | undefined,
	reported: Date | string | null | undefined,
): Date | undefined {
	const next = reported == null ? undefined : new Date(reported);
	if (!next || !Number.isFinite(next.getTime())) return undefined;
	const current = stored == null ? undefined : new Date(stored);
	if (current && Number.isFinite(current.getTime()) && current.getTime() <= next.getTime())
		return undefined;
	return next;
}

const ENDED_STATUSES: ReadonlySet<string> = new Set([
	"canceled",
	"expired",
	"declined",
	"voided",
	"closed",
]);

function bindingOf(claim: RefundClaim): RefundBinding | undefined {
	if (claim.reference === undefined || claim.amountMinor === undefined) return undefined;
	return {
		reference: claim.reference,
		amountMinor: claim.amountMinor,
		...(claim.providerOrderId !== undefined ? { providerOrderId: claim.providerOrderId } : {}),
		...(claim.requestKey !== undefined ? { requestKey: claim.requestKey } : {}),
		...(claim.currency !== undefined ? { currency: claim.currency } : {}),
	};
}

// On a single-refund provider a unique reference proves the refund. With several refunds it can carry an
// independent refund while the command's own request still lands.
function referenceProves(rules: AttributionRules): boolean {
	return rules.singleRefund === true;
}

// A provisional completion keeps them: its own request may still be on the wire, so decisions wait out the lease.
function dispatchFields(
	entry: Pick<JournalEntry, "key"> & { token?: string; leaseUntil?: number; reservedAt?: number },
): { token?: string; leaseUntil?: number; reservedAt?: number } {
	return {
		...(entry.token !== undefined ? { token: entry.token } : {}),
		...(entry.leaseUntil !== undefined ? { leaseUntil: entry.leaseUntil } : {}),
		...(entry.reservedAt !== undefined ? { reservedAt: entry.reservedAt } : {}),
	};
}

function withoutDispatch(entry: CompletedCommand): CompletedCommand {
	const { token: _token, leaseUntil: _lease, reservedAt: _reserved, ...rest } = entry;
	return rest;
}

function withResult(
	entry: CompletedCommand,
	target: RefundBinding,
	result: Record<string, unknown>,
): CompletedCommand {
	const { failedTarget: _stale, ...rest } = entry;
	const failedTarget = failedRefundTarget({ operation: "refund", ...target }, result);
	return { ...rest, result, ...(failedTarget ? { failedTarget } : {}) };
}

function withBinding(
	entry: CompletedCommand,
	binding: RefundBinding | undefined,
	rules: AttributionRules,
): CompletedCommand {
	const { binding: _binding, unproven: _unproven, ...rest } = entry;
	if (!binding) return rest;
	return referenceProves(rules) ? { ...rest, binding } : { ...rest, binding, unproven: true };
}

export function sameIds(a: readonly string[], b: readonly string[]): boolean {
	const left = new Set(a);
	return left.size === new Set(b).size && b.every((id) => left.has(id));
}

function heldIds(hold: {
	refundId?: string | undefined;
	refundIds?: string[] | undefined;
}): string[] {
	return [...(hold.refundId !== undefined ? [hold.refundId] : []), ...(hold.refundIds ?? [])];
}

// Attribution is derived on every write: a reference-only match keeps a `binding` checked again from the whole
// ledger, so a later candidate under the same reference reserves the amount again.
function settleClaims(
	order: OrderRecord,
	ledger: Ledger,
	journal: readonly JournalEntry[],
	status: string,
	money: Money,
	rules: AttributionRules,
	now: number,
): JournalEntry[] | undefined {
	const providerOrderId = order.providerOrderId ?? "";
	for (const entry of Object.values(ledger.entries))
		if (entry.kind === "refunded" && entry.request?.inferred) delete entry.request;
	const owners = ownersOf(journal, ledger);
	const impossible = refundImpossible(order, money);
	const ended = ENDED_STATUSES.has(status) || money.captured > 0 || isPaidStatus(status);
	const voidId = Object.keys(ledger.entries)
		.sort()
		.map((key) => ledger.entries[key])
		.find((entry) => entry?.kind === "voided")?.id;
	const targets = (claim: { providerOrderId?: string | undefined }) =>
		claim.providerOrderId === undefined ||
		!order.providerOrderId ||
		claim.providerOrderId === order.providerOrderId;
	const take = (match: ClaimMatch, claim: RefundClaim, commandId: string) => {
		for (const entry of match.entries) owners.set(entry.id, commandId);
		const [only] = match.entries;
		const [view] = match.views;
		const request = commandRefundRequest(claim);
		if (
			request &&
			only &&
			view &&
			match.entries.length === 1 &&
			(view.state === "failed" || view.requestedMinor === claim.amountMinor)
		) {
			if (match.basis === "reference") {
				if (only.request === undefined) only.request = { ...request, inferred: true };
			} else if (only.request === undefined || only.request?.inferred) only.request = request;
		}
		return matchOperations(match, order.currency);
	};
	// Refunds disowned for an earlier command with this key predate the new dispatch: only an operator assigns them.
	const DISOWNED = "\u0000disowned";
	const automatic = (key: string | undefined): Map<string, string> => {
		const disowned = disownedFor(journal, key);
		if (disowned.size === 0) return owners;
		const excluding = new Map(owners);
		for (const id of disowned) if (!excluding.has(id)) excluding.set(id, DISOWNED);
		return excluding;
	};
	let changed = false;
	const next = journal.map((entry): JournalEntry => {
		if (entry.state === "pending") {
			if (!targets(entry)) return entry;
			if (entry.operation === "refund" && entry.amountMinor !== undefined) {
				const match = matchClaim(
					entry,
					ledger,
					automatic(entry.requestKey),
					entry.id,
					impossible,
					rules,
				);
				if (!match) return entry;
				changed = true;
				const binding = match.basis === "reference" ? bindingOf(entry) : undefined;
				const operations = take(match, entry, entry.id);
				const completed = withBinding(
					completedEntry(
						entry,
						match.basis === "named"
							? {
									...splitRefundResponse(providerOrderId, entry.amountMinor, operations),
									resolvedByOperator: true,
								}
							: refundResponse(providerOrderId, entry.amountMinor, operations),
					),
					binding,
					rules,
				);
				// A read that completes the command while its dispatch may be active keeps the dispatch fields.
				return binding || dispatchMayBeActive(entry, now)
					? { ...completed, ...dispatchFields(entry) }
					: completed;
			}
			if (entry.operation === "void" && status === "voided") {
				changed = true;
				return completedEntry(entry, {
					providerOrderId,
					status: "voided",
					...(voidId ? { voidId } : {}),
				});
			}
			if (entry.operation === "cancel" && ended) {
				changed = true;
				return completedEntry(entry, { providerOrderId, status });
			}
			return entry;
		}
		if (entry.state !== "completed") return entry;
		// A reference-only result is checked below first, so the command's own key can still supersede it.
		if (!entry.awaiting && entry.failedTarget && !entry.binding) {
			// A failure saved under the confirmed key proved the request failed only while no part moved money.
			// A live carrier its result does not name reopens it as a hold.
			const target = entry.failedTarget;
			if (!targets(target)) return entry;
			const named = new Set(resultRefundIds(entry.result));
			if (!liveCarrier(target, ledger, automatic(target.requestKey), entry.id, named)) return entry;
			changed = true;
			const { failedTarget: _failed, ...rest } = entry;
			const { resolvedByOperator: _operator, ...result } = entry.result;
			return settleHold({
				...rest,
				result: { ...result, state: "pending", amountMinor: target.amountMinor },
				awaiting: { operation: "refund", ...target, reopened: true },
			});
		}
		if (!entry.awaiting) {
			if (!entry.binding) return entry;
			// P-B: a reference-only attribution holds only while the reference still singles out the command's operations.
			const { binding, unproven: _unproven, ...rest } = entry;
			const match = matchClaim(
				binding,
				ledger,
				automatic(binding.requestKey),
				entry.id,
				impossible,
				rules,
			);
			const provisional = resultRefundIds(entry.result);
			const same =
				match !== null &&
				sameIds(
					match.entries.map((candidate) => candidate.id),
					provisional,
				);
			if (match && match.basis !== "reference") {
				changed = true;
				if (!same) for (const id of provisional) if (owners.get(id) === entry.id) owners.delete(id);
				const operations = take(match, binding, entry.id);
				const settled = dispatchMayBeActive(rest, now) ? rest : withoutDispatch(rest);
				if (same) return withResult(settled, binding, rest.result);
				return withResult(settled, binding, {
					...refundResponse(providerOrderId, binding.amountMinor, operations),
					...(entry.result.resolvedByOperator === true ? { resolvedByOperator: true } : {}),
				});
			}
			if (match && same) take(match, binding, entry.id);
			const unproven = !same || !referenceProves(rules);
			if (unproven === (entry.unproven === true)) return entry;
			changed = true;
			return unproven ? { ...rest, binding, unproven: true } : { ...rest, binding };
		}
		return settleHold(entry as CompletedCommand & { awaiting: OperatorHold });
	});
	return changed ? next : undefined;

	function settleHold(entry: CompletedCommand & { awaiting: OperatorHold }): JournalEntry {
		if (!targets(entry.awaiting)) return entry;
		const { awaiting: hold, ...rest } = entry;
		if (hold.operation === "refund") {
			const disowned = [...disownedFor(journal, hold.requestKey)].filter(
				(id) => !heldIds(hold).includes(id),
			);
			const match = bindHold(
				disowned.length > 0
					? {
							...hold,
							rejectedRefundIds: [...new Set([...(hold.rejectedRefundIds ?? []), ...disowned])],
						}
					: hold,
				ledger,
				owners,
				entry.id,
				impossible,
				rules,
			);
			if (!match) return entry;
			changed = true;
			const operations = take(match, hold, entry.id);
			const binding = match.basis === "reference" ? bindingOf(hold) : undefined;
			const result = {
				...(match.basis === "named"
					? splitRefundResponse(providerOrderId, hold.amountMinor ?? 0, operations)
					: refundResponse(providerOrderId, hold.amountMinor ?? 0, operations)),
				// A hold the engine reopened is the operator's word only once they named or assigned its refunds.
				...(hold.reopened !== true || match.basis === "named"
					? { resolvedByOperator: true as const }
					: {}),
			};
			// A hold that settles as a failure keeps its target, so a later live part reopens it again.
			const failedTarget = binding
				? undefined
				: failedRefundTarget({ operation: "refund", ...hold }, result);
			const { failedTarget: _stale, ...settled } = rest;
			return withBinding(
				{ ...settled, result, ...(failedTarget ? { failedTarget } : {}) },
				binding,
				rules,
			);
		}
		if (
			(hold.operation === "void" && status === "voided") ||
			(hold.operation === "cancel" && ended)
		) {
			changed = true;
			return rest;
		}
		return entry;
	}
}

function principalVoid(ledger: Ledger, money: Money): string | undefined {
	let best: [string, number] | undefined;
	for (const key of [...money.voidShares.keys()].sort()) {
		const share = money.voidShares.get(key) ?? 0;
		if (!best || share > best[1]) best = [key, share];
	}
	const entry = best ? ledger.entries[best[0]] : undefined;
	return entry?.id;
}

// A callback is owed once, whichever path learns the money first. Reversals are announced as one order total:
// a `voided` callback carries the signed change of the booked void total.
function announce(
	order: OrderRecord,
	provider: Pick<PaymentProvider, "id">,
	ledger: Ledger,
	money: Money,
	owe: (callback: OwedCallbackInput) => void,
): void {
	const currency = order.currency;
	for (const entry of Object.values(ledger.entries)) {
		if (entry.kind === "captured") {
			const before = entry.announced;
			const booked = bookedCaptureMinor(entry);
			// A decision below what was announced is a correction, numbered apart so its ID never collides with an increase.
			if (before !== undefined && booked < before) {
				const count = (entry.corrections ?? 0) + 1;
				owe({
					id: operationCallbackId(provider.id, "captured", entry.id, "corrected", count),
					type: "captured",
					operationId: entry.id,
					amountMinor: booked - before,
					currency,
					correction: true,
				});
				entry.announced = booked;
				entry.corrections = count;
				continue;
			}
			if (booked <= (before ?? 0)) continue;
			// After a correction a total can be announced again, so each increase carries its own number.
			const numbered = (entry.corrections ?? 0) > 0;
			const movement = (entry.movements ?? 0) + 1;
			owe({
				id: numbered
					? operationCallbackId(provider.id, "captured", entry.id, "moved", movement)
					: operationCallbackId(
							provider.id,
							"captured",
							entry.id,
							undefined,
							before === undefined ? undefined : booked,
						),
				type: "captured",
				operationId: entry.id,
				amountMinor: booked - (before ?? 0),
				currency,
			});
			entry.announced = booked;
			if (numbered) entry.movements = movement;
			continue;
		}
		if (entry.kind === "voided") continue;
		const view = refundView(entry);
		const told = { ...entry.announced };
		const payload = { operationId: entry.id, currency };
		if (isOpenRefund(view) && !told.pending) {
			owe({
				id: operationCallbackId(provider.id, "refunded", entry.id, "pending"),
				type: "refundPending",
				...payload,
				amountMinor: view.amountMinor,
				state: view.state,
			});
			told.pending = true;
		}
		if (view.state === "succeeded" && view.amountMinor > (told.succeeded ?? 0)) {
			owe({
				id: operationCallbackId(
					provider.id,
					"refunded",
					entry.id,
					"succeeded",
					told.succeeded === undefined ? undefined : view.amountMinor,
				),
				type: "refunded",
				...payload,
				amountMinor: view.amountMinor - (told.succeeded ?? 0),
				state: "succeeded",
			});
			told.succeeded = view.amountMinor;
		}
		if (view.releasedMinor > (told.failed ?? 0)) {
			owe({
				id: operationCallbackId(
					provider.id,
					"refunded",
					entry.id,
					"failed",
					told.failed === undefined ? undefined : view.releasedMinor,
				),
				type: "refundFailed",
				...payload,
				amountMinor: view.releasedMinor - (told.failed ?? 0),
				state: "failed",
			});
			told.failed = view.releasedMinor;
		}
		if (told.pending || told.succeeded !== undefined || told.failed !== undefined)
			entry.announced = told;
	}
	if (!money.reversed) return;
	const told = ledger.announcedVoid;
	if (told ? money.voided === told.total : money.voided === 0 && money.captured > 0) return;
	const operationId = principalVoid(ledger, money);
	if (operationId === undefined) return;
	const count = (told?.count ?? 0) + 1;
	owe({
		id: operationCallbackId(
			provider.id,
			"voided",
			operationId,
			undefined,
			count > 1 ? count : undefined,
		),
		type: "voided",
		operationId,
		amountMinor: money.voided - (told?.total ?? 0),
	});
	ledger.announcedVoid = { total: money.voided, count };
}

const UNSHOWN_REASON_IDS = 3;

function holdUnacknowledged(
	ledger: Ledger,
	refunds: ReadonlyArray<{ id: string; settledMinor: number; excessMinor: number }>,
	now: Date,
	logger: { warn: (msg: string) => void },
	order: Pick<OrderRecord, "id">,
): void {
	const current = ledger.discrepancy?.unshown;
	const amountsMinor: Record<string, number> = { ...current?.amountsMinor };
	for (const refund of refunds)
		amountsMinor[refund.id] = Math.max(amountsMinor[refund.id] ?? 0, refund.settledMinor);
	const shortfall = refunds.reduce((sum, refund) => sum + refund.excessMinor, 0);
	const ids = refunds.map((refund) => refund.id);
	const reason = `gcc-payments: settled refunds booked above what an operator's lift reviewed: ${ids.join(", ")} (${shortfall} minor units); check them with verify-refunds and lift the block`;
	ledger.discrepancy = {
		...(ledger.discrepancy ?? {}),
		reason,
		observedAt: now.toISOString(),
		generation: randomUUID(),
		unshown: {
			refundIds: [...new Set([...(current?.refundIds ?? []), ...ids])].sort(),
			shortfallMinor: Math.max(current?.shortfallMinor ?? 0, shortfall),
			raisedAt: now.toISOString(),
			amountsMinor,
		},
	};
	logger.warn(
		`gcc-payments: refunds and voids on order ${order.id} wait for an operator: ${reason}`,
	);
}

function disputeCaptures(
	ledger: Ledger,
	provider: ReducerProvider,
	contradicted: ReadonlyMap<string, DisputedCapture>,
	now: Date,
	mint: () => string,
	logger: { warn: (msg: string) => void },
	order: Pick<OrderRecord, "id">,
): void {
	const captures: Record<string, DisputedCapture> = { ...ledger.discrepancy?.captures };
	for (const [id, range] of contradicted)
		transitionCapture(
			{ entries: ledger.entries, captures },
			ledgerKey(provider, { kind: "captured", id }),
			id,
			{
				kind: "reopen",
				provenMinor: range.provenMinor,
				claimedMinor: range.claimedMinor,
				...(range.observedMinor !== undefined ? { observed: range.observedMinor } : {}),
			},
			{ now, mint },
		);
	const reason = `gcc-payments: a provider read reported more than an operator decided for capture ${[...contradicted.keys()].join(", ")}; check the provider and decide it again (resolve-capture)`;
	ledger.discrepancy = {
		...(ledger.discrepancy ?? {}),
		reason,
		observedAt: now.toISOString(),
		generation: ledger.discrepancy?.generation ?? mint(),
		captures,
	};
	logger.warn(
		`gcc-payments: refunds and voids on order ${order.id} wait for an operator: ${reason}`,
	);
}

function isClean(report: UnshownReport | undefined): boolean {
	return report !== undefined && report.refundIds.length === 0 && report.shortfallMinor === 0;
}

function applyUnshown(
	ledger: Ledger,
	report: UnshownReport,
	covers: boolean,
	reads: readonly ShownRefunds[],
	now: Date,
	logger: { warn: (msg: string) => void },
	order: Pick<OrderRecord, "id">,
): void {
	const current = ledger.discrepancy?.unshown;
	if (report.refundIds.length > 0 || report.shortfallMinor > 0) {
		const expected = (id: string) =>
			Math.max(0, ...reads.map((read) => read.planned.get(id)?.settledMinor ?? 0));
		const amountsMinor: Record<string, number> = { ...current?.amountsMinor };
		for (const id of report.refundIds)
			amountsMinor[id] = Math.max(amountsMinor[id] ?? 0, expected(id));
		if (
			current &&
			report.refundIds.every(
				(id) =>
					current.refundIds.includes(id) &&
					(current.amountsMinor === undefined || (current.amountsMinor[id] ?? 0) >= expected(id)),
			) &&
			report.shortfallMinor <= current.shortfallMinor
		)
			return;
		const refundIds = [...new Set([...(current?.refundIds ?? []), ...report.refundIds])].sort();
		const named = report.refundIds.slice(0, UNSHOWN_REASON_IDS).join(", ");
		const more = report.refundIds.length - UNSHOWN_REASON_IDS;
		const which =
			report.refundIds.length === 0
				? "its settled refunded total is below what the order books"
				: `${named}${more > 0 ? ` and ${more} more` : ""}`;
		const [read] = reads;
		const reason = `gcc-payments: settled refunds booked but not shown by the provider: provider order ${read?.providerOrderId ?? "?"} no longer shows ${which} (${report.shortfallMinor} minor units); check them with verify-refunds and lift the block`;
		ledger.discrepancy = {
			...ledger.discrepancy,
			reason,
			observedAt: now.toISOString(),
			generation: randomUUID(),
			unshown: {
				refundIds,
				shortfallMinor: Math.max(current?.shortfallMinor ?? 0, report.shortfallMinor),
				raisedAt: now.toISOString(),
				...(Object.keys(amountsMinor).length > 0 ? { amountsMinor } : {}),
			},
		};
		logger.warn(
			`gcc-payments: refunds and voids on order ${order.id} wait for an operator: ${reason}`,
		);
		return;
	}
	if (!current || !ledger.discrepancy || !covers) return;
	const { unshown: _dropped, ...rest } = ledger.discrepancy;
	const others =
		(rest.refundIds?.length ?? 0) > 0 ||
		(rest.voidIds?.length ?? 0) > 0 ||
		Object.keys(rest.refundEvidence ?? {}).length > 0 ||
		Object.keys(rest.voidEvidence ?? {}).length > 0 ||
		Object.keys(rest.captures ?? {}).length > 0 ||
		rest.unexplained !== undefined;
	if (others) ledger.discrepancy = rest;
	else delete ledger.discrepancy;
}

// The same facts in any order give the same balances, status and callbacks, so any path may apply a snapshot
// any number of times.
export function reduceFacts(
	order: OrderRecord,
	provider: ReducerProvider,
	facts: readonly OrderFact[],
	options: ReduceOptions,
): ReduceResult {
	const now = options.now ?? new Date();
	const recorded = readLedger(order.appliedOperations);
	const ledger = cloneLedger(recorded);
	const journal = readCommands(order.moneyCommands);
	const patch: Record<string, unknown> = {};
	const statusTargets: Array<Extract<OrderFact, { kind: "status" }>> = [];
	const unexplained: UnexplainedReport[] = [];
	const finals: Array<Extract<OrderFact, { kind: "finalSettled" }>> = [];
	const shownReads: ShownRefunds[] = [];
	const disputes = new Map<string, number>();
	const contradictedCaptures = new Map<string, DisputedCapture>();
	const copies = new Map<string, { states: Set<PaymentRefundState>; succeeded: Set<number> }>();
	const evidenced = new Set<string>();
	const mint = () => randomUUID();
	const currentStatus = () => deriveStatus(order, ledger, deriveMoney(order, ledger, journal));

	for (const fact of facts) {
		switch (fact.kind) {
			case "captured": {
				assertMoney(fact.amountMinor);
				assertCurrency(order, fact.currency);
				// A capture the block disputes books no more than every copy proved; one an operator decided books the
				// decision, and a higher report disputes it again.
				const contradicted = bookCapture(
					ledger,
					ledgerKey(provider, { kind: "captured", id: fact.id }),
					fact.id,
					fact.amountMinor,
					{ now, mint },
				);
				if (contradicted) {
					const seen = contradictedCaptures.get(fact.id);
					contradictedCaptures.set(fact.id, {
						provenMinor: Math.min(
							seen?.provenMinor ?? contradicted.provenMinor,
							contradicted.provenMinor,
						),
						claimedMinor: Math.max(seen?.claimedMinor ?? 0, contradicted.claimedMinor),
						observedMinor: distinctMinor([
							...(seen?.observedMinor ?? []),
							...(contradicted.observedMinor ?? []),
						]),
					});
				}
				break;
			}
			case "refund":
				assertMoney(fact.amountMinor);
				assertCurrency(order, fact.currency);
				{
					const key = ledgerKey(provider, { kind: "refunded", id: fact.id });
					if (fact.dispute === "raise")
						disputes.set(key, Math.max(disputes.get(key) ?? 0, fact.amountMinor));
					if (!fact.retained) {
						const copy = copies.get(key) ?? { states: new Set(), succeeded: new Set() };
						copy.states.add(fact.state);
						if (fact.state === "succeeded") copy.succeeded.add(fact.amountMinor);
						copies.set(key, copy);
					}
					// A live refund of nothing carries no evidence; a failure of 0 still releases (Moyasar).
					if (fact.amountMinor === 0 && fact.state !== "failed") break;
					evidenced.add(key);
				}
				recordFact(ledger, ledgerKey(provider, { kind: "refunded", id: fact.id }), {
					kind: "refund",
					id: fact.id,
					amountMinor: fact.amountMinor,
					state: fact.state,
					...(fact.requestKey !== undefined ? { requestKey: fact.requestKey } : {}),
					...(fact.keyObserved ? { keyObserved: true as const } : {}),
					...(fact.reference !== undefined ? { reference: fact.reference } : {}),
					...(fact.request !== undefined ? { request: fact.request } : {}),
				});
				break;
			case "voided":
				if (fact.amountMinor !== undefined) assertMoney(fact.amountMinor);
				recordFact(ledger, ledgerKey(provider, { kind: "voided", id: fact.id }), {
					kind: "voided",
					id: fact.id,
					...(fact.amountMinor !== undefined ? { amountMinor: fact.amountMinor } : {}),
				});
				break;
			case "unexplained":
				assertMoney(fact.refundedMinor);
				assertMoney(fact.voidedMinor);
				unexplained.push(fact);
				break;
			case "finalSettled":
				assertMoney(fact.amountMinor);
				finals.push(fact);
				break;
			case "shown":
				shownReads.push(fact);
				break;
			case "status": {
				const target = fact.status;
				// A provider close is a durable fact, not a transition, so the final status never depends on arrival order.
				if (target === "closed") {
					ledger.closed = true;
					break;
				}
				const status = currentStatus();
				if (target === status) break;
				if (!canTransition(status, target)) {
					options.logger.warn(
						`gcc-payments: ignoring status regression ${status} -> ${target} on order ${order.id}`,
					);
					break;
				}
				ledger.status = target;
				statusTargets.push(fact);
				break;
			}
			case "details": {
				for (const field of DETAIL_FIELDS) {
					const value = fact[field];
					if (value !== undefined && value !== order[field]) patch[field] = value;
				}
				const expiresAt = earlierExpiry(
					patch.expiresAt instanceof Date ? patch.expiresAt : order.expiresAt,
					fact.expiresAt,
				);
				if (expiresAt) patch.expiresAt = expiresAt;
				break;
			}
		}
	}

	// A block clears only in the write of the observation planned against its generation. Unexplained money, an
	// unshown hold and an uncovered disputed capture keep it standing.
	let acknowledged: UnshownHold | undefined;
	if (
		options.clearsDiscrepancy !== undefined &&
		ledger.discrepancy?.generation === options.clearsDiscrepancy
	) {
		const {
			reason,
			observedAt,
			generation,
			unexplained: held,
			unshown: heldUnshown,
			captures: disputedCaptures,
		} = ledger.discrepancy;
		const captureState = { entries: ledger.entries, captures: { ...disputedCaptures } };
		for (const id of Object.keys(disputedCaptures ?? {}))
			if (options.coveredCaptures?.has(id))
				transitionCapture(
					captureState,
					ledgerKey(provider, { kind: "captured", id }),
					id,
					{ kind: "confirm" },
					{ now, mint },
				);
		const standingCaptures = captureState.captures;
		const capturesStand = Object.keys(standingCaptures).length > 0;
		const keepHolds = (held || heldUnshown) && !options.resolution;
		if (keepHolds || capturesStand)
			ledger.discrepancy = {
				reason,
				observedAt,
				generation,
				...(keepHolds && held ? { unexplained: held } : {}),
				...(keepHolds && heldUnshown ? { unshown: heldUnshown } : {}),
				...(capturesStand ? { captures: standingCaptures } : {}),
			};
		else delete ledger.discrepancy;
		if (options.resolution) {
			acknowledged = heldUnshown;
			ledger.discrepancyResolutions = [
				...(ledger.discrepancyResolutions ?? []),
				{
					...options.resolution,
					...(heldUnshown
						? {
								unshown: {
									refundIds: [...heldUnshown.refundIds],
									shortfallMinor: heldUnshown.shortfallMinor,
								},
							}
						: {}),
					...(capturesStand ? { captures: standingCaptures } : {}),
				},
			];
		}
	}
	// Only a reconciliation pass complete as a whole marks an omission.
	const whole = shownReads.filter((read) => read.whole);
	const listed = new Set(whole.flatMap((read) => read.refunds.map((refund) => refund.id)));
	const acknowledgedIds = new Set(acknowledged?.refundIds ?? []);
	const unacknowledged: Array<{ id: string; settledMinor: number; excessMinor: number }> = [];
	for (const [key, entry] of Object.entries(ledger.entries)) {
		if (entry.kind !== "refunded") continue;
		const final = finals.find(
			(fact) => ledgerKey(provider, { kind: "refunded", id: fact.id }) === key,
		);
		const planned = listed.has(entry.id)
			? undefined
			: whole.find((read) => read.planned.has(entry.id))?.planned.get(entry.id);
		const input: RefundTransitionInput = {
			before:
				recorded.entries[key]?.kind === "refunded"
					? (recorded.entries[key] as RefundEntry)
					: undefined,
			copies: copies.get(key),
			raise: disputes.get(key),
			evidenced: evidenced.has(key),
			omittedBy: planned,
			...(acknowledged && options.resolution && acknowledgedIds.has(entry.id)
				? {
						acknowledge: {
							resolution: options.resolution.id,
							reviewedMinor: acknowledged.amountsMinor?.[entry.id],
						},
					}
				: {}),
			...(final
				? {
						heldPartial: {
							settledMinor: final.amountMinor,
							coveredMinor: final.requestedMinor,
							...(final.superseded ? { superseded: final.superseded } : {}),
							...(final.scope !== undefined ? { scope: final.scope } : {}),
						},
					}
				: {}),
			now,
			mint,
		};
		const moved = transitionRefund(entry, input);
		if (moved.unacknowledgedMinor !== undefined)
			unacknowledged.push({
				id: entry.id,
				settledMinor: moved.unacknowledgedMinor + (entry.money?.acknowledged?.amountMinor ?? 0),
				excessMinor: moved.unacknowledgedMinor,
			});
	}
	// A refund booked after the read started was never expected of it.
	const unshown = unshownRefunds(recorded, shownReads, acknowledgedIds);
	if (unshown !== undefined) {
		const clean = unshown.refundIds.length === 0 && unshown.shortfallMinor === 0;
		const covers =
			clean &&
			shownReads.every((read) => read.whole) &&
			isClean(unshownRefunds(recorded, shownReads, acknowledgedIds, refundPlan(recorded)));
		applyUnshown(ledger, unshown, covers, shownReads, now, options.logger, order);
	}
	// Kept in this same write, so no command ever sees the order unblocked in between.
	if (unacknowledged.length > 0)
		holdUnacknowledged(ledger, unacknowledged, now, options.logger, order);
	if (contradictedCaptures.size > 0)
		disputeCaptures(ledger, provider, contradictedCaptures, now, mint, options.logger, order);
	if (options.loweredCaptures && ledger.discrepancy?.captures) {
		const captures = ledger.discrepancy.captures;
		for (const [id, amountMinor] of options.loweredCaptures)
			transitionCapture(
				{ entries: ledger.entries, captures },
				ledgerKey(provider, { kind: "captured", id }),
				id,
				{ kind: "lower", amountMinor },
				{ now, mint },
			);
	}
	if (options.clearsIncompleteRead !== undefined) {
		const next = completeRead(ledger.incompleteRead, options.clearsIncompleteRead, now);
		if (next) ledger.incompleteRead = next;
		else delete ledger.incompleteRead;
	}
	if (options.incompleteRead)
		ledger.incompleteRead = raiseIncompleteRead(ledger.incompleteRead, options.incompleteRead, now);
	const proven = deriveMoney(order, ledger, journal);
	// Payment-wide facts are judged on the details this write commits, never on the stale row.
	const committed: OrderRecord = { ...order, ...patch };
	const settled = settleClaims(
		committed,
		ledger,
		journal,
		deriveStatus(order, ledger, proven),
		proven,
		attributionRules(provider),
		now.getTime(),
	);
	const money = deriveMoney(order, ledger, settled ?? journal);
	const status = deriveStatus(order, ledger, money);
	assertBalances(order, money);
	for (const report of unexplained)
		if (
			raiseUnexplained(
				ledger,
				bookedForRequirement(ledger, money),
				report,
				now,
				randomUUID(),
				order.amountMinor,
			)
		)
			options.logger.warn(
				`gcc-payments: refunds and voids on order ${order.id} wait for an operator to check the provider and lift the hold: ${report.reason}`,
			);

	const owed: OwedCallback[] = [];
	const totals: CallbackTotals = {
		capturedAmountMinor: money.captured,
		refundedAmountMinor: money.refunded,
		voidedAmountMinor: money.voided,
	};
	const owe = (callback: OwedCallbackInput) => {
		if (options.owes(callback.type)) owed.push({ ...callback, totals } as OwedCallback);
	};
	announce(order, provider, ledger, money, owe);

	// Status callbacks follow the final status: a dead status overruled by money owes nothing.
	const nextVersion = (order.version ?? 0) + 1;
	for (const fact of statusTargets) {
		const target = fact.status;
		const id = orderCallbackId(provider.id, order.orderReferenceId, nextVersion, target);
		if (target === "authorised") {
			if (!order.authorisedAt) patch.authorisedAt = now;
			owe({ id, type: "authorized" });
		} else if (target === status) {
			if (target === "canceled") patch.canceledAt = now;
			if (target === "declined")
				owe({ id, type: "declined", ...(fact.reason ? { reason: fact.reason } : {}) });
			else if (target === "expired" || target === "canceled") owe({ id, type: target });
		}
	}

	if (money.captured > (order.capturedAmountMinor ?? 0)) patch.capturedAt = now;
	if (status === "voided" && order.status !== "voided") patch.canceledAt = now;
	const columns: Array<[keyof OrderRecord, number]> = [
		["capturedAmountMinor", money.captured],
		["refundedAmountMinor", money.refunded],
		["pendingRefundAmountMinor", money.pendingRefund],
		["voidedAmountMinor", money.voided],
		["canceledAmountMinor", money.canceled],
	];
	for (const [column, value] of columns) if ((order[column] ?? 0) !== value) patch[column] = value;
	const ledgerJson = writeLedger(ledger);
	if (ledgerJson !== writeLedger(recorded)) patch.appliedOperations = ledgerJson;
	if (settled) patch.moneyCommands = JSON.stringify(settled);
	if (status !== order.status) {
		patch.status = status;
		owe({
			id: orderCallbackId(provider.id, order.orderReferenceId, nextVersion, "status"),
			type: "statusChange",
			from: order.status as CanonicalStatus,
			to: status as CanonicalStatus,
		});
	}
	if (owed.length > 0) patch.callbacks = appendCallbacks(order.callbacks, owed);
	if (Object.keys(patch).length === 0) return { patch: null, status: order.status };
	patch.updatedAt = now;
	return { patch, status };
}
