/**
 * The one guarded commit for provider evidence (round 23, engine review: B3 to B8, I9 to I11; round 24,
 * engine review: the single writer).
 *
 * Every write that consumes what a provider said goes through this module, and only this module calls
 * the reducer (`reduceFacts`) or raises a discrepancy block (`blockPatch`): a reconciliation's write, a
 * failed read's attached order, a named refund verification, a money command's reply and recovery, a
 * checkout's create response and recovery, a verified void or cancel, and the block a typed provider
 * error or a rejected write raises (`commitBlock`). A source test keeps it that way
 * (`round24-engine.test.ts`). The checks run once, on the row the guarded write commits, on every retry
 * of that write:
 *
 * 1. **Plan.** The evidence carries the plan captured before its provider I/O (`EvidencePlan`: each
 *    capture's revision). The plan is a required input: the type system refuses a write of provider
 *    evidence without one, and only `evidencePlan` (a stored row read before the I/O) makes one. A
 *    captured fact or a typed capture conflict for a capture whose revision moved on since (a
 *    confirmation, a decision, a widening or lowering of its range) is dropped. A capture's own revision
 *    counts even when the block's generation did not change. Refund facts are never dropped: they only
 *    join, and a contradiction freezes the refund. Dropped evidence always has a way back (round 25,
 *    engine blocker 1): when a dropped capture fact or capture conflict says something other than the
 *    row books, the same write raises the incomplete-discovery marker (`Ledger.incompleteRead`), which
 *    keeps a provider read due (`nextReconcileAt`) until complete reads confirm and clear it.
 * 2. **Whole pass.** Only evidence whose every read was whole (`EvidenceInput.whole`: complete, no
 *    scheduled read unread, no attachment rejected or unusable, no discovery marker raised) may
 *    confirm a disputed capture or lower its proven amount. The ranges it names are kept only for
 *    captures that are still at their planned revision.
 * 3. **Typed blocks.** A typed provider error's in-currency capture conflicts book their proven
 *    (smallest) amount in the same write as the block, with the balances and callbacks it owes
 *    (`provenCaptureFacts`). When the proof itself cannot fit the order, the block stands alone with
 *    that cause in its reason, and its capture range gives the operator a way out
 *    (`admin.resolveCapture`, or `admin.resolveDiscrepancy`).
 * 4. **Transitions.** The facts reduce through `reduceFacts`, so every refund moves through
 *    `transitionRefund` and every capture through `transitionCapture`.
 *
 * A write that consumes no provider evidence (an operator's decision re-deriving the order) has no
 * plan and no facts: `rederivePatch`. A read-only projection (would these facts reduce?) never writes:
 * `projectFacts`.
 *
 * A command's saved result is reloaded after any attachment is applied (`completedResult`, in the
 * command writers), so a write here that completes the command answers with its result.
 */
import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { captureConflictRange, discrepancyObservation } from "../core/errors";
import { ledgerKey } from "../core/ledger";
import type { PaymentEngine } from "../plugin-types";
import { owesCallback } from "./callbacks";
import { blockPatch, type DiscrepancyEvidence } from "./discrepancy";
import { readCommands } from "./journals";
import {
	bookedCaptureMinor,
	captureRevision,
	deriveMoney,
	type Ledger,
	readLedger,
} from "./ledger";
import {
	type OrderFact,
	type OrderRecord,
	type ReduceOptions,
	type ReduceResult,
	type ReducerProvider,
	reduceFacts,
} from "./order";
import { mutateOrder, type OrderWhere } from "./order-store";
import { isDiscrepancy } from "./validate";

declare const PLANNED: unique symbol;

/**
 * What a write that consumes provider evidence planned against, captured from the row before any
 * provider I/O (round 23): the revision of every capture the row books (`CaptureEntry.revision`). A
 * capture the row did not book is planned at revision 0. Only `evidencePlan` and `ledgerPlan` make one
 * (round 24), so a write cannot invent a plan after its read.
 */
export interface EvidencePlan {
	readonly captures: ReadonlyMap<string, number>;
	readonly [PLANNED]: true;
}

/** The plan of a row, captured before the provider I/O whose evidence a later write consumes. */
export function evidencePlan(order: Pick<OrderRecord, "appliedOperations">): EvidencePlan {
	return ledgerPlan(readLedger(order.appliedOperations));
}

/** The plan of a ledger read from a stored row before the provider I/O (`evidencePlan`). */
export function ledgerPlan(ledger: Ledger): EvidencePlan {
	return { captures: captureRevisions(ledger) } as unknown as EvidencePlan;
}

/** The capture revisions a ledger books, by capture ID. */
export function captureRevisions(ledger: Ledger): Map<string, number> {
	const revisions = new Map<string, number>();
	for (const entry of Object.values(ledger.entries))
		if (entry.kind === "captured") revisions.set(entry.id, captureRevision(entry));
	return revisions;
}

/** The reducer options a commit may pass through (everything but the callback and logging hooks). */
export type CommitOptions = Pick<
	ReduceOptions,
	| "clearsDiscrepancy"
	| "resolution"
	| "coveredCaptures"
	| "loweredCaptures"
	| "incompleteRead"
	| "clearsIncompleteRead"
>;

/** A block one guarded write raises before its facts reduce. */
export interface EvidenceBlock {
	error: Error;
	evidence: DiscrepancyEvidence;
	/** The block's reason, when it says more than the error (a proof that could not book). */
	reason?: string | undefined;
	/** Book the typed error's proven captures in the same write (default). */
	bookProven?: boolean | undefined;
}

/** The evidence one guarded write consumes (`commitEvidence`). */
export interface EvidenceInput {
	facts: readonly OrderFact[];
	options?: CommitOptions | undefined;
	/** A discrepancy the evidence raised: blocked in this same write, before its facts reduce. */
	block?: EvidenceBlock | undefined;
	/**
	 * The plan captured before the provider I/O that produced the evidence (round 24: required). A
	 * write that consumes no provider evidence is not a commit of evidence: `rederivePatch`.
	 */
	plan: EvidencePlan;
	/**
	 * Every read whose evidence this write consumes was whole: complete, with no scheduled read unread
	 * or failed, no attachment rejected or unusable, and no discovery marker raised, across every pass
	 * of the call (round 23, engine blockers 6 and 8). Only then may it confirm or lower a capture.
	 */
	whole?: boolean | undefined;
}

/** What `commitEvidence` computed for one attempt of a guarded write. */
export interface CommittedEvidence {
	/** The row the facts reduced on: the stored row with the block applied. */
	row: OrderRecord;
	reduced: ReduceResult;
	/** The facts that reduced, after the plan check and with a typed block's proven captures. */
	facts: readonly OrderFact[];
	/** A block was raised (the ledger changed even when the reducer reports no patch). */
	blocked: boolean;
	/** The generation the raised block carries. */
	generation?: string | undefined;
}

/** Whether the row books capture `id` at the revision `plan` read it under. */
function atPlannedRevision(
	ledger: Ledger,
	provider: ReducerProvider,
	plan: EvidencePlan,
	id: string,
): boolean {
	const current = captureRevision(ledger.entries[ledgerKey(provider, { kind: "captured", id })]);
	return (plan.captures.get(id) ?? 0) === current;
}

/** The gross capture the row books for capture `id` (0 when it books none). */
function bookedMinorOf(ledger: Ledger, provider: ReducerProvider, id: string): number {
	const entry = ledger.entries[ledgerKey(provider, { kind: "captured", id })];
	return entry?.kind === "captured" ? bookedCaptureMinor(entry) : 0;
}

/**
 * The proven capture of each in-currency capture conflict a typed block carries (round 22, engine
 * important 6; round 23, engine important 10: on every path that applies a typed block), as captured
 * facts. A conflict for a capture whose revision moved on since the plan proves nothing now.
 *
 * Round 26 (engine blocker 4): each proof is judged on its own first. A proof larger than what the
 * order can capture for that payment beside its other captures (the order's amount less what they
 * book) cannot be true whatever else is booked: it is isolated, its dispute stands on the block, and
 * it never takes another capture's proof down with it. The remaining proofs book together when they
 * fit the order together. When individually feasible proofs compete for the same capacity, none of
 * them is booked: which one is true is the operator's call, and every dispute stays on the block.
 *
 * Round 27 (engine blocker 5): the joint check counts what each proof would actually add
 * (`effectiveAddition`), never a hypothetical increase. A capture an operator decided books its
 * decision whatever the proof says (a covered proof changes nothing, an uncovered one disputes it
 * again), so it adds nothing; a capture the block already disputes adds only up to its held proven
 * amount. A movement a standing decision already consumed therefore never competes with another
 * capture's proof.
 */
export function provenCaptureFacts(
	row: OrderRecord,
	provider: ReducerProvider,
	block: Pick<EvidenceBlock, "error" | "evidence">,
	plan: EvidencePlan,
): OrderFact[] {
	const ledger = readLedger(row.appliedOperations);
	const proven = new Map<string, number>();
	for (const conflict of [
		...discrepancyObservation(block.error).captures,
		...(block.evidence.captures ?? []),
	]) {
		if (conflict.currency !== row.currency) continue;
		if (!atPlannedRevision(ledger, provider, plan, conflict.id)) continue;
		const { provenMinor } = captureConflictRange(conflict);
		proven.set(conflict.id, Math.min(proven.get(conflict.id) ?? provenMinor, provenMinor));
	}
	const positive = [...proven].filter(([, amountMinor]) => amountMinor > 0);
	if (positive.length === 0) return [];
	const captured = deriveMoney(row, ledger, readCommands(row.moneyCommands)).captured;
	/** What each proof adds to the order's gross capture, when it fits beside the other captures. */
	const feasible = positive.flatMap(([id, amountMinor]) => {
		const booked = bookedMinorOf(ledger, provider, id);
		const ceiling = row.amountMinor - (captured - booked);
		return amountMinor <= ceiling
			? [{ id, amountMinor, adds: effectiveAddition(ledger, provider, id, amountMinor) }]
			: [];
	});
	const added = feasible.reduce((sum, proof) => sum + proof.adds, 0);
	// Feasible proofs that cannot all fit compete for the same capacity: none is booked.
	if (captured + added > row.amountMinor) return [];
	return feasible.map(({ id, amountMinor }) => ({
		kind: "captured",
		id,
		amountMinor,
		currency: row.currency,
	}));
}

/**
 * What a proof of `amountMinor` for capture `id` would add to what the order books (round 27, engine
 * blocker 5), following the capture's one transition (`transitionCapture` `report`): a decided capture
 * books its decision whatever the report says, so 0; a capture the block already disputes books at
 * most the larger of its held proven amount and its booking; any other capture books the larger of the
 * report and its booking.
 */
function effectiveAddition(
	ledger: Ledger,
	provider: ReducerProvider,
	id: string,
	amountMinor: number,
): number {
	const entry = ledger.entries[ledgerKey(provider, { kind: "captured", id })];
	const capture = entry?.kind === "captured" ? entry : undefined;
	if (capture?.decision) return 0;
	const booked = capture?.amountMinor ?? 0;
	const held = ledger.discrepancy?.captures?.[id];
	const proven = Math.min(held?.provenMinor ?? amountMinor, amountMinor);
	const books = held ? Math.min(amountMinor, Math.max(proven, booked)) : amountMinor;
	return Math.max(0, books - booked);
}

/** The hooks a reduction runs with. */
type CommitHooks = Pick<ReduceOptions, "owes" | "logger" | "now">;

/**
 * The one guarded commit of provider evidence (see the module comment), computed on `stored`, the
 * row the guarded write commits. Pure: the caller writes the patch (`evidencePatch`).
 */
export function commitEvidence(
	stored: OrderRecord,
	provider: ReducerProvider,
	input: EvidenceInput,
	hooks: CommitHooks,
): CommittedEvidence {
	const { plan } = input;
	const ledger = readLedger(stored.appliedOperations);
	const fresh = (id: string) => atPlannedRevision(ledger, provider, plan, id);
	/** Dropped capture evidence that says something other than the row books (round 25). */
	const lost = new Set<string>();
	// 1. Capture evidence read under an older revision than the committing row's is dropped.
	const facts: OrderFact[] = input.facts.filter((fact) => {
		if (fact.kind !== "captured" || fresh(fact.id)) return true;
		if (fact.amountMinor !== bookedMinorOf(ledger, provider, fact.id)) lost.add(fact.id);
		// Distinct from the reconciliation pass's own drop (`withoutStaleCaptures`, live run N15-1).
		hooks.logger.warn(
			`gcc-payments: evidence commit for order ${stored.id} dropped capture ${fact.id}'s report of ${fact.amountMinor} minor units: the capture changed at commit since the read planned (a confirmation, a decision or a dispute change)`,
		);
		return false;
	});
	if (input.block)
		for (const conflict of [
			...discrepancyObservation(input.block.error).captures,
			...(input.block.evidence.captures ?? []),
		])
			if (conflict.currency === stored.currency && !fresh(conflict.id)) {
				const { provenMinor, claimedMinor } = captureConflictRange(conflict);
				const booked = bookedMinorOf(ledger, provider, conflict.id);
				if (provenMinor !== booked || claimedMinor !== booked) lost.add(conflict.id);
			}
	// 3. A typed block's conflicts carry the plan (stale ones join nothing) and book their proven amount.
	const block = input.block
		? {
				...input.block,
				evidence: { ...input.block.evidence, capturePlan: plan.captures },
			}
		: undefined;
	if (block && block.bookProven !== false)
		facts.push(...provenCaptureFacts(stored, provider, block, plan));
	// 2. Capture proof: only whole evidence, only for captures still at their planned revision.
	const options: CommitOptions = { ...input.options };
	// Dropped evidence keeps a read due (round 25, engine blocker 1): the marker stands until complete
	// reads confirm and clear it, so a later write that settles everything else cannot drop the work.
	if (lost.size > 0) {
		// Logged whether or not the write already marks the read incomplete (live run N15-1), so every
		// stale drop that differs from the booking says what keeps the read due.
		const already = options.incompleteRead !== undefined;
		if (!already) options.incompleteRead = { generation: randomUUID() };
		hooks.logger.warn(
			`gcc-payments: order ${stored.id} keeps a provider read due: capture evidence for ${[...lost].join(", ")} was dropped as stale while it differs from what the order books${already ? " (the write already marks the read incomplete)" : ""}`,
		);
	}
	if (options.coveredCaptures !== undefined)
		options.coveredCaptures = new Set(
			input.whole ? [...options.coveredCaptures].filter((id) => fresh(id)) : [],
		);
	if (options.loweredCaptures !== undefined) {
		const lowered = new Map(
			input.whole ? [...options.loweredCaptures].filter(([id]) => fresh(id)) : [],
		);
		if (lowered.size > 0) options.loweredCaptures = lowered;
		else delete options.loweredCaptures;
	}
	// The block is raised first; a rejection whose every capture conflict is consumed raises nothing
	// and leaves the row as stored (round 24 w3).
	let row: OrderRecord = stored;
	let generation: string | undefined;
	if (block) {
		const minted = randomUUID();
		const raised = blockPatch(stored, block.error, block.evidence, minted, block.reason);
		if (raised.raised) {
			row = { ...stored, appliedOperations: raised.appliedOperations, updatedAt: raised.now };
			generation = minted;
		}
	}
	// 4. Every refund and capture moves through its one transition.
	const reduced = reduceFacts(row, provider, facts, { ...hooks, ...options });
	return { row, reduced, facts, blocked: generation !== undefined, generation };
}

/** The hooks of an endpoint's write: the configured callbacks and the request's logger. */
function hooksOf(ctx: GenericEndpointContext, engine: PaymentEngine): CommitHooks {
	return {
		owes: (type) => owesCallback(engine.callbacks, type),
		logger: ctx.context.logger,
	};
}

/**
 * `commitEvidence` as a write's patch: the reducer's patch, with the block's ledger when the facts
 * changed nothing else. Null when the write changes nothing.
 */
export function evidencePatch(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	stored: OrderRecord,
	input: EvidenceInput,
): Record<string, unknown> | null {
	return committedPatch(commitEvidence(stored, provider, input, hooksOf(ctx, engine)));
}

/** The patch a commit writes (`evidencePatch`), or null when it changes nothing. */
export function committedPatch(committed: CommittedEvidence): Record<string, unknown> | null {
	if (!committed.blocked && committed.reduced.patch === null) return null;
	return {
		updatedAt: new Date(),
		...(committed.blocked ? { appliedOperations: committed.row.appliedOperations } : {}),
		...committed.reduced.patch,
	};
}

/**
 * The patch that re-derives an order whose journal or ledger an operator's decision changed (round 24):
 * no provider evidence, so no plan, no facts and no block. The balances, status and callbacks follow
 * from the ledger as it now stands. Undefined when nothing changes.
 */
export function rederivePatch(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	order: OrderRecord,
): Record<string, unknown> | undefined {
	const reduced = reduceFacts(order, provider, [], hooksOf(ctx, engine));
	return reduced.patch === null ? undefined : { updatedAt: new Date(), ...reduced.patch };
}

/**
 * Whether `facts` would reduce on `row`, and what they would come to, without writing anything (round
 * 24): a read-only projection, for a check before a write (an observation's money) or a figure a write
 * is judged against (the money a pass commits). Throws what the reducer throws.
 */
export function projectFacts(
	row: OrderRecord,
	provider: ReducerProvider,
	facts: readonly OrderFact[],
): ReduceResult {
	return reduceFacts(row, provider, facts, { owes: () => false, logger: { warn() {} } });
}

/** What `commitBlock` books beside the block, and how. */
export interface BlockExtras {
	/** Facts the same write books (orders the call read that passed their checks). */
	facts?: readonly OrderFact[] | undefined;
	/** Reducer options the same write takes (the incomplete-discovery marker). */
	options?: CommitOptions | undefined;
}

/**
 * Records the block a typed provider error or a rejected write raised (rounds 23 and 24), through the
 * guarded commit, under the plan captured before the provider I/O: its in-currency proven captures
 * book in the same write, with the balances and callbacks they owe, `extras.facts` with them, and
 * stale capture conflicts are dropped. When that write is refused as a discrepancy, the block and its
 * independent proof are committed without `extras.facts` (round 25, engine blocker 2: an attached
 * order that repeats the refused refund cannot take the proof down with it), still under the plan,
 * and those facts stay on the block as evidence. Only when the proof itself cannot fit the order is
 * the block committed alone, with the cause in its reason: the operator's way out is
 * `admin.resolveCapture`, or `admin.resolveDiscrepancy` (which can also reject evidence that cannot
 * fit the order at all). Never throws. Returns the generation raised, or undefined when nothing was
 * raised (every conflict was stale) or the write failed (logged).
 */
export async function commitBlock(
	ctx: GenericEndpointContext,
	deps: { engine: PaymentEngine; provider: ReducerProvider },
	where: OrderWhere,
	error: Error,
	evidence: DiscrepancyEvidence,
	plan: EvidencePlan,
	extras: BlockExtras = {},
): Promise<string | undefined> {
	let generation: string | undefined;
	const write = (block: EvidenceBlock, facts: readonly OrderFact[]) =>
		mutateOrder<OrderRecord>(ctx, where, (row) => {
			const committed = commitEvidence(
				row,
				deps.provider,
				{ facts, block, plan, ...(extras.options ? { options: extras.options } : {}) },
				hooksOf(ctx, deps.engine),
			);
			generation = committed.generation;
			return committedPatch(committed);
		});
	/** Whether a write was refused as a discrepancy (anything else is rethrown). */
	const refusal = async (attempt: () => Promise<unknown>): Promise<Error | undefined> => {
		try {
			await attempt();
			return undefined;
		} catch (refused) {
			if (!isDiscrepancy(refused)) throw refused;
			generation = undefined;
			return refused;
		}
	};
	try {
		const extra = extras.facts ?? [];
		let refused = await refusal(() => write({ error, evidence }, extra));
		// The proof without the facts that came with it (round 25, engine blocker 2): what the call read
		// beside the block (an attached order repeating the refused refund) stays on it as evidence.
		if (refused !== undefined && extra.length > 0)
			refused = await refusal(() =>
				write(
					{
						error,
						evidence,
						reason: `${error.message}; the orders the reads returned could not be booked beside its proof (${refused?.message}): they stay on the block as evidence`,
					},
					[],
				),
			);
		if (refused !== undefined)
			await write(
				{
					error,
					evidence,
					bookProven: false,
					reason: `${error.message}; what it proves could not be booked beside the order's money (${refused.message}): decide the disputed capture, or lift the block (rejecting evidence that cannot fit the order)`,
				},
				[],
			);
	} catch (failure) {
		ctx.context.logger.error(
			`gcc-payments: could not record a provider discrepancy (refunds and voids stay as last accepted; the next read that sees it records it again): ${failure instanceof Error ? failure.message : failure}`,
		);
		return undefined;
	}
	if (generation !== undefined)
		ctx.context.logger.warn(
			`gcc-payments: refunds and voids are blocked until a consistent provider read: ${error.message}`,
		);
	return generation;
}

/**
 * Runs a write that applies provider evidence; a discrepancy it raises is recorded as a block
 * (`commitBlock`) under the same plan, with `evidence`, before it is rethrown.
 */
export async function blockingDiscrepancies<T>(
	ctx: GenericEndpointContext,
	deps: { engine: PaymentEngine; provider: ReducerProvider },
	where: OrderWhere,
	plan: EvidencePlan,
	run: () => Promise<T>,
	evidence: DiscrepancyEvidence = {},
): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (isDiscrepancy(error)) await commitBlock(ctx, deps, where, error, evidence, plan);
		throw error;
	}
}
