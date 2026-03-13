import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TrackerStore, toCsv } from "../src/shared/state";
import type { AppPaths } from "../src/shared/state";

describe("TrackerStore", () => {
  let root: string;
  let paths: AppPaths;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "act-rewrite-"));
    paths = {
      dataDir: root,
      stateFile: path.join(root, "tracker-state.json"),
      monitorFile: path.join(root, "monitor.json"),
    };
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("seeds initial state and exposes default providers", async () => {
    const store = new TrackerStore(paths);
    await store.ensureInitialized();
    const state = await store.load();
    expect(state.providers.length).toBeGreaterThan(5);
    expect(state.history.length).toBeGreaterThan(0);
  });

  it("marks a configured provider as available after refresh", async () => {
    const store = new TrackerStore(paths);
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
    const store = new TrackerStore(paths);
    await store.ensureInitialized();
    const rows = await store.getHistory(undefined, 5);
    const csv = toCsv(rows);
    expect(csv).toContain("provider_id,provider_name");
    expect(csv.split("\n").length).toBeGreaterThan(1);
  });
});
