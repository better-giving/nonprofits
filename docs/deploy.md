# Deploy your own

This guide takes a fork of this repository to a running copy on your own Cloudflare and Turso accounts: the api serving REST and MCP from a Cloudflare Worker, Turso databases holding the keys and the IRS data, a monthly GitHub Actions import that rebuilds the data, and API keys you issue with the CLI.

Commands run from the repository root. Replace every `<placeholder>`. Steps 2 to 11 act on your Turso, GitHub and Cloudflare accounts; nothing in this repository runs them for you.

## Before you start

- **Cloudflare account.** The api is one Worker, `nonprofits-api`, built with Vite+ and deployed with the [`cf` CLI](https://developers.cloudflare.com/cf/) from `packages/api/cloudflare.config.ts`. The same file sets its daily Cron Trigger and its four rate-limit bindings. Check the [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) for your plan first: the Free plan caps CPU time at 10 ms a request, and the Paid plan allows far more.
- **Turso account on the free plan.** It holds the data with little room to spare: [The free Turso plan](#the-free-turso-plan) below says what it allows and what happens at its limits.
- **GitHub account** with a fork of this repository.
- **Node 24** (`.nvmrc`), **pnpm** (the version in `package.json`'s `packageManager`; `corepack enable` provides it), `git`, `openssl`, and the [Turso CLI](https://docs.turso.tech/cli/installation). The [GitHub CLI](https://cli.github.com) is optional (step 5 shows its commands beside the dashboard's). The `cf` CLI comes with `pnpm install`, as a devDependency of `packages/api`.

Secrets never go in the repository: it is public, and so is your fork. Each lives in one of three places:

| Secret | Where it lives | What it's for |
| --- | --- | --- |
| `TURSO_APP_DB_URL`, `TURSO_APP_DB_TOKEN`, `TURSO_DATA_DB_TOKEN`, `IP_HASH_SECRET`, `BETTER_AUTH_SECRET`, `ADMIN_TOKEN`, `GITHUB_DISPATCH_TOKEN` | Worker secrets on `nonprofits-api` | The deployed api; `packages/api/.env.example` says what each one does |
| `TURSO_APP_DB_URL`, `TURSO_APP_DB_TOKEN`, `TURSO_PLATFORM_TOKEN`, `TURSO_ORG`, `TURSO_GROUP` | GitHub Actions repository secrets | The monthly import |
| `ADMIN_TOKEN` and `BETTER_AUTH_SECRET`, with local values | `packages/api/.env.local` (gitignored) | The local api and the key CLI only; never uploaded |

## 1. Clone and install

```sh
git clone https://github.com/<your-github-user>/nonprofits.git
cd nonprofits
pnpm install --frozen-lockfile
```

## 2. Create the Turso group and the app database

```sh
turso auth signup                 # or `turso auth login` with an account already
turso org list                    # note your organization's slug: steps 4 and 5 need it
turso group create nonprofits --location aws-us-east-1
turso db create nonprofits-app --group nonprofits
```

The group holds every database the api reads: the app database (keys, usage counters, and the pointer naming the data database served) and one data database per monthly build, which the import creates as `nonprofits-data-<build id>`. A Worker runs in the Cloudflare location nearest the caller, so a caller far from `aws-us-east-1` (Virginia) pays that distance on each Turso query. `turso db locations` lists the codes if that one has moved.

Create the databases with the CLI as shown, so they run Turso's libSQL engine: search needs its full-text index (FTS5).

## 3. Create the app database's tables

```sh
turso db show nonprofits-app --url
turso db tokens create nonprofits-app --expiration never
export TURSO_APP_DB_URL=<the-libsql-url> TURSO_APP_DB_TOKEN=<the-token>
pnpm --filter @nonprofits/db migrate
```

`turso db tokens create` makes a read-write token for that one database; `--expiration never` keeps the deployed api from losing it on a date. The migrate command prints `applied <file>` for each migration in `packages/db/migrations/app/`, and `app database is current` when run again. The data databases have no migrations: the import builds their tables.

Keep this shell open: steps 5, 6 and 8 need both values again.

## 4. Mint the other two Turso tokens

```sh
turso group tokens create nonprofits --read-only --expiration never
turso auth api-tokens mint nonprofits-import --org <org> --group nonprofits \
  --scope db:create --scope db:mint-token --scope db:delete
```

Copy each token as it prints; nothing shows it again.

- The **group read-only token** is the api's `TURSO_DATA_DB_TOKEN`. It reads every database in the group, so next month's data database needs no new token.
- The **Platform API token** is the import's `TURSO_PLATFORM_TOKEN`. It may create, mint tokens for and delete databases in this group only, which is what a refresh does.

## 5. Set up GitHub Actions in your fork

1. **Runner.** Both workflows run on `blacksmith-4vcpu-ubuntu-2404`, which needs the [Blacksmith](https://www.blacksmith.sh) GitHub app installed on your account. Without it, a job waits for a runner that never comes. Change `runs-on` to `ubuntu-latest` in `.github/workflows/import.yml` and `.github/workflows/ci.yml`. The import job's `timeout-minutes: 350` fits GitHub-hosted runners' 6-hour job limit.
2. **Commit and push** step 5.1 to your fork's `main`. Scheduled workflows only run from the default branch, and the Worker's daily run dispatches the import on `main`.
3. **Enable Actions.** Workflows don't run in a fork until you enable them in its **Actions** tab. Scheduled workflows in a fork of a public repository start disabled: open **monthly import** in the Actions tab and enable it.
4. **Issues.** A failed import opens an issue in your fork. Check **Issues** is on under **Settings > General > Features**.
5. **Repository secrets.** Under **Settings > Secrets and variables > Actions**, add `TURSO_APP_DB_URL` (the app database's `libsql://` URL), `TURSO_APP_DB_TOKEN` (its read-write token), `TURSO_PLATFORM_TOKEN` (step 4's Platform API token), `TURSO_ORG` (your organization's slug) and `TURSO_GROUP` (`nonprofits`). With the GitHub CLI, from the shell of step 3:

   ```sh
   gh secret set TURSO_APP_DB_URL --body "$TURSO_APP_DB_URL"
   printf '%s' "$TURSO_APP_DB_TOKEN" | gh secret set TURSO_APP_DB_TOKEN
   gh secret set TURSO_PLATFORM_TOKEN    # prompts for the value
   gh secret set TURSO_ORG --body <org>
   gh secret set TURSO_GROUP --body nonprofits
   ```

## 6. Load the IRS data

Until a first build is served, every `/v1` and MCP data request answers 503 `data_unavailable`. Run the first build either way:

- **From GitHub:** in the Actions tab, open **monthly import**, select **Run workflow**, and leave **force_verify_failure** unticked.
- **From your machine:** downloads about 10 GB, so it needs a steady connection for the whole run. In the shell of step 3:

  ```sh
  export TURSO_PLATFORM_TOKEN=<the-platform-token> TURSO_ORG=<org> TURSO_GROUP=nonprofits
  pnpm --filter @nonprofits/import irs refresh
  unset TURSO_PLATFORM_TOKEN TURSO_ORG TURSO_GROUP
  ```

A run that succeeds leaves one `nonprofits-data-<build id>` database in `turso db list` and the pointer naming it. A first refresh that fails, or is stopped, leaves nothing served, deletes the database it was making and prints why. [Import](../CONTRIBUTING.md#real-data-locally) in CONTRIBUTING.md covers each step and the checks a build must pass.

## 7. Build and deploy the Worker

Sign in to Cloudflare once, then build and deploy from the repository root:

```sh
pnpm --filter @nonprofits/api exec cf auth login
pnpm --filter @nonprofits/api build      # cf build: Vite+ bundles src/worker.ts
pnpm --filter @nonprofits/api deploy     # cf deploy
```

The build writes the Worker to `packages/api/.cloudflare/output` (gitignored). `cf deploy` creates `nonprofits-api` on your account, with the rate-limit bindings, the Cron Trigger and a `workers.dev` address that `cf deploy` prints. Until step 8 sets the secrets, the Worker answers every request with a 503 `server_misconfigured` naming the variables it still needs. If `cf deploy` refuses because a secret declared in `cloudflare.config.ts` isn't set, upload the secrets with this first version instead: write step 8's six `NAME=value` lines to `packages/api/.env.secrets` (gitignored), run `pnpm --filter @nonprofits/api exec cf deploy --secrets-file .env.secrets`, then delete the file.

The four per-minute limits are Workers Rate Limiting bindings declared in `cloudflare.config.ts`. Each binding's namespace ID must be unique on your account; if one of `1001` to `1004` is taken, change it in that file.

## 8. Set the secrets

Set each secret on the Worker. `cf workers secrets update` prompts for the value; `--worker` names the Worker:

| Name | Value |
| --- | --- |
| `TURSO_APP_DB_URL` | `turso db show nonprofits-app --url` |
| `TURSO_APP_DB_TOKEN` | the app database's read-write token from step 3 |
| `TURSO_DATA_DB_TOKEN` | the group read-only token from step 4 |
| `IP_HASH_SECRET` | `openssl rand -base64 32` |
| `BETTER_AUTH_SECRET` | `openssl rand -base64 32` |
| `ADMIN_TOKEN` | `openssl rand -base64 32` |

```sh
pnpm --filter @nonprofits/api exec cf workers secrets update ADMIN_TOKEN --worker nonprofits-api
```

Each secret needs at least 32 characters; a shorter one, or one still starting with the `.env.example` placeholder's `replace-with-`, counts as unset. Keep `ADMIN_TOKEN` somewhere safe: the key CLI needs it.

Optional, each leaving the default when unset, and set the same way:

- **`GITHUB_DISPATCH_TOKEN`**: with it, the daily run restarts the import when the served data is more than 35 days old, which covers GitHub disabling the schedule after 60 days without activity in a public repository (see [Freshness guard](../packages/api/src/freshness.ts)). Create a fine-grained personal access token with access to your fork only and the **Actions** repository permission set to read and write. Without it the run logs `token_unset` and starts nothing. The token expires on the date you choose; after that, the dispatch fails until you set a new one.
- **`GITHUB_REPO`**: `owner/repo` whose import the daily run starts. It defaults to `better-giving/nonprofits`; set it to your fork.
- **`STALE_AFTER_DAYS`** and **`REDISPATCH_AFTER_HOURS`**: the freshness guard's 35 days and 72 hours.
- **`SERVICE_KEYLESS_DAILY_LIMIT`** and **`SERVICE_KEY_DAILY_LIMIT`**: the service-wide daily ceilings, below.

## 9. Deploy from GitHub with Workers Builds

To build and deploy on each push instead of from your machine, connect your fork under **Workers & Pages** in the Cloudflare dashboard (**Workers Builds**), choose the existing `nonprofits-api` Worker, and set, from the repository root:

| Setting | Value |
| --- | --- |
| Deploy command, for `main` | `pnpm --filter @nonprofits/api exec cf deploy` |
| Deploy command, for other branches | `pnpm --filter @nonprofits/api exec cf previews deploy` |

A push to `main` deploys production, and a branch or pull request deploys a preview named for the branch; `cf previews deploy` prints its URLs. Check the dashboard's build settings against [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) if a field is named differently.

A preview runs a branch's code on the same account, and it does not inherit production's secrets: step 8 set them on production only, so a preview answers every request with 503 `server_misconfigured`, on purpose. `cf workers secrets list --worker nonprofits-api` lists production's secrets, not a preview's. A preview's secrets come from the Worker's **Previews Base** configuration.

You can set Previews Base in three ways. In the dashboard, open the Worker's **Settings** and, under **Variables and secrets**, select **Previews Base**. From a terminal, `npx wrangler preview base-config secret put <NAME> --worker-name nonprofits-api` sets one secret, and `npx wrangler preview base-config secret bulk <FILE> --worker-name nonprofits-api` sets every secret in a JSON or `.env` file kept outside the repository. Both commands need `--worker-name`, because otherwise Wrangler reads the Worker's name from a Wrangler config file, and this repository has none. For a script, or a machine with no dashboard session, the Cloudflare API's Edit Worker call does the same with an API token that has the **Workers Scripts: Edit** permission: send a `PATCH` to `https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/workers/workers/nonprofits-api` with `Content-Type: application/merge-patch+json` and a body of `{"previews_base_config": {"env": {"ADMIN_TOKEN": {"type": "secret_text", "text": "…"}}}}`, one entry per secret. The patch adds or replaces only the secrets it names.

Two traps follow from this. First, build variables are not secrets. The Workers Builds API has a similarly named `previews_base_config.environment_variables`, and `cf builds workers edit --previews-base-config-environment-variables` writes to it. Those variables reach only the build container, never the running preview, and that API's `patch_existing_previews` flag governs build settings, those variables included. None of these sets a preview's secrets.

Second, a preview copies Previews Base once. The first push to a branch creates that branch's preview, and the preview keeps its own copy of Previews Base from that moment ([Previews configuration](https://developers.cloudflare.com/workers/previews/configuration/#secrets)). Later pushes redeploy the same preview without recreating it, so a preview that already exists never picks up a change to Previews Base. To change a secret on an existing preview, run `npx wrangler preview secret put <NAME> --name <BRANCH> --worker-name nonprofits-api`, or push from a new branch. `--name` takes the preview's name, which is the branch as Git spells it, such as `feature/x`.

To get previews that serve real responses, set step 8's secrets in Previews Base, never reusing a production value:

- A separate app database and its own token for `TURSO_APP_DB_URL` and `TURSO_APP_DB_TOKEN` (`turso db create nonprofits-app-preview --group nonprofits`, then migrate it as step 3 does, in a new shell so production's values can't leak in), and a second group read-only token from `turso group tokens create nonprofits --read-only --expiration never` as `TURSO_DATA_DB_TOKEN`. The group token also reads the production app database, which holds the key store, and a preview runs a branch's code with that access.
- The migrate leaves the preview database's pointer unset, so previews answer 503 `data_unavailable` until you copy production's `served_database` row into it (`database_name`, `database_url`, `build_id` and `switched_at`, with `turso db shell`). The import deletes last month's data database once the new one serves, so repeat the copy after each monthly import.
- Newly generated `IP_HASH_SECRET`, `BETTER_AUTH_SECRET` and `ADMIN_TOKEN`.
- `SERVICE_KEYLESS_DAILY_LIMIT` and `SERVICE_KEY_DAILY_LIMIT` set low, such as `100`. A preview counts its own daily ceilings but reads from the same Turso plan, and once the plan's monthly reads run out, production answers 503 too.
- No `GITHUB_DISPATCH_TOKEN`, so a preview can never start the import. Cloudflare runs Cron Triggers on production only and rejects a preview that declares one, so `cloudflare.config.ts` leaves the daily trigger out of a preview build: a preview's daily run never fires and its usage rows are never pruned.

Previews share the four rate-limit bindings' namespaces with production, so a client's preview requests count against its production per-minute limits. To count them apart, pick each binding's namespace ID on `isPreview` in `cloudflare.config.ts`, the way its `triggers` field already does.

## 10. Issue an API key

The CLI calls the api's admin endpoints with `ADMIN_TOKEN`, over `https://` only:

```sh
export NONPROFITS_URL=https://<your-worker>.<your-subdomain>.workers.dev
export ADMIN_TOKEN=<the ADMIN_TOKEN from step 8>
pnpm --filter @nonprofits/cli keys create --email <owner-email> --name <key-name>
```

The key is printed once. A shell variable wins over the local value in `packages/api/.env.local`, so the CLI talks to the deployed api while both are set. [API, locally](../CONTRIBUTING.md#api-keys-locally) in the README lists the other `keys` commands (`list`, `revoke`, `set-limit`) and the limits a key gets.

## 11. Check it answers

The American Red Cross, EIN 530196605:

```sh
curl -H "Authorization: Bearer <your-key>" https://<your-worker>.<your-subdomain>.workers.dev/v1/orgs/530196605
curl https://<your-worker>.<your-subdomain>.workers.dev/v1/orgs/530196605    # keyless
```

Both answer with `AMERICAN NATIONAL RED CROSS`. The keyless tier allows 1 request a minute and 25 a UTC day per client, so a second keyless request inside a minute is a 429. The per-minute cap is the `KEYLESS_BURST` binding; the daily cap is counted in the app. A 503 names what is missing in its `code`:

| `code` | Means | Fix |
| --- | --- | --- |
| `server_misconfigured` | A secret is unset, too short or a placeholder; the body names each | Step 8 |
| `auth_unavailable` | A rate-limit binding is missing or failed, or the request couldn't be counted | Step 7: `cf deploy` sets the four bindings from `cloudflare.config.ts` |
| `data_unavailable` | No build is served yet | Step 6 |

To check the Cron Trigger, read the Worker's logs (`cf observability tail --worker nonprofits-api`) after 03:17 UTC: the daily run logs `data_fresh` once step 6 has served a build.

To connect an MCP client, see [MCP](../README.md#mcp) in the README, with `https://nonprofits.better.giving` replaced by your Worker's address.

## How the limits count

- **Per-minute limits.** Cloudflare's rate-limit bindings are approximate: each Cloudflare location counts on its own and counts reach other locations eventually. A client whose requests land in several locations can exceed a per-minute limit, and a request can pass slightly past it inside one. The daily quotas are exact: they are counted in the app database.
- **Search cache.** Repeated searches are answered from the Workers Cache API, which keeps its entries in the data centre that stored them. Cloudflare documents the Cache API as functional for Workers on custom domains, so on a `workers.dev` address a search may be ranked afresh each time: give the Worker a custom domain or route to cache. A cache that fails to answer is a miss, logged as `search_cache_unavailable`, and the search is still served.

## The free Turso plan

The free plan includes 5 GB of storage, 500 million rows read and 10 million rows written a month. The api and the import are built to stay inside it, and these are the limits you own:

- **Storage.** A month of data is a database of about 2 GB. A refresh holds two of them, the one served and the new one, beside the app database: about 4.2 GB. So once the new one serves, the import deletes the old one. There is no rollback: last month's data is gone once this month's serves. A file over 2.4 GB is refused before anything is created, as that swap would no longer fit. A database the import couldn't delete holds storage until removed, and the next swap may not fit: the run's summary names the `turso db destroy <name> --yes` that removes it.
- **Rows read and written.** Each request the api counts writes 2 rows, and a search reads up to about 3,100. The service-wide daily ceilings, `SERVICE_KEYLESS_DAILY_LIMIT` for keyless callers and `SERVICE_KEY_DAILY_LIMIT` for default-tier keys, are 1,900 a day per tier by default (`DEFAULT_SERVICE_DAILY_LIMIT` in `packages/api/src/quota.ts`, which shows the arithmetic): sized so traffic at both ceilings stays inside the plan's reads. Past its ceiling, a tier is refused with 429 `service_daily_limit_reached` until the next UTC midnight; the other tier, and keys you whitelist with `keys set-limit`, are still served. Turso blocks queries past a plan's monthly quota, and the api then answers 503 until the month turns.
- **Inactivity.** The free plan archives databases unused for 10 days. If requests start failing after a quiet spell, `turso group unarchive nonprofits` brings them back.

Raising a ceiling, or moving to Turso's Developer plan ($4.99 a month, with more of each) when real traffic nears them, is your call. Check [Turso's pricing](https://turso.tech/pricing) and your usage under `turso plan show` before you do.

## Keeping it running

- The import runs at 06:17 UTC on the 3rd of each month, with catch-ups on the 4th to the 7th that skip once the month's build is live. [Monthly import](../CONTRIBUTING.md#monthly-import) in CONTRIBUTING.md covers its two switches (force, and a dry run) and the issue a missed or failed month leaves.
- The Worker's Cron Trigger runs at 03:17 UTC each day: it deletes usage rows more than 7 days old, then runs the [freshness guard](../packages/api/src/freshness.ts). Only the trigger starts it.
- To change a secret, run `cf workers secrets update <NAME> --worker nonprofits-api`. A new `TURSO_APP_DB_TOKEN` goes in the GitHub secret too.
- When you sync your fork with upstream, keep your workflows' `runs-on` through any conflict there.
