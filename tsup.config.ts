import { defineConfig } from "tsup";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/client.ts",
    "src/payments/index.ts",
    "src/payments/client.ts",
    "src/payments/server-client.ts",
    "src/payments/providers/moyasar/index.ts",
    "src/payments/providers/tap/index.ts",
  ],
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: true,
  treeshake: true,
  splitting: false,
  target: "node20",
  external: ["better-auth", "@streamsdk/typescript", "zod"],
});
