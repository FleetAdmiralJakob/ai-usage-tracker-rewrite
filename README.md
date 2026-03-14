# AI Usage Tracker Rewrite

Modern TypeScript rewrite of the original AI Consumption Tracker.

This repo is a local-first monorepo with one shared domain model, one local monitor service, one shared React UI, an Electron desktop shell, and the `act` CLI.

## Stack

- TypeScript 5.8
- React 19
- Vite 8
- Fastify 5
- tRPC 11
- SQLite + `better-sqlite3`
- Drizzle ORM
- Electron
- pnpm workspaces
- Turborepo
- Biome 2
- ESLint 9 flat config
- Vitest
- Playwright

## Workspace

- `apps/monitor`: local REST + tRPC monitor service
- `apps/web`: browser UI
- `apps/desktop-electron`: tray/dashboard desktop shell
- `apps/cli`: `act` CLI
- `packages/core`: shared types, provider catalog, themes, defaults
- `packages/config`: app paths and monitor config
- `packages/providers`: discovery, notification, usage snapshot logic
- `packages/db`: SQLite store and Drizzle-backed repositories
- `packages/api-contract`: Zod schemas, tRPC router, OpenAPI document
- `packages/ui`: shared React UI
- `packages/testing`: reusable test helpers

## Commands

- `pnpm dev`: run the default local app stack (`@act/monitor` + `@act/web`)
- `pnpm build`: build the workspace
- `pnpm lint`: run ESLint across packages that expose lint scripts
- `pnpm typecheck`: run TypeScript checks
- `pnpm test`: run Vitest suites
- `pnpm e2e`: run Playwright against monitor + web
- `pnpm openapi`: regenerate [docs/openapi.json](/F:/programming-projects/ai-usage-tracker-rewrite/docs/openapi.json)
- `pnpm check`: lint + typecheck + unit tests + e2e

## Development

Install dependencies first:

```bash
pnpm install
```

Run the default local development stack from the repo root:

```bash
pnpm dev
```

`pnpm dev` starts the same two long-running services as the most common local workflow. If you prefer separate terminals, run:

```bash
pnpm --filter @act/monitor dev
pnpm --filter @act/web dev
```

Default local endpoints:

- web UI: `http://127.0.0.1:5173`
- monitor API: `http://127.0.0.1:5079`

Electron currently expects a built main process entry in `dist/main.cjs`, so build it once before starting its dev script:

```bash
pnpm --filter @act/desktop-electron build
pnpm --filter @act/desktop-electron dev
```

## Contract

The monitor exposes a hybrid contract:

- `tRPC` is the primary internal API for the web app, Electron shell, and CLI
- `REST` remains available for export, diagnostics, automation, and external tooling

OpenAPI is generated from the shared contract package and is available at:

- runtime: `/api/openapi.json`
- static doc: [docs/openapi.json](/F:/programming-projects/ai-usage-tracker-rewrite/docs/openapi.json)

## Storage

The rewrite uses SQLite as the system of record. On first run, the monitor imports any legacy JSON state file into the database and writes a backup beside it.

## Current Scope

The app surface is feature-complete across dashboard, settings, history, charts, provider config, export, tray controls, and CLI flows.

Provider refresh remains deterministic and local-first today. The adapter layer is centralized in [packages/providers/src/index.ts](/F:/programming-projects/ai-usage-tracker-rewrite/packages/providers/src/index.ts), so real vendor integrations can be swapped in without changing the rest of the architecture.

## Docs

- [Architecture](/F:/programming-projects/ai-usage-tracker-rewrite/docs/ARCHITECTURE.md)
- [API](/F:/programming-projects/ai-usage-tracker-rewrite/docs/API.md)
