import type { GenericEndpointContext, Where } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { z } from "zod";
import { errorMessage, PAYMENT_ERROR_CODES } from "../core/errors";
import type { PaymentProvider } from "../core/provider";
import type { PublicSchema } from "../core/schema";
import type { PaymentOrderState } from "../core/types";
import type { PaymentEngine, PaymentOptions } from "../plugin-types";
import { type OrderRecord, orderById } from "./order";
import { ORDER_MODEL } from "./order-store";
import { publicOrder, publicRemote } from "./public-order";
import { deliverCallbacksQuietly, reconcileOrder } from "./reconcile";
import { confirmObservedCommands } from "./refund-command";
import {
	type PaginationQuery,
	type PaginationQueryInput,
	paginationQuery,
	refreshQuerySchema,
} from "./shared";

export function notFound(): APIError {
	return new APIError("NOT_FOUND", {
		message: PAYMENT_ERROR_CODES.ORDER_NOT_FOUND.message,
		code: "ORDER_NOT_FOUND",
	});
}

export async function findOrder(ctx: GenericEndpointContext, where: Where[]): Promise<OrderRecord> {
	const matches = await ctx.context.adapter.findMany<OrderRecord>({
		model: ORDER_MODEL,
		where,
		limit: 2,
	});
	if (matches.length > 1)
		throw new APIError("CONFLICT", {
			message: PAYMENT_ERROR_CODES.ORDER_AMBIGUOUS.message,
			code: "ORDER_AMBIGUOUS",
		});
	const [record] = matches;
	if (!record) throw notFound();
	return record;
}

export async function syncOrder(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: PaymentProvider,
	options: PaymentOptions,
	order: OrderRecord,
	providerOrderId: string,
): Promise<{ order: OrderRecord; remote: PaymentOrderState }> {
	const reconciled = await reconcileOrder(ctx, engine, provider, order, providerOrderId);
	const confirmed = await confirmObservedCommands(
		ctx,
		{ engine, provider, options },
		orderById(order.id),
		reconciled.order,
	);
	await deliverCallbacksQuietly(ctx, engine, confirmed);
	return { order: confirmed, remote: reconciled.remote };
}

export async function refreshOrder(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	providers: Record<string, PaymentProvider>,
	order: OrderRecord,
	options: PaymentOptions,
): Promise<{ order: OrderRecord; remote?: PaymentOrderState }> {
	const provider = Object.hasOwn(providers, order.provider) ? providers[order.provider] : undefined;
	if (!provider || !order.providerOrderId) {
		await deliverCallbacksQuietly(ctx, engine, order);
		return { order };
	}
	try {
		return await syncOrder(ctx, engine, provider, options, order, order.providerOrderId);
	} catch (error) {
		ctx.context.logger.warn(
			`gcc-payments: refresh of order ${order.id} failed; serving stored state: ${errorMessage(error)}`,
		);
		await deliverCallbacksQuietly(ctx, engine, order);
		return { order };
	}
}

export interface ListOrdersQuery {
	provider?: string | undefined;
	status?: string | undefined;
}

const listOrdersQuerySchema: PublicSchema<
	(PaginationQueryInput & ListOrdersQuery) | undefined,
	(PaginationQuery & ListOrdersQuery) | undefined
> = z
	.object({
		...paginationQuery,
		provider: z.string().optional(),
		status: z.string().optional(),
	})
	.optional();

export const orders = () => {
	return (
		providers: Record<string, PaymentProvider>,
		options: PaymentOptions,
		engine: PaymentEngine,
	) => {
		const respond = async (ctx: GenericEndpointContext, record: OrderRecord) => {
			if (ctx.query?.refresh !== true) return ctx.json(publicOrder(record));
			const refreshed = await refreshOrder(ctx, engine, providers, record, options);
			return ctx.json({
				...publicOrder(refreshed.order),
				...(refreshed.remote ? { remote: publicRemote(refreshed.remote) } : {}),
			});
		};
		return {
			gccPaymentsGetOrder: createAuthEndpoint(
				"/gcc-payments/orders/:providerOrderId",
				{ method: "GET", query: refreshQuerySchema, use: [sessionMiddleware] },
				async (ctx) => {
					const providerOrderId = ctx.params?.providerOrderId;
					if (!providerOrderId) throw notFound();
					// Another user's order is indistinguishable from a missing one.
					const record = await findOrder(ctx, [
						{ field: "providerOrderId", value: providerOrderId },
						{ field: "userId", value: ctx.context.session.user.id },
					]);
					return respond(ctx, record);
				},
			),
			gccPaymentsGetOrderByReferenceId: createAuthEndpoint(
				"/gcc-payments/orders/reference-id/:referenceId",
				{ method: "GET", query: refreshQuerySchema, use: [sessionMiddleware] },
				async (ctx) => {
					const referenceId = ctx.params?.referenceId;
					if (!referenceId) throw notFound();
					const record = await ctx.context.adapter.findOne<OrderRecord>({
						model: ORDER_MODEL,
						where: [{ field: "orderReferenceId", value: referenceId }],
					});
					if (!record || record.userId !== ctx.context.session.user.id) throw notFound();
					return respond(ctx, record);
				},
			),
			gccPaymentsListOrders: createAuthEndpoint(
				"/gcc-payments/orders",
				{ method: "GET", query: listOrdersQuerySchema, use: [sessionMiddleware] },
				async (ctx) => {
					const where: Where[] = [{ field: "userId", value: ctx.context.session.user.id }];
					if (ctx.query?.provider) where.push({ field: "provider", value: ctx.query.provider });
					if (ctx.query?.status) where.push({ field: "status", value: ctx.query.status });
					const records = await ctx.context.adapter.findMany<OrderRecord>({
						model: ORDER_MODEL,
						where,
						limit: ctx.query?.limit ?? 20,
						offset: ctx.query?.offset ?? 0,
						sortBy: { field: "createdAt", direction: "desc" },
					});
					return ctx.json({ orders: records.map(publicOrder) });
				},
			),
		};
	};
};
