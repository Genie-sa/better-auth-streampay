// The order's money ledger (`gccPaymentOrder.appliedOperations`). A native operation ID names one
// provider operation forever, so recording a report is a commutative, associative, idempotent merge,
// and balances, status and callbacks are derived from it. Only the current format is read: a
// pre-release row is refused, since dropping a field that held money would release it.
import { isRecord } from "../core/guards";
import {
	type CanonicalStatus,
	deriveCapturedStatus,
	deriveRefundedStatus,
	isCanonicalStatus,
} from "../core/status";
import type { PaymentRefundState } from "../core/types";
import type { JournalEntry } from "./journals";

// `undefined`: no report named it. `null`: reports named different values, so the operation belongs to
// no request the engine can prove (never anonymous, never anyone's).
export interface Identity {
	requestKey?: string | null;
	reference?: string | null;
	// Every report of `requestKey` only observed it: the key still conflicts with others, but completes no
	// command and proves no failure. One confirmed report clears it.
	keyObserved?: true;
	// Every key with its strength once reports disagree (`requestKey: null`), so a confirmed carrier is
	// never erased. Exactly one confirmed key is the owner; otherwise an operator decides.
	requestKeys?: ReportedKey[];
}

export interface ReportedKey {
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
	// Derived from a unique merchant reference, not evidence: recomputed on every write, and it never
	// counts as carrying the command's request key.
	inferred?: true;
}

export interface CaptureEntry {
	kind: "captured";
	id: string;
	amountMinor: number;
	announced?: number;
	// Not evidence. A later report above `coveredMinor` contradicts it and disputes the capture again.
	decision?: CaptureDecisionState;
	corrections?: number;
	// Moves on every change to the capture's dispute state. Capture evidence read under an older revision
	// is dropped at commit. Absent: 0.
	revision?: number;
	confirmation?: CaptureConfirmation;
	// The `:moved:<n>` and `:corrected:<n>` ID forms never collide, so a merchant who deduplicates by ID
	// never drops a real movement.
	movements?: number;
}

export interface CaptureConfirmation {
	amountMinor: number;
	revision: number;
	confirmedAt: string;
}

export interface CaptureDecisionState {
	amountMinor: number;
	coveredMinor: number;
	generation: string;
	// A later conflict inside the reviewed range is no material change and never reopens the decision.
	reviewedMinor?: number;
	// A rejection and every amendment after it cover exactly these values and the current booking. Any
	// other amount a provider reports later reaches the books or disputes the capture again.
	rejectedMinor?: number[];
}

// A rejection lineage covers exactly the values it rejected and the current booking. A decision on
// evidence covers every amount up to the claim it covered.
export function decisionCoversReport(
	decided: CaptureDecisionState,
	rejected: readonly number[] | undefined,
	amountMinor: number,
): boolean {
	if (rejected !== undefined)
		return amountMinor === decided.amountMinor || rejected.includes(amountMinor);
	return amountMinor <= decided.coveredMinor;
}

export function decisionCoversConflict(
	decided: CaptureDecisionState,
	rejected: readonly number[] | undefined,
	values: readonly number[],
): boolean {
	if (values.length === 0) return true;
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

export interface OpenRefundEvidence extends RefundEvidence {
	// `unknown` once any open report said unknown: an order-independent, conservative join.
	state: "pending" | "unknown";
}

// A failure releases money only when one report suffices, so one report's amount is never combined
// with another's identity.
export interface FailureReport {
	amountMinor: number;
	requestKey?: string;
	reference?: string;
	keyObserved?: true;
}

export interface RefundAnnouncement {
	pending?: true;
	succeeded?: number;
	failed?: number;
}

export interface RefundEntry {
	kind: "refunded";
	id: string;
	open?: OpenRefundEvidence;
	succeeded?: RefundEvidence;
	failed?: FailureReport[];
	// `inferred` when a unique merchant reference alone ties it. `null`: two commands were reported for it,
	// a dispute that books the money once and is nobody's proof.
	request?: RefundRequest | null;
	// Not provider evidence. Absent while the provider's evidence alone decides the refund.
	money?: RefundMoney;
	announced?: RefundAnnouncement;
	// An operator's latest ownership decision. It outranks every key report and automatic attribution.
	owner?: RefundOwner;
}

export interface RefundOwner {
	commandId: string | null;
	requestKey?: string;
	decidedAt: string;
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

// A refund's one money state. `floorMinor` (settled money) never decreases, and never rises from a read
// during a dispute. `claimMinor` is the largest credible claim; what lies above the floor and any
// decided claim is reserved while unresolved. `generation` changes whenever the claim grows, the
// floor changes, or a dispute is raised or decided.
export interface RefundMoney {
	floorMinor: number;
	claimMinor: number;
	generation: string;
	// Frozen: nothing is released, no terminal callback is owed, and a read may only raise the claim. Only
	// `resolve-refund` naming this generation decides it; a block lift never does.
	disputed?: true;
	// Evidence beyond the decided claim disputes the refund again. The decided part stays decided.
	resolvedMinor?: number;
	decision?: RefundMoneyDecision;
	omitted?: RefundOmission;
	acknowledged?: RefundAcknowledgement;
}

// `partial` (P6) releases the rest only while the recorded success is exactly `settledMinor`, and never
// moves the floor. `dispute` and `omitted` set the floor to the stated amount.
export interface RefundMoneyDecision {
	settledMinor: number;
	coveredMinor: number;
	basis: RefundDecisionBasis;
	generation: string;
	// Kept for audit. They release nothing.
	superseded?: number[];
}

// Releases nothing on its own. An operator may settle the claim while the claim and generation are
// still the ones the read saw.
export interface RefundOmission {
	observedAt: string;
	claimMinor: number;
	generation: string;
}

// Capped at what the hold reviewed. Money booked above it is expected of complete reads again.
export interface RefundAcknowledgement {
	resolution: string;
	amountMinor: number;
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
	// A rejection books exactly the refund floor. A verified gross capture is a later amendment.
	rejectedEvidence?: true;
	rejectedMinor?: number[];
	amends?: string;
	reason?: string;
	refundFloorMinor?: number;
	ceilingMinor?: number;
}

export interface VoidEntry {
	kind: "voided";
	id: string;
	amountMinor?: number;
}

export type LedgerEntry = CaptureEntry | RefundEntry | VoidEntry;

export interface VoidAnnouncement {
	total: number;
	count: number;
}

// A provider read rejected because its money did not add up. While it stands no refund or void is
// dispatched (P8). Clearing is bound to the block's generation, never a clock.
export interface Discrepancy {
	reason: string;
	observedAt: string;
	// A read clears the block only if it planned against this generation and the same generation still
	// stands when it writes.
	generation: string;
	// Each is read again on its own (or found in a complete snapshot), so a lagging list never clears what
	// an earlier observation saw.
	refundIds?: string[];
	// No provider reads a void on its own, so a clearing pass must find each in a complete snapshot.
	voidIds?: string[];
	// A readable ID alone is not enough: an older version of the record may answer `unknown` with nothing.
	refundEvidence?: Record<string, RetainedRefundEvidence>;
	// An ID alone does not account for the money a rejected read saw.
	voidEvidence?: Record<string, number>;
	// Only an operator's lift clears a block that holds any.
	unexplained?: UnexplainedMoney;
	// Goes when a complete read shows every expected refund again, or with an operator's lift.
	unshown?: UnshownHold;
	// While disputed, nothing books more than every copy proved and refundable money counts no more than
	// that. Clears on a two-source corroboration at exactly `provenMinor` or by `resolve-capture`, never
	// by a lift.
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

// Booked facts are never retracted: overstated refunds only understate what may still be refunded.
export interface UnshownHold {
	refundIds: string[];
	shortfallMinor: number;
	raisedAt: string;
	// The lift acknowledges at most this much per refund.
	amountsMinor?: Record<string, number>;
}

export interface UnexplainedMoney {
	refunds?: UnexplainedHold;
	voids?: UnexplainedHold;
}

// `requiredMinor` is the booked money of this kind plus the unexplained amount: a read cannot say which
// booked refund its total includes, so the hold assumes none. Capped at `Number.MAX_SAFE_INTEGER`, so an
// impossible report still persists. No read clears it: only the operator's audited lift.
export interface UnexplainedHold {
	requiredMinor: number;
	unexplainedMinor: number;
	exceedsCeiling?: true;
	raisedAt: string;
}

// The success and the open request are kept independently, so a success that later proves disputed
// never erases the request it appeared to cover.
export interface RetainedRefundMoney {
	state: "succeeded" | "pending" | "unknown";
	amountMinor: number;
	open?: { state: "pending" | "unknown"; amountMinor: number };
}

// `list` (a snapshot entry or an identity lookup) can lag the refund's own record in membership, state
// and amount.
export interface RetainedRefundEvidence {
	detail?: RetainedRefundMoney;
	list?: RetainedRefundMoney;
	// Not evidence. The write that clears the block carries it onto the refund's money state.
	finalSettled?: number;
	finalSettledRequestedMinor?: number;
	supersededFinalSettled?: number[];
	// Recorded as the landed decision's generation, so an exact retry still answers `unchanged`.
	finalSettledScope?: string;
}

// Discovery was incomplete, so the order stays scheduled. It limits no spending. A recovering list can
// still lag, so the first complete pass records `confirmedAt`, and a later one planned with it whose
// read started at least `DISCOVERY_CONFIRM_MS` after clears it. An incomplete pass mints a new
// generation only when it changes the marker, so repeated incomplete reads write nothing.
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

// It moved no money on the operator's word.
export interface DiscrepancyResolution {
	// Unique per call, so concurrent callers can tell whose write landed.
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

// Only `booked` moved anything into the ledger.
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
	// Durable: once reported, it holds whatever arrives later.
	closed?: true;
	entries: Record<string, LedgerEntry>;
	announcedVoid?: VoidAnnouncement;
	discrepancy?: Discrepancy;
	incompleteRead?: IncompleteRead;
	discrepancyResolutions?: DiscrepancyResolution[];
	refundVerifications?: RefundVerification[];
	refundDecisions?: RefundDecision[];
	captureDecisions?: CaptureDecision[];
	refundOwnership?: RefundOwnershipDecision[];
}

function optionalIdentityField(value: unknown): boolean {
	return value === undefined || value === null || (typeof value === "string" && value.length > 0);
}

function validIdentity(value: Record<string, unknown>): boolean {
	return (
		optionalIdentityField(value.requestKey) &&
		optionalIdentityField(value.reference) &&
		validKeyObserved(value) &&
		validRequestKeys(value)
	);
}

function validRequestKeys(value: Record<string, unknown>): boolean {
	const keys = value.requestKeys;
	if (keys === undefined) return true;
	if (value.requestKey !== null || !Array.isArray(keys) || keys.length === 0) return false;
	let previous: string | undefined;
	for (const reported of keys) {
		if (!isRecord(reported) || typeof reported.key !== "string" || reported.key.length === 0)
			return false;
		if (reported.observed !== undefined && reported.observed !== true) return false;
		if (Object.keys(reported).some((field) => field !== "key" && field !== "observed"))
			return false;
		if (previous !== undefined && reported.key <= previous) return false;
		previous = reported.key;
	}
	return true;
}

function validKeyObserved(value: Record<string, unknown>): boolean {
	return (
		value.keyObserved === undefined ||
		(value.keyObserved === true && typeof value.requestKey === "string")
	);
}

function optionalString(value: unknown): boolean {
	return value === undefined || (typeof value === "string" && value.length > 0);
}

function money(value: unknown): value is number {
	return Number.isSafeInteger(value) && Number(value) >= 0;
}

function optionalMoney(value: unknown): boolean {
	return value === undefined || money(value);
}

function validEvidence(value: unknown): boolean {
	return (
		value === undefined || (isRecord(value) && money(value.amountMinor) && validIdentity(value))
	);
}

function validReported(value: unknown, state: unknown): boolean {
	if (value === undefined) return true;
	return (
		isRecord(value) &&
		state !== undefined &&
		Object.keys(value).every((key) => key === "succeeded") &&
		validEvidence(value.succeeded)
	);
}

function validReport(value: unknown): boolean {
	return (
		isRecord(value) &&
		money(value.amountMinor) &&
		optionalString(value.requestKey) &&
		optionalString(value.reference) &&
		validKeyObserved(value)
	);
}

function validOwner(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			(value.commandId === null || nonEmptyString(value.commandId)) &&
			(value.requestKey === undefined || nonEmptyString(value.requestKey)) &&
			nonEmptyString(value.decidedAt))
	);
}

function validOwnership(value: unknown): boolean {
	return (
		isRecord(value) &&
		nonEmptyString(value.id) &&
		nonEmptyString(value.actor) &&
		nonEmptyString(value.decidedAt) &&
		Array.isArray(value.refundIds) &&
		value.refundIds.length > 0 &&
		value.refundIds.every(nonEmptyString) &&
		(value.commandId === null || nonEmptyString(value.commandId)) &&
		(value.requestKey === undefined || nonEmptyString(value.requestKey)) &&
		Array.isArray(value.overruledKeys) &&
		value.overruledKeys.every(nonEmptyString) &&
		(value.reason === undefined || typeof value.reason === "string")
	);
}

function validRequest(value: unknown): boolean {
	return (
		value === undefined ||
		value === null ||
		(isRecord(value) &&
			typeof value.key === "string" &&
			value.key.length > 0 &&
			(value.reference === undefined || typeof value.reference === "string") &&
			(value.inferred === undefined || value.inferred === true))
	);
}

const DECISION_BASES: ReadonlySet<unknown> = new Set(["partial", "dispute", "omitted"]);

function nonEmptyString(value: unknown): boolean {
	return typeof value === "string" && value.length > 0;
}

function validMoneyDecision(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			money(value.settledMinor) &&
			money(value.coveredMinor) &&
			DECISION_BASES.has(value.basis) &&
			(value.basis !== "partial" || Number(value.settledMinor) > 0) &&
			nonEmptyString(value.generation) &&
			(value.superseded === undefined ||
				(Array.isArray(value.superseded) &&
					value.superseded.length > 0 &&
					value.superseded.every((amount) => money(amount)))))
	);
}

function validRefundMoney(value: unknown): boolean {
	if (value === undefined) return true;
	if (!isRecord(value)) return false;
	const { omitted, acknowledged } = value;
	return (
		money(value.floorMinor) &&
		money(value.claimMinor) &&
		Number(value.floorMinor) <= Number(value.claimMinor) &&
		nonEmptyString(value.generation) &&
		(value.disputed === undefined || value.disputed === true) &&
		optionalMoney(value.resolvedMinor) &&
		validMoneyDecision(value.decision) &&
		// Refused, never dropped: dropping a recorded contradiction could release what it held.
		value.contradiction === undefined &&
		(omitted === undefined ||
			(isRecord(omitted) &&
				nonEmptyString(omitted.observedAt) &&
				money(omitted.claimMinor) &&
				nonEmptyString(omitted.generation))) &&
		(acknowledged === undefined ||
			(isRecord(acknowledged) &&
				nonEmptyString(acknowledged.resolution) &&
				money(acknowledged.amountMinor)))
	);
}

function validEntry(key: string, entry: unknown): boolean {
	if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) return false;
	if (!key.endsWith(`:${entry.kind}:${entry.id}`)) return false;
	switch (entry.kind) {
		case "captured":
			return (
				money(entry.amountMinor) &&
				optionalMoney(entry.announced) &&
				(entry.decision === undefined ||
					(isRecord(entry.decision) &&
						money(entry.decision.amountMinor) &&
						money(entry.decision.coveredMinor) &&
						Number(entry.decision.amountMinor) <= Number(entry.decision.coveredMinor) &&
						nonEmptyString(entry.decision.generation) &&
						optionalMoney(entry.decision.reviewedMinor) &&
						(entry.decision.rejectedMinor === undefined ||
							(Array.isArray(entry.decision.rejectedMinor) &&
								entry.decision.rejectedMinor.every(money))))) &&
				(entry.corrections === undefined ||
					(Number.isSafeInteger(entry.corrections) && Number(entry.corrections) > 0)) &&
				(entry.revision === undefined ||
					(Number.isSafeInteger(entry.revision) && Number(entry.revision) > 0)) &&
				(entry.movements === undefined ||
					(Number.isSafeInteger(entry.movements) && Number(entry.movements) > 0)) &&
				(entry.confirmation === undefined ||
					(isRecord(entry.confirmation) &&
						money(entry.confirmation.amountMinor) &&
						Number.isSafeInteger(entry.confirmation.revision) &&
						Number(entry.confirmation.revision) > 0 &&
						nonEmptyString(entry.confirmation.confirmedAt)))
			);
		case "voided":
			return optionalMoney(entry.amountMinor);
		case "refunded": {
			const { open, failed, announced } = entry;
			return (
				validEvidence(open) &&
				(open === undefined ||
					(isRecord(open) && (open.state === "pending" || open.state === "unknown"))) &&
				validEvidence(entry.succeeded) &&
				validReported(entry.reported, entry.money) &&
				(failed === undefined ||
					(Array.isArray(failed) && failed.length > 0 && failed.every(validReport))) &&
				validRequest(entry.request) &&
				validOwner(entry.owner) &&
				validRefundMoney(entry.money) &&
				// Pre-release money fields are refused, never dropped: dropping one could release money.
				entry.finalSettled === undefined &&
				entry.finalSettledFor === undefined &&
				entry.supersededFinalSettled === undefined &&
				entry.disputed === undefined &&
				entry.contestedFailed === undefined &&
				entry.unshownAcknowledged === undefined &&
				entry.omittedAt === undefined &&
				(announced === undefined ||
					(isRecord(announced) &&
						(announced.pending === undefined || announced.pending === true) &&
						optionalMoney(announced.succeeded) &&
						optionalMoney(announced.failed)))
			);
		}
		default:
			return false;
	}
}

function validIds(value: unknown): boolean {
	return (
		value === undefined ||
		(Array.isArray(value) && value.every((id) => typeof id === "string" && id.length > 0))
	);
}

function positiveMoney(value: unknown): boolean {
	return money(value) && Number(value) > 0;
}

function validRetainedMoney(value: unknown): boolean {
	if (value === undefined) return true;
	if (!isRecord(value)) return false;
	const { state, amountMinor, open } = value;
	return (
		(state === "succeeded" || state === "pending" || state === "unknown") &&
		positiveMoney(amountMinor) &&
		(open === undefined ||
			(state === "succeeded" &&
				isRecord(open) &&
				(open.state === "pending" || open.state === "unknown") &&
				positiveMoney(open.amountMinor)))
	);
}

function validRefundEvidence(value: unknown, refundIds: unknown): boolean {
	if (value === undefined) return true;
	if (!isRecord(value) || !Array.isArray(refundIds)) return false;
	return Object.entries(value).every(
		([id, evidence]) =>
			refundIds.includes(id) &&
			isRecord(evidence) &&
			(evidence.detail !== undefined || evidence.list !== undefined) &&
			validRetainedMoney(evidence.detail) &&
			validRetainedMoney(evidence.list) &&
			(evidence.finalSettled === undefined
				? evidence.finalSettledRequestedMinor === undefined
				: positiveMoney(evidence.finalSettled) && money(evidence.finalSettledRequestedMinor)) &&
			(evidence.supersededFinalSettled === undefined ||
				(evidence.finalSettled !== undefined &&
					Array.isArray(evidence.supersededFinalSettled) &&
					evidence.supersededFinalSettled.length > 0 &&
					evidence.supersededFinalSettled.every(positiveMoney))) &&
			(evidence.finalSettledScope === undefined ||
				(evidence.finalSettled !== undefined && nonEmptyString(evidence.finalSettledScope))),
	);
}

function validVoidEvidence(value: unknown, voidIds: unknown): boolean {
	if (value === undefined) return true;
	if (!isRecord(value) || !Array.isArray(voidIds)) return false;
	return Object.entries(value).every(
		([id, amount]) => voidIds.includes(id) && positiveMoney(amount),
	);
}

function validIncompleteRead(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			typeof value.generation === "string" &&
			value.generation.length > 0 &&
			typeof value.observedAt === "string" &&
			(value.confirmedAt === undefined || typeof value.confirmedAt === "string") &&
			// A pre-release marker kept spending amounts here: refused, since dropping them would release money.
			value.unexplainedRefundedMinor === undefined &&
			value.unexplainedVoidedMinor === undefined)
	);
}

function validHold(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			positiveMoney(value.requiredMinor) &&
			positiveMoney(value.unexplainedMinor) &&
			Number(value.unexplainedMinor) <= Number(value.requiredMinor) &&
			(value.exceedsCeiling === undefined || value.exceedsCeiling === true) &&
			typeof value.raisedAt === "string" &&
			value.raisedAt.length > 0)
	);
}

function validUnexplained(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			(value.refunds !== undefined || value.voids !== undefined) &&
			validHold(value.refunds) &&
			validHold(value.voids))
	);
}

function refundIdList(value: unknown): boolean {
	return Array.isArray(value) && value.every((id) => typeof id === "string" && id.length > 0);
}

function validUnshown(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			refundIdList(value.refundIds) &&
			positiveMoney(value.shortfallMinor) &&
			typeof value.raisedAt === "string" &&
			value.raisedAt.length > 0 &&
			(value.amountsMinor === undefined ||
				(isRecord(value.amountsMinor) &&
					Object.values(value.amountsMinor).every((amount) => money(amount)))))
	);
}

function validCaptures(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			Object.keys(value).length > 0 &&
			Object.values(value).every(
				(capture) =>
					isRecord(capture) &&
					money(capture.provenMinor) &&
					positiveMoney(capture.claimedMinor) &&
					Number(capture.provenMinor) < Number(capture.claimedMinor) &&
					(capture.generation === undefined || nonEmptyString(capture.generation)) &&
					(capture.observedMinor === undefined ||
						(Array.isArray(capture.observedMinor) && capture.observedMinor.every(money))),
			))
	);
}

function validCaptureDecision(value: unknown): boolean {
	return (
		isRecord(value) &&
		nonEmptyString(value.id) &&
		nonEmptyString(value.actor) &&
		typeof value.decidedAt === "string" &&
		nonEmptyString(value.captureId) &&
		money(value.capturedMinor) &&
		money(value.provenMinor) &&
		money(value.claimedMinor) &&
		nonEmptyString(value.generation) &&
		money(value.previousBookedMinor) &&
		(value.correction === undefined || value.correction === true) &&
		(value.rejectedEvidence === undefined || value.rejectedEvidence === true) &&
		(value.rejectedMinor === undefined ||
			(Array.isArray(value.rejectedMinor) && value.rejectedMinor.every(money))) &&
		(value.amends === undefined || nonEmptyString(value.amends)) &&
		(value.reason === undefined || nonEmptyString(value.reason)) &&
		(value.refundFloorMinor === undefined || money(value.refundFloorMinor)) &&
		(value.ceilingMinor === undefined || money(value.ceilingMinor))
	);
}

function validShortfall(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) && money(value.requiredMinor) && money(value.countedMinor))
	);
}

const REFUND_STATES: ReadonlySet<unknown> = new Set(["pending", "succeeded", "failed", "unknown"]);

function validResolution(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const {
		id,
		actor,
		covered,
		generation,
		blockReason,
		reason,
		resolvedAt,
		refunds,
		voids,
		capped,
		unexplained,
		partialRead,
		unshown,
		captures,
	} = value;
	const validRefund = (refund: unknown) =>
		isRecord(refund) &&
		typeof refund.id === "string" &&
		refund.id.length > 0 &&
		isRecord(refund.retained) &&
		validRetainedMoney(refund.retained.detail) &&
		validRetainedMoney(refund.retained.list) &&
		isRecord(refund.read) &&
		REFUND_STATES.has(refund.read.state) &&
		money(refund.read.amountMinor);
	const validCapped = (refund: unknown) =>
		validRefund(refund) && isRecord(refund) && money(refund.capacityMinor);
	const validVoid = (entry: unknown) =>
		isRecord(entry) &&
		typeof entry.id === "string" &&
		entry.id.length > 0 &&
		money(entry.retainedMinor) &&
		money(entry.readMinor);
	return (
		typeof id === "string" &&
		id.length > 0 &&
		typeof actor === "string" &&
		actor.length > 0 &&
		(covered === undefined || covered === true) &&
		typeof generation === "string" &&
		generation.length > 0 &&
		typeof blockReason === "string" &&
		typeof reason === "string" &&
		reason.length > 0 &&
		typeof resolvedAt === "string" &&
		(refunds === undefined || (Array.isArray(refunds) && refunds.every(validRefund))) &&
		(voids === undefined || (Array.isArray(voids) && voids.every(validVoid))) &&
		(capped === undefined || (Array.isArray(capped) && capped.every(validCapped))) &&
		(unexplained === undefined ||
			(isRecord(unexplained) &&
				validShortfall(unexplained.refunds) &&
				validShortfall(unexplained.voids))) &&
		(partialRead === undefined || (typeof partialRead === "string" && partialRead.length > 0)) &&
		(unshown === undefined ||
			(isRecord(unshown) && refundIdList(unshown.refundIds) && money(unshown.shortfallMinor))) &&
		validCaptures(captures)
	);
}

const VERIFIED_OUTCOMES: ReadonlySet<unknown> = new Set([
	"booked",
	"inconclusive",
	"unreadable",
	"foreign",
]);

function validVerification(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const { id, actor, verifiedAt, reason, refunds } = value;
	const validRefund = (refund: unknown) =>
		isRecord(refund) &&
		typeof refund.id === "string" &&
		refund.id.length > 0 &&
		VERIFIED_OUTCOMES.has(refund.outcome) &&
		(refund.state === undefined || REFUND_STATES.has(refund.state)) &&
		(refund.amountMinor === undefined || money(refund.amountMinor));
	return (
		typeof id === "string" &&
		id.length > 0 &&
		typeof actor === "string" &&
		actor.length > 0 &&
		typeof verifiedAt === "string" &&
		(reason === undefined || (typeof reason === "string" && reason.length > 0)) &&
		Array.isArray(refunds) &&
		refunds.length > 0 &&
		refunds.every(validRefund)
	);
}

function validDecision(value: unknown): boolean {
	if (!isRecord(value)) return false;
	return (
		typeof value.id === "string" &&
		value.id.length > 0 &&
		typeof value.actor === "string" &&
		value.actor.length > 0 &&
		typeof value.decidedAt === "string" &&
		typeof value.refundId === "string" &&
		value.refundId.length > 0 &&
		money(value.settledMinor) &&
		money(value.requestedMinor) &&
		DECISION_BASES.has(value.basis) &&
		(value.dispute === undefined ||
			(typeof value.dispute === "string" && value.dispute.length > 0)) &&
		(value.omission === undefined || nonEmptyString(value.omission)) &&
		optionalMoney(value.previousSettledMinor)
	);
}

function validLedger(parsed: Record<string, unknown>): boolean {
	const {
		status,
		closed,
		announcedVoid,
		discrepancy,
		incompleteRead,
		discrepancyResolutions,
		refundVerifications,
		refundDecisions,
		captureDecisions,
		refundOwnership,
	} = parsed;
	return (
		isRecord(parsed.entries) &&
		(status === undefined || (typeof status === "string" && isCanonicalStatus(status))) &&
		(closed === undefined || closed === true) &&
		(announcedVoid === undefined ||
			(isRecord(announcedVoid) &&
				Number.isSafeInteger(announcedVoid.total) &&
				Number.isSafeInteger(announcedVoid.count) &&
				Number(announcedVoid.count) > 0)) &&
		(discrepancy === undefined ||
			(isRecord(discrepancy) &&
				typeof discrepancy.reason === "string" &&
				typeof discrepancy.observedAt === "string" &&
				typeof discrepancy.generation === "string" &&
				discrepancy.generation.length > 0 &&
				validIds(discrepancy.refundIds) &&
				validIds(discrepancy.voidIds) &&
				validRefundEvidence(discrepancy.refundEvidence, discrepancy.refundIds) &&
				validVoidEvidence(discrepancy.voidEvidence, discrepancy.voidIds) &&
				validUnexplained(discrepancy.unexplained) &&
				validUnshown(discrepancy.unshown) &&
				validCaptures(discrepancy.captures))) &&
		validIncompleteRead(incompleteRead) &&
		// A pre-release spending bound is refused, since dropping it would release the money it held.
		parsed.spendingBound === undefined &&
		(discrepancyResolutions === undefined ||
			(Array.isArray(discrepancyResolutions) &&
				discrepancyResolutions.length > 0 &&
				discrepancyResolutions.every(validResolution))) &&
		(refundVerifications === undefined ||
			(Array.isArray(refundVerifications) &&
				refundVerifications.length > 0 &&
				refundVerifications.every(validVerification))) &&
		(refundDecisions === undefined ||
			(Array.isArray(refundDecisions) &&
				refundDecisions.length > 0 &&
				refundDecisions.every(validDecision))) &&
		(captureDecisions === undefined ||
			(Array.isArray(captureDecisions) &&
				captureDecisions.length > 0 &&
				captureDecisions.every(validCaptureDecision))) &&
		(refundOwnership === undefined ||
			(Array.isArray(refundOwnership) &&
				refundOwnership.length > 0 &&
				refundOwnership.every(validOwnership))) &&
		Object.entries(parsed.entries).every(([key, entry]) => validEntry(key, entry))
	);
}

// Any other shape throws: a ledger the engine cannot read must stop money from moving.
export function readLedger(value?: string | null): Ledger {
	if (!value) return { entries: {} };
	const parsed: unknown = JSON.parse(value);
	if (!isRecord(parsed) || !validLedger(parsed))
		throw new Error(
			"gcc-payments: invalid money ledger (rows written by a pre-release build are not supported)",
		);
	const ledger = parsed as unknown as Ledger;
	for (const entry of Object.values(ledger.entries))
		if (entry.kind === "refunded") restoreReported(entry as StoredRefundEntry);
	return ledger;
}

// The stored `succeeded` is the settled figure, so summing stored entries agrees with the order's
// columns. A differing provider report is kept under `reported` and restored on read.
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

function identityFields(value: Identity) {
	return {
		...(value.requestKey !== undefined ? { requestKey: value.requestKey } : {}),
		...(value.reference !== undefined ? { reference: value.reference } : {}),
		...(value.keyObserved && typeof value.requestKey === "string"
			? { keyObserved: true as const }
			: {}),
		...(value.requestKey === null && value.requestKeys && value.requestKeys.length > 0
			? {
					requestKeys: value.requestKeys.map((reported) => ({
						key: reported.key,
						...(reported.observed ? { observed: true as const } : {}),
					})),
				}
			: {}),
	};
}

function reportKey(report: FailureReport): string {
	return JSON.stringify([report.amountMinor, report.requestKey ?? null, report.reference ?? null]);
}

// Two reports of the same amount and identity are one report, confirmed when either confirmed its key.
function canonicalReports(reports: readonly FailureReport[]): FailureReport[] {
	const unique = new Map<string, FailureReport>();
	for (const report of reports) {
		const key = reportKey(report);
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

function canonicalMoney(value: RefundMoney): RefundMoney {
	const { decision, omitted, acknowledged } = value;
	return {
		floorMinor: value.floorMinor,
		claimMinor: value.claimMinor,
		generation: value.generation,
		...(value.disputed ? { disputed: true as const } : {}),
		...(value.resolvedMinor !== undefined ? { resolvedMinor: value.resolvedMinor } : {}),
		...(decision
			? {
					decision: {
						settledMinor: decision.settledMinor,
						coveredMinor: decision.coveredMinor,
						basis: decision.basis,
						generation: decision.generation,
						...(decision.superseded && decision.superseded.length > 0
							? { superseded: [...decision.superseded] }
							: {}),
					},
				}
			: {}),
		...(omitted
			? {
					omitted: {
						observedAt: omitted.observedAt,
						claimMinor: omitted.claimMinor,
						generation: omitted.generation,
					},
				}
			: {}),
		...(acknowledged
			? {
					acknowledged: {
						resolution: acknowledged.resolution,
						amountMinor: acknowledged.amountMinor,
					},
				}
			: {}),
	};
}

function canonical(entry: LedgerEntry): LedgerEntry {
	switch (entry.kind) {
		case "captured":
			return {
				kind: "captured",
				id: entry.id,
				amountMinor: entry.amountMinor,
				...(entry.announced !== undefined ? { announced: entry.announced } : {}),
				...(entry.decision
					? {
							decision: {
								amountMinor: entry.decision.amountMinor,
								coveredMinor: entry.decision.coveredMinor,
								generation: entry.decision.generation,
								...(entry.decision.reviewedMinor !== undefined
									? { reviewedMinor: entry.decision.reviewedMinor }
									: {}),
								...(entry.decision.rejectedMinor !== undefined
									? { rejectedMinor: [...entry.decision.rejectedMinor] }
									: {}),
							},
						}
					: {}),
				...(entry.corrections ? { corrections: entry.corrections } : {}),
				...(entry.revision ? { revision: entry.revision } : {}),
				...(entry.confirmation
					? {
							confirmation: {
								amountMinor: entry.confirmation.amountMinor,
								revision: entry.confirmation.revision,
								confirmedAt: entry.confirmation.confirmedAt,
							},
						}
					: {}),
				...(entry.movements ? { movements: entry.movements } : {}),
			};
		case "voided":
			return {
				kind: "voided",
				id: entry.id,
				...(entry.amountMinor !== undefined ? { amountMinor: entry.amountMinor } : {}),
			};
		case "refunded": {
			const { open, succeeded, failed, request, announced } = entry;
			const reportedMinor = succeeded?.amountMinor ?? 0;
			const settled = entry.money ? settledMinor(refundView(entry)) : reportedMinor;
			const stored: StoredRefundEntry = {
				kind: "refunded",
				id: entry.id,
				...(open
					? { open: { state: open.state, amountMinor: open.amountMinor, ...identityFields(open) } }
					: {}),
				...(settled > 0
					? {
							succeeded: {
								amountMinor: settled,
								...(succeeded ? identityFields(succeeded) : {}),
							},
						}
					: {}),
				...(settled !== reportedMinor
					? {
							reported: succeeded
								? {
										succeeded: {
											amountMinor: succeeded.amountMinor,
											...identityFields(succeeded),
										},
									}
								: {},
						}
					: {}),
				...(failed && failed.length > 0 ? { failed: canonicalReports(failed) } : {}),
				...(entry.money ? { money: canonicalMoney(entry.money) } : {}),
				...(request === null
					? { request: null }
					: request
						? {
								request: {
									key: request.key,
									...(request.reference !== undefined ? { reference: request.reference } : {}),
									...(request.inferred ? { inferred: true as const } : {}),
								},
							}
						: {}),
				...(announced
					? {
							announced: {
								...(announced.pending ? { pending: true as const } : {}),
								...(announced.succeeded !== undefined ? { succeeded: announced.succeeded } : {}),
								...(announced.failed !== undefined ? { failed: announced.failed } : {}),
							},
						}
					: {}),
				...(entry.owner
					? {
							owner: {
								commandId: entry.owner.commandId,
								...(entry.owner.requestKey !== undefined
									? { requestKey: entry.owner.requestKey }
									: {}),
								decidedAt: entry.owner.decidedAt,
							},
						}
					: {}),
			};
			return stored;
		}
	}
}

export function writeLedger(ledger: Ledger): string | null {
	const keys = Object.keys(ledger.entries).sort();
	if (
		keys.length === 0 &&
		ledger.status === undefined &&
		!ledger.closed &&
		!ledger.announcedVoid &&
		!ledger.discrepancy &&
		!ledger.incompleteRead &&
		!ledger.discrepancyResolutions?.length &&
		!ledger.refundVerifications?.length &&
		!ledger.refundDecisions?.length &&
		!ledger.captureDecisions?.length &&
		!ledger.refundOwnership?.length
	)
		return null;
	const entries: Record<string, LedgerEntry> = {};
	for (const key of keys) {
		const entry = ledger.entries[key];
		if (entry) entries[key] = canonical(entry);
	}
	return JSON.stringify({
		...(ledger.status !== undefined ? { status: ledger.status } : {}),
		...(ledger.closed ? { closed: true } : {}),
		entries,
		...(ledger.announcedVoid
			? { announcedVoid: { total: ledger.announcedVoid.total, count: ledger.announcedVoid.count } }
			: {}),
		...(ledger.discrepancy
			? {
					discrepancy: {
						reason: ledger.discrepancy.reason,
						observedAt: ledger.discrepancy.observedAt,
						generation: ledger.discrepancy.generation,
						...(ledger.discrepancy.refundIds && ledger.discrepancy.refundIds.length > 0
							? { refundIds: [...new Set(ledger.discrepancy.refundIds)].sort() }
							: {}),
						...(ledger.discrepancy.voidIds && ledger.discrepancy.voidIds.length > 0
							? { voidIds: [...new Set(ledger.discrepancy.voidIds)].sort() }
							: {}),
						...canonicalRefundEvidence(ledger.discrepancy.refundEvidence),
						...canonicalVoidEvidence(ledger.discrepancy.voidEvidence),
						...canonicalUnexplained(ledger.discrepancy.unexplained),
						...(ledger.discrepancy.unshown
							? {
									unshown: {
										refundIds: [...new Set(ledger.discrepancy.unshown.refundIds)].sort(),
										shortfallMinor: ledger.discrepancy.unshown.shortfallMinor,
										raisedAt: ledger.discrepancy.unshown.raisedAt,
										...canonicalAmounts(ledger.discrepancy.unshown.amountsMinor),
									},
								}
							: {}),
						...canonicalCaptures(ledger.discrepancy.captures),
					},
				}
			: {}),
		...(ledger.incompleteRead
			? {
					incompleteRead: {
						generation: ledger.incompleteRead.generation,
						observedAt: ledger.incompleteRead.observedAt,
						...(ledger.incompleteRead.confirmedAt !== undefined
							? { confirmedAt: ledger.incompleteRead.confirmedAt }
							: {}),
					},
				}
			: {}),
		...(ledger.discrepancyResolutions?.length
			? { discrepancyResolutions: ledger.discrepancyResolutions.map(canonicalResolution) }
			: {}),
		...(ledger.refundVerifications?.length
			? { refundVerifications: ledger.refundVerifications.map(canonicalVerification) }
			: {}),
		...(ledger.refundDecisions?.length
			? { refundDecisions: ledger.refundDecisions.map(canonicalDecision) }
			: {}),
		...(ledger.captureDecisions?.length
			? { captureDecisions: ledger.captureDecisions.map(canonicalCaptureDecision) }
			: {}),
		...(ledger.refundOwnership?.length
			? { refundOwnership: ledger.refundOwnership.map(canonicalOwnership) }
			: {}),
	});
}

function canonicalOwnership(decision: RefundOwnershipDecision): RefundOwnershipDecision {
	return {
		id: decision.id,
		actor: decision.actor,
		decidedAt: decision.decidedAt,
		refundIds: [...decision.refundIds],
		commandId: decision.commandId,
		...(decision.requestKey !== undefined ? { requestKey: decision.requestKey } : {}),
		overruledKeys: [...decision.overruledKeys],
		...(decision.reason !== undefined ? { reason: decision.reason } : {}),
	};
}

function canonicalCaptureDecision(decision: CaptureDecision): CaptureDecision {
	return {
		id: decision.id,
		actor: decision.actor,
		decidedAt: decision.decidedAt,
		captureId: decision.captureId,
		capturedMinor: decision.capturedMinor,
		provenMinor: decision.provenMinor,
		claimedMinor: decision.claimedMinor,
		generation: decision.generation,
		previousBookedMinor: decision.previousBookedMinor,
		...(decision.correction ? { correction: true as const } : {}),
		...(decision.rejectedEvidence ? { rejectedEvidence: true as const } : {}),
		...(decision.rejectedMinor !== undefined
			? { rejectedMinor: distinctMinor(decision.rejectedMinor) }
			: {}),
		...(decision.amends !== undefined ? { amends: decision.amends } : {}),
		...(decision.reason !== undefined ? { reason: decision.reason } : {}),
		...(decision.refundFloorMinor !== undefined
			? { refundFloorMinor: decision.refundFloorMinor }
			: {}),
		...(decision.ceilingMinor !== undefined ? { ceilingMinor: decision.ceilingMinor } : {}),
	};
}

function canonicalDecision(decision: RefundDecision): RefundDecision {
	return {
		id: decision.id,
		actor: decision.actor,
		decidedAt: decision.decidedAt,
		refundId: decision.refundId,
		settledMinor: decision.settledMinor,
		requestedMinor: decision.requestedMinor,
		basis: decision.basis,
		...(decision.dispute !== undefined ? { dispute: decision.dispute } : {}),
		...(decision.omission !== undefined ? { omission: decision.omission } : {}),
		...(decision.previousSettledMinor !== undefined
			? { previousSettledMinor: decision.previousSettledMinor }
			: {}),
	};
}

function canonicalVerification(verification: RefundVerification): RefundVerification {
	return {
		id: verification.id,
		actor: verification.actor,
		verifiedAt: verification.verifiedAt,
		...(verification.reason !== undefined ? { reason: verification.reason } : {}),
		refunds: verification.refunds.map((refund) => ({
			id: refund.id,
			outcome: refund.outcome,
			...(refund.state !== undefined ? { state: refund.state } : {}),
			...(refund.amountMinor !== undefined ? { amountMinor: refund.amountMinor } : {}),
		})),
	};
}

function canonicalRetainedMoney(value: RetainedRefundMoney): RetainedRefundMoney {
	return {
		state: value.state,
		amountMinor: value.amountMinor,
		...(value.state === "succeeded" && value.open && value.open.amountMinor > 0
			? { open: { state: value.open.state, amountMinor: value.open.amountMinor } }
			: {}),
	};
}

function canonicalResolvedRefund(refund: ResolvedRefund): ResolvedRefund {
	return {
		id: refund.id,
		retained: {
			...(refund.retained.detail ? { detail: canonicalRetainedMoney(refund.retained.detail) } : {}),
			...(refund.retained.list ? { list: canonicalRetainedMoney(refund.retained.list) } : {}),
		},
		read: { state: refund.read.state, amountMinor: refund.read.amountMinor },
	};
}

function canonicalResolution(resolution: DiscrepancyResolution): DiscrepancyResolution {
	const shortfall = (part: UnexplainedShortfall | undefined) =>
		part ? { requiredMinor: part.requiredMinor, countedMinor: part.countedMinor } : undefined;
	const refundsShort = shortfall(resolution.unexplained?.refunds);
	const voidsShort = shortfall(resolution.unexplained?.voids);
	return {
		id: resolution.id,
		generation: resolution.generation,
		blockReason: resolution.blockReason,
		reason: resolution.reason,
		actor: resolution.actor,
		resolvedAt: resolution.resolvedAt,
		...(resolution.covered ? { covered: true as const } : {}),
		...(resolution.refunds?.length
			? { refunds: resolution.refunds.map(canonicalResolvedRefund) }
			: {}),
		...(resolution.voids?.length
			? {
					voids: resolution.voids.map((entry) => ({
						id: entry.id,
						retainedMinor: entry.retainedMinor,
						readMinor: entry.readMinor,
					})),
				}
			: {}),
		...(resolution.capped?.length
			? {
					capped: resolution.capped.map((refund) => ({
						...canonicalResolvedRefund(refund),
						capacityMinor: refund.capacityMinor,
					})),
				}
			: {}),
		...(refundsShort || voidsShort
			? {
					unexplained: {
						...(refundsShort ? { refunds: refundsShort } : {}),
						...(voidsShort ? { voids: voidsShort } : {}),
					},
				}
			: {}),
		...(resolution.partialRead ? { partialRead: resolution.partialRead } : {}),
		...(resolution.unshown
			? {
					unshown: {
						refundIds: [...new Set(resolution.unshown.refundIds)].sort(),
						shortfallMinor: resolution.unshown.shortfallMinor,
					},
				}
			: {}),
		...canonicalCaptures(resolution.captures),
	};
}

function canonicalUnexplained(value: UnexplainedMoney | undefined): {
	unexplained?: UnexplainedMoney;
} {
	const hold = (part: UnexplainedHold | undefined): UnexplainedHold | undefined =>
		part && part.requiredMinor > 0 && part.unexplainedMinor > 0
			? {
					requiredMinor: part.requiredMinor,
					unexplainedMinor: part.unexplainedMinor,
					...(part.exceedsCeiling ? { exceedsCeiling: true as const } : {}),
					raisedAt: part.raisedAt,
				}
			: undefined;
	const refunds = hold(value?.refunds);
	const voids = hold(value?.voids);
	if (!refunds && !voids) return {};
	return { unexplained: { ...(refunds ? { refunds } : {}), ...(voids ? { voids } : {}) } };
}

function canonicalRefundEvidence(evidence: Record<string, RetainedRefundEvidence> | undefined): {
	refundEvidence?: Record<string, RetainedRefundEvidence>;
} {
	const ids = Object.keys(evidence ?? {}).sort();
	if (!evidence || ids.length === 0) return {};
	const money = canonicalRetainedMoney;
	const refundEvidence: Record<string, RetainedRefundEvidence> = {};
	for (const id of ids) {
		const {
			detail,
			list,
			finalSettled,
			finalSettledRequestedMinor,
			supersededFinalSettled,
			finalSettledScope,
		} = evidence[id] ?? {};
		const kept: RetainedRefundEvidence = {
			...(detail ? { detail: money(detail) } : {}),
			...(list ? { list: money(list) } : {}),
			...(finalSettled !== undefined
				? { finalSettled, finalSettledRequestedMinor: finalSettledRequestedMinor ?? 0 }
				: {}),
			...(finalSettled !== undefined && supersededFinalSettled && supersededFinalSettled.length > 0
				? { supersededFinalSettled: [...supersededFinalSettled] }
				: {}),
			...(finalSettled !== undefined && finalSettledScope !== undefined
				? { finalSettledScope }
				: {}),
		};
		if (kept.detail || kept.list) refundEvidence[id] = kept;
	}
	return Object.keys(refundEvidence).length > 0 ? { refundEvidence } : {};
}

function canonicalAmounts(amounts: Record<string, number> | undefined): {
	amountsMinor?: Record<string, number>;
} {
	const ids = Object.keys(amounts ?? {}).sort();
	if (!amounts || ids.length === 0) return {};
	const amountsMinor: Record<string, number> = {};
	for (const id of ids) {
		const amount = amounts[id];
		if (amount !== undefined) amountsMinor[id] = amount;
	}
	return { amountsMinor };
}

function canonicalCaptures(captures: Record<string, DisputedCapture> | undefined): {
	captures?: Record<string, DisputedCapture>;
} {
	const ids = Object.keys(captures ?? {}).sort();
	if (!captures || ids.length === 0) return {};
	const kept: Record<string, DisputedCapture> = {};
	for (const id of ids) {
		const capture = captures[id];
		if (capture && capture.provenMinor < capture.claimedMinor)
			kept[id] = {
				provenMinor: capture.provenMinor,
				claimedMinor: capture.claimedMinor,
				...(capture.generation !== undefined ? { generation: capture.generation } : {}),
				...(capture.observedMinor !== undefined
					? { observedMinor: distinctMinor(capture.observedMinor) }
					: {}),
			};
	}
	return Object.keys(kept).length > 0 ? { captures: kept } : {};
}

function canonicalVoidEvidence(evidence: Record<string, number> | undefined): {
	voidEvidence?: Record<string, number>;
} {
	const ids = Object.keys(evidence ?? {}).sort();
	if (!evidence || ids.length === 0) return {};
	const voidEvidence: Record<string, number> = {};
	for (const id of ids) {
		const amount = evidence[id];
		if (amount !== undefined && amount > 0) voidEvidence[id] = amount;
	}
	return Object.keys(voidEvidence).length > 0 ? { voidEvidence } : {};
}

export interface UnexplainedReport {
	refundedMinor: number;
	voidedMinor: number;
	reason: string;
}

// The requirement only rises. One beyond the order's amount or exact integer range is stored capped,
// with `exceedsCeiling`. A rise mints a new generation, so a pass planned before can never clear it.
export function raiseUnexplained(
	ledger: Ledger,
	booked: { refunded: number; voided: number },
	report: UnexplainedReport,
	now: Date,
	generation: string,
	ceiling = Number.POSITIVE_INFINITY,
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

export type LedgerFact =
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

// Two or more distinct keys set the key to `null` and keep every key with its strength.
export function mergeIdentity(a: Identity, b: Identity): Identity {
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

// Two different commands reported for one operation are a dispute (`null`), whichever arrived first.
export function mergeRequest(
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
			const observed = fact.keyObserved === true && fact.requestKey !== undefined;
			const identity: Identity = {
				...(fact.requestKey !== undefined ? { requestKey: fact.requestKey } : {}),
				...(fact.reference !== undefined ? { reference: fact.reference } : {}),
				...(observed ? { keyObserved: true as const } : {}),
			};
			if (fact.state === "succeeded")
				current.succeeded = mergeEvidence(current.succeeded, fact.amountMinor, identity);
			else if (fact.state === "failed")
				current.failed = canonicalReports([
					...(current.failed ?? []),
					{
						amountMinor: fact.amountMinor,
						...(fact.requestKey !== undefined ? { requestKey: fact.requestKey } : {}),
						...(fact.reference !== undefined ? { reference: fact.reference } : {}),
						...(observed ? { keyObserved: true as const } : {}),
					},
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
	// Still reserved: nothing proved the rest failed (P-E).
	remainderMinor: number;
	releasedMinor: number;
	identity: Identity;
}

export function requestIdentity(request: RefundRequest | null | undefined): Identity {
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

// The provider evidence under the refund's money state. Disputed: the floor is settled and the claim
// above any decided part is reserved. Decided: the rest of the decided claim is released.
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

// A claim above the decided one is only reserved, never released by a failure report here.
function resolvedView(
	entry: RefundEntry,
	floor: number,
	claimMinor: number,
	resolved: number,
): RefundView {
	const evidence = evidenceView(entry);
	const uncovered = Math.max(0, claimMinor - Math.max(resolved, floor));
	const releasedMinor = Math.max(0, claimMinor - floor - uncovered);
	const identity = evidence.identity;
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
	const settled = view.state === "succeeded" ? view.amountMinor : 0;
	if (settled >= floor) return view;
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

// The stored shape of an ordinary refund stays its evidence alone.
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

// Lets the guarded write tell whether newer state arrived after the read was planned.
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
		plan.set(entry.id, plannedRefund(entry));
	}
	return plan;
}

function plannedRefund(entry: RefundEntry): PlannedRefund {
	const view = refundView(entry);
	const state = entry.money;
	return {
		state: view.state,
		settledMinor: settledMinor(view),
		claimMinor: view.requestedMinor,
		...(state ? { generation: state.generation } : {}),
		...(state?.disputed ? { disputed: true as const } : {}),
		...(state?.acknowledged ? { acknowledgedMinor: state.acknowledged.amountMinor } : {}),
	};
}

// A cumulative refund ID that grew past its acknowledgement is expected again.
export function expectedOfRead(planned: PlannedRefund): boolean {
	return planned.settledMinor > (planned.acknowledgedMinor ?? 0);
}

export function acknowledgementCovers(entry: RefundEntry): boolean {
	const acknowledged = entry.money?.acknowledged;
	if (!acknowledged) return false;
	return settledMinor(refundView(entry)) <= acknowledged.amountMinor;
}

// A refund booked after the read started is never expected of it, and one that grew since is expected
// only at the planned amount.
export interface ShownRefunds {
	refunds: ReadonlyArray<{ id: string; state: PaymentRefundState; amountMinor: number }>;
	refundedMinor: number;
	planned: RefundPlan;
	providerOrderId: string;
	// Only a whole pass marks an omission or drops a standing unshown hold.
	whole?: true;
}

export interface UnshownReport {
	refundIds: string[];
	shortfallMinor: number;
}

// A read that still shows the planned amount pending is lagging, not short. An empty report means
// every expected refund was shown.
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
		if (!expectedOfRead(planned) || acknowledged.has(id)) continue;
		const entry = Object.values(ledger.entries).find(
			(candidate): candidate is RefundEntry => candidate.kind === "refunded" && candidate.id === id,
		);
		// An operator acknowledged it since the read was planned, at least at the planned amount.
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

export function evidenceView(entry: RefundEntry, partial?: RefundMoneyDecision): RefundView {
	const { open, succeeded, failed } = entry;
	const live = open || succeeded;
	// A failure report never raises what was asked for, so a failure larger than the open refund is not
	// evidence about it.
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
	// The operator's word releases the rest only while the recorded success is exactly what they verified
	// (P6), and only up to the request the decision covered.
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

// Completed commands whose reference attribution is no longer unique (`unproven`) are reserved again.
export function claimedRefundMinor(journal: readonly JournalEntry[]): number {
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
	// Stays booked, but is not refundable while the dispute stands.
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

// Open refunds no operator decision can release today: only the provider's settlement or failure
// moves that money.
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
		// A reversal releases whatever was never captured. It implies the payment was authorised, so this does
		// not wait for an authorised status report, which may arrive late or never.
		canceled: reversed ? Math.max(0, order.amountMinor - captured) : 0,
		claimed,
		voidRequested,
		voidShares,
		reversed,
	};
}

// A reversal booked from a `voided` status alone books whatever remains, so counting it would put the
// requirement out of reach.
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

export function isProviderStatus(status: string): boolean {
	return PROVIDER_STATUSES.has(status);
}

// Precedence: a reversal, then a durable `closed`, then refunds, then captures, then the provider's
// latest status.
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
	return ledger.status ?? (isProviderStatus(order.status) ? order.status : "new");
}

// Capture and refund follow-ups carry the cumulative total, which only grows. `voided` follow-ups carry
// a sequence number, since the void total can fall. Segments are percent-encoded, so no IDs collide.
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
