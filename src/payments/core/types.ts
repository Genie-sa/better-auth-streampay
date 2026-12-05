import type { PaymentCurrency } from "./money";
import type { CanonicalStatus } from "./status";
import type { AbsoluteUrl } from "./url";

export type NonEmptyArray<T> = [T, ...T[]];

/** A decimal amount in major units, e.g. `{ amount: "10.50", currency: "SAR" }`. */
export interface PaymentMoney {
	amount: string;
	currency: PaymentCurrency;
}

export type PaymentLocale = "en" | "ar";

/**
 * Payment methods a hosted checkout may offer. Providers ignore methods they do not support and
 * show their default set when the list is omitted.
 */
export const PAYMENT_METHODS = [
	"card",
	"mada",
	"applepay",
	"stcpay",
	"samsungpay",
	"googlepay",
	"knet",
	"benefit",
	"qpay",
	"omannet",
	"sadad",
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** The payer. Card gateways need far less than BNPL: Tap needs a first name plus an email or phone. */
export interface PaymentCustomer {
	firstName?: string;
	lastName?: string;
	email?: string;
	/** E.164, e.g. `+966500000000`. */
	phone?: string;
}

export interface PaymentOrderItem {
	name: string;
	quantity: number;
	/** Price of one unit. */
	unitPrice: PaymentMoney;
	sku?: string;
	description?: string;
}

/**
 * Where the provider sends the payer and its notifications. The plugin builds these: `return` and
 * `cancel` point at the plugin's own return endpoint, which re-fetches the payment server-side
 * before redirecting to the merchant's success, failure, or cancel URL, because neither Moyasar nor
 * Tap signs its redirect parameters.
 */
export interface PaymentProviderUrls {
	return: AbsoluteUrl;
	cancel: AbsoluteUrl;
	notification: AbsoluteUrl;
}

export interface PaymentCheckoutInput {
	/** The merchant's unique reference for this order. Stable across retries of the same checkout. */
	orderReferenceId: string;
	description: string;
	totalAmount: PaymentMoney;
	items?: PaymentOrderItem[];
	customer?: PaymentCustomer;
	locale?: PaymentLocale;
	/** Hosted checkout lifetime. Providers clamp it to what they support. */
	expiresInMinutes?: number;
	allowedMethods?: readonly PaymentMethod[];
	/** Flat string metadata forwarded to the provider. The plugin adds its own reference keys. */
	metadata?: Record<string, string>;
	/**
	 * Derived by the plugin from the order reference and a hash of the canonical request, so a retry
	 * of the same request reuses it and a changed request never collides with an earlier one.
	 */
	idempotencyKey: string;
	/** Trusted, server-resolved data interpreted and validated by the selected provider adapter. */
	providerData?: unknown;
	urls: PaymentProviderUrls;
}

export interface PaymentCheckoutResult {
	/** The provider object the order follows: a Moyasar invoice ID or a Tap charge ID. */
	providerOrderId: string;
	/** The hosted session identity, when it differs from `providerOrderId`. */
	providerCheckoutId: string;
	/**
	 * The provider's hosted payment page. Present only while the checkout can still be paid
	 * (`status: "new"`). A create that comes back already captured, declined or closed (Tap can
	 * decline at create, and a replay returns the charge's current state) omits it; the plugin then
	 * reconciles the result instead of handing the payer a page. Never a plugin route.
	 */
	checkoutUrl?: AbsoluteUrl;
	status: CanonicalStatus;
	/** When the hosted checkout stops accepting payment (ISO 8601). */
	expiresAt?: string;
	/**
	 * The order the create response (or a same-key replay of it) showed, mapped like a `fetchOrder`
	 * (`PaymentObservedOrder`, round 15). A replay returns the checkout's current state, which can
	 * already carry captured or refunded money; the plugin books it in the write that binds the
	 * checkout. A create response that may omit operations the order's own read would list (Tap's
	 * charge embeds refunds, but list-only refunds need the refund list) is marked `incomplete`.
	 */
	order?: PaymentObservedOrder;
	raw: unknown;
}

export interface PaymentCaptureArgs {
	totalAmount: PaymentMoney;
	idempotencyKey: string;
	merchantReferenceId?: string;
}

export interface PaymentCaptureResult {
	captureId: string;
	providerOrderId: string;
	amountMinor: number;
	/** The order the adapter read while capturing, if it read one (`PaymentObservedOrder`). */
	order?: PaymentObservedOrder;
	raw: unknown;
}

/**
 * The provider order an adapter read while performing an operation (round 14): a preflight read
 * before a mutation, the search an internal recovery made after a lost response, the read that
 * verified a reply, the create response of a checkout. Every operation result, lookup, checkout
 * result and `PaymentProviderError` may carry one as `order`. It follows the `fetchOrder` contract
 * exactly, `incomplete` and `incompleteKind` included: mark it incomplete whenever the read did not
 * cover every refund (`"scope"` for a search that read only what one request needs, `"gap"` when it
 * saw signs of money it does not list).
 *
 * The engine checks it like any snapshot and books it in the same write that records the
 * operation's outcome, whatever that outcome is (a success, a refusal that releases the command's
 * reservation, an unknown outcome that keeps it), so money the adapter saw beside the operation (a
 * dashboard refund) is never lost because the operation itself answered only for its own request.
 * An incomplete one keeps the order's discovery due. An adapter that reads the order while
 * performing an operation returns what it read; a result without `order` tells the engine the
 * adapter read nothing beyond the operation's own reply. A lookup (`findRefund`) always searches the
 * order, so one without `order` keeps discovery due.
 *
 * `raw` must not carry the payer's identity (contact details, cardholder name): keep resource IDs,
 * statuses and amounts.
 */
export type PaymentObservedOrder = PaymentOrderState;

export interface PaymentRefundArgs {
	totalAmount: PaymentMoney;
	/** Free text, under 250 characters. Tap requires one; its adapter defaults to `requested_by_customer`. */
	reason?: string;
	/** The merchant's reference for this refund. Recorded on the provider when it supports one. */
	merchantRefundId?: string;
	/** Derived by the plugin per refund command. */
	idempotencyKey: string;
	/** Per-request notification URL, for providers that only notify per request (Tap). */
	notificationUrl?: AbsoluteUrl;
}

/**
 * Lifecycle of one native refund. `pending` money stays reserved against the refundable balance
 * until it settles (`succeeded`) or is confirmed `failed`, which releases it. `unknown` means the
 * outcome could not be established (e.g. a timeout after dispatch): the reservation is kept and the
 * refund is reconciled later through `fetchRefund` or `fetchOrder`, never retried blindly.
 */
export type PaymentRefundState = "pending" | "succeeded" | "failed" | "unknown";

export interface PaymentRefundResult {
	/**
	 * Stable, account-scoped native identity of the operation this request produced, unique to that
	 * operation (see `PaymentMoneyOperation.id`). Providers without refund IDs derive one: Moyasar
	 * answers a success as `<paymentId>:refund` and a failed or unknown request as
	 * `<paymentId>:refund-attempt:<requestKey>`, with the request key on the operation.
	 */
	refundId: string;
	providerOrderId: string;
	amountMinor: number;
	state: PaymentRefundState;
	operations?: PaymentMoneyOperation[];
	/**
	 * The order the adapter read while making this refund (`PaymentObservedOrder`): its preflight
	 * read, or the search that recovered a lost response (Tap). Booked in the write that records the
	 * refund, so a sibling refund it saw is not lost.
	 */
	order?: PaymentObservedOrder;
	raw: unknown;
}

export interface PaymentVoidArgs {
	reason?: string;
	idempotencyKey: string;
}

/** Result of reversing an authorized or captured payment before settlement. */
export interface PaymentVoidResult {
	providerOrderId: string;
	status: CanonicalStatus;
	voidId?: string;
	/** Money released by the void, in minor units. */
	amountMinor?: number;
	/** The order the adapter read while voiding (its preflight read), if any (`PaymentObservedOrder`). */
	order?: PaymentObservedOrder;
	raw: unknown;
}

/** Result of cancelling an unpaid hosted checkout so it can no longer be paid. */
export interface PaymentCancelCheckoutResult {
	providerOrderId: string;
	status: CanonicalStatus;
	/** The order the adapter read while cancelling, if any (`PaymentObservedOrder`). */
	order?: PaymentObservedOrder;
	raw: unknown;
}

// biome-ignore lint/suspicious/noConfusingVoidType: custom providers may return Promise<void>.
export type OptionalProviderResult<Result> = Result | void;

export interface PaymentMoneyOperation {
	/**
	 * Stable, account-scoped native identity of the money movement (Moyasar payment ID for a
	 * capture, Tap charge ID, Tap `re_` refund ID, Moyasar `<paymentId>:refund`). The ledger keys on
	 * it, so a webhook, a return-page fetch, and an admin reconcile all record the same operation once.
	 *
	 * **One ID, one operation, forever.** An ID may move from `pending` or `unknown` to `succeeded`
	 * or `failed`, and its amount may be reported more completely later, but it is never reused for
	 * another operation (for example a second refund after a failed one). The ledger merges every
	 * report under an ID into that one operation's state: a success outranks a failure, the largest
	 * amount wins, and identity fields that disagree become a conflict. Two operations reported
	 * under one ID would be merged as if they were one. A provider without native IDs derives IDs
	 * that keep this rule: Moyasar names a payment's one successful refund `<paymentId>:refund` and
	 * each failed or unknown request `<paymentId>:refund-attempt:<requestKey>`.
	 */
	id: string;
	kind: "captured" | "refunded" | "voided";
	amountMinor: number;
	currency: PaymentCurrency;
	/** The merchant reference the provider recorded with this operation, when it reports one. */
	reference?: string;
	/**
	 * The plugin-derived idempotency key the provider recorded with this operation (Tap
	 * `reference.idempotent`). When present it decides which request the operation belongs to: an
	 * operation whose key differs from a command's is not that command's outcome, even when its
	 * merchant reference and amount match.
	 */
	requestKey?: string;
	/**
	 * How firmly `requestKey` ties this operation to its request (round 27). Ignored without a
	 * `requestKey`. Absent means `confirmed`, so an adapter that reports keys only from the provider's
	 * own answer to a request needs nothing new.
	 *
	 * - `confirmed`: the provider's direct reply to the request, or a read that positively established
	 *   this operation as the key's one owner (Tap: no other copy claims the key, nothing visible is
	 *   unread, the refund's own record read in the same pass agrees, and no copy disputes its final
	 *   state).
	 * - `observed`: a copy states the key, but this read did not confirm it (a list row or summary, a
	 *   refund read on its own, a webhook's routing read, a refund booked `disputed`).
	 *
	 * The engine books an observed operation's money under its native ID, and an observed key still
	 * counts against every other request (the operation is never anonymous) and is compared with every
	 * other report of the operation. Only a confirmed key completes a pending refund command, proves a
	 * failure, or answers a lookup (`findRefund`); a command whose key is only observed stays pending
	 * until a confirmed read, a lookup that finds it (run inline for a live refund, or for a failure
	 * that could prove the request failed) or an operator settles it. An `inconclusive` lookup never
	 * completes a command, whatever its attached order states (round 28).
	 *
	 * Round 28: when reports of one operation name different keys, the engine keeps every key with its
	 * strength. The one key a read confirmed owns the operation; with none or several confirmed, only an
	 * operator decides. A confirmed key always refuses releasing its command as never applied; a command
	 * tied only by an observed key can be released by an operator who disowns that operation
	 * (`resolve-command` `not_applied` with `disownRefundIds`).
	 */
	requestKeyAttribution?: "confirmed" | "observed";
	/**
	 * Refunds only. Defaults to `succeeded`. A `failed` refund reports 0 or the full amount its
	 * request asked for; a failure of any other amount is not evidence about that request.
	 */
	state?: PaymentRefundState;
	/**
	 * When the provider recorded the operation (ISO 8601), when it reports one. Informational: admin
	 * reads and support diagnostics show it, and the engine makes no decision on it (round 14: no
	 * timestamp can tell which money a later read explains, so unexplained money is released only by
	 * an operator, `PaymentOrderDiscrepancy.unexplained`). Tap reports the refund's creation time;
	 * Moyasar reports when the payment was refunded or voided (an effective time, not when the request
	 * began). Leave it out when copies of the operation disagree.
	 */
	createdAt?: string;
	/**
	 * Refunds only, in an order snapshot (round 18): copies of this refund showed opposite final
	 * states (one said it succeeded, another that it failed). Report it `pending` at the largest
	 * success any copy claimed, with `disputed: true`, and mark the snapshot a `"gap"`. The engine
	 * freezes the refund as a dispute (round 21): refunds and voids on the order are blocked, the
	 * settled floor stays, the rest of the claim stays reserved and no terminal callback is owed,
	 * whatever later reads report (a refund's own read, a webhook, `verifyRefunds`, a complete order
	 * read): a read may only raise the claim. Only an operator resolves it (`resolveRefund` with the
	 * dispute's current generation); lifting a discrepancy block never does. Ignored on a refund's own
	 * read, which is one copy (the engine compares copies across reads and inside one write itself).
	 */
	disputed?: true;
}

/** One payment attempt on a hosted checkout. A Moyasar invoice can have failed attempts before a paid one. */
export interface PaymentAttempt {
	id: string;
	status: "initiated" | "paid" | "authorized" | "failed" | "voided" | "refunded" | (string & {});
	failureReason?: string;
}

export interface PaymentMethodDetails {
	method: PaymentMethod | (string & {});
	/** Card scheme or wallet brand, e.g. `visa`, `mada`, `mastercard`. */
	brand?: string;
	last4?: string;
}

export interface PaymentOrderState {
	providerOrderId: string;
	orderReferenceId?: string;
	status: CanonicalStatus;
	totalAmount: PaymentMoney;
	/** Money captured, including any capture later reversed by a void. */
	capturedAmountMinor: number;
	refundedAmountMinor: number;
	canceledAmountMinor?: number;
	/**
	 * Captured or authorized money reversed by a void. A void reverses an earlier capture rather than
	 * erasing it, so the ledger keeps the capture and records the reversal: net = captured − voided.
	 */
	voidedAmountMinor?: number;
	operations?: PaymentMoneyOperation[];
	/**
	 * The provider payment the money moved on, once money moved or is held: Moyasar's settled
	 * payment, or the Tap charge itself (then equal to `providerOrderId`).
	 */
	providerPaymentId?: string;
	paymentMethod?: PaymentMethodDetails;
	/** Provider's decline or failure message for `declined` orders, or the latest failed attempt. */
	failureReason?: string;
	/** Attempts on this checkout, oldest first. A failed attempt does not close a still-payable checkout. */
	attempts?: PaymentAttempt[];
	/** False when the payment's method cannot be refunded at all (e.g. a SADAD bill). */
	refundable?: boolean;
	/** False when the payment's method refuses partial refunds (e.g. Tap error 504 methods). */
	partialRefundable?: boolean;
	/** The provider reports the payment as closed: no further money operations will be accepted. */
	closed?: boolean;
	/**
	 * The plugin-derived `idempotencyKey` the provider recorded for this checkout (Tap
	 * `reference.idempotent`, Moyasar metadata `gcc_request_key`). The plugin uses it to prove that a
	 * checkout it has not recorded yet (a create whose response was lost) is the one it requested:
	 * the order reference, amount and currency alone could belong to anyone's checkout.
	 */
	requestKey?: string;
	/**
	 * A still-usable hosted payment URL: set only while the checkout is payable, never a plugin
	 * route. The plugin reads it fresh on a checkout replay instead of storing it.
	 */
	checkoutUrl?: AbsoluteUrl;
	/** When the hosted checkout stops accepting payment (ISO 8601), when the provider reports it. */
	expiresAt?: string;
	/**
	 * Why this snapshot may be missing money operations, when the adapter knows it is partial: a
	 * refund list that failed or stopped early, a refund the adapter could not verify and left out
	 * or withheld, a list that changed while it was read. A short reason for logs; absent means the
	 * adapter believes the snapshot is complete. `incompleteKind` says what kind of incompleteness it
	 * is, for decisions. The operations an incomplete snapshot reports are still real facts and are
	 * booked as usual, but the snapshot proves nothing about operations it does not report, so it can
	 * never clear a discrepancy or show that an operation is absent.
	 *
	 * What the totals cover. A complete snapshot's totals equal the operations it lists (the engine
	 * checks it). An incomplete snapshot's totals cover what the adapter saw: the operations it lists
	 * plus money it saw without an identifiable operation (an unreadable ID, a withheld entry, a
	 * charge-level total beyond the refunds it could read), and never money it did not see. The
	 * engine calls a total beyond the listed operations **unexplained money**. A `voided` status with
	 * no listed reversal makes the engine book a reversal of whatever the payment still holds, but
	 * that status-derived booking explains nothing: a reported void total beyond the listed reversals
	 * is unexplained, and the status-derived share is left out of the booked base the hold is computed
	 * on. Unexplained money raises a discrepancy block that holds it until an operator checks the
	 * provider and lifts it (`PaymentOrderDiscrepancy.unexplained`); no later read clears it on its own.
	 * Only report a total the provider itself states for this order: an aggregate the adapter cannot
	 * validate is better reported as an `incomplete` reason (re-read later) than as money.
	 *
	 * What "complete" promises (round 15): **no money is omitted**. The snapshot lists every money
	 * operation the provider had recorded by some moment (the start of the read, possibly an old
	 * one) that is pending or settled: every capture, every reversal, every refund that reserves or
	 * moved money. It may lag what came after that moment, and it never lists an operation while
	 * omitting one recorded before it. Its totals are the provider's. **States may lag toward
	 * pending, never the reverse**: a refund shown pending may have settled or failed since (its
	 * money stays reserved until a later read says so), but a refund is never shown settled or failed
	 * before the provider settled or failed it, and an amount is never shown larger than the provider
	 * reported. So reads that do not come from one moment (separate pages, a refund's own read after
	 * its list row) still make a complete snapshot when the later read only moved states forward. A
	 * source that cannot vouch for this (a list that changed while it was read, an index that can
	 * expose a newer refund before an older one, a history longer than the adapter reads) must mark
	 * the snapshot incomplete. The engine relies on it: only a complete read answers a discrepancy
	 * block's required refunds and voids or ends incomplete discovery, and an adapter that breaks the
	 * promise can make it release money it should hold.
	 */
	incomplete?: string;
	/**
	 * What kind of incompleteness `incomplete` describes (round 15). Set it with `incomplete`; the
	 * engine treats an `incomplete` without it as `"gap"`. An observation with several reasons takes
	 * the strongest kind (`"gap"` over `"limit"` over `"scope"`).
	 *
	 * - `"scope"`: the read covered only part of the order by design and saw nothing suggesting money
	 *   it does not list (a refund search that read what one request needs, a create response that
	 *   carries only the refunds the charge embeds).
	 * - `"limit"`: the order's history is longer than the adapter reads in one call (Tap: more than
	 *   1,000 refunds on one charge, unless the settled refunds it read already add up to the
	 *   capture). What it read is consistent; it cannot vouch for older operations past its bound.
	 * - `"gap"`: the read saw signs that money may be missing from what it lists, or could not read
	 *   part of what it needed: a total above the operations it identifies, an entry it withheld, a
	 *   list page that failed, copies that contradict each other.
	 *
	 * What each kind allows (rounds 16 and 17), judged over **every read of a pass** (the order's own
	 * read, each order a refund's own read or a refund lookup returned, and the reads of a pass it
	 * re-planned from) and every read of a refund recovery:
	 *
	 * | Kind | Ordinary proof (clears a block, ends discovery) | Operator lift (`admin.resolveDiscrepancy`) | Unattended refund re-send |
	 * | --- | --- | --- | --- |
	 * | complete (no `incomplete`) | yes | yes | yes |
	 * | `"scope"` (the order's own read) | no | no | no |
	 * | `"limit"` (any read) | no | yes, audited (`PaymentOrderDiscrepancyResolution.partialRead`) | no |
	 * | `"gap"` (any read) | no | no | no |
	 *
	 * The kinds are judged as they contribute (`incompleteKinds`, round 18), never by the display
	 * label alone: a `"scope"` in the order's own read refuses the lift even when a `"limit"` is also
	 * present. A refund lookup's or refund read's routine `"scope"` stands in the way of none of the
	 * three once a complete order read backs it. One exception: an order read bounded only by a
	 * `"limit"`, beside a lookup's routine `"scope"`, may still be lifted, and the audit's
	 * `partialRead` records both. The engine keeps discovery due for every kind (backing off
	 * to every 6 hours); a lift clears the block, not discovery. Refunds a bounded history cannot
	 * reach are booked with `admin.verifyRefunds`.
	 */
	incompleteKind?: PaymentIncompleteKind;
	/**
	 * Every kind among the reasons `incomplete` joins, when they are of more than one kind (round 18):
	 * `incompleteKind` is then the strongest, a label for display, and the engine decides on every
	 * kind listed here. Above all, a `"scope"` in the order's own read refuses the operator lift even
	 * beside a `"limit"`. Optional: an adapter whose reasons are all of one kind leaves it out.
	 */
	incompleteKinds?: readonly PaymentIncompleteKind[];
	/**
	 * The disputed captures this read confirmed with every source the provider keeps (round 21,
	 * `ProviderContext.disputedCaptures`): each ID names a `captured` operation this snapshot lists, and
	 * a fresh read of the capture's own record agreed with the order read on identity, currency and
	 * gross amount. Report only IDs the hint named. The engine clears a disputed capture on its own
	 * only when a complete pass planned against its block reports it here at exactly the proven amount
	 * and the order books exactly that.
	 */
	corroboratedCaptures?: readonly string[];
	/** Diagnostics only. The plugin never persists provider `raw` objects. */
	raw: unknown;
}

/** What kind of incompleteness a snapshot reports (`PaymentOrderState.incompleteKind`). */
export type PaymentIncompleteKind = "scope" | "limit" | "gap";

/**
 * An order's booked money, in minor units, as every merchant callback reports it after the write
 * that owed it: authoritative, unlike the informational delta in a callback's event.
 */
export interface PaymentOrderTotals {
	capturedAmountMinor: number;
	refundedAmountMinor: number;
	voidedAmountMinor: number;
}

/**
 * A refund's own read (`PaymentProvider.fetchRefund`, round 16): the operation the refund ID names,
 * and, when the adapter read the whole order to answer it (Moyasar reads the invoice; Tap reads the
 * refund alone and returns none), that order as `order`. The engine checks the operation as before
 * and books the order beside it in the same pass, with its `incomplete` and `incompleteKind`, so a
 * void or capture the same read showed is never lost because the answer named one refund. An adapter
 * that read only the refund returns the operation alone; a plain `PaymentMoneyOperation` is a valid
 * answer.
 */
export interface PaymentRefundDetail extends PaymentMoneyOperation {
	/** The order the adapter read to answer (`PaymentObservedOrder`), when it read one. */
	order?: PaymentObservedOrder | undefined;
}

/**
 * Outcome of looking up one refund request on the provider. Every variant may carry `order`: the
 * provider order as the search read it (`PaymentOrderState`, the same shape and contract as
 * `fetchOrder`, including `incomplete` and `incompleteKind`). The engine applies it as facts in the
 * write that records
 * the lookup's outcome, so a sibling refund the search saw is never lost because the lookup matched
 * only one. Leave it out when the search did not read the order; the engine then keeps the order's
 * discovery open after the recovery (an incomplete-read marker) so the next sweep looks for
 * siblings itself.
 */
export type PaymentRefundLookup =
	| { status: "found"; operation: PaymentMoneyOperation; order?: PaymentOrderState }
	/** A complete search proved no refund exists for this request. */
	| { status: "absent"; order?: PaymentOrderState }
	/** The search could not prove either way (read failed, results capped, list lagging). */
	| { status: "inconclusive"; reason: string; order?: PaymentOrderState };

/** Optional narrowing for `findCheckoutsByReference`. */
/**
 * Narrows `findCheckoutsByReference` to one create request. It carries no method selection: the
 * plugin's key already covers the whole checkout input (see `findCheckoutsByReference`).
 */
export interface PaymentCheckoutLookupFilter {
	/** The create request's `PaymentCheckoutInput.idempotencyKey`. */
	idempotencyKey?: string;
	/**
	 * When the plugin first sent this create request (ISO 8601 UTC). Every checkout the request
	 * could have produced was created after it, and replays stop inside
	 * `replayableCreateWindowMs`, so a provider whose search is bounded by date may search from just
	 * before this time instead of a rolling window ending now.
	 */
	firstRequestedAt?: string;
}

export interface PaymentRefundLookupRequest {
	idempotencyKey: string;
	merchantRefundId?: string;
	amountMinor: number;
	currency: PaymentCurrency;
}

/**
 * An order as the plugin's endpoints return it (the output of its order serializer). Dates are
 * `Date` objects, like Better Auth's own models: server calls get them as is, HTTP serializes them
 * to ISO 8601 and the Better Auth client revives them. Journals, secrets and provider payloads are
 * never part of it, and the hosted checkout URL is never stored at all.
 */
export interface PaymentPersistedOrder {
	id: string;
	userId: string | null;
	provider: string;
	orderReferenceId: string;
	providerOrderId: string | null;
	providerCheckoutId: string | null;
	providerPaymentId: string | null;
	status: CanonicalStatus | (string & {});
	amountMinor: number;
	currency: PaymentCurrency | (string & {});
	paymentMethod: string | null;
	paymentBrand: string | null;
	paymentLast4: string | null;
	failureReason: string | null;
	expiresAt: Date | null;
	capturedAmountMinor: number;
	refundedAmountMinor: number;
	/**
	 * Refund money reserved by pending or unknown refunds and by the unsettled rest of partial
	 * successes, not counted in `refundedAmountMinor`.
	 */
	pendingRefundAmountMinor: number;
	voidedAmountMinor: number;
	canceledAmountMinor: number;
	refundable: boolean | null;
	partialRefundable: boolean | null;
	authorisedAt: Date | null;
	capturedAt: Date | null;
	canceledAt: Date | null;
	/** The merchant metadata from `resolveCheckout`, as a JSON string. */
	metadata: string | null;
	createdAt: Date;
	updatedAt: Date;
}

/**
 * A refund, void or cancel the engine has not settled, as admin endpoints report it. An operator
 * resolves it by `id` (`admin.resolveCommand`), never by its reference, which a release frees.
 */
export interface PaymentOrderCommand {
	id: string;
	operation: "refund" | "void" | "cancel";
	/** The refund's `merchantRefundId`, or the provider order for a void or cancel. */
	reference: string;
	/**
	 * `pending`: the provider's outcome is unknown. `awaiting_reconciliation`: the command completed
	 * but its money is not proven yet, and its amount stays reserved while the order keeps being
	 * re-read. Either an operator confirmed it applied and no provider read has recorded the
	 * operation yet, or a refund was matched by its `merchantRefundId` alone and that match is no
	 * longer unique (unproven: another refund now carries the same reference). The unsettled rest of
	 * a partial success is not a command; it is listed in `openRefunds`.
	 */
	state: "pending" | "awaiting_reconciliation";
	amountMinor?: number;
	currency?: PaymentCurrency | (string & {});
	/** When the command was reserved, just before its first dispatch. */
	reservedAt: Date | null;
	/**
	 * A dispatch may still be running or on the wire; a resolution is refused until it clears. Also
	 * true for a command a read completed while its own request may still be landing: a refund matched
	 * by its `merchantRefundId` alone, or a reopened hold. For those the wait runs from the dispatch's
	 * last lease renewal, up to about 2 minutes. An operator UI can disable resolution while it is true.
	 */
	inFlight: boolean;
}

/**
 * A provider refund whose money the order still reserves: open (`pending` or `unknown`), or the
 * unsettled rest of a partial success (`succeeded` with `reservedMinor` above 0). Every standing
 * dispute or omission, or a partial decision a larger claim outgrew, is listed too, also one that
 * reserves nothing (`reservedMinor: 0`): it still blocks money commands and needs a decision. An operator who verified what the provider settled
 * resolves it by `refundId` (`admin.resolveRefund`).
 */
export interface PaymentOrderOpenRefund {
	refundId: string;
	state: "pending" | "unknown" | "succeeded";
	/**
	 * What the refund claims in all: the largest credible claim of any copy. Outside a dispute it
	 * includes the larger request or settlement a standing block kept for it
	 * (`discrepancy.refundEvidence`, round 24): the claim a partial decision covers. That evidence is
	 * not booked, so `reservedMinor` counts only the order's record.
	 */
	requestedMinor: number;
	/** What the order books settled for it: the floor, which never goes down. */
	settledMinor: number;
	/** What the order still reserves for it. */
	reservedMinor: number;
	/**
	 * The refund's money generation (round 21), present while there is something to decide: a dispute
	 * (`disputed`), an omission (`omittedAt`), or a partial decision a larger claim outgrew (round 22:
	 * extending it to the larger claim names this generation; the same amount without one is a retry
	 * that covers only the claim decided before). `resolveRefund` must name it; it changes whenever
	 * the claim grows, the floor changes, a contradiction appears or a decision lands. Opaque: send it
	 * back verbatim. For a partial decision it comes from whichever record holds the decision (the
	 * order's, or a standing block's) and names the claim reviewed: an exact retry, the same amount
	 * with the same token, answers `unchanged`; a claim that grew since answers 409 `DECISION_STALE`
	 * with the new token in its `scope`.
	 */
	generation?: string;
	/**
	 * The provider's evidence for the refund contradicted itself (round 21: freeze and decide): opposite
	 * final states on any path (`PaymentMoneyOperation.disputed`, or a success and a failure that
	 * cannot both be true), a failure that does not account for the claim, or evidence beyond an
	 * earlier decision. The money is frozen: the floor (`settledBeforeMinor`) stays settled, the rest of
	 * the claim stays reserved, terminal callbacks wait, and new refunds and voids answer 409
	 * `PROVIDER_DISCREPANCY`. No provider read resolves it; a read may only raise the claim (under a new
	 * generation). An operator who checked the provider records what it settled (`resolveRefund` with
	 * this `generation` and an amount within `decidable`).
	 */
	disputed?: {
		/** The largest credible claim: what the order holds for it in all (floor plus reserved). */
		claimedMinor: number;
		/**
		 * Changes whenever the claim grows, the floor changes or a contradiction appears;
		 * `resolveRefund` must name the current one.
		 */
		generation: string;
		/** The settled floor (booked before the dispute, or by an earlier decision); stays settled. */
		settledBeforeMinor: number;
		/** The amounts `resolveRefund` accepts: from the floor up to the claim, inclusive. */
		decidable: { fromMinor: number; toMinor: number };
	};
	/**
	 * After an earlier resolution or operator decision (round 20): the claim it covered. The order
	 * reserves `uncoveredMinor`, the part of a larger, later claim no resolution or decision covers yet.
	 */
	coveredMinor?: number;
	/** The reserved part of the claim above `coveredMinor` (round 20). */
	uncoveredMinor?: number;
	/**
	 * When a provider pass complete as a whole (every read of it, round 21), planned with this pending
	 * or unknown refund known at its current claim, no longer showed it (round 19). Releases nothing on
	 * its own: an operator who confirmed with the provider that it never settled may record that it
	 * settled what it settled before, usually 0 (`resolveRefund` with `generation`), audited, which
	 * releases only `omittedClaimMinor`.
	 */
	omittedAt?: Date;
	/** With `omittedAt`: the claim that read confirmed missing (round 20). */
	omittedClaimMinor?: number;
}

/** An operator's audited `resolveRefund` decision (round 19). */
export interface PaymentOrderRefundDecision {
	id: string;
	/** The authenticated admin user's ID. */
	actor: string;
	decidedAt: Date;
	refundId: string;
	/** What the operator stated the provider settled, in minor units. */
	settledMinor: number;
	/** The request the decision covered: a later, larger request keeps the rest reserved. */
	requestedMinor: number;
	/** `partial`, `dispute` or `omitted` (see `AdminResolveRefundResponse.basis`). */
	basis: "partial" | "dispute" | "omitted";
	/** With `basis: "dispute"`: the dispute generation it settled. */
	disputeGeneration?: string;
	/** With `basis: "omitted"` (round 21): the omission generation it settled. */
	omissionGeneration?: string;
	/** The earlier final amount this decision corrected. */
	previousSettledMinor?: number;
}

/**
 * A provider read the engine rejected because its money did not add up (P8). While it stands, new
 * refunds, refund re-sends and voids answer `PROVIDER_DISCREPANCY`.
 */
export interface PaymentOrderDiscrepancy {
	reason: string;
	/** When the block was last raised. Informational: no clock decides when it clears. */
	observedAt: Date;
	/**
	 * Changes on every raise. A reconciliation clears the block only if it planned its reads against
	 * this generation and the same generation still stands when it writes.
	 */
	generation: string;
	/**
	 * Refunds the rejected observations need explained (every refund that reported live money in
	 * them, and every refund whose own read threw the discrepancy). A clearing reconciliation reads
	 * each on its own again.
	 */
	refundIds: string[];
	/** Voids the rejected observations reported; a clearing reconciliation's snapshot must list them. */
	voidIds: string[];
	/**
	 * Support diagnostics: the money the rejected observations saw for each required refund, by native
	 * ID and by source. A clearing reconciliation must read each refund with evidence at least this
	 * strong; a refund whose own read keeps answering less (`unknown` or 0, a smaller success, or
	 * `failed` after its own record reported `succeeded`) keeps the block standing.
	 */
	refundEvidence?: Record<string, PaymentOrderRetainedRefund>;
	/**
	 * Support diagnostics: the largest amount the rejected observations reported for each required
	 * void. A clearing snapshot must list the void with at least this amount.
	 */
	voidEvidence?: Record<string, number>;
	/**
	 * Money provider reads reported refunded or voided beyond the operations they listed (round 13).
	 * A block that holds any stands until an operator checks the provider and lifts it
	 * (`admin.resolveDiscrepancy`, round 14): no amount or timestamp a later read shows can tell which
	 * money it explains, so no read clears it on its own. A reconciliation that covers everything else
	 * the block requires drops those requirements and leaves this part standing. Absent when no read
	 * reported unexplained money.
	 */
	unexplained?: PaymentOrderUnexplainedMoney;
	/**
	 * Settled refunds the order books that a complete reconciliation read no longer shows (live
	 * sandbox round 11, F11-1): an ID the read omitted, or showed with less settled money, and the
	 * shortfall against what the order books. Booked refunds are never retracted (an overstated refund
	 * only understates what may still be refunded). Like unexplained money, a reconciliation that
	 * covers everything else leaves it standing; it goes when a complete read shows every one of them
	 * again, or when an operator checks them (`admin.verifyRefunds` reports a refund the provider does
	 * not know as `unreadable`) and lifts the block (`admin.resolveDiscrepancy`), which acknowledges
	 * them: a later read that omits them raises nothing. Absent otherwise.
	 */
	unshown?: PaymentOrderUnshownRefunds;
	/**
	 * Payments whose copies disagreed on the gross capture (round 20; Moyasar's payment read beside its
	 * invoice), by native capture ID: `provenMinor`, the smaller amount every copy supported, and
	 * `claimedMinor`, the larger one. Round 21 (freeze and decide): refundable money and callbacks use
	 * the proven amount, and no provider read raises the booked capture while the dispute stands. It
	 * clears on its own only when a fresh read of each of the provider's sources agrees on the proven
	 * amount and the order books exactly that; two sources agreeing on a larger amount still need you.
	 * Otherwise an operator who checked the provider states the gross capture
	 * (`admin.resolveCapture` with `generation`, an amount within `decidable`). A lift
	 * (`admin.resolveDiscrepancy`) never decides a capture. Absent otherwise.
	 */
	captures?: Record<string, PaymentOrderDisputedCapture>;
}

/** A capture a block holds as disputed (`PaymentOrderDiscrepancy.captures`, round 20). */
export interface PaymentOrderDisputedCapture {
	/** The gross capture every copy supported, in minor units: what refundable money counts. */
	provenMinor: number;
	/** The largest gross capture a copy reported, in minor units. */
	claimedMinor: number;
	/**
	 * What the order books for the payment (round 21): the proven amount, or more when it booked a
	 * larger capture before the dispute (kept booked; refundable money still uses `provenMinor`).
	 */
	bookedMinor: number;
	/**
	 * The dispute's generation (round 21): `admin.resolveCapture` must name it. Round 27: it changes
	 * whenever the observed values (`observedMinor`) or what the order books for the capture change, so a
	 * decision prepared on earlier evidence answers `DECISION_STALE`.
	 */
	generation: string;
	/**
	 * Every distinct gross capture the dispute observed, ascending (round 27): each copy of every typed
	 * conflict that joined it, and every report that arrived while it stood. A rejection rejects exactly
	 * these values.
	 */
	observedMinor?: number[];
	/**
	 * The gross capture the order's booked refunds and refund reservations still need from this
	 * payment (round 22, Neon review important 1): no decision may book less. It counts booked refunds
	 * (succeeded and open), the refund money commands reserve, and the unexplained refunded money a
	 * block holds (`unexplained.refunds`); refund evidence a block keeps only for review
	 * (`refundEvidence`) does not count.
	 */
	refundFloorMinor: number;
	/**
	 * The most this payment can book beside the order's other captures (round 25; round 26: computed
	 * against the candidate booking, so a void's release never lowers it): the order's amount less what
	 * they book. No decision books more.
	 */
	ceilingMinor: number;
	/**
	 * The gross amounts `admin.resolveCapture` accepts: from the larger of `provenMinor` and
	 * `refundFloorMinor` up to the smaller of `claimedMinor` and `ceilingMinor` (`0` included when both
	 * ends are `0`). `null` when no amount the evidence supports can be booked: either refund
	 * reservations an operator can release need more than any copy claims, by `shortfallMinor`
	 * (release them first; `resolve-capture` answers `409 CAPTURE_BELOW_REFUNDS` meanwhile), or no
	 * copy's capture can be booked at all (`rejectable`).
	 */
	decidable: { fromMinor: number; toMinor: number } | null;
	/** With `decidable: null`: how much of the floor must be released before any decision fits. */
	shortfallMinor?: number;
	/**
	 * With `shortfallMinor` (round 26; round 27: only what an operator can actually release): the refund
	 * reservations an operator can release. Unresolved refund commands that no confirmed provider record
	 * ties to them (`admin.resolveCommand` with `not_applied`; round 28: with `disownRefundIds` for a
	 * refund that carries the command's key only as observed), disputed or omitted refunds and the
	 * unsettled rest of a partial success (`admin.resolveRefund`), and unexplained-refund holds
	 * (`admin.resolveDiscrepancy`). Refunds no operator can release are not counted: settled refunds,
	 * refunds the provider still shows open that nothing disputes, and (round 28) a command you marked
	 * applied that waits for the provider's receipt (unless its hold names no refund, or every refund it
	 * names is recorded failed, with no live refund carrying its confirmed key), or one a refund
	 * carrying its key confirmed. Never
	 * below `shortfallMinor`, except by `awaitingProviderMinor`.
	 */
	releasableMinor?: number;
	/**
	 * With `shortfallMinor` (round 27): the part of it no release can clear, because refunds no operator
	 * can release (settled, or still open at the provider, or verified as applied and awaiting the
	 * provider's receipt) already need more than the order can capture for this payment. Only the
	 * provider's settlement or failure of them, or an amendment of another capture, clears it. Absent
	 * when releasing is enough.
	 */
	awaitingProviderMinor?: number;
	/**
	 * With `decidable: null` because no copy's capture can be booked whatever is released (round 25;
	 * round 26; round 27; round 28): even `provenMinor` exceeds `ceilingMinor`, or refunds no operator can
	 * release (settled, or still open at the provider, or verified as applied and awaiting the provider's
	 * receipt) need more than `claimedMinor`. `admin.resolveCapture`
	 * then accepts exactly `refundFloorMinor` (`fromMinor` equals `toMinor`) as a decision that rejects
	 * that evidence, keeping every reservation, audited with `rejectedEvidence: true` and the rejected
	 * values (`rejectedMinor`). The rejection, and every amendment after it, covers exactly those values
	 * and the current booking: a repeat of any of them stays final, and any other amount reaches the
	 * books or disputes the capture again. Another gross capture from a verified statement is a separate
	 * reasoned instruction: `admin.amendCapture` once the rejection is recorded.
	 */
	rejectable?: { fromMinor: number; toMinor: number };
}

/**
 * An operator's audited `admin.resolveCapture` decision (round 21): who, when, the capture, the
 * gross amount stated, the disputed range and generation it decided, and what the order booked
 * before. `correction`: the decision booked less than before, so the order's captured total went
 * down and the capture callback it owed carried `correction: true`.
 */
export interface PaymentOrderCaptureDecision {
	id: string;
	/** The authenticated admin user's ID. */
	actor: string;
	decidedAt: Date;
	captureId: string;
	capturedMinor: number;
	provenMinor: number;
	claimedMinor: number;
	generation: string;
	previousBookedMinor: number;
	correction?: true;
	/**
	 * The decision rejected provider evidence the order could not fit (round 25): every copy claimed
	 * more than `ceilingMinor`, or (round 26) refunds no operator can release (settled, or still open
	 * at the provider, or, round 28, verified as applied and awaiting the provider's receipt) needed
	 * more than any copy claimed. `provenMinor` and `claimedMinor` keep the rejected range, and
	 * `capturedMinor` is the refund floor.
	 */
	rejectedEvidence?: true;
	/**
	 * On a rejection (round 27): every distinct value it rejected. Round 28: a rejection of a capture
	 * whose standing decision was itself a rejection carries the earlier rejected values forward, so this
	 * lists the whole lineage's values; a decision that accepted evidence starts a new lineage.
	 */
	rejectedMinor?: number[];
	/** An `admin.amendCapture` amendment (round 25): the decision ID it superseded. */
	amends?: string;
	/** The reason the operator gave (always on an amendment). */
	reason?: string;
	/** On an amendment or a rejection: what the order's refunds needed from the capture then. */
	refundFloorMinor?: number;
	/** On an amendment or a rejection: the most the capture could book beside the order's others. */
	ceilingMinor?: number;
}

/** Settled refunds a block holds as booked but not shown by the provider (F11-1). */
export interface PaymentOrderUnshownRefunds {
	/** The refunds a complete read omitted or showed short, every raise joined. */
	refundIds: string[];
	/**
	 * The largest shortfall a raising read showed: the settled refund money the order books for the
	 * refunds the read was expected to show, less what the read accounted for.
	 */
	shortfallMinor: number;
	/** When the hold was last raised. Informational. */
	raisedAt: Date;
}

/** Unexplained money a block holds (`PaymentOrderDiscrepancy.unexplained`), per kind. */
export interface PaymentOrderUnexplainedMoney {
	refunds?: PaymentOrderUnexplainedPart;
	voids?: PaymentOrderUnexplainedPart;
}

/** One kind of unexplained money a block holds. */
export interface PaymentOrderUnexplainedPart {
	/**
	 * What the order must account for in this kind of money, for the operator's check: the money the
	 * order had booked when the read was applied, plus the unexplained amount. It only rises. Capped at
	 * `Number.MAX_SAFE_INTEGER` (then `exceedsCeiling` is set).
	 */
	requiredMinor: number;
	/** The amount the read that last raised `requiredMinor` reported beyond what it listed. */
	unexplainedMinor: number;
	/**
	 * The requirement is more than the order can ever hold (more than its amount, or beyond exact
	 * integer range): an impossible provider total, which only an operator's lift can answer.
	 */
	exceedsCeiling?: true;
	/** When `requiredMinor` last rose. Informational. */
	raisedAt: Date;
}

/** What one source reported for a refund a block requires (`PaymentOrderDiscrepancy.refundEvidence`). */
export interface PaymentOrderRetainedMoney {
	/** The strongest report: a success over an open state, then the larger amount. */
	state: "succeeded" | "pending" | "unknown";
	amountMinor: number;
	/**
	 * Beside a success: the largest open request this source reported, kept on its own even when the
	 * success is larger (round 13): a success the operator later discounts never erases the request.
	 */
	requestedMinor?: number;
}

/** The retained evidence for one refund a block requires. */
export interface PaymentOrderRetainedRefund {
	/** From the provider's own record of the refund (its individual read, or a command's reply). */
	detail?: PaymentOrderRetainedMoney;
	/** From an order snapshot's entry, a refund list or an identity lookup. */
	list?: PaymentOrderRetainedMoney;
	/**
	 * An operator's `resolveRefund` decision for this refund, held by the block until the write that
	 * clears it records the refund (the ledger's exact-match rule then applies).
	 */
	finalSettledMinor?: number;
}

/**
 * An operator's audited resolution of a discrepancy block (`admin.resolveDiscrepancy`): which block,
 * who, why, when, what the fresh read waived and what ordinary proof covered. The resolution moved no
 * money on the operator's word: it booked the fresh read, kept every open request reserved, and
 * applied the operator decisions the block held (`resolveRefund`).
 */
export interface PaymentOrderDiscrepancyResolution {
	/** Unique per call; tells two operators who resolved the same generation apart. */
	id: string;
	/** The block generation that was resolved. */
	generation: string;
	/** The block's own reason. */
	blockReason: string;
	/** The operator's reason. */
	reason: string;
	/** The authenticated admin user who made the call. */
	actor: string;
	resolvedAt: Date;
	/**
	 * True when the fresh read covered everything the block required by ordinary proof: an ordinary
	 * clear the operator triggered, with nothing waived (`refunds`, `voids` and `unexplained` empty).
	 * A block that held unexplained money is never `covered`.
	 */
	covered: boolean;
	/**
	 * Required refunds whose read did not account for the retained money (waived): retained against
	 * read. Required refunds and voids the read covered are not listed.
	 */
	refunds: Array<{
		refundId: string;
		retained: Pick<PaymentOrderRetainedRefund, "detail" | "list">;
		read: { state: PaymentRefundState; amountMinor: number };
	}>;
	/** Required voids listed below the amount the block retained for them (waived). */
	voids: Array<{ voidId: string; retainedMinor: number; readMinor: number }>;
	/**
	 * Required refunds the capacity cap covered (not waived): the block retained a success larger than
	 * the capture can hold beside the other refunds' settled money, and the read reached that capacity.
	 */
	capped: Array<{
		refundId: string;
		retained: Pick<PaymentOrderRetainedRefund, "detail" | "list">;
		read: { state: PaymentRefundState; amountMinor: number };
		capacityMinor: number;
	}>;
	/**
	 * Every unexplained-money hold the operator lifted, per kind (round 14: such a hold is always the
	 * operator's call): what the block required against what the operator's fresh read listed of that
	 * kind of money (succeeded refunds, explicit reversals, each ID once at its largest amount). Listed
	 * whether or not the read reached the requirement.
	 */
	unexplained: {
		refunds?: { requiredMinor: number; countedMinor: number };
		voids?: { requiredMinor: number; countedMinor: number };
	};
	/**
	 * Set when the operator's fresh reads were bounded (`incompleteKind: "limit"`, rounds 15 and 17):
	 * the adapter's reasons for every bound the pass's reads stopped at, joined, and (round 18) the
	 * routine `"scope"` reasons of the refund lookups beside a bounded order read. The lift then
	 * rested on the operations the reads could reach, and the order's discovery stays due. Absent
	 * when the reads were complete.
	 */
	partialRead?: string;
	/**
	 * The unshown-refund hold the lift acknowledged (F11-1, `PaymentOrderDiscrepancy.unshown`): the
	 * refunds it named and its shortfall. Those refunds stay booked; a later read that omits them
	 * raises nothing. Absent when the block held none.
	 */
	unshown?: { refundIds: string[]; shortfallMinor: number };
	/**
	 * Disputed captures the block still held when lifted (round 21): a lift never decides a capture,
	 * so the block stays on them until `admin.resolveCapture` (or a corroborated read) settles each.
	 */
	captures?: Record<string, { provenMinor: number; claimedMinor: number }>;
}

/**
 * An operator's audited `admin.verifyRefunds` call (round 17): who, when, why (when given), and what
 * each named refund came to. `booked`: the refund's own provider read was checked against this order
 * (its provider order, the refund ID, the order's currency) and recorded, with the state and amount
 * it showed; `inconclusive` (round 18): the read passed the checks but showed no money and no
 * failure, so nothing was recorded; `unreadable`: the read failed (an adapter's refusal that is not
 * about identity included); `foreign`: the read answered for another refund, order, currency or
 * merchant account (the plugin's checks, or the adapter's `identityRefusal`). The call booked
 * provider evidence only and dispatched nothing. Recorded only by a successful batch write.
 */
export interface PaymentOrderRefundVerification {
	/** Unique per call. */
	id: string;
	/** The authenticated admin user who made the call. */
	actor: string;
	verifiedAt: Date;
	/** The operator's reason, when the call gave one. */
	reason?: string;
	refunds: Array<{
		refundId: string;
		/**
		 * `booked`: its own read was recorded. `inconclusive` (round 18): the read showed no money and
		 * no failure, so nothing was recorded. `unreadable`: the read failed. `foreign`: it answered for
		 * another refund, order, currency or merchant account.
		 */
		outcome: "booked" | "inconclusive" | "unreadable" | "foreign";
		/** What the provider's read showed, for a `booked` or `inconclusive` refund. */
		state?: PaymentRefundState;
		amountMinor?: number;
	}>;
}

/** An order as admin endpoints return it: the order plus what an operator may have to resolve. */
export interface PaymentAdminOrder extends PaymentPersistedOrder {
	commands: PaymentOrderCommand[];
	/**
	 * Refunds whose money is still reserved (open, or a partial success's unsettled rest), and every
	 * standing dispute or omission, or a partial decision a larger claim outgrew, also one with
	 * `reservedMinor: 0`.
	 */
	openRefunds: PaymentOrderOpenRefund[];
	/**
	 * The standing discrepancy block, or null. It also holds unexplained money a provider read
	 * reported (`discrepancy.unexplained`): why refunds and voids are refused although no rejected
	 * read named an operation.
	 */
	discrepancy: PaymentOrderDiscrepancy | null;
	/** Blocks an operator resolved with `resolveDiscrepancy`, oldest first (audit). */
	discrepancyResolutions: PaymentOrderDiscrepancyResolution[];
	/** Operators' `verifyRefunds` calls, oldest first (audit). */
	refundVerifications: PaymentOrderRefundVerification[];
	/** Operators' `resolveRefund` decisions, oldest first (audit, round 19). */
	refundDecisions: PaymentOrderRefundDecision[];
	/** Operators' `resolveCapture` decisions, oldest first (audit, round 21). */
	captureDecisions: PaymentOrderCaptureDecision[];
	/**
	 * Operators' refund ownership decisions, oldest first (audit, round 29): `resolveRefundOwner`, and
	 * `resolveCommand` with `applied` naming a refund that also carried another request's confirmed key.
	 */
	refundOwnership: PaymentOrderRefundOwnership[];
}

/**
 * An operator's audited decision on who owns native refunds (round 29): one refund command, or none.
 * It outranks every provider key report and automatic attribution: only the owner may take the
 * refunds, and no other command counts them as carrying its request key.
 */
export interface PaymentOrderRefundOwnership {
	id: string;
	/** The authenticated admin user's ID. */
	actor: string;
	decidedAt: Date;
	refundIds: string[];
	/** The owning command (`commands[].id`), or null: the refunds belong to no command. */
	commandId: string | null;
	/** Other request keys a provider report had confirmed on these refunds, which the decision overruled. */
	overruledKeys: string[];
	reason?: string;
}

/**
 * A provider snapshot as admin endpoints return it: no raw payload, URL or request key. It keeps
 * `incomplete`, the adapter's reason when the snapshot may be missing operations, so an operator
 * can tell a partial read from the provider's whole record.
 */
export type PaymentAdminRemoteOrder = Omit<PaymentOrderState, "raw" | "checkoutUrl" | "requestKey">;

/**
 * A provider snapshot as the buyer's order endpoints return it: the admin view without the adapter's
 * diagnostic `incomplete` reason.
 */
export type PaymentRemoteOrder = Omit<PaymentAdminRemoteOrder, "incomplete">;

export interface PaymentPersistedOrderWithRemote extends PaymentPersistedOrder {
	remote?: PaymentRemoteOrder;
}

export interface PaymentAdminOrderWithRemote extends PaymentAdminOrder {
	remote?: PaymentAdminRemoteOrder;
}

export type PaymentWebhookEvent =
	| {
			/** The payment was authorized (the canonical status stays `authorised`, as in bnpl). */
			kind: "authorized";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			raw: unknown;
	  }
	| {
			kind: "declined";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			reason?: string;
			raw: unknown;
	  }
	| {
			kind: "captured";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			captureId: string;
			amountMinor: number;
			currency: PaymentCurrency;
			raw: unknown;
	  }
	| {
			kind: "refunded";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			refundId: string;
			amountMinor: number;
			currency: PaymentCurrency;
			state: PaymentRefundState;
			raw: unknown;
	  }
	| {
			/** An unpaid checkout was cancelled and can no longer be paid. */
			kind: "canceled";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			raw: unknown;
	  }
	| {
			/** An authorized or captured payment was reversed before settlement. */
			kind: "voided";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			voidId: string;
			/**
			 * From an adapter, the amount the provider reports for the void. In an `onVoided` callback,
			 * the signed change in the order's booked void total since the previous `onVoided`: positive
			 * when reversals book money (also after an overlapping refund failed or a reservation was
			 * released), negative when a later report reduced what they book (an explicit amount below
			 * what a status-only report booked, or a refund recorded after a reversal it overlaps). It is
			 * informational: the callback's `totals.voidedAmountMinor` is the order's booked void total.
			 * In a callback, `voidId` names the reversal that books most of that total.
			 */
			amountMinor?: number;
			raw: unknown;
	  }
	| {
			kind: "expired";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			raw: unknown;
	  }
	| {
			/** A state change the adapter cannot express as a money event; the plugin re-fetches. */
			kind: "updated";
			provider: string;
			orderId: string;
			orderReferenceId?: string;
			status?: CanonicalStatus;
			raw: unknown;
	  }
	| {
			kind: "unknown";
			provider: string;
			orderId?: string;
			eventType: string;
			raw: unknown;
	  };

export type PaymentWebhookEventKind = PaymentWebhookEvent["kind"];

export type PaymentVerifyWebhookResult =
	| {
			ok: true;
			/**
			 * The verified payload, already stripped of credentials (Moyasar `secret_token`), handshake
			 * codes, and hosted-page tokens. The plugin persists it for replay, so it must be safe to store.
			 */
			payload: Record<string, unknown>;
			/** Identity of this delivery, for inbox dedupe only. Never used as a ledger key. */
			deliveryId: string;
			/**
			 * The provider's own name for the event (Moyasar `payment_refunded`, Tap `refund.REFUNDED`).
			 * The plugin stores it on the inbox row so operators can tell deliveries apart.
			 */
			eventType?: string;
			/**
			 * Secret protocol data a handshake needs (e.g. Moyasar's `verification_code`), kept out of
			 * `payload`. The plugin passes it to `handleWebhookHandshake` in the same request and never
			 * persists or logs it.
			 */
			handshake?: Record<string, unknown>;
	  }
	| {
			ok: false;
			reason: string;
	  };
