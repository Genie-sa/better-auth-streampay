import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { errorMessage } from "../core/errors";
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

type RecordWebhookEventResult =
	| { outcome: "inserted" | "reprocess" | "duplicate"; row: StoredWebhookEvent }
	| { outcome: "infra-error"; error: unknown };

const PROCESSING_LEASE_MS = 5 * 60 * 1000;

function firstOrderEvent(events: readonly PaymentWebhookEvent[]): PaymentWebhookEvent | undefined {
	return events.find((event) => "orderId" in event && event.orderId) ?? events[0];
}

/** Most significant first: one delivery can carry several events (Moyasar's `payment_refunded`). */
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

export function storedDeliveryId(row: Pick<StoredWebhookEvent, "dedupKey">): string {
	try {
		const parsed: unknown = JSON.parse(row.dedupKey);
		if (Array.isArray(parsed) && typeof parsed[1] === "string") return parsed[1];
	} catch {}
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

/** The dedupe key is unique, so concurrent deliveries of one event produce one row. */
export async function recordWebhookEvent(
	ctx: GenericEndpointContext,
	input: {
		provider: string;
		deliveryId: string;
		eventType?: string;
		events: readonly PaymentWebhookEvent[];
		payload: Record<string, unknown>;
		/** Pointers may be unsigned, so the indexed target stays empty until resolution fills it. */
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
			`gcc-payments: failed to record webhook delivery ${input.deliveryId}: ${errorMessage(createError)}`,
		);
		return { outcome: "infra-error", error: createError };
	}
}

/** Checks the stored lease, not this worker's copy, which can be stale: holders renew under one token. */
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

/** Another worker took the expired lease over. The holder stops and never enters merchant code. */
class WebhookClaimLostError extends Error {
	constructor() {
		super("gcc-payments: webhook processing lease was lost");
		this.name = "WebhookClaimLostError";
	}
}

export function isWebhookClaimLost(error: unknown): boolean {
	return error instanceof WebhookClaimLostError;
}

function renewWebhookClaim(ctx: GenericEndpointContext, row: StoredWebhookEvent): Promise<void> {
	return updateClaimed(ctx, row, { processingUntil: new Date(Date.now() + PROCESSING_LEASE_MS) });
}

/** A failed renewal is logged; the fenced check before merchant code catches a lost claim. */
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
				`gcc-payments: could not renew the webhook processing lease: ${errorMessage(error)}`,
			),
	);
}

/** A fenced renewal before the hook stops a lapsed worker; renewal during it stops a second run. */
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
		lastError: errorMessage(error).slice(0, 1000),
		processingToken: null,
		processingUntil: null,
	});
}

/** A payload pointer the provider does not sign (Tap's refund `charge_id`) is a hint only. */
export async function saveWebhookEventTarget(
	ctx: GenericEndpointContext,
	row: StoredWebhookEvent,
	target: { providerOrderId: string | null; providerOrderReferenceId: string | null },
): Promise<void> {
	await updateClaimed(ctx, row, target);
	row.providerOrderId = target.providerOrderId;
	row.providerOrderReferenceId = target.providerOrderReferenceId;
}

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
