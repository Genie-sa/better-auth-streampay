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
import { type DeliveryOutcome, deliverOwedCallbacks } from "./callbacks";
import { checkoutRequestKey } from "./command-input";
import { type EvidencePlan, type EvidenceWriter, ledgerPlan, openEvidence } from "./commit";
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
import { checkObservation, projectFacts } from "./observation";
import type { IncompleteReport } from "./order";
import {
	type DiscoveryOptions,
	type OrderFact,
	type OrderRecord,
	orderById,
	type ReducerProvider,
} from "./order";
import { findRefundByIdentity } from "./refund-command";
import { snapshotFacts, snapshotGap, snapshotIncomplete } from "./snapshot";
import { isDiscrepancy, keyObserved, operationFact, validOperation } from "./validate";

export { snapshotFacts } from "./snapshot";

// Provider `raw` objects are never stored: they echo bearer-token return URLs, card tokens and 3-D Secure links.
function supportSummary(remote: PaymentOrderState): string {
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
		observedAt: new Date().toISOString(),
	});
}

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
	refundIds?: readonly string[];
	refundReads?: readonly PaymentMoneyOperation[];
	adopt?: boolean;
	remote?: { snapshot: PaymentOrderState; plan: EvidencePlan };
	resolveDiscrepancy?: { generation: string; reason: string; actor: string; id: string };
}

interface ReconcileResult {
	order: OrderRecord;
	remote: PaymentOrderState;
	changed: boolean;
	verdict?: PassVerdict & { complete: boolean; gap?: string };
	gap?: string;
	limit?: string;
	partial?: string;
	partialKind?: PaymentIncompleteKind;
	partialKinds?: readonly PaymentIncompleteKind[];
	scope?: string;
	disqualified?: string;
}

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
	if (!replan || options.resolveDiscrepancy) return pass;
	const { replan: _again, ...again } = await reconcilePass(
		ctx,
		engine,
		provider,
		pass.order,
		providerOrderId,
		options,
		pass,
	);
	return again;
}

interface PassReads {
	gap?: string;
	limit?: string;
	partial?: string;
	partialKind?: PaymentIncompleteKind;
	partialKinds?: readonly PaymentIncompleteKind[];
	scope?: string;
	disqualified?: string;
}

function joinReasons(...reasons: ReadonlyArray<string | undefined>): string | undefined {
	const unique = [...new Set(reasons.filter((why): why is string => why !== undefined))];
	return unique.length > 0 ? unique.join("; ") : undefined;
}

export function judgePassReads(
	remote: PaymentOrderState,
	secondary: readonly PaymentOrderState[],
	prior: PassReads = {},
): PassReads & { complete: boolean; bounded: boolean } {
	const reads = [remote, ...secondary];
	const gap = joinReasons(prior.gap, ...reads.map(snapshotGap));
	const limit = joinReasons(
		prior.limit,
		...reads
			.filter((seen) => incompleteKindOf(seen) === "limit")
			.map((seen) => snapshotIncomplete(seen)),
	);
	const partial = joinReasons(prior.partial, snapshotIncomplete(remote));
	const partialKind = strongestIncompleteKind(prior.partialKind, incompleteKindOf(remote));
	const kinds = new Set<PaymentIncompleteKind>([
		...(prior.partialKinds ?? []),
		...incompleteKindsOf(remote),
	]);
	const partialKinds = (["gap", "limit", "scope"] as const).filter((kind) => kinds.has(kind));
	const scope = joinReasons(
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
	const logger = ctx.context.logger;
	const where = orderById(order.id);
	const plannedLedger = readLedger(order.appliedOperations);
	const planned = plannedLedger.discrepancy;
	const plannedDiscovery = plannedLedger.incompleteRead;
	const given = options.remote;
	const writer = openEvidence(
		ctx,
		{ engine, provider },
		where,
		given?.plan ?? ledgerPlan(plannedLedger),
	);
	const startedAt = Date.now();
	let remote: PaymentOrderState;
	try {
		remote =
			given?.snapshot ??
			(await provider.fetchOrder(providerOrderId, {
				logger,
				knownRefunds: knownRefunds(plannedLedger),
				...(planned?.captures && Object.keys(planned.captures).length > 0
					? { disputedCaptures: new Set(Object.keys(planned.captures)) }
					: {}),
			}));
	} catch (error) {
		if (isDiscrepancy(error)) await writer.block(error, discrepancyIds(error));
		const attached = observedOrderOf(error);
		if (attached !== undefined && given === undefined && order.providerOrderId === providerOrderId)
			await writer.apply(attached);
		if (options.refundReads?.length && order.providerOrderId === providerOrderId)
			await applyRefundReads(ctx, provider, writer, order, options.refundReads);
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
	const incompleteRead: IncompleteReport | undefined =
		incompleteWhy || unobserved || observed.some((seen) => snapshotIncomplete(seen) !== undefined)
			? { generation: randomUUID() }
			: undefined;
	const evidence: DiscrepancyEvidence = joinEvidence(
		{ capturePlan: writer.plan.captures },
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
	const {
		complete: readsComplete,
		bounded: readsBounded,
		...passReads
	} = judgePassReads(remote, observed, prior);
	const { gap, limit, scope } = passReads;
	const consistent =
		given === undefined && failures.length === 0 && discrepancies.length === 0 && gap === undefined;
	const complete = consistent && readsComplete;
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
	const bounded = consistent && readsBounded;
	const lift = options.resolveDiscrepancy;
	const liftable = lift !== undefined && (complete || bounded);
	// Only the provider's own record of a refund covers a required ID: a lookup may answer from a lagging list.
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
	let verdict: ReconcileResult["verdict"] = planned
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
	const applied = await writer.guard(
		() =>
			writer.commit(
				(row) => {
					if (row.providerOrderId && row.providerOrderId !== providerOrderId)
						throw new Error("gcc-payments: order follows another provider order");
					// Judged against the row the write commits, so a decision corrected after planning is the one it carries.
					const standing = readLedger(row.appliedOperations).discrepancy;
					const answering =
						(complete || liftable) &&
						planned !== undefined &&
						standing?.generation === planned.generation
							? standing
							: undefined;
					const facts: OrderFact[] = [
						...snapshotFacts(
							row,
							remote,
							given === undefined ? { planned: plannedLedger, complete: whole } : {},
						),
						...reads.map((read) => operationFact(row, read.operation, { request: read.request })),
						...observed.flatMap((seen) => snapshotFacts(row, seen)),
					];
					const pass: PassCoverage = answering
						? {
								...coverage,
								...committedMoney(provider, row, facts),
								observedCaptures: observedCapturesOf(facts),
							}
						: coverage;
					const judged = answering ? passVerdict(answering, pass) : undefined;
					if (judged) verdict = { complete: complete || bounded, ...judged };
					const covered = judged !== undefined && complete && verdictCovers(judged);
					const lifted =
						judged !== undefined &&
						liftable &&
						lift.generation === answering?.generation &&
						judged.unread.length === 0;
					const block = reported ? { block: { error: reported.error, evidence } } : {};
					const lowered = whole ? loweredCaptures(row, remote, facts) : undefined;
					const base = {
						...discovery,
						...(lowered && lowered.size > 0 ? { loweredCaptures: lowered } : {}),
					};
					if (!answering || !(covered || lifted)) return { facts, options: base, whole, ...block };
					const retained = retainedRequestFacts(answering, pass);
					return {
						whole,
						facts: [
							...facts,
							...retained.operations.map((operation) => retainedFact(row, operation)),
							...retained.finals.map((final) => ({ kind: "finalSettled" as const, ...final })),
						],
						options: {
							...base,
							clearsDiscrepancy: answering.generation,
							coveredCaptures: whole
								? new Set(
										Object.keys(answering.captures ?? {}).filter(
											(id) => !(judged.captures ?? []).includes(id),
										),
									)
								: new Set<string>(),
							...(lifted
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
					// Stored only alongside a real change: storing it on every read turns idle refreshes into contending writes.
					...(reduced.patch ? { providerSummary: supportSummary(remote) } : {}),
				}),
			),
		evidence,
	);
	if (reported) throw reported.error;
	const [failure] = failures;
	if (failure !== undefined) throw markReadFailure(failure);
	const standing = readLedger(applied.order.appliedOperations).discrepancy;
	const raisedMeanwhile =
		readLedger(applied.previous.appliedOperations).discrepancy?.generation !== planned?.generation;
	return {
		order: applied.order,
		remote,
		changed: applied.changed,
		...(verdict ? { verdict } : {}),
		...passReads,
		...(disqualified !== undefined ? { disqualified } : {}),
		replan:
			complete &&
			standing !== undefined &&
			standing.generation !== planned?.generation &&
			raisedMeanwhile &&
			prior === undefined,
	};
}

function observedCapturesOf(facts: readonly OrderFact[]): Map<string, Set<number>> {
	const observed = new Map<string, Set<number>>();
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

function knownRefunds(ledger: Ledger): Map<string, ProviderKnownRefund> {
	const known = new Map<string, ProviderKnownRefund>();
	// An acknowledged unshown refund stays out until it books more (Moyasar refund amounts are cumulative).
	for (const entry of Object.values(ledger.entries))
		if (entry.kind === "refunded" && !acknowledgementCovers(entry)) {
			const view = refundView(entry);
			known.set(entry.id, { state: view.state, amountMinor: view.amountMinor });
		}
	return known;
}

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
	source: "detail" | "lookup" | "routing";
	request?: RefundRequest;
}

function validRoutingRead(order: OrderRecord, operation: PaymentMoneyOperation): void {
	if (operation.kind !== "refunded")
		throw new Error("gcc-payments: the routing read returned an operation that is not a refund");
	validOperation(order, operation);
}

async function applyRefundReads(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	writer: EvidenceWriter,
	order: OrderRecord,
	reads: readonly PaymentMoneyOperation[],
): Promise<void> {
	const logger = ctx.context.logger;
	const checked: PaymentMoneyOperation[] = [];
	for (const operation of reads) {
		try {
			validRoutingRead(order, operation);
			checked.push(operation);
		} catch (error) {
			logger.warn(
				`gcc-payments: ${provider.id} refund ${String(operation.id)} read while routing is ignored: ${errorMessage(error)}`,
			);
		}
	}
	if (checked.length === 0) return;
	try {
		await writer.commit((row) => {
			if (row.providerOrderId !== order.providerOrderId)
				throw new Error("gcc-payments: order follows another provider order");
			return { facts: checked.map((operation) => operationFact(row, operation)) };
		});
	} catch (error) {
		if (isDiscrepancy(error)) {
			await writer.block(
				error,
				observationEvidence(
					undefined,
					checked.map((operation) => ({ operation, source: "detail" as const })),
				),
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

export const MAX_HELD_REFUND_READS = 50;

const heldRotation = new Map<string, number>();
const HELD_ROTATION_ORDERS = 1000;

// A random start: a fixed one would read the same window on every fresh (serverless) process.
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
	for (const operation of preread) {
		try {
			validRoutingRead(order, operation);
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
				const detail = await readRefundDetail(
					ctx,
					provider,
					order,
					remote.providerOrderId,
					refundId,
				);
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
				if (isDiscrepancy(error))
					result.discrepancies.push({
						refundId,
						error,
						...(discrepancyAbout(error, refundId) ? {} : { orderWide: true as const }),
					});
				else if (named.includes(refundId)) result.failures.push(error);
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
		if (looked.searched && !looked.observed) result.unobserved = true;
	}
	return result;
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

// `absent` is not proof of failure: a request whose response was lost can still land.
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
	const read: RefundRead | undefined = operation
		? {
				operation,
				source: "lookup",
				...(request.inferred
					? {}
					: {
							request: {
								key: request.key,
								...(request.reference !== undefined ? { reference: request.reference } : {}),
							},
						}),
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
