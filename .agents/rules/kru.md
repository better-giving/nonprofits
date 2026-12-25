<!-- kru v0.287.0 · derived 2026-12-17 · `skills/setup/SKILL.md` to re-derive -->

Load **`skills/lead/SKILL.md`** before building, reviewing, or dispatching a seat — it carries how the
team works.

## Team

- **api** → `kru:hono-builder` — `packages/api`, `packages/core` (`hono` 4.13.28, `@modelcontextprotocol/server` 2.6.0 in `pnpm-workspace.yaml` catalog): Hono app serving `/v1`, `/mcp`, admin routes, daily maintenance, and lookup/search logic
- **platform** → `kru:cloudflare-builder` — `packages/api/cloudflare.config.ts`, `packages/api/vite.config.ts`, `packages/api/.env.example`, `packages/api/src/worker.ts`, `packages/api/src/worker-handler.ts`, `packages/api/src/workers-limiter.ts`, `packages/api/src/workers-limiter.test.ts`, `packages/api/src/search-cache.ts`, `packages/api/src/search-cache.test.ts`, `packages/api/src/production.ts`, `packages/api/src/deploy.test.ts` (`cf` 1.4.0, `@cloudflare/vite-plugin` 2.0.3, `vite-plus` 1.12.0): Workers deploy, Cron Trigger, rate-limit bindings, Cache API, production env wiring
- **data** → `kru:turso-specialist` — `packages/db`, `packages/api/src/data-db.ts`, `packages/api/src/dev-databases.ts`, `packages/api/src/dev-databases.test.ts`, `packages/api/src/org-reader.ts`, `packages/api/src/org-searcher.ts`, `packages/api/src/rows.ts`, `packages/api/src/count.ts`, `packages/api/src/served-data.test.ts` (`@libsql/client` 0.18.0): schema, migrations, served-database pointer, and libSQL queries
- **keys** → `kru:better-auth-specialist` — `packages/api/src/auth.ts`, `packages/api/src/auth.generate.ts`, `packages/api/src/auth.generate.test.ts`, `packages/api/src/authorize.ts`, `packages/api/src/key-store.ts`, `packages/api/src/libsql-dialect.ts`, `packages/api/src/secret.ts` (`better-auth` and `@better-auth/api-key` 1.7.32, `kysely` 0.29.6): API-key storage and authorization
- **cli** → `kru:node-developer` — `packages/import`, `packages/cli`, `.github/workflows/import.yml` (Node 24 `.nvmrc`; `csv-parse` 7.0.3, `@zip.js/zip.js` 2.18.2, `fflate` 0.8.3, `saxes` 6.0.0, `undici` 7.30.5): monthly IRS bulk-file job and API-key admin CLI
- **tooling** → `kru:toolchain-engineer` — `pnpm-workspace.yaml`, `package.json`, `biome.json`, `vitest.config.ts`, `.github/workflows/ci.yml` (`@biomejs/biome` 2.6.12, `pnpm` 12.30.1, `vite-plus` 1.12.0): workspace catalog, Biome, Vitest config, CI
- **skills** → `kru:vitest`, `kru:zod`, `kru:vite-plus`, `kru:api-design` — `vitest` 5.1.2, `zod` 4.6.7, `vite-plus` 1.12.0 (`pnpm-workspace.yaml` catalog), `/v1` routes and minted API keys (`packages/api`)
- **mcp** → `turso` (`mcp.turso.ai`) — required by `kru:turso-specialist` (`SOURCES.md`); wire per harness

A slice reaching a stack no seat above covers is a question for the user, naming the seat it would
need — never a nearby seat pressed into the gap.
