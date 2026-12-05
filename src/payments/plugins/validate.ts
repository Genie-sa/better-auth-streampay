/**
 * The one validator for provider money operations. Every read boundary uses it: snapshot
 * operations, `fetchRefund`, `findRefund` and a command's own reply (refund and void; v1 sends no
 * capture). Shape and currency problems make the read unusable. An answer about one request is
 * also checked against that request, so an explicit foreign request key or merchant reference is
 * never taken as ours, and an amount the request could not have produced is never its outcome.
 */
import { PaymentPluginError, PaymentProviderError } from "../core/errors";
import type { PaymentMoneyOperation } from "../core/types";
import type { RefundRequest } from "./ledger";
import type { OrderFact, OrderRecord } from "./order";

const KINDS: ReadonlySet<string> = new Set(["captured", "refunded", "voided"]);

const DISCREPANCY = Symbol.for("gcc-payments.discrepancy");

/**
 * Marks an error as a provider discrepancy: a read whose money does not add up (operations beyond
 * the capture or the order amount, totals that contradict the operations, a malformed or repeated
 * operation). Reconciliation persists a block on the order when such a read is rejected (P-F).
 */
export function discrepancy<E extends Error>(error: E): E {
	Object.defineProperty(error, DISCREPANCY, { value: true, enumerable: false });
	return error;
}

/**
 * Whether an error reports provider money that does not add up: one the engine marked
 * (`discrepancy`), or a `PaymentProviderError` an adapter raised with `discrepancy: true`.
 */
export function isDiscrepancy(error: unknown): error is Error {
	if (error instanceof PaymentProviderError && error.discrepancy) return true;
	return error instanceof Error && Reflect.get(error, DISCREPANCY) === true;
}
const REFUND_STATES: ReadonlySet<string> = new Set(["pending", "succeeded", "failed", "unknown"]);

function optionalIdentity(value: unknown): boolean {
	return value === undefined || (typeof value === "string" && value.length > 0);
}

/** `PaymentMoneyOperation.requestKeyAttribution` values (round 27); absent means confirmed. */
const ATTRIBUTIONS: ReadonlySet<unknown> = new Set([undefined, "confirmed", "observed"]);

/**
 * Whether an operation's request key is only observed (`requestKeyAttribution: "observed"`, round
 * 27): a copy states it, but nothing confirmed it. Such a key never completes a pending command,
 * proves a failure or answers a lookup; it still names the operation's request against every other.
 */
export function keyObserved(operation: PaymentMoneyOperation): boolean {
	return operation.requestKey !== undefined && operation.requestKeyAttribution === "observed";
}

/** Throws when an operation is malformed or in another currency than the order. */
export function validOperation(
	order: Pick<OrderRecord, "currency">,
	operation: PaymentMoneyOperation,
): void {
	if (
		typeof operation.id !== "string" ||
		operation.id.length === 0 ||
		!KINDS.has(operation.kind) ||
		!Number.isSafeInteger(operation.amountMinor) ||
		operation.amountMinor < 0 ||
		(operation.state !== undefined && !REFUND_STATES.has(operation.state)) ||
		!optionalIdentity(operation.requestKey) ||
		!optionalIdentity(operation.reference) ||
		!ATTRIBUTIONS.has(operation.requestKeyAttribution)
	)
		throw new Error("gcc-payments: provider returned an invalid money operation");
	if (operation.currency !== order.currency)
		throw new PaymentPluginError(
			"AMOUNT_MISMATCH",
			`gcc-payments: provider operation ${operation.id} is in ${operation.currency}, not ${order.currency}`,
		);
}

/**
 * A validated operation as a fact. The identity the provider recorded (request key and merchant
 * reference) is kept, so the ledger can tell an operation of another request from an anonymous one.
 */
export function operationFact(
	order: Pick<OrderRecord, "currency">,
	operation: PaymentMoneyOperation,
	options: { request?: RefundRequest | undefined } = {},
): OrderFact {
	validOperation(order, operation);
	switch (operation.kind) {
		case "captured":
			return {
				kind: "captured",
				id: operation.id,
				amountMinor: operation.amountMinor,
				currency: operation.currency,
			};
		case "refunded":
			return {
				kind: "refund",
				id: operation.id,
				amountMinor: operation.amountMinor,
				currency: operation.currency,
				state: operation.state ?? "succeeded",
				...(operation.reference !== undefined ? { reference: operation.reference } : {}),
				...(operation.requestKey !== undefined ? { requestKey: operation.requestKey } : {}),
				...(keyObserved(operation) ? { keyObserved: true as const } : {}),
				...(options.request ? { request: options.request } : {}),
			};
		case "voided":
			return { kind: "voided", id: operation.id, amountMinor: operation.amountMinor };
	}
}

/** The request an answer claims to be about. */
export interface RequestExpectation {
	requestKey: string;
	reference?: string | undefined;
	amountMinor: number;
	currency: string;
}

/**
 * Why a refund operation cannot be evidence about this request, or undefined when it can. Its
 * recorded request key must be the request's, or, when it records none, its merchant reference must
 * be. A failure reports 0 or the full requested amount; a live refund reports a positive amount no
 * larger than what was requested.
 */
export function requestProblem(
	operation: PaymentMoneyOperation,
	request: RequestExpectation,
): string | undefined {
	if (operation.kind !== "refunded") return "it is not a refund";
	if (operation.currency !== request.currency) return "it is in another currency";
	if (!Number.isSafeInteger(operation.amountMinor)) return "its amount is invalid";
	if (operation.requestKey !== undefined) {
		if (operation.requestKey !== request.requestKey) return "it records another request key";
	} else if (
		operation.reference !== undefined &&
		request.reference !== undefined &&
		operation.reference !== request.reference
	)
		return "it records another merchant reference";
	if ((operation.state ?? "succeeded") === "failed") {
		if (operation.amountMinor !== 0 && operation.amountMinor !== request.amountMinor)
			return "a failure reports neither 0 nor the requested amount";
		return undefined;
	}
	if (operation.amountMinor <= 0 || operation.amountMinor > request.amountMinor)
		return "its amount is not a positive part of the requested amount";
	return undefined;
}

/**
 * Why a void reply's amount is unusable, or undefined. A reported amount must be a positive safe
 * integer no larger than `bound`: what the payment captured, or authorised when nothing was.
 */
export function voidAmountProblem(
	amountMinor: number | undefined,
	bound: number,
): string | undefined {
	if (amountMinor === undefined) return undefined;
	if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0)
		return "the provider reported a void amount that is not positive";
	if (amountMinor > bound)
		return `the provider reported a void of ${amountMinor} minor units on a payment of ${bound}`;
	return undefined;
}
