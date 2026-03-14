# Architecture

## Product Model

The rewrite is `local-first`.

- The monitor runs as a local process.
- SQLite is the source of truth.
- The web UI, desktop shell, and CLI all speak to the same local monitor.

In local development, the typical setup is the monitor on `http://127.0.0.1:5079` and the Vite web app on `http://127.0.0.1:5173`.

## Application Layers

### Core

`packages/core` contains:

- domain types
- provider catalog
- theme catalog
- default preferences

Everything else builds on these exports.

### Monitor

`apps/monitor` owns:

- lifecycle and health reporting
- tRPC router mounting
- REST compatibility endpoints
- static hosting of the built web UI
- refresh, history, export, scan, diagnostics, and notification flows

### Persistence

`packages/db` owns:

- SQLite bootstrap
- schema creation
- JSON migration
- repositories and store APIs

Tables currently include provider configs, provider models, preferences, usage snapshots, reset events, notification events, and monitor runtime.

### Providers

`packages/providers` owns:

- key discovery
- notification adapter helpers
- quiet-hours logic
- snapshot generation
- CSV export

The refresh layer is centralized here so deterministic snapshots can later be replaced by real provider adapters without changing the UI, CLI, or monitor contract.

### UI

`packages/ui` contains the shared React application used by web and desktop.

### Shells

- `apps/web` mounts the shared UI with a tRPC browser client
- `apps/desktop-electron` provides tray, window, and preload wiring
- `apps/cli` provides `act`

## Contract Strategy

The repo uses a hybrid API strategy:

- `tRPC` for internal TypeScript-first consumers
- `REST + OpenAPI` for inspectability, export, diagnostics, and scripting

The source of truth for both is `packages/api-contract`.
