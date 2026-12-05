import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { errorMessage } from "../core/errors";
import { isPaymentCurrency } from "../core/money";
import type { CanonicalStatus } from "../core/status";
import type { PaymentWebhookEvent } from "../core/types";
import type { PaymentEngine } from "../plugin-types";
import {
	type CallbackOutbox,
	type CallbackTotals,
	type CallbackType,
	type OwedCallback,
	readCallbacks,
	writeCallbacks,
} from "./journals";
import { whileRenewing } from "./lease";
import { mutatedRow, mutateOrder, ORDER_MODEL, type OrderWhere } from "./order-store";
import { callbackBackoffMs, EPOCH } from "./schedule";

export {
	appendCallbacks,
	type CallbackOutbox,
	type CallbackTotals,
	type CallbackType,
	type OwedCallback,
	readCallbacks,
	writeCallbacks,
} from "./journals";

export interface PaymentCallbackOrder {
	/** Stable ID of this callback. The same callback can be delivered more than once. */
	callbackId: string;
	provider: string;
	/** The provider order (Moyasar invoice, Tap charge) the fact happened on. */
	orderId: string;
	orderReferenceId: string;
	/** Booked money after this callback's write. Authoritative, unlike `event.amountMinor`. */
	totals: CallbackTotals;
	/** Set on an `onCaptured` that lowers an earlier announcement after an operator decision. */
	correction?: true;
}

export interface PaymentEventContext<K extends PaymentWebhookEvent["kind"]>
	extends PaymentCallbackOrder {
	event: Extract<PaymentWebhookEvent, { kind: K }>;
}

export interface StatusChangeContext extends PaymentCallbackOrder {
	from: CanonicalStatus;
	to: CanonicalStatus;
}

type Handler<Context> = (ctx: Context) => Promise<void> | void;

/** Merchant callbacks, owed once per verified change and delivered at least once. Dedupe on `callbackId`. */
export interface PaymentCallbacks {
	onAuthorized?: Handler<PaymentEventContext<"authorized">>;
	/** The booked capture changed. Guard fulfillment with `if (!correction)`. */
	onCaptured?: Handler<PaymentEventContext<"captured">>;
	/** A refund settled. Pending refunds fire `onRefundPending` first. */
	onRefunded?: Handler<PaymentEventContext<"refunded">>;
	/** A refund was accepted but has not settled, or its outcome is unknown. Its money stays reserved. */
	onRefundPending?: Handler<PaymentEventContext<"refunded">>;
	/** A pending or unknown refund failed; its reserved money is refundable again. */
	onRefundFailed?: Handler<PaymentEventContext<"refunded">>;
	/** The booked void total changed. `event.amountMinor` is the signed change; trust `totals`. */
	onVoided?: Handler<PaymentEventContext<"voided">>;
	onCanceled?: Handler<PaymentEventContext<"canceled">>;
	onExpired?: Handler<PaymentEventContext<"expired">>;
	onDeclined?: Handler<PaymentEventContext<"declined">>;
	onStatusChange?: Handler<StatusChangeContext>;
}

const HANDLERS = {
	authorized: "onAuthorized",
	captured: "onCaptured",
	refunded: "onRefunded",
	refundPending: "onRefundPending",
	refundFailed: "onRefundFailed",
	voided: "onVoided",
	canceled: "onCanceled",
	expired: "onExpired",
	declined: "onDeclined",
	statusChange: "onStatusChange",
} as const satisfies Record<CallbackType, keyof PaymentCallbacks>;

export function owesCallback(callbacks: PaymentCallbacks | undefined, type: CallbackType): boolean {
	return typeof callbacks?.[HANDLERS[type]] === "function";
}

interface CallbackOrderRow {
	id: string;
	provider: string;
	providerOrderId?: string | null;
	orderReferenceId: string;
	callbacks?: string | null;
	callbacksDueAt?: Date | string | null;
	version?: number | null;
}

const CALLBACK_LEASE_MS = 60 * 1000;

function eventOf(order: CallbackOrderRow, callback: OwedCallback): PaymentWebhookEvent | null {
	const base = {
		provider: order.provider,
		orderId: order.providerOrderId ?? "",
		orderReferenceId: order.orderReferenceId,
		raw: null,
	};
	switch (callback.type) {
		case "captured":
			if (!isPaymentCurrency(callback.currency)) return null;
			return {
				...base,
				kind: "captured",
				captureId: callback.operationId,
				amountMinor: callback.amountMinor,
				currency: callback.currency,
			};
		case "refunded":
		case "refundPending":
		case "refundFailed":
			if (!isPaymentCurrency(callback.currency)) return null;
			return {
				...base,
				kind: "refunded",
				refundId: callback.operationId,
				amountMinor: callback.amountMinor,
				currency: callback.currency,
				state: callback.state,
			};
		case "voided":
			return {
				...base,
				kind: "voided",
				voidId: callback.operationId,
				...(callback.amountMinor !== undefined ? { amountMinor: callback.amountMinor } : {}),
			};
		case "declined":
			return { ...base, kind: "declined", ...(callback.reason ? { reason: callback.reason } : {}) };
		case "authorized":
		case "canceled":
		case "expired":
			return { ...base, kind: callback.type };
		case "statusChange":
			return null;
	}
}

async function invoke(
	callbacks: PaymentCallbacks,
	order: CallbackOrderRow,
	callback: OwedCallback,
): Promise<void> {
	const common: PaymentCallbackOrder = {
		callbackId: callback.id,
		provider: order.provider,
		orderId: order.providerOrderId ?? "",
		orderReferenceId: order.orderReferenceId,
		totals: { ...callback.totals },
		...(callback.type === "captured" && callback.correction ? { correction: true as const } : {}),
	};
	if (callback.type === "statusChange") {
		await callbacks.onStatusChange?.({ ...common, from: callback.from, to: callback.to });
		return;
	}
	const event = eventOf(order, callback);
	if (!event) return;
	switch (event.kind) {
		case "authorized":
			await callbacks.onAuthorized?.({ ...common, event });
			return;
		case "captured":
			await callbacks.onCaptured?.({ ...common, event });
			return;
		case "refunded": {
			const handler =
				callback.type === "refundPending"
					? callbacks.onRefundPending
					: callback.type === "refundFailed"
						? callbacks.onRefundFailed
						: callbacks.onRefunded;
			await handler?.({ ...common, event });
			return;
		}
		case "voided":
			await callbacks.onVoided?.({ ...common, event });
			return;
		case "canceled":
			await callbacks.onCanceled?.({ ...common, event });
			return;
		case "expired":
			await callbacks.onExpired?.({ ...common, event });
			return;
		case "declined":
			await callbacks.onDeclined?.({ ...common, event });
			return;
		default:
			return;
	}
}

export type DeliveryOutcome = "idle" | "delivered" | "busy" | "deferred" | "failed";

/** Renewed this often, so a slow but healthy handler is never run twice. */
const LEASE_RENEW_MS = CALLBACK_LEASE_MS / 3;

/** The due time moves to the lease's expiry, so the drain skips a queue another worker holds. */
function leased(outbox: CallbackOutbox, token: string): Record<string, unknown> {
	const until = Date.now() + CALLBACK_LEASE_MS;
	return {
		callbacks: writeCallbacks({ ...outbox, lease: { token, until } }),
		callbacksDueAt: new Date(until),
	};
}

/** At-least-once: a throwing handler keeps it and later callbacks owed and schedules a retry. */
export async function deliverOwedCallbacks(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	where: OrderWhere,
): Promise<DeliveryOutcome> {
	const callbacks = engine.callbacks;
	const token = randomUUID();
	let state = "idle" as "claimed" | "idle" | "busy" | "deferred";
	let owed: OwedCallback[] = [];
	const claim = await mutateOrder<CallbackOrderRow>(ctx, where, (row) => {
		const outbox = readCallbacks(row.callbacks);
		owed = outbox.owed;
		if (outbox.lease && outbox.lease.until > Date.now()) {
			state = "busy";
			return null;
		}
		if (owed.length === 0 || !callbacks) {
			state = "idle";
			if (!callbacks && owed.length > 0) return null;
			return row.callbacks || row.callbacksDueAt ? { callbacks: null, callbacksDueAt: null } : null;
		}
		// Only a failure pushes the due time into the future: honour its backoff on every path.
		if (row.callbacksDueAt && new Date(row.callbacksDueAt).getTime() > Date.now()) {
			state = "deferred";
			return null;
		}
		state = "claimed";
		return leased(outbox, token);
	});
	if (state !== "claimed") return state;
	if (!callbacks) return "idle";
	let order = mutatedRow(claim);
	const delivered = new Set<string>();
	// A rejection can carry any value, `undefined` included, so the outcome is its own flag.
	let failed = false;
	let failure: unknown;
	try {
		while (owed.length > 0 && !failed) {
			for (const callback of owed) {
				if (delivered.has(callback.id)) continue;
				try {
					await whileHoldingLease(ctx, where, token, () => invoke(callbacks, order, callback));
				} catch (error) {
					failed = true;
					failure = error;
					break;
				}
				delivered.add(callback.id);
				const done = await mutateOrder<CallbackOrderRow>(ctx, where, (row) => {
					const outbox = readCallbacks(row.callbacks);
					if (outbox.lease?.token !== token)
						throw new Error("gcc-payments: callback delivery lease was lost");
					return leased({ owed: outbox.owed.filter((entry) => entry.id !== callback.id) }, token);
				});
				order = mutatedRow(done);
			}
			// Facts reconciled while this worker delivered may have appended more callbacks.
			owed = readCallbacks(order.callbacks).owed.filter((entry) => !delivered.has(entry.id));
		}
	} finally {
		await releaseLease(ctx, where, token, failed);
	}
	if (failed) {
		ctx.context.logger.error(
			`gcc-payments: a merchant callback for order ${order.id} failed and stays owed: ${errorMessage(failure)}`,
		);
		return "failed";
	}
	return "delivered";
}

/** A lease another worker took over is never extended again. */
function whileHoldingLease<T>(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	token: string,
	run: () => Promise<T>,
): Promise<T> {
	return whileRenewing(
		run,
		() =>
			mutateOrder<CallbackOrderRow>(ctx, where, (row) => {
				const outbox = readCallbacks(row.callbacks);
				if (outbox.lease?.token !== token) return null;
				return leased(outbox, token);
			}),
		LEASE_RENEW_MS,
		(error) =>
			ctx.context.logger.warn(
				`gcc-payments: could not renew the callback lease: ${errorMessage(error)}`,
			),
	);
}

async function releaseLease(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	token: string,
	failed: boolean,
): Promise<void> {
	try {
		await mutateOrder<CallbackOrderRow>(ctx, where, (row) => {
			const outbox = readCallbacks(row.callbacks);
			if (outbox.lease?.token !== token) return null;
			if (!failed)
				return {
					callbacks: writeCallbacks({ owed: outbox.owed }),
					callbacksDueAt: outbox.owed.length > 0 ? new Date() : null,
				};
			const failures = (outbox.failures ?? 0) + 1;
			return {
				callbacks: writeCallbacks({ owed: outbox.owed, failures }),
				callbacksDueAt:
					outbox.owed.length > 0 ? new Date(Date.now() + callbackBackoffMs(failures)) : null,
			};
		});
	} catch (error) {
		ctx.context.logger.error(
			`gcc-payments: could not release the callback lease: ${errorMessage(error)}`,
		);
	}
}

interface DrainCallbacksResult {
	orders: number;
	delivered: number;
	failed: number;
}

/** Due rows are filtered before the limit, oldest first, so a failing order never starves others. */
export async function drainDueCallbacks(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	options: { limit: number; now?: Date },
): Promise<DrainCallbacksResult> {
	const result: DrainCallbacksResult = { orders: 0, delivered: 0, failed: 0 };
	if (!engine.callbacks) return result;
	const now = options.now ?? new Date();
	const due = await ctx.context.adapter.findMany<CallbackOrderRow>({
		model: ORDER_MODEL,
		where: [
			{ field: "callbacksDueAt", operator: "gt", value: EPOCH },
			{ field: "callbacksDueAt", operator: "lte", value: now },
		],
		sortBy: { field: "callbacksDueAt", direction: "asc" },
		limit: options.limit,
	});
	for (const row of due) {
		result.orders++;
		try {
			const outcome = await deliverOwedCallbacks(ctx, engine, () => [
				{ field: "id", value: row.id },
			]);
			if (outcome === "delivered") result.delivered++;
			if (outcome === "failed") result.failed++;
		} catch (error) {
			result.failed++;
			ctx.context.logger.error(
				`gcc-payments: callback delivery for order ${row.id} failed: ${errorMessage(error)}`,
			);
		}
	}
	return result;
}
