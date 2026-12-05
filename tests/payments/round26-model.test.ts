import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { readLedger } from "../../src/payments/plugins/ledger";
import { deferred, makeInstance } from "./_harness";

type Instance = Awaited<ReturnType<typeof makeInstance>>;
function providerOf(t: Instance) {
	const provider = t.providers.fake;
	if (!provider) throw new Error("fixture provider missing");
	return provider;
}
function admin(t: Instance, id: string, action: string, body: Record<string, unknown> = {}) {
	return t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, {
		headers: t.adminHeaders,
		body,
	});
}

function split(capture: string, low = 410, high = 720) {
	return new PaymentProviderError("fake", "capture disagreement", {
		scope: "order",
		captures: [
			{
				id: capture,
				currency: "SAR",
				observations: [
					{ source: "detail", status: "paid", capturedMinor: low },
					{ source: "list", status: "captured", capturedMinor: high },
				],
			},
		],
	});
}

function books(t: Instance, amount: number) {
	expect(t.orderRow().capturedAmountMinor).toBe(amount);
	const events = t.callbacksOf("onCaptured").map(
		(c) =>
			c.ctx as {
				callbackId: string;
				event: { amountMinor: number };
				totals: { capturedAmountMinor: number };
			},
	);
	expect(new Set(events.map((event) => event.callbackId)).size).toBe(events.length);
	expect(events.reduce((sum, c) => sum + c.event.amountMinor, 0)).toBe(amount);
	expect(events.at(-1)?.totals.capturedAmountMinor).toBe(amount);
}

async function scenario(low = 410, high = 720) {
	const t = await makeInstance();
	const id = String(
		(await t.startCheckout({ orderReferenceId: "amendment" })).body.providerOrderId,
	);
	const capture = `pay_${id}`;
	t.gateway.pay(id, 510);
	const p = providerOf(t);
	vi.spyOn(p, "fetchOrder").mockRejectedValueOnce(split(capture, low, high));
	await admin(t, id, "reconcile");
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	const generation = ledger().discrepancy?.captures?.[capture]?.generation;
	expect(generation).toBeTruthy();
	const set = (action: string, minor: number, fields: Record<string, unknown>) =>
		admin(t, id, action, {
			captureId: capture,
			capturedAmount: { currency: "SAR", amount: (minor / 100).toFixed(2) },
			...fields,
		});
	const decide = (minor: number) => set("resolve-capture", minor, { generation });
	const amend = (minor: number, decisionId: string | undefined) =>
		set("amend-capture", minor, { decisionId, reason: "Matched the settlement statement" });
	return { t, id, p, capture, ledger, decide, amend };
}

for (const path of ["webhook", "reconcile"])
	for (const gross of [350, 650])
		for (const cross of [true, false]) {
			it(`${path}, amended to ${gross}, read in flight = ${cross}`, async () => {
				const x = await scenario();
				expect((await x.decide(510)).status).toBe(200);
				const prior = x.ledger().captureDecisions?.at(-1)?.id;
				const arrived = deferred(),
					release = deferred();
				vi.spyOn(x.p, "fetchOrder").mockImplementationOnce(async () => {
					arrived.resolve();
					await release.promise;
					return x.t.gateway.snapshot(x.id);
				});
				const read = () =>
					path === "webhook"
						? x.t.webhook({ type: "paid", orderId: x.id })
						: admin(x.t, x.id, "reconcile");
				if (!cross) expect((await x.amend(gross, prior)).status).toBe(200);
				const pending = read();
				await arrived.promise;
				try {
					if (cross) expect((await x.amend(gross, prior)).status).toBe(200);
				} finally {
					release.resolve();
				}
				expect((await pending).status).toBe(200);
				books(x.t, gross);
				expect(Boolean(x.ledger().incompleteRead)).toBe(cross);
				if (cross) {
					expect(x.t.orderRow().nextReconcileAt).toBeTruthy();
					expect((await admin(x.t, x.id, "reconcile")).status).toBe(200);
					const confirmed = x.ledger().incompleteRead?.confirmedAt;
					expect(confirmed).toBeTruthy();
					vi.useFakeTimers({ toFake: ["Date"] });
					try {
						vi.setSystemTime(Date.parse(String(confirmed)) + 301000);
						expect((await admin(x.t, x.id, "reconcile")).status).toBe(200);
						expect(x.ledger().incompleteRead).toBeUndefined();
						expect(x.t.orderRow().nextReconcileAt).toBeNull();
					} finally {
						vi.useRealTimers();
					}
				}
				expect((await x.decide(510)).body.capture).toBe("unchanged");
				expect((await x.amend(gross, prior)).body.capture).toBe("unchanged");
				expect(x.ledger().captureDecisions).toHaveLength(2);
				books(x.t, gross);
			});
		}

for (const first of [350, 650])
	for (const same of [false, true]) {
		it(`concurrent amendments, first ${first}, equal = ${same}`, async () => {
			const x = await scenario();
			expect((await x.decide(510)).status).toBe(200);
			const prior = x.ledger().captureDecisions?.at(-1)?.id;
			const second = same ? first : 1000 - first;
			const answers = await Promise.all([x.amend(first, prior), x.amend(second, prior)]);
			expect(answers.map((r) => r.status).sort()).toEqual(same ? [200, 200] : [200, 409]);
			expect(x.ledger().captureDecisions).toHaveLength(2);
			const winner = x.ledger().captureDecisions?.at(-1);
			expect(winner?.amends).toBe(prior);
			books(x.t, Number(winner?.capturedMinor));
		});
	}

for (const chosen of [0, 10000]) {
	it(`audit and replay an impossible capture reviewed at ${chosen}`, async () => {
		const x = await scenario(10001, 10002);
		// Rewritten in round 26 (engine important 5, design direction for y3): a rejection books only the
		// refund floor (0 here), never an amount the operator chooses. A positive gross capture from a
		// verified statement is a separate reasoned instruction: amend-capture, once the rejection stands.
		if (chosen) {
			const refused = await x.decide(chosen);
			expect([refused.status, refused.body.code]).toEqual([400, "INVALID_AMOUNT"]);
		}
		expect((await x.decide(0)).status).toBe(200);
		expect((await x.decide(0)).body.capture).toBe("unchanged");
		expect(x.ledger().captureDecisions).toHaveLength(1);
		expect(x.ledger().captureDecisions?.[0]).toMatchObject({
			rejectedEvidence: true,
			provenMinor: 10001,
			claimedMinor: 10002,
			refundFloorMinor: 0,
			ceilingMinor: 10000,
		});
		if (chosen) {
			const rejection = x.ledger().captureDecisions?.[0]?.id;
			expect((await x.amend(chosen, rejection)).status).toBe(200);
			expect((await x.amend(chosen, rejection)).body.capture).toBe("unchanged");
			expect(x.ledger().captureDecisions).toHaveLength(2);
			expect(x.ledger().captureDecisions?.[1]).toMatchObject({
				amends: rejection,
				reason: "Matched the settlement statement",
			});
			books(x.t, chosen);
		} else expect(x.t.callbacksOf("onCaptured")).toHaveLength(0);
	});
}

for (const refundFirst of [true, false])
	for (const proposed of [200, 450]) {
		it(`refund and amendment, refund first = ${refundFirst}, proposal = ${proposed}`, async () => {
			const x = await scenario();
			expect((await x.decide(510)).status).toBe(200);
			const prior = x.ledger().captureDecisions?.at(-1)?.id;
			x.t.gateway.refundMode = "succeeded";
			const refund = () =>
				admin(x.t, x.id, "refund", {
					merchantRefundId: "statement-01",
					totalAmount: { currency: "SAR", amount: "3.00" },
				});
			const amend = () => x.amend(proposed, prior);
			const first = await (refundFirst ? refund() : amend());
			expect(first.status).toBe(200);
			const second = await (refundFirst ? amend() : refund());
			if (proposed < 300) expect(second.status).toBeGreaterThanOrEqual(400);
			else expect(second.status).toBe(200);
			const gross = proposed < 300 && refundFirst ? 510 : proposed;
			const refunded = proposed < 300 && !refundFirst ? 0 : 300;
			books(x.t, gross);
			expect(x.t.orderRow().refundedAmountMinor).toBe(refunded);
			expect(x.t.callbacksOf("onRefunded")).toHaveLength(refunded ? 1 : 0);
		});
	}

for (const amendFirst of [true, false]) {
	it(`fresh unreviewed capture conflicts with an amendment, amendment first = ${amendFirst}`, async () => {
		const x = await scenario();
		expect((await x.decide(510)).status).toBe(200);
		const prior = x.ledger().captureDecisions?.at(-1)?.id;
		const read = async () => {
			vi.spyOn(x.p, "fetchOrder").mockRejectedValueOnce(split(x.capture, 250, 800));
			await admin(x.t, x.id, "reconcile");
		};
		if (amendFirst) {
			expect((await x.amend(650, prior)).status).toBe(200);
			await read();
		} else {
			await read();
			const stale = await x.amend(650, prior);
			expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
		}
		expect(x.ledger().discrepancy?.captures?.[x.capture]).toMatchObject({
			provenMinor: 250,
			claimedMinor: 800,
		});
		books(x.t, amendFirst ? 650 : 510);
	});
}

for (const receiptFirst of [false, true]) {
	it(`feasible report and audited rejection, feasible report first = ${receiptFirst}`, async () => {
		const x = await scenario(10001, 10002);
		if (receiptFirst) {
			// Changed in round 27 (engine blocker 2): the feasible 510 the read books joins the dispute's
			// observed values under a new generation, so the token the operator read before it is stale and
			// cannot reject it unseen. A rejection on the current generation names 510 among the values it
			// rejects.
			expect((await admin(x.t, x.id, "reconcile")).status).toBe(200);
			const stale = await x.decide(0);
			expect([stale.status, stale.body.code]).toEqual([409, "DECISION_STALE"]);
			expect(x.t.orderRow().capturedAmountMinor).toBe(510);
			const held = x.ledger().discrepancy?.captures?.[x.capture];
			expect(held?.observedMinor).toEqual([510, 10001, 10002]);
			const current = await admin(x.t, x.id, "resolve-capture", {
				captureId: x.capture,
				capturedAmount: { currency: "SAR", amount: "0.00" },
				generation: held?.generation,
			});
			expect(current.status).toBe(200);
			expect(x.ledger().captureDecisions?.at(-1)?.rejectedMinor).toEqual([510, 10001, 10002]);
		} else {
			expect((await x.decide(0)).status).toBe(200);
			expect((await admin(x.t, x.id, "reconcile")).status).toBe(200);
			const held = x.ledger().discrepancy?.captures?.[x.capture];
			expect(x.t.orderRow().capturedAmountMinor === 510 || held?.claimedMinor === 510).toBe(true);
		}
	});
}

for (const typed of [false, true]) {
	it(`stale read followed by persistent provider reports, typed = ${typed}`, async () => {
		const x = await scenario();
		expect((await x.decide(510)).status).toBe(200);
		const prior = x.ledger().captureDecisions?.at(-1)?.id;
		const arrived = deferred(),
			resume = deferred();
		vi.spyOn(x.p, "fetchOrder").mockImplementationOnce(async () => {
			arrived.resolve();
			await resume.promise;
			if (typed) throw split(x.capture);
			return x.t.gateway.snapshot(x.id);
		});
		const read = admin(x.t, x.id, "reconcile");
		await arrived.promise;
		try {
			expect((await x.amend(650, prior)).status).toBe(200);
		} finally {
			resume.resolve();
		}
		await read;
		if (typed) vi.spyOn(x.p, "fetchOrder").mockRejectedValue(split(x.capture));
		expect(x.ledger().incompleteRead).toBeDefined();
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			for (let retry = 0; retry < 3; retry++) {
				vi.setSystemTime(Date.now() + 301000);
				await admin(x.t, x.id, "reconcile");
			}
		} finally {
			vi.useRealTimers();
		}
		expect(Boolean(x.t.orderRow().nextReconcileAt)).toBe(typed);
		expect(Boolean(x.ledger().incompleteRead)).toBe(typed);
		expect(x.ledger().discrepancy).toBeUndefined();
		books(x.t, 650);
	});
}
