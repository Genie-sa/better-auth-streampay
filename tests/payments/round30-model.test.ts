/**
 * Round 30 (engine review): endpoint schedules for the round-29 ownership model, extending the
 * cumulative 302 schedules through round 29 (`round29-model.test.ts`) by 40.
 *
 * Families (each schedule starts an independent order after a lost refund reply):
 * - O: `resolve-refund-owner` (no owner) races a read or sweep that confirms the command's key (4).
 * - S: naming every part of a split races the parts' receipts: the failed part fails with 0 or with its
 *   own amount, the paid part becomes visible before or after the failure, and either the name or the
 *   read commits first, through reconcile or the sweep (16).
 * - D: reissue after disown with a late confirmation of the disowned ID, before or after the reissue (4).
 * - R: the same reissue answered by its own direct reply or by a found lookup naming the disowned ID (4).
 * - X: opposite ownership decisions race (2).
 * - A: an ownership decision for the command races a read that confirms its key (4).
 * - B: naming a refund races a read that confirms another request's key on it (4).
 * - C: a disowning release races an ownership decision for the command (2).
 */
import { expect, it, vi } from "vitest";
import type { PaymentMoneyOperation } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { readLedger } from "../../src/payments/plugins/ledger";
import { deferred, FakeGateway, fakeProvider, makeInstance } from "./_harness";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });
const FOREIGN_KEY = "gccp-foreign-request-key-from-another-system";

async function order() {
	const gateway = new FakeGateway();
	const p = fakeProvider("fake", gateway, { capabilities: { refundsCarryRequestKey: true } });
	const t = await makeInstance({ gateway, providers: { fake: p } });
	const id = String((await t.startCheckout({ orderReferenceId: "schedule" })).body.providerOrderId);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	const journal = () => readCommands(String(t.orderRow().moneyCommands));
	const command = () => journal()[0];
	const read = (path: string) =>
		path === "refresh"
			? t.http("GET", `/gcc-payments/orders/${id}?refresh=true`, { headers: t.user })
			: post("reconcile");
	gateway.pay(id, 900);
	expect((await post("reconcile")).status).toBe(200);
	return { t, p, gateway, id, ledger, post, journal, command, read };
}

async function lost() {
	const x = await order();
	x.gateway.refundMode = "lost";
	expect((await x.post("refund", { merchantRefundId: "lost", totalAmount: sar(400) })).status).toBe(
		409,
	);
	const request = x.gateway.callsOf("refund")[0]?.args[1] as { idempotencyKey: string };
	const key = request.idempotencyKey;
	const op = x.gateway.order(x.id).operations.find((o) => o.kind === "refunded");
	if (!op) throw Error("refund missing");
	op.requestKey = key;
	op.requestKeyAttribution = "observed";
	const lookup = vi
		.spyOn(x.p, "findRefund")
		.mockResolvedValue({ status: "inconclusive", reason: "scan incomplete" });
	const owner = (refundIds: string[], commandId: string | null | undefined) =>
		x.post("resolve-refund-owner", { refundIds, commandId, reason: "Provider dashboard" });
	return { ...x, key, op, lookup, owner };
}

type Scenario = Awaited<ReturnType<typeof lost>>;
type Path = "reconcile" | "sweep";

async function evidence(x: Scenario, path: Path) {
	if (path === "sweep") {
		x.t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
		x.t.ageCommands();
		await x.t.sweep();
	} else expect((await x.read(path)).status).toBe(200);
}

/** Suspends the first guarded update after its reads, lets the other writer commit, then retries. */
async function interleave<T>(x: Scenario, first: () => Promise<T>, second: () => Promise<void>) {
	const adapter = (await x.t.context()).context.adapter;
	const increment = adapter.incrementOne.bind(adapter);
	const entered = deferred();
	const resume = deferred();
	let missed = false;
	const guard = vi.spyOn(adapter, "incrementOne").mockImplementationOnce(async (args) => {
		entered.resolve();
		await resume.promise;
		const updated = await increment(args);
		missed = !updated;
		return updated;
	});
	const active = first();
	try {
		await entered.promise;
		await second();
	} finally {
		resume.resolve();
		guard.mockRestore();
	}
	const result = await active;
	expect(missed).toBe(true);
	return result;
}

/** Money invariants every schedule ends with: the live native refunds booked once, one callback each. */
function booked(x: Scenario, amountMinor: number, callbacks: number) {
	expect(x.t.orderRow().refundedAmountMinor).toBe(amountMinor);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(callbacks);
}

const PATHS = ["reconcile", "sweep"] as const;

// Family O (4): an operator decides the refund belongs to no command while a read confirms the key.
for (const path of PATHS) {
	for (const winner of ["decision", "confirmation"] as const) {
		it(`O: no-owner decision vs ${path}, ${winner} commits first`, async () => {
			const x = await lost();
			await x.read("reconcile");
			x.t.ageCommands();
			const decide = () => x.owner([x.op.id], null);
			x.op.requestKeyAttribution = "confirmed";
			if (winner === "confirmation") {
				const result = await interleave(x, decide, () => evidence(x, path));
				// The confirmed key completed the command first: its result now names the refund.
				expect(result.status).toBe(409);
				expect(x.command()?.state).toBe("completed");
				expect(x.ledger().refundOwnership).toBeUndefined();
			} else {
				await interleave(
					x,
					() => evidence(x, path),
					async () => {
						expect((await decide()).status).toBe(200);
					},
				);
				expect(x.command()?.state).toBe("pending");
				expect(x.ledger().refundOwnership).toHaveLength(1);
				expect(
					(await x.post("resolve-command", { commandId: x.command()?.id, outcome: "not_applied" }))
						.status,
				).toBe(200);
			}
			booked(x, 400, 1);
		});
	}
}

// Family S (16): naming both parts of a split races the parts' receipts.
for (const path of PATHS) {
	for (const failedAmount of [0, 280]) {
		for (const receipts of ["failed part first", "paid part first"] as const) {
			for (const winner of ["name", "read"] as const) {
				it(`S: split name vs ${path}, failure of ${failedAmount}, ${receipts}, ${winner} commits first`, async () => {
					const x = await lost();
					x.op.amountMinor = 280;
					x.op.state = "pending";
					x.op.requestKeyAttribution = "confirmed";
					await x.read("reconcile");
					x.t.ageCommands();
					expect(x.command()?.state).toBe("pending");
					const paid: PaymentMoneyOperation = {
						...x.op,
						id: "late-part",
						state: "succeeded",
						amountMinor: 120,
					};
					const name = () =>
						x.post("resolve-command", {
							commandId: x.command()?.id,
							outcome: "applied",
							refundIds: [x.op.id, paid.id],
						});
					// The provider's side before the race.
					if (receipts === "paid part first") x.gateway.order(x.id).operations.push(paid);
					x.op.state = "failed";
					x.op.amountMinor = failedAmount;
					let named = 0;
					if (winner === "name")
						await interleave(
							x,
							() => evidence(x, path),
							async () => {
								named = (await name()).status;
							},
						);
					else named = (await interleave(x, name, () => evidence(x, path))).status;
					expect(named).toBeLessThan(500);
					if (receipts === "failed part first") x.gateway.order(x.id).operations.push(paid);
					await x.read("reconcile");
					await x.read("reconcile");
					booked(x, 120, 1);
					// The request moved 120: its saved result says so once both receipts are recorded.
					expect(x.command()).toMatchObject({
						state: "completed",
						result: { state: "succeeded", amountMinor: 120 },
					});
					expect(x.command()).not.toHaveProperty("awaiting");
				});
			}
		}
	}
}

// Family D (4): reissue after disown; a later read confirms the key on the disowned ID.
for (const path of PATHS) {
	for (const confirmBeforeSend of [false, true]) {
		it(`D: late confirmation via ${path}, before reissue = ${confirmBeforeSend}`, async () => {
			const x = await lost();
			await x.read("reconcile");
			x.t.ageCommands();
			expect(
				(
					await x.post("resolve-command", {
						commandId: x.command()?.id,
						outcome: "not_applied",
						disownRefundIds: [x.op.id],
					})
				).status,
			).toBe(200);
			const confirm = async () => {
				x.op.requestKeyAttribution = "confirmed";
				await evidence(x, path);
			};
			if (confirmBeforeSend) await confirm();
			x.gateway.refundMode = "dropped";
			const next = await x.post("refund", { merchantRefundId: "lost", totalAmount: sar(400) });
			expect(next.status).toBe(409);
			x.t.ageCommands();
			if (!confirmBeforeSend) await confirm();
			await x.read("reconcile");
			expect(x.journal()[1]?.state).toBe("pending");
			expect((await x.owner([x.op.id], String(next.body.commandId))).status).toBe(200);
			expect(x.journal()[1]?.state).toBe("completed");
			booked(x, 400, 1);
		});
	}
}

// Family R (4): the reissue's own answer (a direct reply, or a found lookup) names the disowned ID.
for (const path of PATHS) {
	for (const via of ["reply", "lookup"] as const) {
		it(`R: reissue answered through its ${via} with the disowned refund, follow-up via ${path}`, async () => {
			const x = await lost();
			await x.read("reconcile");
			x.t.ageCommands();
			expect(
				(
					await x.post("resolve-command", {
						commandId: x.command()?.id,
						outcome: "not_applied",
						disownRefundIds: [x.op.id],
					})
				).status,
			).toBe(200);
			const own = { ...x.op, requestKeyAttribution: "confirmed" as const };
			if (via === "reply")
				vi.spyOn(x.p, "refund").mockResolvedValueOnce({
					refundId: x.op.id,
					providerOrderId: x.id,
					amountMinor: 400,
					state: "succeeded",
					raw: {},
				});
			else {
				x.gateway.refundMode = "dropped";
				x.lookup.mockResolvedValue({ status: "found", operation: own });
			}
			const body = { merchantRefundId: "lost", totalAmount: sar(400) };
			const next = await x.post("refund", body);
			expect(next.status).toBe(409);
			x.t.ageCommands();
			if (via === "lookup") expect((await x.post("refund", body)).status).toBeLessThan(500);
			await evidence(x, path);
			// The disowned refund predates this dispatch: only an operator assigns it.
			expect(x.journal()[1]?.state).toBe("pending");
			booked(x, 400, 1);
			expect((await x.owner([x.op.id], x.journal()[1]?.id)).status).toBe(200);
			expect(x.journal()[1]).toMatchObject({ state: "completed", result: { refundId: x.op.id } });
			booked(x, 400, 1);
		});
	}
}

// Family X (2): opposite ownership decisions race.
for (const first of ["none", "command"] as const) {
	it(`X: opposite owner decisions race, ${first} commits first`, async () => {
		const x = await lost();
		await x.read("reconcile");
		// Added in the round-30 fix (important 3): a decision for a pending command now waits out its
		// dispatch's in-flight grace like resolve-command, so the schedule ages the command first, as the
		// other families do. The race between the two decisions is unchanged.
		x.t.ageCommands();
		const decide = (own: boolean) => x.owner([x.op.id], own ? x.command()?.id : null);
		const late = await interleave(
			x,
			() => decide(first === "none"),
			async () => {
				expect((await decide(first === "command")).status).toBe(200);
			},
		);
		// No owner, then the command: the second decision completes it. The command first: it completed,
		// and its result is the operator's earlier word, which a no-owner decision cannot override.
		expect(late.status).toBe(first === "none" ? 200 : 409);
		expect(x.command()?.state).toBe("completed");
		expect(x.ledger().refundOwnership).toHaveLength(first === "none" ? 2 : 1);
		booked(x, 400, 1);
	});
}

// Family A (4): an ownership decision for the command races a read that confirms its key.
for (const path of PATHS) {
	for (const winner of ["decision", "confirmation"] as const) {
		it(`A: owner decision for the command vs ${path}, ${winner} commits first`, async () => {
			const x = await lost();
			await x.read("reconcile");
			x.t.ageCommands();
			const commandId = x.command()?.id;
			x.op.requestKeyAttribution = "confirmed";
			if (winner === "confirmation") {
				const result = await interleave(
					x,
					() => x.owner([x.op.id], commandId),
					() => evidence(x, path),
				);
				expect(result.status).toBe(200);
			} else
				await interleave(
					x,
					() => evidence(x, path),
					async () => {
						expect((await x.owner([x.op.id], commandId)).status).toBe(200);
					},
				);
			expect(x.command()).toMatchObject({
				state: "completed",
				result: { refundId: x.op.id, amountMinor: 400, state: "succeeded" },
			});
			booked(x, 400, 1);
		});
	}
}

// Family B (4): naming the refund races a read that confirms another request's key on it.
for (const path of PATHS) {
	for (const winner of ["name", "competing read"] as const) {
		it(`B: naming vs a competing confirmed key via ${path}, ${winner} commits first`, async () => {
			const x = await lost();
			await x.read("reconcile");
			x.t.ageCommands();
			const commandId = x.command()?.id;
			const name = () =>
				x.post("resolve-command", { commandId, outcome: "applied", refundId: x.op.id });
			x.op.requestKey = FOREIGN_KEY;
			x.op.requestKeyAttribution = "confirmed";
			if (winner === "name")
				await interleave(
					x,
					() => evidence(x, path),
					async () => {
						expect((await name()).status).toBe(200);
					},
				);
			else {
				const named = await interleave(x, name, () => evidence(x, path));
				// The provider now names another request: only an explicit, audited decision assigns it.
				expect(named.status).toBe(409);
				const decided = await x.owner([x.op.id], commandId);
				expect(decided.status).toBe(200);
				expect(decided.body.overruledKeys).toEqual([FOREIGN_KEY]);
				expect(x.ledger().refundOwnership).toHaveLength(1);
			}
			expect(x.command()).toMatchObject({ state: "completed", result: { refundId: x.op.id } });
			expect(x.command()).not.toHaveProperty("awaiting");
			booked(x, 400, 1);
		});
	}
}

// Family C (2): a disowning release races an ownership decision for the command.
for (const winner of ["release", "decision"] as const) {
	it(`C: disown vs owner decision, ${winner} commits first`, async () => {
		const x = await lost();
		await x.read("reconcile");
		x.t.ageCommands();
		const commandId = x.command()?.id;
		const release = () =>
			x.post("resolve-command", {
				commandId,
				outcome: "not_applied",
				disownRefundIds: [x.op.id],
			});
		const decide = () => x.owner([x.op.id], commandId);
		if (winner === "release") {
			const late = await interleave(x, decide, async () => {
				expect((await release()).status).toBe(200);
			});
			expect(late.status).toBe(409);
			expect(x.command()?.state).toBe("released");
			expect(x.ledger().refundOwnership).toBeUndefined();
		} else {
			const late = await interleave(x, release, async () => {
				expect((await decide()).status).toBe(200);
			});
			expect(late.status).toBe(409);
			expect(x.command()).toMatchObject({ state: "completed", result: { refundId: x.op.id } });
		}
		booked(x, 400, 1);
	});
}
