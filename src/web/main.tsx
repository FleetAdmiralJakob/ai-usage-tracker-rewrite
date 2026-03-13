import "@fontsource/fraunces/600.css";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, HashRouter } from "react-router-dom";
import { App } from "./App";
import "./styles/app.css";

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

const Router = window.__ACT_DESKTOP__ ? HashRouter : BrowserRouter;

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Router>
      <App />
    </Router>
  </React.StrictMode>,
);
