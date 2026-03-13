import path from "node:path";
import type { ProviderConfig, ProviderUsageDetail, WindowKind } from "@act/core";
import { slugify } from "./base";
import {
  availableUsage,
  clamp,
  fetchText,
  parseJson,
  readNumber,
  readString,
  readUnknownRecord,
  requestLocalAntigravity,
  resolveRuntime,
  safeFile,
  toIsoOrNull,
  unavailableUsage,
} from "./refresh-shared";

export async function refreshGithubCopilotUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  const token = config.apiKey.trim();
  if (!token) {
    return [unavailableUsage(config, timestamp, "Not authenticated. Please login in Settings.", { providerName: "GitHub Copilot", planType: "coding", isQuotaBased: true, httpStatus: 401 })];
  }

  const userResponse = await fetchText(runtime, "https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": "AIUsageTracker/1.0",
    },
  });
  if (userResponse.status === 401) {
    return [unavailableUsage(config, timestamp, "Authentication failed (401). Please re-login.", { providerName: "GitHub Copilot", planType: "coding", isQuotaBased: true, rawJson: userResponse.text, httpStatus: userResponse.status, responseLatencyMs: userResponse.responseLatencyMs })];
  }

  let username = "";
  if (userResponse.ok) {
    const userParsed = parseJson<Record<string, unknown>>(userResponse.text);
    username = readString(userParsed, "login") ?? "";
  }

  let planName = "";
  const tokenResponse = await fetchText(runtime, "https://api.github.com/copilot_internal/v2/token", {
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": "AIUsageTracker/1.0",
    },
  }).catch(() => null);
  if (tokenResponse?.ok) {
    const parsed = parseJson<Record<string, unknown>>(tokenResponse.text);
    const sku = readString(parsed, "sku") ?? "";
    planName =
      sku === "copilot_individual" ? "Copilot Individual" :
      sku === "copilot_business" ? "Copilot Business" :
      sku === "copilot_enterprise" ? "Copilot Enterprise" :
      sku === "copilot_free" ? "Copilot Free" :
      sku;
  }

  let percentage = 0;
  let costUsed = 0;
  let costLimit = 0;
  let nextResetTime: string | null = null;
  const details: ProviderUsageDetail[] = [];
  const quotaResponse = await fetchText(runtime, "https://api.github.com/copilot_internal/user", {
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/json",
      "Editor-Version": "vscode/1.96.2",
      "X-Github-Api-Version": "2025-04-01",
      "User-Agent": "AIUsageTracker/1.0",
    },
  }).catch(() => null);
  if (quotaResponse?.ok) {
    const parsed = parseJson<Record<string, unknown>>(quotaResponse.text);
    const quotaPlan = readString(parsed, "copilot_plan");
    if (quotaPlan) {
      planName =
        quotaPlan === "copilot_individual" ? "Copilot Individual" :
        quotaPlan === "copilot_business" ? "Copilot Business" :
        quotaPlan === "copilot_enterprise" ? "Copilot Enterprise" :
        quotaPlan === "copilot_free" ? "Copilot Free" :
        quotaPlan;
    }
    nextResetTime = toIsoOrNull(readString(parsed, "quota_reset_date"));
    const snapshots = readUnknownRecord(parsed?.quota_snapshots);
    if (snapshots) {
      for (const [name, value] of Object.entries(snapshots)) {
        const record = readUnknownRecord(value);
        if (!record) {continue;}
        const entitlement = readNumber(record, "entitlement");
        const remaining = readNumber(record, "remaining");
        if (!entitlement || remaining === undefined || entitlement <= 0) {continue;}
        const normalizedRemaining = clamp(remaining, 0, entitlement);
        const used = entitlement - normalizedRemaining;
        const usedPct = clamp((used / entitlement) * 100, 0, 100);
        const windowKind: WindowKind = name.includes("spark") ? "spark" : name === "premium_interactions" ? "secondary" : "primary";
        details.push({
          name: name === "premium_interactions" ? "Premium Interactions" : `${name.replaceAll("_", " ")} quota`,
          used: `${usedPct.toFixed(1)}% used`,
          description: `${normalizedRemaining.toFixed(0)}/${entitlement.toFixed(0)} remaining`,
          detailType: "quota-window",
          windowKind,
        });
        if (name === "premium_interactions") {
          costLimit = entitlement;
          costUsed = used;
          percentage = clamp((normalizedRemaining / entitlement) * 100, 0, 100);
        }
      }
    }
  }

  return [
    availableUsage(config, timestamp, {
      providerName: "GitHub Copilot",
      planType: "coding",
      isQuotaBased: true,
      displayAsFraction: costLimit > 0,
      requestsPercentage: percentage,
      requestsUsed: costUsed,
      requestsAvailable: costLimit,
      usageUnit: "Requests",
      description: costLimit > 0 ? `Premium Requests: ${(costLimit - costUsed).toFixed(0)}/${costLimit.toFixed(0)} Remaining${planName ? ` (${planName})` : ""}` : `Authenticated${username ? ` as ${username}` : ""}${planName ? ` (${planName})` : ""}`,
      accountName: username,
      authSource: planName || "Unknown",
      nextResetTime,
      details,
      rawJson: quotaResponse?.text ?? userResponse.text,
      httpStatus: quotaResponse?.status ?? userResponse.status,
      responseLatencyMs: quotaResponse?.responseLatencyMs ?? userResponse.responseLatencyMs,
    }),
  ];
}

async function loadGeminiAccounts(): Promise<Array<{ email: string; refreshToken: string; projectId: string }>> {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  const appData = process.env.APPDATA ?? "";
  const candidates = [
    path.join(home, ".config", "opencode", "antigravity-accounts.json"),
    path.join(appData, "opencode", "antigravity-accounts.json"),
  ];
  for (const candidate of candidates) {
    const raw = await safeFile(candidate);
    if (!raw) {continue;}
    const parsed = parseJson<Record<string, unknown>>(raw);
    const accounts = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
    const mapped = accounts
      .map((entry) => {
        const record = readUnknownRecord(entry);
        return record
          ? {
              email: readString(record, "email") ?? "",
              refreshToken: readString(record, "refreshToken") ?? "",
              projectId: readString(record, "projectId") ?? "",
            }
          : null;
      })
      .filter((entry): entry is { email: string; refreshToken: string; projectId: string } => Boolean(entry?.email && entry.refreshToken && entry.projectId));
    if (mapped.length > 0) {return mapped;}
  }
  return [];
}

export async function refreshGeminiUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  const accounts = await loadGeminiAccounts();
  if (accounts.length === 0) {
    if (config.apiKey.trim()) {
      return [availableUsage(config, timestamp, { providerName: "Gemini CLI", planType: "coding", isQuotaBased: true, usageUnit: "Status", description: "API key configured, native quota source not found" })];
    }
    return [unavailableUsage(config, timestamp, "No Gemini accounts found", { providerName: "Gemini CLI", planType: "coding", isQuotaBased: true })];
  }

  const results = [];
  for (const account of accounts) {
    try {
      const tokenResponse = await fetchText(runtime, "https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
          client_secret: "",
          refresh_token: account.refreshToken,
          grant_type: "refresh_token",
        }),
      });
      if (!tokenResponse.ok) {
        results.push(unavailableUsage(config, timestamp, `Error: token refresh failed (${tokenResponse.status})`, { providerName: "Gemini CLI", planType: "coding", isQuotaBased: true, accountName: account.email, rawJson: tokenResponse.text, httpStatus: tokenResponse.status, responseLatencyMs: tokenResponse.responseLatencyMs }));
        continue;
      }
      const tokenParsed = parseJson<Record<string, unknown>>(tokenResponse.text);
      const accessToken = readString(tokenParsed, "access_token");
      if (!accessToken) {
        results.push(unavailableUsage(config, timestamp, "Error: access token missing", { providerName: "Gemini CLI", planType: "coding", isQuotaBased: true, accountName: account.email, rawJson: tokenResponse.text, httpStatus: tokenResponse.status, responseLatencyMs: tokenResponse.responseLatencyMs }));
        continue;
      }
      const quotaResponse = await fetchText(runtime, "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ project: account.projectId }),
      });
      if (!quotaResponse.ok) {
        results.push(unavailableUsage(config, timestamp, `Error: quota request failed (${quotaResponse.status})`, { providerName: "Gemini CLI", planType: "coding", isQuotaBased: true, accountName: account.email, rawJson: quotaResponse.text, httpStatus: quotaResponse.status, responseLatencyMs: quotaResponse.responseLatencyMs }));
        continue;
      }
      const quotaParsed = parseJson<Record<string, unknown>>(quotaResponse.text);
      const buckets = Array.isArray(quotaParsed?.buckets) ? quotaParsed.buckets : [];
      const details: ProviderUsageDetail[] = [];
      let remainingFraction = 1;
      let nextResetTime: string | null = null;
      for (const bucketEntry of buckets) {
        const bucket = readUnknownRecord(bucketEntry);
        if (!bucket) {continue;}
        const bucketRemaining = readNumber(bucket, "remainingFraction") ?? 1;
        remainingFraction = Math.min(remainingFraction, bucketRemaining);
        const quotaId = readString(bucket, "quotaId") ?? "Quota Bucket";
        const reset = toIsoOrNull(readString(bucket, "resetTime"));
        if (reset && (!nextResetTime || new Date(reset).getTime() < new Date(nextResetTime).getTime())) {
          nextResetTime = reset;
        }
        details.push({
          name: quotaId.replace(/([a-z])([A-Z])/g, "$1 $2"),
          used: `${(bucketRemaining * 100).toFixed(1)}%`,
          description: `${(bucketRemaining * 100).toFixed(1)}% remaining${reset ? ` (Resets: ${new Date(reset).toLocaleString()})` : ""}`,
          nextResetTime: reset,
          detailType: "quota-window",
          windowKind: "primary",
        });
      }
      const remainingPercent = clamp(remainingFraction * 100, 0, 100);
      results.push(availableUsage(config, timestamp, { providerName: "Gemini CLI", planType: "coding", isQuotaBased: true, requestsPercentage: remainingPercent, requestsUsed: 100 - remainingPercent, requestsAvailable: 100, usageUnit: "Quota %", description: `${remainingPercent.toFixed(1)}% Remaining${nextResetTime ? ` (Resets: ${new Date(nextResetTime).toLocaleString()})` : ""}`, nextResetTime, details, accountName: account.email, rawJson: quotaResponse.text, httpStatus: quotaResponse.status, responseLatencyMs: quotaResponse.responseLatencyMs }));
    } catch (error) {
      results.push(unavailableUsage(config, timestamp, error instanceof Error ? `Error: ${error.message}` : "Error: Gemini request failed", { providerName: "Gemini CLI", planType: "coding", isQuotaBased: true, accountName: account.email }));
    }
  }
  return results;
}

export async function refreshAntigravityUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (process.platform !== "win32") {
    return [availableUsage(config, timestamp, { providerName: "Antigravity", planType: "coding", isQuotaBased: true, description: "Application not running" })];
  }

  let processRows: Array<{ ProcessId: number; CommandLine: string }> = [];
  try {
    const processes = await runtime.runCommand(
      "powershell",
      ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'language_server*' -and $_.CommandLine -match 'antigravity' } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"],
      { timeoutMs: 5000 },
    );
    const parsed = parseJson<unknown>(processes.stdout.trim());
    if (Array.isArray(parsed)) {
      processRows = parsed.filter((entry): entry is { ProcessId: number; CommandLine: string } => Boolean(readNumber(entry, "ProcessId") && readString(entry, "CommandLine")));
    } else if (parsed && typeof parsed === "object") {
      const row = parsed as { ProcessId?: number; CommandLine?: string };
      if (row.ProcessId && row.CommandLine) {processRows = [{ ProcessId: row.ProcessId, CommandLine: row.CommandLine }];}
    }
  } catch {
    // ignore
  }

  if (processRows.length === 0) {
    return [availableUsage(config, timestamp, { providerName: "Antigravity", planType: "coding", isQuotaBased: true, description: "Application not running" })];
  }

  let netstatOutput = "";
  try {
    netstatOutput = (await runtime.runCommand("netstat", ["-ano"], { timeoutMs: 5000 })).stdout;
  } catch {
    // ignore
  }

  const results = [];
  for (const row of processRows) {
    const tokenMatch = /--csrf[_-]token(?:=|\s+)([a-zA-Z0-9-]+)/i.exec(row.CommandLine);
    const portMatch = /--extension_server_port(?:=|\s+)(\d+)/i.exec(row.CommandLine);
    const csrfToken = tokenMatch?.[1];
    if (!csrfToken) {continue;}
    const candidatePorts = new Set<number>();
    if (portMatch?.[1]) {candidatePorts.add(Number(portMatch[1]));}
    for (const match of netstatOutput.matchAll(new RegExp(`\\s+TCP\\s+(?:127\\.0\\.0\\.1|\\[::1\\]):(\\d+)\\s+.*LISTENING\\s+${row.ProcessId}\\b`, "g"))) {
      candidatePorts.add(Number(match[1]));
    }
    for (const port of candidatePorts) {
      try {
        const local = await requestLocalAntigravity(port, csrfToken);
        if (local.status < 200 || local.status >= 300) {continue;}
        const parsed = parseJson<Record<string, unknown>>(local.body);
        const userStatus = parsed ? readUnknownRecord(parsed.userStatus) : null;
        const cascade = userStatus ? readUnknownRecord(userStatus.cascadeModelConfigData) : null;
        const modelConfigsRaw = Array.isArray(cascade?.clientModelConfigs) ? cascade.clientModelConfigs : [];
        const email = readString(userStatus, "email") ?? "";
        const details: ProviderUsageDetail[] = [];
        let minRemaining = 100;
        let totalAvailable = 0;
        let totalUsed = 0;
        let hasRawNumbers = false;
        for (const entry of modelConfigsRaw) {
          const model = readUnknownRecord(entry);
          const quota = model ? readUnknownRecord(model.quotaInfo) : null;
          const label = model ? readString(model, "label") : undefined;
          if (!label || !quota) {continue;}
          const remainingFraction = readNumber(quota, "remainingFraction");
          const totalRequests = readNumber(quota, "totalRequests");
          const usedRequests = readNumber(quota, "usedRequests") ?? 0;
          const reset = toIsoOrNull(readString(quota, "resetTime"));
          let remainingPercent = remainingFraction !== undefined ? clamp(remainingFraction * 100, 0, 100) : undefined;
          if (remainingPercent === undefined && totalRequests && totalRequests > 0) {
            remainingPercent = clamp(((totalRequests - usedRequests) / totalRequests) * 100, 0, 100);
          }
          if (remainingPercent === undefined) {continue;}
          minRemaining = Math.min(minRemaining, remainingPercent);
          if (totalRequests && totalRequests > 0) {
            totalAvailable += totalRequests;
            totalUsed += usedRequests;
            hasRawNumbers = true;
          }
          details.push({ name: label, modelName: label, groupName: "Models", used: `${remainingPercent.toFixed(0)}%`, description: reset ? ` (Resets: ${new Date(reset).toLocaleString()})` : "", nextResetTime: reset, detailType: "model", windowKind: "primary" });
          results.push(availableUsage({ ...config, providerId: `antigravity.${slugify(label)}` }, timestamp, { providerName: `Antigravity ${label}`, planType: "coding", isQuotaBased: true, requestsPercentage: remainingPercent, requestsUsed: totalRequests && totalRequests > 0 ? usedRequests : 100 - remainingPercent, requestsAvailable: totalRequests && totalRequests > 0 ? totalRequests : 100, usageUnit: totalRequests && totalRequests > 0 ? "Tokens" : "Quota %", displayAsFraction: Boolean(totalRequests && totalRequests > 0), description: `${remainingPercent.toFixed(0)}% Remaining`, nextResetTime: reset, accountName: email, authSource: "antigravity", rawJson: local.body, httpStatus: local.status }));
        }
        results.unshift(availableUsage(config, timestamp, { providerName: "Antigravity", planType: "coding", isQuotaBased: true, requestsPercentage: minRemaining === 100 ? 0 : minRemaining, requestsUsed: hasRawNumbers ? totalUsed : 100 - (minRemaining === 100 ? 0 : minRemaining), requestsAvailable: hasRawNumbers ? totalAvailable : 100, usageUnit: hasRawNumbers ? "Tokens" : "Quota %", displayAsFraction: hasRawNumbers, description: `${minRemaining === 100 ? 0 : minRemaining}% Remaining`, details, accountName: email, nextResetTime: details.map((detail) => detail.nextResetTime).filter(Boolean).sort()[0] ?? null, rawJson: local.body, httpStatus: local.status }));
        return results;
      } catch {
        // try next port
      }
    }
  }
  return [availableUsage(config, timestamp, { providerName: "Antigravity", planType: "coding", isQuotaBased: true, description: "Antigravity running, waiting for language server" })];
}
