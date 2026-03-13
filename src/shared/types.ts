export const APP_ID = "ai-usage-tracker";
export const APP_NAME = "AI Usage Tracker";
export const MONITOR_PORT = 5079;
export const MONITOR_HOST = "127.0.0.1";
export const MONITOR_URL = `http://${MONITOR_HOST}:${MONITOR_PORT}`;
export const HISTORY_RETENTION = 5000;

export type PlanType = "usage" | "coding";
export type ProviderConfigType = "quota-based" | "pay-as-you-go";
export type ProviderUsageDetailType = "quota-window" | "credit" | "model" | "other" | "unknown";
export type WindowKind = "none" | "primary" | "secondary" | "spark";
export type ThemeKey =
  | "dark"
  | "light"
  | "corporate"
  | "midnight"
  | "dracula"
  | "nord"
  | "monokai"
  | "one-dark"
  | "solarized-dark"
  | "solarized-light"
  | "catppuccin-frappe"
  | "catppuccin-macchiato"
  | "catppuccin-mocha"
  | "catppuccin-latte";

export interface ProviderDefinition {
  providerId: string;
  displayName: string;
  planType: PlanType;
  isQuotaBased: boolean;
  defaultConfigType: ProviderConfigType;
  envVars?: string[];
  includeInWellKnownProviders?: boolean;
  supportsChildProviderIds?: boolean;
  description?: string;
  aliases?: string[];
}

export interface ProviderConfig {
  providerId: string;
  apiKey: string;
  type: ProviderConfigType;
  planType: PlanType;
  limit?: number;
  baseUrl?: string;
  showInTray: boolean;
  enableNotifications: boolean;
  enabledSubTrays: string[];
  authSource: string;
  description?: string;
  models: Array<{ id: string; label?: string; limit?: number }>;
}

export interface ProviderUsageDetail {
  name: string;
  modelName?: string;
  groupName?: string;
  used: string;
  description?: string;
  nextResetTime?: string | null;
  detailType: ProviderUsageDetailType;
  windowKind: WindowKind;
}

export interface ProviderUsage {
  providerId: string;
  providerName: string;
  requestsUsed: number;
  requestsAvailable: number;
  requestsPercentage: number;
  planType: PlanType;
  usageUnit: string;
  isQuotaBased: boolean;
  displayAsFraction: boolean;
  isAvailable: boolean;
  description: string;
  authSource: string;
  details: ProviderUsageDetail[];
  accountName: string;
  configKey: string;
  nextResetTime?: string | null;
  fetchedAt: string;
  responseLatencyMs: number;
  rawJson?: string;
  httpStatus: number;
}

export interface ResetEvent {
  providerId: string;
  providerName: string;
  previousResetTime?: string | null;
  nextResetTime?: string | null;
  timestamp: string;
}

export interface ThemeDefinition {
  enumName: string;
  displayName: string;
  key: ThemeKey;
  category: string;
  colors: {
    bgPrimary: string;
    bgSecondary: string;
    bgElevated: string;
    textPrimary: string;
    textMuted: string;
    border: string;
    accentPrimary: string;
    accentSecondary: string;
    good: string;
    warn: string;
    danger: string;
  };
}

export interface AppPreferences {
  showAll: boolean;
  windowWidth: number;
  windowHeight: number;
  windowLeft?: number;
  windowTop?: number;
  stayOpen: boolean;
  alwaysOnTop: boolean;
  compactMode: boolean;
  colorThresholdYellow: number;
  colorThresholdRed: number;
  invertProgressBar: boolean;
  fontFamily: string;
  fontSize: number;
  fontBold: boolean;
  fontItalic: boolean;
  autoRefreshInterval: number;
  isPrivacyMode: boolean;
  enableNotifications: boolean;
  notificationThreshold: number;
  notifyOnUsageThreshold: boolean;
  notifyOnQuotaExceeded: boolean;
  notifyOnProviderErrors: boolean;
  enableQuietHours: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  startWithWindows: boolean;
  theme: ThemeKey;
  showUsedPercentage: boolean;
}

export interface MonitorInfo {
  port: number;
  startedAt: string;
  processId: number;
  debugMode: boolean;
  machineName: string;
  userName: string;
  version: string;
  appDataPath: string;
  errors: string[];
}

export interface DiagnosticsResponse {
  monitor: MonitorInfo;
  appDataPath: string;
  providersConfigured: number;
  latestSnapshots: number;
  resetEvents: number;
  sharedThemes: number;
}

export interface HealthResponse {
  status: "ok";
  uptimeMs: number;
  startedAt: string;
}

export interface MessageResponse {
  message: string;
}

export interface ScanKeysResponse {
  message: string;
  count: number;
  providers: ProviderConfig[];
}

export interface ChartPoint {
  providerId: string;
  providerName: string;
  timestamp: string;
  requestsPercentage: number;
}

export interface TrackerData {
  providers: ProviderConfig[];
  preferences: AppPreferences;
  history: ProviderUsage[];
  resetEvents: ResetEvent[];
  notifications: string[];
}
