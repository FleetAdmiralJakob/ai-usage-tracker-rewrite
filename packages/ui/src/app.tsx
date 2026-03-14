import {
  type AppPreferences,
  type ChartDataResponse,
  DEFAULT_PREFERENCES,
  type DiagnosticsResponse,
  type ProviderConfig,
  type ProviderUsage,
  type ResetEvent,
  THEME_CATALOG,
  type ThemeDefinition,
} from "@act/core";
import {
  Activity,
  Bell,
  ChartArea,
  ChevronRight,
  ExternalLink,
  Gauge,
  History,
  Info,
  LayoutDashboard,
  MonitorCog,
  RefreshCcw,
  Settings,
  Shield,
  TableProperties,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  startTransition,
  useEffect,
  useEffectEvent,
  useMemo,
  useState,
} from "react";
import {
  Link,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

/* ================================================================
   Public contract
   ================================================================ */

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

/* ================================================================
   Navigation
   ================================================================ */

const tabs = [
  { to: "/", label: "Dashboard", icon: LayoutDashboard },
  { to: "/providers", label: "Providers", icon: TableProperties },
  { to: "/charts", label: "Charts", icon: ChartArea },
  { to: "/history", label: "History", icon: History },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

/* ================================================================
   Desktop bridge
   ================================================================ */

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

/* ================================================================
   Utilities
   ================================================================ */

function mask(text: string, enabled: boolean): string {
  if (!enabled || !text) {
    return text;
  }
  return text
    .replace(/[A-Za-z0-9]/g, "\u2022")
    .replace(/\u2022{4,}/g, "\u2022\u2022\u2022\u2022");
}

function themeByKey(key: AppPreferences["theme"]): ThemeDefinition {
  return THEME_CATALOG.find((t) => t.key === key) ?? THEME_CATALOG[0]!;
}

function usagePercent(item: ProviderUsage): number {
  return item.isQuotaBased
    ? 100 - item.requestsPercentage
    : item.requestsPercentage;
}

function normalizeAccountName(value: string): string {
  return value.trim().toLowerCase();
}

function isBaseOpenAiProvider(item: ProviderUsage): boolean {
  return item.providerId === "openai" || item.providerId === "codex";
}

function canMergeOpenAiUsage(
  left: ProviderUsage,
  right: ProviderUsage,
): boolean {
  if (
    !left.isAvailable ||
    !right.isAvailable ||
    !isBaseOpenAiProvider(left) ||
    !isBaseOpenAiProvider(right)
  ) {
    return false;
  }
  const la = normalizeAccountName(left.accountName);
  const ra = normalizeAccountName(right.accountName);
  if (la && ra) {
    return la === ra;
  }
  return (
    left.requestsPercentage === right.requestsPercentage &&
    left.requestsUsed === right.requestsUsed &&
    left.nextResetTime === right.nextResetTime &&
    left.description === right.description
  );
}

function pickPreferredOpenAiUsage(
  left: ProviderUsage,
  right: ProviderUsage,
): ProviderUsage {
  if (left.providerId === "codex" && right.providerId !== "codex") {
    return left;
  }
  if (right.providerId === "codex" && left.providerId !== "codex") {
    return right;
  }
  return left.details.length >= right.details.length ? left : right;
}

function collapseDuplicateOpenAiUsage(usage: ProviderUsage[]): ProviderUsage[] {
  const openAi = usage.find((i) => i.providerId === "openai");
  const codex = usage.find((i) => i.providerId === "codex");
  if (!openAi || !codex || !canMergeOpenAiUsage(openAi, codex)) {
    return usage;
  }
  const preferred = pickPreferredOpenAiUsage(openAi, codex);
  return usage.filter(
    (i) => !isBaseOpenAiProvider(i) || i.providerId === preferred.providerId,
  );
}

function isBaseOpenAiChartPoint(
  point: ChartDataResponse["chartData"][number],
): boolean {
  return point.providerId === "openai" || point.providerId === "codex";
}

function collapseDuplicateOpenAiChartData(
  chartData: ChartDataResponse["chartData"],
): ChartDataResponse["chartData"] {
  const byTimestamp = new Map<string, ChartDataResponse["chartData"]>();
  for (const point of chartData) {
    const current = byTimestamp.get(point.timestamp) ?? [];
    current.push(point);
    byTimestamp.set(point.timestamp, current);
  }

  return Array.from(byTimestamp.values()).flatMap((pointsAtTimestamp) => {
    const openAi = pointsAtTimestamp.find((p) => p.providerId === "openai");
    const codex = pointsAtTimestamp.find((p) => p.providerId === "codex");
    if (
      !openAi ||
      !codex ||
      openAi.requestsPercentage !== codex.requestsPercentage
    ) {
      return pointsAtTimestamp;
    }
    return pointsAtTimestamp.filter(
      (p) => !isBaseOpenAiChartPoint(p) || p.providerId === "codex",
    );
  });
}

function remainingPercent(item: ProviderUsage): number {
  return item.isQuotaBased ? item.requestsPercentage : 100 - usagePercent(item);
}

function progressPercent(item: ProviderUsage, prefs: AppPreferences): number {
  return prefs.invertProgressBar ? remainingPercent(item) : usagePercent(item);
}

function displayPercent(item: ProviderUsage, prefs: AppPreferences): number {
  return prefs.showUsedPercentage ? usagePercent(item) : remainingPercent(item);
}

function toneClass(item: ProviderUsage, prefs: AppPreferences): string {
  const used = usagePercent(item);
  if (used >= prefs.colorThresholdRed) {
    return "danger";
  }
  if (used >= prefs.colorThresholdYellow) {
    return "warn";
  }
  return "good";
}

/* ================================================================
   Shared UI primitives
   ================================================================ */

function UsageRing({
  percent,
  tone,
  size = 120,
  strokeWidth = 5,
}: {
  percent: number;
  tone: string;
  size?: number;
  strokeWidth?: number;
}) {
  const r = (size - strokeWidth) / 2;
  const c = 2 * Math.PI * r;
  const offset = c - (Math.min(100, Math.max(0, percent)) / 100) * c;

  return (
    <svg
      className="usage-ring"
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
    >
      <circle
        className="usage-ring__track"
        cx={size / 2}
        cy={size / 2}
        r={r}
        strokeWidth={strokeWidth}
      />
      <circle
        className={`usage-ring__fill ${tone}`}
        cx={size / 2}
        cy={size / 2}
        r={r}
        strokeWidth={strokeWidth}
        strokeDasharray={c}
        strokeDashoffset={offset}
      />
    </svg>
  );
}

function StatusDot({ active }: { active: boolean }) {
  return <span className={`status-dot ${active ? "active" : "inactive"}`} />;
}

function ToggleSwitch({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="toggle-row">
      <span className="toggle-label">{label}</span>
      <button
        className={`toggle-track ${checked ? "on" : ""}`}
        role="switch"
        aria-checked={checked}
        onClick={() => {
          onChange(!checked);
        }}
      >
        <span className="toggle-thumb" />
      </button>
    </div>
  );
}

/* ================================================================
   Dashboard Page
   ================================================================ */

function ProviderCard({
  item,
  preferences,
  index,
}: {
  item: ProviderUsage;
  preferences: AppPreferences;
  index: number;
}) {
  const pct = progressPercent(item, preferences);
  const label = displayPercent(item, preferences);
  const tone = toneClass(item, preferences);
  const ringSize = preferences.compactMode ? 80 : 120;
  const strokeW = preferences.compactMode ? 4 : 5;

  return (
    <article
      className="provider-card card"
      style={{ "--i": index } as CSSProperties}
    >
      <div className="provider-card__status-row">
        <StatusDot active={item.isAvailable} />
        <span className="provider-card__name">
          {mask(item.providerName, preferences.isPrivacyMode)}
        </span>
        <span className={`provider-card__badge ${item.planType}`}>
          {item.planType === "coding" ? "Coding" : "Usage"}
        </span>
      </div>

      <div className="usage-ring-wrap">
        <UsageRing
          percent={pct}
          tone={tone}
          size={ringSize}
          strokeWidth={strokeW}
        />
        <div className="usage-ring-label">
          <span className="usage-ring-percent">{label.toFixed(1)}</span>
          <span className="usage-ring-suffix">
            {preferences.showUsedPercentage ? "% used" : "% left"}
          </span>
        </div>
      </div>

      <p className="provider-card__desc">
        {mask(item.description, preferences.isPrivacyMode)}
      </p>
      {item.nextResetTime ? (
        <p className="provider-card__reset">
          Resets {new Date(item.nextResetTime).toLocaleString()}
        </p>
      ) : null}

      {item.details.length > 0 ? (
        <div className="provider-card__details">
          {item.details.map((d) => (
            <div className="detail-row" key={`${item.providerId}-${d.name}`}>
              <span>{mask(d.name, preferences.isPrivacyMode)}</span>
              <span>{mask(d.used, preferences.isPrivacyMode)}</span>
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
  const visible = collapseDuplicateOpenAiUsage(
    preferences.showAll ? usage : usage.filter((i) => i.isAvailable),
  );
  const average =
    visible.length > 0
      ? visible.reduce((sum, i) => sum + usagePercent(i), 0) / visible.length
      : 0;

  return (
    <section className="page">
      <div className="stats-row">
        <article className="stat-card card">
          <div className="stat-label">Active providers</div>
          <div className="stat-value">{visible.length}</div>
          <div className="stat-desc">being monitored</div>
        </article>
        <article className="stat-card card">
          <div className="stat-label">Average usage</div>
          <div className="stat-value">{average.toFixed(1)}%</div>
          <div className="stat-desc">across all providers</div>
        </article>
        <article className="stat-card card">
          <div className="stat-label">View mode</div>
          <div className="stat-value">
            {preferences.compactMode ? "Compact" : "Expanded"}
          </div>
          <div className="stat-desc">layout</div>
        </article>
      </div>

      <div className="page-tools">
        <button className="btn" onClick={() => void onRefresh()}>
          <RefreshCcw size={15} /> Refresh
        </button>
        <button className="btn" onClick={onInfo}>
          <Info size={15} /> Info
        </button>
      </div>

      <div
        className={`provider-grid ${preferences.compactMode ? "compact" : ""}`}
      >
        {visible.map((item, i) => (
          <ProviderCard
            key={`${item.providerId}-${item.fetchedAt}`}
            item={item}
            preferences={preferences}
            index={i}
          />
        ))}
      </div>

      <footer className="dashboard-footer">
        <ToggleSwitch
          label="Show All"
          checked={preferences.showAll}
          onChange={(v) => void onPreference({ showAll: v })}
        />
        <ToggleSwitch
          label="Always on Top"
          checked={preferences.alwaysOnTop}
          onChange={(v) => void onPreference({ alwaysOnTop: v })}
        />
        <ToggleSwitch
          label="Stay Open"
          checked={preferences.stayOpen}
          onChange={(v) => void onPreference({ stayOpen: v })}
        />
        <ToggleSwitch
          label="Compact View"
          checked={preferences.compactMode}
          onChange={(v) => void onPreference({ compactMode: v })}
        />
        <ToggleSwitch
          label={preferences.isPrivacyMode ? "Privacy On" : "Privacy Off"}
          checked={preferences.isPrivacyMode}
          onChange={(v) => void onPreference({ isPrivacyMode: v })}
        />
      </footer>
    </section>
  );
}

/* ================================================================
   Providers Page
   ================================================================ */

function ProvidersPage({
  config,
  usage,
}: {
  config: ProviderConfig[];
  usage: ProviderUsage[];
}) {
  return (
    <section className="page">
      <div className="table-card card">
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
              const status = usage.find(
                (i) => i.providerId === entry.providerId,
              );
              return (
                <tr key={entry.providerId}>
                  <td>{entry.providerId}</td>
                  <td>{entry.planType}</td>
                  <td>
                    <span className="table-status">
                      <StatusDot active={!!status?.isAvailable} />
                      {status?.isAvailable ? "Active" : "Inactive"}
                    </span>
                  </td>
                  <td>
                    <span className="table-usage">
                      {status
                        ? `${usagePercent(status).toFixed(1)}%`
                        : "\u2014"}
                    </span>
                  </td>
                  <td>
                    {status?.nextResetTime
                      ? new Date(status.nextResetTime).toLocaleString()
                      : "\u2014"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/* ================================================================
   Charts Page
   ================================================================ */

function ChartTooltipContent({
  active,
  payload,
  label,
}: {
  active?: boolean;
  payload?: Array<{ name: string; value: number; color: string }>;
  label?: string;
}) {
  if (!active || !payload?.length) {
    return null;
  }
  return (
    <div className="chart-tooltip">
      <p className="chart-tooltip__time">
        {new Date(String(label)).toLocaleTimeString()}
      </p>
      {payload.map((entry) => (
        <div className="chart-tooltip__row" key={entry.name}>
          <span style={{ color: entry.color }}>{entry.name}</span>
          <strong>{Number(entry.value).toFixed(1)}%</strong>
        </div>
      ))}
    </div>
  );
}

function ChartsPage({
  chartData,
  resetEvents,
}: {
  chartData: ChartDataResponse["chartData"];
  resetEvents: ResetEvent[];
}) {
  const normalizedChartData = useMemo(
    () => collapseDuplicateOpenAiChartData(chartData),
    [chartData],
  );

  const grouped = useMemo(() => {
    const byTime = new Map<string, Record<string, number | string>>();
    for (const pt of normalizedChartData) {
      const cur = byTime.get(pt.timestamp) ?? { timestamp: pt.timestamp };
      cur[pt.providerName] = pt.requestsPercentage;
      byTime.set(pt.timestamp, cur);
    }
    return Array.from(byTime.values());
  }, [normalizedChartData]);

  const providers = useMemo(
    () => Array.from(new Set(normalizedChartData.map((p) => p.providerName))),
    [normalizedChartData],
  );
  const palette = [
    "#f472b6",
    "#60a5fa",
    "#34d399",
    "#fbbf24",
    "#a78bfa",
    "#fb923c",
    "#22d3ee",
    "#e879f9",
  ];

  return (
    <section className="page">
      <article className="chart-card card">
        <header className="section-header">
          <div>
            <p className="section-eyebrow">Historical data</p>
            <h2>Usage over time</h2>
          </div>
        </header>
        <div className="chart-shell">
          <ResponsiveContainer width="100%" height={340}>
            <LineChart data={grouped}>
              <CartesianGrid
                stroke="rgba(255,255,255,0.05)"
                strokeDasharray="3 3"
              />
              <XAxis
                dataKey="timestamp"
                tickFormatter={(v) => new Date(String(v)).toLocaleTimeString()}
                minTickGap={40}
              />
              <YAxis domain={[0, 100]} tickFormatter={(v) => `${v}%`} />
              <Tooltip content={<ChartTooltipContent />} />
              <Legend />
              {providers.map((name, i) => (
                <Line
                  key={name}
                  type="monotone"
                  dataKey={name}
                  stroke={palette[i % palette.length]}
                  strokeWidth={2}
                  dot={false}
                  activeDot={{ r: 4, strokeWidth: 0 }}
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </div>
        {resetEvents.length > 0 ? (
          <div className="reset-list">
            <h3>Recent reset events</h3>
            {resetEvents.slice(-6).map((ev) => (
              <div
                className="detail-row"
                key={`${ev.providerId}-${ev.timestamp}`}
              >
                <span>{ev.providerName}</span>
                <span>{new Date(ev.timestamp).toLocaleString()}</span>
              </div>
            ))}
          </div>
        ) : null}
      </article>
    </section>
  );
}

/* ================================================================
   History Page
   ================================================================ */

function HistoryPage({
  history,
  preferences,
}: {
  history: ProviderUsage[];
  preferences: AppPreferences;
}) {
  return (
    <section className="page">
      <div className="history-stack">
        {history
          .slice()
          .reverse()
          .slice(0, 24)
          .map((entry, i) => (
            <article
              className="history-card card"
              key={`${entry.providerId}-${entry.fetchedAt}`}
              style={{ "--i": i } as CSSProperties}
            >
              <div className="history-card__head">
                <div>
                  <p className="history-card__name">
                    {mask(entry.providerName, preferences.isPrivacyMode)}
                  </p>
                  <p className="history-card__time">
                    {new Date(entry.fetchedAt).toLocaleString()}
                  </p>
                </div>
                <span className="history-card__percent">
                  {usagePercent(entry).toFixed(1)}%
                </span>
              </div>
              <p className="history-card__desc">
                {mask(entry.description, preferences.isPrivacyMode)}
              </p>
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

/* ================================================================
   Settings Page
   ================================================================ */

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
  const [tab, setTab] = useState("overview");
  const [drafts, setDrafts] = useState<Record<string, ProviderConfig>>({});

  useEffect(() => {
    setDrafts(Object.fromEntries(config.map((e) => [e.providerId, e])));
  }, [config]);

  const updateDraft = (id: string, patch: Partial<ProviderConfig>) => {
    setDrafts((cur) => ({
      ...cur,
      [id]: {
        ...(cur[id] ?? config.find((e) => e.providerId === id)!),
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
            className={`settings-tab ${tab === key ? "active" : ""}`}
            onClick={() => {
              setTab(key);
            }}
          >
            <Icon size={16} />
            {label}
          </button>
        ))}
      </aside>

      <div className="settings-content">
        {tab === "overview" ? (
          <article className="settings-card card">
            <h2>Overview</h2>
            <p>
              {diagnostics
                ? `${diagnostics.providersConfigured} providers configured, ${diagnostics.latestSnapshots} snapshots recorded.`
                : "Loading diagnostics\u2026"}
            </p>
            <div className="button-row">
              <button className="btn" onClick={() => void onRefresh()}>
                <RefreshCcw size={15} /> Refresh now
              </button>
              <button className="btn" onClick={() => void onScan()}>
                <Shield size={15} /> Scan for keys
              </button>
            </div>
          </article>
        ) : null}

        {tab === "providers" ? (
          <article className="settings-card card">
            <div className="section-header">
              <div>
                <p className="section-eyebrow">Provider management</p>
                <h2>Providers</h2>
              </div>
              <button className="btn" onClick={() => void onScan()}>
                <Shield size={15} /> Scan for Keys
              </button>
            </div>
            <div className="provider-settings-list">
              {config.map((entry) => {
                const draft = drafts[entry.providerId] ?? entry;
                return (
                  <article
                    className="provider-settings-card card"
                    key={entry.providerId}
                  >
                    <div className="provider-settings-card__head">
                      <div>
                        <strong>{entry.providerId}</strong>
                        <span>{entry.authSource}</span>
                      </div>
                      <button
                        className="btn btn-danger"
                        onClick={() => void onRemoveProvider(entry.providerId)}
                      >
                        Remove
                      </button>
                    </div>
                    <label className="form-label">
                      API key
                      <input
                        value={draft.apiKey}
                        onChange={(e) => {
                          updateDraft(entry.providerId, {
                            apiKey: e.target.value,
                          });
                        }}
                      />
                    </label>
                    <div className="field-row">
                      <label className="form-label">
                        Limit
                        <input
                          type="number"
                          value={draft.limit ?? ""}
                          onChange={(e) => {
                            updateDraft(
                              entry.providerId,
                              e.target.value
                                ? { limit: Number(e.target.value) }
                                : {},
                            );
                          }}
                        />
                      </label>
                      <label className="form-label">
                        Base URL
                        <input
                          value={draft.baseUrl ?? ""}
                          onChange={(e) => {
                            updateDraft(
                              entry.providerId,
                              e.target.value ? { baseUrl: e.target.value } : {},
                            );
                          }}
                        />
                      </label>
                    </div>
                    <div className="toggles-grid">
                      <ToggleSwitch
                        label="Show in tray"
                        checked={draft.showInTray}
                        onChange={(v) => {
                          updateDraft(entry.providerId, { showInTray: v });
                        }}
                      />
                      <ToggleSwitch
                        label="Notifications"
                        checked={draft.enableNotifications}
                        onChange={(v) => {
                          updateDraft(entry.providerId, {
                            enableNotifications: v,
                          });
                        }}
                      />
                    </div>
                    <button
                      className="btn btn-primary"
                      onClick={() => void onSaveProvider(draft)}
                    >
                      Save Provider
                    </button>
                  </article>
                );
              })}
            </div>
          </article>
        ) : null}

        {tab === "layout" ? (
          <article className="settings-card card">
            <h2>Layout</h2>
            <div className="field-row">
              <label className="form-label">
                Auto refresh (seconds)
                <input
                  type="number"
                  value={preferences.autoRefreshInterval}
                  onChange={(e) =>
                    void onPreference({
                      autoRefreshInterval: Number(e.target.value),
                    })
                  }
                />
              </label>
              <label className="form-label">
                Font size
                <input
                  type="number"
                  value={preferences.fontSize}
                  onChange={(e) =>
                    void onPreference({ fontSize: Number(e.target.value) })
                  }
                />
              </label>
            </div>
            <div className="toggles-grid">
              <ToggleSwitch
                label="Compact mode"
                checked={preferences.compactMode}
                onChange={(v) => void onPreference({ compactMode: v })}
              />
              <ToggleSwitch
                label="Invert progress bars"
                checked={preferences.invertProgressBar}
                onChange={(v) => void onPreference({ invertProgressBar: v })}
              />
              <ToggleSwitch
                label="Show used percentage"
                checked={preferences.showUsedPercentage}
                onChange={(v) => void onPreference({ showUsedPercentage: v })}
              />
            </div>
            <label className="form-label">
              Theme
              <select
                value={preferences.theme}
                onChange={(e) =>
                  void onPreference({
                    theme: e.target.value as AppPreferences["theme"],
                  })
                }
              >
                {THEME_CATALOG.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.displayName}
                  </option>
                ))}
              </select>
            </label>
          </article>
        ) : null}

        {tab === "notifications" ? (
          <article className="settings-card card">
            <h2>Notifications</h2>
            <div className="field-row">
              <label className="form-label">
                Notify at (%)
                <input
                  type="number"
                  value={preferences.notificationThreshold}
                  onChange={(e) =>
                    void onPreference({
                      notificationThreshold: Number(e.target.value),
                    })
                  }
                />
              </label>
              <label className="form-label">
                Quiet hours start
                <input
                  value={preferences.quietHoursStart}
                  onChange={(e) =>
                    void onPreference({ quietHoursStart: e.target.value })
                  }
                />
              </label>
              <label className="form-label">
                Quiet hours end
                <input
                  value={preferences.quietHoursEnd}
                  onChange={(e) =>
                    void onPreference({ quietHoursEnd: e.target.value })
                  }
                />
              </label>
            </div>
            <div className="toggles-grid">
              <ToggleSwitch
                label="Enable notifications"
                checked={preferences.enableNotifications}
                onChange={(v) => void onPreference({ enableNotifications: v })}
              />
              <ToggleSwitch
                label="Usage threshold alerts"
                checked={preferences.notifyOnUsageThreshold}
                onChange={(v) =>
                  void onPreference({ notifyOnUsageThreshold: v })
                }
              />
              <ToggleSwitch
                label="Quota exceeded alerts"
                checked={preferences.notifyOnQuotaExceeded}
                onChange={(v) =>
                  void onPreference({ notifyOnQuotaExceeded: v })
                }
              />
              <ToggleSwitch
                label="Quiet hours"
                checked={preferences.enableQuietHours}
                onChange={(v) => void onPreference({ enableQuietHours: v })}
              />
            </div>
            <button
              className="btn btn-primary"
              onClick={() => void onTestNotification()}
            >
              Send Test Notification
            </button>
          </article>
        ) : null}

        {tab === "history" ? (
          <article className="settings-card card">
            <h2>History & Export</h2>
            <div className="button-row">
              <a
                className="btn"
                href="/api/export?format=json&days=30"
                target="_blank"
                rel="noreferrer"
              >
                Export JSON <ExternalLink size={14} />
              </a>
              <a
                className="btn"
                href="/api/export?format=csv&days=30"
                target="_blank"
                rel="noreferrer"
              >
                Export CSV <ExternalLink size={14} />
              </a>
            </div>
            <div className="history-mini">
              {history.slice(-8).map((item) => (
                <div
                  className="detail-row"
                  key={`${item.providerId}-${item.fetchedAt}`}
                >
                  <span>{item.providerName}</span>
                  <span>{new Date(item.fetchedAt).toLocaleString()}</span>
                </div>
              ))}
            </div>
          </article>
        ) : null}

        {tab === "agent" ? (
          <article className="settings-card card">
            <h2>Agent</h2>
            <p>
              Connected to local monitor on port{" "}
              {diagnostics?.monitor.port ?? 5079}.
            </p>
            <div className="info-grid">
              <div className="info-row">
                <span className="info-key">Started</span>
                <span className="info-value">
                  {diagnostics?.monitor.startedAt
                    ? new Date(diagnostics.monitor.startedAt).toLocaleString()
                    : "\u2014"}
                </span>
              </div>
              <div className="info-row">
                <span className="info-key">Process ID</span>
                <span className="info-value">
                  {diagnostics?.monitor.processId ?? "\u2014"}
                </span>
              </div>
            </div>
          </article>
        ) : null}

        {tab === "monitor" ? (
          <article className="settings-card card">
            <h2>Monitor</h2>
            <p>{diagnostics?.appDataPath}</p>
            <div className="button-row">
              <button className="btn" onClick={() => void onRefresh()}>
                <RefreshCcw size={15} /> Manual Refresh
              </button>
              <button className="btn" onClick={() => void onScan()}>
                <Shield size={15} /> Re-scan integrations
              </button>
            </div>
          </article>
        ) : null}
      </div>
    </section>
  );
}

/* ================================================================
   Info Dialog
   ================================================================ */

function InfoDialog({
  open,
  diagnostics,
  onClose,
}: {
  open: boolean;
  diagnostics: DiagnosticsResponse | null;
  onClose: () => void;
}) {
  if (!open) {
    return null;
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card card"
        onClick={(e) => {
          e.stopPropagation();
        }}
      >
        <div className="modal-header">
          <div>
            <p className="section-eyebrow">Info</p>
            <h2>Application details</h2>
          </div>
          <button className="btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="info-grid">
          <div className="info-row">
            <span className="info-key">Version</span>
            <span className="info-value">
              {diagnostics?.monitor.version ?? "0.1.0"}
            </span>
          </div>
          <div className="info-row">
            <span className="info-key">App data</span>
            <span className="info-value">
              {diagnostics?.appDataPath ?? "\u2014"}
            </span>
          </div>
          <div className="info-row">
            <span className="info-key">Monitor port</span>
            <span className="info-value">
              {diagnostics?.monitor.port ?? 5079}
            </span>
          </div>
          <div className="info-row">
            <span className="info-key">REST contract</span>
            <a
              className="info-value"
              href="/api/openapi.json"
              target="_blank"
              rel="noreferrer"
            >
              /api/openapi.json
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ================================================================
   Root
   ================================================================ */

export function TrackerApp({ client }: { client: TrackerClient }) {
  const [usage, setUsage] = useState<ProviderUsage[]>([]);
  const [config, setConfig] = useState<ProviderConfig[]>([]);
  const [preferences, setPreferences] =
    useState<AppPreferences>(DEFAULT_PREFERENCES);
  const [history, setHistory] = useState<ProviderUsage[]>([]);
  const [resetEvents, setResetEvents] = useState<ResetEvent[]>([]);
  const [chartData, setChartData] = useState<ChartDataResponse["chartData"]>(
    [],
  );
  const [diagnostics, setDiagnostics] = useState<DiagnosticsResponse | null>(
    null,
  );
  const [infoOpen, setInfoOpen] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();

  const refresh = async () => {
    const [u, c, p, h, d, ch] = await Promise.all([
      client.getUsage(),
      client.getConfig(),
      client.getPreferences(),
      client.getHistory(200),
      client.getDiagnostics(),
      client.getChartData(48),
    ]);
    startTransition(() => {
      setUsage(u);
      setConfig(c);
      setPreferences({ ...DEFAULT_PREFERENCES, ...p });
      setHistory(h);
      setDiagnostics(d);
      setChartData(ch.chartData);
      setResetEvents(ch.resetEvents);
    });
  };

  const refreshFromEffects = useEffectEvent(async () => {
    await refresh();
  });

  useEffect(() => {
    void refreshFromEffects();
  }, [refreshFromEffects]);

  useEffect(() => {
    const id = window.setInterval(
      () => void refreshFromEffects(),
      Math.max(30, preferences.autoRefreshInterval) * 1000,
    );
    return () => {
      window.clearInterval(id);
    };
  }, [preferences.autoRefreshInterval, refreshFromEffects]);

  useEffect(() => {
    const theme = themeByKey(preferences.theme);
    const root = document.documentElement;
    for (const [key, value] of Object.entries(theme.colors)) {
      root.style.setProperty(`--${key}`, value);
    }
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

  const removeProvider = async (id: string) => {
    await client.removeProvider(id);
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

  const currentTab = tabs.find((t) => t.to === location.pathname);

  return (
    <div className={`shell ${window.__ACT_DESKTOP__ ? "desktop" : "web"}`}>
      {/* ---- Sidebar ---- */}
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">ACT</div>
          <div className="brand-text">
            <span className="brand-name">AI Usage Tracker</span>
            <span className="brand-sub">Unified monitor</span>
          </div>
        </div>

        <nav>
          {tabs.map((t) => {
            const Icon = t.icon;
            const active = location.pathname === t.to;
            return (
              <Link
                key={t.to}
                className={`nav-link ${active ? "active" : ""}`}
                to={t.to}
              >
                <Icon size={18} />
                {t.label}
                <ChevronRight size={14} />
              </Link>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <div className="sidebar-card">
            <span className="label">CLI</span>
            <code>act status --json</code>
            <code>act export --format csv</code>
            <a
              href="/api/openapi.json"
              className="sidebar-link"
              target="_blank"
              rel="noreferrer"
            >
              API contract <ExternalLink size={12} />
            </a>
            <Link to="/settings" className="sidebar-link">
              Open settings <ChevronRight size={12} />
            </Link>
          </div>
        </div>
      </aside>

      {/* ---- Main ---- */}
      <main className="main-panel">
        <header className="app-header">
          <div className="drag-region">
            <p className="header-eyebrow">Real-time quota and usage monitor</p>
            <h1>{currentTab?.label ?? "Dashboard"}</h1>
          </div>
          <div className="header-actions">
            <button className="btn" onClick={() => void triggerRefresh()}>
              <RefreshCcw size={15} /> Refresh
            </button>
            <button className="btn" onClick={() => void navigate("/settings")}>
              <Settings size={15} /> Settings
            </button>
            {window.__ACT_DESKTOP__ ? (
              <button
                className="btn"
                onClick={() => void window.actDesktop?.closeWindow()}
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
          <Route
            path="/providers"
            element={<ProvidersPage config={config} usage={usage} />}
          />
          <Route
            path="/charts"
            element={
              <ChartsPage chartData={chartData} resetEvents={resetEvents} />
            }
          />
          <Route
            path="/history"
            element={
              <HistoryPage history={history} preferences={preferences} />
            }
          />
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
