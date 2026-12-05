import type { GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { PAYMENT_ERROR_CODES, PaymentProviderError } from "../core/errors";
import { isRecord } from "../core/guards";
import type { PaymentProvider } from "../core/provider";
import type { PaymentMoneyOperation, PaymentOrderState, PaymentWebhookEvent } from "../core/types";
import type { PaymentEngine, PaymentOptions } from "../plugin-types";
import type { PaymentCallbacks } from "./callbacks";
import { checkoutRequestKey } from "./command-input";
import { type EvidencePlan, evidencePlan } from "./commit";
import { type OrderRecord, orderById, orderWhere } from "./order";
import { ORDER_MODEL } from "./order-store";
import { deliverCallbacksQuietly, reconcileOrder } from "./reconcile";
import { confirmObservedCommands } from "./refund-command";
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
	/**
	 * The delivery as the inbox stored it: the adapter's `verifyWebhook` payload, passed through
	 * its `projectWebhookPayload` when it has one. For the bundled Tap and Moyasar adapters that is
	 * a minimal projection (rounds 16 and 17): the fields routing and the canonical events read
	 * (IDs, object, status, amount, currency, the plugin's references, response codes without the
	 * provider's message, the metadata keys the plugin reads back), never payer identity (names,
	 * emails, phones, card holder or billing details), the merchant's own metadata, provider free
	 * text or settlement fields the plugin does not read. Its pointers may be unsigned (Tap does not
	 * sign a refund's `charge_id`). Use it for logging; act on the order callbacks instead, and read
	 * the order for the verified payment method.
	 */
	payload: Record<string, unknown>;
	/**
	 * The canonical events. When the adapter resolves the delivery's order from an authoritative
	 * read (`resolveWebhookTarget`), each event's `orderId` is that provider order and its
	 * `orderReferenceId` the local order's reference, never the payload's own pointer. `raw` is
	 * left as the adapter mapped it: for Tap and Moyasar, the same projection as `payload`.
	 */
	events: PaymentWebhookEvent[];
}

/**
 * The webhook endpoint and the merchant callbacks. Callbacks are registered here, the shape
 * better-auth-bnpl uses, but they are not webhook-only: every path that learns a verified fact
 * (webhook, return redirect, order refresh, admin command, sweeper) owes them through the same
 * outbox. Install `webhooks()` to receive callbacks even for a provider that never sends webhooks.
 */
export interface WebhooksSubpluginOptions extends PaymentCallbacks {
	/**
	 * Runs once per verified delivery that names a known order, after every order it names is
	 * reconciled and the facts are written (round 16: a failing hook never holds back money). A
	 * throw fails the delivery, which stays retryable: the provider's redelivery reconciles again
	 * (idempotently) and calls the hook again until it succeeds once. A delivery whose order read
	 * keeps failing therefore reaches the hook only once a read succeeds. Deliveries for orders the
	 * plugin does not know are acknowledged without calling it.
	 */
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
	/** Refunds the routing read established (`PaymentWebhookTarget.refund`, round 15). */
	refundReads?: PaymentMoneyOperation[];
}

/** Event fields are routing hints only: which orders to re-read, and which refunds to re-read. */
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
	/**
	 * The adopted order's snapshot, read after the plan was taken from the candidate row (round 24,
	 * engine blocker 2): a snapshot read before the target was known is never handed on.
	 */
	remote?: { snapshot: PaymentOrderState; plan: EvidencePlan };
	refundReads?: PaymentMoneyOperation[];
}

/**
 * Finds the local order a delivery is about: by the provider order it follows, or, for an order
 * whose create response has not been recorded yet, by the reference the provider reports for it
 * (read with the secret key) and then only on its exact, non-empty request key. Anything else is
 * account noise.
 */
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
		// Account-level noise names provider orders the plugin never created: a failed read is
		// treated as unknown (acknowledged). A create in flight is recovered by its checkout retry.
		try {
			remote = await provider.fetchOrder(target.providerOrderId, { logger: ctx.context.logger });
		} catch (error) {
			ctx.context.logger.warn(
				`gcc-payments: ${provider.id} order ${target.providerOrderId} could not be read to route a delivery: ${error instanceof Error ? error.message : error}`,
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
	// The plan is taken once the target is known, before the read the pass applies (round 24, engine
	// blocker 2). A read made only to find the reference came before it: it routes, and the pass reads
	// the order again under its own plan.
	const routedOnly = remote !== undefined;
	const plan = evidencePlan(candidate);
	remote ??= await provider.fetchOrder(target.providerOrderId, { logger: ctx.context.logger });
	// The reference, amount and currency could be anyone's: only the request key the engine sent
	// proves that an unknown provider order is this order's create response still in flight.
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

/**
 * The orders a verified delivery names. A provider whose payload pointers are not all signed
 * resolves the authoritative target itself (`resolveWebhookTarget`); its answer replaces the
 * payload's order pointers, and `null` means the delivery belongs to no checkout.
 */
interface ResolvedTargets {
	targets: ResolvedTarget[];
	/**
	 * The provider order an authoritative read named (`resolveWebhookTarget`): null when it found
	 * no checkout, undefined when the adapter trusts its payload's pointers.
	 */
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
				// What the routing read established travels to the pass, which checks it against the
				// order it routed to and that order's currency before applying it (round 15).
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

/**
 * The events as merchant code sees them: when an authoritative read resolved the delivery's order,
 * every order pointer names that order and its local reference instead of the payload's.
 */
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

function parseStoredPayload(payload: string | null | undefined): Record<string, unknown> | null {
	if (!payload) return null;
	try {
		const parsed: unknown = JSON.parse(payload);
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function readDeliveryState(value: string | null | undefined): { payload?: boolean } {
	if (!value) return {};
	try {
		const parsed: unknown = JSON.parse(value);
		return isRecord(parsed) && parsed.payload === true ? { payload: true } : {};
	} catch {
		return {};
	}
}

export interface DeliveryDeps {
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

/**
 * Processes one recorded delivery under its lease, always from its stored projection (a provider
 * retry or an operator replay acts on what was verified and recorded, never on a new body). It
 * resolves the orders the delivery names before any merchant code runs, so unrelated account
 * events are acknowledged as ignored; then it re-reads each order and applies the provider's answer
 * through the shared reconciliation path, and only then runs `onPayload`. Merchant callbacks are
 * delivered from the durable outbox: a failing callback stays owed and due, and does not fail the
 * delivery. A failing `onPayload` does fail it (after the money write), so the provider redelivers.
 */
export async function processDelivery(
	ctx: GenericEndpointContext,
	deps: DeliveryDeps,
	provider: PaymentProvider,
	row: StoredWebhookEvent,
): Promise<WebhookAck> {
	const stored = parseStoredPayload(row.payload);
	if (!stored) throw notReplayable();
	// Projected on read (round 17, engine important 3): a row an older version recorded (before the
	// projection, or with a wider one) reaches routing, the canonical mapping and `onPayload` as the
	// same projected object a fresh delivery stores.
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
		// The engine's work before merchant code renews the lease while it runs (round 17, engine
		// important 2): slow provider reads or callback deliveries do not let it lapse under a healthy
		// worker.
		const resolvedTarget = await whileWorkingOnWebhookClaim(ctx, claimed, async () => {
			const { targets, authoritative } = await resolveTargets(ctx, provider, payload, events);
			known = targets.length;
			// The authoritative target replaces the payload's pointer on the inbox row, so operators (and
			// anything querying the inbox by order) see the order the delivery really concerns.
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
			// Money first (round 16): every order is reconciled, and its facts written, before merchant
			// code sees the delivery. A failing `onPayload` then fails only the delivery, which the
			// provider redelivers: reconciliation is idempotent, and the hook runs again.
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
				// Round 27 (engine blocker 1): a pending command whose key this delivery's reads only observed
				// is confirmed by the sweep's own lookup before it settles; the reads alone never complete it.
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
			const state = readDeliveryState(claimed.deliveryState);
			const onPayload = deps.engine.onPayload;
			if (onPayload && !state.payload) {
				// The hook starts only after a write fenced by this worker's lease token renews it: a
				// worker whose lease lapsed and was taken over stops here (`WebhookClaimLostError`).
				await whileHoldingWebhookClaim(ctx, claimed, async () =>
					onPayload({
						provider: provider.id,
						deliveryId: storedDeliveryId(row),
						payload,
						events: eventsForTarget(events, resolvedTarget),
					}),
				);
				await saveWebhookDeliveryState(ctx, claimed, { ...state, payload: true });
			}
		}
		await markWebhookEventProcessed(ctx, claimed, known === 0 ? "ignored" : "processed");
	} catch (error) {
		// Another worker took the delivery over after this one's lease lapsed: it owns the delivery now,
		// so this worker writes nothing more and answers as for a delivery in progress.
		if (isWebhookClaimLost(error)) {
			ctx.context.logger.warn(
				`gcc-payments: ${provider.id} webhook processing lost its lease to another worker; that worker finishes the delivery`,
			);
			throw new APIError("SERVICE_UNAVAILABLE", {
				message: PAYMENT_ERROR_CODES.WEBHOOK_PROCESSING.message,
				code: "WEBHOOK_PROCESSING",
			});
		}
		// A provider throttling the plugin's re-read is expected under load, not a handler fault: the
		// delivery stays retryable and the provider redelivers it, so it is a warning and a 503.
		const throttled = error instanceof PaymentProviderError && error.rateLimited === true;
		const message = `gcc-payments: ${provider.id} webhook processing failed: ${error instanceof Error ? error.message : error}`;
		if (throttled) ctx.context.logger.warn(`${message}; the provider will redeliver it`);
		else ctx.context.logger.error(message);
		try {
			await markWebhookEventFailed(ctx, claimed, error);
		} catch (checkpointError) {
			ctx.context.logger.error(
				`gcc-payments: failed to checkpoint the webhook failure: ${checkpointError instanceof Error ? checkpointError.message : checkpointError}`,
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

/** Re-runs a stored delivery from its sanitized payload, as an operator redelivery. */
export async function redeliverDelivery(
	ctx: GenericEndpointContext,
	deps: DeliveryDeps,
	row: StoredWebhookEvent,
): Promise<WebhookAck> {
	const provider = Object.hasOwn(deps.providers, row.provider)
		? deps.providers[row.provider]
		: undefined;
	if (!provider)
		throw new APIError("BAD_REQUEST", {
			message: `${PAYMENT_ERROR_CODES.PROVIDER_NOT_CONFIGURED.message}: \`${row.provider}\``,
			code: "PROVIDER_NOT_CONFIGURED",
		});
	return processDelivery(ctx, deps, provider, row);
}

const CALLBACK_KEYS = [
	"onAuthorized",
	"onCaptured",
	"onRefunded",
	"onRefundPending",
	"onRefundFailed",
	"onVoided",
	"onCanceled",
	"onExpired",
	"onDeclined",
	"onStatusChange",
] as const satisfies readonly (keyof PaymentCallbacks)[];

export const webhooks = (webhookOptions: WebhooksSubpluginOptions = {}) => {
	return (
		providers: Record<string, PaymentProvider>,
		options: PaymentOptions,
		engine: PaymentEngine,
	) => {
		const callbacks: PaymentCallbacks = {};
		for (const key of CALLBACK_KEYS) {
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
					let verification: Awaited<ReturnType<PaymentProvider["verifyWebhook"]>>;
					try {
						verification = await provider.verifyWebhook(
							{ url: ctx.request.url, headers: ctx.request.headers, rawBody },
							{ logger },
						);
					} catch (error) {
						logger.warn(
							`gcc-payments: ${providerId} webhook verification threw: ${error instanceof Error ? error.message : error}`,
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
						let handshake: Awaited<
							ReturnType<NonNullable<PaymentProvider["handleWebhookHandshake"]>>
						>;
						try {
							// Secret handshake data lives only for this request: it is never recorded or logged.
							handshake = await provider.handleWebhookHandshake(
								verification.payload,
								{ logger },
								verification.handshake,
							);
						} catch (error) {
							logger.error(
								`gcc-payments: ${providerId} webhook handshake failed: ${error instanceof Error ? error.message : error}`,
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
							`gcc-payments: ${providerId} webhook payload not recognised: ${error instanceof Error ? error.message : error}`,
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
