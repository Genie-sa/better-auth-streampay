import type { GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { errorMessage, PAYMENT_ERROR_CODES, PaymentProviderError } from "../core/errors";
import { isRecord } from "../core/guards";
import type { PaymentProvider, WebhookHandshakeResult } from "../core/provider";
import type {
	PaymentMoneyOperation,
	PaymentOrderState,
	PaymentVerifyWebhookResult,
	PaymentWebhookEvent,
} from "../core/types";
import type { PaymentEngine, PaymentOptions } from "../plugin-types";
import { CALLBACK_NAMES, type PaymentCallbacks } from "./callbacks";
import { checkoutRequestKey } from "./command-input";
import { type EvidencePlan, evidencePlan } from "./commit";
import { type OrderRecord, orderById, orderWhere } from "./order";
import { ORDER_MODEL } from "./order-store";
import { deliverCallbacksQuietly, reconcileOrder } from "./reconcile";
import { confirmObservedCommands } from "./refund-command";
import { requireProvider } from "./shared";
import {
	claimWebhookEvent,
	isWebhookClaimLost,
	markWebhookEventFailed,
	markWebhookEventProcessed,
	primaryEvent,
	recordWebhookEvent,
	type StoredWebhookEvent,
	saveWebhookDeliveryState,
	saveWebhookEventTarget,
	storedDeliveryId,
	whileHoldingWebhookClaim,
	whileWorkingOnWebhookClaim,
} from "./webhook-events";

export interface WebhookPayloadContext {
	provider: string;
	deliveryId: string;
	/** A minimal projection without payer identity; pointers may be unsigned, so act on callbacks. */
	payload: Record<string, unknown>;
	events: PaymentWebhookEvent[];
}

/** Install it for callbacks even without provider webhooks. */
export interface WebhooksSubpluginOptions extends PaymentCallbacks {
	/** Runs after a delivery's money is written; throwing fails the delivery so it is redelivered. */
	onPayload?: (ctx: WebhookPayloadContext) => Promise<void> | void;
}

export interface WebhookAck {
	received: true;
	kind?: PaymentWebhookEvent["kind"];
	duplicate?: true;
	ignored?: true;
	handshake?: true;
}

interface Target {
	providerOrderId: string;
	referenceHint?: string;
	refundIds: Set<string>;
	refundReads?: PaymentMoneyOperation[];
}

function targetsOf(events: readonly PaymentWebhookEvent[]): Target[] {
	const targets = new Map<string, Target>();
	for (const event of events) {
		const providerOrderId = "orderId" in event ? event.orderId : undefined;
		if (!providerOrderId) continue;
		const target = targets.get(providerOrderId) ?? { providerOrderId, refundIds: new Set() };
		if ("orderReferenceId" in event && event.orderReferenceId && !target.referenceHint)
			target.referenceHint = event.orderReferenceId;
		if (event.kind === "refunded" && event.refundId) target.refundIds.add(event.refundId);
		targets.set(providerOrderId, target);
	}
	return [...targets.values()];
}

interface ResolvedTarget {
	order: OrderRecord;
	providerOrderId: string;
	refundIds: string[];
	adopt: boolean;
	remote?: { snapshot: PaymentOrderState; plan: EvidencePlan };
	refundReads?: PaymentMoneyOperation[];
}

async function resolveTarget(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	target: Target,
): Promise<ResolvedTarget | null> {
	const refundIds = [...target.refundIds];
	const reads = target.refundReads?.length ? { refundReads: target.refundReads } : {};
	const matches = await ctx.context.adapter.findMany<OrderRecord>({
		model: ORDER_MODEL,
		where: orderWhere(provider.id, target.providerOrderId),
		limit: 2,
	});
	if (matches.length > 1)
		throw new Error(
			`gcc-payments: provider order ${target.providerOrderId} matches several orders`,
		);
	const [order] = matches;
	if (order)
		return { order, providerOrderId: target.providerOrderId, refundIds, adopt: false, ...reads };
	let remote: PaymentOrderState | undefined;
	let reference = target.referenceHint;
	if (!reference) {
		try {
			remote = await provider.fetchOrder(target.providerOrderId, { logger: ctx.context.logger });
		} catch (error) {
			ctx.context.logger.warn(
				`gcc-payments: ${provider.id} order ${target.providerOrderId} could not be read to route a delivery: ${errorMessage(error)}`,
			);
			return null;
		}
		reference = remote.orderReferenceId;
		if (!reference) return null;
	}
	const candidate = await ctx.context.adapter.findOne<OrderRecord>({
		model: ORDER_MODEL,
		where: [{ field: "orderReferenceId", value: reference }],
	});
	if (!candidate || candidate.provider !== provider.id || candidate.providerOrderId) return null;
	const routedOnly = remote !== undefined;
	const plan = evidencePlan(candidate);
	remote ??= await provider.fetchOrder(target.providerOrderId, { logger: ctx.context.logger });
	const requestKey = checkoutRequestKey(candidate);
	if (
		remote.providerOrderId !== target.providerOrderId ||
		remote.orderReferenceId !== candidate.orderReferenceId ||
		!requestKey ||
		remote.requestKey !== requestKey
	)
		return null;
	return {
		order: candidate,
		providerOrderId: target.providerOrderId,
		refundIds,
		adopt: true,
		...(routedOnly ? {} : { remote: { snapshot: remote, plan } }),
		...reads,
	};
}

interface ResolvedTargets {
	targets: ResolvedTarget[];
	/** `null`: no checkout found; `undefined`: the adapter trusts its payload's pointers. */
	authoritative?: string | null;
}

async function resolveTargets(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	payload: Record<string, unknown>,
	events: readonly PaymentWebhookEvent[],
): Promise<ResolvedTargets> {
	let targets = targetsOf(events);
	let authoritative: string | null | undefined;
	if (provider.resolveWebhookTarget) {
		const resolved = await provider.resolveWebhookTarget(payload, { logger: ctx.context.logger });
		if (!resolved) return { targets: [], authoritative: null };
		authoritative = resolved.providerOrderId;
		const named = targets.find((target) => target.providerOrderId === resolved.providerOrderId);
		targets = [
			{
				providerOrderId: resolved.providerOrderId,
				...(named?.referenceHint ? { referenceHint: named.referenceHint } : {}),
				refundIds: new Set(targets.flatMap((target) => [...target.refundIds])),
				...(resolved.refund ? { refundReads: [resolved.refund] } : {}),
			},
		];
	}
	const resolved: ResolvedTarget[] = [];
	for (const target of targets) {
		const found = await resolveTarget(ctx, provider, target);
		if (found) resolved.push(found);
	}
	return { targets: resolved, ...(authoritative !== undefined ? { authoritative } : {}) };
}

function eventsForTarget(
	events: readonly PaymentWebhookEvent[],
	target: ResolvedTarget | undefined,
): PaymentWebhookEvent[] {
	if (!target) return [...events];
	return events.map((event) =>
		"orderId" in event
			? {
					...event,
					orderId: target.providerOrderId,
					orderReferenceId: target.order.orderReferenceId,
				}
			: event,
	);
}

function parseRecord(text: string | null | undefined): Record<string, unknown> | null {
	if (!text) return null;
	try {
		const parsed: unknown = JSON.parse(text);
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

interface DeliveryDeps {
	providers: Record<string, PaymentProvider>;
	engine: PaymentEngine;
	options: PaymentOptions;
}

function notReplayable(): APIError {
	return new APIError("BAD_REQUEST", {
		message: PAYMENT_ERROR_CODES.WEBHOOK_EVENT_NOT_REDELIVERABLE.message,
		code: "WEBHOOK_EVENT_NOT_REDELIVERABLE",
	});
}

async function processDelivery(
	ctx: GenericEndpointContext,
	deps: DeliveryDeps,
	provider: PaymentProvider,
	row: StoredWebhookEvent,
): Promise<WebhookAck> {
	const stored = parseRecord(row.payload);
	if (!stored) throw notReplayable();
	let payload: Record<string, unknown>;
	let events: PaymentWebhookEvent[];
	try {
		payload = provider.projectWebhookPayload ? provider.projectWebhookPayload(stored) : stored;
		events = provider.toCanonicalEvents(payload);
	} catch {
		throw notReplayable();
	}
	const claimed = await claimWebhookEvent(ctx, row);
	if (!claimed)
		throw new APIError("SERVICE_UNAVAILABLE", {
			message: PAYMENT_ERROR_CODES.WEBHOOK_PROCESSING.message,
			code: "WEBHOOK_PROCESSING",
		});
	const kind = primaryEvent(events)?.kind;
	let known = 0;
	try {
		const resolvedTarget = await whileWorkingOnWebhookClaim(ctx, claimed, async () => {
			const { targets, authoritative } = await resolveTargets(ctx, provider, payload, events);
			known = targets.length;
			const resolved =
				authoritative === undefined
					? undefined
					: targets.find((target) => target.providerOrderId === authoritative);
			if (authoritative !== undefined) {
				const pointer = {
					providerOrderId: authoritative,
					providerOrderReferenceId: resolved?.order.orderReferenceId ?? null,
				};
				if (
					(claimed.providerOrderId ?? null) !== pointer.providerOrderId ||
					(claimed.providerOrderReferenceId ?? null) !== pointer.providerOrderReferenceId
				)
					await saveWebhookEventTarget(ctx, claimed, pointer);
			}
			for (const target of targets) {
				const reconciled = await reconcileOrder(
					ctx,
					deps.engine,
					provider,
					target.order,
					target.providerOrderId,
					{
						refundIds: target.refundIds,
						adopt: target.adopt,
						...(target.remote ? { remote: target.remote } : {}),
						...(target.refundReads ? { refundReads: target.refundReads } : {}),
					},
				);
				const confirmed = await confirmObservedCommands(
					ctx,
					{ engine: deps.engine, provider, options: deps.options },
					orderById(reconciled.order.id),
					reconciled.order,
				);
				await deliverCallbacksQuietly(ctx, deps.engine, confirmed);
			}
			return resolved;
		});
		if (known > 0) {
			const onPayload = deps.engine.onPayload;
			if (onPayload && parseRecord(claimed.deliveryState)?.payload !== true) {
				await whileHoldingWebhookClaim(ctx, claimed, async () =>
					onPayload({
						provider: provider.id,
						deliveryId: storedDeliveryId(row),
						payload,
						events: eventsForTarget(events, resolvedTarget),
					}),
				);
				await saveWebhookDeliveryState(ctx, claimed, { payload: true });
			}
		}
		await markWebhookEventProcessed(ctx, claimed, known === 0 ? "ignored" : "processed");
	} catch (error) {
		if (isWebhookClaimLost(error)) {
			ctx.context.logger.warn(
				`gcc-payments: ${provider.id} webhook processing lost its lease to another worker; that worker finishes the delivery`,
			);
			throw new APIError("SERVICE_UNAVAILABLE", {
				message: PAYMENT_ERROR_CODES.WEBHOOK_PROCESSING.message,
				code: "WEBHOOK_PROCESSING",
			});
		}
		const throttled = error instanceof PaymentProviderError && error.rateLimited === true;
		const message = `gcc-payments: ${provider.id} webhook processing failed: ${errorMessage(error)}`;
		if (throttled) ctx.context.logger.warn(`${message}; the provider will redeliver it`);
		else ctx.context.logger.error(message);
		try {
			await markWebhookEventFailed(ctx, claimed, error);
		} catch (checkpointError) {
			ctx.context.logger.error(
				`gcc-payments: failed to checkpoint the webhook failure: ${errorMessage(checkpointError)}`,
			);
		}
		if (throttled)
			throw new APIError("SERVICE_UNAVAILABLE", {
				message: PAYMENT_ERROR_CODES.PROVIDER_RATE_LIMITED.message,
				code: "PROVIDER_RATE_LIMITED",
			});
		throw new APIError("INTERNAL_SERVER_ERROR", {
			message: PAYMENT_ERROR_CODES.WEBHOOK_HANDLER_FAILED.message,
			code: "WEBHOOK_HANDLER_FAILED",
		});
	}
	if (known === 0) {
		ctx.context.logger.info(
			`gcc-payments: ${provider.id} webhook names no known order; acknowledged and ignored`,
		);
		return { received: true, ignored: true, ...(kind ? { kind } : {}) };
	}
	return { received: true, ...(kind ? { kind } : {}) };
}

export async function redeliverDelivery(
	ctx: GenericEndpointContext,
	deps: DeliveryDeps,
	row: StoredWebhookEvent,
): Promise<WebhookAck> {
	return processDelivery(ctx, deps, requireProvider(deps.providers, row.provider), row);
}

export const webhooks = (webhookOptions: WebhooksSubpluginOptions = {}) => {
	return (
		providers: Record<string, PaymentProvider>,
		options: PaymentOptions,
		engine: PaymentEngine,
	) => {
		const callbacks: PaymentCallbacks = {};
		for (const key of CALLBACK_NAMES) {
			const handler = webhookOptions[key];
			if (handler) Object.assign(callbacks, { [key]: handler });
		}
		engine.callbacks = callbacks;
		if (webhookOptions.onPayload) engine.onPayload = webhookOptions.onPayload;
		const deps: DeliveryDeps = { providers, engine, options };
		return {
			gccPaymentsWebhook: createAuthEndpoint(
				"/gcc-payments/webhooks/:provider",
				{ method: "POST", metadata: { isAction: false }, cloneRequest: true },
				async (ctx): Promise<WebhookAck> => {
					if (!ctx.request)
						throw new APIError("BAD_REQUEST", {
							message: PAYMENT_ERROR_CODES.WEBHOOK_REQUEST_REQUIRED.message,
							code: "WEBHOOK_REQUEST_REQUIRED",
						});
					const providerId = String(ctx.params?.provider ?? "");
					const provider = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
					if (!provider)
						throw new APIError("NOT_FOUND", {
							message: `${PAYMENT_ERROR_CODES.WEBHOOK_PROVIDER_UNKNOWN.message}: \`${providerId}\``,
							code: "WEBHOOK_PROVIDER_UNKNOWN",
						});
					const logger = ctx.context.logger;
					const rawBody = await ctx.request.text();
					let verification: PaymentVerifyWebhookResult;
					try {
						verification = await provider.verifyWebhook(
							{ url: ctx.request.url, headers: ctx.request.headers, rawBody },
							{ logger },
						);
					} catch (error) {
						logger.warn(
							`gcc-payments: ${providerId} webhook verification threw: ${errorMessage(error)}`,
						);
						verification = { ok: false, reason: "verification failed" };
					}
					if (!verification.ok) {
						logger.warn(`gcc-payments: ${providerId} webhook rejected: ${verification.reason}`);
						throw new APIError("UNAUTHORIZED", {
							message: verification.reason,
							code: "WEBHOOK_INVALID_SIGNATURE",
						});
					}
					if (provider.handleWebhookHandshake) {
						let handshake: WebhookHandshakeResult;
						try {
							handshake = await provider.handleWebhookHandshake(
								verification.payload,
								{ logger },
								verification.handshake,
							);
						} catch (error) {
							logger.error(
								`gcc-payments: ${providerId} webhook handshake failed: ${errorMessage(error)}`,
							);
							throw new APIError("INTERNAL_SERVER_ERROR", {
								message: PAYMENT_ERROR_CODES.WEBHOOK_HANDSHAKE_FAILED.message,
								code: "WEBHOOK_HANDSHAKE_FAILED",
							});
						}
						if (handshake.handled) {
							logger.info(
								`gcc-payments: ${providerId} webhook handshake handled${handshake.detail ? `: ${handshake.detail}` : ""}`,
							);
							return ctx.json({ received: true, handshake: true } satisfies WebhookAck);
						}
					}
					let events: PaymentWebhookEvent[];
					try {
						events = provider.toCanonicalEvents(verification.payload);
					} catch (error) {
						logger.warn(
							`gcc-payments: ${providerId} webhook payload not recognised: ${errorMessage(error)}`,
						);
						throw new APIError("BAD_REQUEST", {
							message: PAYMENT_ERROR_CODES.WEBHOOK_UNKNOWN_SHAPE.message,
							code: "WEBHOOK_UNKNOWN_SHAPE",
						});
					}
					const record = await recordWebhookEvent(ctx, {
						provider: provider.id,
						deliveryId: verification.deliveryId,
						...(verification.eventType ? { eventType: verification.eventType } : {}),
						events,
						payload: verification.payload,
						resolvesTarget: provider.resolveWebhookTarget !== undefined,
					});
					if (record.outcome === "infra-error")
						throw new APIError("INTERNAL_SERVER_ERROR", {
							message: PAYMENT_ERROR_CODES.WEBHOOK_PERSIST_FAILED.message,
							code: "WEBHOOK_PERSIST_FAILED",
						});
					if (record.outcome === "duplicate") {
						const primaryKind = primaryEvent(events)?.kind;
						logger.info(
							`gcc-payments: ${providerId} webhook duplicate acknowledged (delivery ${verification.deliveryId})`,
						);
						return ctx.json({
							received: true,
							duplicate: true,
							...(primaryKind ? { kind: primaryKind } : {}),
						} satisfies WebhookAck);
					}
					return ctx.json(await processDelivery(ctx, deps, provider, record.row));
				},
			),
		};
	};
};
