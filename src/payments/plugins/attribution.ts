/**
 * Which engine command a provider refund answers (money rule P5), and which command owns each
 * native refund ID. Pure, over the ledger, so every operation the order has ever seen counts: an
 * ambiguity seen once cannot disappear because a later list omits one candidate, and an attribution
 * that rests on a merchant reference alone is checked again on every write (P-B). The reducer runs
 * it in the write that records the operations, so a command completes, and an operator hold clears,
 * in the same write that books the money.
 */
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

/**
 * The most native refund IDs one operator decision can name (round 29, engine blockers 2 and 7):
 * `resolve-command`'s `refundId` and `refundIds` together, and its `disownRefundIds`. It is at least
 * what a bundled adapter can book on one order in one read (Tap reads at most 20 list pages of 50
 * refunds; Moyasar takes one refund per payment), so every split refund and every carrier set the
 * engine books from one read can be named in one call. A command whose observed carriers exceed it
 * is not advertised as releasable (`fixedClaimedRefundMinor`), so the capture scope never offers a
 * release the endpoint cannot express.
 */
export const MAX_NAMED_REFUNDS = 1000;

/** The owner `ownersOf` gives a refund an operator decided belongs to no command (round 29). */
export const NO_OWNER = "\u0000no-owner";

/**
 * The request keys reports confirmed on a refund (round 29, engine blocker 3): every key a read
 * confirmed (`Identity.requestKeys`, or the agreed key when not only observed), and the key of the
 * command an evidence attribution names. Observed keys are left out: they prove no owner.
 */
export function confirmedKeysOf(identity: Identity, entry: RefundEntry): Set<string> {
	const keys = new Set(
		reportedKeys(identity)
			.filter((reported) => reported.observed !== true)
			.map((reported) => reported.key),
	);
	const request = entry.request && !entry.request.inferred ? entry.request : undefined;
	if (request) keys.add(request.key);
	return keys;
}

/**
 * The refund IDs that operators disowned when releasing a command with request key `key` (round 29,
 * engine blocker 5, residual q2): the released records keep them with the key. A later command with
 * the same deterministic key never takes them automatically, even when a read later confirms the key
 * on one: they were known before its dispatch as refunds that were not that request's, so only an
 * operator decides (naming the refund, or an ownership decision).
 */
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

/** What attributes refund operations to a command: its target and request identity. */
export type RefundClaim = Partial<
	Pick<CommandTarget, "providerOrderId" | "requestKey" | "reference" | "amountMinor" | "currency">
> &
	Pick<OperatorHold, "refundId" | "refundIds">;

/** The request identity a refund entry keeps from the command it is attributed to. */
export function commandRefundRequest(claim: RefundClaim): RefundRequest | undefined {
	if (!claim.requestKey) return undefined;
	return {
		key: claim.requestKey,
		...(claim.reference !== undefined ? { reference: claim.reference } : {}),
	};
}

/** The overall state of a refund that the provider split into several native operations. */
export function refundStateOf(operations: readonly PaymentMoneyOperation[]): PaymentRefundState {
	const states = operations.map((operation) => operation.state ?? "succeeded");
	if (states.every((state) => state === "succeeded")) return "succeeded";
	if (states.every((state) => state === "failed")) return "failed";
	return states.includes("unknown") ? "unknown" : "pending";
}

/**
 * The response for a refund an operator closed with every native part of a split (round 29, engine
 * blocker 1), succeeded and failed parts together: it settles at the sum of the parts that did not
 * fail, and states the parts' combined outcome (`succeeded` once every live part settled, `failed`
 * when every part failed). Any other set of operations answers as `refundResponse`.
 */
export function splitRefundResponse(
	providerOrderId: string,
	amountMinor: number,
	operations: readonly PaymentMoneyOperation[],
) {
	const failed = operations.filter((operation) => operation.state === "failed");
	if (operations.length < 2 || failed.length === 0)
		return refundResponse(providerOrderId, amountMinor, operations);
	const live = operations.filter((operation) => operation.state !== "failed");
	const response = refundResponse(
		providerOrderId,
		live.reduce((sum, operation) => sum + operation.amountMinor, 0),
		operations,
	);
	return { ...response, state: live.length === 0 ? "failed" : refundStateOf(live) };
}

/** The response an admin refund returns, built the same way on every completion path. */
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

/** Every native refund ID a completed command's saved result names. */
export function resultRefundIds(result: Record<string, unknown>): string[] {
	const ids = new Set<string>();
	if (typeof result.refundId === "string" && result.refundId.length > 0) ids.add(result.refundId);
	if (Array.isArray(result.operations))
		for (const operation of result.operations) if (isRecordWithId(operation)) ids.add(operation.id);
	return [...ids];
}

/** The native refund IDs an operator hold names. */
export function heldRefundIds(hold: Pick<OperatorHold, "refundId" | "refundIds">): string[] {
	return [
		...new Set([
			...(hold.refundId !== undefined ? [hold.refundId] : []),
			...(hold.refundIds ?? []),
		]),
	];
}

/** The command a strong (non-inferred) attribution names, when one does. */
function evidenceRequest(entry: RefundEntry): RefundRequest | undefined {
	return entry.request && !entry.request.inferred ? entry.request : undefined;
}

/**
 * The command that owns each native refund ID: the one whose result names it, the operator hold
 * that waits for it, or the command the ledger attributes it to. A native ID has at most one owner.
 * A disputed attribution names no owner; the commands whose results name the ID still own it.
 */
export function ownersOf(journal: readonly JournalEntry[], ledger: Ledger): Map<string, string> {
	const owners = new Map<string, string>();
	const claim = (refundId: string, commandId: string) => {
		if (!owners.has(refundId)) owners.set(refundId, commandId);
	};
	// An operator's ownership decision comes first (round 29): it names the one owner, or none.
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

/**
 * Whether the provider's identity for an operation, or the request it is attributed to, names
 * another request than the claim. A disputed attribution is foreign to every claim.
 */
function foreign(identity: Identity, entry: RefundEntry, claim: RefundClaim): boolean {
	// An operator's ownership decision (round 29) outranks every report and attribution.
	if (entry.owner)
		return entry.owner.commandId === null || entry.owner.requestKey !== claim.requestKey;
	if (entry.request === null) return true;
	if (entry.request && entry.request.key !== claim.requestKey) return true;
	// Disagreeing keys (round 28, engine blocker 1): the unique confirmed owner is the provider's word;
	// without one, any claimant the reports named may be adjudicated by an operator who names it.
	if (identity.requestKey === null && identity.requestKeys) {
		const owner = confirmedOwnerKey(identity);
		if (owner !== undefined) return owner !== claim.requestKey;
		return claim.requestKey === undefined || keyStrength(identity, claim.requestKey) === undefined;
	}
	if (identity.requestKey !== undefined) return identity.requestKey !== claim.requestKey;
	if (identity.reference !== undefined) return identity.reference !== claim.reference;
	return false;
}

/**
 * Whether an operation carries the claim's own request key as proof that it answers this request:
 * an evidence attribution to the claim's request, or the key confirmed by a read (round 27). A key the
 * reads only observed (`Identity.keyObserved`: a list row, a summary, a refund read on its own) is no
 * such proof, and neither is an attribution inferred from a merchant reference.
 */
export function carriesKey(identity: Identity, entry: RefundEntry, claim: RefundClaim): boolean {
	if (claim.requestKey === undefined) return false;
	// Round 29: an ownership decision names the one request the refund answers, or none.
	if (entry.owner)
		return entry.owner.commandId !== null && entry.owner.requestKey === claim.requestKey;
	return (
		evidenceRequest(entry)?.key === claim.requestKey ||
		(identity.requestKey === claim.requestKey && identity.keyObserved !== true) ||
		// Round 28 (engine blocker 1): the one confirmed key among disagreeing reports owns the refund.
		confirmedOwnerKey(identity) === claim.requestKey
	);
}

/**
 * Whether any report states the claim's own request key, confirmed or only observed (round 27), and
 * whether or not other reports named other keys (round 28: `Identity.requestKeys`). Not proof that
 * the operation answers the request (`carriesKey`), but enough to refuse releasing the request as
 * never applied, and enough beside an operator who names the operation.
 */
export function observesKey(identity: Identity, entry: RefundEntry, claim: RefundClaim): boolean {
	if (claim.requestKey === undefined) return false;
	if (entry.owner)
		return entry.owner.commandId !== null && entry.owner.requestKey === claim.requestKey;
	return (
		evidenceRequest(entry)?.key === claim.requestKey ||
		keyStrength(identity, claim.requestKey) !== undefined
	);
}

/**
 * How strongly a refund ties itself to the claim's request (round 28): `confirmed` when its
 * attribution is the claim's request or a read confirmed the claim's key on it, even beside reports of
 * other keys (a confirmed receipt survives every disagreement); `observed` when reports only observed
 * the key; undefined when nothing states it.
 */
export function keyTie(
	identity: Identity,
	entry: RefundEntry,
	claim: RefundClaim,
): "confirmed" | "observed" | undefined {
	if (claim.requestKey === undefined) return undefined;
	// Round 29 (engine blocker 4): after an ownership decision only the winner's key ties the refund;
	// every other claim's reports of its key are overruled, so the loser can be released once its
	// other carriers are checked.
	if (entry.owner)
		return entry.owner.commandId !== null && entry.owner.requestKey === claim.requestKey
			? "confirmed"
			: undefined;
	if (evidenceRequest(entry)?.key === claim.requestKey) return "confirmed";
	return keyStrength(identity, claim.requestKey);
}

/** A live refund the ledger records under a claim's request key (`keyCarriers`). */
export interface KeyCarrier {
	refundId: string;
	/** A read confirmed the key on it, or its attribution is the claim's request (`keyTie`). */
	confirmed: boolean;
}

/**
 * The live refunds (settled or reserved) the ledger records carrying a claim's request key, confirmed
 * or only observed (round 27; round 28: a key confirmed beside disagreeing reports still counts as
 * confirmed). Each is affirmative evidence that the request reached the provider and moved, or may
 * still move, money, so it refuses an operator's `not_applied`. An observed-only one can be disowned by
 * an operator who verified it is not the command's refund (`resolve-command` `disownRefundIds`); a
 * confirmed one never. A failure carrying the key proves the opposite, so it is no carrier.
 */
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

/**
 * Refund money engine commands claim that no operator can release today (round 28, engine blocker 3):
 * an operator hold on a command they marked applied (`resolve-command` refuses `not_applied` for a
 * verified result; only the provider's receipt settles it), and a pending command, provisional result
 * or releasable hold whose request key a live refund carries confirmed (`keyCarriers`: the denial is
 * refused and a confirmed carrier cannot be disowned). Everything else `claimedRefundMinor` counts can
 * be released: a pending command no record ties to it, or one tied only by an observed key (released
 * with `disownRefundIds`), a provisional result without a confirmed carrier, and (round 31, engine nit
 * 1) a hold `releasableHold` lets `not_applied` release without a confirmed carrier. A hold naming a
 * refund the order has not recorded stays fixed: only a read made for the decision can show it moved no
 * money. A capture decision treats this like settled refunds (`captureFixedFloor`).
 */
export function fixedClaimedRefundMinor(journal: readonly JournalEntry[], ledger: Ledger): number {
	let fixed = 0;
	// Round 29 (engine blocker 7): a claim the endpoint cannot release in one call is fixed too, so
	// the capture scope never advertises a release `resolve-command` cannot express (more observed
	// carriers than `MAX_NAMED_REFUNDS`).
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

/**
 * Whether `not_applied` may release an operator hold like a pending command, once no live refund
 * carries the command's key (`keyCarriers`): a refund hold the engine reopened that names no refund
 * (round 30), or one whose every named refund moved no money. Each is recorded as failed (round 30,
 * engine blocker 1) or, round 31 (engine important 4: a typo, another charge's refund, Moyasar's
 * `<paymentId>:refund` for a request that failed), unrecorded and in `unshown`: its own provider read,
 * made for the decision, answered that it does not exist (`refundNotFound`), refused it as another
 * order's refund, or reported no money.
 */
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

/**
 * Affirmative evidence that no refund can land on this payment and none did: nothing refunded or
 * open, and a void reversing the whole capture or a method that takes no refund. A failure without
 * proof of its request may release a command only beside this payment-wide fact. Callers pass the
 * order with the details the same write commits, never a stale row.
 */
export function refundImpossible(
	order: { refundable?: boolean | null },
	money: Pick<Money, "captured" | "refunded" | "pendingRefund" | "voidRequested">,
): boolean {
	if (money.refunded > 0 || money.pendingRefund > 0) return false;
	return (
		(money.captured > 0 && money.voidRequested >= money.captured) || order.refundable === false
	);
}

/**
 * How a match ties operations to a claim. `key` and `named` rest on evidence (the command's request
 * key, the provider's answer to the request, an operator's word) and hold whatever else the order
 * sees later. `reference` rests on a merchant reference being unique among the operations seen so
 * far, which a later read can disprove, so it is checked again on every write.
 */
export type MatchBasis = "key" | "reference" | "named";

export interface ClaimMatch {
	entries: RefundEntry[];
	views: RefundView[];
	basis: MatchBasis;
}

/** How a provider lets the engine attribute refunds (`ProviderCapabilities`). */
export interface AttributionRules {
	/**
	 * Refunds the adapter dispatches always carry the request key (`refundsCarryRequestKey`): a claim
	 * sent with a key is answered only by operations carrying it, never by a merchant reference.
	 */
	keyOnly?: boolean;
	/**
	 * The provider takes one refund per payment (`multipleRefunds: false`). A refund under the
	 * command's merchant reference then is the payment's only refund: the command's request either is
	 * that refund or will be refused, so a reference-only match may release the command's claim. On a
	 * provider that takes several refunds, the same reference can carry an independent refund while
	 * the command's own request still lands, so a reference-only match keeps the command's amount
	 * reserved (`unproven`) until its key, its own reply or an operator's named ID proves it.
	 */
	singleRefund?: boolean;
}

/** The attribution rules a provider's capabilities give. */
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

/**
 * Whether an operator's ownership decision gives `entry` to the claim's command (round 29: its
 * `owner` names a command and the claim's request key). The owners map keeps a decided refund away
 * from every other command, so only that command's claims see it.
 */
function decidedFor(entry: RefundEntry, claim: RefundClaim): boolean {
	return (
		entry.owner !== undefined &&
		entry.owner.commandId !== null &&
		entry.owner.requestKey === claim.requestKey
	);
}

/**
 * Whether one failure report on its own proves the claim's request did not happen: it reports 0 or
 * the claim's amount, names no other request (nor does the entry's attribution), and carries the
 * claim's key confirmed (round 27), or the entry's evidence attribution is the claim's, or an
 * operator's ownership decision gives the refund to the claim's command (round 30, engine blocker 1:
 * `resolve-refund-owner` is the audited exit for a failure that states no key), or the payment-wide
 * terminal fact holds. Amount and identity always come from the same report. The owners map already
 * keeps a decided refund away from every other command (`ownersOf`).
 */
export function failureProves(
	entry: RefundEntry,
	claim: RefundClaim,
	impossible: boolean,
): boolean {
	if (
		entry.owner &&
		(entry.owner.commandId === null || entry.owner.requestKey !== claim.requestKey)
	)
		return false;
	if (entry.request === null) return false;
	if (entry.request && entry.request.key !== claim.requestKey) return false;
	const attributed = evidenceRequest(entry)?.key === claim.requestKey || decidedFor(entry, claim);
	return (entry.failed ?? []).some((report) => {
		if (report.amountMinor !== 0 && report.amountMinor !== claim.amountMinor) return false;
		if (report.requestKey !== undefined) {
			if (report.requestKey !== claim.requestKey) return false;
			// A confirmed key proves the report is about this request. An observed one (round 27) only
			// rules out other requests: the report proves no more than it would without a key.
			if (report.keyObserved !== true) return true;
		}
		if (report.reference !== undefined && claim.reference !== undefined)
			if (report.reference !== claim.reference) return false;
		return attributed || impossible;
	});
}

/**
 * The operations that answer a claim, or null (P5). The claim's request key wins: when any
 * operation carries it confirmed (`carriesKey`, round 27), those alone answer the claim, and a disputed one among them answers
 * nothing (two commands were reported for it). Only when none does may the merchant reference
 * decide, and then exactly one native operation recording no key and attributed to no other
 * command may carry it, whatever its state, counting every operation the order has seen. A provider
 * whose refunds always carry the request key (`rules.keyOnly`) never lets the reference decide for
 * a claim sent with a key, nor does a caller that passes `byReference: false`. Operations another
 * command owns never answer. Live operations must add up to the claim's amount. A failure answers
 * it only when one report proves it (`failureProves`).
 */
export function matchClaim(
	claim: RefundClaim,
	ledger: Ledger,
	owners: ReadonlyMap<string, string>,
	self: string,
	impossible: boolean,
	rules: AttributionRules = {},
	byReference = true,
): ClaimMatch | null {
	if (claim.amountMinor === undefined) return null;
	const free = Object.values(ledger.entries).filter(
		(entry): entry is RefundEntry =>
			entry.kind === "refunded" && (owners.get(entry.id) ?? self) === self,
	);
	const viewed = free.map((entry) => ({ entry, view: refundView(entry) }));
	const exact = viewed.filter(({ entry, view }) => carriesKey(view.identity, entry, claim));
	// A disputed operation is nobody's proof: it never answers a live claim, even with the key.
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
	// Round 30 (engine nit 1): every refund carrying the claim was assigned to its command by an
	// operator's ownership decision, failed parts among them. That is the operator naming every part
	// of a split (`bindHold`), however many calls it took: the parts must carry the claim
	// (`splitCarries`; round 31: none was left out as disputed), and the command settles at its live
	// parts (`splitRefundResponse`).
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

function refundEntry(ledger: Ledger, refundId: string): RefundEntry | undefined {
	return Object.values(ledger.entries).find(
		(entry): entry is RefundEntry => entry.kind === "refunded" && entry.id === refundId,
	);
}

/**
 * The operations an operator hold waits for, or null. Native IDs the operator named answer it when
 * the provider's records of them name no other request and together carry the held amount, live or
 * settled; a single named ID's failure releases the hold only when one report proves it
 * (`failureProves`). On a provider whose refunds always carry the request key (`rules.keyOnly`),
 * each named record must also carry the hold's key: a refund recorded without it was not this
 * request. Otherwise the hold is matched by identity (P5), so a mistyped ID never blocks the real
 * refund; the refunds an operator corrected away from (`rejectedRefundIds`) never answer it. While
 * the operator names IDs, only the command's own key may supersede them (its own reply records the
 * key on its operation): a merchant reference alone never replaces an operator's named correction.
 * A hold that names no refund is answered by a unique merchant reference only on a single-refund
 * provider (`rules.singleRefund`), where the payment's one refund is the request's outcome. Where the
 * payment takes several refunds, the reference can carry an unrelated refund (a dashboard refund
 * under the same reference), so such a hold waits for the command's key or for the operator to name
 * the refund (round 10 I5).
 */
export function bindHold(
	hold: OperatorHold,
	ledger: Ledger,
	owners: ReadonlyMap<string, string>,
	self: string,
	impossible: boolean,
	rules: AttributionRules = {},
): ClaimMatch | null {
	const ids = heldRefundIds(hold);
	const named = ids.map((id) => refundEntry(ledger, id));
	const keyed = rules.keyOnly === true && hold.requestKey !== undefined;
	const usable = named.every(
		(entry) =>
			entry !== undefined &&
			(owners.get(entry.id) ?? self) === self &&
			!foreign(refundView(entry).identity, entry, hold) &&
			// The operator named it: a copy stating the hold's key is enough beside their word (round 27),
			// confirmed or only observed. Without a name, only a confirmed key binds (`matchClaim`).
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
			// Round 30 (engine important 2): a live refund carrying the hold's confirmed key says part of
			// the request moved money, so one failure proves nothing about the whole request.
			!liveCarrier(hold, ledger, owners, self)
		)
			return { entries, views, basis: "named" };
		else if (entries.length > 1 && hold.amountMinor !== undefined) {
			// Round 29 (engine blocker 1): every part of a split the operator named, failed parts
			// included, must carry the hold (`splitCarries`): the command settles at its live parts,
			// and the failed parts release the rest. Round 31 (engine nit 3): parts that all failed
			// prove nothing about the whole request beside a live refund carrying its confirmed key, as
			// for a single failure.
			if (
				splitCarries(views, hold.amountMinor, carriersNamed(hold, ids, ledger, owners, self)) &&
				(views.some(isLiveRefund) || !liveCarrier(hold, ledger, owners, self))
			)
				return { entries, views, basis: "named" };
		}
	}
	// A refund the operator corrected away from is never this hold's by identity either, and a hold
	// that names IDs is answered by the command's key or by those IDs, never by a reference alone. A
	// hold that names none is answered by its reference only where the payment takes one refund.
	const byReference = ids.length === 0 && rules.singleRefund === true;
	const rejected = hold.rejectedRefundIds ?? [];
	let pool: ReadonlyMap<string, string> = owners;
	if (rejected.length > 0) {
		const excluding = new Map(owners);
		for (const id of rejected) excluding.set(id, REJECTED);
		pool = excluding;
	}
	const match = matchClaim(hold, ledger, pool, self, impossible, rules, byReference);
	// Round 30 (engine important 2): the operator's statement wins. While the hold names a refund that
	// no read has recorded yet, or one that is still live, a failure the key proves is only one part
	// of what they named: it never settles the hold as failed in their place.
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

/**
 * Why one named refund the order records as failed cannot be a claim's refund (round 30, engine
 * blocker 1): the exits an operator has instead.
 */
export const SINGLE_FAILURE_NAMED =
	"the order records it as failed, and naming one failed refund settles nothing. If that failure is this command's, record it with resolve-refund-owner (a command that also waits on other named refunds then settles once you name this refund again); if the command's request moved no money, release a pending command with not_applied; if the provider dashboard shows the refund succeeded, read it first with verify-refunds; if the provider split the request, name every part";

/**
 * Whether a live refund free for `self` carries the claim's request key confirmed (`carriesKey`), and
 * no two commands were reported for it (round 30, engine important 2): proof that part of the
 * claim's request moved, or may still move, money, so no failure settles the whole request. Refunds in
 * `except` are not counted (round 31: the parts a short result already names).
 */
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

/**
 * Whether the parts of a split an operator named or assigned carry a claim of `amountMinor`: what each
 * part asked to move (a failure's reported amount) adds up to the claim (round 29, engine blocker 1).
 * Round 31 (engine important 3): or a failed part reported 0 and no read ever saw what it asked (its
 * `requestedMinor` is 0), so its share is unknown and can never add up. Round 32 (engine important 2):
 * one such part is enough, beside failed parts a read saw at their amount. The parts then carry the
 * claim when at least one is live, what they add up to stays below the claim, and every recorded
 * refund carrying the claim's key is among them (`covered`). The command settles at its live parts,
 * and keeps its target (`CompletedCommand.failedTarget`), so a live part the operator missed reopens
 * it.
 */
export function splitCarries(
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

/**
 * Whether every recorded refund free for `self` that carries the claim's key (`carriesKey`: confirmed,
 * its evidence attribution, or an ownership decision) is among `ids` (round 31, engine important 3).
 */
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

/** The owner a hold's rejected refunds take while it is matched, so they never answer it. */
const REJECTED = "\u0000rejected";

/** The provider operations a match stands for, as a command's result records them. */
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

/**
 * Whether naming `entry` alone would open a hold only a failure proof can clear, and the proof is
 * missing (round 30, engine blocker 1): the order records it as failed, a failure report has the
 * request's shape (0, or the claim's amount, so it may be the request's own failure), and no report
 * proves it (`failureProves`). A failure of another amount is not refused: the operator may have seen
 * on the dashboard that the refund later succeeded (a list lagging a success, round 6), and its success
 * settles the hold.
 */
function failureTrap(entry: RefundEntry, claim: RefundClaim): boolean {
	if (failureProves(entry, claim, false)) return false;
	return (entry.failed ?? []).some(
		(report) => report.amountMinor === 0 || report.amountMinor === claim.amountMinor,
	);
}

/**
 * Why native IDs cannot be a claim's refund, or undefined when they can: another command owns one
 * (or an operator decided it belongs to no command), the provider recorded one for another request,
 * or the recorded amounts cannot add up to the claim's amount. Round 30 (engine blocker 1): a single
 * named ID the order already records as an unproven failure of the request's shape is refused too
 * (`failureTrap`). Naming it would open a hold that only a failure proof can clear, so the operator
 * is pointed at the exits instead: an ownership decision when the failure is the command's, a release
 * when its request moved no money, a refund read when the dashboard shows it succeeded, or every part
 * of a split. Round 29 (engine blocker 1): a failed part of several is no conflict: every part of a
 * split counts, failed parts with the amount their failure reports, and together they must carry the
 * claim's amount.
 */
export function namingConflict(
	claim: RefundClaim,
	refundIds: string | readonly string[],
	ledger: Ledger,
	owners: ReadonlyMap<string, string>,
	self: string,
): string | undefined {
	const ids = typeof refundIds === "string" ? [refundIds] : [...refundIds];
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
		// What each part asked to move (a failure's reported amount) never exceeds the total, so the
		// live parts alone can never exceed the claim once the total does not (round 30, engine nit 5).
		total += view.requestedMinor;
	}
	if (claim.amountMinor === undefined) return undefined;
	// Round 31 (engine important 3): a split whose failed parts never showed an amount carries the claim
	// at its live parts once every carrier of the claim's key is named (`splitCarries`).
	const carries =
		recorded === ids.length &&
		splitCarries(views, claim.amountMinor, carriersNamed(claim, ids, ledger, owners, self));
	if (total > claim.amountMinor || (recorded === ids.length && !carries))
		return ids.length === 1
			? `the order records it with ${total} minor units`
			: `the order records these refunds with ${total} minor units, not ${claim.amountMinor}`;
	return undefined;
}

/**
 * A request key other than the claim's that a report confirmed on one of `operations` (round 29,
 * engine blocker 3), with the refund it is on, or undefined. The combined set counts every source the
 * settling write holds: the stored receipt (its confirmed reports and evidence attribution,
 * `confirmedKeysOf`), and each incoming operation of the same ID (the lookup's or reply's operation,
 * and the order it attached) whose key is not only observed. Two confirmed keys on one receipt are
 * two owners by the provider's word: no automatic settlement assigns it, and only an operator decides
 * (`resolve-command` `applied` naming it, or `resolve-refund-owner`). A receipt an operator already
 * decided is skipped: the decision answers ownership (`attributionConflict`).
 */
export function competingConfirmedKey(
	ledger: Ledger,
	claim: RefundClaim,
	operations: readonly PaymentMoneyOperation[],
	incoming: readonly PaymentMoneyOperation[] = operations,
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

/**
 * Why a command cannot take native IDs as its outcome, checked against the freshly loaded row on
 * every settlement path (P-D): another command or hold owns one, or the ledger attributes one to
 * another request or keeps it disputed. Undefined when the IDs are free or already this command's.
 */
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
		// Round 29 (engine blocker 5): a refund an operator disowned for an earlier command with this
		// key predates this dispatch; only an operator can assign it now.
		// Round 31 (e2e note N17-2): the refusal names both exits.
		if (disowned.has(refundId))
			return `an operator disowned refund ${refundId} for an earlier command with this request key, so only an operator can assign it: record it for this command with resolve-refund-owner, or, if it is not this command's, decide with resolve-refund-owner that it belongs to no command (commandId null) and then release this command with resolve-command not_applied`;
		const request = refundEntry(ledger, refundId)?.request;
		if (request === null) return `refund ${refundId} is disputed between two commands`;
		if (request && !request.inferred && request.key !== claim.requestKey)
			return `refund ${refundId} is attributed to another request`;
	}
	return undefined;
}
