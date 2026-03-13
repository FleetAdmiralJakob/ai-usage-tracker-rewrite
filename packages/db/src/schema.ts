import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const providerConfigsTable = sqliteTable("provider_configs", {
  providerId: text("provider_id").primaryKey(),
  apiKey: text("api_key").notNull(),
  type: text("type").notNull(),
  planType: text("plan_type").notNull(),
  limit: real("quota_limit"),
  baseUrl: text("base_url"),
  showInTray: integer("show_in_tray", { mode: "boolean" }).notNull(),
  enableNotifications: integer("enable_notifications", { mode: "boolean" }).notNull(),
  enabledSubTrays: text("enabled_sub_trays").notNull(),
  authSource: text("auth_source").notNull(),
  description: text("description"),
});

export const providerModelsTable = sqliteTable("provider_models", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  providerId: text("provider_id").notNull(),
  modelId: text("model_id").notNull(),
  label: text("label"),
  limit: real("model_limit"),
});

export const preferencesTable = sqliteTable("preferences", {
  id: integer("id").primaryKey(),
  payload: text("payload").notNull(),
});

export const usageSnapshotsTable = sqliteTable("usage_snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  providerId: text("provider_id").notNull(),
  providerName: text("provider_name").notNull(),
  fetchedAt: text("fetched_at").notNull(),
  payload: text("payload").notNull(),
});

export const resetEventsTable = sqliteTable("reset_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  providerId: text("provider_id").notNull(),
  providerName: text("provider_name").notNull(),
  previousResetTime: text("previous_reset_time"),
  nextResetTime: text("next_reset_time"),
  timestamp: text("timestamp").notNull(),
});

export const notificationEventsTable = sqliteTable("notification_events", {
  key: text("key").primaryKey(),
  createdAt: text("created_at").notNull(),
});

export const monitorRuntimeTable = sqliteTable("monitor_runtime", {
  id: integer("id").primaryKey(),
  payload: text("payload").notNull(),
});
