/**
 * Round 27, adapter blockers 1 and 2 (structural attribution): a property test over every engine path
 * that reads a refund while a refund command is pending. After a lost reply, each seed runs a random
 * sequence of reads (customer refresh, a paid webhook, a refund webhook with its routing read and its
 * named reconcile, the admin reconcile, verify-refunds, the sweep, and the admin's own recovery). Each
 * read states the command's key as confirmed, as observed (`requestKeyAttribution: "observed"`) or not
 * at all, and each lookup finds the refund or stays inconclusive.
 *
 * The provider's refunds always carry the request key (`refundsCarryRequestKey`, as Tap's do), so only
 * key evidence can answer the command.
 *
 * Oracle: the command completes only after some read confirmed it (a confirmed key, a lookup that
 * found it, or a direct reply); an observed key alone never completes it, whichever path carries it.
 * The refund's money is booked once whatever the attribution.
 *
 * Round 28 (the reviewer's mutation run): safety alone let a permanent-observed mutation survive every
 * seed. The oracle now also requires liveness: a step in which the engine was handed sufficient
 * evidence (a read stating the key confirmed, a lookup answering found, or a direct reply) must leave
 * the command completed, with exactly the refund's 200 booked and one refund callback; and the booking
 * check is exact once anything was read (no zero booking passes).
 */
import { expect, it, vi } from "vitest";
import type { PaymentWebhookTarget } from "../../src/payments/core/provider";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { FakeGateway, fakeProvider, makeInstance } from "./_harness";

type Attribution = "confirmed" | "observed" | "none";
const PATHS = [
	"refresh",
	"paid webhook",
	"refund webhook",
	"admin reconcile",
	"verify-refunds",
	"sweep",
	"recovery",
] as const;

function seeded(seed: number) {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
	return { next, pick };
}

it("completes a pending refund command only under confirmed attribution, on every path", async () => {
	let completed = 0;
	let heldOnObserved = 0;
	for (let seed = 1; seed <= 60; seed++) {
		const r = seeded(seed);
		// Refunds always carry the request key, as Tap's do (`refundsCarryRequestKey`): only key evidence
		// can answer the command, never the merchant reference the provider echoes.
		const gateway = new FakeGateway();
		const fake = fakeProvider("fake", gateway, {
			capabilities: { refundsCarryRequestKey: true, replayableRefundWindowMs: 86_400_000 },
		});
		const t = await makeInstance({ gateway, providers: { fake } });
		const id = String(
			(await t.startCheckout({ orderReferenceId: `attribution-${seed}` })).body.providerOrderId,
		);
		t.gateway.pay(id);
		const post = (action: string, body: Record<string, unknown> = {}) =>
			t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, {
				headers: t.adminHeaders,
				body,
			});
		expect((await post("reconcile")).status).toBe(200);
		// The refund reaches the provider; its reply is lost.
		t.gateway.refundMode = "lost";
		const refundBody = {
			merchantRefundId: `attr-${seed}`,
			totalAmount: { currency: "SAR", amount: "2.00" },
		};
		expect((await post("refund", refundBody)).status).toBe(409);
		const sent = t.gateway.callsOf("refund")[0]?.args[1] as { idempotencyKey: string } | undefined;
		const key = sent?.idempotencyKey;
		const op = t.gateway.order(id).operations.find((o) => o.kind === "refunded");
		if (!key || !op) throw new Error("the lost refund left nothing on the provider");
		const label = `seed ${seed}`;
		const command = () => readCommands(String(t.orderRow().moneyCommands))[0];
		expect(command()?.state, label).toBe("pending");

		const provider = t.providers.fake;
		if (!provider) throw new Error("fixture provider missing");
		let confirmedSeen = false;
		let observedSeen = false;
		/** Sufficient evidence the engine was handed during the current step (round 28 liveness). */
		let served = false;
		/** Any read of the refund happened, so its money must be booked exactly (round 28). */
		let read = false;
		let attribution: Attribution = "none";
		let lookup: "found" | "inconclusive" = "inconclusive";
		const stated = (): PaymentMoneyOperation => {
			const { requestKey: _k, requestKeyAttribution: _a, ...base } = { ...op };
			read = true;
			if (attribution === "none") return base;
			if (attribution === "observed") observedSeen = true;
			else {
				confirmedSeen = true;
				served = true;
			}
			return {
				...base,
				requestKey: key,
				...(attribution === "observed" ? { requestKeyAttribution: "observed" as const } : {}),
			};
		};
		const fetchOrder = provider.fetchOrder.bind(provider);
		vi.spyOn(provider, "fetchOrder").mockImplementation(async (...args) => {
			const order = await fetchOrder(...args);
			return {
				...order,
				operations: (order.operations ?? []).map((o) => (o.id === op.id ? stated() : o)),
			};
		});
		vi.spyOn(provider, "fetchRefund").mockImplementation(async () => stated());
		provider.resolveWebhookTarget = async (payload): Promise<PaymentWebhookTarget | null> => {
			if (payload.type !== "refund") return { providerOrderId: id };
			return { providerOrderId: id, refund: stated() };
		};
		vi.spyOn(provider, "findRefund").mockImplementation(async () => {
			if (lookup === "found") {
				confirmedSeen = true;
				served = true;
				read = true;
				return { status: "found", operation: { ...op, requestKey: key } };
			}
			return { status: "inconclusive", reason: "the search could not single the refund out" };
		});
		// A re-send inside the replay window answers with the same refund: a direct reply.
		vi.spyOn(provider, "refund").mockImplementation(async () => {
			confirmedSeen = true;
			served = true;
			read = true;
			return {
				refundId: op.id,
				providerOrderId: id,
				amountMinor: op.amountMinor,
				state: "succeeded",
				raw: { replayed: true },
			};
		});

		const steps = 2 + Math.floor(r.next() * 3);
		const trace: string[] = [];
		for (let step = 0; step < steps; step++) {
			const path = r.pick(PATHS);
			attribution = r.pick<Attribution>(["confirmed", "observed", "observed", "none"]);
			lookup = r.next() < 0.3 ? "found" : "inconclusive";
			trace.push(`${path}/${attribution}/${lookup}`);
			const wasPending = command()?.state === "pending";
			const before = confirmedSeen;
			served = false;
			let status: number;
			switch (path) {
				case "refresh":
					status = (
						await t.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: t.user })
					).status;
					break;
				case "paid webhook":
					status = (await t.webhook({ type: "paid", orderId: id })).status;
					break;
				case "refund webhook":
					status = (
						await t.webhook({ type: "refund", orderId: id, refundId: op.id, amountMinor: 200 })
					).status;
					break;
				case "admin reconcile":
					status = (await post("reconcile")).status;
					break;
				case "verify-refunds":
					status = (await post("verify-refunds", { refundIds: [op.id] })).status;
					break;
				case "sweep":
					t.ageCommands();
					status = 200;
					await t.sweep();
					break;
				case "recovery":
					t.ageCommands();
					status = (await post("refund", refundBody)).status;
					break;
			}
			const where = `${label} after ${trace.join(" → ")}`;
			expect(status, where).toBeLessThan(500);
			const state = command()?.state;
			if (wasPending && state !== "pending") {
				// Settled: only a confirmed read, a lookup that found it, or a direct reply may do that.
				expect(confirmedSeen, `${where}: completed without confirmation`).toBe(true);
				expect(state, where).toBe("completed");
			}
			if (!before && !confirmedSeen && observedSeen) expect(state, where).toBe("pending");
			// Liveness (round 28): sufficient evidence handed over in this step completes the command.
			if (served) expect(state, `${where}: sufficient evidence left it ${state}`).toBe("completed");
			// The refund's money is booked exactly once, whatever attribution carried it: never twice, and
			// never zero once the refund was read (round 28: exact).
			const refunded = Number(t.orderRow().refundedAmountMinor);
			if (read) expect(refunded, where).toBe(200);
			else expect(refunded, where).toBeLessThanOrEqual(200);
			if (state === "completed") {
				expect(refunded, where).toBe(200);
				expect(t.callbacksOf("onRefunded"), where).toHaveLength(1);
			}
		}
		if (command()?.state === "completed") completed += 1;
		else if (observedSeen) heldOnObserved += 1;
	}
	// Both outcomes occur, so the oracle holds non-vacuously.
	expect(completed).toBeGreaterThan(5);
	expect(heldOnObserved).toBeGreaterThan(5);
}, 120_000);
