import { describe, expect, it } from "vitest";
import type { ProviderConfig } from "@act/core";
import { refreshProviderUsage } from "../src/refresh";

function makeConfig(providerId: string, apiKey = "test-key"): ProviderConfig {
  return {
    providerId,
    apiKey,
    type: "quota-based",
    planType: "coding",
    showInTray: false,
    enableNotifications: false,
    enabledSubTrays: [],
    authSource: "Manual",
    models: [],
  };
}

describe("provider adapters", () => {
  it("parses OpenRouter credits and key metadata", async () => {
    const usage = await refreshProviderUsage(makeConfig("openrouter"), {
      fetchImpl: async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/credits")) {
          return new Response(JSON.stringify({ data: { total_credits: 100, total_usage: 25 } }), { status: 200 });
        }
        if (url.endsWith("/key")) {
          return new Response(JSON.stringify({ data: { label: "Team Key", limit: 200, limit_reset: "2026-03-20T00:00:00Z", is_free_tier: false } }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    expect(usage).toHaveLength(1);
    expect(usage[0]?.providerName).toBe("Team Key");
    expect(usage[0]?.requestsPercentage).toBe(75);
    expect(usage[0]?.details.some((detail) => detail.name === "Spending Limit")).toBe(true);
  });

  it("parses Synthetic quota payloads", async () => {
    const usage = await refreshProviderUsage(makeConfig("synthetic"), {
      fetchImpl: async () =>
        new Response(JSON.stringify({ subscription: { total: 1000, used: 250, resets_at: "2026-03-16T10:00:00Z" } }), {
          status: 200,
        }),
    });

    expect(usage[0]?.requestsAvailable).toBe(1000);
    expect(usage[0]?.requestsUsed).toBe(250);
    expect(usage[0]?.requestsPercentage).toBe(75);
  });

  it("parses Codex spark windows from wham usage", async () => {
    const usage = await refreshProviderUsage(makeConfig("codex"), {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            plan_type: "pro",
            model_name: "gpt-5.3-codex",
            rate_limit: {
              primary_window: { used_percent: 40, reset_after_seconds: 3600 },
              secondary_window: { used_percent: 10, reset_after_seconds: 86_400 },
            },
            additional_rate_limits: [
              {
                limit_name: "spark-window",
                model_name: "gpt-5.3-codex-spark",
                rate_limit: {
                  primary_window: { used_percent: 20, reset_after_seconds: 900 },
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });

    expect(usage).toHaveLength(2);
    expect(usage[0]?.providerId).toBe("codex");
    expect(usage[1]?.providerId).toBe("codex.spark");
    expect(usage[1]?.requestsPercentage).toBe(80);
  });
});
