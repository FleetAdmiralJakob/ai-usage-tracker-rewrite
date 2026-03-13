import fs from "node:fs/promises";
import path from "node:path";
import fastify from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import packageJson from "../../package.json";
import { THEME_CATALOG, PROVIDER_CATALOG } from "../shared/catalog";
import { MONITOR_HOST, MONITOR_PORT } from "../shared/types";
import { TrackerStore, downsampleHistory } from "../shared/state";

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

export async function createServer() {
  const app = fastify({ logger: false });
  await app.register(cors, { origin: true });

  app.get("/api/health", async () => ({
    status: "ok" as const,
    uptimeMs: Date.now() - startedAt.getTime(),
    startedAt: startedAt.toISOString(),
  }));

  app.get("/api/diagnostics", async () => store.getDiagnostics(packageJson.version));
  app.get("/api/usage", async () => store.getLatestUsage());
  app.get("/api/usage/:providerId", async (request, reply) => {
    const usage = (await store.getLatestUsage()).find((entry) => entry.providerId === (request.params as { providerId: string }).providerId);
    if (!usage) {
      return reply.status(404).send({ message: "Provider not found" });
    }
    return usage;
  });
  app.post("/api/refresh", async () => ({ message: `Refreshed ${(await store.refreshAll()).length} providers.` }));
  app.post("/api/notifications/test", async () => ({ message: "Notification request queued." }));
  app.get("/api/config", async () => (await store.load()).providers);
  app.post("/api/config", async (request) => {
    const saved = await store.upsertProviderConfig(request.body as never);
    return { message: `Saved ${saved.providerId}.` };
  });
  app.delete("/api/config/:providerId", async (request) => {
    await store.removeProviderConfig((request.params as { providerId: string }).providerId);
    return { message: "Removed provider config." };
  });
  app.get("/api/preferences", async () => (await store.load()).preferences);
  app.post("/api/preferences", async (request) => store.updatePreferences(request.body as never));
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
    const cutoff = Date.now() - hours * 60 * 60 * 1000;
    const history = (await store.getHistory(undefined, 3000)).filter((entry) => new Date(entry.fetchedAt).getTime() >= cutoff);
    return {
      chartData: downsampleHistory(history, 200),
      resetEvents: (await store.getResetEvents(undefined, 300)).filter((entry) => new Date(entry.timestamp).getTime() >= cutoff),
    };
  });
  app.get("/api/export", async (request, reply) => {
    const query = request.query as { format?: "csv" | "json"; days?: string };
    const format = query.format === "csv" ? "csv" : "json";
    const days = Number(query.days ?? "7");
    const payload = await store.exportHistory(format, days);
    reply.header("content-type", format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8");
    return reply.send(payload);
  });
  app.get("/api/provider-catalog", async () => PROVIDER_CATALOG);
  app.get("/api/themes", async () => THEME_CATALOG);

  const webRoot = path.resolve(process.cwd(), "dist", "web");
  if (await staticAppExists(webRoot)) {
    await app.register(fastifyStatic, {
      root: webRoot,
      wildcard: false,
    });
    app.get("/", async (_request, reply) => reply.sendFile("index.html"));
    app.get("/*", async (_request, reply) => reply.sendFile("index.html"));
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
