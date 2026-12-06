import { describe, expect, it } from "vitest";
import { admin, subscriptions, webhooks } from "../../src";
import { callAuthEndpoint } from "../utils/auth-instance";
import {
	type Harness,
	harness,
	providerSubscription,
	type Row,
	SECRET,
	subscriptionEvent,
	TEAM,
	TEST_WITH,
} from "../utils/webhook-harness";

const PAYMENT_EVENT = {
	event_type: "PAYMENT_SUCCEEDED",
	entity_type: "PAYMENT",
	entity_id: "pay_1",
	timestamp: "2026-01-01T00:00:00.000Z",
};

async function inboxRow(h: Harness, eventId: string) {
	return (await h.rows("streampayWebhookEvent")).find((row) => row.eventId === eventId);
}

async function processDue(
	h: Harness,
): Promise<{ succeeded: string[]; failed: Array<{ eventId: string; error: string }> }> {
	const endpoint = h.auth.api.processDueStreampayWebhookEvents;
	if (typeof endpoint !== "function") throw new Error("process-due endpoint is not registered");
	return endpoint({ body: { limit: 10 } });
}

async function makeDue(h: Harness, eventId: string) {
	const row = await inboxRow(h, eventId);
	await h.setRow("streampayWebhookEvent", String(row?.id), {
		nextAttemptAt: new Date(Date.now() - 1000),
	});
}

describe(`webhook inbox end-to-end (${TEST_WITH})`, () => {
	it("retries a due subscription event and grants access once StreamPay recovers", async () => {
		const h = await harness([subscriptions({ plans: [TEAM] }), webhooks({ secret: SECRET })]);
		h.stream.getSubscription.mockRejectedValueOnce(
			Object.assign(new Error("unavailable"), { status: 503, body: {} }),
		);
		const event = subscriptionEvent(
			h,
			"SUBSCRIPTION_ACTIVATED",
			"sub_due",
			PAYMENT_EVENT.timestamp,
		);
		const eventId = `SUBSCRIPTION_ACTIVATED:sub_due:${PAYMENT_EVENT.timestamp}`;
		expect((await h.deliver(event)).status).toBe(500);
		await makeDue(h, eventId);
		h.stream.getSubscription.mockResolvedValue(providerSubscription("sub_due", "ACTIVE"));

		expect(await processDue(h)).toEqual({ succeeded: [eventId], failed: [] });

		expect(await inboxRow(h, eventId)).toMatchObject({ status: "completed" });
		const current = await callAuthEndpoint(h.auth, "/subscription/current", { headers: h.headers });
		expect(await current.json()).toMatchObject({ status: "active" });
	});

	it("releases the renewal owner when an admin discards an event stored before subscription dedupe was turned off", async () => {
		const h = await harness([
			subscriptions({ plans: [TEAM], enableWebhookEventTable: false }),
			webhooks({ secret: SECRET, deduplicate: true }),
			admin({ isAdmin: () => true }),
		]);
		const eventId = "INVOICE_COMPLETED:inv_old:2026-01-01T00:00:00.000Z";
		const adapter = (await h.auth.$context).adapter;
		const owner = await adapter.create<Row>({
			model: "subscription",
			data: {
				referenceId: h.userId,
				referenceType: "user",
				plan: TEAM.name,
				status: "active",
				billingStatus: "current",
				renewalCallbackEventId: eventId,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		await adapter.create({
			model: "streampayWebhookEvent",
			data: {
				eventId,
				eventType: "INVOICE_COMPLETED",
				status: "dead_letter",
				attemptCount: 5,
				receivedAt: new Date(),
			},
		});

		const response = await callAuthEndpoint(
			h.auth,
			`/admin/streampay/webhook-events/${encodeURIComponent(eventId)}`,
			{ method: "DELETE", headers: h.headers },
		);

		expect(response.status).toBe(200);
		expect(await inboxRow(h, eventId)).toMatchObject({ status: "completed" });
		expect((await h.rows("subscription")).find((row) => row.id === owner.id)).toMatchObject({
			renewalCallbackEventId: null,
		});
	});
});
