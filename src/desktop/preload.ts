import { contextBridge, ipcRenderer } from "electron";

declare global {
  interface Window {
    __ACT_DESKTOP__?: boolean;
  }
}

window.__ACT_DESKTOP__ = true;

contextBridge.exposeInMainWorld("actDesktop", {
  getRuntime: () => ipcRenderer.invoke("desktop:get-runtime"),
  showSettings: () => ipcRenderer.invoke("desktop:show-settings"),
  hideWindow: () => ipcRenderer.invoke("desktop:hide"),
  closeWindow: () => ipcRenderer.invoke("desktop:close"),
  setAlwaysOnTop: (value: boolean) => ipcRenderer.invoke("desktop:set-always-on-top", value),
  openExternal: (href: string) => ipcRenderer.invoke("desktop:open-external", href),
});
