import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createTRPCProxyClient, httpBatchLink } from "@trpc/client";
import { Command } from "commander";
import type { AppRouter } from "@act/api-contract";
import { MONITOR_URL, getAppPaths } from "@act/config";
import type { MonitorInfo, ProviderConfig, ProviderUsage } from "@act/core";

interface FlagOptions {
  json?: boolean;
}

interface StatusOptions extends FlagOptions {
  all?: boolean;
}

interface ExportOptions {
  format: "csv" | "json";
  output: string;
  days: string;
}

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

function resolveMonitorEntry(): string {
  return path.resolve(process.cwd(), "apps", "monitor", "dist", "index.cjs");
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
  launchDetachedNode(resolveMonitorEntry());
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

const trpc = createTRPCProxyClient<AppRouter>({
  links: [
    httpBatchLink({
      url: `${MONITOR_URL}/trpc`,
    }),
  ],
});

async function restText(pathname: string): Promise<string> {
  await ensureMonitor();
  const response = await fetch(`${MONITOR_URL}${pathname}`);
  if (!response.ok) {
    throw new Error(`Request failed: ${response.status} ${response.statusText}`);
  }
  return response.text();
}

function formatTable(rows: string[][]): string {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join(" | ")).join(os.EOL);
}

function writeLine(message: string): void {
  process.stdout.write(`${message}${os.EOL}`);
}

function writeJson(value: unknown): void {
  writeLine(JSON.stringify(value, null, 2));
}

function usageSummary(usage: ProviderUsage): string {
  if (!usage.isAvailable) {
    return usage.description;
  }
  const percent = usage.isQuotaBased ? 100 - usage.requestsPercentage : usage.requestsPercentage;
  return `${percent.toFixed(1)}% used`;
}

function parseConfigValue(raw: string): boolean | number | string {
  const normalized = raw.trim();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  if (normalized !== "" && !Number.isNaN(Number(normalized))) {
    return Number(normalized);
  }
  return raw;
}

async function renderStatus(showAll: boolean, asJson: boolean) {
  await ensureMonitor();
  const usage = (await trpc.usage.list.query()) as ProviderUsage[];
  const visible = showAll ? usage : usage.filter((entry) => entry.isAvailable || entry.authSource !== "System Default");
  if (asJson) {
    writeJson(visible);
    return;
  }
  writeLine(formatTable([["Provider", "Type", "Usage", "Description"], ...visible.map((entry) => [entry.providerName, entry.planType, usageSummary(entry), entry.description])]));
}

async function renderHistory(days: number, asJson: boolean) {
  await ensureMonitor();
  const rows = (await trpc.history.list.query({ limit: days * 50 })) as ProviderUsage[];
  if (asJson) {
    writeJson(rows);
    return;
  }
  writeLine(
    formatTable([
      ["Fetched", "Provider", "Usage", "Reset"],
      ...rows.slice(-Math.max(days * 10, 10)).map((entry) => [
        new Date(entry.fetchedAt).toLocaleString(),
        entry.providerName,
        usageSummary(entry),
        entry.nextResetTime ? new Date(entry.nextResetTime).toLocaleString() : "-",
      ]),
    ]),
  );
}

const program = new Command().name("act").description("AI Usage Tracker CLI").version("0.3.0");

program
  .command("status")
  .option("--all", "Show all providers")
  .option("--json", "Emit JSON")
  .action(async (options: StatusOptions) => {
    await renderStatus(Boolean(options.all), Boolean(options.json));
  });

program
  .command("history")
  .argument("[days]", "Number of days", "7")
  .option("--json", "Emit JSON")
  .action(async (days: string, options: FlagOptions) => {
    await renderHistory(Number(days), Boolean(options.json));
  });

program
  .command("list")
  .option("--json", "Emit JSON")
  .action(async (options: FlagOptions) => {
    await ensureMonitor();
    const config = (await trpc.config.list.query()) as ProviderConfig[];
    if (options.json) {
      writeJson(config);
      return;
    }
    writeLine(formatTable([["Provider", "Configured", "Auth Source"], ...config.map((entry) => [entry.providerId, entry.apiKey ? "yes" : "no", entry.authSource])]));
  });

program
  .command("check")
  .argument("[providerId]")
  .action(async (providerId?: string) => {
    await ensureMonitor();
    const rows = providerId
      ? ([await trpc.usage.byProvider.query({ providerId })].filter(Boolean) as ProviderUsage[])
      : ((await trpc.usage.list.query()) as ProviderUsage[]);
    writeJson(rows);
  });

program
  .command("export")
  .requiredOption("--format <format>", "csv or json")
  .requiredOption("--output <file>", "Output file")
  .option("--days <days>", "Number of days", "7")
  .action(async (options: ExportOptions) => {
    const payload = await restText(`/api/export?format=${options.format}&days=${options.days}`);
    await fs.writeFile(path.resolve(process.cwd(), options.output), payload, "utf8");
    writeLine(`Exported ${options.format} to ${options.output}`);
  });

program.command("scan").action(async () => {
  await ensureMonitor();
  const providers = (await trpc.actions.scanKeys.mutate()) as ProviderConfig[];
  writeLine(`Discovered ${providers.filter((provider) => provider.apiKey).length} configured providers.`);
});

program
  .command("set-key")
  .argument("<providerId>")
  .argument("<apiKey>")
  .action(async (providerId: string, apiKey: string) => {
    await ensureMonitor();
    const config = (await trpc.config.list.query()) as ProviderConfig[];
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
    await trpc.config.upsert.mutate(payload);
    writeLine(`Saved key for ${providerId}`);
  });

program
  .command("remove-key")
  .argument("<providerId>")
  .action(async (providerId: string) => {
    await ensureMonitor();
    await trpc.config.remove.mutate({ providerId });
    writeLine(`Removed ${providerId}`);
  });

program
  .command("config")
  .argument("[key]")
  .argument("[value]")
  .action(async (key?: string, value?: string) => {
    await ensureMonitor();
    if (!key) {
      writeJson(await trpc.preferences.get.query());
      return;
    }
    if (value === undefined) {
      const preferences = (await trpc.preferences.get.query()) as Record<string, unknown>;
      writeJson({ [key]: preferences[key] });
      return;
    }
    const payload = { [key]: parseConfigValue(String(value)) } as Record<string, boolean | number | string>;
    writeJson(await trpc.preferences.update.mutate(payload));
  });

program
  .command("monitor")
  .argument("<action>")
  .action(async (action: string) => {
    if (action === "start") {
      writeLine(await startMonitor());
      return;
    }
    if (action === "stop") {
      writeLine(await stopMonitor());
      return;
    }
    if (action === "restart") {
      await stopMonitor();
      writeLine(await startMonitor());
      return;
    }
    if (action === "info") {
      writeJson(await readMonitorInfo());
      return;
    }
    throw new Error(`Unknown monitor action: ${action}`);
  });

program.parseAsync(process.argv).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
