/**
 * The operator's `verify-refunds` action (round 17, engine important 4): books named native refunds
 * that the provider's order read cannot reach (a refund history past the adapter's documented bound,
 * such as Tap's 1,000-refund list limit, or a refund the list does not show yet), from each refund's
 * own provider read. It moves no money: nothing is dispatched, and a refund is booked exactly as a
 * reconciliation would book the same read.
 *
 * Round 18 (engine blocker 2, important 1 and important 3): the order an adapter read to answer
 * (`PaymentRefundDetail.order`, or the order attached to a refusal) is checked and booked in the same
 * guarded write as the named refunds, with its block evidence and its incomplete-discovery marker; a
 * typed discrepancy a named read raised blocks the order in that same write, requiring the named ID
 * when the discrepancy is attributable to it; and a zero-money observation that is not a failure is
 * reported `inconclusive`, never `booked`.
 */
import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { discrepancyAbout, observedOrderOf } from "../core/errors";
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

/**
 * At most this many refund IDs per `verify-refunds` call, counted as submitted (before duplicates
 * are removed): the request schema refuses a longer list.
 */
export const MAX_VERIFIED_REFUNDS = 50;

/**
 * One named refund's outcome as the call answers it (round 18: `refundId`, like every other admin
 * refund entry). `booked`: its own provider read passed every check and was recorded in the call's
 * write, with the state and amount it showed. `inconclusive`: the read passed every check but showed
 * no money and no failure (an `unknown` refund of 0, such as Moyasar's answer for an unsettled
 * payment), so the ledger records nothing; `state` and `amountMinor` say what the provider reported.
 * `unreadable`: the read failed (a transport failure, an unreadable body, an adapter's refusal that
 * is not about identity, a typed discrepancy). `foreign`: the read answered for another refund, order,
 * currency or merchant account (the engine's checks, or the adapter's identity refusal,
 * `isIdentityRefusal`). Only `booked` moved anything into the ledger.
 */
export interface VerifiedRefundAnswer {
	refundId: string;
	outcome: VerifiedRefund["outcome"];
	/** What the provider's read showed, for a `booked` or `inconclusive` refund. */
	state?: PaymentRefundState;
	amountMinor?: number;
	/** Why the refund was not booked (the read's failure, or the check it failed). */
	reason?: string;
}

/** A discrepancy one named read raised, or an order it returned showed, for the batch's block. */
interface NamedDiscrepancy {
	refundId: string;
	error: Error;
	evidence: DiscrepancyEvidence;
}

/** What the reads of a `verify-refunds` call established, before its write. */
export interface NamedRefundReads {
	/** The refunds whose own read passed every check and carries money or a failure, to book. */
	verified: PaymentMoneyOperation[];
	/** Every named ID's outcome, in the order named. */
	outcomes: VerifiedRefundAnswer[];
	/** Orders the reads returned or attached that passed the checks, booked in the same write. */
	observed: PaymentOrderState[];
	/** Discrepancies the reads raised or their orders showed: blocked in the same write. */
	discrepancies: NamedDiscrepancy[];
	/** An order a read returned was incomplete, rejected or unusable: discovery stays due. */
	discoveryDue: boolean;
	/**
	 * The plan captured from the order before the first read (round 23, engine blocker 3 and important
	 * 9): the call's write books the reads' capture money, and raises their capture conflicts, only for
	 * captures still at the revision they were read under.
	 */
	plan: EvidencePlan;
}

/**
 * Reads each named refund on its own (`fetchRefund`) and checks it like reconciliation does
 * (`readRefundDetail`): a refund, of that ID, of this provider order, in the order's currency. A read
 * that fails is `unreadable`; one that answers for another refund, order, currency or merchant is
 * `foreign`. Neither is booked. The order an adapter returned with an answer or attached to its
 * refusal is checked like reconciliation checks it (`checkObservation`: checkout identity, amount,
 * currency): a usable one is booked in the call's write, one whose money does not add up blocks the
 * order in that write with its evidence, and an incomplete or unusable one keeps discovery due. A
 * read that throws a typed discrepancy is reported `unreadable`, and its block is raised in the
 * call's write, requiring the named ID when the discrepancy is attributable to it. Reads run one
 * after another.
 */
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
			// The order the adapter read to answer failed the checkout identity check (round 19, engine
			// blocker 5): the detail it supplied has that order as its provenance, so it is not this
			// order's money either. Nothing from it is booked; discovery stays due.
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
			// The reducer records no live refund of nothing: such an answer is reported for what it is.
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
			const reason = error instanceof Error ? error.message : String(error);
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

/**
 * A batch write the reducer refused as a discrepancy (the refunds would exceed the capture, say): the
 * refused refunds were not booked and no audit was appended. `recorded`: the block that holds the reads
 * as evidence was persisted through the guarded commit, with the proof the reads established (best
 * effort, `commitBlock`).
 */
export class VerifiedRefundsRejected extends Error {
	constructor(
		readonly rejection: Error,
		readonly recorded: boolean,
	) {
		super(rejection.message, { cause: rejection });
		this.name = "VerifiedRefundsRejected";
	}
}

/**
 * Books the verified refunds, the orders the reads returned, and the call's audit
 * (`Ledger.refundVerifications`) in one version-guarded write against the latest row
 * (`applyOrderFacts`): recording a refund the ledger already holds in the same state is a no-op, so a
 * repeated call books nothing twice, and the callbacks the booked facts owe are owed in the same
 * write. The observed orders' facts come first, so a capture first seen on an attached invoice counts
 * when the named refunds are judged against the capture. A discrepancy a read raised or an order
 * showed is blocked in this same write, with every read's evidence, and an incomplete or unusable
 * observation records the incomplete-discovery marker in it too. A write the reducer refuses as a
 * discrepancy throws `VerifiedRefundsRejected` after recording its block with the reads as evidence.
 */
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
	// An incomplete, rejected or unusable observation keeps discovery due in the batch's write, and in
	// the block's own write when the batch is refused (round 19, important 5).
	const incompleteRead = reads.discoveryDue ? { generation: randomUUID() } : undefined;
	// The reads' plan travels with every block this call raises (round 23, engine important 9): a
	// capture conflict read before a later confirmation or decision reopens nothing.
	const capturePlan = reads.plan.captures;
	let evidence: DiscrepancyEvidence = incompleteRead ? { incompleteRead } : {};
	/** The facts of the orders the reads returned, as the latest attempt computed them. */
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
					// The one guarded commit checks the reads' capture money against this plan (round 23,
					// engine blocker 3) and books a typed block's proven captures (important 10).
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
		// The batch is refused (round 24, engine blocker 4): the block, the proof it carries and the
		// orders the reads returned are committed together under the reads' plan, without the refused
		// refunds, whose IDs and money stay on the block as evidence. A typed conflict a read raised
		// joins through its evidence (`captures`), so its proven capture books once.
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
