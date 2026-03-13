import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/main.ts", "src/preload.ts"],
  format: ["cjs"],
  platform: "node",
  target: "node20",
  sourcemap: true,
  outDir: "dist",
  clean: true,
  external: ["electron"],
  noExternal: ["@act/config", "@act/core"],
});
