import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import {
	errorMessage,
	isDefinitiveRejection,
	observedOrderOf,
	PAYMENT_ERROR_CODES,
	type PaymentErrorCode,
	PaymentPluginError,
	PaymentProviderError,
} from "../core/errors";
import type { PaymentProvider } from "../core/provider";
import type { CanonicalStatus } from "../core/status";
import type {
	OptionalProviderResult,
	PaymentCancelCheckoutResult,
	PaymentOrderState,
	PaymentVoidResult,
} from "../core/types";
import type { PaymentEngine } from "../plugin-types";
import type { AdminCancelResponse, AdminVoidResponse } from "./admin";
import {
	blockingDiscrepancies,
	commitBlock,
	type EvidencePlan,
	evidencePatch,
	evidencePlan,
} from "./commit";
import {
	assertConsistent,
	providerDiscrepancy,
	snapshotEvidence,
	standingDiscrepancy,
} from "./discrepancy";
import type { PendingCommand } from "./journals";
import {
	completedResult,
	type MoneyCommand,
	type OutcomeUnknownCode,
	reportsAlreadyCanceled,
	reportsAlreadyVoided,
	type Settlement,
} from "./money-command";
import { applyObservedOrder, factsPatch, observedPatch, snapshotDiscovery } from "./observation";
import { type OrderFact, type OrderRecord, orderById, orderMoney } from "./order";
import { ORDER_MODEL } from "./order-store";
import { reconcileOrder, snapshotFacts } from "./reconcile";
import { needsReconcile } from "./schedule";
import { badRequest } from "./shared";
import { isDiscrepancy, voidAmountProblem } from "./validate";

interface ReversalDeps {
	engine: PaymentEngine;
	provider: PaymentProvider;
}

function uncertain(code: PaymentErrorCode, message: string, commandId?: string): APIError {
	return new APIError("CONFLICT", { code, message, ...(commandId ? { commandId } : {}) });
}

export function outcomeUnknown(
	code: OutcomeUnknownCode,
	why: string,
	commandId: string | undefined,
) {
	return uncertain(code, `${PAYMENT_ERROR_CODES[code].message} (${why})`, commandId);
}

// An unknown outcome is always 409 with the command's ID, never a 5xx: some clients retry a 5xx blindly.
export function mapProviderFailure(
	ctx: GenericEndpointContext,
	error: unknown,
	operation: string,
	code: PaymentErrorCode,
	uncertainCode: PaymentErrorCode = code,
	commandId?: string,
	releasedOnRejection = true,
	latest?: OrderRecord,
): never {
	if (error instanceof APIError) throw error;
	const outcomeUnknown = uncertainCode !== code;
	if (outcomeUnknown && isDiscrepancy(error)) {
		ctx.context.logger.warn(
			`gcc-payments: the ${operation} met provider money that does not add up: ${error.message}`,
		);
		const released = releasedOnRejection && isDefinitiveRejection(error);
		throw providerDiscrepancy(latest, {
			reason: error.message,
			commandId: released ? undefined : commandId,
		});
	}
	if (isDiscrepancy(error)) {
		ctx.context.logger.warn(
			`gcc-payments: the ${operation} met provider money that does not add up: ${error.message}`,
		);
		throw uncertain(code, `${PAYMENT_ERROR_CODES[code].message}: ${error.message}`);
	}
	const detail = errorMessage(error);
	if (error instanceof PaymentProviderError && error.rateLimited)
		ctx.context.logger.warn(`gcc-payments: the provider throttled the ${operation}: ${detail}`);
	else if (outcomeUnknown && !isDefinitiveRejection(error))
		logUnknownOutcome(ctx, operation, detail);
	else ctx.context.logger.error(`gcc-payments: ${operation} failed: ${detail}`);
	if (error instanceof PaymentPluginError) {
		if (error.rejected) throw badRequest(error.code, error.message);
		throw uncertain(
			uncertainCode,
			`${PAYMENT_ERROR_CODES[uncertainCode].message}: ${error.message}`,
			commandId,
		);
	}
	if (error instanceof PaymentProviderError) {
		if (error.rateLimited)
			throw new APIError("TOO_MANY_REQUESTS", {
				message: PAYMENT_ERROR_CODES.PROVIDER_RATE_LIMITED.message,
				code: "PROVIDER_RATE_LIMITED",
			});
		if (isDefinitiveRejection(error) || !outcomeUnknown)
			throw new APIError("BAD_GATEWAY", {
				message: error.message,
				code: isDefinitiveRejection(error) ? code : uncertainCode,
			});
		throw uncertain(
			uncertainCode,
			`${PAYMENT_ERROR_CODES[uncertainCode].message}: ${error.message}`,
			commandId,
		);
	}
	if (outcomeUnknown)
		throw uncertain(uncertainCode, PAYMENT_ERROR_CODES[uncertainCode].message, commandId);
	throw new APIError("INTERNAL_SERVER_ERROR", {
		message: PAYMENT_ERROR_CODES[uncertainCode].message,
		code: uncertainCode,
	});
}

function logUnknownOutcome(ctx: GenericEndpointContext, operation: string, detail: string): void {
	ctx.context.logger.warn(
		`gcc-payments: the ${operation} outcome is unknown; the command stays pending until it is verified: ${detail}`,
	);
}

/** The order as stored now, after writes this request made. */
export async function reload(
	ctx: GenericEndpointContext,
	order: OrderRecord,
): Promise<OrderRecord> {
	return (
		(await ctx.context.adapter.findOne<OrderRecord>({
			model: ORDER_MODEL,
			where: [{ field: "id", value: order.id }],
		})) ?? order
	);
}

export function checkVoid(order: OrderRecord): { already: boolean } {
	if (order.status === "voided") return { already: true };
	assertConsistent(order);
	if (!["authorised", "partially_captured", "fully_captured"].includes(order.status))
		throw badRequest("OPERATION_NOT_SUPPORTED", `A ${order.status} order cannot be voided`);
	const money = orderMoney(order);
	if (money.refunded > 0 || money.pendingRefund > 0 || money.claimed > 0)
		throw badRequest(
			"OPERATION_NOT_SUPPORTED",
			"A refunded payment cannot be voided; refund the remainder instead",
		);
	return { already: false };
}

export function checkCancel(order: OrderRecord): { already: boolean } {
	if (order.status === "canceled") return { already: true };
	if (!["new", "approved"].includes(order.status) || order.capturedAmountMinor > 0)
		throw badRequest(
			"OPERATION_NOT_SUPPORTED",
			"Only an unpaid checkout can be canceled; void or refund a paid one",
		);
	return { already: false };
}

type VoidRef = { id: string; amountMinor?: number };

function verifiedVoid(voided: VoidRef | undefined, bound: number): VoidRef | undefined {
	if (!voided || voidAmountProblem(voided.amountMinor, bound)) return undefined;
	return voided;
}

function voidFacts(
	order: OrderRecord,
	remote: PaymentOrderState,
	voided: VoidRef | undefined,
): OrderFact[] {
	const facts = snapshotFacts(order, remote);
	if (!voided || remote.operations?.some((operation) => operation.kind === "voided")) return facts;
	// The snapshot reports the void only through its status: use the provider's own void ID and amount.
	const synthetic = facts.findIndex((fact) => fact.kind === "voided");
	if (synthetic >= 0) facts.splice(synthetic, 1);
	facts.push({
		kind: "voided",
		id: voided.id,
		...(voided.amountMinor !== undefined ? { amountMinor: voided.amountMinor } : {}),
	});
	return facts;
}

interface Reply {
	observed?: PaymentOrderState | undefined;
	confirmed?: boolean;
	voided?: VoidRef | undefined;
}

interface Read {
	remote: PaymentOrderState;
	plan: EvidencePlan;
}

/** What makes a void differ from a cancel: its request, its verification and its facts. */
interface Reversal<Response, Result extends { order?: PaymentOrderState | undefined }> {
	operation: "void" | "cancel";
	failedCode: PaymentErrorCode;
	unknownCode: OutcomeUnknownCode;
	recoverable: (error: unknown) => boolean;
	request: () => Promise<OptionalProviderResult<Result>>;
	replied: (result: Result | undefined, replyPlan: EvidencePlan) => Promise<Reply> | Reply;
	/** Settles the command from the reply alone, without a verifying read. */
	direct?: (reply: Reply, replyPlan: EvidencePlan) => Promise<Response | undefined>;
	/** Why the verifying read does not prove the reversal; undefined when it does. */
	verify: (remote: PaymentOrderState, reply: Reply | undefined) => string | undefined;
	settlement: (
		read: Read,
		reply: Reply | undefined,
	) => (order: OrderRecord) => Settlement<Response>;
}

export function runVoid(
	ctx: GenericEndpointContext,
	deps: ReversalDeps,
	command: MoneyCommand<{ already: boolean }>,
	row: OrderRecord,
	providerOrderId: string,
	request: () => Promise<OptionalProviderResult<PaymentVoidResult>>,
): Promise<AdminVoidResponse> {
	const { engine, provider } = deps;
	return runReversal(ctx, deps, command, row, providerOrderId, {
		operation: "void",
		failedCode: "VOID_FAILED",
		unknownCode: "VOID_OUTCOME_UNKNOWN",
		recoverable: reportsAlreadyVoided,
		request,
		replied: (result) => ({
			observed: result?.order,
			confirmed: result?.status === "voided",
			voided: result?.voidId
				? {
						id: result.voidId,
						...(result.amountMinor !== undefined ? { amountMinor: result.amountMinor } : {}),
					}
				: undefined,
		}),
		async direct(reply, replyPlan) {
			// A void the reply verified (its ID and an amount the payment can hold) completes without a further read.
			const direct = reply.confirmed
				? verifiedVoid(reply.voided, orderMoney(row).captured || row.amountMinor)
				: undefined;
			if (!direct) return undefined;
			const response = await command.settle(() => ({
				response: { providerOrderId, status: "voided" as const, voidId: direct.id },
				record: (completed) =>
					observedPatch(
						ctx,
						engine,
						provider,
						completed,
						reply.observed,
						[{ kind: "voided", ...direct }],
						{ plan: replyPlan },
					).patch,
			}));
			await followUp(ctx, deps, row, providerOrderId, "void", "is recorded");
			return response;
		},
		verify(remote, reply) {
			// A reversal of nothing, a negative one or one larger than the payment leaves the command unresolved.
			const bound = Math.max(remote.capturedAmountMinor, orderMoney(row).captured);
			const problem = voidAmountProblem(reply?.voided?.amountMinor, bound || row.amountMinor);
			if (problem) return `the void's reply cannot be verified: ${problem}`;
			// Releasing the command on a stale read would let another command race a void that is still landing.
			if (remote.status !== "voided")
				return "the provider does not report the payment as voided yet";
			return undefined;
		},
		settlement({ remote, plan }, reply) {
			const voidId =
				reply?.voided?.id ??
				remote.operations?.find((operation) => operation.kind === "voided")?.id;
			const discovery = snapshotDiscovery(remote);
			return () => ({
				response: { providerOrderId, status: "voided" as const, ...(voidId ? { voidId } : {}) },
				record: (completed) =>
					factsPatch(
						ctx,
						engine,
						provider,
						completed,
						voidFacts(completed, remote, reply?.voided),
						discovery,
						plan,
					),
			});
		},
	});
}

export function runCancel(
	ctx: GenericEndpointContext,
	deps: ReversalDeps,
	command: MoneyCommand<{ already: boolean }>,
	row: OrderRecord,
	providerOrderId: string,
	request: () => Promise<OptionalProviderResult<PaymentCancelCheckoutResult>>,
): Promise<AdminCancelResponse> {
	const { engine, provider } = deps;
	return runReversal(ctx, deps, command, row, providerOrderId, {
		operation: "cancel",
		failedCode: "CANCEL_FAILED",
		unknownCode: "CANCEL_OUTCOME_UNKNOWN",
		recoverable: reportsAlreadyCanceled,
		request,
		async replied(result, replyPlan) {
			// Moyasar answers the cancel with the canceled invoice, which may already settle the command.
			await applyObservedOrder(
				ctx,
				engine,
				provider,
				orderById(row.id),
				result?.order,
				false,
				replyPlan,
			);
			return {};
		},
		verify(remote) {
			// A payment that won the race is a definite outcome too. A checkout still payable leaves the command unresolved.
			return ["new", "approved", "updated"].includes(remote.status) &&
				remote.capturedAmountMinor === 0
				? "the provider still reports the checkout as payable"
				: undefined;
		},
		settlement({ remote, plan }) {
			const discovery = snapshotDiscovery(remote);
			return (order) => {
				const patch = evidencePatch(ctx, engine, provider, order, {
					facts: snapshotFacts(order, remote),
					plan,
				});
				const status = (
					typeof patch?.status === "string" ? patch.status : order.status
				) as CanonicalStatus;
				return {
					response: { providerOrderId, status },
					record: (completed) =>
						factsPatch(
							ctx,
							engine,
							provider,
							completed,
							snapshotFacts(completed, remote),
							discovery,
							plan,
						),
				};
			};
		},
	});
}

async function runReversal<
	Response extends object,
	Result extends { providerOrderId: string; order?: PaymentOrderState | undefined },
>(
	ctx: GenericEndpointContext,
	deps: ReversalDeps,
	command: MoneyCommand<{ already: boolean }>,
	row: OrderRecord,
	providerOrderId: string,
	reversal: Reversal<Response, Result>,
): Promise<Response> {
	const where = orderById(row.id);
	const replyPlan = evidencePlan(row);
	let reply: Reply | undefined;
	if (!command.checked?.already) {
		try {
			// A reversal is safe to repeat: a pending one is sent again rather than guessed.
			const result = await command.send(reversal.request, {
				recoverable: reversal.recoverable,
				idempotent: true,
			});
			if (result && result.providerOrderId !== providerOrderId)
				throw new Error(`gcc-payments: ${reversal.operation} returned another provider order`);
			reply = await reversal.replied(result || undefined, replyPlan);
		} catch (error) {
			const done = await completedResult(ctx, where, command.entry, "id");
			if (done) return done as Response;
			if (!reversal.recoverable(error))
				mapProviderFailure(
					ctx,
					error,
					reversal.operation,
					reversal.failedCode,
					reversal.unknownCode,
					command.entry.id,
					command.state === "reserved",
					await reload(ctx, row),
				);
		}
	}
	const commandId = command.entry.id;
	const direct = reply && (await reversal.direct?.(reply, replyPlan));
	if (direct) return direct;
	await applyObservedOrder(
		ctx,
		deps.engine,
		deps.provider,
		where,
		reply?.observed,
		false,
		replyPlan,
	);
	// A failed follow-up read is logged and never turns the settled outcome into an unknown one.
	const settled = await completedResult(ctx, where, command.entry, "id");
	if (settled) {
		await followUp(
			ctx,
			deps,
			row,
			providerOrderId,
			reversal.operation,
			"is settled by the provider's reply",
		);
		return settled as Response;
	}
	const read = await readAfter(ctx, deps, row, providerOrderId, reversal, command.entry);
	if ("settled" in read) return read.settled as Response;
	const why = reversal.verify(read.remote, reply);
	if (why !== undefined)
		return unresolvedAfterRead(ctx, deps, row, providerOrderId, read, {
			code: reversal.unknownCode,
			why,
			commandId,
		});
	const settlement = reversal.settlement(read, reply);
	return settleVerified(ctx, deps, row, commandId, read, () => command.settle(settlement));
}

async function followUp(
	ctx: GenericEndpointContext,
	deps: ReversalDeps,
	row: OrderRecord,
	providerOrderId: string,
	operation: "void" | "cancel",
	settled: string,
): Promise<void> {
	try {
		await reconcileOrder(ctx, deps.engine, deps.provider, await reload(ctx, row), providerOrderId);
	} catch (error) {
		const scheduled = needsReconcile(await reload(ctx, row));
		ctx.context.logger.warn(
			`gcc-payments: the ${operation} of order ${row.id} (${providerOrderId}) ${settled}; the follow-up read failed and ${scheduled ? "the order stays scheduled for another read" : "no further read is scheduled (the order has no open money work)"}: ${errorMessage(error)}`,
		);
	}
}

async function readAfter(
	ctx: GenericEndpointContext,
	deps: ReversalDeps,
	row: OrderRecord,
	providerOrderId: string,
	reversal: Pick<Reversal<unknown, object>, "operation" | "unknownCode">,
	entry: PendingCommand,
): Promise<Read | { settled: Record<string, unknown> }> {
	const { engine, provider } = deps;
	const commandId = entry.id;
	const where = orderById(row.id);
	// Taken before the verifying read, so a capture confirmed or decided while it is in flight is not restored.
	const plan = evidencePlan(await reload(ctx, row));
	try {
		return {
			remote: await provider.fetchOrder(providerOrderId, { logger: ctx.context.logger }),
			plan,
		};
	} catch (error) {
		const attached = observedOrderOf(error);
		if (isDiscrepancy(error)) {
			await commitBlock(ctx, deps, where, error, {}, plan);
			if (attached) await applyObservedOrder(ctx, engine, provider, where, attached, false, plan);
			const done = await completedResult(ctx, where, entry, "id");
			if (done) return { settled: done };
			throw providerDiscrepancy(await reload(ctx, row), { reason: error.message, commandId });
		}
		if (attached) await applyObservedOrder(ctx, engine, provider, where, attached, false, plan);
		const done = await completedResult(ctx, where, entry, "id");
		if (done) return { settled: done };
		logUnknownOutcome(
			ctx,
			reversal.operation,
			`the provider read that verifies it failed: ${errorMessage(error)}`,
		);
		const latest = await reload(ctx, row);
		if (standingDiscrepancy(latest)) throw providerDiscrepancy(latest, { commandId });
		throw outcomeUnknown(
			reversal.unknownCode,
			"the provider read that verifies it failed",
			commandId,
		);
	}
}

async function settleVerified<Response>(
	ctx: GenericEndpointContext,
	deps: ReversalDeps,
	row: OrderRecord,
	commandId: string,
	read: Read,
	settle: () => Promise<Response>,
): Promise<Response> {
	const { remote, plan } = read;
	const evidence = snapshotEvidence(row, remote, snapshotDiscovery(remote).incompleteRead);
	try {
		return await blockingDiscrepancies(ctx, deps, orderById(row.id), plan, settle, evidence);
	} catch (error) {
		if (isDiscrepancy(error))
			throw providerDiscrepancy(await reload(ctx, row), { reason: error.message, commandId });
		throw error;
	}
}

async function unresolvedAfterRead(
	ctx: GenericEndpointContext,
	deps: ReversalDeps,
	row: OrderRecord,
	providerOrderId: string,
	read: Read,
	unknown: { code: OutcomeUnknownCode; why: string; commandId: string },
): Promise<never> {
	try {
		await reconcileOrder(ctx, deps.engine, deps.provider, row, providerOrderId, {
			remote: { snapshot: read.remote, plan: read.plan },
		});
	} catch (error) {
		ctx.context.logger.warn(
			`gcc-payments: could not record the provider read of order ${row.id} (${providerOrderId}): ${errorMessage(error)}`,
		);
	}
	const latest = await reload(ctx, row);
	if (standingDiscrepancy(latest))
		throw providerDiscrepancy(latest, { commandId: unknown.commandId });
	throw outcomeUnknown(unknown.code, unknown.why, unknown.commandId);
}
