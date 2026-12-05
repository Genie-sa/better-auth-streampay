/**
 * Runs `run` while `renew` extends the claim it holds every `everyMs`, so a slow but healthy holder
 * is never displaced by another worker running the same work. Each renewal is fenced by the claim's
 * token in the caller's write. A failed renewal is reported, never thrown: the holder keeps running,
 * and its own fenced writes notice a lost claim. The timer never keeps a process alive.
 */
export async function whileRenewing<T>(
	run: () => Promise<T>,
	renew: () => Promise<unknown>,
	everyMs: number,
	onRenewalError: (error: unknown) => void,
): Promise<T> {
	const timer = setInterval(() => {
		renew().catch(onRenewalError);
	}, everyMs);
	(timer as { unref?: () => void }).unref?.();
	try {
		return await run();
	} finally {
		clearInterval(timer);
	}
}
