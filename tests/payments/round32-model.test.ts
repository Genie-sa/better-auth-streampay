/**
 * Round 32 (engine review of gcc-r34): endpoint schedules for the round-31 fix, extending the
 * cumulative 502 schedules through round 31 (`round31-model.test.ts`). The order fixture, the
 * interleaving helper and the money invariants are the round-31 file's.
 *
 * Every schedule starts an independent order with a 3000 capture and a 400 refund whose dispatch was
 * lost (or, with a held reply, is still in flight), on a provider that takes several refunds.
 *
 * - LR (144): the command's own late answer naming the failed part of a split (its direct reply, or a
 *   found lookup a merchant retry runs) lands in every order around the reads of the paid part and of
 *   the failed part (seen at 280 first or not), then the operator names or assigns both parts, or does
 *   nothing; reads via reconcile or the sweep.
 * - NA (52): `not_applied` on a hold naming a refund the order never recorded (the provider answers
 *   404 when the call reads it) races a refund landing late: under the named ID or another ID with
 *   the command's key confirmed, only observed or absent; succeeded or pending; landed before the
 *   call's read, recorded between that read and the release's write, or after the release. Four
 *   more schedules land the named ID at 0 pending first (a provider whose 0 means "not yet").
 * - SC (72): a split whose failed part reported 0 before any read saw it (`splitCarries`' relaxed rule)
 *   and a paid 120 part, both under the confirmed key, and a third live part the operator may miss
 *   (its key confirmed, observed or absent; 280 or 100), recorded before or after the operator names
 *   two parts, names all three, or assigns two.
 *
 * Every schedule ends with the money invariants (the live native refunds booked once, one callback
 * each, no second dispatch) and the result oracle: a hold's result says pending; a terminal result
 * states the live money of the refunds it names; a live refund under the command's confirmed key is
 * named by its terminal result.
 */
import { expect, it, vi } from "vitest";
import type { PaymentMoneyOperation, PaymentRefundResult } from "../../src/payments/core/types";
import { readCommands } from "../../src/payments/plugins/journals";
import { isLiveRefund, readLedger, refundView } from "../../src/payments/plugins/ledger";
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

/** Live money the ledger records under each native refund ID. */
function liveById(x: Scenario): Map<string, number> {
	const ledger = readLedger(String(x.t.orderRow().appliedOperations));
	const live = new Map<string, number>();
	for (const entry of Object.values(ledger.entries)) {
		if (entry.kind !== "refunded") continue;
		const view = refundView(entry);
		if (isLiveRefund(view)) live.set(entry.id, view.amountMinor + view.remainderMinor);
	}
	return live;
}

/** The IDs a saved result names. */
function resultIds(result: Record<string, unknown>): string[] {
	const ids = new Set<string>();
	if (typeof result.refundId === "string" && result.refundId) ids.add(result.refundId);
	for (const operation of (result.operations as Array<{ id?: unknown }> | undefined) ?? [])
		if (typeof operation.id === "string") ids.add(operation.id);
	return [...ids];
}

/**
 * The result oracle: a hold's result says pending; a terminal result states the live money of the
 * refunds it names (or, when `snapshot` allows it, o5's accepted pending snapshot at the command's
 * amount); a live refund in `keyed` (under the command's confirmed key) is named by a terminal result.
 */
function oracle(x: Scenario, keyed: readonly string[], snapshot = false) {
	const entry = x.command();
	if (entry?.state !== "completed") return;
	const result = entry.result as { state?: unknown; amountMinor?: unknown };
	if (entry.awaiting) {
		expect({ held: true, state: result.state }).toEqual({ held: true, state: "pending" });
		return;
	}
	const live = liveById(x);
	const named = resultIds(entry.result);
	const sum = named.reduce((total, id) => total + (live.get(id) ?? 0), 0);
	const o5 = snapshot && result.state === "pending" && result.amountMinor === 400;
	// A failed result states the command's amount with nothing moved: the refunds it names hold no money.
	if (result.state === "failed")
		expect({ failed: true, namedLive: sum }).toEqual({ failed: true, namedLive: 0 });
	else if (!o5)
		expect({ terminal: true, amountMinor: result.amountMinor }).toEqual({
			terminal: true,
			amountMinor: sum,
		});
	for (const id of keyed) if (live.has(id)) expect(named).toContain(id);
}

// ---------------------------------------------------------------------------------------------
// Family LR (144): the command's own late answer races the reads, the reopen, naming and assignment.

const failedAnswer = (x: Scenario) => (key: string) =>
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

type LrEvent = "P" | "F" | "A";
const LR_ORDERS: LrEvent[][] = [
	["P", "F", "A"],
	["P", "A", "F"],
	["F", "P", "A"],
	["F", "A", "P"],
	["A", "P", "F"],
	["A", "F", "P"],
];
const LR_CLOSES = ["name both", "assign both", "none"] as const;

for (const source of ["reply", "lookup"] as const) {
	for (const seen of [true, false]) {
		for (const events of LR_ORDERS) {
			for (const close of LR_CLOSES) {
				for (const path of PATHS) {
					it(`LR: ${source}; failed part ${seen ? "seen at 280" : "never seen"}; ${events.join(" → ")}; ${close}; via ${path}`, async () => {
						const x = await order({ hold: source === "reply" });
						const find = x.p.findRefund;
						if (!find) throw new Error("the fake provider looks refunds up");
						const lookup = vi.mocked(find);
						const answer = async () => {
							if (source === "reply") {
								x.setReply(failedAnswer(x));
								return (await x.releaseReply()).body;
							}
							const op = failedAnswer(x)(x.key).operations[0] as PaymentMoneyOperation;
							lookup.mockResolvedValue({ status: "found", operation: { ...op } });
							try {
								return (await x.retry()).body;
							} finally {
								lookup.mockResolvedValue({ status: "inconclusive", reason: "scan incomplete" });
							}
						};
						let answered: Record<string, unknown> = {};
						let paidFirst = false;
						for (const event of events) {
							if (event === "P") {
								x.receipt("paid-leg", 120, "succeeded");
								await x.read(path);
							} else if (event === "F") {
								if (seen) {
									const leg = x.receipt("failed-leg", 280, "pending");
									await x.read(path);
									leg.state = "failed";
									leg.amountMinor = 0;
								} else x.receipt("failed-leg", 0, "failed");
								await x.read(path);
							} else {
								paidFirst = events.indexOf("P") < events.indexOf("A");
								answered = await answer();
							}
							oracle(x, ["paid-leg"], true);
						}
						booked(x, 120, 1);
						// The answer never says failed once the paid part under the key was booked before it.
						if (paidFirst) expect({ answered: answered.state }).not.toEqual({ answered: "failed" });
						if (
							x.command()?.state === "completed" &&
							(x.command() as { awaiting?: unknown }).awaiting
						) {
							const replay = await x.retry();
							expect({ replayed: replay.body.state }).toEqual({ replayed: "pending" });
						}
						x.t.ageCommands();
						if (close === "name both")
							expect((await x.name(["failed-leg", "paid-leg"])).status).toBe(200);
						else if (close === "assign both")
							expect((await x.assign(["failed-leg", "paid-leg"])).status).toBe(200);
						await x.read("reconcile");
						booked(x, 120, 1);
						oracle(x, ["paid-leg"], true);
						if (close !== "none") {
							const entry = x.command();
							expect(entry).not.toHaveProperty("awaiting");
							const replay = await x.retry();
							expect(replay.body).toMatchObject({
								state: (entry as unknown as { result: { state: string } }).result.state,
							});
							expect(replay.body.state).not.toBe("failed");
						}
						booked(x, 120, 1);
					});
				}
			}
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Family NA (52): not_applied on a hold naming a refund the order never recorded races a late refund.

const LANDINGS = ["named", "other confirmed", "other observed", "other keyless"] as const;
const TIMINGS = ["before the read", "between read and write", "after the release"] as const;

for (const landing of LANDINGS) {
	for (const state of ["succeeded", "pending"] as const) {
		for (const timing of TIMINGS) {
			for (const path of PATHS) {
				it(`NA: ${landing} ${state} refund lands ${timing}; reads via ${path}`, async () => {
					const x = await order();
					expect((await x.name(["ghost"])).status).toBe(200);
					await x.read(path);
					expect(x.command()).toHaveProperty("awaiting");
					const land = () => {
						const id = landing === "named" ? "ghost" : "late";
						const keyed: KeyKind =
							landing === "other confirmed"
								? "confirmed"
								: landing === "other observed"
									? "observed"
									: "none";
						return x.receipt(id, 400, state, landing === "named" ? "none" : keyed);
					};
					let status = 0;
					const release = async () => {
						status = (await x.notApplied()).status;
					};
					if (timing === "before the read") {
						land();
						await release();
					} else if (timing === "between read and write")
						await interleave(x, release, async () => {
							land();
							await x.read(path);
						});
					else {
						await release();
						land();
					}
					await x.read(path);
					await x.read("reconcile");
					const settled = state === "succeeded";
					expect(x.t.orderRow().refundedAmountMinor).toBe(settled ? 400 : 0);
					expect(x.t.callbacksOf("onRefunded")).toHaveLength(settled ? 1 : 0);
					expect(x.dispatches()).toBe(1);
					const entry = x.command();
					// The release frees the reservation only when, at its write, the order records neither the
					// named refund live nor a carrier of the command's key; and the named refund's own read at the
					// call showed no money.
					const recordedAtWrite = timing === "between read and write";
					const blocks =
						(landing === "named" && (timing === "before the read" || recordedAtWrite)) ||
						(recordedAtWrite && (landing === "other confirmed" || landing === "other observed"));
					if (blocks) {
						expect(status).toBe(409);
						expect(entry?.state).toBe("completed");
						if (landing === "named" || landing === "other confirmed") {
							// The named refund (or the key's carrier) answers the hold once both are recorded.
							oracle(x, landing === "other confirmed" ? ["late"] : []);
						}
					} else {
						expect(status).toBe(200);
						expect(entry?.state).toBe("released");
					}
				});
			}
		}
	}
}

for (const timing of ["recorded zero before the write", "zero at the read, lands after"] as const) {
	for (const path of PATHS) {
		it(`NA: the named refund reads 0 pending at the call (${timing}), then settles 400; via ${path}`, async () => {
			const x = await order();
			expect((await x.name(["ghost"])).status).toBe(200);
			const op = x.receipt("ghost", 0, "pending", "none");
			let status = 0;
			const release = async () => {
				status = (await x.notApplied()).status;
			};
			if (timing === "recorded zero before the write")
				await interleave(x, release, async () => {
					await x.read(path);
				});
			else await release();
			op.amountMinor = 400;
			op.state = "succeeded";
			await x.read(path);
			// Accepted residual n3: the read showed nothing, so the hold is released, and the refund that
			// lands later is booked under its native ID with no command.
			expect(status).toBe(200);
			expect(x.command()?.state).toBe("released");
			expect(x.t.orderRow().refundedAmountMinor).toBe(400);
			expect(x.t.callbacksOf("onRefunded")).toHaveLength(1);
			expect(x.dispatches()).toBe(1);
		});
	}
}

// ---------------------------------------------------------------------------------------------
// Family SC (72): splitCarries with a third live part the operator may miss.

const SC_CLOSES = ["name two", "name three", "assign two"] as const;
for (const third of ["confirmed", "observed", "none"] as const) {
	for (const amount of [280, 100]) {
		for (const when of ["before", "after"] as const) {
			for (const close of SC_CLOSES) {
				for (const path of PATHS) {
					it(`SC: third part ${amount} key ${third}, recorded ${when} the operator ${close}s; via ${path}`, async () => {
						const x = await order();
						x.receipt("failed-leg", 0, "failed");
						await x.read(path);
						expect(x.command()).toMatchObject({ state: "completed", result: { state: "failed" } });
						x.receipt("paid-leg", 120, "succeeded");
						await x.read(path);
						expect(x.command()).toMatchObject({ awaiting: { reopened: true } });
						const addThird = async () => {
							x.receipt("third", amount, "succeeded", third);
							await x.read(path);
						};
						if (when === "before") await addThird();
						const settledEntry = x.command();
						const autoSettled = settledEntry?.state === "completed" && !settledEntry.awaiting;
						let status = 0;
						if (close === "name two") status = (await x.name(["failed-leg", "paid-leg"])).status;
						else if (close === "name three")
							status = (await x.name(["failed-leg", "paid-leg", "third"])).status;
						else status = (await x.assign(["failed-leg", "paid-leg"])).status;
						if (!autoSettled) {
							// I3: a confirmed carrier left out of the named set refuses it.
							if (close === "name two" && when === "before" && third === "confirmed")
								expect(status).toBe(409);
							else expect(status).toBe(200);
							// splitCarries agrees between namingConflict and bindHold: a naming every recorded ID of
							// which is accepted settles in the same write.
							if (status === 200 && close !== "assign two" && when === "before")
								expect(x.command()).not.toHaveProperty("awaiting");
						}
						if (when === "after") await addThird();
						await x.read("reconcile");
						booked(x, 120 + amount, 2);
						oracle(x, third === "confirmed" ? ["paid-leg", "third"] : ["paid-leg"]);
					});
				}
			}
		}
	}
}
