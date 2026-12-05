import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import {
	discrepancyAbout,
	discrepancyIds,
	errorMessage,
	isIdentityRefusal,
	isRefundNotFound,
	observedOrderOf,
	PaymentPluginError,
	PaymentProviderError,
} from "../core/errors";
import { incompleteKindOf, incompleteKindsOf, strongestIncompleteKind } from "../core/incomplete";
import { ledgerKey } from "../core/ledger";
import type { PaymentProvider, ProviderKnownRefund } from "../core/provider";
import type {
	PaymentIncompleteKind,
	PaymentMoneyOperation,
	PaymentOrderState,
} from "../core/types";
import type { PaymentEngine } from "../plugin-types";
import { heldRefundIds } from "./attribution";
import { type DeliveryOutcome, deliverOwedCallbacks, owesCallback } from "./callbacks";
import { checkoutRequestKey } from "./command-input";
import {
	blockingDiscrepancies,
	commitBlock,
	commitEvidence,
	type EvidencePlan,
	ledgerPlan,
	projectFacts,
} from "./commit";
import {
	type DiscrepancyEvidence,
	joinEvidence,
	observationEvidence,
	type PassCoverage,
	type PassVerdict,
	passVerdict,
	retainedRequestFacts,
	snapshotEvidence,
	typedEvidence,
	verdictCovers,
	verdictHoldsUnexplained,
} from "./discrepancy";
import { awaitingCommands } from "./journals";
import {
	acknowledgementCovers,
	bookedCaptureMinor,
	cloneLedger,
	hasOpenMoney,
	type Ledger,
	type RefundEntry,
	type RefundRequest,
	readLedger,
	recordFact,
	refundView,
	settledMinor,
} from "./ledger";
import { applyObservedOrder, checkObservation } from "./observation";
import type { IncompleteReport } from "./order";
import {
	type DiscoveryOptions,
	type OrderFact,
	type OrderRecord,
	orderById,
	type ReduceOptions,
	type ReduceResult,
	type ReducerProvider,
} from "./order";
import { mutatedRow, mutateOrder, type OrderWhere } from "./order-store";
import { findRefundByIdentity } from "./refund-command";
import { snapshotFacts, snapshotGap, snapshotIncomplete } from "./snapshot";
import { isDiscrepancy, keyObserved, operationFact, validOperation } from "./validate";

export { snapshotFacts } from "./snapshot";
export { operationFact } from "./validate";

// Provider `raw` objects are never stored: they echo return URLs with their bearer token, hosted-page
// links, card tokens and 3-D Secure URLs.
export function supportSummary(remote: PaymentOrderState, observedAt = new Date()): string {
	return JSON.stringify({
		providerOrderId: remote.providerOrderId,
		status: remote.status,
		totalAmount: remote.totalAmount,
		capturedAmountMinor: remote.capturedAmountMinor,
		refundedAmountMinor: remote.refundedAmountMinor,
		...(remote.voidedAmountMinor !== undefined
			? { voidedAmountMinor: remote.voidedAmountMinor }
			: {}),
		...(remote.canceledAmountMinor !== undefined
			? { canceledAmountMinor: remote.canceledAmountMinor }
			: {}),
		...(remote.providerPaymentId ? { providerPaymentId: remote.providerPaymentId } : {}),
		...(remote.paymentMethod
			? {
					paymentMethod: {
						method: remote.paymentMethod.method,
						...(remote.paymentMethod.brand ? { brand: remote.paymentMethod.brand } : {}),
						...(remote.paymentMethod.last4 ? { last4: remote.paymentMethod.last4 } : {}),
					},
				}
			: {}),
		...(remote.failureReason ? { failureReason: remote.failureReason } : {}),
		...(remote.closed !== undefined ? { closed: remote.closed } : {}),
		...(remote.attempts
			? {
					attempts: remote.attempts.map((attempt) => ({
						id: attempt.id,
						status: attempt.status,
						...(attempt.failureReason ? { failureReason: attempt.failureReason } : {}),
					})),
				}
			: {}),
		...(remote.operations
			? {
					operations: remote.operations.map((operation) => ({
						id: operation.id,
						kind: operation.kind,
						amountMinor: operation.amountMinor,
						currency: operation.currency,
						...(operation.state ? { state: operation.state } : {}),
					})),
				}
			: {}),
		observedAt: observedAt.toISOString(),
	});
}

export interface ApplyFactsResult {
	order: OrderRecord;
	previous: OrderRecord;
	changed: boolean;
	status: string;
}

export type { DiscrepancyEvidence } from "./discrepancy";

export interface FactsPlan {
	facts: readonly OrderFact[];
	options?: Pick<
		ReduceOptions,
		"clearsDiscrepancy" | "resolution" | "coveredCaptures" | "loweredCaptures"
	> &
		DiscoveryOptions;
	plan: EvidencePlan;
	whole?: boolean;
	// Raised in this same guarded write, so a release the facts make never commits without it.
	block?: { error: Error; evidence: DiscrepancyEvidence };
}

// Whether the write clears a block is decided against the row it commits, never an earlier copy.
export async function applyOrderFacts(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	where: OrderWhere,
	plan: (order: OrderRecord) => FactsPlan,
	extra?: (order: OrderRecord, reduced: ReduceResult) => Record<string, unknown>,
): Promise<ApplyFactsResult> {
	let changed = false;
	let status = "";
	const result = await mutateOrder<OrderRecord>(ctx, where, (stored) => {
		const { facts, options, block, plan: planned, whole } = plan(stored);
		const committed = commitEvidence(
			stored,
			provider,
			{
				facts,
				options,
				block,
				plan: planned,
				whole,
			},
			{ owes: (type) => owesCallback(engine.callbacks, type), logger: ctx.context.logger },
		);
		const { row, reduced } = committed;
		status = reduced.status;
		const additional = extra?.(row, reduced) ?? {};
		for (const [key, value] of Object.entries(additional))
			if (value === undefined) delete additional[key];
		changed = reduced.patch !== null || Object.keys(additional).length > 0 || committed.blocked;
		if (!changed) return null;
		return {
			updatedAt: new Date(),
			...(committed.blocked ? { appliedOperations: row.appliedOperations } : {}),
			...reduced.patch,
			...additional,
		};
	});
	return {
		order: mutatedRow(result),
		previous: result.previous,
		changed,
		status: status || result.previous.status,
	};
}

// A match on reference, amount or currency alone could be anyone's checkout.
export function assertReconcileTarget(
	order: OrderRecord,
	providerOrderId: string,
	remote: Pick<PaymentOrderState, "requestKey">,
	adopt = false,
): void {
	const expected = checkoutRequestKey(order);
	if (order.providerOrderId === providerOrderId) {
		if (remote.requestKey && expected && remote.requestKey !== expected)
			throw new Error("gcc-payments: provider snapshot belongs to another checkout request");
		return;
	}
	if (!adopt || order.providerOrderId)
		throw new Error("gcc-payments: order follows another provider order");
	if (!expected || remote.requestKey !== expected)
		throw new Error("gcc-payments: provider snapshot does not prove this order's checkout");
}

export interface ReconcileOptions {
	// A failed read fails the call after the rest is applied, so a webhook is retried.
	refundIds?: readonly string[];
	// Applied with the pass's reads, so a lagging later read never erases it.
	refundReads?: readonly PaymentMoneyOperation[];
	adopt?: boolean;
	// It never clears a block: the engine cannot tell which block it was read against.
	remote?: { snapshot: PaymentOrderState; plan: EvidencePlan };
	// The operator lift: the write clears this generation's block without money coverage, when every
	// other clearing condition holds. A pass that meets another generation does not plan again.
	resolveDiscrepancy?: { generation: string; reason: string; actor: string; id: string };
}

export interface ReconcileResult {
	order: OrderRecord;
	remote: PaymentOrderState;
	changed: boolean;
	verdict?: PassVerdict & { complete: boolean; gap?: string };
	// No refund re-send, no lift and no clearing by proof on such a pass.
	gap?: string;
	// An operator may lift on such a pass, but no refund is re-sent unattended.
	limit?: string;
	// Only a complete snapshot verifies a balance for an unattended re-send.
	partial?: string;
	partialKind?: PaymentIncompleteKind;
	partialKinds?: readonly PaymentIncompleteKind[];
	scope?: string;
	disqualified?: string;
}

// Re-reads the provider and applies what it says. Every path that learns about an order goes through
// here, so a native operation is recorded once whichever arrives first. Refund reads run independently:
// whatever was verified is applied, then a failed read of a named refund fails the call.
export async function reconcileOrder(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: PaymentProvider,
	order: OrderRecord,
	providerOrderId: string,
	options: ReconcileOptions = {},
): Promise<ReconcileResult> {
	const { replan, ...pass } = await reconcilePass(
		ctx,
		engine,
		provider,
		order,
		providerOrderId,
		options,
	);
	// A generation-scoped operator call stops on a mismatch: the replacement block is left to its own pass.
	if (!replan || options.resolveDiscrepancy) return pass;
	// The plan missed the block's required IDs: read again from the stored row. The first pass's reads
	// still count in the second's judgement.
	const { replan: _again, ...again } = await reconcilePass(
		ctx,
		engine,
		provider,
		pass.order,
		providerOrderId,
		options,
		passReadsOf(pass),
	);
	return again;
}

export interface PassReads {
	gap?: string;
	limit?: string;
	partial?: string;
	partialKind?: PaymentIncompleteKind;
	// A `"scope"` here refuses the lift even beside a `"limit"`, whatever `partialKind` says.
	partialKinds?: readonly PaymentIncompleteKind[];
	// Routine: it refuses nothing.
	scope?: string;
	// Carried into a replan, so the second pass cannot mark an omission or confirm or lower a capture on
	// the first pass's shortfall.
	disqualified?: string;
}

function joinReasons(...reasons: ReadonlyArray<string | undefined>): string | undefined {
	const unique = [...new Set(reasons.filter((why): why is string => why !== undefined))];
	return unique.length > 0 ? unique.join("; ") : undefined;
}

function passReadsOf(result: ReconcileResult): PassReads {
	return {
		...(result.gap !== undefined ? { gap: result.gap } : {}),
		...(result.limit !== undefined ? { limit: result.limit } : {}),
		...(result.partial !== undefined ? { partial: result.partial } : {}),
		...(result.partialKind !== undefined ? { partialKind: result.partialKind } : {}),
		...(result.partialKinds !== undefined ? { partialKinds: result.partialKinds } : {}),
		...(result.scope !== undefined ? { scope: result.scope } : {}),
		...(result.disqualified !== undefined ? { disqualified: result.disqualified } : {}),
	};
}

// A gap in any read is a gap; a documented bound is a limit. A secondary read's routine `"scope"` does
// not count, but a primary snapshot with any `"scope"` reason is never `bounded`.
export function judgePassReads(
	remote: PaymentOrderState,
	secondary: readonly PaymentOrderState[],
	prior: PassReads = {},
): PassReads & { complete: boolean; bounded: boolean } {
	const join = (...reasons: ReadonlyArray<string | undefined>) => {
		const unique = [...new Set(reasons.filter((why): why is string => why !== undefined))];
		return unique.length > 0 ? unique.join("; ") : undefined;
	};
	const reads = [remote, ...secondary];
	const gap = join(prior.gap, ...reads.map(snapshotGap));
	const limit = join(
		prior.limit,
		...reads
			.filter((seen) => incompleteKindOf(seen) === "limit")
			.map((seen) => snapshotIncomplete(seen)),
	);
	const partial = join(prior.partial, snapshotIncomplete(remote));
	const partialKind = strongestIncompleteKind(prior.partialKind, incompleteKindOf(remote));
	const kinds = new Set<PaymentIncompleteKind>([
		...(prior.partialKinds ?? []),
		...incompleteKindsOf(remote),
	]);
	const partialKinds = (["gap", "limit", "scope"] as const).filter((kind) => kinds.has(kind));
	const scope = join(
		prior.scope,
		...secondary
			.filter((seen) => incompleteKindsOf(seen).has("scope"))
			.map((seen) => snapshotIncomplete(seen)),
	);
	return {
		...(gap !== undefined ? { gap } : {}),
		...(limit !== undefined ? { limit } : {}),
		...(partial !== undefined ? { partial } : {}),
		...(partialKind !== undefined ? { partialKind } : {}),
		...(partialKinds.length > 0 ? { partialKinds } : {}),
		...(scope !== undefined ? { scope } : {}),
		complete: gap === undefined && limit === undefined && partial === undefined,
		bounded:
			gap === undefined &&
			limit !== undefined &&
			(partial === undefined || (partialKind === "limit" && !kinds.has("scope"))),
	};
}

async function reconcilePass(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: PaymentProvider,
	order: OrderRecord,
	providerOrderId: string,
	options: ReconcileOptions,
	prior?: PassReads,
): Promise<ReconcileResult & { replan: boolean }> {
	const replanned = prior !== undefined;
	const logger = ctx.context.logger;
	const where = orderById(order.id);
	const plannedLedger = readLedger(order.appliedOperations);
	const planned = plannedLedger.discrepancy;
	const plannedDiscovery = plannedLedger.incompleteRead;
	const given = options.remote;
	const plan = given?.plan ?? ledgerPlan(plannedLedger);
	const capturePlan = plan.captures;
	const startedAt = Date.now();
	let remote: PaymentOrderState;
	try {
		remote =
			given?.snapshot ??
			(await provider.fetchOrder(providerOrderId, {
				logger,
				knownRefunds: knownRefunds(plannedLedger),
				// The adapter reads every source of each disputed capture, so a clear rests on both agreeing.
				...(planned?.captures && Object.keys(planned.captures).length > 0
					? { disputedCaptures: new Set(Object.keys(planned.captures)) }
					: {}),
			}));
	} catch (error) {
		// Each refund and void a typed discrepancy names must be verified again, so a later list that omits
		// one cannot clear the block.
		if (isDiscrepancy(error))
			await commitBlock(ctx, { engine, provider }, where, error, discrepancyIds(error), plan);
		// What the failed read attached is still an observation: booked in its own guarded write before the
		// failure is reported unchanged.
		const attached = observedOrderOf(error);
		if (attached !== undefined && given === undefined && order.providerOrderId === providerOrderId)
			await applyObservedOrder(ctx, engine, provider, where, attached, false, plan);
		// A refund the caller already read is booked before the retryable failure is reported, so the retry
		// is not the only path to it.
		if (options.refundReads?.length && order.providerOrderId === providerOrderId)
			await applyRefundReads(ctx, engine, provider, where, order, options.refundReads, plan);
		throw markReadFailure(error);
	}
	if (remote.providerOrderId !== providerOrderId)
		throw new Error("gcc-payments: provider returned a different order than requested");
	assertReconcileTarget(order, providerOrderId, remote, options.adopt);
	const named = options.refundIds ?? [];
	const { reads, failures, unread, discrepancies, observed, unobserved, unusable } =
		await readRefunds(ctx, provider, order, remote, named, options.refundReads ?? []);
	const incompleteWhy = snapshotIncomplete(remote);
	if (incompleteWhy)
		logger.warn(
			`gcc-payments: ${provider.id} reported an incomplete snapshot of order ${order.id} (${providerOrderId}); what it lists is applied, and it answers no discrepancy (${incompleteWhy})`,
		);
	// Whichever write throws first, the block keeps every attachment.
	const incompleteRead: IncompleteReport | undefined =
		incompleteWhy || unobserved || observed.some((seen) => snapshotIncomplete(seen) !== undefined)
			? { generation: randomUUID() }
			: undefined;
	const evidence: DiscrepancyEvidence = joinEvidence(
		{ capturePlan },
		snapshotEvidence(order, remote, incompleteRead),
		observationEvidence(
			undefined,
			reads.map((read) => ({
				operation: read.operation,
				source: read.source === "lookup" ? ("list" as const) : ("detail" as const),
			})),
			discrepancies.filter((read) => !read.orderWide).map((read) => read.refundId),
		),
		...observed.map((seen) => snapshotEvidence(order, seen)),
		...discrepancies.map((read) =>
			joinEvidence(typedEvidence(read.error, order.currency), read.evidence ?? {}),
		),
	);
	// A gap in any read refuses proof, the lift and a re-send. A documented bound refuses proof and a
	// re-send but allows the audited lift.
	const reach = judgePassReads(remote, observed, prior);
	const { gap, limit, partial, scope } = reach;
	const consistent =
		given === undefined && failures.length === 0 && discrepancies.length === 0 && gap === undefined;
	// Only a complete pass may answer a block by proof, and only the block it planned against.
	const complete = consistent && reach.complete;
	// Whole: complete, no scheduled refund read failed, no observation was unusable and no marker was
	// raised. Only a whole pass marks an omission or drops an unshown-refund hold.
	const disqualified = joinReasons(
		prior?.disqualified,
		unread.length > 0 ? `scheduled refund reads failed (${unread.join(", ")})` : undefined,
		unobserved ? "a read returned an observation the engine could not use" : undefined,
		unusable.length > 0
			? `a refund read while routing could not be used (${unusable.join(", ")})`
			: undefined,
		incompleteRead !== undefined ? "a read of the pass was incomplete" : undefined,
	);
	const whole = complete && disqualified === undefined;
	const bounded = consistent && reach.bounded;
	const lift = options.resolveDiscrepancy;
	const liftable = lift !== undefined && (complete || bounded);
	// Only the provider's own record of each refund covers a required ID: an identity lookup may answer
	// from the same lagging collection.
	const coverage: PassCoverage = {
		details: new Map(
			reads
				.filter((read) => read.source === "detail")
				.map((read) => [read.operation.id, read.operation]),
		),
		snapshot: remote,
		readsRefunds: provider.fetchRefund !== undefined,
	};
	const discovery: DiscoveryOptions = incompleteRead
		? { incompleteRead }
		: complete && plannedDiscovery !== undefined
			? {
					clearsIncompleteRead: {
						generation: plannedDiscovery.generation,
						confirmedAt: plannedDiscovery.confirmedAt,
						startedAt,
					},
				}
			: {};
	const [reported] = discrepancies;
	let verdict: (PassVerdict & { complete: boolean; gap?: string }) | undefined = planned
		? {
				complete: complete || (liftable && bounded),
				...(gap !== undefined ? { gap } : {}),
				unread: [],
				refunds: [],
				voids: [],
				unexplained: {},
				capped: [],
			}
		: undefined;
	const applied = await blockingDiscrepancies(
		ctx,
		{ engine, provider },
		where,
		plan,
		() =>
			applyOrderFacts(
				ctx,
				engine,
				provider,
				where,
				(row) => {
					if (row.providerOrderId && row.providerOrderId !== providerOrderId)
						throw new Error("gcc-payments: order follows another provider order");
					// Coverage is judged against the row the write commits, so a decision corrected after this pass
					// planned is the one it carries.
					const standing = readLedger(row.appliedOperations).discrepancy;
					const answering =
						(complete || liftable) &&
						planned !== undefined &&
						standing?.generation === planned.generation
							? standing
							: undefined;
					// A settled refund the plan booked that this complete read no longer shows raises the unshown hold.
					const facts: OrderFact[] = [
						...snapshotFacts(
							row,
							remote,
							given === undefined ? { planned: plannedLedger, complete: whole } : {},
						),
						...reads.map((read) => operationFact(row, read.operation, { request: read.request })),
						...observed.flatMap((seen) => snapshotFacts(row, seen)),
					];
					// The capacity cap is judged against the money this very write commits.
					const pass: PassCoverage = answering
						? {
								...coverage,
								...committedMoney(provider, row, facts),
								observedCaptures: observedCapturesOf(facts),
							}
						: coverage;
					const judged = answering ? passVerdict(answering, pass) : undefined;
					if (judged) verdict = { complete: complete || bounded, ...judged };
					// Unexplained money is never covered by a read.
					const covered = judged !== undefined && complete && verdictCovers(judged);
					const lifted =
						judged !== undefined &&
						liftable &&
						lift.generation === answering?.generation &&
						judged.unread.length === 0;
					const block = reported ? { block: { error: reported.error, evidence } } : {};
					// Only a whole pass with every observation agreeing lowers a disputed capture. An explicit zero counts.
					const lowered = whole ? loweredCaptures(row, remote, facts) : undefined;
					const base = {
						...discovery,
						...(lowered && lowered.size > 0 ? { loweredCaptures: lowered } : {}),
					};
					if (!answering || !(covered || lifted))
						return { facts, options: base, plan, whole, ...block };
					// Retained requests stay requested in the clearing write, so the ledger's own rules decide what the
					// reads release.
					const retained = retainedRequestFacts(answering, pass);
					return {
						plan,
						whole,
						facts: [
							...facts,
							...retained.operations.map((operation) => retainedFact(row, operation)),
							...retained.finals.map((final) => ({ kind: "finalSettled" as const, ...final })),
						],
						options: {
							...base,
							clearsDiscrepancy: answering.generation,
							// Only a whole pass covers a disputed capture. A bounded lift never does.
							coveredCaptures: whole
								? new Set(
										Object.keys(answering.captures ?? {}).filter(
											(id) => !(judged.captures ?? []).includes(id),
										),
									)
								: new Set<string>(),
							...(lifted && lift !== undefined && judged
								? {
										resolution: {
											id: lift.id,
											generation: answering.generation,
											blockReason: answering.reason,
											reason: lift.reason,
											actor: lift.actor,
											resolvedAt: new Date().toISOString(),
											...(covered &&
											!verdictHoldsUnexplained(judged) &&
											answering.unshown === undefined
												? { covered: true as const }
												: {}),
											...(!complete && limit !== undefined
												? { partialRead: scope !== undefined ? `${limit}; ${scope}` : limit }
												: {}),
											...(judged.refunds.length > 0 ? { refunds: judged.refunds } : {}),
											...(judged.voids.length > 0 ? { voids: judged.voids } : {}),
											...(judged.capped.length > 0 ? { capped: judged.capped } : {}),
											...(judged.unexplained.refunds || judged.unexplained.voids
												? { unexplained: judged.unexplained }
												: {}),
										},
									}
								: {}),
						},
					};
				},
				(row, reduced) => ({
					...(options.adopt && !row.providerOrderId ? { providerOrderId } : {}),
					// The summary is kept only alongside a real change: storing it on every read would turn idle
					// refreshes into contending writes.
					...(reduced.patch ? { providerSummary: supportSummary(remote) } : {}),
				}),
			),
		evidence,
	);
	if (reported) throw reported.error;
	const [failure] = failures;
	if (failure !== undefined) throw markReadFailure(failure);
	const standing = readLedger(applied.order.appliedOperations).discrepancy;
	// Another write raised a block between the plan and this write. A block this pass's own write raised
	// needs no second read.
	const raisedMeanwhile =
		readLedger(applied.previous.appliedOperations).discrepancy?.generation !== planned?.generation;
	return {
		order: applied.order,
		remote,
		changed: applied.changed,
		...(verdict ? { verdict } : {}),
		...(gap !== undefined ? { gap } : {}),
		...(limit !== undefined ? { limit } : {}),
		...(partial !== undefined ? { partial } : {}),
		...(reach.partialKind !== undefined ? { partialKind: reach.partialKind } : {}),
		...(reach.partialKinds !== undefined ? { partialKinds: reach.partialKinds } : {}),
		...(scope !== undefined ? { scope } : {}),
		...(disqualified !== undefined ? { disqualified } : {}),
		replan:
			complete &&
			standing !== undefined &&
			standing.generation !== planned?.generation &&
			raisedMeanwhile &&
			!replanned,
	};
}

function observedCapturesOf(facts: readonly OrderFact[]): Map<string, Set<number>> {
	const observed = new Map<string, Set<number>>();
	// An explicit zero is an observation. A capture no read reported is absent, never zero.
	for (const fact of facts)
		if (fact.kind === "captured") {
			const amounts = observed.get(fact.id) ?? new Set<number>();
			amounts.add(fact.amountMinor);
			observed.set(fact.id, amounts);
		}
	return observed;
}

function loweredCaptures(
	row: OrderRecord,
	remote: PaymentOrderState,
	facts: readonly OrderFact[],
): Map<string, number> {
	const disputed = readLedger(row.appliedOperations).discrepancy?.captures ?? {};
	const corroborated = new Set(remote.corroboratedCaptures ?? []);
	const observed = observedCapturesOf(facts);
	const lowered = new Map<string, number>();
	for (const [id, range] of Object.entries(disputed)) {
		if (!corroborated.has(id)) continue;
		// The primary read itself must report the capture: a sibling's zero never supplies an amount the
		// primary omitted.
		const listed = remote.operations?.find(
			(operation) => operation.kind === "captured" && operation.id === id,
		);
		if (listed === undefined || listed.currency !== row.currency) continue;
		const amounts = [...(observed.get(id) ?? [])];
		if (
			amounts.length === 1 &&
			amounts[0] === listed.amountMinor &&
			listed.amountMinor < range.provenMinor
		)
			lowered.set(id, listed.amountMinor);
	}
	return lowered;
}

function retainedFact(row: OrderRecord, operation: PaymentMoneyOperation): OrderFact {
	const fact = operationFact(row, operation);
	return fact.kind === "refund" ? { ...fact, retained: true } : fact;
}

// An adapter may skip a confirming read for a listed refund that agrees, since the pass reads every
// open refund on its own.
function knownRefunds(ledger: Ledger): Map<string, ProviderKnownRefund> {
	const known = new Map<string, ProviderKnownRefund>();
	// A refund acknowledged as unshown is left out until it books more than was acknowledged (Moyasar's
	// refund amount on one payment ID is cumulative).
	for (const entry of Object.values(ledger.entries))
		if (entry.kind === "refunded" && !acknowledgementCovers(entry)) {
			const view = refundView(entry);
			known.set(entry.id, { state: view.state, amountMinor: view.amountMinor });
		}
	return known;
}

// Computed on the ledger the write's own reducer produces, so a sibling the write freezes counts at its
// floor. Facts the reducer refuses commit nothing, and no cap applies.
function committedMoney(
	provider: ReducerProvider,
	row: OrderRecord,
	facts: readonly OrderFact[],
): Pick<PassCoverage, "capturedMinor" | "booked" | "captures"> {
	let ledger: Ledger;
	try {
		const reduced = projectFacts(row, provider, facts);
		const written = reduced.patch?.appliedOperations;
		ledger = readLedger(typeof written === "string" ? written : row.appliedOperations);
	} catch {
		return {};
	}
	let capturedMinor = 0;
	const booked = new Map<string, number>();
	const captures = new Map<string, number>();
	for (const entry of Object.values(ledger.entries)) {
		if (entry.kind === "captured") {
			capturedMinor += bookedCaptureMinor(entry);
			captures.set(entry.id, bookedCaptureMinor(entry));
		}
		if (entry.kind === "refunded") {
			const settled = settledMinor(refundView(entry));
			if (settled > 0) booked.set(entry.id, settled);
		}
	}
	return { capturedMinor, booked, captures };
}

interface RefundRead {
	operation: PaymentMoneyOperation;
	// `routing` was read before the pass planned, so it never covers a required ID.
	source: "detail" | "lookup" | "routing";
	request?: RefundRequest;
}

async function applyRefundReads(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: PaymentProvider,
	where: OrderWhere,
	order: OrderRecord,
	reads: readonly PaymentMoneyOperation[],
	plan: EvidencePlan,
): Promise<void> {
	const logger = ctx.context.logger;
	const checked: PaymentMoneyOperation[] = [];
	for (const operation of reads) {
		try {
			if (operation.kind !== "refunded")
				throw new Error(
					"gcc-payments: the routing read returned an operation that is not a refund",
				);
			validOperation(order, operation);
			checked.push(operation);
		} catch (error) {
			logger.warn(
				`gcc-payments: ${provider.id} refund ${String(operation.id)} read while routing is ignored: ${errorMessage(error)}`,
			);
		}
	}
	if (checked.length === 0) return;
	try {
		await applyOrderFacts(ctx, engine, provider, where, (row) => {
			if (row.providerOrderId !== order.providerOrderId)
				throw new Error("gcc-payments: order follows another provider order");
			return { facts: checked.map((operation) => operationFact(row, operation)), plan };
		});
	} catch (error) {
		if (isDiscrepancy(error)) {
			await commitBlock(
				ctx,
				{ engine, provider },
				where,
				error,
				observationEvidence(
					undefined,
					checked.map((operation) => ({ operation, source: "detail" as const })),
				),
				plan,
			);
			return;
		}
		logger.warn(
			`gcc-payments: ${provider.id} refunds read while routing could not be booked: ${errorMessage(error)}`,
		);
	}
}

function ledgerAfter(
	provider: ReducerProvider,
	order: OrderRecord,
	remote: PaymentOrderState,
): Ledger {
	const ledger = cloneLedger(readLedger(order.appliedOperations));
	for (const operation of remote.operations ?? []) {
		if (operation.kind !== "refunded") continue;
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

const READ_FAILURES = new WeakSet<object>();

// An untyped read failure (a `TypeError` from `fetch`) is a transport failure a retry may fix, so the
// admin route answers 502.
function markReadFailure(error: unknown): unknown {
	if (
		typeof error === "object" &&
		error !== null &&
		!(error instanceof PaymentProviderError) &&
		!(error instanceof PaymentPluginError) &&
		!isDiscrepancy(error)
	)
		READ_FAILURES.add(error);
	return error;
}

export function isProviderReadFailure(error: unknown): boolean {
	return typeof error === "object" && error !== null && READ_FAILURES.has(error);
}

interface DiscrepantRead {
	refundId: string;
	error: Error;
	orderWide?: true;
	evidence?: DiscrepancyEvidence;
}

interface RefundReads {
	reads: RefundRead[];
	failures: unknown[];
	unread: string[];
	discrepancies: DiscrepantRead[];
	observed: PaymentOrderState[];
	unobserved: boolean;
	unusable: string[];
}

// Later passes read the rest in rotation. Nothing is decided from a read that was not made.
export const MAX_HELD_REFUND_READS = 50;

const heldRotation = new Map<string, number>();
const HELD_ROTATION_ORDERS = 1000;

// A process with no stored position starts at a random ID: a fixed start would read the same window
// on every fresh (serverless) process and never reach the rest.
function heldReadsThisPass(order: string, ids: readonly string[]): string[] {
	const unique = [...new Set(ids)].sort();
	if (unique.length <= MAX_HELD_REFUND_READS) return unique;
	const start =
		(heldRotation.get(order) ?? Math.floor(Math.random() * unique.length)) % unique.length;
	heldRotation.delete(order);
	heldRotation.set(order, start + MAX_HELD_REFUND_READS);
	if (heldRotation.size > HELD_ROTATION_ORDERS) {
		const [oldest] = heldRotation.keys();
		if (oldest !== undefined) heldRotation.delete(oldest);
	}
	return Array.from(
		{ length: MAX_HELD_REFUND_READS },
		(_, index) => unique[(start + index) % unique.length] as string,
	);
}

// A list entry may be stale or lagging, so named, held, required and open refunds are read on their
// own. Failed reads of named refunds are returned: the caller applies what was read first, then fails.
async function readRefunds(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	order: OrderRecord,
	remote: PaymentOrderState,
	named: readonly string[],
	preread: readonly PaymentMoneyOperation[],
): Promise<RefundReads> {
	const logger = ctx.context.logger;
	const ledger = ledgerAfter(provider, order, remote);
	const open = Object.values(ledger.entries).filter(
		(entry): entry is RefundEntry => entry.kind === "refunded" && hasOpenMoney(refundView(entry)),
	);
	const required = readLedger(order.appliedOperations).discrepancy?.refundIds ?? [];
	const scheduled = new Set([...named, ...required, ...open.map((entry) => entry.id)]);
	const held = heldReadsThisPass(
		`${provider.id}:${order.id}`,
		awaitingCommands(order.moneyCommands)
			.flatMap((entry) =>
				entry.awaiting.operation === "refund" ? heldRefundIds(entry.awaiting) : [],
			)
			.filter((id) => !scheduled.has(id)),
	);
	const toFetch = new Set([...named, ...required, ...held, ...open.map((entry) => entry.id)]);
	const result: RefundReads = {
		reads: [],
		failures: [],
		unread: [],
		discrepancies: [],
		observed: [],
		unobserved: false,
		unusable: [],
	};
	const warn = (what: string, error: unknown) =>
		logger.warn(`gcc-payments: ${provider.id} ${what} could not be read: ${errorMessage(error)}`);
	// A caller's own read comes first: a later read joins it (a success outranks a lagging pending copy).
	for (const operation of preread) {
		try {
			if (operation.kind !== "refunded")
				throw new Error(
					"gcc-payments: the routing read returned an operation that is not a refund",
				);
			validOperation(order, operation);
			// Booked, but never coverage: it was read before the pass planned.
			result.reads.push({ operation, source: "routing" });
		} catch (error) {
			warn(`refund ${String(operation.id)} read while routing`, error);
			result.unusable.push(String(operation.id));
		}
	}
	const observeDetail = (refundId: string, seen: PaymentOrderState | undefined) => {
		if (seen === undefined) return undefined;
		const checked = checkObservation(
			ctx,
			provider,
			{ providerOrderId: remote.providerOrderId },
			order,
			order.currency,
			seen,
		);
		if (checked.snapshot) result.observed.push(checked.snapshot);
		else if (checked.discrepancy)
			// The order is rejected, not the refund: the block keeps the IDs the order's money names, never the
			// ID this read asked for, which may not exist.
			result.discrepancies.push({
				refundId,
				error: checked.discrepancy,
				orderWide: true,
				...(checked.evidence ? { evidence: checked.evidence } : {}),
			});
		else result.unobserved = true;
		return checked;
	};
	if (provider.fetchRefund)
		for (const refundId of toFetch) {
			try {
				const detail = await fetchRefund(ctx, provider, order, remote, refundId);
				// A detail derived from an order that fails the checkout identity check is not this order's money.
				if (observeDetail(refundId, detail.order)?.foreign)
					throw foreignRead(
						new Error(
							`gcc-payments: ${provider.id} answered refund ${refundId} with an order that is not this order's checkout`,
						),
					);
				result.reads.push({ operation: detail.operation, source: "detail" });
			} catch (error) {
				warn(`refund ${refundId}`, error);
				observeDetail(refundId, observedOrderOf(error));
				// An order-wide discrepancy blocks the pass without making this refund ID required.
				if (isDiscrepancy(error))
					result.discrepancies.push({
						refundId,
						error,
						...(discrepancyAbout(error, refundId) ? {} : { orderWide: true as const }),
					});
				else if (named.includes(refundId)) result.failures.push(error);
				// A not-found answer is a complete read. Only the adapter's typed signal counts, never an HTTP status.
				else if (!isRefundNotFound(error)) result.unread.push(refundId);
			}
		}
	for (const entry of open) {
		const looked = await lookupOpenRefund(ctx, provider, order, remote.providerOrderId, entry);
		if (looked.observed) result.observed.push(looked.observed);
		if (looked.discrepancy)
			result.discrepancies.push({
				refundId: entry.id,
				error: looked.discrepancy,
				...(looked.evidence ? { evidence: looked.evidence } : {}),
			});
		if (looked.read) result.reads.push(looked.read);
		// A search that returned no usable observation keeps discovery due: it may have seen a sibling.
		if (looked.searched && !looked.observed) result.unobserved = true;
	}
	return result;
}

function fetchRefund(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	order: OrderRecord,
	remote: PaymentOrderState,
	refundId: string,
): Promise<{ operation: PaymentMoneyOperation; order?: PaymentOrderState }> {
	return readRefundDetail(ctx, provider, order, remote.providerOrderId, refundId);
}

const FOREIGN_READS = new WeakSet<object>();
const MONEY_UNDER_ANOTHER_ID = new WeakSet<object>();

export function isForeignRefundRead(error: unknown): boolean {
	return (
		(typeof error === "object" && error !== null && FOREIGN_READS.has(error)) ||
		isIdentityRefusal(error)
	);
}

function foreignRead<E extends Error>(error: E): E {
	FOREIGN_READS.add(error);
	return error;
}

// An answer under another ID that shows live money may be the same refund under an alias.
export function refundReadShowsNoMoney(error: unknown): boolean {
	if (isRefundNotFound(error)) return true;
	return (
		isForeignRefundRead(error) &&
		!(typeof error === "object" && error !== null && MONEY_UNDER_ANOTHER_ID.has(error))
	);
}

export async function readRefundDetail(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	order: OrderRecord,
	providerOrderId: string,
	refundId: string,
): Promise<{ operation: PaymentMoneyOperation; order?: PaymentOrderState }> {
	if (!provider.fetchRefund) throw new Error("gcc-payments: the provider cannot read refunds");
	const { order: seen, ...operation } = await provider.fetchRefund(providerOrderId, refundId, {
		logger: ctx.context.logger,
	});
	// Only identity mismatches are foreign. A malformed answer for the right refund is unreadable.
	const anotherId = operation.kind !== "refunded" || operation.id !== refundId;
	const identity = anotherId
		? `gcc-payments: fetchRefund returned another operation for ${refundId}`
		: seen !== undefined && seen.providerOrderId !== providerOrderId
			? `gcc-payments: fetchRefund for ${refundId} answered with another provider order`
			: operation.currency !== order.currency
				? `gcc-payments: fetchRefund for ${refundId} answered in ${String(operation.currency)}, not ${order.currency}`
				: undefined;
	let problem: unknown = identity === undefined ? undefined : new Error(identity);
	if (problem === undefined)
		try {
			validOperation(order, operation);
		} catch (error) {
			problem = error;
		}
	if (problem !== undefined) {
		const failure =
			seen === undefined || seen.providerOrderId !== providerOrderId
				? problem instanceof Error
					? problem
					: new Error(String(problem))
				: new PaymentProviderError(provider.id, errorMessage(problem), {
						cause: problem,
						order: seen,
					});
		if (identity === undefined) throw failure;
		if (
			anotherId &&
			typeof operation.amountMinor === "number" &&
			operation.amountMinor > 0 &&
			operation.state !== "failed"
		)
			MONEY_UNDER_ANOTHER_ID.add(failure);
		throw foreignRead(failure);
	}
	return { operation, ...(seen !== undefined ? { order: seen } : {}) };
}

// Time never settles an `unknown` or `pending` refund. `absent` is not proof of failure: a request
// whose response was lost can still land.
async function lookupOpenRefund(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	order: OrderRecord,
	providerOrderId: string,
	entry: RefundEntry,
): Promise<{
	read?: RefundRead;
	discrepancy?: Error;
	evidence?: DiscrepancyEvidence;
	observed?: PaymentOrderState;
	searched?: true;
}> {
	const view = refundView(entry);
	const stays = (why: string, observed?: PaymentOrderState) => {
		ctx.context.logger.info(
			`gcc-payments: ${provider.id} refund ${entry.id} on order ${order.id} stays ${view.remainderMinor > 0 ? "partly unsettled" : view.state} and reserved (${why})`,
		);
		return observed ? { observed } : {};
	};
	const request = entry.request;
	if (!request)
		return stays(
			request === null
				? "two commands were reported for it; only a provider report of its outcome can settle it"
				: "no recorded request identity; only a provider report of its outcome can settle it",
		);
	if (!provider.findRefund) return stays("the provider cannot look refunds up by identity");
	const outcome = await findRefundByIdentity(
		ctx,
		provider,
		{
			providerOrderId,
			requestKey: request.key,
			reference: request.reference,
			amountMinor: view.requestedMinor,
			currency: order.currency,
		},
		order,
	);
	const observed = outcome.snapshot;
	const operation =
		outcome.kind === "found"
			? outcome.operations.find((candidate) => candidate.id === entry.id)
			: undefined;
	// A lookup proves no more than a merchant-reference attribution did, so the attribution is derived again.
	const read: RefundRead | undefined = operation
		? request.inferred
			? { operation, source: "lookup" }
			: {
					operation,
					source: "lookup",
					request: {
						key: request.key,
						...(request.reference !== undefined ? { reference: request.reference } : {}),
					},
				}
		: undefined;
	if (outcome.discrepancy)
		return {
			discrepancy: outcome.discrepancy,
			evidence: joinEvidence(outcome.evidence ?? {}, {
				incompleteRead: { generation: randomUUID() },
			}),
			...(read ? { read } : {}),
			...(observed ? { observed } : {}),
			searched: true,
		};
	if (read) return { read, ...(observed ? { observed } : {}), searched: true };
	return {
		...stays(outcome.kind === "inconclusive" ? outcome.reason : outcome.kind, observed),
		searched: true,
	};
}

// A failed delivery stays owed with a due time, so the sweeper retries it.
export async function deliverCallbacksQuietly(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	order: Pick<OrderRecord, "id" | "orderReferenceId">,
): Promise<DeliveryOutcome | "error"> {
	try {
		return await deliverOwedCallbacks(ctx, engine, orderById(order.id));
	} catch (error) {
		ctx.context.logger.error(
			`gcc-payments: callback delivery for order ${order.id} failed and stays owed: ${errorMessage(error)}`,
		);
		return "error";
	}
}
