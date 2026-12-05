/**
 * Round 31 (engine review of gcc-r33): endpoint schedules for the round-30 fix, extending the
 * cumulative 342 schedules through round 30 (`round30-model.test.ts`). Ported from the reviewer's
 * file; all 160 pass after the round-31 fix (one RL expectation rewritten, marked below).
 *
 * Every schedule starts an independent order with a 3000 capture and a 400 refund whose dispatch was
 * lost (or, in family L, is still in flight), on a provider that takes several refunds.
 *
 * - RR: the read that reopens a command saved as failed (its paid split part becomes visible) races an
 *   operator decision or a merchant retry, through reconcile or the sweep, either one committing first.
 * - RL: the command's own late reply (naming the failed leg) lands before, between or after the reads
 *   that save the command as failed and reopen it, or after an operator closed the reopened split.
 * - FR: `not_applied` on a hold whose named refund is recorded failed races a read that records a late
 *   live refund (the key confirmed, only observed, or absent), either one committing first.
 * - SP: a split of a failed part and a paid 120 part arrives in every order: the failed part reports 0
 *   or its own 280, seen pending at 280 first or not; the parts carry the key confirmed or no key; the
 *   operator closes it by naming both parts, assigning both in one call, or assigning the failed part
 *   first and the paid part in a second call.
 *
 * Every schedule ends with the money invariants (the live native refunds booked once, one callback
 * each, no second dispatch) and, where the command is terminal, its saved result and a merchant retry
 * agreeing with the books.
 */
import { expect, it, vi } from "vitest";
import type { PaymentMoneyOperation, PaymentRefundResult } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { deferred, FakeGateway, fakeProvider, makeInstance } from "./_harness";

const sar = (n: number) => ({ currency: "SAR", amount: (n / 100).toFixed(2) });

type KeyKind = "confirmed" | "observed" | "none";
type Path = "reconcile" | "sweep";
const PATHS = ["reconcile", "sweep"] as const;

async function order(options: { hold?: boolean } = {}) {
	const gateway = new FakeGateway();
	const p = fakeProvider("fake", gateway, {
		capabilities: { multipleRefunds: true, refundsCarryRequestKey: false },
	});
	const t = await makeInstance({ gateway, providers: { fake: p } });
	const id = String((await t.startCheckout({ orderReferenceId: "schedule" })).body.providerOrderId);
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	gateway.pay(id, 3000);
	expect((await post("reconcile")).status).toBe(200);
	vi.spyOn(p, "findRefund").mockResolvedValue({
		status: "inconclusive",
		reason: "scan incomplete",
	});
	const entered = deferred();
	const release = deferred();
	let reply: (key: string) => PaymentRefundResult = () => {
		throw new Error("socket hang up");
	};
	let sending: ReturnType<typeof post> | undefined;
	const body = { merchantRefundId: "split", totalAmount: sar(400) };
	if (options.hold) {
		vi.spyOn(p, "refund").mockImplementationOnce(async (_providerOrderId, args) => {
			entered.resolve();
			await release.promise;
			return reply(args.idempotencyKey);
		});
		sending = post("refund", body);
		await entered.promise;
	} else {
		gateway.refundMode = "dropped";
		expect((await post("refund", body)).status).toBe(409);
	}
	const journal = () => readCommands(String(t.orderRow().moneyCommands));
	const first = journal()[0];
	if (first?.state !== "pending" || !first.requestKey) throw new Error("missing command");
	const commandId = first.id;
	const key = first.requestKey;
	if (!options.hold) t.ageCommands();
	const command = () => journal()[0];
	const receipt = (
		refundId: string,
		amountMinor: number,
		state: NonNullable<PaymentMoneyOperation["state"]>,
		keyed: KeyKind = "confirmed",
	) => {
		const op: PaymentMoneyOperation = {
			id: refundId,
			kind: "refunded",
			currency: "SAR",
			state,
			amountMinor,
			...(keyed !== "none" ? { requestKey: key } : {}),
			...(keyed === "observed" ? { requestKeyAttribution: "observed" as const } : {}),
		};
		gateway.order(id).operations.push(op);
		return op;
	};
	const name = (refundIds: string[]) =>
		post("resolve-command", { commandId, outcome: "applied", refundIds });
	const assign = (refundIds: string[], owner: string | null = commandId) =>
		post("resolve-refund-owner", { commandId: owner, reason: "Provider dashboard", refundIds });
	const notApplied = () => post("resolve-command", { commandId, outcome: "not_applied" });
	const retry = () => post("refund", body);
	const read = async (path: Path) => {
		if (path === "sweep") {
			t.orderRow().nextReconcileAt = new Date(Date.now() - 1000);
			await t.sweep();
		} else expect((await post("reconcile")).status).toBe(200);
	};
	const dispatches = () => gateway.callsOf("refund").length + (options.hold ? 1 : 0);
	return {
		t,
		p,
		gateway,
		id,
		post,
		journal,
		command,
		commandId,
		key,
		receipt,
		name,
		assign,
		notApplied,
		retry,
		read,
		dispatches,
		setReply(next: (key: string) => PaymentRefundResult) {
			reply = next;
		},
		releaseReply() {
			release.resolve();
			if (!sending) throw new Error("no dispatch in flight");
			return sending;
		},
	};
}

type Scenario = Awaited<ReturnType<typeof order>>;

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

/** Money invariants: the live native refunds booked once, one callback each, no second dispatch. */
function booked(x: Scenario, amountMinor: number, callbacks: number, dispatches = 1) {
	expect(x.t.orderRow().refundedAmountMinor).toBe(amountMinor);
	expect(x.t.callbacksOf("onRefunded")).toHaveLength(callbacks);
	expect(x.dispatches()).toBe(dispatches);
}

/** A terminal command whose saved result, and a merchant retry, state what the books say. */
async function agrees(x: Scenario, expected: { state: string; amountMinor: number }) {
	const entry = x.command();
	expect(entry?.state).toBe("completed");
	expect(entry).not.toHaveProperty("awaiting");
	expect(entry).toMatchObject({ result: expected });
	const replay = await x.retry();
	expect(replay.status).toBe(200);
	expect(replay.body).toMatchObject(expected);
}

/** The failed leg, seen processing at 280, then failing and reporting 0: the command is saved failed. */
async function savedFailed(x: Scenario, path: Path = "reconcile") {
	const leg = x.receipt("failed-leg", 280, "pending");
	await x.read(path);
	leg.state = "failed";
	leg.amountMinor = 0;
	await x.read(path);
	expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
	return leg;
}

// ---------------------------------------------------------------------------------------------
// Family RR (20): the reopening read races decisions and merchant retries.

const RR_ACTIONS = ["name both", "retry", "not_applied", "assign failed", "no-owner paid"] as const;
for (const path of PATHS) {
	for (const action of RR_ACTIONS) {
		for (const winner of ["read", "action"] as const) {
			it(`RR: reopening ${path} vs ${action}, ${winner} commits first`, async () => {
				const x = await order();
				await savedFailed(x);
				x.receipt("paid-leg", 120, "succeeded");
				const reopen = () => x.read(path);
				let status = 0;
				let replayed: unknown;
				const act = async () => {
					if (action === "name both") status = (await x.name(["failed-leg", "paid-leg"])).status;
					else if (action === "retry") {
						const answer = await x.retry();
						status = answer.status;
						replayed = answer.body.state;
					} else if (action === "not_applied") status = (await x.notApplied()).status;
					else if (action === "assign failed") status = (await x.assign(["failed-leg"])).status;
					else status = (await x.assign(["paid-leg"], null)).status;
				};
				const writes = action === "name both" || action === "assign failed";
				if (writes && winner === "action")
					await interleave(x, reopen, async () => {
						await act();
					});
				else if (writes)
					await interleave(
						x,
						async () => {
							await act();
						},
						reopen,
					);
				else if (winner === "action") {
					await act();
					await reopen();
				} else {
					await reopen();
					await act();
				}
				await x.read("reconcile");
				booked(x, 120, 1);
				if (action === "name both") {
					expect(status).toBe(200);
					await agrees(x, { state: "succeeded", amountMinor: 120 });
				} else if (action === "retry") {
					// The retry replays what the journal said when it committed: failed before the reopen,
					// pending after it, never a re-send.
					expect(status).toBe(200);
					expect(replayed).toBe(winner === "action" ? "failed" : "pending");
					expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
				} else if (action === "not_applied") {
					expect(status).toBe(409);
					expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
				} else if (action === "assign failed") {
					expect(status).toBe(200);
					expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
					// The operator then assigns the paid part too: the split closes at 120.
					expect((await x.assign(["paid-leg"])).status).toBe(200);
					await agrees(x, { state: "succeeded", amountMinor: 120 });
				} else {
					// Before the read the paid part is not recorded, so the decision answers 409; the operator
					// decides again once it is. Either way the command fails again and 120 stays booked.
					expect(status).toBe(winner === "action" ? 409 : 200);
					if (winner === "action") expect((await x.assign(["paid-leg"], null)).status).toBe(200);
					await agrees(x, { state: "failed", amountMinor: 400 });
				}
				booked(x, 120, 1);
			});
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Family RL (8): the command's own late reply lands around the reads that save and reopen it.

const failedLegReply = (x: Scenario) => (key: string) =>
	({
		providerOrderId: x.id,
		refundId: "failed-leg",
		state: "failed",
		amountMinor: 0,
		operations: [
			{
				id: "failed-leg",
				kind: "refunded",
				currency: "SAR",
				state: "failed",
				amountMinor: 0,
				requestKey: key,
			},
		],
		raw: {},
	}) satisfies PaymentRefundResult;

for (const path of PATHS) {
	for (const when of ["first", "after failure", "after reopen", "after naming"] as const) {
		it(`RL: late reply ${when}, reads via ${path}`, async () => {
			const x = await order({ hold: true });
			x.setReply(failedLegReply(x));
			const leg = x.receipt("failed-leg", 280, "pending");
			await x.read(path);
			leg.state = "failed";
			leg.amountMinor = 0;
			let answered: unknown;
			if (when === "first") answered = (await x.releaseReply()).body.state;
			await x.read(path);
			expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
			if (when === "after failure") answered = (await x.releaseReply()).body.state;
			x.receipt("paid-leg", 120, "succeeded");
			await x.read(path);
			expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
			if (when === "after reopen") answered = (await x.releaseReply()).body.state;
			if (when === "after naming") {
				// Round 31 fix (rewritten expectation): the reopened hold keeps the dispatch fields of the
				// read that saved the command during its dispatch, so the operator's decision answers 409
				// until the in-flight grace passes; then it is accepted, before the late reply lands.
				expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(409);
				x.t.ageCommands();
				expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
				await x.releaseReply();
				booked(x, 120, 1);
				await agrees(x, { state: "succeeded", amountMinor: 120 });
				return;
			}
			booked(x, 120, 1);
			// A reply that lands before the reopen answers with the failure it reported; one that lands
			// after it must not contradict the reopened hold.
			if (when === "after reopen") expect(answered).toBe("pending");
			else expect(answered).toBe("failed");
			expect(x.command()).toMatchObject({
				awaiting: { reopened: true, amountMinor: 400 },
				result: { state: "pending" },
			});
			expect((await x.retry()).body).toMatchObject({ state: "pending" });
		});
	}
}

// ---------------------------------------------------------------------------------------------
// Family FR (12): releasing an all-failed hold races a late live refund.

for (const path of PATHS) {
	for (const carrier of ["confirmed", "observed", "none"] as const) {
		for (const winner of ["release", "read"] as const) {
			it(`FR: all-failed release vs late ${carrier}-key live refund via ${path}, ${winner} commits first`, async () => {
				const x = await order();
				expect((await x.name(["dash-1"])).status).toBe(200);
				x.receipt("dash-1", 0, "failed", "none");
				await x.read("reconcile");
				expect(x.command()).toHaveProperty("awaiting");
				x.receipt("late", 400, "succeeded", carrier);
				let status = 0;
				const release = async () => {
					status = (await x.notApplied()).status;
				};
				if (winner === "release") await interleave(x, () => x.read(path), release);
				else await interleave(x, release, () => x.read(path));
				await x.read("reconcile");
				booked(x, 400, 1);
				const entry = x.command();
				if (winner === "release" || carrier === "none") {
					expect(status).toBe(200);
					expect(entry?.state).toBe("released");
				} else if (carrier === "confirmed") {
					// The live refund under the confirmed key settled the hold before the release.
					expect(status).toBe(409);
					await agrees(x, { state: "succeeded", amountMinor: 400 });
				} else {
					expect(status).toBe(409);
					expect(entry).toHaveProperty("awaiting");
				}
			});
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Family SP (120): split parts in every order.

type SpEvent = "failed pending" | "failed" | "paid";
const SHAPES: Array<{ label: string; failedMinor: number; orders: SpEvent[][] }> = [
	{
		label: "zero, seen at 280",
		failedMinor: 0,
		orders: [
			["paid", "failed pending", "failed"],
			["failed pending", "paid", "failed"],
			["failed pending", "failed", "paid"],
		],
	},
	{
		label: "zero, never seen at 280",
		failedMinor: 0,
		orders: [
			["paid", "failed"],
			["failed", "paid"],
		],
	},
	{
		label: "own 280, seen pending",
		failedMinor: 280,
		orders: [
			["paid", "failed pending", "failed"],
			["failed pending", "paid", "failed"],
			["failed pending", "failed", "paid"],
		],
	},
	{
		label: "own 280, never pending",
		failedMinor: 280,
		orders: [
			["paid", "failed"],
			["failed", "paid"],
		],
	},
];
const CLOSES = ["name both", "assign both", "assign failed first"] as const;

for (const shape of SHAPES) {
	for (const events of shape.orders) {
		for (const keyed of ["confirmed", "none"] as const) {
			for (const close of CLOSES) {
				for (const path of PATHS) {
					it(`SP: ${shape.label}; ${events.join(" → ")}; key ${keyed}; ${close}; via ${path}`, async () => {
						const x = await order();
						let leg: PaymentMoneyOperation | undefined;
						for (const event of events) {
							if (event === "paid") x.receipt("paid-leg", 120, "succeeded", keyed);
							else if (event === "failed pending")
								leg = x.receipt("failed-leg", 280, "pending", keyed);
							else if (leg) {
								leg.state = "failed";
								leg.amountMinor = shape.failedMinor;
							} else leg = x.receipt("failed-leg", shape.failedMinor, "failed", keyed);
							await x.read(path);
						}
						booked(x, 120, 1);
						const statuses: number[] = [];
						if (close === "name both")
							statuses.push((await x.name(["failed-leg", "paid-leg"])).status);
						else if (close === "assign both")
							statuses.push((await x.assign(["failed-leg", "paid-leg"])).status);
						else {
							statuses.push((await x.assign(["failed-leg"])).status);
							statuses.push((await x.assign(["paid-leg"])).status);
						}
						await x.read("reconcile");
						booked(x, 120, 1);
						expect(statuses.every((status) => status === 200)).toBe(true);
						// o5 (accepted): with the key confirmed, both parts live at once add up to 400, so the
						// command settled then with a pending result; the result is that snapshot, and the
						// part's later failure reaches the merchant through its refundFailed callback.
						const bothLive =
							keyed === "confirmed" &&
							events.includes("failed pending") &&
							events.indexOf("paid") < events.indexOf("failed");
						await agrees(
							x,
							bothLive
								? { state: "pending", amountMinor: 400 }
								: { state: "succeeded", amountMinor: 120 },
						);
						if (bothLive) expect(x.t.callbacksOf("onRefundFailed")).toHaveLength(1);
						booked(x, 120, 1);
					});
				}
			}
		}
	}
}
