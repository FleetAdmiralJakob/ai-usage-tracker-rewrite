import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import notifierImport from "node-notifier";
import { addDays, addHours, formatISO, isAfter, isBefore, parse } from "date-fns";
import { APP_NAME, DEFAULT_PREFERENCES, PROVIDER_CATALOG, THEME_CATALOG, defaultProviderConfig, findProviderDefinition, getProviderName } from "@act/core";
import type { AppPreferences, ChartPoint, ProviderConfig, ProviderUsage, ProviderUsageDetail, ResetEvent, TrackerData } from "@act/core";

const notifier = (typeof notifierImport === "object" ? notifierImport : { notify: () => undefined }) as { notify: typeof notifierImport.notify };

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

export function normalizeProviderConfig(config: Partial<ProviderConfig> & Pick<ProviderConfig, "providerId">): ProviderConfig {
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

export function mergePreferences(preferences?: Partial<AppPreferences>): AppPreferences {
  return { ...DEFAULT_PREFERENCES, ...preferences };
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

export function buildUsageSnapshot(config: ProviderConfig, timestamp: Date): ProviderUsage {
  const definition = findProviderDefinition(config.providerId);
  const isConfigured = Boolean(config.apiKey.trim());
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
    rawJson: JSON.stringify(
      {
        providerId: config.providerId,
        simulated: true,
        fetchedAt: formatISO(timestamp),
        configured: isConfigured,
        nextResetTime,
      },
      null,
      2,
    ),
    httpStatus: isConfigured ? 200 : 503,
  };
}

export function detectResetEvents(previousUsage: ProviderUsage | undefined, nextUsage: ProviderUsage): ResetEvent[] {
  if (previousUsage?.nextResetTime === nextUsage.nextResetTime) {
    return [];
  }

  return [
    {
      providerId: nextUsage.providerId,
      providerName: nextUsage.providerName,
      previousResetTime: previousUsage?.nextResetTime ?? null,
      nextResetTime: nextUsage.nextResetTime ?? null,
      timestamp: nextUsage.fetchedAt,
    },
  ];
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

  discovered.set(
    providerId,
    normalizeProviderConfig({
      providerId,
      apiKey,
      authSource,
      description,
    }),
  );
}

export async function discoverProviderConfigs(): Promise<ProviderConfig[]> {
  const discovered = new Map<string, ProviderConfig>();

  for (const provider of PROVIDER_CATALOG) {
    if (provider.includeInWellKnownProviders) {
      discovered.set(
        provider.providerId,
        normalizeProviderConfig({
          providerId: provider.providerId,
          authSource: "System Default",
          ...(provider.description ? { description: provider.description } : {}),
        }),
      );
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
  ] as const;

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
        continue;
      }

      if (candidate.reader === "codex") {
        const token = ((parsed.tokens as Record<string, unknown> | undefined)?.access_token as string | undefined) ?? "";
        if (token) {
          maybePutDiscovered(discovered, candidate.providerId, token, `Config: ${candidate.filePath}`, "Discovered in Codex auth");
        }
        continue;
      }

      if (candidate.reader === "claude") {
        const token = (((parsed.claudeAiOauth as Record<string, unknown> | undefined)?.accessToken as string | undefined) ?? "");
        if (token) {
          maybePutDiscovered(discovered, candidate.providerId, token, "Claude Code: ~/.claude/.credentials.json", "Discovered in Claude Code credentials");
        }
        continue;
      }

      const values = collectJsonValues(parsed);
      const joined = values.join("\n");
      for (const provider of PROVIDER_CATALOG) {
        for (const envVar of provider.envVars ?? []) {
          if (joined.includes(envVar)) {
            maybePutDiscovered(discovered, provider.providerId, `discovered:${envVar}`, `Config: ${candidate.filePath}`, "Discovered in external config");
          }
        }
      }
    } catch {
      continue;
    }
  }

  return Array.from(discovered.values());
}

export function createInitialData(providers: ProviderConfig[]): TrackerData {
  return {
    providers,
    preferences: DEFAULT_PREFERENCES,
    history: [],
    resetEvents: [],
    notifications: [],
  };
}

export function createDefaultProviders(): ProviderConfig[] {
  return PROVIDER_CATALOG.filter((provider) => provider.includeInWellKnownProviders).map((provider) =>
    normalizeProviderConfig({
      ...defaultProviderConfig(provider.providerId),
      authSource: "System Default",
      ...(provider.description ? { description: provider.description } : {}),
    }),
  );
}

export function isWithinQuietHours(preferences: AppPreferences, timestamp: Date): boolean {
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

export async function sendNotification(title: string, message: string): Promise<void> {
  await new Promise<void>((resolve) => {
    notifier.notify(
      {
        title,
        message,
        wait: false,
        appID: APP_NAME,
      },
      () => {
        resolve();
      },
    );
  });
}

export function notificationKey(kind: string, providerId: string, suffix: string): string {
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
    const normalized = value === null || value === undefined ? "" : String(value);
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

export function getThemeCatalogSize(): number {
  return THEME_CATALOG.length;
}
