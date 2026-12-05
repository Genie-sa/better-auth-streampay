/**
 * Provider observations (rounds 13 and 14): the order an adapter read while performing an
 * operation or a lookup (`PaymentObservedOrder`, carried as `order` on every operation result, refund
 * lookup and `PaymentProviderError`). One path checks and applies them all, so money an adapter saw
 * beside the operation it was asked for (a dashboard refund beside the engine's) is booked in the
 * same guarded write that records that operation's outcome, whatever the outcome is: a success, a
 * refusal that releases the command's reservation, or an unknown outcome that keeps it.
 *
 * - A usable observation is booked as snapshot facts (`snapshotFacts`): its operations, its
 *   unexplained money (the block's hold) and, when it is incomplete, the discovery marker.
 * - An observation whose money does not add up is not booked: its evidence raises a discrepancy block
 *   instead (`commitBlock`), with the marker, and the command's own outcome is still recorded.
 * - An observation the engine cannot use for any other reason (another order, another amount) is
 *   dropped and discovery stays due.
 * - A lookup always searches the order, so one that returned no observation keeps discovery due. An
 *   operation result without one tells the engine the adapter read nothing beyond its own reply.
 */
import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import type { PaymentOrderState } from "../core/types";
import type { PaymentEngine } from "../plugin-types";
import { checkoutRequestKey } from "./command-input";
import { commitBlock, type EvidencePlan, evidencePatch, projectFacts } from "./commit";
import { type DiscrepancyEvidence, observationEvidence, snapshotEvidence } from "./discrepancy";
import type { DiscoveryOptions, OrderFact, OrderRecord, ReducerProvider } from "./order";
import { mutateOrder, type OrderWhere } from "./order-store";
import { assertSnapshotTotals, snapshotFacts, snapshotIncomplete } from "./snapshot";
import { isDiscrepancy } from "./validate";

/** The discovery option of a write: the incomplete-discovery marker, or nothing. */
export type Discovery = Pick<DiscoveryOptions, "incompleteRead">;

/** A fresh incomplete-discovery marker report: the write keeps the order's discovery due. */
export function discoveryDue(): Discovery {
	return { incompleteRead: { generation: randomUUID() } };
}

/** Two discovery options joined: due when either is. */
export function joinDiscovery(...options: ReadonlyArray<Discovery | undefined>): Discovery {
	const due = options.find((option) => option?.incompleteRead !== undefined);
	return due?.incompleteRead ? { incompleteRead: due.incompleteRead } : {};
}

/**
 * The patch that records verified facts, owing the same callbacks as any path. `discovery`: the
 * facts include an observation the adapter marked incomplete (or the write stands for one that could
 * not be used), so the same write records the incomplete-discovery marker (round 12 I2).
 */
export function factsPatch(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	order: OrderRecord,
	facts: readonly OrderFact[],
	discovery: Discovery,
	/**
	 * The plan captured before the provider I/O the facts came from (round 23; required, round 24): the
	 * one guarded commit (`commitEvidence`) drops capture evidence read under an older revision. A write
	 * that consumes no provider evidence re-derives instead (`rederivePatch`).
	 */
	plan: EvidencePlan,
	/** A block this same write raises (round 23): applied first, with its proven captures booked. */
	block?: { error: Error; evidence: DiscrepancyEvidence },
): Record<string, unknown> | undefined {
	return (
		evidencePatch(ctx, engine, provider, order, {
			facts,
			plan,
			block,
			...(discovery.incompleteRead
				? { options: { incompleteRead: discovery.incompleteRead } }
				: {}),
		}) ?? undefined
	);
}

/**
 * The discovery option for a write that applies `remote` outside a reconciliation pass: the marker
 * when the adapter marked the snapshot incomplete (round 12 I2), nothing otherwise. Such a write
 * never confirms or clears a marker: only a complete reconciliation planned against it does.
 */
export function snapshotDiscovery(remote: Pick<PaymentOrderState, "incomplete">): Discovery {
	return snapshotIncomplete(remote) !== undefined ? discoveryDue() : {};
}

/**
 * What an observed order comes to once checked (round 13 A): the usable snapshot, or the discrepancy
 * its money raises with its evidence, or neither (no observation, or one the engine cannot use).
 */
export interface LookupObservation {
	snapshot?: PaymentOrderState;
	discrepancy?: Error;
	evidence?: DiscrepancyEvidence;
	/**
	 * The observation failed the identity check (`snapshotDescribes`: another provider order, or a
	 * checkout request key that is not this order's), so it was dropped (round 19, engine blocker 5):
	 * money whose provenance is that order (a refund detail the adapter derived from it) is not this
	 * order's either.
	 */
	foreign?: true;
}

/** A checked observation and the discovery option the write that records it takes. */
export interface CheckedObservation extends LookupObservation {
	discovery: Discovery;
}

/**
 * The discovery option for the write that records a lookup's outcome (round 13 A): nothing when it
 * applies a complete observation of the order; otherwise the incomplete-discovery marker, so a
 * sibling the search saw but did not return (or an incomplete observation's gap) is looked for by the
 * next sweep.
 */
export function lookupDiscovery(outcome: Pick<LookupObservation, "snapshot">): Discovery {
	return outcome.snapshot && snapshotIncomplete(outcome.snapshot) === undefined
		? {}
		: discoveryDue();
}

/**
 * Whether a snapshot read beside a command describes the command's provider order, checked as a
 * reconciliation checks its target: the same provider order, and, when the order is known, the one
 * it follows and its checkout request key.
 */
export function snapshotDescribes(
	claim: { providerOrderId?: string | undefined },
	remote: Pick<PaymentOrderState, "providerOrderId" | "requestKey">,
	order: OrderRecord | undefined,
): boolean {
	if (remote.providerOrderId !== claim.providerOrderId) return false;
	if (!order) return true;
	if (order.providerOrderId && order.providerOrderId !== remote.providerOrderId) return false;
	const expected = checkoutRequestKey(order);
	return !(remote.requestKey && expected && remote.requestKey !== expected);
}

/**
 * Why a snapshot read beside a command cannot be evidence, or undefined: the same checks a
 * reconciliation applies before it records anything (P-F). With the order, the snapshot must pass
 * `snapshotFacts` and its money must fit the order's balances; without one, its operations must at
 * least account for its totals.
 */
export function snapshotProblem(
	provider: ReducerProvider,
	order: OrderRecord | undefined,
	currency: string,
	remote: PaymentOrderState,
): unknown {
	try {
		if (!order) assertSnapshotTotals({ currency }, remote);
		// A read-only projection (round 24): nothing is written here.
		else projectFacts(order, provider, snapshotFacts(order, remote));
		return undefined;
	} catch (error) {
		return error;
	}
}

/**
 * Checks an order an adapter observed before anything is taken from it (round 13 A): it must describe
 * the command's provider order (`snapshotDescribes`) and pass the reconciliation's own checks
 * (`snapshotProblem`). A money discrepancy becomes block evidence, with the discovery marker; any
 * other problem drops the observation (the caller then keeps discovery due).
 */
export function checkObservation(
	ctx: GenericEndpointContext,
	provider: ReducerProvider,
	claim: { providerOrderId?: string | undefined },
	order: OrderRecord | undefined,
	currency: string,
	observed: PaymentOrderState | undefined,
): LookupObservation {
	if (!observed) return {};
	if (!snapshotDescribes(claim, observed, order)) {
		ctx.context.logger.warn(
			`gcc-payments: ${provider.id} returned an observed order that is not ${claim.providerOrderId}; it is ignored`,
		);
		return { foreign: true };
	}
	const problem = snapshotProblem(provider, order, currency, observed);
	if (problem === undefined) return { snapshot: observed };
	if (isDiscrepancy(problem))
		return {
			discrepancy: problem,
			evidence: order
				? snapshotEvidence(order, observed, discoveryDue().incompleteRead)
				: { ...observationEvidence(observed), ...discoveryDue() },
		};
	ctx.context.logger.warn(
		`gcc-payments: ${provider.id} returned an observed order the engine cannot apply (${problem instanceof Error ? problem.message : String(problem)}); it is ignored`,
	);
	return {};
}

/**
 * An observed order checked for the write that records an operation's outcome (round 14), with that
 * write's discovery option: nothing for a complete, usable observation; the marker for an incomplete,
 * rejected or unusable one, and for a missing one when the call searched the order (`searched`, a
 * lookup). An operation's own reply without an observation adds nothing.
 */
export function checkedObservation(
	ctx: GenericEndpointContext,
	provider: ReducerProvider,
	claim: { providerOrderId?: string | undefined },
	order: OrderRecord | undefined,
	currency: string,
	observed: PaymentOrderState | undefined,
	searched = false,
): CheckedObservation {
	if (!observed) return { discovery: searched ? discoveryDue() : {} };
	const checked = checkObservation(ctx, provider, claim, order, currency, observed);
	return { ...checked, discovery: lookupDiscovery(checked) };
}

/** An observation whose money does not add up: the block it raises, with its evidence. */
export interface ObservationRejection {
	error: Error;
	evidence: DiscrepancyEvidence;
}

/**
 * A write's patch with an observation applied, and the rejection whose block the patch already
 * carries when it was not (round 15: the same write commits it).
 */
export interface ObservedPatch {
	patch?: Record<string, unknown> | undefined;
	rejected?: ObservationRejection | undefined;
}

/**
 * The patch a write makes on `row` with an observed order beside `facts` (round 14): the facts the
 * observation contributes and its discovery option join the write. When the observation cannot be
 * applied (its money does not add up on its own, or only beside `facts`), the write keeps `facts`
 * alone with the discovery marker, and the block the rejection raises joins that same write (round
 * 15, `withDiscrepancy`): the command's own outcome never waits on its observation, and is never
 * committed without the block. `rejected` says it happened.
 */
export function observedPatch(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	row: OrderRecord,
	observed: PaymentOrderState | undefined,
	facts: readonly OrderFact[],
	/** `plan`: captured before the provider I/O that produced `observed` (required, round 24). */
	options: { searched?: boolean; discovery?: Discovery; plan: EvidencePlan },
): ObservedPatch {
	const { plan } = options;
	const checked = checkedObservation(
		ctx,
		provider,
		{ providerOrderId: row.providerOrderId ?? observed?.providerOrderId },
		row,
		row.currency,
		observed,
		options.searched,
	);
	const discovery = joinDiscovery(options.discovery, checked.discovery);
	const rejection: ObservationRejection | undefined = checked.discrepancy
		? { error: checked.discrepancy, evidence: checked.evidence ?? {} }
		: undefined;
	if (!checked.snapshot)
		return blocked(ctx, engine, provider, row, facts, discovery, plan, rejection);
	try {
		return {
			patch: factsPatch(
				ctx,
				engine,
				provider,
				row,
				[...snapshotFacts(row, checked.snapshot), ...facts],
				discovery,
				plan,
			),
		};
	} catch (error) {
		if (!isDiscrepancy(error)) throw error;
		// The observation fits the order alone but not beside this write's facts: the facts land, and
		// the observation's evidence holds the block (P8).
		return blocked(
			ctx,
			engine,
			provider,
			row,
			facts,
			joinDiscovery(discovery, discoveryDue()),
			plan,
			{ error, evidence: snapshotEvidence(row, checked.snapshot, discoveryDue().incompleteRead) },
		);
	}
}

/**
 * The write of `facts` with the block of `rejection` folded into it, when there is one, through the
 * one guarded commit (round 23): the block is applied before the facts reduce.
 */
function blocked(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	row: OrderRecord,
	facts: readonly OrderFact[],
	discovery: Discovery,
	plan: EvidencePlan,
	rejection: ObservationRejection | undefined,
): ObservedPatch {
	if (!rejection) return { patch: factsPatch(ctx, engine, provider, row, facts, discovery, plan) };
	ctx.context.logger.warn(
		`gcc-payments: refunds and voids are blocked until a consistent provider read: ${rejection.error.message}`,
	);
	return {
		patch: factsPatch(ctx, engine, provider, row, facts, discovery, plan, rejection),
		rejected: rejection,
	};
}

/**
 * What applying an observation on its own came to: `applied` (booked, or nothing to book),
 * `blocked` (its money does not add up: a block was recorded on its evidence) or `failed` (the write
 * failed; logged).
 */
export type ObservationOutcome = "applied" | "blocked" | "failed";

/**
 * Applies an observed order on its own, in one guarded write, when no write records the operation's
 * outcome (round 14): the command stays pending, or nothing else changed. `searched`: a lookup's
 * observation, so a missing one still writes the discovery marker. A rejected observation leaves a
 * block on its evidence, in the same write; any other failure is logged, and the order stays due for
 * its own read. A
 * caller about to act on the order's balance (a refund re-send) stops on anything but `applied`.
 */
export async function applyObservedOrder(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	where: OrderWhere,
	observed: PaymentOrderState | undefined,
	searched: boolean,
	/**
	 * The plan captured before the provider I/O that produced `observed` (round 23, engine blocker 3;
	 * required, round 24): the guarded commit drops its capture money for a capture whose revision moved
	 * on since.
	 */
	plan: EvidencePlan,
): Promise<ObservationOutcome> {
	if (!observed && !searched) return "applied";
	let rejected: ObservationRejection | undefined;
	try {
		await mutateOrder<OrderRecord>(ctx, where, (row) => {
			const written = observedPatch(ctx, engine, provider, row, observed, [], { searched, plan });
			rejected = written.rejected;
			return written.patch ?? null;
		});
	} catch (error) {
		if (isDiscrepancy(error)) {
			// Through the one guarded commit, under the same plan (round 24).
			await commitBlock(
				ctx,
				{ engine, provider },
				where,
				error,
				observed ? { ...observationEvidence(observed), ...discoveryDue() } : discoveryDue(),
				plan,
			);
			return "blocked";
		}
		ctx.context.logger.warn(
			`gcc-payments: could not apply the order ${provider.id} observed: ${error instanceof Error ? error.message : String(error)}`,
		);
		return "failed";
	}
	return rejected ? "blocked" : "applied";
}
