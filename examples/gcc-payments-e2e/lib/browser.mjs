import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { BASE, DATA, SESSION } from "./config.mjs";
import { assert, redact, sleep, waitFor } from "./runner.mjs";
import { tunnelKind } from "./tunnel.mjs";

// Pinggy shows browsers a notice page unless they send X-Pinggy-No-Screen, which --headers scopes to the tunnel origin.
export function primeBrowser() {
	if (tunnelKind !== "pinggy") return null;
	try {
		const res = spawnSync(
			"agent-browser",
			[
				"--session",
				SESSION,
				"--headers",
				JSON.stringify({ "X-Pinggy-No-Screen": "true" }),
				"open",
				`${BASE}/payment/ping`,
			],
			{ encoding: "utf8", timeout: 90_000 },
		);
		if (res.status !== 0)
			return `agent-browser open failed: ${(res.stderr || res.stdout).slice(0, 200)}`;
		const text =
			spawnSync("agent-browser", ["--session", SESSION, "get", "text", "body"], {
				encoding: "utf8",
				timeout: 30_000,
			}).stdout ?? "";
		if (/pinggy/i.test(text))
			return `the tunnel still shows Pinggy's notice page: ${redact(text.slice(0, 120))}`;
		return null;
	} catch (error) {
		return String(error?.message ?? error);
	}
}
function ab(...cmd) {
	const res = spawnSync("agent-browser", ["--session", SESSION, ...cmd], {
		encoding: "utf8",
		timeout: 90_000,
	});
	if (res.status !== 0)
		throw new Error(
			`agent-browser ${cmd.join(" ")} failed: ${(res.stderr || res.stdout).slice(0, 300)}`,
		);
	return res.stdout;
}
function refFor(snapshot, pattern) {
	for (const line of snapshot.split("\n")) {
		if (pattern.test(line)) {
			const ref = /\[ref=(e\d+)\]/.exec(line)?.[1] ?? /@(e\d+)/.exec(line)?.[1];
			if (ref) return `@${ref}`;
		}
	}
	return null;
}
async function typeSlowly(ref, text) {
	ab("click", ref);
	await sleep(300);
	for (const ch of text) {
		ab("press", ch === " " ? "Space" : ch);
		await sleep(120);
	}
}
// authResult "N" is picked by type-ahead (arrow keys do not move the select in headless Chrome); Tap declines it (516).
export async function payTapHostedPage(url, shotPrefix, authResult = "Y") {
	ab("open", url);
	ab("wait", "3000");
	const field = async (pattern, text) => {
		const snap = await waitFor(
			`Tap field ${pattern}`,
			() => {
				const s = ab("snapshot", "-i");
				return refFor(s, pattern) ? s : null;
			},
			{ timeoutMs: 45_000, intervalMs: 1500 },
		);
		await typeSlowly(refFor(snap, pattern), text);
	};
	await field(/textbox "\s*Card number"/i, "5123450000000008");
	await field(/textbox "MM\/YY"/i, "0139");
	await field(/textbox "CVV"/i, "100");
	await field(/textbox "Card Holder Name/i, "Test Buyer");
	await sleep(800);
	const clickPay = () => {
		const snap = ab("snapshot", "-i");
		const line = snap.split("\n").find((l) => /button "button"/.test(l) && !/disabled/.test(l));
		const ref = line && /ref=(e\d+)/.exec(line)?.[1];
		if (!ref) return false;
		try {
			ab("scrollintoview", `@${ref}`);
		} catch {}
		ab("click", `@${ref}`);
		return true;
	};
	writeFileSync(`${DATA}/${shotPrefix}-snapshot-filled.txt`, ab("snapshot", "-i"));
	assert(clickPay(), "no enabled pay button");
	// The ACS emulator sits in a nested iframe the snapshot cannot see: click Submit by coordinates.
	let finalUrl = "";
	const deadline = Date.now() + 150_000;
	for (let round = 0; Date.now() < deadline; round++) {
		await sleep(10_000);
		finalUrl = ab("get", "url").trim();
		if (finalUrl.startsWith(BASE)) break;
		ab("screenshot", `${DATA}/${shotPrefix}-round-${round}.png`);
		const snap = ab("snapshot", "-i");
		if (
			/textbox "Card Holder Name[^\n]*: \S/.test(snap) &&
			snap.split("\n").some((l) => /button "button"/.test(l) && !/disabled/.test(l))
		) {
			clickPay(); // the first click sometimes only scrolls the button into view
			continue;
		}
		if (authResult === "N") {
			ab("mouse", "move", "706", "312");
			ab("mouse", "down");
			ab("mouse", "up");
			await sleep(500);
			ab("press", "Escape");
			await sleep(300);
			ab("press", "(");
			ab("press", "N");
			await sleep(800);
			ab("screenshot", `${DATA}/${shotPrefix}-round-${round}-selected.png`);
		}
		ab("mouse", "move", "607", "356");
		ab("mouse", "down");
		ab("mouse", "up");
		for (let i = 0; i < 6; i++) {
			await sleep(4000);
			finalUrl = ab("get", "url").trim();
			if (finalUrl.startsWith(BASE)) break;
		}
		if (finalUrl.startsWith(BASE)) break;
	}
	ab("screenshot", `${DATA}/${shotPrefix}-final.png`);
	return finalUrl;
}
