import { describe, expect, it } from "vitest";
import { subscriptions, webhooks } from "../../src";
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

const PERIOD_END = "2026-02-01T00:00:00.000Z";

async function activeSubscription(h: Harness): Promise<Row> {
	h.stream.getSubscription.mockResolvedValue(
		providerSubscription("sub_live", "ACTIVE", {
			current_period_end: PERIOD_END,
			updated_at: "2026-01-01T00:00:00.000Z",
		}),
	);
	expect(
		(
			await h.deliver(
				subscriptionEvent(h, "SUBSCRIPTION_ACTIVATED", "sub_live", "2026-01-01T00:00:00.000Z"),
			)
		).status,
	).toBe(200);
	const [row] = await h.rows("subscription");
	if (!row) throw new Error("Expected the activated subscription row.");
	return row;
}

function withPendingSeats(seats: number, extra: Row = {}) {
	return providerSubscription("sub_live", "ACTIVE", {
		current_period_end: PERIOD_END,
		updated_at: "2026-01-02T00:00:00.000Z",
		pending_change: {
			effective_at: PERIOD_END,
			target_items: [{ product_id: TEAM.productId, quantity: seats }],
		},
		...extra,
	});
}

describe(`subscription projection end-to-end (${TEST_WITH})`, () => {
	it("refreshes the pending seat change when a customer schedules cancellation", async () => {
		const h = await harness([subscriptions({ plans: [TEAM] }), webhooks({ secret: SECRET })]);
		const row = await activeSubscription(h);
		h.stream.cancelSubscription.mockResolvedValue(
			withPendingSeats(3, { cancel_at_period_end: true }),
		);

		const response = await callAuthEndpoint(h.auth, "/subscription/cancel", {
			method: "POST",
			body: { subscriptionId: row.id },
			headers: h.headers,
		});

		expect(response.status).toBe(200);
		expect((await h.rows("subscription"))[0]).toMatchObject({
			cancelAtPeriodEnd: true,
			pendingSeats: 3,
			catalogMapped: true,
		});
	});

	it("keeps access when a provider response omits the subscription items", async () => {
		const h = await harness([subscriptions({ plans: [TEAM] }), webhooks({ secret: SECRET })]);
		const row = await activeSubscription(h);
		const { items: _items, ...withoutItems } = providerSubscription("sub_live", "ACTIVE", {
			current_period_end: PERIOD_END,
			updated_at: "2026-01-02T00:00:00.000Z",
			cancel_at_period_end: true,
		}) as unknown as Row;
		h.stream.cancelSubscription.mockResolvedValue(withoutItems as never);

		await callAuthEndpoint(h.auth, "/subscription/cancel", {
			method: "POST",
			body: { subscriptionId: row.id },
			headers: h.headers,
		});

		expect((await h.rows("subscription"))[0]).toMatchObject({
			cancelAtPeriodEnd: true,
			catalogMapped: true,
			plan: TEAM.name,
		});
	});
});
