#!/usr/bin/env node
// Installs the packed tarball into throwaway projects and imports every entry point the way users
// do: StreamPay users through the root entry, payments users through `./payments`,
// `./payments/client`, `./payments/server-client`, `./moyasar` and `./tap` without the StreamPay SDK
// installed, on Zod 4 and on Zod 3 (both in the peer range), and `./payments/server-client` alone
// with no peer dependency at all, at runtime and under a strict type check. Run after `pnpm build`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const devVersion = (name) => pkg.devDependencies[name];
const work = mkdtempSync(join(tmpdir(), "gcc-packed-"));
const run = (cmd, args, cwd) =>
	execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });

let failures = 0;
function check(label, fn) {
	try {
		fn();
		console.log(`PASS ${label}`);
	} catch (error) {
		failures += 1;
		console.log(`FAIL ${label}\n${error.stderr || error.stdout || error.message}`);
	}
}

try {
	const tarball = run("npm", ["pack", "--pack-destination", work, "--silent"], root).trim();
	const tarPath = join(work, tarball.split("\n").pop());

	function project(name, deps) {
		const dir = join(work, name);
		run("mkdir", ["-p", dir]);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name,
				private: true,
				dependencies: { [pkg.name]: `file:${tarPath}`, ...deps },
			}),
		);
		run("npm", ["install", "--no-audit", "--no-fund", "--silent", "--legacy-peer-deps"], dir);
		return dir;
	}

	/**
	 * Compiles a consumer of every payments entry with skipLibCheck off, so this package's own
	 * declarations are fully checked. Better Auth's declarations reference runtime modules
	 * (bun:sqlite, node:sqlite) a plain consumer doesn't have, so only errors in this package's
	 * payments declarations or the consumer file count.
	 */
	/** Installs the repo's TypeScript and a strict tsconfig that fully checks every declaration. */
	function strictTypeScript(dir) {
		run(
			"npm",
			[
				"install",
				"--no-audit",
				"--no-fund",
				"--silent",
				"--legacy-peer-deps",
				`typescript@${devVersion("typescript")}`,
			],
			dir,
		);
		writeFileSync(
			join(dir, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: {
					strict: true,
					exactOptionalPropertyTypes: true,
					module: "NodeNext",
					moduleResolution: "NodeNext",
					target: "ES2022",
					noEmit: true,
					skipLibCheck: false,
					types: [],
				},
				include: ["types.mts"],
			}),
		);
	}

	/** Runs `tsc` in `dir`, returning its diagnostics (empty when it compiled). */
	function typeErrors(dir) {
		try {
			run(join(dir, "node_modules/.bin/tsc"), ["-p", "."], dir);
			return "";
		} catch (error) {
			return `${error.stdout ?? ""}${error.stderr ?? ""}`;
		}
	}

	function compilePaymentsConsumer(dir) {
		strictTypeScript(dir);
		writeFileSync(
			join(dir, "types.mts"),
			[
				`import { gccPayments, PaymentProviders, checkout } from "${pkg.name}/payments";`,
				`import { gccPaymentsClient } from "${pkg.name}/payments/client";`,
				`import { createPaymentClient } from "${pkg.name}/payments/server-client";`,
				`import { moyasar } from "${pkg.name}/moyasar";`,
				`import { tap, tapChargeRequestDecimals, tapRefundRequestDecimals } from "${pkg.name}/tap";`,
				"const providers = PaymentProviders({",
				`  moyasar: moyasar({ secretKey: "sk_test_x", webhookSecret: "secret" }),`,
				`  tap: tap({ secretKey: "sk_test_x" }),`,
				"});",
				'export const plugin = gccPayments({ providers, use: [checkout({ resolveCheckout: () => ({ totalAmount: { amount: "10.00", currency: "SAR" }, description: "x" }) })] });',
				"export const client = gccPaymentsClient();",
				"export const direct = createPaymentClient({ providers });",
				// A method the provider's type declares keeps its own result: no `| void` widening.
				'export const voided = async (): Promise<string> => (await direct.moyasar.voidPayment("inv_1", { idempotencyKey: "k" })).status;',
				'export const canceled = async (): Promise<string> => (await direct.moyasar.cancelCheckout("inv_1")).status;',
				// The `TapClient` precision helpers are public on `./tap` (round 30, docs review N1).
				'export const places: [number, number] = [tapChargeRequestDecimals("JOD"), tapRefundRequestDecimals("JOD")];',
			].join("\n"),
		);
		const ours = typeErrors(dir)
			.split("\n")
			.filter(
				(line) =>
					line.includes(`node_modules/${pkg.name}/dist/payments/`) || line.startsWith("types.mts"),
			);
		if (ours.length > 0) throw new Error(ours.join("\n"));
	}

	const peers = { "better-auth": devVersion("better-auth"), zod: devVersion("zod") };
	const paymentsOnly = project("payments-only", peers);
	const entries = ["payments", "payments/client", "payments/server-client", "moyasar", "tap"];

	check("payments entries load under ESM without the StreamPay SDK", () => {
		const imports = entries.map((e, i) => `import * as m${i} from "${pkg.name}/${e}";`).join("\n");
		const asserts = entries
			.map((e, i) => `if (Object.keys(m${i}).length === 0) throw new Error("empty ${e}");`)
			.join("\n");
		writeFileSync(join(paymentsOnly, "esm.mjs"), `${imports}\n${asserts}\n`);
		run("node", ["esm.mjs"], paymentsOnly);
	});

	check("payments entries load under CJS without the StreamPay SDK", () => {
		const body = entries
			.map(
				(e) =>
					`if (Object.keys(require("${pkg.name}/${e}")).length === 0) throw new Error("empty ${e}");`,
			)
			.join("\n");
		writeFileSync(join(paymentsOnly, "cjs.cjs"), `${body}\n`);
		run("node", ["cjs.cjs"], paymentsOnly);
	});

	check("the tap entry exports the TapClient precision helpers under ESM and CJS", () => {
		// Round 30 (docs review N1): a direct `TapClient` caller checks an amount's decimals first.
		const body = (load) =>
			[
				load,
				'const got = [tapEntry.tapChargeRequestDecimals("JOD"), tapEntry.tapRefundRequestDecimals("JOD"), tapEntry.tapRefundRequestDecimals("KWD"), tapEntry.tapRefundRequestDecimals("SAR")];',
				'if (got.join() !== "3,2,3,2") throw new Error("precision helpers answered " + got.join());',
			].join("\n");
		writeFileSync(
			join(paymentsOnly, "precision.mjs"),
			body(`import * as tapEntry from "${pkg.name}/tap";`),
		);
		writeFileSync(
			join(paymentsOnly, "precision.cjs"),
			body(`const tapEntry = require("${pkg.name}/tap");`),
		);
		run("node", ["precision.mjs"], paymentsOnly);
		run("node", ["precision.cjs"], paymentsOnly);
	});

	check("payments types compile without the StreamPay SDK", () => {
		compilePaymentsConsumer(paymentsOnly);
	});

	check("error guards recognise errors and validation causes made by another entry", () => {
		// `splitting: false` gives every entry its own copy of the error classes: the registered
		// brands must make `instanceof` and the guards work across copies, under ESM and CJS. A Tap
		// checkout with an overlong metadata value fails its schema before any request.
		const body = (load) =>
			[
				load,
				"const input = {",
				'  orderReferenceId: "order-1", description: "x", idempotencyKey: "key-1",',
				'  totalAmount: { amount: "10.00", currency: "SAR" },',
				'  customer: { firstName: "Sara", email: "buyer@example.com" },',
				'  urls: { return: "https://example.com/r", cancel: "https://example.com/c", notification: "https://example.com/n" },',
				'  metadata: { note: "a".repeat(1000) },',
				"};",
				"const logger = { info() {}, warn() {}, error() {} };",
				'const provider = tapEntry.tap({ secretKey: "sk_test_x", fetch: () => { throw new Error("no request expected"); } });',
				"Promise.resolve().then(() => provider.createCheckout(input, { logger })).then(",
				'  () => { throw new Error("expected a schema failure"); },',
				"  (error) => {",
				'    if (!server.isPaymentPluginError(error) || !(error instanceof payments.PaymentPluginError)) throw new Error("plugin error not recognised");',
				"    const cause = error.cause;",
				'    if (!server.isProviderValidationError(cause)) throw new Error("server-client guard missed the cause");',
				'    if (!(cause instanceof server.ProviderValidationError)) throw new Error("server-client instanceof missed the cause");',
				'    if (!payments.isProviderValidationError(cause)) throw new Error("payments guard missed the cause");',
				'    if (server.isProviderValidationError(new Error("x"))) throw new Error("guard accepted a plain error");',
				// Round 32 (adapter important 1): the typed "no such refund" signal crosses entries too.
				'    const missing = payments.refundNotFound("custom", "no such refund");',
				'    if (!server.isRefundNotFound(new Error("wrapped", { cause: missing }))) throw new Error("server-client missed refundNotFound");',
				'    if (payments.isRefundNotFound(new server.PaymentProviderError("custom", "not found", { status: 404 }))) throw new Error("a bare 404 passed as refundNotFound");',
				"  },",
				").catch((error) => { console.error(error); process.exit(1); });",
			].join("\n");
		writeFileSync(
			join(paymentsOnly, "cross-esm.mjs"),
			body(
				[
					`import * as tapEntry from "${pkg.name}/tap";`,
					`import * as server from "${pkg.name}/payments/server-client";`,
					`import * as payments from "${pkg.name}/payments";`,
				].join("\n"),
			),
		);
		writeFileSync(
			join(paymentsOnly, "cross-cjs.cjs"),
			body(
				[
					`const tapEntry = require("${pkg.name}/tap");`,
					`const server = require("${pkg.name}/payments/server-client");`,
					`const payments = require("${pkg.name}/payments");`,
				].join("\n"),
			),
		);
		run("node", ["cross-esm.mjs"], paymentsOnly);
		run("node", ["cross-cjs.cjs"], paymentsOnly);
	});

	check("the browser client bundle imports no server-only module", () => {
		// The client entry runs in browsers: a Node builtin or Better Auth's server API breaks the bundle.
		const specifier =
			/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm;
		const serverOnly = (name) =>
			name.startsWith("node:") ||
			builtinModules.includes(name) ||
			name === "better-auth/api" ||
			name.startsWith("better-auth/api/");
		const offending = ["client.js", "client.cjs"].flatMap((file) => {
			const code = readFileSync(
				join(paymentsOnly, "node_modules", pkg.name, "dist/payments", file),
				"utf8",
			);
			return [...code.matchAll(specifier)]
				.map((match) => match[1])
				.filter(serverOnly)
				.map((name) => `${file}: ${name}`);
		});
		if (offending.length > 0) throw new Error(offending.join("\n"));
	});

	check("the server client bundle imports nothing from Better Auth or Zod", () => {
		// `./payments/server-client` serves scripts that do not install Better Auth.
		const specifier =
			/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm;
		const offending = ["server-client.js", "server-client.cjs"].flatMap((file) => {
			const code = readFileSync(
				join(paymentsOnly, "node_modules", pkg.name, "dist/payments", file),
				"utf8",
			);
			return [...code.matchAll(specifier)]
				.map((match) => match[1])
				.filter((name) => /^(better-auth|zod)(\/|$)/.test(name))
				.map((name) => `${file}: ${name}`);
		});
		if (offending.length > 0) throw new Error(offending.join("\n"));
	});

	// Installed without any peer dependency: Better Auth, Zod and the StreamPay SDK are all absent.
	const scriptOnly = project("server-client-only", {});
	check("the server client loads and works with no peer dependency installed", () => {
		const names = [
			"createPaymentClient",
			"PaymentProviders",
			"PaymentPluginError",
			"PaymentProviderError",
			"isPaymentPluginError",
			"isPaymentProviderError",
			"isProviderValidationError",
			"ProviderValidationError",
			"PAYMENT_ERROR_CODES",
			"formatAmount",
			"parseAmount",
			// Custom adapters build and read observed orders with these (round 15, Neon I1).
			"observedOrderOf",
			"withObservedOrder",
			"moneyParseMessage",
		];
		const body = (load) =>
			[
				load,
				`for (const name of ${JSON.stringify(names)}) if (!m[name]) throw new Error("missing " + name);`,
				'if (m.parseAmount({ amount: "1.500", currency: "KWD" }) !== 1500) throw new Error("parseAmount");',
				'if (!m.isPaymentPluginError(new m.PaymentPluginError("INVALID_AMOUNT"))) throw new Error("guard");',
				'const seen = { providerOrderId: "ord_1" };',
				'if (m.observedOrderOf(m.withObservedOrder("custom", new TypeError("lost"), seen)) !== seen) throw new Error("observed order");',
			].join("\n");
		writeFileSync(
			join(scriptOnly, "esm.mjs"),
			body(`import * as m from "${pkg.name}/payments/server-client";`),
		);
		writeFileSync(
			join(scriptOnly, "cjs.cjs"),
			body(`const m = require("${pkg.name}/payments/server-client");`),
		);
		run("node", ["esm.mjs"], scriptOnly);
		run("node", ["cjs.cjs"], scriptOnly);
	});

	check("the server client types compile strictly with no peer dependency installed", () => {
		// `./payments/server-client` promises scripts that need neither Better Auth nor Zod, and its
		// declarations must keep that promise under `skipLibCheck: false`: a declaration that imports
		// `zod` (as the URL schemas once did through the shared provider chunk) fails with TS2307.
		for (const peer of ["zod", "better-auth", "@streamsdk/typescript"])
			if (existsSync(join(scriptOnly, "node_modules", peer)))
				throw new Error(`${peer} is installed in the zero-peer project`);
		strictTypeScript(scriptOnly);
		writeFileSync(
			join(scriptOnly, "types.mts"),
			[
				"import {",
				"  createPaymentClient,",
				"  formatAmount,",
				"  isPaymentProviderError,",
				"  PAYMENT_ERROR_CODES,",
				"  type PaymentProvider,",
				"  PaymentPluginError,",
				"  PaymentProviders,",
				"  parseAmount,",
				"  type PaymentCheckoutInput,",
				"  type PaymentOrderState,",
				"  type PaymentRefundResult,",
				"  type PaymentVoidResult,",
				"  type ProviderCapabilities,",
				// Custom adapter surface (round 15, Neon I1).
				"  moneyParseMessage,",
				"  observedOrderOf,",
				"  withObservedOrder,",
				"  type PaymentIncompleteKind,",
				"  type PaymentMoneyParseErrorCode,",
				"  type PaymentObservedOrder,",
				"  type PaymentWebhookTarget,",
				"  type ProviderKnownRefund,",
				`} from "${pkg.name}/payments/server-client";`,
				'declare const custom: PaymentProvider<"custom">;',
				// The operation contract types come from this entry too.
				"export type Contract = [PaymentCheckoutInput, PaymentOrderState, PaymentRefundResult, PaymentVoidResult, ProviderCapabilities];",
				'export const status = async (): Promise<PaymentOrderState["status"]> => (await client.custom.fetchOrder("ord_1")).status;',
				"const providers = PaymentProviders({ custom });",
				"export const client = createPaymentClient({ providers });",
				'export const order = client.custom.fetchOrder("ord_1");',
				'export const viaId = client.fetchOrder("custom", "ord_1");',
				"export const code: string = PAYMENT_ERROR_CODES.REFUND_OUTCOME_UNKNOWN.code;",
				'export const minor: number = parseAmount(formatAmount(1500, "KWD"));',
				"export const known = (error: unknown): boolean =>",
				"  isPaymentProviderError(error) || error instanceof PaymentPluginError;",
				'export const kind: PaymentIncompleteKind = "limit";',
				'export const target: PaymentWebhookTarget = { providerOrderId: "ord_1" };',
				'export const hint: ProviderKnownRefund = { state: "pending", amountMinor: 100 };',
				'export const parseCode: PaymentMoneyParseErrorCode = "INVALID_FORMAT";',
				"export const parseText: string = moneyParseMessage(parseCode);",
				"export const carried = (error: unknown, order: PaymentObservedOrder): unknown =>",
				'  withObservedOrder("custom", error, order);',
				"export const seen = (error: unknown): PaymentObservedOrder | undefined => observedOrderOf(error);",
			].join("\n"),
		);
		const errors = typeErrors(scriptOnly);
		if (errors.length > 0) throw new Error(errors);
	});

	// The peer range admits Zod 3: the public declarations must not depend on Zod 4's types.
	const zod3 = project("payments-zod3", {
		"better-auth": devVersion("better-auth"),
		zod: "^3.24.0",
	});
	check("payments entries load with Zod 3", () => {
		const imports = entries.map((e, i) => `import * as m${i} from "${pkg.name}/${e}";`).join("\n");
		const asserts = entries
			.map((e, i) => `if (Object.keys(m${i}).length === 0) throw new Error("empty ${e}");`)
			.join("\n");
		writeFileSync(join(zod3, "esm.mjs"), `${imports}\n${asserts}\n`);
		run("node", ["esm.mjs"], zod3);
	});

	check("payments types compile with Zod 3", () => {
		compilePaymentsConsumer(zod3);
	});

	const streampayUser = project("streampay-user", {
		...peers,
		"@streamsdk/typescript": devVersion("@streamsdk/typescript"),
	});
	check("StreamPay root and client entries load under ESM and CJS", () => {
		writeFileSync(
			join(streampayUser, "esm.mjs"),
			`import { streampay, checkout } from "${pkg.name}";\nimport { streampayClient } from "${pkg.name}/client";\nif (!streampay || !checkout || !streampayClient) throw new Error("missing export");\n`,
		);
		writeFileSync(
			join(streampayUser, "cjs.cjs"),
			`const r = require("${pkg.name}");\nconst c = require("${pkg.name}/client");\nif (!r.streampay || !c.streampayClient) throw new Error("missing export");\n`,
		);
		run("node", ["esm.mjs"], streampayUser);
		run("node", ["cjs.cjs"], streampayUser);
	});
} finally {
	rmSync(work, { recursive: true, force: true });
}

if (failures > 0) {
	console.log(`${failures} packed-consumer check(s) failed`);
	process.exit(1);
}
console.log("All packed-consumer checks passed");
