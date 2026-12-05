import { describe, expect, it } from "vitest";
import {
	BASE_URL,
	deferred,
	type Instance,
	makeInstance,
	paidCheckout,
	settledCheckout,
} from "../_harness";

const page = (path: string, ref: string) => `${BASE_URL}${path}?orderReferenceId=${ref}`;

/** A provider whose create comes back declined, as Tap can answer at create. */
function declineAtCreate(t: Instance) {
	const create = t.fake.createCheckout.bind(t.fake);
	t.fake.createCheckout = async (...args) => {
		const result = await create(...args);
		t.gateway.setStatus(result.providerOrderId, "declined");
		return { ...result, status: "declined" };
	};
}

/** Makes the provider's latest void reverse only part of the payment. */
function partialVoid(t: Instance, providerOrderId: string, amountMinor: number) {
	const reversal = t.gateway.voidPayment(providerOrderId).operations.at(-1);
	if (!reversal) throw new Error("no void");
	reversal.amountMinor = amountMinor;
}

describe("return endpoint", () => {
	it("verifies a paid order server-side and sends the payer to success", async () => {
		const t = await makeInstance();
		const { orderReferenceId } = await paidCheckout(t, { orderReferenceId: "ret-1" });
		const res = await t.http("GET", t.returnUrl());
		expect(res.status).toBe(302);
		expect(res.location).toBe(page("/payment/success", orderReferenceId));
		expect(t.orderRow("ret-1")).toMatchObject({
			status: "fully_captured",
			capturedAmountMinor: 10000,
			providerPaymentId: "pay_ord_1",
			paymentBrand: "visa",
			paymentLast4: "4242",
		});
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("sends a still-payable checkout to pending, never to failure", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "ret-2" });
		t.gateway.failAttempt(String(res.body.providerOrderId));
		const ret = await t.http("GET", t.returnUrl());
		expect(ret.location).toBe(page("/payment/pending", "ret-2"));
		expect(t.orderRow("ret-2")).toMatchObject({
			status: "new",
			failureReason: "insufficient funds",
		});
	});

	it("routes failed, canceled and cancel-path returns", async () => {
		const t = await makeInstance();
		const declined = await t.startCheckout({ orderReferenceId: "ret-dec" });
		t.gateway.setStatus(String(declined.body.providerOrderId), "declined");
		expect((await t.http("GET", t.returnUrl())).location).toBe(page("/payment/failure", "ret-dec"));

		const canceled = await t.startCheckout({ orderReferenceId: "ret-can" });
		t.gateway.setStatus(String(canceled.body.providerOrderId), "canceled");
		expect((await t.http("GET", t.returnUrl())).location).toBe(page("/payment/cancel", "ret-can"));

		await t.startCheckout({ orderReferenceId: "ret-back" });
		const back = await t.http("GET", `${t.returnUrl()}/cancel`);
		expect(back.location).toBe(page("/payment/cancel", "ret-back"));
	});

	it("uses the destinations the resolver chose, re-checked against allowed origins", async () => {
		const t = await makeInstance({
			checkout: {
				trustedRedirectOrigins: ["https://shop.example.com"],
				resolveCheckout: () => ({
					totalAmount: { amount: "100.00", currency: "SAR" },
					description: "x",
					successUrl: "https://shop.example.com/thanks",
				}),
			},
		});
		await paidCheckout(t, { orderReferenceId: "ret-dest" });
		const res = await t.http("GET", t.returnUrl());
		expect(res.location).toBe("https://shop.example.com/thanks?orderReferenceId=ret-dest");
	});

	it("never redirects to an origin that stopped being trusted", async () => {
		const t = await makeInstance({
			checkout: { trustedRedirectOrigins: ["https://shop.example.com"] },
		});
		await paidCheckout(t, { orderReferenceId: "ret-old" });
		t.orderRow("ret-old").redirectUrls = JSON.stringify({
			success: "https://evil.example.com/x",
			failure: "https://evil.example.com/x",
			cancel: "https://evil.example.com/x",
			pending: "https://evil.example.com/x",
		});
		const res = await t.http("GET", t.returnUrl());
		expect(res.location).toBe(`${BASE_URL}/payment/pending`);
	});

	it("ignores forged, malformed and cross-provider tokens", async () => {
		const t = await makeInstance();
		await paidCheckout(t, { orderReferenceId: "ret-f" });
		const fallback = `${BASE_URL}/payment/pending`;
		const forged = await t.http("GET", "/gcc-payments/return/fake/AAAAAAAAAAAAAAAAAAAAAA");
		expect(forged.location).toBe(fallback);
		const malformed = await t.http("GET", "/gcc-payments/return/fake/short");
		expect(malformed.location).toBe(fallback);
		const crossProvider = await t.http(
			"GET",
			t.returnUrl().replace("/return/fake/", "/return/tap/"),
		);
		expect(crossProvider.location).toBe(fallback);
		expect(t.gateway.callsOf("fetchOrder")).toHaveLength(0);
		expect(t.orderRow("ret-f").status).toBe("new");
	});

	it("sends a mismatched tap_id to pending without reading the provider or naming the order", async () => {
		const t = await makeInstance();
		await paidCheckout(t, { orderReferenceId: "ret-tap" });
		const res = await t.http("GET", `${t.returnUrl()}?tap_id=chg_someone_else`);
		expect(res.location).toBe(`${BASE_URL}/payment/pending`);
		expect(t.gateway.callsOf("fetchOrder")).toHaveLength(0);
		const ok = await t.http("GET", `${t.returnUrl()}?tap_id=ord_1`);
		expect(ok.location).toBe(page("/payment/success", "ret-tap"));
	});

	it("skips the provider read once the order is settled", async () => {
		const t = await makeInstance();
		await paidCheckout(t, { orderReferenceId: "ret-s" });
		await t.http("GET", t.returnUrl());
		const reads = t.gateway.callsOf("fetchOrder").length;
		const again = await t.http("GET", t.returnUrl());
		expect(again.location).toBe(page("/payment/success", "ret-s"));
		expect(t.gateway.callsOf("fetchOrder")).toHaveLength(reads);
	});

	it("redirects to pending instead of failing when the provider is down", async () => {
		const t = await makeInstance();
		await paidCheckout(t, { orderReferenceId: "ret-down" });
		t.gateway.fetchFailure = new Error("ECONNRESET");
		const res = await t.http("GET", t.returnUrl());
		expect(res.status).toBe(302);
		expect(res.location).toBe(page("/payment/pending", "ret-down"));
	});

	it("never marks an order paid when the provider reports another amount", async () => {
		const t = await makeInstance();
		await paidCheckout(t, { orderReferenceId: "ret-amt" });
		t.gateway.snapshotOverrides.push((state) => ({
			...state,
			totalAmount: { amount: "1.00", currency: "SAR" },
		}));
		const res = await t.http("GET", t.returnUrl());
		expect(res.location).toBe(`${page("/payment/failure", "ret-amt")}&code=AMOUNT_MISMATCH`);
		expect(t.orderRow("ret-amt")).toMatchObject({ status: "new", capturedAmountMinor: 0 });
		expect(t.callbacksOf("onCaptured")).toHaveLength(0);
	});

	it("builds redirects from baseURL, never from the request Host", async () => {
		const t = await makeInstance();
		await paidCheckout(t, { orderReferenceId: "ret-host" });
		const res = await t.http("GET", t.returnUrl(), {
			headers: { host: "evil.example.com", "x-forwarded-host": "evil.example.com" },
		});
		expect(new URL(String(res.location)).origin).toBe(BASE_URL);
	});

	it("rate-limits the return route", async () => {
		const t = await makeInstance({ auth: { rateLimit: { enabled: true, storage: "memory" } } });
		const statuses: number[] = [];
		for (let i = 0; i < 31; i++)
			statuses.push(
				(await t.http("GET", "/gcc-payments/return/fake/AAAAAAAAAAAAAAAAAAAAAA")).status,
			);
		expect(statuses.slice(0, 30).every((status) => status === 302)).toBe(true);
		expect(statuses[30]).toBe(429);
	});
});

describe("return after a create-time decline", () => {
	it("a payer return learns a create-time decline was superseded by a capture", async () => {
		const t = await makeInstance();
		declineAtCreate(t);
		const created = await t.startCheckout({ orderReferenceId: "late-return" });
		expect(created.body.outcome).toBe("closed");
		t.gateway.pay(String(created.body.providerOrderId));
		expect((await t.http("GET", t.returnUrl())).location).toContain("/payment/success");
	});

	it("keeps the pending destination when the read after a local decline fails", async () => {
		const t = await makeInstance();
		declineAtCreate(t);
		await t.startCheckout({ orderReferenceId: "decline-offline" });
		t.gateway.fetchFailure = new Error("offline");
		expect((await t.http("GET", t.returnUrl())).location).toContain("/payment/pending");
	});
});

describe("amount checks on return", () => {
	async function underpaid(options: Parameters<typeof makeInstance>[0] = {}) {
		const t = await makeInstance(options);
		const res = await t.startCheckout({ orderReferenceId: "short" });
		t.gateway.pay(String(res.body.providerOrderId), 2500);
		return { t, back: await t.http("GET", t.returnUrl()) };
	}

	it("sends an underpaying payer to failure with UNDERPAID, and still records the money", async () => {
		const { t, back } = await underpaid();
		expect(back.location).toBe(`${page("/payment/failure", "short")}&code=UNDERPAID`);
		expect(t.orderRow("short")).toMatchObject({
			status: "partially_captured",
			capturedAmountMinor: 2500,
		});
		expect(t.callbacksOf("onCaptured")).toHaveLength(1);
	});

	it("completes a partial payment the merchant accepts", async () => {
		const { back } = await underpaid({ checkout: { acceptPartialPayment: true } });
		expect(back.location).toBe(page("/payment/success", "short"));
	});

	it("asks the merchant's hook with the captured and expected amounts", async () => {
		const asked: Array<{ capturedAmountMinor: number; amountMinor: number; status: string }> = [];
		const { back } = await underpaid({
			checkout: {
				acceptPartialPayment: ({ order, capturedAmountMinor, amountMinor }) => {
					asked.push({ capturedAmountMinor, amountMinor, status: order.status });
					return capturedAmountMinor >= amountMinor / 4;
				},
			},
		});
		expect(back.location).toBe(page("/payment/success", "short"));
		expect(asked).toEqual([
			{ capturedAmountMinor: 2500, amountMinor: 10000, status: "partially_captured" },
		]);
	});

	it("treats a hook that throws as a refusal", async () => {
		const { back } = await underpaid({
			checkout: {
				acceptPartialPayment: () => {
					throw new Error("merchant bug");
				},
			},
		});
		expect(back.location).toBe(`${page("/payment/failure", "short")}&code=UNDERPAID`);
	});

	it("never records an overpayment and sends the payer to failure with AMOUNT_MISMATCH", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "over" });
		t.gateway.pay(String(res.body.providerOrderId), 12000);
		const back = await t.http("GET", t.returnUrl());
		expect(back.location).toBe(`${page("/payment/failure", "over")}&code=AMOUNT_MISMATCH`);
		expect(t.orderRow("over")).toMatchObject({ capturedAmountMinor: 0, status: "new" });
		expect(t.callbacksOf("onCaptured")).toHaveLength(0);
	});

	it("never records money in another currency", async () => {
		const t = await makeInstance();
		const res = await t.startCheckout({ orderReferenceId: "fx" });
		const id = String(res.body.providerOrderId);
		t.gateway.pay(id);
		const capture = t.gateway.order(id).operations[0];
		if (capture) capture.currency = "USD";
		const back = await t.http("GET", t.returnUrl());
		expect(back.location).toBe(`${page("/payment/failure", "fx")}&code=AMOUNT_MISMATCH`);
		expect(t.orderRow("fx")).toMatchObject({ capturedAmountMinor: 0 });
	});
});

describe("partial voids and the partial-payment policy", () => {
	it("uses the merchant's partial-payment policy for the balance retained after a partial void", async () => {
		const t = await makeInstance({ checkout: { acceptPartialPayment: true } });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "partial-void" });
		partialVoid(t, providerOrderId, 3000);
		expect((await t.webhook({ type: "voided", orderId: providerOrderId })).status).toBe(200);
		const replay = await t.startCheckout({ orderReferenceId: "partial-void" });
		expect(replay.body).toMatchObject({ outcome: "paid" });
		expect(replay.body).not.toHaveProperty("underpaid");
		expect((await t.http("GET", t.returnUrl())).location).toContain("/payment/success");
	});

	it("without that policy both answers report the retained balance as underpaid", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "partial-strict" });
		partialVoid(t, providerOrderId, 3000);
		await t.webhook({ type: "voided", orderId: providerOrderId });
		const replay = await t.startCheckout({ orderReferenceId: "partial-strict" });
		expect(replay.body).toMatchObject({ outcome: "paid", underpaid: true });
		expect((await t.http("GET", t.returnUrl())).location).toContain("code=UNDERPAID");
	});

	it("a full reversal still fails, whatever the policy", async () => {
		const t = await makeInstance({ checkout: { acceptPartialPayment: true } });
		const { providerOrderId } = await settledCheckout(t, { orderReferenceId: "full-void" });
		t.gateway.voidPayment(providerOrderId);
		await t.webhook({ type: "voided", orderId: providerOrderId });
		const replay = await t.startCheckout({ orderReferenceId: "full-void" });
		expect(replay.body).toMatchObject({ outcome: "closed", status: "voided" });
		const location = String((await t.http("GET", t.returnUrl())).location);
		expect(location).toContain("/payment/failure");
		expect(location).not.toContain("code=");
	});
});

describe("returns racing a reversal", () => {
	it("the return uses a reversal already committed while its capture callback was delivering", async () => {
		const entered = deferred();
		const finished = deferred();
		const t = await makeInstance({
			webhooks: {
				onCaptured: async () => {
					entered.resolve();
					await finished.promise;
				},
			},
		});
		const { providerOrderId: id } = await paidCheckout(t, {
			orderReferenceId: "return-while-delivering",
		});
		const returning = t.http("GET", t.returnUrl());
		await entered.promise;
		try {
			t.gateway.voidPayment(id);
			expect((await t.webhook({ type: "voided", orderId: id })).status).toBe(200);
			expect(t.orderRow("return-while-delivering").voidedAmountMinor).toBe(10000);
		} finally {
			finished.resolve();
		}
		expect((await returning).location).toContain("/payment/failure");
	});

	it("reads the committed full reversal after a slow partial-payment decision", async () => {
		const entered = deferred();
		const finish = deferred();
		const t = await makeInstance({
			checkout: {
				acceptPartialPayment: async () => {
					entered.resolve();
					await finish.promise;
					return true;
				},
			},
		});
		const res = await t.startCheckout({ orderReferenceId: "slow-policy" });
		const id = String(res.body.providerOrderId);
		t.gateway.pay(id, 5000);
		const returning = t.http("GET", t.returnUrl());
		await entered.promise;
		try {
			t.gateway.voidPayment(id);
			expect((await t.webhook({ type: "voided", orderId: id })).status).toBe(200);
			expect(t.orderRow("slow-policy").voidedAmountMinor).toBe(5000);
		} finally {
			finish.resolve();
		}
		expect((await returning).location).toContain("/payment/failure");
	});
});

describe("an unpaid closed checkout is not paid", () => {
	it("sends the payer to failure, not UNDERPAID, and still settles the order", async () => {
		const t = await makeInstance();
		const created = await t.startCheckout({ orderReferenceId: "closed-unpaid" });
		t.gateway.setStatus(String(created.body.providerOrderId), "closed");
		const back = await t.http("GET", t.returnUrl());
		expect(back.location).toBe(page("/payment/failure", "closed-unpaid"));
		expect(t.orderRow("closed-unpaid")).toMatchObject({ status: "closed", capturedAmountMinor: 0 });
		// Settled: a second return skips the provider read.
		const reads = t.gateway.callsOf("fetchOrder").length;
		expect((await t.http("GET", t.returnUrl())).location).toBe(
			page("/payment/failure", "closed-unpaid"),
		);
		expect(t.gateway.callsOf("fetchOrder")).toHaveLength(reads);
	});

	it("never sends an unpaid closed checkout to success, whatever the partial-payment policy", async () => {
		const t = await makeInstance({ checkout: { acceptPartialPayment: true } });
		const created = await t.startCheckout({ orderReferenceId: "closed-policy" });
		t.gateway.setStatus(String(created.body.providerOrderId), "closed");
		expect((await t.http("GET", t.returnUrl())).location).toBe(
			page("/payment/failure", "closed-policy"),
		);
	});

	it("still sends a closed checkout that holds money to success", async () => {
		const t = await makeInstance();
		const { providerOrderId } = await paidCheckout(t, { orderReferenceId: "closed-paid" });
		t.gateway.setStatus(providerOrderId, "closed");
		expect((await t.http("GET", t.returnUrl())).location).toBe(
			page("/payment/success", "closed-paid"),
		);
	});
});
