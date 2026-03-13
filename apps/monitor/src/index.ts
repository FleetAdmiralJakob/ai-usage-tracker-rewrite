import fs from "node:fs/promises";
import path from "node:path";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import fastify from "fastify";
import { createAppRouter, createOpenApiDocument } from "@act/api-contract";
import { APP_NAME, PROVIDER_CATALOG, THEME_CATALOG, type HealthResponse, type MessageResponse, type ProviderConfig } from "@act/core";
import { MONITOR_HOST, MONITOR_PORT, MONITOR_URL } from "@act/config";
import { TrackerStore } from "@act/db";
import { downsampleHistory, sendNotification } from "@act/providers";
import packageJson from "../package.json";

const store = new TrackerStore();
const startedAt = new Date();

async function staticAppExists(root: string): Promise<boolean> {
  try {
    await fs.access(path.join(root, "index.html"));
    return true;
  } catch {
    return false;
  }
}

function getHealth(): HealthResponse {
  return {
    status: "ok",
    uptimeMs: Date.now() - startedAt.getTime(),
    startedAt: startedAt.toISOString(),
  };
}

async function getChartData(hours: number) {
  const cutoff = Date.now() - hours * 60 * 60 * 1000;
  const history = (await store.getHistory(undefined, 3000)).filter((entry) => new Date(entry.fetchedAt).getTime() >= cutoff);
  const resetEvents = (await store.getResetEvents(undefined, 300)).filter((entry) => new Date(entry.timestamp).getTime() >= cutoff);
  return {
    chartData: downsampleHistory(history, 200),
    resetEvents,
  };
}

const appRouter = createAppRouter({
  store,
  version: packageJson.version,
  getHealth,
  getChartData,
  getThemes: () => THEME_CATALOG,
  getProviderCatalog: () => PROVIDER_CATALOG,
  sendTestNotification: async () => {
    await sendNotification(APP_NAME, "Test notification from the local monitor.");
    return { message: "Notification sent." } satisfies MessageResponse;
  },
});

export type MonitorRouter = typeof appRouter;

const openApiDocument = createOpenApiDocument({
  serverUrl: MONITOR_URL,
  version: packageJson.version,
});

export async function createServer() {
  const app = fastify({ logger: false });
  await app.register(cors, { origin: true });
  await app.register(
    fastifyTRPCPlugin,
    {
      prefix: "/trpc",
      trpcOptions: {
        router: appRouter,
        createContext: () => ({}),
      },
    } as never,
  );

  app.get("/api/health", () => getHealth());
  app.get("/api/diagnostics", async () => store.getDiagnostics(packageJson.version));
  app.get("/api/usage", async () => store.getLatestUsage());
  app.get("/api/usage/:providerId", async (request, reply) => {
    const usage = (await store.getLatestUsage()).find((entry) => entry.providerId === (request.params as { providerId: string }).providerId);
    if (!usage) {
      return reply.status(404).send({ message: "Provider not found" } satisfies MessageResponse);
    }
    return usage;
  });
  app.post("/api/refresh", async () => ({ message: `Refreshed ${(await store.refreshAll()).length} providers.` } satisfies MessageResponse));
  app.post("/api/notifications/test", async () => {
    await sendNotification(APP_NAME, "Test notification from the local monitor.");
    return { message: "Notification sent." } satisfies MessageResponse;
  });
  app.get("/api/config", async () => store.listProviderConfigs());
  app.post("/api/config", async (request) => {
    const saved = await store.upsertProviderConfig(request.body as ProviderConfig);
    return { message: `Saved ${saved.providerId}.` } satisfies MessageResponse;
  });
  app.delete("/api/config/:providerId", async (request) => {
    await store.removeProviderConfig((request.params as { providerId: string }).providerId);
    return { message: "Removed provider config." } satisfies MessageResponse;
  });
  app.get("/api/preferences", async () => store.getPreferences());
  app.post("/api/preferences", async (request) => store.updatePreferences(request.body as Record<string, unknown>));
  app.post("/api/scan-keys", async () => {
    const providers = await store.scanKeys();
    return {
      message: `Discovered ${providers.filter((provider) => provider.apiKey).length} configured providers.`,
      count: providers.length,
      providers,
    };
  });
  app.get("/api/history", async (request) => {
    const limit = Number((request.query as { limit?: string }).limit ?? "100");
    return store.getHistory(undefined, limit);
  });
  app.get("/api/history/:providerId", async (request) => {
    const params = request.params as { providerId: string };
    const limit = Number((request.query as { limit?: string }).limit ?? "100");
    return store.getHistory(params.providerId, limit);
  });
  app.get("/api/resets/:providerId", async (request) => {
    const params = request.params as { providerId: string };
    const limit = Number((request.query as { limit?: string }).limit ?? "50");
    return store.getResetEvents(params.providerId, limit);
  });
  app.get("/api/chart-data", async (request) => {
    const hours = Number((request.query as { hours?: string }).hours ?? "24");
    return getChartData(hours);
  });
  app.get("/api/export", async (request, reply) => {
    const query = request.query as { format?: "csv" | "json"; days?: string };
    const format = query.format === "csv" ? "csv" : "json";
    const days = Number(query.days ?? "7");
    const payload = await store.exportHistory(format, days);
    reply.header("content-type", format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8");
    return reply.send(payload);
  });
  app.get("/api/provider-catalog", () => PROVIDER_CATALOG);
  app.get("/api/themes", () => THEME_CATALOG);
  app.get("/api/openapi.json", () => openApiDocument);

  const webRoot = path.resolve(process.cwd(), "apps", "web", "dist");
  if (await staticAppExists(webRoot)) {
    await app.register(fastifyStatic, {
      root: webRoot,
      wildcard: false,
    });
    app.get("/*", (_request, reply) => reply.sendFile("index.html"));
  }

  return app;
}

export async function startServer() {
  await store.ensureInitialized();
  await store.saveMonitorInfo({
    port: MONITOR_PORT,
    startedAt: startedAt.toISOString(),
    processId: process.pid,
    debugMode: false,
    machineName: process.env.COMPUTERNAME ?? "unknown",
    userName: process.env.USERNAME ?? "unknown",
    version: packageJson.version,
    appDataPath: store.paths.dataDir,
    errors: [],
  });
  const app = await createServer();
  await app.listen({ host: MONITOR_HOST, port: MONITOR_PORT });
  return app;
}

startServer().catch((error) => {
  console.error(error);
  process.exit(1);
});
