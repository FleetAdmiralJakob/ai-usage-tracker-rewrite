import { startTransition, useEffect, useEffectEvent, useMemo, useState } from "react";
import { Link, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import {
  Activity,
  Bell,
  ChartArea,
  ChevronRight,
  Eye,
  EyeOff,
  Gauge,
  History,
  Info,
  LayoutDashboard,
  MonitorCog,
  RefreshCcw,
  Settings,
  Shield,
  TableProperties,
} from "lucide-react";
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { DEFAULT_PREFERENCES, THEME_CATALOG, type AppPreferences, type ChartDataResponse, type DiagnosticsResponse, type ProviderConfig, type ProviderUsage, type ResetEvent, type ThemeDefinition } from "@act/core";

export interface TrackerClient {
  getUsage(): Promise<ProviderUsage[]>;
  getConfig(): Promise<ProviderConfig[]>;
  getPreferences(): Promise<AppPreferences>;
  getHistory(limit?: number): Promise<ProviderUsage[]>;
  getDiagnostics(): Promise<DiagnosticsResponse>;
  getChartData(hours?: number): Promise<ChartDataResponse>;
  savePreferences(patch: Partial<AppPreferences>): Promise<AppPreferences>;
  saveProvider(config: ProviderConfig): Promise<void>;
  removeProvider(providerId: string): Promise<void>;
  scanKeys(): Promise<void>;
  refresh(): Promise<void>;
  testNotification(): Promise<void>;
}

const tabs = [
  { to: "/", label: "Dashboard", icon: LayoutDashboard },
  { to: "/providers", label: "Providers", icon: TableProperties },
  { to: "/charts", label: "Charts", icon: ChartArea },
  { to: "/history", label: "History", icon: History },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

declare global {
  interface Window {
    actDesktop?: {
      getRuntime: () => Promise<{ isDesktop: boolean; appVersion: string }>;
      showSettings: () => Promise<void>;
      hideWindow: () => Promise<void>;
      closeWindow: () => Promise<void>;
      setAlwaysOnTop: (value: boolean) => Promise<void>;
      openExternal: (href: string) => Promise<void>;
    };
    __ACT_DESKTOP__?: boolean;
  }
}

function mask(text: string, enabled: boolean): string {
  if (!enabled || !text) {
    return text;
  }
  return text.replace(/[A-Za-z0-9]/g, "•").replace(/•{4,}/g, "••••");
}

function themeByKey(key: AppPreferences["theme"]): ThemeDefinition {
  return THEME_CATALOG.find((theme) => theme.key === key) ?? THEME_CATALOG[0]!;
}

function usagePercent(item: ProviderUsage): number {
  return item.isQuotaBased ? 100 - item.requestsPercentage : item.requestsPercentage;
}

function normalizeAccountName(value: string): string {
  return value.trim().toLowerCase();
}

function isBaseOpenAiProvider(item: ProviderUsage): boolean {
  return item.providerId === "openai" || item.providerId === "codex";
}

function canMergeOpenAiUsage(left: ProviderUsage, right: ProviderUsage): boolean {
  if (!left.isAvailable || !right.isAvailable || !isBaseOpenAiProvider(left) || !isBaseOpenAiProvider(right)) {
    return false;
  }

  const leftAccount = normalizeAccountName(left.accountName);
  const rightAccount = normalizeAccountName(right.accountName);
  if (leftAccount && rightAccount) {
    return leftAccount === rightAccount;
  }

  return (
    left.requestsPercentage === right.requestsPercentage &&
    left.requestsUsed === right.requestsUsed &&
    left.nextResetTime === right.nextResetTime &&
    left.description === right.description
  );
}

function pickPreferredOpenAiUsage(left: ProviderUsage, right: ProviderUsage): ProviderUsage {
  if (left.providerId === "codex" && right.providerId !== "codex") {
    return left;
  }
  if (right.providerId === "codex" && left.providerId !== "codex") {
    return right;
  }
  return left.details.length >= right.details.length ? left : right;
}

function collapseDuplicateOpenAiUsage(usage: ProviderUsage[]): ProviderUsage[] {
  const openAiUsage = usage.find((item) => item.providerId === "openai");
  const codexUsage = usage.find((item) => item.providerId === "codex");
  if (!openAiUsage || !codexUsage || !canMergeOpenAiUsage(openAiUsage, codexUsage)) {
    return usage;
  }

  const preferred = pickPreferredOpenAiUsage(openAiUsage, codexUsage);
  return usage.filter((item) => !isBaseOpenAiProvider(item) || item.providerId === preferred.providerId);
}

function remainingPercent(item: ProviderUsage): number {
  return item.isQuotaBased ? item.requestsPercentage : 100 - usagePercent(item);
}

function progressPercent(item: ProviderUsage, preferences: AppPreferences): number {
  return preferences.invertProgressBar ? remainingPercent(item) : usagePercent(item);
}

function displayPercent(item: ProviderUsage, preferences: AppPreferences): number {
  return preferences.showUsedPercentage ? usagePercent(item) : remainingPercent(item);
}

function StatusPill({ item }: { item: ProviderUsage }) {
  return <span className={`status-pill ${item.isAvailable ? "active" : "inactive"}`}>{item.isAvailable ? "Active" : "Inactive"}</span>;
}

function ProviderCard({ item, preferences }: { item: ProviderUsage; preferences: AppPreferences }) {
  const percent = progressPercent(item, preferences);
  const used = usagePercent(item);
  const label = displayPercent(item, preferences);
  const tone = used >= preferences.colorThresholdRed ? "danger" : used >= preferences.colorThresholdYellow ? "warn" : "good";

  return (
    <article className="provider-card">
      <div className="provider-card__header">
        <div>
          <p className="provider-card__eyebrow">{item.planType === "coding" ? "Coding Plan" : "Usage Plan"}</p>
          <h3>{mask(item.providerName, preferences.isPrivacyMode)}</h3>
        </div>
        <StatusPill item={item} />
      </div>
      <div className="progress-shell">
        <div className={`progress-fill ${tone}`} style={{ width: `${Math.max(6, percent)}%` }} />
      </div>
      <div className="provider-card__meta">
        <strong>{preferences.showUsedPercentage ? `${label.toFixed(1)}% used` : `${label.toFixed(1)}% remaining`}</strong>
        <span>{mask(item.description, preferences.isPrivacyMode)}</span>
      </div>
      {item.nextResetTime ? <p className="provider-card__reset">Resets {new Date(item.nextResetTime).toLocaleString()}</p> : null}
      {item.details.length > 0 ? (
        <div className="provider-card__details">
          {item.details.map((detail) => (
            <div className="detail-row" key={`${item.providerId}-${detail.name}`}>
              <span>{mask(detail.name, preferences.isPrivacyMode)}</span>
              <span>{mask(detail.used, preferences.isPrivacyMode)}</span>
            </div>
          ))}
        </div>
      ) : null}
    </article>
  );
}

function DashboardPage({
  usage,
  preferences,
  onRefresh,
  onPreference,
  onInfo,
}: {
  usage: ProviderUsage[];
  preferences: AppPreferences;
  onRefresh: () => Promise<void>;
  onPreference: (patch: Partial<AppPreferences>) => Promise<void>;
  onInfo: () => void;
}) {
  const visible = collapseDuplicateOpenAiUsage(preferences.showAll ? usage : usage.filter((item) => item.isAvailable));
  const average = visible.length > 0 ? visible.reduce((sum, item) => sum + usagePercent(item), 0) / visible.length : 0;

  return (
    <section className="page">
      <div className="stats-row">
        <article className="stat-card">
          <span>Active providers</span>
          <strong>{visible.length}</strong>
        </article>
        <article className="stat-card">
          <span>Average usage</span>
          <strong>{average.toFixed(1)}%</strong>
        </article>
        <article className="stat-card">
          <span>Modes</span>
          <strong>{preferences.compactMode ? "Compact" : "Expanded"}</strong>
        </article>
      </div>
      <div className="page-tools">
        <button className="ghost-button" onClick={() => void onRefresh()}>
          <RefreshCcw size={16} /> Refresh
        </button>
        <button className="ghost-button" onClick={onInfo}>
          <Info size={16} /> Info
        </button>
      </div>
      <div className={`provider-grid ${preferences.compactMode ? "compact" : ""}`}>
        {visible.map((item) => (
          <ProviderCard key={`${item.providerId}-${item.fetchedAt}`} item={item} preferences={preferences} />
        ))}
      </div>
      <footer className="dashboard-footer">
        <ToggleChip label="Show All" checked={preferences.showAll} onChange={(value) => void onPreference({ showAll: value })} />
        <ToggleChip label="Always on Top" checked={preferences.alwaysOnTop} onChange={(value) => void onPreference({ alwaysOnTop: value })} />
        <ToggleChip label="Stay Open" checked={preferences.stayOpen} onChange={(value) => void onPreference({ stayOpen: value })} />
        <ToggleChip label="Compact View" checked={preferences.compactMode} onChange={(value) => void onPreference({ compactMode: value })} />
        <ToggleChip label={preferences.isPrivacyMode ? "Privacy On" : "Privacy Off"} checked={preferences.isPrivacyMode} onChange={(value) => void onPreference({ isPrivacyMode: value })} />
      </footer>
    </section>
  );
}

function ProvidersPage({ config, usage }: { config: ProviderConfig[]; usage: ProviderUsage[] }) {
  return (
    <section className="page">
      <div className="table-card">
        <table className="tracker-table">
          <thead>
            <tr>
              <th>Provider</th>
              <th>Type</th>
              <th>Status</th>
              <th>Usage</th>
              <th>Reset</th>
            </tr>
          </thead>
          <tbody>
            {config.map((entry) => {
              const status = usage.find((item) => item.providerId === entry.providerId);
              return (
                <tr key={entry.providerId}>
                  <td>{entry.providerId}</td>
                  <td>{entry.planType}</td>
                  <td>{status?.isAvailable ? "Active" : "Inactive"}</td>
                  <td>{status ? `${usagePercent(status).toFixed(1)}% used` : "-"}</td>
                  <td>{status?.nextResetTime ? new Date(status.nextResetTime).toLocaleString() : "-"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ChartsPage({ chartData, resetEvents }: { chartData: ChartDataResponse["chartData"]; resetEvents: ResetEvent[] }) {
  const grouped = useMemo(() => {
    const byTime = new Map<string, Record<string, number | string>>();
    for (const point of chartData) {
      const current = byTime.get(point.timestamp) ?? { timestamp: point.timestamp };
      current[point.providerName] = point.requestsPercentage;
      byTime.set(point.timestamp, current);
    }
    return Array.from(byTime.values());
  }, [chartData]);

  const providers = useMemo(() => Array.from(new Set(chartData.map((point) => point.providerName))), [chartData]);
  const palette = ["#ff7b72", "#4f46e5", "#16a34a", "#ea580c", "#0891b2", "#ec4899"];

  return (
    <section className="page">
      <article className="chart-card">
        <header className="section-header">
          <div>
            <p className="section-eyebrow">Historical charts</p>
            <h2>Usage over time</h2>
          </div>
        </header>
        <div className="chart-shell">
          <ResponsiveContainer width="100%" height={340}>
            <LineChart data={grouped}>
              <CartesianGrid stroke="rgba(255,255,255,0.08)" strokeDasharray="3 3" />
              <XAxis dataKey="timestamp" tickFormatter={(value) => new Date(String(value)).toLocaleTimeString()} minTickGap={32} />
              <YAxis domain={[0, 100]} />
              <Tooltip />
              <Legend />
              {providers.map((provider, index) => (
                <Line key={provider} type="monotone" dataKey={provider} stroke={palette[index % palette.length]} strokeWidth={2} dot={false} />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </div>
        <div className="reset-list">
          <h3>Recent reset events</h3>
          {resetEvents.slice(-6).map((event) => (
            <div className="detail-row" key={`${event.providerId}-${event.timestamp}`}>
              <span>{event.providerName}</span>
              <span>{new Date(event.timestamp).toLocaleString()}</span>
            </div>
          ))}
        </div>
      </article>
    </section>
  );
}

function HistoryPage({ history, preferences }: { history: ProviderUsage[]; preferences: AppPreferences }) {
  return (
    <section className="page">
      <div className="history-stack">
        {history
          .slice()
          .reverse()
          .slice(0, 24)
          .map((entry) => (
            <article className="history-card" key={`${entry.providerId}-${entry.fetchedAt}`}>
              <div className="history-card__head">
                <div>
                  <p>{mask(entry.providerName, preferences.isPrivacyMode)}</p>
                  <small>{new Date(entry.fetchedAt).toLocaleString()}</small>
                </div>
                <strong>{usagePercent(entry).toFixed(1)}%</strong>
              </div>
              <p>{mask(entry.description, preferences.isPrivacyMode)}</p>
              {entry.rawJson ? (
                <details>
                  <summary>Raw payload</summary>
                  <pre>{entry.rawJson}</pre>
                </details>
              ) : null}
            </article>
          ))}
      </div>
    </section>
  );
}

function ToggleChip({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <button
      className={`toggle-chip ${checked ? "on" : ""}`}
      onClick={() => {
        onChange(!checked);
      }}
    >
      {checked ? <Eye size={14} /> : <EyeOff size={14} />}
      {label}
    </button>
  );
}

function SettingsPage({
  preferences,
  config,
  diagnostics,
  history,
  onPreference,
  onSaveProvider,
  onRemoveProvider,
  onScan,
  onRefresh,
  onTestNotification,
}: {
  preferences: AppPreferences;
  config: ProviderConfig[];
  diagnostics: DiagnosticsResponse | null;
  history: ProviderUsage[];
  onPreference: (patch: Partial<AppPreferences>) => Promise<void>;
  onSaveProvider: (config: ProviderConfig) => Promise<void>;
  onRemoveProvider: (providerId: string) => Promise<void>;
  onScan: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onTestNotification: () => Promise<void>;
}) {
  const [selectedTab, setSelectedTab] = useState("overview");
  const [drafts, setDrafts] = useState<Record<string, ProviderConfig>>({});

  useEffect(() => {
    setDrafts(Object.fromEntries(config.map((entry) => [entry.providerId, entry])));
  }, [config]);

  const updateDraft = (providerId: string, patch: Partial<ProviderConfig>) => {
    setDrafts((current) => ({
      ...current,
      [providerId]: {
        ...(current[providerId] ?? config.find((entry) => entry.providerId === providerId)!),
        ...patch,
      },
    }));
  };

  const settingsTabs = [
    ["overview", "Overview", Gauge],
    ["providers", "Providers", Shield],
    ["layout", "Layout", LayoutDashboard],
    ["notifications", "Notifications", Bell],
    ["history", "History", History],
    ["agent", "Agent", Activity],
    ["monitor", "Monitor", MonitorCog],
  ] as const;

  return (
    <section className="page settings-page">
      <aside className="settings-nav">
        {settingsTabs.map(([key, label, Icon]) => (
          <button
            key={key}
            className={`settings-tab ${selectedTab === key ? "active" : ""}`}
            onClick={() => {
              setSelectedTab(key);
            }}
          >
            <Icon size={16} />
            {label}
          </button>
        ))}
      </aside>
      <div className="settings-content">
        {selectedTab === "overview" ? (
          <article className="settings-card">
            <h2>Overview</h2>
            <p>{diagnostics ? `${diagnostics.providersConfigured} providers configured, ${diagnostics.latestSnapshots} snapshots recorded.` : "Loading diagnostics..."}</p>
            <div className="button-row">
              <button className="ghost-button" onClick={() => void onRefresh()}>
                <RefreshCcw size={16} /> Refresh now
              </button>
              <button className="ghost-button" onClick={() => void onScan()}>
                <Shield size={16} /> Scan for keys
              </button>
            </div>
          </article>
        ) : null}

        {selectedTab === "providers" ? (
          <article className="settings-card">
            <div className="section-header">
              <div>
                <p className="section-eyebrow">Provider management</p>
                <h2>Providers</h2>
              </div>
              <button className="ghost-button" onClick={() => void onScan()}>
                <Shield size={16} /> Scan for Keys
              </button>
            </div>
            <div className="provider-settings-list">
              {config.map((entry) => {
                const draft = drafts[entry.providerId] ?? entry;
                return (
                  <article className="provider-settings-card" key={entry.providerId}>
                    <div className="provider-settings-card__head">
                      <div>
                        <strong>{entry.providerId}</strong>
                        <span>{entry.authSource}</span>
                      </div>
                      <button
                        className="ghost-button danger"
                        onClick={() => {
                          void onRemoveProvider(entry.providerId);
                        }}
                      >
                        Remove key
                      </button>
                    </div>
                    <label>
                      API key
                      <input
                        value={draft.apiKey}
                        onChange={(event) => {
                          updateDraft(entry.providerId, { apiKey: event.target.value });
                        }}
                      />
                    </label>
                    <div className="field-row">
                      <label>
                        Limit
                        <input
                          value={draft.limit ?? ""}
                          type="number"
                          onChange={(event) => {
                            updateDraft(entry.providerId, event.target.value ? { limit: Number(event.target.value) } : {});
                          }}
                        />
                      </label>
                      <label>
                        Base URL
                        <input
                          value={draft.baseUrl ?? ""}
                          onChange={(event) => {
                            updateDraft(entry.providerId, event.target.value ? { baseUrl: event.target.value } : {});
                          }}
                        />
                      </label>
                    </div>
                    <div className="field-row toggles">
                      <ToggleChip
                        label="Tray"
                        checked={draft.showInTray}
                        onChange={(value) => {
                          updateDraft(entry.providerId, { showInTray: value });
                        }}
                      />
                      <ToggleChip
                        label="Notify"
                        checked={draft.enableNotifications}
                        onChange={(value) => {
                          updateDraft(entry.providerId, { enableNotifications: value });
                        }}
                      />
                    </div>
                    <button
                      className="primary-button"
                      onClick={() => {
                        void onSaveProvider(draft);
                      }}
                    >
                      Save Provider
                    </button>
                  </article>
                );
              })}
            </div>
          </article>
        ) : null}

        {selectedTab === "layout" ? (
          <article className="settings-card">
            <h2>Layout</h2>
            <div className="field-row">
              <label>
                Auto refresh (seconds)
                <input type="number" value={preferences.autoRefreshInterval} onChange={(event) => void onPreference({ autoRefreshInterval: Number(event.target.value) })} />
              </label>
              <label>
                Font size
                <input type="number" value={preferences.fontSize} onChange={(event) => void onPreference({ fontSize: Number(event.target.value) })} />
              </label>
            </div>
            <div className="field-row toggles">
              <ToggleChip label="Compact" checked={preferences.compactMode} onChange={(value) => void onPreference({ compactMode: value })} />
              <ToggleChip label="Invert Bars" checked={preferences.invertProgressBar} onChange={(value) => void onPreference({ invertProgressBar: value })} />
              <ToggleChip label="Show Used %" checked={preferences.showUsedPercentage} onChange={(value) => void onPreference({ showUsedPercentage: value })} />
            </div>
            <label>
              Theme
              <select value={preferences.theme} onChange={(event) => void onPreference({ theme: event.target.value as AppPreferences["theme"] })}>
                {THEME_CATALOG.map((theme) => (
                  <option key={theme.key} value={theme.key}>
                    {theme.displayName}
                  </option>
                ))}
              </select>
            </label>
          </article>
        ) : null}

        {selectedTab === "notifications" ? (
          <article className="settings-card">
            <h2>Notifications</h2>
            <div className="field-row">
              <label>
                Notify at (%)
                <input type="number" value={preferences.notificationThreshold} onChange={(event) => void onPreference({ notificationThreshold: Number(event.target.value) })} />
              </label>
              <label>
                Quiet hours start
                <input value={preferences.quietHoursStart} onChange={(event) => void onPreference({ quietHoursStart: event.target.value })} />
              </label>
              <label>
                Quiet hours end
                <input value={preferences.quietHoursEnd} onChange={(event) => void onPreference({ quietHoursEnd: event.target.value })} />
              </label>
            </div>
            <div className="field-row toggles">
              <ToggleChip label="Enable notifications" checked={preferences.enableNotifications} onChange={(value) => void onPreference({ enableNotifications: value })} />
              <ToggleChip label="Usage alerts" checked={preferences.notifyOnUsageThreshold} onChange={(value) => void onPreference({ notifyOnUsageThreshold: value })} />
              <ToggleChip label="Quota exceeded" checked={preferences.notifyOnQuotaExceeded} onChange={(value) => void onPreference({ notifyOnQuotaExceeded: value })} />
              <ToggleChip label="Quiet hours" checked={preferences.enableQuietHours} onChange={(value) => void onPreference({ enableQuietHours: value })} />
            </div>
            <button className="primary-button" onClick={() => void onTestNotification()}>
              Send Test Notification
            </button>
          </article>
        ) : null}

        {selectedTab === "history" ? (
          <article className="settings-card">
            <h2>History & Export</h2>
            <div className="button-row">
              <a className="ghost-button" href="/api/export?format=json&days=30" target="_blank" rel="noreferrer">
                Export JSON
              </a>
              <a className="ghost-button" href="/api/export?format=csv&days=30" target="_blank" rel="noreferrer">
                Export CSV
              </a>
            </div>
            <div className="history-mini">
              {history.slice(-8).map((item) => (
                <div className="detail-row" key={`${item.providerId}-${item.fetchedAt}`}>
                  <span>{item.providerName}</span>
                  <span>{new Date(item.fetchedAt).toLocaleString()}</span>
                </div>
              ))}
            </div>
          </article>
        ) : null}

        {selectedTab === "agent" ? (
          <article className="settings-card">
            <h2>Agent</h2>
            <p>Connected to local monitor on port {diagnostics?.monitor.port ?? 5079}.</p>
            <div className="history-mini">
              <div className="detail-row">
                <span>Started</span>
                <span>{diagnostics?.monitor.startedAt ? new Date(diagnostics.monitor.startedAt).toLocaleString() : "-"}</span>
              </div>
              <div className="detail-row">
                <span>Process ID</span>
                <span>{diagnostics?.monitor.processId ?? "-"}</span>
              </div>
            </div>
          </article>
        ) : null}

        {selectedTab === "monitor" ? (
          <article className="settings-card">
            <h2>Monitor</h2>
            <p>{diagnostics?.appDataPath}</p>
            <div className="button-row">
              <button className="ghost-button" onClick={() => void onRefresh()}>
                Manual Refresh
              </button>
              <button className="ghost-button" onClick={() => void onScan()}>
                Re-scan integrations
              </button>
            </div>
          </article>
        ) : null}
      </div>
    </section>
  );
}

function InfoDialog({ open, diagnostics, onClose }: { open: boolean; diagnostics: DiagnosticsResponse | null; onClose: () => void }) {
  if (!open) {
    return null;
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        onClick={(event) => {
          event.stopPropagation();
        }}
      >
        <div className="section-header">
          <div>
            <p className="section-eyebrow">Info</p>
            <h2>Application details</h2>
          </div>
          <button className="ghost-button" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="history-mini">
          <div className="detail-row">
            <span>Version</span>
            <span>{diagnostics?.monitor.version ?? "0.1.0"}</span>
          </div>
          <div className="detail-row">
            <span>App data</span>
            <span>{diagnostics?.appDataPath ?? "-"}</span>
          </div>
          <div className="detail-row">
            <span>Monitor port</span>
            <span>{diagnostics?.monitor.port ?? 5079}</span>
          </div>
          <div className="detail-row">
            <span>REST contract</span>
            <a href="/api/openapi.json" target="_blank" rel="noreferrer">
              /api/openapi.json
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

export function TrackerApp({ client }: { client: TrackerClient }) {
  const [usage, setUsage] = useState<ProviderUsage[]>([]);
  const [config, setConfig] = useState<ProviderConfig[]>([]);
  const [preferences, setPreferences] = useState<AppPreferences>(DEFAULT_PREFERENCES);
  const [history, setHistory] = useState<ProviderUsage[]>([]);
  const [resetEvents, setResetEvents] = useState<ResetEvent[]>([]);
  const [chartData, setChartData] = useState<ChartDataResponse["chartData"]>([]);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsResponse | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();

  const refresh = async () => {
    const [usageRows, configRows, preferenceRows, historyRows, diagnosticsRows, chartPayload] = await Promise.all([
      client.getUsage(),
      client.getConfig(),
      client.getPreferences(),
      client.getHistory(200),
      client.getDiagnostics(),
      client.getChartData(48),
    ]);

    startTransition(() => {
      setUsage(usageRows);
      setConfig(configRows);
      setPreferences({ ...DEFAULT_PREFERENCES, ...preferenceRows });
      setHistory(historyRows);
      setDiagnostics(diagnosticsRows);
      setChartData(chartPayload.chartData);
      setResetEvents(chartPayload.resetEvents);
    });
  };

  const refreshFromEffects = useEffectEvent(async () => {
    await refresh();
  });

  useEffect(() => {
    void refreshFromEffects();
  }, [refreshFromEffects]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      void refreshFromEffects();
    }, Math.max(30, preferences.autoRefreshInterval) * 1000);
    return () => {
      window.clearInterval(interval);
    };
  }, [preferences.autoRefreshInterval, refreshFromEffects]);

  useEffect(() => {
    const theme = themeByKey(preferences.theme);
    const root = document.documentElement;
    Object.entries(theme.colors).forEach(([key, value]) => {
      root.style.setProperty(`--${key}`, value);
    });
  }, [preferences.theme]);

  const savePreferences = async (patch: Partial<AppPreferences>) => {
    const next = await client.savePreferences({ ...preferences, ...patch });
    setPreferences(next);
    if (patch.alwaysOnTop !== undefined) {
      void window.actDesktop?.setAlwaysOnTop(patch.alwaysOnTop);
    }
  };

  const saveProvider = async (entry: ProviderConfig) => {
    await client.saveProvider(entry);
    await refresh();
  };

  const removeProvider = async (providerId: string) => {
    await client.removeProvider(providerId);
    await refresh();
  };

  const scan = async () => {
    await client.scanKeys();
    await refresh();
  };

  const triggerRefresh = async () => {
    await client.refresh();
    await refresh();
  };

  return (
    <div className={`shell ${window.__ACT_DESKTOP__ ? "desktop" : "web"}`}>
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">AI</div>
          <div>
            <p>AI Usage Tracker</p>
            <span>Unified monitor surface</span>
          </div>
        </div>
        <nav>
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = location.pathname === tab.to;
            return (
              <Link key={tab.to} className={`nav-link ${active ? "active" : ""}`} to={tab.to}>
                <Icon size={18} />
                {tab.label}
                <ChevronRight size={14} />
              </Link>
            );
          })}
        </nav>
        <div className="sidebar-card">
          <p className="section-eyebrow">CLI</p>
          <code>act status --json</code>
          <code>act export --format csv --days 30 --output usage.csv</code>
          <a href="/api/openapi.json" className="ghost-link" target="_blank" rel="noreferrer">
            View API contract
          </a>
          <Link to="/settings" className="ghost-link">
            Open settings
          </Link>
        </div>
      </aside>

      <main className="main-panel">
        <header className="app-header">
          <div className="drag-region">
            <p className="section-eyebrow">Real-time quota and usage monitor</p>
            <h1>{tabs.find((tab) => tab.to === location.pathname)?.label ?? "Dashboard"}</h1>
          </div>
          <div className="header-actions">
            <button
              className="ghost-button"
              onClick={() => {
                void triggerRefresh();
              }}
            >
              <RefreshCcw size={16} /> Refresh
            </button>
            <button
              className="ghost-button"
              onClick={() => {
                void navigate("/settings");
              }}
            >
              <Settings size={16} /> Settings
            </button>
            {window.__ACT_DESKTOP__ ? (
              <button
                className="ghost-button"
                onClick={() => {
                  void window.actDesktop?.closeWindow();
                }}
              >
                Hide
              </button>
            ) : null}
          </div>
        </header>

        <Routes>
          <Route
            path="/"
            element={
              <DashboardPage
                usage={usage}
                preferences={preferences}
                onRefresh={triggerRefresh}
                onPreference={savePreferences}
                onInfo={() => {
                  setInfoOpen(true);
                }}
              />
            }
          />
          <Route path="/providers" element={<ProvidersPage config={config} usage={usage} />} />
          <Route path="/charts" element={<ChartsPage chartData={chartData} resetEvents={resetEvents} />} />
          <Route path="/history" element={<HistoryPage history={history} preferences={preferences} />} />
          <Route
            path="/settings"
            element={
              <SettingsPage
                preferences={preferences}
                config={config}
                diagnostics={diagnostics}
                history={history}
                onPreference={savePreferences}
                onSaveProvider={saveProvider}
                onRemoveProvider={removeProvider}
                onScan={scan}
                onRefresh={triggerRefresh}
                onTestNotification={async () => {
                  await client.testNotification();
                }}
              />
            }
          />
        </Routes>
      </main>

      <InfoDialog
        open={infoOpen}
        diagnostics={diagnostics}
        onClose={() => {
          setInfoOpen(false);
        }}
      />
    </div>
  );
}
