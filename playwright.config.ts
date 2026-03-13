import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 60_000,
  fullyParallel: true,
  use: {
    baseURL: "http://127.0.0.1:5079",
    headless: true,
    trace: "on-first-retry",
  },
  webServer: {
    command: "node apps/monitor/dist/index.cjs",
    url: "http://127.0.0.1:5079/api/health",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
