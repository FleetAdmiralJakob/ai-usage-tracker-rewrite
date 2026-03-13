import { initTRPC } from "@trpc/server";
import { z } from "zod";

export const providerModelConfigSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  limit: z.number().optional(),
});

export const providerConfigSchema = z.object({
  providerId: z.string(),
  apiKey: z.string(),
  type: z.enum(["quota-based", "pay-as-you-go"]),
  planType: z.enum(["usage", "coding"]),
  limit: z.number().optional(),
  baseUrl: z.string().optional(),
  showInTray: z.boolean(),
  enableNotifications: z.boolean(),
  enabledSubTrays: z.array(z.string()),
  authSource: z.string(),
  description: z.string().optional(),
  models: z.array(providerModelConfigSchema),
});

export const providerUsageDetailSchema = z.object({
  name: z.string(),
  modelName: z.string().optional(),
  groupName: z.string().optional(),
  used: z.string(),
  description: z.string().optional(),
  nextResetTime: z.string().nullable().optional(),
  detailType: z.enum(["quota-window", "credit", "model", "other", "unknown"]),
  windowKind: z.enum(["none", "primary", "secondary", "spark"]),
});

export const providerUsageSchema = z.object({
  providerId: z.string(),
  providerName: z.string(),
  requestsUsed: z.number(),
  requestsAvailable: z.number(),
  requestsPercentage: z.number(),
  planType: z.enum(["usage", "coding"]),
  usageUnit: z.string(),
  isQuotaBased: z.boolean(),
  displayAsFraction: z.boolean(),
  isAvailable: z.boolean(),
  description: z.string(),
  authSource: z.string(),
  details: z.array(providerUsageDetailSchema),
  accountName: z.string(),
  configKey: z.string(),
  nextResetTime: z.string().nullable().optional(),
  fetchedAt: z.string(),
  responseLatencyMs: z.number(),
  rawJson: z.string().optional(),
  httpStatus: z.number(),
});

export const appPreferencesSchema = z.object({
  showAll: z.boolean(),
  windowWidth: z.number(),
  windowHeight: z.number(),
  windowLeft: z.number().optional(),
  windowTop: z.number().optional(),
  stayOpen: z.boolean(),
  alwaysOnTop: z.boolean(),
  compactMode: z.boolean(),
  colorThresholdYellow: z.number(),
  colorThresholdRed: z.number(),
  invertProgressBar: z.boolean(),
  fontFamily: z.string(),
  fontSize: z.number(),
  fontBold: z.boolean(),
  fontItalic: z.boolean(),
  autoRefreshInterval: z.number(),
  isPrivacyMode: z.boolean(),
  enableNotifications: z.boolean(),
  notificationThreshold: z.number(),
  notifyOnUsageThreshold: z.boolean(),
  notifyOnQuotaExceeded: z.boolean(),
  notifyOnProviderErrors: z.boolean(),
  enableQuietHours: z.boolean(),
  quietHoursStart: z.string(),
  quietHoursEnd: z.string(),
  startWithWindows: z.boolean(),
  theme: z.string(),
  showUsedPercentage: z.boolean(),
});

export const resetEventSchema = z.object({
  providerId: z.string(),
  providerName: z.string(),
  previousResetTime: z.string().nullable().optional(),
  nextResetTime: z.string().nullable().optional(),
  timestamp: z.string(),
});

export const chartPointSchema = z.object({
  providerId: z.string(),
  providerName: z.string(),
  timestamp: z.string(),
  requestsPercentage: z.number(),
});

export const diagnosticsSchema = z.object({
  monitor: z.object({
    port: z.number(),
    startedAt: z.string(),
    processId: z.number(),
    debugMode: z.boolean(),
    machineName: z.string(),
    userName: z.string(),
    version: z.string(),
    appDataPath: z.string(),
    errors: z.array(z.string()),
  }),
  appDataPath: z.string(),
  providersConfigured: z.number(),
  latestSnapshots: z.number(),
  resetEvents: z.number(),
  sharedThemes: z.number(),
});

export const historyQuerySchema = z.object({
  providerId: z.string().optional(),
  limit: z.number().int().min(1).max(5000).default(100),
});

export const exportQuerySchema = z.object({
  format: z.enum(["csv", "json"]).default("json"),
  days: z.number().int().min(1).max(365).default(7),
});

export interface TrackerContractStore {
  listProviderConfigs(): Promise<unknown[]>;
  getLatestUsage(): Promise<unknown[]>;
  getHistory(providerId?: string, limit?: number): Promise<unknown[]>;
  getResetEvents(providerId?: string, limit?: number): Promise<unknown[]>;
  getPreferences(): Promise<unknown>;
  updatePreferences(preferences: Record<string, unknown>): Promise<unknown>;
  upsertProviderConfig(config: unknown): Promise<unknown>;
  removeProviderConfig(providerId: string): Promise<void>;
  refreshAll(): Promise<unknown[]>;
  scanKeys(): Promise<unknown[]>;
  exportHistory(format: "csv" | "json", days?: number): Promise<string>;
  getDiagnostics(version: string): Promise<unknown>;
}

const t = initTRPC.create();

export const router = t.router;
export const publicProcedure = t.procedure;

function buildAppRouter(options: {
  store: TrackerContractStore;
  version: string;
  getHealth: () => { status: "ok"; uptimeMs: number; startedAt: string };
  getChartData: (hours: number) => Promise<{ chartData: unknown[]; resetEvents: unknown[] }>;
  getThemes: () => unknown[];
  getProviderCatalog: () => unknown[];
  sendTestNotification?: () => Promise<unknown>;
}) {
  return router({
    health: publicProcedure.query(() => options.getHealth()),
    diagnostics: publicProcedure.query(() => options.store.getDiagnostics(options.version)),
    usage: router({
      list: publicProcedure.query(() => options.store.getLatestUsage()),
      byProvider: publicProcedure.input(z.object({ providerId: z.string() })).query(async ({ input }) => {
        const usage = await options.store.getLatestUsage();
        return usage.find((entry) => {
          const candidate = entry as { providerId?: string };
          return candidate.providerId === input.providerId;
        }) ?? null;
      }),
    }),
    config: router({
      list: publicProcedure.query(() => options.store.listProviderConfigs()),
      upsert: publicProcedure.input(providerConfigSchema).mutation(({ input }) => options.store.upsertProviderConfig(input)),
      remove: publicProcedure.input(z.object({ providerId: z.string() })).mutation(({ input }) => options.store.removeProviderConfig(input.providerId)),
    }),
    preferences: router({
      get: publicProcedure.query(() => options.store.getPreferences()),
      update: publicProcedure.input(appPreferencesSchema.partial()).mutation(({ input }) => options.store.updatePreferences(input)),
    }),
    actions: router({
      refresh: publicProcedure.mutation(() => options.store.refreshAll()),
      scanKeys: publicProcedure.mutation(() => options.store.scanKeys()),
      export: publicProcedure.input(exportQuerySchema).query(({ input }) => options.store.exportHistory(input.format, input.days)),
      testNotification: publicProcedure.mutation(() => options.sendTestNotification?.() ?? { message: "Notification request queued." }),
    }),
    history: router({
      list: publicProcedure.input(historyQuerySchema).query(({ input }) => options.store.getHistory(input.providerId, input.limit)),
      resets: publicProcedure.input(historyQuerySchema).query(({ input }) => options.store.getResetEvents(input.providerId, Math.min(input.limit, 300))),
      chartData: publicProcedure.input(z.object({ hours: z.number().int().min(1).max(24 * 365).default(48) })).query(({ input }) => options.getChartData(input.hours)),
    }),
    metadata: router({
      providerCatalog: publicProcedure.query(() => options.getProviderCatalog()),
      themes: publicProcedure.query(() => options.getThemes()),
    }),
  });
}

export type AppRouter = ReturnType<typeof buildAppRouter>;

export function createAppRouter(options: Parameters<typeof buildAppRouter>[0]): AppRouter {
  return buildAppRouter(options);
}

function schemaRef(name: string) {
  return {
    $ref: `#/components/schemas/${name}`,
  };
}

function arrayOf(name: string) {
  return {
    type: "array",
    items: schemaRef(name),
  };
}

function jsonResponse(description: string, schema: Record<string, unknown>) {
  return {
    description,
    content: {
      "application/json": {
        schema,
      },
    },
  };
}

function textResponse(description: string, contentType: string) {
  return {
    description,
    content: {
      [contentType]: {
        schema: {
          type: "string",
        },
      },
    },
  };
}

function zodSchema(schema: z.ZodType): Record<string, unknown> {
  const converted = z.toJSONSchema(schema);
  return converted as Record<string, unknown>;
}

export function createOpenApiDocument(options?: {
  serverUrl?: string;
  title?: string;
  version?: string;
}) {
  const serverUrl = options?.serverUrl ?? "http://127.0.0.1:5079";
  const title = options?.title ?? "AI Usage Tracker Monitor API";
  const version = options?.version ?? "0.3.0";

  const schemas = {
    AppPreferences: zodSchema(appPreferencesSchema),
    ChartDataResponse: zodSchema(
      z.object({
        chartData: z.array(chartPointSchema),
        resetEvents: z.array(resetEventSchema),
      }),
    ),
    DiagnosticsResponse: zodSchema(diagnosticsSchema),
    HealthResponse: zodSchema(
      z.object({
        status: z.literal("ok"),
        uptimeMs: z.number(),
        startedAt: z.string(),
      }),
    ),
    MessageResponse: zodSchema(
      z.object({
        message: z.string(),
      }),
    ),
    ProviderCatalogResponse: zodSchema(z.array(z.record(z.string(), z.unknown()))),
    ProviderConfig: zodSchema(providerConfigSchema),
    ProviderConfigList: zodSchema(z.array(providerConfigSchema)),
    ProviderUsage: zodSchema(providerUsageSchema),
    ProviderUsageList: zodSchema(z.array(providerUsageSchema)),
    ResetEvent: zodSchema(resetEventSchema),
    ResetEventList: zodSchema(z.array(resetEventSchema)),
    ScanKeysResponse: zodSchema(
      z.object({
        message: z.string(),
        count: z.number(),
        providers: z.array(providerConfigSchema),
      }),
    ),
    ThemeCatalogResponse: zodSchema(z.array(z.record(z.string(), z.unknown()))),
  };

  return {
    openapi: "3.1.0",
    info: {
      title,
      version,
      description: "Hybrid monitor contract. tRPC is the primary internal API, while REST endpoints remain available for CLI automation, debugging, export, and external tooling.",
    },
    servers: [{ url: serverUrl }],
    tags: [
      { name: "Health" },
      { name: "Diagnostics" },
      { name: "Usage" },
      { name: "Config" },
      { name: "Preferences" },
      { name: "History" },
      { name: "Actions" },
      { name: "Metadata" },
    ],
    paths: {
      "/api/health": {
        get: {
          tags: ["Health"],
          summary: "Monitor health probe",
          responses: {
            200: jsonResponse("Health response", schemaRef("HealthResponse")),
          },
        },
      },
      "/api/diagnostics": {
        get: {
          tags: ["Diagnostics"],
          summary: "Runtime diagnostics and monitor info",
          responses: {
            200: jsonResponse("Diagnostics response", schemaRef("DiagnosticsResponse")),
          },
        },
      },
      "/api/usage": {
        get: {
          tags: ["Usage"],
          summary: "Latest usage snapshot for all providers",
          responses: {
            200: jsonResponse("Latest usage", arrayOf("ProviderUsage")),
          },
        },
      },
      "/api/usage/{providerId}": {
        get: {
          tags: ["Usage"],
          summary: "Latest usage snapshot for one provider",
          parameters: [
            {
              name: "providerId",
              in: "path",
              required: true,
              schema: {
                type: "string",
              },
            },
          ],
          responses: {
            200: jsonResponse("Provider usage", schemaRef("ProviderUsage")),
            404: jsonResponse("Provider not found", schemaRef("MessageResponse")),
          },
        },
      },
      "/api/refresh": {
        post: {
          tags: ["Actions"],
          summary: "Refresh all providers",
          responses: {
            200: jsonResponse("Refresh completed", schemaRef("MessageResponse")),
          },
        },
      },
      "/api/notifications/test": {
        post: {
          tags: ["Actions"],
          summary: "Send a test notification through the local notifier adapter",
          responses: {
            200: jsonResponse("Notification request accepted", schemaRef("MessageResponse")),
          },
        },
      },
      "/api/config": {
        get: {
          tags: ["Config"],
          summary: "List provider configs",
          responses: {
            200: jsonResponse("Configured providers", arrayOf("ProviderConfig")),
          },
        },
        post: {
          tags: ["Config"],
          summary: "Create or update a provider config",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: schemaRef("ProviderConfig"),
              },
            },
          },
          responses: {
            200: jsonResponse("Provider saved", schemaRef("MessageResponse")),
          },
        },
      },
      "/api/config/{providerId}": {
        delete: {
          tags: ["Config"],
          summary: "Remove a provider config",
          parameters: [
            {
              name: "providerId",
              in: "path",
              required: true,
              schema: {
                type: "string",
              },
            },
          ],
          responses: {
            200: jsonResponse("Provider removed", schemaRef("MessageResponse")),
          },
        },
      },
      "/api/preferences": {
        get: {
          tags: ["Preferences"],
          summary: "Get persisted app preferences",
          responses: {
            200: jsonResponse("App preferences", schemaRef("AppPreferences")),
          },
        },
        post: {
          tags: ["Preferences"],
          summary: "Apply a partial app preference update",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: zodSchema(appPreferencesSchema.partial()),
              },
            },
          },
          responses: {
            200: jsonResponse("Updated preferences", schemaRef("AppPreferences")),
          },
        },
      },
      "/api/scan-keys": {
        post: {
          tags: ["Actions"],
          summary: "Discover provider keys from env vars and well-known auth/config paths",
          responses: {
            200: jsonResponse("Scan result", schemaRef("ScanKeysResponse")),
          },
        },
      },
      "/api/history": {
        get: {
          tags: ["History"],
          summary: "Fetch recent usage history",
          parameters: [
            {
              name: "limit",
              in: "query",
              required: false,
              schema: {
                type: "integer",
                minimum: 1,
                maximum: 5000,
                default: 100,
              },
            },
          ],
          responses: {
            200: jsonResponse("Usage history", arrayOf("ProviderUsage")),
          },
        },
      },
      "/api/history/{providerId}": {
        get: {
          tags: ["History"],
          summary: "Fetch recent usage history for one provider",
          parameters: [
            {
              name: "providerId",
              in: "path",
              required: true,
              schema: {
                type: "string",
              },
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: {
                type: "integer",
                minimum: 1,
                maximum: 5000,
                default: 100,
              },
            },
          ],
          responses: {
            200: jsonResponse("Provider usage history", arrayOf("ProviderUsage")),
          },
        },
      },
      "/api/resets/{providerId}": {
        get: {
          tags: ["History"],
          summary: "Fetch reset events for one provider",
          parameters: [
            {
              name: "providerId",
              in: "path",
              required: true,
              schema: {
                type: "string",
              },
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: {
                type: "integer",
                minimum: 1,
                maximum: 300,
                default: 50,
              },
            },
          ],
          responses: {
            200: jsonResponse("Reset events", arrayOf("ResetEvent")),
          },
        },
      },
      "/api/chart-data": {
        get: {
          tags: ["History"],
          summary: "Fetch historical chart data with reset markers",
          parameters: [
            {
              name: "hours",
              in: "query",
              required: false,
              schema: {
                type: "integer",
                minimum: 1,
                maximum: 8760,
                default: 24,
              },
            },
          ],
          responses: {
            200: jsonResponse("Chart data response", schemaRef("ChartDataResponse")),
          },
        },
      },
      "/api/export": {
        get: {
          tags: ["History"],
          summary: "Export retained history as CSV or JSON",
          parameters: [
            {
              name: "format",
              in: "query",
              required: false,
              schema: {
                type: "string",
                enum: ["csv", "json"],
                default: "json",
              },
            },
            {
              name: "days",
              in: "query",
              required: false,
              schema: {
                type: "integer",
                minimum: 1,
                maximum: 365,
                default: 7,
              },
            },
          ],
          responses: {
            200: {
              description: "Export payload",
              content: {
                "application/json": {
                  schema: {
                    oneOf: [
                      schemaRef("ProviderUsageList"),
                      {
                        type: "string",
                      },
                    ],
                  },
                },
                "text/csv": {
                  schema: {
                    type: "string",
                  },
                },
              },
            },
          },
        },
      },
      "/api/provider-catalog": {
        get: {
          tags: ["Metadata"],
          summary: "Provider catalog metadata",
          responses: {
            200: jsonResponse("Provider catalog", schemaRef("ProviderCatalogResponse")),
          },
        },
      },
      "/api/themes": {
        get: {
          tags: ["Metadata"],
          summary: "Shared theme catalog",
          responses: {
            200: jsonResponse("Theme catalog", schemaRef("ThemeCatalogResponse")),
          },
        },
      },
      "/api/openapi.json": {
        get: {
          tags: ["Metadata"],
          summary: "OpenAPI document for the REST compatibility layer",
          responses: {
            200: jsonResponse("OpenAPI document", {
              type: "object",
            }),
          },
        },
      },
      "/trpc": {
        post: {
          tags: ["Metadata"],
          summary: "tRPC batch endpoint used by the web UI, desktop shell, and CLI",
          responses: {
            200: textResponse("tRPC transport response", "application/json"),
          },
        },
      },
    },
    components: {
      schemas,
    },
  };
}
