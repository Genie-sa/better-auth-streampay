import { describe, expect, it, vi } from "vitest";
import { subscriptions, webhooks } from "../../src";
import { subscriptionSlotKey } from "../../src/plugins/subscriptions/types";
import {
	harness,
	providerSubscription,
	SECRET,
	subscriptionEvent,
	TEAM,
	TEST_WITH,
} from "../utils/webhook-harness";

const FIRST_WRITE = "2026-01-01T00:00:00.000Z";
const FIRST_EVENT = "2026-01-01T00:00:01.000Z";
const _LATER_WRITE = "2026-01-01T00:05:00.000Z";

describe(`review findings end-to-end (${TEST_WITH})`, () => {
	it("retries instead of dead-lettering when two first deliveries create the same subscription", async () => {
		const onSubscriptionActivated = vi.fn();
		const h = await harness([
			subscriptions({ plans: [TEAM], onSubscriptionActivated }),
			webhooks({ secret: SECRET }),
		]);
		h.stream.getSubscription.mockResolvedValue(providerSubscription("sub_burst", "ACTIVE"));
		const activated = subscriptionEvent(h, "SUBSCRIPTION_ACTIVATED", "sub_burst", FIRST_EVENT);
		const adapter = (await h.auth.$context).adapter as unknown as {
			findMany: (input: { model: string }) => Promise<unknown[]>;
		};
		const findMany = adapter.findMany.bind(adapter);
		let siblingDelivered = false;
		vi.spyOn(adapter, "findMany").mockImplementation(async (input) => {
			const rows = await findMany(input);
			if (input.model === "subscription" && !siblingDelivered) {
				siblingDelivered = true;
				await h.deliver(subscriptionEvent(h, "SUBSCRIPTION_CREATED", "sub_burst", FIRST_WRITE));
			}
			return rows;
		});

		expect((await h.deliver(activated)).status).toBe(500);
		expect((await h.deliver(activated)).status).toBe(200);

		expect(onSubscriptionActivated).toHaveBeenCalledTimes(1);
		const inbox = await h.rows("streampayWebhookEvent");
		expect(inbox.find((row) => row.eventType === "SUBSCRIPTION_ACTIVATED")).toMatchObject({
			status: "completed",
		});
	});

	it("issues a new checkout instead of resuming a reservation older than the window", async () => {
		const h = await harness([subscriptions({ plans: [TEAM] }), webhooks({ secret: SECRET })]);
		expect((await h.upgrade({ plan: TEAM.name, seats: 1 })).status).toBe(200);
		const [abandoned] = await h.rows("subscription");
		await h.setRow("subscription", String(abandoned?.id), {
			createdAt: new Date(Date.now() - 16 * 60 * 1000),
		});
		h.stream.getPaymentLink.mockResolvedValue({
			id: "pl_1",
			status: "ACTIVE",
			url: "https://pay.example.test/pl_1",
		} as never);

		const response = await h.upgrade({ plan: TEAM.name, seats: 1 });

		expect(await response.json()).toMatchObject({
			reused: false,
			url: "https://pay.example.test/pl_2",
		});
		expect(h.stream.updatePaymentLinkStatus).toHaveBeenCalledWith("pl_1", { status: "INACTIVE" });
	});

	it("does not let two redeliveries of one attempt both run it", async () => {
		const h = await harness([subscriptions({ plans: [TEAM] }), webhooks({ secret: SECRET })]);
		h.stream.getSubscription.mockRejectedValue(
			Object.assign(new Error("unavailable"), { status: 503, body: {} }),
		);
		const event = subscriptionEvent(h, "SUBSCRIPTION_ACTIVATED", "sub_twice", FIRST_EVENT);
		expect((await h.deliver(event)).status).toBe(500);
		const adapter = (await h.auth.$context).adapter as unknown as {
			findOne: (input: { model: string }) => Promise<unknown>;
		};
		const findOne = adapter.findOne.bind(adapter);
		let releaseStaleDelivery = () => {};
		const firstRedeliveryFinished = new Promise<void>((resolve) => {
			releaseStaleDelivery = resolve;
		});
		let inboxReads = 0;
		vi.spyOn(adapter, "findOne").mockImplementation(async (input) => {
			const row = await findOne(input);
			if (input.model === "streampayWebhookEvent" && ++inboxReads === 1)
				await firstRedeliveryFinished;
			return row;
		});

		const staleDelivery = h.deliver(event);
		expect((await h.deliver(event)).status).toBe(500);
		releaseStaleDelivery();

		expect((await staleDelivery).status).toBe(503);
		expect(h.stream.getSubscription).toHaveBeenCalledTimes(2);
		expect(await h.rows("streampayWebhookEvent")).toMatchObject([{ attemptCount: 2 }]);
	});

	it("keeps a stale reservation whose checkout link was saved while it was being replaced", async () => {
		const h = await harness([subscriptions({ plans: [TEAM] }), webhooks({ secret: SECRET })]);
		const context = await h.auth.$context;
		await context.adapter.create({
			model: "subscription",
			data: {
				referenceId: h.userId,
				referenceType: "user",
				activeSlotKey: subscriptionSlotKey("user", h.userId, null),
				plan: TEAM.name,
				productId: TEAM.productId,
				group: null,
				seats: 1,
				status: "incomplete",
				billingStatus: "current",
				streampayPaymentLinkId: null,
				createdAt: new Date(Date.now() - 16 * 60 * 1000),
				updatedAt: new Date(),
			},
		});
		const [reservation] = await h.rows("subscription");
		const adapter = context.adapter as unknown as {
			update: (input: { model: string; update: Record<string, unknown> }) => Promise<unknown>;
		};
		const update = adapter.update.bind(adapter);
		vi.spyOn(adapter, "update").mockImplementation(async (input) => {
			if (input.model === "subscription" && input.update.status === "incomplete_expired") {
				await h.setRow("subscription", String(reservation?.id), {
					streampayPaymentLinkId: "pl_saved",
				});
			}
			return update(input);
		});

		const response = await h.upgrade({ plan: TEAM.name, seats: 2 });

		expect(response.status).toBe(409);
		expect(await h.rows("subscription")).toMatchObject([
			{ status: "incomplete", streampayPaymentLinkId: "pl_saved" },
		]);
	});
});
