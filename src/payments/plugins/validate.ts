/** The one validator for provider money operations, used at every read boundary. */
import { PaymentPluginError, PaymentProviderError } from "../core/errors";
import type { PaymentMoneyOperation } from "../core/types";
import type { RefundRequest } from "./ledger";
import type { OrderFact, OrderRecord } from "./order";

const KINDS: ReadonlySet<string> = new Set(["captured", "refunded", "voided"]);

const DISCREPANCY = Symbol.for("gcc-payments.discrepancy");

export function discrepancy<E extends Error>(error: E): E {
	Object.defineProperty(error, DISCREPANCY, { value: true, enumerable: false });
	return error;
}

export function isDiscrepancy(error: unknown): error is Error {
	if (error instanceof PaymentProviderError && error.discrepancy) return true;
	return error instanceof Error && Reflect.get(error, DISCREPANCY) === true;
}
const REFUND_STATES: ReadonlySet<string> = new Set(["pending", "succeeded", "failed", "unknown"]);

function optionalIdentity(value: unknown): boolean {
	return value === undefined || (typeof value === "string" && value.length > 0);
}

const ATTRIBUTIONS: ReadonlySet<unknown> = new Set([undefined, "confirmed", "observed"]);

/** Such a key never completes a pending command, proves a failure or answers a lookup. */
export function keyObserved(operation: PaymentMoneyOperation): boolean {
	return operation.requestKey !== undefined && operation.requestKeyAttribution === "observed";
}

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

/** Keeps the recorded request key and reference, so the ledger tells another request's operation apart. */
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

interface RequestExpectation {
	requestKey: string;
	reference?: string | undefined;
	amountMinor: number;
	currency: string;
}

/** A failure reports 0 or the full amount; a live refund reports a positive amount within the request. */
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

/** `bound` is what the payment captured, or authorised when nothing was. */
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
