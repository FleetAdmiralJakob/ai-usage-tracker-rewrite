import path from "node:path";
import { spawn } from "node:child_process";
import { app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, shell } from "electron";
import type { ProviderConfig, ProviderUsage } from "../shared/types";
import { MONITOR_URL } from "../shared/types";

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
const providerTrays = new Map<string, Tray>();

function isDevServerAvailable(): boolean {
  return !app.isPackaged;
}

function resolveAgentEntry(): string {
  return path.resolve(app.getAppPath(), "dist", "agent", "index.cjs");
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
  const agentEntry = resolveAgentEntry();
  launchDetachedNode(agentEntry);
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
    transparent: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(app.getAppPath(), "dist", "desktop", "preload.cjs"),
      contextIsolation: true,
      sandbox: false,
    },
  });

  if (isDevServerAvailable()) {
    await window.loadURL(`http://127.0.0.1:5173/#${hash}`);
  } else {
    await window.loadFile(path.join(app.getAppPath(), "dist", "web", "index.html"), { hash });
  }

  window.on("blur", async () => {
    try {
      const preferences = await getJson<{ stayOpen: boolean }>("/api/preferences");
      if (!preferences.stayOpen) {
        window.hide();
      }
    } catch {
      // ignore
    }
  });

  return window;
}

function navigate(hash: string) {
  if (!mainWindow) {
    return;
  }
  void mainWindow.webContents.executeJavaScript(`window.location.hash = ${JSON.stringify(hash)};`, true);
}

function buildTrayMenu(): Electron.Menu {
  return Menu.buildFromTemplate([
    { label: "Show / Hide Dashboard", click: () => (mainWindow?.isVisible() ? mainWindow.hide() : mainWindow?.show()) },
    { label: "Open Settings", click: () => navigate("/settings") },
    { label: "Refresh", click: () => void post("/api/refresh") },
    { type: "separator" },
    { label: "Exit", click: () => app.quit() },
  ]);
}

async function syncProviderTrays() {
  if (!(await monitorHealthy())) {
    return;
  }
  const [config, usage] = await Promise.all([
    getJson<ProviderConfig[]>("/api/config"),
    getJson<ProviderUsage[]>("/api/usage"),
  ]);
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
        { label: "Open Dashboard", click: () => mainWindow?.show() },
      ]),
    );
    providerTrays.set(providerId, providerTray);
  }
}

async function createAppShell() {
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

ipcMain.handle("desktop:get-runtime", async () => ({
  isDesktop: true,
  appVersion: app.getVersion(),
}));
ipcMain.handle("desktop:show-settings", async () => navigate("/settings"));
ipcMain.handle("desktop:hide", async () => mainWindow?.hide());
ipcMain.handle("desktop:close", async () => mainWindow?.hide());
ipcMain.handle("desktop:set-always-on-top", async (_event, value: boolean) => mainWindow?.setAlwaysOnTop(value));
ipcMain.handle("desktop:open-external", async (_event, href: string) => shell.openExternal(href));

app.whenReady().then(() => {
  void createAppShell();
});

app.on("window-all-closed", () => {
  // Keep the tray app running after the dashboard window is hidden.
});
