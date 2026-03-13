import type { ProviderConfig, ProviderUsageDetail } from "@act/core";
import {
  availableUsage,
  clamp,
  decodeJwtClaims,
  fetchText,
  loadCodexAuth,
  loadOpenAiSessionAuth,
  parseJson,
  readBoolean,
  readNumber,
  readString,
  readUnknownRecord,
  resolveResetAfterSeconds,
  resolveRuntime,
  unavailableUsage,
} from "./refresh-shared";

function resolveOpenAiAccountIdentity(root: Record<string, unknown>, accessToken: string, accountId?: string): string {
  const claims = decodeJwtClaims(accessToken);
  const candidates = [
    readString(root, "email"),
    readString(root, "upn"),
    readString(root, "preferred_username"),
    readString(root, "username"),
    readString(root, "login"),
    readString(root, "name"),
    readString(root, "https://api.openai.com/profile", "email"),
    readString(root, "https://api.openai.com/profile", "username"),
    claims.email,
    claims.username,
    accountId,
  ];
  return candidates.find(Boolean) ?? "";
}

function buildOpenAiDetails(root: Record<string, unknown>, timestamp: Date): ProviderUsageDetail[] {
  const details: ProviderUsageDetail[] = [];
  const primaryUsed = readNumber(root, "rate_limit", "primary_window", "used_percent");
  const primaryResetSeconds = readNumber(root, "rate_limit", "primary_window", "reset_after_seconds") ?? readNumber(root, "rate_limit", "primary_window", "reset_after");
  if (primaryUsed !== undefined) {
    details.push({
      name: "5-hour quota",
      used: `${Math.max(0, 100 - primaryUsed).toFixed(0)}% remaining (${primaryUsed.toFixed(0)}% used)`,
      description: primaryResetSeconds ? `Resets in ${Math.floor(primaryResetSeconds)}s` : "",
      nextResetTime: resolveResetAfterSeconds(timestamp, primaryResetSeconds),
      detailType: "quota-window",
      windowKind: "primary",
    });
  }
  const secondaryUsed = readNumber(root, "rate_limit", "secondary_window", "used_percent");
  const secondaryResetSeconds = readNumber(root, "rate_limit", "secondary_window", "reset_after_seconds") ?? readNumber(root, "rate_limit", "secondary_window", "reset_after");
  if (secondaryUsed !== undefined) {
    details.push({
      name: "Weekly quota",
      used: `${Math.max(0, 100 - secondaryUsed).toFixed(0)}% remaining (${secondaryUsed.toFixed(0)}% used)`,
      description: secondaryResetSeconds ? `Resets in ${Math.floor(secondaryResetSeconds)}s` : "",
      nextResetTime: resolveResetAfterSeconds(timestamp, secondaryResetSeconds),
      detailType: "quota-window",
      windowKind: "secondary",
    });
  }
  const credits = readNumber(root, "credits", "balance");
  const unlimited = readBoolean(root, "credits", "unlimited");
  if (credits !== undefined || unlimited !== undefined) {
    details.push({
      name: "Credits",
      used: unlimited ? "Unlimited" : (credits ?? 0).toFixed(2),
      detailType: "credit",
      windowKind: "none",
    });
  }
  return details;
}

function extractSparkWindow(root: Record<string, unknown>): { label: string | undefined; modelName: string | undefined; usedPercent: number | undefined; resetAfterSeconds: number | undefined } {
  const additionalRateLimits = root.additional_rate_limits;
  if (Array.isArray(additionalRateLimits)) {
    for (const item of additionalRateLimits) {
      const record = readUnknownRecord(item);
      if (!record) {continue;}
      const usedPercent = readNumber(record, "rate_limit", "primary_window", "used_percent");
      const resetAfterSeconds = readNumber(record, "rate_limit", "primary_window", "reset_after_seconds");
      if (usedPercent !== undefined || resetAfterSeconds !== undefined) {
        return {
          label: readString(record, "limit_name"),
          modelName: readString(record, "model_name") ?? readString(record, "model"),
          usedPercent,
          resetAfterSeconds,
        };
      }
    }
  }
  return {
    label: undefined,
    modelName: undefined,
    usedPercent: undefined,
    resetAfterSeconds: undefined,
  };
}

export async function refreshOpenAiUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  const apiKey = config.apiKey.trim();
  if (apiKey.startsWith("sk-")) {
    const validation = await fetchText(runtime, "https://api.openai.com/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (validation.ok) {
      return [availableUsage(config, timestamp, { providerName: "OpenAI", planType: "coding", isQuotaBased: true, usageUnit: "Status", description: "Connected (API Key)", rawJson: validation.text, httpStatus: validation.status, responseLatencyMs: validation.responseLatencyMs })];
    }
    return [unavailableUsage(config, timestamp, `Invalid Key (${validation.status})`, { providerName: "OpenAI", planType: "coding", isQuotaBased: true, rawJson: validation.text, httpStatus: validation.status, responseLatencyMs: validation.responseLatencyMs })];
  }

  const auth = apiKey ? { accessToken: apiKey, accountId: undefined } : await loadOpenAiSessionAuth();
  if (!auth?.accessToken) {
    return [unavailableUsage(config, timestamp, "OpenAI API key or OpenCode session not found.", { providerName: "OpenAI", planType: "coding", isQuotaBased: true })];
  }
  const headers: Record<string, string> = { Authorization: `Bearer ${auth.accessToken}` };
  if (auth.accountId) {headers["ChatGPT-Account-Id"] = auth.accountId;}
  const response = await fetchText(runtime, "https://chatgpt.com/backend-api/wham/usage", { headers });
  const parsed = parseJson<Record<string, unknown>>(response.text);
  if (!response.ok || !parsed) {
    return [unavailableUsage(config, timestamp, response.ok ? "Invalid session usage response" : `Session usage request failed (${response.status})`, { providerName: "OpenAI", planType: "coding", isQuotaBased: true, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];
  }
  const detailMessage = readString(parsed, "detail");
  if (detailMessage) {
    return [unavailableUsage(config, timestamp, detailMessage, { providerName: "OpenAI", planType: "coding", isQuotaBased: true, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];
  }
  const primaryUsed = readNumber(parsed, "rate_limit", "primary_window", "used_percent") ?? 0;
  const remaining = clamp(100 - primaryUsed, 0, 100);
  const nextResetTime = resolveResetAfterSeconds(
    timestamp,
    readNumber(parsed, "rate_limit", "primary_window", "reset_after_seconds") ??
      readNumber(parsed, "rate_limit", "primary_window", "reset_after") ??
      readNumber(parsed, "rate_limit", "secondary_window", "reset_after_seconds"),
  );
  return [
    availableUsage(config, timestamp, {
      providerName: "OpenAI",
      planType: "coding",
      isQuotaBased: true,
      requestsPercentage: remaining,
      requestsUsed: primaryUsed,
      requestsAvailable: 100,
      usageUnit: "Quota %",
      description: `${remaining.toFixed(0)}% remaining (${primaryUsed.toFixed(0)}% used) | Plan: ${readString(parsed, "plan_type") ?? decodeJwtClaims(auth.accessToken).planType ?? "chatgpt"}`,
      nextResetTime,
      details: buildOpenAiDetails(parsed, timestamp),
      accountName: resolveOpenAiAccountIdentity(parsed, auth.accessToken, auth.accountId),
      authSource: apiKey ? "Manual Session" : "OpenCode Session",
      rawJson: response.text,
      httpStatus: response.status,
      responseLatencyMs: response.responseLatencyMs,
    }),
  ];
}

export async function refreshCodexUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  const auth = (await loadCodexAuth()) ?? (config.apiKey ? { accessToken: config.apiKey, identity: undefined, accountId: undefined } : null);
  if (!auth?.accessToken) {
    return [unavailableUsage(config, timestamp, "Codex auth token not found (~/.codex/auth.json or CODEX_API_KEY)")];
  }
  const headers: Record<string, string> = { Authorization: `Bearer ${auth.accessToken}` };
  if (auth.accountId) {headers["ChatGPT-Account-Id"] = auth.accountId;}
  const response = await fetchText(runtime, "https://chatgpt.com/backend-api/wham/usage", { headers });
  const parsed = parseJson<Record<string, unknown>>(response.text);
  if (!response.ok || !parsed) {
    return [unavailableUsage(config, timestamp, response.ok ? "Invalid Codex usage response format" : `Codex request failed (${response.status})`, { rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];
  }
  const detailMessage = readString(parsed, "detail");
  if (detailMessage) {
    return [unavailableUsage(config, timestamp, detailMessage, { rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];
  }

  const claims = decodeJwtClaims(auth.accessToken);
  const primaryUsed = readNumber(parsed, "rate_limit", "primary_window", "used_percent") ?? 0;
  const primaryRemaining = clamp(100 - primaryUsed, 0, 100);
  const secondaryUsed = readNumber(parsed, "rate_limit", "secondary_window", "used_percent");
  const secondaryRemaining = secondaryUsed !== undefined ? clamp(100 - secondaryUsed, 0, 100) : undefined;
  const primaryResetSeconds = readNumber(parsed, "rate_limit", "primary_window", "reset_after_seconds");
  const secondaryResetSeconds = readNumber(parsed, "rate_limit", "secondary_window", "reset_after_seconds");
  const spark = extractSparkWindow(parsed);
  const nextResetTime = resolveResetAfterSeconds(timestamp, primaryResetSeconds ?? spark.resetAfterSeconds);
  const details: ProviderUsageDetail[] = [
    {
      name: readString(parsed, "model_name") ?? readString(parsed, "model") ?? "OpenAI (Codex)",
      used: `${primaryRemaining.toFixed(0)}% remaining (${primaryUsed.toFixed(0)}% used)`,
      description: "Model quota",
      detailType: "model",
      windowKind: "primary",
    },
    {
      name: "5-hour quota",
      used: `${primaryRemaining.toFixed(0)}% remaining (${primaryUsed.toFixed(0)}% used)`,
      description: primaryResetSeconds ? `Resets in ${Math.floor(primaryResetSeconds)}s` : "",
      nextResetTime,
      detailType: "quota-window",
      windowKind: "primary",
    },
  ];
  if (secondaryRemaining !== undefined) {
    details.push({
      name: "Weekly quota",
      used: `${secondaryRemaining.toFixed(0)}% remaining (${secondaryUsed!.toFixed(0)}% used)`,
      description: secondaryResetSeconds ? `Resets in ${Math.floor(secondaryResetSeconds)}s` : "",
      nextResetTime: resolveResetAfterSeconds(timestamp, secondaryResetSeconds),
      detailType: "quota-window",
      windowKind: "secondary",
    });
  }
  const creditsBalance = readNumber(parsed, "credits", "balance");
  const creditsUnlimited = readBoolean(parsed, "credits", "unlimited");
  if (creditsBalance !== undefined || creditsUnlimited !== undefined) {
    details.push({
      name: "Credits",
      used: creditsUnlimited ? "Unlimited" : (creditsBalance ?? 0).toFixed(2),
      detailType: "credit",
      windowKind: "none",
    });
  }

  const usages = [
    availableUsage(config, timestamp, {
      providerName: "OpenAI (Codex)",
      planType: "coding",
      isQuotaBased: true,
      requestsPercentage: primaryRemaining,
      requestsUsed: primaryUsed,
      requestsAvailable: 100,
      usageUnit: "Quota %",
      description: `${primaryRemaining.toFixed(0)}% remaining (${primaryUsed.toFixed(0)}% used) | Plan: ${readString(parsed, "plan_type") ?? claims.planType ?? "unknown"}`,
      nextResetTime,
      details,
      accountName: resolveOpenAiAccountIdentity(parsed, auth.accessToken, auth.accountId) || (auth.identity ?? ""),
      authSource: `Codex Native (${readString(parsed, "plan_type") ?? claims.planType ?? "unknown"})`,
      rawJson: response.text,
      httpStatus: response.status,
      responseLatencyMs: response.responseLatencyMs,
    }),
  ];

  if (spark.usedPercent !== undefined) {
    const sparkRemaining = clamp(100 - spark.usedPercent, 0, 100);
    usages.push(
      availableUsage(
        {
          ...config,
          providerId: "codex.spark",
        },
        timestamp,
        {
          providerName: spark.modelName ?? "OpenAI (GPT-5.3-Codex-Spark)",
          planType: "coding",
          isQuotaBased: true,
          requestsPercentage: sparkRemaining,
          requestsUsed: spark.usedPercent,
          requestsAvailable: 100,
          usageUnit: "Quota %",
          description: `${sparkRemaining.toFixed(0)}% remaining (${spark.usedPercent.toFixed(0)}% used) | Plan: ${readString(parsed, "plan_type") ?? claims.planType ?? "unknown"} (Spark)`,
          nextResetTime: resolveResetAfterSeconds(timestamp, spark.resetAfterSeconds),
          details: [
            {
              name: spark.modelName ?? "OpenAI (GPT-5.3-Codex-Spark)",
              used: `${sparkRemaining.toFixed(0)}% remaining (${spark.usedPercent.toFixed(0)}% used)`,
              description: "Model quota",
              detailType: "model",
              windowKind: "spark",
            },
          ],
          accountName: resolveOpenAiAccountIdentity(parsed, auth.accessToken, auth.accountId) || (auth.identity ?? ""),
          authSource: `Codex Native (${readString(parsed, "plan_type") ?? claims.planType ?? "unknown"})`,
          rawJson: response.text,
          httpStatus: response.status,
          responseLatencyMs: response.responseLatencyMs,
        },
      ),
    );
  }
  return usages;
}

function anthropicTierName(requestsLimit: number): string {
  if (requestsLimit <= 50) {return "Tier 1";}
  if (requestsLimit <= 1000) {return "Tier 2";}
  if (requestsLimit <= 2000) {return "Tier 3";}
  if (requestsLimit <= 4000) {return "Tier 4";}
  return "Custom";
}

export function refreshAnthropicUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (!config.apiKey.trim()) {
    return Promise.resolve([unavailableUsage(config, timestamp, "API Key missing", { providerName: "Anthropic", usageUnit: "Status", rawJson: "{\"source\":\"anthropic\",\"status\":\"api_key_missing\"}", httpStatus: 401 })]);
  }
  return Promise.resolve([availableUsage(config, timestamp, { providerName: "Anthropic", usageUnit: "Status", description: "Connected (Check Dashboard)", rawJson: "{\"source\":\"anthropic\",\"status\":\"connected_no_usage_endpoint\"}", httpStatus: 200 })]);
}

export async function refreshClaudeCodeUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (!config.apiKey.trim()) {
    return [unavailableUsage(config, timestamp, "No API key configured", { providerName: "Claude Code", usageUnit: "Status", rawJson: "{\"source\":\"claude-code\",\"status\":\"api_key_missing\"}", httpStatus: 401 })];
  }
  try {
    const apiResponse = await fetchText(runtime, "https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 1,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const requestsLimit = Number(apiResponse.headers.get("anthropic-ratelimit-requests-limit") ?? "0");
    const requestsRemaining = Number(apiResponse.headers.get("anthropic-ratelimit-requests-remaining") ?? "0");
    const inputLimit = Number(apiResponse.headers.get("anthropic-ratelimit-input-tokens-limit") ?? "0");
    const inputRemaining = Number(apiResponse.headers.get("anthropic-ratelimit-input-tokens-remaining") ?? "0");
    if (requestsLimit > 0) {
      const used = requestsLimit - requestsRemaining;
      const usagePercentage = clamp((used / requestsLimit) * 100, 0, 100);
      return [
        availableUsage(config, timestamp, {
          providerName: "Claude Code",
          requestsPercentage: usagePercentage,
          requestsUsed: used,
          requestsAvailable: requestsLimit,
          usageUnit: "RPM",
          description: `Tier: ${anthropicTierName(requestsLimit)} | Used: ${used}/${requestsLimit} RPM (${usagePercentage.toFixed(0)}%)`,
          details: [
            { name: "Rate Limit Tier", used: anthropicTierName(requestsLimit), detailType: "other", windowKind: "none" },
            { name: "Requests/min Limit", used: String(requestsLimit), detailType: "other", windowKind: "none" },
            { name: "Requests/min Remaining", used: String(requestsRemaining), detailType: "other", windowKind: "none" },
            { name: "Input Tokens/min Limit", used: String(inputLimit), detailType: "other", windowKind: "none" },
            { name: "Input Tokens/min Remaining", used: String(inputRemaining), detailType: "other", windowKind: "none" },
            { name: "Current RPM Usage", used: `${usagePercentage.toFixed(1)}%`, detailType: "other", windowKind: "none" },
          ],
          rawJson: apiResponse.text,
          httpStatus: apiResponse.status,
          responseLatencyMs: apiResponse.responseLatencyMs,
        }),
      ];
    }
  } catch {
    // fall through
  }
  try {
    const cli = await runtime.runCommand("claude", ["usage"], { timeoutMs: 5000 });
    if (cli.exitCode === 0) {
      const usageMatch = /Current Usage[:\s]+\$?([0-9.]+)/i.exec(cli.stdout);
      const budgetMatch = /Budget Limit[:\s]+\$?([0-9.]+)/i.exec(cli.stdout);
      const remainingMatch = /Remaining[:\s]+\$?([0-9.]+)/i.exec(cli.stdout);
      const currentUsage = usageMatch ? Number(usageMatch[1]) : 0;
      let budgetLimit = budgetMatch ? Number(budgetMatch[1]) : 0;
      if (!budgetLimit && remainingMatch) {budgetLimit = currentUsage + Number(remainingMatch[1]);}
      const usagePercentage = budgetLimit > 0 ? clamp((currentUsage / budgetLimit) * 100, 0, 100) : 0;
      return [availableUsage(config, timestamp, { providerName: "Claude Code", requestsPercentage: usagePercentage, requestsUsed: currentUsage, requestsAvailable: budgetLimit, usageUnit: "USD", description: budgetLimit > 0 ? `$${currentUsage.toFixed(2)} used of $${budgetLimit.toFixed(2)} limit` : `$${currentUsage.toFixed(2)} used`, rawJson: cli.stdout, httpStatus: 200 })];
    }
  } catch {
    // ignore
  }
  return [availableUsage(config, timestamp, { providerName: "Claude Code", usageUnit: "Status", description: "Connected (API key configured)", rawJson: "{\"source\":\"claude-code\",\"status\":\"connected_without_usage\"}", httpStatus: 200 })];
}
