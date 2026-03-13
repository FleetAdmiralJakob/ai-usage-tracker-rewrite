import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: {
      "agent/index": "src/agent/index.ts",
      "cli/index": "src/cli/index.ts",
      "desktop/main": "src/desktop/main.ts",
      "desktop/preload": "src/desktop/preload.ts",
    },
    format: ["cjs"],
    platform: "node",
    target: "node20",
    splitting: false,
    sourcemap: true,
    clean: true,
    dts: false,
    external: ["electron"],
  },
]);
