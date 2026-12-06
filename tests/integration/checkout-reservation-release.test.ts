import { describe, expect, it } from "vitest";
import { subscriptions, webhooks } from "../../src";
import {
	currentPlan,
	type Harness,
	harness,
	providerSubscription,
	SECRET,
	subscriptionEvent,
	TEAM,
	TEST_WITH,
} from "../utils/webhook-harness";

async function startAbandonedThenReplacementCheckout(h: Harness) {
	expect((await h.upgrade({ plan: TEAM.name, seats: 1 })).status).toBe(200);
	const [abandoned] = await h.rows("subscription");
	if (!abandoned) throw new Error("Expected the first checkout reservation.");
	await h.setRow("subscription", String(abandoned.id), {
		createdAt: new Date(Date.now() - 16 * 60 * 1000),
	});
	expect((await h.upgrade({ plan: TEAM.name, seats: 2 })).status).toBe(200);
	return String(abandoned.id);
}

describe(`checkout reservation release end-to-end (${TEST_WITH})`, () => {
	describe("replaced checkout reservations", () => {
		it("grants access when the customer pays the abandoned checkout link", async () => {
			const h = await harness([subscriptions({ plans: [TEAM] }), webhooks({ secret: SECRET })]);
			const abandonedRowId = await startAbandonedThenReplacementCheckout(h);
			h.stream.getSubscription.mockResolvedValue(
				providerSubscription("sub_paid", "ACTIVE", { latest_invoice: { payment_link_id: "pl_1" } }),
			);

			const response = await h.deliver(
				subscriptionEvent(
					h,
					"SUBSCRIPTION_ACTIVATED",
					"sub_paid",
					"2026-01-01T00:00:00.000Z",
					abandonedRowId,
				),
			);

			expect(response.status).toBe(200);
			expect(await currentPlan(h)).toMatchObject({ id: abandonedRowId, status: "active" });
			const replacement = (await h.rows("subscription")).find((row) => row.id !== abandonedRowId);
			expect(replacement).toMatchObject({ status: "incomplete_expired", activeSlotKey: null });
			expect(h.stream.updatePaymentLinkStatus).toHaveBeenCalledWith("pl_2", {
				status: "INACTIVE",
			});
			expect(await h.rows("streampayWebhookEvent")).toMatchObject([{ status: "completed" }]);
		});
	});

	describe("a checkout racing a concurrent activation", () => {
		it("reports the active subscription instead of a database error", async () => {
			let h: Harness | undefined;
			let activateDuringEligibility = false;
			h = await harness([
				subscriptions({
					plans: [{ ...TEAM, trialPeriodDays: 7 }],
					isTrialEligible: async () => {
						if (activateDuringEligibility && h) {
							activateDuringEligibility = false;
							const [reserved] = await h.rows("subscription");
							h.stream.getSubscription.mockResolvedValue(
								providerSubscription("sub_racing", "ACTIVE"),
							);
							await h.deliver(
								subscriptionEvent(
									h,
									"SUBSCRIPTION_ACTIVATED",
									"sub_racing",
									"2026-01-01T00:00:00.000Z",
									String(reserved?.id),
								),
							);
						}
						return true;
					},
				}),
				webhooks({ secret: SECRET }),
			]);
			expect((await h.upgrade({ plan: TEAM.name, seats: 1 })).status).toBe(200);
			activateDuringEligibility = true;

			const response = await h.upgrade({ plan: TEAM.name, seats: 2 });

			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({ code: "SUBSCRIPTION_ALREADY_ACTIVE" });
		});
	});
});
