// Money rules (docs/payments-design.md): elapsed time never settles money, neither `absent` nor a refused
// re-send releases a reservation, and a refund is re-sent only when the provider makes a duplicate impossible.
import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import {
	errorMessage,
	isDefinitiveRejection,
	observedOrderOf,
	PAYMENT_ERROR_CODES,
} from "../core/errors";
import { incompleteKindOf } from "../core/incomplete";
import { ledgerKey } from "../core/ledger";
import { formatAmount } from "../core/money";
import type { PaymentProvider } from "../core/provider";
import type {
	PaymentMoneyOperation,
	PaymentOrderState,
	PaymentRefundArgs,
	PaymentRefundLookup,
	PaymentRefundResult,
} from "../core/types";
import type { PaymentEngine, PaymentOptions } from "../plugin-types";
import {
	attributionConflict,
	attributionRules,
	type ClaimMatch,
	carriesKey,
	commandRefundRequest,
	competingConfirmedKey,
	matchClaim,
	matchOperations,
	NO_OWNER,
	observesKey,
	ownersOf,
	type RefundClaim,
	refundResponse,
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
	dispatchMayBeActive,
	type OperatorHold,
	type PendingCommand,
	pendingCommands,
	readCommands,
} from "./journals";
import {
	cloneLedger,
	type Discrepancy,
	isLiveRefund,
	isOpenRefund,
	type Ledger,
	type RefundDecision,
	type RefundDecisionBasis,
	type RefundEntry,
	type RetainedRefundEvidence,
	readLedger,
	recordFact,
	refundView,
	writeLedger,
} from "./ledger";
import {
	claimDispatch,
	completedResult,
	endDispatch,
	isCommandConflict,
	type MoneyCommand,
	type Settlement,
	sendUnderLease,
	settleCommand,
} from "./money-command";
import { type RefundOperatorDecision, transitionRefund } from "./money-state";
import {
	applyObservedOrder,
	checkedObservation,
	checkObservation,
	type Discovery,
	discoveryDue,
	factsPatch,
	joinDiscovery,
	type LookupObservation,
	lookupDiscovery,
	type ObservationOutcome,
	snapshotDescribes,
	snapshotProblem,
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
import { badRequest, defaultNotificationUrl } from "./shared";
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
	resolvedByOperator?: true;
}

export type RefundLookupOutcome =
	| ({ kind: "found"; operations: PaymentMoneyOperation[] } & LookupObservation)
	| ({ kind: "absent" } & LookupObservation)
	| ({
			kind: "inconclusive";
			reason: string;
	  } & LookupObservation);

export interface RefundIdentity {
	providerOrderId: string;
	requestKey: string;
	reference?: string | undefined;
	amountMinor: number;
	currency: string;
}

// `absent` only says a re-send would not duplicate anything; it never proves the request failed.
export async function findRefundByIdentity(
	ctx: GenericEndpointContext,
	provider: Pick<PaymentProvider, "findRefund"> & ReducerProvider,
	identity: RefundIdentity,
	order?: OrderRecord,
): Promise<RefundLookupOutcome> {
	return inconclusiveAttachment(await findRefundOnce(ctx, provider, identity, order));
}

// An inconclusive lookup completes no command: a key its attachment states is at most observed.
function inconclusiveAttachment(outcome: RefundLookupOutcome): RefundLookupOutcome {
	if (outcome.kind !== "inconclusive" || !outcome.snapshot?.operations) return outcome;
	const operations = outcome.snapshot.operations;
	if (
		!operations.some(
			(operation) =>
				operation.kind === "refunded" &&
				operation.requestKey !== undefined &&
				operation.requestKeyAttribution !== "observed",
		)
	)
		return outcome;
	return {
		...outcome,
		snapshot: {
			...outcome.snapshot,
			operations: operations.map((operation) =>
				operation.kind === "refunded" && operation.requestKey !== undefined
					? { ...operation, requestKeyAttribution: "observed" as const }
					: operation,
			),
		},
	};
}

async function findRefundOnce(
	ctx: GenericEndpointContext,
	provider: Pick<PaymentProvider, "findRefund"> & ReducerProvider,
	identity: RefundIdentity,
	order?: OrderRecord,
): Promise<RefundLookupOutcome> {
	const { providerOrderId, requestKey, amountMinor, currency } = identity;
	if (!provider.findRefund)
		return { kind: "inconclusive", reason: "the provider cannot look refunds up by identity" };
	let lookup: PaymentRefundLookup;
	try {
		lookup = await provider.findRefund(
			providerOrderId,
			{
				idempotencyKey: requestKey,
				...(identity.reference !== undefined ? { merchantRefundId: identity.reference } : {}),
				amountMinor,
				currency: currency as PaymentMoneyOperation["currency"],
			},
			{ logger: ctx.context.logger },
		);
	} catch (error) {
		const attached = observeLookup(
			ctx,
			provider,
			providerOrderId,
			order,
			currency,
			observedOrderOf(error),
		);
		return {
			...attached,
			kind: "inconclusive",
			reason: `refund lookup failed: ${errorMessage(error)}`,
			...(isDiscrepancy(error) ? { discrepancy: error } : {}),
		};
	}
	// A match that fails validation downgrades the answer, never the observation.
	const observation = observeLookup(ctx, provider, providerOrderId, order, currency, lookup.order);
	// An answer derived from another checkout's order establishes neither a match nor an absence.
	if (observation.foreign)
		return {
			kind: "inconclusive",
			reason: "the lookup answered from an order that is not this order's checkout",
			...observation,
		};
	if (lookup.status === "found") {
		const operation = lookup.operation;
		let problem: string | undefined;
		try {
			validOperation({ currency }, operation);
			problem =
				requestProblem(operation, {
					requestKey,
					reference: identity.reference,
					amountMinor,
					currency,
				}) ??
				((operation.state ?? "succeeded") !== "failed" && operation.amountMinor !== amountMinor
					? "a live match reports another amount"
					: keyObserved(operation)
						? "the match states the request key without confirming it"
						: undefined);
		} catch (error) {
			problem = `the match is malformed (${errorMessage(error)})`;
		}
		if (problem)
			return {
				kind: "inconclusive",
				reason: `the provider's match does not fit the request: ${problem}`,
				...observation,
			};
		return { kind: "found", operations: [operation], ...observation };
	}
	if (lookup.status === "absent")
		return observation.discrepancy
			? {
					kind: "inconclusive",
					reason: "the order the lookup read does not add up",
					...observation,
				}
			: { kind: "absent", ...observation };
	return { kind: "inconclusive", reason: lookup.reason, ...observation };
}

function observeLookup(
	ctx: GenericEndpointContext,
	provider: ReducerProvider,
	providerOrderId: string,
	order: OrderRecord | undefined,
	currency: string,
	observed: PaymentOrderState | undefined,
): LookupObservation {
	try {
		return checkObservation(ctx, provider, { providerOrderId }, order, currency, observed);
	} catch (error) {
		ctx.context.logger.warn(
			`gcc-payments: ${provider.id} refund lookup returned an order the engine cannot check (${errorMessage(error)}); it is ignored`,
		);
		return {};
	}
}

function ledgerWithSnapshot(
	provider: ReducerProvider,
	order: OrderRecord | undefined,
	currency: string,
	remote: PaymentOrderState,
): Ledger {
	const ledger = order ? cloneLedger(readLedger(order.appliedOperations)) : { entries: {} };
	for (const operation of remote.operations ?? []) {
		if (operation.kind !== "refunded") continue;
		validOperation({ currency }, operation);
		const state = operation.state ?? "succeeded";
		if (operation.amountMinor === 0 && state !== "failed") continue;
		recordFact(ledger, ledgerKey(provider, operation), {
			kind: "refund",
			id: operation.id,
			amountMinor: operation.amountMinor,
			state,
			...(operation.requestKey !== undefined ? { requestKey: operation.requestKey } : {}),
			...(keyObserved(operation) ? { keyObserved: true as const } : {}),
			...(operation.reference !== undefined ? { reference: operation.reference } : {}),
		});
	}
	return ledger;
}

// Identity evidence only: amounts alone never prove anything. A lookup writes nothing itself.
export async function lookupRefundCommand(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	claim: RefundClaim & { id?: string },
	order?: OrderRecord,
): Promise<RefundLookupOutcome> {
	return inconclusiveAttachment(await lookupOnce(ctx, provider, claim, order));
}

async function lookupOnce(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	claim: RefundClaim & { id?: string },
	order?: OrderRecord,
): Promise<RefundLookupOutcome> {
	const { providerOrderId, requestKey, amountMinor, currency } = claim;
	if (!providerOrderId || !requestKey || amountMinor === undefined || !currency)
		return { kind: "inconclusive", reason: "the command predates recorded request identities" };
	if (provider.findRefund)
		return findRefundByIdentity(
			ctx,
			provider,
			{ providerOrderId, requestKey, reference: claim.reference, amountMinor, currency },
			order,
		);
	let remote: PaymentOrderState;
	let checked: PaymentOrderState | undefined;
	try {
		remote = await provider.fetchOrder(providerOrderId, { logger: ctx.context.logger });
		if (!snapshotDescribes(claim, remote, order))
			return { kind: "inconclusive", reason: "the provider snapshot describes another order" };
		const problem = snapshotProblem(provider, order, currency, remote);
		if (problem !== undefined)
			return {
				kind: "inconclusive",
				reason: `the provider snapshot is inconsistent (${errorMessage(problem)})`,
				...(isDiscrepancy(problem)
					? {
							discrepancy: problem,
							evidence: order
								? snapshotEvidence(order, remote, discoveryDue().incompleteRead)
								: { ...observationEvidence(remote), ...discoveryDue() },
						}
					: {}),
			};
		checked = remote;
		const ledger = ledgerWithSnapshot(provider, order, currency, remote);
		const self = claim.id ?? "";
		const owners = ownersOf(order ? readCommands(order.moneyCommands) : [], ledger);
		const match = matchClaim(claim, ledger, owners, self, false, attributionRules(provider));
		if (match)
			return { kind: "found", operations: matchOperations(match, currency), snapshot: remote };
	} catch (error) {
		const attached: LookupObservation = checked
			? { snapshot: checked }
			: observeLookup(ctx, provider, providerOrderId, order, currency, observedOrderOf(error));
		return {
			...attached,
			kind: "inconclusive",
			reason: `order read failed: ${errorMessage(error)}`,
			...(isDiscrepancy(error) ? { discrepancy: error } : {}),
		};
	}
	return {
		kind: "inconclusive",
		reason: "no provider record identifies this refund yet",
		snapshot: remote,
	};
}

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

export interface RefundDeps {
	engine: PaymentEngine;
	provider: PaymentProvider;
	options: PaymentOptions;
}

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

/** Every dispatch of the command sends this same request. */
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

// Moyasar answers a refund of a voided payment with `failed` and amount 0, so a failure must report 0 or the
// requested amount. Any other result establishes nothing and the command stays pending.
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

// A failure with no reported identity is not recorded: it would release the owner's money on an answer
// to another request.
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

// Moyasar may answer `found` with keyless refunds because it takes one refund per payment. A keyless answer
// proves nothing on a provider that promises keys or takes several refunds.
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

function identifiedFacts(order: OrderRecord, operations: PaymentMoneyOperation[]): OrderFact[] {
	return operations.map((operation) => operationFact(order, operation));
}

// A receipt another request's confirmed key also claims stays a carrier of both until an operator decides.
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

export interface SettlementExtra {
	observed?: PaymentOrderState | undefined;
	discovery?: Pick<DiscoveryOptions, "incompleteRead"> | undefined;
	/** Taken before the provider I/O: the guarded commit drops capture money read under an older revision. */
	plan: EvidencePlan;
}

function lookupExtra(outcome: LookupObservation, plan: EvidencePlan): SettlementExtra {
	return { observed: outcome.snapshot, discovery: lookupDiscovery(outcome), plan };
}

async function replyExtra(
	ctx: GenericEndpointContext,
	deps: Pick<RefundDeps, "engine" | "provider">,
	where: OrderWhere,
	target: Pick<RefundTarget, "providerOrderId" | "currency">,
	observed: PaymentOrderState | undefined,
	order: OrderRecord,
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
	if (checked.discrepancy)
		await commitBlock(ctx, deps, where, checked.discrepancy, checked.evidence ?? {}, plan);
	return {
		observed: checked.snapshot,
		discovery: joinDiscovery(discovery, checked.discovery),
		plan,
	};
}

function refundSettlement(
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
			// The reply answers this request but names a receipt another command owns: record its key as contested,
			// so only an operator's ownership decision frees it.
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
		// A receipt with two confirmed owners keeps its money under its native ID until an operator decides.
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
		// An answer that only observed a key settles nothing; its money is recorded under the native IDs.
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

function assumedIdentity(result: Pick<PaymentRefundResult, "operations">): boolean {
	return result.operations === undefined;
}

async function recordSettlementDiscrepancy(
	ctx: GenericEndpointContext,
	deps: Pick<RefundDeps, "engine" | "provider">,
	where: OrderWhere,
	error: Error,
	operations: readonly PaymentMoneyOperation[],
	source: RefundSource,
	extra: SettlementExtra & { order?: OrderRecord | undefined },
): Promise<void> {
	const observed: DiscrepancyEvidence = extra.observed
		? extra.order
			? snapshotEvidence(extra.order, extra.observed)
			: observationEvidence(extra.observed)
		: {};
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

async function settleRefund(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	entry: PendingCommand,
	target: RefundTarget,
	operations: PaymentMoneyOperation[],
	source: { reply: string; assumed: boolean } | "lookup",
	extra: SettlementExtra & { order?: OrderRecord | undefined },
	first?: Pick<MoneyCommand<undefined>, "settle">,
): Promise<RefundRecovery> {
	const reply = source === "lookup" ? undefined : source.reply;
	const assumed = source !== "lookup" && source.assumed;
	try {
		const settlement = refundSettlement(
			ctx,
			deps,
			entry,
			target,
			operations,
			reply,
			reply === undefined ? "lookup" : "reply",
			assumed,
			extra,
		);
		return settled(
			await (first ? first.settle(settlement) : settleCommand(ctx, where, entry, settlement)),
		);
	} catch (error) {
		if (isDiscrepancy(error)) {
			if (first)
				ctx.context.logger.warn(
					`gcc-payments: the refund reply met stored money it does not fit; the command stays reserved until a consistent provider read: ${error.message}`,
				);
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
				first
					? error.message
					: `${error.message}; the command stays reserved until a consistent provider read`,
			);
		}
		if (first || !isCommandConflict(error)) throw error;
		return unresolved(error.message);
	}
}

// Safe while the provider still deduplicates the key (its window runs from the first dispatch and a replay
// never extends it), or on a provider that takes one refund per payment.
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
			blocked?: true;
	  };

/** A first dispatch the provider failed: the caller maps the error. */
export type RefundOutcome = RefundRecovery | { kind: "failed"; error: unknown };

// Before a re-send the balance is verified through the shared reconciliation path; any failure there
// suppresses the re-send and the command stays reserved.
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
	const plan = evidencePlan(order);
	const outcome = await lookupRefundCommand(ctx, provider, entry, order);
	// Booked before anything decides on a re-send, so an early exit never drops it.
	const booked = await applyLookup(ctx, deps, where, entry, target, order, outcome, plan);
	if (typeof booked === "object") return booked;
	if (booked === "blocked")
		return blockedRecovery(
			"the order the lookup read does not add up; the command stays reserved until a consistent provider read",
		);
	const proven = await completedRecovery(ctx, where, entry);
	if (proven) return proven;
	// No refund is dispatched while a discrepancy stands. Judged on the row after the lookup's observation.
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
			outcome.kind === "inconclusive"
				? outcome.reason
				: "the provider has no record of it yet, and re-sending could refund twice; an operator must resolve it",
		);
	// The lookup's read could not be recorded: no re-send is checked against a balance not on the order.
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
			`the re-send claim found a standing provider discrepancy (${errorMessage(claim.error)}); the command stays reserved until a consistent provider read`,
		);
	if (claim.kind === "refused")
		return unresolved(
			`the latest balance no longer supports sending it again (${errorMessage(claim.error)}); it stays reserved until it is resolved`,
		);
	// The claim was awaited: a replay window that closed meanwhile must not be used.
	if (!safeResend(provider, claim.entry)) {
		await endDispatch(ctx, where, claim.entry);
		return unresolved(
			"the provider's replay window closed before the re-send could be sent; an operator must resolve it",
		);
	}
	return dispatchRefund(ctx, deps, where, claim.entry, target, order, {
		discovery: lookupDiscovery(outcome),
		plan,
	}) as Promise<RefundRecovery>;
}

// A `found` answer settles the command and a discrepancy blocks; anything else is booked as read.
async function applyLookup(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	entry: PendingCommand,
	target: RefundTarget,
	order: OrderRecord,
	outcome: RefundLookupOutcome,
	plan: EvidencePlan,
): Promise<RefundRecovery | ObservationOutcome> {
	if (outcome.kind === "found") {
		if (outcome.discrepancy)
			await commitBlock(ctx, deps, where, outcome.discrepancy, lookupEvidence(outcome), plan);
		return settleRefund(ctx, deps, where, entry, target, outcome.operations, "lookup", {
			...lookupExtra(outcome, plan),
			order,
		});
	}
	if (outcome.kind === "inconclusive" && outcome.discrepancy)
		return blockOnLookup(ctx, deps, where, entry, outcome, outcome.discrepancy, plan);
	return applyObservedOrder(ctx, deps.engine, deps.provider, where, outcome.snapshot, true, plan);
}

// The sweep can settle the same reservation while this lookup runs: its saved result answers first.
async function settleThrownReply(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	entry: Pick<PendingCommand, "id" | "key" | "hash">,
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
	const plan = evidencePlan(row);
	const outcome = await lookupRefundCommand(ctx, deps.provider, pending, row);
	const recovery = await applyLookup(ctx, deps, where, pending, target, row, outcome, plan);
	return typeof recovery === "object" && recovery.kind === "settled" ? recovery : saved();
}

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

// A plain read books an observed key's money and completes nothing: only a confirmed attribution settles.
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
				`gcc-payments: confirming refund command ${entry.id} on order ${order.id} failed; the sweep retries it: ${errorMessage(error)}`,
			);
		}
		latest = (await currentRow(ctx, where)) ?? latest;
	}
	return latest;
}

async function blockOnLookup(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	entry: Pick<PendingCommand, "id" | "key" | "hash">,
	outcome: RefundLookupOutcome,
	discrepancy: Error,
	plan: EvidencePlan,
): Promise<RefundRecovery> {
	await commitBlock(ctx, deps, where, discrepancy, lookupEvidence(outcome), plan);
	if (outcome.snapshot) {
		await applyObservedOrder(ctx, deps.engine, deps.provider, where, outcome.snapshot, false, plan);
		const done = await completedRecovery(ctx, where, entry);
		if (done) return done;
	}
	return blockedRecovery(
		`${discrepancy.message}; the command stays reserved until a consistent provider read`,
	);
}

function lookupEvidence(outcome: RefundLookupOutcome): DiscrepancyEvidence {
	return joinEvidence(outcome.evidence ?? {}, discoveryDue());
}

// Only a complete verifying read authorizes an unattended re-send: a gap or a bounded history defers it
// and the command keeps its reservation.
async function verifyBalance(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	entry: PendingCommand,
	target: RefundTarget,
	snapshot: PaymentOrderState | undefined,
): Promise<RefundRecovery | undefined> {
	let reconciled: OrderRecord;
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
			else if (pass.disqualified !== undefined)
				shortfalls.push(`a read of the pass was not whole: ${pass.disqualified}`);
		}
	} catch (error) {
		const done = await completedRecovery(ctx, where, entry);
		if (done) return done;
		if (isDiscrepancy(error))
			return blockedRecovery(
				`${error.message}; the command stays reserved until a consistent provider read`,
			);
		ctx.context.logger.warn(
			`gcc-payments: refund command ${entry.id} is not sent again: the order's balance could not be verified first: ${errorMessage(error)}`,
		);
		return unresolved(
			`the order's current balance could not be verified before sending it again (${errorMessage(error)}); it stays reserved`,
		);
	}
	const current = readCommands(reconciled.moneyCommands).find(
		(candidate) => candidate.key === entry.key,
	);
	if (current?.state === "completed" && current.hash === entry.hash)
		return settled(current.result as unknown as AdminRefundResponse);
	// A read that saw signs of unlisted money, or stopped at a documented bound, may hide the very refund
	// the re-send would duplicate.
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

// The first dispatch sends through the command runner (`command`); a re-send runs under the lease the
// recovery claimed. Both apply the provider's reply the same way.
export async function dispatchRefund(
	ctx: GenericEndpointContext,
	deps: RefundDeps,
	where: OrderWhere,
	entry: PendingCommand,
	target: RefundTarget,
	order: OrderRecord,
	dispatch:
		| { command: Pick<MoneyCommand<undefined>, "send" | "settle"> }
		| { discovery: Discovery | undefined; plan: EvidencePlan },
): Promise<RefundOutcome> {
	const { provider } = deps;
	const first = "command" in dispatch ? dispatch.command : undefined;
	// Taken right before the request, so the reply is judged against the capture revisions it can have seen.
	const plan = "plan" in dispatch ? await planNow(ctx, where, dispatch.plan) : evidencePlan(order);
	const by = first ? "id" : "key";
	const request = () =>
		provider.refund(target.providerOrderId, refundArgs(ctx, deps, target), {
			logger: ctx.context.logger,
		});
	let result: PaymentRefundResult;
	try {
		result = first ? await first.send(request) : await sendUnderLease(ctx, where, entry, request);
	} catch (error) {
		if (!first) {
			// A refusal never releases a re-sent command.
			if (isDiscrepancy(error)) await commitBlock(ctx, deps, where, error, {}, plan);
			await applyObservedOrder(
				ctx,
				deps.engine,
				provider,
				where,
				observedOrderOf(error),
				false,
				plan,
			);
			await endDispatch(ctx, where, entry);
		}
		const done = await completedRecovery(ctx, where, entry, by);
		if (done) return done;
		// An attachment that booked the refund without naming this request: the lookup settles it, never re-sending.
		if (isDiscrepancy(error) && observedOrderOf(error) !== undefined) {
			const proven = await settleThrownReply(ctx, deps, where, entry, order);
			if (proven) return proven;
		}
		if (first) return { kind: "failed", error };
		if (isDiscrepancy(error))
			return blockedRecovery(
				`${error.message}; the command stays reserved until a consistent provider read`,
			);
		if (!isDefinitiveRejection(error))
			return unresolved(`the re-send's outcome is unknown too (${errorMessage(error)})`);
		// A refused re-send proves nothing about the earlier dispatch: a single-refund provider refuses the
		// duplicate of one that landed. A lookup may settle the command; nothing here releases it.
		const againPlan = await planNow(ctx, where, plan);
		const again = await lookupRefundCommand(ctx, provider, entry, order);
		const recovery = await applyLookup(ctx, deps, where, entry, target, order, again, againPlan);
		if (typeof recovery === "object") return recovery;
		const proven = await completedRecovery(ctx, where, entry, by);
		if (proven) return proven;
		return unresolved(
			`the re-send was refused (${errorMessage(error)}) and the earlier dispatch may still land; it stays reserved`,
		);
	}
	const operations = resultOperations(result, target);
	if (!operations) {
		await applyObservedOrder(ctx, deps.engine, provider, where, result.order, false, plan);
		if (!first) await endDispatch(ctx, where, entry);
		const done = await completedRecovery(ctx, where, entry, by);
		if (done) return done;
		if (!first)
			return unresolved("the provider answered the re-send without establishing the refund");
		ctx.context.logger.warn(
			`gcc-payments: the refund outcome is unknown; the command stays pending until it is verified: the provider answered ${result.state} without establishing the refund`,
		);
		return unresolved("the provider answered without establishing the refund");
	}
	const observed = await replyExtra(
		ctx,
		deps,
		where,
		target,
		result.order,
		order,
		plan,
		"discovery" in dispatch ? dispatch.discovery : undefined,
	);
	const recovery = await settleRefund(
		ctx,
		deps,
		where,
		entry,
		target,
		operations,
		{ reply: result.refundId, assumed: assumedIdentity(result) },
		{ ...observed, order },
		first,
	);
	if (!first && recovery.kind === "unresolved") await endDispatch(ctx, where, entry);
	return recovery;
}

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
		// Attributed to the hold only while it waits and no other command owns the operation.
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

async function planNow(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	fallback: EvidencePlan,
): Promise<EvidencePlan> {
	const row = await currentRow(ctx, where);
	return row ? evidencePlan(row) : fallback;
}

function currentRow(ctx: GenericEndpointContext, where: OrderWhere): Promise<OrderRecord | null> {
	return ctx.context.adapter.findOne<OrderRecord>({ model: ORDER_MODEL, where: where() });
}

async function completedRecovery(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: Pick<PendingCommand, "id" | "key" | "hash">,
	by: "id" | "key" = "key",
): Promise<RefundRecovery | undefined> {
	const result = await completedResult(ctx, where, entry, by);
	return result ? settled(result as unknown as AdminRefundResponse) : undefined;
}

// `resolvable` never counts a success only the block's rejected evidence reports, so a disputed success
// never makes the refund look settled.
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

function decisionHeldOnBlock(
	recorded: RefundEntry | undefined,
	retained: RetainedRefundEvidence | undefined,
): boolean {
	return retained?.finalSettled !== undefined && recorded?.money?.decision === undefined;
}

// Opaque, and bound to the effective claim: a token issued before new block evidence never covers it,
// and the same claim always gives the same token.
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

export type RefundResolution = "updated" | "corrected" | "unchanged";

export interface RefundRemainderOutcome {
	resolution: RefundResolution;
	requestedMinor: number;
	basis: RefundDecisionBasis;
	previousSettledMinor?: number;
}

export interface RefundDecisionInput {
	actor: string;
	generation?: string | undefined;
	disputeGeneration?: string | undefined;
}

export interface RefundDecisionResult {
	outcome: RefundRemainderOutcome;
	ledger?: Ledger;
	held: boolean;
	onEntry: boolean;
}

/** The scope a refund decision must name, sent with `409 DECISION_STALE`. */
export interface RefundDecisionScope {
	refundId: string;
	/** `dispute` or `omitted`: the standing dispute or omission. `partial`: a partial decision extended to a larger claim. */
	basis: "dispute" | "omitted" | "partial";
	generation: string;
	settledBeforeMinor: number;
	claimedMinor: number;
	decidable: { fromMinor: number; toMinor: number };
}

function staleDecision(message: string, scope?: RefundDecisionScope): APIError {
	return new APIError("CONFLICT", {
		code: "DECISION_STALE",
		message: `${PAYMENT_ERROR_CODES.DECISION_STALE.message}: ${message}`,
		...(scope ? { scope } : {}),
	});
}

function nothingToResolve(message: string): APIError {
	return new APIError("CONFLICT", {
		code: "NOTHING_TO_RESOLVE",
		message: `${PAYMENT_ERROR_CODES.NOTHING_TO_RESOLVE.message}: ${message}`,
	});
}

// Pure, so the write path and the model checks share one implementation. Changes `ledger` in place.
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
	// A decision held on the block stays there until the write that clears the block.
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
	// Only a success the ledger books is evidence a decision must not undercut; one only rejected
	// observations reported is disputed.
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
	// 1. A disputed refund: any amount from the floor up to the claim.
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
	// 2. An omitted reservation: only the claim the complete read confirmed is released.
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
	// 3. A retry of the latest dispute or omission decision.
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
	// 4. A partial settlement.
	const view = refundView(decision.resolvable);
	const earlier = entry.money?.decision?.basis === "partial" ? entry.money.decision : undefined;
	// Without a generation a repeat is an exact retry and answers `unchanged`. Extending the decision to a
	// larger claim must name that claim's generation.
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
		if (generation === undefined) return unchanged;
		if (generation === earlier.generation && earlier.coveredMinor >= view.requestedMinor)
			return unchanged;
		if (generation !== extensionToken) throw stale();
		if (earlier.coveredMinor >= view.requestedMinor) return unchanged;
	}
	const closed =
		recorded !== undefined &&
		(view.state === "failed" || (!isOpenRefund(view) && view.remainderMinor === 0));
	// A refund a dispute or omission decision closed reopens only when its claim grows past the decided one.
	if (closed && prior && prior.basis !== "partial")
		throw nothingToResolve(
			`refund ${refundId} was decided at ${prior.settledMinor} minor units and reserves nothing; a decided refund is decided again only after a larger claim disputes it under a new generation`,
		);
	// The amount is checked before the state, so a malformed settlement answers 400 whatever the state.
	if (settledMinor >= view.requestedMinor)
		throw badRequest(
			"INVALID_AMOUNT",
			`A final settlement must be less than the ${view.requestedMinor} minor units refund ${refundId} asked for`,
		);
	if (closed)
		throw nothingToResolve(`refund ${refundId} reserves no money and holds no dispute or omission`);
	const reported = entry.succeeded?.amountMinor;
	let previous: number | undefined;
	if (earlier !== undefined && earlier.settledMinor !== settledMinor) {
		// A final amount the recorded success no longer matches may be corrected upward, or down to exactly the
		// recorded success. Any other change contradicts the operator's earlier word.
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
	const superseded =
		previous !== undefined ? [...(earlier?.superseded ?? []), previous] : earlier?.superseded;
	return commit(
		{
			basis: "partial",
			settledMinor,
			coveredMinor: view.requestedMinor,
			...(superseded && superseded.length > 0 ? { superseded } : {}),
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
