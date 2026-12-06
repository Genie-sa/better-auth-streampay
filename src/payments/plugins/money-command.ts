import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import {
	errorMessage,
	isDefinitiveRejection,
	observedOrderOf,
	PAYMENT_ERROR_CODES,
	type PaymentErrorCode,
} from "../core/errors";
import type { PaymentOrderState } from "../core/types";
import {
	confirmedKeysOf,
	heldRefundIds,
	keyCarriers,
	namingConflict,
	ownersOf,
	type RefundClaim,
	refundEntry,
	releasableHold,
	resultRefundIds,
} from "./attribution";
import { commandInputHash } from "./command-input";
import type { EvidenceWriter } from "./commit";
import {
	isDiscrepancyBlock,
	orderBlock,
	providerDiscrepancy,
	standingDiscrepancy,
} from "./discrepancy";
import {
	type CommandTarget,
	type CompletedCommand,
	completedEntry,
	dispatchMayBeActive,
	failedRefundTarget,
	type JournalEntry,
	type JournalOperation,
	type OperatorHold,
	type PendingCommand,
	type RefundBinding,
	type ReleasedCommand,
	readCommands,
	releasedKey,
} from "./journals";
import { whileRenewing } from "./lease";
import {
	cloneLedger,
	type Ledger,
	type RefundEntry,
	readLedger,
	refundView,
	writeLedger,
} from "./ledger";
import { type OrderRecord, sameIds } from "./order";
import { mutateOrder, ORDER_MODEL, type OrderWhere } from "./order-store";
import { isDiscrepancy } from "./validate";

type Rederive = (order: OrderRecord) => Record<string, unknown> | undefined;

function journalWrite(
	order: OrderRecord,
	journal: readonly JournalEntry[],
	rederive?: Rederive,
	ledger?: Ledger,
): Record<string, unknown> {
	const moneyCommands = journal.length > 0 ? JSON.stringify(journal) : null;
	const appliedOperations = ledger ? writeLedger(ledger) : (order.appliedOperations ?? null);
	const patch = rederive?.({ ...order, moneyCommands, appliedOperations });
	return {
		updatedAt: new Date(),
		...(ledger ? { appliedOperations } : {}),
		...patch,
		moneyCommands: patch?.moneyCommands ?? moneyCommands,
	};
}

export const DISPATCH_LEASE_MS = 60_000;
const LEASE_RENEW_MS = DISPATCH_LEASE_MS / 3;

export interface MoneyCommandSpec<Checked> {
	where: OrderWhere;
	operation: JournalOperation;
	reference: string;
	/** The canonical input. It must include the target provider order: it is part of the identity. */
	input: unknown;
	target: Omit<CommandTarget, "operation" | "reference" | "reservedAt">;
	check: (order: OrderRecord) => Checked;
	rederive: Rederive;
	writer: EvidenceWriter;
	unknownCode?: OutcomeUnknownCode;
}

export type OutcomeUnknownCode = Extract<
	PaymentErrorCode,
	"REFUND_OUTCOME_UNKNOWN" | "VOID_OUTCOME_UNKNOWN" | "CANCEL_OUTCOME_UNKNOWN"
>;

export interface Settlement<Response> {
	response: Response;
	record: Rederive;
	conflict?: string;
	derive?: string;
	refresh?: (saved: Record<string, unknown>, order: OrderRecord) => Record<string, unknown>;
	supersede?: true;
}

interface SendOptions {
	recoverable?: (error: unknown) => boolean;
	idempotent?: boolean;
}

export interface MoneyCommand<Checked> {
	readonly state: "reserved" | "pending";
	readonly entry: PendingCommand;
	readonly checked: Checked | undefined;
	send<Result>(request: () => Promise<Result>, options?: SendOptions): Promise<Result>;
	settle<Response extends object>(
		settlement: (order: OrderRecord) => Settlement<Response>,
	): Promise<Response>;
}

function commandConflict(
	message: string,
	commandId?: string,
	code: "MONEY_COMMAND_CONFLICT" | OutcomeUnknownCode = "MONEY_COMMAND_CONFLICT",
): APIError {
	return new APIError("CONFLICT", {
		message:
			code === "MONEY_COMMAND_CONFLICT"
				? message
				: `${PAYMENT_ERROR_CODES[code].message} (${message})`,
		code,
		...(commandId ? { commandId } : {}),
	});
}

function conflict(message: string, commandId?: string): never {
	throw commandConflict(message, commandId);
}

export async function runMoneyCommand<Response, Checked = undefined>(
	ctx: GenericEndpointContext,
	spec: MoneyCommandSpec<Checked> & {
		replay: (saved: Record<string, unknown>) => Response;
	},
	execute: (command: MoneyCommand<Checked>) => Promise<Response>,
): Promise<Response> {
	const reserved = await reserve(ctx, spec);
	if (reserved.kind === "completed") return spec.replay(reserved.result);
	let entry = reserved.entry;
	let owned = reserved.kind === "reserved";
	let sent = false;
	try {
		return await execute({
			state: reserved.kind,
			get entry() {
				return entry;
			},
			checked: reserved.checked,
			async send(request, options = {}) {
				const first = owned && !sent;
				if (!first) {
					if (!options.idempotent)
						throw new Error(
							"gcc-payments: a command whose outcome is uncertain must be verified, not resent",
						);
					const claim = await claimDispatch(
						ctx,
						spec.where,
						entry,
						(order) => void spec.check(order),
					);
					if (claim.kind === "busy")
						throw commandConflict(claim.reason, entry.id, spec.unknownCode);
					if (claim.kind === "refused") {
						if (isDiscrepancyBlock(claim.error)) throw claim.error;
						throw commandConflict(
							`the latest order no longer supports sending it again (${errorMessage(claim.error)}); it stays pending until a provider read or an operator resolves it`,
							entry.id,
							spec.unknownCode,
						);
					}
					entry = claim.entry;
					owned = true;
				}
				sent = true;
				try {
					return await sendUnderLease(ctx, spec.where, entry, request);
				} catch (error) {
					// The block is persisted first, so no other dispatch acts on the disputed balance.
					if (isDiscrepancy(error)) await spec.writer.block(error);
					const observed = observedOrderOf(error);
					let booked = false;
					if (first && isDefinitiveRejection(error) && !options.recoverable?.(error)) {
						booked = await removeCommand(
							ctx,
							spec.where,
							entry,
							observed ? (order) => spec.writer.observed(order, observed).patch : spec.rederive,
						);
						owned = false;
					}
					if (observed && !booked) await applyObserved(ctx, spec.where, observed, spec.writer);
					throw error;
				}
			},
			async settle(settlement) {
				const response = await settleCommand(ctx, spec.where, entry, settlement);
				owned = false;
				return response;
			},
		});
	} finally {
		if (owned) await endDispatch(ctx, spec.where, entry);
	}
}

type DispatchClaim =
	| { kind: "claimed"; entry: PendingCommand }
	| { kind: "busy"; reason: string }
	| { kind: "refused"; error: unknown };

export async function claimDispatch(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: PendingCommand,
	revalidate: (order: OrderRecord) => void,
): Promise<DispatchClaim> {
	let claim: DispatchClaim | undefined;
	await mutateOrder<OrderRecord>(ctx, where, (order) => {
		const now = Date.now();
		const journal = readCommands(order.moneyCommands);
		const index = journal.findIndex((candidate) => candidate.key === entry.key);
		const existing = journal[index];
		if (
			!existing ||
			existing.state !== "pending" ||
			existing.hash !== entry.hash ||
			existing.token !== entry.token
		) {
			claim = {
				kind: "busy",
				reason: "Another request has taken over this command; retry to verify it",
			};
			return null;
		}
		// A cancel moves no money and may be re-sent after its grace whatever the block.
		const active = dispatchMayBeActive(existing, now);
		const blocked =
			existing.operation === "refund" || existing.operation === "void"
				? orderBlock(order)
				: active
					? standingDiscrepancy(order)
					: undefined;
		if (blocked) {
			claim = {
				kind: "refused",
				error: providerDiscrepancy(order, { reason: blocked.reason, commandId: existing.id }),
			};
			return null;
		}
		if (active) {
			claim = {
				kind: "busy",
				reason: "A dispatch of this command may still be in flight; retry shortly",
			};
			return null;
		}
		const others = journal.filter((candidate) => candidate.key !== entry.key);
		try {
			revalidate({ ...order, moneyCommands: others.length > 0 ? JSON.stringify(others) : null });
		} catch (error) {
			claim = { kind: "refused", error };
			return null;
		}
		const claimed: PendingCommand = {
			...existing,
			token: randomUUID(),
			leaseUntil: now + DISPATCH_LEASE_MS,
		};
		journal[index] = claimed;
		claim = { kind: "claimed", entry: claimed };
		return { moneyCommands: JSON.stringify(journal), updatedAt: new Date() };
	});
	if (!claim) throw new Error("gcc-payments: money command dispatch claim produced no outcome");
	return claim;
}

async function updateOwned(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: PendingCommand,
	change: { lease: () => number } | { remove: Rederive },
): Promise<boolean> {
	const lease = "lease" in change ? change.lease : undefined;
	let updated = false;
	await mutateOrder<OrderRecord>(ctx, where, (order) => {
		updated = false;
		const journal = readCommands(order.moneyCommands);
		const index = journal.findIndex((candidate) => candidate.key === entry.key);
		const existing = journal[index];
		const live =
			existing?.state === "pending" ||
			(lease !== undefined && existing?.state === "completed" && existing.token !== undefined);
		if (!live || existing.hash !== entry.hash || existing.token !== entry.token) return null;
		if (lease) journal[index] = { ...existing, leaseUntil: lease() };
		else journal.splice(index, 1);
		updated = true;
		return journalWrite(order, journal, "remove" in change ? change.remove : undefined);
	});
	return updated;
}

export async function sendUnderLease<Result>(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: PendingCommand,
	request: () => Promise<Result>,
): Promise<Result> {
	return whileRenewing(
		request,
		() => updateOwned(ctx, where, entry, { lease: () => Date.now() + DISPATCH_LEASE_MS }),
		LEASE_RENEW_MS,
		(error) =>
			ctx.context.logger.warn(
				`gcc-payments: could not renew the dispatch lease of command ${entry.id}: ${errorMessage(error)}`,
			),
	);
}

export async function endDispatch(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: PendingCommand,
): Promise<void> {
	try {
		await updateOwned(ctx, where, entry, { lease: () => Date.now() });
	} catch (error) {
		ctx.context.logger.error(
			`gcc-payments: could not end the dispatch of command ${entry.id}: ${errorMessage(error)}`,
		);
	}
}

async function removeCommand(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: PendingCommand,
	rederive: Rederive,
): Promise<boolean> {
	try {
		return await updateOwned(ctx, where, entry, { remove: rederive });
	} catch (error) {
		ctx.context.logger.error(
			`gcc-payments: could not release command ${entry.id}: ${errorMessage(error)}`,
		);
		return false;
	}
}

async function applyObserved(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	observed: PaymentOrderState,
	writer: EvidenceWriter,
): Promise<void> {
	try {
		await mutateOrder<OrderRecord>(
			ctx,
			where,
			(order) => writer.observed(order, observed).patch ?? null,
		);
	} catch (error) {
		ctx.context.logger.warn(
			`gcc-payments: could not book the order the provider observed: ${errorMessage(error)}`,
		);
	}
}

function holdAfter(patch: Record<string, unknown>, key: string): CompletedCommand | undefined {
	if (typeof patch.moneyCommands !== "string") return undefined;
	const saved = readCommands(patch.moneyCommands).find((candidate) => candidate.key === key);
	return saved?.state === "completed" && saved.awaiting !== undefined ? saved : undefined;
}

export function isCommandConflict(error: unknown): error is APIError {
	return (
		error instanceof APIError &&
		typeof error.body === "object" &&
		error.body !== null &&
		Reflect.get(error.body, "code") === "MONEY_COMMAND_CONFLICT"
	);
}

export async function completedResult(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: Pick<PendingCommand, "id" | "key" | "hash">,
	by: "id" | "key",
): Promise<Record<string, unknown> | undefined> {
	const row = await ctx.context.adapter.findOne<OrderRecord>({
		model: ORDER_MODEL,
		where: where(),
	});
	const saved = row
		? readCommands(row.moneyCommands).find((candidate) =>
				by === "id" ? candidate.id === entry.id : candidate.key === entry.key,
			)
		: undefined;
	return saved?.state === "completed" && (by === "id" || saved.hash === entry.hash)
		? saved.result
		: undefined;
}

export async function settleCommand<Response extends object>(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: PendingCommand,
	settlement: (order: OrderRecord) => Settlement<Response>,
): Promise<Response> {
	let response: Response | undefined;
	let conflictReason: string | undefined;
	let failure: Error | undefined;
	const withResult = (journal: JournalEntry[], result: Record<string, unknown>) =>
		JSON.stringify(
			journal.map((candidate) => {
				if (candidate.key !== entry.key || candidate.state !== "completed") return candidate;
				const { failedTarget: _stale, ...rest } = candidate;
				const failedTarget = candidate.awaiting ? undefined : failedRefundTarget(entry, result);
				return { ...rest, result, ...(failedTarget ? { failedTarget } : {}) };
			}),
		);
	await mutateOrder<OrderRecord>(ctx, where, (order) => {
		response = undefined;
		conflictReason = undefined;
		failure = undefined;
		const journal = readCommands(order.moneyCommands);
		const index = journal.findIndex((candidate) => candidate.key === entry.key);
		const existing = journal[index];
		if (existing?.state === "completed" && existing.hash === entry.hash) {
			const settled = settlement(order);
			if (
				settled.supersede &&
				settled.conflict === undefined &&
				existing.binding !== undefined &&
				existing.awaiting === undefined
			) {
				response = settled.response;
				journal[index] = completedEntry(
					{ ...existing, operation: "refund", ...existing.binding },
					settled.response as Record<string, unknown>,
				);
				const patch = journalWrite(order, journal, settled.record);
				const reopened = holdAfter(patch, entry.key);
				if (reopened) response = reopened.result as Response;
				return patch;
			}
			const patch = settled.record(order);
			const after: OrderRecord = patch ? { ...order, ...patch } : order;
			const merged = readCommands(after.moneyCommands);
			const saved = merged.find((candidate) => candidate.key === entry.key);
			const current = saved?.state === "completed" ? saved.result : existing.result;
			const held =
				existing.awaiting !== undefined ||
				(saved?.state === "completed" && saved.awaiting !== undefined);
			const refreshed =
				settled.conflict || held ? current : (settled.refresh?.(current, after) ?? current);
			response = refreshed as Response;
			if (refreshed === current || saved?.state !== "completed") return patch ?? null;
			return { updatedAt: new Date(), ...patch, moneyCommands: withResult(merged, refreshed) };
		}
		const settled = settlement(order);
		if (!existing || existing.hash !== entry.hash || existing.state !== "pending")
			failure = new Error("gcc-payments: money command reservation changed");
		else if (existing.token !== entry.token)
			failure = new Error("gcc-payments: money command ownership changed");
		else if (settled.conflict !== undefined) conflictReason = settled.conflict;
		if (!existing || failure || conflictReason !== undefined) return settled.record(order) ?? null;
		if (settled.derive !== undefined) {
			const patch = settled.record(order) ?? null;
			const after =
				typeof patch?.moneyCommands === "string" ? readCommands(patch.moneyCommands) : journal;
			const derived = after.find((candidate) => candidate.key === entry.key);
			if (derived?.state === "completed") response = derived.result as Response;
			else conflictReason = settled.derive;
			return patch;
		}
		response = settled.response;
		journal[index] = completedEntry(existing, settled.response as Record<string, unknown>);
		const patch = journalWrite(order, journal, settled.record);
		const reopened = holdAfter(patch, entry.key);
		if (reopened) {
			response = reopened.result as Response;
			return patch;
		}
		if (settled.refresh && typeof patch.moneyCommands === "string") {
			const after = { ...order, ...patch } as OrderRecord;
			const refreshed = settled.refresh(settled.response as Record<string, unknown>, after);
			if (refreshed !== settled.response) {
				response = refreshed as Response;
				return {
					...patch,
					moneyCommands: withResult(readCommands(patch.moneyCommands), refreshed),
				};
			}
		}
		return patch;
	});
	if (failure) throw failure;
	if (conflictReason !== undefined) conflict(conflictReason, entry.id);
	if (response === undefined)
		throw new Error("gcc-payments: money command settlement produced no response");
	return response;
}

type Reserved<Checked> =
	| { kind: "reserved" | "pending"; entry: PendingCommand; checked?: Checked }
	| { kind: "completed"; result: Record<string, unknown> };

async function reserve<Checked>(
	ctx: GenericEndpointContext,
	spec: MoneyCommandSpec<Checked>,
): Promise<Reserved<Checked>> {
	const key = JSON.stringify([spec.operation, spec.reference]);
	const hash = commandInputHash(spec.input);
	let reserved: Reserved<Checked> | undefined;
	await mutateOrder<OrderRecord>(ctx, spec.where, (order) => {
		const journal = readCommands(order.moneyCommands);
		const existing = journal.find((entry) => entry.key === key);
		if (existing && existing.state !== "released") {
			if (
				existing.hash !== hash ||
				(existing.state === "pending" &&
					existing.providerOrderId !== undefined &&
					existing.providerOrderId !== spec.target.providerOrderId)
			)
				conflict("Money command reference was already used with different input");
			reserved =
				existing.state === "completed"
					? { kind: "completed", result: existing.result }
					: { kind: "pending", entry: existing };
			return null;
		}
		const blocking = journal.find((entry) => entry.state === "pending");
		if (blocking)
			conflict(
				"Another order operation is uncertain; verify it before issuing a new command",
				blocking.id,
			);
		const checked = spec.check(order);
		const now = Date.now();
		const entry: PendingCommand = {
			key,
			hash,
			id: randomUUID(),
			token: randomUUID(),
			leaseUntil: now + DISPATCH_LEASE_MS,
			state: "pending",
			operation: spec.operation,
			reference: spec.reference,
			reservedAt: now,
			...spec.target,
		};
		reserved = { kind: "reserved", entry, ...(checked !== undefined ? { checked } : {}) };
		return { moneyCommands: JSON.stringify([...journal, entry]), updatedAt: new Date() };
	});
	if (!reserved) throw new Error("gcc-payments: money command reservation produced no outcome");
	return reserved;
}

export type OperatorOutcome = "applied" | "not_applied";

export type OperatorResolution = "released" | "completed" | "updated" | "unchanged";

interface OperatorDecision {
	commandId: string;
	outcome: OperatorOutcome;
	refundIds: readonly string[];
	disownRefundIds?: readonly string[] | undefined;
	appliedResult: (entry: PendingCommand) => Record<string, unknown>;
	rederive: Rederive;
	actor: string;
	unshownRefundIds: readonly string[];
}

interface OperatorResolutionResult {
	command: OperatorResolution;
	operation: JournalOperation;
	reference: string;
	disownedRefundIds?: string[];
	overruledKeys?: string[];
}

function commandRequestKey(entry: JournalEntry, ledger: Ledger, refundIds: readonly string[]) {
	if (entry.state === "pending") return entry.requestKey;
	if (entry.state !== "completed") return undefined;
	const key =
		entry.awaiting?.requestKey ?? entry.binding?.requestKey ?? entry.failedTarget?.requestKey;
	if (key !== undefined) return key;
	for (const id of refundIds) {
		const request = refundEntry(ledger, id)?.request;
		if (request && !request.inferred) return request.key;
	}
	return undefined;
}

function decideOwnership(
	ledger: Ledger,
	refundIds: readonly string[],
	owner: { commandId: string | null; requestKey?: string | undefined },
	actor: string,
	options: { contestedOnly: boolean; reason?: string | undefined },
): string[] | undefined {
	const overruled = new Set<string>();
	const entries: RefundEntry[] = [];
	for (const id of refundIds) {
		const entry = refundEntry(ledger, id);
		if (!entry) continue;
		entries.push(entry);
		for (const key of confirmedKeysOf(refundView(entry).identity, entry))
			if (owner.commandId === null || key !== owner.requestKey) overruled.add(key);
	}
	const same = entries.every(
		(entry) =>
			entry.owner?.commandId === owner.commandId && entry.owner?.requestKey === owner.requestKey,
	);
	if (entries.length === 0 || (options.contestedOnly && overruled.size === 0) || same)
		return undefined;
	const decidedAt = new Date().toISOString();
	for (const entry of entries)
		entry.owner = {
			commandId: owner.commandId,
			...(owner.requestKey !== undefined ? { requestKey: owner.requestKey } : {}),
			decidedAt,
		};
	const keys = [...overruled].sort();
	ledger.refundOwnership = [
		...(ledger.refundOwnership ?? []),
		{
			id: randomUUID(),
			actor,
			decidedAt,
			refundIds: entries.map((entry) => entry.id).sort(),
			commandId: owner.commandId,
			...(owner.requestKey !== undefined ? { requestKey: owner.requestKey } : {}),
			overruledKeys: keys,
			...(options.reason !== undefined ? { reason: options.reason } : {}),
		},
	];
	return keys;
}

function notFound(): never {
	throw new APIError("NOT_FOUND", {
		message: PAYMENT_ERROR_CODES.MONEY_COMMAND_NOT_FOUND.message,
		code: "MONEY_COMMAND_NOT_FOUND",
	});
}

function commandIdentity(entry: JournalEntry): { operation: JournalOperation; reference: string } {
	if (
		(entry.state === "released" || entry.state === "pending") &&
		entry.operation &&
		entry.reference !== undefined
	)
		return { operation: entry.operation, reference: entry.reference };
	const [operation, reference] = JSON.parse(entry.key) as [JournalOperation, string];
	return { operation, reference };
}

function assertNameable(
	journal: readonly JournalEntry[],
	order: OrderRecord,
	self: JournalEntry,
	claim: RefundClaim,
	refundIds: readonly string[],
): void {
	const ledger = readLedger(order.appliedOperations);
	const problem = namingConflict(claim, refundIds, ledger, ownersOf(journal, ledger), self.id);
	const named =
		refundIds.length === 1 ? `Refund ${refundIds[0]}` : `Refunds ${refundIds.join(", ")}`;
	if (problem) conflict(`${named} cannot be this command's refund: ${problem}`, self.id);
}

function namedRefunds(refundIds: readonly string[]): Pick<OperatorHold, "refundId" | "refundIds"> {
	if (refundIds.length === 1 && refundIds[0] !== undefined) return { refundId: refundIds[0] };
	return refundIds.length > 1 ? { refundIds: [...refundIds] } : {};
}

function assertNoKeyCarrier(
	order: OrderRecord,
	claim: RefundClaim,
	commandId: string,
	disowned: readonly string[],
): void {
	const carriers = keyCarriers(readLedger(order.appliedOperations), claim);
	const confirmed = carriers.find((carrier) => carrier.confirmed);
	if (confirmed)
		conflict(
			`The provider recorded refund ${confirmed.refundId} under this command's request key, confirmed, so it did not "not apply"; it cannot be released. If you verified on the provider dashboard that this refund belongs to another command or to no command, record an ownership decision with resolve-refund-owner first, then retry not_applied`,
			commandId,
		);
	const observed = carriers.map((carrier) => carrier.refundId);
	const unknown = disowned.find((id) => !observed.includes(id));
	if (unknown !== undefined)
		conflict(
			`Refund ${unknown} does not carry this command's request key as an observed-only record, so there is no association to disown`,
			commandId,
		);
	const remaining = observed.filter((id) => !disowned.includes(id));
	if (remaining.length > 0)
		conflict(
			`The provider recorded refund ${remaining.join(", ")} under this command's request key, only observed, so it may not "not apply". If you verified on the provider dashboard that the command's request never landed and ${remaining.length === 1 ? "that refund is" : "those refunds are"} not its, release it with not_applied and disownRefundIds: [${remaining.map((id) => JSON.stringify(id)).join(", ")}]`,
			commandId,
		);
}

function releasedRecord(
	entry: JournalEntry,
	identity: { operation: JournalOperation; reference: string },
	disowned: readonly string[],
	requestKey: string | undefined,
	unshown?: { refundIds: readonly string[]; actor: string },
): ReleasedCommand {
	return {
		key: releasedKey(entry.id),
		hash: entry.hash,
		id: entry.id,
		state: "released",
		...identity,
		...(disowned.length > 0
			? {
					disownedRefundIds: [...disowned].sort(),
					...(requestKey !== undefined ? { requestKey } : {}),
				}
			: {}),
		...(unshown && unshown.refundIds.length > 0
			? { unshownRefundIds: [...unshown.refundIds].sort(), actor: unshown.actor }
			: {}),
	};
}

function operatorHold(entry: PendingCommand, refundIds: readonly string[]): OperatorHold {
	const {
		key: _key,
		hash: _hash,
		id: _id,
		token: _token,
		leaseUntil: _lease,
		state: _state,
		...target
	} = entry;
	return { ...target, ...namedRefunds(refundIds) };
}

export async function resolveByOperator(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	decision: OperatorDecision,
): Promise<OperatorResolutionResult> {
	let resolved: OperatorResolutionResult | undefined;
	await mutateOrder<OrderRecord>(ctx, where, (order) => {
		const journal = readCommands(order.moneyCommands);
		const index = journal.findIndex((candidate) => candidate.id === decision.commandId);
		const entry = journal[index];
		if (!entry) notFound();
		const identity = commandIdentity(entry);
		let overruled: string[] | undefined;
		const answer = (command: OperatorResolution, extra: { disownedRefundIds?: string[] } = {}) => {
			resolved = {
				command,
				...identity,
				...(overruled ? { overruledKeys: overruled } : {}),
				...extra,
			};
		};
		const ledger = cloneLedger(readLedger(order.appliedOperations));
		const own = (refundIds: readonly string[], requestKey: string | undefined) => {
			overruled = decideOwnership(
				ledger,
				refundIds,
				{ commandId: entry.id, requestKey },
				decision.actor,
				{ contestedOnly: true },
			);
			return overruled !== undefined;
		};
		const write = (decided: boolean) =>
			journalWrite(order, journal, decision.rederive, decided ? ledger : undefined);
		const named = [...new Set(decision.refundIds)];
		const disowned = [...new Set(decision.disownRefundIds ?? [])];
		if ((named.length > 0 || disowned.length > 0) && identity.operation !== "refund")
			throw new APIError("BAD_REQUEST", {
				message: `${named.length > 0 ? "refundId" : "disownRefundIds"} applies only to a refund command`,
				code: "INVALID_RESOURCE_ID",
			});
		if (entry.state === "released") {
			if (decision.outcome === "applied")
				conflict("This command was released; it cannot be marked applied", entry.id);
			answer(
				"unchanged",
				entry.disownedRefundIds ? { disownedRefundIds: [...entry.disownedRefundIds] } : {},
			);
			return null;
		}
		if (entry.state === "completed") {
			const unshown = new Set(decision.unshownRefundIds);
			const provisional = entry.awaiting === undefined ? entry.binding : undefined;
			const releasable =
				entry.awaiting && releasableHold(entry.awaiting, ledger, unshown)
					? entry.awaiting
					: undefined;
			if (dispatchMayBeActive(entry))
				conflict("A dispatch of this command may still be in flight; retry shortly", entry.id);
			if (decision.outcome === "not_applied") {
				const target = provisional ?? releasable;
				if (!target)
					conflict(
						entry.awaiting?.operation === "refund" && heldRefundIds(entry.awaiting).length > 0
							? "This command already has a verified result; it cannot be released while a refund its hold names is recorded live, or is unrecorded and its own read shows money or could not be made"
							: "This command already has a verified result; it cannot be released",
						entry.id,
					);
				assertNoKeyCarrier(order, target, entry.id, disowned);
				journal[index] = releasedRecord(entry, identity, disowned, target.requestKey, {
					refundIds: releasable ? heldRefundIds(releasable).filter((id) => unshown.has(id)) : [],
					actor: decision.actor,
				});
				answer("released");
				return write(false);
			}
			answer("unchanged");
			if (named.length === 0) return null;
			const applied = (target: RefundBinding) =>
				decision.appliedResult({
					...target,
					key: entry.key,
					hash: entry.hash,
					id: entry.id,
					state: "pending",
					operation: "refund",
				});
			if (provisional) {
				const { binding, unproven: _unproven, ...rest } = entry;
				const recorded = resultRefundIds(entry.result);
				const confirms = sameIds(named, recorded);
				const rejected = recorded.filter((id) => !named.includes(id));
				const hold: OperatorHold = {
					operation: "refund",
					...binding,
					...namedRefunds(named),
					...(!confirms && rejected.length > 0 ? { rejectedRefundIds: rejected } : {}),
				};
				if (!confirms) assertNameable(journal, order, entry, hold, named);
				const decided = own(named, provisional.requestKey);
				journal[index] = {
					...rest,
					...(confirms ? {} : { result: applied(provisional) }),
					awaiting: hold,
				};
				answer("updated");
				return write(decided);
			}
			if (!entry.awaiting) {
				const recorded = resultRefundIds(entry.result);
				const covered = named.every((id) => recorded.includes(id));
				const failed = entry.failedTarget;
				if (!covered && failed) {
					const hold: OperatorHold = { operation: "refund", ...failed, ...namedRefunds(named) };
					assertNameable(journal, order, entry, hold, named);
					const decided = own(named, failed.requestKey);
					const { failedTarget: _failed, ...rest } = entry;
					journal[index] = { ...rest, result: applied(failed), awaiting: hold };
					answer("updated");
					return write(decided);
				}
				if (!covered)
					conflict(
						"This command's refund is already recorded; a refund ID cannot change it",
						entry.id,
					);
			}
			if (!entry.awaiting || sameIds(heldRefundIds(entry.awaiting), named)) {
				const key = entry.awaiting
					? entry.awaiting.requestKey
					: commandRequestKey(entry, ledger, named);
				if (!own(named, key)) return null;
				answer("updated");
				return write(true);
			}
			assertNameable(journal, order, entry, entry.awaiting, named);
			const decided = own(named, entry.awaiting.requestKey);
			const {
				refundId: _refundId,
				refundIds: _refundIds,
				rejectedRefundIds,
				...target
			} = entry.awaiting;
			const rejected = (rejectedRefundIds ?? []).filter((id) => !named.includes(id));
			journal[index] = {
				...entry,
				result: { ...entry.result, refundId: named[0] },
				awaiting: {
					...target,
					...namedRefunds(named),
					...(rejected.length > 0 ? { rejectedRefundIds: rejected } : {}),
				},
			};
			answer("updated");
			return write(decided);
		}
		if (dispatchMayBeActive(entry))
			conflict("A dispatch of this command may still be in flight; retry shortly", entry.id);
		if (decision.outcome === "not_applied") {
			if (identity.operation === "refund") assertNoKeyCarrier(order, entry, entry.id, disowned);
			journal[index] = releasedRecord(entry, identity, disowned, entry.requestKey);
			answer("released");
			return write(false);
		}
		if (named.length > 0) assertNameable(journal, order, entry, entry, named);
		const decided = named.length > 0 && own(named, entry.requestKey);
		journal[index] = completedEntry(
			entry,
			decision.appliedResult(entry),
			operatorHold(entry, named),
		);
		answer("completed");
		return write(decided);
	});
	if (!resolved) throw new Error("gcc-payments: operator resolution produced no outcome");
	const done: OperatorResolutionResult = resolved;
	const disowned = [...new Set(decision.disownRefundIds ?? [])].sort();
	if (done.command === "released" && disowned.length > 0) {
		done.disownedRefundIds = disowned;
		ctx.context.logger.warn(
			`gcc-payments: an operator released refund command ${decision.commandId} as not applied, disowning refund ${disowned.join(", ")} that carried its request key only as observed; the refunds stay booked under their native IDs`,
		);
	}
	const unshown = [...new Set(decision.unshownRefundIds)].sort();
	if (done.command === "released" && unshown.length > 0)
		ctx.context.logger.warn(
			`gcc-payments: an operator (${decision.actor}) released refund command ${decision.commandId} as not applied; its hold named refund ${unshown.join(", ")}, which the order never recorded and whose own provider read showed no money`,
		);
	if (done.overruledKeys)
		ctx.context.logger.warn(
			`gcc-payments: an operator (${decision.actor}) decided that refund ${[...new Set(decision.refundIds)].join(", ")} belongs to command ${decision.commandId}, overruling the confirmed request key ${done.overruledKeys.join(", ")}; see order.refundOwnership`,
		);
	return done;
}

interface RefundOwnerDecision {
	refundIds: readonly string[];
	commandId: string | null;
	actor: string;
	reason?: string | undefined;
	rederive: Rederive;
}

interface RefundOwnerResult {
	decided: boolean;
	overruledKeys: string[];
}

export async function resolveRefundOwner(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	decision: RefundOwnerDecision,
): Promise<RefundOwnerResult> {
	let result: RefundOwnerResult | undefined;
	const ids = [...new Set(decision.refundIds)];
	await mutateOrder<OrderRecord>(ctx, where, (order) => {
		const journal = readCommands(order.moneyCommands);
		const ledger = cloneLedger(readLedger(order.appliedOperations));
		const missing = ids.find((id) => refundEntry(ledger, id) === undefined);
		if (missing !== undefined)
			conflict(
				`The order records no refund ${missing}; an ownership decision needs a recorded refund`,
			);
		let requestKey: string | undefined;
		if (decision.commandId !== null) {
			const winner = journal.find((candidate) => candidate.id === decision.commandId);
			if (!winner) notFound();
			if (commandIdentity(winner).operation !== "refund")
				throw new APIError("BAD_REQUEST", {
					message: "An ownership decision names a refund command",
					code: "INVALID_RESOURCE_ID",
				});
			if (winner.state === "released")
				conflict("This command was released; it cannot own a refund", winner.id);
			if (dispatchMayBeActive(winner))
				conflict("A dispatch of this command may still be in flight; retry shortly", winner.id);
			requestKey = commandRequestKey(winner, ledger, ids);
		}
		const recorded = new Map<string, string>();
		for (const entry of journal)
			if (entry.state === "completed" && entry.id !== decision.commandId)
				for (const id of entry.awaiting
					? heldRefundIds(entry.awaiting)
					: resultRefundIds(entry.result))
					recorded.set(id, entry.id);
		const named = ids.find((id) => recorded.has(id));
		if (named !== undefined)
			conflict(
				`Command ${recorded.get(named)}'s result or hold names refund ${named}, and that is the earlier word. A verified result cannot be released or renamed: record that refund for command ${recorded.get(named)} instead (this endpoint with its commandId, or resolve-command applied naming the refund for it), which overrules every other request's key on it so another command can be released with not_applied. A hold can be corrected with resolve-command applied naming its right refunds`,
				decision.commandId ?? undefined,
			);
		const overruled = decideOwnership(
			ledger,
			ids,
			{ commandId: decision.commandId, requestKey },
			decision.actor,
			{ contestedOnly: false, reason: decision.reason },
		);
		result = { decided: overruled !== undefined, overruledKeys: overruled ?? [] };
		if (overruled === undefined) return null;
		return journalWrite(order, journal, decision.rederive, ledger);
	});
	if (!result) throw new Error("gcc-payments: ownership decision produced no outcome");
	if (result.decided)
		ctx.context.logger.warn(
			`gcc-payments: an operator (${decision.actor}) decided that refund ${ids.join(", ")} belongs to ${decision.commandId === null ? "no command" : `command ${decision.commandId}`}${result.overruledKeys.length > 0 ? `, overruling the confirmed request key ${result.overruledKeys.join(", ")}` : ""}; see order.refundOwnership`,
		);
	return result;
}
