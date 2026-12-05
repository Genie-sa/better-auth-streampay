import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { discrepancyAbout, errorMessage, observedOrderOf } from "../core/errors";
import type { PaymentProvider } from "../core/provider";
import type { PaymentMoneyOperation, PaymentOrderState, PaymentRefundState } from "../core/types";
import type { PaymentEngine } from "../plugin-types";
import { commitBlock, type EvidencePlan, evidencePlan } from "./commit";
import {
	type DiscrepancyEvidence,
	joinEvidence,
	observationEvidence,
	snapshotEvidence,
	typedEvidence,
} from "./discrepancy";
import { type RefundVerification, readLedger, type VerifiedRefund, writeLedger } from "./ledger";
import { checkObservation } from "./observation";
import type { OrderFact, OrderRecord } from "./order";
import type { OrderWhere } from "./order-store";
import {
	type ApplyFactsResult,
	applyOrderFacts,
	isForeignRefundRead,
	readRefundDetail,
} from "./reconcile";
import { snapshotFacts, snapshotIncomplete } from "./snapshot";
import { isDiscrepancy, operationFact } from "./validate";

/** Counted as submitted, before duplicates are removed. */
export const MAX_VERIFIED_REFUNDS = 50;

/** One named refund's outcome. Only `booked` moved anything into the ledger. */
export interface VerifiedRefundAnswer {
	refundId: string;
	outcome: VerifiedRefund["outcome"];
	state?: PaymentRefundState;
	amountMinor?: number;
	reason?: string;
}

interface NamedDiscrepancy {
	refundId: string;
	error: Error;
	evidence: DiscrepancyEvidence;
}

interface NamedRefundReads {
	verified: PaymentMoneyOperation[];
	outcomes: VerifiedRefundAnswer[];
	observed: PaymentOrderState[];
	discrepancies: NamedDiscrepancy[];
	discoveryDue: boolean;
	/** Taken before the first read: capture money books only for captures still at that revision. */
	plan: EvidencePlan;
}

export async function readNamedRefunds(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	order: OrderRecord,
	providerOrderId: string,
	refundIds: readonly string[],
): Promise<NamedRefundReads> {
	const result: NamedRefundReads = {
		verified: [],
		outcomes: [],
		observed: [],
		discrepancies: [],
		discoveryDue: false,
		plan: evidencePlan(order),
	};
	const observe = (refundId: string, seen: PaymentOrderState | undefined) => {
		if (seen === undefined) return undefined;
		const checked = checkObservation(
			ctx,
			provider,
			{ providerOrderId },
			order,
			order.currency,
			seen,
		);
		if (checked.snapshot) {
			result.observed.push(checked.snapshot);
			if (snapshotIncomplete(checked.snapshot) !== undefined) result.discoveryDue = true;
		} else if (checked.discrepancy) {
			result.discrepancies.push({
				refundId,
				error: checked.discrepancy,
				evidence: checked.evidence ?? {},
			});
			result.discoveryDue = true;
		} else result.discoveryDue = true;
		return checked;
	};
	for (const id of refundIds) {
		try {
			const { operation, order: seen } = await readRefundDetail(
				ctx,
				provider,
				order,
				providerOrderId,
				id,
			);
			// The adapter's order failed the checkout identity check, so the detail it supplied is not
			// this order's money either.
			if (observe(id, seen)?.foreign) {
				const reason =
					"the provider answered with an order that is not this order's checkout (another provider order or checkout request key)";
				ctx.context.logger.warn(
					`gcc-payments: ${provider.id} refund ${id} named for verification is not booked: ${reason}`,
				);
				result.outcomes.push({ refundId: id, outcome: "foreign", reason });
				continue;
			}
			const state = operation.state ?? "succeeded";
			// The reducer records no live refund of nothing, so such an answer is reported as
			// inconclusive.
			if (operation.amountMinor === 0 && state !== "failed") {
				result.outcomes.push({
					refundId: id,
					outcome: "inconclusive",
					state,
					amountMinor: 0,
					reason: "the provider reported no money and no failure for it",
				});
				continue;
			}
			result.verified.push(operation);
			result.outcomes.push({
				refundId: id,
				outcome: "booked",
				state,
				amountMinor: operation.amountMinor,
			});
		} catch (error) {
			const reason = errorMessage(error);
			observe(id, observedOrderOf(error));
			if (isDiscrepancy(error))
				result.discrepancies.push({
					refundId: id,
					error,
					evidence: joinEvidence(
						typedEvidence(error, order.currency),
						discrepancyAbout(error, id) ? observationEvidence(undefined, [], [id]) : {},
					),
				});
			ctx.context.logger.warn(
				`gcc-payments: ${provider.id} refund ${id} named for verification is not booked: ${reason}`,
			);
			result.outcomes.push({
				refundId: id,
				outcome: isForeignRefundRead(error) ? "foreign" : "unreadable",
				reason,
			});
		}
	}
	return result;
}

/** `recorded`: the block holding the reads as evidence was persisted. */
export class VerifiedRefundsRejected extends Error {
	constructor(
		readonly rejection: Error,
		readonly recorded: boolean,
	) {
		super(rejection.message, { cause: rejection });
		this.name = "VerifiedRefundsRejected";
	}
}

/** Observed orders' facts come first, so a capture seen only on an attached invoice counts. */
export async function bookVerifiedRefunds(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: PaymentProvider,
	where: OrderWhere,
	providerOrderId: string,
	reads: NamedRefundReads,
	audit: RefundVerification,
): Promise<ApplyFactsResult> {
	const readEvidence = (row: OrderRecord): DiscrepancyEvidence =>
		joinEvidence(
			observationEvidence(
				undefined,
				reads.verified.map((operation) => ({ operation, source: "detail" as const })),
			),
			...reads.observed.map((seen) => snapshotEvidence(row, seen)),
			...reads.discrepancies.map((found) => found.evidence),
		);
	const [raised] = reads.discrepancies;
	const incompleteRead = reads.discoveryDue ? { generation: randomUUID() } : undefined;
	// Travels with every block this call raises, so a capture conflict read before a later decision
	// reopens nothing.
	const capturePlan = reads.plan.captures;
	let evidence: DiscrepancyEvidence = incompleteRead ? { incompleteRead } : {};
	let observedFacts: OrderFact[] = [];
	try {
		return await applyOrderFacts(
			ctx,
			engine,
			provider,
			where,
			(row) => {
				if (row.providerOrderId !== providerOrderId)
					throw new Error("gcc-payments: order follows another provider order");
				evidence = joinEvidence(
					{ capturePlan },
					readEvidence(row),
					incompleteRead ? { incompleteRead } : {},
				);
				observedFacts = reads.observed.flatMap((seen) => snapshotFacts(row, seen));
				return {
					plan: reads.plan,
					facts: [
						...observedFacts,
						...reads.verified.map((operation) => operationFact(row, operation)),
					],
					...(incompleteRead ? { options: { incompleteRead } } : {}),
					...(raised ? { block: { error: raised.error, evidence } } : {}),
				};
			},
			(row, reduced) => {
				const written = reduced.patch?.appliedOperations;
				const ledger = readLedger(
					typeof written === "string" ? written : written === null ? null : row.appliedOperations,
				);
				ledger.refundVerifications = [...(ledger.refundVerifications ?? []), audit];
				return { appliedOperations: writeLedger(ledger) };
			},
		);
	} catch (error) {
		if (!isDiscrepancy(error)) throw error;
		// The refused refunds' IDs and money stay on the block as evidence.
		const generation = await commitBlock(
			ctx,
			{ engine, provider },
			where,
			error,
			evidence,
			reads.plan,
			{
				facts: observedFacts,
				...(incompleteRead ? { options: { incompleteRead } } : {}),
			},
		);
		throw new VerifiedRefundsRejected(error, generation !== undefined);
	}
}
