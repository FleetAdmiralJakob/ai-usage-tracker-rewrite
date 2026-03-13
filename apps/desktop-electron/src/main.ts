import path from "node:path";
import { spawn } from "node:child_process";
import { app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, shell } from "electron";
import { MONITOR_URL } from "@act/config";
import type { ProviderConfig, ProviderUsage } from "@act/core";

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
const providerTrays = new Map<string, Tray>();

function isDevServerAvailable(): boolean {
  return !app.isPackaged;
}

function resolveMonitorEntry(): string {
  return path.resolve(app.getAppPath(), "apps", "monitor", "dist", "index.cjs");
}

function resolvePreloadEntry(): string {
  return path.resolve(app.getAppPath(), "apps", "desktop-electron", "dist", "preload.cjs");
}

function resolveWebEntry(): string {
  return path.resolve(app.getAppPath(), "apps", "web", "dist", "index.html");
}

function launchDetachedNode(scriptPath: string): void {
  if (process.platform === "win32") {
    spawn("cmd.exe", ["/c", "start", "\"\"", "/b", process.execPath, scriptPath], {
      cwd: app.getAppPath(),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
    return;
  }

  spawn(process.execPath, [scriptPath], {
    detached: true,
    stdio: "ignore",
    cwd: app.getAppPath(),
  }).unref();
}

async function monitorHealthy(): Promise<boolean> {
  try {
    const response = await fetch(`${MONITOR_URL}/api/health`);
    return response.ok;
  } catch {
    return false;
  }
}

async function startMonitorIfNeeded(): Promise<void> {
  if (await monitorHealthy()) {
    return;
  }
  launchDetachedNode(resolveMonitorEntry());
}

function buildBarIcon(label: string, percent: number): Electron.NativeImage {
  const safePercent = Math.max(0, Math.min(100, percent));
  const color = safePercent >= 90 ? "#d9485f" : safePercent >= 60 ? "#f59e0b" : "#3ecf8e";
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32">
      <rect x="0" y="0" width="32" height="32" rx="8" fill="#111317"/>
      <rect x="6" y="22" width="20" height="4" rx="2" fill="#2f3640"/>
      <rect x="6" y="22" width="${(20 * safePercent) / 100}" height="4" rx="2" fill="${color}"/>
      <text x="16" y="16" text-anchor="middle" font-size="12" font-family="Arial" fill="#f8fafc">${label}</text>
    </svg>
  `;
  return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`);
}

async function getJson<T>(pathname: string): Promise<T> {
  const response = await fetch(`${MONITOR_URL}${pathname}`);
  return response.json() as Promise<T>;
}

async function post(pathname: string): Promise<void> {
  await fetch(`${MONITOR_URL}${pathname}`, { method: "POST" });
}

async function createMainWindow(hash = "/"): Promise<BrowserWindow> {
  const window = new BrowserWindow({
    width: 460,
    height: 680,
    frame: false,
    titleBarStyle: "hidden",
    backgroundColor: "#111111",
    autoHideMenuBar: true,
    webPreferences: {
      preload: resolvePreloadEntry(),
      contextIsolation: true,
      sandbox: false,
    },
  });

  if (isDevServerAvailable()) {
    await window.loadURL(`http://127.0.0.1:5173/#${hash}`);
  } else {
    await window.loadFile(resolveWebEntry(), { hash });
  }

  window.on("blur", () => {
    void (async () => {
      try {
        const preferences = await getJson<{ stayOpen: boolean }>("/api/preferences");
        if (!preferences.stayOpen) {
          window.hide();
        }
      } catch {
        // ignore
      }
    })();
  });

  return window;
}

function navigate(hash: string): void {
  if (!mainWindow) {
    return;
  }
  void mainWindow.webContents.executeJavaScript(`window.location.hash = ${JSON.stringify(hash)};`, true);
}

function buildTrayMenu(): Electron.Menu {
  return Menu.buildFromTemplate([
    {
      label: "Show / Hide Dashboard",
      click: () => {
        if (mainWindow?.isVisible()) {
          mainWindow.hide();
        } else {
          mainWindow?.show();
        }
      },
    },
    {
      label: "Open Settings",
      click: () => {
        navigate("/settings");
      },
    },
    {
      label: "Refresh",
      click: () => {
        void post("/api/refresh");
      },
    },
    { type: "separator" },
    {
      label: "Exit",
      click: () => {
        app.quit();
      },
    },
  ]);
}

async function syncProviderTrays(): Promise<void> {
  if (!(await monitorHealthy())) {
    return;
  }
  const [config, usage] = await Promise.all([getJson<ProviderConfig[]>("/api/config"), getJson<ProviderUsage[]>("/api/usage")]);
  const visibleProviderIds = new Set(config.filter((provider) => provider.showInTray).map((provider) => provider.providerId));

  for (const [providerId, currentTray] of providerTrays) {
    if (!visibleProviderIds.has(providerId)) {
      currentTray.destroy();
      providerTrays.delete(providerId);
    }
  }

  for (const providerId of visibleProviderIds) {
    const item = usage.find((entry) => entry.providerId === providerId);
    if (!item) {
      continue;
    }
    const usedPercent = item.isQuotaBased ? 100 - item.requestsPercentage : item.requestsPercentage;
    const providerTray = providerTrays.get(providerId) ?? new Tray(buildBarIcon(item.providerName[0] ?? "A", usedPercent));
    providerTray.setImage(buildBarIcon(item.providerName[0] ?? "A", usedPercent));
    providerTray.setToolTip(`${item.providerName}: ${usedPercent.toFixed(0)}% used`);
    providerTray.setContextMenu(
      Menu.buildFromTemplate([
        { label: item.providerName, enabled: false },
        { label: item.description, enabled: false },
        { type: "separator" },
        {
          label: "Open Dashboard",
          click: () => {
            mainWindow?.show();
          },
        },
      ]),
    );
    providerTrays.set(providerId, providerTray);
  }
}

async function createAppShell(): Promise<void> {
  await startMonitorIfNeeded();
  mainWindow = await createMainWindow("/");
  tray = new Tray(buildBarIcon("AI", 48));
  tray.setToolTip("AI Usage Tracker");
  tray.setContextMenu(buildTrayMenu());
  tray.on("click", () => {
    if (!mainWindow) {
      return;
    }
    if (mainWindow.isVisible()) {
      mainWindow.hide();
    } else {
      mainWindow.show();
      mainWindow.focus();
    }
  });
  setInterval(() => {
    void syncProviderTrays();
  }, 30_000);
  void syncProviderTrays();
}

ipcMain.handle("desktop:get-runtime", () => ({
  isDesktop: true,
  appVersion: app.getVersion(),
}));
ipcMain.handle("desktop:show-settings", () => {
  navigate("/settings");
});
ipcMain.handle("desktop:hide", () => {
  mainWindow?.hide();
});
ipcMain.handle("desktop:close", () => {
  mainWindow?.hide();
});
ipcMain.handle("desktop:set-always-on-top", (_event, value: boolean) => {
  mainWindow?.setAlwaysOnTop(value);
});
ipcMain.handle("desktop:open-external", (_event, href: string) => shell.openExternal(href));

void app
  .whenReady()
  .then(() => createAppShell())
  .catch((error: unknown) => {
    console.error(error);
    app.quit();
  });

app.on("window-all-closed", () => {
  // Keep the tray app running after the dashboard window is hidden.
});
