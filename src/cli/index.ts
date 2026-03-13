import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Command } from "commander";
import { getAppPaths } from "../shared/state";
import type { MonitorInfo, ProviderConfig, ProviderUsage } from "../shared/types";
import { MONITOR_URL } from "../shared/types";

async function readMonitorInfo(): Promise<MonitorInfo | null> {
  return fs
    .readFile(getAppPaths().monitorFile, "utf8")
    .then((content) => JSON.parse(content) as MonitorInfo)
    .catch(() => null);
}

async function isMonitorHealthy(): Promise<boolean> {
  try {
    const response = await fetch(`${MONITOR_URL}/api/health`);
    return response.ok;
  } catch {
    return false;
  }
}

function resolveAgentEntry(): string {
  const compiled = path.resolve(path.dirname(process.argv[1] ?? process.cwd()), "..", "agent", "index.cjs");
  if (compiled.endsWith(".cjs")) {
    return compiled;
  }
  return path.resolve(process.cwd(), "dist", "agent", "index.cjs");
}

function launchDetachedNode(scriptPath: string): void {
  if (process.platform === "win32") {
    spawn("cmd.exe", ["/c", "start", "\"\"", "/b", process.execPath, scriptPath], {
      cwd: process.cwd(),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
    return;
  }

  spawn(process.execPath, [scriptPath], {
    detached: true,
    stdio: "ignore",
    cwd: process.cwd(),
  }).unref();
}

async function startMonitor(): Promise<string> {
  if (await isMonitorHealthy()) {
    return "Monitor already running.";
  }
  const agentEntry = resolveAgentEntry();
  launchDetachedNode(agentEntry);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (await isMonitorHealthy()) {
      return "Monitor started.";
    }
  }
  return "Monitor start requested, but health check did not succeed.";
}

async function stopMonitor(): Promise<string> {
  const info = await readMonitorInfo();
  if (!info?.processId) {
    return "No monitor process found.";
  }
  try {
    process.kill(info.processId);
    return "Monitor stopped.";
  } catch {
    return "Monitor stop failed.";
  }
}

async function ensureMonitor(): Promise<void> {
  if (!(await isMonitorHealthy())) {
    await startMonitor();
  }
}

async function api<T>(pathname: string, init?: RequestInit): Promise<T> {
  await ensureMonitor();
  const response = await fetch(`${MONITOR_URL}${pathname}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) {
    throw new Error(`Request failed: ${response.status} ${response.statusText}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return (await response.json()) as T;
  }
  return (await response.text()) as T;
}

function formatTable(rows: string[][]): string {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows
    .map((row, index) =>
      row
        .map((cell, column) => cell.padEnd(widths[column]))
        .join(index === 0 ? " | " : " | "),
    )
    .join(os.EOL);
}

function usageSummary(usage: ProviderUsage): string {
  if (!usage.isAvailable) {
    return usage.description;
  }
  const percent = usage.isQuotaBased ? 100 - usage.requestsPercentage : usage.requestsPercentage;
  return `${percent.toFixed(1)}% used`;
}

async function renderStatus(showAll: boolean, asJson: boolean) {
  const usage = await api<ProviderUsage[]>("/api/usage");
  const visible = showAll ? usage : usage.filter((entry) => entry.isAvailable || entry.authSource !== "System Default");
  if (asJson) {
    console.log(JSON.stringify(visible, null, 2));
    return;
  }
  const table = formatTable([
    ["Provider", "Type", "Usage", "Description"],
    ...visible.map((entry) => [entry.providerName, entry.planType, usageSummary(entry), entry.description]),
  ]);
  console.log(table);
}

async function renderHistory(days: number, asJson: boolean) {
  const rows = await api<ProviderUsage[]>(`/api/history?limit=${days * 50}`);
  if (asJson) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  const table = formatTable([
    ["Fetched", "Provider", "Usage", "Reset"],
    ...rows.slice(-Math.max(days * 10, 10)).map((entry) => [
      new Date(entry.fetchedAt).toLocaleString(),
      entry.providerName,
      usageSummary(entry),
      entry.nextResetTime ? new Date(entry.nextResetTime).toLocaleString() : "-",
    ]),
  ]);
  console.log(table);
}

const program = new Command()
  .name("act")
  .description("AI Usage Tracker CLI")
  .version("0.1.0");

program
  .command("status")
  .option("--all", "Show all providers")
  .option("--json", "Emit JSON")
  .action(async (options) => {
    await renderStatus(Boolean(options.all), Boolean(options.json));
  });

program
  .command("history")
  .argument("[days]", "Number of days", "7")
  .option("--json", "Emit JSON")
  .action(async (days, options) => {
    await renderHistory(Number(days), Boolean(options.json));
  });

program
  .command("list")
  .option("--json", "Emit JSON")
  .action(async (options) => {
    const config = await api<ProviderConfig[]>("/api/config");
    if (options.json) {
      console.log(JSON.stringify(config, null, 2));
      return;
    }
    console.log(formatTable([["Provider", "Configured", "Auth Source"], ...config.map((entry) => [entry.providerId, entry.apiKey ? "yes" : "no", entry.authSource])]));
  });

program
  .command("check")
  .argument("[providerId]")
  .action(async (providerId) => {
    const rows = await api<ProviderUsage[]>("/api/usage");
    const filtered = providerId ? rows.filter((entry) => entry.providerId === providerId) : rows;
    console.log(JSON.stringify(filtered, null, 2));
  });

program
  .command("export")
  .requiredOption("--format <format>", "csv or json")
  .requiredOption("--output <file>", "Output file")
  .option("--days <days>", "Number of days", "7")
  .action(async (options) => {
    const payload = await api<string>(`/api/export?format=${options.format}&days=${options.days}`);
    await fs.writeFile(path.resolve(process.cwd(), options.output), payload, "utf8");
    console.log(`Exported ${options.format} to ${options.output}`);
  });

program.command("scan").action(async () => {
  const payload = await api<{ message: string }>("/api/scan-keys", { method: "POST" });
  console.log(payload.message);
});

program
  .command("set-key")
  .argument("<providerId>")
  .argument("<apiKey>")
  .action(async (providerId, apiKey) => {
    const config = await api<ProviderConfig[]>("/api/config");
    const existing = config.find((entry) => entry.providerId === providerId);
    const payload: ProviderConfig = {
      ...(existing ?? {
        providerId,
        apiKey: "",
        type: "pay-as-you-go",
        planType: "usage",
        showInTray: false,
        enableNotifications: false,
        enabledSubTrays: [],
        authSource: "Manual",
        models: [],
      }),
      apiKey,
      authSource: "Manual",
    };
    await api("/api/config", { method: "POST", body: JSON.stringify(payload) });
    console.log(`Saved key for ${providerId}`);
  });

program
  .command("remove-key")
  .argument("<providerId>")
  .action(async (providerId) => {
    await api(`/api/config/${providerId}`, { method: "DELETE" });
    console.log(`Removed ${providerId}`);
  });

program
  .command("config")
  .argument("[key]")
  .argument("[value]")
  .action(async (key, value) => {
    if (!key) {
      console.log(JSON.stringify(await api("/api/preferences"), null, 2));
      return;
    }
    const preferences = (await api<Record<string, unknown>>("/api/preferences")) ?? {};
    preferences[key] = value;
    console.log(JSON.stringify(await api("/api/preferences", { method: "POST", body: JSON.stringify(preferences) }), null, 2));
  });

program
  .command("monitor")
  .argument("<action>")
  .action(async (action) => {
    if (action === "start") {
      console.log(await startMonitor());
      return;
    }
    if (action === "stop") {
      console.log(await stopMonitor());
      return;
    }
    if (action === "restart") {
      await stopMonitor();
      console.log(await startMonitor());
      return;
    }
    if (action === "info") {
      console.log(JSON.stringify(await readMonitorInfo(), null, 2));
      return;
    }
    throw new Error(`Unknown monitor action: ${action}`);
  });

program.parseAsync(process.argv).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
