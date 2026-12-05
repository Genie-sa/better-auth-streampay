/**
 * Round 28 (the reviewer's mutation run): the round-27 capture sequences decided before exercising any
 * fresh report and generated only strictly positive fresh values, so a mutation that changes a held
 * capture's generation only on a higher upper bound survived every seed. Each seed here runs
 *
 *   dispute (copies may include 0) → fresh reports while it stands (0, inside the range, above it, a
 *   repeat) → decide or reject → (after a rejection) a second rejection of another impossible pair and a
 *   replay of the first → amend (zero to two times) → fresh reports (0, inside the range, outside it)
 *
 * through the admin endpoints and the webhook, with an oracle that never reads the engine's own rules:
 *
 * - While the dispute stands, its generation changes exactly when a report brings a value not yet
 *   observed, a larger claim, or a new booking; then the old token answers `DECISION_STALE` and the
 *   stale scope shows the new value (`observedMinor`, Neon R27 I2). A repeat keeps the token.
 * - A rejection lineage keeps every value it ever rejected while the operator keeps rejecting (round
 *   28, engine important 5): replaying the first rejected set after a second rejection stays final.
 * - After the amendments, a repeat of reviewed evidence never reopens, and an unseen value is never
 *   silently absorbed: an explicit zero included (round 28, engine blocker 4), for a rejection lineage
 *   any value other than what it rejected and the booking, for a decision on evidence a typed conflict
 *   outside its reviewed range or a clean report above it.
 */
import { expect, it, vi } from "vitest";
import { PaymentProviderError } from "../../src/payments/core/errors";
import {
	bookedCaptureMinor,
	type DisputedCapture,
	type Ledger,
	readLedger,
} from "../../src/payments/plugins/ledger";
import { type CaptureEvent, transitionCapture } from "../../src/payments/plugins/money-state";
import { makeInstance } from "./_harness";

const sar = (minor: number) => ({ currency: "SAR", amount: (minor / 100).toFixed(2) });

/** What the seeds exercised, so the oracles cannot hold vacuously (checked by the last test). */
const covered = {
	material: 0,
	kept: 0,
	zeroWhileHeld: 0,
	insideWhileHeld: 0,
	secondRejection: 0,
	zeroAfter: 0,
};

interface Scope {
	generation: string;
	decidable: { fromMinor: number; toMinor: number } | null;
	rejectable?: { fromMinor: number; toMinor: number };
	observedMinor?: number[];
}

async function model(seed: number) {
	const t = await makeInstance();
	const id = String(
		(await t.startCheckout({ orderReferenceId: `sequence28-${seed}` })).body.providerOrderId,
	);
	const gross = Number(t.orderRow().amountMinor);
	const capture = `pay_${id}`;
	const initial = 1000 + 41 * seed;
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
	const view = async (): Promise<Scope | undefined> =>
		(
			(await t.http("GET", `/gcc-payments/admin/orders/${id}`, { headers: t.adminHeaders }))
				.body as { discrepancy?: { captures?: Record<string, Scope> } }
		).discrepancy?.captures?.[capture];
	expect((await post("reconcile")).status).toBe(200);
	return { t, id, gross, capture, observation, conflict, reads, post, ledger, held, view };
}

for (let seed = 1; seed <= 32; seed++) {
	it(`fresh reports around a capture decision, seed ${seed}`, async () => {
		const m = await model(seed);
		let state = seed * 104729;
		const next = (limit: number) => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return Math.floor((state / 2 ** 32) * limit);
		};
		const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
		const G = m.gross;
		const read = async (typed = false) => {
			const answer =
				!typed && next(2)
					? await m.t.webhook({ type: "paid", orderId: m.id })
					: await m.post("reconcile");
			expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(500);
		};
		const booked = () => Number(m.t.orderRow().capturedAmountMinor);
		const decide = (amount: number, generation: string | undefined) =>
			m.post("resolve-capture", { captureId: m.capture, generation, capturedAmount: sar(amount) });

		// 1. A dispute: every copy impossible (above the order), or feasible copies, zero allowed.
		const rejecting = next(2) === 1;
		const copies = rejecting
			? [G + 1 + next(50), G + 60 + next(50), ...(next(2) ? [G + 120 + next(50)] : [])]
			: [
					next(3) === 0 ? 0 : 2000 + next(2000),
					...(next(2) ? [4500 + next(1000)] : []),
					6000 + next(G - 6000),
				];
		m.reads.mockRejectedValueOnce(m.conflict(copies));
		await read(true);
		if (!m.held()) throw new Error("the conflict raised no dispute");
		// The oracle's own record of what the dispute observed.
		const observed = new Set(copies);
		let claimed = Math.max(...copies);
		expect(m.held()?.observedMinor).toEqual([...observed].sort((a, b) => a - b));

		// 2. Fresh reports while the dispute stands.
		for (let i = next(3); i > 0; i--) {
			// A clean report never exceeds the order (a larger one is a typed discrepancy, not a report).
			const low = Math.min(...observed);
			const top = Math.min(claimed, G);
			const repeats = [...observed].filter((value) => value <= G);
			const options = [
				0,
				...(low < top ? [low + next(top - low)] : []),
				...(claimed < G ? [claimed + 1 + next(G - claimed)] : []),
				...(repeats.length > 0 ? [pick(repeats)] : []),
				1 + next(G),
			];
			const value = pick(options);
			const kind =
				value === 0
					? "zero"
					: observed.has(value)
						? "repeat"
						: value > claimed
							? "above"
							: "inside";
			const before = await m.view();
			if (!before) throw new Error("the dispute vanished");
			const bookedBefore = booked();
			m.reads.mockResolvedValueOnce(m.observation(value));
			await read();
			const after = await m.view();
			if (!after) throw new Error("a clean report cleared the dispute");
			const material = !observed.has(value) || value > claimed || booked() !== bookedBefore;
			observed.add(value);
			claimed = Math.max(claimed, value);
			const where = JSON.stringify({ kind, value, copies, observed: [...observed] });
			if (material) covered.material += 1;
			else covered.kept += 1;
			if (kind === "zero") covered.zeroWhileHeld += 1;
			if (kind === "inside" && material) covered.insideWhileHeld += 1;
			expect(after.generation !== before.generation, where).toBe(material);
			expect(after.observedMinor, where).toEqual([...observed].sort((a, b) => a - b));
			if (material) {
				const stale = await decide(0, before.generation);
				expect(stale.body.code, where).toBe("DECISION_STALE");
				// Neon R27 I2: the stale scope shows what moved.
				expect((stale.body.scope as Scope).observedMinor, where).toContain(value);
			}
		}

		// 3. The operator decides on the current generation.
		const scope = await m.view();
		if (!scope) throw new Error("the view shows no dispute");
		let amount: number;
		let lineage: Set<number> | undefined;
		if (scope.rejectable) {
			amount = scope.rejectable.fromMinor;
			lineage = new Set(observed);
		} else {
			const range = scope.decidable;
			if (!range) {
				// Fresh reports may leave a dispute only an operator release can fit; nothing more to check.
				return;
			}
			amount = range.fromMinor + next(range.toMinor - range.fromMinor + 1);
		}
		expect((await decide(amount, scope.generation)).status).toBe(200);
		expect(booked()).toBe(amount);
		let low = Math.min(...observed);
		let high = Math.max(...observed);

		// 4. A rejection lineage: reject a second impossible pair, then replay the first set.
		if (lineage && next(2) === 1) {
			const second = [G + 300 + next(50), G + 360 + next(50)];
			m.reads.mockRejectedValueOnce(m.conflict(second));
			await read(true);
			const again = await m.view();
			if (!again?.rejectable) throw new Error("a second impossible pair was not rejectable");
			expect((await decide(again.rejectable.fromMinor, again.generation)).status).toBe(200);
			amount = again.rejectable.fromMinor;
			for (const value of second) lineage.add(value);
			covered.secondRejection += 1;
			m.reads.mockRejectedValueOnce(m.conflict(copies.slice(0, 2)));
			const decisions = m.ledger().captureDecisions?.length;
			await read(true);
			expect(m.held(), "replaying the first rejected set reopened").toBeUndefined();
			expect(m.ledger().captureDecisions?.length).toBe(decisions);
		}

		// 5. Zero to two reasoned amendments.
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
		}
		m.reads.mockResolvedValue(m.observation(amount));
		expect(booked()).toBe(amount);

		// 6. A repeat of reviewed evidence never reopens.
		const decisions = m.ledger().captureDecisions?.length;
		if (lineage) {
			const values = [...lineage];
			m.reads.mockRejectedValueOnce(m.conflict(values.length >= 2 ? values : [...values, amount]));
			await read(true);
		} else {
			const top = Math.min(high, G);
			m.reads.mockResolvedValueOnce(m.observation(low + next(top - low + 1)));
			await read();
		}
		expect(m.held(), "a repeat of reviewed evidence reopened").toBeUndefined();
		expect(booked()).toBe(amount);
		expect(m.ledger().captureDecisions?.length).toBe(decisions);

		// 7. An unseen value is never silently absorbed, an explicit zero included.
		const typed = next(2) === 1;
		const candidates = lineage
			? [0, 1 + next(G), low + next(Math.max(1, Math.min(high, G) - low))].filter(
					(value) => value !== amount && !lineage.has(value),
				)
			: [
					...(typed && low > 0 ? [0, next(low)] : []),
					...(high < G ? [high + 1 + next(G - high)] : []),
				];
		const fresh = candidates[next(candidates.length)];
		if (fresh === undefined) return;
		if (fresh === 0) covered.zeroAfter += 1;
		if (typed) m.reads.mockRejectedValueOnce(m.conflict([amount, fresh]));
		else m.reads.mockResolvedValueOnce(m.observation(fresh));
		await read(typed);
		const after = m.held();
		const where = JSON.stringify({
			copies,
			amount,
			typed,
			fresh,
			lineage: lineage && [...lineage],
		});
		expect(after === undefined && booked() !== fresh, `fresh ${fresh} absorbed: ${where}`).toBe(
			false,
		);
		if (after) expect(after.observedMinor, where).toContain(fresh);
	});
}

it("exercised every family of the sequence oracle", () => {
	for (const [family, count] of Object.entries(covered))
		expect(count, `${family} never exercised`).toBeGreaterThan(0);
});

/**
 * Neon R27 I2: every input to a held capture's generation is a field of the decision scope. Over random
 * reports, conflicts and lowered proofs, the generation changes exactly when the observed values, the
 * range or the booking (`observedMinor`, `provenMinor`, `claimedMinor`, `bookedMinor`) change, so a
 * `DECISION_STALE` scope always shows the operator what moved.
 */
it("changes a held capture's generation exactly when a scope field changes", () => {
	for (let seed = 1; seed <= 200; seed++) {
		let state = seed * 2654435761;
		const next = (limit: number) => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return Math.floor((state / 2 ** 32) * limit);
		};
		const key = "fake:captured:cap";
		let minted = 0;
		const context = { now: new Date(0), mint: () => `gen-${++minted}` };
		const proven = 100 * next(10);
		const claimed = proven + 100 * (1 + next(10));
		const captures: Record<string, DisputedCapture> = {
			cap: {
				provenMinor: proven,
				claimedMinor: claimed,
				generation: "gen-0",
				observedMinor: [proven, claimed],
			},
		};
		const entries: Ledger["entries"] = {
			[key]: {
				kind: "captured",
				id: "cap",
				amountMinor: next(2) ? proven : Math.max(0, proven - 100),
			},
		};
		const visible = () => {
			const held = captures.cap;
			const entry = entries[key];
			return JSON.stringify([
				held?.provenMinor,
				held?.claimedMinor,
				held?.observedMinor,
				entry?.kind === "captured" ? bookedCaptureMinor(entry) : 0,
			]);
		};
		for (let step = 0; step < 8; step++) {
			const before = { generation: captures.cap?.generation, visible: visible() };
			const pick = next(3);
			const value = 50 * next(50);
			const event: CaptureEvent =
				pick === 0
					? { kind: "report", amountMinor: value }
					: pick === 1
						? {
								kind: "conflict",
								provenMinor: Math.min(value, value + 50 * next(4)),
								claimedMinor: value + 50 * next(4),
								generation: captures.cap?.generation ?? "",
							}
						: { kind: "lower", amountMinor: value };
			transitionCapture({ entries, captures }, key, "cap", event, context);
			const where = JSON.stringify({ seed, step, event, before, after: visible() });
			expect(captures.cap?.generation !== before.generation, where).toBe(
				visible() !== before.visible,
			);
		}
	}
});
