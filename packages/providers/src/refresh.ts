import { findProviderDefinition } from "@act/core";
import type { ProviderConfig, ProviderUsage, ProviderUsageDetail } from "@act/core";
import { buildUsageSnapshot, type ProviderRuntime } from "./base";
import { refreshAnthropicUsage, refreshClaudeCodeUsage, refreshCodexUsage, refreshOpenAiUsage } from "./refresh-openai-core";
import { refreshAntigravityUsage, refreshGeminiUsage, refreshGithubCopilotUsage } from "./refresh-integrations";
import {
  availableUsage,
  clamp,
  commandExists,
  fetchText,
  parseJson,
  readBoolean,
  readNumber,
  readString,
  readUnknownRecord,
  resolveRuntime,
  toIsoOrNull,
  unavailableUsage,
} from "./refresh-shared";

async function refreshDeepSeekUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (!config.apiKey.trim()) {return [unavailableUsage(config, timestamp, "API Key missing", { providerName: "DeepSeek", httpStatus: 401 })];}
  const response = await fetchText(runtime, "https://api.deepseek.com/user/balance", { headers: { Authorization: `Bearer ${config.apiKey}`, Accept: "application/json" } });
  if (!response.ok) {return [availableUsage(config, timestamp, { providerName: "DeepSeek", description: `API Error (${response.status})`, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  const parsed = parseJson<Record<string, unknown>>(response.text);
  const balanceInfos = Array.isArray(parsed?.balance_infos) ? parsed.balance_infos : [];
  const details: ProviderUsageDetail[] = [];
  let mainDescription = "No balance found";
  for (const entry of balanceInfos) {
    const record = readUnknownRecord(entry);
    if (!record) {continue;}
    const currency = readString(record, "currency") ?? "USD";
    const totalBalance = readNumber(record, "total_balance") ?? 0;
    const grantedBalance = readNumber(record, "granted_balance") ?? 0;
    const toppedUpBalance = readNumber(record, "topped_up_balance") ?? 0;
    const symbol = currency === "CNY" ? "¥" : "$";
    details.push({ name: `Balance (${currency})`, used: `${symbol}${totalBalance.toFixed(2)}`, description: `${symbol}${toppedUpBalance.toFixed(2)} topped-up, ${symbol}${grantedBalance.toFixed(2)} granted`, detailType: "credit", windowKind: "none" as const });
    if (mainDescription === "No balance found") {mainDescription = `Balance: ${symbol}${totalBalance.toFixed(2)}`;}
  }
  return [availableUsage(config, timestamp, { providerName: "DeepSeek", usageUnit: "Currency", description: mainDescription, details, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];
}

async function refreshOpenRouterUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (!config.apiKey.trim()) {return [unavailableUsage(config, timestamp, "API Key missing - please configure OPENROUTER_API_KEY", { providerName: "OpenRouter", httpStatus: 401 })];}
  const creditsResponse = await fetchText(runtime, "https://openrouter.ai/api/v1/credits", { headers: { Authorization: `Bearer ${config.apiKey}` } });
  if (!creditsResponse.ok) {return [unavailableUsage(config, timestamp, `API Error (${creditsResponse.status})`, { providerName: "OpenRouter", rawJson: creditsResponse.text, httpStatus: creditsResponse.status, responseLatencyMs: creditsResponse.responseLatencyMs })];}
  const creditsParsed = parseJson<Record<string, unknown>>(creditsResponse.text);
  const creditsData = creditsParsed ? readUnknownRecord(creditsParsed.data) : null;
  const totalCredits = readNumber(creditsData, "total_credits");
  const totalUsage = readNumber(creditsData, "total_usage");
  if (totalCredits === undefined || totalUsage === undefined || totalCredits <= 0) {return [unavailableUsage(config, timestamp, "Invalid response format - missing credits data", { providerName: "OpenRouter", rawJson: creditsResponse.text, httpStatus: creditsResponse.status, responseLatencyMs: creditsResponse.responseLatencyMs })];}
  let label = "OpenRouter";
  const details: ProviderUsageDetail[] = [];
  const keyResponse = await fetchText(runtime, "https://openrouter.ai/api/v1/key", { headers: { Authorization: `Bearer ${config.apiKey}` } }).catch(() => null);
  let nextResetTime: string | null = null;
  if (keyResponse?.ok) {
    const keyParsed = parseJson<Record<string, unknown>>(keyResponse.text);
    const keyData = keyParsed ? readUnknownRecord(keyParsed.data) : null;
    label = readString(keyData, "label") ?? label;
    const limit = readNumber(keyData, "limit");
    const limitReset = readString(keyData, "limit_reset");
    const isFreeTier = readBoolean(keyData, "is_free_tier");
    nextResetTime = toIsoOrNull(limitReset);
    if (limit !== undefined && limit > 0) {details.push({ name: "Spending Limit", used: "", description: `${limit.toFixed(2)}${nextResetTime ? ` (Resets: ${new Date(nextResetTime).toLocaleString()})` : ""}`, nextResetTime, detailType: "other", windowKind: "none" as const });}
    if (isFreeTier !== undefined) {details.push({ name: "Free Tier", used: "", description: isFreeTier ? "Yes" : "No", detailType: "other", windowKind: "none" as const });}
  }
  const remaining = totalCredits - totalUsage;
  const remainingPercentage = clamp((remaining / totalCredits) * 100, 0, 100);
  return [availableUsage(config, timestamp, { providerName: label, isQuotaBased: true, displayAsFraction: true, requestsPercentage: remainingPercentage, requestsUsed: totalUsage, requestsAvailable: totalCredits, usageUnit: "Credits", description: `${remaining.toFixed(2)} Credits Remaining${nextResetTime ? ` (Resets: ${new Date(nextResetTime).toLocaleString()})` : ""}`, nextResetTime, details, rawJson: creditsResponse.text, httpStatus: creditsResponse.status, responseLatencyMs: creditsResponse.responseLatencyMs })];
}

async function refreshMistralUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (!config.apiKey.trim()) {return [unavailableUsage(config, timestamp, "API Key missing", { providerName: "Mistral AI", httpStatus: 401 })];}
  const response = await fetchText(runtime, "https://api.mistral.ai/v1/models", { headers: { Authorization: `Bearer ${config.apiKey}` } });
  return response.ok
    ? [availableUsage(config, timestamp, { providerName: "Mistral AI", usageUnit: "Status", description: "Connected (Check Dashboard)", rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })]
    : [unavailableUsage(config, timestamp, `API Error (${response.status})`, { providerName: "Mistral AI", rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];
}

async function refreshOpenCodeUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (!config.apiKey.trim()) {return [unavailableUsage(config, timestamp, "No API key configured", { providerName: "OpenCode", httpStatus: 401 })];}
  const response = await fetchText(runtime, "https://api.opencode.ai/v1/credits", { headers: { Authorization: `Bearer ${config.apiKey}` } });
  if (!response.ok) {return [unavailableUsage(config, timestamp, `API Error: ${response.status}`, { providerName: "OpenCode", rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  const parsed = parseJson<Record<string, unknown>>(response.text);
  const data = parsed ? readUnknownRecord(parsed.data) : null;
  const usedCredits = readNumber(data, "used_credits") ?? 0;
  return [availableUsage(config, timestamp, { providerName: "OpenCode", isQuotaBased: false, usageUnit: "USD", requestsUsed: usedCredits, description: `$${usedCredits.toFixed(2)} used (7 days)`, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];
}

async function refreshOpenCodeZenUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (!(await commandExists(runtime, "opencode"))) {return [unavailableUsage(config, timestamp, "CLI not found at expected path", { providerName: "OpenCode Zen", httpStatus: 404 })];}
  try {
    const cli = await runtime.runCommand("opencode", ["stats", "--days", "7", "--models", "10"], { timeoutMs: 5000 });
    if (cli.exitCode !== 0) {return [unavailableUsage(config, timestamp, `CLI Error: ${cli.exitCode}`, { providerName: "OpenCode Zen", rawJson: cli.stderr, httpStatus: 500 })];}
    const totalCost = Number((/Total Cost\s+\$([0-9.]+)/.exec(cli.stdout)?.[1] ?? "0"));
    const sessions = Number((/Sessions\s+([0-9,]+)/.exec(cli.stdout)?.[1] ?? "0").replaceAll(",", ""));
    const messages = Number((/Messages\s+([0-9,]+)/.exec(cli.stdout)?.[1] ?? "0").replaceAll(",", ""));
    const avgCostPerDay = Number((/Avg Cost\/Day\s+\$([0-9.]+)/.exec(cli.stdout)?.[1] ?? "0"));
    return [availableUsage(config, timestamp, { providerName: "OpenCode Zen", isQuotaBased: false, usageUnit: "USD", requestsUsed: totalCost, description: `$${totalCost.toFixed(2)} (${sessions} sessions, ${messages} msgs)`, details: [{ name: "Sessions", used: `${sessions}`, description: `${sessions} sessions`, detailType: "other", windowKind: "none" }, { name: "Messages", used: `${messages}`, description: `${messages} messages`, detailType: "other", windowKind: "none" }, { name: "Avg Cost/Day", used: `$${avgCostPerDay.toFixed(2)}`, detailType: "other", windowKind: "none" }], rawJson: cli.stdout, httpStatus: 200 })];
  } catch (error) {
    return [unavailableUsage(config, timestamp, error instanceof Error ? `CLI Error: ${error.message}` : "CLI Error", { providerName: "OpenCode Zen", httpStatus: 500 })];
  }
}

async function refreshGenericQuotaProvider(config: ProviderConfig, url: string, parser: (response: ReturnType<typeof parseJson<Record<string, unknown>>> | null, raw: string) => Partial<ProviderUsage> | null, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (!config.apiKey.trim()) {return [unavailableUsage(config, timestamp, "API Key missing", { providerName: config.providerId, httpStatus: 401 })];}
  const response = await fetchText(runtime, url, { headers: { Authorization: `Bearer ${config.apiKey}` } });
  if (!response.ok) {return [unavailableUsage(config, timestamp, `API Error (${response.status})`, { providerName: config.providerId, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  const parsed = parseJson<Record<string, unknown>>(response.text);
  const result = parser(parsed, response.text);
  if (!result) {return [unavailableUsage(config, timestamp, "Invalid provider response", { providerName: config.providerId, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  return [availableUsage(config, timestamp, { rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs, ...result })];
}

async function refreshSyntheticUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  let endpoint = config.baseUrl?.trim() ?? "https://api.synthetic.new/v2/quotas";
  if (!endpoint.startsWith("http")) {endpoint = `https://${endpoint}`;}
  if (!endpoint.includes("/quota")) {endpoint = endpoint.endsWith("/v2") ? `${endpoint}/quotas` : endpoint.endsWith("/v2/") ? `${endpoint}quotas` : `${endpoint.replace(/\/+$/, "")}/v2/quotas`;}
  return refreshGenericQuotaProvider(config, endpoint, (parsed) => {
    const subscription = readUnknownRecord(parsed?.subscription) ?? readUnknownRecord(readUnknownRecord(parsed?.data)?.subscription) ?? parsed;
    const total = readNumber(subscription, "limit") ?? readNumber(subscription, "quota") ?? readNumber(subscription, "total") ?? readNumber(subscription, "total_quota") ?? readNumber(subscription, "total_requests") ?? readNumber(subscription, "request_limit") ?? readNumber(subscription, "max_requests") ?? readNumber(subscription, "maxRequests");
    let used = readNumber(subscription, "requests") ?? readNumber(subscription, "requests_used") ?? readNumber(subscription, "used_requests") ?? readNumber(subscription, "usage") ?? readNumber(subscription, "used") ?? readNumber(subscription, "consumed") ?? readNumber(subscription, "spent") ?? readNumber(subscription, "used_quota") ?? readNumber(subscription, "usedQuota") ?? 0;
    const remainingValue = readNumber(subscription, "remaining") ?? readNumber(subscription, "remaining_requests") ?? readNumber(subscription, "remaining_quota") ?? readNumber(subscription, "available") ?? readNumber(subscription, "available_quota") ?? readNumber(subscription, "left");
    if (total && remainingValue !== undefined) {used = Math.max(used, total - remainingValue);}
    if (!total || total <= 0) {return null;}
    const remainingPercent = clamp(((total - used) / total) * 100, 0, 100);
    const resetRaw = readString(subscription, "renewsAt") ?? readString(subscription, "renews_at") ?? readString(subscription, "resetAt") ?? readString(subscription, "reset_at") ?? readString(subscription, "nextResetAt") ?? readString(subscription, "next_reset_at");
    const nextResetTime = toIsoOrNull(resetRaw);
    return { providerName: "Synthetic", planType: "coding", isQuotaBased: true, displayAsFraction: true, requestsPercentage: remainingPercent, requestsUsed: used, requestsAvailable: total, usageUnit: "Credits", description: `${used % 1 === 0 ? used.toFixed(0) : used.toFixed(2)} / ${total % 1 === 0 ? total.toFixed(0) : total.toFixed(2)} credits${nextResetTime ? ` (Resets: ${new Date(nextResetTime).toLocaleString()})` : ""}`, nextResetTime };
  }, runtime);
}

async function refreshKimiUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (!config.apiKey.trim()) {return [unavailableUsage(config, timestamp, "API Key missing", { providerName: "Kimi", planType: "coding", isQuotaBased: true, httpStatus: 401 })];}
  const response = await fetchText(runtime, "https://api.kimi.com/coding/v1/usages", { headers: { Authorization: `Bearer ${config.apiKey}` } });
  if (!response.ok) {return [unavailableUsage(config, timestamp, `Failed to fetch Kimi usage (${response.status})`, { providerName: "Kimi", planType: "coding", isQuotaBased: true, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  const parsed = parseJson<Record<string, unknown>>(response.text);
  const usage = parsed ? readUnknownRecord(parsed.usage) : null;
  if (!usage) {return [unavailableUsage(config, timestamp, "Invalid response from Kimi API", { providerName: "Kimi", planType: "coding", isQuotaBased: true, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  const used = readNumber(usage, "used") ?? 0;
  const limit = readNumber(usage, "limit") ?? 0;
  const remaining = readNumber(usage, "remaining") ?? Math.max(0, limit - used);
  const nextResetTime = toIsoOrNull(readString(usage, "resetTime"));
  const remainingPercentage = limit > 0 ? clamp(((limit - used) / limit) * 100, 0, 100) : 100;
  return [availableUsage(config, timestamp, { providerName: "Kimi", planType: "coding", isQuotaBased: true, displayAsFraction: limit > 0, requestsPercentage: remainingPercentage, requestsUsed: used, requestsAvailable: limit, usageUnit: "Points", description: limit > 0 ? `${remainingPercentage.toFixed(1)}% Remaining (${remaining}/${limit})${nextResetTime ? ` (Resets: ${new Date(nextResetTime).toLocaleString()})` : ""}` : "Unlimited / Pay-as-you-go", nextResetTime, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];
}

async function refreshMinimaxUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (!config.apiKey.trim()) {return [unavailableUsage(config, timestamp, "API Key not found.", { providerName: "Minimax", planType: "coding", isQuotaBased: true, httpStatus: 401 })];}
  let url = config.baseUrl?.trim() ?? "";
  if (!url) {url = config.providerId.endsWith("-io") || config.providerId.endsWith("-global") ? "https://api.minimax.io/v1/user/usage" : "https://api.minimax.chat/v1/user/usage";}
  if (!url.startsWith("http")) {url = `https://${url}`;}
  const response = await fetchText(runtime, url, { headers: { Authorization: `Bearer ${config.apiKey}` } });
  if (!response.ok) {return [unavailableUsage(config, timestamp, `API returned ${response.status} for ${url}`, { providerName: "Minimax", planType: "coding", isQuotaBased: true, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  const parsed = parseJson<Record<string, unknown>>(response.text);
  const usage = parsed ? readUnknownRecord(parsed.usage) : null;
  if (!usage) {return [unavailableUsage(config, timestamp, "Invalid Minimax response format", { providerName: "Minimax", planType: "coding", isQuotaBased: true, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  const used = readNumber(usage, "tokens_used") ?? 0;
  const total = readNumber(usage, "tokens_limit") ?? 0;
  const remainingPercentage = total > 0 ? clamp(((total - used) / total) * 100, 0, 100) : 0;
  return [availableUsage(config, timestamp, { providerName: "Minimax", planType: "coding", isQuotaBased: true, displayAsFraction: total > 0, requestsPercentage: remainingPercentage, requestsUsed: used, requestsAvailable: total, usageUnit: "Tokens", description: `${used.toLocaleString("en-US")} tokens used${total > 0 ? ` / ${total.toLocaleString("en-US")} limit` : ""}`, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];
}

async function refreshXiaomiUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (!config.apiKey.trim()) {return [unavailableUsage(config, timestamp, "API Key missing", { providerName: "Xiaomi", planType: "coding", isQuotaBased: true, httpStatus: 401 })];}
  const response = await fetchText(runtime, "https://api.xiaomimimo.com/v1/user/balance", { headers: { Authorization: `Bearer ${config.apiKey}` } });
  if (!response.ok) {return [unavailableUsage(config, timestamp, `Error: ${response.status}`, { providerName: "Xiaomi", planType: "coding", isQuotaBased: true, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  const parsed = parseJson<Record<string, unknown>>(response.text);
  const data = parsed ? readUnknownRecord(parsed.data) : null;
  if (!data) {return [unavailableUsage(config, timestamp, "Invalid response from Xiaomi API", { providerName: "Xiaomi", planType: "coding", isQuotaBased: true, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  const balance = readNumber(data, "balance") ?? 0;
  const quota = readNumber(data, "quota") ?? 0;
  const used = quota > 0 ? Math.max(0, quota - balance) : 0;
  const percentage = quota > 0 ? clamp((balance / quota) * 100, 0, 100) : 0;
  return [availableUsage(config, timestamp, { providerName: "Xiaomi", planType: "coding", isQuotaBased: true, displayAsFraction: quota > 0, requestsPercentage: percentage, requestsUsed: used, requestsAvailable: quota > 0 ? quota : balance, usageUnit: "Points", description: quota > 0 ? `${balance} remaining / ${quota} total` : `Balance: ${balance}`, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];
}

async function refreshZaiUsage(config: ProviderConfig, runtime = resolveRuntime()) {
  const timestamp = runtime.now();
  if (!config.apiKey.trim()) {return [unavailableUsage(config, timestamp, "API Key not found for Z.AI provider.", { providerName: "Z.AI", planType: "coding", isQuotaBased: true, httpStatus: 401 })];}
  const response = await fetchText(runtime, "https://api.z.ai/api/monitor/usage/quota/limit", { headers: { Authorization: config.apiKey, "Accept-Language": "en-US,en" } });
  if (!response.ok) {return [unavailableUsage(config, timestamp, `Z.AI API returned ${response.status}`, { providerName: "Z.AI", planType: "coding", isQuotaBased: true, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  const parsed = parseJson<Record<string, unknown>>(response.text);
  const data = parsed ? readUnknownRecord(parsed.data) : null;
  const limits = Array.isArray(data?.limits) ? data.limits.map(readUnknownRecord).filter(Boolean) : [];
  if (limits.length === 0) {return [availableUsage(config, timestamp, { providerName: "Z.AI", planType: "coding", isQuotaBased: true, description: "No usage data available", rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  const tokenLimit = limits.find((item) => {
    const type = readString(item, "type")?.toUpperCase();
    return type === "TOKENS_LIMIT" || type === "TOKENS";
  });
  const percentage = tokenLimit ? readNumber(tokenLimit, "percentage") : undefined;
  const total = tokenLimit ? readNumber(tokenLimit, "usage") : undefined;
  const currentValue = tokenLimit ? readNumber(tokenLimit, "currentValue") ?? 0 : 0;
  const remainingValue = tokenLimit ? readNumber(tokenLimit, "remaining") ?? (total !== undefined ? total - currentValue : undefined) : undefined;
  const remainingPercent = total && total > 0 && remainingValue !== undefined ? clamp((remainingValue / total) * 100, 0, 100) : percentage !== undefined ? clamp(100 - percentage, 0, 100) : undefined;
  const resetEpoch = limits.map((item) => readNumber(item, "nextResetTime")).filter((value): value is number => Boolean(value && value > 0)).sort((left, right) => left - right)[0];
  const nextResetTime = resetEpoch ? new Date(resetEpoch > 10_000_000_000 ? resetEpoch : resetEpoch * 1000).toISOString() : null;
  if (remainingPercent === undefined) {return [availableUsage(config, timestamp, { providerName: "Z.AI Coding Plan", planType: "coding", isQuotaBased: true, description: "Usage unknown (missing quota metrics)", rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];}
  return [availableUsage(config, timestamp, { providerName: "Z.AI Coding Plan", planType: "coding", isQuotaBased: true, displayAsFraction: Boolean(total && total > 0), requestsPercentage: remainingPercent, requestsUsed: total && total > 0 ? currentValue : 100 - remainingPercent, requestsAvailable: total && total > 0 ? total : 100, usageUnit: total && total > 0 ? "Tokens" : "Quota %", description: `${remainingPercent.toFixed(1)}% Remaining${nextResetTime ? ` (Resets: ${new Date(nextResetTime).toLocaleString()} Local)` : ""}`, nextResetTime, rawJson: response.text, httpStatus: response.status, responseLatencyMs: response.responseLatencyMs })];
}

export async function refreshProviderUsage(config: ProviderConfig, runtime?: ProviderRuntime): Promise<ProviderUsage[]> {
  try {
    const resolvedRuntime = resolveRuntime(runtime);
    const family = findProviderDefinition(config.providerId)?.providerId ?? config.providerId;
    switch (family) {
      case "anthropic": return await refreshAnthropicUsage(config, resolvedRuntime);
      case "claude-code": return await refreshClaudeCodeUsage(config, resolvedRuntime);
      case "openai": return await refreshOpenAiUsage(config, resolvedRuntime);
      case "codex": return await refreshCodexUsage(config, resolvedRuntime);
      case "github-copilot": return await refreshGithubCopilotUsage(config, resolvedRuntime);
      case "gemini": return await refreshGeminiUsage(config, resolvedRuntime);
      case "antigravity": return await refreshAntigravityUsage(config, resolvedRuntime);
      case "deepseek": return await refreshDeepSeekUsage(config, resolvedRuntime);
      case "openrouter": return await refreshOpenRouterUsage(config, resolvedRuntime);
      case "mistral": return await refreshMistralUsage(config, resolvedRuntime);
      case "opencode": return await refreshOpenCodeUsage(config, resolvedRuntime);
      case "opencode-zen": return await refreshOpenCodeZenUsage(config, resolvedRuntime);
      case "synthetic": return await refreshSyntheticUsage(config, resolvedRuntime);
      case "kimi": return await refreshKimiUsage(config, resolvedRuntime);
      case "minimax": return await refreshMinimaxUsage(config, resolvedRuntime);
      case "xiaomi": return await refreshXiaomiUsage(config, resolvedRuntime);
      case "zai": return await refreshZaiUsage(config, resolvedRuntime);
      default:
        return [buildUsageSnapshot(config, (runtime?.now ?? (() => new Date()))())];
    }
  } catch (error) {
    const timestamp = (runtime?.now ?? (() => new Date()))();
    return [
      unavailableUsage(config, timestamp, error instanceof Error ? error.message : "Provider refresh failed", {
        ...(error instanceof Error && error.stack ? { rawJson: error.stack } : {}),
      }),
    ];
  }
}
