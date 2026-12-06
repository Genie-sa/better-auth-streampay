import type { GenericEndpointContext } from "better-auth";
import { describe, expect, it } from "vitest";
import { type StreamPayPluginRegistry, subscriptions } from "../src/plugins/subscriptions";
import type { WebhookEventRow } from "../src/webhooks/inbox";
import { createTestStreamPayOptions, mockApiError } from "./utils/helpers";
import { createMockStreamPayClient } from "./utils/mocks";
import { createMockSyncContext, createMockWebhookPayload } from "./utils/subscription-helpers";

const PLAN = {
	name: "pro",
	productId: "prod_pro",
	priceInSmallestUnit: 9900,
	billingInterval: "MONTH" as const,
};

describe("webhook inbox replay", () => {
	async function replayAfterTransientFailure(
		status: WebhookEventRow["status"],
		{ attemptCount = 1, httpStatus = 503 } = {},
	) {
		const client = createMockStreamPayClient();
		client.getSubscription.mockRejectedValue(
			mockApiError(httpStatus, { message: "replay failure" }, "GET"),
		);
		const registry: StreamPayPluginRegistry = {};
		subscriptions({ plans: [PLAN] })(createTestStreamPayOptions({ client }), registry);
		const ctx = createMockSyncContext();
		const payload = createMockWebhookPayload({ event_type: "SUBSCRIPTION_ACTIVATED" });
		const eventId = `${payload.event_type}:${payload.entity_id}:${payload.timestamp}`;
		await ctx.adapter.create<WebhookEventRow>({
			model: "streampayWebhookEvent",
			data: {
				eventId,
				eventType: payload.event_type,
				status,
				attemptCount,
				receivedAt: new Date(),
				lockedAt: null,
				lockedBy: null,
				rawPayload: JSON.stringify(payload),
			},
		});

		await expect(
			registry.replayWebhookEvent?.(ctx as unknown as GenericEndpointContext, eventId),
		).rejects.toThrow();
		return ctx.adapter.tables.streampayWebhookEvent?.[0];
	}

	it("keeps a pending event retryable when a manual replay hits a transient failure", async () => {
		expect(await replayAfterTransientFailure("pending")).toMatchObject({
			status: "pending",
			attemptCount: 2,
			lockedBy: null,
			deadLetteredAt: null,
		});
	});

	it("dead-letters a pending event when its replay fails permanently", async () => {
		expect(await replayAfterTransientFailure("pending", { httpStatus: 400 })).toMatchObject({
			status: "dead_letter",
			attemptCount: 2,
		});
	});
});
