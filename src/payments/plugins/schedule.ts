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

/** Money work a provider read settles, by identity, so a write can tell when new work appears. */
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

export function needsReconcile(row: SchedulableRow): boolean {
	if (row.providerOrderId && row.status && OPEN_STATUSES.has(row.status)) return true;
	if ((row.pendingRefundAmountMinor ?? 0) > 0) return true;
	return moneyWork(row).size > 0;
}

function addsMoneyWork(previous: SchedulableRow, next: SchedulableRow): boolean {
	const before = moneyWork(previous);
	return [...moneyWork(next)].some((item) => !before.has(item));
}

function owesCallbacks(row: SchedulableRow): boolean {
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

/** Only transitions are written, so unrelated writes never push work back. New money work is due now. */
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

export function reconcileBackoffMs(attempts: number): number {
	if (attempts <= 0) return 0;
	return Math.min(5 * MINUTE * 2 ** (attempts - 1), 6 * 60 * MINUTE);
}

export function callbackBackoffMs(failures: number): number {
	if (failures <= 1) return 0;
	return Math.min(30_000 * (2 ** (failures - 1) - 1), 60 * MINUTE);
}

/** Lower bound for `lte` filters on due columns, so null never matches as due. */
export const EPOCH = new Date(0);
