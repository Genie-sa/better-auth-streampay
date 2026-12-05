/**
 * Refund commands: the rules a refund is checked against, the one request every dispatch of a
 * command sends, and the recovery of a refund whose outcome is unknown. Recovery is shared by an
 * admin retry and the sweeper, so both follow the same money rules (`docs/payments-design.md`):
 * elapsed time never settles money, neither `findRefund` answering `absent` nor a refused re-send
 * releases a reservation, and a refund is sent again only when the provider makes a duplicate
 * impossible.
 */
import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import {
	isDefinitiveRejection,
	observedOrderOf,
	PAYMENT_ERROR_CODES,
	type PaymentErrorCode,
} from "../core/errors";
import { incompleteKindOf } from "../core/incomplete";
import { ledgerKey } from "../core/ledger";
import { formatAmount } from "../core/money";
import type { PaymentProvider } from "../core/provider";
import type {
	PaymentMoneyOperation,
	PaymentOrderState,
	PaymentRefundArgs,
	PaymentRefundResult,
} from "../core/types";
import type { PaymentEngine, PaymentOptions } from "../plugin-types";
import {
	attributionConflict,
	type ClaimMatch,
	carriesKey,
	competingConfirmedKey,
	matchOperations,
	NO_OWNER,
	observesKey,
	ownersOf,
	type RefundClaim,
	resultRefundIds,
	splitRefundResponse,
} from "./attribution";
import { commitBlock, type EvidencePlan, evidencePlan, rederivePatch } from "./commit";
import {
	assertConsistent,
	type DiscrepancyEvidence,
	isDiscrepancyBlock,
	joinEvidence,
	joinedRefundEntry,
	observationEvidence,
	orderBlock,
	type RefundSource,
	snapshotEvidence,
} from "./discrepancy";
import {
	type CompletedCommand,
	type OperatorHold,
	type PendingCommand,
	pendingCommands,
	readCommands,
} from "./journals";
import {
	type Discrepancy,
	isLiveRefund,
	isOpenRefund,
	type Ledger,
	type RefundDecision,
	type RefundDecisionBasis,
	type RefundEntry,
	type RetainedRefundEvidence,
	readLedger,
	refundView,
	writeLedger,
} from "./ledger";
import {
	claimDispatch,
	commandRefundRequest,
	dispatchMayBeActive,
	endDispatch,
	isCommandConflict,
	lookupRefundCommand,
	type RefundLookupOutcome,
	refundResponse,
	type Settlement,
	sendUnderLease,
	settleCommand,
} from "./money-command";
import { type RefundOperatorDecision, transitionRefund } from "./money-state";
import {
	applyObservedOrder,
	checkedObservation,
	type Discovery,
	discoveryDue,
	factsPatch,
	joinDiscovery,
	type LookupObservation,
	lookupDiscovery,
} from "./observation";
import {
	balances,
	type DiscoveryOptions,
	type OrderFact,
	type OrderRecord,
	type ReducerProvider,
	refundAllowanceUsed,
	refundableMinor,
} from "./order";
import { mutatedRow, mutateOrder, ORDER_MODEL, type OrderWhere } from "./order-store";
import { reconcileOrder } from "./reconcile";
import { replayWindowOpen } from "./replay";
import { defaultNotificationUrl } from "./shared";
import { snapshotFacts, snapshotGap, snapshotIncomplete } from "./snapshot";
import {
	isDiscrepancy,
	keyObserved,
	operationFact,
	requestProblem,
	validOperation,
} from "./validate";

export interface AdminRefundResponse extends Omit<PaymentRefundResult, "raw" | "operations"> {
	operations: PaymentMoneyOperation[];
	/** Set when an operator resolved the command after verifying it on the provider dashboard. */
	resolvedByOperator?: true;
}

function badRequest(code: PaymentErrorCode, message?: string): APIError {
	return new APIError("BAD_REQUEST", {
		code,
		message: message ?? PAYMENT_ERROR_CODES[code].message,
	});
}

/**
 * Refund rules from the provider's capabilities, the payment method and the latest balances. Runs
 * in the reserving write, and again before a re-send that may be the first effective dispatch.
 */
export function checkRefund(provider: PaymentProvider, order: OrderRecord, amountMinor: number) {
	assertConsistent(order);
	if (order.refundable === false) throw badRequest("REFUND_NOT_SUPPORTED_FOR_METHOD");
	if (!provider.capabilities.multipleRefunds && refundAllowanceUsed(order))
		throw badRequest("REFUND_LIMIT_REACHED");
	const refundable = refundableMinor(order);
	if (amountMinor > refundable)
		throw badRequest(
			"REFUND_EXCEEDS_CAPTURED",
			`${PAYMENT_ERROR_CODES.REFUND_EXCEEDS_CAPTURED.message} (${refundable} minor units refundable)`,
		);
	const { captured, voided } = balances(order);
	if (amountMinor < captured - voided) {
		if (!provider.capabilities.partialRefund)
			throw badRequest("OPERATION_NOT_SUPPORTED", `${provider.id} only refunds the full amount`);
		if (order.partialRefundable === false) throw badRequest("REFUND_NOT_SUPPORTED_FOR_METHOD");
	}
}

export { assertConsistent } from "./discrepancy";

export interface RefundDeps {
	engine: PaymentEngine;
	provider: PaymentProvider;
	options: PaymentOptions;
}

/** A refund command as persisted before its first dispatch. */
export type RefundTarget = Required<
	Pick<PendingCommand, "providerOrderId" | "requestKey" | "reference" | "amountMinor" | "currency">
> &
	Pick<PendingCommand, "reason">;

function refundTargetOf(entry: PendingCommand): RefundTarget | undefined {
	const { providerOrderId, requestKey, reference, amountMinor, currency } = entry;
	if (!providerOrderId || !requestKey || !reference || amountMinor === undefined || !currency)
		return undefined;
	return {
		providerOrderId,
		requestKey,
		reference,
		amountMinor,
		currency,
		...(entry.reason !== undefined ? { reason: entry.reason } : {}),
	};
}

/** The provider request for a refund command. Every dispatch of the command sends this same request. */
export function refundArgs(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	target: RefundTarget,
): PaymentRefundArgs {
	const { provider } = deps;
	return {
		totalAmount: formatAmount(target.amountMinor, target.currency),
		merchantRefundId: target.reference,
		idempotencyKey: target.requestKey,
		...(target.reason !== undefined ? { reason: target.reason } : {}),
		...(provider.capabilities.refundNotificationUrl
			? {
					notificationUrl: defaultNotificationUrl(deps.options, provider.id, ctx.context.baseURL),
				}
			: {}),
	};
}

/**
 * The operations a refund result establishes for the command, or null when it establishes nothing:
 * an `unknown` result (the adapter could not tell whether a refund exists) or one the shared
 * validator rejects for this request. The command then stays pending, exactly as if the response
 * had been lost.
 *
 * A `failed` result for the command's provider order is affirmative evidence that no refund
 * happened (money rule P2b). Its amount, and the total of its operations, must be the requested
 * one or 0: Moyasar answers a refund of a payment that turned out to be voided with `failed` and
 * amount 0. Such a result settles the command as failed, which releases what it held; no money
 * moves. A failure reporting any other amount establishes nothing. A live result must add up to
 * the requested amount, and no operation may record another request's key or merchant reference.
 */
export function resultOperations(
	result: PaymentRefundResult,
	target: RefundTarget,
): PaymentMoneyOperation[] | null {
	if (result.state === "unknown") return null;
	if (
		result.providerOrderId !== target.providerOrderId ||
		typeof result.refundId !== "string" ||
		result.refundId.length === 0
	)
		return null;
	const operations: PaymentMoneyOperation[] = (
		result.operations ?? [
			{
				id: result.refundId,
				kind: "refunded",
				amountMinor: result.amountMinor,
				currency: target.currency as PaymentMoneyOperation["currency"],
				reference: target.reference,
			},
		]
	).map((operation) => ({ ...operation, state: operation.state ?? result.state }));
	const valid = (operation: PaymentMoneyOperation) => {
		try {
			validOperation({ currency: target.currency }, operation);
		} catch {
			return false;
		}
		return (
			requestProblem(operation, {
				requestKey: target.requestKey,
				reference: target.reference,
				amountMinor: target.amountMinor,
				currency: target.currency,
			}) === undefined
		);
	};
	if (
		!operations.some((operation) => operation.id === result.refundId) ||
		new Set(operations.map((operation) => operation.id)).size !== operations.length ||
		!operations.every(valid)
	)
		return null;
	const total = operations.reduce((sum, operation) => sum + operation.amountMinor, 0);
	if (result.state === "failed") {
		// Zero or the requested amount; anything between is not this request's failure, so the
		// command stays reserved for later evidence.
		const fits = (amountMinor: number) => amountMinor === 0 || amountMinor === target.amountMinor;
		const failed =
			fits(result.amountMinor) &&
			operations.every((operation) => operation.state === "failed") &&
			fits(total);
		return failed ? operations : null;
	}
	const consistent =
		result.amountMinor === target.amountMinor &&
		operations.every((operation) => operation.state !== "unknown") &&
		total === target.amountMinor;
	return consistent ? operations : null;
}

/**
 * The facts that record operations attributed to a refund command's dispatch. An operation is
 * attributed to the command (its request key and reference) only when it alone carries the
 * command's amount, or is its failure.
 */
function attributedFacts(
	order: OrderRecord,
	claim: Pick<OperatorHold, "requestKey" | "reference" | "amountMinor">,
	operations: PaymentMoneyOperation[],
): OrderFact[] {
	const [only] = operations;
	const request =
		operations.length === 1 &&
		only &&
		((only.state ?? "succeeded") === "failed" || only.amountMinor === claim.amountMinor)
			? commandRefundRequest(claim)
			: undefined;
	return operations.map((operation) => operationFact(order, operation, { request }));
}

/**
 * The facts for operations that another command owns (P-D): their money with the identity the
 * provider reported, never the command's request nor the identity this engine assumed for its own
 * reply (`assumed`: the reply carried no operations, so the engine filled in the command's merchant
 * reference). Provider-reported identity stays, so a failure the provider reported for another
 * request never satisfies the owner's open refund (P2). A failure left with no reported identity is
 * not recorded at all: it would release the owner's money on an answer to a different request, and
 * nothing proves which operation it is about.
 */
function unattributedFacts(
	order: OrderRecord,
	operations: PaymentMoneyOperation[],
	assumed = false,
): OrderFact[] {
	return operations.flatMap((operation) => {
		const reported: PaymentMoneyOperation = assumed
			? (({ reference: _reference, requestKey: _requestKey, ...money }) => money)(operation)
			: operation;
		const failed = (reported.state ?? "succeeded") === "failed";
		if (failed && reported.requestKey === undefined && reported.reference === undefined) return [];
		return [operationFact(order, reported)];
	});
}

/**
 * Whether a lookup's `found` proves the operations answer this request (P-B): each carries the
 * request's key, or, on a single-refund provider whose refunds need not carry the key (Moyasar,
 * which the contract lets answer `found` for the payment's one refund of that amount), carries no
 * request identity at all. A provider that promises every refund carries the key
 * (`refundsCarryRequestKey`) proves nothing with a keyless answer, and neither does one that takes
 * several refunds, where an anonymous refund can be anyone's. An operation tied by its merchant
 * reference alone proves no more than the reference: its attribution is derived by the reducer and
 * checked again on every write.
 */
function lookupProves(
	provider: Pick<PaymentProvider, "capabilities">,
	claim: Pick<OperatorHold, "requestKey">,
	operations: readonly PaymentMoneyOperation[],
): boolean {
	const anonymousProves =
		provider.capabilities.refundsCarryRequestKey !== true &&
		provider.capabilities.multipleRefunds === false;
	return operations.every((operation) =>
		operation.requestKey !== undefined
			? operation.requestKey === claim.requestKey && !keyObserved(operation)
			: operation.reference === undefined && anonymousProves,
	);
}

/** The facts for operations with the identity the provider reported and no attribution. */
function identifiedFacts(order: OrderRecord, operations: PaymentMoneyOperation[]): OrderFact[] {
	return operations.map((operation) => operationFact(order, operation));
}

/**
 * The facts for a receipt that another request's confirmed key also claims (round 29, engine
 * blocker 3): the identity the provider reported, with no attribution. When the operations answered
 * this very request (`answered`: the provider's reply to it, or a lookup that proves it), an operation
 * that states no key also takes the claim's key as a confirmed report. A reply carries the request's
 * key implicitly. So the provider's answer stays on record beside the competing key, and the receipt
 * remains a confirmed carrier of both requests until an operator decides. An ordinary disown refuses
 * it.
 */
function contestedFacts(
	order: OrderRecord,
	claim: RefundClaim,
	operations: PaymentMoneyOperation[],
	answered: boolean,
): OrderFact[] {
	const key = claim.requestKey;
	if (!answered || key === undefined) return identifiedFacts(order, operations);
	return identifiedFacts(
		order,
		operations.map((operation) =>
			operation.requestKey === undefined ? { ...operation, requestKey: key } : operation,
		),
	);
}

/**
 * A saved refund result with its operations' state and amount read again from the ledger, so a
 * retry replays what the ledger now says (success over failure, the larger amount) once a late
 * reply was merged (P-A). Unchanged when an operation is missing from the ledger. Round 31 (engine
 * important 1): a result naming several parts, some failed, keeps the split's meaning
 * (`splitRefundResponse`): it states the live parts' sum and outcome, never the command's amount with
 * a mixed state, so a split an operator closed keeps the amount they settled it at.
 */
function refreshedResult(
	provider: ReducerProvider,
	target: RefundTarget,
	saved: Record<string, unknown>,
	order: OrderRecord,
): Record<string, unknown> {
	const ledger = readLedger(order.appliedOperations);
	const entries = resultRefundIds(saved).map(
		(id) => ledger.entries[ledgerKey(provider, { kind: "refunded", id })],
	);
	if (entries.length === 0 || !entries.every((entry) => entry?.kind === "refunded")) return saved;
	const refunds = entries as RefundEntry[];
	const match: ClaimMatch = { entries: refunds, views: refunds.map(refundView), basis: "named" };
	const operations = matchOperations(match, target.currency);
	const refundId = typeof saved.refundId === "string" ? saved.refundId : undefined;
	const refreshed = {
		...saved,
		...splitRefundResponse(target.providerOrderId, target.amountMinor, operations),
		...(refundId !== undefined ? { refundId } : {}),
	};
	return JSON.stringify(refreshed) === JSON.stringify(saved) ? saved : refreshed;
}

/**
 * What else the write that settles a refund command records (round 13 A): the order the lookup
 * observed (`observed`, already checked; its facts land in the same write, so a sibling refund the
 * search saw is booked) and the discovery marker when the lookup returned no complete observation
 * (`discovery`), so the next sweep looks for siblings itself.
 */
export interface SettlementExtra {
	observed?: PaymentOrderState | undefined;
	discovery?: Pick<DiscoveryOptions, "incompleteRead"> | undefined;
	/**
	 * The plan captured from the order before the provider I/O that produced the reply or lookup
	 * (round 23, engine blocker 3; required, round 24): the settle write goes through the one guarded
	 * commit, which drops capture money read under an older revision.
	 */
	plan: EvidencePlan;
}

/** The settlement extras for a lookup's outcome (`SettlementExtra`). */
function lookupExtra(outcome: LookupObservation, plan: EvidencePlan): SettlementExtra {
	return { observed: outcome.snapshot, discovery: lookupDiscovery(outcome), plan };
}

/**
 * The settlement extras for the order a refund reply observed (`PaymentRefundResult.order`, round
 * 14), checked against `order`: its snapshot when usable, and the discovery marker when it is
 * incomplete or could not be used. An observation whose money does not add up is recorded as a block
 * first (P8); the reply still settles the command from its own evidence. `discovery`: what an earlier
 * observation of the same recovery (its lookup) already requires.
 */
export async function replyExtra(
	ctx: GenericEndpointContext,
	deps: Pick<RefundDeps, "engine" | "provider">,
	where: OrderWhere,
	target: Pick<RefundTarget, "providerOrderId" | "currency">,
	observed: PaymentOrderState | undefined,
	order: OrderRecord,
	/** The plan taken from `order` before the provider I/O that produced the reply (round 24). */
	plan: EvidencePlan,
	discovery: Discovery = {},
): Promise<SettlementExtra> {
	const checked = checkedObservation(
		ctx,
		deps.provider,
		{ providerOrderId: target.providerOrderId },
		order,
		target.currency,
		observed,
	);
	// Through the one guarded commit, under the request's plan (round 24).
	if (checked.discrepancy)
		await commitBlock(ctx, deps, where, checked.discrepancy, checked.evidence ?? {}, plan);
	return {
		observed: checked.snapshot,
		discovery: joinDiscovery(discovery, checked.discovery),
		plan,
	};
}

/**
 * The settlement of a refund command by the operations attributed to it: its response, and the
 * facts that record them in the same write. Ownership is checked against the freshly loaded row
 * (P-D): operations another command or hold owns, or that the ledger attributes to another request,
 * are recorded as money only and the command keeps its reservation (409). On a command another
 * worker completed first, the reply is still merged and the saved result refreshed (P-A). A
 * lookup's answer that ties the operations by merchant reference alone completes the command only
 * as the reducer derives it from the whole ledger (P-B).
 */
export function refundSettlement(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	entry: PendingCommand,
	target: RefundTarget,
	operations: PaymentMoneyOperation[],
	refundId: string | undefined,
	source: "reply" | "lookup",
	/** The reply carried no operations: the identity on `operations` is the engine's assumption. */
	assumed: boolean,
	extra: SettlementExtra,
): (order: OrderRecord) => Settlement<AdminRefundResponse> {
	const record = (row: OrderRecord, facts: OrderFact[]) =>
		factsPatch(
			ctx,
			deps.engine,
			deps.provider,
			row,
			[...(extra.observed ? snapshotFacts(row, extra.observed) : []), ...facts],
			extra.discovery ?? {},
			extra.plan,
		);
	return (order) => {
		const response = refundResponse(
			target.providerOrderId,
			target.amountMinor,
			operations,
			refundId,
		);
		const journal = readCommands(order.moneyCommands);
		const ledger = readLedger(order.appliedOperations);
		const problem = attributionConflict(
			journal,
			ledger,
			entry.id,
			entry,
			operations.map((operation) => operation.id),
		);
		if (problem) {
			// Round 30 (engine nit 2): the provider's direct reply names a receipt another command's
			// result or hold already owns. The reply answers this very request, so its key is recorded on
			// the receipt as `contestedFacts` records it beside a competing confirmed key (p5): this command
			// then cannot be released unnoticed, and only an operator's ownership decision frees it.
			const owners = ownersOf(journal, ledger);
			const ownedElsewhere =
				source === "reply" &&
				operations.some((operation) => {
					const owner = owners.get(operation.id);
					return owner !== undefined && owner !== NO_OWNER && owner !== entry.id;
				});
			return {
				response,
				conflict: `The provider answered this refund with an operation it cannot take: ${problem}. It stays reserved until an operator resolves it`,
				record: (row) =>
					record(
						row,
						ownedElsewhere
							? contestedFacts(row, entry, operations, true)
							: unattributedFacts(row, operations, assumed),
					),
			};
		}
		// Round 29 (engine blocker 3): the combined confirmed keys of the stored receipt, the answer and
		// the order it attached. A receipt another request's key was also confirmed on has two owners by
		// the provider's word: its money is recorded under its native ID, and only an operator decides.
		const contested = competingConfirmedKey(
			readLedger(order.appliedOperations),
			entry,
			operations,
			[...operations, ...(extra.observed?.operations ?? [])],
		);
		if (contested) {
			const answered = source === "reply" || lookupProves(deps.provider, entry, operations);
			return {
				response,
				derive: `Refund ${contested.refundId} also carries another request's confirmed key; it stays reserved until an operator decides which command owns it (resolve-command with outcome "applied" and the refund's ID, or resolve-refund-owner)`,
				record: (row) => record(row, contestedFacts(row, entry, operations, answered)),
			};
		}
		// Round 27: an answer that only observed a key (it states it, nothing confirmed it) settles
		// nothing on either path; its money is recorded under the native IDs.
		if (operations.some(keyObserved))
			return {
				response,
				derive:
					"The provider's record states this refund's request key, but the read did not confirm it; it stays reserved until a confirmed read, the sweep's lookup or an operator settles it",
				record: (row) => record(row, identifiedFacts(row, operations)),
			};
		if (source === "lookup" && !lookupProves(deps.provider, entry, operations))
			return {
				response,
				derive:
					"Only a merchant reference ties the provider's record to this refund, and the order cannot single it out; it stays reserved until a read or an operator settles it",
				record: (row) => record(row, identifiedFacts(row, operations)),
			};
		return {
			response,
			record: (row) => record(row, attributedFacts(row, entry, operations)),
			refresh: (saved, row) => refreshedResult(deps.provider, target, saved, row),
			// The provider's direct answer to this request outranks a provisional reference-only match.
			...(source === "reply" ? { supersede: true as const } : {}),
		};
	};
}

/** Whether a refund reply's operations are the engine's assumption (it carried none of its own). */
export function assumedIdentity(result: Pick<PaymentRefundResult, "operations">): boolean {
	return result.operations === undefined;
}

/**
 * Records the block a refund settlement's write raised (P8, round 10 I1): the reply or lookup was
 * verified for this request, but the order's stored money cannot take it (a stale local reservation,
 * a capture not booked yet). Its operations are the evidence the rejected write would otherwise
 * forget: the block requires each native ID, with the money it reported, so the next read must
 * account for it before refunds and voids resume. Nothing was written: the command stays pending
 * with its reservation.
 */
export async function recordSettlementDiscrepancy(
	ctx: GenericEndpointContext,
	deps: Pick<RefundDeps, "engine" | "provider">,
	where: OrderWhere,
	error: Error,
	operations: readonly PaymentMoneyOperation[],
	source: RefundSource,
	/** What the same write would have applied beside them (round 13 A): kept by the block too. */
	extra: SettlementExtra & { order?: OrderRecord | undefined },
): Promise<void> {
	const observed: DiscrepancyEvidence = extra.observed
		? extra.order
			? snapshotEvidence(extra.order, extra.observed)
			: observationEvidence(extra.observed)
		: {};
	// Through the one guarded commit, under the plan of the reply or lookup (round 24).
	await commitBlock(
		ctx,
		deps,
		where,
		error,
		joinEvidence(
			observationEvidence(
				undefined,
				operations.map((operation) => ({ operation, source })),
				// A reported failure carries no money, but its ID is still this request's outcome to verify.
				operations.map((operation) => operation.id),
			),
			observed,
			extra.discovery?.incompleteRead ? { incompleteRead: extra.discovery.incompleteRead } : {},
		),
		extra.plan,
	);
}

/**
 * Settles a recovered refund command. An outcome another command owns (P-D) leaves it unresolved
 * with its reservation, for an operator, instead of failing the recovery; an outcome the stored
 * money cannot take records a block naming its operations and leaves it unresolved too (P8).
 */
async function settleRefund(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	entry: PendingCommand,
	target: RefundTarget,
	operations: PaymentMoneyOperation[],
	source: { reply: string; assumed: boolean } | "lookup",
	extra: SettlementExtra & { order?: OrderRecord | undefined },
): Promise<RefundRecovery> {
	const reply = source === "lookup" ? undefined : source.reply;
	const assumed = source !== "lookup" && source.assumed;
	try {
		return settled(
			await settleCommand(
				ctx,
				where,
				entry,
				refundSettlement(
					ctx,
					deps,
					entry,
					target,
					operations,
					reply,
					reply === undefined ? "lookup" : "reply",
					assumed,
					extra,
				),
			),
		);
	} catch (error) {
		if (isDiscrepancy(error)) {
			await recordSettlementDiscrepancy(
				ctx,
				deps,
				where,
				error,
				operations,
				reply === undefined ? "list" : "detail",
				extra,
			);
			return blockedRecovery(
				`${error.message}; the command stays reserved until a consistent provider read`,
			);
		}
		if (!isCommandConflict(error)) throw error;
		return unresolved(error.message);
	}
}

/**
 * Whether sending the command's request again can never refund twice: a same-key replay the
 * provider still deduplicates (its window runs from the first dispatch, which the reservation
 * immediately precedes, and a replay never extends it; see `replayWindowOpen` for the margin), or a
 * provider that takes one refund per payment and refuses a duplicate.
 */
export function safeResend(
	provider: Pick<PaymentProvider, "capabilities">,
	entry: Pick<PendingCommand, "reservedAt">,
	now = Date.now(),
): "replay" | "single-refund" | undefined {
	if (replayWindowOpen(provider.capabilities.replayableRefundWindowMs, entry.reservedAt, now))
		return "replay";
	if (!provider.capabilities.multipleRefunds) return "single-refund";
	return undefined;
}

export type RefundRecovery =
	| { kind: "settled"; response: AdminRefundResponse }
	| {
			kind: "unresolved";
			reason: string;
			/**
			 * A discrepancy block or a disputed refund suppresses every re-send (P8): the request answers
			 * 409 `PROVIDER_DISCREPANCY`, built from the order as stored after the recovery's writes
			 * (`providerDiscrepancy`, round 25), so it names every disputed refund. Otherwise the generic
			 * `REFUND_OUTCOME_UNKNOWN`.
			 */
			blocked?: true;
	  };

/**
 * Resolves a refund command whose outcome is unknown. Identity evidence settles it (`found`) at any
 * time. Anything else waits while a dispatch may still be running or in flight; after that the
 * request is sent again only when `safeResend` allows it and the latest balance and method rules
 * still support it as a first effective refund. Everything else leaves the command, and its
 * reservation, for an operator.
 *
 * Before a re-send the order's balance is verified (round 12 B1, B3): a provider snapshot is applied
 * through the shared reconciliation path (`reconcileOrder`), the one the lookup already read and
 * checked when it read one, otherwise a fresh read. So money the lookup saw but could not attribute
 * (a dashboard refund, an unlisted total) is booked or held, and the guarded claim then checks the
 * re-send against it. A verification that fails for any reason (a read, a rejected snapshot, a
 * failed write) suppresses the re-send: the command stays reserved.
 *
 * Every write that records the outcome also applies the order the lookup observed, a `found` match
 * included (round 13 A): a sibling the search saw is booked beside the command's own refund. A lookup
 * that returned no complete observation leaves the incomplete-discovery marker in that write, so the
 * next sweep reads the order for siblings even when a later verification read lagged behind it.
 */
export async function recoverRefundCommand(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	entry: PendingCommand,
	order: OrderRecord,
): Promise<RefundRecovery> {
	const { provider } = deps;
	const target = refundTargetOf(entry);
	if (!target) return unresolved("the command predates recorded request identities");
	// What every write of this recovery planned against, before its first provider call (round 23).
	const plan = evidencePlan(order);
	const outcome = await lookupRefundCommand(ctx, provider, entry, order);
	if (outcome.kind === "found") {
		// The order the search read does not add up: block on it, then still settle the command from
		// its identity evidence (recovery from evidence continues under a block).
		if (outcome.discrepancy)
			await commitBlock(ctx, deps, where, outcome.discrepancy, lookupEvidence(outcome), plan);
		return settleRefund(ctx, deps, where, entry, target, outcome.operations, "lookup", {
			...lookupExtra(outcome, plan),
			order,
		});
	}
	// P8: a lookup can be inconclusive about this command and still conclusive that its money does
	// not add up. That evidence is persisted as a block before any re-send is considered, and an
	// order the lookup carried that checked out on its own is booked too (round 16, engine item 6).
	if (outcome.kind === "inconclusive" && outcome.discrepancy)
		return blockOnLookup(ctx, deps, where, entry, outcome, outcome.discrepancy, plan);
	// Whatever the search read is booked now, before anything decides on a re-send (round 14,
	// important 1): an early exit (in-flight grace, an expired replay window, a standing block) never
	// drops it, and the command keeps its own reservation until its outcome is proved. A search that
	// returned no complete observation leaves the discovery marker in the same write.
	const booked = await applyObservedOrder(
		ctx,
		deps.engine,
		provider,
		where,
		outcome.snapshot,
		true,
		plan,
	);
	if (booked === "blocked")
		return blockedRecovery(
			"the order the lookup read does not add up; the command stays reserved until a consistent provider read",
		);
	// The lookup's observation may have proven this very request (round 24, engine important 8).
	const proven = await completedRecovery(ctx, where, entry);
	if (proven) return proven;
	// P8: while a discrepancy stands no refund is dispatched, so nothing but evidence or an operator
	// moves the command; the answer names the block, also within the in-flight grace (the claim
	// below re-checks it in its write). Judged on the row as stored after the lookup's observation was
	// applied (round 25, Neon review I1): a refund that observation froze blocks here too.
	const blocked = orderBlock((await currentRow(ctx, where)) ?? order);
	if (blocked)
		return blockedRecovery(
			`${blocked.reason}; the command stays reserved until a consistent provider read`,
		);
	if (dispatchMayBeActive(entry))
		return unresolved("a dispatch of this refund may still be in flight");
	const mode = safeResend(provider, entry);
	if (!mode)
		return unresolved(
			outcome.kind === "absent"
				? "the provider has no record of it yet, and re-sending could refund twice; an operator must resolve it"
				: outcome.reason,
		);
	// What the lookup read could not be recorded: the balance it showed is not on the order, so no
	// re-send is checked against it (round 12 B1).
	if (booked === "failed")
		return unresolved(
			"the order the lookup read could not be recorded before sending it again; it stays reserved",
		);
	const verified = await verifyBalance(ctx, deps, where, entry, target, outcome.snapshot);
	if (verified) return verified;
	const claim = await claimDispatch(ctx, where, entry, {
		revalidate: (order) => checkRefund(provider, order, target.amountMinor),
	});
	if (claim.kind === "busy") return unresolved(claim.reason);
	if (claim.kind === "refused" && isDiscrepancyBlock(claim.error))
		return blockedRecovery(
			`the re-send claim found a standing provider discrepancy (${describe(claim.error)}); the command stays reserved until a consistent provider read`,
		);
	if (claim.kind === "refused")
		return unresolved(
			`the latest balance no longer supports sending it again (${describe(claim.error)}); it stays reserved until it is resolved`,
		);
	// The claim was awaited: a replay window that closed meanwhile must not be used.
	if (!safeResend(provider, claim.entry)) {
		await endDispatch(ctx, where, claim.entry);
		return unresolved(
			"the provider's replay window closed before the re-send could be sent; an operator must resolve it",
		);
	}
	// The lookup's observation is already booked; the settle write keeps discovery due when it was
	// missing or incomplete (round 13 A).
	return resendRefund(ctx, deps, where, claim.entry, target, order, {
		discovery: lookupDiscovery(outcome),
		order,
		plan,
	});
}

/**
 * Settles a refund command whose reply threw a typed discrepancy after the error's attachment was
 * booked (live run N14-1), when the provider's records already prove the request. The attachment
 * books the refund under its native ID, but on a provider whose refunds carry no request key
 * (Moyasar) nothing in it names this request, so the command stayed pending: the call answered 409,
 * and until the sweep the same money counted twice (as the booked refund and as the command's
 * reservation). The sweep settles such a command from a lookup (`recoverRefundCommand`); this runs
 * that same lookup at once and settles a `found` answer the same way (`settleRefund`), never
 * re-sending. Any other answer books what the lookup read (round 14, important 1) and leaves the
 * command pending for the sweep. Undefined unless the command is settled.
 *
 * Round 27 (engine important): the sweep can settle the same reservation while this lookup runs. So
 * once every piece of the lookup's evidence is recorded (a block it justifies stays), the saved result
 * of the same reservation (the command's key and input hash) answers before any unresolved outcome is
 * mapped, and a command already completed on entry answers its saved result at once.
 */
export async function settleThrownReply(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	entry: Pick<PendingCommand, "key" | "hash">,
	fallback: OrderRecord,
): Promise<{ kind: "settled"; response: AdminRefundResponse } | undefined> {
	const row = (await currentRow(ctx, where)) ?? fallback;
	const pending = readCommands(row.moneyCommands).find((candidate) => candidate.key === entry.key);
	const saved = async () => {
		const done = await completedRecovery(ctx, where, entry);
		return done?.kind === "settled" ? done : undefined;
	};
	if (pending?.state === "completed") return pending.hash === entry.hash ? saved() : undefined;
	if (pending?.state !== "pending" || pending.hash !== entry.hash) return undefined;
	const target = refundTargetOf(pending);
	if (!target) return saved();
	// The lookup's own plan, taken from the row right before its request (round 25, engine blocker 1).
	const plan = evidencePlan(row);
	const outcome = await lookupRefundCommand(ctx, deps.provider, pending, row);
	if (outcome.kind === "found") {
		if (outcome.discrepancy)
			await commitBlock(ctx, deps, where, outcome.discrepancy, lookupEvidence(outcome), plan);
		const recovery = await settleRefund(
			ctx,
			deps,
			where,
			pending,
			target,
			outcome.operations,
			"lookup",
			{ ...lookupExtra(outcome, plan), order: row },
		);
		return recovery.kind === "settled" ? recovery : saved();
	}
	if (outcome.kind === "inconclusive" && outcome.discrepancy) {
		const blocked = await blockOnLookup(
			ctx,
			deps,
			where,
			pending,
			outcome,
			outcome.discrepancy,
			plan,
		);
		// The block stands on its own evidence; a sweep that settled the reservation meanwhile still
		// answers with its saved result (round 27, engine important).
		return blocked.kind === "settled" ? blocked : saved();
	}
	await applyObservedOrder(ctx, deps.engine, deps.provider, where, outcome.snapshot, true, plan);
	// The lookup's observation, or a sweep meanwhile, may have settled the request (round 24, engine
	// important 8; round 27).
	return saved();
}

/**
 * Whether `order`'s ledger shows a refund stating `entry`'s request key only as observed (round 27): a
 * read saw the key on a copy, but nothing confirmed it, so the command is still pending. Round 28
 * (engine important 6): a failure report counts too when that one report could prove the request
 * failed once its key is confirmed (0 or the command's amount, and no other merchant reference): a
 * lookup can then release the reservation at once instead of at the next sweep. The proof itself still
 * comes only from the lookup's confirmed answer (`failureProves`).
 */
function observedOnly(order: OrderRecord, entry: PendingCommand): boolean {
	const ledger = readLedger(order.appliedOperations);
	return Object.values(ledger.entries).some((candidate) => {
		if (candidate.kind !== "refunded") return false;
		const view = refundView(candidate);
		if (isLiveRefund(view))
			return (
				observesKey(view.identity, candidate, entry) && !carriesKey(view.identity, candidate, entry)
			);
		return (candidate.failed ?? []).some(
			(report) =>
				report.requestKey === entry.requestKey &&
				report.keyObserved === true &&
				(report.amountMinor === 0 || report.amountMinor === entry.amountMinor) &&
				(report.reference === undefined ||
					entry.reference === undefined ||
					report.reference === entry.reference),
		);
	});
}

/**
 * Confirms, with the sweep's own lookup, each pending refund command whose request key a refresh
 * booked only as observed (round 27, engine blocker 1). A plain read books an observed key's money
 * under its native ID and completes nothing: only a confirmed attribution settles a command. So when
 * the refreshed order shows a pending command's key on a copy, the refresh asks the provider's lookup
 * at once (the same owner-detail and scan checks the sweep applies) and settles a `found` answer the
 * way the sweep would (`settleThrownReply`), never re-sending. Anything else leaves the command
 * pending for the sweep. Returns the order as the last write left it.
 */
export async function confirmObservedCommands(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	order: OrderRecord,
): Promise<OrderRecord> {
	let latest = order;
	for (const entry of pendingCommands(order.moneyCommands)) {
		if (entry.operation !== "refund" || !entry.requestKey) continue;
		if (!observedOnly(latest, entry)) continue;
		try {
			await settleThrownReply(ctx, deps, where, entry, latest);
		} catch (error) {
			ctx.context.logger.warn(
				`gcc-payments: confirming refund command ${entry.id} on order ${order.id} failed; the sweep retries it: ${describe(error)}`,
			);
		}
		latest = (await currentRow(ctx, where)) ?? latest;
	}
	return latest;
}

/**
 * Blocks on a lookup whose answer carries a typed discrepancy (P8), then books an order the lookup
 * carried that checked out on its own (round 16, engine item 6: a failed lookup's attachment beside
 * its error is still an observation of this order). The command stays reserved.
 */
async function blockOnLookup(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	entry: Pick<PendingCommand, "key" | "hash">,
	outcome: RefundLookupOutcome,
	discrepancy: Error,
	plan: EvidencePlan,
): Promise<RefundRecovery> {
	await commitBlock(ctx, deps, where, discrepancy, lookupEvidence(outcome), plan);
	if (outcome.snapshot) {
		await applyObservedOrder(ctx, deps.engine, deps.provider, where, outcome.snapshot, false, plan);
		// That attachment may have proven this very request (round 25, engine important 5): its saved
		// result answers before the block is reported.
		const done = await completedRecovery(ctx, where, entry);
		if (done) return done;
	}
	return blockedRecovery(
		`${discrepancy.message}; the command stays reserved until a consistent provider read`,
	);
}

/**
 * A lookup's discrepancy evidence with the discovery marker: the observation was rejected or never
 * returned, so the order's discovery stays due in the block's write (round 14).
 */
function lookupEvidence(outcome: RefundLookupOutcome): DiscrepancyEvidence {
	return joinEvidence(outcome.evidence ?? {}, discoveryDue());
}

/**
 * Verifies the order's balance before a re-send (round 12 B1, B3; round 14). The lookup's
 * observation was already booked (`recoverRefundCommand`); when it was a complete read of the order,
 * that is the verification. Otherwise (no observation, or an incomplete one that may miss a sibling
 * whose money the re-send must fit beside, round 14 important 2) a fresh read goes through the shared
 * reconciliation path. Undefined when the order now reflects that read and the command is still
 * pending, so the guarded claim may check the re-send against it. Otherwise the recovery's answer:
 * the command settled by those writes (its saved result), a block the read raised, or an unresolved
 * command when the verification failed or any read the recovery made falls short (round 16, engine
 * items 1 and 2): only a complete verifying read authorizes an unattended re-send. The strongest kind
 * across every read counts: the lookup's own observation (a gap it reported stays in the decision
 * even when a later read lags behind it), and the verification pass's snapshot and the orders its
 * reads returned. A gap and a bounded history (`"limit"`) both defer the re-send, and the command
 * keeps its reservation for a later recovery; a lookup's routine partial scope does not, once a
 * complete read verified the balance.
 */
async function verifyBalance(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	entry: PendingCommand,
	target: RefundTarget,
	snapshot: PaymentOrderState | undefined,
): Promise<RefundRecovery | undefined> {
	let reconciled: OrderRecord;
	// The reads that fell short, strongest first: the lookup's own observation is one of them.
	const shortfalls: string[] = [];
	if (snapshot) {
		const lookupGap = snapshotGap(snapshot);
		if (lookupGap !== undefined) shortfalls.push(`the lookup's read: ${lookupGap}`);
		else if (incompleteKindOf(snapshot) === "limit")
			shortfalls.push(`the lookup's read stopped at a bound: ${snapshotIncomplete(snapshot)}`);
	}
	try {
		const row = await ctx.context.adapter.findOne<OrderRecord>({
			model: ORDER_MODEL,
			where: where(),
		});
		if (!row) return unresolved("the order could not be read before sending it again");
		if (snapshot && snapshotIncomplete(snapshot) === undefined) reconciled = row;
		else {
			const pass = await reconcileOrder(
				ctx,
				deps.engine,
				deps.provider,
				row,
				target.providerOrderId,
			);
			reconciled = pass.order;
			if (pass.gap !== undefined) shortfalls.unshift(pass.gap);
			else if (pass.limit !== undefined)
				shortfalls.push(`a read stopped at a bound: ${pass.limit}`);
			else if (pass.partial !== undefined) shortfalls.push(`the read is partial: ${pass.partial}`);
			// A pass that was not whole (round 24, engine important 5: a scheduled refund read failed, an
			// attachment or routing read was unusable) verifies no balance either. Judged after the command
			// is checked for completion below; a later recovery retries on a fresh pass.
			else if (pass.disqualified !== undefined)
				shortfalls.push(`a read of the pass was not whole: ${pass.disqualified}`);
		}
	} catch (error) {
		// The failed read's attachment was applied before it threw (round 25, engine important 5): when it
		// proved this very request, the command's saved result answers, before the error is mapped.
		const done = await completedRecovery(ctx, where, entry);
		if (done) return done;
		if (isDiscrepancy(error))
			return blockedRecovery(
				`${error.message}; the command stays reserved until a consistent provider read`,
			);
		ctx.context.logger.warn(
			`gcc-payments: refund command ${entry.id} is not sent again: the order's balance could not be verified first: ${describe(error)}`,
		);
		return unresolved(
			`the order's current balance could not be verified before sending it again (${describe(error)}); it stays reserved`,
		);
	}
	const current = readCommands(reconciled.moneyCommands).find(
		(candidate) => candidate.key === entry.key,
	);
	if (current?.state === "completed" && current.hash === entry.hash)
		return settled(current.result as unknown as AdminRefundResponse);
	// A re-send needs a usable balance (rounds 15 and 16): a read that saw signs of money it does not
	// list (a charge total above the refunds it identifies, a list page that failed), or one that
	// stopped at a documented bound, may hide the very refund the re-send would duplicate or exceed.
	// The reads are booked and discovery stays due; the command keeps its reservation and a later
	// recovery tries again.
	const [shortfall] = shortfalls;
	if (shortfall !== undefined) {
		ctx.context.logger.warn(
			`gcc-payments: refund command ${entry.id} is not sent again: a read of its recovery is not complete (${shortfall})`,
		);
		return unresolved(
			`a read of the recovery is not complete (${shortfall}); it stays reserved until a complete read verifies the balance`,
		);
	}
	return undefined;
}

async function resendRefund(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	claimed: PendingCommand,
	target: RefundTarget,
	order: OrderRecord,
	extra: SettlementExtra & { order?: OrderRecord | undefined },
): Promise<RefundRecovery> {
	const { provider } = deps;
	// The re-send's own plan (round 25, engine blocker 1): taken from the row right before the request,
	// so its reply is judged against the capture revisions it can have seen, not the lookup's. A
	// confirmation or decision made while the lookup was out no longer drops the reply's fresh capture.
	const sendPlan = await planNow(ctx, where, extra.plan);
	let result: PaymentRefundResult;
	try {
		result = await sendUnderLease(ctx, where, claimed, () =>
			provider.refund(target.providerOrderId, refundArgs(ctx, deps, target), {
				logger: ctx.context.logger,
			}),
		);
	} catch (error) {
		// P8: money that does not add up, seen before or after the re-send left: block first, through
		// the guarded commit (round 23: its proven captures book with it). A refusal never releases a
		// re-sent command, so it stays reserved either way.
		if (isDiscrepancy(error)) await commitBlock(ctx, deps, where, error, {}, sendPlan);
		// What the adapter read while failing is booked although the command stays reserved (round 14).
		await applyObservedOrder(
			ctx,
			deps.engine,
			provider,
			where,
			observedOrderOf(error),
			false,
			sendPlan,
		);
		await endDispatch(ctx, where, claimed);
		// That attachment may have proven this very request (round 24, engine important 8): a command it
		// completed answers its saved result, before the error is mapped or another lookup is issued.
		const done = await completedRecovery(ctx, where, claimed);
		if (done) return done;
		// An attachment that booked the refund without naming this request: the sweep's lookup, run now
		// (live run N14-1).
		if (isDiscrepancy(error) && observedOrderOf(error) !== undefined) {
			const proven = await settleThrownReply(ctx, deps, where, claimed, order);
			if (proven) return proven;
		}
		if (isDiscrepancy(error))
			return blockedRecovery(
				`${error.message}; the command stays reserved until a consistent provider read`,
			);
		if (!isDefinitiveRejection(error))
			return unresolved(`the re-send's outcome is unknown too (${describe(error)})`);
		// A refused re-send proves nothing about the earlier dispatch (P2): a single-refund provider
		// refuses the duplicate of one that landed, and a refusal of this request alone (a throttled
		// preparatory read) leaves the original free to land. `absent` is only what the provider
		// shows now. So a fresh lookup may settle the command, but nothing here releases it.
		// The post-refusal lookup's own plan (round 25, engine blocker 1), taken right before it.
		const againPlan = await planNow(ctx, where, sendPlan);
		const again = await lookupRefundCommand(ctx, provider, claimed, order);
		if (again.kind === "found") {
			if (again.discrepancy)
				await commitBlock(ctx, deps, where, again.discrepancy, lookupEvidence(again), againPlan);
			return settleRefund(ctx, deps, where, claimed, target, again.operations, "lookup", {
				...lookupExtra(again, againPlan),
				order,
			});
		}
		if (again.kind === "inconclusive" && again.discrepancy)
			return blockOnLookup(ctx, deps, where, claimed, again, again.discrepancy, againPlan);
		// The post-refusal search's observation is booked too (round 14, important 1).
		await applyObservedOrder(ctx, deps.engine, provider, where, again.snapshot, true, againPlan);
		const proven = await completedRecovery(ctx, where, claimed);
		if (proven) return proven;
		return unresolved(
			`the re-send was refused (${describe(error)}) and the earlier dispatch may still land; it stays reserved`,
		);
	}
	const operations = resultOperations(result, target);
	if (!operations) {
		await applyObservedOrder(ctx, deps.engine, provider, where, result.order, false, sendPlan);
		await endDispatch(ctx, where, claimed);
		const done = await completedRecovery(ctx, where, claimed);
		if (done) return done;
		return unresolved("the provider answered the re-send without establishing the refund");
	}
	// The order the re-send observed (round 14) joins the settle write beside the reply.
	const observed = await replyExtra(
		ctx,
		deps,
		where,
		target,
		result.order,
		order,
		sendPlan,
		extra.discovery,
	);
	const recovery = await settleRefund(
		ctx,
		deps,
		where,
		claimed,
		target,
		operations,
		{ reply: result.refundId, assumed: assumedIdentity(result) },
		{ ...extra, ...observed },
	);
	if (recovery.kind === "unresolved") await endDispatch(ctx, where, claimed);
	return recovery;
}

/**
 * Looks up a refund an operator confirmed applied whose provider record no read has attributed yet
 * (its snapshot may carry no request identity). `found` records the operation attributed to the
 * command, and the same write clears the hold and saves the verified native ID in its result;
 * anything else leaves the amount reserved for the next read.
 */
export async function recoverOperatorHold(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	entry: CompletedCommand & { awaiting: OperatorHold },
	order: OrderRecord,
): Promise<{ kind: "settled" | "unresolved" }> {
	const plan = evidencePlan(order);
	const outcome = await lookupRefundCommand(
		ctx,
		deps.provider,
		{ ...entry.awaiting, id: entry.id },
		order,
	);
	if (outcome.discrepancy) {
		await commitBlock(ctx, deps, where, outcome.discrepancy, lookupEvidence(outcome), plan);
		// Round 29 (engine blocker 6), as for a pending command (`blockOnLookup`): an order the failed
		// lookup carried that checked out on its own is still an observation of this order. It is booked
		// beside the block, under the lookup's read plan, with its keys observed
		// (`inconclusiveAttachment`), so sibling money it shows is never dropped.
		if (outcome.snapshot)
			await applyObservedOrder(
				ctx,
				deps.engine,
				deps.provider,
				where,
				outcome.snapshot,
				false,
				plan,
			);
	}
	if (outcome.kind !== "found") {
		// Whatever the search saw is still applied (round 13 A), with the discovery marker when it
		// returned no complete observation (round 14); the hold waits for the next read.
		if (!outcome.discrepancy)
			await applyObservedOrder(
				ctx,
				deps.engine,
				deps.provider,
				where,
				outcome.snapshot,
				true,
				plan,
			);
		return { kind: "unresolved" };
	}
	const extra = lookupExtra(outcome, plan);
	const holding = (row: OrderRecord) => {
		const current = readCommands(row.moneyCommands).find((candidate) => candidate.id === entry.id);
		return current?.state === "completed" ? current.awaiting : undefined;
	};
	const write = mutateOrder<OrderRecord>(ctx, where, (row) => {
		// The lookup's answer is recorded whatever the journal says now (P-A). It is attributed to the
		// hold only while the hold waits and no other command owns the operation (P-D).
		const hold = holding(row);
		const owned =
			hold === undefined ||
			attributionConflict(
				readCommands(row.moneyCommands),
				readLedger(row.appliedOperations),
				entry.id,
				hold,
				outcome.operations.map((operation) => operation.id),
			) !== undefined;
		// Round 29 (engine blocker 3): the same combined confirmed-key check as a pending command's
		// settlement; a receipt with two confirmed owners waits for the operator's decision.
		const contested =
			hold !== undefined &&
			competingConfirmedKey(readLedger(row.appliedOperations), hold, outcome.operations, [
				...outcome.operations,
				...(extra.observed?.operations ?? []),
			]) !== undefined;
		const proves = hold !== undefined && lookupProves(deps.provider, hold, outcome.operations);
		const facts =
			hold && !owned
				? contested
					? contestedFacts(row, hold, outcome.operations, proves)
					: proves
						? attributedFacts(row, hold, outcome.operations)
						: identifiedFacts(row, outcome.operations)
				: unattributedFacts(row, outcome.operations);
		const observed = extra.observed ? snapshotFacts(row, extra.observed) : [];
		return (
			factsPatch(
				ctx,
				deps.engine,
				deps.provider,
				row,
				[...observed, ...facts],
				extra.discovery ?? {},
				extra.plan,
			) ?? null
		);
	});
	let result: Awaited<typeof write>;
	try {
		result = await write;
	} catch (error) {
		// Money the stored balance cannot take: block on the lookup's operations, keep the hold (P8).
		if (!isDiscrepancy(error)) throw error;
		await recordSettlementDiscrepancy(ctx, deps, where, error, outcome.operations, "list", {
			...extra,
			order,
		});
		return { kind: "unresolved" };
	}
	return { kind: holding(mutatedRow(result)) ? "unresolved" : "settled" };
}

function settled(response: AdminRefundResponse): RefundRecovery {
	return { kind: "settled", response };
}

function unresolved(reason: string): RefundRecovery {
	return { kind: "unresolved", reason };
}

function blockedRecovery(reason: string): RefundRecovery {
	return { kind: "unresolved", reason, blocked: true };
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The plan of the row as stored now (round 25, engine blocker 1), taken right before a provider call
 * whose evidence a later write consumes; `fallback` (an earlier plan) when the row cannot be read.
 */
async function planNow(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	fallback: EvidencePlan,
): Promise<EvidencePlan> {
	const row = await currentRow(ctx, where);
	return row ? evidencePlan(row) : fallback;
}

/** The order as stored now, after the writes this recovery made. */
function currentRow(ctx: GenericEndpointContext, where: OrderWhere): Promise<OrderRecord | null> {
	return ctx.context.adapter.findOne<OrderRecord>({ model: ORDER_MODEL, where: where() });
}

/**
 * The saved result of `entry` when the row as stored now records it completed (round 24, engine
 * important 8): an attachment applied after a thrown reply, or a lookup's observation, may have proven
 * this very request. Read after applying it, before the error is mapped or another lookup is issued.
 */
async function completedRecovery(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: Pick<PendingCommand, "key" | "hash">,
): Promise<RefundRecovery | undefined> {
	const row = await ctx.context.adapter.findOne<OrderRecord>({
		model: ORDER_MODEL,
		where: where(),
	});
	const current = row
		? readCommands(row.moneyCommands).find((candidate) => candidate.key === entry.key)
		: undefined;
	return current?.state === "completed" && current.hash === entry.hash
		? settled(current.result as unknown as AdminRefundResponse)
		: undefined;
}

/**
 * The refund an operator decision is judged against (round 12 I1): the ledger's entry joined with
 * what a standing block retained for it (`joinedRefundEntry`), and the ledger's own entry when it
 * has one (where the decision is recorded; otherwise the block holds it). Undefined when neither
 * knows the refund.
 *
 * `resolvable` is the refund as the decision may release it (Neon round 13, I1): the largest open
 * request either knows (the one the clearing write books, `retainedRequestFacts`) beside the success
 * the ledger books, never a success only the block's rejected evidence reports. So what it asked for
 * is the larger of the open request and the booked success, and a disputed success at or above the
 * request never makes the refund look settled (which would refuse every decision, while the clearing
 * write still books the request and cannot fit).
 */
export function refundDecisionEntry(
	ledger: Ledger,
	provider: Pick<PaymentProvider, "id">,
	refundId: string,
): { entry: RefundEntry; resolvable: RefundEntry; recorded?: RefundEntry } | undefined {
	const stored = ledger.entries[ledgerKey(provider, { kind: "refunded", id: refundId })];
	const recorded = stored?.kind === "refunded" ? stored : undefined;
	const entry = joinedRefundEntry(
		refundId,
		recorded,
		ledger.discrepancy?.refundEvidence?.[refundId],
	);
	if (!entry) return undefined;
	const { succeeded: _joined, ...open } = entry;
	const resolvable: RefundEntry = recorded?.succeeded
		? { ...open, succeeded: recorded.succeeded }
		: open;
	return recorded ? { entry, resolvable, recorded } : { entry, resolvable };
}

/**
 * Whether a refund's operator decision lives on the standing block (round 24, engine blocker 3):
 * the block holds a final settlement for it (`finalSettled`) and the ledger's entry, if any, records
 * no decision of its own. The ledger's decision wins when both exist (`joinedRefundEntry`).
 */
export function decisionHeldOnBlock(
	recorded: RefundEntry | undefined,
	retained: RetainedRefundEvidence | undefined,
): boolean {
	return retained?.finalSettled !== undefined && recorded?.money?.decision === undefined;
}

/**
 * The generation an extension of a partial decision names (round 23, engine blocker 2 and residual
 * v3), bound to the effective claim the extension would cover (`effectiveClaimMinor`: the ledger's
 * entry joined with a standing block's retained evidence, `refundDecisionEntry`). It follows the
 * decision's owner (round 24, engine blocker 3):
 *
 * - A decision the ledger's entry records names the entry's money generation while the entry's own
 *   claim is the effective one. When retained block evidence raises the joined claim above it, the
 *   token also names that claim (`<generation>@<claim>`): a token issued before the evidence arrived
 *   never covers it, and the same effective claim always gives the same token, however often the
 *   block is raised again.
 * - A decision held on the block names the block's generation (each raise mints a new one). When the
 *   ledger also records the refund, the token also names the effective claim, since the entry's own
 *   claim can grow without raising the block.
 *
 * Undefined when the owner has no generation to name. The token is opaque: send it back verbatim.
 */
export function partialExtensionToken(
	recorded: RefundEntry | undefined,
	effectiveClaimMinor: number,
	block: Pick<Discrepancy, "generation" | "refundEvidence"> | undefined,
): string | undefined {
	if (!recorded) return block?.generation;
	if (block && decisionHeldOnBlock(recorded, block.refundEvidence?.[recorded.id]))
		return `${block.generation}@${effectiveClaimMinor}`;
	const generation = recorded.money?.generation;
	if (generation === undefined) return undefined;
	return refundView(recorded).requestedMinor >= effectiveClaimMinor
		? generation
		: `${generation}@${effectiveClaimMinor}`;
}

/**
 * What `resolveRefundRemainder` did: recorded the operator's decision, corrected an earlier one that
 * newer provider money invalidated, or found it already there.
 */
export type RefundResolution = "updated" | "corrected" | "unchanged";

export interface RefundRemainderOutcome {
	resolution: RefundResolution;
	/** The claim the decision covers (`RefundMoneyDecision.coveredMinor`). */
	requestedMinor: number;
	/** What the decision rested on (`RefundMoneyDecision.basis`). */
	basis: RefundDecisionBasis;
	/** The earlier final amount a `corrected` decision replaced. */
	previousSettledMinor?: number;
}

/** Who decides, and which money generation they decided on (rounds 19 and 21). */
export interface RefundDecisionInput {
	/** The authenticated admin user's ID, for the audit (`Ledger.refundDecisions`). */
	actor: string;
	/**
	 * The money generation the operator decided on: `openRefunds[].generation` (the same value as
	 * `disputed.generation` for a dispute). Required for a disputed refund and for an omitted one
	 * (round 21: a decision always names the scope it reviewed), and to extend a partial decision to
	 * a larger claim (round 22; the block's `discrepancy.generation` for a decision held on the
	 * block). Refused for any other: a dispute or omission raised, enlarged or decided since the
	 * operator looked is never settled by mistake.
	 */
	generation?: string | undefined;
	/** The earlier name of `generation`, still accepted (round 19). */
	disputeGeneration?: string | undefined;
}

/**
 * Records an operator's verified word about what one refund settled, audited
 * (`Ledger.refundDecisions`), through the refund's one transition (`transitionRefund`, round 21:
 * freeze and decide). Input is checked before state, so a malformed decision answers 400 whatever
 * the refund's state. Then, in this order:
 *
 * 1. `dispute`: the refund is frozen as a dispute (`RefundMoney.disputed`). The call must name its
 *    current generation (`409 DECISION_STALE` with the current scope otherwise). Any amount from the
 *    floor (the settled money before the dispute) up to the claim: the floor becomes that amount and
 *    the claim is decided, the rest released. A claim that grows later is disputed again, with a new
 *    generation, and only its part above the decided claim is reserved.
 * 2. `omitted`: a reconciliation pass complete as a whole, planned with the open refund known at its
 *    current claim and generation, no longer showed it (`RefundMoney.omitted`). The call must name the
 *    omission's generation, and states that the refund settled its floor (0 for an open refund). Only
 *    the claim that read confirmed is released.
 * 3. A retry of the latest `dispute` or `omitted` decision (its generation and amount) answers
 *    `unchanged`; another amount for a decided generation is a conflict.
 * 4. `partial` (P6), with no generation: the provider treats a partial settlement as final: the
 *    refund settled exactly `settledMinor` (more than 0, less than it asked) and the rest will never
 *    land. The rest is released only while a recorded success reports exactly `settledMinor`, and
 *    only up to the claim the decision covered. Repeating the amount with no generation is a retry:
 *    `unchanged`, covering what it covered (round 22, engine blocker 1). Extending it to a larger
 *    claim names that claim's generation (`openRefunds[].generation`; `discrepancy.generation` for a
 *    decision held on the block); another generation is `409 DECISION_STALE` with a `partial` scope.
 *    A different amount than the recorded decision is a conflict (409), unless the recorded success
 *    no longer matches that decision: the operator may correct it. A refund only a standing
 *    discrepancy block knows (round 11 I5) is decided on this basis and the decision is held on the
 *    block until the write that clears it.
 *
 * Anything else has nothing to decide (round 21, Neon blocker 1): a refund that reserves nothing and
 * holds no dispute or omission (a closed one included) answers `409 NOTHING_TO_RESOLVE`; an amount of
 * 0 outside a dispute or omission is `400 INVALID_AMOUNT`; a generation on a refund that is neither
 * disputed nor omitted is `409 DECISION_STALE`. The decision's `basis` is always the branch that ran.
 */
/** What an operator decision did (`decideRefund`). */
export interface RefundDecisionResult {
	outcome: RefundRemainderOutcome;
	/** The ledger with the decision applied; absent when nothing changed (`unchanged`). */
	ledger?: Ledger;
	/** The decision is held on the standing block: the ledger records no such refund yet. */
	held: boolean;
	/** The decision changed a ledger entry, so balances and callbacks are derived again. */
	onEntry: boolean;
}

/** The scope a refund decision must name (`DECISION_STALE`, round 21). */
export interface RefundDecisionScope {
	refundId: string;
	/**
	 * `dispute` and `omitted`: the refund's standing dispute or omission. `partial` (round 22, engine
	 * blocker 1): a partial decision extended to a larger claim, which must name the generation the
	 * larger claim carries (`openRefunds[].generation`, or `discrepancy.generation` for a decision
	 * held on the block); `decidable` is then exactly the decided amount.
	 */
	basis: "dispute" | "omitted" | "partial";
	generation: string;
	settledBeforeMinor: number;
	claimedMinor: number;
	decidable: { fromMinor: number; toMinor: number };
}

/** The `409 DECISION_STALE` a decision naming no or another generation answers, with the scope. */
function staleDecision(message: string, scope?: RefundDecisionScope): APIError {
	return new APIError("CONFLICT", {
		code: "DECISION_STALE",
		message: `${PAYMENT_ERROR_CODES.DECISION_STALE.message}: ${message}`,
		...(scope ? { scope } : {}),
	});
}

/** The `409 NOTHING_TO_RESOLVE` a decision on a closed or reserving-nothing refund answers. */
function nothingToResolve(message: string): APIError {
	return new APIError("CONFLICT", {
		code: "NOTHING_TO_RESOLVE",
		message: `${PAYMENT_ERROR_CODES.NOTHING_TO_RESOLVE.message}: ${message}`,
	});
}

/**
 * The decision `resolveRefundRemainder` records, applied to `ledger` in memory: pure, so the write
 * path and the model checks share one implementation. Throws the API error a refused decision
 * answers. `ledger` is changed in place when the decision applies.
 */
export function decideRefund(
	ledger: Ledger,
	provider: Pick<PaymentProvider, "id">,
	refundId: string,
	settledMinor: number,
	input: RefundDecisionInput,
	mint: () => string = randomUUID,
	now: Date = new Date(),
): RefundDecisionResult {
	if (!Number.isSafeInteger(settledMinor) || settledMinor < 0)
		throw badRequest("INVALID_AMOUNT", "A final settlement must be a non-negative amount");
	if (
		input.generation !== undefined &&
		input.disputeGeneration !== undefined &&
		input.generation !== input.disputeGeneration
	)
		throw badRequest(
			"INVALID_AMOUNT",
			"generation and disputeGeneration name different generations; send one",
		);
	const generation = input.generation ?? input.disputeGeneration;
	const decision = refundDecisionEntry(ledger, provider, refundId);
	const recorded = decision?.recorded;
	const retained = ledger.discrepancy?.refundEvidence?.[refundId];
	const entry = decision?.entry;
	// The decision's owner (round 24, engine blocker 3): a decision held on the block stays there
	// (extended or corrected on it) until the write that clears the block, also once the ledger
	// records the refund; a refund only the block knows is decided there too.
	const onBlock = decisionHeldOnBlock(recorded, retained);
	const held = (recorded === undefined && retained !== undefined) || onBlock;
	if (!entry || !decision)
		throw new APIError("NOT_FOUND", {
			code: "REFUND_NOT_FOUND",
			message: PAYMENT_ERROR_CODES.REFUND_NOT_FOUND.message,
		});
	const conflictWith = (message: string) =>
		new APIError("CONFLICT", { code: "MONEY_COMMAND_CONFLICT", message });
	const state = recorded?.money;
	const claimed = recorded ? refundView(recorded).requestedMinor : 0;
	const prior = state?.decision;
	// Only a success the ledger books is provider evidence a new decision must not undercut. A
	// success that only rejected observations reported (the block's retained evidence) is disputed:
	// the operator's verified final amount takes precedence over it (round 13 B6).
	const booked = recorded?.succeeded?.amountMinor;
	const audit = (
		requestedMinor: number,
		basis: RefundDecisionBasis,
		previous: number | undefined,
		decided: string | undefined,
	): RefundDecision => ({
		id: mint(),
		actor: input.actor,
		decidedAt: now.toISOString(),
		refundId,
		settledMinor,
		requestedMinor,
		basis,
		...(basis === "dispute" && decided !== undefined ? { dispute: decided } : {}),
		...(basis === "omitted" && decided !== undefined ? { omission: decided } : {}),
		...(previous !== undefined ? { previousSettledMinor: previous } : {}),
	});
	/** Applies the decision through the refund's one transition, audited. */
	const commit = (
		next: RefundOperatorDecision,
		previous: number | undefined,
		decided: string | undefined,
	): RefundDecisionResult => {
		if (!recorded) throw new Error("gcc-payments: refund resolution lost its entry");
		transitionRefund(recorded, { decision: next, now, mint });
		ledger.refundDecisions = [
			...(ledger.refundDecisions ?? []),
			audit(next.coveredMinor, next.basis, previous, decided),
		];
		return {
			outcome: {
				resolution: previous === undefined ? ("updated" as const) : ("corrected" as const),
				requestedMinor: next.coveredMinor,
				basis: next.basis,
				...(previous !== undefined ? { previousSettledMinor: previous } : {}),
			},
			ledger,
			held,
			onEntry: true,
		};
	};
	// 1. A disputed refund: any amount from the floor up to the claim, on the generation the operator
	// saw (round 19 residual r5; round 20 residual s1: the amount becomes the floor).
	if (recorded && state?.disputed) {
		const scope: RefundDecisionScope = {
			refundId,
			basis: "dispute",
			generation: state.generation,
			settledBeforeMinor: state.floorMinor,
			claimedMinor: claimed,
			decidable: { fromMinor: state.floorMinor, toMinor: claimed },
		};
		if (generation !== state.generation)
			throw staleDecision(
				generation === undefined
					? `refund ${refundId} is disputed under generation ${state.generation}; name that generation after checking the provider`
					: `refund ${refundId} is disputed under generation ${state.generation}, not ${generation}; read the order again and decide again`,
				scope,
			);
		if (settledMinor > claimed)
			throw badRequest(
				"INVALID_AMOUNT",
				`A disputed refund's settlement must be at most the ${claimed} minor units claimed for refund ${refundId}`,
			);
		if (settledMinor < state.floorMinor)
			throw conflictWith(
				`The order booked ${state.floorMinor} minor units settled for refund ${refundId}; a settlement below it would retract booked money`,
			);
		return commit(
			{ basis: "dispute", settledMinor, coveredMinor: claimed },
			undefined,
			state.generation,
		);
	}
	// 2. An omitted reservation: the claim the whole-pass complete read confirmed settled the floor (0
	// for an open refund), and only that claim is released (round 20, blocker 8), on the omission's
	// generation (round 21).
	const omitted =
		state?.omitted && state.omitted.generation === state.generation ? state.omitted : undefined;
	if (recorded && state && omitted) {
		const scope: RefundDecisionScope = {
			refundId,
			basis: "omitted",
			generation: omitted.generation,
			settledBeforeMinor: state.floorMinor,
			claimedMinor: omitted.claimMinor,
			decidable: { fromMinor: state.floorMinor, toMinor: state.floorMinor },
		};
		if (generation !== omitted.generation)
			throw staleDecision(
				generation === undefined
					? `refund ${refundId} was omitted under generation ${omitted.generation}; name that generation after checking the provider`
					: `refund ${refundId} was omitted under generation ${omitted.generation}, not ${generation}; read the order again and decide again`,
				scope,
			);
		if (settledMinor !== state.floorMinor)
			throw badRequest(
				"INVALID_AMOUNT",
				`An omitted refund settles exactly its floor of ${state.floorMinor} minor units; refund ${refundId} was not shown at all`,
			);
		return commit(
			{ basis: "omitted", settledMinor, coveredMinor: omitted.claimMinor },
			undefined,
			omitted.generation,
		);
	}
	// 3. A retry of the latest dispute or omission decision: the same generation and amount answer
	// `unchanged`; another amount for that decided generation conflicts.
	if (
		recorded &&
		prior &&
		prior.basis !== "partial" &&
		generation !== undefined &&
		generation === prior.generation
	) {
		if (prior.settledMinor !== settledMinor)
			throw conflictWith(
				`Refund ${refundId} was already decided at ${prior.settledMinor} minor units for generation ${generation}`,
			);
		return {
			outcome: { resolution: "unchanged", requestedMinor: prior.coveredMinor, basis: prior.basis },
			held,
			onEntry: false,
		};
	}
	// 4. A partial settlement (P6). What the decision may release: the open request beside booked
	// money only (Neon round 13).
	const view = refundView(decision.resolvable);
	const earlier = entry.money?.decision?.basis === "partial" ? entry.money.decision : undefined;
	// A repeat of the recorded partial amount (round 22, engine blocker 1). Without a generation it is
	// an exact retry of the original call: it keeps the claim that call covered and answers
	// `unchanged`, however far the claim grew since. Extending the decision to a larger claim must
	// name the generation the larger claim carries: the refund's money generation, or for a decision
	// held on the block, the block's (each raise of the block mints a new one).
	const repeat = earlier !== undefined && earlier.settledMinor === settledMinor;
	if (generation !== undefined && !repeat)
		throw staleDecision(
			`refund ${refundId} is neither disputed nor omitted (generation ${generation} no longer stands)`,
		);
	if (settledMinor === 0)
		throw badRequest(
			"INVALID_AMOUNT",
			`A final settlement of 0 is accepted only for a disputed refund, or for a pending or unknown refund that the latest complete provider pass no longer shows at its current claim; refund ${refundId} is not one`,
		);
	let extensionToken: string | undefined;
	if (earlier && repeat) {
		if (booked !== undefined && booked > settledMinor)
			throw conflictWith(
				`The provider already reported ${booked} minor units settled for refund ${refundId}; the final amount of ${settledMinor} minor units no longer applies`,
			);
		// The token is bound to the effective claim, the block's retained evidence included (round 23,
		// engine blocker 2): the same claim gives the same token, and a larger one a new token.
		extensionToken = partialExtensionToken(recorded, view.requestedMinor, ledger.discrepancy);
		const unchanged: RefundDecisionResult = {
			outcome: {
				resolution: "unchanged",
				requestedMinor: earlier.coveredMinor,
				basis: "partial",
			},
			held,
			onEntry: false,
		};
		const stale = () =>
			staleDecision(
				`refund ${refundId}'s claim of ${view.requestedMinor} minor units carries generation ${extensionToken ?? "none"}, not ${generation}; read the order again and decide again`,
				{
					refundId,
					basis: "partial",
					generation: extensionToken ?? "",
					settledBeforeMinor: state?.floorMinor ?? 0,
					claimedMinor: view.requestedMinor,
					decidable: { fromMinor: settledMinor, toMinor: settledMinor },
				},
			);
		// An exact retry: no generation (the original call), or the generation the recorded decision
		// was made under. It answers the scope that decision saved (the claim it reviewed) while the
		// effective claim is still within it; once the claim grew, the operator reviews it again (409
		// with the new scope). Only the current token extends the decision.
		if (generation === undefined) return unchanged;
		if (generation === earlier.generation && earlier.coveredMinor >= view.requestedMinor)
			return unchanged;
		if (generation !== extensionToken) throw stale();
		if (earlier.coveredMinor >= view.requestedMinor) return unchanged;
		// Otherwise an extension to the larger claim, on its token: decided below.
	}
	const closed =
		recorded !== undefined &&
		(view.state === "failed" || (!isOpenRefund(view) && view.remainderMinor === 0));
	// A refund a dispute or omission decision closed is not decided again (round 21 blocker 9): only
	// growth beyond the decided claim, which disputes it again under a new generation, reopens it.
	if (closed && prior && prior.basis !== "partial")
		throw nothingToResolve(
			`refund ${refundId} was decided at ${prior.settledMinor} minor units and reserves nothing; a decided refund is decided again only after a larger claim disputes it under a new generation`,
		);
	// Otherwise the amount is checked before the state (round 9): a malformed partial settlement
	// answers 400 whatever the refund's state, and only a well-formed one learns that nothing is left.
	if (settledMinor >= view.requestedMinor)
		throw badRequest(
			"INVALID_AMOUNT",
			`A final settlement must be less than the ${view.requestedMinor} minor units refund ${refundId} asked for`,
		);
	if (closed)
		throw nothingToResolve(`refund ${refundId} reserves no money and holds no dispute or omission`);
	// What any source reported settled, the block's retained evidence included: a held decision is
	// corrected against it as against a ledger entry.
	const reported = entry.succeeded?.amountMinor;
	let previous: number | undefined;
	if (earlier !== undefined && earlier.settledMinor !== settledMinor) {
		// A stated final amount the recorded success no longer matches releases nothing: it may be
		// corrected, upward past newer provider money, or down to exactly the recorded success
		// when it was entered too high. Any other change contradicts the operator's earlier word.
		const downward =
			reported !== undefined && reported < earlier.settledMinor && settledMinor === reported;
		if (reported === undefined || (reported <= earlier.settledMinor && !downward))
			throw conflictWith(
				reported !== undefined && reported < earlier.settledMinor
					? `Refund ${refundId} was resolved as final at ${earlier.settledMinor} minor units; a correction must be exactly the ${reported} minor units the provider reported settled`
					: `Refund ${refundId} was already resolved as final at ${earlier.settledMinor} minor units`,
			);
		previous = earlier.settledMinor;
	} else if (earlier === undefined && view.state === "failed")
		throw nothingToResolve(`refund ${refundId} reserves no money; nothing is left to resolve`);
	else if (earlier === undefined && !isOpenRefund(view) && view.remainderMinor === 0)
		throw nothingToResolve(`refund ${refundId} reserves no money; nothing is left to resolve`);
	if (booked !== undefined && settledMinor < booked)
		throw conflictWith(
			`The provider already reported ${booked} minor units settled for refund ${refundId}`,
		);
	if ((!recorded || onBlock) && retained && ledger.discrepancy?.refundEvidence) {
		// Held on the block: nothing moves until the write that clears it records the refund.
		const superseded =
			previous !== undefined ? [...(earlier?.superseded ?? []), previous] : earlier?.superseded;
		const { finalSettledScope: _earlierScope, ...evidence } = retained;
		ledger.discrepancy.refundEvidence[refundId] = {
			...evidence,
			finalSettled: settledMinor,
			finalSettledRequestedMinor: view.requestedMinor,
			...(superseded && superseded.length > 0 ? { supersededFinalSettled: superseded } : {}),
			// The token an extension was made under (round 24, engine blocker 3), carried onto the
			// landed decision so an exact retry answers `unchanged`.
			...(extensionToken !== undefined ? { finalSettledScope: extensionToken } : {}),
		};
		ledger.refundDecisions = [
			...(ledger.refundDecisions ?? []),
			audit(view.requestedMinor, "partial", previous, undefined),
		];
		return {
			outcome: {
				resolution: previous === undefined ? ("updated" as const) : ("corrected" as const),
				requestedMinor: view.requestedMinor,
				basis: "partial",
				...(previous !== undefined ? { previousSettledMinor: previous } : {}),
			},
			ledger,
			held,
			onEntry: false,
		};
	}
	// On the ledger's entry, also when the block retained a larger request for it (round 12 I1):
	// the exact-match rule then decides, in this write or the one that records the success.
	const superseded =
		previous !== undefined ? [...(earlier?.superseded ?? []), previous] : earlier?.superseded;
	return commit(
		{
			basis: "partial",
			settledMinor,
			coveredMinor: view.requestedMinor,
			...(superseded && superseded.length > 0 ? { superseded } : {}),
			// The reviewed claim is saved with the token it was decided under (round 23), so an exact
			// retry answers this scope.
			...(extensionToken !== undefined ? { scope: extensionToken } : {}),
		},
		previous,
		undefined,
	);
}

export async function resolveRefundRemainder(
	ctx: GenericEndpointContext,
	deps: Pick<RefundDeps, "engine" | "provider">,
	where: OrderWhere,
	refundId: string,
	settledMinor: number,
	input: RefundDecisionInput,
): Promise<RefundRemainderOutcome> {
	if (!Number.isSafeInteger(settledMinor) || settledMinor < 0)
		throw badRequest("INVALID_AMOUNT", "A final settlement must be a non-negative amount");
	let outcome: RefundRemainderOutcome | undefined;
	let held = false;
	await mutateOrder<OrderRecord>(ctx, where, (row) => {
		const result = decideRefund(
			readLedger(row.appliedOperations),
			deps.provider,
			refundId,
			settledMinor,
			input,
		);
		outcome = result.outcome;
		held = result.held;
		if (!result.ledger) return null;
		const appliedOperations = writeLedger(result.ledger);
		if (!result.onEntry) return { updatedAt: new Date(), appliedOperations };
		// An operator's decision re-derives the order; it consumes no provider evidence (round 24).
		const patch = rederivePatch(ctx, deps.engine, deps.provider, { ...row, appliedOperations });
		return { updatedAt: new Date(), appliedOperations, ...patch };
	});
	if (!outcome) throw new Error("gcc-payments: refund resolution produced no outcome");
	const done: RefundRemainderOutcome = outcome;
	if (held && done.resolution !== "unchanged")
		ctx.context.logger.warn(
			`gcc-payments: refund ${refundId}'s final settlement of ${settledMinor} minor units is held on the standing discrepancy block (the ledger records no decision for it) and applies in the write that clears the block, only if the provider then reports exactly that amount settled`,
		);
	if (done.resolution === "corrected")
		ctx.context.logger.warn(
			`gcc-payments: refund ${refundId}'s final settlement was corrected from ${done.previousSettledMinor} to ${settledMinor} minor units`,
		);
	if (done.resolution !== "unchanged" && done.basis !== "partial")
		ctx.context.logger.warn(
			`gcc-payments: an operator (${input.actor}) recorded that refund ${refundId} settled ${settledMinor} minor units (${done.basis === "dispute" ? `dispute ${input.generation ?? input.disputeGeneration}` : `a pending reservation a complete pass no longer shows, omission ${input.generation ?? input.disputeGeneration}`}); see order.refundDecisions`,
		);
	return done;
}
