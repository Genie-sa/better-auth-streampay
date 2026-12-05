// Observations: orders an adapter read while performing an operation or a lookup. A usable one books
// in the same write as the operation's outcome; one whose money does not add up raises a block
// instead; any other unusable one is dropped and discovery stays due.
import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { errorMessage } from "../core/errors";
import type { PaymentOrderState } from "../core/types";
import type { PaymentEngine } from "../plugin-types";
import { checkoutRequestKey } from "./command-input";
import { commitBlock, type EvidencePlan, evidencePatch, projectFacts } from "./commit";
import { type DiscrepancyEvidence, observationEvidence, snapshotEvidence } from "./discrepancy";
import type { DiscoveryOptions, OrderFact, OrderRecord, ReducerProvider } from "./order";
import { mutateOrder, type OrderWhere } from "./order-store";
import { assertSnapshotTotals, snapshotFacts, snapshotIncomplete } from "./snapshot";
import { isDiscrepancy } from "./validate";

export type Discovery = Pick<DiscoveryOptions, "incompleteRead">;

export function discoveryDue(): Discovery {
	return { incompleteRead: { generation: randomUUID() } };
}

export function joinDiscovery(...options: ReadonlyArray<Discovery | undefined>): Discovery {
	const due = options.find((option) => option?.incompleteRead !== undefined);
	return due?.incompleteRead ? { incompleteRead: due.incompleteRead } : {};
}

export function factsPatch(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	order: OrderRecord,
	facts: readonly OrderFact[],
	discovery: Discovery,
	plan: EvidencePlan,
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

// Such a write never confirms or clears a marker: only a complete reconciliation planned against it does.
export function snapshotDiscovery(remote: Pick<PaymentOrderState, "incomplete">): Discovery {
	return snapshotIncomplete(remote) !== undefined ? discoveryDue() : {};
}

export interface LookupObservation {
	snapshot?: PaymentOrderState;
	discrepancy?: Error;
	evidence?: DiscrepancyEvidence;
	// Failed the identity check, so money derived from it is not this order's either.
	foreign?: true;
}

export interface CheckedObservation extends LookupObservation {
	discovery: Discovery;
}

// A sibling the search saw but did not return is looked for by the next sweep.
export function lookupDiscovery(outcome: Pick<LookupObservation, "snapshot">): Discovery {
	return outcome.snapshot && snapshotIncomplete(outcome.snapshot) === undefined
		? {}
		: discoveryDue();
}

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

export function snapshotProblem(
	provider: ReducerProvider,
	order: OrderRecord | undefined,
	currency: string,
	remote: PaymentOrderState,
): unknown {
	try {
		if (!order) assertSnapshotTotals({ currency }, remote);
		else projectFacts(order, provider, snapshotFacts(order, remote));
		return undefined;
	} catch (error) {
		return error;
	}
}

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
		`gcc-payments: ${provider.id} returned an observed order the engine cannot apply (${errorMessage(problem)}); it is ignored`,
	);
	return {};
}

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

export interface ObservationRejection {
	error: Error;
	evidence: DiscrepancyEvidence;
}

export interface ObservedPatch {
	patch?: Record<string, unknown> | undefined;
	rejected?: ObservationRejection | undefined;
}

// The command's own outcome never waits on its observation, and never commits without the block.
export function observedPatch(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	row: OrderRecord,
	observed: PaymentOrderState | undefined,
	facts: readonly OrderFact[],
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
		// The observation fits alone but not beside this write's facts: the facts land and its evidence
		// holds the block.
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

export type ObservationOutcome = "applied" | "blocked" | "failed";

// A caller about to act on the order's balance (a refund re-send) stops on anything but `applied`.
export async function applyObservedOrder(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	where: OrderWhere,
	observed: PaymentOrderState | undefined,
	searched: boolean,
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
			`gcc-payments: could not apply the order ${provider.id} observed: ${errorMessage(error)}`,
		);
		return "failed";
	}
	return rejected ? "blocked" : "applied";
}
