import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { PaymentProviderError } from "../../../src/payments/core/errors";
import type { CanonicalStatus } from "../../../src/payments/core/status";
import {
	type CheckoutResponse,
	type CheckoutSubpluginOptions,
	checkout,
} from "../../../src/payments/plugins/checkout";
import { hashReturnToken } from "../../../src/payments/plugins/command-input";
import { earlierExpiry, type OrderRecord } from "../../../src/payments/plugins/order";
import { assertReconcileTarget } from "../../../src/payments/plugins/reconcile";
import {
	adapterInstance,
	BASE_URL,
	captureConflict,
	deferred,
	type FakeProviderOptions,
	type Instance,
	makeInstance,
	settledCheckout,
} from "../_harness";
import { tapApi } from "../_tap-api";

const DAY = 24 * 3_600_000;

afterEach(() => {
	vi.useRealTimers();
});

/** Expires the reference's checkout on the provider and lets the engine learn it from a read. */
async function expireCheckout(t: Instance, orderReferenceId: string) {
	const first = await t.startCheckout({ orderReferenceId });
	const id = String(first.body.providerOrderId);
	t.gateway.setStatus(id, "expired");
	await t.webhook({ type: "updated", orderId: id });
	expect(t.orderRow(orderReferenceId).status).toBe("expired");
	return id;
}

/** A provider whose create comes back declined, as Tap can answer at create. */
function declineAtCreate(t: Instance) {
	const create = t.fake.createCheckout.bind(t.fake);
	t.fake.createCheckout = async (...args) => {
		const result = await create(...args);
		t.gateway.setStatus(result.providerOrderId, "declined");
		return { ...result, status: "declined" };
	};
}

function createsWithExpiry(t: Instance, expiresAt: number) {
	const create = t.fake.createCheckout.bind(t.fake);
	t.fake.createCheckout = async (...args) => ({
		...(await create(...args)),
		expiresAt: new Date(expiresAt).toISOString(),
	});
}

/** A first create the provider accepted whose response never arrived, its claim lapsed. */
async function lostCreate(t: Instance, orderReferenceId: string) {
	t.gateway.createFailure = "lost";
	await t.startCheckout({ orderReferenceId });
	t.gateway.createFailure = null;
	t.lapseClaim(orderReferenceId);
}

/** Like `lostCreate`, but a webhook bound the provider order before the response was lost. */
async function boundLostCreate(t: Instance, orderReferenceId: string) {
	t.gateway.onCreated = async (order) => {
		await t.webhook({ type: "updated", orderId: order.providerOrderId, orderReferenceId });
	};
	await lostCreate(t, orderReferenceId);
	delete t.gateway.onCreated;
}

async function replayInstance(
	without: FakeProviderOptions["without"] = ["findCheckoutsByReference"],
) {
	const t = await makeInstance({
		fake: { capabilities: { replayableCreateWindowMs: DAY }, without },
	});
	t.gateway.idempotentCreates = true;
	return t;
}

describe("checkout", () => {
	it("prices on the server and hands the provider plugin-built URLs and keys", async () => {
		const t = await makeInstance({
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "250.00", currency: "SAR" },
					description: "Pro plan",
					metadata: { cart: "c1", gccp_order_ref: "forged" },
				}),
			},
		});
		const res = await t.startCheckout({
			orderReferenceId: "ref-1",
			additionalData: { sku: "pro" },
		});
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({
			outcome: "payable",
			provider: "fake",
			orderReferenceId: "ref-1",
			checkoutUrl: expect.stringMatching(/^https:\/\/pay\.example\.com\//),
		});
		expect(res.body).not.toHaveProperty("attempt");
		const sent = t.gateway.last().input;
		expect(sent.totalAmount).toEqual({ amount: "250.00", currency: "SAR" });
		// The plugin adds no metadata keys of its own, so a resolver cannot overwrite them either.
		expect(sent.metadata).toEqual({ cart: "c1", gccp_order_ref: "forged" });
		expect(sent.orderReferenceId).toBe("ref-1");
		expect(sent.idempotencyKey).toMatch(/^gccp-[0-9a-f]{48}$/);
		expect(sent.urls.return).toMatch(
			new RegExp(`^${BASE_URL}/api/auth/gcc-payments/return/fake/[A-Za-z0-9_-]{22}$`),
		);
		expect(sent.urls.cancel).toBe(`${sent.urls.return}/cancel`);
		expect(sent.urls.notification).toBe(`${BASE_URL}/api/auth/gcc-payments/webhooks/fake`);
		expect(sent.customer).toMatchObject({ firstName: "Sara", lastName: "Ahmed" });

		const row = t.orderRow("ref-1");
		expect(row).toMatchObject({ amountMinor: 25000, currency: "SAR", status: "new" });
		const token = sent.urls.return.split("/").at(-1) ?? "";
		expect(row.returnTokenHash).toBe(hashReturnToken(token));
		expect(JSON.stringify(row)).not.toContain(token);
		expect(res.body).not.toHaveProperty("returnTokenHash");
	});

	it("rejects price, metadata, expiry and redirect fields sent by the browser", async () => {
		const t = await makeInstance();
		for (const field of [
			{ totalAmount: { amount: "1.00", currency: "SAR" } },
			{ amount: 1 },
			{ description: "cheap" },
			{ metadata: { a: "b" } },
			{ expiresInMinutes: 5 },
			{ successUrl: "https://evil.example.com" },
		]) {
			const res = await t.startCheckout(field);
			expect(res.status, JSON.stringify(field)).toBe(400);
			expect(res.body.code).toBe("CHECKOUT_CLIENT_FIELDS_FORBIDDEN");
		}
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(0);
	});

	it("names additionalData when the browser's input is too large", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ additionalData: { blob: "x".repeat(9000) } });
		expect(res.status).toBe(400);
		expect(String(res.body.message)).toMatch(/additionalData must be at most 8192 bytes/);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(0);
	});

	it("requires a session", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({}, new Headers());
		expect(res.status).toBe(401);
		expect(res.body.code).toBe("AUTH_REQUIRED");
	});

	it("refuses to build without resolveCheckout", () => {
		expect(() => checkout({} as unknown as CheckoutSubpluginOptions)).toThrow(
			expect.objectContaining({ code: "CHECKOUT_RESOLVER_REQUIRED" }),
		);
	});

	it("rejects a method restriction the provider cannot enforce", async () => {
		const t = await makeInstance({ fake: { capabilities: { enforcesAllowedMethods: false } } });
		const res = await t.startCheckout({ allowedMethods: ["mada"] });
		expect(res.status).toBe(400);
		expect(res.body.code).toBe("ALLOWED_METHODS_NOT_ENFORCEABLE");
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(0);
	});

	it("rejects a resolver redirect to an untrusted origin", async () => {
		const t = await makeInstance({
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "100.00", currency: "SAR" },
					description: "x",
					successUrl: "https://evil.example.com/ok",
				}),
			},
		});
		const res = await t.startCheckout();
		expect(res.status).toBe(400);
		expect(res.body.code).toBe("INVALID_URL");
	});

	it("replays the same checkout for the same reference and input", async () => {
		const t = await makeInstance();
		const first = await t.startCheckout({ orderReferenceId: "ref-r" });
		const second = await t.startCheckout({ orderReferenceId: "ref-r" });
		expect(second.status).toBe(200);
		expect(second.body).toEqual(first.body);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("keeps CHECKOUT_CONFLICT for the same reference with different input or another owner", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "ref-c" });
		const changed = await t.startCheckout({
			orderReferenceId: "ref-c",
			additionalData: { sku: "pro" },
		});
		expect(changed.status).toBe(409);
		expect(changed.body.code).toBe("CHECKOUT_CONFLICT");
		const other = await t.signUp("other@test.com");
		const foreign = await t.startCheckout({ orderReferenceId: "ref-c" }, other);
		expect(foreign.status).toBe(409);
		expect(foreign.body.code).toBe("CHECKOUT_CONFLICT");
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("recovers an uncertain create read-only and hands out its verified payment page", async () => {
		const t = await makeInstance();
		await lostCreate(t, "ref-u");
		const attempt = JSON.parse(String(t.orderRow("ref-u").checkoutAttempt));
		const retry = await t.startCheckout({ orderReferenceId: "ref-u" });
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({
			outcome: "payable",
			providerOrderId: "ord_1",
			checkoutUrl: "https://pay.example.com/ord_1",
		});
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
		expect(t.gateway.callsOf("findCheckoutsByReference")).toHaveLength(1);
		expect(t.gateway.callsOf("findCheckoutsByReference")[0]?.args[1]).toEqual({
			idempotencyKey: t.gateway.last().input.idempotencyKey,
			firstRequestedAt: new Date(attempt.startedAt).toISOString(),
		});
		expect(t.orderRow("ref-u").providerOrderId).toBe("ord_1");
	});

	it("releases a definitively rejected reservation so the reference can be retried", async () => {
		const t = await makeInstance();
		t.gateway.createFailure = "reject";
		const rejected = await t.startCheckout({ orderReferenceId: "ref-x" });
		expect(rejected.status).toBe(502);
		expect(t.rows("gccPaymentOrder")).toHaveLength(0);
		t.gateway.createFailure = null;
		const retry = await t.startCheckout({ orderReferenceId: "ref-x" });
		expect(retry.status).toBe(200);
	});

	it("rate-limits checkout creation", async () => {
		const t = await makeInstance({ auth: { rateLimit: { enabled: true, storage: "memory" } } });
		const statuses: number[] = [];
		for (let i = 0; i < 11; i++)
			statuses.push((await t.startCheckout({ orderReferenceId: `rl-${i}` })).status);
		expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
		expect(statuses[10]).toBe(429);
	});

	it("runs onCheckoutCreated once per order reference", async () => {
		const seen: string[] = [];
		const t = await makeInstance({
			checkout: {
				onCheckoutCreated: ({ orderReferenceId, recovered }) => {
					expect(recovered).toBe(false);
					seen.push(orderReferenceId);
				},
			},
		});
		await t.startCheckout({ orderReferenceId: "ref-h" });
		await t.startCheckout({ orderReferenceId: "ref-h" });
		expect(seen).toEqual(["ref-h"]);
	});

	it("a checkout retry does not start a second onCheckoutCreated while the first is healthy", async () => {
		const entered = deferred();
		const finish = deferred();
		let calls = 0;
		const t = await makeInstance({
			checkout: {
				onCheckoutCreated: async () => {
					if (++calls === 1) {
						entered.resolve();
						await finish.promise;
					}
				},
			},
		});
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		const input = { orderReferenceId: "hook-lease" };
		const first = t.startCheckout(input);
		await entered.promise;
		try {
			await vi.advanceTimersByTimeAsync(6 * 60_000);
			expect((await t.startCheckout(input)).body.code).toBe("CHECKOUT_CONFLICT");
			expect(calls).toBe(1);
		} finally {
			finish.resolve();
		}
		expect((await first).status).toBe(200);
	});

	it("omits a hosted URL that expires while the checkout-created hook is running", async () => {
		const now = Date.now();
		const t = await makeInstance({
			checkout: {
				onCheckoutCreated: () => {
					vi.setSystemTime(now + 5_000);
				},
			},
		});
		createsWithExpiry(t, now + 2_000);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(now);
		const reply = await t.startCheckout({ orderReferenceId: "slow-hook" });
		expect(reply.body).toMatchObject({ outcome: "pending" });
		expect(reply.body.checkoutUrl).toBeUndefined();
	});
});

describe("checkout input and answers", () => {
	it("answers a retry on a fully voided payment as closed, not paid", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "void-retry" });
		t.gateway.voidPayment(providerOrderId);
		await t.webhook({ type: "voided", orderId: providerOrderId });
		expect(t.orderRow("void-retry")).toMatchObject({ status: "voided", voidedAmountMinor: 10000 });
		const retry = await t.startCheckout({ orderReferenceId: "void-retry" });
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({ outcome: "closed", status: "voided" });
		expect(retry.body.checkoutUrl).toBeUndefined();
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("layers the customer as user, then browser, then server", async () => {
		const t = await makeInstance({
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "10.00", currency: "SAR" },
					description: "Test",
					customer: { firstName: "Server" },
				}),
			},
		});
		const res = await t.startCheckout({
			orderReferenceId: "customer",
			customer: { firstName: "Browser", lastName: "Browser", phone: "+966500000000" },
		});
		expect(res.status).toBe(200);
		expect(t.gateway.last().input.customer).toEqual({
			firstName: "Server",
			lastName: "Browser",
			email: "buyer@test.com",
			phone: "+966500000000",
		});
	});

	it("rejects an order reference with surrounding whitespace", async () => {
		const t = await makeInstance();
		for (const orderReferenceId of [" ref", "ref ", "ref\n"]) {
			const res = await t.startCheckout({ orderReferenceId });
			expect(res.status, JSON.stringify(orderReferenceId)).toBe(400);
		}
		const resolved = await makeInstance({
			checkout: {
				resolveCheckout: () => ({
					totalAmount: { amount: "10.00", currency: "SAR" },
					description: "Test",
					orderReferenceId: "padded ",
				}),
			},
		});
		expect((await resolved.startCheckout()).status).toBe(500);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(0);
		expect(resolved.gateway.callsOf("createCheckout")).toHaveLength(0);
	});

	it("returns the provider's expiry as a Date and the status as a canonical status", async () => {
		const t = await makeInstance();
		const expiresAt = new Date(Date.now() + 30 * 60_000);
		createsWithExpiry(t, expiresAt.getTime());
		const response = await t.auth.api.gccPaymentsCheckout({
			body: { provider: "fake", orderReferenceId: "expiry" },
			headers: t.user,
		});
		expectTypeOf(response.status).toEqualTypeOf<CanonicalStatus>();
		expectTypeOf<CheckoutResponse["expiresAt"]>().toEqualTypeOf<Date | undefined>();
		expect(response).toMatchObject({ outcome: "payable", status: "new" });
		expect(response.expiresAt).toBeInstanceOf(Date);
		expect(response.expiresAt?.getTime()).toBe(expiresAt.getTime());
		expect(t.orderRow("expiry").expiresAt).toEqual(expiresAt);
	});

	it("hands out no page the provider reports past its expiry", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "overdue-page" });
		// The provider still calls the checkout new, but its own clock says the page has lapsed.
		t.gateway.snapshotOverrides.push((state) => ({
			...state,
			expiresAt: new Date(Date.now() - 1000).toISOString(),
		}));
		const retry = await t.startCheckout({ orderReferenceId: "overdue-page" });
		expect(retry.status).toBe(200);
		expect(retry.body.outcome).toBe("pending");
		expect(retry.body.checkoutUrl).toBeUndefined();
	});
});

describe("one provider checkout per order reference", () => {
	it("answers a dead checkout as closed from a fresh read and never creates a second one", async () => {
		const t = await makeInstance();
		const id = await expireCheckout(t, "dead");
		const reads = t.gateway.callsOf("fetchOrder").length;
		const retry = await t.startCheckout({ orderReferenceId: "dead" });
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({ outcome: "closed", status: "expired", providerOrderId: id });
		expect(retry.body.checkoutUrl).toBeUndefined();
		expect(t.gateway.callsOf("fetchOrder").slice(reads)[0]?.args[0]).toBe(id);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
		expect(t.orderRow("dead")).not.toHaveProperty("attemptHistory");
		const back = await t.http("GET", t.returnUrl());
		expect(back.location).toMatch(new RegExp(`^${BASE_URL}/payment/failure\\?`));
	});

	it("stays closed when the provider reports a locally expired checkout open again", async () => {
		const t = await makeInstance();
		const id = await expireCheckout(t, "expiry");
		t.gateway.setStatus(id, "new");
		const retry = await t.startCheckout({ orderReferenceId: "expiry" });
		// The reducer never moves an expired order back to new.
		expect(retry.body).toMatchObject({ outcome: "closed", status: "expired" });
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("keeps CHECKOUT_CONFLICT for another canonical input on a dead reference", async () => {
		const t = await makeInstance();
		await expireCheckout(t, "dead-conflict");
		const other = await t.startCheckout({
			orderReferenceId: "dead-conflict",
			additionalData: { sku: "pro" },
		});
		expect(other.status).toBe(409);
		expect(other.body.code).toBe("CHECKOUT_CONFLICT");
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("starts a new purchase only under a new or generated order reference", async () => {
		const t = await makeInstance();
		const id = await expireCheckout(t, "first-try");
		const named = await t.startCheckout({ orderReferenceId: "second-try" });
		const generated = await t.startCheckout();
		expect(named.body).toMatchObject({ outcome: "payable", orderReferenceId: "second-try" });
		expect(generated.body).toMatchObject({ outcome: "payable" });
		expect(String(generated.body.orderReferenceId)).toMatch(/^gccp_/);
		expect(new Set([id, named.body.providerOrderId, generated.body.providerOrderId]).size).toBe(3);
		expect(t.orderRow("first-try").status).toBe("expired");
	});

	it("answers a create-time decline as closed, the same on every retry, and owes onDeclined once", async () => {
		const t = await makeInstance();
		declineAtCreate(t);
		const first = await t.startCheckout({ orderReferenceId: "declined" });
		expect(first.status).toBe(200);
		expect(first.body).toMatchObject({ outcome: "closed", status: "declined" });
		const again = await t.startCheckout({ orderReferenceId: "declined" });
		expect(again.body).toMatchObject({ outcome: "closed", status: "declined" });
		await t.webhook({ orderId: t.gateway.last().providerOrderId, type: "updated" });
		expect(t.callbacksOf("onDeclined")).toHaveLength(1);
		expect(t.callbacksOf("onStatusChange").map((c) => c.ctx.to)).toEqual(["declined"]);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("answers paid once a verified capture supersedes a create-time decline", async () => {
		const t = await makeInstance();
		declineAtCreate(t);
		expect((await t.startCheckout({ orderReferenceId: "latepay" })).body.outcome).toBe("closed");
		const id = t.gateway.last().providerOrderId;
		t.gateway.pay(id);
		await t.webhook({ type: "paid", orderId: id });
		expect(t.orderRow("latepay").capturedAmountMinor).toBe(10000);
		const retry = await t.startCheckout({ orderReferenceId: "latepay" });
		expect(retry.body).toMatchObject({ outcome: "paid", status: "fully_captured" });
	});

	it("learns the capture from the replay's own read, with no webhook", async () => {
		const t = await makeInstance();
		declineAtCreate(t);
		await t.startCheckout({ orderReferenceId: "latepay-read" });
		t.gateway.pay(t.gateway.last().providerOrderId);
		const retry = await t.startCheckout({ orderReferenceId: "latepay-read" });
		expect(retry.body).toMatchObject({ outcome: "paid", status: "fully_captured" });
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("does not hand out an overdue payment page when its verification fails", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "overdue" });
		t.orderRow("overdue").expiresAt = new Date(0);
		t.gateway.fetchFailure = new Error("offline");
		const retry = await t.startCheckout({ orderReferenceId: "overdue" });
		expect(retry.status).toBe(409);
		expect(retry.body.checkoutUrl).toBeUndefined();
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("answers pending, without a page, when an unexpired checkout cannot be read", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "offline" });
		t.gateway.fetchFailure = new Error("offline");
		const retry = await t.startCheckout({ orderReferenceId: "offline" });
		expect(retry.body).toMatchObject({ outcome: "pending" });
		expect(retry.body.checkoutUrl).toBeUndefined();
	});

	it("never hands out a page past the expiry the create recorded when the read omits it", async () => {
		const t = await makeInstance();
		const expiresAt = Date.now() + 60_000;
		createsWithExpiry(t, expiresAt);
		expect((await t.startCheckout({ orderReferenceId: "expiry-kept" })).body.outcome).toBe(
			"payable",
		);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(expiresAt + 1);
		const retry = await t.startCheckout({ orderReferenceId: "expiry-kept" });
		expect(retry.body).toMatchObject({ outcome: "pending" });
		expect(retry.body.checkoutUrl).toBeUndefined();
	});

	it("never hands out an overdue page, even when the provider reports a later expiry", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "overdue-ok" });
		t.orderRow("overdue-ok").expiresAt = new Date(0);
		const later = new Date(Date.now() + 3_600_000).toISOString();
		t.gateway.snapshotOverrides.push((state) => ({ ...state, expiresAt: later }));
		const retry = await t.startCheckout({ orderReferenceId: "overdue-ok" });
		expect(retry.body).toMatchObject({ outcome: "pending" });
		expect(retry.body.checkoutUrl).toBeUndefined();
		expect(new Date(t.orderRow("overdue-ok").expiresAt as Date).getTime()).toBe(0);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("answers with the paid outcome when an overdue checkout turns out to be paid", async () => {
		const t = await makeInstance();
		const first = await t.startCheckout({ orderReferenceId: "overdue-paid" });
		t.orderRow("overdue-paid").expiresAt = new Date(0);
		t.gateway.pay(String(first.body.providerOrderId));
		const retry = await t.startCheckout({ orderReferenceId: "overdue-paid" });
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({ outcome: "paid", status: "fully_captured" });
		expect(retry.body.checkoutUrl).toBeUndefined();
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("records a paid attempt after a failed one on the same checkout", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "lc-retry" });
		const providerOrderId = String(res.body.providerOrderId);
		t.gateway.failAttempt(providerOrderId);
		await t.webhook({ type: "updated", orderId: providerOrderId });
		expect(t.orderRow("lc-retry").status).toBe("new");
		expect(t.callbacksOf("onDeclined")).toHaveLength(0);
		t.gateway.pay(providerOrderId);
		await t.webhook({ type: "paid", orderId: providerOrderId });
		expect(t.orderRow("lc-retry")).toMatchObject({
			status: "fully_captured",
			capturedAmountMinor: 10000,
		});
	});
});

describe("the earliest checkout deadline wins", () => {
	it("keeps the earlier of the stored and reported expiry", () => {
		const early = new Date("2026-12-03T10:00:00Z");
		const late = new Date("2026-12-03T11:00:00Z");
		expect(earlierExpiry(early, late.toISOString())).toBeUndefined();
		expect(earlierExpiry(late, early.toISOString())).toEqual(early);
		expect(earlierExpiry(early.toISOString(), early)).toBeUndefined();
		expect(earlierExpiry(null, late)).toEqual(late);
		expect(earlierExpiry("not a date", late)).toEqual(late);
		expect(earlierExpiry(early, "not a date")).toBeUndefined();
		expect(earlierExpiry(early, undefined)).toBeUndefined();
	});

	it("never extends the stored deadline on a refresh, and lowers it to an earlier one", async () => {
		const t = await makeInstance();
		const created = Date.now() + 30 * 60_000;
		createsWithExpiry(t, created);
		const started = await t.startCheckout({ orderReferenceId: "deadline" });
		const id = String(started.body.providerOrderId);
		const stored = () => new Date(t.orderRow("deadline").expiresAt as Date).getTime();
		expect(stored()).toBe(created);

		const later = new Date(created + 60 * 60_000).toISOString();
		t.gateway.snapshotOverrides.push((state) => ({ ...state, expiresAt: later }));
		expect((await t.admin(id, "reconcile")).status).toBe(200);
		expect(stored()).toBe(created);

		const earlier = created - 10 * 60_000;
		t.gateway.snapshotOverrides.push((state) => ({
			...state,
			expiresAt: new Date(earlier).toISOString(),
		}));
		expect((await t.admin(id, "reconcile")).status).toBe(200);
		expect(stored()).toBe(earlier);
	});
});

describe("checkout identity", () => {
	it("never applies a snapshot carrying another request key to the order's checkout", async () => {
		const t = await makeInstance();
		const first = await t.startCheckout({ orderReferenceId: "keys" });
		const id = String(first.body.providerOrderId);
		t.gateway.pay(id);
		t.gateway.snapshotOverrides.push((state) => ({ ...state, requestKey: "gccp-someone-else" }));
		const refreshed = await t.http("GET", `/gcc-payments/orders/${id}?refresh=true`, {
			headers: t.user,
		});
		expect(refreshed.body).toMatchObject({ status: "new", capturedAmountMinor: 0 });
		const row = t.orderRow("keys") as unknown as OrderRecord;
		expect(() => assertReconcileTarget(row, id, { requestKey: "gccp-someone-else" })).toThrow(
			/another checkout request/,
		);
		expect(() => assertReconcileTarget(row, "ord_other", {})).toThrow(/another provider order/);
	});

	it("does not adopt a provider checkout whose request key belongs to another request", async () => {
		const t = await makeInstance();
		await t.startCheckout({ orderReferenceId: "adopt" });
		t.orderRow("adopt").providerOrderId = null;
		t.gateway.snapshotOverrides.push((state) => ({ ...state, requestKey: "gccp-someone-else" }));
		const res = await t.webhook({ type: "paid", orderId: "ord_1", orderReferenceId: "adopt" });
		expect(res.body).toMatchObject({ ignored: true });
		expect(t.orderRow("adopt").providerOrderId ?? null).toBeNull();
	});

	it("ignores another provider checkout carrying the reference of a bound order", async () => {
		const t = await makeInstance();
		const first = await t.startCheckout({ orderReferenceId: "bound-ref" });
		const foreign = await t.fake.createCheckout(
			{ ...t.gateway.last().input, idempotencyKey: "foreign" },
			{ logger: console },
		);
		t.gateway.pay(foreign.providerOrderId);
		const res = await t.webhook({
			type: "paid",
			orderId: foreign.providerOrderId,
			orderReferenceId: "bound-ref",
		});
		expect(res.body).toMatchObject({ ignored: true });
		expect(t.orderRow("bound-ref")).toMatchObject({
			providerOrderId: first.body.providerOrderId,
			capturedAmountMinor: 0,
		});
	});
});

describe("recovered checkouts", () => {
	it("starts recovery from the provider order a webhook already bound", async () => {
		const t = await makeInstance();
		await boundLostCreate(t, "bound");
		expect(t.orderRow("bound").providerOrderId).toBe("ord_1");
		const retry = await t.startCheckout({ orderReferenceId: "bound" });
		expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
		expect(t.gateway.callsOf("findCheckoutsByReference")).toHaveLength(0);
	});

	it("binds only the candidate carrying the exact request key", async () => {
		const t = await makeInstance();
		await lostCreate(t, "keyed");
		const lost = t.gateway.last();
		await t.fake.createCheckout({ ...lost.input, idempotencyKey: "foreign" }, { logger: console });
		expect(t.gateway.byReference("keyed")).toHaveLength(2);
		const retry = await t.startCheckout({ orderReferenceId: "keyed" });
		expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: lost.providerOrderId });
		expect(t.gateway.callsOf("findCheckoutsByReference")[0]?.args[1]).toMatchObject({
			idempotencyKey: lost.input.idempotencyKey,
		});
	});

	it("leaves unkeyed candidates of the same reference to an operator", async () => {
		const t = await makeInstance();
		t.gateway.reportRequestKeys = false;
		await lostCreate(t, "twins");
		await t.fake.createCheckout(
			{ ...t.gateway.last().input, idempotencyKey: "foreign" },
			{ logger: console },
		);
		const retry = await t.startCheckout({ orderReferenceId: "twins" });
		expect(retry.status).toBe(409);
		expect(String(retry.body.message)).toMatch(/operator/);
	});

	it("refuses recovery when more than one provider checkout carries the exact request key", async () => {
		const t = await makeInstance();
		await lostCreate(t, "twice");
		const [first] = t.gateway.byReference("twice");
		if (!first) throw new Error("no checkout");
		t.gateway.orders.set("ord_dup", { ...first, providerOrderId: "ord_dup", operations: [] });
		const recovered = await t.startCheckout({ orderReferenceId: "twice" });
		expect(recovered.status).toBe(409);
		expect(String(recovered.body.message)).toMatch(/Several provider checkouts/);
		expect(t.orderRow("twice").providerOrderId ?? null).toBeNull();
	});

	it("re-sends the identical create inside the replay window when the provider cannot search", async () => {
		const t = await replayInstance();
		await lostCreate(t, "replay");
		const retry = await t.startCheckout({ orderReferenceId: "replay" });
		expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
		const [first, second] = t.gateway.callsOf("createCheckout").map((call) => call.args[0]);
		// The same request key and return URL, so the provider answers with its checkout.
		expect(second).toEqual(first);
		expect(t.gateway.orders.size).toBe(1);
	});

	it("measures the replay window from the first create, not from a later replay", async () => {
		const t = await replayInstance();
		t.gateway.createFailure = "lost";
		await t.startCheckout({ orderReferenceId: "window" });
		const startedAt = JSON.parse(String(t.orderRow("window").checkoutAttempt)).startedAt;
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(startedAt + DAY - 10 * 60_000);
		t.lapseClaim("window");
		expect((await t.startCheckout({ orderReferenceId: "window" })).status).toBe(500);
		expect(JSON.parse(String(t.orderRow("window").checkoutAttempt)).startedAt).toBe(startedAt);
		t.gateway.createFailure = null;
		// Inside the replay margin a replay could reach the provider after its key expired.
		vi.setSystemTime(startedAt + DAY - 60_000);
		t.lapseClaim("window");
		expect((await t.startCheckout({ orderReferenceId: "window" })).status).toBe(409);
		vi.setSystemTime(startedAt + DAY + 1);
		t.lapseClaim("window");
		expect((await t.startCheckout({ orderReferenceId: "window" })).status).toBe(409);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(2);
	});

	it("creates the checkout on replay when the first request never arrived, with a working return", async () => {
		const t = await replayInstance();
		const create = t.fake.createCheckout.bind(t.fake);
		t.fake.createCheckout = async () => {
			throw new Error("socket hang up before dispatch");
		};
		await t.startCheckout({ orderReferenceId: "replay-new" });
		t.fake.createCheckout = create;
		t.lapseClaim("replay-new");
		const retry = await t.startCheckout({ orderReferenceId: "replay-new" });
		expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
		t.gateway.pay("ord_1");
		const back = await t.http("GET", t.returnUrl());
		expect(back.location).toBe(`${BASE_URL}/payment/success?orderReferenceId=replay-new`);
	});

	it("answers paid for a recovered checkout that already took the payment", async () => {
		const t = await makeInstance();
		await lostCreate(t, "rec-paid");
		t.gateway.pay("ord_1");
		const retry = await t.startCheckout({ orderReferenceId: "rec-paid" });
		expect(retry.body).toMatchObject({ outcome: "paid", status: "fully_captured" });
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("answers pending when the recovered checkout has no payment page to hand out", async () => {
		const t = await makeInstance();
		t.gateway.reportCheckoutUrls = false;
		await lostCreate(t, "rec-pending");
		const retry = await t.startCheckout({ orderReferenceId: "rec-pending" });
		expect(retry.status).toBe(200);
		expect(retry.body).toMatchObject({
			outcome: "pending",
			orderReferenceId: "rec-pending",
			providerOrderId: "ord_1",
		});
	});

	it("runs onCheckoutCreated for a recovered checkout, and again only if it threw", async () => {
		const seen: boolean[] = [];
		let fail = true;
		const t = await makeInstance({
			checkout: {
				onCheckoutCreated: ({ recovered }) => {
					seen.push(recovered);
					if (fail) throw new Error("merchant down");
				},
			},
		});
		await lostCreate(t, "rec-hook");
		const first = await t.startCheckout({ orderReferenceId: "rec-hook" });
		expect(first.status).toBe(500);
		fail = false;
		const second = await t.startCheckout({ orderReferenceId: "rec-hook" });
		expect(second.body).toMatchObject({ outcome: "payable" });
		await t.startCheckout({ orderReferenceId: "rec-hook" });
		expect(seen).toEqual([true, true]);
	});

	it("books a checked order carried by failed checkout recovery after webhook binding", async () => {
		const t = await makeInstance();
		await boundLostCreate(t, "r16-bound");
		expect(t.orderRow().providerOrderId).toBe("ord_1");
		t.gateway.pay("ord_1");
		vi.spyOn(t.fake, "fetchOrder").mockRejectedValueOnce(
			new PaymentProviderError("fake", "inconsistent sibling", {
				unexplained: { refundMinor: 100 },
				order: t.gateway.snapshot("ord_1"),
			}),
		);
		const retry = await t.startCheckout({ orderReferenceId: "r16-bound" });
		expect(retry.status).toBe(409);
		expect(t.ledger().discrepancy).toBeDefined();
		expect(t.orderRow().capturedAmountMinor).toBe(10000);
	});

	it("a successful bound checkout recovery keeps the plan from before the provider read", async () => {
		const t = await makeInstance();
		t.gateway.onCreated = async (order) => {
			t.gateway.pay(order.providerOrderId, 500);
			await t.webhook({
				type: "paid",
				orderId: order.providerOrderId,
				orderReferenceId: order.orderReferenceId,
			});
		};
		await lostCreate(t, "bound-recovery");
		const id = String(t.orderRow().providerOrderId);
		const capture = `pay_${id}`;
		expect(t.orderRow().capturedAmountMinor).toBe(500);
		const start = deferred();
		const finish = deferred();
		const base = t.gateway.snapshot(id);
		const fetch = vi.spyOn(t.fake, "fetchOrder").mockImplementationOnce(async () => {
			start.resolve();
			await finish.promise;
			return {
				...base,
				capturedAmountMinor: 1000,
				operations: [{ kind: "captured", currency: "SAR", amountMinor: 1000, id: capture }],
			};
		});
		const recovery = t.startCheckout({ orderReferenceId: "bound-recovery" });
		await start.promise;
		try {
			fetch
				.mockRejectedValueOnce(captureConflict(capture, [500, 1000], "order"))
				.mockResolvedValue({ ...base, corroboratedCaptures: [capture] });
			await t.admin(id, "reconcile");
			expect((await t.admin(id, "reconcile")).status).toBe(200);
			expect(t.ledger().discrepancy).toBeUndefined();
		} finally {
			finish.resolve();
		}
		expect((await recovery).status).toBe(200);
		expect([t.orderRow().capturedAmountMinor, t.callbacksOf("onCaptured").length]).toEqual([
			500, 1,
		]);
	});
});

describe("create recovery inside the replay window", () => {
	it("keeps the checkout's identity when the provider refuses the replay", async () => {
		const t = await replayInstance();
		await lostCreate(t, "refused-replay");
		const before = JSON.parse(String(t.orderRow("refused-replay").checkoutAttempt));
		t.gateway.createFailure = "reject";
		const refused = await t.startCheckout({ orderReferenceId: "refused-replay" });
		expect(refused.status).toBe(502);
		// The refusal says nothing about the first request, which did create a checkout.
		const kept = JSON.parse(String(t.orderRow("refused-replay").checkoutAttempt));
		expect(kept).toMatchObject({ requestKey: before.requestKey, tokenNonce: before.tokenNonce });
		t.gateway.createFailure = null;
		t.lapseClaim("refused-replay");
		const retry = await t.startCheckout({ orderReferenceId: "refused-replay" });
		expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
		expect(t.gateway.orders.size).toBe(1);
	});

	it("answers paid when the replay reports a checkout captured since", async () => {
		const t = await replayInstance();
		await lostCreate(t, "captured-replay");
		t.gateway.pay("ord_1");
		const retry = await t.startCheckout({ orderReferenceId: "captured-replay" });
		expect(retry.body).toMatchObject({ outcome: "paid", status: "fully_captured" });
		expect(retry.body.checkoutUrl).toBeUndefined();
		expect(t.orderRow("captured-replay").capturedAmountMinor).toBe(10000);
	});

	it("replays the create when the provider search cannot be completed", async () => {
		const t = await replayInstance([]);
		await lostCreate(t, "search-failed");
		t.fake.findCheckoutsByReference = async () => {
			throw new Error("search results capped");
		};
		const retry = await t.startCheckout({ orderReferenceId: "search-failed" });
		expect(retry.body).toMatchObject({ outcome: "payable", providerOrderId: "ord_1" });
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(2);
		expect(t.gateway.orders.size).toBe(1);
	});

	it("reports the failed search when the create cannot be replayed", async () => {
		const t = await makeInstance();
		await lostCreate(t, "search-only");
		t.fake.findCheckoutsByReference = async () => {
			throw new Error("search results capped");
		};
		const retry = await t.startCheckout({ orderReferenceId: "search-only" });
		expect(retry.status).toBe(409);
		expect(String(retry.body.message)).toMatch(/search could not be completed/);
		expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
	});

	it("a Tap checkout replay is not sent once it could arrive after the key expires", async () => {
		const api = tapApi();
		const t = await adapterInstance(api.provider, { amountMinor: 1050 });
		const start = () => t.startCheckout({ provider: "tap", orderReferenceId: "gccpay-fx-1" });
		vi.useFakeTimers({ toFake: ["Date"] });
		const initial = Date.now();
		api.createFailure = "lost";
		expect((await start()).status).toBeGreaterThanOrEqual(500);
		vi.spyOn(api.provider.client, "listCharges").mockResolvedValueOnce({
			charges: [],
			has_more: false,
		});
		const create = vi.spyOn(api.provider.client, "createCharge");
		vi.setSystemTime(initial + DAY - 1);
		const replay = await start();
		expect(replay.status).toBe(409);
		expect(replay.body.code).toBe("CHECKOUT_CONFLICT");
		expect(create).not.toHaveBeenCalled();
		expect(api.charges.size).toBe(1);
		// The reservation keeps its identity for an operator; no other charge was bound.
		expect(t.orderRow().providerOrderId ?? null).toBeNull();
	});
});
