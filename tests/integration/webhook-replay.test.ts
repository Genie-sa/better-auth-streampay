import { describe, expect, it } from "vitest";
import { admin, subscriptions, webhooks } from "../../src";
import {
	currentPlan,
	harness,
	providerSubscription,
	replayWebhookEvent,
	SECRET,
	subscriptionEvent,
	TEAM,
	TEST_WITH,
} from "../utils/webhook-harness";

describe(`webhook replay end-to-end (${TEST_WITH})`, () => {
	describe("manual replay", () => {
		it("a transient replay failure does not discard StreamPay's later redelivery", async () => {
			const h = await harness([
				subscriptions({ plans: [TEAM] }),
				webhooks({ secret: SECRET }),
				admin({ isAdmin: () => true }),
			]);
			const outage = Object.assign(new Error("unavailable"), { status: 503, body: {} });
			h.stream.getSubscription.mockRejectedValue(outage);
			const event = subscriptionEvent(
				h,
				"SUBSCRIPTION_ACTIVATED",
				"sub_outage",
				"2026-01-01T00:00:00.000Z",
			);
			const eventId = "SUBSCRIPTION_ACTIVATED:sub_outage:2026-01-01T00:00:00.000Z";
			expect((await h.deliver(event)).status).toBe(500);

			expect((await replayWebhookEvent(h, eventId)).status).toBe(500);
			expect(await h.rows("streampayWebhookEvent")).toMatchObject([{ status: "pending" }]);

			h.stream.getSubscription.mockResolvedValue(providerSubscription("sub_outage", "ACTIVE"));
			expect((await h.deliver(event)).status).toBe(200);
			expect(await h.rows("streampayWebhookEvent")).toMatchObject([{ status: "completed" }]);
			expect(await currentPlan(h)).toMatchObject({ streampaySubscriptionId: "sub_outage" });
		});
	});
});
