import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import { errorMessage } from "../core/errors";
import type { CanonicalStatus } from "../core/status";
import type { PaymentOrderState } from "../core/types";
import type { EvidenceWriter } from "./commit";
import { type CheckoutAttempt, parseCheckoutAttempt, type SavedCheckoutResult } from "./journals";
import { whileRenewing } from "./lease";
import { earlierExpiry, type OrderFact, type OrderRecord, orderById } from "./order";
import { insertUnique, mutatedRow, mutateOrder, ORDER_MODEL } from "./order-store";

const CLAIM_MS = 5 * 60 * 1000;

function conflict(message: string): never {
	throw new APIError("CONFLICT", { code: "CHECKOUT_CONFLICT", message });
}

function readCheckoutAttempt(row: OrderRecord, hash: string): CheckoutAttempt {
	const attempt = parseCheckoutAttempt(row.checkoutAttempt);
	if (!attempt) conflict("This order reference already belongs to another checkout");
	if (attempt.hash !== hash) conflict("Checkout reference was already used with different input");
	return attempt;
}

export type ReservedCheckout =
	| { kind: "created"; row: OrderRecord; attempt: CheckoutAttempt }
	| { kind: "replay"; row: OrderRecord; attempt: CheckoutAttempt }
	| { kind: "resume"; row: OrderRecord; attempt: CheckoutAttempt }
	| { kind: "uncertain"; row: OrderRecord; attempt: CheckoutAttempt };

type CheckoutReservationData = Pick<
	OrderRecord,
	"userId" | "provider" | "orderReferenceId" | "amountMinor" | "currency"
> & {
	metadata?: string;
	redirectUrls: string;
	returnTokenHash: string;
};

interface CheckoutSeed {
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

/** No hosted page: that is a bearer link and is never stored. */
interface RecordedCheckout {
	result: SavedCheckoutResult;
	facts?: OrderFact[];
	observed?: PaymentOrderState | undefined;
	writer: EvidenceWriter;
}

export async function recordCheckoutResult(
	ctx: GenericEndpointContext,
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
		const patch =
			recorded.observed !== undefined
				? recorded.writer.observed(bound, recorded.observed, recorded.facts).patch
				: recorded.writer.facts(bound, recorded.facts ?? []);
		attempt = {
			...latest,
			result,
			processingToken: token,
			processingUntil: Date.now() + CLAIM_MS,
		};
		const pending = patch?.expiresAt;
		const expiresAt = earlierExpiry(
			pending instanceof Date ? pending : current.expiresAt,
			result.expiresAt,
		);
		return {
			...patch,
			providerOrderId: result.providerOrderId,
			providerCheckoutId: result.providerCheckoutId,
			...(expiresAt ? { expiresAt } : {}),
			checkoutAttempt: JSON.stringify(attempt),
			updatedAt: new Date(),
		};
	});
	return { row: mutatedRow(mutation), attempt };
}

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
				`gcc-payments: could not renew the checkout hook claim: ${errorMessage(error)}`,
			),
	);
}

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

/** Tap can decline a checkout at create. */
export function createTimeFacts(status: CanonicalStatus): OrderFact[] {
	return status === "declined" || status === "expired" || status === "canceled"
		? [{ kind: "status", status }]
		: [];
}
