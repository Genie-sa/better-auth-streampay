import type { PaymentCurrency } from "./money";
import type {
	OptionalProviderResult,
	PaymentCancelCheckoutResult,
	PaymentCaptureArgs,
	PaymentCaptureResult,
	PaymentCheckoutInput,
	PaymentCheckoutLookupFilter,
	PaymentCheckoutResult,
	PaymentMethod,
	PaymentMoneyOperation,
	PaymentOrderState,
	PaymentRefundArgs,
	PaymentRefundDetail,
	PaymentRefundLookup,
	PaymentRefundLookupRequest,
	PaymentRefundResult,
	PaymentRefundState,
	PaymentVerifyWebhookResult,
	PaymentVoidArgs,
	PaymentVoidResult,
	PaymentWebhookEvent,
} from "./types";
import type { AbsoluteUrl } from "./url";

export interface ProviderLogger {
	info: (msg: string) => void;
	warn: (msg: string) => void;
	error: (msg: string) => void;
	debug?: (msg: string) => void;
}

export interface ProviderContext {
	logger: ProviderLogger;
	/**
	 * Refunds the engine has already recorded for the order a `fetchOrder` reads (round 14), by native
	 * ID, with the state and amount it books for each. An optional hint for adapters whose discovery
	 * confirms listed refunds with individual reads under a per-read budget. An adapter may use it to
	 * order its reads (refunds the engine does not know as listed first) or to skip a confirming read
	 * for a listed refund that agrees with its entry here: the engine reads every refund it still
	 * holds open on its own (`fetchRefund`) in the same pass. So a large order makes verified
	 * progress across passes instead of re-reading the same refunds. Never evidence: a refund absent
	 * here, or one that disagrees, is confirmed as usual, and nothing in it is booked.
	 *
	 * A complete read must show every settled refund here (live sandbox round 11, F11-1): one that
	 * omits it, or shows less settled money, raises the order's unshown-refund hold
	 * (`PaymentOrderDiscrepancy.unshown`) for an operator. Read an omitted one on its own; when the
	 * provider answers that it does not exist, the read is complete without it. A refund an operator
	 * acknowledged as unshown is left out of the hint.
	 */
	knownRefunds?: ReadonlyMap<string, ProviderKnownRefund> | undefined;
	/**
	 * Captures a standing discrepancy block disputes for the order a `fetchOrder` reads (round 21,
	 * `PaymentOrderDiscrepancy.captures`), by the native ID the adapter's `captured` operation uses
	 * (for Moyasar, the payment ID). Present only while such a dispute stands, so an ordinary read stays
	 * as cheap as before.
	 *
	 * An adapter whose order read and payment record are separate sources (Moyasar's invoice and its
	 * payment) reads each named capture's own record too, and reports a capture whose sources agree on
	 * identity, currency and gross amount in `PaymentOrderState.corroboratedCaptures`; sources that
	 * still disagree are thrown as a discrepancy with `PaymentProviderError.captures`, as before. A read
	 * of the capture's own record that fails marks the snapshot `incompleteKind: "gap"`. The engine
	 * clears a disputed capture on its own only when a complete pass planned against the block reports
	 * it corroborated at exactly the proven amount and the order books exactly that; anything else,
	 * including two sources agreeing on a larger amount, waits for an operator (`resolve-capture`).
	 * An adapter that ignores the hint never reports a capture corroborated, so its disputes always
	 * wait for an operator.
	 */
	disputedCaptures?: ReadonlySet<string> | undefined;
}

/**
 * Which order a verified webhook delivery belongs to (`PaymentProvider.resolveWebhookTarget`), and
 * what the read that resolved it established (round 15).
 */
export interface PaymentWebhookTarget {
	providerOrderId: string;
	/**
	 * The provider's own record of the delivery's refund, when routing read it (Tap reads the refund
	 * for its signed parent): the same operation `fetchRefund` would return. The plugin applies it as
	 * a refund read, after checking that it names the order it routed to and is in the order's
	 * currency, so what the routing read established is never lost to a lagging later read.
	 *
	 * Round 27: the routing read is one copy of the refund and sees none of the charge's others, so an
	 * adapter that cannot rule out another claimant of its request key marks the key
	 * `requestKeyAttribution: "observed"` (Tap always does). The plugin books its money but completes
	 * no command from it; a pending command with that key gets a confirming lookup instead.
	 */
	refund?: PaymentMoneyOperation;
}

/** One refund the engine recorded (`ProviderContext.knownRefunds`). */
export interface ProviderKnownRefund {
	state: PaymentRefundState;
	amountMinor: number;
}

export type ProviderFetch = typeof globalThis.fetch;

export interface WebhookRequest {
	url: string;
	headers: Headers;
	rawBody: string;
}

export interface ProviderCapabilities {
	/** A refund may cover part of the captured amount. */
	partialRefund: boolean;
	/**
	 * More than one refund may be issued against the same payment. Moyasar allows exactly one
	 * refund per payment, partial or full, so the plugin refuses a second one locally.
	 */
	multipleRefunds: boolean;
	/** Checkouts can authorize only and capture later. */
	manualCapture: boolean;
	partialCapture: boolean;
	/** A paid or authorized payment can be voided (cancelled before settlement). */
	void: boolean;
	/** An unpaid hosted checkout can be cancelled on the provider before it expires. */
	cancelPendingCheckout: boolean;
	/**
	 * The hosted checkout can be restricted to `allowedMethods`. When false, the plugin rejects a
	 * checkout that asks for a restriction instead of silently offering every method.
	 */
	enforcesAllowedMethods: boolean;
	/** Refund requests take a per-request notification URL (Tap). */
	refundNotificationUrl: boolean;
	/** Native operations carry the merchant reference they were created with. */
	operationReferences?: boolean;
	/**
	 * Every refund this adapter dispatches carries the request's `idempotencyKey` at the provider,
	 * and the reads that return whole refund objects (`fetchRefund`, `findRefund`, the refund reply,
	 * a refund list) report it as `requestKey`. A refund the provider records without the key was
	 * therefore not made by an engine command (a dashboard refund can still reuse its merchant
	 * reference). The engine then never attributes a command sent with a key by its merchant
	 * reference alone: the command's reservation stays until an operation carrying its key, its own
	 * direct reply or an operator settles it, and an operator-named refund clears a hold only once a
	 * read shows it carrying the command's key. Tap: true. Moyasar: not applicable (one refund per
	 * payment, matched by amount). Absent means false.
	 *
	 * Round 27 (structural attribution): the key must also be confirmed to answer a command. A read
	 * that states a key without confirming it (a list row or charge summary the adapter did not
	 * positively identify, a refund read on its own, a webhook's routing read) reports it with
	 * `PaymentMoneyOperation.requestKeyAttribution: "observed"`. Such a key books the refund's money
	 * and counts against every other request, but never completes a pending command, proves a failure
	 * or answers a lookup. When a refresh, a webhook or an admin reconcile reports a pending command's
	 * key only as observed, the plugin runs the sweep's lookup (`findRefund`) for that command inline,
	 * without re-sending; the command completes only from that lookup's `found`, a confirmed read, its
	 * own reply or an operator.
	 */
	refundsCarryRequestKey?: boolean;
	/**
	 * Re-sending `createCheckout` with the same `idempotencyKey` within this window returns the
	 * original checkout (or its current state) instead of creating another (Tap: 24 hours). The
	 * window runs from the first request sent with that key; replays do not extend it. The plugin
	 * uses it to recover a create whose response was lost.
	 */
	replayableCreateWindowMs?: number;
	/** Same as `replayableCreateWindowMs`, for `refund` (Tap: 24 hours). */
	replayableRefundWindowMs?: number;
}

export interface ProviderDisplay {
	displayName: string;
	logoUrl?: AbsoluteUrl;
	tagline?: string;
}

/** Outcome of a provider-level webhook handshake, such as Moyasar's endpoint verification. */
export interface WebhookHandshakeResult {
	/** The delivery was a handshake and must not be processed as a payment event. */
	handled: boolean;
	/** Human-readable note for logs, never the secret material itself. */
	detail?: string;
}

export interface PaymentProvider<Id extends string = string> {
	readonly id: Id;
	readonly display: ProviderDisplay;
	readonly capabilities: ProviderCapabilities;
	readonly supportedCurrencies: readonly PaymentCurrency[];
	readonly supportedMethods: readonly PaymentMethod[];
	/** Smallest chargeable amount per currency, in minor units. */
	readonly minimumAmountMinor?: Partial<Record<PaymentCurrency, number>>;

	/**
	 * Creates the hosted checkout. A create that answers with the order's state (a same-key replay of
	 * a checkout that has moved on) returns what it showed as `order` (`PaymentCheckoutResult.order`).
	 */
	createCheckout(input: PaymentCheckoutInput, ctx: ProviderContext): Promise<PaymentCheckoutResult>;
	/**
	 * Fetches the authoritative state with the secret key. The plugin never trusts redirects. Mark the
	 * snapshot `incomplete`, with its `incompleteKind`, whenever it may omit money (see what
	 * "complete" promises on `PaymentOrderState.incomplete`: no money omitted, states may lag toward
	 * pending). An incomplete snapshot's totals cover only what the adapter saw (its listed operations
	 * plus money it saw without an identifiable operation). Check the ID's format before any request:
	 * an ID that cannot name one of the provider's orders is refused without a call.
	 */
	fetchOrder(providerOrderId: string, ctx: ProviderContext): Promise<PaymentOrderState>;
	/**
	 * Sends one refund request. The answer's `refundId` names the operation this request produced
	 * and no other: a native ID is never reused, so a refund after a failed one gets a new ID (see
	 * `PaymentMoneyOperation.id`). Report `failed` only with 0 or the full requested amount, and
	 * record the request's `idempotencyKey` as the operation's `requestKey` when the provider keeps
	 * it. Every answer is checked against the request: another request key or merchant reference,
	 * another currency, or an impossible amount leaves the outcome unknown.
	 */
	refund(
		providerOrderId: string,
		args: PaymentRefundArgs,
		ctx: ProviderContext,
	): Promise<PaymentRefundResult>;
	/**
	 * Reverses an authorized or captured payment before settlement. Required when `capabilities.void`
	 * is true. An order the adapter read while voiding (a preflight) travels as `order` on the result
	 * or on the thrown `PaymentProviderError`, like a refund's.
	 */
	voidPayment?(
		providerOrderId: string,
		args: PaymentVoidArgs,
		ctx: ProviderContext,
	): Promise<OptionalProviderResult<PaymentVoidResult>>;
	/** Cancels an unpaid hosted checkout. Required when `capabilities.cancelPendingCheckout` is true. */
	cancelCheckout?(
		providerOrderId: string,
		ctx: ProviderContext,
	): Promise<OptionalProviderResult<PaymentCancelCheckoutResult>>;
	/**
	 * Re-reads one refund to settle a `pending` or `unknown` refund (Tap `GET /v2/refunds/:id`).
	 * Answer `failed` only on affirmative provider evidence: the provider reports the refund failed,
	 * or the payment can no longer take it and nothing was refunded. While a request whose response
	 * was lost could still land, answer `unknown`; the plugin never infers failure from elapsed time.
	 * On `failed` (possibly with `amountMinor: 0`) the plugin releases the amount it reserved for that
	 * refund ID, not the returned amount. The answer must be the operation `refundId` names (the
	 * same ID, kind `refunded`, the order's currency); the plugin reads it on its own, so a terminal
	 * entry for the ID in `fetchOrder` never stops this read for an outstanding reservation.
	 *
	 * An adapter that reads the whole order to answer (Moyasar reads the invoice) returns that order
	 * as `order` beside the operation (`PaymentRefundDetail`, round 16), following the `fetchOrder`
	 * contract (`incomplete`, `incompleteKind`); attach it to a thrown error with `withObservedOrder`
	 * when the read succeeded but the answer is refused. The plugin books it in the same pass, and a
	 * `"gap"` on it refuses an operator lift like any other read of the pass.
	 *
	 * Ownership (round 18). The operator's `verifyRefunds` passes refund IDs an operator typed, so the
	 * adapter MUST verify with the provider that the refund belongs to `providerOrderId` and to this
	 * merchant account and mode before it answers. When it does not (a refund of another charge or
	 * invoice, another sub-merchant's refund on a shared key), throw `identityRefusal(...)`: the
	 * plugin reports it as `foreign`, and books nothing. Without an `order` beside the answer the
	 * plugin cannot check the parent itself; it checks the operation's kind, ID and currency only.
	 * Any other failure (transport, an unreadable body) is reported `unreadable`.
	 *
	 * Attribution (round 27). A refund read on its own sees none of the order's other copies, so it
	 * cannot rule out another refund claiming the same request key. Unless the adapter confirms the
	 * key some other way, report it with `requestKeyAttribution: "observed"` (Tap always does): the
	 * plugin books the money and leaves any pending command with that key to a confirming lookup.
	 */
	fetchRefund?(
		providerOrderId: string,
		refundId: string,
		ctx: ProviderContext,
	): Promise<PaymentRefundDetail>;
	/**
	 * Whether money can ever land under this native refund ID. An adapter that names a failed or
	 * unknown request with an ID of its own, one no refund ever settles under (Moyasar's
	 * `<paymentId>:refund-attempt:<requestKey>`), answers false for it. The plugin then refuses it as
	 * the refund an operator says a command applied: the hold would wait on a record that can only
	 * ever report 0. Pure and synchronous; absent means every ID can carry money.
	 */
	refundIdCarriesMoney?(refundId: string): boolean;
	/**
	 * Read-only recovery after an uncertain checkout create: finds provider checkouts carrying this
	 * order reference (e.g. from server-written metadata). The plugin verifies each candidate exactly
	 * and leaves ambiguous matches to an operator.
	 *
	 * The filter carries no method selection (`allowedMethods`), so a candidate is matched by its
	 * request key, not by what its page offers. The plugin relies on the key alone: it derives the key
	 * from the whole checkout input, `allowedMethods` included, and an order reference takes only one
	 * input (another answers `CHECKOUT_CONFLICT` before any provider call), so a key never names a
	 * checkout created for another selection. A direct caller that reuses a key for a narrower
	 * request must check the candidate's method selection itself.
	 */
	findCheckoutsByReference?(
		orderReferenceId: string,
		ctx: ProviderContext,
		/**
		 * Narrows the search to the exact create request. `idempotencyKey` is its
		 * `PaymentCheckoutInput.idempotencyKey`; a provider that can filter on it server-side should,
		 * and must still report `requestKey` on each candidate so the plugin can verify the match.
		 * `firstRequestedAt` is when that request was first sent, for providers that search by date.
		 * A search that cannot cover every candidate throws rather than returning a partial list.
		 */
		filter?: PaymentCheckoutLookupFilter,
	): Promise<PaymentOrderState[]>;
	/**
	 * Finds the refund a specific request created, by its idempotency key or merchant reference,
	 * verified against the charge, amount and currency. A refund that recorded a different key is
	 * never a match. A provider whose refunds carry neither, but which allows one refund per payment
	 * (`multipleRefunds: false`), may answer `found` for the payment's single refund when amount and
	 * currency match: any refund request for that payment and amount has that economic outcome.
	 *
	 * `absent` means a complete search found no such refund now. It is not proof the request failed,
	 * since a request whose response was lost can still land: the plugin uses it only to decide that
	 * a re-send is safe, never to release money. Anything less certain is `inconclusive`.
	 *
	 * A `found` operation goes through the same validator as every other read: a recorded key or
	 * reference of another request, a failure other than 0 or the full amount, or a live amount
	 * above the request makes it no evidence. `found` is the adapter's confirmation that the refund is
	 * this request's (round 27): answer it only under positive identity, and never with the key marked
	 * `requestKeyAttribution: "observed"` (the plugin treats such an answer as no proof). Keys on the
	 * siblings in `order` follow the same rule as any order read: confirmed only where the search
	 * positively identified them, observed otherwise. The plugin calls this independently of `fetchRefund`,
	 * so a failing individual read never hides what this lookup finds.
	 *
	 * Return the order the search read as `order` on any answer (round 13): a search that walks the
	 * order's refunds sees siblings of the one it matches (a dashboard refund beside the engine's),
	 * and the plugin books them in the same write as the outcome. `order` follows the `fetchOrder`
	 * contract (`PaymentObservedOrder`; mark it `incomplete` when the search did not read
	 * everything): it carries every refund the search could attribute to the order with the same
	 * checks an order read applies, independently of which one matched, because the engine also uses
	 * it to check a re-send against the order's balance. Without it the plugin keeps the order's
	 * discovery open, so the next sweep reads the order again.
	 *
	 * A read whose money does not add up throws its typed discrepancy (`PaymentProviderError` with
	 * `discrepancy`) exactly as `fetchOrder` would, never an `inconclusive` that drops its evidence.
	 */
	findRefund?(
		providerOrderId: string,
		request: PaymentRefundLookupRequest,
		ctx: ProviderContext,
	): Promise<PaymentRefundLookup>;
	/** Captures an authorized payment. Required when `capabilities.manualCapture` is true. */
	capture?(
		providerOrderId: string,
		args: PaymentCaptureArgs,
		ctx: ProviderContext,
	): Promise<PaymentCaptureResult>;

	verifyWebhook(req: WebhookRequest, ctx: ProviderContext): Promise<PaymentVerifyWebhookResult>;
	/**
	 * Runs after verification and before event processing. Lets an adapter answer protocol
	 * messages, e.g. Moyasar's `webhook_verification` event, which carries a code that must be
	 * posted back before the endpoint receives payment events.
	 */
	handleWebhookHandshake?(
		payload: Record<string, unknown>,
		ctx: ProviderContext,
		/** `PaymentVerifyWebhookResult.handshake` from the same request. Never persisted. */
		handshake?: Record<string, unknown>,
	): Promise<WebhookHandshakeResult>;
	/**
	 * The minimal projection of a verified payload: what the inbox stores, what routing and the
	 * mapping read, and what `onPayload` receives (round 17). The plugin applies it again to every
	 * stored payload it reads back, so a row an older version recorded (before the projection, or with
	 * a wider one) reaches `toCanonicalEvents`, `resolveWebhookTarget` and `onPayload` as one projected
	 * object. It must be idempotent and keep every field those read. Without it the stored payload is
	 * used as recorded.
	 */
	projectWebhookPayload?(payload: Record<string, unknown>): Record<string, unknown>;
	/**
	 * Maps a verified payload to canonical events. Money events must carry the native operation IDs
	 * described on `PaymentMoneyOperation.id`, never delivery IDs. A failed attempt on a still-payable
	 * checkout maps to `updated` (re-fetch), not `declined`.
	 */
	toCanonicalEvents(payload: Record<string, unknown>): PaymentWebhookEvent[];
	/**
	 * Resolves which provider order a verified delivery belongs to from an authoritative read, when
	 * the payload's own pointer is not covered by the signature (Tap signs a refund's ID but not its
	 * `charge_id`). The plugin calls it before routing, and before recording a delivery as ignored.
	 * Returns `null` when the object exists but belongs to no checkout. A read of the delivery's refund
	 * returns what it established as `refund` (`PaymentWebhookTarget.refund`, round 15).
	 */
	resolveWebhookTarget?(
		payload: Record<string, unknown>,
		ctx: ProviderContext,
	): Promise<PaymentWebhookTarget | null>;
}

export type ProviderIds<P extends Record<string, PaymentProvider>> = keyof P & string;
