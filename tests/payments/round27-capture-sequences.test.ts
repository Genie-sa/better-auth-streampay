/**
 * Round 27, engine blockers 2 to 4: a property test over capture-decision sequences. Each seed runs
 *
 *   dispute (two or three copies) → decide or reject → amend (zero to two times) → fresh reports
 *
 * through the admin endpoints and the webhook, and checks two oracles after the amendments:
 *
 * - A repeat of reviewed evidence never reopens: for a rejection lineage, any subset of the copies it
 *   rejected or the current booking; for a decision on evidence, any value inside the range it reviewed
 *   (widened by its amendments). The decision stands and the booking is unchanged.
 * - An unseen feasible value is never silently absorbed: after it is read, either the order books it or
 *   a dispute holds it among its observed values.
 */
import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import { readLedger } from "../../src/payments/plugins/ledger";
import { makeInstance } from "./_harness";

const sar = (minor: number) => ({ currency: "SAR", amount: (minor / 100).toFixed(2) });

async function model(seed: number) {
	const t = await makeInstance();
	const id = String(
		(await t.startCheckout({ orderReferenceId: `sequence-${seed}` })).body.providerOrderId,
	);
	const gross = Number(t.orderRow().amountMinor);
	const capture = `pay_${id}`;
	const initial = 1000 + 37 * seed;
	t.gateway.pay(id, initial);
	const base = t.gateway.snapshot(id);
	const observation = (amountMinor: number) => ({
		...base,
		capturedAmountMinor: amountMinor,
		operations: [{ kind: "captured" as const, id: capture, currency: "SAR" as const, amountMinor }],
	});
	const conflict = (values: readonly number[]) =>
		new PaymentProviderError("fake", "capture copies disagree", {
			scope: "order",
			captures: [
				{
					id: capture,
					currency: "SAR",
					observations: values.map((capturedMinor, index) => ({
						source: index % 2 ? ("list" as const) : ("detail" as const),
						status: index % 2 ? "paid" : "captured",
						capturedMinor,
					})),
				},
			],
		});
	const provider = t.providers.fake;
	if (!provider) throw new Error("fixture provider missing");
	const reads = vi.spyOn(provider, "fetchOrder").mockResolvedValue(observation(initial));
	const post = (action: string, body: Record<string, unknown> = {}) =>
		t.http("POST", `/gcc-payments/admin/orders/${id}/${action}`, { headers: t.adminHeaders, body });
	const ledger = () => readLedger(String(t.orderRow().appliedOperations));
	const held = () => ledger().discrepancy?.captures?.[capture];
	expect((await post("reconcile")).status).toBe(200);
	return { t, id, gross, capture, initial, observation, conflict, reads, post, ledger, held };
}

for (let seed = 1; seed <= 24; seed++) {
	it(`dispute, decision, amendments and fresh reports, seed ${seed}`, async () => {
		const m = await model(seed);
		let state = seed * 7919;
		const next = (limit: number) => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return Math.floor((state / 2 ** 32) * limit);
		};
		const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
		const G = m.gross;
		// A clean read through the webhook or a named reconcile, at random. A typed conflict goes through
		// the named reconcile: a webhook whose read raises one answers 500 so the provider redelivers.
		const read = async (typed = false) => {
			const answer =
				!typed && next(2)
					? await m.t.webhook({ type: "paid", orderId: m.id })
					: await m.post("reconcile");
			expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(500);
		};
		const booked = () => Number(m.t.orderRow().capturedAmountMinor);

		// 1. A dispute: every copy infeasible (above the order), or a feasible minimum beside a claim.
		const rejecting = next(2) === 1;
		const copies = rejecting
			? [G + 1 + next(50), G + 60 + next(50), ...(next(2) ? [G + 120 + next(50)] : [])]
			: [
					2000 + next(2000),
					...(next(2) ? [4500 + next(1000)] : []),
					next(2) ? G + 1 + next(500) : 6000 + next(G - 6000),
				];
		m.reads.mockRejectedValueOnce(m.conflict(copies));
		await read(true);
		const dispute = m.held();
		if (!dispute) throw new Error("the conflict raised no dispute");
		const observed = [...new Set(copies)].sort((a, b) => a - b);
		expect(dispute.observedMinor).toEqual(observed);

		// 2. The operator decides on the current generation: a rejection at the floor, or an amount in
		// the advertised range.
		const view = (
			(await m.t.http("GET", `/gcc-payments/admin/orders/${m.id}`, { headers: m.t.adminHeaders }))
				.body as {
				discrepancy?: {
					captures?: Record<
						string,
						{
							generation: string;
							decidable: { fromMinor: number; toMinor: number } | null;
							rejectable?: { fromMinor: number; toMinor: number };
						}
					>;
				};
			}
		).discrepancy?.captures?.[m.capture];
		if (!view) throw new Error("the view shows no dispute");
		let amount: number;
		if (rejecting) {
			expect(view.rejectable).toEqual({ fromMinor: 0, toMinor: 0 });
			amount = 0;
		} else {
			const range = view.decidable;
			if (!range) throw new Error("a feasible dispute advertised no range");
			amount = range.fromMinor + next(range.toMinor - range.fromMinor + 1);
		}
		const decided = await m.post("resolve-capture", {
			captureId: m.capture,
			generation: view.generation,
			capturedAmount: sar(amount),
		});
		expect(decided.status).toBe(200);
		expect(booked()).toBe(amount);
		const decision = m.ledger().captureDecisions?.at(-1);
		if (rejecting) expect(decision?.rejectedMinor).toEqual(observed);
		// The range a decision on evidence reviewed, widened by each amendment.
		let low = Math.min(...copies);
		let high = Math.max(...copies);

		// 3. Zero to two reasoned amendments, each to an amount the order can capture.
		for (let i = next(3); i > 0; i--) {
			const target = next(G + 1);
			const amended = await m.post("amend-capture", {
				captureId: m.capture,
				decisionId: m.ledger().captureDecisions?.at(-1)?.id,
				capturedAmount: sar(target),
				reason: "Matched the settlement statement",
			});
			expect(amended.status).toBe(200);
			amount = target;
			low = Math.min(low, target);
			high = Math.max(high, target);
			expect(booked()).toBe(amount);
		}
		m.reads.mockResolvedValue(m.observation(amount));

		// 4a. A repeat of reviewed evidence never reopens.
		const subset = (values: readonly number[]) => {
			const kept = values.filter(() => next(2) === 1);
			return kept.length >= 2 ? kept : values.slice(0, 2);
		};
		const repeat = rejecting
			? pick(["rejected", "booking"] as const)
			: pick(["rejected", "booking", "interior"] as const);
		if (repeat === "rejected") m.reads.mockRejectedValueOnce(m.conflict(subset(copies)));
		else if (repeat === "booking" && amount > 0)
			m.reads.mockResolvedValueOnce(m.observation(amount));
		else if (repeat === "interior") {
			const top = Math.min(high, G);
			m.reads.mockResolvedValueOnce(m.observation(low + next(top - low + 1)));
		}
		const before = m.ledger().captureDecisions?.length;
		await read(repeat === "rejected");
		expect(m.held(), `repeat ${repeat} reopened`).toBeUndefined();
		expect(booked()).toBe(amount);
		expect(m.ledger().captureDecisions?.length).toBe(before);

		// 4b. An unseen feasible value is never silently absorbed. A rejection lineage covers exactly
		// what it rejected and the current booking, so any other amount is unseen. A decision on evidence
		// keeps its reviewed range: a typed conflict outside it is unseen in either direction, while a
		// single clean report is unseen only above it (a single report never lowers a booked capture,
		// the ordinary rule for every capture; only the operator corrects one down).
		const typed = next(2) === 1;
		const room = rejecting
			? Array.from({ length: 5 }, () => 1 + next(G)).filter((v) => v !== amount)
			: [
					...(typed && low > 1 ? [1 + next(low - 1)] : []),
					...(high < G ? [high + 1 + next(G - high)] : []),
				];
		const fresh = room[next(room.length)];
		if (fresh === undefined) return;
		if (typed) m.reads.mockRejectedValueOnce(m.conflict([...subset(copies), fresh]));
		else m.reads.mockResolvedValueOnce(m.observation(fresh));
		await read(typed);
		const after = m.held();
		const absorbed = after === undefined && booked() !== fresh;
		expect(absorbed, `fresh ${fresh} absorbed: ${JSON.stringify({ copies, amount, typed })}`).toBe(
			false,
		);
		if (after) expect(after.observedMinor).toContain(fresh);
	});
}
