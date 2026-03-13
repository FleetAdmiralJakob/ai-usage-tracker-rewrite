import crypto from "node:crypto";
import notifierImport from "node-notifier";
import { addDays, addHours, formatISO, isAfter, isBefore, parse } from "date-fns";
import { APP_NAME, DEFAULT_PREFERENCES, PROVIDER_CATALOG, THEME_CATALOG, defaultProviderConfig, findProviderDefinition, getProviderName } from "@act/core";
import type { AppPreferences, ChartPoint, ProviderConfig, ProviderUsage, ProviderUsageDetail, ResetEvent, TrackerData } from "@act/core";

const notifier = (typeof notifierImport === "object" ? notifierImport : { notify: () => undefined }) as { notify: typeof notifierImport.notify };

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ProviderRuntime {
  fetchImpl?: typeof fetch;
  now?: () => Date;
  runCommand?: (command: string, args?: string[], options?: { timeoutMs?: number }) => Promise<CommandResult>;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function hashToUnit(id: string): number {
  const hash = crypto.createHash("sha256").update(id).digest();
  return hash.readUInt32BE(0) / 0xffffffff;
}

export function maskConfigKey(apiKey: string): string {
  return apiKey.length >= 8 ? `${apiKey.slice(0, 4)}...${apiKey.slice(-4)}` : apiKey;
}

export function usageIdentityKey(usage: Pick<ProviderUsage, "providerId" | "accountName">): string {
  return `${usage.providerId}::${usage.accountName.trim().toLowerCase()}`;
}

export function slugify(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 64) || "item";
}

function pickUsageUnit(providerId: string): string {
  if (providerId === "github-copilot" || providerId.startsWith("antigravity.")) {
    return "requests";
  }
  if (
    providerId === "codex" ||
    providerId.startsWith("codex.") ||
    providerId === "gemini" ||
    providerId === "kimi" ||
    providerId === "synthetic" ||
    providerId.startsWith("zai")
  ) {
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
    configKey: config.apiKey ? maskConfigKey(config.apiKey) : "",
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
