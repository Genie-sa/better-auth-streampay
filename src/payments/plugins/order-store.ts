import type { GenericEndpointContext, Where } from "better-auth";
import { isUniqueConstraintError } from "../core/unique";
import { scheduleFields } from "./schedule";

export const ORDER_MODEL = "gccPaymentOrder";
export const WEBHOOK_EVENT_MODEL = "gccPaymentWebhookEvent";

const MAX_ATTEMPTS = 3;

export class OrderStoreConflictError extends Error {
	readonly model = ORDER_MODEL;
	constructor(message: string) {
		super(message);
		this.name = "OrderStoreConflictError";
	}
}

export class OrderStoreMissingError extends Error {
	readonly model = ORDER_MODEL;
	constructor(message: string) {
		super(message);
		this.name = "OrderStoreMissingError";
	}
}

interface Versioned {
	id?: string;
	version?: number | null;
}

export type OrderWhere = () => Where[];
export type OrderUpdatePayload = Record<string, unknown>;

export interface MutateResult<Row> {
	previous: Row;
	applied: OrderUpdatePayload;
}

export function mutatedRow<Row>(result: MutateResult<Row>): Row {
	return { ...result.previous, ...result.applied };
}

export function hasGuardedUpdates(adapter: unknown): boolean {
	return (
		typeof adapter === "object" &&
		adapter !== null &&
		typeof Reflect.get(adapter, "incrementOne") === "function"
	);
}

// `compute` runs again on every retry, so it must derive its update only from the row it receives.
export async function mutateOrder<Row extends Versioned>(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	compute: (row: Row) => Record<string, unknown> | null,
): Promise<MutateResult<Row>> {
	if (!hasGuardedUpdates(ctx.context.adapter))
		throw new Error(
			"gcc-payments: the database adapter has no guarded `incrementOne` update (Better Auth >= 1.6.23)",
		);
	let lastConflictVersion: number | null = null;
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		const row = await ctx.context.adapter.findOne<Row>({ model: ORDER_MODEL, where: where() });
		if (!row) {
			throw new OrderStoreMissingError(
				"gcc-payments: order row not found while applying a versioned update",
			);
		}
		const computed = compute(row);
		if (computed === null) return { previous: row, applied: {} };
		const update = {
			...computed,
			...scheduleFields(row as Record<string, unknown>, computed, new Date()),
		};
		const readVersion = row.version ?? 0;
		lastConflictVersion = readVersion;
		const writeToken = readVersion + 1;
		if (!Number.isSafeInteger(writeToken)) throw new Error("gcc-payments: order version exhausted");
		const affected = await ctx.context.adapter.incrementOne<Row>({
			model: ORDER_MODEL,
			where: [
				...(row.id ? [{ field: "id", value: row.id }] : where()),
				{ field: "version", value: readVersion },
			],
			increment: { version: 1 },
			set: update,
		});
		if (affected) return { previous: row, applied: { ...update, version: writeToken } };
		ctx.context.logger.warn(
			`gcc-payments: optimistic version conflict on ${ORDER_MODEL} (version=${readVersion}, attempt ${attempt + 1}/${MAX_ATTEMPTS}), retrying`,
		);
	}
	throw new OrderStoreConflictError(
		`gcc-payments: could not apply ${ORDER_MODEL} update after ${MAX_ATTEMPTS} attempts (last version=${lastConflictVersion})`,
	);
}

export type InsertUniqueResult<Row> = { won: true; row: Row } | { won: false; row: Row | null };

// Adapters that do not enforce uniqueness (the memory adapter) are handled by reading the key back:
// the oldest row wins and a losing duplicate deletes itself.
export async function insertUnique<Row extends { id: string }>(
	ctx: GenericEndpointContext,
	model: string,
	data: Record<string, unknown>,
	key: Where[],
	orderedBy = "createdAt",
): Promise<InsertUniqueResult<Row>> {
	let created: Row;
	try {
		created = await ctx.context.adapter.create<Record<string, unknown>, Row>({ model, data });
	} catch (error) {
		const winner = await ctx.context.adapter.findOne<Row>({ model, where: key });
		if (winner || isUniqueConstraintError(error)) return { won: false, row: winner };
		throw error;
	}
	const holders = await ctx.context.adapter.findMany<Row>({
		model,
		where: key,
		sortBy: { field: orderedBy, direction: "asc" },
		limit: 2,
	});
	const [first] = holders;
	if (holders.length < 2 || !first || first.id === created.id) return { won: true, row: created };
	await ctx.context.adapter.delete({ model, where: [{ field: "id", value: created.id }] });
	return { won: false, row: first };
}
