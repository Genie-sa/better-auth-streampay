import {
	isDefinitiveRejection,
	isIdentityRefusal,
	PaymentPluginError,
	PaymentProviderError,
	refundNotFound,
} from "../../core/errors";
import { isOneOf } from "../../core/guards";
import type { IncompleteNote } from "../../core/incomplete";
import type {
	PaymentProvider,
	PaymentWebhookTarget,
	ProviderCapabilities,
	ProviderContext,
	ProviderDisplay,
	ProviderFetch,
	WebhookRequest,
} from "../../core/provider";
import type {
	PaymentCheckoutInput,
	PaymentCheckoutLookupFilter,
	PaymentCheckoutResult,
	PaymentMoneyOperation,
	PaymentOrderState,
	PaymentRefundArgs,
	PaymentRefundLookup,
	PaymentRefundLookupRequest,
	PaymentRefundResult,
	PaymentVerifyWebhookResult,
	PaymentWebhookEvent,
} from "../../core/types";
import { type SleepFn, scrubDiagnosticText } from "../http";
import {
	assertTapRequestPrecision,
	assertTapUrl,
	type FromTapChargeOptions,
	fromTapCharge,
	fromTapRefund,
	minorToTapAmount,
	normalizeTapStatus,
	parseTapRequestMoney,
	TAP_CURRENCIES,
	TAP_DEFAULT_SOURCE_ID,
	TAP_METHOD_SOURCES,
	TAP_MINIMUM_AMOUNT_MINOR,
	TAP_PROVIDER_ID,
	TAP_REFUND_DECIMALS,
	TAP_REFUND_METHOD_REFUSAL_CODES,
	TAP_SUPPORTED_METHODS,
	TAP_UNSUPPORTED_DEFAULT_SOURCES,
	type TapCurrency,
	type TapSourceMethod,
	tapAmountToMinor,
	tapCreatedAt,
	tapCredibleEntry,
	tapEmbeddedRefundConflict,
	tapEmbeddedRefundContradiction,
	tapEntryKeysAgree,
	tapMethodOfSource,
	tapRefundIdPreview,
	tapRefundRaw,
	tapRefundState,
	tapRequestedExpiryMinutes,
	tapResponseText,
	tapSourceCurrencies,
	tapTokenMethod,
	toTapCanonicalEvents,
	toTapChargeRequest,
} from "./adapter";
import { isLoopbackUrl, TAP_DUPLICATE_REQUEST_CODE, TapClient } from "./client";
import type { TapCharge, TapEmbeddedRefund, TapRefund } from "./types";
import {
	errors,
	isTapNativeId,
	reportedTapMerchant,
	tapObjectFromId,
	tapSignedObject,
	tapWebhookProjection,
	verifyTapWebhook,
} from "./webhook";

export interface TapOptions {
	/** `sk_test_…` or `sk_live_…`. Also the HMAC key for webhook `hashstring` verification. */
	secretKey: string;
	/** Sub-merchant / entity ID, for businesses with several Tap merchants on one key. */
	merchantId?: string;
	/** Absolute https origin of the API. Plain http is accepted only for localhost test doubles. */
	baseUrl?: string;
	fetch?: ProviderFetch;
	timeoutMs?: number;
	display?: Partial<ProviderDisplay>;
	/** Source used when a checkout does not restrict methods. Defaults to `src_all`. */
	defaultSourceId?: string;
	/** Currencies enabled on the merchant account. Default: every currency in `TAP_CURRENCIES`. */
	currencies?: readonly TapCurrency[];
	/** Methods enabled on the merchant account. Default: every method in `TAP_SUPPORTED_METHODS`. */
	methods?: readonly TapSourceMethod[];
}

interface TapProviderSeams {
	sleep?: SleepFn;
	now?: () => Date;
}

export interface TapProvider extends PaymentProvider<"tap"> {
	/** The low-level client, for operations the provider contract does not cover. */
	readonly client: TapClient;
	/** From the secret key's prefix. */
	readonly mode: "test" | "live";
	fetchRefund(
		providerOrderId: string,
		refundId: string,
		ctx: ProviderContext,
	): Promise<PaymentMoneyOperation>;
	findRefund(
		providerOrderId: string,
		request: PaymentRefundLookupRequest,
		ctx: ProviderContext,
	): Promise<PaymentRefundLookup>;
	findCheckoutsByReference(
		orderReferenceId: string,
		ctx: ProviderContext,
		filter?: PaymentCheckoutLookupFilter,
	): Promise<PaymentOrderState[]>;
	resolveWebhookTarget(
		payload: Record<string, unknown>,
		ctx: ProviderContext,
	): Promise<PaymentWebhookTarget | null>;
}

const DEFAULT_DISPLAY: ProviderDisplay = {
	displayName: "Tap",
	tagline: "Cards, mada, Apple Pay and local GCC methods",
};

/** Default `reason` for refunds. Tap requires one (1156) and suggests this value. */
export const TAP_DEFAULT_REFUND_REASON = "requested_by_customer";
const MAX_REFUND_REASON_LENGTH = 249;
/** Longer `reference.merchant` values fail with an opaque 9999 (sandbox-verified). */
export const TAP_MAX_MERCHANT_REFUND_ID_LENGTH = 50;
/** How long `reference.idempotent` replays the original charge or refund. */
export const TAP_REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_REFUND_READS = 25;
const UNCORROBORATED_UNREAD =
	"a new listed refund the charge does not show was not read: the read budget ran out";
const UNCORROBORATED_REFUSED =
	"a new listed refund the charge does not show was not confirmed by its own read";
const UNIDENTIFIED_OPPOSED =
	"its listed copies show opposite final states, and no entry of the charge, earlier booking or own read identifies it: the claimed success is held as unexplained money";
const UNSHOWN_OPPOSED =
	"its copies in this pass show opposite final states, the charge read last does not show it, and no own read books it: the claimed success is held as unexplained money";
const UNSHOWN_SUCCESS =
	"an earlier read of the charge showed it succeeded, the charge read last and the list do not show it, and no own read books it: the success is held as unexplained money";
const OUTGROWN_SUCCESS =
	"an earlier read of the charge showed it succeeded with more money than the charge read last, the list and its own read show: its copies contradict each other";
/** Tap's largest list page. */
const LIST_PAGE_SIZE = 50;
// Tap's cursor restarts at the newest refund, so a longer history is read to this bound each call.
const MAX_REFUND_LIST_PAGES = 20;
// A checkout search reads every page of its period or fails as incomplete.
const MAX_CHARGE_LIST_PAGES = 10;
/** Tap lists at most 31 days at a time (1174); the reporting guide says 30, which is used. */
const CHARGE_LIST_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// Clock skew and in-flight slack; Tap's sandbox accepts a future `to`.
const CHARGE_SEARCH_SKEW_MS = 60 * 60 * 1000;

/** The `period.date` range of a checkout search, anchored on the first create request. */
export function chargeSearchPeriod(
	firstRequestedAt: string | undefined,
	now: number,
): { from: number; to: number } {
	const rollingTo = now + CHARGE_SEARCH_SKEW_MS;
	const rolling = { from: rollingTo - CHARGE_LIST_WINDOW_MS, to: rollingTo };
	if (firstRequestedAt === undefined) return rolling;
	const started = Date.parse(firstRequestedAt);
	if (!Number.isFinite(started) || started > now + CHARGE_SEARCH_SKEW_MS) return rolling;
	const from = started - CHARGE_SEARCH_SKEW_MS;
	const lastReplay = started + TAP_REPLAY_WINDOW_MS + CHARGE_SEARCH_SKEW_MS;
	const to = Math.min(lastReplay, Math.max(now, started) + CHARGE_SEARCH_SKEW_MS);
	return { from, to };
}

export const TAP_CAPABILITIES = {
	partialRefund: true,
	multipleRefunds: true,
	// Same-amount partial refunds succeed (sandbox-verified); 1202 is handled inside `refund`.
	manualCapture: false,
	partialCapture: false,
	void: false,
	cancelPendingCheckout: false,
	enforcesAllowedMethods: true,
	refundNotificationUrl: true,
	// `charge.refunds.refund[]` has no `reference.merchant`; only full refund objects carry it.
	operationReferences: false,
	// Tap echoes `reference.idempotent` on full refund reads (observed, not documented). A read
	// without it leaves the lookup inconclusive; merchant references attribute nothing.
	refundsCarryRequestKey: true,
	replayableCreateWindowMs: TAP_REPLAY_WINDOW_MS,
	replayableRefundWindowMs: TAP_REPLAY_WINDOW_MS,
} as const satisfies ProviderCapabilities;

export { TAP_MINIMUM_AMOUNT_MINOR };

function isClientRefusal(error: unknown): error is PaymentProviderError {
	return (
		error instanceof PaymentProviderError &&
		error.status !== undefined &&
		error.status >= 400 &&
		error.status < 500
	);
}

// Unknown-object codes: 9997 with HTTP 400 (sandbox); 1113, 1115, 1143, 1144, 1159, 1160 (docs).
const TAP_NOT_FOUND_CODES: ReadonlySet<string> = new Set([
	"9997",
	"1113",
	"1115",
	"1143",
	"1144",
	"1159",
	"1160",
]);

function isNotFound(error: unknown): boolean {
	if (!isClientRefusal(error)) return false;
	if (error.providerCode === undefined) return error.status === 404;
	return TAP_NOT_FOUND_CODES.has(error.providerCode);
}

// Tap answers an unknown refund ID with 9997 and HTTP 400, never a 404.
const TAP_REFUND_NOT_FOUND_CODES: ReadonlySet<string> = new Set(["9997", "1159", "1160"]);

function isUnknownRefund(error: unknown): boolean {
	if (!isClientRefusal(error)) return false;
	if (error.providerCode === undefined) return error.status === 404;
	return TAP_REFUND_NOT_FOUND_CODES.has(error.providerCode);
}

function rawHasMore(page: { has_more?: boolean | null | undefined }): boolean | null | undefined {
	return Object.hasOwn(page, "has_more") ? (page.has_more ?? null) : undefined;
}

function hasMorePages(page: { has_more?: boolean | null | undefined }, count: number): boolean {
	return page.has_more ?? count >= LIST_PAGE_SIZE;
}

// `starting_after` is exclusive, so a page that holds a used cursor is repeated or backward.
function repeatedCursor(
	rows: readonly { id: string }[],
	used: ReadonlySet<string>,
): string | undefined {
	return rows.find((row) => used.has(row.id))?.id;
}

function nextCursor(
	rows: readonly { id: string }[],
	used: ReadonlySet<string>,
	object: "charge" | "refund",
): { cursor: string } | { stuck: string } {
	const last = rows.at(-1)?.id;
	if (!last) return { stuck: "a page that says more follow has no rows to continue from" };
	if (!isTapNativeId(last, object)) {
		return { stuck: `the last row's ID is not a Tap ${object} ID, so it cannot be a page cursor` };
	}
	if (used.has(last)) return { stuck: `the list repeated page cursor ${last}` };
	return { cursor: last };
}

function minorOrNull(amount: number | string, currency: PaymentRefundLookupRequest["currency"]) {
	try {
		return tapAmountToMinor(amount, currency);
	} catch {
		return null;
	}
}

function isCapturedCharge(charge: TapCharge): boolean {
	return normalizeTapStatus(charge.status) === "CAPTURED" && tapSignedObject(charge) === "charge";
}

// A mismatch is never credited: the caller throws a non-rejected identity error.
function isTapObject(response: { id: string; object?: unknown }, id: string): boolean {
	return response.id === id && tapSignedObject(response) === tapObjectFromId(id);
}

function isRefundOf(refund: TapRefund, id: string, chargeId: string): boolean {
	return (
		isTapObject(refund, id) && tapObjectFromId(id) === "refund" && refund.charge_id === chargeId
	);
}

/** `unstated`: a merchant is configured and the object reports none. */
type TapOwnership = "own" | "foreign" | "unstated";

const ROTATION_MEMORY = 1000;

// Rotates known-refund reads per charge. Freshness only: no proof rests on it.
class KnownRefundRotation {
	private readonly cursors = new Map<string, string>();

	order(chargeId: string, ids: readonly string[]): string[] {
		const sorted = [...new Set(ids)].sort();
		const cursor = this.cursors.get(chargeId);
		if (cursor === undefined) return sorted;
		const start = sorted.findIndex((id) => id > cursor);
		return start <= 0 ? sorted : [...sorted.slice(start), ...sorted.slice(0, start)];
	}

	record(chargeId: string, id: string): void {
		this.cursors.delete(chargeId);
		this.cursors.set(chargeId, id);
		if (this.cursors.size > ROTATION_MEMORY) {
			const oldest = this.cursors.keys().next().value;
			if (oldest !== undefined) this.cursors.delete(oldest);
		}
	}
}

// Tap replays a reused `reference.idempotent` with the original charge whatever the new body says,
// so a mada-only request can come back with an earlier `src_all` charge.
function hostedSourceConflict(charge: TapCharge, requested: string): string | undefined {
	if (requested === TAP_DEFAULT_SOURCE_ID) return undefined;
	const tokenMethod = tapTokenMethod(charge);
	if (tokenMethod !== undefined) {
		return requested === TAP_METHOD_SOURCES[tokenMethod]
			? undefined
			: tokenMethod === "card"
				? `the page authenticates a card, but this request asked for ${requested}`
				: `the page authenticates a mada card, but this request asked for ${requested}`;
	}
	const returned = charge.source?.id?.trim();
	if (!returned?.startsWith("src_") || returned === requested) return undefined;
	return `the hosted page is for ${returned}, but this request asked for ${requested}`;
}

type DetailRead =
	| { kind: "body"; body: TapRefund; foreign?: string }
	| { kind: "failed"; reason: string; notFound: boolean };

// One read of a charge's refunds: each refund is read at most once per pass, failures included.
interface RefundPass {
	/** The charge read last: balances, the mapping and the final currency come from it alone. */
	charge: TapCharge;
	/** Every read of the charge: a key an earlier read stated stays a claim. */
	charges: TapCharge[];
	listing: RefundListing;
	reads: Map<string, DetailRead>;
	used: number;
	/** Why the search cannot vouch for every refund; any one blocks completing a command. */
	scanGaps: string[];
}

function newPass(charge: TapCharge, listing: RefundListing): RefundPass {
	return { charge, charges: [charge], listing, reads: new Map(), used: 0, scanGaps: [] };
}

function rereadInto(pass: RefundPass, charge: TapCharge): void {
	pass.charge = charge;
	if (!pass.charges.includes(charge)) pass.charges.push(charge);
}

function passEntries(pass: RefundPass): TapEmbeddedRefund[] {
	return pass.charges.flatMap((charge) => charge.refunds?.refund ?? []);
}

function scanGap(pass: RefundPass, reason: string): void {
	if (!pass.scanGaps.includes(reason)) pass.scanGaps.push(reason);
}

// Observed money is booked but completes no command; a `disputed` booking confirms no key.
function withAttribution(
	order: PaymentOrderState,
	confirmed: ReadonlyMap<string, string>,
): PaymentOrderState {
	if (order.operations === undefined) return order;
	return { ...order, operations: order.operations.map((op) => attributed(op, confirmed)) };
}

function attributed(
	operation: PaymentMoneyOperation,
	confirmed: ReadonlyMap<string, string> = new Map(),
): PaymentMoneyOperation {
	if (operation.kind !== "refunded" || operation.requestKey === undefined) return operation;
	if (confirmed.get(operation.id) === operation.requestKey && operation.disputed !== true)
		return { ...operation, requestKeyAttribution: "confirmed" };
	return { ...operation, requestKeyAttribution: "observed" };
}

// The public mappers mark every key observed; only verified boundaries call this.
function confirmedOperation(operation: PaymentMoneyOperation): PaymentMoneyOperation {
	if (operation.kind !== "refunded" || operation.requestKey === undefined) return operation;
	return { ...operation, requestKeyAttribution: "confirmed" };
}

interface FirstPage {
	rows: readonly TapRefund[];
	more: boolean;
	/** `has_more` as sent: absent and explicit null compare as different. */
	rawMore: boolean | null | undefined;
}

interface RefundListing {
	refunds: TapRefund[];
	repeat?: TapRefund[];
	gap?: IncompleteNote;
}

// A search looks for one key, so its order stays incomplete and the plugin reads it itself.
const SEARCH_ORDER_INCOMPLETE: IncompleteNote = {
	reason: "read by a refund search for one request: the order's own read confirms the rest",
	kind: "scope",
};

// A create response embeds the charge's refunds, but not those only the refund list shows.
const CREATE_ORDER_INCOMPLETE: IncompleteNote = {
	reason:
		"read from the checkout's create response: refunds only the refund list shows are not in it",
	kind: "scope",
};

// The state comes from the order's choice among every checked copy; all else stays `operation`'s.
function withSelectedState(
	operation: PaymentMoneyOperation,
	order: PaymentOrderState | undefined,
): PaymentMoneyOperation {
	const booked = bookedRefund(operation.id, order);
	if (booked === undefined) return operation;
	const state = booked.state ?? "succeeded";
	return (operation.state ?? "succeeded") === state ? operation : { ...operation, state };
}

function bookedRefund(
	id: string,
	order: PaymentOrderState | undefined,
): PaymentMoneyOperation | undefined {
	return order?.operations?.find(
		(candidate) => candidate.kind === "refunded" && candidate.id === id,
	);
}

type SourcedCopy =
	| { copy: TapRefund; source: "list" }
	| { copy: TapEmbeddedRefund; source: "entry" };

function listedOf(copies: readonly SourcedCopy[]): TapRefund[] {
	return copies.flatMap((entry) => (entry.source === "list" ? [entry.copy] : []));
}

function entriesOf(copies: readonly SourcedCopy[]): TapEmbeddedRefund[] {
	return copies.flatMap((entry) => (entry.source === "entry" ? [entry.copy] : []));
}

// Key attribution: every copy that states a key is collected (`keyStatements`), then one pure
// function decides each key (`decideKey`). No path filters copies on its own.
type KeySource =
	| "list"
	| "list-repeat"
	| "charge-entry"
	| "foreign-row"
	| "detail"
	| "rejected-detail";

interface KeyStatement {
	readonly id: string;
	readonly key: string;
	readonly source: KeySource;
	readonly usable: boolean;
	readonly why?: string;
}

type KeyDecision =
	| { readonly kind: "none" }
	| { readonly kind: "owner"; readonly id: string }
	| { readonly kind: "contested"; readonly ids: readonly string[] }
	| { readonly kind: "unresolved"; readonly ids: readonly string[]; readonly claimant?: string };

const UNREADABLE_CLAIMANT = "(a copy whose ID is not a Tap refund ID)";

function statedKey(copy: TapRefund | TapEmbeddedRefund): string | undefined {
	const reference = copy.reference;
	if (typeof reference !== "object" || reference === null) return undefined;
	const key = (reference as { idempotent?: unknown }).idempotent;
	if (typeof key !== "string" || key.trim() === "") return undefined;
	return key.trim();
}

// A copy that states a key makes its refund a claimant. Two usable claimants contest the key; a
// doubtful one leaves it unresolved; only a single sound claimant owns it.
function decideKey(statements: readonly KeyStatement[], key: string): KeyDecision {
	const stating = statements.filter((statement) => statement.key === key);
	const ids = [...new Set(stating.map((statement) => statement.id))].sort();
	const [only] = ids;
	if (only === undefined) return { kind: "none" };
	const usable = ids.filter((id) => stating.some((s) => s.id === id && s.usable));
	const doubtful = ids.filter(
		(id) =>
			id === UNREADABLE_CLAIMANT ||
			!usable.includes(id) ||
			stating.some((s) => s.id === id && !s.usable) ||
			statements.some((s) => s.id === id && s.key !== key),
	);
	if (usable.length > 1) return { kind: "contested", ids };
	if (doubtful.length > 0) {
		const claimant = usable.find((id) => !doubtful.includes(id));
		return { kind: "unresolved", ids: doubtful, ...(claimant ? { claimant } : {}) };
	}
	return { kind: "owner", id: only };
}

function contestedReason(ids: readonly string[]): string {
	const named = ids.filter((id) => id !== UNREADABLE_CLAIMANT);
	const unnamed = ids.length - named.length;
	const who = [...named, ...(unnamed > 0 ? ["a copy whose ID is not a Tap refund ID"] : [])];
	return `${ids.length} refunds (${who.join(", ")}) carry this request's key: each has a copy that states it`;
}

function doubts(statements: readonly KeyStatement[], key: string, id: string): string[] {
	const phrases = new Set<string>();
	for (const statement of statements) {
		if (statement.id !== id) continue;
		if (statement.key !== key) phrases.add("another of its copies states a different key");
		else if (!statement.usable && statement.why) phrases.add(statement.why);
	}
	if (phrases.size === 0) phrases.add("no copy of it that this charge can use states it");
	return [...phrases];
}

function unresolvedReason(
	decision: Extract<KeyDecision, { kind: "unresolved" }>,
	statements: readonly KeyStatement[],
	key: string,
): string {
	const lead =
		decision.claimant === undefined
			? "no refund can own this request's key:"
			: `${decision.claimant} carries this request's key, but`;
	const parts = decision.ids.map((id) => {
		const name = id === UNREADABLE_CLAIMANT ? "a copy whose ID is not a Tap refund ID" : id;
		return `${name} states it too (${doubts(statements, key, id).join("; ")})`;
	});
	return `${lead} ${parts.join(", and ")}`;
}

function decisionReason(
	decision: KeyDecision,
	statements: readonly KeyStatement[],
	key: string,
): string | undefined {
	switch (decision.kind) {
		case "owner":
			return undefined;
		case "none":
			return UNMATCHED_REASON;
		case "contested":
			return contestedReason(decision.ids);
		case "unresolved":
			return unresolvedReason(decision, statements, key);
	}
}

// Only the state may differ from the order's booking; anything else is inconclusive.
function keyedConflict(
	operation: PaymentMoneyOperation,
	order: PaymentOrderState | undefined,
): string | undefined {
	if (order === undefined)
		return `refund ${operation.id} carries this request's key, but the order the search read could not be mapped, so the refund's state across its copies cannot be checked`;
	if (order.totalAmount.currency !== operation.currency)
		return `refund ${operation.id} carries this request's key in ${operation.currency}, but the order read last is in ${order.totalAmount.currency}`;
	const booked = bookedRefund(operation.id, order);
	if (booked === undefined)
		return `refund ${operation.id} carries this request's key, but the order read last does not book it`;
	if (booked.disputed === true)
		return `refund ${operation.id} carries this request's key, but its copies show opposite final states`;
	// Equal minor units in two currencies are not one amount.
	if (booked.currency !== operation.currency)
		return `refund ${operation.id} carries this request's key, but the order's copies of it show another currency`;
	if (booked.amountMinor !== operation.amountMinor)
		return `refund ${operation.id} carries this request's key, but the order's copies of it show another amount`;
	if (operation.requestKey !== undefined && booked.requestKey !== operation.requestKey)
		return `refund ${operation.id} carries this request's key, but the order's copies of it dispute the key`;
	// One command cannot have two outcomes, so another refund with the same key makes neither one.
	const key = operation.requestKey;
	const others =
		key === undefined
			? []
			: (order?.operations ?? []).filter(
					(other) =>
						other.kind === "refunded" && other.id !== operation.id && other.requestKey === key,
				);
	if (others.length > 0)
		return `refunds ${[operation.id, ...others.map((other) => other.id)].join(", ")} carry this request's key`;
	return undefined;
}

function movedForward(
	earlier: TapRefund | TapEmbeddedRefund,
	later: TapRefund | TapEmbeddedRefund,
	currency: PaymentRefundLookupRequest["currency"],
): boolean {
	const before = tapRefundState(earlier.status);
	const after = tapRefundState(later.status);
	return (
		(before === "pending" || before === "unknown") &&
		(after === "succeeded" || after === "failed") &&
		minorOrNull(earlier.amount, currency) === minorOrNull(later.amount, currency)
	);
}

function isTerminalRefundState(state: string): boolean {
	return state === "succeeded" || state === "failed";
}

// States only move forward, so a final copy outranks pending ones; split finals settle nothing.
function settledCopy<T extends { status: string }>(copies: readonly T[]): T | undefined {
	const final = copies.filter((copy) => isTerminalRefundState(tapRefundState(copy.status)));
	const [first] = final;
	if (first === undefined) return undefined;
	const state = tapRefundState(first.status);
	return final.every((copy) => tapRefundState(copy.status) === state) ? first : undefined;
}

// No copy outranks another: a later failure does not cancel an observed success, or vice versa.
function oppositeFinals(
	copies: ReadonlyArray<TapRefund | TapEmbeddedRefund>,
	currency: PaymentRefundLookupRequest["currency"],
): { copy: TapRefund | TapEmbeddedRefund; minor: number } | undefined {
	if (!copies.some((copy) => tapRefundState(copy.status) === "failed")) return undefined;
	let claimed: { copy: TapRefund | TapEmbeddedRefund; minor: number } | undefined;
	for (const copy of copies) {
		if (tapRefundState(copy.status) !== "succeeded") continue;
		const minor = minorOrNull(copy.amount, currency);
		if (minor === null) continue;
		if (claimed === undefined || minor > claimed.minor) claimed = { copy, minor };
	}
	return claimed;
}

function largestSuccess(
	copies: ReadonlyArray<TapRefund | TapEmbeddedRefund>,
	currency: PaymentRefundLookupRequest["currency"],
): number | undefined {
	let largest: number | undefined;
	for (const copy of copies) {
		if (tapRefundState(copy.status) !== "succeeded") continue;
		const minor = minorOrNull(copy.amount, currency);
		if (minor !== null && (largest === undefined || minor > largest)) largest = minor;
	}
	return largest;
}

function opposedBody(body: TapRefund, claimed: { copy: { amount: number | string } }): TapRefund {
	return { ...body, status: "PENDING", amount: claimed.copy.amount };
}

// Copies that disagree on keys keep none: the reservation answers no command on a disputed key.
function claimedBody(
	rows: readonly TapRefund[],
	claimed: { copy: TapRefund | TapEmbeddedRefund; minor: number },
	entries: readonly TapEmbeddedRefund[] = [],
): TapRefund {
	const own = rows.find((row) => row === claimed.copy) ?? rows[0];
	if (own === undefined) throw new Error("tap: a claimed success needs a listed copy");
	const body = opposedBody(own, claimed);
	return keysAgree(rows) && entries.every((entry) => tapEntryKeysAgree(entry, body))
		? body
		: withoutKeys(body);
}

function stateOnlyCopy(
	rows: readonly TapRefund[],
	currency: PaymentRefundLookupRequest["currency"],
	entries?: readonly TapEmbeddedRefund[],
	credible?: { rows: readonly TapRefund[]; entries: readonly TapEmbeddedRefund[] },
	withMerchant = false,
): { body: TapRefund; opposedMinor?: number } | undefined {
	const [first] = rows;
	if (first === undefined) return undefined;
	// Opposite finals among credible copies reserve the largest success, whatever else differs.
	if (credible !== undefined) {
		const claim = oppositeFinals([...credible.rows, ...credible.entries], currency);
		if (claim !== undefined)
			return {
				body: claimedBody(credible.rows, claim, credible.entries),
				opposedMinor: claim.minor,
			};
	}
	const stateless = (row: TapRefund) =>
		refundCopySignature({ ...row, status: "" }, currency, withMerchant);
	const signature = stateless(first);
	if (!rows.every((row) => stateless(row) === signature)) return undefined;
	const listedMinor = minorOrNull(first.amount, currency);
	if (entries?.some((entry) => minorOrNull(entry.amount, currency) !== listedMinor))
		return undefined;
	const opposed = oppositeFinals([...rows, ...(entries ?? [])], currency);
	if (opposed !== undefined) {
		const body = opposedBody(first, opposed);
		return {
			body: (entries ?? []).every((entry) => tapEntryKeysAgree(entry, body))
				? body
				: withoutKeys(body),
			opposedMinor: opposed.minor,
		};
	}
	if (entries !== undefined) return undefined;
	const settled = settledCopy(rows);
	return settled === undefined ? undefined : { body: settled };
}

// The refund list and the charge's entries both lag a new refund, so finding nothing proves
// nothing. Replaying the same `reference.idempotent` within 24 hours settles it.
const UNMATCHED_REASON =
	"no refund carries this request's key yet, and Tap's refund lists can lag a new refund";

function refundCopySignature(
	refund: TapRefund,
	currency: PaymentRefundLookupRequest["currency"],
	withMerchant = false,
) {
	return JSON.stringify([
		refund.object ?? null,
		refund.live_mode ?? null,
		refund.charge_id,
		refund.currency,
		minorOrNull(refund.amount, currency),
		normalizeTapStatus(refund.status),
		refund.reference?.idempotent?.trim() ?? null,
		refund.reference?.merchant?.trim() ?? null,
		...(withMerchant ? [reportedTapMerchant(refund) ?? null] : []),
	]);
}

function keysAgree(rows: ReadonlyArray<Pick<TapRefund, "reference">>): boolean {
	const keys = (row: Pick<TapRefund, "reference">) =>
		JSON.stringify([
			row.reference?.idempotent?.trim() ?? null,
			row.reference?.merchant?.trim() ?? null,
		]);
	const [first] = rows;
	return first === undefined || rows.every((row) => keys(row) === keys(first));
}

function withoutKeys(body: TapRefund): TapRefund {
	const { reference: _disputed, ...rest } = body;
	return rest;
}

interface ResolvedOptions {
	secretKey: string;
	defaultSourceId: string;
	currencies: readonly TapCurrency[];
	methods: readonly TapSourceMethod[];
}

function scopedList<T extends string>(
	value: readonly T[] | undefined,
	allowed: readonly T[],
	name: string,
): readonly T[] {
	const list = value ?? allowed;
	const valid =
		Array.isArray(list) &&
		list.length > 0 &&
		list.every((item) => isOneOf(item, allowed)) &&
		new Set(list).size === list.length;
	if (!valid)
		throw errors.notConfigured(`\`${name}\` must be distinct values from ${allowed.join(", ")}`);
	return [...list];
}

function resolveOptions(options: TapOptions): ResolvedOptions {
	if (typeof options !== "object" || options === null)
		throw errors.notConfigured("options are required");
	const secretKey = typeof options.secretKey === "string" ? options.secretKey.trim() : "";
	const defaultSourceId = options.defaultSourceId?.trim() || TAP_DEFAULT_SOURCE_ID;
	if (!/^src_[A-Za-z0-9_.]+$/.test(defaultSourceId)) {
		throw errors.notConfigured(
			"`defaultSourceId` must be a Tap source such as `src_all` or `src_card`",
		);
	}
	const unsupported = Object.entries(TAP_UNSUPPORTED_DEFAULT_SOURCES).find(
		([source]) => source.toLowerCase() === defaultSourceId.toLowerCase(),
	);
	if (unsupported !== undefined) {
		throw errors.notConfigured(
			`\`defaultSourceId\` ${defaultSourceId} cannot back a hosted checkout: ${unsupported[1]}`,
		);
	}
	const currencies = scopedList(options.currencies, TAP_CURRENCIES, "currencies");
	const methods = scopedList(options.methods, TAP_SUPPORTED_METHODS, "methods");
	const defaultMethod = tapMethodOfSource(defaultSourceId);
	if (defaultMethod !== undefined && !methods.includes(defaultMethod)) {
		throw errors.notConfigured(
			`\`defaultSourceId\` shows ${defaultMethod}, which \`methods\` leaves out`,
		);
	}
	assertDefaultSourceCurrencies(defaultSourceId, currencies);
	return { secretKey, defaultSourceId, currencies, methods };
}

function assertDefaultSourceCurrencies(source: string, currencies: readonly TapCurrency[]): void {
	const accepted = tapSourceCurrencies(source);
	if (accepted === undefined) return;
	if (!currencies.some((currency) => accepted.includes(currency))) {
		const method = tapMethodOfSource(source);
		throw errors.notConfigured(
			`\`defaultSourceId\` ${source}${method ? ` (${method})` : ""} takes ${accepted.join(", ")}, none of the configured \`currencies\``,
		);
	}
}

export function createTapProvider(options: TapOptions, seams: TapProviderSeams = {}): TapProvider {
	const { secretKey, defaultSourceId, currencies, methods } = resolveOptions(options);
	const client = new TapClient({
		secretKey,
		baseUrl: options.baseUrl,
		fetch: options.fetch,
		timeoutMs: options.timeoutMs,
		sleep: seams.sleep,
	});
	const display: ProviderDisplay = { ...DEFAULT_DISPLAY, ...options.display };
	const expectedMerchant = options.merchantId?.trim() || undefined;
	const owned = expectedMerchant !== undefined;
	const ownership = (value: { [key: string]: unknown }): TapOwnership => {
		if (expectedMerchant === undefined) return "own";
		const reported = reportedTapMerchant(value);
		if (reported === undefined) return "unstated";
		return reported === expectedMerchant ? "own" : "foreign";
	};
	// Discovery and the refund search share this test, so no path counts a row another ignores.
	const credibleRowOf = (charge: TapCharge, row: TapRefund): boolean =>
		tapSignedObject(row) === "refund" &&
		row.charge_id === charge.id &&
		row.currency === charge.currency &&
		ownership(row) !== "foreign";
	const credibleEntryOf = (charge: TapCharge, entry: TapEmbeddedRefund): boolean =>
		tapCredibleEntry(entry, charge, client.liveMode, expectedMerchant);
	const rowDoubt = (charge: TapCharge, row: TapRefund): string | undefined => {
		if (row.charge_id !== charge.id) return "a list row that names another charge";
		if (!isTapNativeId(row.id, "refund")) return "a list row whose ID is not a Tap refund ID";
		if (tapSignedObject(row) !== "refund") return "a list row whose object contradicts its ID";
		if (row.currency !== charge.currency) return "a list row in another currency";
		if (ownership(row) === "foreign") return "a list row that reports another merchant";
		return undefined;
	};
	const entryDoubt = (charge: TapCharge, entry: TapEmbeddedRefund): string | undefined => {
		if (!isTapNativeId(entry.id, "refund")) return "a charge entry whose ID is not a Tap refund ID";
		const conflict =
			tapEmbeddedRefundConflict(entry, charge, client.liveMode) ??
			tapEmbeddedRefundContradiction(entry, charge.currency) ??
			(ownership(entry) === "foreign" ? "it reports another merchant" : undefined);
		return conflict === undefined ? undefined : `a charge entry that is not credible (${conflict})`;
	};
	const detailDoubt = (
		charge: TapCharge,
		read: Extract<DetailRead, { kind: "body" }>,
	): string | undefined => {
		if (read.foreign !== undefined) return `its own read, which ${read.foreign}`;
		if (read.body.currency !== charge.currency) return "its own read, which is in another currency";
		return undefined;
	};
	// Collected before anything is decided, so every path sees the same statements.
	const keyStatements = (pass: RefundPass): KeyStatement[] => {
		const { charge, listing } = pass;
		const statements: KeyStatement[] = [];
		const add = (id: string, key: string, source: KeySource, why: string | undefined) =>
			statements.push({ id, key, source, usable: why === undefined, ...(why ? { why } : {}) });
		const idOf = (id: string) => (isTapNativeId(id, "refund") ? id : UNREADABLE_CLAIMANT);
		const rows: Array<[TapRefund, KeySource]> = [
			...listing.refunds.map((row): [TapRefund, KeySource] => [row, "list"]),
			...(listing.repeat ?? []).map((row): [TapRefund, KeySource] => [row, "list-repeat"]),
		];
		for (const [row, source] of rows) {
			const key = statedKey(row);
			if (key === undefined) continue;
			add(
				idOf(row.id),
				key,
				row.charge_id === charge.id ? source : "foreign-row",
				rowDoubt(charge, row),
			);
		}
		for (const entry of passEntries(pass)) {
			const key = statedKey(entry);
			if (key !== undefined) add(idOf(entry.id), key, "charge-entry", entryDoubt(charge, entry));
		}
		for (const [id, read] of pass.reads) {
			if (read.kind !== "body") continue;
			const key = statedKey(read.body);
			if (key === undefined) continue;
			const why = detailDoubt(charge, read);
			add(id, key, why === undefined ? "detail" : "rejected-detail", why);
		}
		return statements;
	};
	// States may differ (they only move forward); everything a booking's identity rests on may not.
	const copyContradiction = (pass: RefundPass, id: string): string | undefined => {
		const { charge, listing } = pass;
		const currency = charge.currency as PaymentRefundLookupRequest["currency"];
		const amounts = new Set<number>();
		const note = (amount: number | string) => {
			const minor = minorOrNull(amount, currency);
			if (minor !== null) amounts.add(minor);
		};
		for (const row of [...listing.refunds, ...(listing.repeat ?? [])]) {
			if (row.id !== id) continue;
			const doubt = rowDoubt(charge, row);
			if (doubt !== undefined) return `its copies disagree: ${doubt}`;
			note(row.amount);
		}
		for (const entry of passEntries(pass)) {
			if (entry.id !== id) continue;
			const doubt = entryDoubt(charge, entry);
			if (doubt !== undefined) return `its copies disagree: ${doubt}`;
			note(entry.amount);
		}
		const read = pass.reads.get(id);
		if (read?.kind === "body") {
			const doubt = detailDoubt(charge, read);
			if (doubt !== undefined) return `its copies disagree: ${doubt}`;
			if (statedKey(read.body) === undefined)
				return read.body.reference?.merchant?.trim()
					? "reading it shows only the merchant reference"
					: "its own read states no request key";
			note(read.body.amount);
		}
		return amounts.size > 1 ? "its copies show different amounts" : undefined;
	};
	// The lookup, a lost create's recovery and `applyKeyDecisions` all use this one verdict.
	const completionVerdict = (
		pass: RefundPass,
		request: PaymentRefundLookupRequest,
	): { ok: true; id: string; detail: TapRefund } | { ok: false; reason: string } => {
		const statements = keyStatements(pass);
		const key = request.idempotencyKey;
		const decision = decideKey(statements, key);
		if (decision.kind !== "owner") {
			const reason = decisionReason(decision, statements, key) ?? UNMATCHED_REASON;
			return {
				ok: false,
				reason: decision.kind === "contested" ? reason : [reason, ...pass.scanGaps].join("; "),
			};
		}
		const { id } = decision;
		if (pass.scanGaps.length > 0)
			return {
				ok: false,
				reason: [
					`${id} carries this request's key, but not every visible refund could be examined`,
					...pass.scanGaps,
				].join("; "),
			};
		if (request.currency !== pass.charge.currency)
			return {
				ok: false,
				reason: `${id} carries this request's key, but the request is in ${request.currency} while the charge is in ${pass.charge.currency}`,
			};
		const contradiction = copyContradiction(pass, id);
		if (contradiction !== undefined)
			return { ok: false, reason: `${id} carries this request's key, but ${contradiction}` };
		const read = pass.reads.get(id);
		if (read === undefined)
			return {
				ok: false,
				reason: `${id} carries this request's key, but it was not confirmed by its own read${pass.used >= MAX_REFUND_READS ? `: confirming it would exceed the read cap of ${MAX_REFUND_READS}` : ""}`,
			};
		if (read.kind === "failed")
			return {
				ok: false,
				reason: `${id} carries this request's key, but reading ${id} failed: ${read.reason}`,
			};
		const detail = read.body;
		if (statedKey(detail) !== key)
			return {
				ok: false,
				reason: `${id} was selected for this request's key, but reading it shows another key`,
			};
		if (
			detail.currency !== request.currency ||
			minorOrNull(detail.amount, request.currency) !== request.amountMinor
		)
			return {
				ok: false,
				reason: `refund ${id} carries this request's key but another amount or currency`,
			};
		return { ok: true, id, detail };
	};
	const positiveIdentity = (pass: RefundPass, id: string, key: string): boolean => {
		const decision = decideKey(keyStatements(pass), key);
		if (decision.kind !== "owner" || decision.id !== id) return false;
		if (pass.scanGaps.length > 0 || copyContradiction(pass, id) !== undefined) return false;
		const read = pass.reads.get(id);
		if (read?.kind !== "body" || detailDoubt(pass.charge, read) !== undefined) return false;
		return statedKey(read.body) === key;
	};
	// A plain refresh reads no refund when indexes agree: it books money but confirms no key.
	const confirmedKeys = (
		pass: RefundPass,
		bodies: readonly TapRefund[],
		request?: PaymentRefundLookupRequest,
	): Map<string, string> => {
		const confirmed = new Map<string, string>();
		for (const body of bodies) {
			const key = statedKey(body);
			if (key === undefined || !isTapNativeId(body.id, "refund")) continue;
			if (request !== undefined && key === request.idempotencyKey) {
				const verdict = completionVerdict(pass, request);
				if (verdict.ok && verdict.id === body.id) confirmed.set(body.id, key);
			} else if (positiveIdentity(pass, body.id, key)) confirmed.set(body.id, key);
		}
		return confirmed;
	};
	// Runs on every path that books bodies, before any order or evidence is built.
	const applyKeyDecisions = (
		pass: RefundPass,
		bodies: ReadonlyArray<Map<string, TapRefund>>,
		request?: PaymentRefundLookupRequest,
	): IncompleteNote[] => {
		const statements = keyStatements(pass);
		const keys = new Set<string>();
		for (const map of bodies)
			for (const body of map.values()) {
				const key = statedKey(body);
				if (key !== undefined) keys.add(key);
			}
		const notes: IncompleteNote[] = [];
		for (const key of keys) {
			const decision = decideKey(statements, key);
			let keep: string | undefined;
			let why = decisionReason(decision, statements, key);
			if (request !== undefined && key === request.idempotencyKey) {
				const verdict = completionVerdict(pass, request);
				if (verdict.ok) keep = verdict.id;
				else why = verdict.reason;
			} else if (decision.kind === "owner") {
				const contradiction = copyContradiction(pass, decision.id);
				if (contradiction === undefined) keep = decision.id;
				else why = `${decision.id} carries the key, but ${contradiction}`;
			}
			const stripped: string[] = [];
			for (const map of bodies)
				for (const [id, body] of map)
					if (id !== keep && statedKey(body) === key) {
						map.set(id, withoutKeys(body));
						if (!stripped.includes(id)) stripped.push(id);
					}
			if (stripped.length === 0) continue;
			stripped.sort();
			notes.push({
				reason:
					decision.kind === "contested"
						? `${tapRefundIdPreview(stripped)} each have a copy that states the same request key as another refund: the key is withheld from every one of them`
						: `${tapRefundIdPreview(stripped)} ${stripped.length === 1 ? "states a request key that is" : "state a request key that is"} withheld: ${why ?? UNMATCHED_REASON}`,
				kind: "gap",
			});
		}
		return notes;
	};
	// At most once per pass: an attempted ID, failure included, answers from the pass.
	const readDetail = async (pass: RefundPass, id: string): Promise<DetailRead | undefined> => {
		const known = pass.reads.get(id);
		if (known !== undefined) return known;
		if (pass.used >= MAX_REFUND_READS) return undefined;
		pass.used += 1;
		let read: DetailRead;
		try {
			const body = await client.retrieveRefund(id);
			const foreign = !isRefundOf(body, id, pass.charge.id)
				? "answered for another refund"
				: ownership(body) === "foreign"
					? "answered for another merchant"
					: undefined;
			read = { kind: "body", body, ...(foreign === undefined ? {} : { foreign }) };
		} catch (error) {
			read = { kind: "failed", reason: errors.describe(error), notFound: isNotFound(error) };
		}
		pass.reads.set(id, read);
		return read;
	};
	const rotation = new KnownRefundRotation();
	const minimumAmountMinor = Object.fromEntries(
		currencies.map((currency) => [currency, TAP_MINIMUM_AMOUNT_MINOR[currency]]),
	);
	const stateOf = (
		charge: TapCharge,
		discovered: readonly TapRefund[] = [],
		extra: Pick<
			FromTapChargeOptions,
			| "requestedExpiryMinutes"
			| "verifiedRefundIds"
			| "withheldRefundIds"
			| "attributableRefundIds"
			| "undatedRefundIds"
			| "opposedRefundClaims"
			| "unidentifiedRefundClaims"
			| "incomplete"
			| "historyLimit"
		> & {
			confirmedKeys?: ReadonlyMap<string, string>;
		} = {},
	) =>
		withAttribution(
			fromTapCharge(charge, discovered, {
				...(expectedMerchant === undefined ? {} : { merchantId: expectedMerchant }),
				...(extra.historyLimit === undefined ? {} : { historyLimit: extra.historyLimit }),
				...(seams.now ? { now: seams.now } : {}),
				liveMode: client.liveMode,
				...(extra.requestedExpiryMinutes === undefined
					? {}
					: { requestedExpiryMinutes: extra.requestedExpiryMinutes }),
				...(extra.verifiedRefundIds === undefined
					? {}
					: { verifiedRefundIds: extra.verifiedRefundIds }),
				...(extra.withheldRefundIds === undefined
					? {}
					: { withheldRefundIds: extra.withheldRefundIds }),
				...(extra.attributableRefundIds === undefined
					? {}
					: { attributableRefundIds: extra.attributableRefundIds }),
				...(extra.opposedRefundClaims === undefined || extra.opposedRefundClaims.size === 0
					? {}
					: { opposedRefundClaims: extra.opposedRefundClaims }),
				...(extra.unidentifiedRefundClaims === undefined ||
				extra.unidentifiedRefundClaims.size === 0
					? {}
					: { unidentifiedRefundClaims: extra.unidentifiedRefundClaims }),
				...(extra.undatedRefundIds === undefined
					? {}
					: { undatedRefundIds: extra.undatedRefundIds }),
				...(extra.incomplete === undefined ? {} : { incomplete: extra.incomplete }),
			}),
			extra.confirmedKeys ?? new Map(),
		);

	async function readCharge(chargeId: string): Promise<TapCharge> {
		// Refused locally and never quoted: the caller's value can be anything.
		if (!isTapNativeId(chargeId, "charge") && !isTapNativeId(chargeId, "authorize"))
			throw errors.rejected(
				"INVALID_RESOURCE_ID",
				"the order ID is not a Tap charge or authorization ID",
			);
		let charge: TapCharge;
		try {
			charge = chargeId.startsWith("auth_")
				? await client.retrieveAuthorize(chargeId)
				: await client.retrieveCharge(chargeId);
		} catch (error) {
			if (isNotFound(error)) {
				throw new PaymentPluginError("ORDER_NOT_FOUND", "tap: the charge was not found", error);
			}
			throw error;
		}
		if (!isTapObject(charge, chargeId)) {
			throw errors.identity("retrieved charge identity mismatch", charge);
		}
		// A charge that states no merchant is the order's own by its ID: the plugin created it.
		if (ownership(charge) === "foreign") {
			throw errors.identity("the retrieved charge belongs to another merchant", charge);
		}
		return charge;
	}

	// Pages share no snapshot, so a multi-page list rereads its first page (`rereadHead`); any change
	// is a `gap`, which outranks the bound's `limit`.
	async function listChargeRefunds(chargeId: string): Promise<RefundListing> {
		const refunds: TapRefund[] = [];
		const used = new Set<string>();
		let startingAfter: string | undefined;
		let first: FirstPage = { rows: [], more: false, rawMore: undefined };
		const gap = (reason: string): IncompleteNote => ({ reason, kind: "gap" });
		for (let page = 0; page < MAX_REFUND_LIST_PAGES; page++) {
			let response: Awaited<ReturnType<typeof client.listRefunds>>;
			try {
				response = await client.listRefunds({
					charges: [chargeId],
					limit: LIST_PAGE_SIZE,
					...(startingAfter ? { starting_after: startingAfter } : {}),
				});
			} catch (error) {
				return {
					refunds,
					gap: gap(
						page === 0
							? `listing refunds failed: ${errors.describe(error)}`
							: `listing refunds failed on page ${page + 1}: ${errors.describe(error)}`,
					),
				};
			}
			const repeated = repeatedCursor(response.refunds, used);
			if (page === 0)
				first = {
					rows: response.refunds,
					more: hasMorePages(response, response.refunds.length),
					rawMore: rawHasMore(response),
				};
			refunds.push(...response.refunds);
			if (repeated !== undefined) {
				return {
					refunds,
					gap: gap(`the refund list cannot continue: the list repeated page cursor ${repeated}`),
				};
			}
			if (!hasMorePages(response, response.refunds.length)) {
				if (page === 0) return { refunds };
				return rereadHead(chargeId, refunds, first);
			}
			const next = nextCursor(response.refunds, used, "refund");
			if ("stuck" in next)
				return { refunds, gap: gap(`the refund list cannot continue: ${next.stuck}`) };
			used.add(next.cursor);
			startingAfter = next.cursor;
		}
		const listing = await rereadHead(chargeId, refunds, first);
		if (listing.gap !== undefined) return listing;
		return {
			...listing,
			gap: {
				reason: `the charge has more than ${MAX_REFUND_LIST_PAGES * LIST_PAGE_SIZE} refunds, more than one read covers`,
				kind: "limit",
			},
		};
	}

	// Unchanged: the same rows, order and `has_more` as sent; a truncated head is not confirmed.
	async function rereadHead(
		chargeId: string,
		refunds: TapRefund[],
		first: FirstPage,
	): Promise<RefundListing> {
		const head = refunds[0]?.id;
		if (head === undefined) return { refunds };
		let page: Awaited<ReturnType<typeof client.listRefunds>>;
		try {
			page = await client.listRefunds({ charges: [chargeId], limit: LIST_PAGE_SIZE });
		} catch (error) {
			return {
				refunds,
				gap: {
					reason: `re-reading the refund list's first page failed: ${errors.describe(error)}`,
					kind: "gap",
				},
			};
		}
		const read = new Set(refunds.map((row) => row.id));
		const fresh = page.refunds.filter((row) => !read.has(row.id));
		const repeat = page.refunds.filter((row) => read.has(row.id));
		const listing: RefundListing = {
			refunds: [...refunds, ...fresh],
			...(repeat.length > 0 ? { repeat } : {}),
		};
		const inOrder = repeat.every((row, index) => row.id === refunds[index]?.id);
		const whole =
			page.refunds.length === first.rows.length &&
			hasMorePages(page, page.refunds.length) === first.more &&
			rawHasMore(page) === first.rawMore;
		if (fresh.length === 0 && inOrder && whole && page.refunds[0]?.id === head) return listing;
		const at = page.refunds.findIndex((row) => row.id === head);
		const reason =
			at < 0
				? "the refund list changed while its pages were read: its first row is no longer on the first page"
				: fresh.length === 0 && inOrder
					? "the refund list changed while its pages were read: its first page shows fewer rows, or other pagination, than its first read"
					: fresh.length === 0
						? "the refund list changed while its pages were read: its first page shows its rows in another order"
						: page.refunds.slice(0, at).some((row) => !read.has(row.id))
							? "the refund list changed while its pages were read: a refund appeared above its first row"
							: "the refund list changed while its pages were read: a refund appeared among the rows of its first page";
		return { ...listing, gap: { reason, kind: "gap" } };
	}

	function listedRefundConflict(
		rows: readonly TapRefund[],
		entries: readonly TapEmbeddedRefund[] | undefined,
		charge: TapCharge,
	): string | undefined {
		const currency = charge.currency as PaymentRefundLookupRequest["currency"];
		for (const row of rows) {
			if (tapSignedObject(row) !== "refund") return "a listed copy's object contradicts its ID";
			if (row.charge_id !== charge.id) return "a listed copy names another charge";
			if (row.currency !== charge.currency) return "a listed copy is in another currency";
			if (ownership(row) === "foreign") return "a listed copy reports another merchant";
		}
		const [first, ...rest] = rows;
		if (first === undefined) return undefined;
		const signature = refundCopySignature(first, currency, owned);
		if (rest.some((row) => refundCopySignature(row, currency, owned) !== signature)) {
			return "the list shows it more than once, with different contents";
		}
		if (entries === undefined) return undefined;
		const conflict = embeddedConflict(entries, charge);
		if (conflict !== undefined) return conflict;
		const listedMinor = minorOrNull(first.amount, currency);
		return entries.every((entry) => minorOrNull(entry.amount, currency) === listedMinor)
			? undefined
			: "the charge lists it, but its listed copy has another amount";
	}

	// All copies of an ID are judged together, so the answer does not depend on their order.
	function embeddedConflict(
		entries: readonly TapEmbeddedRefund[],
		charge: TapCharge,
	): string | undefined {
		for (const entry of entries) {
			const conflict =
				tapEmbeddedRefundConflict(entry, charge, client.liveMode) ??
				tapEmbeddedRefundContradiction(entry, charge.currency) ??
				(ownership(entry) === "foreign" ? "it reports another merchant" : undefined);
			if (conflict !== undefined) return `the charge lists it, but ${conflict}`;
		}
		return undefined;
	}

	// A list-only row is booked only from its own read, unless the engine already books it in that
	// state and amount. Contested copies settle through the refund's own read, or are withheld.
	async function discoverRefunds(
		pass: RefundPass,
		ctx: ProviderContext,
		request?: PaymentRefundLookupRequest,
	): Promise<{
		refunds: TapRefund[];
		verified: Set<string>;
		withheld: Set<string>;
		attributable: Set<string>;
		undated: Set<string>;
		opposed: Map<string, number>;
		unidentified: Map<string, number>;
		gaps: IncompleteNote[];
		confirmed: Map<string, string>;
		historyLimit?: string;
	}> {
		const { charge } = pass;
		const embedded = new Map<string, TapEmbeddedRefund[]>();
		for (const entry of charge.refunds?.refund ?? []) {
			if (!isTapNativeId(entry.id, "refund")) continue;
			const group = embedded.get(entry.id);
			if (group) group.push(entry);
			else embedded.set(entry.id, [entry]);
		}
		const verifiedBodies = new Map<string, TapRefund>();
		const listedBodies = new Map<string, TapRefund>();
		const withheld = new Set<string>();
		const gaps: IncompleteNote[] = [];
		let historyLimit: string | undefined;
		const warn = (message: string) => ctx.logger.warn(scrubDiagnosticText(message));
		const leftOut = new Map<string, string[]>();
		const leaveOut = (id: string, why: string): void => {
			const ids = leftOut.get(why);
			if (ids) ids.push(id);
			else leftOut.set(why, [id]);
		};
		const currency = charge.currency as PaymentRefundLookupRequest["currency"];
		const copies = new Map<string, TapRefund[]>();
		const unreadableRows: TapRefund[] = [];
		const attributable = new Set<string>();
		const changed: string[] = [];
		const disputedStates: string[] = [];
		const opposed = new Map<string, number>();
		const unidentified = new Map<string, number>();
		const later = new Map<string, TapRefund[]>();
		const superseded = new Map<string, TapRefund[]>();
		const credibleRow = (row: TapRefund): boolean => credibleRowOf(charge, row);
		const credibleEntry = (entry: TapEmbeddedRefund): boolean => credibleEntryOf(charge, entry);
		// A foreign or wrong-currency entry names nothing, so it never names a list-only claim.
		const identifiedByEntry = (id: string): boolean => (embedded.get(id) ?? []).some(credibleEntry);
		// An earlier read's entry counts, so a reread never erases an earlier final state.
		const comparableCopies = (id: string): SourcedCopy[] => [
			...[...(copies.get(id) ?? []), ...(later.get(id) ?? []), ...(superseded.get(id) ?? [])]
				.filter(credibleRow)
				.map((copy) => ({ copy, source: "list" as const })),
			...passEntries(pass)
				.filter((entry) => entry.id === id && credibleEntry(entry))
				.map((copy) => ({ copy, source: "entry" as const })),
		];
		const missing = new Set<string>();
		const read = async (id: string): Promise<TapRefund | undefined> => {
			const outcome = await readDetail(pass, id);
			if (outcome === undefined) return undefined;
			if (outcome.kind === "failed") {
				if (outcome.notFound) missing.add(id);
				warn(`tap: re-reading refund ${id} failed: ${outcome.reason}`);
				return undefined;
			}
			if (outcome.foreign !== undefined) {
				warn(`tap: re-reading refund ${id} answered for another object, charge or merchant`);
				return undefined;
			}
			return verifiedBodies.get(id) ?? adopt(id, outcome.body);
		};
		// A pending read beside a checked final copy lags it; opposite finals book pending.
		const adopt = (id: string, fresh: TapRefund): TapRefund | undefined => {
			if (fresh.currency !== charge.currency) {
				warn(`tap: re-reading refund ${id} answered in another currency`);
				return undefined;
			}
			const freshState = tapRefundState(fresh.status);
			const freshMinor = minorOrNull(fresh.amount, currency);
			const sourced = comparableCopies(id);
			const comparable = sourced.map((entry) => entry.copy);
			const contested = oppositeFinals([...comparable, fresh], currency);
			if (contested !== undefined) {
				// Keys only where every listed copy and the read agree; another key on an entry disputes
				// them.
				const listedCopies = listedOf(sourced);
				const entryCopies = entriesOf(sourced);
				const opposedRead = opposedBody(fresh, contested);
				const body =
					keysAgree([...listedCopies, fresh]) &&
					entryCopies.every((entry) => tapEntryKeysAgree(entry, fresh))
						? opposedRead
						: withoutKeys(opposedRead);
				verifiedBodies.set(id, body);
				opposed.set(id, contested.minor);
				return body;
			}
			const contradicts = comparable.some(
				(copy) =>
					(tapRefundState(copy.status) !== freshState ||
						minorOrNull(copy.amount, currency) !== freshMinor) &&
					!movedForward(copy, fresh, currency),
			);
			const sameAmountSourced = sourced.filter(
				(entry) => minorOrNull(entry.copy.amount, currency) === freshMinor,
			);
			const sameAmount = sameAmountSourced.map((entry) => entry.copy);
			const settled = isTerminalRefundState(freshState) ? undefined : settledCopy(sameAmount);
			const selected = settled === undefined ? freshState : tapRefundState(settled.status);
			const terminalSourced = isTerminalRefundState(selected)
				? sameAmountSourced.filter((entry) => tapRefundState(entry.copy.status) === selected)
				: [];
			const terminalSources = terminalSourced.map((entry) => entry.copy);
			// Sorted by the source each copy came from, never by whether it carries `charge_id`.
			const listedSources = listedOf(terminalSourced);
			const entriesAgree = entriesOf(terminalSourced).every((entry) =>
				tapEntryKeysAgree(entry, fresh),
			);
			// A read that supplies its own final state keeps its keys unless a same-state copy disputes
			// them.
			const keysHold =
				settled === undefined
					? terminalSources.every((copy) => tapEntryKeysAgree(copy, fresh))
					: keysAgree([...listedSources, fresh]) && entriesAgree;
			const stated = settled === undefined ? fresh : { ...fresh, status: settled.status };
			const body = keysHold ? stated : withoutKeys(stated);
			verifiedBodies.set(id, body);
			if (contradicts || !keysHold) changed.push(id);
			return body;
		};
		let plan: string[] = [];
		let granted = new Set<string>();
		let cursor = -1;
		const mayRead = (id: string): boolean =>
			pass.reads.has(id) ||
			(pass.used < MAX_REFUND_READS && (granted.has(id) || !plan.includes(id)));
		// Recorded before the read: every attempt moves the cursor, a failed one included.
		const readTurn = (id: string) => {
			const at = plan.indexOf(id);
			if (at > cursor) {
				cursor = at;
				rotation.record(charge.id, id);
			}
			return read(id);
		};
		// A required read that failed is a scan gap: nothing confirmed may rest on the pass.
		const unexamined = (id: string, denied: boolean): void =>
			scanGap(
				pass,
				`${tapRefundIdPreview([id])} needed its own read, which ${denied ? `the read budget of ${MAX_REFUND_READS} denied` : "did not succeed"}`,
			);
		const resolve = async (
			id: string,
			why: string,
			settled?: { body: TapRefund; opposedMinor?: number },
		): Promise<void> => {
			let reason = why;
			if (!mayRead(id)) {
				reason = `${why}; read cap reached`;
				unexamined(id, true);
			} else if (await readTurn(id)) {
				return;
			} else unexamined(id, false);
			// Only for an identified refund: a list-only ID's claim is held as unexplained money.
			if (
				settled?.opposedMinor !== undefined &&
				!identifiedByEntry(id) &&
				!ctx.knownRefunds?.has(id)
			) {
				leaveOut(id, `${reason}; ${UNIDENTIFIED_OPPOSED}`);
				unidentified.set(id, Math.max(unidentified.get(id) ?? 0, settled.opposedMinor));
				return;
			}
			if (settled?.opposedMinor !== undefined) {
				listedBodies.set(id, settled.body);
				opposed.set(id, settled.opposedMinor);
				return;
			}
			// A settled state the pass does not corroborate is never booked from the list alone.
			if (settled !== undefined && !identifiedByEntry(id) && !corroborated(settled.body)) {
				leaveOut(id, reason);
				return;
			}
			if (settled !== undefined && !identifiedByEntry(id)) {
				listedBodies.set(id, settled.body);
				disputedStates.push(id);
				return;
			}
			if (embedded.has(id)) {
				warn(`tap: withholding refund ${id}: ${reason}`);
				withheld.add(id);
			} else {
				leaveOut(id, reason);
			}
		};
		const listed = pass.listing;
		if (listed.gap !== undefined) {
			warn(
				`tap: refund discovery for ${charge.id} reads only part of the list: ${listed.gap.reason}`,
			);
			if (listed.gap.kind === "limit") historyLimit = listed.gap.reason;
			else gaps.push(listed.gap);
		}
		for (const refund of listed.refunds) {
			if (!isTapNativeId(refund.id, "refund")) {
				unreadableRows.push(refund);
				continue;
			}
			if (refund.charge_id === charge.id) attributable.add(refund.id);
			const rows = copies.get(refund.id);
			if (rows) rows.push(refund);
			else copies.set(refund.id, [refund]);
		}
		// A copy that only moved its state forward stands for the row; any other change contests it.
		for (const refund of listed.repeat ?? []) {
			if (!isTapNativeId(refund.id, "refund")) {
				if (unreadableRows.some((row) => row.id === refund.id)) unreadableRows.push(refund);
				continue;
			}
			const rows = copies.get(refund.id);
			if (!rows) continue;
			const group = later.get(refund.id);
			if (group) group.push(refund);
			else later.set(refund.id, [refund]);
			const [first] = rows;
			if (first === undefined) continue;
			const signature = refundCopySignature(first, currency, owned);
			if (refundCopySignature(refund, currency, owned) === signature) continue;
			const forward =
				rows.every((row) => refundCopySignature(row, currency, owned) === signature) &&
				movedForward(first, refund, currency) &&
				refundCopySignature({ ...refund, status: first.status }, currency, owned) === signature;
			if (forward) {
				superseded.set(refund.id, [...(superseded.get(refund.id) ?? []), ...rows]);
				copies.set(refund.id, [refund]);
			} else rows.push(refund);
		}
		for (const [id, outcome] of pass.reads)
			if (isTapNativeId(id, "refund") && outcome.kind === "body" && outcome.foreign === undefined)
				adopt(id, outcome.body);
		const known = (row: TapRefund | undefined): boolean => {
			const hint = row === undefined ? undefined : ctx.knownRefunds?.get(row.id);
			return (
				hint !== undefined &&
				row !== undefined &&
				hint.state === tapRefundState(row.status) &&
				hint.amountMinor === minorOrNull(row.amount, currency)
			);
		};
		// A refund total proves an amount, never which refund carries it: list-only rows need a read.
		const corroborated = (row: TapRefund): boolean => known(row);
		// One read plan per pass: every needed GET shares the budget in one rotation per charge.
		const wantsRead = (id: string, rows: readonly TapRefund[]): boolean => {
			if (verifiedBodies.has(id) || pass.reads.has(id)) return false;
			const entries = embedded.get(id);
			if (entries === undefined) {
				const own = rows.filter((row) => row.charge_id === charge.id);
				if (own.length === 0) return false;
				const plausible = own.some(
					(row) => tapSignedObject(row) === "refund" && row.currency === charge.currency,
				);
				if (!plausible) return tapObjectFromId(id) === "refund";
			}
			if (listedRefundConflict(rows, entries, charge) !== undefined) return true;
			const [refund] = rows;
			if (refund === undefined) return false;
			if (entries !== undefined)
				return entries.some(
					(entry) => tapRefundState(entry.status) !== tapRefundState(refund.status),
				);
			return !corroborated(refund);
		};
		const omittedKnown =
			listed.gap === undefined
				? [...(ctx.knownRefunds?.keys() ?? [])].filter(
						(id) =>
							isTapNativeId(id, "refund") &&
							!attributable.has(id) &&
							!embedded.has(id) &&
							!verifiedBodies.has(id),
					)
				: [];
		plan = rotation.order(charge.id, [
			...[...copies].filter(([id, rows]) => wantsRead(id, rows)).map(([id]) => id),
			...[...embedded]
				.filter(
					([id, entries]) =>
						!copies.has(id) &&
						!verifiedBodies.has(id) &&
						embeddedConflict(entries, charge) !== undefined,
				)
				.map(([id]) => id),
			...omittedKnown,
		]);
		granted = new Set(
			plan.filter((id) => !pass.reads.has(id)).slice(0, Math.max(0, MAX_REFUND_READS - pass.used)),
		);
		const ordered = [
			...plan.filter((id) => copies.has(id)).map((id) => [id, copies.get(id) ?? []] as const),
			...[...copies].filter(([id]) => !plan.includes(id)),
		];
		for (const [id, rows] of ordered) {
			if (verifiedBodies.has(id)) continue;
			const entries = embedded.get(id);
			if (entries === undefined) {
				const own = rows.filter((row) => row.charge_id === charge.id);
				if (own.length === 0) continue;
				const plausible = own.some(
					(row) => tapSignedObject(row) === "refund" && row.currency === charge.currency,
				);
				if (!plausible) {
					const why = own.some((row) => tapSignedObject(row) !== "refund")
						? "its object contradicts its ID"
						: "currency mismatch";
					if (tapObjectFromId(id) === "refund") await resolve(id, why);
					else leaveOut(id, why);
					continue;
				}
			}
			const conflict = listedRefundConflict(rows, entries, charge);
			if (conflict !== undefined) {
				const credible = {
					rows: rows.filter(credibleRow),
					entries: (entries ?? []).filter(credibleEntry),
				};
				const credibleClaim =
					credible.rows.length > 0
						? oppositeFinals([...credible.rows, ...credible.entries], currency)
						: undefined;
				await resolve(
					id,
					conflict,
					credibleClaim !== undefined
						? {
								body: claimedBody(credible.rows, credibleClaim, credible.entries),
								opposedMinor: credibleClaim.minor,
							}
						: entries === undefined
							? rows.every(credibleRow)
								? stateOnlyCopy(rows, currency, undefined, credible, owned)
								: credible.rows.length > 0
									? stateOnlyCopy(credible.rows, currency, [], credible, owned)
									: undefined
							: embeddedConflict(entries, charge) === undefined && rows.every(credibleRow)
								? stateOnlyCopy(rows, currency, entries, credible, owned)
								: undefined,
				);
				continue;
			}
			const [refund] = rows;
			if (refund === undefined) continue;
			if (entries !== undefined) {
				const differs = entries.some(
					(entry) => tapRefundState(entry.status) !== tapRefundState(refund.status),
				);
				if (differs) {
					if (!mayRead(id)) unexamined(id, true);
					else if (await readTurn(id)) continue;
					else unexamined(id, false);
				}
				const claim = differs
					? oppositeFinals(
							[...rows.filter(credibleRow), ...entries.filter(credibleEntry)],
							currency,
						)
					: undefined;
				if (claim !== undefined) {
					listedBodies.set(
						id,
						claimedBody(rows.filter(credibleRow), claim, entries.filter(credibleEntry)),
					);
					opposed.set(id, claim.minor);
					continue;
				}
				listedBodies.set(id, refund);
				continue;
			}
			if (!corroborated(refund)) {
				if (!mayRead(id)) leaveOut(id, UNCORROBORATED_UNREAD);
				else if (!(await readTurn(id))) leaveOut(id, UNCORROBORATED_REFUSED);
				continue;
			}
			listedBodies.set(id, refund);
		}
		for (const [id, entries] of embedded) {
			if (copies.has(id) || verifiedBodies.has(id)) continue;
			const conflict = embeddedConflict(entries, charge);
			if (conflict !== undefined) await resolve(id, conflict);
		}
		// A known refund the indexes omit is read on its own: a newer refund can reach them first. An
		// unread one is a `limit`; a failed read is a `gap`.
		const unreadKnown: string[] = [];
		const notFoundKnown: string[] = [];
		if (listed.gap === undefined) {
			const omitted = new Set(omittedKnown);
			for (const id of plan.filter((candidate) => omitted.has(candidate))) {
				if (verifiedBodies.has(id)) continue;
				if (!mayRead(id)) {
					unreadKnown.push(id);
					continue;
				}
				if (await readTurn(id)) continue;
				// Tap's indexes and record agree it does not exist: complete, and the engine holds the
				// order.
				if (missing.has(id)) notFoundKnown.push(id);
				else leaveOut(id, "a refund already recorded that the list omits could not be read");
			}
		}
		if (notFoundKnown.length > 0)
			warn(
				`tap: ${tapRefundIdPreview(notFoundKnown)} already recorded ${notFoundKnown.length === 1 ? "is" : "are"} unknown to Tap: the charge's refunds no longer show ${notFoundKnown.length === 1 ? "it" : "them"}`,
			);
		if (changed.length > 0) {
			const gap = `${tapRefundIdPreview(changed)} changed between reads: ${changed.length === 1 ? "its" : "their"} own read contradicts the listed or embedded copy`;
			warn(`tap: ${gap}`);
			gaps.push({ reason: gap, kind: "gap" });
		}
		if (disputedStates.length > 0) {
			const gap = `${tapRefundIdPreview(disputedStates)} booked in the final state a listed copy shows: the listed copies disagree on the state, and no individual read settled it`;
			warn(`tap: ${gap}`);
			gaps.push({ reason: gap, kind: "gap" });
		}
		for (const [why, ids] of leftOut) {
			const gap = `${tapRefundIdPreview(ids)} ${ids.length === 1 ? "was" : "were"} left out: ${why}`;
			warn(`tap: ignoring discovered ${gap}`);
			gaps.push({ reason: gap, kind: "gap" });
		}
		if (unreadKnown.length > 0) {
			const bound = `${tapRefundIdPreview(unreadKnown)} already recorded that the list omits ${unreadKnown.length === 1 ? "was" : "were"} not read: the read budget of ${MAX_REFUND_READS} refund reads ran out`;
			warn(`tap: ${bound}`);
			gaps.push({ reason: bound, kind: "limit" });
		}
		// Recorded before any key is decided: an unread refund may carry any key.
		if (listed.gap !== undefined) scanGap(pass, listed.gap.reason);
		for (const [why, ids] of leftOut)
			scanGap(pass, `${tapRefundIdPreview(ids)} could not be examined: ${why}`);
		if (withheld.size > 0)
			scanGap(
				pass,
				`${tapRefundIdPreview([...withheld].sort())} withheld: no consistent read of ${withheld.size === 1 ? "it" : "them"}`,
			);
		if (unreadKnown.length > 0)
			scanGap(pass, `${tapRefundIdPreview(unreadKnown)} already recorded could not be read`);
		if (unreadableRows.length > 0)
			scanGap(pass, "a listed refund has an ID that is not a Tap refund ID and cannot be read");
		const unlistedUnread = new Set<string>();
		for (const entry of passEntries(pass)) {
			if (!isTapNativeId(entry.id, "refund")) {
				scanGap(pass, "a charge entry has an ID that is not a Tap refund ID and cannot be read");
				continue;
			}
			if (attributable.has(entry.id)) continue;
			const outcome = pass.reads.get(entry.id);
			if (outcome?.kind !== "body" || outcome.foreign !== undefined) unlistedUnread.add(entry.id);
		}
		if (unlistedUnread.size > 0)
			scanGap(
				pass,
				`${tapRefundIdPreview([...unlistedUnread].sort())} on the charge but not on the list ${unlistedUnread.size === 1 ? "was" : "were"} not read on ${unlistedUnread.size === 1 ? "its" : "their"} own`,
			);
		// Opposite finals across every ID the pass saw, booked once, pending and disputed at the
		// largest success; with no read booking it, the claim is held as unexplained money.
		const seenIds = new Set<string>([
			...verifiedBodies.keys(),
			...listedBodies.keys(),
			...copies.keys(),
			...later.keys(),
			...superseded.keys(),
			...passEntries(pass).map((entry) => entry.id),
			...pass.reads.keys(),
		]);
		const unbooked: string[] = [];
		const unshown: string[] = [];
		const outgrown: string[] = [];
		for (const id of seenIds) {
			if (!isTapNativeId(id, "refund")) continue;
			if (withheld.has(id)) continue;
			const bodies = verifiedBodies.has(id)
				? verifiedBodies
				: listedBodies.has(id)
					? listedBodies
					: undefined;
			const body = bodies?.get(id);
			const sourced = comparableCopies(id);
			const claim = oppositeFinals(
				[...sourced.map((entry) => entry.copy), ...(body === undefined ? [] : [body])],
				currency,
			);
			if (claim === undefined) {
				const success =
					body === undefined && !embedded.has(id) && !copies.has(id) && !later.has(id)
						? largestSuccess(
								sourced.map((entry) => entry.copy),
								currency,
							)
						: undefined;
				if (success !== undefined && !opposed.has(id) && !unidentified.has(id)) {
					unidentified.set(id, success);
					unshown.push(id);
				} else if (success === undefined && !opposed.has(id) && !unidentified.has(id)) {
					// An earlier larger success than every later copy shows is a contradiction: a `gap`.
					const shown = largestSuccess(
						[
							...sourced.filter((entry) => entry.source === "list").map((entry) => entry.copy),
							...(embedded.get(id) ?? []).filter(credibleEntry),
							...(body === undefined ? [] : [body]),
						],
						currency,
					);
					const earlier = largestSuccess(
						sourced.map((entry) => entry.copy),
						currency,
					);
					if (earlier !== undefined && earlier > (shown ?? 0)) outgrown.push(id);
				}
				continue;
			}
			const raise = (held: Map<string, number>) =>
				held.set(id, Math.max(held.get(id) ?? 0, claim.minor));
			if (opposed.has(id)) raise(opposed);
			else if (unidentified.has(id)) raise(unidentified);
			else if (bodies !== undefined && body !== undefined) {
				const disputed = opposedBody(body, claim);
				const keysHold =
					keysAgree([...listedOf(sourced), body]) &&
					entriesOf(sourced).every((entry) => tapEntryKeysAgree(entry, body));
				bodies.set(id, keysHold ? disputed : withoutKeys(disputed));
				opposed.set(id, claim.minor);
			} else if (embedded.has(id)) {
				opposed.set(id, claim.minor);
			} else {
				unidentified.set(id, claim.minor);
				unbooked.push(id);
			}
		}
		if (unbooked.length > 0) {
			const gap = `${tapRefundIdPreview(unbooked)} ${unbooked.length === 1 ? "was" : "were"} left out: ${UNSHOWN_OPPOSED}`;
			warn(`tap: ${gap}`);
			gaps.push({ reason: gap, kind: "gap" });
			scanGap(pass, `${tapRefundIdPreview(unbooked)} could not be examined: ${UNSHOWN_OPPOSED}`);
		}
		if (unshown.length > 0) {
			const gap = `${tapRefundIdPreview(unshown)} ${unshown.length === 1 ? "was" : "were"} left out: ${UNSHOWN_SUCCESS}`;
			warn(`tap: ${gap}`);
			gaps.push({ reason: gap, kind: "gap" });
			scanGap(pass, `${tapRefundIdPreview(unshown)} could not be examined: ${UNSHOWN_SUCCESS}`);
		}
		if (outgrown.length > 0) {
			const gap = `${tapRefundIdPreview(outgrown)}: ${OUTGROWN_SUCCESS}`;
			warn(`tap: ${gap}`);
			gaps.push({ reason: gap, kind: "gap" });
			scanGap(pass, `${tapRefundIdPreview(outgrown)} could not be examined: ${OUTGROWN_SUCCESS}`);
		}
		for (const note of applyKeyDecisions(pass, [listedBodies, verifiedBodies], request)) {
			warn(`tap: ${note.reason}`);
			gaps.push(note);
		}
		const refunds = [
			...[...listedBodies].filter(([id]) => !verifiedBodies.has(id)).map(([, refund]) => refund),
			...verifiedBodies.values(),
			...unreadableRows,
		];
		const confirmed = confirmedKeys(pass, refunds, request);
		const undated = new Set<string>();
		for (const id of new Set([...copies.keys(), ...embedded.keys(), ...verifiedBodies.keys()])) {
			const own = verifiedBodies.get(id);
			const stated = [...comparableCopies(id).map((entry) => entry.copy), ...(own ? [own] : [])]
				.map((copy) => copy.created)
				.filter((created) => created !== null && created !== undefined)
				.map((created) => tapCreatedAt(created) ?? "unreadable");
			if (new Set(stated).size > 1) undated.add(id);
		}
		return {
			refunds,
			verified: new Set(verifiedBodies.keys()),
			withheld,
			attributable,
			undated,
			opposed,
			unidentified,
			gaps,
			confirmed,
			...(historyLimit !== undefined ? { historyLimit } : {}),
		};
	}

	// The search's pass goes through the same discovery as an order read. An uncaptured charge with
	// listed refunds is read again: the first read may lag the capture.
	async function searchedOrder(
		pass: RefundPass,
		request: PaymentRefundLookupRequest,
		ctx: ProviderContext,
	): Promise<PaymentOrderState | undefined> {
		try {
			if (!isCapturedCharge(pass.charge)) {
				const listsRefunds = pass.listing.refunds.some((row) => row.charge_id === pass.charge.id);
				if (!listsRefunds)
					return stateOf(pass.charge, [], {
						incomplete: [
							SEARCH_ORDER_INCOMPLETE,
							...(pass.listing.gap !== undefined ? [pass.listing.gap] : []),
						],
					});
				try {
					rereadInto(pass, await readCharge(pass.charge.id));
				} catch (error) {
					ctx.logger.warn(
						scrubDiagnosticText(
							`tap: re-reading charge ${pass.charge.id}, whose refund list shows refunds it does not report, failed: ${errors.describe(error)}`,
						),
					);
				}
			}
			const found = await discoverRefunds(pass, ctx, request);
			return stateOf(pass.charge, found.refunds, {
				confirmedKeys: found.confirmed,
				verifiedRefundIds: found.verified,
				withheldRefundIds: found.withheld,
				attributableRefundIds: found.attributable,
				undatedRefundIds: found.undated,
				opposedRefundClaims: found.opposed,
				unidentifiedRefundClaims: found.unidentified,
				incomplete: [SEARCH_ORDER_INCOMPLETE, ...found.gaps],
				...(found.historyLimit !== undefined ? { historyLimit: found.historyLimit } : {}),
			});
		} catch (error) {
			if (error instanceof PaymentProviderError && error.discrepancy) throw error;
			ctx.logger.warn(
				scrubDiagnosticText(
					`tap: the order a refund search read cannot be mapped: ${errors.describe(error)}`,
				),
			);
			return undefined;
		}
	}

	async function readOrder(chargeId: string, ctx: ProviderContext): Promise<PaymentOrderState> {
		const charge = await readCharge(chargeId);
		if (!isCapturedCharge(charge)) return stateOf(charge);
		const pass = newPass(charge, await listChargeRefunds(chargeId));
		const found = await discoverRefunds(pass, ctx);
		return stateOf(pass.charge, found.refunds, {
			confirmedKeys: found.confirmed,
			verifiedRefundIds: found.verified,
			withheldRefundIds: found.withheld,
			attributableRefundIds: found.attributable,
			undatedRefundIds: found.undated,
			opposedRefundClaims: found.opposed,
			unidentifiedRefundClaims: found.unidentified,
			...(found.gaps.length > 0 ? { incomplete: found.gaps } : {}),
			...(found.historyLimit !== undefined ? { historyLimit: found.historyLimit } : {}),
		});
	}

	// Embedded entries state no key, so each one the list lacks is read on its own: either index can
	// lag. A merchant reference never decides; the answer comes from the pass.
	async function searchRefund(
		chargeId: string,
		request: PaymentRefundLookupRequest,
	): Promise<{ pass: RefundPass } | { reason: string }> {
		let charge: TapCharge;
		try {
			charge = await readCharge(chargeId);
		} catch (error) {
			return { reason: `reading the charge failed: ${errors.describe(error)}` };
		}
		let listing: RefundListing;
		try {
			listing = await listChargeRefunds(chargeId);
		} catch (error) {
			listing = {
				refunds: [],
				gap: { reason: `listing refunds failed: ${errors.describe(error)}`, kind: "gap" },
			};
		}
		const pass = newPass(charge, listing);
		const gap = (reason: string): void => {
			if (!pass.scanGaps.includes(reason)) pass.scanGaps.push(reason);
		};
		if (listing.gap !== undefined) gap(listing.gap.reason);
		const nominated = new Set<string>();
		const merchantRefundId = request.merchantRefundId?.trim();
		const unreadableIds = new Set<string>();
		const scan = (refund: TapRefund): void => {
			if (!isTapNativeId(refund.id, "refund")) {
				unreadableIds.add(JSON.stringify(refund.id ?? null));
			} else if (tapSignedObject(refund) !== "refund") {
				gap(`listed refund ${refund.id} has an object that contradicts its ID`);
			} else if (refund.charge_id === chargeId && ownership(refund) === "foreign") {
				gap(`listed refund ${refund.id} reports another merchant`);
			} else if (
				refund.charge_id === chargeId &&
				merchantRefundId &&
				!refund.reference?.idempotent?.trim() &&
				refund.reference?.merchant?.trim() === merchantRefundId &&
				refund.currency === request.currency &&
				minorOrNull(refund.amount, request.currency) === request.amountMinor
			) {
				nominated.add(refund.id);
			}
		};
		for (const refund of listing.refunds) scan(refund);
		for (const refund of listing.repeat ?? []) scan(refund);
		let unreadable = unreadableIds.size;
		const listedIds = new Set(
			listing.refunds.filter((refund) => refund.charge_id === chargeId).map((refund) => refund.id),
		);
		const unlisted = [...(charge.refunds?.refund ?? [])]
			.reverse()
			.filter((refund) => !listedIds.has(refund.id))
			.filter((refund) => {
				if (isTapNativeId(refund.id, "refund")) return true;
				unreadable += 1;
				return false;
			});
		if (unreadable > 0) {
			gap(
				`${unreadable} ${unreadable === 1 ? "refund has" : "refunds have"} an ID that is not a Tap refund ID and cannot be read`,
			);
		}
		const readDoubt = (id: string, outcome: DetailRead | undefined): string | undefined => {
			if (outcome === undefined)
				return `reading ${id} would exceed the read cap of ${MAX_REFUND_READS}`;
			if (outcome.kind === "failed") return `reading ${id} failed: ${outcome.reason}`;
			if (outcome.foreign !== undefined) return `reading ${id} ${outcome.foreign}`;
			if (outcome.body.currency !== charge.currency)
				return `reading ${id} answered in another currency`;
			return undefined;
		};
		const readForKey = async (id: string): Promise<void> => {
			const doubt = readDoubt(id, await readDetail(pass, id));
			if (doubt !== undefined) gap(doubt);
		};
		if (unlisted.length > MAX_REFUND_READS) {
			gap(
				`${unlisted.length} refunds the list does not show yet exceed the read cap of ${MAX_REFUND_READS}`,
			);
		}
		for (const entry of unlisted.slice(0, MAX_REFUND_READS)) await readForKey(entry.id);
		const decision = () => decideKey(keyStatements(pass), request.idempotencyKey);
		// Only while no copy states the key: once one does, such rows are other operations.
		if (decision().kind === "none") for (const id of nominated) await readForKey(id);
		// The owner's own read, which positive identity rests on; skipped once the search cannot vouch.
		const selected = decision();
		if (selected.kind === "owner" && pass.scanGaps.length === 0) {
			// An owner read that fails leaves the owner unexamined, so no sibling key is confirmed.
			const doubt = readDoubt(selected.id, await readDetail(pass, selected.id));
			if (doubt !== undefined)
				scanGap(
					pass,
					`refund ${selected.id}, which carries this request's key, could not be read on its own (${doubt})`,
				);
		}
		return { pass };
	}

	function lookupAnswer(
		pass: RefundPass,
		request: PaymentRefundLookupRequest,
		order: PaymentOrderState | undefined,
	):
		| { status: "found"; refund: TapRefund; operation: PaymentMoneyOperation }
		| { status: "inconclusive"; reason: string } {
		const verdict = completionVerdict(pass, request);
		if (!verdict.ok) return { status: "inconclusive", reason: verdict.reason };
		let operation: PaymentMoneyOperation;
		try {
			operation = confirmedOperation(fromTapRefund(verdict.detail, request.currency));
		} catch (error) {
			return {
				status: "inconclusive",
				reason: `${verdict.id} carries this request's key, but its own read cannot be mapped: ${errors.describe(error)}`,
			};
		}
		const conflict = keyedConflict(operation, order);
		if (conflict !== undefined) return { status: "inconclusive", reason: conflict };
		return { status: "found", refund: verdict.detail, operation };
	}

	function refundResult(
		refund: TapRefund,
		providerOrderId: string,
		request: PaymentRefundLookupRequest,
		order?: PaymentOrderState,
	): PaymentRefundResult {
		const operation = withSelectedState(
			confirmedOperation(fromTapRefund(refund, request.currency)),
			order,
		);
		const state = operation.state ?? "succeeded";
		const code = refund.response?.code == null ? undefined : String(refund.response.code);
		if (state === "failed" && code !== undefined && TAP_REFUND_METHOD_REFUSAL_CODES.has(code)) {
			throw errors.rejected(
				"REFUND_NOT_SUPPORTED_FOR_METHOD",
				tapResponseText(refund.response) ?? "the payment method refuses this refund",
				errors.plain(`refund ${refund.id} was refused`, {
					body: tapRefundRaw(refund),
					providerCode: code,
					rejected: true,
					...(order ? { order } : {}),
				}),
			);
		}
		return {
			refundId: refund.id,
			providerOrderId,
			amountMinor: operation.amountMinor,
			state,
			operations: [operation],
			raw: tapRefundRaw(refund),
			...(order ? { order } : {}),
		};
	}

	function refundRefusal(error: unknown): PaymentPluginError | undefined {
		if (!isClientRefusal(error) || !error.rejected) return undefined;
		const code = error.providerCode;
		if (code === "1161") {
			return errors.rejected(
				"REFUND_EXCEEDS_CAPTURED",
				"the refund exceeds the charge's remaining captured amount (1161)",
				error,
			);
		}
		if (code !== undefined && TAP_REFUND_METHOD_REFUSAL_CODES.has(code)) {
			return errors.rejected("REFUND_NOT_SUPPORTED_FOR_METHOD", error.message, error);
		}
		return undefined;
	}

	// Uncertain codes (9999, 1151, 2101, 1202) and timeouts may hide a refund made with our key, so
	// the charge's refunds are searched. Rate limits and refusals are rethrown.
	async function recoverRefund(
		error: unknown,
		providerOrderId: string,
		request: PaymentRefundLookupRequest,
		ctx: ProviderContext,
	): Promise<PaymentRefundResult> {
		const refusal = refundRefusal(error);
		if (refusal) throw refusal;
		if (
			isDefinitiveRejection(error) ||
			(error instanceof PaymentProviderError && error.rateLimited)
		) {
			throw error;
		}
		const search = await searchRefund(providerOrderId, request);
		const order = "pass" in search ? await searchedOrder(search.pass, request, ctx) : undefined;
		const answer =
			"pass" in search
				? lookupAnswer(search.pass, request, order)
				: { status: "inconclusive" as const, reason: search.reason };
		if (answer.status === "found")
			return refundResult(answer.refund, providerOrderId, request, order);
		const { reason } = answer;
		// The same wording as Moyasar's: a warning that the outcome is unknown, not a failure.
		ctx.logger.warn(
			scrubDiagnosticText(`tap: refund on ${providerOrderId} has an unknown outcome: ${reason}`),
		);
		if (
			error instanceof PaymentProviderError &&
			error.providerCode === TAP_DUPLICATE_REQUEST_CODE
		) {
			throw errors.plain(
				`Tap answered 1202 "Duplicate Request" and whether the refund exists is not known (${reason}); retry the same refund later`,
				{
					...(error.status === undefined ? {} : { status: error.status }),
					body: error.body,
					cause: error,
					providerCode: TAP_DUPLICATE_REQUEST_CODE,
					...(order ? { order } : {}),
				},
			);
		}
		throw errors.observed(error, order);
	}

	function assertEnabled(input: PaymentCheckoutInput): void {
		if (!isOneOf(input.totalAmount.currency, currencies)) {
			throw errors.rejected(
				"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
				`currency ${input.totalAmount.currency} is not enabled for this Tap provider`,
			);
		}
		const disabled = input.allowedMethods?.find((method) => !isOneOf(method, methods));
		if (disabled !== undefined) {
			throw errors.rejected(
				"ALLOWED_METHODS_NOT_ENFORCEABLE",
				`${disabled} is not enabled for this Tap provider`,
			);
		}
	}

	function assertRefundArgs(providerOrderId: string, args: PaymentRefundArgs, reason: string) {
		if (typeof providerOrderId !== "string" || !providerOrderId.startsWith("chg_")) {
			throw errors.rejected("OPERATION_NOT_SUPPORTED", "refunds apply to captured charges (chg_…)");
		}
		if (!isTapNativeId(providerOrderId, "charge")) {
			throw errors.rejected("INVALID_RESOURCE_ID", "the charge ID is not a valid Tap charge ID");
		}
		if (reason.length > MAX_REFUND_REASON_LENGTH) {
			throw errors.rejected(
				"REFUND_FAILED",
				`refund reason must be at most ${MAX_REFUND_REASON_LENGTH} characters`,
			);
		}
		// Tap trims `reference.idempotent`, so an untrimmed key could never match its own echo.
		if (!args.idempotencyKey?.trim() || args.idempotencyKey !== args.idempotencyKey.trim()) {
			throw errors.rejected("REFUND_FAILED", "idempotencyKey is required and must be trimmed");
		}
		if (args.notificationUrl !== undefined) {
			assertTapUrl(args.notificationUrl, "the refund notification URL");
		}
		const merchantRefundId = args.merchantRefundId?.trim();
		if (merchantRefundId && merchantRefundId.length > TAP_MAX_MERCHANT_REFUND_ID_LENGTH) {
			throw errors.rejected(
				"REFUND_FAILED",
				`merchantRefundId must be at most ${TAP_MAX_MERCHANT_REFUND_ID_LENGTH} characters`,
			);
		}
	}

	// The message never quotes the caller's order reference, which can be anything.
	function incompleteSearch(why: string): PaymentProviderError {
		return new PaymentProviderError(
			TAP_PROVIDER_ID,
			scrubDiagnosticText(`tap: the charge search is incomplete: ${why}`),
		);
	}

	// A clamped `to` leaves part of the period unsearched, so the search is incomplete.
	async function firstChargePage(period: { from: number; to: number }, now: number) {
		const read = (to: number) =>
			client.listCharges({ period: { date: { from: period.from, to } }, limit: LIST_PAGE_SIZE });
		try {
			return await read(period.to);
		} catch (error) {
			if (period.to <= now || !isDefinitiveRejection(error) || !isClientRefusal(error)) throw error;
			await read(now);
			throw incompleteSearch(
				`Tap refused a period ending in the future, so ${new Date(now).toISOString()} to ${new Date(period.to).toISOString()} was not searched`,
			);
		}
	}

	// A keyed search reads every page: Tap's 24-hour deduplication does not bound a key's use. The
	// list lags new charges, so it only nominates IDs, each confirmed with its own read.
	async function listChargeCandidates(
		orderReferenceId: string,
		idempotencyKey: string | undefined,
		firstRequestedAt: string | undefined,
	): Promise<string[]> {
		const now = Date.now();
		const period = chargeSearchPeriod(firstRequestedAt, now);
		const started = firstRequestedAt === undefined ? Number.NaN : Date.parse(firstRequestedAt);
		if (Number.isFinite(started) && (started < period.from || started > period.to)) {
			throw incompleteSearch(
				`the first request at ${new Date(started).toISOString()} lies outside the searchable period ${new Date(period.from).toISOString()} to ${new Date(period.to).toISOString()}`,
			);
		}
		const ids = new Set<string>();
		const used = new Set<string>();
		let startingAfter: string | undefined;
		for (let page = 0; page < MAX_CHARGE_LIST_PAGES; page++) {
			const response =
				startingAfter === undefined
					? await firstChargePage(period, now)
					: await client.listCharges({
							period: { date: period },
							limit: LIST_PAGE_SIZE,
							starting_after: startingAfter,
						});
			const repeated = repeatedCursor(response.charges, used);
			if (repeated !== undefined) {
				throw incompleteSearch(`the list repeated page cursor ${repeated}`);
			}
			for (const charge of response.charges) {
				if (charge.reference?.order !== orderReferenceId) continue;
				if (idempotencyKey !== undefined && charge.reference?.idempotent !== idempotencyKey) {
					continue;
				}
				if (ownership(charge) === "foreign") continue;
				if (tapSignedObject(charge) !== "charge") {
					throw incompleteSearch(
						`a matching row ${charge.id} (object ${JSON.stringify(charge.object)}) is not a charge`,
					);
				}
				ids.add(charge.id);
			}
			if (!hasMorePages(response, response.charges.length)) return [...ids];
			const next = nextCursor(response.charges, used, "charge");
			if ("stuck" in next) throw incompleteSearch(next.stuck);
			used.add(next.cursor);
			startingAfter = next.cursor;
		}
		throw incompleteSearch(`more than ${MAX_CHARGE_LIST_PAGES} pages of charges`);
	}

	return {
		id: TAP_PROVIDER_ID,
		display,
		client,
		mode: client.mode,
		capabilities: TAP_CAPABILITIES,
		supportedCurrencies: currencies,
		supportedMethods: methods,
		minimumAmountMinor,

		async createCheckout(
			input: PaymentCheckoutInput,
			ctx: ProviderContext,
		): Promise<PaymentCheckoutResult> {
			const body = toTapChargeRequest(input, {
				merchantId: options.merchantId,
				defaultSourceId,
				onWarning: (message) => ctx.logger.warn(message),
			});
			assertEnabled(input);
			const charge = await client.createCharge(body, { language: input.locale });
			const expectedMinor = parseTapRequestMoney(input.totalAmount, "checkout");
			// Tap replays a reused idempotency key with the charge's current state, whatever the body.
			if (
				!charge.id.startsWith("chg_") ||
				tapSignedObject(charge) !== "charge" ||
				charge.currency !== input.totalAmount.currency ||
				minorOrNull(charge.amount, input.totalAmount.currency) !== expectedMinor ||
				charge.reference?.order !== input.orderReferenceId ||
				charge.reference?.idempotent !== input.idempotencyKey ||
				ownership(charge) === "foreign"
			) {
				throw errors.identity("checkout response identity mismatch", charge);
			}
			// The requested lifetime caps but never lengthens the recorded one. A replayed captured
			// charge omits list-only refunds, so its observation is a `scope`.
			const state = stateOf(charge, [], {
				requestedExpiryMinutes: tapRequestedExpiryMinutes(input),
				...(isCapturedCharge(charge) ? { incomplete: [CREATE_ORDER_INCOMPLETE] } : {}),
			});
			const sourceConflict = state.checkoutUrl
				? hostedSourceConflict(charge, body.source.id)
				: undefined;
			if (sourceConflict !== undefined) {
				throw errors.identity(
					`checkout response conflicts with the request: ${sourceConflict}`,
					charge,
				);
			}
			// A charge still processing can come back without a page; it is returned so its ID is kept.
			if (!state.checkoutUrl) {
				ctx.logger.info(
					scrubDiagnosticText(
						state.status === "new"
							? `tap: checkout ${charge.id} is ${charge.status} with no payable page yet`
							: `tap: checkout ${charge.id} is ${charge.status} and no longer payable`,
					),
				);
			}
			return {
				providerOrderId: charge.id,
				providerCheckoutId: charge.id,
				...(state.checkoutUrl ? { checkoutUrl: state.checkoutUrl } : {}),
				status: state.status,
				...(state.expiresAt ? { expiresAt: state.expiresAt } : {}),
				order: state,
				raw: state.raw,
			};
		},

		fetchOrder(providerOrderId: string, ctx: ProviderContext): Promise<PaymentOrderState> {
			return readOrder(providerOrderId, ctx);
		},

		async refund(
			providerOrderId: string,
			args: PaymentRefundArgs,
			ctx: ProviderContext,
		): Promise<PaymentRefundResult> {
			const expectedMinor = parseTapRequestMoney(args.totalAmount, "refund");
			// Tap's refund precision, not the currency's exponent.
			assertTapRequestPrecision(
				expectedMinor,
				args.totalAmount.currency,
				TAP_REFUND_DECIMALS[args.totalAmount.currency],
				"A refund",
			);
			const reason = args.reason?.trim() || TAP_DEFAULT_REFUND_REASON;
			assertRefundArgs(providerOrderId, args, reason);
			if (!args.notificationUrl) {
				ctx.logger.warn(
					`tap: refund on ${providerOrderId} has no notificationUrl; Tap will not notify`,
				);
			} else if (isLoopbackUrl(args.notificationUrl)) {
				ctx.logger.warn(
					"tap: the refund notification URL points at localhost; Tap cannot deliver webhooks there",
				);
			}
			const merchantRefundId = args.merchantRefundId?.trim();
			const currency = args.totalAmount.currency;
			const request: PaymentRefundLookupRequest = {
				idempotencyKey: args.idempotencyKey,
				...(merchantRefundId ? { merchantRefundId } : {}),
				amountMinor: expectedMinor,
				currency,
			};
			let refund: TapRefund;
			try {
				refund = await client.createRefund({
					charge_id: providerOrderId,
					amount: minorToTapAmount(expectedMinor, currency),
					currency,
					reason,
					reference: {
						...(merchantRefundId ? { merchant: merchantRefundId } : {}),
						idempotent: args.idempotencyKey,
					},
					...(args.notificationUrl ? { post: { url: args.notificationUrl } } : {}),
				});
			} catch (error) {
				return recoverRefund(error, providerOrderId, request, ctx);
			}
			// A reused key returns the earlier refund; its ID must be well-formed before a success.
			if (
				!isTapNativeId(refund.id, "refund") ||
				tapSignedObject(refund) !== "refund" ||
				refund.charge_id !== providerOrderId ||
				refund.currency !== currency ||
				minorOrNull(refund.amount, currency) !== expectedMinor ||
				refund.reference?.idempotent !== args.idempotencyKey ||
				ownership(refund) === "foreign"
			) {
				throw errors.identity("refund response identity mismatch", tapRefundRaw(refund));
			}
			const result = refundResult(refund, providerOrderId, request);
			ctx.logger.info(
				scrubDiagnosticText(
					`tap: refund ${result.refundId} of ${args.totalAmount.amount} ${currency} on ${providerOrderId} is ${result.state}`,
				),
			);
			return result;
		},

		async findRefund(
			providerOrderId: string,
			request: PaymentRefundLookupRequest,
			ctx: ProviderContext,
		): Promise<PaymentRefundLookup> {
			if (!isTapNativeId(providerOrderId, "charge") && !isTapNativeId(providerOrderId, "authorize"))
				return { status: "inconclusive", reason: "the order ID is not a Tap charge ID" };
			const search = await searchRefund(providerOrderId, request);
			if ("reason" in search) return { status: "inconclusive", reason: search.reason };
			const order = await searchedOrder(search.pass, request, ctx);
			const observed = order ? { order } : {};
			const answer = lookupAnswer(search.pass, request, order);
			if (answer.status !== "found")
				return { status: "inconclusive", reason: answer.reason, ...observed };
			return {
				status: "found",
				operation: withSelectedState(answer.operation, order),
				...observed,
			};
		},

		async fetchRefund(providerOrderId: string, refundId: string): Promise<PaymentMoneyOperation> {
			if (!isTapNativeId(providerOrderId, "charge"))
				throw errors.rejected("INVALID_RESOURCE_ID", "the order ID is not a Tap charge ID");
			if (!isTapNativeId(refundId, "refund"))
				throw errors.rejected("INVALID_RESOURCE_ID", "the refund ID is not a Tap refund ID");
			let refund: TapRefund;
			try {
				refund = await client.retrieveRefund(refundId);
			} catch (error) {
				if (isNotFound(error)) {
					// Tap answers an ID it never issued with HTTP 400, never a 404: the cause is
					// `refundNotFound`.
					throw new PaymentPluginError(
						"ORDER_NOT_FOUND",
						"tap: the refund was not found",
						isUnknownRefund(error)
							? refundNotFound(TAP_PROVIDER_ID, "tap: the refund was not found", { cause: error })
							: error,
					);
				}
				throw error;
			}
			if (!isRefundOf(refund, refundId, providerOrderId)) {
				throw errors.identity("retrieved refund identity mismatch", refund);
			}
			// A refund that states no merchant is proven through its verified parent charge.
			const owner = ownership(refund);
			if (owner === "foreign")
				throw errors.identity("the retrieved refund belongs to another merchant", refund);
			if (owner === "unstated") {
				try {
					await readCharge(providerOrderId);
				} catch (error) {
					if (isIdentityRefusal(error)) throw error;
					throw errors.plain(
						`the refund states no merchant, and its charge could not be read to prove it is this merchant's: ${errors.describe(error)}`,
						{ cause: error },
					);
				}
			}
			// A refund read alone cannot rule out another claimant of its key, so the key stays observed.
			return attributed(fromTapRefund(refund));
		},

		async findCheckoutsByReference(
			orderReferenceId: string,
			ctx: ProviderContext,
			filter: PaymentCheckoutLookupFilter = {},
		): Promise<PaymentOrderState[]> {
			const ids = await listChargeCandidates(
				orderReferenceId,
				filter.idempotencyKey,
				filter.firstRequestedAt,
			);
			const states: PaymentOrderState[] = [];
			for (const id of ids) {
				const state = await readOrder(id, ctx);
				const keyMatches =
					filter.idempotencyKey === undefined || state.requestKey === filter.idempotencyKey;
				if (state.orderReferenceId === orderReferenceId && keyMatches) states.push(state);
			}
			return states;
		},

		async verifyWebhook(req: WebhookRequest): Promise<PaymentVerifyWebhookResult> {
			return verifyTapWebhook(req, secretKey, expectedMerchant);
		},

		projectWebhookPayload(payload: Record<string, unknown>): Record<string, unknown> {
			return tapWebhookProjection(payload, expectedMerchant);
		},

		toCanonicalEvents(payload: Record<string, unknown>): PaymentWebhookEvent[] {
			return toTapCanonicalEvents(payload, expectedMerchant);
		},

		// `charge_id` is unsigned, so the refund is read for its parent; a failed read throws to retry.
		async resolveWebhookTarget(
			payload: Record<string, unknown>,
			ctx: ProviderContext,
		): Promise<PaymentWebhookTarget | null> {
			const id = payload.id;
			const object = tapObjectFromId(id);
			if (typeof id !== "string" || object === null) return null;
			if (tapSignedObject(payload) === null) {
				throw new PaymentPluginError(
					"WEBHOOK_UNKNOWN_SHAPE",
					`tap: payload object "${String(payload.object)}" contradicts its ID ${id}`,
				);
			}
			if (object !== "refund") return { providerOrderId: id };
			const refund = await client.retrieveRefund(id);
			if (!isTapObject(refund, id) || !isTapNativeId(refund.charge_id, "charge")) {
				throw errors.identity("retrieved refund identity mismatch", refund);
			}
			// Another merchant's refund still routes to the charge it names, without the refund.
			const owner = ownership(refund);
			if (owner !== "own") {
				ctx.logger.warn(
					scrubDiagnosticText(
						owner === "foreign"
							? `tap: refund ${id} read while routing reports another merchant; it is not booked`
							: `tap: refund ${id} read while routing states no merchant; the order's read decides`,
					),
				);
				return { providerOrderId: refund.charge_id };
			}
			let operation: PaymentMoneyOperation | undefined;
			try {
				operation = attributed(fromTapRefund(refund));
			} catch (error) {
				ctx.logger.warn(
					scrubDiagnosticText(
						`tap: refund ${id} read while routing cannot be mapped: ${errors.describe(error)}`,
					),
				);
			}
			return { providerOrderId: refund.charge_id, ...(operation ? { refund: operation } : {}) };
		},
	};
}
