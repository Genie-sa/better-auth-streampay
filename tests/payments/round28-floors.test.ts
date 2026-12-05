/**
 * Round 28 (the reviewer's mutation run; engine blocker 3): the round-27 floor grid took the fixed
 * floor as an input, so it could not tell which journal states an operator can actually release. This
 * grid generates JOURNAL and LEDGER STATES and derives both floors with the engine's own functions
 * (`captureRefundFloor`, `captureFixedFloor`), against an oracle that classifies each state by what the
 * operator endpoints allow, written out here independently of the engine:
 *
 * - releasable: a pending refund command no record ties to it (`resolve-command` `not_applied`), one
 *   tied only by an observed key (`not_applied` with `disownRefundIds`), a provisional result without a
 *   confirmed carrier (`not_applied`), a disputed or omitted refund (`resolve-refund`), and an
 *   unexplained-refund hold (`resolve-discrepancy`);
 * - fixed: a settled refund, a refund the provider still shows open that nothing disputes, a command
 *   marked applied that waits for its receipt (`not_applied` refuses a verified result), and a pending
 *   command or provisional result whose key a live refund carries confirmed (the denial is refused, and
 *   a confirmed carrier is never disowned).
 *
 * Every state then names a valid next step whose release never exceeds what is releasable.
 */
import { expect, it } from "vitest";
import { ledgerKey } from "../../src/payments/core/ledger";
import {
	captureFixedFloor,
	captureRefundFloor,
	decidableCapture,
} from "../../src/payments/plugins/capture-command";
import type { JournalEntry } from "../../src/payments/plugins/journals";
import type { Ledger, RefundEntry } from "../../src/payments/plugins/ledger";
import type { OrderRecord } from "../../src/payments/plugins/order";

const provider = { id: "fake" };
const KINDS = [
	"pending",
	"pendingObserved",
	"pendingConfirmed",
	"awaiting",
	"unproven",
	"unprovenConfirmed",
	"settled",
	"providerPending",
	"disputed",
	"omitted",
	"unexplained",
] as const;
type Kind = (typeof KINDS)[number];

function seeded(seed: number) {
	let state = seed >>> 0;
	const next = (limit: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 2 ** 32) * limit);
	};
	return { next, pick: <T>(items: readonly T[]): T => items[next(items.length)] as T };
}

/** One generated state: the journal entries and ledger records it adds, and the oracle's split. */
function build(kind: Kind, i: number, amount: number, other: number) {
	const key = `key-${i}`;
	const refund = (id: string, fields: Partial<RefundEntry>): [string, RefundEntry] => [
		ledgerKey(provider, { kind: "refunded", id }),
		{ kind: "refunded", id, ...fields },
	];
	const pending: JournalEntry = {
		key: `["refund","ref-${i}"]`,
		hash: `h${i}`,
		id: `cmd-${i}`,
		state: "pending",
		operation: "refund",
		providerOrderId: "order",
		requestKey: key,
		reference: `ref-${i}`,
		amountMinor: amount,
		currency: "SAR",
		reservedAt: 0,
	};
	const unproven: JournalEntry = {
		key: `["refund","ref-${i}"]`,
		hash: `h${i}`,
		id: `cmd-${i}`,
		state: "completed",
		result: { refundId: `bound-${i}` },
		binding: { reference: `ref-${i}`, amountMinor: amount, requestKey: key, currency: "SAR" },
		unproven: true,
	};
	const carrier = (observed: boolean) =>
		refund(`carrier-${i}`, {
			succeeded: {
				amountMinor: other,
				requestKey: key,
				...(observed ? { keyObserved: true as const } : {}),
			},
		});
	switch (kind) {
		case "pending":
			return { journal: [pending], entries: [], fixed: 0, releasable: amount };
		case "pendingObserved":
			return { journal: [pending], entries: [carrier(true)], fixed: other, releasable: amount };
		case "pendingConfirmed":
			return {
				journal: [pending],
				entries: [carrier(false)],
				fixed: other + amount,
				releasable: 0,
			};
		case "awaiting":
			return {
				journal: [
					{
						key: `["refund","ref-${i}"]`,
						hash: `h${i}`,
						id: `cmd-${i}`,
						state: "completed",
						result: { refundId: `verified-${i}`, resolvedByOperator: true },
						awaiting: {
							operation: "refund",
							providerOrderId: "order",
							requestKey: key,
							reference: `ref-${i}`,
							amountMinor: amount,
							currency: "SAR",
							reservedAt: 0,
							refundId: `verified-${i}`,
						},
					} satisfies JournalEntry,
				],
				entries: [],
				fixed: amount,
				releasable: 0,
			};
		case "unproven":
			return {
				journal: [unproven],
				entries: [
					refund(`bound-${i}`, { succeeded: { amountMinor: amount, reference: `ref-${i}` } }),
				],
				fixed: amount,
				releasable: amount,
			};
		case "unprovenConfirmed":
			return {
				journal: [unproven],
				entries: [
					refund(`bound-${i}`, { succeeded: { amountMinor: amount, reference: `ref-${i}` } }),
					carrier(false),
				],
				fixed: amount + other + amount,
				releasable: 0,
			};
		case "settled":
			return {
				journal: [],
				entries: [refund(`settled-${i}`, { succeeded: { amountMinor: amount } })],
				fixed: amount,
				releasable: 0,
			};
		case "providerPending":
			return {
				journal: [],
				entries: [refund(`open-${i}`, { open: { state: "pending", amountMinor: amount } })],
				fixed: amount,
				releasable: 0,
			};
		case "disputed":
			return {
				journal: [],
				entries: [
					refund(`disputed-${i}`, {
						open: { state: "pending", amountMinor: amount },
						money: { floorMinor: 0, claimMinor: amount, generation: `g${i}`, disputed: true },
					}),
				],
				fixed: 0,
				releasable: amount,
			};
		case "omitted":
			return {
				journal: [],
				entries: [
					refund(`omitted-${i}`, {
						open: { state: "pending", amountMinor: amount },
						money: {
							floorMinor: 0,
							claimMinor: amount,
							generation: `g${i}`,
							omitted: {
								observedAt: "2026-12-01T00:00:00.000Z",
								claimMinor: amount,
								generation: `g${i}`,
							},
						},
					}),
				],
				fixed: 0,
				releasable: amount,
			};
		case "unexplained":
			return { journal: [], entries: [], unexplained: amount, fixed: 0, releasable: amount };
	}
}

it("derives the fixed and releasable floors from journal states, and every state names a valid step", () => {
	const seen = new Map<Kind, number>();
	for (let seed = 1; seed <= 600; seed++) {
		const r = seeded(seed);
		const kinds = Array.from({ length: 1 + r.next(4) }, () => r.pick(KINDS));
		const journal: JournalEntry[] = [];
		const ledger: Ledger = { entries: {} };
		let fixed = 0;
		let releasable = 0;
		let unexplained = 0;
		kinds.forEach((kind, i) => {
			seen.set(kind, (seen.get(kind) ?? 0) + 1);
			const amount = 50 * (1 + r.next(20));
			// A carrier of another amount than its command, so it never settles the command on its own.
			const other = amount + 50 * (1 + r.next(4));
			const state = build(kind, i, amount, other);
			journal.push(...state.journal);
			for (const [k, entry] of state.entries) ledger.entries[k] = entry;
			fixed += state.fixed;
			releasable += state.releasable;
			unexplained += state.unexplained ?? 0;
		});
		// The disputed capture, and sometimes another capture that books part of what the refunds need.
		const captureId = "cap";
		const booked = 20000;
		ledger.entries[ledgerKey(provider, { kind: "captured", id: captureId })] = {
			kind: "captured",
			id: captureId,
			amountMinor: booked,
		};
		const elsewhere = r.next(3) === 0 ? 50 * r.next(30) : 0;
		if (elsewhere > 0)
			ledger.entries[ledgerKey(provider, { kind: "captured", id: "elsewhere" })] = {
				kind: "captured",
				id: "elsewhere",
				amountMinor: elsewhere,
			};
		if (unexplained > 0)
			ledger.discrepancy = {
				reason: "unexplained refunds",
				observedAt: "2026-12-01T00:00:00.000Z",
				generation: `block-${seed}`,
				unexplained: {
					refunds: {
						requiredMinor: unexplained,
						unexplainedMinor: unexplained,
						raisedAt: "2026-12-01T00:00:00.000Z",
					},
				},
			};
		const order = {
			id: `order-${seed}`,
			amountMinor: 100000,
			moneyCommands: JSON.stringify(journal),
		} as unknown as OrderRecord;
		const label = JSON.stringify({ seed, kinds, elsewhere });
		const floor = captureRefundFloor(order, ledger, provider, captureId);
		const fixedFloor = captureFixedFloor(order, ledger, provider, captureId);
		expect(floor, label).toBe(Math.max(0, fixed + releasable - elsewhere));
		expect(fixedFloor, label).toBe(Math.max(0, fixed - elsewhere));

		// Every dispute over the state names one valid step; a release never exceeds what is releasable.
		for (const [proven, claimed, ceiling] of [
			[0, floor, 100000],
			[50, Math.max(50, floor - 100), 100000],
			[Math.max(0, fixedFloor - 50), Math.max(0, fixedFloor - 50), 100000],
			[100, 200, Math.max(0, floor - 50)],
		] as const) {
			const range = decidableCapture(
				{ provenMinor: proven, claimedMinor: Math.max(proven, claimed) },
				floor,
				ceiling,
				fixedFloor,
			);
			const where = `${label} ${JSON.stringify({ proven, claimed, ceiling, range })}`;
			const steps = [
				range.decidable !== null,
				range.rejectable !== undefined,
				range.shortfallMinor !== undefined,
			].filter(Boolean);
			expect(steps, where).toHaveLength(1);
			if (range.shortfallMinor !== undefined) {
				expect(range.releasableMinor, where).toBe(floor - fixedFloor);
				expect(
					Math.min(range.shortfallMinor, range.releasableMinor ?? 0) +
						(range.awaitingProviderMinor ?? 0),
					where,
				).toBe(range.shortfallMinor);
			}
			// What no operator can release above every claim is the floor-preserving rejection.
			if (fixedFloor > Math.min(Math.max(proven, claimed), ceiling) && floor <= ceiling)
				expect(range.rejectable, where).toEqual({ fromMinor: floor, toMinor: floor });
		}
	}
	for (const kind of KINDS)
		expect(seen.get(kind) ?? 0, `${kind} never generated`).toBeGreaterThan(20);
});
