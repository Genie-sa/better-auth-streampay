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

/** The order row after a mutation, as the database now holds it. */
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

/**
 * Applies `compute` to the latest row under optimistic `version` concurrency. `compute` runs again
 * on every retry, so it must derive its update from the row it receives and nothing else mutable.
 */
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

/**
 * A void and the money booked against it so far. A reversal can report more than the payment held
 * when it arrived (a pending refund still reserved part of it); the rest is booked once that money
 * is free, so the ledger converges on the provider's reversal whatever the delivery order.
 */
export interface VoidBooking {
	key: string;
	amountMinor: number;
}

/** A ledger entry: the key of an operation applied once, or a void with its booked amount. */
export type LedgerEntry = string | VoidBooking;

export function isVoidBooking(entry: LedgerEntry): entry is VoidBooking {
	return typeof entry !== "string";
}

export function readAppliedOperations(value?: string | null): LedgerEntry[] {
	if (!value) return [];
	const parsed: unknown = JSON.parse(value);
	if (
		!Array.isArray(parsed) ||
		parsed.some(
			(entry) =>
				typeof entry !== "string" &&
				(typeof entry !== "object" ||
					entry === null ||
					typeof entry.key !== "string" ||
					!Number.isSafeInteger(entry.amountMinor) ||
					entry.amountMinor < 0),
		)
	) {
		throw new Error("gcc-payments: invalid applied operation ledger");
	}
	return parsed as LedgerEntry[];
}

export type InsertUniqueResult<Row> = { won: true; row: Row } | { won: false; row: Row | null };

/**
 * Inserts a row keyed by a unique column and reports whether this writer won the key. The database
 * enforces the constraint (`unique: true` in the schema); a violation means another writer won, and
 * the winner is read back. Adapters that do not enforce uniqueness (the memory adapter) are handled
 * by reading the key back after the insert: the oldest row wins and a losing duplicate deletes
 * itself, so two writers whose initial reads both missed still agree on one owner.
 */
export async function insertUnique<Row extends { id: string }>(
	ctx: GenericEndpointContext,
	model: string,
	data: Record<string, unknown>,
	key: Where[],
	/** The insertion-time column that orders duplicates (`createdAt`, `receivedAt`). */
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
