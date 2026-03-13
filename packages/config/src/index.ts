import path from "node:path";
import envPathsImport from "env-paths";

export const APP_ID = "ai-usage-tracker";
export const MONITOR_PORT = 5079;
export const MONITOR_HOST = "127.0.0.1";
export const MONITOR_URL = `http://${MONITOR_HOST}:${MONITOR_PORT}`;
export const HISTORY_RETENTION = 5000;

export interface AppPaths {
  dataDir: string;
  databaseFile: string;
  legacyStateFile: string;
  monitorFile: string;
}

const envPaths = (typeof envPathsImport === "function" ? envPathsImport : (envPathsImport as { default?: typeof envPathsImport }).default)!;

export function getAppPaths(): AppPaths {
  const resolved = envPaths(APP_ID, { suffix: "" });
  const dataDir = resolved.data;
  return {
    dataDir,
    databaseFile: path.join(dataDir, "tracker.sqlite"),
    legacyStateFile: path.join(dataDir, "tracker-state.json"),
    monitorFile: path.join(dataDir, "monitor.json"),
  };
}
