import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import {
	discrepancyAbout,
	discrepancyIds,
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
	captureRevisions,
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
	captureRevision,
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
import { findRefundByIdentity } from "./money-command";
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
import { snapshotFacts, snapshotGap, snapshotIncomplete } from "./snapshot";
import { isDiscrepancy, keyObserved, operationFact, validOperation } from "./validate";

export { snapshotFacts } from "./snapshot";
export { operationFact } from "./validate";

/**
 * The support data kept from a provider snapshot: an allowlist of fields from the normalized
 * state. Provider `raw` objects are never stored: they echo return URLs (with their bearer token),
 * hosted-page links, card tokens and 3-D Secure URLs.
 */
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
	/** The row the write was computed on (the latest stored row when nothing changed). */
	previous: OrderRecord;
	changed: boolean;
	status: string;
}

export type { DiscrepancyEvidence } from "./discrepancy";

/** What a reconciliation's write records from one row: its facts, and the block and marker options. */
export interface FactsPlan {
	facts: readonly OrderFact[];
	options?: Pick<
		ReduceOptions,
		"clearsDiscrepancy" | "resolution" | "coveredCaptures" | "loweredCaptures"
	> &
		DiscoveryOptions;
	/**
	 * The plan the read planned against (round 22, engine blocker 2: `CaptureEntry.revision`), captured
	 * before its provider I/O. Round 23: checked by the one guarded commit (`commitEvidence`) on every
	 * retry: a captured fact, a typed capture conflict, a confirmation or a lowering for a capture whose
	 * revision on the committing row moved on since is dropped, whether or not the order is blocked now,
	 * and the next read replans. Required (round 24): every write here consumes provider evidence.
	 */
	plan: EvidencePlan;
	/**
	 * Every read of the call was whole (round 23, engine blockers 6 and 8: `EvidenceInput.whole`): only
	 * then may the write confirm or lower a disputed capture.
	 */
	whole?: boolean;
	/**
	 * A discrepancy the pass already knows before it writes (round 16, engine item 7): its block is
	 * raised in this same guarded write, so a release the facts make is never committed without it.
	 * Its in-currency proven captures book in the same write (round 23, engine important 10).
	 */
	block?: { error: Error; evidence: DiscrepancyEvidence };
}

/**
 * The one write path for verified facts, through the one guarded commit (`commitEvidence`, round 23).
 * Balances, ledger, refund states, status and the callbacks they owe land in a single version-guarded
 * update, recomputed from the latest row on every retry. `plan` runs on that row: whether the write
 * clears a discrepancy block (P8) is decided against the block and decisions it holds, never against
 * an earlier copy (round 12 B7).
 */
export async function applyOrderFacts(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	where: OrderWhere,
	plan: (order: OrderRecord) => FactsPlan,
	/** Extra fields for the same write, computed from the row and what the facts did to it. */
	extra?: (order: OrderRecord, reduced: ReduceResult) => Record<string, unknown>,
): Promise<ApplyFactsResult> {
	let changed = false;
	let status = "";
	const result = await mutateOrder<OrderRecord>(ctx, where, (stored) => {
		const { facts, options, block, plan: planned, whole } = plan(stored);
		// A block the pass already knows is raised before its facts are reduced (round 21, engine
		// blocker 4 and important 1): every capture range it carries caps the captures this same write
		// books, and its callbacks are computed against them. Capture evidence read under an older
		// capture revision than the committing row's is dropped (round 22, engine blocker 2; round 23:
		// confirmations and lowerings too, on every path).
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

/**
 * `facts` without the captured facts a read collected under an older capture revision than `row`
 * books (round 22, engine blocker 2: `FactsPlan.capturePlan`), each drop logged.
 */
export function withoutStaleCaptures(
	provider: ReducerProvider,
	row: OrderRecord,
	facts: readonly OrderFact[],
	plan: ReadonlyMap<string, number>,
	logger: { warn: (msg: string) => void },
): readonly OrderFact[] {
	const ledger = readLedger(row.appliedOperations);
	return facts.filter((fact) => {
		if (fact.kind !== "captured") return true;
		const current = captureRevision(
			ledger.entries[ledgerKey(provider, { kind: "captured", id: fact.id })],
		);
		if ((plan.get(fact.id) ?? 0) === current) return true;
		// Distinct from the evidence commit's drop (`commitEvidence`, live run N15-1).
		logger.warn(
			`gcc-payments: reconciliation pass for order ${row.id} dropped capture ${fact.id}'s report of ${fact.amountMinor} minor units before applying it: the capture changed after this pass started (a confirmation, a decision or a dispute change), and the next read replans`,
		);
		return false;
	});
}

/** The capture revisions `ledger` books, by capture ID (`FactsPlan.capturePlan`, `EvidencePlan`). */
export function capturePlanOf(ledger: Ledger): Map<string, number> {
	return captureRevisions(ledger);
}

/**
 * Whether a provider order is the order's checkout: the one it follows, or, while the create
 * response is still in flight, one adopted on the exact request key the engine sent. A match on
 * reference, amount or currency alone could be anyone's checkout.
 */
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
	/**
	 * Refunds a trigger named: each is read with `fetchRefund` whatever the snapshot shows. A failed
	 * read fails the call after everything else read was applied, so a webhook is retried.
	 */
	refundIds?: readonly string[];
	/**
	 * Refunds the caller already read on their own for this provider order (round 15: the refund a
	 * webhook's routing read established, `PaymentWebhookTarget.refund`). Each is checked like a
	 * `fetchRefund` answer (a refund, of the order's currency) and applied with the pass's reads, so a
	 * lagging later read never erases it. One that fails the checks is ignored with a warning.
	 */
	refundReads?: readonly PaymentMoneyOperation[];
	/** Adopt this provider order on a row that has none yet (a webhook beat the create response). */
	adopt?: boolean;
	/**
	 * Snapshot already fetched by the caller, with the plan the caller captured before that fetch
	 * (round 24, engine blocker 2: never a plan of a row written after the read). Its facts are applied,
	 * but it never clears a discrepancy block (P8): the engine cannot tell which block it was read
	 * against.
	 */
	remote?: { snapshot: PaymentOrderState; plan: EvidencePlan };
	/**
	 * An operator lifts the block of this generation (`resolve-discrepancy`, rounds 12 and 13): the
	 * pass's write clears it although its reads fall short of the retained or unexplained money,
	 * provided everything else a clearing pass needs holds (it planned against that generation, its
	 * snapshot is its own and complete, no read failed or threw, it read every required ID, and the
	 * reducer accepts its write). The write books what the pass read, keeps every open request the
	 * block retained, applies the operator decisions it holds, and appends the audit
	 * (`DiscrepancyResolution`) under `id`, naming `actor`. Generation-scoped: a pass that meets
	 * another generation does not plan again, so a replacement block is left to its own pass.
	 */
	resolveDiscrepancy?: { generation: string; reason: string; actor: string; id: string };
}

export interface ReconcileResult {
	order: OrderRecord;
	remote: PaymentOrderState;
	changed: boolean;
	/**
	 * How the pass stood against the block it planned against, when it planned against one: whether
	 * it was complete, and the IDs it could not read or did not cover. For the operator exit's answer.
	 */
	verdict?: PassVerdict & { complete: boolean; gap?: string };
	/**
	 * Why a read of this pass (its snapshot, or an order a refund lookup or a refund's own read
	 * returned) reports that money may be missing from what it lists (`snapshotGap`, round 15), or
	 * undefined. A refund re-send is not dispatched against such a pass, an operator's lift is
	 * refused, and nothing clears by ordinary proof.
	 */
	gap?: string;
	/**
	 * Why a read of this pass stopped at the adapter's documented bound (`incompleteKind: "limit"`),
	 * or undefined (round 16, engine item 2). An operator may lift a block on such a pass (audited as
	 * `partialRead`), but no refund is re-sent unattended against it.
	 */
	limit?: string;
	/**
	 * Why the pass's own snapshot is incomplete, of any kind, or undefined. Only a complete snapshot
	 * verifies a balance for an unattended re-send (round 16, engine item 2).
	 */
	partial?: string;
	/** The kind of the pass's own snapshot's incompleteness, when it is incomplete. */
	partialKind?: PaymentIncompleteKind;
	/** Every kind the pass's own snapshot's incompleteness contributes (round 18). */
	partialKinds?: readonly PaymentIncompleteKind[];
	/** Why secondary reads covered only part of the order (`PassReads.scope`, round 18). */
	scope?: string;
	/**
	 * Why a read of the call was not whole although it may be complete (`PassReads.disqualified`, round
	 * 23): a scheduled read failed, an attachment was unusable or rejected, or a read raised a marker.
	 */
	disqualified?: string;
}

/**
 * Re-reads the provider with the secret key and applies what it says. Every path that learns
 * about an order (webhook trigger, return redirect, order refresh, admin reconcile, sweeper)
 * goes through here, so the same native operation is recorded once whichever arrives first. The
 * same write settles the money commands and operator holds the ledger now proves. Refund reads run
 * independently (P-H): whatever was verified is applied, and a failed read of a refund a trigger
 * named then fails the call so the trigger is retried.
 *
 * Discrepancy lifecycle (P8). A read whose money does not add up, or an adapter read that throws a
 * typed discrepancy (`PaymentProviderError.discrepancy`), raises a block with a new generation and
 * the native IDs of every refund and void the rejected observation saw, including refunds whose own
 * read threw and the IDs a typed error names, with the money each refund showed and where
 * (`observationEvidence`). The pass plans its reads from the row it was given: every refund the
 * block on that row requires is read on its own. Its write clears the block only when the plan
 * carried the block's generation, the pass's own reads account for the money retained for every
 * required ID (`coversDiscrepancy`: an identity lookup or a readable record of nothing is not
 * enough), nothing it read was incomplete, failed for a named refund or threw a discrepancy, the
 * snapshot is the pass's own, and the guarded write still finds that generation. A clean pass that
 * meets a block it did not plan for (a row loaded before the block, or a newer raise) leaves it
 * standing and plans once more from the stored row.
 *
 * Incomplete discovery. A snapshot the adapter marked incomplete leaves a marker on the ledger
 * (`Ledger.incompleteRead`), which keeps the order scheduled, even when the read changed no money.
 * The first complete pass planned against the marker confirms it, and a complete pass planned
 * against it, with that confirmation on its plan, whose read started at least `DISCOVERY_CONFIRM_MS`
 * later clears it (round 11 I1, round 12 B2): one recovered list may still lag. A provider with no freshness guarantee for its lists can still miss a refund past that
 * window; a webhook naming the refund, or a manual refresh, then brings it in.
 *
 * Unexplained money (round 13). A snapshot's totals beyond the operations it lists go through
 * `snapshotFacts` as an `unexplained` fact: the write raises the block's unexplained-money hold
 * (`Discrepancy.unexplained`). No pass clears it on its own (round 14): a pass that covers every
 * required refund and void drops those requirements and leaves the block standing on its unexplained
 * money until an operator lifts it. A rejected read's unexplained money and a typed error's
 * `unexplained` raise it in the block's write. The block's write also records the incomplete-discovery
 * marker when the rejected snapshot was incomplete (round 13 B2).
 *
 * Lookup observations (rounds 13 and 14). A refund lookup this pass runs may return the order it
 * searched; its facts land in the pass's write. A lookup that returns no usable order, whatever it
 * matched, leaves the incomplete-discovery marker, so the sweeper looks for siblings it may have seen;
 * one whose order does not add up raises the block with that order's evidence and the marker. The
 * pass gives `fetchOrder` the refunds its ledger records (`ProviderContext.knownRefunds`), so an
 * adapter with a read budget makes progress across passes.
 *
 * Operator exit. With `resolveDiscrepancy`, a pass that meets every clearing condition except the
 * money's coverage lifts the block it planned against and records the audit entry; the admin route
 * answers from the stored audit and `verdict`. It never plans a second time. No read of the pass may
 * report a gap (`snapshotGap`, round 15: its snapshot, or an order a refund lookup returned, saw signs
 * of money it does not list); a lookup's routine partial scope does not count. A snapshot bounded by
 * the adapter's read limit (`incompleteKind: "limit"`) may still be lifted on, and the audit records
 * it (`partialRead`); it never clears a block by ordinary proof.
 *
 * A failure of the provider read itself that the adapter did not type (a `TypeError` from `fetch`)
 * is marked as a provider read failure (`isProviderReadFailure`), so the admin route answers it as
 * a gateway error (502), not an engine failure (round 11 N2). An order the failed read attached
 * (`PaymentProviderError.order`, round 15) is applied first, as any observation is.
 */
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
	// A generation-scoped operator call stops on a mismatch (round 13 I5): the replacement block is
	// left to its own pass, and the admin route answers `DISCREPANCY_CHANGED`.
	if (!replan || options.resolveDiscrepancy) return pass;
	// The plan missed the block's required IDs: read again from the row as stored now. The first
	// pass's reads stay in the second's judgement (round 17, engine blocker 1): proof, the lift, the
	// audit and the re-send decision rest on every read this call made.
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

/**
 * How complete every read of a pass was, judged together (round 17, engine blocker 1): its own
 * snapshot (the primary read) and each order a refund's own read or a refund lookup returned
 * (secondary reads), with those of a pass it re-planned from.
 */
export interface PassReads {
	/** Why a read reports that money may be missing from what it lists (`snapshotGap`), if one does. */
	gap?: string;
	/** Why reads stopped at the adapter's documented bound (`incompleteKind: "limit"`), joined. */
	limit?: string;
	/** Why the primary snapshot is incomplete, of any kind. */
	partial?: string;
	/** The primary snapshot's kind (`incompleteKindOf`), when it is incomplete. */
	partialKind?: PaymentIncompleteKind;
	/**
	 * Every kind the primary snapshot's incompleteness contributes (`incompleteKindsOf`, round 18,
	 * engine important 4), when it is incomplete: a `"scope"` here refuses the lift even beside a
	 * `"limit"`, whatever `partialKind` (the strongest, for display) says.
	 */
	partialKinds?: readonly PaymentIncompleteKind[];
	/**
	 * Why secondary reads (an order a refund lookup or a refund's own read returned) covered only
	 * part of the order (`"scope"`), joined (round 18). Routine: it refuses nothing. Recorded in the
	 * lift's `partialRead` beside the bounds when the pass is bounded.
	 */
	scope?: string;
	/**
	 * Why a read of the pass was not whole (round 23, engine blocker 8): a failed scheduled refund read,
	 * an unusable or rejected attachment, a read that raised the discovery marker. Carried into a
	 * replan, so the second pass of the same call can neither mark an omission nor confirm or lower a
	 * capture on the first pass's shortfall.
	 */
	disqualified?: string;
}

/** The reasons given, joined once each, or undefined when there are none. */
function joinReasons(...reasons: ReadonlyArray<string | undefined>): string | undefined {
	const unique = [...new Set(reasons.filter((why): why is string => why !== undefined))];
	return unique.length > 0 ? unique.join("; ") : undefined;
}

/** The reads a finished pass reports, to carry into the pass it re-plans. */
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

/**
 * Judges every read of a pass together (round 17, engine blocker 1). A gap in any read is a gap. A
 * documented bound in any read is a limit: the pass is not complete, though an operator may lift on
 * it. The primary snapshot's incompleteness of any kind leaves the pass incomplete. A secondary read's
 * routine partial scope (`"scope"`) does not count: the complete primary read backs it. `complete`:
 * no read falls short. `bounded`: every shortfall is a documented bound, the primary snapshot's
 * included.
 *
 * Kinds are judged as they contribute (round 18, engine important 4), not by the strongest label: a
 * primary snapshot whose reasons include a `"scope"` is never `bounded`, even when a `"limit"` is the
 * label. A primary bounded only by a `"limit"` beside a secondary read's routine `"scope"` is
 * `bounded`: the lift may take it, and `scope` carries the secondary reasons for its audit
 * (`partialRead`). A complete primary with a secondary `"scope"` is complete, as before.
 */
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
	/** The reads of the pass this one re-plans from (it re-plans only once). */
	prior?: PassReads,
): Promise<ReconcileResult & { replan: boolean }> {
	const replanned = prior !== undefined;
	const logger = ctx.context.logger;
	const where = orderById(order.id);
	// The block this pass plans against: the reads below cover what it requires. Likewise the
	// incomplete-discovery marker a complete read may confirm or clear, as the plan saw it, and when
	// the read started (round 12 B2: a clearing read must start after the confirmation deadline).
	const plannedLedger = readLedger(order.appliedOperations);
	const planned = plannedLedger.discrepancy;
	const plannedDiscovery = plannedLedger.incompleteRead;
	// The capture revisions this pass reads under (round 22, engine blocker 2): its capture evidence
	// and capture conflicts are dropped at commit for a capture that moved on meanwhile. A snapshot the
	// caller already fetched comes with the plan taken before that fetch (round 24, engine blocker 2).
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
				// The captures the planned block disputes (round 21): the adapter reads every source of
				// each, so a clear rests on both agreeing (`corroboratedCaptures`).
				...(planned?.captures && Object.keys(planned.captures).length > 0
					? { disputedCaptures: new Set(Object.keys(planned.captures)) }
					: {}),
			}));
	} catch (error) {
		// A typed discrepancy names the refunds and voids in the money it rejected: the block requires
		// each to be verified again, so a later list that omits one cannot clear it (P8). The proven
		// capture of each in-currency capture conflict is booked in the block's own write (round 22,
		// engine important 6), with the balances and the callbacks it owes, under the pass's plan.
		if (isDiscrepancy(error))
			await commitBlock(ctx, { engine, provider }, where, error, discrepancyIds(error), plan);
		// What the failed read attached is still an observation of this order (round 15): booked in a
		// guarded write of its own, checked like any other, before the failure is reported unchanged.
		// It carries the pass's plan (round 23, engine blocker 3): capture money it read under an older
		// revision than the committing row's is dropped.
		const attached = observedOrderOf(error);
		if (attached !== undefined && given === undefined && order.providerOrderId === providerOrderId)
			await applyObservedOrder(ctx, engine, provider, where, attached, false, plan);
		// A refund the caller already read on its own (a webhook's routing read) is booked before the
		// retryable failure is reported (round 16, engine item 5): the delivery's retry is not the only
		// path to it. It is checked against the order this pass follows and its currency first.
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
	// If this observation is rejected, every refund and void it saw must be verified again, against
	// the money it showed, and so must every refund whose own read threw a discrepancy beside it, with
	// everything each of those typed errors names and observed (round 11 I2): whichever write throws
	// first, the block keeps every attachment.
	// Its unexplained money joins it too, so the block's write holds it when the write that would have
	// recorded the read fails on other evidence, and so does the incomplete-discovery marker of an
	// incomplete read (round 13 B2), with the orders the pass's lookups observed.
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
		// A rejected lookup observation keeps its sibling evidence and discovery marker (round 14 B3).
		...discrepancies.map((read) =>
			joinEvidence(typedEvidence(read.error, order.currency), read.evidence ?? {}),
		),
	);
	// Every read of the pass, judged together (round 17, engine blocker 1): its snapshot, each order a
	// refund's own read or a lookup returned, and the reads of a pass it re-planned from. A gap in any
	// read refuses proof, the lift and a re-send; a documented bound in any read refuses proof and a
	// re-send but allows the audited lift; a secondary read's routine scope counts for nothing once the
	// complete snapshot backs it.
	const reach = judgePassReads(remote, observed, prior);
	const { gap, limit, partial, scope } = reach;
	// Consistent: the pass's own snapshot, no named read failed, no read threw a discrepancy, and no
	// read reported a gap.
	const consistent =
		given === undefined && failures.length === 0 && discrepancies.length === 0 && gap === undefined;
	// Complete: consistent, and no read of the pass fell short. Only such a pass may answer a block by
	// proof, and only the one it planned against.
	const complete = consistent && reach.complete;
	// Whole (round 21, blocker 7): complete, and no refund read the engine scheduled failed either.
	// Only such a pass marks an omission or drops a standing unshown-refund hold. Round 22 (engine
	// blocker 5): an observation the pass could not use (an attachment the checks rejected, a lookup
	// that returned none) counts against it too, and so does a discovery marker this write raises: a
	// retryable marker cannot establish absence in the same write.
	//
	// Round 23 (engine blocker 8): what disqualified an earlier pass of the same call (a failed
	// scheduled read, an unusable or rejected attachment, a marker it raised) still disqualifies this
	// one after a replan. A later, independent call starts fresh.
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
	// The operator exit also takes a pass whose every shortfall is the adapter's documented bound
	// (rounds 15 and 17): what it read is consistent, and the audit records the bound (`partialRead`).
	const bounded = consistent && reach.bounded;
	const lift = options.resolveDiscrepancy;
	const liftable = lift !== undefined && (complete || bounded);
	// Only the provider's own record of each refund (`fetchRefund`) covers a required ID: an identity
	// lookup may answer from the same lagging collection (N2).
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
					// P8: only a complete pass planned against the generation standing on this very row may
					// clear it. Coverage is judged here, against the row the write commits, and the retained
					// requests and operator decisions come from it too, so a decision corrected after this
					// pass planned is the one it carries (round 12 B7).
					const standing = readLedger(row.appliedOperations).discrepancy;
					const answering =
						(complete || liftable) &&
						planned !== undefined &&
						standing?.generation === planned.generation
							? standing
							: undefined;
					// The pass's own complete read also reports what it showed of the refunds the plan booked
					// (F11-1): a settled refund it no longer shows raises the unshown-refund hold.
					const facts: OrderFact[] = [
						// Only a pass complete as a whole may mark an omission (round 21, engine blocker 7): a
						// bound, a gap, a failed refund read or a discrepancy anywhere in it marks nothing. No
						// read resolves a dispute (freeze and decide).
						...snapshotFacts(
							row,
							remote,
							given === undefined ? { planned: plannedLedger, complete: whole } : {},
						),
						...reads.map((read) => operationFact(row, read.operation, { request: read.request })),
						// What the pass's refund lookups and refund reads saw of the order (round 13 A).
						...observed.flatMap((seen) => snapshotFacts(row, seen)),
					];
					// The capacity cap is judged against the money this very write commits (round 17, engine
					// blocker 2): the row's ledger with every capture and settled refund the facts above
					// record, whichever read reported it. Only a refund's own read covers its ID (`details`).
					const pass: PassCoverage = answering
						? {
								...coverage,
								...committedMoney(provider, row, facts),
								observedCaptures: observedCapturesOf(facts),
							}
						: coverage;
					const judged = answering ? passVerdict(answering, pass) : undefined;
					if (judged) verdict = { complete: complete || bounded, ...judged };
					// Every required refund and void is covered. Unexplained money is never covered by a
					// read (round 14): such a write drops the other requirements and the block stands on it.
					// Only a complete pass covers anything by proof.
					const covered = judged !== undefined && complete && verdictCovers(judged);
					// The operator exit: everything but the money's coverage holds.
					const lifted =
						judged !== undefined &&
						liftable &&
						lift.generation === answering?.generation &&
						judged.unread.length === 0;
					// A discrepancy a read of this pass already raised is blocked in this same write (round
					// 16, engine item 7): a release the facts make never commits without its block.
					const block = reported ? { block: { error: reported.error, evidence } } : {};
					// Both sources of a whole pass agree on less than a dispute's proven amount, and so does
					// every observation of the pass (round 22, engine blocker 7; round 23, engine blockers 6 and
					// 7: only a whole pass, and an explicit zero counts): the lower bound moves. The guarded
					// commit keeps only captures still at their planned revision (engine blocker 5).
					const lowered = whole ? loweredCaptures(row, remote, facts) : undefined;
					const base = {
						...discovery,
						...(lowered && lowered.size > 0 ? { loweredCaptures: lowered } : {}),
					};
					if (!answering || !(covered || lifted))
						return { facts, options: base, plan, whole, ...block };
					// The money retained for each required refund stays requested in the clearing write, so
					// the ledger's own rules decide what the reads release (P-E, round 11 B3, I3), and a
					// final-settlement decision the block holds lands on its refund (round 11 I5).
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
							// The disputed captures this pass covered (round 21); every other one stands, on a
							// lift too. Only a whole pass covers one (round 22, engine blocker 8; round 23, engine
							// blocker 6): a bounded lift reviewed the block's other holds, never a capture, and the
							// guarded commit drops a capture whose revision moved since the plan (blocker 4).
							coveredCaptures: whole
								? new Set(
										Object.keys(answering.captures ?? {}).filter(
											(id) => !(judged.captures ?? []).includes(id),
										),
									)
								: new Set<string>(),
							// The operator's call is audited whether it waived anything or ordinary proof covered
							// everything (`covered`, round 13 nit), naming who made it (round 13 I6). Every
							// unexplained hold it lifts is listed with what the read counted (round 14), and a
							// block that held one is never `covered`.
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
											// Every bound the pass's reads stopped at (round 17, engine blocker 1), and
											// the routine scope of its secondary reads beside them (round 18).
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
					// The summary is kept for support, but only alongside a real change: storing it on
					// every read would turn idle refreshes into contending writes.
					...(reduced.patch ? { providerSummary: supportSummary(remote) } : {}),
				}),
			),
		evidence,
	);
	// The block of a discrepancy a read raised was written with the facts above.
	if (reported) throw reported.error;
	const [failure] = failures;
	if (failure !== undefined) throw markReadFailure(failure);
	const standing = readLedger(applied.order.appliedOperations).discrepancy;
	// Another write raised a block between the plan and this pass's write: the plan missed what it
	// requires. A block (or an unshown-refund hold) this pass's own write raised needs no second read
	// (round 19, Neon nit 2): the write already judged every read of the pass against it.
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

/**
 * Every gross capture the pass's facts report, by capture ID (round 22, engine blocker 9:
 * `PassCoverage.observedCaptures`): its snapshot and the orders its refund reads and lookups returned.
 */
function observedCapturesOf(facts: readonly OrderFact[]): Map<string, Set<number>> {
	const observed = new Map<string, Set<number>>();
	// An explicit zero is an observation (round 23, engine blocker 7): a capture operation reported at
	// 0 disagrees with a positive copy and can lower a range to 0. A capture no read reported is absent,
	// never zero.
	for (const fact of facts)
		if (fact.kind === "captured") {
			const amounts = observed.get(fact.id) ?? new Set<number>();
			amounts.add(fact.amountMinor);
			observed.set(fact.id, amounts);
		}
	return observed;
}

/**
 * The disputed captures whose two sources both agree, in this whole pass, on less than the proven
 * amount, with every observation of the pass agreeing too (round 22, engine blocker 7; round 23: an
 * explicit zero included): the amount the range's lower bound moves down to.
 */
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
		// The primary read itself must report the capture (round 24, engine important 7), in the order's
		// currency, at the amount every other accepted copy shows, as for a confirmation: a sibling's
		// zero never supplies an amount the primary omitted.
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

/** A clearing block's retained open request as a fact that takes no part in a dispute's copies. */
function retainedFact(row: OrderRecord, operation: PaymentMoneyOperation): OrderFact {
	const fact = operationFact(row, operation);
	return fact.kind === "refund" ? { ...fact, retained: true } : fact;
}

/**
 * The refunds the planned ledger records, with the state and amount it books for each, as the
 * `fetchOrder` hint (`ProviderContext.knownRefunds`, round 14): an adapter may skip a confirming read
 * for a listed refund that agrees, since this pass reads every refund it still holds open on its own.
 */
function knownRefunds(ledger: Ledger): Map<string, ProviderKnownRefund> {
	const known = new Map<string, ProviderKnownRefund>();
	// A refund an operator acknowledged as unshown (F11-1) is not expected of the read: the hint
	// leaves it out, so the adapter spends no read on it, until it books more than was acknowledged
	// (round 19, important 3: Moyasar's refund amount on one payment ID is cumulative).
	for (const entry of Object.values(ledger.entries))
		if (entry.kind === "refunded" && !acknowledgementCovers(entry)) {
			const view = refundView(entry);
			known.set(entry.id, { state: view.state, amountMinor: view.amountMinor });
		}
	return known;
}

/**
 * The money a write of `facts` commits on `row` (round 17, engine blocker 2), for the capacity cap
 * (`refundCapacity`): the capture it books per capture ID and the settled amount it books for each
 * refund by native ID. Round 22 (engine blocker 4): computed on the ledger the write's own reducer
 * produces (`reduceFacts`, every refund through `transitionRefund`), so a sibling the write freezes
 * counts as the floor it books, never as the success a read reported. Facts the reducer refuses
 * commit nothing: no cap applies, and each retained success then needs a read of its full amount.
 */
function committedMoney(
	provider: ReducerProvider,
	row: OrderRecord,
	facts: readonly OrderFact[],
): Pick<PassCoverage, "capturedMinor" | "booked" | "captures"> {
	let ledger: Ledger;
	try {
		// A read-only projection (round 24): nothing is written here.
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

/** A refund read on its own: `fetchRefund`, or `findRefund` for an identified open refund. */
interface RefundRead {
	operation: PaymentMoneyOperation;
	/**
	 * `detail`: the provider's own record of the refund (`fetchRefund`), which alone may cover an ID a
	 * block requires. `lookup`: found by request identity (`findRefund`), possibly from a collection.
	 * `routing`: the provider's own record a caller read before the pass planned (a webhook's routing
	 * read, round 25, engine blocker 4): booked like a detail, but it predates the block the pass plans
	 * against, so it never covers a required ID; only the pass's own successful read does.
	 */
	source: "detail" | "lookup" | "routing";
	/** The engine request the refund's entry names, when `findRefund` found it by that identity. */
	request?: RefundRequest;
}

/**
 * Books refunds the caller read on its own (`ReconcileOptions.refundReads`) in a guarded write of
 * their own, when the pass's order read failed (round 16, engine item 5). Each is checked like a
 * `fetchRefund` answer first (a refund, of the order's currency); one that fails is ignored with a
 * warning. A discrepancy the write raises leaves its block; any other failure is logged, and the
 * caller reports the read failure either way.
 */
async function applyRefundReads(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: PaymentProvider,
	where: OrderWhere,
	order: OrderRecord,
	reads: readonly PaymentMoneyOperation[],
	/** The pass's plan, captured before its provider I/O (round 24). */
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
				`gcc-payments: ${provider.id} refund ${String(operation.id)} read while routing is ignored: ${error instanceof Error ? error.message : error}`,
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
			`gcc-payments: ${provider.id} refunds read while routing could not be booked: ${error instanceof Error ? error.message : error}`,
		);
	}
}

/** The order's ledger with the snapshot recorded, to decide which refunds still need a read. */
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

/**
 * Marks a failed provider read the adapter did not type (round 11 N2): a plain exception from
 * `fetchOrder` or a named `fetchRefund` (a `TypeError` from `fetch`, a socket error) is a transport
 * failure a retry may fix, not an engine failure. Typed errors and discrepancies keep their own
 * meaning. Returns the error itself.
 */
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

/** Whether a reconciliation failed on a provider read the adapter did not type (`markReadFailure`). */
export function isProviderReadFailure(error: unknown): boolean {
	return typeof error === "object" && error !== null && READ_FAILURES.has(error);
}

/** A refund read that threw a typed discrepancy, or a lookup whose observed order was rejected (P8). */
interface DiscrepantRead {
	refundId: string;
	error: Error;
	/** The discrepancy is about the order as a whole, not this refund (`discrepancyAbout`). */
	orderWide?: true;
	/** What the rejected observation established (its operations, unexplained money, the marker). */
	evidence?: DiscrepancyEvidence;
}

interface RefundReads {
	reads: RefundRead[];
	/** Failed reads of refunds a trigger named: the call fails after applying the rest. */
	failures: unknown[];
	/**
	 * Refunds the engine scheduled a read of whose read failed (round 21, blocker 7): the pass is then
	 * not complete as a whole, so it marks no omission and drops no unshown-refund hold.
	 */
	unread: string[];
	discrepancies: DiscrepantRead[];
	/** Checked orders the identity lookups read (round 13 A): their facts join the pass's write. */
	observed: PaymentOrderState[];
	/** A lookup searched the order without returning a usable observation: discovery stays open. */
	unobserved: boolean;
	/**
	 * Refunds a caller read on its own (a webhook's routing read) that the checks refused (round 24,
	 * engine important 6: another currency, not a refund): unusable evidence, so the call is not whole.
	 */
	unusable: string[];
}

/**
 * The most native refund IDs named by operator holds that one reconciliation pass reads on its own
 * (`fetchRefund`), beyond the refunds it reads anyway (named by the trigger, required by a block, or
 * holding open money) (round 30, engine nit 4). Holds can name up to `MAX_NAMED_REFUNDS` IDs, so the
 * rest are read on later passes, in rotation. A hold whose IDs were not read this pass waits; nothing
 * is decided from a read that was not made.
 */
export const MAX_HELD_REFUND_READS = 50;

/** Where each order's held-ID rotation resumes, per process (`heldReadsThisPass`). */
const heldRotation = new Map<string, number>();
/** Orders whose rotation is remembered at once; the oldest is forgotten first. */
const HELD_ROTATION_ORDERS = 1000;

/**
 * The held refund IDs this pass reads (`MAX_HELD_REFUND_READS`): all of them when they fit, otherwise
 * the next window of the sorted IDs after the one the previous pass on this process read, wrapping
 * around, so with an unchanged hold every ID is read within ceil(n / 50) passes on one process. The
 * rotation lives in memory, so a process with no position for the order (a restart, or a serverless
 * runtime where every pass is a fresh process) starts at a random ID rather than the first: a fixed
 * start would read the same window on every fresh process and never reach the rest. A random start
 * only delays reads, never skips one for good.
 */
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

/**
 * Reads refunds on their own, beside the snapshot (P-H): each refund a trigger named, each native
 * ID an operator hold names and each refund a standing discrepancy block requires, whatever the
 * snapshot shows (a terminal list entry may be a stale one the individual read has moved past, or
 * report less money than the detail; a lagging list may omit it), and each refund still holding
 * open money after the snapshot. For an open refund attributed to an engine request, the identity
 * lookup runs as well, independently, so one failing or lagging never blocks the other. Failed reads
 * of named refunds are returned, not thrown: the caller applies what was read first, then fails, so
 * a webhook is retried. A read that throws a typed discrepancy is returned for the caller to block
 * on. A required refund whose read fails is simply not verified, so the pass cannot answer the
 * block (`coversDiscrepancy`).
 */
async function readRefunds(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	order: OrderRecord,
	remote: PaymentOrderState,
	named: readonly string[],
	/** Refund reads the caller already made (`ReconcileOptions.refundReads`). */
	preread: readonly PaymentMoneyOperation[],
): Promise<RefundReads> {
	const logger = ctx.context.logger;
	const ledger = ledgerAfter(provider, order, remote);
	const open = Object.values(ledger.entries).filter(
		(entry): entry is RefundEntry => entry.kind === "refunded" && hasOpenMoney(refundView(entry)),
	);
	const required = readLedger(order.appliedOperations).discrepancy?.refundIds ?? [];
	const scheduled = new Set([...named, ...required, ...open.map((entry) => entry.id)]);
	// Round 30 (engine nit 4): the IDs operator holds name, beyond those read anyway, at most
	// `MAX_HELD_REFUND_READS` per pass in rotation, so a hold naming up to 1,000 unrecorded refunds
	// never turns every read, webhook and sweep of the order into a thousand provider calls.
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
		logger.warn(
			`gcc-payments: ${provider.id} ${what} could not be read: ${error instanceof Error ? error.message : error}`,
		);
	// What a caller's own read established comes first: a later read of the same refund joins it in
	// the ledger (a success outranks a lagging pending copy).
	for (const operation of preread) {
		try {
			if (operation.kind !== "refunded")
				throw new Error(
					"gcc-payments: the routing read returned an operation that is not a refund",
				);
			validOperation(order, operation);
			// Booked, but never coverage (round 25, engine blocker 4): it was read before the pass
			// planned, possibly before the block it plans against was raised.
			result.reads.push({ operation, source: "routing" });
		} catch (error) {
			warn(`refund ${String(operation.id)} read while routing`, error);
			// Unusable evidence disqualifies the call (round 24, engine important 6): independently valid
			// facts still book, but nothing confirms or lowers a capture on this call.
			result.unusable.push(String(operation.id));
		}
	}
	/**
	 * An order a refund's own read carried (`PaymentRefundDetail.order`), or attached to its failure
	 * (round 16, engine items 3 and 6): checked like a lookup's observation, its facts join the pass,
	 * its incompleteness counts like any read of the pass (a gap refuses the lift), and money that does
	 * not add up blocks the pass with its evidence. One the engine cannot use keeps discovery due.
	 */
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
			// The order is rejected, not the refund (round 20, engine important 2): the block keeps the
			// IDs the rejected order's own money names (its evidence), never the ID this read asked for,
			// which may not exist.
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
				// A detail the adapter derived from an order that fails the checkout identity check is
				// not this order's money (round 19, engine blocker 5): it is not read, like a failed read.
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
				// An order-wide discrepancy (round 19, engine blocker 4) blocks the pass without making
				// this refund ID required: the adapter never associated it with the refund.
				if (isDiscrepancy(error))
					result.discrepancies.push({
						refundId,
						error,
						...(discrepancyAbout(error, refundId) ? {} : { orderWide: true as const }),
					});
				else if (named.includes(refundId)) result.failures.push(error);
				// A provider answer that the refund does not exist is a complete read of it. Round 32 (adapter
				// important 1): the adapter's typed signal (`refundNotFound`), never an HTTP status alone.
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
		// Any search that returned no usable observation keeps discovery due, whatever it matched
		// (round 14, important 3): it may have seen a sibling the pass cannot book.
		if (looked.searched && !looked.observed) result.unobserved = true;
	}
	return result;
}

/**
 * One refund's own read, checked like any other provider operation, and the order the adapter read
 * to answer it, when it returned one (`PaymentRefundDetail.order`, round 16), unchecked: the caller
 * checks it as an observation. A refused answer keeps that order on its error.
 */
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
/** Foreign reads that answered under another operation or refund ID with live money (round 32). */
const MONEY_UNDER_ANOTHER_ID = new WeakSet<object>();

/**
 * Whether a refund read (`readRefundDetail`) answered but for something else: it failed the engine's
 * checks (another operation or refund ID, another provider order, or another currency, round 17), or
 * the adapter refused its identity itself (`isIdentityRefusal`, round 18: a refund of another charge
 * or invoice, or of another merchant account).
 */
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

/**
 * Whether a failed refund read (`readRefundDetail`) shows that the refund it named holds no money
 * (round 31, engine important 4): the adapter answered that it does not exist (`isRefundNotFound`,
 * round 32), or the read answered for another provider order, currency or account
 * (`isForeignRefundRead`). Round 32 (engine nit 2): an answer under another operation or refund ID
 * that shows live money shows no such thing (it may be the same refund under an alias).
 */
export function refundReadShowsNoMoney(error: unknown): boolean {
	if (isRefundNotFound(error)) return true;
	return (
		isForeignRefundRead(error) &&
		!(typeof error === "object" && error !== null && MONEY_UNDER_ANOTHER_ID.has(error))
	);
}

/**
 * Refund `refundId`'s own provider read (`fetchRefund`) of provider order `providerOrderId`, checked
 * like any other provider operation: a refund, of that ID, valid for the order (its currency), and
 * any order the adapter returned with it names that provider order. An answer that fails those checks
 * throws, marked `isForeignRefundRead` (a provider error carrying the order the adapter read, when it
 * returned one). Shared by reconciliation and the operator's `verify-refunds` (round 17).
 */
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
	// Identity (round 17): another operation or refund ID, another provider order, another currency.
	// Only these are `foreign` (round 19 nit): an answer for the right refund that is malformed is
	// unreadable, never foreign.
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
				: new PaymentProviderError(
						provider.id,
						problem instanceof Error ? problem.message : String(problem),
						{ cause: problem, order: seen },
					);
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

/**
 * A refund the provider keeps reporting `unknown` or `pending` may still land, so time never settles
 * it. When its entry names the engine request behind it, `findRefund` may find the provider's
 * record of that request; only `found` for the same native ID is applied. `absent` is not proof of
 * failure (a request whose response was lost can still land), so the refund stays reserved until a
 * snapshot, `fetchRefund` or `findRefund` reports its outcome. An entry without a request identity
 * (a dashboard refund) has no operator exit either: only provider evidence settles it.
 */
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
	/** The provider's lookup ran: it searched the order. */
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
	// Found by the request's own identity. For an attribution that rests on evidence this confirms
	// it; for one inferred from a merchant reference the lookup proves no more than the reference
	// did, so the operation is recorded and the attribution is derived again (P-B).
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
	// The order the search read does not add up: the pass blocks on it (as on a refund read's typed
	// discrepancy), keeping what the rejected observation established and an independently verified
	// match as block evidence (round 14, blocker 3).
	// An order the lookup carried that checked out on its own (a failed lookup's attachment beside its
	// typed error) is booked too (round 16, engine item 6).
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
	// `absent` is not failure: a request whose response was lost can still land (P2).
	return {
		...stays(outcome.kind === "inconclusive" ? outcome.reason : outcome.kind, observed),
		searched: true,
	};
}

/**
 * Delivers owed callbacks, logging instead of throwing; for paths that must not fail on a callback.
 * A failed delivery stays owed with a due time, so the sweeper retries it without another trigger.
 */
export async function deliverCallbacksQuietly(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	order: Pick<OrderRecord, "id" | "orderReferenceId">,
): Promise<DeliveryOutcome | "error"> {
	try {
		return await deliverOwedCallbacks(ctx, engine, orderById(order.id));
	} catch (error) {
		ctx.context.logger.error(
			`gcc-payments: callback delivery for order ${order.id} failed and stays owed: ${error instanceof Error ? error.message : error}`,
		);
		return "error";
	}
}
