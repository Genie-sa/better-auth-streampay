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

import { readCommands } from "../../src/payments/plugins/journals";
import type { OrderRecord } from "../../src/payments/plugins/order";
import { refundableMinor } from "../../src/payments/plugins/order";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });

// Vary when the clean report arrives relative to corrections to a rejected booking.
for (const peak of [0, 800])
	for (const fresh of [101, 810])
		for (const path of ["webhook", "reconcile"]) {
			it(`rejected capture, peak ${peak}, new report ${fresh} by ${path}`, async () => {
				const x = await scenario(10001, 10002);
				expect((await x.decide(0)).status).toBe(200);
				if (peak)
					for (const amount of [peak, 100])
						expect((await x.amend(amount, x.ledger().captureDecisions?.at(-1)?.id)).status).toBe(
							200,
						);
				x.t.gateway.order(x.id).operations = [];
				x.t.gateway.pay(x.id, fresh);
				if (path === "webhook") await x.t.webhook({ type: "paid", orderId: x.id });
				else await admin(x.t, x.id, "reconcile");
				expect(
					x.t.orderRow().capturedAmountMinor === fresh ||
						x.ledger().discrepancy?.captures?.[x.capture]?.claimedMinor === fresh,
				).toBe(true);
			});
		}

for (const refund of [0, 110])
	for (const voidFirst of [false, true])
		for (const bottom of [210, 410]) {
			it(`restore voided capture, refund ${refund}, void first ${voidFirst}, bottom ${bottom}`, async () => {
				const x = await scenario();
				expect((await x.decide(510)).status).toBe(200);
				if (refund)
					expect(
						(await admin(x.t, x.id, "refund", { merchantRefundId: "r", totalAmount: sar(refund) }))
							.status,
					).toBe(200);
				const reverse = async () => {
					x.t.gateway.voidPayment(x.id);
					expect((await admin(x.t, x.id, "reconcile")).status).toBe(200);
				};
				if (voidFirst) await reverse();
				expect((await x.amend(bottom, x.ledger().captureDecisions?.at(-1)?.id)).status).toBe(200);
				if (!voidFirst) await reverse();
				expect((await x.amend(510, x.ledger().captureDecisions?.at(-1)?.id)).status).toBe(200);
				books(x.t, 510);
				expect(x.t.orderRow().refundedAmountMinor).toBe(refund);
				expect(x.t.orderRow().voidedAmountMinor).toBe(510 - refund);
				const amounts = x.t
					.callbacksOf("onVoided")
					.map((c) => (c.ctx as { event: { amountMinor: number } }).event.amountMinor);
				expect(amounts.reduce((a, b) => a + b, 0)).toBe(510 - refund);
			});
		}

for (const settled of [200, 400])
	for (const maximum of [190, 350])
		for (const repeat of [false, true]) {
			it(`settled floor ${settled}, upper claim ${maximum}, replay ${repeat}`, async () => {
				const x = await scenario();
				expect((await x.decide(510)).status).toBe(200);
				await admin(x.t, x.id, "refund", { merchantRefundId: "r", totalAmount: sar(settled) });
				const conflict = async () => {
					vi.spyOn(x.p, "fetchOrder").mockRejectedValueOnce(split(x.capture, 10, maximum));
					await admin(x.t, x.id, "reconcile");
				};
				await conflict();
				const decide = () =>
					admin(x.t, x.id, "resolve-capture", {
						captureId: x.capture,
						generation: x.ledger().discrepancy?.captures?.[x.capture]?.generation,
						capturedAmount: sar(settled),
					});
				expect((await decide()).status).toBe(200);
				if (repeat) await conflict();
				books(x.t, settled);
				expect(x.ledger().discrepancy?.captures?.[x.capture]).toBeUndefined();
				expect(x.t.orderRow().refundedAmountMinor).toBe(settled);
			});
		}

for (const other of [4000, 6500, 10001])
	for (const reverse of [true, false])
		for (const repeat of [true, false]) {
			it(`two minima 5000 and ${other}, reverse ${reverse}, repeat ${repeat}`, async () => {
				const t = await makeInstance();
				const id = String(
					(await t.startCheckout({ orderReferenceId: "two" })).body.providerOrderId,
				);
				const captures = [
					...split("first", 5000, 5100).captures,
					...split("second", other, other + 10).captures,
				];
				if (reverse) captures.reverse();
				for (let i = 0; i < (repeat ? 2 : 1); i++) {
					vi.spyOn(providerOf(t), "fetchOrder").mockRejectedValueOnce(
						new PaymentProviderError("fake", "disagreement", { captures }),
					);
					await admin(t, id, "reconcile");
				}
				const expected = other === 4000 ? 9000 : other === 6500 ? 0 : 5000;
				if (expected) expect(t.orderRow().capturedAmountMinor).toBe(expected);
				else {
					expect(t.orderRow().capturedAmountMinor).toBe(0);
					expect(t.callbacksOf("onCaptured")).toHaveLength(0);
				}
				const decide = async (captureId: string, amount: number) => {
					const range = readLedger(String(t.orderRow().appliedOperations)).discrepancy?.captures?.[
						captureId
					];
					expect(
						(
							await admin(t, id, "resolve-capture", {
								captureId,
								generation: range?.generation,
								capturedAmount: sar(amount),
							})
						).status,
					).toBe(200);
				};
				await decide("first", 5000);
				await decide("second", other === 4000 ? other : 0);
				books(t, other === 4000 ? 9000 : 5000);
			});
		}

for (const inline of ["found", "timeout", "typed"])
	for (const sweepFirst of [false, true]) {
		it(`thrown reply inline ${inline}, sweep wins ${sweepFirst}`, async () => {
			const t = await makeInstance();
			const id = String(
				(await t.startCheckout({ orderReferenceId: "throw" })).body.providerOrderId,
			);
			t.gateway.pay(id, 500);
			await admin(t, id, "reconcile");
			const p = providerOf(t);
			const refund = {
				kind: "refunded" as const,
				state: "succeeded" as const,
				id: "native-r",
				currency: "SAR" as const,
				amountMinor: 100,
			};
			const sent = vi.spyOn(p, "refund").mockImplementationOnce(async () => {
				t.gateway.order(id).operations.push(refund);
				throw new PaymentProviderError("fake", "lost reply, conflicting capture", {
					order: t.gateway.snapshot(id),
					captures: split(`pay_${id}`, 300, 500).captures,
				});
			});
			const entered = deferred(),
				resume = deferred();
			vi.spyOn(p, "findRefund")
				.mockImplementationOnce(async (_id, request) => {
					entered.resolve();
					await resume.promise;
					if (inline === "typed")
						throw new PaymentProviderError("fake", "contradictory receipt", { discrepancy: true });
					if (inline === "timeout") throw Error("lookup timed out");
					return { status: "found", operation: { ...refund, requestKey: request.idempotencyKey } };
				})
				.mockImplementation(async (_id, request) => ({
					status: "found",
					operation: { ...refund, requestKey: request.idempotencyKey },
				}));
			const answer = admin(t, id, "refund", { merchantRefundId: "lost", totalAmount: sar(100) });
			await entered.promise;
			try {
				const row = t.orderRow();
				expect(row.refundedAmountMinor).toBe(100);
				const view = await t.http("GET", `/gcc-payments/admin/orders/${id}`, {
					headers: t.adminHeaders,
				});
				const block = view.body.discrepancy as {
					captures: Record<string, { refundFloorMinor: number }>;
				};
				expect(block.captures[`pay_${id}`]?.refundFloorMinor).toBe(200);
				expect(refundableMinor(row as unknown as OrderRecord)).toBe(100);
				if (sweepFirst) {
					vi.useFakeTimers({ toFake: ["Date"] });
					vi.setSystemTime(Date.now() + 24 * 3600_000);
					const pass = await t.sweep();
					expect(pass.commands.settled, JSON.stringify(pass)).toBe(1);
				}
			} finally {
				resume.resolve();
				vi.useRealTimers();
			}
			const response = await answer;
			expect(sent).toHaveBeenCalledTimes(1);
			const completed = sweepFirst || inline === "found";
			expect(
				readCommands(String(t.orderRow().moneyCommands))[0]?.state,
				String(response.body.message),
			).toBe(completed ? "completed" : "pending");
			expect(t.orderRow().refundedAmountMinor).toBe(100);
			await t.sweep();
			expect(t.callbacksOf("onRefunded")).toHaveLength(1);
			expect(response.status).toBe(completed ? 200 : 409);
		});
	}
