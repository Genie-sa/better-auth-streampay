import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import type { PaymentWebhookEvent, PaymentWebhookEventKind } from "../core/types";
import { whileRenewing } from "./lease";
import { insertUnique, WEBHOOK_EVENT_MODEL } from "./order-store";

export type WebhookEventStatus = "received" | "processing" | "processed" | "failed" | "ignored";

export interface StoredWebhookEvent {
	id: string;
	provider: string;
	providerOrderId?: string | null;
	providerOrderReferenceId?: string | null;
	eventKind: string;
	eventType: string;
	dedupKey: string;
	receivedAt: Date;
	/** The adapter-sanitized payload. Raw bodies are never stored: Moyasar's carry a secret. */
	payload?: string | null;
	status: WebhookEventStatus | (string & {});
	attempts: number;
	processingToken?: string | null;
	processingUntil?: Date | null;
	deliveryState?: string | null;
	processedAt?: Date | null;
	lastError?: string | null;
}

export type RecordWebhookEventResult =
	| { outcome: "inserted" | "reprocess" | "duplicate"; row: StoredWebhookEvent }
	| { outcome: "infra-error"; error: unknown };

const PROCESSING_LEASE_MS = 5 * 60 * 1000;

function firstOrderEvent(events: readonly PaymentWebhookEvent[]): PaymentWebhookEvent | undefined {
	return events.find((event) => "orderId" in event && event.orderId) ?? events[0];
}

/**
 * Most significant first. One delivery can carry several events (Moyasar's `payment_refunded`
 * maps to captured + refunded), and the inbox row should be labelled by the one it is about.
 */
const KIND_PRIORITY: readonly PaymentWebhookEventKind[] = [
	"refunded",
	"voided",
	"canceled",
	"expired",
	"declined",
	"captured",
	"authorized",
	"updated",
	"unknown",
];

export function primaryEvent(
	events: readonly PaymentWebhookEvent[],
): PaymentWebhookEvent | undefined {
	for (const kind of KIND_PRIORITY) {
		const event = events.find((candidate) => candidate.kind === kind);
		if (event) return event;
	}
	return undefined;
}

function storageDedupKey(provider: string, deliveryId: string): string {
	return JSON.stringify([provider, deliveryId]);
}

/** The provider's delivery ID, as `verifyWebhook` returned it, from a stored row. */
export function storedDeliveryId(row: Pick<StoredWebhookEvent, "dedupKey">): string {
	try {
		const parsed: unknown = JSON.parse(row.dedupKey);
		if (Array.isArray(parsed) && typeof parsed[1] === "string") return parsed[1];
	} catch {
		// Rows are always written by storageDedupKey; fall through for anything else.
	}
	return row.dedupKey;
}

async function findDelivery(
	ctx: GenericEndpointContext,
	provider: string,
	deliveryId: string,
): Promise<StoredWebhookEvent | null> {
	const row = await ctx.context.adapter.findOne<StoredWebhookEvent>({
		model: WEBHOOK_EVENT_MODEL,
		where: [{ field: "dedupKey", value: storageDedupKey(provider, deliveryId) }],
	});
	return row && row.provider === provider ? row : null;
}

function classify(row: StoredWebhookEvent): RecordWebhookEventResult {
	return row.status === "processed" || row.status === "ignored"
		? { outcome: "duplicate", row }
		: { outcome: "reprocess", row };
}

/**
 * Records a verified delivery once per provider delivery ID, before anything acts on it. The
 * dedupe key is unique in the database, so concurrent deliveries of the same event produce one row;
 * the losers process (or acknowledge) the winner's row and its stored payload.
 */
export async function recordWebhookEvent(
	ctx: GenericEndpointContext,
	input: {
		provider: string;
		deliveryId: string;
		/** The provider's own event name, when the adapter reports one. */
		eventType?: string;
		events: readonly PaymentWebhookEvent[];
		payload: Record<string, unknown>;
		/**
		 * The adapter resolves the delivery's order from an authoritative read
		 * (`resolveWebhookTarget`): the payload's own pointers may be unsigned, so the indexed target
		 * stays empty until that resolution fills it.
		 */
		resolvesTarget?: boolean;
	},
): Promise<RecordWebhookEventResult> {
	const existing = await findDelivery(ctx, input.provider, input.deliveryId);
	if (existing) return classify(existing);
	const first = input.resolvesTarget ? undefined : firstOrderEvent(input.events);
	const primary = primaryEvent(input.events);
	const dedupKey = storageDedupKey(input.provider, input.deliveryId);
	try {
		const inserted = await insertUnique<StoredWebhookEvent>(
			ctx,
			WEBHOOK_EVENT_MODEL,
			{
				provider: input.provider,
				providerOrderId: first && "orderId" in first ? (first.orderId ?? null) : null,
				providerOrderReferenceId:
					first && "orderReferenceId" in first ? (first.orderReferenceId ?? null) : null,
				eventKind: primary?.kind ?? "none",
				eventType:
					input.eventType ??
					(primary ? ("eventType" in primary ? primary.eventType : primary.kind) : "none"),
				dedupKey,
				receivedAt: new Date(),
				payload: JSON.stringify(input.payload),
				status: "received",
				attempts: 0,
			},
			[{ field: "dedupKey", value: dedupKey }],
			"receivedAt",
		);
		if (inserted.won) return { outcome: "inserted", row: inserted.row };
		if (inserted.row && inserted.row.provider === input.provider) return classify(inserted.row);
		throw new Error("gcc-payments: webhook delivery key is held by an unreadable row");
	} catch (createError) {
		ctx.context.logger.error(
			`gcc-payments: failed to record webhook delivery ${input.deliveryId}: ${createError instanceof Error ? createError.message : createError}`,
		);
		return { outcome: "infra-error", error: createError };
	}
}

/**
 * Takes the processing lease; null when another worker holds a live one. The guarded update checks
 * the stored lease, not this worker's copy of it: a holder renews its lease under the same token, so
 * a copy read before a renewal can show a deadline that has passed while the stored one has not.
 */
export async function claimWebhookEvent(
	ctx: GenericEndpointContext,
	row: StoredWebhookEvent,
): Promise<StoredWebhookEvent | null> {
	const now = new Date();
	if (
		row.status === "processing" &&
		row.processingUntil &&
		new Date(row.processingUntil).getTime() > now.getTime()
	)
		return null;
	return ctx.context.adapter.incrementOne<StoredWebhookEvent>({
		model: WEBHOOK_EVENT_MODEL,
		where: [
			{ field: "id", value: row.id },
			{ field: "status", value: row.status },
			...(row.processingToken ? [{ field: "processingToken", value: row.processingToken }] : []),
			// A lease taken over must have expired in storage too.
			...(row.processingUntil
				? [{ field: "processingUntil", operator: "lte" as const, value: now }]
				: []),
		],
		increment: { attempts: 1 },
		set: {
			status: "processing",
			processingToken: randomUUID(),
			processingUntil: new Date(Date.now() + PROCESSING_LEASE_MS),
		},
	});
}

/**
 * The fenced write that says a worker no longer holds a delivery's processing claim: another worker
 * took the expired lease over (or the row was finished). The holder stops: it writes nothing more for
 * the delivery and never enters merchant code (round 17, engine important 2).
 */
export class WebhookClaimLostError extends Error {
	constructor() {
		super("gcc-payments: webhook processing lease was lost");
		this.name = "WebhookClaimLostError";
	}
}

/** Whether `error` is a lost processing claim (`WebhookClaimLostError`). */
export function isWebhookClaimLost(error: unknown): boolean {
	return error instanceof WebhookClaimLostError;
}

/** Extends the delivery's processing lease, fenced by its token; throws `WebhookClaimLostError`. */
export function renewWebhookClaim(
	ctx: GenericEndpointContext,
	row: StoredWebhookEvent,
): Promise<void> {
	return updateClaimed(ctx, row, { processingUntil: new Date(Date.now() + PROCESSING_LEASE_MS) });
}

/**
 * Runs the engine's work on a delivery (target resolution, reconciliation, callback delivery) while
 * its processing lease is renewed (round 17, engine important 2), so a slow provider read does not
 * let the lease lapse under a healthy worker. A failed renewal is logged; the fenced check before
 * merchant code (`whileHoldingWebhookClaim`) catches a claim that was lost meanwhile.
 */
export function whileWorkingOnWebhookClaim<T>(
	ctx: GenericEndpointContext,
	row: StoredWebhookEvent,
	run: () => Promise<T>,
): Promise<T> {
	return whileRenewing(
		run,
		() => renewWebhookClaim(ctx, row),
		PROCESSING_LEASE_MS / 3,
		(error) =>
			ctx.context.logger.warn(
				`gcc-payments: could not renew the webhook processing lease: ${error instanceof Error ? error.message : error}`,
			),
	);
}

/**
 * Runs merchant code (`onPayload`) under the delivery's processing lease. The lease is first renewed
 * by a write fenced by its token (round 17, engine important 2): a worker whose lease lapsed during
 * the work before the hook, and was taken over by another worker, gets `WebhookClaimLostError` and
 * never enters the hook. The lease is then renewed while the hook runs, so a retry of the same
 * delivery does not start a second invocation while a slow but healthy one keeps renewing. A renewal
 * that fails while the hook runs (storage unavailable) is logged and the hook keeps running; once its
 * lease lapses another worker may take the delivery over, so delivery stays at-least-once (the
 * delivery ID lets merchant code deduplicate).
 */
export async function whileHoldingWebhookClaim<T>(
	ctx: GenericEndpointContext,
	row: StoredWebhookEvent,
	run: () => Promise<T>,
): Promise<T> {
	await renewWebhookClaim(ctx, row);
	return whileWorkingOnWebhookClaim(ctx, row, run);
}

async function updateClaimed(
	ctx: GenericEndpointContext,
	row: StoredWebhookEvent,
	update: Record<string, unknown>,
): Promise<void> {
	const result = await ctx.context.adapter.incrementOne<StoredWebhookEvent>({
		model: WEBHOOK_EVENT_MODEL,
		where: [
			{ field: "id", value: row.id },
			{ field: "processingToken", value: row.processingToken ?? null },
		],
		increment: {},
		set: update,
	});
	if (!result) throw new WebhookClaimLostError();
}

export async function markWebhookEventProcessed(
	ctx: GenericEndpointContext,
	row: StoredWebhookEvent,
	status: "processed" | "ignored" = "processed",
): Promise<void> {
	await updateClaimed(ctx, row, {
		status,
		processedAt: new Date(),
		lastError: null,
		processingToken: null,
		processingUntil: null,
	});
}

export async function markWebhookEventFailed(
	ctx: GenericEndpointContext,
	row: StoredWebhookEvent,
	error: unknown,
): Promise<void> {
	await updateClaimed(ctx, row, {
		status: "failed",
		lastError: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
		processingToken: null,
		processingUntil: null,
	});
}

/**
 * Replaces the order pointers recorded from the payload with the ones an authoritative read
 * resolved (`resolveWebhookTarget`). A payload pointer the provider does not sign (Tap's refund
 * `charge_id`) is a hint only; the row should name the order the delivery was processed against.
 */
export async function saveWebhookEventTarget(
	ctx: GenericEndpointContext,
	row: StoredWebhookEvent,
	target: { providerOrderId: string | null; providerOrderReferenceId: string | null },
): Promise<void> {
	await updateClaimed(ctx, row, target);
	row.providerOrderId = target.providerOrderId;
	row.providerOrderReferenceId = target.providerOrderReferenceId;
}

/** Saves per-delivery progress and renews the lease under a fresh token. */
export async function saveWebhookDeliveryState(
	ctx: GenericEndpointContext,
	row: StoredWebhookEvent,
	state: unknown,
): Promise<void> {
	const processingToken = randomUUID();
	await updateClaimed(ctx, row, {
		deliveryState: JSON.stringify(state),
		processingUntil: new Date(Date.now() + PROCESSING_LEASE_MS),
		processingToken,
	});
	row.processingToken = processingToken;
}
