import fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppPaths } from "@act/config";
import { toCsv } from "@act/providers";
import { createTestPaths } from "@act/testing";
import { TrackerStore } from "../src/repositories";

describe("TrackerStore", () => {
  let root: string;
  let paths: AppPaths;
  let store: TrackerStore | null = null;

  beforeEach(async () => {
    ({ root, paths } = await createTestPaths());
  });

  afterEach(async () => {
    await store?.close();
    store = null;
    await fs.rm(root, { recursive: true, force: true });
  });

  it("seeds initial state and exposes default providers", async () => {
    store = new TrackerStore(paths);
    await store.ensureInitialized();
    const state = await store.load();
    expect(state.providers.length).toBeGreaterThan(5);
    expect(state.history.length).toBeGreaterThan(0);
  });

  it("marks a configured provider as available after refresh", async () => {
    store = new TrackerStore(paths);
    await store.ensureInitialized();
    await store.upsertProviderConfig({
      providerId: "openai",
      apiKey: "sk-test",
      type: "pay-as-you-go",
      planType: "usage",
      showInTray: false,
      enableNotifications: false,
      enabledSubTrays: [],
      authSource: "Manual",
      models: [],
    });
    await store.refreshAll();
    const latest = await store.getLatestUsage();
    const openai = latest.find((entry) => entry.providerId === "openai");
    expect(openai?.isAvailable).toBe(true);
    expect(openai?.httpStatus).toBe(200);
  });

  it("exports csv rows from history", async () => {
    store = new TrackerStore(paths);
    await store.ensureInitialized();
    const rows = await store.getHistory(undefined, 5);
    const csv = toCsv(rows);
    expect(csv).toContain("provider_id,provider_name");
    expect(csv.split("\n").length).toBeGreaterThan(1);
  });
});
