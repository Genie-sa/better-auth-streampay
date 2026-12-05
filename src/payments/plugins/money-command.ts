import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import {
	isDefinitiveRejection,
	observedOrderOf,
	PAYMENT_ERROR_CODES,
	type PaymentErrorCode,
	PaymentProviderError,
} from "../core/errors";
import { ledgerKey } from "../core/ledger";
import type { PaymentProvider } from "../core/provider";
import type { PaymentMoneyOperation, PaymentOrderState, PaymentRefundLookup } from "../core/types";
import {
	attributionRules,
	confirmedKeysOf,
	heldRefundIds,
	keyCarriers,
	matchClaim,
	matchOperations,
	namingConflict,
	ownersOf,
	type RefundClaim,
	releasableHold,
	resultRefundIds,
} from "./attribution";
import { commandInputHash } from "./command-input";
import {
	isDiscrepancyBlock,
	observationEvidence,
	orderBlock,
	providerDiscrepancy,
	snapshotEvidence,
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
	recordFact,
	refundView,
	writeLedger,
} from "./ledger";
import {
	checkObservation,
	discoveryDue,
	type LookupObservation,
	type ObservedPatch,
	snapshotDescribes,
	snapshotProblem,
} from "./observation";
import type { OrderRecord, ReducerProvider } from "./order";
import { mutateOrder, type OrderWhere } from "./order-store";
import { isDiscrepancy, keyObserved, requestProblem, validOperation } from "./validate";

export {
	commandRefundRequest,
	type RefundClaim,
	refundResponse,
	refundStateOf,
} from "./attribution";
export type { JournalOperation, PendingCommand } from "./journals";
export {
	checkObservation,
	factsPatch,
	type LookupObservation,
	lookupDiscovery,
	snapshotDiscovery,
} from "./observation";

/**
 * Re-derives the order with a changed journal, in the same write: a command's claim on refund money
 * moves what a void can book, so releasing one may book the rest of a reversal and owe its callback.
 */
export type Rederive = (order: OrderRecord) => Record<string, unknown> | undefined;

/**
 * The journal write for `journal`, with whatever re-deriving the order changes beside it. With
 * `ledger` (round 29: an operator's ownership decision), the ledger is written in the same write and
 * the order is re-derived from it.
 */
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

/** A dispatch lease lasts this long without renewal; a running send renews it every third of it. */
export const DISPATCH_LEASE_MS = 60_000;
const LEASE_RENEW_MS = DISPATCH_LEASE_MS / 3;

export { dispatchMayBeActive, IN_FLIGHT_GRACE_MS } from "./journals";

export interface MoneyCommandSpec<Checked> {
	where: OrderWhere;
	operation: JournalOperation;
	reference: string;
	/** The canonical input. It must include the target provider order: it is part of the identity. */
	input: unknown;
	/**
	 * What the command acts on and the key the provider sees, persisted in the reserving write,
	 * before dispatch, so a retry or the sweeper can recover a command whose response was lost.
	 */
	target: Omit<CommandTarget, "operation" | "reference" | "reservedAt">;
	/** Validates a new reservation against the latest order inside the reserving write. */
	check?: (order: OrderRecord) => Checked;
	/** Re-derives the order when a refused first dispatch releases the command's claim. */
	rederive?: Rederive;
	/**
	 * Books an order the provider observed while performing a failed dispatch
	 * (`PaymentProviderError.order`, round 14) on the row of the write that records the failure's
	 * outcome: the release of a refused first dispatch (the row then has the command removed), or a
	 * write of its own when the command stays pending. Returns that write's patch (re-deriving the
	 * order like `rederive`) and the rejection to record when the observation could not be booked.
	 */
	observe?: (order: OrderRecord, observed: PaymentOrderState) => ObservedPatch;
	/**
	 * Records the block a typed provider discrepancy raised while dispatching (round 23, engine
	 * important 10): through the one guarded commit, under the plan the command took before its provider
	 * call, so its proven captures book in the same write. Required (round 24): there is no direct block
	 * write.
	 */
	block: (error: Error) => Promise<void>;
	/**
	 * The 409 code a retry of this command answers while an earlier dispatch may still be in flight
	 * (`VOID_OUTCOME_UNKNOWN`, `CANCEL_OUTCOME_UNKNOWN`): its outcome is unknown, not in conflict
	 * with another command. Default `MONEY_COMMAND_CONFLICT`.
	 */
	unknownCode?: OutcomeUnknownCode;
}

/** The operation-specific 409 codes for a command whose outcome is not known yet. */
export type OutcomeUnknownCode = Extract<
	PaymentErrorCode,
	"REFUND_OUTCOME_UNKNOWN" | "VOID_OUTCOME_UNKNOWN" | "CANCEL_OUTCOME_UNKNOWN"
>;

export interface Settlement<Response> {
	response: Response;
	/**
	 * What the command's outcome records, computed against the order with the command already
	 * completed, so the same write settles whatever else the outcome proves. It runs on every path,
	 * also when another worker completed the command first (P-A): a verified reply is a fact.
	 */
	record?: Rederive;
	/**
	 * Set when the freshly loaded order says the outcome is not this command's to take (P-D): the
	 * facts are still recorded (without attributing them), the command stays pending with its
	 * reservation, and the request answers 409 `MONEY_COMMAND_CONFLICT` with this reason.
	 */
	conflict?: string;
	/**
	 * Set when the outcome is evidence of money but not of attribution (P-B: a lookup that ties the
	 * operations to the command by merchant reference alone). The facts are recorded and the reducer
	 * decides in the same write, from the whole ledger, whether the command completes (keeping a
	 * binding it checks on every later write); if it does not, the command stays pending with its
	 * reservation and the request answers 409 `MONEY_COMMAND_CONFLICT` with this reason.
	 */
	derive?: string;
	/**
	 * The saved result of a command another worker completed first, refreshed from the ledger once
	 * this reply is merged: the ledger's precedence decides what a retry replays.
	 */
	refresh?: (saved: Record<string, unknown>, order: OrderRecord) => Record<string, unknown>;
	/**
	 * The outcome is the provider's direct answer to this command's own request. When a read already
	 * completed the command provisionally, by merchant reference alone (a `binding`), this answer
	 * supersedes it in the same write: the command's result becomes this response, and the
	 * provisional operations are no longer the command's (judgment 4 of round 8).
	 */
	supersede?: true;
}

export interface SendOptions {
	/** A refusal that means the target state may already hold; it never frees the reference. */
	recoverable?: (error: unknown) => boolean;
	/** Re-sending is safe whatever the earlier dispatch did (void, cancel). */
	idempotent?: boolean;
}

export interface MoneyCommand<Checked> {
	/** `pending` means an earlier dispatch's outcome is unknown: verify it before anything else. */
	readonly state: "reserved" | "pending";
	/** The journal entry this request observed; a dispatch claim replaces its token. */
	readonly entry: PendingCommand;
	readonly checked: Checked | undefined;
	/**
	 * Sends the provider request under the command's dispatch lease. A reserved command sends once,
	 * and a definitively rejected first dispatch frees the reference. A pending command sends again
	 * only when the operation is idempotent, after claiming the dispatch in a guarded write.
	 */
	send<Result>(request: () => Promise<Result>, options?: SendOptions): Promise<Result>;
	/**
	 * Completes the command in the same versioned write as its order change and resolves to its saved
	 * response, which is another worker's when that worker completed the command first.
	 */
	settle<Response extends object>(
		settlement: (order: OrderRecord) => Settlement<Response>,
	): Promise<Response>;
}

/**
 * A 409 naming the unresolved command, so an operator can resolve it by its ID. `code` is
 * `MONEY_COMMAND_CONFLICT` unless the command's own outcome is what is unknown.
 */
export function commandConflict(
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

/**
 * Runs a durable money command: one reservation per reference and input, a saved result replayed
 * on retry, and no provider request while any command on the order is unresolved.
 */
export async function runMoneyCommand<Response, Checked = undefined>(
	ctx: GenericEndpointContext,
	spec: MoneyCommandSpec<Checked> & {
		/** Maps the result saved by an earlier completed request to this request's response. */
		replay: (saved: Record<string, unknown>) => Response;
	},
	execute: (command: MoneyCommand<Checked>) => Promise<Response>,
): Promise<Response> {
	const reserved = await reserve(ctx, spec);
	if (reserved.kind === "completed") return spec.replay(reserved.result);
	let entry = reserved.entry;
	// A reservation holds the dispatch lease from its reserving write; a claim takes it later.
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
					// A re-send may be the first effective dispatch: the command's own checks run again
					// against the latest order inside the guarded claim (round 11 B1), so a refund booked
					// since, or money a provider read reported spent, stops it.
					const check = spec.check;
					const claim = await claimDispatch(
						ctx,
						spec.where,
						entry,
						check ? { revalidate: (order) => void check(order) } : {},
					);
					// The retry's own command may still be landing: its outcome is unknown, not in
					// conflict with another command.
					if (claim.kind === "busy")
						throw commandConflict(claim.reason, entry.id, spec.unknownCode);
					if (claim.kind === "refused") {
						if (isDiscrepancyBlock(claim.error)) throw claim.error;
						// Nothing was sent; the earlier dispatch may still have landed, so the command stays
						// pending for a provider read or an operator.
						throw commandConflict(
							`the latest order no longer supports sending it again (${claim.error instanceof Error ? claim.error.message : String(claim.error)}); it stays pending until a provider read or an operator resolves it`,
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
					// P8: the provider answered with money that does not add up (a preflight read, or the
					// mutation's own reply). The block is persisted before anything else, so no other
					// dispatch acts on the disputed balance; a refusal before dispatch still releases
					// this command below, since nothing was sent.
					if (isDiscrepancy(error)) await spec.block(error);
					// What the adapter read while failing (round 14) is booked in the write that records
					// the outcome: the release below, or a write of its own while the command stays
					// pending. Releasing or keeping the reservation never waits on it, and a block the
					// observation raises lands in that same write (round 15).
					const observed = spec.observe ? observedOrderOf(error) : undefined;
					const observe = spec.observe;
					let booked = false;
					if (first && isDefinitiveRejection(error) && !options.recoverable?.(error)) {
						// Releasing the claim may book the rest of a reversal: re-derive in the same write.
						const rederive: Rederive | undefined =
							observed && observe ? (order) => observe(order, observed).patch : spec.rederive;
						booked = await removeCommand(ctx, spec.where, entry, rederive);
						owned = false;
					}
					if (observed && observe && !booked)
						await applyObserved(ctx, spec.where, observed, observe);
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
		// Whatever happened, a dispatch this request owned has ended; the in-flight grace runs from now.
		if (owned) await endDispatch(ctx, spec.where, entry);
	}
}

export type DispatchClaim =
	| { kind: "claimed"; entry: PendingCommand }
	/** Another worker owns or recently owned the dispatch. */
	| { kind: "busy"; reason: string }
	/** The latest order no longer supports a first effective send. Nothing was written. */
	| { kind: "refused"; error: unknown };

/**
 * Takes the right to send a pending command again: the entry must still carry the token this worker
 * observed, and no dispatch may be live or within its in-flight grace (P1, for idempotent voids and
 * cancels as much as for refunds: a request that may still be on the wire is never sent twice). The
 * write replaces the token and takes the lease, so of several concurrent workers exactly one sends,
 * and evidence read for an older dispatch can never resolve this one. `revalidate` runs the
 * command's checks against the latest order without the command's own lock, for a send that may be
 * the first effective one; when they fail nothing is written.
 */
export async function claimDispatch(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: PendingCommand,
	options: { revalidate?: (order: OrderRecord) => void } = {},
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
		// P8: a re-send may be the first effective dispatch, so a standing discrepancy refuses every
		// refund or void re-send here, in the guarded write, whatever the caller checked before. It is
		// checked before the in-flight grace, so a blocked command answers with the block either way.
		// A cancel moves no money and may be sent again after its grace whatever the block, but inside
		// the grace it answers with the block too, as its first verification did (round 12, F9-2).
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
		if (options.revalidate) {
			const others = journal.filter((candidate) => candidate.key !== entry.key);
			try {
				options.revalidate({
					...order,
					moneyCommands: others.length > 0 ? JSON.stringify(others) : null,
				});
			} catch (error) {
				claim = { kind: "refused", error };
				return null;
			}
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

/**
 * Rewrites the entry this worker owns (same key, hash and token); false when it no longer owns it.
 * `provisional`: also a command a read completed while this dispatch was running (it keeps the
 * dispatch token, `CompletedCommand.token`: a provisional result, or round 31 a result saved by
 * evidence and its reopened hold), for the lease updates that keep operator decisions waiting while
 * the request may still be on the wire.
 */
async function updateOwned(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: PendingCommand,
	update: (
		journal: JournalEntry[],
		index: number,
		owned: PendingCommand | CompletedCommand,
	) => void,
	rederive?: Rederive,
	provisional = false,
): Promise<boolean> {
	let updated = false;
	await mutateOrder<OrderRecord>(ctx, where, (order) => {
		updated = false;
		const journal = readCommands(order.moneyCommands);
		const index = journal.findIndex((candidate) => candidate.key === entry.key);
		const existing = journal[index];
		const live =
			existing?.state === "pending" ||
			(provisional && existing?.state === "completed" && existing.token !== undefined);
		if (
			!existing ||
			existing.state === "released" ||
			!live ||
			existing.hash !== entry.hash ||
			existing.token !== entry.token
		)
			return null;
		update(journal, index, existing);
		updated = true;
		return journalWrite(order, journal, rederive);
	});
	return updated;
}

/**
 * Runs one provider call while renewing the command's dispatch lease, fenced by its token: a lease
 * that another worker took over (after this one stalled past it) is never extended again.
 */
export async function sendUnderLease<Result>(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: PendingCommand,
	request: () => Promise<Result>,
): Promise<Result> {
	return whileRenewing(
		request,
		() =>
			updateOwned(
				ctx,
				where,
				entry,
				(journal, index, owned) => {
					journal[index] = { ...owned, leaseUntil: Date.now() + DISPATCH_LEASE_MS };
				},
				undefined,
				true,
			),
		LEASE_RENEW_MS,
		(error) =>
			ctx.context.logger.warn(
				`gcc-payments: could not renew the dispatch lease of command ${entry.id}: ${error instanceof Error ? error.message : error}`,
			),
	);
}

/** Ends this worker's dispatch: the lease now expires, and the in-flight grace starts. */
export async function endDispatch(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: PendingCommand,
): Promise<void> {
	try {
		await updateOwned(
			ctx,
			where,
			entry,
			(journal, index, owned) => {
				journal[index] = { ...owned, leaseUntil: Date.now() };
			},
			undefined,
			true,
		);
	} catch (error) {
		ctx.context.logger.error(
			`gcc-payments: could not end the dispatch of command ${entry.id}: ${error instanceof Error ? error.message : error}`,
		);
	}
}

/**
 * Drops a pending command this worker owns, releasing what it held. Only a definitively refused
 * first dispatch does this (P2a): no earlier request exists that could still land.
 */
async function removeCommand(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: PendingCommand,
	rederive?: Rederive,
): Promise<boolean> {
	try {
		return await updateOwned(
			ctx,
			where,
			entry,
			(journal, index) => {
				journal.splice(index, 1);
			},
			rederive,
		);
	} catch (error) {
		ctx.context.logger.error(
			`gcc-payments: could not release command ${entry.id}: ${error instanceof Error ? error.message : error}`,
		);
		return false;
	}
}

/**
 * Books an observed order in a write of its own (round 14), for a failed dispatch whose command
 * stays pending; a block the observation raises lands in the same write. A failed write is logged,
 * and the order stays due for its own read.
 */
async function applyObserved(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	observed: PaymentOrderState,
	observe: (order: OrderRecord, observed: PaymentOrderState) => ObservedPatch,
): Promise<void> {
	try {
		await mutateOrder<OrderRecord>(ctx, where, (order) => observe(order, observed).patch ?? null);
	} catch (error) {
		ctx.context.logger.warn(
			`gcc-payments: could not book the order the provider observed: ${error instanceof Error ? error.message : error}`,
		);
	}
}

/**
 * Command `key` as `patch` saves it, when that write leaves it holding (`awaiting`): a settlement's
 * own write reopened it (round 32). Undefined otherwise.
 */
function holdAfter(patch: Record<string, unknown>, key: string): CompletedCommand | undefined {
	if (typeof patch.moneyCommands !== "string") return undefined;
	const saved = readCommands(patch.moneyCommands).find((candidate) => candidate.key === key);
	return saved?.state === "completed" && saved.awaiting !== undefined ? saved : undefined;
}

/** Whether an error is the 409 `MONEY_COMMAND_CONFLICT` a settlement or claim raises. */
export function isCommandConflict(error: unknown): error is APIError {
	return (
		error instanceof APIError &&
		typeof error.body === "object" &&
		error.body !== null &&
		Reflect.get(error.body, "code") === "MONEY_COMMAND_CONFLICT"
	);
}

/**
 * Completes a pending command in the same versioned write as its order change. The outcome's facts
 * are recorded on every path (P-A): when another worker completed the command first, they are
 * merged under the same version guard and the request answers with the saved result, refreshed
 * from the ledger. When the freshly loaded order gives the outcome's native IDs to another command
 * (P-D), the facts are recorded unattributed, the command keeps its reservation, and this throws a
 * 409 `MONEY_COMMAND_CONFLICT` naming it.
 */
export async function settleCommand<Response extends object>(
	ctx: GenericEndpointContext,
	where: OrderWhere,
	entry: PendingCommand,
	settlement: (order: OrderRecord) => Settlement<Response>,
): Promise<Response> {
	let response: Response | undefined;
	let conflictReason: string | undefined;
	let failure: Error | undefined;
	/** The completed entry with a refreshed result, and the target a short result keeps (round 31). */
	const withResult = (candidate: CompletedCommand, result: Record<string, unknown>) => {
		const { failedTarget: _stale, ...rest } = candidate;
		const failedTarget = candidate.awaiting ? undefined : failedRefundTarget(entry, result);
		return { ...rest, result, ...(failedTarget ? { failedTarget } : {}) };
	};
	await mutateOrder<OrderRecord>(ctx, where, (order) => {
		response = undefined;
		conflictReason = undefined;
		failure = undefined;
		const journal = readCommands(order.moneyCommands);
		const index = journal.findIndex((candidate) => candidate.key === entry.key);
		const existing = journal[index];
		if (existing?.state === "completed" && existing.hash === entry.hash) {
			const settled = settlement(order);
			// The command's own reply replaces a provisional, reference-only result (judgment 4).
			if (
				settled.supersede &&
				settled.conflict === undefined &&
				existing.binding !== undefined &&
				existing.awaiting === undefined
			) {
				response = settled.response;
				// The binding is the command's target: a reply that says failed keeps it (round 30).
				journal[index] = completedEntry(
					{ ...existing, operation: "refund", ...existing.binding },
					settled.response as Record<string, unknown>,
				);
				const patch = journalWrite(order, journal, settled.record);
				// Round 32 (engine important 1): a write that reopened the command answers with its hold.
				const reopened = holdAfter(patch, entry.key);
				if (reopened) response = reopened.result as Response;
				return patch;
			}
			const patch = settled.record?.(order);
			const after: OrderRecord = patch ? { ...order, ...patch } : order;
			const merged = readCommands(after.moneyCommands);
			const saved = merged.find((candidate) => candidate.key === entry.key);
			const current = saved?.state === "completed" ? saved.result : existing.result;
			// Round 31 (engine important 1): a hold's result is `settleHold`'s, from the hold and the
			// ledger (a reopened hold says pending until its parts settle). A late reply or lookup answer
			// never refreshes it from the IDs the result happens to name.
			const held =
				existing.awaiting !== undefined ||
				(saved?.state === "completed" && saved.awaiting !== undefined);
			const refreshed =
				settled.conflict || held ? current : (settled.refresh?.(current, after) ?? current);
			response = refreshed as Response;
			if (refreshed === current || saved?.state !== "completed") return patch ?? null;
			const next = merged.map((candidate) =>
				candidate.key === entry.key && candidate.state === "completed"
					? withResult(candidate, refreshed)
					: candidate,
			);
			return { updatedAt: new Date(), ...patch, moneyCommands: JSON.stringify(next) };
		}
		const settled = settlement(order);
		// The journal no longer lets this worker complete the command (another worker took over the
		// dispatch, or the reservation is gone). The reply is still the provider's answer to this
		// command's request, so its facts are recorded before the request fails (P-A).
		if (!existing || existing.hash !== entry.hash || existing.state !== "pending")
			failure = new Error("gcc-payments: money command reservation changed");
		else if (existing.token !== entry.token)
			failure = new Error("gcc-payments: money command ownership changed");
		else if (settled.conflict !== undefined) conflictReason = settled.conflict;
		if (!existing || failure || conflictReason !== undefined)
			return settled.record?.(order) ?? null;
		if (settled.derive !== undefined) {
			const patch = settled.record?.(order) ?? null;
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
		// Round 32 (engine important 1): the same write may reopen the command it completes (a failure
		// beside a live part under its confirmed key). The reopened hold's result is `settleHold`'s, so
		// the answer is that result and the answer's own word is never refreshed over it.
		const reopened = holdAfter(patch, entry.key);
		if (reopened) {
			response = reopened.result as Response;
			return patch;
		}
		// The result shows the refund as this very write books it (round 22, engine important 8): when
		// the same write froze the operation (the reply's success beside an attached failure), the caller
		// sees the frozen state a callback consumer sees, never the reply's own word. The saved result is
		// the same.
		if (settled.refresh && typeof patch.moneyCommands === "string") {
			const after = { ...order, ...patch } as OrderRecord;
			const refreshed = settled.refresh(settled.response as Record<string, unknown>, after);
			if (refreshed !== settled.response) {
				response = refreshed as Response;
				const commands = readCommands(patch.moneyCommands).map((candidate) =>
					candidate.key === entry.key && candidate.state === "completed"
						? withResult(candidate, refreshed)
						: candidate,
				);
				return { ...patch, moneyCommands: JSON.stringify(commands) };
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

export function reportsAlready(states: readonly string[]) {
	return (error: unknown): boolean =>
		error instanceof PaymentProviderError && error.reportsAlready(states);
}
export const reportsAlreadyVoided = reportsAlready(["voided", "reversed"]);
export const reportsAlreadyCanceled = reportsAlready(["canceled", "cancelled", "expired"]);

export type RefundLookupOutcome =
	| ({ kind: "found"; operations: PaymentMoneyOperation[] } & LookupObservation)
	| ({ kind: "absent" } & LookupObservation)
	| ({
			kind: "inconclusive";
			reason: string;
	  } & LookupObservation);

/** What identifies one refund request to the provider. */
export interface RefundIdentity {
	providerOrderId: string;
	requestKey: string;
	reference?: string | undefined;
	amountMinor: number;
	currency: string;
}

/**
 * Asks the provider's `findRefund` for one request by its identity. A match the shared validator
 * rejects for this request (another currency, another recorded request key or merchant reference, a
 * failure of neither 0 nor the requested amount) or a live match of another amount is
 * `inconclusive`. `absent` only says a re-send would not duplicate anything; it never proves the
 * request failed. The order the search read (`PaymentRefundLookup.order`) comes back checked
 * (`checkObservation`) on every answer.
 */
export async function findRefundByIdentity(
	ctx: GenericEndpointContext,
	provider: Pick<PaymentProvider, "findRefund"> & ReducerProvider,
	identity: RefundIdentity,
	order?: OrderRecord,
): Promise<RefundLookupOutcome> {
	return inconclusiveAttachment(await findRefundOnce(ctx, provider, identity, order));
}

/**
 * Round 28 (adapter blocker 1, engine guard): an inconclusive lookup completes no command, not even
 * through the order it attached. A lookup answers `inconclusive` precisely because it could not
 * single out the request's refund (a disputed booking, a scan gap, a match that does not fit), so a key
 * its attachment states is at most observed, whatever attribution the adapter gave it: the money is
 * booked under its native ID, any dispute stands, and a pending command with that key stays for a
 * later confirmed read, a found lookup or an operator.
 */
function inconclusiveAttachment(outcome: RefundLookupOutcome): RefundLookupOutcome {
	if (outcome.kind !== "inconclusive" || !outcome.snapshot?.operations) return outcome;
	const operations = outcome.snapshot.operations;
	if (
		!operations.some(
			(operation) =>
				operation.kind === "refunded" &&
				operation.requestKey !== undefined &&
				operation.requestKeyAttribution !== "observed",
		)
	)
		return outcome;
	return {
		...outcome,
		snapshot: {
			...outcome.snapshot,
			operations: operations.map((operation) =>
				operation.kind === "refunded" && operation.requestKey !== undefined
					? { ...operation, requestKeyAttribution: "observed" as const }
					: operation,
			),
		},
	};
}

async function findRefundOnce(
	ctx: GenericEndpointContext,
	provider: Pick<PaymentProvider, "findRefund"> & ReducerProvider,
	identity: RefundIdentity,
	order?: OrderRecord,
): Promise<RefundLookupOutcome> {
	const { providerOrderId, requestKey, amountMinor, currency } = identity;
	if (!provider.findRefund)
		return { kind: "inconclusive", reason: "the provider cannot look refunds up by identity" };
	let lookup: PaymentRefundLookup;
	try {
		lookup = await provider.findRefund(
			providerOrderId,
			{
				idempotencyKey: requestKey,
				...(identity.reference !== undefined ? { merchantRefundId: identity.reference } : {}),
				amountMinor,
				currency: currency as PaymentMoneyOperation["currency"],
			},
			{ logger: ctx.context.logger },
		);
	} catch (error) {
		// A lookup that failed may still carry the order its search read (`PaymentProviderError.order`,
		// round 15): checked and returned like a returned observation, whatever the failure was, and
		// the failure keeps its own classification (inconclusive; a typed discrepancy blocks).
		const attached = observeLookup(
			ctx,
			provider,
			providerOrderId,
			order,
			currency,
			observedOrderOf(error),
		);
		return {
			...attached,
			kind: "inconclusive",
			reason: `refund lookup failed: ${error instanceof Error ? error.message : error}`,
			...(isDiscrepancy(error) ? { discrepancy: error } : {}),
		};
	}
	// The order the search read is checked on its own, before the match: a match that fails
	// validation downgrades the answer, never the observation (round 14, important 6).
	const observation = observeLookup(ctx, provider, providerOrderId, order, currency, lookup.order);
	// An answer derived from an order that is not this order's checkout (round 20, engine blocker 9)
	// establishes neither a match nor an absence.
	if (observation.foreign)
		return {
			kind: "inconclusive",
			reason: "the lookup answered from an order that is not this order's checkout",
			...observation,
		};
	if (lookup.status === "found") {
		const operation = lookup.operation;
		let problem: string | undefined;
		try {
			validOperation({ currency }, operation);
			problem =
				requestProblem(operation, {
					requestKey,
					reference: identity.reference,
					amountMinor,
					currency,
				}) ??
				((operation.state ?? "succeeded") !== "failed" && operation.amountMinor !== amountMinor
					? "a live match reports another amount"
					: keyObserved(operation)
						? "the match states the request key without confirming it"
						: undefined);
		} catch (error) {
			problem = `the match is malformed (${error instanceof Error ? error.message : error})`;
		}
		if (problem)
			return {
				kind: "inconclusive",
				reason: `the provider's match does not fit the request: ${problem}`,
				...observation,
			};
		return { kind: "found", operations: [operation], ...observation };
	}
	if (lookup.status === "absent")
		// An observation that does not add up makes the answer inconclusive: a block comes first.
		return observation.discrepancy
			? {
					kind: "inconclusive",
					reason: "the order the lookup read does not add up",
					...observation,
				}
			: { kind: "absent", ...observation };
	return { kind: "inconclusive", reason: lookup.reason, ...observation };
}

/**
 * An order a refund lookup observed, checked (`checkObservation`); a check that throws drops it with
 * a warning, and the caller keeps discovery due.
 */
function observeLookup(
	ctx: GenericEndpointContext,
	provider: ReducerProvider,
	providerOrderId: string,
	order: OrderRecord | undefined,
	currency: string,
	observed: PaymentOrderState | undefined,
): LookupObservation {
	try {
		return checkObservation(ctx, provider, { providerOrderId }, order, currency, observed);
	} catch (error) {
		ctx.context.logger.warn(
			`gcc-payments: ${provider.id} refund lookup returned an order the engine cannot check (${error instanceof Error ? error.message : error}); it is ignored`,
		);
		return {};
	}
}

/**
 * The order's ledger with a snapshot's refund operations recorded in it, so attribution counts every
 * candidate the order has seen as well as the ones this read shows.
 */
function ledgerWithSnapshot(
	provider: ReducerProvider,
	order: OrderRecord | undefined,
	currency: string,
	remote: PaymentOrderState,
): Ledger {
	const ledger = order ? cloneLedger(readLedger(order.appliedOperations)) : { entries: {} };
	for (const operation of remote.operations ?? []) {
		if (operation.kind !== "refunded") continue;
		validOperation({ currency }, operation);
		const state = operation.state ?? "succeeded";
		if (operation.amountMinor === 0 && state !== "failed") continue;
		recordFact(ledger, ledgerKey(provider, operation), {
			kind: "refund",
			id: operation.id,
			amountMinor: operation.amountMinor,
			state,
			...(operation.requestKey !== undefined ? { requestKey: operation.requestKey } : {}),
			...(keyObserved(operation) ? { keyObserved: true as const } : {}),
			...(operation.reference !== undefined ? { reference: operation.reference } : {}),
		});
	}
	return ledger;
}

/**
 * Establishes what a refund whose outcome is unknown actually did, from identity evidence only: the
 * provider's lookup by request key and merchant reference (`findRefund`), or refund operations the
 * provider recorded under the command's identity in a snapshot of the command's own provider order,
 * matched against everything the order has seen (P5). The snapshot passes the reconciliation's own
 * checks first: one the reconciliation would reject is no evidence. Amounts alone never prove
 * anything, so anything less certain is `inconclusive`. Every answer carries the checked order the
 * lookup read (`LookupObservation`): the write that records the outcome applies it (round 13 A), and
 * a recovery that considers a re-send applies it first (`recoverRefundCommand`, round 12 B1). A
 * lookup writes nothing itself.
 */
export async function lookupRefundCommand(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	claim: RefundClaim & { id?: string },
	order?: OrderRecord,
): Promise<RefundLookupOutcome> {
	return inconclusiveAttachment(await lookupOnce(ctx, provider, claim, order));
}

async function lookupOnce(
	ctx: GenericEndpointContext,
	provider: PaymentProvider,
	claim: RefundClaim & { id?: string },
	order?: OrderRecord,
): Promise<RefundLookupOutcome> {
	const { providerOrderId, requestKey, amountMinor, currency } = claim;
	if (!providerOrderId || !requestKey || amountMinor === undefined || !currency)
		return { kind: "inconclusive", reason: "the command predates recorded request identities" };
	if (provider.findRefund)
		return findRefundByIdentity(
			ctx,
			provider,
			{ providerOrderId, requestKey, reference: claim.reference, amountMinor, currency },
			order,
		);
	let remote: PaymentOrderState;
	/** The snapshot once it passed the reconciliation's checks: evidence whatever fails after. */
	let checked: PaymentOrderState | undefined;
	try {
		remote = await provider.fetchOrder(providerOrderId, { logger: ctx.context.logger });
		if (!snapshotDescribes(claim, remote, order))
			return { kind: "inconclusive", reason: "the provider snapshot describes another order" };
		const problem = snapshotProblem(provider, order, currency, remote);
		if (problem !== undefined)
			return {
				kind: "inconclusive",
				reason: `the provider snapshot is inconsistent (${problem instanceof Error ? problem.message : String(problem)})`,
				...(isDiscrepancy(problem)
					? {
							discrepancy: problem,
							evidence: order
								? snapshotEvidence(order, remote, discoveryDue().incompleteRead)
								: { ...observationEvidence(remote), ...discoveryDue() },
						}
					: {}),
			};
		checked = remote;
		const ledger = ledgerWithSnapshot(provider, order, currency, remote);
		const self = claim.id ?? "";
		const owners = ownersOf(order ? readCommands(order.moneyCommands) : [], ledger);
		const match = matchClaim(claim, ledger, owners, self, false, attributionRules(provider));
		// The match and the snapshot it came from: the recovery write applies both (round 13 A).
		if (match)
			return { kind: "found", operations: matchOperations(match, currency), snapshot: remote };
	} catch (error) {
		// The fallback read failed, but what it attached (round 15) is still an observation: checked
		// and returned, while the failure keeps its classification. A snapshot that was read and then
		// failed attribution is returned as read.
		const attached: LookupObservation = checked
			? { snapshot: checked }
			: observeLookup(ctx, provider, providerOrderId, order, currency, observedOrderOf(error));
		return {
			...attached,
			kind: "inconclusive",
			reason: `order read failed: ${error instanceof Error ? error.message : error}`,
			...(isDiscrepancy(error) ? { discrepancy: error } : {}),
		};
	}
	return {
		kind: "inconclusive",
		reason: "no provider record identifies this refund yet",
		snapshot: remote,
	};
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
			// The same reference sent with another body or to another target is a different command.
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
		const checked = spec.check?.(order);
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

/** What an operator verified on the provider dashboard about a command's dispatch. */
export type OperatorOutcome = "applied" | "not_applied";

/**
 * `released` and `completed` changed the journal; `updated` means an outstanding operator hold now
 * waits for the native refund ID given; `unchanged` means the journal already said this.
 */
export type OperatorResolution = "released" | "completed" | "updated" | "unchanged";

export interface OperatorDecision {
	/** The command's reservation ID (`commands[].id` on the admin order). */
	commandId: string;
	outcome: OperatorOutcome;
	/**
	 * The native refunds the operator found, for a refund the provider recorded without its identity:
	 * one ID, or the parts of a refund the provider split. Empty or absent: none named.
	 */
	refundIds?: readonly string[] | undefined;
	/**
	 * With `not_applied` (round 28, engine blocker 2): live refunds that carry the command's request key
	 * only as observed, which the operator verified are not the command's (a dashboard refund a copy
	 * labelled with the key). Each must be such an observed-only carrier on the row the release writes;
	 * a confirmed carrier is never disowned. The refunds stay booked under their native IDs; the released
	 * record keeps the IDs for audit.
	 */
	disownRefundIds?: readonly string[] | undefined;
	/** The result an applied command completes with, replayed to retries of the command. */
	appliedResult: (entry: PendingCommand) => Record<string, unknown>;
	/**
	 * Re-derives the order with the resolved journal in the same write: a release frees the claim a
	 * void may now book, and a hold whose operation the ledger already records clears at once.
	 */
	rederive: Rederive;
	/** The authenticated admin user, for an ownership decision's audit (round 29). */
	actor?: string | undefined;
	/**
	 * Round 31 (engine important 4): with `not_applied`, the refund IDs the command's hold names that
	 * the order has not recorded and whose own provider read, made for this decision, showed no money
	 * (the adapter answered that it does not exist, `refundNotFound`; it was refused as another order's
	 * refund; or the provider reported nothing under it).
	 */
	unshownRefundIds?: readonly string[] | undefined;
}

export interface OperatorResolutionResult {
	command: OperatorResolution;
	operation: JournalOperation;
	reference: string;
	/** The observed-only refunds a release disowned (round 28), as the released record keeps them. */
	disownedRefundIds?: string[];
	/**
	 * Round 29 (engine blockers 3 and 4): the competing confirmed request keys this decision overruled
	 * on the refunds it named, recorded as an ownership decision (`order.refundOwnership`). Absent when
	 * the named refunds carried no other request's confirmed key.
	 */
	overruledKeys?: string[];
}

/** A refund entry of `ledger` under native ID `refundId`. */
function refundEntryOf(ledger: Ledger, refundId: string): RefundEntry | undefined {
	return Object.values(ledger.entries).find(
		(entry): entry is RefundEntry => entry.kind === "refunded" && entry.id === refundId,
	);
}

/**
 * The request key a command was sent with (round 29): its own, its hold's or its provisional
 * binding's, or (round 31, engine important 2) the target of a result saved as failed or short
 * (`failedTarget`), so an ownership decision for that command carries its key and can reopen and
 * settle it; for another verified result, the evidence attribution its refunds were recorded with.
 */
function commandRequestKey(entry: JournalEntry, ledger: Ledger, refundIds: readonly string[]) {
	if (entry.state === "pending") return entry.requestKey;
	if (entry.state !== "completed") return undefined;
	const key =
		entry.awaiting?.requestKey ?? entry.binding?.requestKey ?? entry.failedTarget?.requestKey;
	if (key !== undefined) return key;
	for (const id of refundIds) {
		const request = refundEntryOf(ledger, id)?.request;
		if (request && !request.inferred) return request.key;
	}
	return undefined;
}

/**
 * Records an operator's ownership decision on native refunds (round 29, engine blockers 3 and 4):
 * each recorded refund's entry takes the owner (`RefundEntry.owner`: the command and its request key,
 * or none), and the ledger keeps an audit record with the confirmed keys the decision overruled.
 * With `contestedOnly`, the decision is recorded only when a named refund carries another request's
 * confirmed key (an ordinary naming needs no decision). Answers the overruled keys, or undefined
 * when nothing was recorded.
 */
function decideOwnership(
	ledger: Ledger,
	refundIds: readonly string[],
	owner: { commandId: string | null; requestKey?: string | undefined },
	actor: string | undefined,
	options: { contestedOnly: boolean; reason?: string | undefined },
): string[] | undefined {
	const overruled = new Set<string>();
	const entries: RefundEntry[] = [];
	for (const id of refundIds) {
		const entry = refundEntryOf(ledger, id);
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
			actor: actor ?? "operator",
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

/** The operation and reference a journal entry stands for. */
function commandIdentity(entry: JournalEntry): { operation: JournalOperation; reference: string } {
	if (entry.state === "released" || entry.state === "pending") {
		if (entry.operation && entry.reference !== undefined)
			return { operation: entry.operation, reference: entry.reference };
	}
	const [operation, reference] = JSON.parse(entry.key) as [JournalOperation, string];
	return { operation, reference };
}

/**
 * Checks a native refund ID an operator names for a command against what the order verified: a
 * native ID belongs to at most one command or hold, and a live record under it for another request
 * or another amount contradicts the operator. Both are `MONEY_COMMAND_CONFLICT`.
 */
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

/** The hold fields for the native refunds an operator named: one `refundId`, or `refundIds`. */
function namedRefunds(refundIds: readonly string[]): Pick<OperatorHold, "refundId" | "refundIds"> {
	if (refundIds.length === 1 && refundIds[0] !== undefined) return { refundId: refundIds[0] };
	return refundIds.length > 1 ? { refundIds: [...refundIds] } : {};
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
	const left = new Set(a);
	return left.size === new Set(b).size && b.every((id) => left.has(id));
}

/**
 * Refuses an operator's `not_applied` that a live refund under the command's key contradicts
 * (`keyCarriers`), checked against the row the same write commits. A carrier whose key every read only
 * observed (round 28, engine blocker 2) is released only when the operator disowns that very refund
 * (`disowned`), after verifying it is not this command's; a confirmed carrier is never released, even
 * beside reports of other keys (round 28, engine blocker 1). Every disowned ID must be such an
 * observed-only carrier, so the audit names exactly the associations the operator overrode.
 */
function assertNoKeyCarrier(
	order: OrderRecord,
	claim: RefundClaim,
	commandId: string,
	disowned: readonly string[] = [],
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

/**
 * The released record of a command an operator released, with the refunds they disowned and (round
 * 32, engine nit 1) the unrecorded refunds its hold named that their own reads showed without money.
 */
function releasedRecord(
	entry: JournalEntry,
	commandId: string,
	identity: { operation: JournalOperation; reference: string },
	disowned: readonly string[],
	requestKey: string | undefined,
	unshown: { refundIds: readonly string[]; actor?: string | undefined } = { refundIds: [] },
): ReleasedCommand {
	return {
		key: releasedKey(commandId),
		hash: entry.hash,
		id: commandId,
		state: "released",
		...identity,
		...(disowned.length > 0
			? {
					disownedRefundIds: [...disowned].sort(),
					...(requestKey !== undefined ? { requestKey } : {}),
				}
			: {}),
		...(unshown.refundIds.length > 0
			? {
					unshownRefundIds: [...unshown.refundIds].sort(),
					...(unshown.actor !== undefined ? { actor: unshown.actor } : {}),
				}
			: {}),
	};
}

/** The target an applied command keeps waiting for, with the native refunds the operator named. */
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

/**
 * Resolves a stuck money command on an operator's word, after they verified its outcome on the
 * provider dashboard, by its reservation ID: a newer command that reuses the reference is never
 * touched. `not_applied` replaces a pending command with a released record, freeing its reference
 * and what it held. `applied` completes it with `appliedResult`, keeping its reference consumed and,
 * until a provider read records the operation, its target in an operator hold: a refund's amount
 * stays reserved and the order stays scheduled. The same write re-derives the order, so a hold
 * whose operation the ledger already records clears at once, with its verified native ID in the
 * result. Never while a dispatch may still be running or in flight. Repeating a resolution answers
 * from the recorded one.
 */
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
		const answer = (command: OperatorResolution) => {
			resolved = { command, ...identity, ...(overruled ? { overruledKeys: overruled } : {}) };
		};
		/**
		 * Round 29 (engine blockers 3 and 4): naming refunds that carry another request's confirmed key
		 * is an ownership decision. It is recorded on the ledger in the same write, so every other
		 * claim stops counting those refunds as carriers and no automatic path assigns them elsewhere.
		 */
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
		const named = [...new Set(decision.refundIds ?? [])];
		const disowned = [...new Set(decision.disownRefundIds ?? [])];
		if ((named.length > 0 || disowned.length > 0) && identity.operation !== "refund")
			throw new APIError("BAD_REQUEST", {
				message: `${named.length > 0 ? "refundId" : "disownRefundIds"} applies only to a refund command`,
				code: "INVALID_RESOURCE_ID",
			});
		if (entry.state === "released") {
			if (decision.outcome === "applied")
				conflict("This command was released; it cannot be marked applied", entry.id);
			answer("unchanged");
			if (entry.disownedRefundIds && resolved)
				resolved.disownedRefundIds = [...entry.disownedRefundIds];
			return null;
		}
		if (entry.state === "completed") {
			// A result a merchant reference alone tied to the command (P-B) is provisional: the
			// operator's verified word can confirm it, correct it or deny it (judgment 5 of round 8).
			const provisional = entry.awaiting === undefined ? entry.binding : undefined;
			// A hold that is not the operator's verified word of money, released like a pending command
			// once no live refund carries the command's key (`releasableHold`): one the engine reopened
			// that names no refund (round 30), or one whose every named refund moved no money, recorded
			// as failed (round 30, engine blocker 1) or, round 31 (engine important 4), unrecorded and
			// shown without money by its own read just now (`unshownRefundIds`).
			const releasable =
				entry.awaiting && releasableHold(entry.awaiting, ledger, new Set(decision.unshownRefundIds))
					? entry.awaiting
					: undefined;
			// Its own request may still be on the wire: a dashboard check cannot see what has not
			// landed yet, so no decision is taken while its dispatch may be active (round 10 I6). Round
			// 31 (engine important 1): the same for any result a read saved during the dispatch (one
			// saved as failed, its reopened hold), which keeps the dispatch fields for this.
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
				// The request never landed: consistent with the evidence only while no live refund the
				// order recorded carries the command's request key, unless the operator disowned an
				// observed-only one (round 28).
				assertNoKeyCarrier(order, target, entry.id, disowned);
				const unshown = new Set(decision.unshownRefundIds);
				journal[index] = releasedRecord(
					entry,
					decision.commandId,
					identity,
					disowned,
					target.requestKey,
					{
						refundIds: releasable ? heldRefundIds(releasable).filter((id) => unshown.has(id)) : [],
						actor: decision.actor,
					},
				);
				answer("released");
				return journalWrite(order, journal, decision.rederive);
			}
			answer("unchanged");
			if (named.length === 0) return null;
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
				// Confirming every operation of the provisional match makes it the operator's word: it
				// becomes a hold on those IDs, which the same write binds. Naming other IDs corrects it:
				// the verified refunds are checked for ownership, identity and amount, and the hold
				// keeps the command's amount reserved until the ledger records them for it.
				if (!confirms) assertNameable(journal, order, entry, hold, named);
				const decided = own(named, provisional.requestKey);
				journal[index] = {
					...rest,
					...(confirms
						? {}
						: {
								result: decision.appliedResult({
									...binding,
									key: entry.key,
									hash: entry.hash,
									id: entry.id,
									state: "pending",
									operation: "refund",
								}),
							}),
					awaiting: hold,
				};
				answer("updated");
				return write(decided);
			}
			if (!entry.awaiting) {
				// A recorded result is verified state: a refund ID it does not name contradicts it.
				const recorded = resultRefundIds(entry.result);
				const failed = entry.failedTarget;
				if (!named.every((id) => recorded.includes(id)) && failed) {
					// Round 30 (engine important 2): a failure the engine saved from a key report is
					// corrected by the operator's named refunds (a split whose failed part was read first):
					// the command becomes a hold on them, which reserves its amount again and settles once
					// the ledger records them for it. The named refunds are checked like any correction.
					const hold: OperatorHold = { operation: "refund", ...failed, ...namedRefunds(named) };
					assertNameable(journal, order, entry, hold, named);
					const decided = own(named, failed.requestKey);
					const { failedTarget: _failed, ...rest } = entry;
					journal[index] = {
						...rest,
						result: decision.appliedResult({
							...failed,
							key: entry.key,
							hash: entry.hash,
							id: entry.id,
							state: "pending",
							operation: "refund",
						}),
						awaiting: hold,
					};
					answer("updated");
					return write(decided);
				}
				if (!named.every((id) => recorded.includes(id)))
					conflict(
						"This command's refund is already recorded; a refund ID cannot change it",
						entry.id,
					);
				// Round 29 (engine blocker 4): naming its own recorded refund again, while a report
				// confirmed another request's key on it, is the operator's ownership decision: the refund is
				// this command's, and the other claim stops counting it.
				if (!own(named, commandRequestKey(entry, ledger, named))) return null;
				answer("updated");
				return write(true);
			}
			if (sameIds(heldRefundIds(entry.awaiting), named)) {
				if (!own(named, entry.awaiting.requestKey)) return null;
				answer("updated");
				return write(true);
			}
			// An outstanding hold can learn, or correct, the provider's refund IDs. Nothing moves here:
			// the hold clears only when the ledger records those refunds for this command.
			assertNameable(journal, order, entry, entry.awaiting, named);
			const decided = own(named, entry.awaiting.requestKey);
			const {
				refundId: _refundId,
				refundIds: _refundIds,
				rejectedRefundIds,
				...target
			} = entry.awaiting;
			// Naming a refund again withdraws an earlier rejection of it.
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
			// The same check as for a provisional result: a live refund under the command's key (even
			// one too small to settle the command) contradicts the denial (round 9 important 6), unless
			// the operator disowned an observed-only one (round 28, engine blocker 2).
			if (identity.operation === "refund") assertNoKeyCarrier(order, entry, entry.id, disowned);
			journal[index] = releasedRecord(
				entry,
				decision.commandId,
				identity,
				disowned,
				entry.requestKey,
			);
			answer("released");
		} else {
			if (named.length > 0) assertNameable(journal, order, entry, entry, named);
			const decided = named.length > 0 && own(named, entry.requestKey);
			journal[index] = completedEntry(
				entry,
				decision.appliedResult(entry),
				operatorHold(entry, named),
			);
			answer("completed");
			return write(decided);
		}
		return journalWrite(order, journal, decision.rederive);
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
	const unshown = [...new Set(decision.unshownRefundIds ?? [])].sort();
	if (done.command === "released" && unshown.length > 0)
		ctx.context.logger.warn(
			`gcc-payments: an operator (${decision.actor ?? "operator"}) released refund command ${decision.commandId} as not applied; its hold named refund ${unshown.join(", ")}, which the order never recorded and whose own provider read showed no money`,
		);
	if (done.overruledKeys)
		ctx.context.logger.warn(
			`gcc-payments: an operator (${decision.actor ?? "operator"}) decided that refund ${[...new Set(decision.refundIds ?? [])].join(", ")} belongs to command ${decision.commandId}, overruling the confirmed request key ${done.overruledKeys.join(", ")}; see order.refundOwnership`,
		);
	return done;
}

/** What an operator decided about who owns native refunds (`resolveRefundOwner`, round 29). */
export interface RefundOwnerDecision {
	/** The recorded native refunds the decision is about. */
	refundIds: readonly string[];
	/** The refund command that owns them (`commands[].id`), or null: they belong to no command. */
	commandId: string | null;
	actor: string;
	reason?: string | undefined;
	rederive: Rederive;
}

export interface RefundOwnerResult {
	/** False when the ledger already recorded the same decision. */
	decided: boolean;
	overruledKeys: string[];
}

/**
 * Records an operator's ownership decision on recorded native refunds (round 29, engine blockers 3
 * and 4, residual q3): they belong to one refund command, or to no command. The decision outranks
 * every key report and automatic attribution, on every claim (`attribution.ts`): the winner may take
 * them (the same write re-derives the order, so a pending winner whose amount they carry completes),
 * and every other claim stops counting them as carriers, so a losing command can be released once its
 * other live carriers are checked (`resolve-command` `not_applied`). Refused (409) when a refund is
 * not recorded, when the command is not a live refund command, or when another command's verified
 * result or hold names a refund. Audited in `order.refundOwnership`.
 */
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
		const missing = ids.find((id) => refundEntryOf(ledger, id) === undefined);
		if (missing !== undefined)
			conflict(
				`The order records no refund ${missing}; an ownership decision needs a recorded refund`,
			);
		let requestKey: string | undefined;
		const winner =
			decision.commandId === null
				? undefined
				: journal.find((candidate) => candidate.id === decision.commandId);
		if (decision.commandId !== null) {
			if (!winner) notFound();
			if (commandIdentity(winner).operation !== "refund")
				throw new APIError("BAD_REQUEST", {
					message: "An ownership decision names a refund command",
					code: "INVALID_RESOURCE_ID",
				});
			if (winner.state === "released")
				conflict("This command was released; it cannot own a refund", winner.id);
			// Round 30 (engine important 3): a pending winner completes in this write when the refunds
			// carry its amount, and a provisional one is corrected by it. Its own request may still be on
			// the wire, so no decision is taken while its dispatch may be active (as `resolve-command`).
			// Round 31 (engine important 1): the same for a result a read saved during the dispatch (it
			// keeps the dispatch fields), which a decision can reopen and settle.
			if (dispatchMayBeActive(winner))
				conflict("A dispatch of this command may still be in flight; retry shortly", winner.id);
			requestKey = commandRequestKey(winner, ledger, ids);
		}
		// Another command's verified result or hold is the operator's earlier word: change it there.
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
