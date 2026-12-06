import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { errorMessage } from "../core/errors";
import type { PaymentOrderState } from "../core/types";
import { checkoutRequestKey } from "./command-input";
import { type DiscrepancyEvidence, observationEvidence, snapshotEvidence } from "./discrepancy";
import {
	type DiscoveryOptions,
	type OrderFact,
	type OrderRecord,
	type ReduceResult,
	type ReducerProvider,
	reduceFacts,
} from "./order";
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

export function snapshotDiscovery(remote: Pick<PaymentOrderState, "incomplete">): Discovery {
	return snapshotIncomplete(remote) !== undefined ? discoveryDue() : {};
}

export interface LookupObservation {
	snapshot?: PaymentOrderState;
	discrepancy?: Error;
	evidence?: DiscrepancyEvidence;
	foreign?: true;
}

interface CheckedObservation extends LookupObservation {
	discovery: Discovery;
}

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

export function projectFacts(
	row: OrderRecord,
	provider: ReducerProvider,
	facts: readonly OrderFact[],
): ReduceResult {
	return reduceFacts(row, provider, facts, { owes: () => false, logger: { warn() {} } });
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
