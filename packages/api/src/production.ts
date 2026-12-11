import type { Client } from "@libsql/client";
import type { AppDbEnv, DataDbEnv } from "@nonprofits/db/web";
import type { ApiVars, AppDeps } from "./app.ts";
import { isSecretSet, PLACEHOLDER_PREFIX } from "./secret.ts";
import type { Limiters } from "./workers-limiter.ts";

/**
 * What a deployment needs of a var: `secret` is required and held to
 * `isSecretSet`, `required` must be set to something other than a
 * placeholder, and `optional` falls back to the code's default when unset.
 */
type Need = "secret" | "required" | "optional";

const APP_VARS = {
  IP_HASH_SECRET: "secret",
  BETTER_AUTH_SECRET: "secret",
  ADMIN_TOKEN: "secret",
  GITHUB_DISPATCH_TOKEN: "optional",
  GITHUB_REPO: "optional",
  STALE_AFTER_DAYS: "optional",
  REDISPATCH_AFTER_HOURS: "optional",
  SERVICE_KEYLESS_DAILY_LIMIT: "optional",
  SERVICE_KEY_DAILY_LIMIT: "optional",
} as const satisfies Record<keyof ApiVars, Need>;

const DB_VARS = {
  TURSO_APP_DB_URL: "required",
  TURSO_APP_DB_TOKEN: "secret",
  TURSO_DATA_DB_TOKEN: "secret",
} as const satisfies Record<keyof AppDbEnv | keyof DataDbEnv, Need>;

/**
 * Every var an operator sets for the deployed app; `.env.example` lists the
 * same names. The platform's own bindings (the four rate limiters, named in
 * `workers-limiter.ts`) are left out on purpose: `cloudflare.config.ts` sets them.
 */
export const PRODUCTION_ENV: Readonly<Record<string, Need>> = {
  ...APP_VARS,
  ...DB_VARS,
};

export type Env = Readonly<Record<string, string | undefined>>;

/** An empty value reads as unset: a dashboard or an env file can hold one. */
function valueOf(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === "" ? undefined : value;
}

function meets(need: Need, value: string | undefined): boolean {
  switch (need) {
    case "secret":
      return isSecretSet(value);
    case "required":
      return value !== undefined && !value.startsWith(PLACEHOLDER_PREFIX);
    case "optional":
      return true;
  }
}

/** The vars `env` leaves unset, or set to a placeholder or a guessable secret, that the app can't serve without. */
export function missingEnv(env: Env): string[] {
  return Object.entries(PRODUCTION_ENV)
    .filter(([name, need]) => !meets(need, valueOf(env, name)))
    .map(([name]) => name);
}

/** The app vars of `env`; an unset `GITHUB_REPO` stays so, and the freshness check falls back to `FRESHNESS_DEFAULTS`. */
function varsOf(env: Env): ApiVars {
  const vars: ApiVars = {};
  for (const name of Object.keys(APP_VARS) as (keyof ApiVars)[]) {
    vars[name] = valueOf(env, name);
  }
  return vars;
}

/** What the Worker brings that isn't in its vars: its database drivers, its limiters and its cache. */
export interface Platform {
  appDbClient: (env: AppDbEnv) => Client;
  dataDbClient: (url: string, env: DataDbEnv) => Client;
  limiters: Limiters;
  searchCache: AppDeps["searchCache"];
}

/** The app's deps on a Worker, from an `env` that `missingEnv` passes. */
export function productionDeps(env: Env, platform: Platform): AppDeps {
  const dbEnv = {
    TURSO_APP_DB_URL: valueOf(env, "TURSO_APP_DB_URL"),
    TURSO_APP_DB_TOKEN: valueOf(env, "TURSO_APP_DB_TOKEN"),
    TURSO_DATA_DB_TOKEN: valueOf(env, "TURSO_DATA_DB_TOKEN"),
  };
  return {
    appDb: platform.appDbClient(dbEnv),
    openDataDb: (url) => platform.dataDbClient(url, dbEnv),
    ...platform.limiters,
    searchCache: platform.searchCache,
    now: () => new Date(),
    fetch: (input, init) => fetch(input, init),
    vars: varsOf(env),
  };
}
