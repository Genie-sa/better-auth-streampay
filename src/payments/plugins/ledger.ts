import { isRecord } from "../core/guards";
import {
	type CanonicalStatus,
	deriveCapturedStatus,
	deriveRefundedStatus,
	isCanonicalStatus,
} from "../core/status";
import type { PaymentRefundState } from "../core/types";
import {
	absent,
	anyValue,
	copy,
	filled,
	flag,
	int,
	isFilled,
	type Loose,
	list,
	money,
	nonEmpty,
	oneOf,
	opt,
	type Part,
	part,
	positive,
	rec,
	type Spec,
	some,
	sortedUnique,
	str,
	text,
	truthy,
	writeMap,
} from "./field-spec";
import type { JournalEntry } from "./journals";

// `null`: reports named different values, so the operation belongs to no request the engine can prove.
export interface Identity {
	requestKey?: string | null;
	reference?: string | null;
	keyObserved?: true;
	requestKeys?: ReportedKey[];
}

interface ReportedKey {
	key: string;
	observed?: true;
}

export function confirmedOwnerKey(identity: Identity): string | undefined {
	if (identity.requestKey !== null || !identity.requestKeys || identity.requestKeys.length < 2)
		return undefined;
	const confirmed = identity.requestKeys.filter((reported) => reported.observed !== true);
	return confirmed.length === 1 ? confirmed[0]?.key : undefined;
}

export function keyStrength(identity: Identity, key: string): "confirmed" | "observed" | undefined {
	for (const reported of reportedKeys(identity))
		if (reported.key === key) return reported.observed ? "observed" : "confirmed";
	return undefined;
}

export function reportedKeys(identity: Identity): ReportedKey[] {
	if (identity.requestKeys) return identity.requestKeys;
	if (typeof identity.requestKey !== "string") return [];
	return [
		{ key: identity.requestKey, ...(identity.keyObserved ? { observed: true as const } : {}) },
	];
}

export interface RefundRequest {
	key: string;
	reference?: string;
	inferred?: true;
}

export interface CaptureEntry {
	kind: "captured";
	id: string;
	amountMinor: number;
	announced?: number;
	decision?: CaptureDecisionState;
	corrections?: number;
	revision?: number;
	confirmation?: { amountMinor: number; revision: number; confirmedAt: string };
	movements?: number;
}

interface CaptureDecisionState {
	amountMinor: number;
	coveredMinor: number;
	generation: string;
	reviewedMinor?: number;
	rejectedMinor?: number[];
}

export function decisionCoversReport(decided: CaptureDecisionState, amountMinor: number): boolean {
	const rejected = decided.rejectedMinor;
	if (rejected !== undefined)
		return amountMinor === decided.amountMinor || rejected.includes(amountMinor);
	return amountMinor <= decided.coveredMinor;
}

export function decisionCoversConflict(
	decided: CaptureDecisionState,
	values: readonly number[],
): boolean {
	if (values.length === 0) return true;
	const rejected = decided.rejectedMinor;
	if (rejected !== undefined)
		return values.every((amount) => amount === decided.amountMinor || rejected.includes(amount));
	return (
		Math.min(...values) >= (decided.reviewedMinor ?? decided.amountMinor) &&
		Math.max(...values) <= decided.coveredMinor
	);
}

export function distinctMinor(values: Iterable<number>): number[] {
	return [...new Set(values)].sort((a, b) => a - b);
}

export function captureRevision(entry: LedgerEntry | undefined): number {
	return entry?.kind === "captured" ? (entry.revision ?? 0) : 0;
}

export function bookedCaptureMinor(entry: CaptureEntry): number {
	return entry.decision ? entry.decision.amountMinor : entry.amountMinor;
}

export interface RefundEvidence extends Identity {
	amountMinor: number;
}

// Never merged: one report's amount is never combined with another report's identity.
export interface FailureReport {
	amountMinor: number;
	requestKey?: string;
	reference?: string;
	keyObserved?: true;
}

export interface RefundEntry {
	kind: "refunded";
	id: string;
	open?: RefundEvidence & { state: "pending" | "unknown" };
	succeeded?: RefundEvidence;
	failed?: FailureReport[];
	request?: RefundRequest | null;
	money?: RefundMoney;
	announced?: { pending?: true; succeeded?: number; failed?: number };
	owner?: { commandId: string | null; requestKey?: string; decidedAt: string };
}

export interface RefundOwnershipDecision {
	id: string;
	actor: string;
	decidedAt: string;
	refundIds: string[];
	commandId: string | null;
	requestKey?: string;
	overruledKeys: string[];
	reason?: string;
}

export type RefundDecisionBasis = "partial" | "dispute" | "omitted";

// `floorMinor` (settled money) never decreases, and never rises from a read during a dispute.
export interface RefundMoney {
	floorMinor: number;
	claimMinor: number;
	generation: string;
	disputed?: true;
	resolvedMinor?: number;
	decision?: RefundMoneyDecision;
	omitted?: { observedAt: string; claimMinor: number; generation: string };
	acknowledged?: { resolution: string; amountMinor: number };
}

interface RefundMoneyDecision {
	settledMinor: number;
	coveredMinor: number;
	basis: RefundDecisionBasis;
	generation: string;
	superseded?: number[];
}

export interface RefundDecision {
	id: string;
	actor: string;
	decidedAt: string;
	refundId: string;
	settledMinor: number;
	requestedMinor: number;
	basis: RefundDecisionBasis;
	dispute?: string;
	omission?: string;
	previousSettledMinor?: number;
}

export interface CaptureDecision {
	id: string;
	actor: string;
	decidedAt: string;
	captureId: string;
	capturedMinor: number;
	provenMinor: number;
	claimedMinor: number;
	generation: string;
	previousBookedMinor: number;
	correction?: true;
	rejectedEvidence?: true;
	rejectedMinor?: number[];
	amends?: string;
	reason?: string;
	refundFloorMinor?: number;
	ceilingMinor?: number;
}

export type LedgerEntry =
	| CaptureEntry
	| RefundEntry
	| { kind: "voided"; id: string; amountMinor?: number };

export interface Discrepancy {
	reason: string;
	observedAt: string;
	generation: string;
	refundIds?: string[];
	voidIds?: string[];
	refundEvidence?: Record<string, RetainedRefundEvidence>;
	voidEvidence?: Record<string, number>;
	unexplained?: UnexplainedMoney;
	unshown?: UnshownHold;
	captures?: Record<string, DisputedCapture>;
}

export interface DisputedCapture {
	provenMinor: number;
	claimedMinor: number;
	generation?: string;
	observedMinor?: number[];
}

export function observedOf(
	capture: Pick<DisputedCapture, "provenMinor" | "claimedMinor" | "observedMinor">,
): number[] {
	return capture.observedMinor ?? distinctMinor([capture.provenMinor, capture.claimedMinor]);
}

export function captureGeneration(
	block: Pick<Discrepancy, "generation">,
	capture: DisputedCapture,
): string {
	return capture.generation ?? block.generation;
}

export interface UnshownHold {
	refundIds: string[];
	shortfallMinor: number;
	raisedAt: string;
	amountsMinor?: Record<string, number>;
}

export interface UnexplainedMoney {
	refunds?: UnexplainedHold;
	voids?: UnexplainedHold;
}

// Capped at `Number.MAX_SAFE_INTEGER`, so an impossible report still persists.
interface UnexplainedHold {
	requiredMinor: number;
	unexplainedMinor: number;
	exceedsCeiling?: true;
	raisedAt: string;
}

export interface RetainedRefundMoney {
	state: "succeeded" | "pending" | "unknown";
	amountMinor: number;
	open?: { state: "pending" | "unknown"; amountMinor: number };
}

export interface RetainedRefundEvidence {
	detail?: RetainedRefundMoney;
	list?: RetainedRefundMoney;
	finalSettled?: number;
	finalSettledRequestedMinor?: number;
	supersededFinalSettled?: number[];
	finalSettledScope?: string;
}

export interface IncompleteRead {
	generation: string;
	observedAt: string;
	confirmedAt?: string;
}

export interface ResolvedRefund {
	id: string;
	retained: Pick<RetainedRefundEvidence, "detail" | "list">;
	read: { state: PaymentRefundState; amountMinor: number };
}

export interface ResolvedVoid {
	id: string;
	retainedMinor: number;
	readMinor: number;
}

export interface CappedRefund extends ResolvedRefund {
	capacityMinor: number;
}

export interface UnexplainedShortfall {
	requiredMinor: number;
	countedMinor: number;
}

export interface DiscrepancyResolution {
	id: string;
	generation: string;
	blockReason: string;
	reason: string;
	actor: string;
	resolvedAt: string;
	covered?: true;
	refunds?: ResolvedRefund[];
	voids?: ResolvedVoid[];
	capped?: CappedRefund[];
	unexplained?: { refunds?: UnexplainedShortfall; voids?: UnexplainedShortfall };
	partialRead?: string;
	unshown?: { refundIds: string[]; shortfallMinor: number };
	captures?: Record<string, DisputedCapture>;
}

export interface VerifiedRefund {
	id: string;
	outcome: "booked" | "inconclusive" | "unreadable" | "foreign";
	state?: PaymentRefundState;
	amountMinor?: number;
}

export interface RefundVerification {
	id: string;
	actor: string;
	verifiedAt: string;
	reason?: string;
	refunds: VerifiedRefund[];
}

export interface Ledger {
	status?: CanonicalStatus;
	closed?: true;
	entries: Record<string, LedgerEntry>;
	announcedVoid?: { total: number; count: number };
	discrepancy?: Discrepancy;
	incompleteRead?: IncompleteRead;
	discrepancyResolutions?: DiscrepancyResolution[];
	refundVerifications?: RefundVerification[];
	refundDecisions?: RefundDecision[];
	captureDecisions?: CaptureDecision[];
	refundOwnership?: RefundOwnershipDecision[];
}

// Pre-release fields (`absent`) are refused, never dropped: dropping one could release money.
const nullableText = part((value) => value === null || text.ok(value));
const BASIS = oneOf("partial", "dispute", "omitted");
const REFUND_STATE = oneOf("pending", "succeeded", "failed", "unknown");
const KEY_OBSERVED = opt(
	part(
		(value, parent) => value === true && typeof parent.requestKey === "string",
		(_, parent) => (typeof parent.requestKey === "string" ? true : undefined),
	),
	truthy,
);
const REPORTED_KEYS = list(
	rec<ReportedKey>({ key: text, observed: flag }, (reported) =>
		Object.keys(reported).every((field) => field === "key" || field === "observed"),
	),
	1,
);
const IDENTITY: Spec<Identity> = {
	requestKey: opt(nullableText),
	reference: opt(nullableText),
	keyObserved: KEY_OBSERVED,
	requestKeys: opt(
		part(
			(value, parent) =>
				parent.requestKey === null &&
				REPORTED_KEYS.ok(value) &&
				value.every(
					(reported: ReportedKey, index: number) =>
						index === 0 || value[index - 1].key < reported.key,
				),
			(value, parent) => (parent.requestKey === null ? REPORTED_KEYS.out(value) : undefined),
		),
		filled,
	),
};
const IDENTITY_FIELDS = rec<Identity>(IDENTITY);
const EVIDENCE = rec<RefundEvidence>({ amountMinor: money, ...IDENTITY });

const REFUND_MONEY = rec<RefundMoney>(
	{
		floorMinor: money,
		claimMinor: money,
		generation: text,
		disputed: flag,
		resolvedMinor: opt(money),
		decision: opt(
			rec<RefundMoneyDecision>(
				{
					settledMinor: money,
					coveredMinor: money,
					basis: BASIS,
					generation: text,
					superseded: opt(list(money, 1, copy), filled),
				},
				(decision) => decision.basis !== "partial" || Number(decision.settledMinor) > 0,
			),
			truthy,
		),
		omitted: opt(rec({ observedAt: text, claimMinor: money, generation: text }), truthy),
		acknowledged: opt(rec({ resolution: text, amountMinor: money }), truthy),
		contradiction: absent,
	},
	(state) => Number(state.floorMinor) <= Number(state.claimMinor),
);

const settledOf = (entry: RefundEntry) =>
	entry.money ? settledMinor(refundView(entry)) : (entry.succeeded?.amountMinor ?? 0);
const REQUEST = rec<RefundRequest>({ key: text, reference: opt(str), inferred: flag });
const REPORTED = rec({ succeeded: opt(EVIDENCE) }, (reported) =>
	Object.keys(reported).every((field) => field === "succeeded"),
);

const REFUND_FIELDS = rec<StoredRefundEntry>({
	kind: anyValue,
	id: text,
	open: opt(rec({ state: oneOf("pending", "unknown"), amountMinor: money, ...IDENTITY }), truthy),
	succeeded: part(
		(value) => value === undefined || EVIDENCE.ok(value),
		(value, _, settled) =>
			settled > 0
				? { amountMinor: settled, ...(value ? IDENTITY_FIELDS.out(value) : {}) }
				: undefined,
	),
	reported: part(
		(value, entry) => value === undefined || (entry.money !== undefined && REPORTED.ok(value)),
		(_, entry, settled) => {
			const { succeeded } = entry;
			if (settled === (succeeded?.amountMinor ?? 0)) return undefined;
			return succeeded ? { succeeded: EVIDENCE.out(succeeded) } : {};
		},
	),
	failed: opt(
		list(
			rec<FailureReport>({
				amountMinor: money,
				requestKey: opt(text),
				reference: opt(text),
				keyObserved: KEY_OBSERVED,
			}),
			1,
			canonicalReports,
		),
		filled,
	),
	money: opt(REFUND_MONEY, truthy),
	request: opt(
		part(
			(value) => value === null || REQUEST.ok(value),
			(value) => (value === null ? null : value ? REQUEST.out(value) : undefined),
		),
	),
	announced: opt(rec({ pending: flag, succeeded: opt(money), failed: opt(money) }), truthy),
	owner: opt(rec({ commandId: nullableText, requestKey: opt(text), decidedAt: text }), truthy),
	finalSettled: absent,
	finalSettledFor: absent,
	supersededFinalSettled: absent,
	disputed: absent,
	contestedFailed: absent,
	unshownAcknowledged: absent,
	omittedAt: absent,
});
// The settled figure is derived once per write and handed to `succeeded` and `reported`.
const REFUND_ENTRY = part(REFUND_FIELDS.ok, (entry) =>
	REFUND_FIELDS.out(entry, undefined, settledOf(entry)),
);

const CAPTURE_ENTRY = rec<CaptureEntry>({
	kind: anyValue,
	id: text,
	amountMinor: money,
	announced: opt(money),
	decision: opt(
		rec<CaptureDecisionState>(
			{
				amountMinor: money,
				coveredMinor: money,
				generation: text,
				reviewedMinor: opt(money),
				rejectedMinor: opt(list(money, 0, copy)),
			},
			(decision) => Number(decision.amountMinor) <= Number(decision.coveredMinor),
		),
		truthy,
	),
	corrections: opt(positive, truthy),
	revision: opt(positive, truthy),
	confirmation: opt(rec({ amountMinor: money, revision: positive, confirmedAt: text }), truthy),
	movements: opt(positive, truthy),
});

const VOID_ENTRY = rec({ kind: anyValue, id: text, amountMinor: opt(money) });

const entryPart = (kind: unknown) =>
	kind === "captured"
		? CAPTURE_ENTRY
		: kind === "refunded"
			? REFUND_ENTRY
			: kind === "voided"
				? VOID_ENTRY
				: undefined;

const ENTRIES = part(
	(entries) =>
		isRecord(entries) &&
		Object.entries(entries).every(
			([key, entry]) =>
				isRecord(entry) &&
				text.ok(entry.id) &&
				key.endsWith(`:${entry.kind}:${entry.id}`) &&
				entryPart(entry.kind)?.ok(entry) === true,
		),
	(entries) => {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(entries).sort()) {
			const entry = entries[key];
			if (entry) out[key] = entryPart(entry.kind)?.out(entry);
		}
		return out;
	},
);

const OPEN_COPY = rec({ state: oneOf("pending", "unknown"), amountMinor: positive });
const RETAINED_MONEY = rec<RetainedRefundMoney>({
	state: oneOf("succeeded", "pending", "unknown"),
	amountMinor: positive,
	open: part(
		(value, money) => value === undefined || (money.state === "succeeded" && OPEN_COPY.ok(value)),
		(value, money) =>
			money.state === "succeeded" && value && value.amountMinor > 0
				? OPEN_COPY.out(value)
				: undefined,
	),
});
const RETAINED: Spec<ResolvedRefund["retained"]> = {
	detail: opt(RETAINED_MONEY, truthy),
	list: opt(RETAINED_MONEY, truthy),
};

const withFinal = (inner: Part, out: Part["out"] = (value) => value) =>
	part(
		(value, evidence) =>
			value === undefined || (evidence.finalSettled !== undefined && inner.ok(value)),
		(value, evidence) => (evidence.finalSettled !== undefined ? out(value) : undefined),
	);
const RETAINED_EVIDENCE = rec<RetainedRefundEvidence>(
	{
		...RETAINED,
		finalSettled: part((value, evidence) =>
			value === undefined
				? evidence.finalSettledRequestedMinor === undefined
				: positive.ok(value) && money.ok(evidence.finalSettledRequestedMinor),
		),
		finalSettledRequestedMinor: part(
			() => true,
			(value, evidence) => (evidence.finalSettled !== undefined ? (value ?? 0) : undefined),
		),
		supersededFinalSettled: withFinal(list(positive, 1), (value) =>
			isFilled(value) ? [...value] : undefined,
		),
		finalSettledScope: withFinal(text),
	},
	(evidence) => evidence.detail !== undefined || evidence.list !== undefined,
);

const UNEXPLAINED_HOLD = rec(
	{ requiredMinor: positive, unexplainedMinor: positive, exceedsCeiling: flag, raisedAt: text },
	(hold) => Number(hold.unexplainedMinor) <= Number(hold.requiredMinor),
);
const HOLD = part(
	(value) => value === undefined || UNEXPLAINED_HOLD.ok(value),
	(value) =>
		value && value.requiredMinor > 0 && value.unexplainedMinor > 0
			? UNEXPLAINED_HOLD.out(value)
			: undefined,
);
const UNEXPLAINED = rec<UnexplainedMoney>(
	{ refunds: HOLD, voids: HOLD },
	(unexplained) => unexplained.refunds !== undefined || unexplained.voids !== undefined,
);

const CAPTURE_RANGE = rec<DisputedCapture>(
	{
		provenMinor: money,
		claimedMinor: positive,
		generation: opt(text),
		observedMinor: opt(list(money, 0, distinctMinor)),
	},
	(capture) => Number(capture.provenMinor) < Number(capture.claimedMinor),
);
const CAPTURES = part(
	(value) =>
		value === undefined ||
		(isRecord(value) &&
			Object.keys(value).length > 0 &&
			Object.values(value).every((capture) => CAPTURE_RANGE.ok(capture))),
	(value) =>
		writeMap(value, (capture) =>
			capture && capture.provenMinor < capture.claimedMinor
				? CAPTURE_RANGE.out(capture)
				: undefined,
		),
);

const listedMap = (ids: "refundIds" | "voidIds", entry: Part, write: (value: Loose) => unknown) =>
	part(
		(value, block) =>
			value === undefined ||
			(isRecord(value) &&
				Array.isArray(block[ids]) &&
				Object.entries(value).every(
					([id, evidence]) => block[ids].includes(id) && entry.ok(evidence),
				)),
		(value) => writeMap(value, write),
	);

const DISCREPANCY = rec<Discrepancy>({
	reason: str,
	observedAt: str,
	generation: text,
	refundIds: opt(list(text, 0, sortedUnique), filled),
	voidIds: opt(list(text, 0, sortedUnique), filled),
	refundEvidence: listedMap("refundIds", RETAINED_EVIDENCE, (evidence) => {
		const kept = RETAINED_EVIDENCE.out(evidence ?? {});
		return kept.detail || kept.list ? kept : undefined;
	}),
	voidEvidence: listedMap("voidIds", positive, (amount) =>
		amount !== undefined && amount > 0 ? amount : undefined,
	),
	unexplained: part(
		(value) => value === undefined || UNEXPLAINED.ok(value),
		(value) => nonEmpty(UNEXPLAINED.out(value ?? {})),
	),
	unshown: opt(
		rec<UnshownHold>({
			refundIds: list(text, 0, sortedUnique),
			shortfallMinor: positive,
			raisedAt: text,
			amountsMinor: part(
				(value) =>
					value === undefined ||
					(isRecord(value) && Object.values(value).every((amount) => money.ok(amount))),
				(value) => writeMap(value, (amount) => amount, true),
			),
		}),
		truthy,
	),
	captures: CAPTURES,
});

const SHORTFALL = opt(rec({ requiredMinor: money, countedMinor: money }), truthy);
const SHORTFALLS = rec({ refunds: SHORTFALL, voids: SHORTFALL });
const RESOLVED_REFUND: Spec<ResolvedRefund> = {
	id: text,
	retained: rec(RETAINED),
	read: rec({ state: REFUND_STATE, amountMinor: money }),
};
const RESOLUTION = rec<DiscrepancyResolution>({
	id: text,
	generation: text,
	blockReason: str,
	reason: text,
	actor: text,
	resolvedAt: str,
	covered: flag,
	refunds: opt(list(rec(RESOLVED_REFUND)), some),
	voids: opt(list(rec<ResolvedVoid>({ id: text, retainedMinor: money, readMinor: money })), some),
	capped: opt(list(rec<CappedRefund>({ ...RESOLVED_REFUND, capacityMinor: money })), some),
	unexplained: part(
		(value) => value === undefined || SHORTFALLS.ok(value),
		(value) => nonEmpty(SHORTFALLS.out(value ?? {})),
	),
	partialRead: opt(text, truthy),
	unshown: opt(rec({ refundIds: list(text, 0, sortedUnique), shortfallMinor: money }), truthy),
	captures: CAPTURES,
});

const VERIFICATION = rec<RefundVerification>({
	id: text,
	actor: text,
	verifiedAt: str,
	reason: opt(text),
	refunds: list(
		rec<VerifiedRefund>({
			id: text,
			outcome: oneOf("booked", "inconclusive", "unreadable", "foreign"),
			state: opt(REFUND_STATE),
			amountMinor: opt(money),
		}),
		1,
	),
});

const REFUND_DECISION = rec<RefundDecision>({
	id: text,
	actor: text,
	decidedAt: str,
	refundId: text,
	settledMinor: money,
	requestedMinor: money,
	basis: BASIS,
	dispute: opt(text),
	omission: opt(text),
	previousSettledMinor: opt(money),
});

const CAPTURE_DECISION = rec<CaptureDecision>({
	id: text,
	actor: text,
	decidedAt: str,
	captureId: text,
	capturedMinor: money,
	provenMinor: money,
	claimedMinor: money,
	generation: text,
	previousBookedMinor: money,
	correction: flag,
	rejectedEvidence: flag,
	rejectedMinor: opt(list(money, 0, distinctMinor)),
	amends: opt(text),
	reason: opt(text),
	refundFloorMinor: opt(money),
	ceilingMinor: opt(money),
});

const OWNERSHIP = rec<RefundOwnershipDecision>({
	id: text,
	actor: text,
	decidedAt: text,
	refundIds: list(text, 1, copy),
	commandId: nullableText,
	requestKey: opt(text),
	overruledKeys: list(text, 0, copy),
	reason: opt(str),
});

const LEDGER = rec<Ledger>({
	status: opt(part((value) => typeof value === "string" && isCanonicalStatus(value))),
	closed: flag,
	entries: ENTRIES,
	announcedVoid: opt(rec({ total: int, count: positive }), truthy),
	discrepancy: opt(DISCREPANCY, truthy),
	incompleteRead: opt(
		rec<IncompleteRead>({
			generation: text,
			observedAt: str,
			confirmedAt: opt(str),
			unexplainedRefundedMinor: absent,
			unexplainedVoidedMinor: absent,
		}),
		truthy,
	),
	spendingBound: absent,
	discrepancyResolutions: opt(list(RESOLUTION, 1), some),
	refundVerifications: opt(list(VERIFICATION, 1), some),
	refundDecisions: opt(list(REFUND_DECISION, 1), some),
	captureDecisions: opt(list(CAPTURE_DECISION, 1), some),
	refundOwnership: opt(list(OWNERSHIP, 1), some),
});

// Any other shape throws: a ledger the engine cannot read must stop money from moving.
export function readLedger(value?: string | null): Ledger {
	if (!value) return { entries: {} };
	const parsed: unknown = JSON.parse(value);
	if (!LEDGER.ok(parsed))
		throw new Error(
			"gcc-payments: invalid money ledger (rows written by a pre-release build are not supported)",
		);
	const ledger = parsed as Ledger;
	for (const entry of Object.values(ledger.entries))
		if (entry.kind === "refunded") restoreReported(entry as StoredRefundEntry);
	return ledger;
}

// The stored `succeeded` is the settled figure; a differing provider report is kept under `reported`.
interface StoredRefundEntry extends RefundEntry {
	reported?: { succeeded?: RefundEvidence };
}

function restoreReported(entry: StoredRefundEntry): void {
	const reported = entry.reported;
	if (!reported) return;
	delete entry.reported;
	if (reported.succeeded) entry.succeeded = reported.succeeded;
	else delete entry.succeeded;
}

function canonicalReports(reports: readonly FailureReport[]): FailureReport[] {
	const unique = new Map<string, FailureReport>();
	for (const report of reports) {
		const key = JSON.stringify([
			report.amountMinor,
			report.requestKey ?? null,
			report.reference ?? null,
		]);
		const prior = unique.get(key);
		const observed =
			report.keyObserved === true &&
			report.requestKey !== undefined &&
			(prior === undefined || prior.keyObserved === true);
		unique.set(key, {
			amountMinor: report.amountMinor,
			...(report.requestKey !== undefined ? { requestKey: report.requestKey } : {}),
			...(report.reference !== undefined ? { reference: report.reference } : {}),
			...(observed ? { keyObserved: true as const } : {}),
		});
	}
	return [...unique.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, report]) => report);
}

export function writeLedger(ledger: Ledger): string | null {
	const empty = Object.keys(ledger.entries).length === 0;
	const stored = LEDGER.out(ledger);
	return empty && Object.keys(stored).length === 1 ? null : JSON.stringify(stored);
}

export interface UnexplainedReport {
	refundedMinor: number;
	voidedMinor: number;
	reason: string;
}

export function raiseUnexplained(
	ledger: Ledger,
	booked: { refunded: number; voided: number },
	report: UnexplainedReport,
	now: Date,
	generation: string,
	ceiling: number,
): boolean {
	const current = ledger.discrepancy?.unexplained;
	const next: UnexplainedMoney = { ...current };
	let rose = false;
	const part = (key: keyof UnexplainedMoney, bookedMinor: number, reported: number) => {
		if (!(reported > 0)) return;
		const unexplainedMinor = Math.min(reported, Number.MAX_SAFE_INTEGER);
		const exact = bookedMinor + unexplainedMinor;
		const requiredMinor = Math.min(exact, Number.MAX_SAFE_INTEGER);
		const exceeds = exact > ceiling || !Number.isSafeInteger(exact);
		const held = current?.[key];
		if ((held?.requiredMinor ?? 0) >= requiredMinor && (!exceeds || held?.exceedsCeiling)) return;
		next[key] = {
			requiredMinor: Math.max(requiredMinor, held?.requiredMinor ?? 0),
			unexplainedMinor,
			...(exceeds || held?.exceedsCeiling ? { exceedsCeiling: true as const } : {}),
			raisedAt: now.toISOString(),
		};
		rose = true;
	};
	part("refunds", booked.refunded, report.refundedMinor);
	part("voids", booked.voided, report.voidedMinor);
	if (!rose) return false;
	ledger.discrepancy = {
		...ledger.discrepancy,
		reason: report.reason,
		observedAt: now.toISOString(),
		generation,
		unexplained: next,
	};
	return true;
}

export function cloneLedger(ledger: Ledger): Ledger {
	return readLedger(writeLedger(ledger));
}

type LedgerFact =
	| { kind: "captured"; id: string; amountMinor: number }
	| {
			kind: "refund";
			id: string;
			amountMinor: number;
			state: PaymentRefundState;
			requestKey?: string;
			keyObserved?: true;
			reference?: string;
			request?: RefundRequest;
	  }
	| { kind: "voided"; id: string; amountMinor?: number };

function mergeField(
	a: string | null | undefined,
	b: string | null | undefined,
): string | null | undefined {
	if (a === undefined) return b;
	if (b === undefined || a === b) return a;
	return null;
}

function joinKeys(a: readonly ReportedKey[], b: readonly ReportedKey[]): ReportedKey[] {
	const observed = new Map<string, boolean>();
	for (const reported of [...a, ...b])
		observed.set(reported.key, (observed.get(reported.key) ?? true) && reported.observed === true);
	return [...observed]
		.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
		.map(([key, only]) => ({ key, ...(only ? { observed: true as const } : {}) }));
}

function mergeIdentity(a: Identity, b: Identity): Identity {
	const reference = mergeField(a.reference, b.reference);
	const keys = joinKeys(reportedKeys(a), reportedKeys(b));
	const lost = a.requestKey === null || b.requestKey === null;
	const single = keys.length === 1 && !lost ? keys[0] : undefined;
	return {
		...(single
			? { requestKey: single.key, ...(single.observed ? { keyObserved: true as const } : {}) }
			: keys.length > 0 || lost
				? { requestKey: null, ...(keys.length > 0 ? { requestKeys: keys } : {}) }
				: {}),
		...(reference !== undefined ? { reference } : {}),
	};
}

function mergeEvidence(
	current: RefundEvidence | undefined,
	amountMinor: number,
	identity: Identity,
): RefundEvidence {
	if (!current) return { amountMinor, ...mergeIdentity({}, identity) };
	return {
		amountMinor: Math.max(current.amountMinor, amountMinor),
		...mergeIdentity(current, identity),
	};
}

function mergeRequest(
	current: RefundRequest | null | undefined,
	reported: RefundRequest,
): RefundRequest | null {
	if (current === null) return null;
	if (current === undefined || current.inferred) {
		const { inferred: _inferred, ...evidence } = reported;
		return evidence;
	}
	return current.key === reported.key ? current : null;
}

// Every merge is a join, so the order and repetition of reports never change the result.
export function recordFact(ledger: Ledger, key: string, fact: LedgerFact): void {
	const existing = ledger.entries[key];
	switch (fact.kind) {
		case "captured": {
			const current = existing?.kind === "captured" ? existing : undefined;
			ledger.entries[key] = {
				...current,
				kind: "captured",
				id: fact.id,
				amountMinor: Math.max(current?.amountMinor ?? 0, fact.amountMinor),
			};
			return;
		}
		case "voided": {
			const current = existing?.kind === "voided" ? existing : undefined;
			const amounts = [current?.amountMinor, fact.amountMinor].filter(
				(amount): amount is number => amount !== undefined,
			);
			ledger.entries[key] = {
				kind: "voided",
				id: fact.id,
				...(amounts.length > 0 ? { amountMinor: Math.max(...amounts) } : {}),
			};
			return;
		}
		case "refund": {
			const current: RefundEntry =
				existing?.kind === "refunded" ? { ...existing } : { kind: "refunded", id: fact.id };
			const identity = {
				...(fact.requestKey !== undefined ? { requestKey: fact.requestKey } : {}),
				...(fact.reference !== undefined ? { reference: fact.reference } : {}),
				...(fact.keyObserved === true && fact.requestKey !== undefined
					? { keyObserved: true as const }
					: {}),
			};
			if (fact.state === "succeeded")
				current.succeeded = mergeEvidence(current.succeeded, fact.amountMinor, identity);
			else if (fact.state === "failed")
				current.failed = canonicalReports([
					...(current.failed ?? []),
					{ amountMinor: fact.amountMinor, ...identity },
				]);
			else {
				const merged = mergeEvidence(current.open, fact.amountMinor, identity);
				current.open = {
					...merged,
					state:
						fact.state === "unknown" || current.open?.state === "unknown" ? "unknown" : "pending",
				};
			}
			if (fact.request) current.request = mergeRequest(current.request, fact.request);
			ledger.entries[key] = current;
			return;
		}
	}
}

export interface RefundView {
	state: PaymentRefundState;
	amountMinor: number;
	requestedMinor: number;
	remainderMinor: number;
	releasedMinor: number;
	identity: Identity;
}

function requestIdentity(request: RefundRequest | null | undefined): Identity {
	if (request === undefined) return {};
	if (request === null) return { requestKey: null };
	return {
		requestKey: request.key,
		...(request.reference !== undefined ? { reference: request.reference } : {}),
	};
}

export function sameRequest(a: Identity, b: Identity): boolean {
	if (a.requestKey !== undefined && b.requestKey !== undefined)
		return a.requestKey !== null && a.requestKey === b.requestKey;
	if (a.reference !== undefined && b.reference !== undefined)
		return a.reference !== null && a.reference === b.reference;
	return true;
}

export function refundView(entry: RefundEntry): RefundView {
	const state = entry.money;
	if (!state) return evidenceView(entry);
	const succeeded = entry.succeeded?.amountMinor ?? 0;
	const claimMinor = Math.max(state.claimMinor, liveClaim(entry), state.floorMinor);
	if (state.disputed)
		return disputedView(entry, state.floorMinor, claimMinor, state.resolvedMinor ?? 0);
	const resolved = state.resolvedMinor;
	if (resolved === undefined || succeeded > resolved) {
		const partial =
			resolved === undefined && state.decision?.basis === "partial" ? state.decision : undefined;
		return withFloor(evidenceView(entry, partial), state.floorMinor);
	}
	return resolvedView(entry, state.floorMinor, claimMinor, resolved);
}

export function liveClaim(entry: Pick<RefundEntry, "open" | "succeeded">): number {
	return Math.max(entry.open?.amountMinor ?? 0, entry.succeeded?.amountMinor ?? 0);
}

function disputedView(
	entry: RefundEntry,
	floor: number,
	claimMinor: number,
	decided: number,
): RefundView {
	const { failed: _withheld, ...uncontested } = entry;
	const identity = evidenceView(uncontested).identity;
	const floorMinor = Math.min(floor, claimMinor);
	const reserved = Math.max(0, claimMinor - Math.max(floorMinor, decided));
	const releasedMinor = Math.max(0, claimMinor - floorMinor - reserved);
	if (floorMinor > 0)
		return {
			state: "succeeded",
			amountMinor: floorMinor,
			requestedMinor: claimMinor,
			remainderMinor: reserved,
			releasedMinor,
			identity,
		};
	return {
		state: "pending",
		amountMinor: reserved,
		requestedMinor: claimMinor,
		remainderMinor: 0,
		releasedMinor,
		identity,
	};
}

function resolvedView(
	entry: RefundEntry,
	floor: number,
	claimMinor: number,
	resolved: number,
): RefundView {
	const identity = evidenceView(entry).identity;
	const uncovered = Math.max(0, claimMinor - Math.max(resolved, floor));
	const releasedMinor = Math.max(0, claimMinor - floor - uncovered);
	if (floor > 0)
		return {
			state: "succeeded",
			amountMinor: floor,
			requestedMinor: claimMinor,
			remainderMinor: uncovered,
			releasedMinor,
			identity,
		};
	if (uncovered > 0)
		return {
			state: entry.open?.state ?? "pending",
			amountMinor: uncovered,
			requestedMinor: claimMinor,
			remainderMinor: 0,
			releasedMinor,
			identity,
		};
	return {
		state: "failed",
		amountMinor: 0,
		requestedMinor: claimMinor,
		remainderMinor: 0,
		releasedMinor,
		identity,
	};
}

function withFloor(view: RefundView, floor: number): RefundView {
	if (settledMinor(view) >= floor) return view;
	const reserved =
		view.state === "succeeded" ? view.remainderMinor : isOpenRefund(view) ? view.amountMinor : 0;
	const requestedMinor = Math.max(view.requestedMinor, floor);
	const remainderMinor = Math.max(0, Math.min(reserved, requestedMinor - floor));
	return {
		state: "succeeded",
		amountMinor: floor,
		requestedMinor,
		remainderMinor,
		releasedMinor: Math.max(0, requestedMinor - floor - remainderMinor),
		identity: view.identity,
	};
}

export function ensureRefundMoney(entry: RefundEntry, mint: () => string): RefundMoney {
	if (entry.money) return entry.money;
	const view = refundView(entry);
	const floorMinor = settledMinor(view);
	entry.money = {
		floorMinor,
		claimMinor: Math.max(view.requestedMinor, floorMinor),
		generation: mint(),
	};
	return entry.money;
}

export function pruneRefundMoney(entry: RefundEntry): void {
	const state = entry.money;
	if (!state) return;
	if (
		state.disputed ||
		state.resolvedMinor !== undefined ||
		state.decision ||
		state.omitted ||
		state.acknowledged
	)
		return;
	const { money: _state, ...plain } = entry;
	if (settledMinor(evidenceView(plain)) >= state.floorMinor) delete entry.money;
}

export function settledMinor(view: Pick<RefundView, "state" | "amountMinor">): number {
	return view.state === "succeeded" ? view.amountMinor : 0;
}

export interface PlannedRefund {
	state: PaymentRefundState;
	settledMinor: number;
	claimMinor: number;
	generation?: string;
	disputed?: true;
	acknowledgedMinor?: number;
}

export type RefundPlan = ReadonlyMap<string, PlannedRefund>;

export function refundPlan(ledger: Ledger): Map<string, PlannedRefund> {
	const plan = new Map<string, PlannedRefund>();
	for (const entry of Object.values(ledger.entries)) {
		if (entry.kind !== "refunded") continue;
		const view = refundView(entry);
		const state = entry.money;
		plan.set(entry.id, {
			state: view.state,
			settledMinor: settledMinor(view),
			claimMinor: view.requestedMinor,
			...(state ? { generation: state.generation } : {}),
			...(state?.disputed ? { disputed: true as const } : {}),
			...(state?.acknowledged ? { acknowledgedMinor: state.acknowledged.amountMinor } : {}),
		});
	}
	return plan;
}

export function acknowledgementCovers(entry: RefundEntry): boolean {
	const acknowledged = entry.money?.acknowledged;
	if (!acknowledged) return false;
	return settledMinor(refundView(entry)) <= acknowledged.amountMinor;
}

export interface ShownRefunds {
	refunds: ReadonlyArray<{ id: string; state: PaymentRefundState; amountMinor: number }>;
	refundedMinor: number;
	planned: RefundPlan;
	providerOrderId: string;
	whole?: true;
}

export interface UnshownReport {
	refundIds: string[];
	shortfallMinor: number;
}

export function unshownRefunds(
	ledger: Ledger,
	reads: readonly ShownRefunds[],
	acknowledged: ReadonlySet<string> = new Set(),
	plan?: RefundPlan,
): UnshownReport | undefined {
	if (reads.length === 0) return undefined;
	const expected = new Map<string, PlannedRefund>();
	for (const planned of plan ? [plan] : reads.map((read) => read.planned))
		for (const [id, refund] of planned) {
			const known = expected.get(id);
			if (!known || refund.settledMinor > known.settledMinor) expected.set(id, refund);
		}
	const shown = new Map<string, { settled: number; open: number }>();
	for (const read of reads)
		for (const operation of read.refunds) {
			const best = shown.get(operation.id) ?? { settled: 0, open: 0 };
			if (operation.state === "succeeded")
				best.settled = Math.max(best.settled, operation.amountMinor);
			else if (operation.state === "pending" || operation.state === "unknown")
				best.open = Math.max(best.open, operation.amountMinor);
			shown.set(operation.id, best);
		}
	const readTotal = Math.max(...reads.map((read) => read.refundedMinor));
	const refundIds: string[] = [];
	let booked = 0;
	let lagging = 0;
	let perRefund = 0;
	for (const [id, planned] of expected) {
		if (planned.settledMinor <= (planned.acknowledgedMinor ?? 0) || acknowledged.has(id)) continue;
		const entry = Object.values(ledger.entries).find(
			(candidate): candidate is RefundEntry => candidate.kind === "refunded" && candidate.id === id,
		);
		const floor = Math.max(
			planned.acknowledgedMinor ?? 0,
			entry?.money?.acknowledged?.amountMinor ?? 0,
		);
		const settled = planned.settledMinor;
		if (settled <= floor) continue;
		booked += settled - floor;
		const copy = shown.get(id);
		const lags = copy !== undefined && copy.settled < settled && copy.open >= settled;
		if (lags) lagging += settled - floor;
		const covered = lags ? settled : Math.max(copy?.settled ?? 0, floor);
		if (covered < settled) {
			refundIds.push(id);
			perRefund += settled - covered;
		}
	}
	const aggregate = Math.max(0, booked - lagging - readTotal);
	return { refundIds: refundIds.sort(), shortfallMinor: Math.max(perRefund, aggregate) };
}

export function liveIdentityOf(entry: RefundEntry): Identity {
	const { open, succeeded } = entry;
	return mergeIdentity(
		mergeIdentity(
			open ? mergeIdentity({}, open) : {},
			succeeded ? mergeIdentity({}, succeeded) : {},
		),
		requestIdentity(entry.request),
	);
}

function evidenceView(entry: RefundEntry, partial?: RefundMoneyDecision): RefundView {
	const { open, succeeded, failed } = entry;
	const live = open || succeeded;
	// A failure never raises what was asked for, so one larger than the open refund is not evidence.
	const requestedMinor = live
		? Math.max(open?.amountMinor ?? 0, succeeded?.amountMinor ?? 0)
		: Math.max(0, ...(failed ?? []).map((report) => report.amountMinor));
	const liveIdentity = liveIdentityOf(entry);
	const rest = succeeded ? requestedMinor - succeeded.amountMinor : 0;
	const failureSuffices = (failed ?? []).some(
		(report) =>
			(report.amountMinor === 0 ||
				report.amountMinor === requestedMinor ||
				(rest > 0 && report.amountMinor === rest)) &&
			sameRequest(report, liveIdentity),
	);
	// The operator's word releases the rest only while the recorded success is exactly what they verified.
	const decided = partial?.settledMinor;
	const covered = Math.min(requestedMinor, partial?.coveredMinor ?? 0);
	if (succeeded) {
		const final = rest > 0 && decided !== undefined && succeeded.amountMinor === decided;
		const releasedMinor =
			rest <= 0 ? 0 : failureSuffices ? rest : final ? Math.max(0, covered - decided) : 0;
		return {
			state: "succeeded",
			amountMinor: succeeded.amountMinor,
			requestedMinor,
			remainderMinor: Math.max(0, rest - releasedMinor),
			releasedMinor,
			identity: open ? mergeIdentity(succeeded, open) : mergeIdentity({}, succeeded),
		};
	}
	if (failureSuffices || !open) {
		const reported = (failed ?? []).reduce<Identity>(
			(identity, report) => mergeIdentity(identity, report),
			{},
		);
		return {
			state: "failed",
			amountMinor: 0,
			requestedMinor,
			remainderMinor: 0,
			releasedMinor: requestedMinor,
			identity: open ? mergeIdentity(mergeIdentity({}, open), reported) : reported,
		};
	}
	return {
		state: open.state,
		amountMinor: open.amountMinor,
		requestedMinor,
		remainderMinor: 0,
		releasedMinor: 0,
		identity: mergeIdentity({}, open),
	};
}

export function isOpenRefund(view: Pick<RefundView, "state">): boolean {
	return view.state === "pending" || view.state === "unknown";
}

export function hasOpenMoney(view: Pick<RefundView, "state" | "remainderMinor">): boolean {
	return isOpenRefund(view) || view.remainderMinor > 0;
}

export function isLiveRefund(view: Pick<RefundView, "state">): boolean {
	return view.state !== "failed";
}

function claimedRefundMinor(journal: readonly JournalEntry[]): number {
	let claimed = 0;
	for (const entry of journal) {
		if (entry.state === "pending") {
			if (entry.operation === "refund") claimed += entry.amountMinor ?? 0;
		} else if (entry.state === "completed") {
			if (entry.awaiting?.operation === "refund") claimed += entry.awaiting.amountMinor ?? 0;
			else if (entry.unproven && entry.binding) claimed += entry.binding.amountMinor ?? 0;
		}
	}
	return claimed;
}

export interface Money {
	captured: number;
	unprovenCaptured: number;
	refunded: number;
	pendingRefund: number;
	voided: number;
	canceled: number;
	claimed: number;
	voidRequested: number;
	voidShares: Map<string, number>;
	reversed: boolean;
}

export function providerHeldRefundMinor(ledger: Ledger): number {
	let held = 0;
	for (const entry of Object.values(ledger.entries)) {
		if (entry.kind !== "refunded") continue;
		const money = entry.money;
		if (money?.disputed) continue;
		if (money?.omitted && money.omitted.generation === money.generation) continue;
		const view = refundView(entry);
		if (isOpenRefund(view)) held += view.amountMinor;
	}
	return held;
}

export function deriveMoney(
	order: { amountMinor: number },
	ledger: Ledger,
	journal: readonly JournalEntry[],
): Money {
	let captured = 0;
	let unprovenCaptured = 0;
	let refunded = 0;
	let pendingRefund = 0;
	const explicit: Array<[string, number]> = [];
	const statusOnly: string[] = [];
	const disputed = ledger.discrepancy?.captures;
	for (const [key, entry] of Object.entries(ledger.entries)) {
		if (entry.kind === "captured") {
			const booked = bookedCaptureMinor(entry);
			captured += booked;
			const range = disputed?.[entry.id];
			if (range) unprovenCaptured += Math.max(0, booked - range.provenMinor);
		} else if (entry.kind === "voided") {
			if (entry.amountMinor !== undefined) explicit.push([key, entry.amountMinor]);
			else statusOnly.push(key);
		} else {
			const view = refundView(entry);
			if (view.state === "succeeded") {
				refunded += view.amountMinor;
				pendingRefund += view.remainderMinor;
			} else if (isOpenRefund(view)) pendingRefund += view.amountMinor;
		}
	}
	const claimed = claimedRefundMinor(journal);
	let remaining = Math.max(0, captured - refunded - pendingRefund - claimed);
	const voidShares = new Map<string, number>();
	let voidRequested = 0;
	const byKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
	if (explicit.length > 0) {
		for (const [key, amount] of explicit.sort(([a], [b]) => byKey(a, b))) {
			const share = Math.min(amount, remaining);
			remaining -= share;
			voidRequested += amount;
			voidShares.set(key, share);
		}
		for (const key of statusOnly) voidShares.set(key, 0);
	} else if (statusOnly.length > 0) {
		voidRequested = Number.POSITIVE_INFINITY;
		statusOnly.sort(byKey).forEach((key, index) => {
			voidShares.set(key, index === 0 ? remaining : 0);
		});
	}
	let voided = 0;
	for (const share of voidShares.values()) voided += share;
	const reversed = voidShares.size > 0;
	return {
		captured,
		unprovenCaptured,
		refunded,
		pendingRefund,
		voided,
		// A reversal implies the payment was authorised, so this does not wait for an authorised status report.
		canceled: reversed ? Math.max(0, order.amountMinor - captured) : 0,
		claimed,
		voidRequested,
		voidShares,
		reversed,
	};
}

// A reversal booked from a `voided` status alone books whatever remains, so it is not counted here.
export function bookedForRequirement(
	ledger: Ledger,
	money: Pick<Money, "refunded" | "voidShares">,
): { refunded: number; voided: number } {
	let voided = 0;
	for (const [key, share] of money.voidShares) {
		const entry = ledger.entries[key];
		if (entry?.kind === "voided" && entry.amountMinor !== undefined) voided += share;
	}
	return { refunded: money.refunded, voided };
}

const PROVIDER_STATUSES: ReadonlySet<string> = new Set([
	"new",
	"approved",
	"authorised",
	"declined",
	"expired",
	"canceled",
	"updated",
	"closed",
]);

export function deriveStatus(
	order: { amountMinor: number; status: string },
	ledger: Ledger,
	money: Pick<Money, "captured" | "refunded" | "canceled" | "reversed">,
): string {
	if (money.reversed) return "voided";
	if (ledger.closed) return "closed";
	if (money.refunded > 0)
		return deriveRefundedStatus({
			totalAmountMinor: money.captured > 0 ? money.captured : order.amountMinor - money.canceled,
			cumulativeMinor: money.refunded,
		});
	if (money.captured > 0)
		return deriveCapturedStatus({
			totalAmountMinor: order.amountMinor - money.canceled,
			cumulativeMinor: money.captured,
		});
	return ledger.status ?? (PROVIDER_STATUSES.has(order.status) ? order.status : "new");
}

// Segments are percent-encoded, so IDs never collide. `voided` carries a sequence: its total can fall.
export function operationCallbackId(
	providerId: string,
	kind: LedgerEntry["kind"],
	id: string,
	event?: "pending" | "succeeded" | "failed" | "corrected" | "moved",
	total?: number,
): string {
	return [
		encodeURIComponent(providerId),
		kind,
		encodeURIComponent(id),
		...(event ? [event] : []),
		...(total !== undefined ? [String(total)] : []),
	].join(":");
}

export function orderCallbackId(
	providerId: string,
	orderReferenceId: string,
	version: number,
	type: CanonicalStatus | "status",
): string {
	return `${encodeURIComponent(providerId)}:${encodeURIComponent(orderReferenceId)}:v${version}:${type}`;
}
