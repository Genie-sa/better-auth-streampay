// The one guarded commit for provider evidence. Only this module runs the reducer or raises a
// discrepancy block, and a source test enforces that.
import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { captureConflictRange, discrepancyObservation, errorMessage } from "../core/errors";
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

// Capture revisions read before the provider I/O. Only `evidencePlan` and `ledgerPlan` make one, so a
// write cannot invent a plan after its read.
export interface EvidencePlan {
	readonly captures: ReadonlyMap<string, number>;
	readonly [PLANNED]: true;
}

export function evidencePlan(order: Pick<OrderRecord, "appliedOperations">): EvidencePlan {
	return ledgerPlan(readLedger(order.appliedOperations));
}

export function ledgerPlan(ledger: Ledger): EvidencePlan {
	return { captures: captureRevisions(ledger) } as unknown as EvidencePlan;
}

export function captureRevisions(ledger: Ledger): Map<string, number> {
	const revisions = new Map<string, number>();
	for (const entry of Object.values(ledger.entries))
		if (entry.kind === "captured") revisions.set(entry.id, captureRevision(entry));
	return revisions;
}

export type CommitOptions = Pick<
	ReduceOptions,
	| "clearsDiscrepancy"
	| "resolution"
	| "coveredCaptures"
	| "loweredCaptures"
	| "incompleteRead"
	| "clearsIncompleteRead"
>;

export interface EvidenceBlock {
	error: Error;
	evidence: DiscrepancyEvidence;
	reason?: string | undefined;
	bookProven?: boolean | undefined;
}

export interface EvidenceInput {
	facts: readonly OrderFact[];
	options?: CommitOptions | undefined;
	block?: EvidenceBlock | undefined;
	plan: EvidencePlan;
	// Only whole evidence may confirm or lower a disputed capture.
	whole?: boolean | undefined;
}

export interface CommittedEvidence {
	row: OrderRecord;
	reduced: ReduceResult;
	facts: readonly OrderFact[];
	blocked: boolean;
	generation?: string | undefined;
}

function atPlannedRevision(
	ledger: Ledger,
	provider: ReducerProvider,
	plan: EvidencePlan,
	id: string,
): boolean {
	const current = captureRevision(ledger.entries[ledgerKey(provider, { kind: "captured", id })]);
	return (plan.captures.get(id) ?? 0) === current;
}

function bookedMinorOf(ledger: Ledger, provider: ReducerProvider, id: string): number {
	const entry = ledger.entries[ledgerKey(provider, { kind: "captured", id })];
	return entry?.kind === "captured" ? bookedCaptureMinor(entry) : 0;
}

// A proof larger than the order can capture beside its other captures is isolated and never takes
// another proof down. Feasible proofs that compete for the same capacity book none: the operator decides.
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

// A decided capture books its decision whatever the report says, so it adds 0. A disputed one books at
// most the larger of its held proven amount and its booking.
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

type CommitHooks = Pick<ReduceOptions, "owes" | "logger" | "now">;

export function commitEvidence(
	stored: OrderRecord,
	provider: ReducerProvider,
	input: EvidenceInput,
	hooks: CommitHooks,
): CommittedEvidence {
	const { plan } = input;
	const ledger = readLedger(stored.appliedOperations);
	const fresh = (id: string) => atPlannedRevision(ledger, provider, plan, id);
	const lost = new Set<string>();
	// Capture evidence read under an older revision than the committing row's is dropped.
	const facts: OrderFact[] = input.facts.filter((fact) => {
		if (fact.kind !== "captured" || fresh(fact.id)) return true;
		if (fact.amountMinor !== bookedMinorOf(ledger, provider, fact.id)) lost.add(fact.id);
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
	const block = input.block
		? {
				...input.block,
				evidence: { ...input.block.evidence, capturePlan: plan.captures },
			}
		: undefined;
	if (block && block.bookProven !== false)
		facts.push(...provenCaptureFacts(stored, provider, block, plan));
	// Capture proof needs whole evidence, and only for captures still at their planned revision.
	const options: CommitOptions = { ...input.options };
	// Dropped evidence keeps a read due: the marker stands until complete reads clear it.
	if (lost.size > 0) {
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
	// A rejection whose every capture conflict is consumed raises nothing and leaves the row as stored.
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
	const reduced = reduceFacts(row, provider, facts, { ...hooks, ...options });
	return { row, reduced, facts, blocked: generation !== undefined, generation };
}

function hooksOf(ctx: GenericEndpointContext, engine: PaymentEngine): CommitHooks {
	return {
		owes: (type) => owesCallback(engine.callbacks, type),
		logger: ctx.context.logger,
	};
}

export function evidencePatch(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	stored: OrderRecord,
	input: EvidenceInput,
): Record<string, unknown> | null {
	return committedPatch(commitEvidence(stored, provider, input, hooksOf(ctx, engine)));
}

export function committedPatch(committed: CommittedEvidence): Record<string, unknown> | null {
	if (!committed.blocked && committed.reduced.patch === null) return null;
	return {
		updatedAt: new Date(),
		...(committed.blocked ? { appliedOperations: committed.row.appliedOperations } : {}),
		...committed.reduced.patch,
	};
}

export function rederivePatch(
	ctx: GenericEndpointContext,
	engine: PaymentEngine,
	provider: ReducerProvider,
	order: OrderRecord,
): Record<string, unknown> | undefined {
	const reduced = reduceFacts(order, provider, [], hooksOf(ctx, engine));
	return reduced.patch === null ? undefined : { updatedAt: new Date(), ...reduced.patch };
}

export function projectFacts(
	row: OrderRecord,
	provider: ReducerProvider,
	facts: readonly OrderFact[],
): ReduceResult {
	return reduceFacts(row, provider, facts, { owes: () => false, logger: { warn() {} } });
}

export interface BlockExtras {
	facts?: readonly OrderFact[] | undefined;
	options?: CommitOptions | undefined;
}

// When the write is refused as a discrepancy, the block and its proof commit without `extras.facts`,
// so an attached order that repeats the refused refund cannot take the proof down. Never throws.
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
			`gcc-payments: could not record a provider discrepancy (refunds and voids stay as last accepted; the next read that sees it records it again): ${errorMessage(failure)}`,
		);
		return undefined;
	}
	if (generation !== undefined)
		ctx.context.logger.warn(
			`gcc-payments: refunds and voids are blocked until a consistent provider read: ${error.message}`,
		);
	return generation;
}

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
