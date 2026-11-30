import type { SubscriptionDetailed } from "@streamsdk/typescript";
import type { StreamPayClient } from "../../types";
import { findPaidCheckoutInvoice } from "../../utils/payment-evidence";
import type { StreamPayWebhookPayload } from "../../webhooks/events";
import {
	deliverWebhookEvent,
	WEBHOOK_EVENT_MODEL,
	type WebhookEventRow,
	webhookEventId,
} from "../../webhooks/inbox";
import type { SyncContext } from "./adapter";
import type { ResolvedPlans } from "./plans";
import {
	isOlderProviderState,
	lifecycleWriteGuard,
	parseDate,
	projectSubscriptionAgainstExisting,
	subscriptionItemProductId,
	subscriptionItemQuantity,
} from "./reconcile";
import {
	confirmLatestRenewal,
	findNextHistoricalRenewal,
	renewalBaseline,
} from "./renewal-evidence";
import {
	initialActivationEventId,
	initialActivationScope,
	releaseLockOfCompletedRenewal,
	syncWebhookPayload,
} from "./sync";
import {
	APP_ID_METADATA_KEY,
	PLAN_NAME_METADATA_KEY,
	REFERENCE_ID_METADATA_KEY,
	REFERENCE_TYPE_METADATA_KEY,
	type StreamPayPlanLike,
	SUBSCRIPTION_ROW_ID_METADATA_KEY,
	type Subscription,
	type SubscriptionsOptions,
} from "./types";

const MODEL = "subscription";
export type PaymentRecoveryStatus = "recovered" | "unchanged" | "needs_review" | "retry";

type RecoveryOptions = {
	client: StreamPayClient;
	plans: ResolvedPlans;
	subscriptions: SubscriptionsOptions;
};

function ownsCheckoutLink(
	link: Awaited<ReturnType<StreamPayClient["getPaymentLink"]>>,
	row: Subscription,
	options: SubscriptionsOptions,
) {
	const metadata = link.custom_metadata;
	return (
		link.id === row.streampayPaymentLinkId &&
		metadata?.[SUBSCRIPTION_ROW_ID_METADATA_KEY] === row.id &&
		metadata?.[APP_ID_METADATA_KEY] === options.appId &&
		metadata?.[REFERENCE_ID_METADATA_KEY] === row.referenceId &&
		metadata?.[REFERENCE_TYPE_METADATA_KEY] === (row.referenceType ?? "user") &&
		metadata?.[PLAN_NAME_METADATA_KEY] === row.plan
	);
}

async function recoverTrial(
	ctx: SyncContext,
	row: Subscription,
	{ client, plans, subscriptions }: RecoveryOptions,
	plan: StreamPayPlanLike,
	linkId: string,
	consumerId: string,
): Promise<PaymentRecoveryStatus> {
	if (!plan.trialPeriodDays || !row.activeSlotKey) return "unchanged";
	const link = await client.getPaymentLink(linkId);
	if (!link.trial_period_days) return "unchanged";
	if (
		!ownsCheckoutLink(link, row, subscriptions) ||
		link.amount_collected_in_smallest_unit !== 0 ||
		link.organization_consumer_id !== consumerId ||
		link.trial_period_days !== plan.trialPeriodDays
	)
		return "needs_review";

	const list = await client.listSubscriptions({
		organization_consumer_id: consumerId,
		product_ids: [plan.productId],
		limit: 10,
	});
	if (list.pagination?.has_next_page || (list.data?.length ?? 0) > 10) return "needs_review";
	const candidates = (list.data ?? []).filter(
		(candidate) => candidate.latest_invoice?.payment_link_id === linkId,
	);
	const [candidate] = candidates;
	if (candidates.length === 0) {
		return list.data?.some(
			(candidate) =>
				(candidate.status === "TRIALING" || candidate.status === "TRIAL_PENDING") &&
				!candidate.latest_invoice?.payment_link_id,
		)
			? "needs_review"
			: "unchanged";
	}
	if (candidates.length !== 1 || !candidate?.id) return "needs_review";

	const stream = await client.getSubscription(candidate.id);
	if (
		stream.id !== candidate.id ||
		stream.organization_consumer_id !== consumerId ||
		stream.latest_invoice?.payment_link_id !== linkId ||
		stream.trial_period_days !== plan.trialPeriodDays ||
		stream.currency !== row.currency ||
		stream.items?.length !== 1 ||
		subscriptionItemProductId(stream.items[0]) !== plan.productId
	)
		return "needs_review";
	if (stream.status === "TRIAL_PENDING") return "unchanged";
	const trialEnd = parseDate(stream.trial_end);
	if (stream.status !== "TRIALING" || !trialEnd || trialEnd.getTime() <= Date.now())
		return "needs_review";

	const projected = projectSubscriptionAgainstExisting(row, stream, plans);
	if (isOlderProviderState(row, projected)) return "retry";
	const updated = await ctx.context.adapter.update<Subscription>({
		model: MODEL,
		where: [
			...lifecycleWriteGuard(row),
			{ field: "streampayPaymentLinkId", value: linkId },
			{ field: "activeSlotKey", value: row.activeSlotKey },
		],
		update: projected,
	});
	return updated ? "recovered" : "retry";
}

/** The reserved quote, rescaled to the seat count a buyer may choose on the hosted checkout. */
function expectedCheckoutTotal(
	row: Subscription,
	plan: StreamPayPlanLike,
	stream: SubscriptionDetailed,
): number | null {
	const reserved = row.amountInSmallestUnit;
	if (!plan.seatBilling?.customerEditable) return reserved;
	const item = stream.items?.find((entry) => subscriptionItemProductId(entry) === plan.productId);
	const paidSeats = item ? subscriptionItemQuantity(item) : null;
	const { minimum = 1, maximum } = plan.seatBilling;
	if (
		reserved === null ||
		!row.seats ||
		reserved % row.seats !== 0 ||
		paidSeats === null ||
		paidSeats < minimum ||
		(maximum !== undefined && paidSeats > maximum)
	)
		return null;
	const total = (reserved / row.seats) * paidSeats;
	return Number.isSafeInteger(total) ? total : null;
}

async function recoverCheckout(
	ctx: SyncContext,
	row: Subscription,
	options: RecoveryOptions,
): Promise<PaymentRecoveryStatus> {
	const { client, plans, subscriptions } = options;
	const linkId = row.streampayPaymentLinkId;
	const consumerId = row.streampayConsumerId;
	if (!linkId || !consumerId) return "unchanged";
	const plan = plans.byName.get(row.plan);
	if (!plan || plan.productId !== row.productId) return "needs_review";
	const evidence = await findPaidCheckoutInvoice(client, linkId, consumerId);
	if (evidence.status === "needs_review") return "needs_review";
	if (evidence.status === "unpaid")
		return recoverTrial(ctx, row, options, plan, linkId, consumerId);
	const invoice = evidence.invoice;
	const subscriptionId = invoice?.subscription_id ?? invoice?.subscription?.id;
	if (!invoice || !subscriptionId || invoice.currency !== row.currency) {
		return "needs_review";
	}

	const [stream, link] = await Promise.all([
		client.getSubscription(subscriptionId),
		client.getPaymentLink(linkId),
	]);
	const metadata = link.custom_metadata;
	if (
		!ownsCheckoutLink(link, row, subscriptions) ||
		stream.id !== subscriptionId ||
		stream.organization_consumer_id !== consumerId ||
		stream.status !== "ACTIVE" ||
		!stream.items?.some((item) => subscriptionItemProductId(item) === plan.productId) ||
		invoice.total !== expectedCheckoutTotal(row, plan, stream)
	) {
		return "needs_review";
	}
	const activation: StreamPayWebhookPayload = {
		webhook_delivery_id: `recovery-activation:${subscriptionId}`,
		event_type: "SUBSCRIPTION_ACTIVATED",
		entity_type: "SUBSCRIPTION",
		entity_id: subscriptionId,
		entity_url: "",
		status: "ACTIVE",
		timestamp: stream.updated_at ?? new Date().toISOString(),
		data: {
			metadata: metadata ?? {},
			payment_link: { id: linkId, url: "" },
			invoice: { id: invoice.id, url: "" },
		},
	};
	await syncWebhookPayload(ctx, activation, client, plans, subscriptions, {
		rawBody: JSON.stringify(activation),
		...(subscriptions.maxWebhookAttempts === undefined
			? {}
			: { maxAttempts: subscriptions.maxWebhookAttempts }),
		retryOnCallbackError: subscriptions.retryOnCallbackError !== false,
	});
	const updated = await ctx.context.adapter.findOne<Subscription>({
		model: MODEL,
		where: [{ field: "id", value: row.id }],
	});
	return updated?.streampaySubscriptionId === subscriptionId && updated.status === "active"
		? "recovered"
		: "needs_review";
}

async function recoverRenewal(
	ctx: SyncContext,
	row: Subscription,
	{ client, plans, subscriptions }: RecoveryOptions,
): Promise<PaymentRecoveryStatus> {
	const subscriptionId = row.streampaySubscriptionId;
	if (
		!subscriptionId ||
		(row.status !== "active" && row.status !== "past_due" && row.status !== "trialing")
	) {
		return "unchanged";
	}
	if (
		row.renewalCallbackEventId &&
		!(await releaseLockOfCompletedRenewal(ctx, row.id, row.renewalCallbackEventId))
	) {
		return "retry";
	}
	const stream = await client.getSubscription(subscriptionId);
	if (
		stream.id !== subscriptionId ||
		!row.streampayConsumerId ||
		stream.organization_consumer_id !== row.streampayConsumerId
	) {
		return "needs_review";
	}
	const cycle = stream.current_cycle_number;
	const baseline = renewalBaseline(row);
	const latestInvoiceId = stream.latest_invoice?.id;
	if (
		stream.status !== "ACTIVE" ||
		cycle === undefined ||
		!Number.isSafeInteger(cycle) ||
		cycle <= (baseline ?? 0) ||
		!latestInvoiceId ||
		stream.latest_invoice?.status !== "COMPLETED"
	) {
		return "unchanged";
	}
	if (baseline === null) {
		const providerPeriodEnd = parseDate(stream.current_period_end);
		if (!row.periodEnd || !providerPeriodEnd) return "needs_review";
		if (providerPeriodEnd <= row.periodEnd) return "unchanged";
	}
	let invoiceId = latestInvoiceId;
	let claimedCycle = cycle;
	if (baseline !== null && cycle - baseline > 1) {
		const historical = await findNextHistoricalRenewal(client, stream, row, baseline);
		if (!historical) return "needs_review";
		({ invoiceId, cycle: claimedCycle } = historical);
	} else if (!(await confirmLatestRenewal(client, row, stream, invoiceId))) return "needs_review";

	const renewal: StreamPayWebhookPayload = {
		webhook_delivery_id: `recovery-renewal:${invoiceId}`,
		event_type: "SUBSCRIPTION_CYCLE_RENEWED_SUCCESSFULLY",
		entity_type: "SUBSCRIPTION",
		entity_id: subscriptionId,
		entity_url: "",
		status: "ACTIVE",
		timestamp: stream.updated_at ?? new Date().toISOString(),
		data: { invoice: { id: invoiceId, url: "" } },
	};
	const receipt = await ctx.context.adapter.findOne<WebhookEventRow>({
		model: WEBHOOK_EVENT_MODEL,
		where: [{ field: "eventId", value: webhookEventId(renewal) }],
	});
	if (receipt?.status === "pending") return "retry";
	if (receipt?.status === "dead_letter") return "needs_review";
	await syncWebhookPayload(ctx, renewal, client, plans, subscriptions, {
		rawBody: JSON.stringify(renewal),
		...(subscriptions.maxWebhookAttempts === undefined
			? {}
			: { maxAttempts: subscriptions.maxWebhookAttempts }),
		retryOnCallbackError: subscriptions.retryOnCallbackError !== false,
	});
	const updated = await ctx.context.adapter.findOne<Subscription>({
		model: MODEL,
		where: [{ field: "id", value: row.id }],
	});
	return (updated?.renewedCycleNumber ?? 0) >= claimedCycle ? "recovered" : "retry";
}

/**
 * Evidence that the app already heard this subscription's activation: the shared receipt, or an
 * activation delivery that a release before the receipt existed stored under its own key.
 */
async function findActivationReceipt(ctx: SyncContext, subscriptionId: string) {
	const adapter = ctx.context.adapter;
	const receipt = await adapter.findOne<WebhookEventRow>({
		model: WEBHOOK_EVENT_MODEL,
		where: [{ field: "eventId", value: initialActivationEventId(subscriptionId) }],
	});
	if (receipt) return receipt;
	for (const field of ["eventId", "rawPayload"] as const) {
		const [delivery] = await adapter.findMany<WebhookEventRow>({
			model: WEBHOOK_EVENT_MODEL,
			where: [
				{ field: "eventType", value: "SUBSCRIPTION_ACTIVATED" },
				{ field, operator: "contains", value: subscriptionId },
			],
			limit: 1,
		});
		if (delivery) return delivery;
	}
	return null;
}

/**
 * A creation event can link and activate the row from StreamPay's state while the activation event
 * is lost. Announces that paid checkout once, through the receipt a late activation event shares.
 * Returns `null` when the row needs no announcement.
 */
async function recoverActivation(
	ctx: SyncContext,
	row: Subscription,
	{ client, subscriptions }: RecoveryOptions,
): Promise<PaymentRecoveryStatus | null> {
	const subscriptionId = row.streampaySubscriptionId;
	const linkId = row.streampayPaymentLinkId;
	const consumerId = row.streampayConsumerId;
	if (
		!subscriptions.onSubscriptionActivated ||
		row.status !== "active" ||
		!subscriptionId ||
		!linkId ||
		!consumerId
	)
		return null;
	const receiptId = initialActivationEventId(subscriptionId);
	const receipt = await findActivationReceipt(ctx, subscriptionId);
	if (receipt?.eventId === receiptId && receipt.status === "pending") return "retry";
	if (receipt?.eventId === receiptId && receipt.status === "dead_letter") return "needs_review";
	if (receipt) return null;

	const stream = await client.getSubscription(subscriptionId);
	if (
		stream.id !== subscriptionId ||
		stream.organization_consumer_id !== consumerId ||
		stream.status !== "ACTIVE" ||
		(stream.current_cycle_number ?? 1) !== 1 ||
		stream.latest_invoice?.payment_link_id !== linkId
	)
		return null;
	const evidence = await findPaidCheckoutInvoice(client, linkId, consumerId);
	if (evidence.status !== "paid") return "needs_review";
	const { invoice } = evidence;
	if (
		(invoice.subscription_id ?? invoice.subscription?.id) !== subscriptionId ||
		(row.currency !== null && invoice.currency !== row.currency)
	)
		return "needs_review";

	const activation: StreamPayWebhookPayload = {
		event_type: "SUBSCRIPTION_ACTIVATED",
		entity_type: "SUBSCRIPTION",
		entity_id: subscriptionId,
		entity_url: "",
		status: "ACTIVE",
		timestamp: stream.updated_at ?? new Date().toISOString(),
		data: {
			payment_link: { id: linkId, url: "" },
			invoice: { id: invoice.id, url: "" },
		},
	};
	await deliverWebhookEvent(
		ctx,
		initialActivationScope(client, subscriptions, subscriptions.retryOnCallbackError !== false),
		activation,
		{ rawBody: JSON.stringify(activation), signatureHeader: null },
	);
	const stored = await ctx.context.adapter.findOne<WebhookEventRow>({
		model: WEBHOOK_EVENT_MODEL,
		where: [{ field: "eventId", value: receiptId }],
	});
	return stored?.status === "completed" ? "recovered" : "retry";
}

export async function reconcileSubscriptionPayment(
	ctx: SyncContext,
	row: Subscription,
	options: RecoveryOptions,
): Promise<PaymentRecoveryStatus> {
	if (row.status === "incomplete" && !row.streampaySubscriptionId)
		return recoverCheckout(ctx, row, options);
	return (await recoverActivation(ctx, row, options)) ?? recoverRenewal(ctx, row, options);
}

export async function reconcileSubscriptionPayments(
	ctx: SyncContext,
	options: RecoveryOptions,
	input: { limit: number; offset: number },
) {
	const rows = await ctx.context.adapter.findMany<Subscription>({
		model: MODEL,
		offset: input.offset,
		limit: input.limit,
		sortBy: { field: "id", direction: "asc" },
	});
	const results: Array<{ subscriptionId: string; status: PaymentRecoveryStatus }> = [];
	for (const row of rows) {
		try {
			results.push({
				subscriptionId: row.id,
				status: await reconcileSubscriptionPayment(ctx, row, options),
			});
		} catch {
			ctx.context.logger.warn(
				`Subscription payment reconciliation could not finish for row=${row.id}`,
			);
			results.push({ subscriptionId: row.id, status: "retry" });
		}
	}
	return { results, nextOffset: rows.length === input.limit ? input.offset + rows.length : null };
}
