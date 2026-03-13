import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import envPathsImport from "env-paths";
import notifierImport from "node-notifier";
import { addDays, addHours, formatISO, isAfter, isBefore, parse, subDays } from "date-fns";
import { DEFAULT_PREFERENCES, PROVIDER_CATALOG, defaultProviderConfig, findProviderDefinition, getProviderName, THEME_CATALOG } from "./catalog";
import type {
  AppPreferences,
  ChartPoint,
  DiagnosticsResponse,
  MonitorInfo,
  ProviderConfig,
  ProviderUsage,
  ProviderUsageDetail,
  ResetEvent,
  TrackerData,
} from "./types";
import { APP_ID, APP_NAME, HISTORY_RETENTION, MONITOR_PORT } from "./types";

export interface AppPaths {
  dataDir: string;
  stateFile: string;
  monitorFile: string;
}

const envPaths = (typeof envPathsImport === "function" ? envPathsImport : (envPathsImport as { default?: typeof envPathsImport }).default)!;
const notifier = (typeof notifierImport === "object" ? notifierImport : { notify: () => undefined }) as { notify: typeof notifierImport.notify };

export function getAppPaths(): AppPaths {
  const resolved = envPaths(APP_ID, { suffix: "" });
  const dataDir = resolved.data;
  return {
    dataDir,
    stateFile: path.join(dataDir, "tracker-state.json"),
    monitorFile: path.join(dataDir, "monitor.json"),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function hashToUnit(id: string): number {
  const hash = crypto.createHash("sha256").update(id).digest();
  return hash.readUInt32BE(0) / 0xffffffff;
}

function pickUsageUnit(providerId: string): string {
  if (providerId === "github-copilot" || providerId.startsWith("antigravity.")) {
    return "requests";
  }
  if (providerId === "codex" || providerId.startsWith("codex.")) {
    return "quota";
  }
  return "USD";
}

function buildDualDetails(providerId: string, remaining: number, nextResetTime: string): ProviderUsageDetail[] {
  if (providerId === "codex" || providerId.startsWith("codex.")) {
    const primary = clamp(remaining, 0, 100);
    const secondary = clamp(remaining + 8, 0, 100);
    return [
      {
        name: "5-hour quota",
        used: `${primary.toFixed(0)}% remaining`,
        description: "Primary rolling window",
        nextResetTime,
        detailType: "quota-window",
        windowKind: "primary",
      },
      {
        name: "Weekly quota",
        used: `${secondary.toFixed(0)}% remaining`,
        description: "Secondary weekly cap",
        nextResetTime: formatISO(addDays(new Date(nextResetTime), 7)),
        detailType: "quota-window",
        windowKind: "secondary",
      },
      {
        name: "Credits",
        used: `$${((100 - primary) * 0.12).toFixed(2)}`,
        description: "Estimated extra credits consumed",
        detailType: "credit",
        windowKind: "none",
      },
    ];
  }

  if (providerId === "github-copilot") {
    return [
      {
        name: "Premium requests",
        used: `${remaining.toFixed(0)}% remaining`,
        description: "Monthly personal quota",
        nextResetTime,
        detailType: "quota-window",
        windowKind: "primary",
      },
    ];
  }

  if (providerId.startsWith("antigravity.")) {
    return [
      {
        name: "Daily sub-quota",
        used: `${remaining.toFixed(0)}% remaining`,
        description: "Pinned model quota",
        nextResetTime,
        detailType: "quota-window",
        windowKind: "primary",
      },
    ];
  }

  return [];
}

function buildUsageSnapshot(config: ProviderConfig, timestamp: Date): ProviderUsage {
  const definition = findProviderDefinition(config.providerId);
  const isConfigured = Boolean(config.apiKey?.trim());
  const isQuotaBased = definition?.isQuotaBased ?? config.type === "quota-based";
  const availableBase = config.limit ?? (isQuotaBased ? 100 : 250);
  const timeSignal = (timestamp.getUTCHours() * 60 + timestamp.getUTCMinutes()) / 1440;
  const variance = hashToUnit(config.providerId) * Math.PI * 2;
  const usedRatio = isConfigured ? clamp((Math.sin(timeSignal * Math.PI * 2 + variance) + 1) / 2, 0.08, 0.94) : 0;
  const requestsUsed = Number((availableBase * usedRatio).toFixed(2));
  const requestsAvailable = Number(availableBase.toFixed(2));
  const remaining = clamp(100 - usedRatio * 100, 0, 100);
  const percentage = isQuotaBased ? remaining : clamp(usedRatio * 100, 0, 100);
  const resetBase = isQuotaBased ? addHours(timestamp, 6 + Math.floor(hashToUnit(config.providerId) * 18)) : addDays(timestamp, 30);
  const nextResetTime = isConfigured ? formatISO(resetBase) : null;
  const description = isConfigured
    ? isQuotaBased
      ? `${remaining.toFixed(1)}% remaining`
      : `${(usedRatio * 100).toFixed(1)}% used`
    : "Not configured";
  const details = isConfigured ? buildDualDetails(config.providerId, remaining, nextResetTime ?? formatISO(timestamp)) : [];
  return {
    providerId: config.providerId,
    providerName: getProviderName(config.providerId),
    requestsUsed,
    requestsAvailable,
    requestsPercentage: Number(percentage.toFixed(2)),
    planType: config.planType,
    usageUnit: pickUsageUnit(config.providerId),
    isQuotaBased,
    displayAsFraction: isQuotaBased,
    isAvailable: isConfigured,
    description,
    authSource: config.authSource,
    details,
    accountName: "",
    configKey: config.apiKey ? `${config.apiKey.slice(0, 4)}...${config.apiKey.slice(-4)}` : "",
    nextResetTime,
    fetchedAt: formatISO(timestamp),
    responseLatencyMs: Number((40 + hashToUnit(config.providerId) * 250).toFixed(1)),
    rawJson: JSON.stringify({
      providerId: config.providerId,
      simulated: true,
      fetchedAt: formatISO(timestamp),
      configured: isConfigured,
      nextResetTime,
    }),
    httpStatus: isConfigured ? 200 : 503,
  };
}

function generateSeedHistory(providers: ProviderConfig[]): ProviderUsage[] {
  const snapshots: ProviderUsage[] = [];
  const windowEnd = new Date();
  for (let hourOffset = 72; hourOffset >= 0; hourOffset -= 6) {
    const timestamp = subDays(windowEnd, hourOffset / 24);
    for (const config of providers) {
      snapshots.push(buildUsageSnapshot(config, timestamp));
    }
  }
  return snapshots.slice(-HISTORY_RETENTION);
}

function createInitialData(): TrackerData {
  const providers = PROVIDER_CATALOG.filter((provider) => provider.includeInWellKnownProviders).map((provider) => ({
    ...defaultProviderConfig(provider.providerId),
    description: provider.description,
    authSource: "System Default",
  }));
  return {
    providers,
    preferences: DEFAULT_PREFERENCES,
    history: generateSeedHistory(providers),
    resetEvents: [],
    notifications: [],
  };
}

async function readJson<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await fs.writeFile(filePath, JSON.stringify(value, null, 2), "utf8");
}

function normalizeProviderConfig(config: Partial<ProviderConfig> & Pick<ProviderConfig, "providerId">): ProviderConfig {
  return {
    ...defaultProviderConfig(config.providerId),
    ...config,
    enabledSubTrays: config.enabledSubTrays ?? [],
    models: config.models ?? [],
    apiKey: config.apiKey ?? "",
    authSource: config.authSource ?? "Unknown",
    showInTray: config.showInTray ?? false,
    enableNotifications: config.enableNotifications ?? false,
  };
}

function mergePreferences(preferences?: Partial<AppPreferences>): AppPreferences {
  return { ...DEFAULT_PREFERENCES, ...preferences };
}

function mapEnvVarToProvider(varName: string): string | undefined {
  const upper = varName.toUpperCase();
  const match = PROVIDER_CATALOG.find((provider) => provider.envVars?.includes(upper));
  if (match) {
    return match.providerId;
  }
  if (upper === "CLAUDE_API_KEY") {
    return "claude-code";
  }
  return undefined;
}

function collectJsonValues(node: unknown, values: string[] = []): string[] {
  if (typeof node === "string") {
    values.push(node);
    return values;
  }
  if (Array.isArray(node)) {
    for (const entry of node) {
      collectJsonValues(entry, values);
    }
    return values;
  }
  if (node && typeof node === "object") {
    for (const entry of Object.values(node as Record<string, unknown>)) {
      collectJsonValues(entry, values);
    }
  }
  return values;
}

async function safeFile(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function maybePutDiscovered(discovered: Map<string, ProviderConfig>, providerId: string, apiKey: string, authSource: string, description: string): void {
  const existing = discovered.get(providerId);
  if (existing && existing.apiKey) {
    return;
  }
  discovered.set(providerId, normalizeProviderConfig({
    providerId,
    apiKey,
    authSource,
    description,
  }));
}

export async function discoverProviderConfigs(): Promise<ProviderConfig[]> {
  const discovered = new Map<string, ProviderConfig>();

  for (const provider of PROVIDER_CATALOG) {
    if (provider.includeInWellKnownProviders) {
      discovered.set(provider.providerId, normalizeProviderConfig({
        providerId: provider.providerId,
        authSource: "System Default",
        description: provider.description,
      }));
    }
  }

  for (const [key, value] of Object.entries(process.env)) {
    if (!value) {
      continue;
    }
    const providerId = mapEnvVarToProvider(key);
    if (providerId) {
      maybePutDiscovered(discovered, providerId, value, `Env: ${key}`, "Discovered via environment variable");
    }
  }

  const home = os.homedir();
  const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
  const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const candidates = [
    { providerId: "openai", filePath: path.join(home, ".local", "share", "opencode", "auth.json"), reader: "opencode" },
    { providerId: "openai", filePath: path.join(home, ".config", "opencode", "auth.json"), reader: "opencode" },
    { providerId: "openai", filePath: path.join(appData, "opencode", "auth.json"), reader: "opencode" },
    { providerId: "openai", filePath: path.join(localAppData, "opencode", "auth.json"), reader: "opencode" },
    { providerId: "codex", filePath: path.join(home, ".codex", "auth.json"), reader: "codex" },
    { providerId: "codex", filePath: path.join(appData, "codex", "auth.json"), reader: "codex" },
    { providerId: "claude-code", filePath: path.join(home, ".claude", ".credentials.json"), reader: "claude" },
    { providerId: "opencode", filePath: path.join(home, ".kilocode", "secrets.json"), reader: "generic" },
    { providerId: "opencode", filePath: path.join(home, ".kilocode", "cli", "config.json"), reader: "generic" },
    { providerId: "opencode", filePath: path.join(home, ".roo", "secrets.json"), reader: "generic" },
  ];

  for (const candidate of candidates) {
    const raw = await safeFile(candidate.filePath);
    if (!raw) {
      continue;
    }

    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (candidate.reader === "opencode") {
        const token = ((parsed.openai as Record<string, unknown> | undefined)?.access as string | undefined) ?? "";
        if (token) {
          maybePutDiscovered(discovered, candidate.providerId, token, `Config: ${candidate.filePath}`, "Discovered in OpenCode auth");
        }
      } else if (candidate.reader === "codex") {
        const token = ((parsed.tokens as Record<string, unknown> | undefined)?.access_token as string | undefined) ?? "";
        if (token) {
          maybePutDiscovered(discovered, candidate.providerId, token, `Config: ${candidate.filePath}`, "Discovered in Codex auth");
        }
      } else if (candidate.reader === "claude") {
        const token = (((parsed.claudeAiOauth as Record<string, unknown> | undefined)?.accessToken as string | undefined) ?? "");
        if (token) {
          maybePutDiscovered(discovered, candidate.providerId, token, "Claude Code: ~/.claude/.credentials.json", "Discovered in Claude Code credentials");
        }
      } else {
        const values = collectJsonValues(parsed);
        const joined = values.join("\n");
        for (const provider of PROVIDER_CATALOG) {
          for (const envVar of provider.envVars ?? []) {
            if (joined.includes(envVar)) {
              maybePutDiscovered(discovered, provider.providerId, `discovered:${envVar}`, `Config: ${candidate.filePath}`, "Discovered in external config");
            }
          }
        }
      }
    } catch {
      continue;
    }
  }

  return Array.from(discovered.values());
}

function isWithinQuietHours(preferences: AppPreferences, timestamp: Date): boolean {
  if (!preferences.enableQuietHours) {
    return false;
  }
  const start = parse(preferences.quietHoursStart, "HH:mm", timestamp);
  const end = parse(preferences.quietHoursEnd, "HH:mm", timestamp);
  if (isBefore(start, end)) {
    return isAfter(timestamp, start) && isBefore(timestamp, end);
  }
  return isAfter(timestamp, start) || isBefore(timestamp, end);
}

async function sendNotification(title: string, message: string): Promise<void> {
  await new Promise<void>((resolve) => {
    notifier.notify(
      {
        title,
        message,
        wait: false,
        appID: APP_NAME,
      },
      () => resolve(),
    );
  });
}

function notificationKey(kind: string, providerId: string, suffix: string): string {
  return `${kind}:${providerId}:${suffix}`;
}

export function downsampleHistory(history: ProviderUsage[], maxPoints = 160): ChartPoint[] {
  const points = history.map((entry) => ({
    providerId: entry.providerId,
    providerName: entry.providerName,
    timestamp: entry.fetchedAt,
    requestsPercentage: entry.requestsPercentage,
  }));

  if (points.length <= maxPoints) {
    return points;
  }

  const stride = Math.ceil(points.length / maxPoints);
  return points.filter((_, index) => index % stride === 0);
}

export function toCsv(rows: ProviderUsage[]): string {
  const headers = ["provider_id", "provider_name", "requests_used", "requests_available", "requests_percentage", "is_available", "description", "next_reset_time", "fetched_at"];
  const escape = (value: string | number | boolean | null | undefined): string => {
    const normalized = value == null ? "" : String(value);
    return `"${normalized.replaceAll('"', '""')}"`;
  };
  return [
    headers.join(","),
    ...rows.map((row) =>
      [
        row.providerId,
        row.providerName,
        row.requestsUsed,
        row.requestsAvailable,
        row.requestsPercentage,
        row.isAvailable,
        row.description,
        row.nextResetTime ?? "",
        row.fetchedAt,
      ]
        .map(escape)
        .join(","),
    ),
  ].join("\n");
}

export class TrackerStore {
  readonly paths: AppPaths;

  constructor(paths = getAppPaths()) {
    this.paths = paths;
  }

  async ensureInitialized(): Promise<void> {
    await fs.mkdir(this.paths.dataDir, { recursive: true });
    try {
      await fs.access(this.paths.stateFile);
    } catch {
      await writeJson(this.paths.stateFile, createInitialData());
    }
  }

  async load(): Promise<TrackerData> {
    await this.ensureInitialized();
    const data = await readJson<TrackerData>(this.paths.stateFile, createInitialData());
    return {
      ...data,
      providers: data.providers.map(normalizeProviderConfig),
      preferences: mergePreferences(data.preferences),
      history: data.history ?? [],
      resetEvents: data.resetEvents ?? [],
      notifications: data.notifications ?? [],
    };
  }

  async save(data: TrackerData): Promise<void> {
    await writeJson(this.paths.stateFile, {
      ...data,
      history: data.history.slice(-HISTORY_RETENTION),
      notifications: data.notifications.slice(-300),
    });
  }

  async getMonitorInfo(): Promise<MonitorInfo | null> {
    await this.ensureInitialized();
    return readJson<MonitorInfo | null>(this.paths.monitorFile, null);
  }

  async saveMonitorInfo(info: MonitorInfo): Promise<void> {
    await this.ensureInitialized();
    await writeJson(this.paths.monitorFile, info);
  }

  async getLatestUsage(): Promise<ProviderUsage[]> {
    const data = await this.load();
    const latest = new Map<string, ProviderUsage>();
    for (const usage of [...data.history].sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt))) {
      latest.set(usage.providerId, usage);
    }
    return Array.from(latest.values()).sort((a, b) => a.providerName.localeCompare(b.providerName));
  }

  async getHistory(providerId?: string, limit = 100): Promise<ProviderUsage[]> {
    const data = await this.load();
    const filtered = providerId ? data.history.filter((entry) => entry.providerId === providerId) : data.history;
    return filtered.slice(-limit);
  }

  async getResetEvents(providerId?: string, limit = 50): Promise<ResetEvent[]> {
    const data = await this.load();
    const filtered = providerId ? data.resetEvents.filter((entry) => entry.providerId === providerId) : data.resetEvents;
    return filtered.slice(-limit);
  }

  async upsertProviderConfig(config: ProviderConfig): Promise<ProviderConfig> {
    const data = await this.load();
    const normalized = normalizeProviderConfig(config);
    const existingIndex = data.providers.findIndex((entry) => entry.providerId === normalized.providerId);
    if (existingIndex >= 0) {
      data.providers[existingIndex] = normalized;
    } else {
      data.providers.push(normalized);
    }
    await this.save(data);
    return normalized;
  }

  async removeProviderConfig(providerId: string): Promise<void> {
    const data = await this.load();
    data.providers = data.providers.filter((entry) => entry.providerId !== providerId);
    await this.save(data);
  }

  async updatePreferences(preferences: Partial<AppPreferences>): Promise<AppPreferences> {
    const data = await this.load();
    data.preferences = mergePreferences({ ...data.preferences, ...preferences });
    await this.save(data);
    return data.preferences;
  }

  async scanKeys(): Promise<ProviderConfig[]> {
    const discovered = await discoverProviderConfigs();
    const data = await this.load();
    const merged = new Map(data.providers.map((provider) => [provider.providerId, provider] as const));
    for (const config of discovered) {
      const existing = merged.get(config.providerId);
      merged.set(
        config.providerId,
        normalizeProviderConfig({
          ...(existing ?? defaultProviderConfig(config.providerId)),
          ...config,
          apiKey: config.apiKey || existing?.apiKey || "",
          authSource: config.apiKey ? config.authSource : existing?.authSource ?? config.authSource,
          description: config.description ?? existing?.description,
        }),
      );
    }
    data.providers = Array.from(merged.values()).sort((a, b) => getProviderName(a.providerId).localeCompare(getProviderName(b.providerId)));
    await this.save(data);
    return data.providers;
  }

  async refreshAll(): Promise<ProviderUsage[]> {
    const data = await this.load();
    const fetchedAt = new Date();
    const latestBefore = new Map<string, ProviderUsage>();
    for (const usage of await this.getLatestUsage()) {
      latestBefore.set(usage.providerId, usage);
    }

    const nextSnapshots = data.providers.map((config) => buildUsageSnapshot(config, fetchedAt));
    for (const snapshot of nextSnapshots) {
      const previous = latestBefore.get(snapshot.providerId);
      if (previous?.nextResetTime !== snapshot.nextResetTime) {
        data.resetEvents.push({
          providerId: snapshot.providerId,
          providerName: snapshot.providerName,
          previousResetTime: previous?.nextResetTime ?? null,
          nextResetTime: snapshot.nextResetTime ?? null,
          timestamp: snapshot.fetchedAt,
        });
      }

      if (!data.preferences.enableNotifications || isWithinQuietHours(data.preferences, fetchedAt)) {
        continue;
      }

      const usagePercent = snapshot.isQuotaBased ? 100 - snapshot.requestsPercentage : snapshot.requestsPercentage;
      if (
        snapshot.isAvailable &&
        snapshot.description &&
        snapshot.httpStatus === 200 &&
        snapshot.requestsAvailable > 0 &&
        data.preferences.notifyOnUsageThreshold &&
        usagePercent >= data.preferences.notificationThreshold &&
        data.providers.find((provider) => provider.providerId === snapshot.providerId)?.enableNotifications
      ) {
        const key = notificationKey("threshold", snapshot.providerId, fetchedAt.toISOString().slice(0, 13));
        if (!data.notifications.includes(key)) {
          data.notifications.push(key);
          void sendNotification(APP_NAME, `${snapshot.providerName} crossed ${data.preferences.notificationThreshold}% usage.`);
        }
      }

      if (data.preferences.notifyOnQuotaExceeded && usagePercent >= 100) {
        const key = notificationKey("depleted", snapshot.providerId, fetchedAt.toISOString().slice(0, 10));
        if (!data.notifications.includes(key)) {
          data.notifications.push(key);
          void sendNotification(APP_NAME, `${snapshot.providerName} is fully consumed.`);
        }
      }
    }

    data.history.push(...nextSnapshots);
    await this.save(data);
    return nextSnapshots;
  }

  async exportHistory(format: "csv" | "json", days = 7): Promise<string> {
    const rows = (await this.load()).history.filter((entry) => new Date(entry.fetchedAt) >= subDays(new Date(), days));
    return format === "csv" ? toCsv(rows) : JSON.stringify(rows, null, 2);
  }

  async getDiagnostics(version: string): Promise<DiagnosticsResponse> {
    const data = await this.load();
    const monitor = (await this.getMonitorInfo()) ?? {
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
      monitor,
      appDataPath: this.paths.dataDir,
      providersConfigured: data.providers.length,
      latestSnapshots: data.history.length,
      resetEvents: data.resetEvents.length,
      sharedThemes: THEME_CATALOG.length,
    };
  }
}
