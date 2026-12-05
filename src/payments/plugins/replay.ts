/**
 * Same-key replays, for checkout recovery and refund re-sends (money rule P3). A provider that
 * deduplicates a request key does so for a window measured from the first request, and a replay
 * never extends it. A replay that reaches the provider after the window closed is a new request: a
 * second charge or a second refund. So the engine stops replaying early, by a margin that covers the
 * whole dispatch budget (an adapter may read before it writes, and each provider HTTP call has up to
 * its 15-second deadline) plus clock skew. Callers check the deadline again after their last awaited
 * step, immediately before the send.
 */
const REPLAY_MARGIN_MS = 5 * 60_000;

/** Whether a replay sent now still reaches the provider inside its deduplication window. */
export function replayWindowOpen(
	windowMs: number | undefined,
	firstSentAt: number | undefined,
	now = Date.now(),
): boolean {
	return (
		windowMs !== undefined &&
		firstSentAt !== undefined &&
		now + REPLAY_MARGIN_MS - firstSentAt < windowMs
	);
}
