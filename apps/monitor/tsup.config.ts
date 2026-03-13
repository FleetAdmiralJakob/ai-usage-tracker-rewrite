import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["cjs"],
  platform: "node",
  target: "node20",
  sourcemap: true,
  outDir: "dist",
  clean: true,
  external: ["better-sqlite3"],
  noExternal: ["@act/api-contract", "@act/config", "@act/core", "@act/db", "@act/providers"],
});
