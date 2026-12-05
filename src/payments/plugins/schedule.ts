/**
 * Due-work scheduling. Two indexed columns make the engine's background work queryable without
 * scanning or parsing journals:
 *
 * - `nextReconcileAt`: the order needs a provider re-read (an open checkout, a refund still
 *   pending or unknown, a money command whose outcome is unresolved, one an operator confirmed
 *   that no read has recorded yet, a discrepancy block (including one that holds unexplained money),
 *   or a discovery the adapter marked incomplete and no complete read has confirmed yet). It
 *   holds the time the work became due; the sweeper advances it after every
 *   attempt, with backoff (`reconcileBackoffMs`), and new work pulls it back to now.
 * - `callbacksDueAt`: merchant callbacks are owed. Draining them needs no provider read.
 *
 * `mutateOrder` keeps both columns consistent on every guarded write: it sets a column when work
 * appears and clears it when the work is gone, unless the write sets the column itself.
 */
import { readCallbacks, readCommands } from "./journals";
import { hasOpenMoney, readLedger, refundView } from "./ledger";

/** Statuses whose checkout can still change on the provider without any action from us. */
export const OPEN_STATUSES: ReadonlySet<string> = new Set([
	"new",
	"approved",
	"updated",
	"authorised",
]);

interface SchedulableRow {
	status?: string | null;
	providerOrderId?: string | null;
	pendingRefundAmountMinor?: number | null;
	appliedOperations?: string | null;
	moneyCommands?: string | null;
	callbacks?: string | null;
	nextReconcileAt?: Date | string | null;
	callbacksDueAt?: Date | string | null;
}

/**
 * The money work on a row that a provider read settles: each unresolved command, operator hold,
 * command whose reference-only attribution is no longer unique, open refund (or unproven rest of a
 * partial success), a standing discrepancy block (also when it holds unexplained money a read
 * reported; round 13), and an incomplete discovery (a refund the provider records may be missing;
 * round 10 I2, round 11 I1), by identity, so a write can tell when new work appears. An open refund or a claim that keeps part of a reported reversal unbooked is work too,
 * so the order is read until the overlap resolves and the reversal books the rest.
 */
export function moneyWork(
	row: Pick<SchedulableRow, "appliedOperations" | "moneyCommands">,
): Set<string> {
	const work = new Set<string>();
	for (const entry of readCommands(row.moneyCommands)) {
		if (entry.state === "pending") work.add(`pending:${entry.id}`);
		if (entry.state === "completed" && entry.awaiting) work.add(`held:${entry.id}`);
		if (entry.state === "completed" && entry.unproven) work.add(`unproven:${entry.id}`);
	}
	const ledger = readLedger(row.appliedOperations);
	for (const entry of Object.values(ledger.entries))
		if (entry.kind === "refunded" && hasOpenMoney(refundView(entry)))
			work.add(`refund:${entry.id}`);
	if (ledger.discrepancy) work.add("discrepancy");
	if (ledger.incompleteRead) work.add("incomplete");
	return work;
}

/** Whether a provider re-read could still change this order or resolve one of its commands. */
export function needsReconcile(row: SchedulableRow): boolean {
	if (row.providerOrderId && row.status && OPEN_STATUSES.has(row.status)) return true;
	if ((row.pendingRefundAmountMinor ?? 0) > 0) return true;
	return moneyWork(row).size > 0;
}

/** Whether `next` carries money work that `previous` did not. */
function addsMoneyWork(previous: SchedulableRow, next: SchedulableRow): boolean {
	const before = moneyWork(previous);
	return [...moneyWork(next)].some((item) => !before.has(item));
}

export function owesCallbacks(row: SchedulableRow): boolean {
	return readCallbacks(row.callbacks).owed.length > 0;
}

const SCHEDULE_INPUTS = [
	"status",
	"providerOrderId",
	"pendingRefundAmountMinor",
	"appliedOperations",
	"moneyCommands",
	"callbacks",
] as const;

/**
 * The schedule fields an update must also write so the due columns match the row it produces.
 * Only transitions are written (work appears: due now; work gone: cleared), so a busy order is not
 * pushed back by every unrelated write. New money work (a command, an operator hold, an open refund)
 * also pulls a later due time back to now: it must not inherit a parked checkout's week, or a
 * backoff earned by other work.
 */
export function scheduleFields(
	previous: SchedulableRow,
	update: Record<string, unknown>,
	now: Date,
): Record<string, unknown> {
	if (!SCHEDULE_INPUTS.some((field) => field in update)) return {};
	const next = { ...previous, ...update } as SchedulableRow;
	const fields: Record<string, unknown> = {};
	if (!("nextReconcileAt" in update)) {
		const needs = needsReconcile(next);
		const dueLater =
			previous.nextReconcileAt != null &&
			new Date(previous.nextReconcileAt).getTime() > now.getTime();
		if (needs && previous.nextReconcileAt == null) fields.nextReconcileAt = now;
		else if (needs && dueLater && addsMoneyWork(previous, next)) fields.nextReconcileAt = now;
		if (!needs && previous.nextReconcileAt != null) fields.nextReconcileAt = null;
	}
	if (!("callbacksDueAt" in update)) {
		const owed = owesCallbacks(next);
		if (owed && previous.callbacksDueAt == null) fields.callbacksDueAt = now;
		if (!owed && previous.callbacksDueAt != null) fields.callbacksDueAt = null;
	}
	return fields;
}

const MINUTE = 60_000;

/** Delay before the next provider re-read after `attempts` reads that changed nothing or failed. */
export function reconcileBackoffMs(attempts: number): number {
	if (attempts <= 0) return 0;
	return Math.min(5 * MINUTE * 2 ** (attempts - 1), 6 * 60 * MINUTE);
}

/**
 * Delay before redelivering callbacks after `failures` consecutive failed deliveries. The first
 * retry is due at once (the next request or sweep), later ones back off up to an hour.
 */
export function callbackBackoffMs(failures: number): number {
	if (failures <= 1) return 0;
	return Math.min(30_000 * (2 ** (failures - 1) - 1), 60 * MINUTE);
}

/** The lower bound used with `lte` filters on due columns, so null never matches as due. */
export const EPOCH = new Date(0);
