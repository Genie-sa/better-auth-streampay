import {
	identityRefusal,
	isDefinitiveRejection,
	isIdentityRefusal,
	PaymentPluginError,
	PaymentProviderError,
	refundNotFound,
	withObservedOrder,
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
	reportedTapMerchant,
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
	isTapNativeId,
	tapDiagnosticPayload,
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

/** Test seams, kept out of the public options. */
export interface TapProviderSeams {
	/** Retry backoff. */
	sleep?: SleepFn;
	/** Clock for the hosted page's expiry check. */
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
/** Longer `reference.merchant` values fail with an opaque 9999 "try again later" (sandbox-verified). */
export const TAP_MAX_MERCHANT_REFUND_ID_LENGTH = 50;
/** How long `reference.idempotent` replays the original charge or refund. */
export const TAP_REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Upper bound on single-refund reads per search or discovery. */
const MAX_REFUND_READS = 25;
/**
 * Why a new listed refund the charge does not embed was left out (F11-1; round 19, adapter blocker 1
 * and important 3): nothing identifies it but the list (no entry of the charge carries its ID, and
 * the engine books no refund of that ID in that state and amount), and its own read was not made (the
 * budget ran out, never a confirmation) or did not confirm it. Its row stays unbooked and the snapshot
 * is a `"gap"`, so a later pass reads it again.
 */
const UNCORROBORATED_UNREAD =
	"a new listed refund the charge does not show was not read: the read budget ran out";
const UNCORROBORATED_REFUSED =
	"a new listed refund the charge does not show was not confirmed by its own read";
/**
 * Why a new listed refund whose copies show opposite final states was left out (round 20, adapter
 * blocker 1): two contradictory rows are no more identity than one. No entry of the charge carries the
 * ID, the engine books no refund of that ID, and its own read was not made or did not confirm it. The
 * success the copies claim is held as unexplained money (`FromTapChargeOptions.unidentifiedRefundClaims`:
 * counted in the refunded total with no operation behind it, so the engine raises its
 * `discrepancy.unexplained` hold), and the snapshot is a `"gap"`, so a later pass reads it again.
 */
const UNIDENTIFIED_OPPOSED =
	"its listed copies show opposite final states, and no entry of the charge, earlier booking or own read identifies it: the claimed success is held as unexplained money";
/**
 * Why a refund whose copies in one pass show opposite final states was left out although no branch
 * booked it (round 30, adapter blocker 1): an earlier read of the charge, or a listed copy, showed it,
 * the charge read last does not, and its own read did not succeed. The claimed success is held as
 * unexplained money, as for `UNIDENTIFIED_OPPOSED`, and the snapshot is a `"gap"`.
 */
const UNSHOWN_OPPOSED =
	"its copies in this pass show opposite final states, the charge read last does not show it, and no own read books it: the claimed success is held as unexplained money";
/**
 * Why a refund only an earlier read of the charge showed succeeded was left out (round 31, adapter
 * nit 1): the charge read last and the list omit it, and its own read did not succeed. The success is
 * held as unexplained money, as for `UNSHOWN_OPPOSED`, and the snapshot is a `"gap"`.
 */
const UNSHOWN_SUCCESS =
	"an earlier read of the charge showed it succeeded, the charge read last and the list do not show it, and no own read books it: the success is held as unexplained money";
/**
 * Why a refund an earlier read of the charge showed succeeded with more money than every later copy
 * makes the pass a gap (round 32, adapter nit 2): the copies contradict each other on its amount.
 */
const OUTGROWN_SUCCESS =
	"an earlier read of the charge showed it succeeded with more money than the charge read last, the list and its own read show: its copies contradict each other";
/** Tap's largest list page. */
const LIST_PAGE_SIZE = 50;
/**
 * 20 pages of 50: a thousand refunds on one charge, far beyond any real one. A longer history is
 * read up to this bound on every call (Tap's cursor restarts at the newest refund), and the
 * snapshot says so (`incompleteKind: "limit"`) unless the settled refunds it identified already add
 * up to the capture (see `FromTapChargeOptions.historyLimit`).
 */
const MAX_REFUND_LIST_PAGES = 20;
/**
 * 10 pages of 50: the last 500 charges of the account. A checkout search reads every page of its
 * period or fails as incomplete; it never returns what it saw so far as the whole answer.
 */
const MAX_CHARGE_LIST_PAGES = 10;
/** Tap lists at most 31 days at a time (1174); the reporting guide says 30, which is used. */
const CHARGE_LIST_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Slack on each side of a search period: covers clock skew between this server, the server that
 * sent the create, and Tap, and the time a request spends in flight before Tap stamps the charge.
 * The upper bound gets it too, so it lies in this server's future: Tap's sandbox accepted a `to`
 * one hour and one day ahead (2026-12-03). If Tap refuses one anyway, the search clamps `to` to
 * now and reports itself incomplete (see `listChargeCandidates`).
 */
const CHARGE_SEARCH_SKEW_MS = 60 * 60 * 1000;

/**
 * The `period.date` range of a checkout search, never longer than 30 days.
 *
 * Anchored on the first create request when its time is known and plausible (at most the skew
 * allowance ahead of this server): from an hour before it to an hour after Tap's replay window
 * closes, or to an hour past now if that is sooner. It never ends before `firstRequestedAt` plus
 * the skew allowance, so a charge stamped by a clock running ahead of this one stays inside, and
 * it is always at least two hours wide. Otherwise the 30 days that end an hour past now; for a
 * readable `firstRequestedAt` beyond the allowance that period excludes it, and the checkout search
 * reports itself incomplete (see `listChargeCandidates`).
 */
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
	// Same-amount partial refunds succeed, sequentially and concurrently (sandbox-verified). The
	// 1202 "Duplicate Request" Tap answered once is a transient conflict, handled inside `refund`.
	manualCapture: false,
	partialCapture: false,
	void: false,
	cancelPendingCheckout: false,
	enforcesAllowedMethods: true,
	refundNotificationUrl: true,
	// `charge.refunds.refund[]` has no `reference.merchant`; only full refund objects carry it.
	operationReferences: false,
	// Every refund `refund` sends records the request key as `reference.idempotent` (it refuses a
	// request without one), and the reads of whole refund objects report it back as `requestKey`.
	// That echo is an observation, not a promise Tap documents: it rests on the recorded create, GET,
	// same-key replay and list responses (see docs/providers/tap.md), and Tap gives no unconditional
	// guarantee that every read, of any age or rail, keeps it. Should a read ever lack the key after
	// a lost response, the lookup stays inconclusive and the command's reservation stays until an
	// operator resolves it; nothing is attributed by merchant reference. The low-level
	// `TapClient.createRefund` accepts an omitted reference, so a refund made outside the engine can
	// be keyless, and such a refund never answers an engine command.
	refundsCarryRequestKey: true,
	replayableCreateWindowMs: TAP_REPLAY_WINDOW_MS,
	replayableRefundWindowMs: TAP_REPLAY_WINDOW_MS,
} as const satisfies ProviderCapabilities;

/** Tap's documented minimum per currency; defined beside `toTapChargeRequest`, which enforces it. */
export { TAP_MINIMUM_AMOUNT_MINOR };

function isClientRefusal(error: unknown): error is PaymentProviderError {
	return (
		error instanceof PaymentProviderError &&
		error.status !== undefined &&
		error.status >= 400 &&
		error.status < 500
	);
}

/**
 * Codes Tap uses for an unknown object: 9997 "Provided id is invalid" (what the sandbox returns,
 * with HTTP 400), 1113 and 1115 (invalid or unknown ID, per the docs), 1143/1144 charge ID invalid
 * / not found, 1159/1160 refund ID invalid / not found. A bare 404 counts too.
 */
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

/**
 * Tap's answers that a refund it was asked for does not exist (round 32, adapter important 1): 9997
 * (what `GET /v2/refunds/:unknown` answers, with HTTP 400), 1159/1160 refund ID invalid / not found,
 * or a bare 404. The ID was checked locally first (`isTapNativeId`), so "invalid" means Tap has none.
 */
const TAP_REFUND_NOT_FOUND_CODES: ReadonlySet<string> = new Set(["9997", "1159", "1160"]);

function isUnknownRefund(error: unknown): boolean {
	if (!isClientRefusal(error)) return false;
	if (error.providerCode === undefined) return error.status === 404;
	return TAP_REFUND_NOT_FOUND_CODES.has(error.providerCode);
}

/** An error's message for a log line or a reason, with URLs and credential patterns scrubbed. */
function describe(error: unknown): string {
	return scrubDiagnosticText(error instanceof Error ? error.message : String(error));
}

/**
 * A response that is not the object asked for: an identity refusal (`identityRefusal`, round 18:
 * another object, a refund of another charge, another merchant), so a refund read refused this way is
 * `foreign` to the operator's `verify-refunds`. The body is the diagnostic copy
 * (`tapDiagnosticPayload`): the merchant's order reference can be a private URL, and an error
 * travels to logs and merchant code.
 */
function identityError(message: string, body: unknown): PaymentProviderError {
	return identityRefusal(TAP_PROVIDER_ID, `tap: ${scrubDiagnosticText(message)}`, {
		body: tapDiagnosticPayload(body),
	});
}

function notConfigured(message: string): PaymentPluginError {
	return new PaymentPluginError("PROVIDER_NOT_CONFIGURED", `tap: ${message}`);
}

function rejected(
	code: ConstructorParameters<typeof PaymentPluginError>[0],
	message: string,
): PaymentPluginError {
	return new PaymentPluginError(code, `tap: ${message}`, undefined, { rejected: true });
}

/** Whether a list response has another page; a missing `has_more` on a full page counts as yes. */
/**
 * `has_more` exactly as a page sent it: `undefined` when the field is absent, `null` when it is an
 * explicit null (round 19 nit: the repeated head compares presence as well as value).
 */
function rawHasMore(page: { has_more?: boolean | null | undefined }): boolean | null | undefined {
	return Object.hasOwn(page, "has_more") ? (page.has_more ?? null) : undefined;
}

function hasMorePages(page: { has_more?: boolean | null | undefined }, count: number): boolean {
	return page.has_more ?? count >= LIST_PAGE_SIZE;
}

/**
 * A row of a page read with a cursor that is a cursor already used (its own `starting_after`
 * included), or undefined. Tap's `starting_after` is exclusive and lists newest first, so a page
 * read after a row never contains that row: one that does is a repeated or backward page, and
 * whatever it skipped was never read. Checked on every cursor-fetched page, the last one included,
 * before its `has_more` is believed. The page's own rows are still kept: they are real refunds, and
 * the callers check every row's ID and contents as for any other page (review round 11, important
 * 5). (A charge listed on two pages away from the cursors is tolerated and read once, as before.)
 */
function repeatedCursor(
	rows: readonly { id: string }[],
	used: ReadonlySet<string>,
): string | undefined {
	return rows.find((row) => used.has(row.id))?.id;
}

/**
 * The cursor for the page after `rows`, or why there is none although the list says it continues:
 * an empty page, a last row whose ID is not a well-formed Tap ID of `object` (`isTapNativeId`: it is
 * never sent as a cursor, nor quoted in the reason; review round 13, nit 2), or a last row already
 * used as a cursor (a repeated or backward page). Either way the rest of the list cannot be read, so
 * the search is incomplete, never finished.
 */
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

/** Minor units of a Tap amount, or null when it cannot be read in `currency`. */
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

/**
 * Whether a response is the object asked for: the ID that was read or created, and an `object`
 * that agrees with its ID prefix (the check the webhook verifier makes). A mismatch is never
 * credited: the caller throws a non-rejected identity error, so nothing is released either.
 */
function isTapObject(response: { id: string; object?: unknown }, id: string): boolean {
	return response.id === id && tapSignedObject(response) === tapObjectFromId(id);
}

/** The same check for a refund read by its ID, which must also belong to `chargeId`. */
function isRefundOf(refund: TapRefund, id: string, chargeId: string): boolean {
	return (
		isTapObject(refund, id) && tapObjectFromId(id) === "refund" && refund.charge_id === chargeId
	);
}

/** The merchant a Tap object reports (`reportedTapMerchant`). */
const reportedMerchant = reportedTapMerchant;

/**
 * Whose a Tap object is, against `TapOptions.merchantId` (round 18, adapter blocker 2): `own` when
 * no merchant is configured or it reports the configured one; `foreign` when it reports another;
 * `unstated` when a merchant is configured and it reports none (ownership then rests on its verified
 * parent charge).
 */
type TapOwnership = "own" | "foreign" | "unstated";

/** How many charges the known-refund read rotation remembers (`KnownRefundRotation`). */
const ROTATION_MEMORY = 1000;

/**
 * Where each charge's direct reads of known refunds the indexes omit start next (round 18, adapter
 * important 5): the last such ID read, by charge, in this provider instance's memory (at most
 * `ROTATION_MEMORY` charges, the oldest forgotten first). Candidates are read in ID order starting
 * after it and wrapping around, so with unchanged indexes and a full budget every known ID is read
 * within ceil(n / 25) passes. Freshness only: no proof rests on it. An ID the budget leaves unread
 * makes the snapshot a `"limit"`, and a restart only starts the rotation again from the first ID.
 */
class KnownRefundRotation {
	private readonly cursors = new Map<string, string>();

	/** `ids` in the order to read them for `chargeId`: sorted, starting after the cursor. */
	order(chargeId: string, ids: readonly string[]): string[] {
		const sorted = [...new Set(ids)].sort();
		const cursor = this.cursors.get(chargeId);
		if (cursor === undefined) return sorted;
		const start = sorted.findIndex((id) => id > cursor);
		return start <= 0 ? sorted : [...sorted.slice(start), ...sorted.slice(0, start)];
	}

	/** Records `id` as the last known refund read for `chargeId`. */
	record(chargeId: string, id: string): void {
		this.cursors.delete(chargeId);
		this.cursors.set(chargeId, id);
		if (this.cursors.size > ROTATION_MEMORY) {
			const oldest = this.cursors.keys().next().value;
			if (oldest !== undefined) this.cursors.delete(oldest);
		}
	}
}

/**
 * Why an actionable hosted charge cannot be the page `requested` asked for, or undefined. A
 * `src_…` source ID names the hosted page's method selection (`src_all`, `src_card`,
 * `src_sa.mada`, …). When the request asked for anything narrower than `src_all` and the charge
 * names another such source, its page offers methods the request excludes: Tap replays a reused
 * `reference.idempotent` with the original charge whatever the new body says, so a mada-only
 * request can come back with an earlier `src_all` charge. A token-funded card (`tapTokenMethod`)
 * counts as the source of its method: a card-scheme token as `src_card`, a mada token as
 * `src_sa.mada`. This is the identity check only; whether the page is actionable at all is the
 * adapter's (`isTapTokenFundedCard`, review round 13, important 2). A charge that names no source,
 * or any other payment source such as a wallet token, is no evidence either way.
 */
function hostedSourceConflict(charge: TapCharge, requested: string): string | undefined {
	if (requested === TAP_DEFAULT_SOURCE_ID) return undefined;
	// A selected card answers an unrestricted request or a request for its own method only (review
	// round 12, card case; review round 13, important 2).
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

/**
 * The outcome of one refund's own `GET /v2/refunds/:id` in a pass (round 26, adapter important 2):
 * the body Tap answered, with `foreign` saying why it is not this charge's refund (another ID,
 * object, charge or merchant) when it is not, or the failure. A body in another currency than the
 * charge is kept as it is: usability is judged against the pass's final charge (`usableDetail`).
 */
type DetailRead =
	| { kind: "body"; body: TapRefund; foreign?: string }
	| { kind: "failed"; reason: string; notFound: boolean };

/**
 * Everything one read of a charge's refunds gathered (round 26): the charge (the last read of it), its
 * refund list, and every refund GET the pass attempted, by ID, failures included. The refund search,
 * discovery, an ordinary refresh, a lookup and a lost create's recovery all read and decide from one
 * pass. A refund is read at most once per pass, whichever path asks first: a failed read is not
 * repeated until the next pass (round 26, adapter important 2), and every read counts against one
 * budget (`MAX_REFUND_READS`). Key attribution is decided from the pass alone (`keyStatements`,
 * `decideKey`), so a copy one path read is evidence on every path, whatever interrupts them.
 */
interface RefundPass {
	/** The charge read last: balances, the mapping and the final currency come from it alone. */
	charge: TapCharge;
	/**
	 * Every read of the charge this pass made, oldest first, the last one included (round 27, adapter
	 * blocker 3). Identity is judged on all of them: a key an earlier read's entry stated stays a claim
	 * when a later read omits that entry, so a reread never erases a claimant.
	 */
	charges: TapCharge[];
	listing: RefundListing;
	reads: Map<string, DetailRead>;
	/** Refund GETs made this pass. */
	used: number;
	/**
	 * Why the refund search could not vouch for every refund on the charge (a list gap, a refund it
	 * could not read, an ID it cannot read): any one keeps a lookup from completing its command.
	 */
	scanGaps: string[];
}

/** A new pass over `charge` and its listing. */
function newPass(charge: TapCharge, listing: RefundListing): RefundPass {
	return { charge, charges: [charge], listing, reads: new Map(), used: 0, scanGaps: [] };
}

/** Records a new read of the pass's charge (round 27): the latest for money, every one for identity. */
function rereadInto(pass: RefundPass, charge: TapCharge): void {
	pass.charge = charge;
	if (!pass.charges.includes(charge)) pass.charges.push(charge);
}

/** The charge's entries across every read of it in `pass`, oldest read first (round 27). */
function passEntries(pass: RefundPass): TapEmbeddedRefund[] {
	return pass.charges.flatMap((charge) => charge.refunds?.refund ?? []);
}

/** Records why the pass cannot vouch for every refund of the charge, once each (`scanGaps`). */
function scanGap(pass: RefundPass, reason: string): void {
	if (!pass.scanGaps.includes(reason)) pass.scanGaps.push(reason);
}

/**
 * `order` with every refund key the pass did not confirm marked `observed` (round 27,
 * `PaymentMoneyOperation.requestKeyAttribution`): a key is confirmed only for the refund `confirmed`
 * names under it, and only while the order's final booking of that refund is not `disputed` (round 28,
 * adapter blocker 1: opposite final states mean the pass did not identify one outcome, so its key
 * proves no owner, on a lookup's attachment, a recovery and an ordinary read alike). The engine books
 * observed operations' money but completes no command from them.
 */
function withAttribution(
	order: PaymentOrderState,
	confirmed: ReadonlyMap<string, string>,
): PaymentOrderState {
	if (order.operations === undefined) return order;
	return { ...order, operations: order.operations.map((op) => attributed(op, confirmed)) };
}

/**
 * `operation` with its key marked observed unless `confirmed` names it under that key and its booking
 * is not disputed (round 27; round 28: the public mappers already mark every key observed, so the
 * confirmed one is promoted explicitly).
 */
function attributed(
	operation: PaymentMoneyOperation,
	confirmed: ReadonlyMap<string, string> = new Map(),
): PaymentMoneyOperation {
	if (operation.kind !== "refunded" || operation.requestKey === undefined) return operation;
	if (confirmed.get(operation.id) === operation.requestKey && operation.disputed !== true)
		return { ...operation, requestKeyAttribution: "confirmed" };
	return { ...operation, requestKeyAttribution: "observed" };
}

/**
 * A refund operation whose key a verified boundary confirms (round 28, adapter important 3): the
 * refund POST's own reply, and a lookup's or recovery's owner that passed the command's whole verdict.
 * The public mappers mark every key observed; only these call sites promote it.
 */
function confirmedOperation(operation: PaymentMoneyOperation): PaymentMoneyOperation {
	if (operation.kind !== "refunded" || operation.requestKey === undefined) return operation;
	return { ...operation, requestKeyAttribution: "confirmed" };
}

/**
 * A charge's refund list as `listChargeRefunds` read it: every row of every page (and the rows the
 * first page's second read shows above the earlier head), the later copies that second read showed
 * of rows already read (`repeat`), and why the list may be missing refunds (`gap`, with its kind).
 */
/** A refund list's first page as read: its rows, whether it continues, and `has_more` as sent. */
interface FirstPage {
	rows: readonly TapRefund[];
	/** Whether the list continues (`hasMorePages`: a missing flag on a full page counts as yes). */
	more: boolean;
	/**
	 * `has_more` as the page sent it (round 18, adapter important 4): `undefined` when the page omits
	 * it, `null` when it sends an explicit null (round 19 nit: the two are compared as different).
	 */
	rawMore: boolean | null | undefined;
}

interface RefundListing {
	refunds: TapRefund[];
	/** The first page read again after a multi-page list: later copies of rows already read. */
	repeat?: TapRefund[];
	gap?: IncompleteNote;
}

/**
 * Why the order a refund search returns is always incomplete. The order is built with the same
 * checks as an order read (`discoverRefunds`: ownership, conflicts, contested copies), so every
 * undisputed listed refund and every attributable read is in it, whether or not it matched the
 * request (round 14, adapter blocker 1). But a search looks for one request's key, and the plugin
 * confirms the order with its own read before sending money again; marking it incomplete keeps the
 * order's discovery due and makes that read happen (round 13, finding A).
 */
const SEARCH_ORDER_INCOMPLETE: IncompleteNote = {
	reason: "read by a refund search for one request: the order's own read confirms the rest",
	kind: "scope",
};

/**
 * Why the order a checkout's create response shows is incomplete once it carries money (round 15):
 * a charge embeds its refunds, but a refund only the refund list shows is not in the response.
 */
const CREATE_ORDER_INCOMPLETE: IncompleteNote = {
	reason:
		"read from the checkout's create response: refunds only the refund list shows are not in it",
	kind: "scope",
};

/**
 * `operation` with the state `order` books for the same refund ID, when it books one (round 17,
 * adapter important 3): the order chose it from every checked copy (a final state over a lagging
 * pending one; pending for opposite final states), so a lookup or recovery result built from one of
 * those copies reports the same state as the order it carries. Identity, amount and keys stay
 * `operation`'s own.
 */
function withSelectedState(
	operation: PaymentMoneyOperation,
	order: PaymentOrderState | undefined,
): PaymentMoneyOperation {
	const booked = bookedRefund(operation.id, order);
	if (booked === undefined) return operation;
	const state = booked.state ?? "succeeded";
	return (operation.state ?? "succeeded") === state ? operation : { ...operation, state };
}

/** The refund operation `order` books under `id`, if any. */
function bookedRefund(
	id: string,
	order: PaymentOrderState | undefined,
): PaymentMoneyOperation | undefined {
	return order?.operations?.find(
		(candidate) => candidate.kind === "refunded" && candidate.id === id,
	);
}

/** One copy of a refund with the source it was gathered from: a listed row, or the charge's entry. */
type SourcedCopy =
	| { copy: TapRefund; source: "list" }
	| { copy: TapEmbeddedRefund; source: "entry" };

/** The listed rows among `copies`. */
function listedOf(copies: readonly SourcedCopy[]): TapRefund[] {
	return copies.flatMap((entry) => (entry.source === "list" ? [entry.copy] : []));
}

/** The charge's entries among `copies`, whatever fields (`charge_id` included) they carry. */
function entriesOf(copies: readonly SourcedCopy[]): TapEmbeddedRefund[] {
	return copies.flatMap((entry) => (entry.source === "entry" ? [entry.copy] : []));
}

/**
 * Key attribution (round 26): which refund of a charge owns an explicit request key
 * (`reference.idempotent`). It is decided in two steps, and every path consumes only their result.
 *
 * 1. Every copy that states a key is collected into one evidence set first (`keyStatements`), each
 *    with its source: a listed row, the first page's second read of it, a charge entry, a listed row
 *    that names another charge, the refund's own read, or an own read that is not usable (another
 *    currency, ID, object, charge or merchant). A copy that states a key is a claim whether or not it
 *    is usable as money: usability decides money, never whether a claim counts.
 * 2. One pure function decides each key from that set (`decideKey`): `owner(id)`, `contested(ids)` or
 *    `unresolved(ids)`. The refund search, discovery, an ordinary refresh, a lookup, a lost create's
 *    recovery, the typed evidence a mapping failure carries and the order a thrown error carries all
 *    read that decision (`applyKeyDecisions`, `completionVerdict`); no path filters the copies on its
 *    own.
 *
 * A booking keeps a key only when the decision names its refund as owner and none of that refund's
 * own copies contradicts it (`copyContradiction`). Completing a command takes more: the owner's own
 * read must positively agree on native ID, key, charge, currency and amount (`completionVerdict`).
 * Anything less withholds the key from every booking (each refund's money stays booked once under
 * its native ID), marks a gap, and leaves the lookup or recovery inconclusive.
 */
type KeySource =
	| "list"
	| "list-repeat"
	| "charge-entry"
	| "foreign-row"
	| "detail"
	| "rejected-detail";

/** One copy's statement of a key, with its source and whether the copy is usable as money. */
interface KeyStatement {
	readonly id: string;
	readonly key: string;
	readonly source: KeySource;
	readonly usable: boolean;
	/** Why the copy is not usable as this charge's refund, for reasons and gaps. */
	readonly why?: string;
}

/**
 * A key's decision (`decideKey`): no copy states it; one refund owns it; two refunds with usable
 * copies state it (`contested`); or a refund states it on a copy that is not usable, or its copies
 * state another key too (`unresolved`, with the one credible claimant when there is one).
 */
type KeyDecision =
	| { readonly kind: "none" }
	| { readonly kind: "owner"; readonly id: string }
	| { readonly kind: "contested"; readonly ids: readonly string[] }
	| { readonly kind: "unresolved"; readonly ids: readonly string[]; readonly claimant?: string };

/**
 * The claimant a copy whose ID is not a Tap refund ID stands for (round 25): it can be neither read nor
 * named, so the key it states stays unresolved while it is shown.
 */
const UNREADABLE_CLAIMANT = "(a copy whose ID is not a Tap refund ID)";

/** The explicit request key a copy states (`reference.idempotent`, trimmed), if any. */
function statedKey(copy: TapRefund | TapEmbeddedRefund): string | undefined {
	const reference = copy.reference;
	if (typeof reference !== "object" || reference === null) return undefined;
	const key = (reference as { idempotent?: unknown }).idempotent;
	if (typeof key !== "string" || key.trim() === "") return undefined;
	return key.trim();
}

/**
 * The decision for `key` from every statement of a pass (round 26). Pure: the same statements give
 * the same decision on every path. Every refund with a copy that states the key is a claimant,
 * whatever that copy's usability. A claimant is doubtful when no usable copy of it states the key,
 * when any copy of it that states the key is not usable (another currency, charge, object, merchant,
 * or an unreadable ID), or when any copy of it states another key. Two claimants with usable copies
 * contest the key; one doubtful claimant leaves it unresolved; only a single claimant that is not
 * doubtful owns it.
 */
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

/** Why `ids` cannot single out one refund for a key they all claim. */
function contestedReason(ids: readonly string[]): string {
	const named = ids.filter((id) => id !== UNREADABLE_CLAIMANT);
	const unnamed = ids.length - named.length;
	const who = [...named, ...(unnamed > 0 ? ["a copy whose ID is not a Tap refund ID"] : [])];
	return `${ids.length} refunds (${who.join(", ")}) carry this request's key: each has a copy that states it`;
}

/** What makes `id` doubtful for `key` (`decideKey`), as phrases. */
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

/** Why an unresolved key has no owner (round 26: every doubtful claimant with its doubts). */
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

/** Why a key's decision names no owner, or undefined when it names one. */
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

/**
 * Why a keyed answer cannot hand back `operation` beside the order it carries (round 20, adapter
 * important 1), or undefined when it can. The order's own currency is checked first (round 26,
 * adapter important 1: a later charge read can change it), then its booking of the refund: there must
 * be one (round 26: a confirmed refund the final order does not book is no outcome), not `disputed`
 * (opposite final states), at the operation's currency and amount (round 25), and with the request key
 * the operation carries. Only the state may differ (`withSelectedState`): the caller would otherwise
 * see one claim in the operation and another in the order used to choose its state. Such a lookup or
 * recovery is inconclusive and carries the order. Key ownership itself is decided before, by the
 * pass's one decision (`completionVerdict`).
 */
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
	// Amount and currency together (round 25, adapter important 1): equal minor units in two currencies
	// are not one amount.
	if (booked.currency !== operation.currency)
		return `refund ${operation.id} carries this request's key, but the order's copies of it show another currency`;
	if (booked.amountMinor !== operation.amountMinor)
		return `refund ${operation.id} carries this request's key, but the order's copies of it show another amount`;
	if (operation.requestKey !== undefined && booked.requestKey !== operation.requestKey)
		return `refund ${operation.id} carries this request's key, but the order's copies of it dispute the key`;
	// Another refund of the order carrying the same key (round 21, adapter blocker 3), a candidate
	// discovery learned after the search selected this one included: one command cannot have two
	// outcomes, so neither is one.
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

/** Whether a later copy of a refund only moved its state forward (round 15): pending to settled. */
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

/** Whether a refund state is final: the refund settled or failed. */
function isTerminalRefundState(state: string): boolean {
	return state === "succeeded" || state === "failed";
}

/**
 * The copy among `copies` that shows the refund in a final state, when every copy in a final state
 * shows the same one (round 16, engine item 4: states only move forward, so a final state any
 * checked copy shows outranks copies that still say pending). Undefined when none is final or the
 * final copies disagree (settled in one, failed in another): those settle nothing.
 */
function settledCopy<T extends { status: string }>(copies: readonly T[]): T | undefined {
	const final = copies.filter((copy) => isTerminalRefundState(tapRefundState(copy.status)));
	const [first] = final;
	if (first === undefined) return undefined;
	const state = tapRefundState(first.status);
	return final.every((copy) => tapRefundState(copy.status) === state) ? first : undefined;
}

/**
 * The success claimed by copies of one refund that show opposite final states (round 17, engine
 * blocker 3 and adapter blocker 3): some copy says it succeeded and another says it failed, whichever
 * sources they come from (the charge's entry, a list page, the first page's second read, the refund's
 * own read). Undefined when they do not. `copy` is the copy with the largest success, `minor` its
 * amount: the money Tap says moved, which the booking keeps reserved. No copy outranks another here:
 * a later failure does not cancel an observed success, and a success does not cancel a failure.
 */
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

/** The largest success any of `copies` reports, in minor units, or undefined (round 31). */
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

/** `body` booked while its copies show opposite final states: pending, at the claimed success. */
function opposedBody(body: TapRefund, claimed: { copy: { amount: number | string } }): TapRefund {
	return { ...body, status: "PENDING", amount: claimed.copy.amount };
}

/**
 * The body booked for opposite final states among credible listed copies that may disagree on more
 * than the state (round 18, adapter blocker 3): the claimed success's own listed copy (or the first
 * credible copy when the claim is an embedded entry), pending, at the claimed amount. When the copies
 * disagree on the keys (`reference.idempotent`, `reference.merchant`), none is kept: the reservation
 * answers no command on a disputed key. The charge's credible entries count too (round 22, adapter
 * important 3): one that states another key withholds them; one that states none is neutral.
 */
function claimedBody(
	rows: readonly TapRefund[],
	claimed: { copy: TapRefund | TapEmbeddedRefund; minor: number },
	entries: readonly TapEmbeddedRefund[] = [],
): TapRefund {
	const own = rows.find((row) => row === claimed.copy) ?? rows[0];
	if (own === undefined) throw new Error("tap: a claimed success needs a listed copy");
	const body = opposedBody(own, claimed);
	return keysAgree(rows) && entries.every((entry) => entryKeysAgree(entry, body))
		? body
		: withoutKeys(body);
}

/**
 * What to book for an ID whose copies disagree only on the state (round 16, engine item 4; round 17):
 * the final listed copy when the final copies agree (`settledCopy`), or a pending copy at the claimed
 * success when they show opposite final states (`oppositeFinals`, `opposedMinor` set). The charge's
 * entries of the ID count as copies when they agree with the listed copies on everything an entry
 * states (amount, parent, mode, currency); then only opposite finals are booked (an agreed final with
 * an entry stays withheld, as before). Undefined when the copies differ in anything else (amount,
 * parent, currency, keys) or no final state is agreed and none is opposed.
 */
function stateOnlyCopy(
	rows: readonly TapRefund[],
	currency: PaymentRefundLookupRequest["currency"],
	entries?: readonly TapEmbeddedRefund[],
	credible?: { rows: readonly TapRefund[]; entries: readonly TapEmbeddedRefund[] },
	withMerchant = false,
): { body: TapRefund; opposedMinor?: number } | undefined {
	const [first] = rows;
	if (first === undefined) return undefined;
	// The positive claim first (round 18, adapter blocker 3): opposite final states among the
	// attributable, individually credible copies reserve the largest success once, whatever else
	// those copies disagree on (amount, references). Agreement is required only for the rest.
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
			body: (entries ?? []).every((entry) => entryKeysAgree(entry, body))
				? body
				: withoutKeys(body),
			opposedMinor: opposed.minor,
		};
	}
	if (entries !== undefined) return undefined;
	const settled = settledCopy(rows);
	return settled === undefined ? undefined : { body: settled };
}

/**
 * Why an unmatched search is never `absent` on Tap: `POST /v2/refunds/list` and the charge's
 * embedded `refunds.refund[]` both lag a new refund (a refund Tap had already created was missing
 * from both), so a complete search that finds nothing still proves nothing. The plugin settles
 * such a request by replaying the same `reference.idempotent` inside Tap's 24-hour window, which
 * returns the original refund if there is one and creates it exactly once otherwise.
 */
const UNMATCHED_REASON =
	"no refund carries this request's key yet, and Tap's refund lists can lag a new refund";

/**
 * What two listed copies of one refund must agree on to count as the same record: everything the
 * money mapping reads (object, mode, parent, currency, amount, status, keys).
 */
function refundCopySignature(
	refund: TapRefund,
	currency: PaymentRefundLookupRequest["currency"],
	/**
	 * Ownership is configured (`TapOptions.merchantId`, round 19, adapter important 1): the merchant a
	 * copy reports is compared too, so a copy that only changed merchant is contested and settled
	 * through the refund's own read.
	 */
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
		...(withMerchant ? [reportedMerchant(refund) ?? null] : []),
	]);
}

/**
 * Whether listed copies agree on the keys (`reference.idempotent`, `reference.merchant`): a booking
 * built for opposite final states keeps a key only when every copy states the same one (round 18,
 * adapter blocker 3; round 19, adapter important 2: the refund's own read included).
 */
function keysAgree(rows: ReadonlyArray<Pick<TapRefund, "reference">>): boolean {
	const keys = (row: Pick<TapRefund, "reference">) =>
		JSON.stringify([
			row.reference?.idempotent?.trim() ?? null,
			row.reference?.merchant?.trim() ?? null,
		]);
	const [first] = rows;
	return first === undefined || rows.every((row) => keys(row) === keys(first));
}

/**
 * Whether a charge's own entry agrees with `read`'s keys (round 21, adapter blocker 4): an entry is a
 * summary, so a key it does not state is no disagreement; a key it states must be the read's. The
 * mapping applies the same rule (`tapEntryKeysAgree`, round 22).
 */
const entryKeysAgree = tapEntryKeysAgree;

/** `body` without its keys (`reference`), for a booking whose copies disagree on them. */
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

/** Checks a list option: a non-empty set of distinct values from `allowed`. */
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
	if (!valid) throw notConfigured(`\`${name}\` must be distinct values from ${allowed.join(", ")}`);
	return [...list];
}

function resolveOptions(options: TapOptions): ResolvedOptions {
	if (typeof options !== "object" || options === null) throw notConfigured("options are required");
	const secretKey = typeof options.secretKey === "string" ? options.secretKey.trim() : "";
	const defaultSourceId = options.defaultSourceId?.trim() || TAP_DEFAULT_SOURCE_ID;
	if (!/^src_[A-Za-z0-9_.]+$/.test(defaultSourceId)) {
		throw notConfigured("`defaultSourceId` must be a Tap source such as `src_all` or `src_card`");
	}
	// Sources that need request fields a hosted checkout never sends (review round 10, important 4).
	const unsupported = Object.entries(TAP_UNSUPPORTED_DEFAULT_SOURCES).find(
		([source]) => source.toLowerCase() === defaultSourceId.toLowerCase(),
	);
	if (unsupported !== undefined) {
		throw notConfigured(
			`\`defaultSourceId\` ${defaultSourceId} cannot back a hosted checkout: ${unsupported[1]}`,
		);
	}
	const currencies = scopedList(options.currencies, TAP_CURRENCIES, "currencies");
	const methods = scopedList(options.methods, TAP_SUPPORTED_METHODS, "methods");
	const defaultMethod = tapMethodOfSource(defaultSourceId);
	if (defaultMethod !== undefined && !methods.includes(defaultMethod)) {
		throw notConfigured(`\`defaultSourceId\` shows ${defaultMethod}, which \`methods\` leaves out`);
	}
	assertDefaultSourceCurrencies(defaultSourceId, currencies);
	return { secretKey, defaultSourceId, currencies, methods };
}

/**
 * A default source that settles in none of the configured currencies (a local method such as
 * `src_kw.knet`, or `src_eg.fawry`) would refuse every unrestricted checkout, so it is a
 * configuration error, caught at construction. One that settles in some of them refuses the others
 * per checkout, before any request.
 */
function assertDefaultSourceCurrencies(source: string, currencies: readonly TapCurrency[]): void {
	const accepted = tapSourceCurrencies(source);
	if (accepted === undefined) return;
	if (!currencies.some((currency) => accepted.includes(currency))) {
		const method = tapMethodOfSource(source);
		throw notConfigured(
			`\`defaultSourceId\` ${source}${method ? ` (${method})` : ""} takes ${accepted.join(", ")}, none of the configured \`currencies\``,
		);
	}
}

/**
 * Tap Payments provider. Checkout is a charge on Tap's hosted page (`source.id` `src_all`, or one
 * method's source); `providerOrderId` is the `chg_…` ID; capture is automatic. Refunds are
 * `POST /v2/refunds` with a per-request `post.url`. Webhooks are verified by `hashstring`.
 */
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
	/** The configured sub-merchant (round 18, adapter blocker 2): ownership is checked against it. */
	const expectedMerchant = options.merchantId?.trim() || undefined;
	/** Ownership is configured: copies are compared on the merchant they report too (round 19). */
	const owned = expectedMerchant !== undefined;
	/** Whose a Tap object is (`TapOwnership`). Without a configured merchant, everything is own. */
	const ownership = (value: { [key: string]: unknown }): TapOwnership => {
		if (expectedMerchant === undefined) return "own";
		const reported = reportedMerchant(value);
		if (reported === undefined) return "unstated";
		return reported === expectedMerchant ? "own" : "foreign";
	};
	/**
	 * A listed copy that is individually credible as `charge`'s refund (round 18): its object agrees
	 * with its ID, it names this charge, it is in the charge's currency, and it reports no other
	 * merchant. Discovery and the refund search use this one test (round 23).
	 */
	const credibleRowOf = (charge: TapCharge, row: TapRefund): boolean =>
		tapSignedObject(row) === "refund" &&
		row.charge_id === charge.id &&
		row.currency === charge.currency &&
		ownership(row) !== "foreign";
	/**
	 * A charge entry that is individually credible (`tapCredibleEntry`): no other parent or mode, a
	 * summary that agrees with the ID and currency, and no other merchant. The mapping's key comparison
	 * uses the same test (round 23, adapter important 1).
	 */
	const credibleEntryOf = (charge: TapCharge, entry: TapEmbeddedRefund): boolean =>
		tapCredibleEntry(entry, charge, client.liveMode, expectedMerchant);
	/** Why a listed row of `charge` is not usable as its refund, or undefined when it is (round 26). */
	const rowDoubt = (charge: TapCharge, row: TapRefund): string | undefined => {
		if (row.charge_id !== charge.id) return "a list row that names another charge";
		if (!isTapNativeId(row.id, "refund")) return "a list row whose ID is not a Tap refund ID";
		if (tapSignedObject(row) !== "refund") return "a list row whose object contradicts its ID";
		if (row.currency !== charge.currency) return "a list row in another currency";
		if (ownership(row) === "foreign") return "a list row that reports another merchant";
		return undefined;
	};
	/** Why a charge entry is not credible as `charge`'s refund (`credibleEntryOf`), or undefined. */
	const entryDoubt = (charge: TapCharge, entry: TapEmbeddedRefund): string | undefined => {
		if (!isTapNativeId(entry.id, "refund")) return "a charge entry whose ID is not a Tap refund ID";
		const conflict =
			tapEmbeddedRefundConflict(entry, charge, client.liveMode) ??
			tapEmbeddedRefundContradiction(entry, charge.currency) ??
			(ownership(entry) === "foreign" ? "it reports another merchant" : undefined);
		return conflict === undefined ? undefined : `a charge entry that is not credible (${conflict})`;
	};
	/** Why a refund's own read is not usable for `charge` (another ID, object, charge, merchant or currency). */
	const detailDoubt = (
		charge: TapCharge,
		read: Extract<DetailRead, { kind: "body" }>,
	): string | undefined => {
		if (read.foreign !== undefined) return `its own read, which ${read.foreign}`;
		if (read.body.currency !== charge.currency) return "its own read, which is in another currency";
		return undefined;
	};
	/**
	 * Every copy in `pass` that states a request key (round 26), each with its source and whether it is
	 * usable as money: every listed row and every row of the first page's second read (one naming
	 * another charge is a `"foreign-row"`), every entry of every read of the charge (round 27: an earlier
	 * read's entries too, judged against the charge read last), and every refund read the pass made,
	 * usable or not. Collected before anything is decided, from the pass alone, so the
	 * same copies give the same statements on every path.
	 */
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
		// Every read of the charge (round 27, adapter blocker 3), each entry judged against the charge read
		// last: a claim an earlier read stated is not erased by a later read that omits it.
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
	/**
	 * Why the copies of refund `id` in `pass` contradict each other or the charge (round 26), or
	 * undefined: a listed row naming another charge, in another currency, of another object or
	 * merchant; a charge entry, of any read of the charge in the pass (round 27), that is not credible; its own read answering for something else, in
	 * another currency, or stating no request key; or copies that show different amounts. States may
	 * differ (they only move forward); everything a booking's identity rests on may not.
	 */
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
	/**
	 * Whether `request`'s command may complete from this pass (round 26: positive identity), and from
	 * which refund. The key's decision must name one owner (`decideKey`); the refund search must have
	 * vouched for every refund (`RefundPass.scanGaps`); request and charge must share a currency; no copy
	 * of the owner may contradict it (`copyContradiction`); and the owner's own read in this pass must
	 * positively agree on native ID, key, charge, currency and amount. The lookup, a lost create's
	 * recovery and the key the orders they carry keep (`applyKeyDecisions`) all use this one verdict.
	 */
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
	/**
	 * Whether the pass positively identifies refund `id` as the one owner of `key` (round 27): the key's
	 * decision names it (`decideKey`), the pass vouched for every refund it could see
	 * (`RefundPass.scanGaps`: nothing visible was left unread), no copy of it contradicts it
	 * (`copyContradiction`), and its own read in this pass is usable and states the same key. The
	 * request's own key needs the command's whole verdict on top (`completionVerdict`). Only a key that
	 * passes is carried as confirmed (`confirmedKeys`); every other stays observed.
	 */
	const positiveIdentity = (pass: RefundPass, id: string, key: string): boolean => {
		const decision = decideKey(keyStatements(pass), key);
		if (decision.kind !== "owner" || decision.id !== id) return false;
		if (pass.scanGaps.length > 0 || copyContradiction(pass, id) !== undefined) return false;
		const read = pass.reads.get(id);
		if (read?.kind !== "body" || detailDoubt(pass.charge, read) !== undefined) return false;
		return statedKey(read.body) === key;
	};
	/**
	 * The keys the pass confirms, by refund ID (round 27): for `request`'s own key, the refund its
	 * command may complete from (`completionVerdict`); for any other key a booked body states, its owner
	 * when the pass positively identifies it (`positiveIdentity`). Run after discovery has recorded what
	 * it could not read, on the bodies about to be mapped. A plain refresh reads no refund on its own
	 * when the indexes agree, so it confirms nothing: its keys are observed, its money is booked, and a
	 * command waits for the sweep's lookup.
	 */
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
	/**
	 * Applies the pass's key decisions to the bodies about to be booked (round 26), in place, and says
	 * why each withheld key is withheld (a gap). A body keeps its key only when the key's decision names
	 * its refund as owner and no copy of that refund contradicts it; for `request`'s own key, only when
	 * the command may complete (`completionVerdict`), so an order a lookup or recovery carries never
	 * completes the command its answer leaves open. Every other body loses its keys (`withoutKeys`) and
	 * stays booked once under its native ID. Run on every path that books bodies, before any order, typed
	 * evidence or attachment is built from them.
	 */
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
	/**
	 * Refund `id`'s own `GET /v2/refunds/:id`, made at most once per pass (round 26, adapter important
	 * 2): an ID the pass already attempted answers with its outcome, a failure included, without a
	 * request; otherwise the read counts against the pass's budget (`MAX_REFUND_READS`) and its outcome
	 * is kept for every later path. Undefined when the budget is spent. Never logs: each caller reports
	 * what the outcome means for it.
	 */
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
			read = { kind: "failed", reason: describe(error), notFound: isNotFound(error) };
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
			/**
			 * The keys the pass confirmed, by refund ID (round 27, `confirmedKeys`). Every other refund key
			 * the order carries is marked observed (`withAttribution`); absent, every key is.
			 */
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
		// The whole ID, before any request (round 15): a value that cannot name a Tap charge or
		// authorization is refused locally, and never quoted.
		if (!isTapNativeId(chargeId, "charge") && !isTapNativeId(chargeId, "authorize"))
			throw rejected("INVALID_RESOURCE_ID", "the order ID is not a Tap charge or authorization ID");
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
			throw identityError("retrieved charge identity mismatch", charge);
		}
		// Another sub-merchant's charge is never this order's (round 18, adapter blocker 2). A charge
		// that states no merchant is the order's own by its ID: the plugin created it.
		if (ownership(charge) === "foreign") {
			throw identityError("the retrieved charge belongs to another merchant", charge);
		}
		return charge;
	}

	/**
	 * `POST /v2/refunds/list` filtered by charge, newest first, as full refund objects, at most
	 * `MAX_REFUND_LIST_PAGES` pages. A charge with no refunds is an empty list (the client maps
	 * Tap's 1251 when every entry of its envelope carries it). Every row is returned as listed,
	 * including a row naming another parent: in a list filtered by this charge such a row
	 * contradicts what the charge says about that ID, so the callers decide what it means. `gap`
	 * says why the list was not read to its end: a page that could not be read (the first one
	 * included), a page read with a cursor that repeats a used cursor (see `repeatedCursor`), or a
	 * page that says more follow but gives no way to reach them (see `nextCursor`), all `"gap"`; or
	 * the page bound, `"limit"`. The rows of every page read are returned either way, the page that
	 * repeats a cursor included: they are real refunds, and only what follows them is unknown. A
	 * repeated row is a second copy of an ID the callers already group and compare (review round 11,
	 * important 5). No gap only says every page was read: the list still lags new refunds.
	 *
	 * Pages are separate requests with no shared snapshot. Tap's cursor is exclusive and newest
	 * first, so a later page lists only refunds older than the rows already read: a refund created
	 * while the pages are read should only appear above the first row. A later page can show a refund
	 * in a later state than page one would have, which the complete-snapshot promise allows (states
	 * may lag toward pending, never the reverse). After a list that took more than one page, the first
	 * page is read once more (`rereadHead`, rounds 15 and 16), at the page bound too: every row it
	 * shows that the earlier pages did not, wherever it sits on the page, joins `refunds` (a refund
	 * seen is real money, never discarded), the later copies of rows already read come back as
	 * `repeat` for discovery to compare, and any change of membership (a new row anywhere, a head that
	 * moved, rows shown again out of their earlier order) or a failed second read makes the result a
	 * `"gap"`, which outranks the bound's `"limit"`: a list cut at the bound is `"limit"` only when the
	 * second read confirms its first page unchanged. A single-page list needs no second read, so
	 * ordinary orders cost one list call (review round 14, adapter blocker 2).
	 *
	 * A refund that becomes visible on the list only after a newer one (no page ever shows it while
	 * the newer one does) cannot be told apart from one that does not exist: no single read detects
	 * it (round 16, adapter important 10). A refund the engine already booked keeps its booking, and
	 * a hint (`ctx.knownRefunds`) is never booked on its own.
	 */
	async function listChargeRefunds(chargeId: string): Promise<RefundListing> {
		const refunds: TapRefund[] = [];
		const used = new Set<string>();
		let startingAfter: string | undefined;
		/** The first page as read: what its second read must show again (round 17, adapter blocker 5). */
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
							? `listing refunds failed: ${describe(error)}`
							: `listing refunds failed on page ${page + 1}: ${describe(error)}`,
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
		// The page bound (round 16, docs review): the first page is read again here too, and the bound
		// is reported only when that read confirms the head; any change it shows is a gap.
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

	/**
	 * The listing of a multi-page refund list after its first page is read again (rounds 15 and 16):
	 * every row of the second read whose ID the earlier pages did not show joins `refunds`, wherever
	 * it sits on the page (new refunds, kept: real money); the rows it shows again come back as
	 * `repeat` (later copies, which discovery compares with the ones read first); and the result is a
	 * `"gap"` when the page's membership changed: a new row anywhere on it ("the list changed while its
	 * pages were read"), an earlier head that is no longer first, rows shown again out of their earlier
	 * order, a page that shows fewer rows than the first read of it or no longer says more follow
	 * (round 17, adapter blocker 5: a truncated head is not a confirmed one), a `has_more` flag that is
	 * not the one the first read sent (round 18: present or missing, and its value, compared as sent;
	 * the page-size default drives ordinary traversal only), or a second read that failed. Unchanged
	 * means the same rows, in the same order, with the same pagination evidence.
	 */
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
					reason: `re-reading the refund list's first page failed: ${describe(error)}`,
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
		// The rows shown again must be the earlier first page's rows, in the same order, all of them,
		// with the same pagination evidence: the same `has_more` as sent, present or not (round 18,
		// adapter important 4: an explicit `true` that comes back missing is a difference, whatever
		// the page-size default would infer).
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

	/**
	 * Why the listed copies of refund `id` (every page, gathered before anything is decided) cannot
	 * be taken as listed, or undefined when they agree with each other and with the charge: a copy
	 * whose object contradicts its ID, names another parent, or is in another currency; copies that
	 * disagree with each other (`refundCopySignature`); or, for an ID the charge embeds, any of its
	 * entries that contradicts the charge (`embeddedConflict`), is in another currency, or has an
	 * amount other than the listed one. (A listed state other than the embedded one is handled by
	 * `discoverRefunds` on its own: it keeps the refund reserved rather than withheld.)
	 */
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

	/**
	 * Why the charge's entries for one refund ID cannot be booked on their own word: any of them
	 * names another parent or the other mode (`tapEmbeddedRefundConflict`), or has a summary whose
	 * `object` or currency contradicts the refund ID or the charge (`tapEmbeddedRefundContradiction`),
	 * wherever it sits among the copies. All copies of an ID are judged together, so the answer does
	 * not depend on their order, and the ID is read on its own once (review round 11, important 4).
	 * A contradictory summary the charge alone lists is settled the same way, through the refund's own
	 * read, instead of making the whole charge unreadable (review round 12, contradictory summaries).
	 */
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

	/**
	 * The charge's refunds as full objects, read from every page of the refund list, the IDs among
	 * them that are the refund's own `GET /v2/refunds/:id` copy (`verified`), the IDs whose embedded
	 * entry must be withheld (`withheld`), and why the result may be missing refunds (`gaps`). Those
	 * that `charge.refunds.refund[]` does not list (it can miss some, e.g. after a lost notification)
	 * add operations; those it lists only lend their references, which embedded entries lack.
	 *
	 * Every listed copy is gathered by ID before anything is decided, so the answer does not depend
	 * on the order the pages arrive in. An ID whose copies contradict each other or the charge (see
	 * `listedRefundConflict`) is resolved only through its own refund read, and that read, checked
	 * against this charge and its currency, is stored by ID and stands for the refund over every
	 * listed copy. Without a consistent read the conflict is carried forward: an embedded entry is
	 * withheld (`withheldRefundIds`), never booked as uncontested, and an unlisted refund is left
	 * out. For an ID the charge does not embed, a row that names another parent, when no copy
	 * places the ID on this charge, is another charge's refund and is skipped. A row on this charge
	 * that is in another currency or has an object that contradicts its ID is resolved through its
	 * own read like any other conflict when its ID is a refund ID, so a malformed list row never
	 * hides a refund whose own read is available (review round 10, important 7); without that read
	 * it is left out.
	 *
	 * An embedded entry whose listed copy agrees on the amount but reports another canonical state
	 * (a refund that settled between the charge read and the list read) is read on its own as well
	 * (review round 10, important 1). Without that read the listed copy is passed on and
	 * `fromTapCharge` keeps the money reserved and marks the snapshot incomplete.
	 *
	 * An embedded entry that names another parent or the other mode (`tapEmbeddedRefundConflict`),
	 * or whose summary contradicts its refund ID or the charge's currency
	 * (`tapEmbeddedRefundContradiction`), with no listed copy is resolved through its own read too;
	 * without one it is withheld, named in the snapshot's gap (review round 12, contradictory
	 * summaries). An ID that is not a well-formed Tap refund ID is never read, named or logged: a
	 * listed row with one is passed on for `fromTapCharge`, which counts it and its claimed success
	 * without naming it (review round 13, important 4), and withholds an entry with one. The
	 * charge's entries are grouped by ID before anything is decided, so an ID with one entry of this
	 * charge and one naming another is contested whichever comes first, is read once, and that read
	 * stands for it once (review round 11, important 4).
	 *
	 * An unlisted refund that names this charge is this charge's refund, in its mode: the charge was
	 * read with this key (the client checks its mode), and the client refuses a list with a row that
	 * states the other mode. A row whose copies agree and that the charge embeds is therefore taken as
	 * listed, settled or not, whether or not it states `live_mode`, without a read of its own (review
	 * round 14, decision 3; round 15, important 8): a pending state that lags its settlement is what
	 * the complete-snapshot promise allows, and the engine reads every refund it holds open on its own.
	 * A row the charge does not embed (live sandbox round 11, F11-1: one rewritten list booked a refund
	 * Tap does not have; round 19, adapter blocker 1 and important 3), settled, pending or failed, is
	 * booked without its own read only when the engine already books it in exactly that state and
	 * amount, and otherwise only from its own read; the charge's refund summary only detects missing
	 * money. A read that fails, answers for another refund, or that the budget leaves unmade leaves it
	 * out as a gap. A known refund the indexes omit whose own read Tap
	 * answers "not found" is omitted without a gap: the engine raises its unshown-refund hold. Reads resolve contested copies (and
	 * an embedded entry whose listed copy reports another state); they stop at `MAX_REFUND_READS`, and
	 * a contested row that needed one past that is left out (or withheld).
	 *
	 * Reads go first to refunds the engine does not already know as listed (`ctx.knownRefunds`: a
	 * different state or amount, or not booked at all), so each pass verifies something new (review
	 * round 14, decision 3). The hint only orders the reads; it never stands in for one.
	 *
	 * `pass` holds the charge, its refund list and every refund read already made on this pass (a
	 * refund search's included, failures too): a usable read stands for its ID like this function's own
	 * reads, an attempted ID is never read twice in one pass (round 26, adapter important 2), and every
	 * read counts against the pass's one budget. The list's second read of
	 * its first page (`RefundListing.repeat`, round 15) holds later copies of rows already read: a copy
	 * that only moved its state forward (pending to settled, same amount and identity) stands for the
	 * row; any other difference makes the ID contested, settled through its own read.
	 *
	 * A refund list that fails, on its first page or a later one, or stops early (`listChargeRefunds`
	 * `gap`) keeps every row already read: they are real refunds. Each such gap, and each refund on
	 * this charge left out above, is reported in `gaps` with its kind (round 15), grouped by cause with
	 * at most a few IDs named (`tapRefundIdPreview`), and the order snapshot is then marked
	 * `incomplete`: it proves nothing about the refunds it does not show, so it can never clear a
	 * discrepancy that a refund it could not read established (review round 9, blocker 2). A list cut
	 * at the page bound is returned as `historyLimit` instead (`FromTapChargeOptions.historyLimit`).
	 * Withheld embedded entries mark it too, in `fromTapCharge`. Log lines are scrubbed: a malformed
	 * entry can carry a URL where its parent ID belongs.
	 *
	 * Tap's charge read, list pages and refund reads share no snapshot, so a result combines several
	 * moments. A refund's own read that only moved its state forward from a listed or embedded copy
	 * read first (pending to settled or failed, the same amount) is a fresher observation of the same
	 * refund: it stands for the refund and the result stays complete (round 15: states may lag toward
	 * pending, never the reverse). A read that differs in any other way (another amount, a settled
	 * copy now pending, a success now failed) contradicts an earlier copy: the read still stands for
	 * the refund, and the snapshot is a `"gap"` ("changed between reads") so the engine revisits it
	 * (review round 13, blocker 1). Copies that do not describe a refund of this charge in its currency
	 * (another parent, a contradicting `object` or currency) are not compared: they are
	 * contradictions, settled by the read, not earlier states.
	 *
	 * `attributable` holds every well-formed refund ID a listed row places on this charge, whatever
	 * else is contested about it (copies that disagree, a failed read, an embedded copy naming
	 * another parent). `fromTapCharge` names them on every money discrepancy, so a refund discovery
	 * left out still needs a fresh read before the engine's block clears (review round 13, blocker 2).
	 *
	 * `undated` holds the IDs whose copies this observation read (listed, embedded, the list's second
	 * read of its first page, its own read) state different creation times: `fromTapCharge` gives their
	 * operations no `createdAt`, since no copy can be preferred (review round 14, adapter important 7;
	 * round 15).
	 */
	async function discoverRefunds(
		pass: RefundPass,
		ctx: ProviderContext,
		/**
		 * The request a lookup or recovery answers, when there is one: its key stays on a booking only
		 * when the command may complete from this pass (`applyKeyDecisions`, round 26).
		 */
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
		/** The keys the pass confirms, by refund ID (`confirmedKeys`, round 27). */
		confirmed: Map<string, string>;
		historyLimit?: string;
	}> {
		const { charge } = pass;
		/**
		 * The charge's entries, every copy of an ID together: no copy hides another. An entry whose ID
		 * is not a Tap refund ID is never read or named here: `fromTapCharge` withholds it unnamed
		 * (review round 12, nit 3).
		 */
		const embedded = new Map<string, TapEmbeddedRefund[]>();
		for (const entry of charge.refunds?.refund ?? []) {
			if (!isTapNativeId(entry.id, "refund")) continue;
			const group = embedded.get(entry.id);
			if (group) group.push(entry);
			else embedded.set(entry.id, [entry]);
		}
		/** Individually read bodies, by ID: they win over every listed copy of the same ID. */
		const verifiedBodies = new Map<string, TapRefund>();
		/** Listed copies passed on as they are, one per ID. */
		const listedBodies = new Map<string, TapRefund>();
		const withheld = new Set<string>();
		const gaps: IncompleteNote[] = [];
		let historyLimit: string | undefined;
		const warn = (message: string) => ctx.logger.warn(scrubDiagnosticText(message));
		/** Refunds left out of the result, by cause: summarized once at the end. */
		const leftOut = new Map<string, string[]>();
		/** A refund on this charge that is left out of the result, reported as a gap. */
		const leaveOut = (id: string, why: string): void => {
			const ids = leftOut.get(why);
			if (ids) ids.push(id);
			else leftOut.set(why, [id]);
		};
		const currency = charge.currency as PaymentRefundLookupRequest["currency"];
		/** Listed copies by well-formed refund ID, every page gathered before anything is decided. */
		const copies = new Map<string, TapRefund[]>();
		/** Listed rows whose ID is not a Tap refund ID: passed on unnamed (see `fromTapCharge`). */
		const unreadableRows: TapRefund[] = [];
		/** Refund IDs listed on this charge, whatever else is contested (review round 13, blocker 2). */
		const attributable = new Set<string>();
		/**
		 * Refunds whose own read contradicts an earlier copy beyond a forward state change (review
		 * round 13, blocker 1; round 15).
		 */
		const changed: string[] = [];
		/** Refunds booked in the final state some listed copies show while others still say pending. */
		const disputedStates: string[] = [];
		/**
		 * Refunds whose copies show opposite final states (round 17): booked pending at the claimed
		 * success, which `fromTapCharge` keeps reserved and reports as a gap.
		 */
		const opposed = new Map<string, number>();
		/**
		 * New listed refunds whose copies show opposite final states and that nothing identifies (round
		 * 20, adapter blocker 1): left out, the claimed success held as unexplained money.
		 */
		const unidentified = new Map<string, number>();
		/** Later copies the list's second read of its first page showed, kept for comparisons. */
		const later = new Map<string, TapRefund[]>();
		/**
		 * Listed copies a later copy replaced because it only moved the state forward (round 15), kept
		 * so their creation times still count (round 16, adapter nit) and their states are compared.
		 */
		const superseded = new Map<string, TapRefund[]>();
		/**
		 * A listed copy that is individually credible as this charge's refund (round 18): its object
		 * agrees with its ID, it names this charge, it is in the charge's currency, and it reports no
		 * other merchant.
		 */
		const credibleRow = (row: TapRefund): boolean => credibleRowOf(charge, row);
		/**
		 * An embedded entry that is individually credible (`tapCredibleEntry`): no other parent or mode,
		 * a summary that agrees with the ID and currency, and no other merchant.
		 */
		const credibleEntry = (entry: TapEmbeddedRefund): boolean => credibleEntryOf(charge, entry);
		/**
		 * Whether the charge's own entries identify `id` (round 21, adapter blockers 5 and 6): at least
		 * one of them is individually credible (`credibleEntry`). A foreign or wrong-currency entry under
		 * the ID names nothing, so it never turns a list-only claim into a named operation.
		 */
		const identifiedByEntry = (id: string): boolean => (embedded.get(id) ?? []).some(credibleEntry);
		/**
		 * The copies of `id` read before its own read that describe a refund of this charge in its
		 * currency (`credibleRow`, `credibleEntry`): listed rows naming this charge (the second read of
		 * the first page included), and the charge's entries from every read of the charge in the pass
		 * (round 29, adapter blocker 1: an earlier read's entry is judged against the charge read last,
		 * as for identity, so a reread that shows another final state never erases the earlier one).
		 */
		const comparableCopies = (id: string): SourcedCopy[] => [
			...[...(copies.get(id) ?? []), ...(later.get(id) ?? []), ...(superseded.get(id) ?? [])]
				.filter(credibleRow)
				.map((copy) => ({ copy, source: "list" as const })),
			...passEntries(pass)
				.filter((entry) => entry.id === id && credibleEntry(entry))
				.map((copy) => ({ copy, source: "entry" as const })),
		];
		/** Refunds whose own read Tap answered "not found" (F11-1). */
		const missing = new Set<string>();
		/**
		 * The refund's own read through the pass (`readDetail`: at most once per pass, a failure
		 * included), kept only when it is consistent with this charge and currency. A read that fails or
		 * answers for another object, charge or merchant books nothing; whatever key it states is still a
		 * statement of the pass (`keyStatements`).
		 */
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
		/**
		 * Records a read of `id` already checked against this charge, comparing it to the copies. A
		 * forward state change is a fresher observation; anything else contradicts a copy, and the
		 * snapshot is a gap. States only move forward (round 16, engine item 4): a read that still says
		 * pending or unknown while a checked copy of the same amount already shows the refund settled
		 * or failed lags that copy, so the copy's terminal state is booked (still a gap, so the engine
		 * reads again). Opposite final states among the read and the copies (round 17, engine blocker
		 * 3): the read's own state is not taken either way; the refund is booked pending at the claimed
		 * success (`oppositeFinals`), kept reserved, and the snapshot is a gap.
		 */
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
				// Keys only where every listed copy and the read agree (round 19, adapter important 2):
				// no source attributes the claimed success to a key the copies dispute. A charge entry that
				// states another key disputes it too (round 22, adapter important 3); one stating none is
				// neutral. Each copy keeps the source it was gathered from (round 23, adapter important 2):
				// a charge summary that also carries its parent's `charge_id` is still a summary.
				const listedCopies = listedOf(sourced);
				const entryCopies = entriesOf(sourced);
				const opposedRead = opposedBody(fresh, contested);
				const body =
					keysAgree([...listedCopies, fresh]) &&
					entryCopies.every((entry) => entryKeysAgree(entry, fresh))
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
			// The final state booked keeps the read's keys only when every credible copy supplying that
			// state agrees with them (round 20, adapter blocker 3; round 22, adapter blocker 4: also when
			// the read itself is already final): otherwise no source attributes the final state to the
			// read's request, the keys are withheld, and the snapshot is a gap (`changed`), so the next
			// pass reads it again and a keyed lookup stays inconclusive. Round 21 (adapter blocker 4): the
			// charge's own entries count too, parent field or not; a summary that states no key is
			// neutral, one that states another key withholds them. The money stays booked once, under
			// the native ID.
			const selected = settled === undefined ? freshState : tapRefundState(settled.status);
			const terminalSourced = isTerminalRefundState(selected)
				? sameAmountSourced.filter((entry) => tapRefundState(entry.copy.status) === selected)
				: [];
			const terminalSources = terminalSourced.map((entry) => entry.copy);
			// Sorted by the source each copy was gathered from (round 23, adapter important 2), never by
			// whether it carries `charge_id`: a summary that names its parent stays neutral about keys it
			// omits.
			const listedSources = listedOf(terminalSourced);
			const entriesAgree = entriesOf(terminalSourced).every((entry) =>
				entryKeysAgree(entry, fresh),
			);
			// A read that supplies its own final state carries its own keys: only a copy in that state that
			// states another key disputes them (a copy that omits one is neutral, as a lagging list row
			// is). A state borrowed from another copy needs every supplying listed copy to agree in full.
			const keysHold =
				settled === undefined
					? terminalSources.every((copy) => entryKeysAgree(copy, fresh))
					: keysAgree([...listedSources, fresh]) && entriesAgree;
			const stated = settled === undefined ? fresh : { ...fresh, status: settled.status };
			const body = keysHold ? stated : withoutKeys(stated);
			verifiedBodies.set(id, body);
			if (contradicts || !keysHold) changed.push(id);
			return body;
		};
		/**
		 * The pass's read plan (round 22, adapter important 5 and 6, residual u4), set below once every
		 * copy is gathered: the IDs that need their own GET, in rotation order, and the ones the budget
		 * grants a read this pass.
		 */
		let plan: string[] = [];
		let granted = new Set<string>();
		let cursor = -1;
		/**
		 * Whether `id` may be read now: the budget grants it, or (a read the plan did not foresee) reads
		 * remain.
		 */
		const mayRead = (id: string): boolean =>
			pass.reads.has(id) ||
			(pass.used < MAX_REFUND_READS && (granted.has(id) || !plan.includes(id)));
		/**
		 * The refund's own read in its planned turn, recorded in the rotation before it is made (round 20,
		 * adapter important 4; round 22): every attempted read moves the cursor, whatever class the ID
		 * is in, and a read that fails still uses its turn.
		 */
		const readTurn = (id: string) => {
			const at = plan.indexOf(id);
			if (at > cursor) {
				cursor = at;
				rotation.record(charge.id, id);
			}
			return read(id);
		};
		/**
		 * Records a required own read of `id` that did not succeed as a scan gap at the point of the
		 * attempt (round 28, adapter important 1): it failed, answered for something else, or the budget
		 * denied it. Whatever a fallback then books for the ID from its copies, the pass did not examine
		 * it, so no lookup, recovery or confirmed key may rest on the pass. The search's own scope marker
		 * stays separate (it is added to the order only), and agreeing indexes still need no read.
		 */
		const unexamined = (id: string, denied: boolean): void =>
			scanGap(
				pass,
				`${tapRefundIdPreview([id])} needed its own read, which ${denied ? `the read budget of ${MAX_REFUND_READS} denied` : "did not succeed"}`,
			);
		/**
		 * Resolves a contested ID through its read; without one, withholds its embedded entry (which
		 * `fromTapCharge` reports as incomplete) or leaves the unlisted refund out.
		 */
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
			// Copies that show opposite final states (round 17, adapter blocker 3), wherever they come
			// from: booked pending at the claimed success, kept reserved; `fromTapCharge` reports the gap.
			// Only for an identified refund (round 20, adapter blocker 1): an individually credible entry
			// of the charge (round 21: never a foreign or wrong-currency one) or a refund the engine
			// already books under this ID. A new ID only the list shows is left out, its claimed success
			// held as unexplained money (`UNIDENTIFIED_OPPOSED`).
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
			// Listed copies that disagree only on the state, with an agreed final one: that state is
			// booked (states only move forward), and the disagreement keeps the snapshot a gap. A settled
			// state the pass does not corroborate is never booked from the list alone (F11-1).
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
				// Never read, named or logged; `fromTapCharge` counts it and what it claims.
				unreadableRows.push(refund);
				continue;
			}
			if (refund.charge_id === charge.id) attributable.add(refund.id);
			const rows = copies.get(refund.id);
			if (rows) rows.push(refund);
			else copies.set(refund.id, [refund]);
		}
		// The first page read again (round 15): a later copy that only moved its state forward stands
		// for the row; any other difference is one more copy, which makes the ID contested. A copy whose
		// ID is not a Tap refund ID joins that ID's other copies (round 17, adapter important 2):
		// `fromTapCharge` counts their largest credible success once, unnamed.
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
		// Reads this pass already made (the refund search's) stand for their IDs like this function's own,
		// once every copy is gathered. Key statements need no recording: they are collected from the pass
		// when the decisions are applied (`applyKeyDecisions`, round 26).
		for (const [id, outcome] of pass.reads)
			if (isTapNativeId(id, "refund") && outcome.kind === "body" && outcome.foreign === undefined)
				adopt(id, outcome.body);
		/** Whether the engine already knows `row`'s refund in the listed state and amount. */
		const known = (row: TapRefund | undefined): boolean => {
			const hint = row === undefined ? undefined : ctx.knownRefunds?.get(row.id);
			return (
				hint !== undefined &&
				row !== undefined &&
				hint.state === tapRefundState(row.status) &&
				hint.amountMinor === minorOrNull(row.amount, currency)
			);
		};
		// Identity of a new listed refund the charge does not embed (live sandbox round 11, F11-1; round
		// 19, adapter blocker 1 and important 3). A charge's refund total proves an amount, never which
		// refund carries it, so the summary only detects missing money (`fromTapCharge`). A row is
		// booked without its own read only when the engine already books that ID in the listed state
		// and amount (`known`: an earlier read verified it, so the row books nothing new). Any other
		// such row, settled, pending, unknown or failed, is read on its own and booked only from that
		// read: a list-only pending row reserves nothing and a list-only failure releases nothing on the
		// list's word alone. A read that fails or answers for another refund leaves it out as a gap,
		// visible to the next pass.
		/** Whether a listed copy the charge does not embed may be booked without its own read. */
		const corroborated = (row: TapRefund): boolean => known(row);
		// One read plan for the pass (round 22, adapter important 5 and 6, residual u4): every refund that
		// needs its own GET, whatever its class, shares the read budget in one rotation per charge on
		// this instance (`KnownRefundRotation`). A listed ID is planned by the predicate the loop below
		// acts on (`wantsRead`): copies in conflict, a row the pass cannot corroborate, or a charge entry
		// in another state than the listed copy, a refund the engine already books included. An
		// embedded-only ID is planned when its entries contradict the charge, and a known refund the
		// indexes omit when the list was read to its end. The budget grants reads in rotation order, so
		// with unchanged indexes and a full budget every planned ID is read within ceil(n / 25) passes
		// on one warm instance; an ID left unread stays a gap (or a `"limit"`, for a known omitted one).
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
				// Not on the charge: it can only add an operation, and only on consistent evidence.
				const own = rows.filter((row) => row.charge_id === charge.id);
				if (own.length === 0) continue;
				const plausible = own.some(
					(row) => tapSignedObject(row) === "refund" && row.currency === charge.currency,
				);
				if (!plausible) {
					const why = own.some((row) => tapSignedObject(row) !== "refund")
						? "its object contradicts its ID"
						: "currency mismatch";
					// A refund ID on this charge may still have a consistent read of its own.
					if (tapObjectFromId(id) === "refund") await resolve(id, why);
					else leaveOut(id, why);
					continue;
				}
			}
			const conflict = listedRefundConflict(rows, entries, charge);
			if (conflict !== undefined) {
				// The positive claim comes from the attributable, individually credible copies (round
				// 18, adapter blocker 3); agreement on the rest is required only when there is none.
				const credible = {
					rows: rows.filter(credibleRow),
					entries: (entries ?? []).filter(credibleEntry),
				};
				// Opposite final states among the individually attributable copies first (round 20, adapter
				// blocker 2): an unrelated copy (another merchant, object or currency) never suppresses the
				// claim the credible copies make. The credible claim is kept once; the other copy's amount
				// is not part of it.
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
						: // A state agreed among the copies is booked only when every copy is credible: a copy
							// of another merchant, object or currency contradicts the rest (round 18, adapter
							// blocker 2).
							entries === undefined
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
				// The same amount in another state: whichever read was older, the refund's own read
				// settles it. Without one, `fromTapCharge` keeps the money reserved, incomplete.
				const differs = entries.some(
					(entry) => tapRefundState(entry.status) !== tapRefundState(refund.status),
				);
				if (differs) {
					if (!mayRead(id)) unexamined(id, true);
					else if (await readTurn(id)) continue;
					else unexamined(id, false);
				}
				// Opposite final states with no read to settle them (round 19, adapter blocker 5): one
				// pending, `disputed` booking at the largest attributable success.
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
			// Every copy names this charge (`listedRefundConflict`), so it is in the charge's mode. A row
			// the charge does not embed, settled, pending or failed, is booked only from its own read
			// (F11-1; round 19, adapter blocker 1 and important 3), unless the engine already books that
			// refund in exactly this state and amount. A read that fails (Tap does not know the ID, or it
			// answers for another refund, charge or merchant), or one the budget leaves unmade, leaves it
			// out, and the snapshot is a gap.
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
		// A refund the engine already knows that neither the charge nor a list read to its end shows
		// (round 16, adapter important 10: a newer refund can reach the indexes before an older one,
		// and the list lags a new refund) is read on its own, within the read cap: the hint guides the
		// read, and only the read is booked. A hint never stands in for one. One whose read fails, or
		// that the read cap leaves unread, makes the snapshot a gap (round 17, engine important 1 and
		// adapter blocker 4): the list is known to miss a refund this read could not verify.
		//
		// Only attributable evidence covers a known ID (round 18, adapter important 1): a listed row
		// that places it on this charge, the charge's own entry, or its own read. A row of another
		// charge with the same ID covers nothing, so the ID is still read on its own. An ID the read
		// budget leaves unread is a documented work bound, `"limit"` (round 18, engine important 2):
		// the audited lift may take it and `verifyRefunds` can book it; one whose read failed stays a
		// gap. The reads share the pass's rotation (`plan`), so with unchanged indexes every planned ID is
		// read within ceil(n / 25) passes on one warm instance.
		const unreadKnown: string[] = [];
		/** Known refunds Tap answered "not found" for (F11-1): omitted, not a gap. */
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
				// Tap answers that no such refund exists (F11-1): its indexes and its own record agree
				// that the charge has no such refund, so the read omits nothing it could show. The
				// snapshot stays complete without it, and the engine blocks the order on a settled refund
				// it books but the provider does not show; the refund stays booked.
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
		// What the pass could not examine, recorded before any key is decided (round 27, adapter important
		// 1): a refund it can see but left unread, withheld or out may carry any key, so no lookup, recovery
		// or confirmed key may rest on the pass while one stands. The search's own scope marker
		// (`SEARCH_ORDER_INCOMPLETE`) is not one: it is added to the order only, never here.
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
		// A charge entry the list does not show states no key, so the pass knows its key only from its own
		// read (the search reads every one; an ordinary refresh reads none). Every read of the charge
		// counts (round 27, adapter blocker 3).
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
		// Opposite final states across the whole pass (round 29, adapter blocker 1; round 30, adapter
		// blocker 1). The check runs over every refund ID the pass saw, from whatever source (a listed row,
		// the first page's second read, an entry of any read of the charge, a refund read), not over the
		// bodies some branch booked: a refund only the charge shows whose own read failed, was denied,
		// answered for something else or in another currency has no body, and `fromTapCharge` would book it
		// from the charge read last alone. Each ID is compared with every credible copy of it the pass
		// holds (`comparableCopies`) and its body, if any. A refund one copy shows settled and another
		// failed is booked once, pending and disputed at the largest success:
		// - with a body (`opposedBody`), its keys only where every credible copy agrees with them;
		// - without one, the charge read last's entry, which `fromTapCharge` books pending and disputed at
		//   the claim (`opposedRefundClaims`);
		// - with neither (the charge read last omits it), nothing is booked under the ID: the claim is
		//   held as unexplained money (`unidentified`), and the pass is a gap.
		// `fromTapCharge` keeps that success reserved and reports the gap, and no key on it is confirmed
		// (`attributed`). A withheld ID books nothing, so there is nothing to keep pending. Round 31 (adapter
		// important 1): an ID an earlier branch already booked opposed or held computed its claim from a
		// narrower set of copies (the list and the charge read last), so its claim only rises here, to the
		// largest success any copy of the pass claimed; it is never booked or held twice. Round 31 (adapter
		// nit 1): an ID only an earlier read of the charge showed, succeeded, that no read books (the charge
		// read last and the list omit it, its own read did not succeed) is held the same way at its largest
		// success (`UNSHOWN_SUCCESS`), and the pass is a gap.
		const seenIds = new Set<string>([
			...verifiedBodies.keys(),
			...listedBodies.keys(),
			...copies.keys(),
			...later.keys(),
			...superseded.keys(),
			...passEntries(pass).map((entry) => entry.id),
			...pass.reads.keys(),
		]);
		/** IDs held as unexplained money by this check: no read of the pass books them. */
		const unbooked: string[] = [];
		/** IDs only an earlier charge read showed succeeded, held as unexplained money (round 31). */
		const unshown: string[] = [];
		/** IDs an earlier charge read showed succeeded with more money than any later copy (round 32). */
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
					// Round 32 (adapter nit 2): the same final state, but an earlier charge read showed a
					// larger success than the list, the charge read last and the body: copies that contradict
					// each other, so the pass is a gap (the contract's `"gap"`, never `"scope"`).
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
					entriesOf(sourced).every((entry) => entryKeysAgree(entry, body));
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
		// Key attribution from the pass's one decision (round 26: `applyKeyDecisions`), before any order,
		// typed evidence or attachment is built from these bodies: a key stays on a booking only when its
		// decision names that refund and nothing contradicts it (for a lookup's or recovery's own key, only
		// when its command may complete). Each refund's money stays booked once under its native ID.
		for (const note of applyKeyDecisions(pass, [listedBodies, verifiedBodies], request)) {
			warn(`tap: ${note.reason}`);
			gaps.push(note);
		}
		const refunds = [
			...[...listedBodies].filter(([id]) => !verifiedBodies.has(id)).map(([, refund]) => refund),
			...verifiedBodies.values(),
			...unreadableRows,
		];
		// Which keys the pass confirms (round 27): only those are carried as confirmed; every other key a
		// booking keeps is observed (`withAttribution`).
		const confirmed = confirmedKeys(pass, refunds, request);
		// Creation times from every comparable copy, before any copy is preferred (important 7).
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

	/**
	 * The order a refund search read (round 13, finding A; round 14, adapter blocker 1): the search's
	 * pass put through the same discovery as an order read (`discoverRefunds`), its refund reads
	 * standing for their IDs, failures included, against the same read budget. So every undisputed
	 * listed refund and every attributable read is booked, whether or not it is the request's refund,
	 * and a contested one is withheld exactly as an order read withholds it. The request's own key stays
	 * on a booking only when its command may complete from the pass (`applyKeyDecisions`,
	 * `completionVerdict`, round 26): an order a lookup or recovery carries never completes the command
	 * its answer leaves open. Always `incomplete` (`SEARCH_ORDER_INCOMPLETE`, a `"scope"`, joined by any
	 * gap discovery found).
	 *
	 * A charge read that is not captured while the list shows refunds of it (round 15, adapter
	 * blocker 3: the charge read came first and lagged the capture) is read once more, and the pass
	 * continues with that read (round 26, adapter important 1: every decision and the final currency
	 * check use the charge read last). The mapping then runs on that read whatever it shows, so a charge
	 * still not captured raises its typed discrepancy, naming every refund of it with its evidence,
	 * instead of dropping them. A listed row of this charge whose ID is not a Tap refund ID counts too
	 * (round 16, adapter important 4): what it claims reaches the mapping, which reports it as
	 * unexplained money. A charge the list shows no refund of maps without discovery, as an order read
	 * does, but keeps the list's own gap: a list that failed or stopped early shows nothing about the
	 * refunds it did not return.
	 *
	 * A typed money discrepancy the mapping raises (`PaymentProviderError.discrepancy`) is thrown, as
	 * `fetchOrder` throws it: the engine records it before it considers sending money (round 14,
	 * adapter important 6). Its evidence is built from bodies whose keys the pass's decisions already
	 * settled. Any other mapping failure leaves the order out (undefined): the lookup then carries none,
	 * the engine keeps discovery due, and its order read raises what it finds. Whatever discovery read
	 * before it failed stays in the pass, so the answer still decides from it.
	 */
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
					// The earlier read stays in the pass for identity (round 27, adapter blocker 3).
					rereadInto(pass, await readCharge(pass.charge.id));
				} catch (error) {
					ctx.logger.warn(
						scrubDiagnosticText(
							`tap: re-reading charge ${pass.charge.id}, whose refund list shows refunds it does not report, failed: ${describe(error)}`,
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
					`tap: the order a refund search read cannot be mapped: ${describe(error)}`,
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

	/**
	 * Gathers the evidence a lookup or a lost create's recovery decides from (round 26): reads the charge
	 * and every page of its refund list into a new pass, then reads, through the pass, what may carry
	 * the request's key. Listed refunds (`POST /v2/refunds/list`) are full objects and state their
	 * keys; the charge's embedded entries (`charge.refunds.refund[]`) do not, so each entry the list does
	 * not show yet is read with `GET /v2/refunds/:id`, whatever its amount. Either list can lag the
	 * other, so the answer must not depend on which one updated first. While no copy states the key, a
	 * listed keyless row with the request's merchant reference and money is read too, in case its
	 * listed copy lags the key; its reference never decides. When one refund owns the key on what the
	 * pass has seen, its own read is made: that confirmation is what positive identity rests on
	 * (`completionVerdict`).
	 *
	 * The search decides nothing itself. It records why it cannot vouch for every refund in the pass
	 * (`RefundPass.scanGaps`: a list cut short, a read that failed, answered for something else or in
	 * another currency, the read budget, an ID it cannot read, a listed row of another object or
	 * merchant), and the answer comes from the pass once discovery has read it too (`lookupAnswer`).
	 * Undefined fields aside, a charge that cannot be read is the only early answer: no pass exists.
	 */
	async function searchRefund(
		chargeId: string,
		request: PaymentRefundLookupRequest,
	): Promise<{ pass: RefundPass } | { reason: string }> {
		let charge: TapCharge;
		try {
			charge = await readCharge(chargeId);
		} catch (error) {
			return { reason: `reading the charge failed: ${describe(error)}` };
		}
		let listing: RefundListing;
		try {
			listing = await listChargeRefunds(chargeId);
		} catch (error) {
			listing = {
				refunds: [],
				gap: { reason: `listing refunds failed: ${describe(error)}`, kind: "gap" },
			};
		}
		const pass = newPass(charge, listing);
		const gap = (reason: string): void => {
			if (!pass.scanGaps.includes(reason)) pass.scanGaps.push(reason);
		};
		if (listing.gap !== undefined) gap(listing.gap.reason);
		/** Listed keyless rows with the request's reference and money: read for the key, never matched. */
		const nominated = new Set<string>();
		const merchantRefundId = request.merchantRefundId?.trim();
		/** Listed rows whose ID is not a Tap refund ID, once each however many copies show them. */
		const unreadableIds = new Set<string>();
		/**
		 * One listed copy (round 22, adapter important 4): the first pages and the first page's second
		 * read go through the same checks. A row naming another charge is that charge's refund; a key it
		 * states is a statement of the pass like any other copy's (`keyStatements`, round 26).
		 */
		const scan = (refund: TapRefund): void => {
			// A row whose ID is not a Tap refund ID could carry the key, but it can be neither read nor
			// named (review round 12, nit 3): the search cannot vouch for it.
			if (!isTapNativeId(refund.id, "refund")) {
				unreadableIds.add(JSON.stringify(refund.id ?? null));
			} else if (tapSignedObject(refund) !== "refund") {
				gap(`listed refund ${refund.id} has an object that contradicts its ID`);
			} else if (refund.charge_id === chargeId && ownership(refund) === "foreign") {
				// A row of this charge that reports another merchant is ignored (round 18, adapter blocker 2);
				// the money it may stand for is unknown, so the search cannot vouch for it.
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
		/**
		 * Why refund `id`'s own read through the pass cannot vouch for it, or undefined when it can: the
		 * budget denied it, it failed, it answered for something else, or it answered in another currency
		 * than the charge. Another currency's record cannot vouch for this charge's refund; whatever key it
		 * states is a statement of the pass all the same (round 26). One test for every read the search
		 * makes, the owner's included (round 29, adapter important 1).
		 */
		const readDoubt = (id: string, outcome: DetailRead | undefined): string | undefined => {
			if (outcome === undefined)
				return `reading ${id} would exceed the read cap of ${MAX_REFUND_READS}`;
			if (outcome.kind === "failed") return `reading ${id} failed: ${outcome.reason}`;
			if (outcome.foreign !== undefined) return `reading ${id} ${outcome.foreign}`;
			if (outcome.body.currency !== charge.currency)
				return `reading ${id} answered in another currency`;
			return undefined;
		};
		/** Reads refund `id` through the pass; a read that cannot vouch for the refund is a gap. */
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
		// The owner's own read, which positive identity rests on (round 26). Skipped when the search
		// already cannot vouch for every refund: the answer is inconclusive whatever the read shows.
		const selected = decision();
		if (selected.kind === "owner" && pass.scanGaps.length === 0) {
			// Round 28 (adapter important 1): the owner's own read is required too. One that fails, is
			// denied by the budget or answers for something else leaves the owner unexamined, so no other
			// key the pass saw is confirmed beside it (the request's own answer is inconclusive anyway).
			// Round 29 (adapter important 1): the same currency-aware test as every other read
			// (`readDoubt`): an owner read in another currency examined nothing either, so a sibling read
			// in the same pass keeps its money but no confirmed key.
			const doubt = readDoubt(selected.id, await readDetail(pass, selected.id));
			if (doubt !== undefined)
				scanGap(
					pass,
					`refund ${selected.id}, which carries this request's key, could not be read on its own (${doubt})`,
				);
		}
		return { pass };
	}

	/**
	 * A lookup's or a lost create's recovery's answer (round 26): `found` only when the command may
	 * complete from the pass (`completionVerdict`: one owner, no gap in the search, no contradicting
	 * copy, the owner's own read positively agreeing) and the order read last agrees with it
	 * (`keyedConflict`: its currency, then its booking of the refund). Anything else is inconclusive,
	 * with why. One rule for both callers.
	 */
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
			// The command's whole verdict passed: its key is confirmed (round 28, adapter important 3).
			operation = confirmedOperation(fromTapRefund(verdict.detail, request.currency));
		} catch (error) {
			return {
				status: "inconclusive",
				reason: `${verdict.id} carries this request's key, but its own read cannot be mapped: ${describe(error)}`,
			};
		}
		const conflict = keyedConflict(operation, order);
		if (conflict !== undefined) return { status: "inconclusive", reason: conflict };
		return { status: "found", refund: verdict.detail, operation };
	}

	/**
	 * The refund result, refusing methods that cannot be refunded (503) or partially (504). `order`
	 * is what a recovery search read (`searchedOrder`): it travels with the result, or with the
	 * refusal's cause, so the engine books it whatever the outcome (round 14, decision 1).
	 */
	function refundResult(
		refund: TapRefund,
		providerOrderId: string,
		request: PaymentRefundLookupRequest,
		order?: PaymentOrderState,
	): PaymentRefundResult {
		// The state the order selected from every checked copy (round 17, adapter important 3), so the
		// result and its order never disagree; the identity and amount stay the confirmed read's.
		// The POST's own reply, or the owner a recovery's verdict confirmed (round 28, adapter important
		// 3: promoted explicitly, since the public mapper marks every key observed).
		const operation = withSelectedState(
			confirmedOperation(fromTapRefund(refund, request.currency)),
			order,
		);
		const state = operation.state ?? "succeeded";
		const code = refund.response?.code == null ? undefined : String(refund.response.code);
		if (state === "failed" && code !== undefined && TAP_REFUND_METHOD_REFUSAL_CODES.has(code)) {
			throw new PaymentPluginError(
				"REFUND_NOT_SUPPORTED_FOR_METHOD",
				`tap: ${tapResponseText(refund.response) ?? "the payment method refuses this refund"}`,
				new PaymentProviderError(TAP_PROVIDER_ID, `tap: refund ${refund.id} was refused`, {
					body: tapRefundRaw(refund),
					providerCode: code,
					rejected: true,
					...(order ? { order } : {}),
				}),
				{ rejected: true },
			);
		}
		return {
			refundId: refund.id,
			providerOrderId,
			amountMinor: operation.amountMinor,
			state,
			operations: [operation],
			// A refund-specific projection (round 16, adapter important 2): never the reason text, the
			// metadata or the nested charge with the payer's identity.
			raw: tapRefundRaw(refund),
			...(order ? { order } : {}),
		};
	}

	/** Tap's refusals that prove the refund was not made, mapped to the plugin's error codes. */
	function refundRefusal(error: unknown): PaymentPluginError | undefined {
		if (!isClientRefusal(error) || !error.rejected) return undefined;
		const code = error.providerCode;
		if (code === "1161") {
			return new PaymentPluginError(
				"REFUND_EXCEEDS_CAPTURED",
				"tap: the refund exceeds the charge's remaining captured amount (1161)",
				error,
				{ rejected: true },
			);
		}
		if (code !== undefined && TAP_REFUND_METHOD_REFUSAL_CODES.has(code)) {
			return new PaymentPluginError(
				"REFUND_NOT_SUPPORTED_FOR_METHOD",
				`tap: ${error.message}`,
				error,
				{ rejected: true },
			);
		}
		return undefined;
	}

	/**
	 * Settles a refund create that did not answer with a refund. Refusals and rate limits are
	 * rethrown as they are (reads would be throttled too). A timeout, 5xx, unreadable answer, or one
	 * of Tap's uncertain codes (9999 internal error, 1151 gateway timeout, 2101 server unavailable,
	 * 1202 duplicate request) may hide a refund made with our key, so the charge's refunds are
	 * searched: a match is returned, and otherwise the error stays non-rejected so the plugin keeps
	 * the money reserved and replays the same key. Either way the order the search read
	 * (`searchedOrder`: siblings such as a dashboard refund included) travels with the answer, on the
	 * result or on the thrown error (`withObservedOrder`), so the engine books it (round 14, decision
	 * 1 and adapter blocker 1). A money discrepancy in that order is thrown instead.
	 */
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
		// The lookup's one rule (`lookupAnswer`, round 26): positive identity from the pass, then the
		// order read last. Anything less is handled like an unknown outcome, the order travelling with it.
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
			throw new PaymentProviderError(
				TAP_PROVIDER_ID,
				`tap: Tap answered 1202 "Duplicate Request" and whether the refund exists is not known (${reason}); retry the same refund later`,
				{
					...(error.status === undefined ? {} : { status: error.status }),
					body: error.body,
					cause: error,
					providerCode: TAP_DUPLICATE_REQUEST_CODE,
					...(order ? { order } : {}),
				},
			);
		}
		throw withObservedOrder(TAP_PROVIDER_ID, error, order);
	}

	/** Refuses a checkout in a currency or method this provider was not configured with. */
	function assertEnabled(input: PaymentCheckoutInput): void {
		if (!isOneOf(input.totalAmount.currency, currencies)) {
			throw rejected(
				"CURRENCY_NOT_SUPPORTED_BY_PROVIDER",
				`currency ${input.totalAmount.currency} is not enabled for this Tap provider`,
			);
		}
		const disabled = input.allowedMethods?.find((method) => !isOneOf(method, methods));
		if (disabled !== undefined) {
			throw rejected(
				"ALLOWED_METHODS_NOT_ENFORCEABLE",
				`${disabled} is not enabled for this Tap provider`,
			);
		}
	}

	/** Refund arguments Tap would refuse, checked before any request. */
	function assertRefundArgs(providerOrderId: string, args: PaymentRefundArgs, reason: string) {
		if (typeof providerOrderId !== "string" || !providerOrderId.startsWith("chg_")) {
			throw rejected("OPERATION_NOT_SUPPORTED", "refunds apply to captured charges (chg_…)");
		}
		// The whole ID, before it reaches a log line or a request: a caller's `chg_` prefix can be
		// followed by anything (review round 12, nit 1). The message never quotes it.
		if (!isTapNativeId(providerOrderId, "charge")) {
			throw rejected("INVALID_RESOURCE_ID", "the charge ID is not a valid Tap charge ID");
		}
		if (reason.length > MAX_REFUND_REASON_LENGTH) {
			throw rejected(
				"REFUND_FAILED",
				`refund reason must be at most ${MAX_REFUND_REASON_LENGTH} characters`,
			);
		}
		// Tap trims `reference.idempotent`, so an untrimmed key could never match its own echo.
		if (!args.idempotencyKey?.trim() || args.idempotencyKey !== args.idempotencyKey.trim()) {
			throw rejected("REFUND_FAILED", "idempotencyKey is required and must be trimmed");
		}
		if (args.notificationUrl !== undefined) {
			assertTapUrl(args.notificationUrl, "the refund notification URL");
		}
		const merchantRefundId = args.merchantRefundId?.trim();
		if (merchantRefundId && merchantRefundId.length > TAP_MAX_MERCHANT_REFUND_ID_LENGTH) {
			throw rejected(
				"REFUND_FAILED",
				`merchantRefundId must be at most ${TAP_MAX_MERCHANT_REFUND_ID_LENGTH} characters`,
			);
		}
	}

	/**
	 * The search is incomplete: the plugin must not read what it saw so far as the whole answer. The
	 * message never quotes the caller's order reference (round 16, adapter important 6): a merchant
	 * can use anything as one, an email address included.
	 */
	function incompleteSearch(why: string): PaymentProviderError {
		return new PaymentProviderError(
			TAP_PROVIDER_ID,
			scrubDiagnosticText(`tap: the charge search is incomplete: ${why}`),
		);
	}

	/**
	 * The first page of a charge search. Tap's sandbox accepts a `to` in the future, which the skew
	 * allowance needs (see `chargeSearchPeriod`). If Tap refuses the period anyway and accepts it
	 * with `to` clamped to now, the interval between now and the planned `to` was never searched,
	 * so the search is incomplete: a charge stamped by a clock ahead of this one could sit there.
	 */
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

	/**
	 * Every distinct charge ID carrying this order reference (and, with `idempotencyKey`, that
	 * exact `reference.idempotent`), from `POST /v2/charges/list` (newest first, at most 30 days,
	 * Tap's longest period). The search reads every page of that period: a keyed search does not stop
	 * at the first match or at any age, because Tap's 24-hour deduplication does not bound how long a
	 * reference or key stays in use, and the plugin must see every charge carrying the key to refuse
	 * an ambiguity. A search that cannot read every page throws, so the plugin treats it as
	 * incomplete (inconclusive) instead of trusting a partial answer: more than
	 * `MAX_CHARGE_LIST_PAGES` pages, a page read with a cursor that repeats a used cursor (the last
	 * page included, see `repeatedCursor`), a page that says more follow but has no rows, a period
	 * Tap would only search up to now (see `firstChargePage`), or a known first request that lies
	 * outside the period. The list lags new charges by minutes, so it only nominates IDs; each is
	 * confirmed with `GET /v2/charges/:id`, and a miss proves nothing.
	 *
	 * Only a charge can be the checkout: this provider creates checkouts through `POST /v2/charges`
	 * alone. A matching row whose ID or `object` says otherwise (an `auth_` authorization, a
	 * relabelled row) fails the search as incomplete rather than being adopted or skipped; direct
	 * reads of a known authorization still use the authorization endpoint (`readCharge`).
	 *
	 * The period comes from `chargeSearchPeriod`. With `firstRequestedAt` it is anchored on the
	 * request, so every charge the request could have produced, by the first send or a replay, falls
	 * inside, and a busy account's other charges mostly do not, so the page bound is reached far less
	 * often. Without it (or with an unreadable time), it is the 30 days ending an hour past now; a
	 * recovery delayed past 30 days then cannot see the charge and returns without it, which the
	 * plugin reads as unresolved, never as absent. A readable time more than the skew allowance in
	 * this server's future also gets the rolling period, which ends before it, so that search throws
	 * as incomplete instead of answering for a period that excludes the request.
	 */
	async function listChargeCandidates(
		orderReferenceId: string,
		idempotencyKey: string | undefined,
		firstRequestedAt: string | undefined,
	): Promise<string[]> {
		const now = Date.now();
		const period = chargeSearchPeriod(firstRequestedAt, now);
		const started = firstRequestedAt === undefined ? Number.NaN : Date.parse(firstRequestedAt);
		// A known first request outside the period (stamped by a clock more than the skew allowance
		// ahead of this one) means the period cannot contain what that request created.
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
				// Another sub-merchant's charge on a shared key is never this checkout (round 18, adapter
				// blocker 2), whatever reference it carries.
				if (ownership(charge) === "foreign") continue;
				// A checkout is created only through `POST /v2/charges`, so only a charge can be
				// one. A matching row that is not (an authorization, or a `chg_` ID whose `object`
				// contradicts it) is not adopted, and the search cannot vouch for what it missed.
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

		/**
		 * Creates the charge. `checkoutUrl` is the hosted page only while the charge is payable: a
		 * charge declined at creation, or a replay of one that has moved on, comes back without it
		 * and the plugin reconciles the returned status. Never a plugin route.
		 */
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
				throw identityError("checkout response identity mismatch", charge);
			}
			// The lifetime this request asked for applies even if the response omits it (a replay
			// can), and caps a longer one. It never lengthens the lifetime the original request
			// recorded on the charge: a replay asking for an hour keeps a recorded five minutes. A
			// replay of a charge that has moved on carries its money: the response embeds its refunds,
			// but not the ones only the refund list shows, so a captured charge's observation is a
			// `"scope"` (round 15, engine blocker 2).
			const state = stateOf(charge, [], {
				requestedExpiryMinutes: tapRequestedExpiryMinutes(input),
				...(isCapturedCharge(charge) ? { incomplete: [CREATE_ORDER_INCOMPLETE] } : {}),
			});
			// A replay can return an earlier charge created for another method selection. Its page
			// is never handed out for this request (review round 8, important 1).
			const sourceConflict = state.checkoutUrl
				? hostedSourceConflict(charge, body.source.id)
				: undefined;
			if (sourceConflict !== undefined) {
				throw identityError(
					`checkout response conflicts with the request: ${sourceConflict}`,
					charge,
				);
			}
			// A charge still processing (e.g. `IN_PROGRESS`) can come back without a page. It is
			// returned anyway, so its ID is kept; the plugin reports a `new` checkout with no URL as
			// pending and settles it from the charge's later state.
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
				// What the response showed, booked in the binding write (round 15). Its hosted page is
				// handed out above, never stored: the plugin strips it from what it keeps.
				order: state,
				// A minimal copy (round 15, adapter important 3): IDs, statuses and amounts, never the
				// customer's contact details.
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
			// Tap's refund precision, not the currency's exponent (round 28, adapter important 4).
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
			// A reused idempotency key returns the earlier refund, whatever the new body said. The
			// whole refund ID must be well-formed before a success is returned: it becomes the booked
			// operation's ID, and a reply that fails identity leaves the outcome uncertain (a
			// non-rejected error), never a success (review round 13, important 5).
			if (
				!isTapNativeId(refund.id, "refund") ||
				tapSignedObject(refund) !== "refund" ||
				refund.charge_id !== providerOrderId ||
				refund.currency !== currency ||
				minorOrNull(refund.amount, currency) !== expectedMinor ||
				refund.reference?.idempotent !== args.idempotencyKey ||
				ownership(refund) === "foreign"
			) {
				throw identityError("refund response identity mismatch", tapRefundRaw(refund));
			}
			const result = refundResult(refund, providerOrderId, request);
			ctx.logger.info(
				scrubDiagnosticText(
					`tap: refund ${result.refundId} of ${args.totalAmount.amount} ${currency} on ${providerOrderId} is ${result.state}`,
				),
			);
			return result;
		},

		/**
		 * Searches for `request`'s refund (`searchRefund`) and returns the order the search read
		 * (`searchedOrder`), found or not. An ID that is not a Tap charge ID is never read or quoted:
		 * the lookup is inconclusive, with no order. A money discrepancy in the order is thrown.
		 */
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
			// One rule with the recovery (`lookupAnswer`, round 26): positive identity from the pass, the
			// order's currency, then its booking. Inconclusive answers carry the order, whose request key was
			// withheld by the same verdict.
			const answer = lookupAnswer(search.pass, request, order);
			if (answer.status !== "found")
				return { status: "inconclusive", reason: answer.reason, ...observed };
			return {
				status: "found",
				// The state the order selected from every checked copy (round 17, adapter important 3):
				// a lagging pending read beside a listed success is the success the order books.
				operation: withSelectedState(answer.operation, order),
				...observed,
			};
		},

		async fetchRefund(providerOrderId: string, refundId: string): Promise<PaymentMoneyOperation> {
			// Both IDs whole, before any request (round 16): a value that cannot name a Tap charge or
			// refund is refused locally, and neither is ever quoted.
			if (!isTapNativeId(providerOrderId, "charge"))
				throw rejected("INVALID_RESOURCE_ID", "the order ID is not a Tap charge ID");
			if (!isTapNativeId(refundId, "refund"))
				throw rejected("INVALID_RESOURCE_ID", "the refund ID is not a Tap refund ID");
			let refund: TapRefund;
			try {
				refund = await client.retrieveRefund(refundId);
			} catch (error) {
				if (isNotFound(error)) {
					// Round 32 (adapter important 1): Tap answers an ID it never issued with HTTP 400 and a
					// code, never a 404 the plugin could tell from an order's. That answer carries the typed
					// "no such refund" signal (`refundNotFound`) as its cause; the code stays ORDER_NOT_FOUND.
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
				throw identityError("retrieved refund identity mismatch", refund);
			}
			// Merchant ownership (round 18, adapter blocker 2): with `merchantId` configured, a refund
			// that reports another merchant is refused as foreign. One that states none is proven
			// through its verified parent: the order's charge, read and checked (`readCharge` refuses a
			// charge of another merchant as foreign). When that read cannot be made, the refund is
			// unreadable.
			const owner = ownership(refund);
			if (owner === "foreign")
				throw identityError("the retrieved refund belongs to another merchant", refund);
			if (owner === "unstated") {
				try {
					await readCharge(providerOrderId);
				} catch (error) {
					if (isIdentityRefusal(error)) throw error;
					throw new PaymentProviderError(
						TAP_PROVIDER_ID,
						`tap: the refund states no merchant, and its charge could not be read to prove it is this merchant's: ${describe(error)}`,
						{ cause: error },
					);
				}
			}
			// A refund read on its own sees none of the charge's other copies, so it cannot rule out another
			// claimant of its key (round 27, adapter blocker 2): the key is carried as observed. Its money
			// books under its native ID; a command waits for a confirmed read or the sweep's lookup.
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

		/**
		 * The order a verified delivery belongs to. A charge or authorization is its own signed ID.
		 * A refund's `charge_id` is not signed, so the refund is read for its authoritative parent.
		 * Read failures throw so the delivery is retried; a refund Tap does not know yet (read lag)
		 * throws too rather than being dropped. That read is the refund's own record, so it travels as
		 * `refund` (round 15, engine important 7) for the plugin to apply after its order and currency
		 * checks; a record that cannot be mapped still routes the delivery, without it.
		 */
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
				throw identityError("retrieved refund identity mismatch", refund);
			}
			// Merchant ownership (round 18, adapter blocker 2): the routing read is booked only when the
			// refund reports the configured merchant (or none is configured). Otherwise the delivery
			// still routes to the charge it names, without the refund: the order's own read decides,
			// and discovery reports a gap for a row of that charge that reports another merchant.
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
				// Observed, like `fetchRefund`'s (round 27, adapter blocker 2): the routing read is one copy.
				operation = attributed(fromTapRefund(refund));
			} catch (error) {
				ctx.logger.warn(
					scrubDiagnosticText(
						`tap: refund ${id} read while routing cannot be mapped: ${describe(error)}`,
					),
				);
			}
			return { providerOrderId: refund.charge_id, ...(operation ? { refund: operation } : {}) };
		},
	};
}
