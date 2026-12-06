import { CALLBACKS_FILE } from "./config.mjs";
import { assert, sleep } from "./runner.mjs";
import { briefEntry, journal, ledgerEntries, orderRow, pendingOf, readJsonl, refundEntries, succeededRefunds } from "./store.mjs";
import { moyasarProvider, tapc, tapProvider, tapRetry } from "./providers.mjs";

export const ledgerMismatches = [];
export const referenceOnlyBindings = [];
async function providerMoney(row) {
	if (row.provider === "moyasar") {
		if (!row.providerPaymentId) return { captured: 0, refunded: 0, voided: 0, note: "no payment" };
		const p = await moyasarProvider.client.getPayment(row.providerPaymentId);
		const paidLike = ["paid", "captured", "refunded", "voided"].includes(p.status);
		const captured = paidLike ? p.captured || p.amount : 0;
		return {
			captured,
			refunded: p.refunded ?? 0,
			voided: p.status === "voided" ? captured : 0,
			note: `payment ${p.status}`,
			refundCount: (p.refunded ?? 0) > 0 ? 1 : 0,
		};
	}
	const charge = await tapRetry(
		() => tapc.retrieveCharge(row.providerOrderId),
		"ledger charge read",
	);
	const captured = charge.status === "CAPTURED" ? Math.round(Number(charge.amount) * 100) : 0;
	const ids = (charge.refunds?.refund ?? []).map((r) => r.id ?? r);
	let refunded = 0;
	const states = [];
	// Many refunds are read through Tap's paged list (50 a page) to stay inside the shared sandbox's rate limit.
	if (ids.length >= 40 || succeededRefunds(row).length >= 40) {
		const rows = [];
		let after;
		let pages = 0;
		for (;;) {
			await sleep(1500);
			const page = await tapRetry(
				() =>
					tapProvider.client.listRefunds({
						charges: [row.providerOrderId],
						limit: 50,
						...(after ? { starting_after: after } : {}),
					}),
				"ledger refund list",
			);
			pages++;
			const got = page.refunds ?? [];
			rows.push(...got.filter((r) => !rows.some((x) => x.id === r.id)));
			if (got.length === 0 || !(page.has_more ?? got.length >= 50) || pages >= 10) break;
			after = got.at(-1).id;
		}
		for (const r of rows) {
			states.push(r.status);
			if (r.status === "REFUNDED") refunded += Math.round(Number(r.amount) * 100);
		}
		return {
			captured,
			refunded,
			voided: 0,
			note: `charge ${charge.status}, ${rows.length} refunds over ${pages} list pages (charge embeds ${ids.length}), ${states.filter((x) => x === "REFUNDED").length} REFUNDED`,
			refundCount: states.filter((x) => x === "REFUNDED").length,
		};
	}
	for (const id of ids) {
		await sleep(1200);
		const r = await tapRetry(() => tapc.retrieveRefund(id), "ledger refund read");
		states.push(r.status);
		if (r.status === "REFUNDED") refunded += Math.round(Number(r.amount) * 100);
	}
	return {
		captured,
		refunded,
		voided: 0,
		note: `charge ${charge.status}, ${ids.length} refunds ${JSON.stringify(states)}`,
		refundCount: states.filter((s) => s === "REFUNDED").length,
	};
}
function callbackMoney(row) {
	const mine = orderCallbacks(row).filter((c) => c.event);
	const sum = (type) =>
		mine.filter((c) => c.type === type).reduce((s, c) => s + (c.event.amountMinor ?? 0), 0);
	return {
		captured: sum("captured"),
		refunded: sum("refunded"),
		voided: sum("voided"),
		n: mine.length,
	};
}
export const totalsMismatches = [];
const TOTAL_KEYS = [
	["captured", "capturedAmountMinor"],
	["refunded", "refundedAmountMinor"],
	["voided", "voidedAmountMinor"],
];
export const totalsOf = (c) =>
	c.totals && Object.fromEntries(TOTAL_KEYS.map(([k, f]) => [k, c.totals[f]]));
export const orderCallbacks = (row) => {
	const seen = new Set();
	return readJsonl(CALLBACKS_FILE).filter(
		(c) =>
			c.orderReferenceId === row.orderReferenceId &&
			!["payload", "checkoutCreated"].includes(c.type) &&
			!seen.has(c.callbackId) &&
			seen.add(c.callbackId),
	);
};
// Each run of consecutive callbacks with identical totals is one write: after its deltas the running sums must equal them.
export function totalsCheck(row) {
	const cbs = orderCallbacks(row);
	const problems = [];
	if (cbs.length === 0) return { problems, trace: "no callbacks" };
	const missing = cbs.filter(
		(c) => !c.totals || TOTAL_KEYS.some(([, f]) => !Number.isSafeInteger(c.totals[f])),
	);
	if (missing.length)
		problems.push(
			`totals missing on ${missing.length} callbacks (${[...new Set(missing.map((c) => c.type))]})`,
		);
	const sums = { captured: 0, refunded: 0, voided: 0 };
	const groups = [];
	for (let i = 0; i < cbs.length; ) {
		const key = JSON.stringify(totalsOf(cbs[i]));
		let j = i;
		while (j < cbs.length && JSON.stringify(totalsOf(cbs[j])) === key) j++;
		for (const c of cbs.slice(i, j))
			if (["captured", "refunded", "voided"].includes(c.type) && c.event)
				sums[c.type] += c.event.amountMinor ?? 0;
		const t = totalsOf(cbs[i]);
		groups.push(
			`${cbs
				.slice(i, j)
				.map((c) => c.type)
				.join("+")}→${t ? `${t.captured}/${t.refunded}/${t.voided}` : "?"}`,
		);
		if (t)
			for (const [k] of TOTAL_KEYS)
				if (t[k] !== sums[k])
					problems.push(
						`totals.${k} ${t[k]} ≠ running sum ${sums[k]} after [${cbs
							.slice(i, j)
							.map((c) => c.type)
							.join("+")}]`,
					);
		i = j;
	}
	const last = totalsOf(cbs.at(-1));
	const final = {
		captured: row.capturedAmountMinor,
		refunded: row.refundedAmountMinor,
		voided: row.voidedAmountMinor,
	};
	if (last)
		for (const [k] of TOTAL_KEYS)
			if (last[k] !== final[k])
				problems.push(`last callback totals.${k} ${last[k]} ≠ order ${final[k]}`);
	return { problems, trace: groups.join(", ") };
}
export async function ledgerAgree(providerOrderId, label, { throwOnMismatch = true } = {}) {
	const row = orderRow(providerOrderId);
	assert(row, `no order for ${providerOrderId}`);
	const remote = await providerMoney(row);
	const cb = callbackMoney(row);
	const order = {
		captured: row.capturedAmountMinor,
		refunded: row.refundedAmountMinor,
		pendingRefund: row.pendingRefundAmountMinor,
		voided: row.voidedAmountMinor,
	};
	const refundable = Math.max(
		0,
		order.captured - order.refunded - order.pendingRefund - order.voided,
	);
	const remoteRefundable = Math.max(0, remote.captured - remote.refunded - remote.voided);
	const problems = [];
	for (const k of ["captured", "refunded", "voided"]) {
		if (order[k] !== remote[k]) problems.push(`${k}: order ${order[k]} vs provider ${remote[k]}`);
		if (order[k] !== cb[k]) problems.push(`${k}: order ${order[k]} vs callbacks ${cb[k]}`);
	}
	if (refundable !== remoteRefundable)
		problems.push(`refundable: order ${refundable} vs provider ${remoteRefundable}`);
	if (
		order.pendingRefund !== 0 &&
		pendingOf(providerOrderId).length === 0 &&
		!journal(providerOrderId).some((e) => e.awaiting)
	)
		problems.push(`pendingRefund ${order.pendingRefund} with no open command`);
	const ledgerRefunded = succeededRefunds(row).reduce((s, e) => s + e.succeeded.amountMinor, 0);
	if (ledgerRefunded !== order.refunded)
		problems.push(`refunded: order ${order.refunded} vs ledger succeeded sum ${ledgerRefunded}`);
	const tc = totalsCheck(row);
	if (tc.problems.length) {
		problems.push(...tc.problems.map((p) => `totals: ${p}`));
		totalsMismatches.push({
			label,
			providerOrderId: `${providerOrderId.slice(0, 12)}…`,
			provider: row.provider,
			problems: tc.problems,
			trace: tc.trace,
		});
	}
	const inferred = refundEntries(row)
		.filter((e) => e.request?.inferred)
		.map((e) => briefEntry(e).key);
	if (inferred.length)
		referenceOnlyBindings.push({ label, provider: row.provider, keys: inferred });
	const evidence = `${label}: order ${JSON.stringify(order)} refundable=${refundable}; provider ${JSON.stringify({ captured: remote.captured, refunded: remote.refunded, voided: remote.voided })} (${remote.note}) refundable=${remoteRefundable}; callbacks ${JSON.stringify({ captured: cb.captured, refunded: cb.refunded, voided: cb.voided })}; totals [${tc.trace}]; ledger ${ledgerEntries(row).length} entries${inferred.length ? `; reference-only (inferred) refund bindings ${JSON.stringify(inferred)}` : ""}`;
	if (problems.length) {
		ledgerMismatches.push({
			label,
			providerOrderId: `${providerOrderId.slice(0, 12)}…`,
			provider: row.provider,
			problems,
		});
		if (throwOnMismatch) throw new Error(`ledger mismatch: ${problems.join("; ")} — ${evidence}`);
	}
	return evidence;
}
