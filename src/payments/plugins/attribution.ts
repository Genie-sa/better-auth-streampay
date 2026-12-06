import type { ProviderCapabilities } from "../core/provider";
import type { PaymentMoneyOperation, PaymentRefundState } from "../core/types";
import type { CommandTarget, JournalEntry, OperatorHold } from "./journals";
import {
	confirmedOwnerKey,
	type Identity,
	isLiveRefund,
	keyStrength,
	type Ledger,
	type Money,
	type RefundEntry,
	type RefundRequest,
	type RefundView,
	refundView,
	reportedKeys,
} from "./ledger";

// At least one read's worth for a bundled adapter (Tap: 20 list pages of 50; Moyasar: one refund per payment).
export const MAX_NAMED_REFUNDS = 1000;

export const NO_OWNER = "\u0000no-owner";

export function confirmedKeysOf(identity: Identity, entry: RefundEntry): Set<string> {
	const keys = new Set(
		reportedKeys(identity)
			.filter((reported) => reported.observed !== true)
			.map((reported) => reported.key),
	);
	if (entry.request && !entry.request.inferred) keys.add(entry.request.key);
	return keys;
}

export function disownedFor(
	journal: readonly JournalEntry[],
	key: string | undefined,
): Set<string> {
	const ids = new Set<string>();
	if (key === undefined) return ids;
	for (const entry of journal)
		if (entry.state === "released" && entry.requestKey === key)
			for (const id of entry.disownedRefundIds ?? []) ids.add(id);
	return ids;
}

export type RefundClaim = Partial<
	Pick<CommandTarget, "providerOrderId" | "requestKey" | "reference" | "amountMinor" | "currency">
> &
	Pick<OperatorHold, "refundId" | "refundIds">;

export function commandRefundRequest(claim: RefundClaim): RefundRequest | undefined {
	if (!claim.requestKey) return undefined;
	return {
		key: claim.requestKey,
		...(claim.reference !== undefined ? { reference: claim.reference } : {}),
	};
}

function refundStateOf(operations: readonly PaymentMoneyOperation[]): PaymentRefundState {
	const states = operations.map((operation) => operation.state ?? "succeeded");
	if (states.every((state) => state === "succeeded")) return "succeeded";
	if (states.every((state) => state === "failed")) return "failed";
	return states.includes("unknown") ? "unknown" : "pending";
}

export function splitRefundResponse(
	providerOrderId: string,
	amountMinor: number,
	operations: readonly PaymentMoneyOperation[],
) {
	if (operations.length < 2 || !operations.some((operation) => operation.state === "failed"))
		return refundResponse(providerOrderId, amountMinor, operations);
	const live = operations.filter((operation) => operation.state !== "failed");
	const response = refundResponse(
		providerOrderId,
		live.reduce((sum, operation) => sum + operation.amountMinor, 0),
		operations,
	);
	return { ...response, state: live.length === 0 ? "failed" : refundStateOf(live) };
}

export function refundResponse(
	providerOrderId: string,
	amountMinor: number,
	operations: readonly PaymentMoneyOperation[],
	refundId = operations[0]?.id ?? "",
) {
	return {
		refundId,
		providerOrderId,
		amountMinor,
		state: refundStateOf(operations),
		operations: operations.map((operation) => ({ ...operation })),
	};
}

function isRecordWithId(value: unknown): value is { id: string } {
	return (
		typeof value === "object" && value !== null && typeof Reflect.get(value, "id") === "string"
	);
}

export function resultRefundIds(result: Record<string, unknown>): string[] {
	const ids = new Set<string>();
	if (typeof result.refundId === "string" && result.refundId.length > 0) ids.add(result.refundId);
	if (Array.isArray(result.operations))
		for (const operation of result.operations) if (isRecordWithId(operation)) ids.add(operation.id);
	return [...ids];
}

export function heldRefundIds(hold: Pick<OperatorHold, "refundId" | "refundIds">): string[] {
	return [
		...new Set([
			...(hold.refundId !== undefined ? [hold.refundId] : []),
			...(hold.refundIds ?? []),
		]),
	];
}

function evidenceRequest(entry: RefundEntry): RefundRequest | undefined {
	return entry.request && !entry.request.inferred ? entry.request : undefined;
}

export function ownersOf(journal: readonly JournalEntry[], ledger: Ledger): Map<string, string> {
	const owners = new Map<string, string>();
	const claim = (refundId: string, commandId: string) => {
		if (!owners.has(refundId)) owners.set(refundId, commandId);
	};
	// An operator's ownership decision comes first: it names the one owner, or none.
	for (const entry of Object.values(ledger.entries))
		if (entry.kind === "refunded" && entry.owner)
			claim(entry.id, entry.owner.commandId ?? NO_OWNER);
	for (const entry of journal) {
		if (entry.state !== "completed") continue;
		if (entry.awaiting) for (const id of heldRefundIds(entry.awaiting)) claim(id, entry.id);
		if (!entry.awaiting) for (const id of resultRefundIds(entry.result)) claim(id, entry.id);
	}
	for (const entry of Object.values(ledger.entries)) {
		if (entry.kind !== "refunded" || !entry.request) continue;
		const key = entry.request.key;
		const command = journal.find((candidate) => {
			const target =
				candidate.state === "pending"
					? candidate
					: candidate.state === "completed"
						? (candidate.awaiting ?? candidate.binding)
						: undefined;
			return target?.requestKey === key;
		});
		if (command) claim(entry.id, command.id);
	}
	return owners;
}

function foreign(identity: Identity, entry: RefundEntry, claim: RefundClaim): boolean {
	if (entry.owner) return !decidedFor(entry, claim);
	if (entry.request === null) return true;
	if (entry.request && entry.request.key !== claim.requestKey) return true;
	if (identity.requestKey === null && identity.requestKeys) {
		const owner = confirmedOwnerKey(identity);
		if (owner !== undefined) return owner !== claim.requestKey;
		return claim.requestKey === undefined || keyStrength(identity, claim.requestKey) === undefined;
	}
	if (identity.requestKey !== undefined) return identity.requestKey !== claim.requestKey;
	if (identity.reference !== undefined) return identity.reference !== claim.reference;
	return false;
}

export function carriesKey(identity: Identity, entry: RefundEntry, claim: RefundClaim): boolean {
	if (claim.requestKey === undefined) return false;
	if (entry.owner) return decidedFor(entry, claim);
	return (
		evidenceRequest(entry)?.key === claim.requestKey ||
		(identity.requestKey === claim.requestKey && identity.keyObserved !== true) ||
		confirmedOwnerKey(identity) === claim.requestKey
	);
}

export function observesKey(identity: Identity, entry: RefundEntry, claim: RefundClaim): boolean {
	if (claim.requestKey === undefined) return false;
	if (entry.owner) return decidedFor(entry, claim);
	return (
		evidenceRequest(entry)?.key === claim.requestKey ||
		keyStrength(identity, claim.requestKey) !== undefined
	);
}

function keyTie(
	identity: Identity,
	entry: RefundEntry,
	claim: RefundClaim,
): "confirmed" | "observed" | undefined {
	if (claim.requestKey === undefined) return undefined;
	if (entry.owner) return decidedFor(entry, claim) ? "confirmed" : undefined;
	if (evidenceRequest(entry)?.key === claim.requestKey) return "confirmed";
	return keyStrength(identity, claim.requestKey);
}

interface KeyCarrier {
	refundId: string;
	confirmed: boolean;
}

export function keyCarriers(ledger: Ledger, claim: RefundClaim): KeyCarrier[] {
	if (claim.requestKey === undefined) return [];
	const carriers: KeyCarrier[] = [];
	for (const entry of Object.values(ledger.entries)) {
		if (entry.kind !== "refunded") continue;
		const view = refundView(entry);
		if (!isLiveRefund(view)) continue;
		const tie = keyTie(view.identity, entry, claim);
		if (tie) carriers.push({ refundId: entry.id, confirmed: tie === "confirmed" });
	}
	return carriers;
}

export function fixedClaimedRefundMinor(journal: readonly JournalEntry[], ledger: Ledger): number {
	let fixed = 0;
	const confirmed = (claim: RefundClaim) => {
		const carriers = keyCarriers(ledger, claim);
		return carriers.some((carrier) => carrier.confirmed) || carriers.length > MAX_NAMED_REFUNDS;
	};
	for (const entry of journal) {
		if (entry.state === "pending") {
			if (entry.operation === "refund" && confirmed(entry)) fixed += entry.amountMinor ?? 0;
		} else if (entry.state === "completed") {
			if (entry.awaiting?.operation === "refund") {
				if (!releasableHold(entry.awaiting, ledger) || confirmed(entry.awaiting))
					fixed += entry.awaiting.amountMinor ?? 0;
			} else if (entry.unproven && entry.binding && confirmed(entry.binding))
				fixed += entry.binding.amountMinor ?? 0;
		}
	}
	return fixed;
}

// `unshown` ids read as absent, foreign or empty, such as Moyasar's `<paymentId>:refund` for a failed request.
export function releasableHold(
	hold: OperatorHold,
	ledger: Ledger,
	unshown: ReadonlySet<string> = new Set(),
): boolean {
	if (hold.operation !== "refund") return false;
	const ids = heldRefundIds(hold);
	if (ids.length === 0) return hold.reopened === true;
	return ids.every((id) => {
		const entry = refundEntry(ledger, id);
		return entry ? !isLiveRefund(refundView(entry)) : unshown.has(id);
	});
}

export function refundImpossible(
	order: { refundable?: boolean | null },
	money: Pick<Money, "captured" | "refunded" | "pendingRefund" | "voidRequested">,
): boolean {
	if (money.refunded > 0 || money.pendingRefund > 0) return false;
	return (
		(money.captured > 0 && money.voidRequested >= money.captured) || order.refundable === false
	);
}

// `reference` rests on a merchant reference staying unique, so it is checked again on every write.
type MatchBasis = "key" | "reference" | "named";

export interface ClaimMatch {
	entries: RefundEntry[];
	views: RefundView[];
	basis: MatchBasis;
}

export interface AttributionRules {
	keyOnly?: boolean;
	singleRefund?: boolean;
}

export function attributionRules(provider?: {
	capabilities?:
		| Partial<Pick<ProviderCapabilities, "refundsCarryRequestKey" | "multipleRefunds">>
		| undefined;
}): AttributionRules {
	return {
		...(provider?.capabilities?.refundsCarryRequestKey === true ? { keyOnly: true } : {}),
		...(provider?.capabilities?.multipleRefunds === false ? { singleRefund: true } : {}),
	};
}

function decidedFor(entry: RefundEntry, claim: RefundClaim): boolean {
	return (
		entry.owner !== undefined &&
		entry.owner.commandId !== null &&
		entry.owner.requestKey === claim.requestKey
	);
}

// Amount and identity always come from the same report.
function failureProves(entry: RefundEntry, claim: RefundClaim, impossible: boolean): boolean {
	if (entry.owner && !decidedFor(entry, claim)) return false;
	if (entry.request === null) return false;
	if (entry.request && entry.request.key !== claim.requestKey) return false;
	const attributed = evidenceRequest(entry)?.key === claim.requestKey || decidedFor(entry, claim);
	return (entry.failed ?? []).some((report) => {
		if (report.amountMinor !== 0 && report.amountMinor !== claim.amountMinor) return false;
		if (report.requestKey !== undefined) {
			if (report.requestKey !== claim.requestKey) return false;
			if (report.keyObserved !== true) return true;
		}
		if (
			report.reference !== undefined &&
			claim.reference !== undefined &&
			report.reference !== claim.reference
		)
			return false;
		return attributed || impossible;
	});
}

export function matchClaim(
	claim: RefundClaim,
	ledger: Ledger,
	owners: ReadonlyMap<string, string>,
	self: string,
	impossible: boolean,
	rules: AttributionRules,
	byReference = true,
): ClaimMatch | null {
	if (claim.amountMinor === undefined) return null;
	const free = Object.values(ledger.entries).filter(
		(entry): entry is RefundEntry =>
			entry.kind === "refunded" && (owners.get(entry.id) ?? self) === self,
	);
	const viewed = free.map((entry) => ({ entry, view: refundView(entry) }));
	const exact = viewed.filter(({ entry, view }) => carriesKey(view.identity, entry, claim));
	let set = exact.filter(({ entry }) => entry.request !== null);
	let basis: MatchBasis = "key";
	if (exact.length > 0 && set.length === 0) return null;
	if (exact.length === 0) {
		if (claim.reference === undefined || !byReference) return null;
		if (rules.keyOnly && claim.requestKey !== undefined) return null;
		basis = "reference";
		set = viewed.filter(
			({ entry, view }) =>
				(entry.request === undefined ||
					(entry.request?.inferred === true && entry.request.key === claim.requestKey)) &&
				view.identity.requestKey === undefined &&
				view.identity.reference === claim.reference,
		);
		if (set.length !== 1) return null;
	}
	const live = set.filter(({ view }) => isLiveRefund(view));
	if (
		basis === "key" &&
		live.length < set.length &&
		set.every(({ entry }) => decidedFor(entry, claim)) &&
		splitCarries(
			set.map(({ view }) => view),
			claim.amountMinor,
			set.length === exact.length,
		)
	)
		return {
			entries: set.map(({ entry }) => entry),
			views: set.map(({ view }) => view),
			basis: "named",
		};
	if (live.length > 0) {
		const total = live.reduce((sum, { view }) => sum + view.requestedMinor, 0);
		if (total !== claim.amountMinor) return null;
		return { entries: live.map(({ entry }) => entry), views: live.map(({ view }) => view), basis };
	}
	if (!set.every(({ entry }) => failureProves(entry, claim, impossible))) return null;
	return { entries: set.map(({ entry }) => entry), views: set.map(({ view }) => view), basis };
}

export function refundEntry(ledger: Ledger, refundId: string): RefundEntry | undefined {
	return Object.values(ledger.entries).find(
		(entry): entry is RefundEntry => entry.kind === "refunded" && entry.id === refundId,
	);
}

export function bindHold(
	hold: OperatorHold,
	ledger: Ledger,
	owners: ReadonlyMap<string, string>,
	self: string,
	impossible: boolean,
	rules: AttributionRules,
): ClaimMatch | null {
	const ids = heldRefundIds(hold);
	const named = ids.map((id) => refundEntry(ledger, id));
	const keyed = rules.keyOnly === true && hold.requestKey !== undefined;
	const usable = named.every(
		(entry) =>
			entry !== undefined &&
			(owners.get(entry.id) ?? self) === self &&
			!foreign(refundView(entry).identity, entry, hold) &&
			(!keyed || observesKey(refundView(entry).identity, entry, hold)),
	);
	if (ids.length > 0 && usable) {
		const entries = named as RefundEntry[];
		const views = entries.map((entry) => refundView(entry));
		if (views.every(isLiveRefund)) {
			const total = views.reduce((sum, view) => sum + view.requestedMinor, 0);
			if (total === hold.amountMinor) return { entries, views, basis: "named" };
		} else if (
			entries.length === 1 &&
			entries[0] &&
			failureProves(entries[0], hold, impossible) &&
			!liveCarrier(hold, ledger, owners, self)
		)
			return { entries, views, basis: "named" };
		else if (
			entries.length > 1 &&
			hold.amountMinor !== undefined &&
			splitCarries(views, hold.amountMinor, carriersNamed(hold, ids, ledger, owners, self)) &&
			(views.some(isLiveRefund) || !liveCarrier(hold, ledger, owners, self))
		)
			return { entries, views, basis: "named" };
	}
	const pool = new Map(owners);
	for (const id of hold.rejectedRefundIds ?? []) pool.set(id, REJECTED);
	const byReference = ids.length === 0 && rules.singleRefund === true;
	const match = matchClaim(hold, ledger, pool, self, impossible, rules, byReference);
	if (match && ids.length > 0 && !match.views.some(isLiveRefund)) {
		const matched = new Set(match.entries.map((entry) => entry.id));
		const outstanding = named.some(
			(entry, index) =>
				!matched.has(ids[index] ?? "") && (entry === undefined || isLiveRefund(refundView(entry))),
		);
		if (outstanding) return null;
	}
	return match;
}

const SINGLE_FAILURE_NAMED =
	"the order records it as failed, and naming one failed refund settles nothing. If that failure is this command's, record it with resolve-refund-owner (a command that also waits on other named refunds then settles once you name this refund again); if the command's request moved no money, release a pending command with not_applied; if the provider dashboard shows the refund succeeded, read it first with verify-refunds; if the provider split the request, name every part";

export function liveCarrier(
	claim: RefundClaim,
	ledger: Ledger,
	owners: ReadonlyMap<string, string>,
	self: string,
	except: ReadonlySet<string> = new Set(),
): boolean {
	return Object.values(ledger.entries).some((entry) => {
		if (entry.kind !== "refunded" || entry.request === null || except.has(entry.id)) return false;
		if ((owners.get(entry.id) ?? self) !== self) return false;
		const view = refundView(entry);
		return isLiveRefund(view) && carriesKey(view.identity, entry, claim);
	});
}

// A failed part that reported 0 and was never seen at an amount has an unknown share.
function splitCarries(
	views: readonly RefundView[],
	amountMinor: number,
	covered: boolean,
): boolean {
	const total = views.reduce((sum, view) => sum + view.requestedMinor, 0);
	if (total === amountMinor) return true;
	const failed = views.filter((view) => !isLiveRefund(view));
	return (
		covered &&
		failed.length > 0 &&
		failed.length < views.length &&
		failed.some((view) => view.requestedMinor === 0) &&
		total < amountMinor
	);
}

function carriersNamed(
	claim: RefundClaim,
	ids: readonly string[],
	ledger: Ledger,
	owners: ReadonlyMap<string, string>,
	self: string,
): boolean {
	const named = new Set(ids);
	return Object.values(ledger.entries).every(
		(entry) =>
			entry.kind !== "refunded" ||
			named.has(entry.id) ||
			(owners.get(entry.id) ?? self) !== self ||
			!carriesKey(refundView(entry).identity, entry, claim),
	);
}

const REJECTED = "\u0000rejected";

export function matchOperations(match: ClaimMatch, currency: string): PaymentMoneyOperation[] {
	return match.entries.map((entry, index) => {
		const view = match.views[index] ?? refundView(entry);
		const { requestKey, reference } = view.identity;
		return {
			id: entry.id,
			kind: "refunded",
			// A partial success still reserves its rest: the operation stays pending for its whole amount.
			amountMinor: view.amountMinor + view.remainderMinor,
			currency: currency as PaymentMoneyOperation["currency"],
			state: view.remainderMinor > 0 ? "pending" : view.state,
			...(typeof reference === "string" ? { reference } : {}),
			...(typeof requestKey === "string" ? { requestKey } : {}),
		};
	});
}

function failureTrap(entry: RefundEntry, claim: RefundClaim): boolean {
	if (failureProves(entry, claim, false)) return false;
	return (entry.failed ?? []).some(
		(report) => report.amountMinor === 0 || report.amountMinor === claim.amountMinor,
	);
}

export function namingConflict(
	claim: RefundClaim,
	ids: readonly string[],
	ledger: Ledger,
	owners: ReadonlyMap<string, string>,
	self: string,
): string | undefined {
	const it = (refundId: string) => (ids.length === 1 ? "it" : `refund ${refundId}`);
	let recorded = 0;
	let total = 0;
	const views: RefundView[] = [];
	for (const refundId of ids) {
		const owner = owners.get(refundId);
		if (owner === NO_OWNER) return `an operator decided that ${it(refundId)} belongs to no command`;
		if (owner !== undefined && owner !== self)
			return `another command already answers with ${it(refundId)}`;
		const entry = refundEntry(ledger, refundId);
		if (!entry) continue;
		const view = refundView(entry);
		if (!isLiveRefund(view) && ids.length === 1) {
			if (failureTrap(entry, claim)) return SINGLE_FAILURE_NAMED;
			continue;
		}
		if (foreign(view.identity, entry, claim))
			return `the provider recorded ${it(refundId)} for another request`;
		recorded++;
		views.push(view);
		total += view.requestedMinor;
	}
	if (claim.amountMinor === undefined) return undefined;
	const carries =
		recorded === ids.length &&
		splitCarries(views, claim.amountMinor, carriersNamed(claim, ids, ledger, owners, self));
	if (total > claim.amountMinor || (recorded === ids.length && !carries))
		return ids.length === 1
			? `the order records it with ${total} minor units`
			: `the order records these refunds with ${total} minor units, not ${claim.amountMinor}`;
	return undefined;
}

export function competingConfirmedKey(
	ledger: Ledger,
	claim: RefundClaim,
	operations: readonly PaymentMoneyOperation[],
	incoming: readonly PaymentMoneyOperation[],
): { refundId: string; key: string } | undefined {
	if (claim.requestKey === undefined) return undefined;
	for (const operation of operations) {
		if (operation.kind !== "refunded") continue;
		const entry = refundEntry(ledger, operation.id);
		if (entry?.owner) continue;
		const keys = entry ? confirmedKeysOf(refundView(entry).identity, entry) : new Set<string>();
		for (const other of incoming)
			if (
				other.kind === "refunded" &&
				other.id === operation.id &&
				other.requestKey !== undefined &&
				other.requestKeyAttribution !== "observed"
			)
				keys.add(other.requestKey);
		for (const key of keys) if (key !== claim.requestKey) return { refundId: operation.id, key };
	}
	return undefined;
}

export function attributionConflict(
	journal: readonly JournalEntry[],
	ledger: Ledger,
	self: string,
	claim: RefundClaim,
	refundIds: readonly string[],
): string | undefined {
	const owners = ownersOf(journal, ledger);
	const disowned = disownedFor(journal, claim.requestKey);
	for (const refundId of refundIds) {
		const owner = owners.get(refundId);
		if (owner === NO_OWNER)
			return `an operator decided that refund ${refundId} belongs to no command`;
		if (owner !== undefined && owner !== self)
			return `another command already answers with refund ${refundId}`;
		if (disowned.has(refundId))
			return `an operator disowned refund ${refundId} for an earlier command with this request key, so only an operator can assign it: record it for this command with resolve-refund-owner, or, if it is not this command's, decide with resolve-refund-owner that it belongs to no command (commandId null) and then release this command with resolve-command not_applied`;
		const request = refundEntry(ledger, refundId)?.request;
		if (request === null) return `refund ${refundId} is disputed between two commands`;
		if (request && !request.inferred && request.key !== claim.requestKey)
			return `refund ${refundId} is attributed to another request`;
	}
	return undefined;
}
