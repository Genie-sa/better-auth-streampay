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

/** The persisted `gccPaymentOrder` row, including its private journals. */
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

/** A verified fact about an order: from a provider snapshot, a refund read, or a command result. */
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
			/** The merchant reference the provider recorded, when it reports one. */
			reference?: string;
			/** The request key the provider recorded, when it reports one. */
			requestKey?: string;
			/**
			 * The read only observed `requestKey` (`PaymentMoneyOperation.requestKeyAttribution`, round 27):
			 * it books the money and names the request against every other, but never completes a command.
			 */
			keyObserved?: true;
			/**
			 * The command this refund answers, when the fact is that command's own provider reply (or a
			 * lookup by its identity) and one operation carries its whole amount.
			 */
			request?: RefundRequest;
			/**
			 * An order snapshot's copies of this refund showed opposite final states
			 * (`PaymentMoneyOperation.disputed`, round 18): the write freezes it as a dispute. Round 21: no
			 * read resolves a dispute, so there is no opposite directive.
			 */
			dispute?: "raise";
			/**
			 * A clearing block's retained open request (`retainedRequestFacts`), not a copy from this
			 * write's reads: it takes no part in whether the copies agree on a dispute.
			 */
			retained?: true;
	  }
	| { kind: "voided"; id: string; amountMinor?: number }
	/**
	 * Money a provider snapshot reported beyond the operations it listed (round 13): the write raises
	 * or extends the discrepancy block's unexplained-money hold (`Discrepancy.unexplained`).
	 */
	| ({ kind: "unexplained" } & UnexplainedReport)
	/**
	 * What a reconciliation's own complete order read showed of the order's refunds (F11-1): the
	 * write raises the block's unshown-refund hold (`Discrepancy.unshown`) when a settled refund the
	 * planned ledger booked is missing from it, or shown with less settled money, and drops the hold
	 * when it shows every one again.
	 */
	| ({ kind: "shown" } & ShownRefunds)
	/**
	 * An operator's final-settlement decision a discrepancy block held for a refund the ledger did not
	 * record yet (round 11 I5), carried onto its entry by the write that clears the block. A decision
	 * already on the entry wins.
	 */
	| {
			kind: "finalSettled";
			id: string;
			amountMinor: number;
			/** The claim the decision covered (`RefundMoneyDecision.coveredMinor`). */
			requestedMinor: number;
			superseded?: readonly number[];
			/** The extension token it was last made under (`RetainedRefundEvidence.finalSettledScope`). */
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
			/** When the hosted checkout stops accepting payment (ISO 8601). */
			expiresAt?: string;
	  };

export interface Balances {
	captured: number;
	refunded: number;
	pendingRefund: number;
	voided: number;
	canceled: number;
}

/** The order's money, derived from its ledger and open commands. One order has one payment. */
export function orderMoney(order: OrderRecord): Money {
	return deriveMoney(order, readLedger(order.appliedOperations), readCommands(order.moneyCommands));
}

/** The order's balances, derived from its ledger and open commands (the stored columns cache them). */
export function balances(order: OrderRecord): Balances {
	const { captured, refunded, pendingRefund, voided, canceled } = orderMoney(order);
	return { captured, refunded, pendingRefund, voided, canceled };
}

/**
 * Unexplained money a standing block holds (round 13), per kind: the amount the read that last raised
 * each hold could not explain. Refunds and voids are refused while the block stands; this keeps
 * `refundableMinor` and the single-refund allowance conservative meanwhile. A fixed amount: money the
 * ledger books later never shrinks it (a refund created after the read need not be the money behind
 * it), so a refund booked while the block stands may be counted twice until the block clears. It
 * books nothing and owes no callback.
 */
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

/**
 * Captured money still refundable: succeeded and open refunds, reversals and the refund money engine
 * commands claim (an unresolved refund command, or a refund an operator confirmed before a read
 * recorded it) all count against it, and so does unexplained money a standing block holds beyond
 * what the ledger books (`heldUnexplained`). An operator-confirmed void leaves nothing.
 */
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
			// Booked above what a standing capture dispute proves (round 21): not refundable meanwhile.
			money.unprovenCaptured -
			refundReservedMinor(ledger, money) -
			money.voided -
			unexplained.voids,
	);
}

/**
 * The refund money the order holds against its capture (round 23, engine blocker 1): succeeded and
 * open refunds, the refund money engine commands claim (`Money.claimed`: a dispatched or unresolved
 * refund command whose native operation may not exist yet, an operator's refund hold, a completed
 * command whose attribution is no longer unique), and refunded money a standing block holds beyond
 * what the ledger books (`heldUnexplained`). The refundable balance (`refundableMinor`) and a capture
 * decision's refund floor (`captureRefundFloor`) both reserve exactly this. Where a claim and booked
 * money may overlap, both count: the reservation stays until a read or an operator settles it.
 */
export function refundReservedMinor(
	ledger: Pick<Ledger, "discrepancy">,
	money: Pick<Money, "refunded" | "pendingRefund" | "claimed">,
): number {
	return money.refunded + money.pendingRefund + money.claimed + heldUnexplained(ledger).refunds;
}

/**
 * Whether the payment's single-refund allowance is used: any refund other than a confirmed failure,
 * a refund request whose outcome is still unresolved, or one an operator confirmed.
 */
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

/**
 * Statuses only a charged payment reaches. `closed` is not one: a provider closes a checkout with
 * or without money, so whether a closed order was paid is a question for its money (`isPaidOrder`).
 */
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

/** Final outcomes a payer can no longer change. Refund settlement may still follow. */
export function isSettledStatus(status: string): boolean {
	return (
		isPaidStatus(status) ||
		["declined", "expired", "canceled", "voided", "closed", "fully_refunded"].includes(status)
	);
}

const DEAD_STATUSES: ReadonlySet<string> = new Set(["expired", "declined", "canceled"]);

/** A checkout that took no money and can no longer be paid. */
export function isDeadCheckout(order: OrderRecord): boolean {
	return DEAD_STATUSES.has(order.status) && balances(order).captured === 0;
}

/**
 * Whether the payer paid this order. A void reverses the money, so a fully voided payment is not
 * paid even though its capture stays recorded; refunds do not reduce it, since a refunded payment
 * was still paid. An authorisation is paid before any capture.
 */
export function isPaidOrder(order: OrderRecord): boolean {
	const { captured, voided } = balances(order);
	return captured - voided > 0 || order.status === "authorised";
}

export interface ReduceOptions {
	owes: (type: CallbackType) => boolean;
	logger: { warn: (msg: string) => void };
	now?: Date;
	/**
	 * The generation of the discrepancy block this observation answers (P8): the reconciliation
	 * planned its reads against that block and verified every native ID it requires. The write
	 * clears the block only while that same generation still stands, and only if the facts pass
	 * every check. A block that holds unexplained money keeps standing on it unless `resolution` is
	 * set (round 14). Command replies and re-derivations never pass it.
	 */
	clearsDiscrepancy?: string;
	/**
	 * With `clearsDiscrepancy`: an operator lifted the block (`resolve-discrepancy`). The write that
	 * clears it appends this audit to `Ledger.discrepancyResolutions`; nothing else changes.
	 */
	resolution?: DiscrepancyResolution;
	/**
	 * With `clearsDiscrepancy`: the disputed captures the clearing pass covered (round 21: a complete
	 * pass planned against the block reported each corroborated by both of the provider's sources at
	 * exactly its proven amount, and the order books exactly that). Every other disputed capture keeps
	 * the block standing, on a lift too.
	 */
	coveredCaptures?: ReadonlySet<string>;
	/**
	 * Disputed captures whose two sources both agreed, in a complete pass whose every observation of
	 * the capture agreed, on less than the proven amount (round 22, engine blocker 7): the range's lower
	 * bound moves down to it under a new generation (`transitionCapture`, `lower`).
	 */
	loweredCaptures?: ReadonlyMap<string, number>;
	/**
	 * The snapshot this observation came from was marked incomplete: record the incomplete-discovery
	 * marker (`Ledger.incompleteRead`) with this generation unless one stands unconfirmed. A standing
	 * marker that a complete read confirmed gets this new generation and loses the confirmation.
	 */
	incompleteRead?: IncompleteReport;
	/**
	 * The marker a complete pass planned against. While that generation still stands, the write
	 * confirms the marker (the first complete read) or clears it: only a pass that started its read
	 * with the marker already confirmed, at least `DISCOVERY_CONFIRM_MS` after that confirmation
	 * (round 12 B2). When it commits does not matter: a read started earlier and delivered late saw
	 * the provider as it was then.
	 */
	clearsIncompleteRead?: PlannedDiscovery;
}

/** An incomplete snapshot's report for `Ledger.incompleteRead`. */
export interface IncompleteReport {
	/** Minted by the pass; used only when the marker is new or loses a confirmation. */
	generation: string;
}

/** The incomplete-discovery marker a complete pass planned against, and when its read started. */
export interface PlannedDiscovery {
	generation: string;
	/** The marker's `confirmedAt` on the row the pass planned from, if it was confirmed then. */
	confirmedAt?: string | undefined;
	/** When the pass started its provider read (epoch milliseconds). */
	startedAt: number;
}

/** The discovery options a reconciliation pass gives its write. */
export type DiscoveryOptions = Pick<ReduceOptions, "incompleteRead" | "clearsIncompleteRead">;

/**
 * How long after the first complete read of an incomplete discovery another complete read must come
 * before the marker clears (round 11 I1): a list that recovered from an outage gets one more look,
 * at the sweeper's first backoff step, before discovery is considered done.
 */
export const DISCOVERY_CONFIRM_MS = 5 * 60_000;

/**
 * The incomplete-discovery marker after one more incomplete report: unchanged (same generation) when
 * one stands unconfirmed, so repeated incomplete reads write nothing and the sweeper backs off; a
 * new generation when it is new or withdraws a confirmation, so a complete read planned earlier can
 * neither confirm nor clear it. The block's write uses it too (round 13 B2).
 */
export function raiseIncompleteRead(
	current: IncompleteRead | undefined,
	report: IncompleteReport,
	now: Date,
): IncompleteRead {
	if (current && current.confirmedAt === undefined) return current;
	return { generation: report.generation, observedAt: current?.observedAt ?? now.toISOString() };
}

/**
 * The marker after a complete read planned against it (round 11 I1, round 12 B2): untouched when
 * another generation stands, confirmed by the first such read, cleared only by a read that started
 * with this very confirmation on its plan and at least `DISCOVERY_CONFIRM_MS` after it. A read that
 * planned before the confirmation (a slow worker whose stale list arrives late) neither confirms nor
 * clears a confirmed marker.
 */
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

/** The provider fields the reducer reads: its ID, and the capabilities that rule attribution. */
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

/**
 * Whether an error is a broken balance invariant (`assertBalances`): captures above the order total,
 * or refunds above the captured money. Operator endpoints answer it as `409 BALANCE_INVARIANT`
 * (round 22, Neon review important 1), never a 500.
 */
export function isBalanceFailure(error: unknown): error is Error {
	return typeof error === "object" && error !== null && BALANCE_FAILURES.has(error);
}

/**
 * Captures are capped at the order total, and provider refunds at what was captured. Voids need no
 * check: they book only what the payment still holds.
 */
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

/**
 * The checkout deadline to write when a provider reports `reported` and the order holds `stored`:
 * the earlier of the two, or undefined when the stored one already is (or the report is unusable).
 * A later report never extends payability, whatever the provider: a replay or a lagging read can
 * omit a shorter lifetime the checkout was created with, and a deadline that passed stays passed.
 */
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

/** The binding a reference-only match leaves on a completed refund command (P-B). */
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

/**
 * Whether a unique merchant reference proves a command's refund (P-B, round 9 important 4). On a
 * single-refund provider it does: the payment's only refund either is the command's request or that
 * request is refused. On a provider that takes several refunds the same reference can carry an
 * independent refund while the command's own request still lands, so a match is provisional and
 * keeps the command's amount reserved until its key, its own reply or an operator's named ID proves
 * it. An operator's `applied` without a named refund is no such proof (round 10 I5): they verified
 * the command's request landed, not that the refund visible under its reference is that request, so
 * on such a provider their hold is answered only by the command's key or the refunds they name
 * (`bindHold`).
 */
function referenceProves(rules: AttributionRules): boolean {
	return rules.singleRefund === true;
}

/**
 * The dispatch fields a pending command carries (its token, lease and reservation time). A command
 * completed provisionally, by a merchant reference alone, keeps them: its own request may still be
 * on the wire, so operator decisions on it wait out the lease and in-flight grace like a pending
 * command's (round 10 I6). Evidence that settles the command drops them once the dispatch is quiet;
 * round 31 (engine important 1): while it may still be active, a read keeps them on whatever it
 * saves (a result saved as failed, its reopened hold), so no decision lands while the request may be
 * on the wire.
 */
function dispatchFields(
	entry: Pick<JournalEntry, "key"> & { token?: string; leaseUntil?: number; reservedAt?: number },
): { token?: string; leaseUntil?: number; reservedAt?: number } {
	return {
		...(entry.token !== undefined ? { token: entry.token } : {}),
		...(entry.leaseUntil !== undefined ? { leaseUntil: entry.leaseUntil } : {}),
		...(entry.reservedAt !== undefined ? { reservedAt: entry.reservedAt } : {}),
	};
}

/** A completed command without the dispatch fields of a provisional completion. */
function withoutDispatch(entry: CompletedCommand): CompletedCommand {
	const { token: _token, leaseUntil: _lease, reservedAt: _reserved, ...rest } = entry;
	return rest;
}

/**
 * A completed refund command saved with `result`, and the target a failed or short result keeps
 * (`failedRefundTarget`, round 31: derived from the result it is saved with, never left stale).
 */
function withResult(
	entry: CompletedCommand,
	target: RefundBinding,
	result: Record<string, unknown>,
): CompletedCommand {
	const { failedTarget: _stale, ...rest } = entry;
	const failedTarget = failedRefundTarget({ operation: "refund", ...target }, result);
	return { ...rest, result, ...(failedTarget ? { failedTarget } : {}) };
}

/**
 * A completed refund command with the binding a reference-only match left (P-B): `unproven` from the
 * start when the reference cannot prove the match (`referenceProves`), so the command's amount stays
 * reserved beside the money the candidate books.
 */
function withBinding(
	entry: CompletedCommand,
	binding: RefundBinding | undefined,
	rules: AttributionRules,
): CompletedCommand {
	const { binding: _binding, unproven: _unproven, ...rest } = entry;
	if (!binding) return rest;
	return referenceProves(rules) ? { ...rest, binding } : { ...rest, binding, unproven: true };
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
	const left = new Set(a);
	return left.size === new Set(b).size && b.every((id) => left.has(id));
}

/** The native refund IDs an operator hold names. */
function heldIds(hold: {
	refundId?: string | undefined;
	refundIds?: string[] | undefined;
}): string[] {
	return [...(hold.refundId !== undefined ? [hold.refundId] : []), ...(hold.refundIds ?? [])];
}

/**
 * Settles what the ledger proves, in the write that records it: a pending refund command answered
 * by identity (P5), a void once a reversal is recorded, a cancel once the checkout ended, and an
 * operator hold whose operation is recorded or whose failure is proven. A cleared hold saves the
 * verified native IDs in the command's result, so a replay returns them.
 *
 * Attribution is derived on every write (P-B). An operation that answers a command with its whole
 * amount by evidence (the command's key, an operator's word) records the command's request on its
 * ledger entry. One tied by merchant reference alone records it `inferred`, and the completed
 * command keeps a `binding`: every write drops the inferred attributions and checks each binding
 * again from the whole ledger, so a later candidate under the same reference makes the command
 * `unproven` and its amount is reserved again. Returns the new journal, or undefined.
 */
function settleClaims(
	order: OrderRecord,
	ledger: Ledger,
	journal: readonly JournalEntry[],
	status: string,
	money: Money,
	rules: AttributionRules,
	/** The write's clock, for `dispatchMayBeActive` (round 31). */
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
	/**
	 * Round 29 (engine blocker 5, residual q2): the owners a claim with request key `key` matches
	 * against automatically. Refunds an operator disowned when releasing an earlier command with the
	 * same key stay out of every automatic match for it, even once a read confirms the key on them:
	 * they predate the new dispatch, so only an operator assigns them. Naming them stays possible.
	 */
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
						// Round 30 (engine nit 1): every part of a split assigned to the command by operator
						// decisions settles at its live parts, as a named split does.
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
				// Round 31 (engine important 1): a read that completes the command while its dispatch may
				// still be active keeps the dispatch fields, as a provisional completion always does.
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
		// Round 31 (engine nit 4): a result a merchant reference alone bound (P-B) is checked below
		// first, so the command's own key can still supersede the provisional match.
		if (!entry.awaiting && entry.failedTarget && !entry.binding) {
			// Round 30 (engine important 2): a failure saved under the confirmed key proved the request
			// failed only while no part of it moved money. A live refund that now carries the same
			// confirmed key (a split whose failed part was read first) contradicts the saved result: the
			// command is reopened as a hold on its target, which reserves its amount again, and it settles
			// once the parts add up or an operator names or assigns them. The result says pending, at the
			// command's amount, meanwhile, so a retry never replays the contradicted failure. Round 31
			// (engine important 3): a split saved at its live parts keeps its target too, and only a live
			// carrier its result does not name (a part the operator missed) reopens it. A reopened hold is
			// the operator's word only once they name or assign its parts (`settleHold`).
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
			// P-B: a reference-only attribution holds only while the reference still singles out the
			// command's operations among everything the order has seen.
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
			// The command's own key now answers it: the attribution rests on evidence. When the key is
			// on other operations than the provisional match named, they supersede it in this write:
			// the result names them, and the provisional ones are no longer the command's.
			if (match && match.basis !== "reference") {
				changed = true;
				if (!same) for (const id of provisional) if (owners.get(id) === entry.id) owners.delete(id);
				const operations = take(match, binding, entry.id);
				// Round 31: the dispatch fields stay while the dispatch may be active (important 1), and
				// the result keeps the target a failure needs to reopen (nit 4).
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

	/** A completed command's operator hold, settled when the ledger answers it (unchanged otherwise). */
	function settleHold(entry: CompletedCommand & { awaiting: OperatorHold }): JournalEntry {
		if (!targets(entry.awaiting)) return entry;
		const { awaiting: hold, ...rest } = entry;
		if (hold.operation === "refund") {
			// The refunds disowned for an earlier command with this key never answer the hold by identity
			// (round 29); the IDs the operator named still do.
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
				// Round 29 (engine blocker 1): a split the operator named with failed parts settles at
				// its live parts (`splitRefundResponse`).
				...(match.basis === "named"
					? splitRefundResponse(providerOrderId, hold.amountMinor ?? 0, operations)
					: refundResponse(providerOrderId, hold.amountMinor ?? 0, operations)),
				// Round 30: a hold the engine reopened is the operator's word only once they named or
				// assigned its refunds.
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

/** The reversal that books most of the order's void total now; ties go to the lowest ledger key. */
function principalVoid(ledger: Ledger, money: Money): string | undefined {
	let best: [string, number] | undefined;
	for (const key of [...money.voidShares.keys()].sort()) {
		const share = money.voidShares.get(key) ?? 0;
		if (!best || share > best[1]) best = [key, share];
	}
	const entry = best ? ledger.entries[best[0]] : undefined;
	return entry?.id;
}

/**
 * The callbacks the ledger owes: each capture's and refund's money beyond what was already
 * announced, kept on the entry, so a callback is owed once whichever path learns the money first and
 * the same reports in any order announce the same money per operation. Reversals are announced as
 * one order total (P-G): a `voided` callback is owed whenever the order's booked void total changed
 * since the last one, carrying the signed change, so a status-only report later quantified under
 * another ID, or a reversal later overlapped by a refund, never announces money the order does not
 * book. A released authorisation is announced once even though no captured money moved.
 */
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
			// An operator's decision below what was announced (round 21, `resolve-capture`) is a
			// correction: the callback carries the signed change and `correction: true`, and its ID the
			// correction's number, so it never collides with an earlier increase.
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
			// After a correction, a total can be announced again (500, 900, corrected to 600, 900 again):
			// every increase from then on carries its own number (`movements`, round 22, engine blocker 3;
			// decreases are numbered by `corrections`), so a merchant who deduplicates by callback ID never
			// drops one.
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
		// A failure announces the money it releases: what the refund reserved or asked for, or the
		// unsettled rest of a partial success.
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

/** At most this many refund IDs in an unshown-refund hold's reason; the hold lists them all. */
const UNSHOWN_REASON_IDS = 3;

/** Whether an unshown-refund report found nothing short. */
/**
 * Keeps the settled money a lift's acknowledgement could not cover on a fresh unshown-refund hold
 * (round 21, blocker 11), in the lift's own write: a new generation, the refunds named with what
 * they book now, and their excess as the shortfall.
 */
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

/**
 * Disputes captures again that a report contradicted after an operator decided them (round 21): each
 * joins the block (a new one when none stands) with the decided amount as proven and the report as
 * the claim, under a new generation.
 */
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

/**
 * Raises, keeps or drops the block's unshown-refund hold (F11-1, `Discrepancy.unshown`) for what this
 * write's complete reads showed. A report with an ID or a shortfall raises the hold (with a new
 * generation) unless the standing hold already names every ID and at least the shortfall, so repeated
 * identical reads write nothing; the hold joins the IDs of every raise. A clean report (the reads
 * showed every refund they were expected to) drops the hold, and the block with it when nothing else
 * stands on it, only when the reads also show everything the ledger the write found books (`covers`,
 * round 19, blocker 6). Booked facts are never retracted.
 */
function applyUnshown(
	ledger: Ledger,
	report: UnshownReport,
	/** The reads also showed everything the ledger this write found books (positive coverage). */
	covers: boolean,
	reads: readonly ShownRefunds[],
	now: Date,
	logger: { warn: (msg: string) => void },
	order: Pick<OrderRecord, "id">,
): void {
	const current = ledger.discrepancy?.unshown;
	if (report.refundIds.length > 0 || report.shortfallMinor > 0) {
		// What the raising reads expected of each named refund (round 20, blocker 7): the amount an
		// operator's lift reviews, and the most it may acknowledge.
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
					// A hold written without per-refund amounts reviews whatever each named refund books.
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

/**
 * Applies verified facts to an order in memory and returns the single patch that records them.
 * Facts are merged into the ledger (`ledger.ts`), which keeps each operation's latest known state;
 * the balances, the status and the callbacks owed are then derived from the ledger and the open
 * commands, and the commands and holds the ledger now proves are settled in the same patch. A fact
 * already known changes nothing, and the same facts in any order give the same balances, status and
 * money callbacks, so every path may apply the same snapshot any number of times.
 */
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
	/** Refund ledger keys a snapshot of this write marked disputed, with the largest claim it saw. */
	const disputes = new Map<string, number>();
	/** Captures a report of this write contradicted after an operator decided them (round 21). */
	const contradictedCaptures = new Map<string, DisputedCapture>();
	/** The states, and the success amounts, every copy in this write reported, by refund ledger key. */
	const copies = new Map<string, { states: Set<PaymentRefundState>; succeeded: Set<number> }>();
	/**
	 * Refund ledger keys a report in this write gave evidence about (round 20, important 3: a live
	 * report of nothing is not evidence): their omission mark goes, and none is marked omitted.
	 */
	const evidenced = new Set<string>();
	const mint = () => randomUUID();
	const currentStatus = () => deriveStatus(order, ledger, deriveMoney(order, ledger, journal));

	for (const fact of facts) {
		switch (fact.kind) {
			case "captured": {
				assertMoney(fact.amountMinor);
				assertCurrency(order, fact.currency);
				// Round 28 (engine blocker 4): an explicit zero passes through the capture's transition
				// like any other value. On a capture nothing holds or decided it books nothing (a money
				// no-op); on a disputed one it joins the observed values, and on a decided one it reopens
				// what the decision did not cover. A capture a read omits supplies no value at all.
				// Round 21: a capture the committing row's block disputes books no more than what every
				// copy proved, whatever the read's plan (`bookCapture`); one an operator decided books the
				// decision, and a report above what the decision covered disputes it again.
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
						// Every report that contradicted the decision (round 27, engine blocker 4).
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
				// A provider close is a durable fact, not a transition: it holds whatever arrives before or
				// after it, so the final status never depends on arrival order (`deriveStatus`).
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

	// P8: a block clears only in the write of the observation planned against this very generation.
	// Unexplained money it holds clears only on an operator's lift (round 14): an ordinary clearing
	// write drops every other requirement and leaves the block standing on that money alone.
	// An unshown-refund hold (F11-1) stands the same way; an operator's lift acknowledges the refunds
	// it names, and the audit records them. Round 21: a disputed capture the pass did not cover
	// (`coveredCaptures`: corroborated by both sources at the proven amount) stands too, on an ordinary
	// clear and on a lift alike: only `resolve-capture` decides it.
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
		// A covered capture's clean two-source confirmation is persisted with its revision (round 22,
		// engine blocker 2), through the capture's one transition.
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
	// Every refund's money state moves through its one transition (round 21, `transitionRefund`):
	// operator acknowledgements, held decisions, this write's evidence (a snapshot's dispute mark, a
	// contradiction among this write's copies or against what the row booked, or consistent progress),
	// and omissions. Only a reconciliation pass complete as a whole reports what it did not show
	// (`ShownRefunds.whole`, round 21 blocker 7), so only such a pass marks an omission.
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
	// Settled refunds a complete read no longer shows (F11-1), judged against the plan the read carries
	// (round 19, important 4): a refund booked after the read started, or the part of one that grew
	// after it started, was never expected of it. Dropping a standing hold also needs the read to show
	// what the ledger this write found books (round 19, blocker 6: positive coverage), and a pass
	// complete as a whole (round 21, blocker 7), so a read planned before a refund was booked, or one
	// beside a bounded or failed read, never erases the hold a newer read raised for it.
	const unshown = unshownRefunds(recorded, shownReads, acknowledgedIds);
	if (unshown !== undefined) {
		const clean = unshown.refundIds.length === 0 && unshown.shortfallMinor === 0;
		const covers =
			clean &&
			shownReads.every((read) => read.whole) &&
			isClean(unshownRefunds(recorded, shownReads, acknowledgedIds, refundPlan(recorded)));
		applyUnshown(ledger, unshown, covers, shownReads, now, options.logger, order);
	}
	// What a lift's acknowledgement could not cover (round 21, blocker 11: money a refund booked above
	// what the hold reviewed while the lift ran) stays held in this same write, on a fresh generation,
	// so no command ever sees the order unblocked in between.
	if (unacknowledged.length > 0)
		holdUnacknowledged(ledger, unacknowledged, now, options.logger, order);
	// A capture a report contradicted after an operator decided it is disputed again (round 21).
	if (contradictedCaptures.size > 0)
		disputeCaptures(ledger, provider, contradictedCaptures, now, mint, options.logger, order);
	// Both newer sources agree on less than a dispute's proven amount (round 22, engine blocker 7).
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
	// Incomplete discovery: a complete read confirms, then clears, the marker it planned against; an
	// incomplete one records it (round 10 I2, round 11 I1).
	if (options.clearsIncompleteRead !== undefined) {
		const next = completeRead(ledger.incompleteRead, options.clearsIncompleteRead, now);
		if (next) ledger.incompleteRead = next;
		else delete ledger.incompleteRead;
	}
	if (options.incompleteRead)
		ledger.incompleteRead = raiseIncompleteRead(ledger.incompleteRead, options.incompleteRead, now);
	const proven = deriveMoney(order, ledger, journal);
	// Payment-wide facts (a method that takes no refund) are judged on the details this same write
	// commits, never on the stale row.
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
	// Money a snapshot reported beyond what it listed is held by a discrepancy block raised in this
	// same write (round 13): the requirement is what this write books plus the unexplained amount.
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
			// The engine writes only canonical statuses.
			from: order.status as CanonicalStatus,
			to: status as CanonicalStatus,
		});
	}
	if (owed.length > 0) patch.callbacks = appendCallbacks(order.callbacks, owed);
	if (Object.keys(patch).length === 0) return { patch: null, status: order.status };
	patch.updatedAt = now;
	return { patch, status };
}
