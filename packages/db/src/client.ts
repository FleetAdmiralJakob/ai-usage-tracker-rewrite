import fs from "node:fs/promises";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { getAppPaths } from "@act/config";
import * as schema from "./schema";

export type TrackerDatabase = ReturnType<typeof drizzle<typeof schema>>;
export interface DatabaseHandle {
  sqlite: Database.Database;
  db: TrackerDatabase;
}

export async function createDatabase(paths = getAppPaths()): Promise<DatabaseHandle> {
  await fs.mkdir(paths.dataDir, { recursive: true });
  const sqlite = new Database(paths.databaseFile);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS provider_configs (
      provider_id TEXT PRIMARY KEY,
      api_key TEXT NOT NULL,
      type TEXT NOT NULL,
      plan_type TEXT NOT NULL,
      quota_limit REAL,
      base_url TEXT,
      show_in_tray INTEGER NOT NULL,
      enable_notifications INTEGER NOT NULL,
      enabled_sub_trays TEXT NOT NULL,
      auth_source TEXT NOT NULL,
      description TEXT
    );
    CREATE TABLE IF NOT EXISTS provider_models (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      label TEXT,
      model_limit REAL
    );
    CREATE TABLE IF NOT EXISTS preferences (
      id INTEGER PRIMARY KEY,
      payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS usage_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_id TEXT NOT NULL,
      provider_name TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reset_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_id TEXT NOT NULL,
      provider_name TEXT NOT NULL,
      previous_reset_time TEXT,
      next_reset_time TEXT,
      timestamp TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notification_events (
      key TEXT PRIMARY KEY,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monitor_runtime (
      id INTEGER PRIMARY KEY,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS usage_snapshots_provider_id_fetched_at_idx ON usage_snapshots(provider_id, fetched_at);
    CREATE INDEX IF NOT EXISTS usage_snapshots_fetched_at_idx ON usage_snapshots(fetched_at);
    CREATE INDEX IF NOT EXISTS reset_events_provider_id_timestamp_idx ON reset_events(provider_id, timestamp);
  `);

  return {
    sqlite,
    db: drizzle(sqlite, { schema }),
  };
}
