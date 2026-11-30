import { readEnvelope, readSdkErrorFields, readValidationDetails } from "./error-envelope";
import { parseStreamPayError } from "./parse-error";

export function formatStreamPayError(err: unknown): string {
	const { body, message: fallback } = readSdkErrorFields(err);
	if (body === undefined) return fallback;
	if (!body || typeof body !== "object") return fallback;

	const envelope = readEnvelope(body);
	if (envelope?.additionalInfo) return envelope.additionalInfo;
	if (envelope?.message) return envelope.message;

	if ("detail" in body && Array.isArray(body.detail) && body.detail.length > 0) {
		const details = readValidationDetails(body);
		if (details.length > 0) {
			return details
				.map((entry) => {
					const loc = entry.loc.length > 0 ? entry.loc.join(".") : "?";
					const msg = entry.msg || "invalid";
					return `${loc}: ${msg}`;
				})
				.join("; ");
		}
		return body.detail.map((entry) => String(entry)).join("; ");
	}

	try {
		return JSON.stringify(body);
	} catch {
		return fallback;
	}
}

const MAX_LOGGED_MESSAGE_LENGTH = 500;

function isProviderError(error: Error): boolean {
	return error.name === "StreamSDKError" || readSdkErrorFields(error).status !== undefined;
}

/**
 * Provider responses may echo submitted values, so a StreamPay error logs only bounded, structured
 * identifiers. Other errors keep their name and a bounded message so operators can diagnose them.
 */
export function summarizeStreamPayError(error: unknown): string {
	if (!(error instanceof Error)) return `Non-Error value thrown (${typeof error})`;
	if (!isProviderError(error)) {
		const message =
			error.message.length > MAX_LOGGED_MESSAGE_LENGTH
				? `${error.message.slice(0, MAX_LOGGED_MESSAGE_LENGTH)}…`
				: error.message;
		return `${error.name}: ${message}`;
	}
	const { status, code, requestId } = parseStreamPayError(error);
	const safeId = /^[A-Za-z0-9_-]{1,128}$/;
	const fields = [];
	if (status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599) {
		fields.push(`status=${status}`);
	}
	if (code && safeId.test(code)) fields.push(`code=${code}`);
	if (requestId && safeId.test(requestId)) fields.push(`request_id=${requestId}`);
	return fields.length
		? `StreamPay request failed [${fields.join(" ")}]`
		: "StreamPay request failed";
}
