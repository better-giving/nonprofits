# Contributing

Setup for working on the service behind [nonprofits.better.giving](https://nonprofits.better.giving). Using the API is in the [README](README.md).

## Prerequisites

- Node 24 (`.nvmrc`)
- pnpm, the version in `package.json`'s `packageManager`: `corepack enable` provides it

```sh
pnpm install --frozen-lockfile
```

## Layout

- `packages/core`: lookup and search, shared by REST and MCP
- `packages/db`: app database migrations, the data database schema and search index
- `packages/api`: the Hono app on a Cloudflare Worker: REST, MCP, admin endpoints, and the daily maintenance its Cron Trigger runs
- `packages/import`: the Node job that builds each month's IRS data and publishes it to Turso
- `packages/cli`: API key admin

Dependency versions live in the `catalog` in `pnpm-workspace.yaml`.

## Checks

```sh
pnpm check
```

Biome, every package's typecheck, then the Vitest suite; CI runs the same. Before a commit, `pnpm exec biome check .` and `pnpm typecheck` are the quick pair. `pnpm format <paths>` formats only the paths given. [TESTING.md](TESTING.md) covers how the suite is laid out.

## Run the API

```sh
pnpm --filter @nonprofits/api dev                    # http://localhost:8787 (PORT to change)
curl http://localhost:8787/v1/orgs/530196605
```

With nothing configured it serves the eight orgs in `packages/db/fixtures/seed.sql` from temporary databases, deleted on exit. The dev server is a Node process with in-memory limiters and cache; no proxy sets `cf-connecting-ip` on its requests, so every keyless caller counts as one client. Send the header to act as another.

## Build the Worker

```sh
pnpm --filter @nonprofits/api build     # cf build: Vite+ and @cloudflare/vite-plugin
```

The deployed api is the Worker `src/worker.ts` exports, configured in `packages/api/cloudflare.config.ts` (name, Cron Trigger, rate-limit bindings, secrets) and built by `cf` over `packages/api/vite.config.ts`. The output is in `packages/api/.cloudflare/output`, gitignored. Wrangler isn't used: no `wrangler.*` file, no `wrangler` dependency. `cf` is a devDependency so Workers Builds can run `cf deploy`.

To try MCP against it:

```sh
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --method tools/list
```

## API keys, locally

The admin endpoints stay off until `packages/api/.env.local` (gitignored; the CLI reads it too) sets `ADMIN_TOKEN` and `BETTER_AUTH_SECRET`. Write it, restart the dev server, then:

```sh
printf 'ADMIN_TOKEN=%s\nBETTER_AUTH_SECRET=%s\n' "$(openssl rand -base64 32)" "$(openssl rand -base64 32)" > packages/api/.env.local
pnpm --filter @nonprofits/cli keys create --email <owner-email> [--name <name>]   # prints the key once
curl -H "Authorization: Bearer <key>" http://localhost:8787/v1/orgs/530196605
pnpm --filter @nonprofits/cli keys list
pnpm --filter @nonprofits/cli keys set-limit <key-id> --daily 500 --per-minute 60
pnpm --filter @nonprofits/cli keys revoke <key-id>
```

`packages/api/.env.example` lists every variable the api reads. Against the deployed api, set `NONPROFITS_URL` and `ADMIN_TOKEN` in the shell; they win over `.env.local`.

## Real data, locally

```sh
pnpm --filter @nonprofits/db migrate                                         # once: .turso/app.db
pnpm --filter @nonprofits/import irs build --efile-batch 2026_TEOS_XML_03A   # a partial file, quick
pnpm --filter @nonprofits/import irs refresh                                 # the whole month: ~10 GB of downloads
pnpm --filter @nonprofits/api dev                                            # serves what refresh published
```

With `TURSO_APP_DB_URL` unset, `refresh` publishes to local files under `.turso/`, and the dev server serves them. `irs build` builds `data/nonprofits.db` without publishing.

## Monthly import

`.github/workflows/import.yml` runs `irs refresh` against Turso on the 3rd of each month, with daily catch-ups on the 4th to the 7th; each run skips the import once this UTC month's build is live. Run it by hand from the Actions tab: **force** imports anyway, and **force_verify_failure** is a dry run that builds and checks everything, then publishes nothing, whatever the month's state. A failed run, and from the 5th a run that finds nothing switched this month, comments on the open "Monthly IRS import failed" issue, or opens one.

## Deploy your own

From a fork, on your own Cloudflare and Turso accounts: [docs/deploy.md](docs/deploy.md).

## License

MIT, see [LICENSE](LICENSE).
