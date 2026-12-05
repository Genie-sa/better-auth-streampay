/** A failed renewal is reported, never thrown: the holder's own fenced writes notice a lost claim. */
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
