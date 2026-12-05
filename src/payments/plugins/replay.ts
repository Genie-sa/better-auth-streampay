/** A replay after the dedupe window is a new charge or refund: stop early by the dispatch budget and skew. */
const REPLAY_MARGIN_MS = 5 * 60_000;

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
