import fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppPaths } from "@act/config";
import type { ProviderUsage } from "@act/core";
import type { ProviderRuntime } from "@act/providers";
import { buildUsageSnapshot, toCsv } from "@act/providers";
import { createTestPaths } from "@act/testing";
import { TrackerStore } from "../src/repositories";

describe("TrackerStore", () => {
  let root: string;
  let paths: AppPaths;
  let store: TrackerStore | null = null;
  let runtime: ProviderRuntime;
  const originalEnv = {
    APPDATA: process.env.APPDATA,
    HOME: process.env.HOME,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    USERPROFILE: process.env.USERPROFILE,
  };

  beforeEach(async () => {
    ({ root, paths } = await createTestPaths());
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.APPDATA = root;
    process.env.LOCALAPPDATA = root;
    runtime = {
      fetchImpl: async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "https://api.openai.com/v1/models") {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    };
  });

  afterEach(async () => {
    await store?.close();
    store = null;
    process.env.HOME = originalEnv.HOME;
    process.env.USERPROFILE = originalEnv.USERPROFILE;
    process.env.APPDATA = originalEnv.APPDATA;
    process.env.LOCALAPPDATA = originalEnv.LOCALAPPDATA;
    await fs.rm(root, { recursive: true, force: true });
  });

  it("seeds initial state and exposes default providers", async () => {
    store = new TrackerStore(paths, runtime);
    await store.ensureInitialized();
    const state = await store.load();
    expect(state.providers.length).toBeGreaterThan(5);
    expect(state.history.length).toBeGreaterThan(0);
  });

  it("marks a configured provider as available after refresh", async () => {
    store = new TrackerStore(paths, runtime);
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
    store = new TrackerStore(paths, runtime);
    await store.ensureInitialized();
    const rows = await store.getHistory(undefined, 5);
    const csv = toCsv(rows);
    expect(csv).toContain("provider_id,provider_name");
    expect(csv.split("\n").length).toBeGreaterThan(1);
  });

  it("returns only the latest snapshot batch per provider", async () => {
    store = new TrackerStore(paths, runtime);
    await store.ensureInitialized();

    const olderTimestamp = new Date("2099-01-01T00:00:00.000Z");
    const newerTimestamp = new Date("2099-01-01T01:00:00.000Z");
    const older: ProviderUsage = {
      ...buildUsageSnapshot(
        {
          providerId: "openai",
          apiKey: "legacy-session",
          type: "quota-based",
          planType: "coding",
          showInTray: false,
          enableNotifications: false,
          enabledSubTrays: [],
          authSource: "Legacy",
          models: [],
        },
        olderTimestamp,
      ),
      accountName: "legacy@example.com",
      fetchedAt: olderTimestamp.toISOString(),
      description: "stale",
    };
    const newerPrimary: ProviderUsage = {
      ...older,
      accountName: "primary@example.com",
      fetchedAt: newerTimestamp.toISOString(),
      description: "fresh-primary",
    };
    const newerSecondary: ProviderUsage = {
      ...older,
      accountName: "secondary@example.com",
      fetchedAt: newerTimestamp.toISOString(),
      description: "fresh-secondary",
    };

    await store.appendSnapshots([older, newerPrimary, newerSecondary]);

    const latest = (await store.getLatestUsage()).filter((entry) => entry.providerId === "openai");
    expect(latest).toHaveLength(2);
    expect(latest.map((entry) => entry.accountName).sort()).toEqual(["primary@example.com", "secondary@example.com"]);
    expect(latest.every((entry) => entry.fetchedAt === newerTimestamp.toISOString())).toBe(true);
    expect(latest.some((entry) => entry.description === "stale")).toBe(false);
  });
});
