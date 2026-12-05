import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import type { CanonicalStatus } from "../core/status";
import type { PaymentOrderState } from "../core/types";
import type { PaymentEngine } from "../plugin-types";
import { type EvidencePlan, evidencePatch } from "./commit";
import { type CheckoutAttempt, parseCheckoutAttempt, type SavedCheckoutResult } from "./journals";
import { whileRenewing } from "./lease";
import { observedPatch } from "./observation";
import {
	earlierExpiry,
	type OrderFact,
	type OrderRecord,
	orderById,
	type ReducerProvider,
} from "./order";
import { insertUnique, mutatedRow, mutateOrder, ORDER_MODEL } from "./order-store";

export {
	type CheckoutAttempt,
	parseCheckoutAttempt,
	type SavedCheckoutResult,
} from "./journals";

export const CLAIM_MS = 5 * 60 * 1000;

function conflict(message: string): never {
	throw new APIError("CONFLICT", { code: "CHECKOUT_CONFLICT", message });
}

export function readCheckoutAttempt(row: OrderRecord, hash: string): CheckoutAttempt {
	const attempt = parseCheckoutAttempt(row.checkoutAttempt);
	if (!attempt) conflict("This order reference already belongs to another checkout");
	if (attempt.hash !== hash) conflict("Checkout reference was already used with different input");
	return attempt;
}

/**
 * Where a checkout request stands. An order reference has exactly one provider checkout, so every
 * request after the first answers about that checkout and never creates another.
 */
export type ReservedCheckout =
	/** A new reservation owns the provider call. */
	| { kind: "created"; row: OrderRecord; attempt: CheckoutAttempt }
	/** The checkout is recorded and its integration hook has run: answer from a fresh read. */
	| { kind: "replay"; row: OrderRecord; attempt: CheckoutAttempt }
	/** The checkout is recorded but its integration hook is owed: this request now owns it. */
	| { kind: "resume"; row: OrderRecord; attempt: CheckoutAttempt }
	/** The provider call's outcome is unknown and its owner is gone. */
	| { kind: "uncertain"; row: OrderRecord; attempt: CheckoutAttempt };

export type CheckoutReservationData = Pick<
	OrderRecord,
	"userId" | "provider" | "orderReferenceId" | "amountMinor" | "currency"
> & {
	metadata?: string;
	redirectUrls: string;
	returnTokenHash: string;
};

/** The identity of the checkout, fixed before the provider is called. */
export interface CheckoutSeed {
	requestKey: string;
	tokenNonce: string;
}

function sameOwner(row: OrderRecord, data: CheckoutReservationData): boolean {
	return (
		(row.userId ?? null) === (data.userId ?? null) &&
		row.provider === data.provider &&
		row.amountMinor === data.amountMinor &&
		row.currency === data.currency
	);
}

/**
 * Persists the checkout intent (owner, reference, expected amount and currency, validated redirect
 * destinations, input fingerprint, request key and return token) before any provider call, or
 * classifies the existing one. The order reference is unique in the database, so two requests whose
 * initial reads both miss still produce exactly one reservation.
 */
export async function reserveCheckoutOrder(
	ctx: GenericEndpointContext,
	data: CheckoutReservationData,
	hash: string,
	seed: CheckoutSeed,
): Promise<ReservedCheckout> {
	const where = [{ field: "orderReferenceId", value: data.orderReferenceId }];
	let existing = await ctx.context.adapter.findOne<OrderRecord>({ model: ORDER_MODEL, where });
	if (!existing) {
		const now = Date.now();
		const attempt: CheckoutAttempt = {
			hash,
			requestKey: seed.requestKey,
			tokenNonce: seed.tokenNonce,
			startedAt: now,
			processingToken: randomUUID(),
			processingUntil: now + CLAIM_MS,
		};
		const inserted = await insertUnique<OrderRecord>(
			ctx,
			ORDER_MODEL,
			{
				...data,
				status: "new",
				capturedAmountMinor: 0,
				refundedAmountMinor: 0,
				pendingRefundAmountMinor: 0,
				voidedAmountMinor: 0,
				canceledAmountMinor: 0,
				reconcileAttempts: 0,
				version: 0,
				checkoutAttempt: JSON.stringify(attempt),
				createdAt: new Date(now),
				updatedAt: new Date(now),
			},
			where,
		);
		if (inserted.won) return { kind: "created", row: { ...inserted.row }, attempt };
		existing = inserted.row;
		if (!existing) conflict("Checkout creation is already in progress for this reference");
	}
	// A foreign owner learns nothing about the order beyond the reference being taken.
	if (!sameOwner(existing, data))
		conflict("This order reference already belongs to another checkout");
	const attempt = readCheckoutAttempt(existing, hash);
	if (!attempt.result) {
		if (attempt.processingToken && (attempt.processingUntil ?? 0) > Date.now())
			conflict("Checkout creation is already in progress for this reference");
		return { kind: "uncertain", row: { ...existing }, attempt };
	}
	if (attempt.result.status === "declined" || attempt.hooked)
		return { kind: "replay", row: { ...existing }, attempt };
	return claimHook(ctx, existing, attempt, hash);
}

/** Takes the claim to run the checkout's integration hook, or reports that it already ran. */
async function claimHook(
	ctx: GenericEndpointContext,
	existing: OrderRecord,
	attempt: CheckoutAttempt,
	hash: string,
): Promise<ReservedCheckout> {
	let claimed = attempt;
	const token = randomUUID();
	const mutation = await mutateOrder<OrderRecord>(ctx, orderById(existing.id), (current) => {
		const latest = readCheckoutAttempt(current, hash);
		if (!latest.result) conflict("Checkout changed while it was being resumed");
		if (latest.hooked) {
			claimed = latest;
			return null;
		}
		if (latest.processingToken && (latest.processingUntil ?? 0) > Date.now())
			conflict("Checkout integration delivery is already in progress");
		claimed = { ...latest, processingToken: token, processingUntil: Date.now() + CLAIM_MS };
		return { checkoutAttempt: JSON.stringify(claimed), updatedAt: new Date() };
	});
	return {
		kind: claimed.hooked ? "replay" : "resume",
		row: mutatedRow(mutation),
		attempt: claimed,
	};
}

/**
 * The provider checkout an order follows, from its create response or from recovery. Its hosted
 * page is not part of it: that is a bearer link, handed to the payer and never stored.
 */
export interface RecordedCheckout {
	result: SavedCheckoutResult;
	/** Create-time status facts, applied through the same reducer and outbox as later reads. */
	facts?: OrderFact[];
	/**
	 * The order the create response (or its same-key replay) showed (`PaymentCheckoutResult.order`,
	 * round 15): checked against the order it binds and booked in the binding write, with its
	 * discovery marker when it is incomplete, or a block when its money does not add up.
	 */
	observed?: PaymentOrderState | undefined;
	/**
	 * The plan taken from the row before the create request (or the recovery's search) was sent (round
	 * 24, engine blocker 2): the binding write commits the response's evidence under it, so a capture a
	 * webhook confirmed or a decision settled meanwhile is never restored by an older response.
	 */
	plan: EvidencePlan;
}

/**
 * Records the provider checkout under the request's claim. The guarded write is the create-result
 * compare-and-set: the same claim and request key, and no other provider order bound meanwhile.
 * Create-time status (a decline) goes through the one guarded commit under the pre-create plan
 * (round 24), so it owes the same callbacks as a later read, and so does the order the create
 * response showed (`RecordedCheckout.observed`).
 */
export async function recordCheckoutResult(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	row: OrderRecord,
	hash: string,
	owned: CheckoutAttempt,
	recorded: RecordedCheckout,
): Promise<{ row: OrderRecord; attempt: CheckoutAttempt }> {
	const token = owned.processingToken;
	const { result } = recorded;
	let attempt = owned;
	const mutation = await mutateOrder<OrderRecord>(ctx, orderById(row.id), (current) => {
		const latest = readCheckoutAttempt(current, hash);
		if (
			!token ||
			latest.processingToken !== token ||
			latest.requestKey !== owned.requestKey ||
			latest.result
		)
			conflict("Checkout claim was lost before its result was recorded");
		if (current.providerOrderId && current.providerOrderId !== result.providerOrderId)
			throw new Error(
				"gcc-payments: the provider answered with another checkout than the one already bound",
			);
		const bound: OrderRecord = { ...current, providerOrderId: result.providerOrderId };
		// What the create response showed lands in the binding write itself (round 15): a replay of a
		// checkout that has moved on can carry captured and refunded money a later read may lag.
		const reduced = {
			patch:
				recorded.observed !== undefined
					? observedPatch(ctx, engine, provider, bound, recorded.observed, recorded.facts ?? [], {
							plan: recorded.plan,
						}).patch
					: evidencePatch(ctx, engine, provider, bound, {
							facts: recorded.facts ?? [],
							plan: recorded.plan,
						}),
		};
		attempt = {
			...latest,
			result,
			processingToken: token,
			processingUntil: Date.now() + CLAIM_MS,
		};
		// The earlier deadline wins, as on every later read (`earlierExpiry`).
		const pending = reduced.patch?.expiresAt;
		const expiresAt = earlierExpiry(
			pending instanceof Date ? pending : current.expiresAt,
			result.expiresAt,
		);
		return {
			...reduced.patch,
			providerOrderId: result.providerOrderId,
			providerCheckoutId: result.providerCheckoutId,
			...(expiresAt ? { expiresAt } : {}),
			checkoutAttempt: JSON.stringify(attempt),
			updatedAt: new Date(),
		};
	});
	return { row: mutatedRow(mutation), attempt };
}

/** Takes the processing claim of a checkout whose create outcome was lost, to recover it. */
export async function claimUncertainCheckout(
	ctx: GenericEndpointContext,
	row: OrderRecord,
	hash: string,
): Promise<{ row: OrderRecord; attempt: CheckoutAttempt }> {
	let claimed: CheckoutAttempt | undefined;
	const token = randomUUID();
	const mutation = await mutateOrder<OrderRecord>(ctx, orderById(row.id), (current) => {
		const latest = readCheckoutAttempt(current, hash);
		if (latest.result) conflict("Checkout changed while it was being recovered");
		if (latest.processingToken && (latest.processingUntil ?? 0) > Date.now())
			conflict("Checkout creation is already in progress for this reference");
		claimed = { ...latest, processingToken: token, processingUntil: Date.now() + CLAIM_MS };
		return { checkoutAttempt: JSON.stringify(claimed), updatedAt: new Date() };
	});
	if (!claimed) throw new Error("gcc-payments: checkout recovery claim produced no outcome");
	return { row: mutatedRow(mutation), attempt: claimed };
}

/**
 * Runs the checkout's integration hook under its claim, renewed while the hook runs and fenced by
 * the claim token, so a retry of the checkout never starts a second invocation while a slow but
 * healthy one is still running.
 */
export function whileHoldingCheckoutClaim<T>(
	ctx: GenericEndpointContext,
	row: OrderRecord,
	hash: string,
	owned: CheckoutAttempt,
	run: () => Promise<T>,
): Promise<T> {
	const token = owned.processingToken;
	return whileRenewing(
		run,
		() =>
			mutateOrder<OrderRecord>(ctx, orderById(row.id), (current) => {
				const latest = readCheckoutAttempt(current, hash);
				if (!token || latest.processingToken !== token) return null;
				const renewed = { ...latest, processingUntil: Date.now() + CLAIM_MS };
				return { checkoutAttempt: JSON.stringify(renewed), updatedAt: new Date() };
			}),
		CLAIM_MS / 3,
		(error) =>
			ctx.context.logger.warn(
				`gcc-payments: could not renew the checkout hook claim: ${error instanceof Error ? error.message : error}`,
			),
	);
}

/** Marks the checkout's hook as delivered, ending the claim. */
export async function finishHook(
	ctx: GenericEndpointContext,
	row: OrderRecord,
	hash: string,
	owned: CheckoutAttempt,
): Promise<OrderRecord> {
	const token = owned.processingToken;
	const mutation = await mutateOrder<OrderRecord>(ctx, orderById(row.id), (current) => {
		const latest = readCheckoutAttempt(current, hash);
		if (!token || latest.processingToken !== token) conflict("Checkout integration claim was lost");
		const { processingToken: _token, processingUntil: _until, ...rest } = latest;
		return {
			checkoutAttempt: JSON.stringify({ ...rest, hooked: true } satisfies CheckoutAttempt),
			updatedAt: new Date(),
		};
	});
	return mutatedRow(mutation);
}

/** Ends a claim without finishing the checkout, so the next request can take it over. */
export async function releaseCheckoutClaim(
	ctx: GenericEndpointContext,
	row: OrderRecord,
	hash: string,
	owned: CheckoutAttempt,
): Promise<void> {
	const token = owned.processingToken;
	await mutateOrder<OrderRecord>(ctx, orderById(row.id), (current) => {
		const latest = readCheckoutAttempt(current, hash);
		if (!token || latest.processingToken !== token) return null;
		const { processingToken: _token, processingUntil: _until, ...rest } = latest;
		return { checkoutAttempt: JSON.stringify(rest), updatedAt: new Date() };
	});
}

/**
 * Deletes a reservation the provider refused before creating anything, freeing the reference. Only
 * the initial create may call it: a refused replay proves nothing about the original request,
 * which may have created a checkout.
 */
export async function discardRejectedCheckout(
	ctx: GenericEndpointContext,
	row: OrderRecord,
	hash: string,
	owned: CheckoutAttempt,
): Promise<void> {
	const token = owned.processingToken;
	const current = await ctx.context.adapter.findOne<OrderRecord>({
		model: ORDER_MODEL,
		where: [{ field: "id", value: row.id }],
	});
	if (!current || !token) return;
	const attempt = readCheckoutAttempt(current, hash);
	if (attempt.result || attempt.processingToken !== token || current.providerOrderId) return;
	await ctx.context.adapter.delete({
		model: ORDER_MODEL,
		where: [
			{ field: "id", value: row.id },
			{ field: "version", value: current.version ?? 0 },
		],
	});
}

/** The status facts a create response carries: a checkout can be declined at create (Tap). */
export function createTimeFacts(status: CanonicalStatus): OrderFact[] {
	switch (status) {
		case "declined":
		case "expired":
		case "canceled":
			return [{ kind: "status", status }];
		default:
			return [];
	}
}
