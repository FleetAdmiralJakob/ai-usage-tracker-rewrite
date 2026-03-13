import React from "react";
import ReactDOM from "react-dom/client";
import { createTRPCProxyClient, httpBatchLink } from "@trpc/client";
import { BrowserRouter, HashRouter } from "react-router-dom";
import type { AppRouter } from "@act/api-contract";
import type { AppPreferences, ChartDataResponse, DiagnosticsResponse, ProviderConfig, ProviderUsage } from "@act/core";
import { TrackerApp, type TrackerClient } from "@act/ui";

declare global {
  interface Window {
    actDesktop?: {
      getRuntime: () => Promise<{ isDesktop: boolean; appVersion: string }>;
      showSettings: () => Promise<void>;
      hideWindow: () => Promise<void>;
      closeWindow: () => Promise<void>;
      setAlwaysOnTop: (value: boolean) => Promise<void>;
      openExternal: (href: string) => Promise<void>;
    };
    __ACT_DESKTOP__?: boolean;
  }
}

const trpc = createTRPCProxyClient<AppRouter>({
  links: [
    httpBatchLink({
      url: "/trpc",
    }),
  ],
});

const client: TrackerClient = {
  getUsage: () => trpc.usage.list.query() as Promise<ProviderUsage[]>,
  getConfig: () => trpc.config.list.query() as Promise<ProviderConfig[]>,
  getPreferences: () => trpc.preferences.get.query() as Promise<AppPreferences>,
  getHistory: (limit) => trpc.history.list.query({ limit: limit ?? 100 }) as Promise<ProviderUsage[]>,
  getDiagnostics: () => trpc.diagnostics.query() as Promise<DiagnosticsResponse>,
  getChartData: (hours) => trpc.history.chartData.query({ hours: hours ?? 48 }) as Promise<ChartDataResponse>,
  savePreferences: (patch) => trpc.preferences.update.mutate(patch) as Promise<AppPreferences>,
  saveProvider: async (config) => {
    await trpc.config.upsert.mutate(config);
  },
  removeProvider: async (providerId) => {
    await trpc.config.remove.mutate({ providerId });
  },
  scanKeys: async () => {
    await trpc.actions.scanKeys.mutate();
  },
  refresh: async () => {
    await trpc.actions.refresh.mutate();
  },
  testNotification: async () => {
    await trpc.actions.testNotification.mutate();
  },
};

const Router = window.__ACT_DESKTOP__ ? HashRouter : BrowserRouter;

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Router>
      <TrackerApp client={client} />
    </Router>
  </React.StrictMode>,
);
