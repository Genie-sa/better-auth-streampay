import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { CALLBACKS_FILE, DATA, LOGS_FILE } from "./config.mjs";

export const journal = (providerOrderId) =>
	JSON.parse(orderRow(providerOrderId)?.moneyCommands ?? "[]").map((e) => ({
		id: e.id,
		key: e.key,
		state: e.state,
		operation: e.operation ?? e.awaiting?.operation,
		amountMinor: e.amountMinor ?? e.awaiting?.amountMinor,
		reference: e.reference ?? e.awaiting?.reference,
		reservedAt: e.reservedAt,
		leaseUntil: e.leaseUntil,
		hasRequestKey: typeof e.requestKey === "string",
		awaiting: e.awaiting
			? { amountMinor: e.awaiting.amountMinor, refundId: e.awaiting.refundId ?? null }
			: undefined,
	}));
export const pendingOf = (providerOrderId) =>
	journal(providerOrderId).filter((e) => e.state === "pending");
export const providerRequests = (pred = () => true) =>
	logs().filter((l) => l.message === "provider request" && pred(l));
export function readJsonl(file) {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}
export const callbacksFor = (orderId, type) =>
	readJsonl(CALLBACKS_FILE).filter(
		(c) => (c.orderId === orderId || c.providerOrderId === orderId) && (!type || c.type === type),
	);
export const logs = () => readJsonl(LOGS_FILE);
export let db;
export function sql(query, ...params) {
	db ??= new DatabaseSync(`${DATA}/e2e.sqlite`, { readOnly: true });
	return db.prepare(query).all(...params);
}
export const orderRow = (providerOrderId) =>
	sql('SELECT * FROM "gccPaymentOrder" WHERE "providerOrderId" = ?', providerOrderId)[0];
export const webhookRows = (providerOrderId) =>
	sql(
		'SELECT coalesce(json_extract("payload", \'$.type\'), json_extract("payload", \'$.object\')) AS "providerType", json_extract("payload", \'$.status\') AS "providerStatus", "eventType","eventKind","status","attempts","lastError","receivedAt","providerOrderId" FROM "gccPaymentWebhookEvent" WHERE "providerOrderId" = ? ORDER BY "receivedAt"',
		providerOrderId,
	);
export const brief = (row) =>
	row && {
		status: row.status,
		captured: row.capturedAmountMinor,
		refunded: row.refundedAmountMinor,
		pendingRefund: row.pendingRefundAmountMinor,
		voided: row.voidedAmountMinor,
		paymentId: row.providerPaymentId,
		version: row.version,
	};
export function ledgerEntries(row) {
	if (!row?.appliedOperations) return [];
	const parsed = JSON.parse(row.appliedOperations);
	return Object.entries(parsed.entries ?? {}).map(([key, entry]) => ({ key, ...entry }));
}
export const refundEntries = (row) => ledgerEntries(row).filter((e) => e.kind === "refunded");
export const succeededRefunds = (row) => refundEntries(row).filter((e) => e.succeeded);
export const briefEntry = (e) => ({
	key: e.key
		.replace(/gccp-[0-9a-f]{48}/, "gccp-…")
		.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, (m) => `${m.slice(0, 8)}…`),
	...(e.amountMinor !== undefined ? { amountMinor: e.amountMinor } : {}),
	...(e.open ? { open: `${e.open.state}/${e.open.amountMinor}` } : {}),
	...(e.succeeded ? { succeeded: e.succeeded.amountMinor } : {}),
	...(e.failed ? { failed: e.failed.amounts } : {}),
	...(e.request ? { request: true } : {}),
	...(e.announced ? { announced: e.announced } : {}),
});
export const blockView = (providerOrderId) => {
	const d = JSON.parse(orderRow(providerOrderId)?.appliedOperations ?? "{}").discrepancy;
	return d
		? {
				generation: d.generation,
				gen: typeof d.generation === "string" ? `${d.generation.slice(0, 8)}…` : d.generation,
				refundIds: d.refundIds ?? null,
				voidIds: d.voidIds ?? null,
				refundEvidence: d.refundEvidence
					? Object.fromEntries(
							Object.entries(d.refundEvidence).map(([id, ev]) => [
								id.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<paymentId>"),
								ev,
							]),
						)
					: null,
				observedAt: d.observedAt,
				reason: String(d.reason)
					.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>")
					.replace(/ord[-_][\w-]+/g, "<ref>")
					.slice(0, 140),
			}
		: null;
};
