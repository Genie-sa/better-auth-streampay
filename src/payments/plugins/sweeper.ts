import type { GenericEndpointContext } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import { z } from "zod";
import type { PaymentProvider } from "../core/provider";
import type { PublicSchema } from "../core/schema";
import type { PaymentEngine, PaymentOptions } from "../plugin-types";
import { drainDueCallbacks } from "./callbacks";
import { awaitingCommands, parseCheckoutAttempt, pendingCommands, readCommands } from "./journals";
import { type OrderRecord, orderById } from "./order";
import { mutateOrder, ORDER_MODEL } from "./order-store";
import { deliverCallbacksQuietly, reconcileOrder } from "./reconcile";
import { recoverOperatorHold, recoverRefundCommand } from "./refund-command";
import { EPOCH, moneyWork, needsReconcile, OPEN_STATUSES, reconcileBackoffMs } from "./schedule";

export interface ReconcilePendingOptions {
	/** Most orders re-read, and most orders whose callbacks are drained, in one run. */
	limit?: number;
	/** An order is re-read once its work has been due, untouched, for this long. */
	staleAfterMinutes?: number;
	/**
	 * Open checkouts created longer ago than this are re-read only once a week (they are long dead
	 * or need an operator). Refunds and unresolved commands are never slowed down.
	 */
	maxAgeDays?: number;
}

export interface ReconcilePendingResult {
	checked: number;
	changed: number;
	failed: Array<{ orderReferenceId: string; error: string }>;
	/**
	 * Money commands the run settled or left unresolved. An operator-confirmed command counts until
	 * a provider read records its operation.
	 */
	commands: { settled: number; unresolved: number };
	/**
	 * Completed refund commands the run left `unproven`: a merchant reference alone tied their
	 * refund, and it no longer singles it out, so their amount is reserved again until an operator
	 * confirms, corrects or denies the match (`admin.resolveCommand`), a refund carrying the
	 * command's key or its own reply supersedes it, or the reference is unique again. Counted apart from `commands`, whose counts this does not change; each run counts every
	 * such command on the orders it read, so the count stays visible while operator work waits.
	 */
	unproven: number;
	/** Callback delivery, which needs no provider read. */
	callbacks: { orders: number; delivered: number; failed: number };
}

const DEFAULTS = { limit: 25, staleAfterMinutes: 15, maxAgeDays: 30 } as const;
const PARK_MS = 7 * 86_400_000;

interface SweepDeps {
	engine: PaymentEngine;
	providers: Record<string, PaymentProvider>;
	options: PaymentOptions;
}

/**
 * The scheduled pass. Neither provider guarantees a webhook when a checkout expires, a refund
 * settles or a lost command lands, so a job calls this regularly. It first delivers owed callbacks
 * (no provider read), then re-reads the orders whose `nextReconcileAt` is due, oldest first. Due
 * rows are filtered in the query, before the limit, and every attempt pushes the row's due time
 * forward (with backoff when nothing changed or the read failed), so no order starves another.
 */
export async function reconcilePending(
	ctx: GenericEndpointContext,
	deps: SweepDeps,
	settings: ReconcilePendingOptions = {},
): Promise<ReconcilePendingResult> {
	const limit = settings.limit ?? DEFAULTS.limit;
	const now = Date.now();
	const staleMs = (settings.staleAfterMinutes ?? DEFAULTS.staleAfterMinutes) * 60_000;
	const maxAgeMs = (settings.maxAgeDays ?? DEFAULTS.maxAgeDays) * 86_400_000;
	const result: ReconcilePendingResult = {
		checked: 0,
		changed: 0,
		failed: [],
		commands: { settled: 0, unresolved: 0 },
		unproven: 0,
		callbacks: await drainDueCallbacks(ctx, deps.engine, { limit, now: new Date(now) }),
	};
	const due = await ctx.context.adapter.findMany<OrderRecord>({
		model: ORDER_MODEL,
		where: [
			{ field: "nextReconcileAt", operator: "gt", value: EPOCH },
			{ field: "nextReconcileAt", operator: "lte", value: new Date(now - staleMs) },
		],
		sortBy: { field: "nextReconcileAt", direction: "asc" },
		limit,
	});
	for (const order of due) {
		const provider = Object.hasOwn(deps.providers, order.provider)
			? deps.providers[order.provider]
			: undefined;
		if (!provider) {
			await reschedule(ctx, order, () => ({ parkUntil: now + PARK_MS }));
			continue;
		}
		result.checked++;
		const changed = await sweepOrder(ctx, deps, provider, order, result);
		if (changed) result.changed++;
		// An aged open checkout is still read, once a week: the week is the delay between reads. The
		// decision is taken against the row the parking write sees, so a command or refund that
		// appeared meanwhile keeps the normal schedule.
		await reschedule(ctx, order, (latest) =>
			!changed && isAgedCheckout(latest, now, maxAgeMs)
				? { parkUntil: now + PARK_MS }
				: { changed },
		);
	}
	if (result.failed.length > 0)
		ctx.context.logger.error(
			`gcc-payments: reconcilePending could not re-read ${result.failed.length} of ${result.checked} orders`,
		);
	return result;
}

/**
 * One order's pass: the provider read, then recovery of refund commands and operator-confirmed
 * refunds from the latest row, then the callbacks. Each step runs even when an earlier one failed,
 * since they need different provider calls. Returns whether anything changed.
 */
async function sweepOrder(
	ctx: GenericEndpointContext,
	deps: SweepDeps,
	provider: PaymentProvider,
	order: OrderRecord,
	result: ReconcilePendingResult,
): Promise<boolean> {
	let changed = false;
	const fail = (error: unknown) =>
		result.failed.push({
			orderReferenceId: order.orderReferenceId,
			error: error instanceof Error ? error.message : String(error),
		});
	let latest = order;
	if (order.providerOrderId) {
		try {
			const reconciled = await reconcileOrder(
				ctx,
				deps.engine,
				provider,
				order,
				order.providerOrderId,
			);
			changed = reconciled.changed;
			latest = reconciled.order;
		} catch (error) {
			fail(error);
			latest =
				(await ctx.context.adapter.findOne<OrderRecord>({
					model: ORDER_MODEL,
					where: [{ field: "id", value: order.id }],
				})) ?? order;
		}
	}
	// A verified read settles the commands and holds it proves in the reconcile write itself.
	const before = moneyWork(order);
	const after = moneyWork(latest);
	for (const item of before)
		if ((item.startsWith("pending:") || item.startsWith("held:")) && !after.has(item))
			result.commands.settled++;
	const refundDeps = { engine: deps.engine, provider, options: deps.options };
	const recoveries = [
		...pendingCommands(latest.moneyCommands).map((entry) =>
			entry.operation === "refund"
				? () => recoverRefundCommand(ctx, refundDeps, orderById(order.id), entry, latest)
				: undefined,
		),
		...awaitingCommands(latest.moneyCommands).map((entry) =>
			entry.awaiting.operation === "refund"
				? () => recoverOperatorHold(ctx, refundDeps, orderById(order.id), entry, latest)
				: undefined,
		),
	];
	let recovered = false;
	for (const recover of recoveries) {
		// A void or cancel settles only from a verified read, which already ran.
		if (!recover) {
			result.commands.unresolved++;
			continue;
		}
		recovered = true;
		try {
			if ((await recover()).kind === "unresolved") {
				result.commands.unresolved++;
				continue;
			}
			result.commands.settled++;
			changed = true;
		} catch (error) {
			result.commands.unresolved++;
			fail(error);
		}
	}
	// Unproven commands, from the row as the run leaves it: a recovery may have changed them.
	const final = recovered
		? ((await ctx.context.adapter.findOne<OrderRecord>({
				model: ORDER_MODEL,
				where: [{ field: "id", value: order.id }],
			})) ?? latest)
		: latest;
	result.unproven += readCommands(final.moneyCommands).filter(
		(entry) => entry.state === "completed" && entry.unproven === true,
	).length;
	await deliverCallbacksQuietly(ctx, deps.engine, order);
	return changed;
}

/**
 * Whether the order's only work is an open checkout created more than `maxAgeMs` ago. Anything
 * else (a refund, a command, an operator hold) keeps it on the normal schedule.
 */
function isAgedCheckout(order: OrderRecord, now: number, maxAgeMs: number): boolean {
	if (
		!OPEN_STATUSES.has(order.status) ||
		(order.pendingRefundAmountMinor ?? 0) > 0 ||
		moneyWork(order).size > 0
	)
		return false;
	const startedAt =
		parseCheckoutAttempt(order.checkoutAttempt)?.startedAt ?? new Date(order.createdAt).getTime();
	return now - startedAt > maxAgeMs;
}

/**
 * Pushes the order's due time forward after an attempt: back to "due now" after a change. `decide`
 * sees the latest row, inside the guarded write.
 */
async function reschedule(
	ctx: GenericEndpointContext,
	order: OrderRecord,
	decide: (latest: OrderRecord) => { changed: boolean } | { parkUntil: number },
): Promise<void> {
	try {
		await mutateOrder<OrderRecord>(ctx, orderById(order.id), (row) => {
			if (!needsReconcile(row))
				return row.nextReconcileAt == null && !row.reconcileAttempts
					? null
					: { nextReconcileAt: null, reconcileAttempts: 0 };
			const outcome = decide(row);
			if ("parkUntil" in outcome) return { nextReconcileAt: new Date(outcome.parkUntil) };
			const attempts = outcome.changed ? 0 : (row.reconcileAttempts ?? 0) + 1;
			return {
				nextReconcileAt: new Date(Date.now() + reconcileBackoffMs(attempts)),
				reconcileAttempts: attempts,
			};
		});
	} catch (error) {
		ctx.context.logger.error(
			`gcc-payments: could not reschedule order ${order.id}: ${error instanceof Error ? error.message : error}`,
		);
	}
}

export interface ReconcilePendingBody {
	limit?: number | undefined;
	staleAfterMinutes?: number | undefined;
	maxAgeDays?: number | undefined;
}

export const reconcilePendingBodySchema: PublicSchema<ReconcilePendingBody | undefined> = z
	.object({
		limit: z.number().int().min(1).max(100).optional(),
		staleAfterMinutes: z.number().int().min(0).max(10_080).optional(),
		maxAgeDays: z.number().int().min(1).max(365).optional(),
	})
	.optional();

/**
 * The bound server action for the sweeper: `auth.api.gccPaymentsReconcilePending({ body })`. It is
 * `SERVER_ONLY`, so it cannot be called over HTTP.
 */
export function reconcilePendingEndpoint(deps: SweepDeps) {
	return createAuthEndpoint(
		"/gcc-payments/reconcile-pending",
		{
			method: "POST",
			body: reconcilePendingBodySchema,
			metadata: { SERVER_ONLY: true },
		},
		async (ctx) => {
			const body = ctx.body ?? {};
			return ctx.json(
				await reconcilePending(ctx, deps, {
					...(body.limit !== undefined ? { limit: body.limit } : {}),
					...(body.staleAfterMinutes !== undefined
						? { staleAfterMinutes: body.staleAfterMinutes }
						: {}),
					...(body.maxAgeDays !== undefined ? { maxAgeDays: body.maxAgeDays } : {}),
				}),
			);
		},
	);
}
