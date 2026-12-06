import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { DATA, here, PORT, SESSION } from "./config.mjs";
import { log, redact, TUNNEL_HOST, TUNNEL_ORIGIN } from "./runner.mjs";
import { ADMIN } from "./http.mjs";

const children = [];
export let tunnelKind = "none";
let tunnelStartedAt = 0;
function spawnTunnel(label, command, argv, pattern, timeoutMs) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, argv, { stdio: ["ignore", "pipe", "pipe"] });
		children.push(child);
		let buffer = "";
		let settled = false;
		const fail = (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (child.exitCode === null) child.kill("SIGTERM");
			reject(error);
		};
		const timer = setTimeout(
			() => fail(new Error(`${label} did not print a URL in ${timeoutMs / 1000}s`)),
			timeoutMs,
		);
		const onData = (chunk) => {
			buffer += chunk.toString();
			writeFileSync(
				`${DATA}/${label}.log`,
				buffer.replace(TUNNEL_ORIGIN, "<tunnel>").replace(TUNNEL_HOST, "<tunnel>"),
			);
			const match = pattern.exec(buffer);
			if (match && !settled) {
				settled = true;
				clearTimeout(timer);
				resolve(match[0]);
			}
		};
		child.stdout.on("data", onData);
		child.stderr.on("data", onData);
		child.on("exit", (code) =>
			fail(
				new Error(
					`${label} exited ${code}: ${buffer.replace(TUNNEL_ORIGIN, "<tunnel>").slice(-200).trim()}`,
				),
			),
		);
	});
}
// Cloudflare quick tunnels get rate-limited (1015/429): try cloudflared once, then Pinggy (60-minute lifetime).
export async function startTunnel() {
	if (
		process.argv.includes("--tunnel") &&
		process.argv[process.argv.indexOf("--tunnel") + 1] === "pinggy"
	) {
		log("tunnel: --tunnel pinggy, skipping cloudflared");
	} else {
		try {
			const url = await spawnTunnel(
				"cloudflared",
				"cloudflared",
				["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${PORT}`],
				/https:\/\/[a-z0-9-]+\.trycloudflare\.com/,
				30_000,
			);
			tunnelKind = "cloudflared";
			tunnelStartedAt = Date.now();
			return url;
		} catch (error) {
			log(`tunnel: cloudflared failed (${redact(error.message)}); falling back to Pinggy`);
		}
	}
	const url = await spawnTunnel(
		"pinggy",
		"ssh",
		[
			"-p",
			"443",
			"-o",
			"StrictHostKeyChecking=accept-new",
			"-o",
			"ServerAliveInterval=30",
			"-o",
			"ExitOnForwardFailure=yes",
			"-R0:127.0.0.1:" + PORT,
			"a.pinggy.io",
		],
		/https:\/\/[a-z0-9-]+\.free\.pinggy\.net/,
		45_000,
	);
	tunnelKind = "pinggy";
	tunnelStartedAt = Date.now();
	return url;
}
export const tunnelMinutes = () => Math.round((Date.now() - tunnelStartedAt) / 60_000);
export function startServer(baseURL) {
	const child = spawn(process.execPath, [`${here}server.mjs`], {
		env: {
			...process.env,
			PUBLIC_BASE_URL: baseURL,
			PORT: String(PORT),
			DATA_DIR: DATA,
			E2E_ADMIN_EMAIL: ADMIN.email,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	children.push(child);
	let out = "";
	const capture = (chunk) => {
		out += chunk.toString();
		writeFileSync(`${DATA}/server.log`, out);
	};
	child.stdout.on("data", capture);
	child.stderr.on("data", capture);
	return child;
}
export function cleanupProcesses() {
	for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
	spawnSync("agent-browser", ["--session", SESSION, "close"], { stdio: "ignore" });
}
process.on("SIGINT", () => {
	cleanupProcesses();
	process.exit(130);
});
