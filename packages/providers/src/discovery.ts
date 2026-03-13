import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getAppPaths } from "@act/config";
import { PROVIDER_CATALOG } from "@act/core";
import type { ProviderConfig } from "@act/core";
import { normalizeProviderConfig } from "./base";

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

function parseJson<T>(value: string): T | null {
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function readUnknownRecord(node: unknown): Record<string, unknown> | null {
  return node && typeof node === "object" && !Array.isArray(node) ? (node as Record<string, unknown>) : null;
}

function readString(node: unknown, ...pathSegments: string[]): string | undefined {
  let current: unknown = node;
  for (const segment of pathSegments) {
    const record = readUnknownRecord(current);
    if (!record || !(segment in record)) {
      return undefined;
    }
    current = record[segment];
  }
  return typeof current === "string" && current.trim() !== "" ? current : undefined;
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
  if (upper === "CODEX_API_KEY") {
    return "codex";
  }
  return undefined;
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

function getStandardPaths() {
  const home = os.homedir();
  const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
  const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const xdgConfig = process.env.XDG_CONFIG_HOME ?? path.join(home, ".config");
  return { home, appData, localAppData, xdgConfig };
}

async function discoverKiloCodeTokens(discovered: Map<string, ProviderConfig>): Promise<void> {
  const { home } = getStandardPaths();
  const candidates = [path.join(home, ".kilocode", "secrets.json"), path.join(home, ".kilocode", "cli", "config.json")];
  for (const candidate of candidates) {
    const raw = await safeFile(candidate);
    if (!raw) {
      continue;
    }
    const parsed = parseJson<Record<string, unknown>>(raw);
    const kiloEntry = parsed ? readUnknownRecord(parsed["kilo code.kilo-code"]) : null;
    const rooJson = readString(kiloEntry, "roo_cline_config_api_config");
    const rooConfig = rooJson ? parseJson<Record<string, unknown>>(rooJson) : null;
    const configs = rooConfig ? readUnknownRecord(rooConfig.apiConfigs) : null;
    if (!configs) {
      continue;
    }

    for (const config of Object.values(configs)) {
      const record = readUnknownRecord(config);
      if (!record) {
        continue;
      }
      const mappings: Array<[string, string]> = [
        ["openAiApiKey", "openai"],
        ["geminiApiKey", "gemini"],
        ["openrouterApiKey", "openrouter"],
        ["mistralApiKey", "mistral"],
      ];
      for (const [key, providerId] of mappings) {
        const token = typeof record[key] === "string" ? (record[key]) : "";
        if (token) {
          maybePutDiscovered(discovered, providerId, token, `Config: ${candidate}`, "Discovered in Kilo Code");
        }
      }
    }
  }
}

async function discoverRooCodeTokens(discovered: Map<string, ProviderConfig>): Promise<void> {
  const { home, appData, xdgConfig } = getStandardPaths();
  const globalStorage =
    process.platform === "win32"
      ? path.join(appData, "Code", "User", "globalStorage", "roovetgit.roo-code")
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support", "Code", "User", "globalStorage", "roovetgit.roo-code")
        : path.join(xdgConfig, "Code", "User", "globalStorage", "roovetgit.roo-code");

  const jsonCandidates: string[] = [];
  try {
    const entries = await fs.readdir(globalStorage, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".json")) {
        jsonCandidates.push(path.join(globalStorage, entry.name));
      }
    }
  } catch {
    // ignore
  }
  jsonCandidates.push(path.join(home, ".roo", "secrets.json"));

  for (const candidate of jsonCandidates) {
    const raw = await safeFile(candidate);
    if (!raw) {
      continue;
    }
    const parsed = parseJson<Record<string, unknown>>(raw);
    const configs = parsed ? readUnknownRecord(parsed.apiConfigs) ?? readUnknownRecord(readUnknownRecord(parsed.roo)?.apiConfigs) : null;
    if (!configs) {
      continue;
    }

    for (const config of Object.values(configs)) {
      const record = readUnknownRecord(config);
      if (!record) {
        continue;
      }
      const mappings: Array<[string, string]> = [
        ["openAiApiKey", "openai"],
        ["geminiApiKey", "gemini"],
        ["openrouterApiKey", "openrouter"],
        ["mistralApiKey", "mistral"],
      ];
      for (const [key, providerId] of mappings) {
        const token = typeof record[key] === "string" ? (record[key]) : "";
        if (token) {
          maybePutDiscovered(discovered, providerId, token, `Config: ${candidate}`, "Discovered in Roo Code");
        }
      }
    }
  }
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

  const paths = getStandardPaths();
  const candidates = [
    { providerId: "openai", filePath: path.join(paths.home, ".local", "share", "opencode", "auth.json"), reader: "opencode" },
    { providerId: "openai", filePath: path.join(paths.home, ".config", "opencode", "auth.json"), reader: "opencode" },
    { providerId: "openai", filePath: path.join(paths.home, ".opencode", "auth.json"), reader: "opencode" },
    { providerId: "openai", filePath: path.join(paths.appData, "opencode", "auth.json"), reader: "opencode" },
    { providerId: "openai", filePath: path.join(paths.localAppData, "opencode", "auth.json"), reader: "opencode" },
    { providerId: "codex", filePath: path.join(paths.home, ".codex", "auth.json"), reader: "codex" },
    { providerId: "codex", filePath: path.join(paths.appData, "codex", "auth.json"), reader: "codex" },
    { providerId: "claude-code", filePath: path.join(paths.home, ".claude", ".credentials.json"), reader: "claude" },
    { providerId: "github-copilot", filePath: path.join(getAppPaths().dataDir, "providers.json"), reader: "providers-json" },
    { providerId: "opencode", filePath: path.join(paths.home, ".kilocode", "secrets.json"), reader: "generic" },
    { providerId: "opencode", filePath: path.join(paths.home, ".kilocode", "cli", "config.json"), reader: "generic" },
    { providerId: "opencode", filePath: path.join(paths.home, ".roo", "secrets.json"), reader: "generic" },
  ] as const;

  for (const candidate of candidates) {
    const raw = await safeFile(candidate.filePath);
    if (!raw) {
      continue;
    }
    const parsed = parseJson<Record<string, unknown>>(raw);
    if (!parsed) {
      continue;
    }

    if (candidate.reader === "opencode") {
      const token = readString(parsed, "openai", "access") ?? "";
      if (token) {
        maybePutDiscovered(discovered, candidate.providerId, token, `Config: ${candidate.filePath}`, "Discovered in OpenCode auth");
      }
      continue;
    }

    if (candidate.reader === "codex") {
      const token = readString(parsed, "tokens", "access_token") ?? readString(parsed, "openai", "access") ?? "";
      if (token) {
        maybePutDiscovered(discovered, candidate.providerId, token, `Config: ${candidate.filePath}`, "Discovered in Codex auth");
      }
      continue;
    }

    if (candidate.reader === "claude") {
      const token = readString(parsed, "claudeAiOauth", "accessToken") ?? "";
      if (token) {
        maybePutDiscovered(discovered, candidate.providerId, token, "Claude Code: ~/.claude/.credentials.json", "Discovered in Claude Code credentials");
      }
      continue;
    }

    if (candidate.reader === "providers-json") {
      for (const [providerId, tokenValue] of Object.entries(parsed)) {
        if (typeof tokenValue === "string") {
          maybePutDiscovered(discovered, providerId, tokenValue, `Config: ${candidate.filePath}`, "Discovered in providers.json");
        }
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
  }

  await discoverKiloCodeTokens(discovered);
  await discoverRooCodeTokens(discovered);

  return Array.from(discovered.values());
}
