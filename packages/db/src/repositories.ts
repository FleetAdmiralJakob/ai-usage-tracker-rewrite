import fs from "node:fs/promises";
import os from "node:os";
import { subDays } from "date-fns";
import { asc, desc, eq } from "drizzle-orm";
import { HISTORY_RETENTION, MONITOR_PORT, type AppPaths, getAppPaths } from "@act/config";
import { DEFAULT_PREFERENCES, THEME_CATALOG, defaultProviderConfig, getProviderName } from "@act/core";
import type { AppPreferences, DiagnosticsResponse, MonitorInfo, ProviderConfig, ProviderUsage, ResetEvent, TrackerData } from "@act/core";
import {
  buildUsageSnapshot,
  createDefaultProviders,
  detectResetEvents,
  discoverProviderConfigs,
  isWithinQuietHours,
  mergePreferences,
  normalizeProviderConfig,
  notificationKey,
  refreshProviderUsage,
  sendNotification,
  toCsv,
  usageIdentityKey,
  type ProviderRuntime,
} from "@act/providers";
import { createDatabase } from "./client";
import {
  monitorRuntimeTable,
  notificationEventsTable,
  preferencesTable,
  providerConfigsTable,
  providerModelsTable,
  resetEventsTable,
  usageSnapshotsTable,
} from "./schema";

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function serializeJson(value: unknown): string {
  return JSON.stringify(value);
}

export class TrackerStore {
  readonly paths: AppPaths;
  readonly #runtime: ProviderRuntime;

  #initialized = false;
  #sqlite: Awaited<ReturnType<typeof createDatabase>>["sqlite"] | undefined;
  #db: Awaited<ReturnType<typeof createDatabase>>["db"] | undefined;

  constructor(paths = getAppPaths(), runtime: ProviderRuntime = {}) {
    this.paths = paths;
    this.#runtime = runtime;
  }

  async ensureInitialized(): Promise<void> {
    if (this.#initialized) {
      return;
    }

    const { db, sqlite } = await createDatabase(this.paths);
    this.#db = db;
    this.#sqlite = sqlite;
    this.#initialized = true;
    await this.#migrateLegacyState();
    await this.#seedDefaults();
  }

  get #database() {
    if (!this.#db) {
      throw new Error("Database not initialized.");
    }
    return this.#db;
  }

  get #native() {
    if (!this.#sqlite) {
      throw new Error("Database not initialized.");
    }
    return this.#sqlite;
  }

  async #migrateLegacyState(): Promise<void> {
    const countRow = this.#native.prepare("SELECT COUNT(*) AS count FROM provider_configs").get() as { count: number };
    if (countRow.count > 0) {
      return;
    }

    const legacyRaw = await fs.readFile(this.paths.legacyStateFile, "utf8").catch(() => null);
    if (!legacyRaw) {
      return;
    }

    const legacy = parseJson<TrackerData>(legacyRaw);
    for (const provider of legacy.providers) {
      await this.upsertProviderConfig(provider);
    }

    await this.savePreferences(legacy.preferences);
    await this.appendSnapshots(legacy.history);
    await this.addResetEvents(legacy.resetEvents);

    for (const key of legacy.notifications) {
      await this.saveNotificationKey(key);
    }

    await fs.writeFile(`${this.paths.legacyStateFile}.migrated-backup`, legacyRaw, "utf8");
  }

  async #seedDefaults(): Promise<void> {
    const providerCount = this.#native.prepare("SELECT COUNT(*) AS count FROM provider_configs").get() as { count: number };
    if (providerCount.count === 0) {
      for (const provider of createDefaultProviders()) {
        await this.upsertProviderConfig(provider);
      }
    }

    const preferencesCount = this.#native.prepare("SELECT COUNT(*) AS count FROM preferences").get() as { count: number };
    if (preferencesCount.count === 0) {
      await this.savePreferences(DEFAULT_PREFERENCES);
    }

    const snapshotCount = this.#native.prepare("SELECT COUNT(*) AS count FROM usage_snapshots").get() as { count: number };
    if (snapshotCount.count === 0) {
      const providers = await this.listProviderConfigs();
      const seedSnapshots: ProviderUsage[] = [];
      const windowEnd = new Date();
      for (let hourOffset = 72; hourOffset >= 0; hourOffset -= 6) {
        const timestamp = new Date(windowEnd.getTime() - hourOffset * 60 * 60 * 1000);
        for (const provider of providers) {
          seedSnapshots.push(buildUsageSnapshot(provider, timestamp));
        }
      }
      await this.appendSnapshots(seedSnapshots);
    }
  }

  async listProviderConfigs(): Promise<ProviderConfig[]> {
    await this.ensureInitialized();
    const providerRows = this.#database.select().from(providerConfigsTable).orderBy(asc(providerConfigsTable.providerId)).all();
    const modelRows = this.#database.select().from(providerModelsTable).all();
    const modelsByProvider = new Map<string, ProviderConfig["models"]>();

    for (const row of modelRows) {
      const current = modelsByProvider.get(row.providerId) ?? [];
      current.push(
        {
          id: row.modelId,
          ...(row.label ? { label: row.label } : {}),
          ...(row.limit !== null ? { limit: row.limit } : {}),
        },
      );
      modelsByProvider.set(row.providerId, current);
    }

    return providerRows.map((row) =>
      normalizeProviderConfig({
        providerId: row.providerId,
        apiKey: row.apiKey,
        type: row.type as ProviderConfig["type"],
        planType: row.planType as ProviderConfig["planType"],
        showInTray: row.showInTray,
        enableNotifications: row.enableNotifications,
        enabledSubTrays: parseJson<string[]>(row.enabledSubTrays),
        authSource: row.authSource,
        models: modelsByProvider.get(row.providerId) ?? [],
        ...(row.limit !== null ? { limit: row.limit } : {}),
        ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}),
        ...(row.description ? { description: row.description } : {}),
      }),
    );
  }

  async load(): Promise<TrackerData> {
    const [providers, preferences, history, resetEvents] = await Promise.all([
      this.listProviderConfigs(),
      this.getPreferences(),
      this.getHistory(undefined, HISTORY_RETENTION),
      this.getResetEvents(undefined, 300),
    ]);
    const notificationRows = this.#database.select({ key: notificationEventsTable.key }).from(notificationEventsTable).all();
    return {
      providers,
      preferences,
      history,
      resetEvents,
      notifications: notificationRows.map((row) => row.key),
    };
  }

  async upsertProviderConfig(config: ProviderConfig): Promise<ProviderConfig> {
    await this.ensureInitialized();
    const normalized = normalizeProviderConfig(config);
    this.#database
      .insert(providerConfigsTable)
      .values({
        providerId: normalized.providerId,
        apiKey: normalized.apiKey,
        type: normalized.type,
        planType: normalized.planType,
        limit: normalized.limit ?? null,
        baseUrl: normalized.baseUrl ?? null,
        showInTray: normalized.showInTray,
        enableNotifications: normalized.enableNotifications,
        enabledSubTrays: serializeJson(normalized.enabledSubTrays),
        authSource: normalized.authSource,
        description: normalized.description ?? null,
      })
      .onConflictDoUpdate({
        target: providerConfigsTable.providerId,
        set: {
          apiKey: normalized.apiKey,
          type: normalized.type,
          planType: normalized.planType,
          limit: normalized.limit ?? null,
          baseUrl: normalized.baseUrl ?? null,
          showInTray: normalized.showInTray,
          enableNotifications: normalized.enableNotifications,
          enabledSubTrays: serializeJson(normalized.enabledSubTrays),
          authSource: normalized.authSource,
          description: normalized.description ?? null,
        },
      })
      .run();

    this.#database.delete(providerModelsTable).where(eq(providerModelsTable.providerId, normalized.providerId)).run();
    if (normalized.models.length > 0) {
      this.#database
        .insert(providerModelsTable)
        .values(
          normalized.models.map((model) => ({
            providerId: normalized.providerId,
            modelId: model.id,
            label: model.label ?? null,
            limit: model.limit ?? null,
          })),
        )
        .run();
    }

    return normalized;
  }

  async removeProviderConfig(providerId: string): Promise<void> {
    await this.ensureInitialized();
    this.#database.delete(providerModelsTable).where(eq(providerModelsTable.providerId, providerId)).run();
    this.#database.delete(providerConfigsTable).where(eq(providerConfigsTable.providerId, providerId)).run();
  }

  async getPreferences(): Promise<AppPreferences> {
    await this.ensureInitialized();
    const row = this.#database.select().from(preferencesTable).where(eq(preferencesTable.id, 1)).get();
    if (!row) {
      return DEFAULT_PREFERENCES;
    }
    return mergePreferences(parseJson<Partial<AppPreferences>>(row.payload));
  }

  async savePreferences(preferences: AppPreferences): Promise<AppPreferences> {
    await this.ensureInitialized();
    const merged = mergePreferences(preferences);
    this.#database
      .insert(preferencesTable)
      .values({ id: 1, payload: serializeJson(merged) })
      .onConflictDoUpdate({
        target: preferencesTable.id,
        set: { payload: serializeJson(merged) },
      })
      .run();
    return merged;
  }

  async updatePreferences(preferences: Partial<AppPreferences>): Promise<AppPreferences> {
    const next = mergePreferences({ ...(await this.getPreferences()), ...preferences });
    return this.savePreferences(next);
  }

  async appendSnapshots(snapshots: ProviderUsage[]): Promise<void> {
    await this.ensureInitialized();
    if (snapshots.length === 0) {
      return;
    }
    this.#database
      .insert(usageSnapshotsTable)
      .values(
        snapshots.map((snapshot) => ({
          providerId: snapshot.providerId,
          providerName: snapshot.providerName,
          fetchedAt: snapshot.fetchedAt,
          payload: serializeJson(snapshot),
        })),
      )
      .run();

    this.#native
      .prepare(
        `
        DELETE FROM usage_snapshots
        WHERE id NOT IN (
          SELECT id FROM usage_snapshots ORDER BY fetched_at DESC, id DESC LIMIT ?
        )
      `,
      )
      .run(HISTORY_RETENTION);
  }

  async getLatestUsage(): Promise<ProviderUsage[]> {
    await this.ensureInitialized();
    const rows = this.#native
      .prepare(
        `
        SELECT latest.payload AS payload
        FROM usage_snapshots AS latest
        WHERE latest.fetched_at = (
          SELECT MAX(candidate.fetched_at)
          FROM usage_snapshots AS candidate
          WHERE candidate.provider_id = latest.provider_id
        )
        ORDER BY latest.fetched_at DESC, latest.id DESC
      `,
      )
      .all() as Array<{ payload: string }>;
    const latest = new Map<string, ProviderUsage>();
    for (const row of rows) {
      const usage = parseJson<ProviderUsage>(row.payload);
      const key = usageIdentityKey(usage);
      if (!latest.has(key)) {
        latest.set(key, usage);
      }
    }
    return Array.from(latest.values()).sort((left, right) => `${left.providerName} ${left.accountName}`.localeCompare(`${right.providerName} ${right.accountName}`));
  }

  async getHistory(providerId?: string, limit = 100): Promise<ProviderUsage[]> {
    await this.ensureInitialized();
    const query = this.#database.select({ payload: usageSnapshotsTable.payload }).from(usageSnapshotsTable);
    const rows = (providerId ? query.where(eq(usageSnapshotsTable.providerId, providerId)) : query)
      .orderBy(desc(usageSnapshotsTable.fetchedAt), desc(usageSnapshotsTable.id))
      .limit(limit)
      .all();
    return rows.map((row) => parseJson<ProviderUsage>(row.payload)).reverse();
  }

  async addResetEvents(events: ResetEvent[]): Promise<void> {
    await this.ensureInitialized();
    if (events.length === 0) {
      return;
    }
    this.#database
      .insert(resetEventsTable)
      .values(
        events.map((event) => ({
          providerId: event.providerId,
          providerName: event.providerName,
          previousResetTime: event.previousResetTime ?? null,
          nextResetTime: event.nextResetTime ?? null,
          timestamp: event.timestamp,
        })),
      )
      .run();
  }

  async getResetEvents(providerId?: string, limit = 50): Promise<ResetEvent[]> {
    await this.ensureInitialized();
    const query = this.#database.select().from(resetEventsTable);
    const rows = (providerId ? query.where(eq(resetEventsTable.providerId, providerId)) : query)
      .orderBy(desc(resetEventsTable.timestamp), desc(resetEventsTable.id))
      .limit(limit)
      .all();
    return rows
      .map((row) => ({
        providerId: row.providerId,
        providerName: row.providerName,
        previousResetTime: row.previousResetTime ?? null,
        nextResetTime: row.nextResetTime ?? null,
        timestamp: row.timestamp,
      }))
      .reverse();
  }

  async hasNotificationKey(key: string): Promise<boolean> {
    await this.ensureInitialized();
    const row = this.#database.select().from(notificationEventsTable).where(eq(notificationEventsTable.key, key)).get();
    return Boolean(row);
  }

  async saveNotificationKey(key: string): Promise<void> {
    await this.ensureInitialized();
    this.#database
      .insert(notificationEventsTable)
      .values({ key, createdAt: new Date().toISOString() })
      .onConflictDoNothing()
      .run();
  }

  async saveMonitorInfo(info: MonitorInfo): Promise<void> {
    await this.ensureInitialized();
    this.#database
      .insert(monitorRuntimeTable)
      .values({ id: 1, payload: serializeJson(info) })
      .onConflictDoUpdate({
        target: monitorRuntimeTable.id,
        set: { payload: serializeJson(info) },
      })
      .run();
    await fs.writeFile(this.paths.monitorFile, JSON.stringify(info, null, 2), "utf8");
  }

  async getMonitorInfo(): Promise<MonitorInfo | null> {
    await this.ensureInitialized();
    const row = this.#database.select().from(monitorRuntimeTable).where(eq(monitorRuntimeTable.id, 1)).get();
    if (row) {
      return parseJson<MonitorInfo>(row.payload);
    }

    const raw = await fs.readFile(this.paths.monitorFile, "utf8").catch(() => null);
    return raw ? parseJson<MonitorInfo>(raw) : null;
  }

  async scanKeys(): Promise<ProviderConfig[]> {
    await this.ensureInitialized();
    const discovered = await discoverProviderConfigs();
    const existing = new Map((await this.listProviderConfigs()).map((provider) => [provider.providerId, provider] as const));

    for (const config of discovered) {
      const current = existing.get(config.providerId);
      const base = current ?? defaultProviderConfig(config.providerId);
      const mergedInput: Partial<ProviderConfig> & Pick<ProviderConfig, "providerId"> = {
        providerId: config.providerId,
        apiKey: config.apiKey.trim() !== "" ? config.apiKey : (current?.apiKey ?? ""),
        type: config.type,
        planType: config.planType,
        showInTray: config.showInTray,
        enableNotifications: config.enableNotifications,
        enabledSubTrays: config.enabledSubTrays,
        authSource: config.apiKey ? config.authSource : current?.authSource ?? config.authSource,
        models: config.models,
      };
      if (config.limit !== undefined) {
        mergedInput.limit = config.limit;
      } else if (base.limit !== undefined) {
        mergedInput.limit = base.limit;
      }
      if (config.baseUrl) {
        mergedInput.baseUrl = config.baseUrl;
      } else if (base.baseUrl) {
        mergedInput.baseUrl = base.baseUrl;
      }
      const description = config.description ?? current?.description;
      if (description) {
        mergedInput.description = description;
      }
      existing.set(
        config.providerId,
        normalizeProviderConfig(mergedInput),
      );
    }

    for (const provider of existing.values()) {
      await this.upsertProviderConfig(provider);
    }

    return Array.from(existing.values()).sort((left, right) => getProviderName(left.providerId).localeCompare(getProviderName(right.providerId)));
  }

  async refreshAll(): Promise<ProviderUsage[]> {
    await this.ensureInitialized();
    const [providers, preferences, latestBefore] = await Promise.all([this.listProviderConfigs(), this.getPreferences(), this.getLatestUsage()]);
    const latestMap = new Map(latestBefore.map((usage) => [usageIdentityKey(usage), usage] as const));
    const fetchedAt = new Date();
    const nextSnapshots = (await Promise.all(providers.map((provider) => refreshProviderUsage(provider, this.#runtime)))).flat();
    const nextResetEvents = nextSnapshots.flatMap((snapshot) => detectResetEvents(latestMap.get(usageIdentityKey(snapshot)), snapshot));

    for (const snapshot of nextSnapshots) {
      if (!preferences.enableNotifications || isWithinQuietHours(preferences, fetchedAt)) {
        continue;
      }

      const config = providers.find((provider) => provider.providerId === snapshot.providerId);
      const usagePercent = snapshot.isQuotaBased ? 100 - snapshot.requestsPercentage : snapshot.requestsPercentage;
      if (
        snapshot.isAvailable &&
        snapshot.httpStatus === 200 &&
        snapshot.requestsAvailable > 0 &&
        preferences.notifyOnUsageThreshold &&
        usagePercent >= preferences.notificationThreshold &&
        config?.enableNotifications
      ) {
        const key = notificationKey("threshold", snapshot.providerId, fetchedAt.toISOString().slice(0, 13));
        if (!(await this.hasNotificationKey(key))) {
          await this.saveNotificationKey(key);
          void sendNotification("AI Usage Tracker", `${snapshot.providerName} crossed ${preferences.notificationThreshold}% usage.`);
        }
      }

      if (preferences.notifyOnQuotaExceeded && usagePercent >= 100) {
        const key = notificationKey("depleted", snapshot.providerId, fetchedAt.toISOString().slice(0, 10));
        if (!(await this.hasNotificationKey(key))) {
          await this.saveNotificationKey(key);
          void sendNotification("AI Usage Tracker", `${snapshot.providerName} is fully consumed.`);
        }
      }
    }

    await this.addResetEvents(nextResetEvents);
    await this.appendSnapshots(nextSnapshots);
    return nextSnapshots;
  }

  async exportHistory(format: "csv" | "json", days = 7): Promise<string> {
    const rows = (await this.getHistory(undefined, HISTORY_RETENTION)).filter((entry) => new Date(entry.fetchedAt) >= subDays(new Date(), days));
    return format === "csv" ? toCsv(rows) : JSON.stringify(rows, null, 2);
  }

  async getDiagnostics(version: string): Promise<DiagnosticsResponse> {
    const [providers, historyCountRow, resetCountRow, monitor] = await Promise.all([
      this.listProviderConfigs(),
      Promise.resolve(this.#native.prepare("SELECT COUNT(*) AS count FROM usage_snapshots").get() as { count: number }),
      Promise.resolve(this.#native.prepare("SELECT COUNT(*) AS count FROM reset_events").get() as { count: number }),
      this.getMonitorInfo(),
    ]);
    const runtime = monitor ?? {
      port: MONITOR_PORT,
      startedAt: new Date().toISOString(),
      processId: process.pid,
      debugMode: false,
      machineName: os.hostname(),
      userName: os.userInfo().username,
      version,
      appDataPath: this.paths.dataDir,
      errors: [],
    };

    return {
      monitor: runtime,
      appDataPath: this.paths.dataDir,
      providersConfigured: providers.length,
      latestSnapshots: historyCountRow.count,
      resetEvents: resetCountRow.count,
      sharedThemes: THEME_CATALOG.length,
    };
  }

  close(): void {
    if (this.#sqlite) {
      this.#sqlite.close();
      this.#sqlite = undefined;
      this.#db = undefined;
      this.#initialized = false;
    }
  }
}
