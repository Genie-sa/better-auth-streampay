import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import {
	type CaptureConflict,
	captureConflictRange,
	discrepancyObservation,
	errorMessage,
} from "../core/errors";
import { ledgerKey } from "../core/ledger";
import type { PaymentOrderState } from "../core/types";
import type { PaymentEngine } from "../plugin-types";
import { owesCallback } from "./callbacks";
import {
	blockPatch,
	type DiscrepancyEvidence,
	observationEvidence,
	snapshotEvidence,
} from "./discrepancy";
import { readCommands } from "./journals";
import {
	bookedCaptureMinor,
	captureRevision,
	deriveMoney,
	type Ledger,
	readLedger,
} from "./ledger";
import { checkedObservation, type Discovery, discoveryDue, joinDiscovery } from "./observation";
import {
	type OrderFact,
	type OrderRecord,
	type ReduceOptions,
	type ReduceResult,
	type ReducerProvider,
	reduceFacts,
} from "./order";
import { mutatedRow, mutateOrder, ORDER_MODEL, type OrderWhere } from "./order-store";
import { snapshotFacts } from "./snapshot";
import { isDiscrepancy } from "./validate";

declare const PLANNED: unique symbol;

// Capture revisions read before the provider I/O. Only `evidencePlan` and `ledgerPlan` make one.
export interface EvidencePlan {
	readonly captures: ReadonlyMap<string, number>;
	readonly [PLANNED]: true;
}

export function evidencePlan(order: Pick<OrderRecord, "appliedOperations">): EvidencePlan {
	return ledgerPlan(readLedger(order.appliedOperations));
}

export function ledgerPlan(ledger: Ledger): EvidencePlan {
	const captures = new Map<string, number>();
	for (const entry of Object.values(ledger.entries))
		if (entry.kind === "captured") captures.set(entry.id, captureRevision(entry));
	return { captures } as unknown as EvidencePlan;
}

type CommitOptions = Pick<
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

interface EvidenceInput {
	facts: readonly OrderFact[];
	options?: CommitOptions | undefined;
	block?: EvidenceBlock | undefined;
	plan: EvidencePlan;
	whole?: boolean | undefined;
}

interface CommittedEvidence {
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

function provenCaptureFacts(
	row: OrderRecord,
	provider: ReducerProvider,
	ledger: Ledger,
	conflicts: readonly CaptureConflict[],
	fresh: (id: string) => boolean,
): OrderFact[] {
	const proven = new Map<string, number>();
	for (const conflict of conflicts) {
		if (conflict.currency !== row.currency || !fresh(conflict.id)) continue;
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
	const facts: OrderFact[] = input.facts.filter((fact) => {
		if (fact.kind !== "captured" || fresh(fact.id)) return true;
		if (fact.amountMinor !== bookedMinorOf(ledger, provider, fact.id)) lost.add(fact.id);
		hooks.logger.warn(
			`gcc-payments: evidence commit for order ${stored.id} dropped capture ${fact.id}'s report of ${fact.amountMinor} minor units: the capture changed at commit since the read planned (a confirmation, a decision or a dispute change)`,
		);
		return false;
	});
	const conflicts = input.block
		? [
				...discrepancyObservation(input.block.error).captures,
				...(input.block.evidence.captures ?? []),
			]
		: [];
	for (const conflict of conflicts)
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
		facts.push(...provenCaptureFacts(stored, provider, ledger, conflicts, fresh));
	const options: CommitOptions = { ...input.options };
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

interface BlockExtras {
	facts?: readonly OrderFact[] | undefined;
	options?: CommitOptions | undefined;
}

interface ObservedPatch {
	patch?: Record<string, unknown> | undefined;
	rejected?: EvidenceBlock | undefined;
}

export type ObservationOutcome = "applied" | "blocked" | "failed";

export interface ApplyFactsResult {
	order: OrderRecord;
	previous: OrderRecord;
	changed: boolean;
	status: string;
}

export interface EvidenceWriter {
	readonly plan: EvidencePlan;
	facts(
		row: OrderRecord,
		facts: readonly OrderFact[],
		discovery?: Discovery,
		block?: EvidenceBlock,
	): Record<string, unknown> | undefined;
	observed(
		row: OrderRecord,
		observed: PaymentOrderState | undefined,
		facts?: readonly OrderFact[],
	): ObservedPatch;
	apply(
		observed: PaymentOrderState | undefined,
		options?: { searched?: boolean },
	): Promise<ObservationOutcome>;
	commit(
		input: (row: OrderRecord) => Omit<EvidenceInput, "plan">,
		extra?: (row: OrderRecord, reduced: ReduceResult) => Record<string, unknown>,
	): Promise<ApplyFactsResult>;
	block(
		error: Error,
		evidence?: DiscrepancyEvidence,
		extras?: BlockExtras,
	): Promise<string | undefined>;
	guard<T>(run: () => Promise<T>, evidence?: DiscrepancyEvidence): Promise<T>;
	reload(): Promise<EvidenceWriter>;
}

// Open it before the provider I/O: the commit drops capture money read under an older revision.
export function openEvidence(
	ctx: GenericEndpointContext,
	deps: { engine: PaymentEngine; provider: ReducerProvider },
	where: OrderWhere,
	from: EvidencePlan | Pick<OrderRecord, "appliedOperations">,
): EvidenceWriter {
	const { provider } = deps;
	const plan = "captures" in from ? from : evidencePlan(from);
	const commit = (row: OrderRecord, input: Omit<EvidenceInput, "plan">) =>
		commitEvidence(row, provider, { ...input, plan }, hooksOf(ctx, deps.engine));
	const facts: EvidenceWriter["facts"] = (row, list, discovery = {}, block) =>
		committedPatch(
			commit(row, {
				facts: list,
				block,
				...(discovery.incompleteRead
					? { options: { incompleteRead: discovery.incompleteRead } }
					: {}),
			}),
		) ?? undefined;
	const observedPatch = (
		row: OrderRecord,
		observed: PaymentOrderState | undefined,
		list: readonly OrderFact[],
		searched?: boolean,
	): ObservedPatch => {
		const checked = checkedObservation(
			ctx,
			provider,
			{ providerOrderId: row.providerOrderId ?? observed?.providerOrderId },
			row,
			row.currency,
			observed,
			searched,
		);
		const blocked = (discovery: Discovery, rejection: EvidenceBlock | undefined) => {
			if (rejection)
				ctx.context.logger.warn(
					`gcc-payments: refunds and voids are blocked until a consistent provider read: ${rejection.error.message}`,
				);
			return { patch: facts(row, list, discovery, rejection), rejected: rejection };
		};
		const { discovery } = checked;
		if (!checked.snapshot)
			return blocked(
				discovery,
				checked.discrepancy
					? { error: checked.discrepancy, evidence: checked.evidence ?? {} }
					: undefined,
			);
		try {
			return { patch: facts(row, [...snapshotFacts(row, checked.snapshot), ...list], discovery) };
		} catch (error) {
			if (!isDiscrepancy(error)) throw error;
			// The observation fits alone but not beside this write's facts: the facts land and it holds the block.
			return blocked(joinDiscovery(discovery, discoveryDue()), {
				error,
				evidence: snapshotEvidence(row, checked.snapshot, discoveryDue().incompleteRead),
			});
		}
	};
	const block: EvidenceWriter["block"] = async (error, evidence = {}, extras = {}) => {
		let generation: string | undefined;
		const write = (raised: EvidenceBlock, list: readonly OrderFact[]) =>
			mutateOrder<OrderRecord>(ctx, where, (row) => {
				const committed = commit(row, { facts: list, block: raised, options: extras.options });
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
	};
	const writer: EvidenceWriter = {
		plan,
		facts,
		observed: (row, observed, list = []) => observedPatch(row, observed, list),
		async apply(observed, { searched = false } = {}) {
			if (!observed && !searched) return "applied";
			let rejected: EvidenceBlock | undefined;
			try {
				await mutateOrder<OrderRecord>(ctx, where, (row) => {
					const written = observedPatch(row, observed, [], searched);
					rejected = written.rejected;
					return written.patch ?? null;
				});
			} catch (error) {
				if (isDiscrepancy(error)) {
					await block(
						error,
						observed ? { ...observationEvidence(observed), ...discoveryDue() } : discoveryDue(),
					);
					return "blocked";
				}
				ctx.context.logger.warn(
					`gcc-payments: could not apply the order ${provider.id} observed: ${errorMessage(error)}`,
				);
				return "failed";
			}
			return rejected ? "blocked" : "applied";
		},
		async commit(input, extra) {
			let changed = false;
			let status = "";
			const result = await mutateOrder<OrderRecord>(ctx, where, (stored) => {
				const { row, reduced, blocked } = commit(stored, input(stored));
				status = reduced.status;
				const additional = extra?.(row, reduced) ?? {};
				changed = reduced.patch !== null || Object.keys(additional).length > 0 || blocked;
				if (!changed) return null;
				return {
					updatedAt: new Date(),
					...(blocked ? { appliedOperations: row.appliedOperations } : {}),
					...reduced.patch,
					...additional,
				};
			});
			return {
				order: mutatedRow(result),
				previous: result.previous,
				changed,
				status: status || result.previous.status,
			};
		},
		block,
		async guard(run, evidence = {}) {
			try {
				return await run();
			} catch (error) {
				if (isDiscrepancy(error)) await block(error, evidence);
				throw error;
			}
		},
		async reload() {
			const row = await ctx.context.adapter.findOne<OrderRecord>({
				model: ORDER_MODEL,
				where: where(),
			});
			return row ? openEvidence(ctx, deps, where, row) : writer;
		},
	};
	return writer;
}
