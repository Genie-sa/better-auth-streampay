import type { SubscriptionDetailed } from "@streamsdk/typescript";
import { z } from "zod";
import type { StreamPayClient } from "../../types";
import { confirmInvoice } from "../../utils/payment-evidence";
import { parseDate } from "./reconcile";
import type { Subscription } from "./types";

const HISTORY_LIMIT = 50;
/** StreamPay stamps invoice and subscription period boundaries separately, seconds apart. */
const BOUNDARY_TOLERANCE_MS = 60_000;
const id = z.string().min(1);
const recurringInvoice = z.object({
	id,
	type: z.literal("RECURRING"),
	status: z.literal("COMPLETED"),
	organization_consumer_id: id,
	subscription_id: id.nullish(),
	subscription: z.object({ id }).nullish(),
	currency: id,
	period_start: z.string(),
	period_end: z.string(),
});

export function renewalBaseline(row: Subscription) {
	return row.renewedCycleNumber ?? row.currentCycleNumber ?? null;
}

function sameBoundary(a: number | undefined, b: number | undefined): boolean {
	return a !== undefined && b !== undefined && Math.abs(a - b) <= BOUNDARY_TOLERANCE_MS;
}

function overlapsCurrentPeriod(input: unknown, stream: SubscriptionDetailed): boolean {
	const invoice = recurringInvoice.safeParse(input);
	if (!invoice.success) return false;
	const start = parseDate(invoice.data.period_start)?.getTime();
	const end = parseDate(invoice.data.period_end)?.getTime();
	const currentStart = parseDate(stream.current_period_start)?.getTime();
	const currentEnd = parseDate(stream.current_period_end)?.getTime();
	if (
		start === undefined ||
		end === undefined ||
		currentStart === undefined ||
		currentEnd === undefined ||
		end <= start
	)
		return false;
	// Provider invoice and subscription period boundaries can differ by seconds.
	return start < currentEnd && end > currentStart;
}

/** The latest invoice proves a renewal only if it is the recurring charge for the current period. */
export async function confirmLatestRenewal(
	client: StreamPayClient,
	row: Subscription,
	stream: SubscriptionDetailed,
	invoiceId: string,
): Promise<boolean> {
	const candidate = await client.getInvoice(invoiceId);
	if (!overlapsCurrentPeriod(candidate, stream)) return false;
	const invoice = await confirmInvoice(client, candidate);
	return (
		invoice?.id === invoiceId &&
		invoice.organization_consumer_id === row.streampayConsumerId &&
		(invoice.subscription_id ?? invoice.subscription?.id) === row.streampaySubscriptionId &&
		(row.currency === null || invoice.currency === row.currency)
	);
}

function readPeriod(input: unknown, row: Subscription, expectedCurrency: string) {
	const invoice = recurringInvoice.safeParse(input);
	if (!invoice.success) return null;
	const { id, subscription, subscription_id, organization_consumer_id, currency } = invoice.data;
	const start = parseDate(invoice.data.period_start)?.getTime();
	const end = parseDate(invoice.data.period_end)?.getTime();
	if (
		(subscription_id ?? subscription?.id) !== row.streampaySubscriptionId ||
		(subscription && subscription_id && subscription.id !== subscription_id) ||
		organization_consumer_id !== row.streampayConsumerId ||
		currency !== expectedCurrency ||
		start === undefined ||
		end === undefined ||
		end <= start
	)
		return null;
	return { id, start, end };
}

/**
 * Finds the paid recurring invoice for the cycle after `baseline`. Contiguous periods run back from
 * the provider's current period and must meet the period the row recorded for its local cycle, which
 * a lifecycle event can advance past the renewed baseline.
 */
export async function findNextHistoricalRenewal(
	client: StreamPayClient,
	stream: SubscriptionDetailed,
	row: Subscription,
	baseline: number,
): Promise<{ invoiceId: string; cycle: number } | null> {
	const latestCycle = stream.current_cycle_number;
	const localCycle = row.currentCycleNumber;
	const localStart = row.periodStart?.getTime();
	const localEnd = row.periodEnd?.getTime();
	const currency = row.currency ?? stream.currency ?? stream.latest_invoice?.currency;
	const latestId = stream.latest_invoice?.id;
	const currentStart = parseDate(stream.current_period_start)?.getTime();
	const currentEnd = parseDate(stream.current_period_end)?.getTime();
	if (
		latestCycle === undefined ||
		!stream.id ||
		stream.id !== row.streampaySubscriptionId ||
		!row.streampayConsumerId ||
		row.streampayConsumerId !== stream.organization_consumer_id ||
		!Number.isSafeInteger(latestCycle) ||
		!Number.isSafeInteger(baseline) ||
		baseline < 1 ||
		localCycle === null ||
		!Number.isSafeInteger(localCycle) ||
		localCycle < 1 ||
		localCycle > latestCycle ||
		localEnd === undefined ||
		latestCycle - baseline <= 1 ||
		latestCycle - Math.min(localCycle, baseline) > HISTORY_LIMIT ||
		!currency ||
		!latestId ||
		currentStart === undefined ||
		currentEnd === undefined
	)
		return null;

	const list = await client.listInvoices({
		subscription_id: stream.id,
		limit: HISTORY_LIMIT,
		statuses: ["COMPLETED"],
	});
	const invoices = list.data ?? [];
	if (list.pagination?.has_next_page || invoices.length > HISTORY_LIMIT) return null;
	const recurring = invoices.filter((candidate) => candidate.type === "RECURRING");
	const periods = recurring.flatMap((candidate) => {
		const period = readPeriod(candidate, row, currency);
		return period ? [period] : [];
	});
	if (
		periods.length !== recurring.length ||
		new Set(periods.map(({ id }) => id)).size !== periods.length
	)
		return null;
	// Anchor both ends of the chain, including periods whose callbacks were already recovered.
	const [latest, ...earlier] = periods.sort((a, b) => b.start - a.start);
	if (
		latest?.id !== latestId ||
		!sameBoundary(latest.start, currentStart) ||
		!sameBoundary(latest.end, currentEnd)
	)
		return null;
	const span = latestCycle - localCycle;
	const targetIndex = latestCycle - baseline - 2;
	const chainLength = Math.max(targetIndex + 1, span - 1);
	const chain = earlier.slice(0, chainLength);
	const afterLocal = span === 1 ? latest : earlier[span - 2];
	const anchored =
		span === 0
			? sameBoundary(latest.start, localStart) && sameBoundary(latest.end, localEnd)
			: sameBoundary(afterLocal?.start, localEnd);
	const chainStart = chain.at(-1)?.start ?? latest.start;
	if (
		!anchored ||
		chain.length !== chainLength ||
		chain.some(
			({ end }, index) => !sameBoundary(end, index === 0 ? latest.start : chain[index - 1]?.start),
		) ||
		earlier.slice(chainLength).some(({ end }) => end > chainStart + BOUNDARY_TOLERANCE_MS)
	)
		return null;
	const target = chain[targetIndex];
	if (!target) return null;

	const candidate = await client.getInvoice(target.id);
	const period = readPeriod(candidate, row, currency);
	if (period?.id !== target.id || period.start !== target.start || period.end !== target.end)
		return null;
	const confirmed = await confirmInvoice(client, candidate);
	return confirmed ? { invoiceId: target.id, cycle: baseline + 1 } : null;
}
