# API

## Primary Contract

Internal app clients use tRPC:

- web UI
- Electron shell
- CLI

The router is defined in [packages/api-contract/src/index.ts](/F:/programming-projects/ai-usage-tracker-rewrite/packages/api-contract/src/index.ts).

## REST Surface

In local development, the monitor listens on `http://127.0.0.1:5079`.

The monitor also exposes REST endpoints under `/api` for:

- health checks
- diagnostics
- usage snapshots
- provider config
- preferences
- history and resets
- chart data
- export
- key discovery
- notification testing
- metadata

## OpenAPI

The REST contract is published in two places:

- runtime endpoint: `/api/openapi.json`
- generated file: [docs/openapi.json](/F:/programming-projects/ai-usage-tracker-rewrite/docs/openapi.json)

Regenerate the static file with:

```bash
pnpm openapi
```

For day-to-day local development, start the monitor and web app with:

```bash
pnpm --filter @act/monitor dev
pnpm --filter @act/web dev
```
