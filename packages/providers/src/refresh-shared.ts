import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { formatISO } from "date-fns";
import { findProviderDefinition, getProviderName } from "@act/core";
import type { ProviderConfig, ProviderUsage } from "@act/core";
import type { ProviderRuntime } from "./base";
import { maskConfigKey } from "./base";

export interface RuntimeContext {
  fetchImpl: typeof fetch;
  now: () => Date;
  runCommand: (command: string, args?: string[], options?: { timeoutMs?: number }) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

export interface FetchResult {
  ok: boolean;
  status: number;
  text: string;
  responseLatencyMs: number;
  headers: Headers;
}

export interface OpenAiAuthData {
  accessToken: string;
  accountId: string | undefined;
}

export interface CodexAuthData {
  accessToken: string;
  accountId: string | undefined;
  identity: string | undefined;
}

export interface JwtClaims {
  email: string | undefined;
  username: string | undefined;
  planType: string | undefined;
}

const defaultRuntime: RuntimeContext = {
  fetchImpl: globalThis.fetch,
  now: () => new Date(),
  runCommand: async (command, args = [], options) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        shell: false,
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timeoutMs = options?.timeoutMs ?? 5000;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        child.kill();
        reject(new Error(`Command timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer | string) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer | string) => {
        stderr += chunk.toString();
      });
      child.on("error", (error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (exitCode) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({
          stdout,
          stderr,
          exitCode: exitCode ?? 0,
        });
      });
    }),
};

export function resolveRuntime(runtime?: ProviderRuntime): RuntimeContext {
  return {
    fetchImpl: runtime?.fetchImpl ?? defaultRuntime.fetchImpl,
    now: runtime?.now ?? defaultRuntime.now,
    runCommand: runtime?.runCommand ?? defaultRuntime.runCommand,
  };
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function parseJson<T>(value: string): T | null {
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

export function readUnknownRecord(node: unknown): Record<string, unknown> | null {
  return node && typeof node === "object" && !Array.isArray(node) ? (node as Record<string, unknown>) : null;
}

export function readString(node: unknown, ...pathSegments: string[]): string | undefined {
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

export function readNumber(node: unknown, ...pathSegments: string[]): number | undefined {
  let current: unknown = node;
  for (const segment of pathSegments) {
    const record = readUnknownRecord(current);
    if (!record || !(segment in record)) {
      return undefined;
    }
    current = record[segment];
  }
  if (typeof current === "number" && Number.isFinite(current)) {
    return current;
  }
  if (typeof current === "string" && current.trim() !== "") {
    const parsed = Number(current);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function readBoolean(node: unknown, ...pathSegments: string[]): boolean | undefined {
  let current: unknown = node;
  for (const segment of pathSegments) {
    const record = readUnknownRecord(current);
    if (!record || !(segment in record)) {
      return undefined;
    }
    current = record[segment];
  }
  return typeof current === "boolean" ? current : undefined;
}

export function isEmailLike(value?: string): boolean {
  return Boolean(value && value.includes("@"));
}

export function decodeJwtClaims(token: string): JwtClaims {
  const parts = token.split(".");
  if (parts.length < 2) {
    return { email: undefined, username: undefined, planType: undefined };
  }

  try {
    const normalized = parts[1]!.replaceAll("-", "+").replaceAll("_", "/").padEnd(parts[1]!.length + ((4 - (parts[1]!.length % 4)) % 4), "=");
    const payload = JSON.parse(Buffer.from(normalized, "base64").toString("utf8")) as Record<string, unknown>;
    const profile = readUnknownRecord(payload["https://api.openai.com/profile"]);
    const auth = readUnknownRecord(payload["https://api.openai.com/auth"]);
    const email =
      [readString(payload, "email"), readString(payload, "upn"), readString(payload, "preferred_username"), readString(profile, "email"), readString(profile, "username"), readString(profile, "name")].find(isEmailLike) ??
      undefined;
    const username = [readString(payload, "preferred_username"), readString(payload, "username"), readString(payload, "login"), readString(payload, "name"), readString(payload, "sub")].find(Boolean);
    const planType = readString(auth, "chatgpt_plan_type") ?? readString(auth, "plan_type") ?? readString(payload, "plan_type");
    return { email, username, planType };
  } catch {
    return { email: undefined, username: undefined, planType: undefined };
  }
}

export async function fetchText(runtime: RuntimeContext, url: string, init?: RequestInit): Promise<FetchResult> {
  const startedAt = performance.now();
  const response = await runtime.fetchImpl(url, init);
  const text = await response.text();
  return {
    ok: response.ok,
    status: response.status,
    text,
    responseLatencyMs: Number((performance.now() - startedAt).toFixed(1)),
    headers: response.headers,
  };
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

export function baseUsage(config: ProviderConfig, timestamp: Date, overrides: Partial<ProviderUsage>): ProviderUsage {
  const definition = findProviderDefinition(config.providerId);
  return {
    providerId: config.providerId,
    providerName: getProviderName(config.providerId),
    requestsUsed: 0,
    requestsAvailable: 0,
    requestsPercentage: 0,
    planType: config.planType,
    usageUnit: pickUsageUnit(config.providerId),
    isQuotaBased: definition?.isQuotaBased ?? config.type === "quota-based",
    displayAsFraction: false,
    isAvailable: false,
    description: "Unavailable",
    authSource: config.authSource,
    details: [],
    accountName: "",
    configKey: config.apiKey ? maskConfigKey(config.apiKey) : "",
    fetchedAt: formatISO(timestamp),
    responseLatencyMs: 0,
    httpStatus: 503,
    ...overrides,
  };
}

export function unavailableUsage(config: ProviderConfig, timestamp: Date, description: string, overrides?: Partial<ProviderUsage>): ProviderUsage {
  return baseUsage(config, timestamp, {
    isAvailable: false,
    description,
    httpStatus: overrides?.httpStatus ?? 503,
    responseLatencyMs: overrides?.responseLatencyMs ?? 0,
    ...(overrides?.rawJson !== undefined ? { rawJson: overrides.rawJson } : {}),
    ...overrides,
  });
}

export function availableUsage(config: ProviderConfig, timestamp: Date, overrides: Partial<ProviderUsage>): ProviderUsage {
  return baseUsage(config, timestamp, {
    isAvailable: true,
    httpStatus: 200,
    responseLatencyMs: 0,
    ...overrides,
  });
}

export function toIsoOrNull(value?: string | number | Date | null): string | null {
  if (!value) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function resolveResetAfterSeconds(now: Date, seconds?: number): string | null {
  return seconds && seconds > 0 ? new Date(now.getTime() + seconds * 1000).toISOString() : null;
}

export async function safeFile(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function getStandardPaths() {
  const home = os.homedir();
  const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
  const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  return { home, appData, localAppData };
}

export async function loadOpenAiSessionAuth(): Promise<OpenAiAuthData | null> {
  const { home, appData, localAppData } = getStandardPaths();
  const candidates = [
    path.join(home, ".local", "share", "opencode", "auth.json"),
    path.join(home, ".config", "opencode", "auth.json"),
    path.join(home, ".opencode", "auth.json"),
    path.join(appData, "opencode", "auth.json"),
    path.join(localAppData, "opencode", "auth.json"),
  ];
  for (const candidate of candidates) {
    const raw = await safeFile(candidate);
    if (!raw) {
      continue;
    }
    const parsed = parseJson<Record<string, unknown>>(raw);
    const accessToken = parsed ? readString(parsed, "openai", "access") : undefined;
    if (accessToken) {
      return {
        accessToken,
        accountId: readString(parsed, "openai", "accountId"),
      };
    }
  }
  return null;
}

export async function loadCodexAuth(): Promise<CodexAuthData | null> {
  const { home, appData, localAppData } = getStandardPaths();
  const candidates = [
    path.join(home, ".codex", "auth.json"),
    path.join(appData, "codex", "auth.json"),
    path.join(home, ".local", "share", "opencode", "auth.json"),
    path.join(home, ".opencode", "auth.json"),
    path.join(appData, "opencode", "auth.json"),
    path.join(localAppData, "opencode", "auth.json"),
  ];
  for (const candidate of candidates) {
    const raw = await safeFile(candidate);
    if (!raw) {
      continue;
    }
    const parsed = parseJson<Record<string, unknown>>(raw);
    if (!parsed) {
      continue;
    }
    const accessToken = readString(parsed, "tokens", "access_token") ?? readString(parsed, "openai", "access");
    if (!accessToken) {
      continue;
    }
    const idToken = readString(parsed, "tokens", "id_token") ?? readString(parsed, "openai", "id_token");
    const claims = decodeJwtClaims(idToken ?? accessToken);
    return {
      accessToken,
      accountId: readString(parsed, "tokens", "account_id") ?? readString(parsed, "openai", "accountId") ?? readString(parsed, "openai", "account_id"),
      identity: claims.email ?? claims.username,
    };
  }
  return null;
}

export async function commandExists(runtime: RuntimeContext, command: string): Promise<boolean> {
  try {
    const result = await runtime.runCommand(process.platform === "win32" ? "where" : "which", [command], { timeoutMs: 2000 });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

export async function requestLocalAntigravity(port: number, csrfToken: string): Promise<{ status: number; body: string }> {
  const body = JSON.stringify({
    metadata: {
      ideName: "antigravity",
      extensionName: "antigravity",
      ideVersion: "unknown",
      locale: "en",
    },
  });
  const requestVia = (module: typeof http | typeof https) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = module.request(
        {
          host: "127.0.0.1",
          port,
          path: "/exa.language_server_pb.LanguageServerService/GetUserStatus",
          method: "POST",
          rejectUnauthorized: false,
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
            "X-Codeium-Csrf-Token": csrfToken,
            "Connect-Protocol-Version": "1",
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () => {
            resolve({ status: res.statusCode ?? 200, body: text });
          });
        },
      );
      req.on("error", reject);
      req.write(body);
      req.end();
    });

  try {
    return await requestVia(https);
  } catch {
    return requestVia(http);
  }
}
