import { createHash, createHmac, randomBytes } from "node:crypto";
import { parseCheckoutAttempt } from "./journals";

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value !== null && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value)
				.filter(([, item]) => item !== undefined)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([key, item]) => [key, canonical(item)]),
		);
	return value;
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/** Fingerprint of a request that ignores object key order and undefined fields. */
export function commandInputHash(value: unknown): string {
	return sha256(JSON.stringify(canonical(value)));
}

export type IdempotencyScope = "checkout" | "refund" | "void" | "cancel";

/** The provider request key for one logical command: a retry reuses it, a changed request never collides. */
export function deriveIdempotencyKey(
	scope: IdempotencyScope,
	orderReferenceId: string,
	inputHash: string,
): string {
	return `gccp-${sha256(JSON.stringify([scope, orderReferenceId, inputHash])).slice(0, 48)}`;
}

export interface ReturnToken {
	token: string;
	hash: string;
	nonce: string;
}

// Only the nonce and the token's hash are stored: a database read alone cannot produce the token.
export function returnTokenFor(secret: string, nonce: string): ReturnToken {
	const token = createHmac("sha256", secret)
		.update(`gcc-payments:return-token:${nonce}`)
		.digest()
		.subarray(0, 16)
		.toString("base64url");
	return { token, hash: hashReturnToken(token), nonce };
}

export function createReturnToken(secret: string): ReturnToken {
	return returnTokenFor(secret, randomBytes(16).toString("base64url"));
}

export function checkoutRequestKey(order: {
	orderReferenceId: string;
	checkoutAttempt?: string | null;
}): string | undefined {
	const attempt = parseCheckoutAttempt(order.checkoutAttempt);
	if (!attempt) return undefined;
	return (
		attempt.requestKey ?? deriveIdempotencyKey("checkout", order.orderReferenceId, attempt.hash)
	);
}

export function hashReturnToken(token: string): string {
	return sha256(`gcc-payments:return:${token}`);
}

export const RETURN_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;
