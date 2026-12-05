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

async function winner(t: Instance, id: string, decision: boolean) {
	const provider = providerOf(t);
	const capture = `pay_${id}`;
	vi.spyOn(provider, "fetchOrder").mockRejectedValueOnce(split(capture));
	await admin(t, id, "reconcile");
	const range = readLedger(String(t.orderRow().appliedOperations)).discrepancy?.captures?.[capture];
	expect(range?.claimedMinor).toBe(720);
	if (decision) {
		expect(
			(
				await admin(t, id, "resolve-capture", {
					captureId: capture,
					generation: range?.generation,
					capturedAmount: { currency: "SAR", amount: "5.10" },
				})
			).status,
		).toBe(200);
	} else {
		vi.spyOn(provider, "fetchOrder").mockResolvedValueOnce({
			...t.gateway.snapshot(id),
			corroboratedCaptures: [capture],
		});
		expect((await t.webhook({ type: "paid", orderId: id })).status).toBe(200);
	}
	return decision ? 510 : 410;
}

for (const recovery of [false, true])
	for (const hint of [false, true])
		for (const decide of [false, true]) {
			it(`checkout recovery=${recovery}, webhook reference=${hint}, operator wins=${decide}`, async () => {
				const t = await makeInstance(),
					p = providerOf(t);
				const read = deferred(),
					resume = deferred();
				const checkout = () => t.startCheckout({ orderReferenceId: "checkout-model" });
				const competingSnapshot = (id: string) => {
					t.gateway.pay(id, 410);
					const base = t.gateway.snapshot(id);
					return {
						...base,
						capturedAmountMinor: 930,
						operations: base.operations?.map((o) => ({ ...o, amountMinor: 930 })) ?? [],
					};
				};
				if (recovery) {
					t.gateway.createFailure = "lost";
					await checkout();
					t.gateway.createFailure = null;
					t.lapseClaim();
					vi.spyOn(p, "findCheckoutsByReference").mockImplementationOnce(async () => {
						const seen = competingSnapshot(t.gateway.last().providerOrderId);
						read.resolve();
						await resume.promise;
						return [seen];
					});
				} else {
					const create = p.createCheckout.bind(p);
					vi.spyOn(p, "createCheckout").mockImplementationOnce(async (...args) => {
						const result = await create(...args);
						const seen = competingSnapshot(result.providerOrderId);
						read.resolve();
						await resume.promise;
						return { ...result, order: seen };
					});
				}
				const pending = checkout(),
					id = await read.promise.then(() => t.gateway.last().providerOrderId);
				let amount: number;
				try {
					const base = t.gateway.snapshot(id);
					const reads = vi.spyOn(p, "fetchOrder");
					if (!hint)
						reads.mockResolvedValueOnce({
							...base,
							capturedAmountMinor: 830,
							operations: base.operations?.map((o) => ({ ...o, amountMinor: 830 })) ?? [],
						});
					const hook = await t.webhook({
						type: "paid",
						orderId: id,
						...(hint ? { orderReferenceId: "checkout-model" } : {}),
					});
					expect(hook.status).toBe(200);
					expect(reads).toHaveBeenCalledTimes(hint ? 1 : 2);
					books(t, 410);
					amount = await winner(t, id, decide);
				} finally {
					resume.resolve();
				}
				expect((await pending).status).toBe(200);
				expect(t.gateway.callsOf("createCheckout")).toHaveLength(1);
				books(t, amount);
				expect(
					readLedger(String(t.orderRow().appliedOperations)).discrepancy?.captures,
				).toBeUndefined();
			});
		}

for (const action of ["void", "cancel"])
	for (const decide of [false, true]) {
		it(`verified ${action} crosses ${decide ? "decision" : "confirmation"} then replays`, async () => {
			const t = await makeInstance(),
				p = providerOf(t);
			const id = String(
				(await t.startCheckout({ orderReferenceId: "command-model" })).body.providerOrderId,
			);
			t.gateway.pay(id, 410);
			if (action === "void") {
				await admin(t, id, "reconcile");
				vi.spyOn(p, "voidPayment").mockResolvedValue({
					providerOrderId: id,
					status: "voided",
					raw: {},
				});
			} else
				vi.spyOn(p, "cancelCheckout").mockResolvedValue({
					providerOrderId: id,
					status: "canceled",
					raw: {},
				});
			const read = deferred(),
				resume = deferred();
			const base = t.gateway.snapshot(id);
			vi.spyOn(p, "fetchOrder").mockImplementationOnce(async () => {
				read.resolve();
				await resume.promise;
				const operations = (base.operations ?? []).map((o) => ({ ...o, amountMinor: 930 }));
				if (action === "void")
					return {
						...base,
						status: "voided",
						capturedAmountMinor: 930,
						voidedAmountMinor: 150,
						operations: [
							...operations,
							{ kind: "voided", id: "v", currency: "SAR", amountMinor: 150 },
						],
					};
				return { ...base, capturedAmountMinor: 930, operations };
			});
			const command = admin(t, id, action);
			await read.promise;
			let amount: number;
			try {
				amount = await winner(t, id, decide);
			} finally {
				resume.resolve();
			}
			const first = await command;
			expect(first.status).toBe(200);
			expect((await admin(t, id, action)).status).toBe(200);
			books(t, amount);
			expect(t.orderRow().voidedAmountMinor).toBe(action === "void" ? 150 : 0);
		});
	}

for (const attached of [false, true])
	for (const reversed of [false, true])
		for (const replayBeforeDecision of [false, true]) {
			it(`rejected verification attached=${attached}, reversed=${reversed}, replay before decision=${replayBeforeDecision}`, async () => {
				const t = await makeInstance(),
					p = providerOf(t);
				const id = String(
					(await t.startCheckout({ orderReferenceId: "rejected-model" })).body.providerOrderId,
				);
				const cap = `pay_${id}`;
				t.gateway.pay(id, 930);
				const base = t.gateway.snapshot(id);
				vi.spyOn(p, "fetchRefund").mockImplementation(async (_, name) => {
					if (name === "split") throw split(cap);
					const refund = {
						kind: "refunded" as const,
						id: name,
						state: "succeeded" as const,
						currency: "SAR" as const,
						amountMinor: 900,
					};
					return {
						...refund,
						...(attached
							? {
									order: {
										...base,
										refundedAmountMinor: 900,
										operations: [...(base.operations ?? []), refund],
									},
								}
							: {}),
					};
				});
				const verify = () =>
					admin(t, id, "verify-refunds", { refundIds: reversed ? ["r", "split"] : ["split", "r"] });
				expect((await verify()).status).toBe(409);
				books(t, 410);
				if (replayBeforeDecision) expect((await verify()).status).toBe(409);
				const range = readLedger(String(t.orderRow().appliedOperations)).discrepancy?.captures?.[
					cap
				];
				expect(
					(
						await admin(t, id, "resolve-capture", {
							captureId: cap,
							generation: range?.generation,
							capturedAmount: { currency: "SAR", amount: "7.20" },
						})
					).status,
				).toBe(200);
				expect((await verify()).status).toBe(409);
				books(t, 720);
				expect(t.orderRow().refundedAmountMinor).toBe(0);
				expect(t.callbacksOf("onRefunded")).toHaveLength(0);
			});
		}

for (const nativeFirst of [false, true])
	for (const rotate of [false, true]) {
		it(`block-held extension native before growth=${nativeFirst}, rotate before submit=${rotate}`, async () => {
			const t = await makeInstance(),
				p = providerOf(t);
			const id = String(
				(await t.startCheckout({ orderReferenceId: "partial-model" })).body.providerOrderId,
			);
			t.gateway.pay(id, 200);
			await admin(t, id, "reconcile");
			const raise = async (amountMinor: number) => {
				vi.spyOn(p, "fetchOrder").mockRejectedValueOnce(
					new PaymentProviderError("fake", "retained pending claim", {
						discrepancy: true,
						evidence: [
							{
								source: "list",
								operation: {
									kind: "refunded",
									id: "r",
									currency: "SAR",
									state: "pending",
									amountMinor,
								},
							},
						],
					}),
				);
				await admin(t, id, "reconcile");
			};
			const resolve = (generation?: string) =>
				admin(t, id, "resolve-refund", {
					refundId: "r",
					generation,
					settledAmount: { currency: "SAR", amount: "0.25" },
				});
			await raise(125);
			expect((await resolve()).status).toBe(200);
			const receipt = {
				kind: "refunded" as const,
				id: "r",
				currency: "SAR" as const,
				state: "succeeded" as const,
				amountMinor: 25,
			};
			vi.spyOn(p, "fetchRefund").mockResolvedValue(receipt);
			const native = () => admin(t, id, "verify-refunds", { refundIds: ["r"] });
			if (nativeFirst) expect((await native()).status).toBe(200);
			await raise(400);
			if (!nativeFirst) expect((await native()).status).toBe(200);
			const stale = await resolve("old");
			expect(stale.body.code).toBe("DECISION_STALE");
			let token = (stale.body.scope as { generation: string }).generation;
			if (rotate) {
				await raise(400);
				const changed = await resolve(token);
				expect(changed.body.code).toBe("DECISION_STALE");
				token = (changed.body.scope as { generation: string }).generation;
			}
			expect((await resolve(token)).status).toBe(200);
			const base = t.gateway.snapshot(id);
			vi.spyOn(p, "fetchOrder").mockResolvedValue({
				...base,
				refundedAmountMinor: 25,
				operations: [...(base.operations ?? []), receipt],
			});
			expect((await admin(t, id, "reconcile")).status).toBe(200);
			expect((await resolve(token)).body.refund).toBe("unchanged");
			const ledger = readLedger(String(t.orderRow().appliedOperations));
			expect(ledger.discrepancy).toBeUndefined();
			expect(ledger.refundDecisions).toHaveLength(2);
			expect([
				t.orderRow().refundedAmountMinor,
				t.orderRow().pendingRefundAmountMinor,
				t.callbacksOf("onRefunded").length,
			]).toEqual([25, 0, 1]);
		});
	}
