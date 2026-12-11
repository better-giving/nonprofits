import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Client } from "@libsql/client";
import { appDbFixture, type LocalDb } from "@nonprofits/db/fixture";
import { appDbClient, dataDbClient } from "@nonprofits/db/node";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { memoryRateLimiter } from "./limiter.ts";
import { missingEnv, PRODUCTION_ENV } from "./production.ts";
import {
  BURST_PERIOD_SECONDS,
  DEFAULT_LIMITS,
  KEYED_REQUESTS_PER_MINUTE,
  KEYLESS_LIMITS,
  KEYLESS_MCP_REQUESTS_PER_MINUTE,
} from "./quota.ts";
import { memorySearchCache } from "./search-cache.ts";
import { failingDb } from "./test-support.ts";
import { createWorker, type WorkerEnv } from "./worker-handler.ts";
import { RATE_LIMIT_BINDINGS } from "./workers-limiter.ts";

const API_ROOT = new URL("../", import.meta.url);
const BUILD_OUTPUT = new URL(
  ".cloudflare/output/v1/workers/default/",
  API_ROOT,
);

interface BuiltConfig {
  name: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  observability: { enabled: boolean };
  previewUrls: boolean;
  triggers: { type: string; schedule: string }[];
  env: Record<
    string,
    {
      type: string;
      namespace?: string;
      simple?: { limit: number; period: number };
    }
  >;
}

/** What `cf build` read from `cloudflare.config.ts`, as it wrote it beside the bundle. */
async function builtConfig(): Promise<BuiltConfig> {
  return JSON.parse(
    await readFile(new URL("worker.config.json", BUILD_OUTPUT), "utf8"),
  );
}

/** `NAME=value` lines of `.env.example`. */
async function exampleEnv(): Promise<Record<string, string>> {
  const text = await readFile(new URL(".env.example", API_ROOT), "utf8");
  return Object.fromEntries(
    [...text.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map(([, name, value]) => [
      name,
      value,
    ]),
  );
}

/** Values `missingEnv` passes, none of them a real credential. */
const COMPLETE_ENV: Record<string, string> = {
  TURSO_APP_DB_URL: ":memory:",
  TURSO_APP_DB_TOKEN: "test-only-turso-app-token-0123456789abcdef",
  TURSO_DATA_DB_TOKEN: "test-only-turso-data-token-0123456789abcdef",
  IP_HASH_SECRET: "test-only-ip-hash-secret-0123456789abcdef",
  BETTER_AUTH_SECRET: "test-only-better-auth-secret-0123456789abcdef",
  ADMIN_TOKEN: "test-only-admin-token-0123456789abcdef",
  GITHUB_DISPATCH_TOKEN: "github_pat_test-only-0123456789abcdefghijklmnop",
};

const NEEDED = Object.entries(PRODUCTION_ENV)
  .filter(([, need]) => need !== "optional")
  .map(([name]) => name);

/**
 * The Worker's own `fetch` and `scheduled`, over drivers and bindings that run
 * in Node; `appDbAs` wraps each app database client it opens.
 */
function nodeWorker({
  onBuild = () => {},
  appDbAs = (db: Client) => db,
}: {
  onBuild?: () => void;
  appDbAs?: (db: Client) => Client;
} = {}) {
  const now = () => new Date();
  const perMinute = (limit: number) =>
    memoryRateLimiter({ limit, periodSeconds: BURST_PERIOD_SECONDS, now });
  return createWorker(() => {
    onBuild();
    return {
      appDbClient: (env) => appDbAs(appDbClient(env)),
      dataDbClient,
      limiters: {
        keylessBurst: perMinute(KEYLESS_LIMITS.perMinute),
        keyBurst: perMinute(DEFAULT_LIMITS.perMinute),
        keyedRequests: perMinute(KEYED_REQUESTS_PER_MINUTE),
        keylessMcpRequests: perMinute(KEYLESS_MCP_REQUESTS_PER_MINUTE),
      },
      searchCache: memorySearchCache(now),
    };
  });
}

/** An `ExecutionContext` that keeps what it is told to wait for. */
function context() {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (promise: Promise<unknown>) => pending.push(promise) },
    settled: () => Promise.allSettled(pending),
  };
}

/** A global fetch that rejects every call, so nothing reaches the network. */
function stubOffline() {
  const fetch: typeof globalThis.fetch = async () => {
    throw new Error("network unreachable");
  };
  vi.stubGlobal("fetch", fetch);
}

/** The JSON lines a quieted console was given for `event`. */
function logged(event: string): Record<string, unknown>[] {
  return (["log", "warn", "error"] as const)
    .flatMap((level) =>
      vi
        .mocked(console[level])
        .mock.calls.flatMap(([line]) =>
          typeof line === "string" && line.startsWith("{")
            ? [JSON.parse(line)]
            : [],
        ),
    )
    .filter((entry) => entry.event === event);
}

/** A global fetch answering 204 to every call, recording each URL. */
function stubGitHub(): string[] {
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return new Response(null, { status: 204 });
  };
  vi.stubGlobal("fetch", fetch);
  return urls;
}

let appDb: LocalDb | undefined;

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await appDb?.dispose();
  appDb = undefined;
});

function quiet() {
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
}

describe("cloudflare.config.ts, as `cf build` reads it", () => {
  beforeAll(async () => {
    await promisify(execFile)("pnpm", ["exec", "cf", "build"], {
      cwd: fileURLToPath(API_ROOT),
    });
  }, 120_000);

  test("names the Worker, with Node compatibility, Workers Logs and preview URLs on", async () => {
    const config = await builtConfig();
    expect(config).toMatchObject({
      name: "nonprofits-api",
      compatibilityFlags: ["nodejs_compat"],
      observability: { enabled: true },
      previewUrls: true,
    });
    expect(config.compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("schedules one Cron Trigger, once a UTC day at 03:17", async () => {
    expect((await builtConfig()).triggers).toStrictEqual([
      { type: "scheduled", schedule: "17 3 * * *" },
    ]);
  });

  test("binds the four rate limiters to quota.ts's limits over a 60-second window", async () => {
    const { env } = await builtConfig();
    const limiter = (limit: number, namespace: string) => ({
      type: "rate-limit",
      namespace,
      simple: { limit, period: 60 },
    });
    expect(BURST_PERIOD_SECONDS).toBe(60);
    expect(RATE_LIMIT_BINDINGS).toStrictEqual({
      keylessBurst: "KEYLESS_BURST",
      keyBurst: "KEY_BURST",
      keyedRequests: "KEYED_REQUESTS",
      keylessMcpRequests: "KEYLESS_MCP_REQUESTS",
    });
    expect(
      Object.fromEntries(
        Object.entries(env).filter(
          ([, binding]) => binding.type === "rate-limit",
        ),
      ),
    ).toStrictEqual({
      KEYLESS_BURST: limiter(KEYLESS_LIMITS.perMinute, "1001"),
      KEY_BURST: limiter(DEFAULT_LIMITS.perMinute, "1002"),
      KEYED_REQUESTS: limiter(KEYED_REQUESTS_PER_MINUTE, "1003"),
      KEYLESS_MCP_REQUESTS: limiter(KEYLESS_MCP_REQUESTS_PER_MINUTE, "1004"),
    });
  });

  test("declares every needed var as a secret, and sets no value in the config", async () => {
    const { env } = await builtConfig();
    expect(
      Object.entries(env)
        .filter(([, binding]) => binding.type === "secret")
        .map(([name]) => name)
        .sort(),
    ).toStrictEqual([...NEEDED].sort());
  });

  test("builds a bundle with no native Node binding, no Vercel package and no Wrangler file", async () => {
    const bundle = await readFile(
      new URL("bundle/index.js", BUILD_OUTPUT),
      "utf8",
    );
    expect(bundle).not.toMatch(/@vercel\//);
    expect(bundle).not.toMatch(/@libsql\/linux|libsql-linux|\.node["']/);
    // the Node built-ins nodejs_compat supplies, and nothing else
    const builtIns = new Set(
      [...bundle.matchAll(/from\s*["'](node:[a-z/_]+)["']/g)].map((m) => m[1]),
    );
    expect([...builtIns].sort()).toStrictEqual(["node:crypto"]);
    const files = await readdir(API_ROOT);
    expect(files.filter((file) => /^wrangler\./.test(file))).toStrictEqual([]);
  });

  test("the built Worker answers a request and a scheduled run", async () => {
    quiet();
    const worker = (
      await import(
        /* @vite-ignore */ new URL("bundle/index.js", BUILD_OUTPUT).href
      )
    ).default;
    const env: WorkerEnv = {
      ...COMPLETE_ENV,
      TURSO_APP_DB_URL: "libsql://app.nonprofits-test.invalid",
    };
    const requested = await worker.fetch(
      new Request("https://nonprofits.test/no/such/route"),
      env,
    );
    expect(requested.status).toBe(404);
    expect(await requested.json()).toMatchObject({ code: "route_not_found" });

    const unreachable = vi.fn(async () => {
      throw new Error("turso unreachable");
    });
    vi.stubGlobal("fetch", unreachable);
    const { ctx, settled } = context();
    await worker.scheduled({}, env, ctx);
    const [run] = await settled();
    expect(run).toMatchObject({
      status: "rejected",
      reason: expect.any(Error),
    });
    const reason = (run as PromiseRejectedResult).reason as Error;
    // the database it couldn't reach, not an env it refused to start from
    expect(reason.message).not.toMatch(/server_misconfigured|local database/);
    expect(logged("daily_failed")).toMatchObject([
      { cause: `${reason.name}: ${reason.message}` },
    ]);

    const misconfigured = await worker.fetch(
      new Request("https://nonprofits.test/v1/orgs/530196605"),
      { ...env, ADMIN_TOKEN: "" },
    );
    expect(misconfigured.status).toBe(503);
    expect(await misconfigured.json()).toMatchObject({
      code: "server_misconfigured",
      detail: expect.stringMatching(/\bADMIN_TOKEN\b/),
    });
  });

  test("the built Worker started on an app database url it can't open answers 503 and fails its cron run, logging both", async () => {
    quiet();
    const worker = (
      await import(
        /* @vite-ignore */ new URL("bundle/index.js", BUILD_OUTPUT).href
      )
    ).default;
    // `:memory:` passes `missingEnv`; the Workers driver refuses a local database
    const env: WorkerEnv = { ...COMPLETE_ENV, TURSO_APP_DB_URL: ":memory:" };
    for (const path of ["/v1/orgs/530196605", "/admin/keys"]) {
      const response = await worker.fetch(
        new Request(`https://nonprofits.test${path}`),
        env,
      );
      expect(response.status, path).toBe(503);
      const body = await response.json();
      expect(body, path).toMatchObject({ code: "server_misconfigured" });
      expect(JSON.stringify(body), path).not.toContain(":memory:");
    }
    expect(logged("server_misconfigured")).toMatchObject([
      { cause: expect.stringContaining("is a local database") },
    ]);

    const { ctx, settled } = context();
    await worker.scheduled({}, env, ctx);
    expect(await settled()).toMatchObject([
      {
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringContaining("is a local database"),
        }),
      },
    ]);
    expect(logged("daily_failed")).toMatchObject([
      { cause: expect.stringContaining("is a local database") },
    ]);
  });
});

describe("the Worker's entry points", () => {
  test("serve a lookup over the app database", async () => {
    appDb = await appDbFixture();
    const worker = nodeWorker();
    const response = await worker.fetch(
      new Request("https://nonprofits.test/admin/keys", {
        headers: { authorization: `Bearer ${COMPLETE_ENV.ADMIN_TOKEN}` },
      }),
      { ...COMPLETE_ENV, TURSO_APP_DB_URL: appDb.url },
    );
    expect(response.status).toBe(200);
  });

  test("serve no /cron/daily route", async () => {
    appDb = await appDbFixture();
    const response = await nodeWorker().fetch(
      new Request("https://nonprofits.test/cron/daily"),
      { ...COMPLETE_ENV, TURSO_APP_DB_URL: appDb.url },
    );
    expect(response.status).toBe(404);
  });

  test("build the app once per env, across requests and cron runs", async () => {
    quiet();
    stubOffline();
    appDb = await appDbFixture();
    let built = 0;
    const worker = nodeWorker({
      onBuild: () => {
        built += 1;
      },
    });
    const env = { ...COMPLETE_ENV, TURSO_APP_DB_URL: appDb.url };
    await worker.fetch(new Request("https://nonprofits.test/x"), env);
    await worker.fetch(new Request("https://nonprofits.test/y"), env);
    const { ctx, settled } = context();
    await worker.scheduled({}, env, ctx);
    await settled();
    expect(built).toBe(1);

    await worker.fetch(new Request("https://nonprofits.test/x"), { ...env });
    expect(built).toBe(2);
  });

  test("log a failing cron run as daily_failed, and reject it with its error", async () => {
    quiet();
    stubGitHub();
    appDb = await appDbFixture();
    const worker = nodeWorker({
      appDbAs: (db) => failingDb(db, /DELETE FROM key_usage/),
    });
    const { ctx, settled } = context();
    await worker.scheduled(
      {},
      { ...COMPLETE_ENV, TURSO_APP_DB_URL: appDb.url },
      ctx,
    );

    expect(await settled()).toMatchObject([
      {
        status: "rejected",
        reason: expect.objectContaining({
          message: "app database unreachable",
        }),
      },
    ]);
    expect(logged("daily_failed")).toMatchObject([
      { cause: "Error: app database unreachable" },
    ]);
  });
});

describe("start-up check", () => {
  test.each(NEEDED)(
    "a deployment without %s serves nothing and names it, and its cron run fails naming it",
    async (name) => {
      quiet();
      const worker = nodeWorker();
      const env = { ...COMPLETE_ENV, [name]: "" };
      const requests: [string, RequestInit][] = [
        ["/v1/orgs/530196605", {}],
        ["/v1/search?q=red%20cross", {}],
        ["/mcp", { method: "POST", body: "{}" }],
        [
          "/admin/keys",
          { headers: { authorization: `Bearer ${COMPLETE_ENV.ADMIN_TOKEN}` } },
        ],
      ];
      for (const [path, init] of requests) {
        const response = await worker.fetch(
          new Request(`https://nonprofits.test${path}`, init),
          env,
        );
        expect(response.status, path).toBe(503);
        expect(await response.json(), path).toMatchObject({
          code: "server_misconfigured",
          detail: expect.stringMatching(new RegExp(`\\b${name}\\b`)),
        });
      }
      const { ctx, settled } = context();
      await worker.scheduled({}, env, ctx);
      const [run] = await settled();
      expect(run).toMatchObject({
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringMatching(new RegExp(`\\b${name}\\b`)),
        }),
      });
    },
  );

  test("a deployment without GITHUB_DISPATCH_TOKEN serves, and its cron run skips the dispatch", async () => {
    quiet();
    const urls = stubGitHub();
    appDb = await appDbFixture();
    const worker = nodeWorker();
    const env = {
      ...COMPLETE_ENV,
      TURSO_APP_DB_URL: appDb.url,
      GITHUB_DISPATCH_TOKEN: "",
    };
    const keys = await worker.fetch(
      new Request("https://nonprofits.test/admin/keys", {
        headers: { authorization: `Bearer ${COMPLETE_ENV.ADMIN_TOKEN}` },
      }),
      env,
    );
    expect(keys.status).toBe(200);
    const { ctx, settled } = context();
    await worker.scheduled({}, env, ctx);
    expect(await settled()).toMatchObject([{ status: "fulfilled" }]);
    expect(urls).toEqual([]);
  });

  test("passes an env holding every needed var", () => {
    expect(missingEnv(COMPLETE_ENV)).toEqual([]);
  });

  test("counts a placeholder or a short secret as missing", () => {
    expect(
      missingEnv({
        ...COMPLETE_ENV,
        TURSO_APP_DB_URL: "replace-with-libsql-url",
        IP_HASH_SECRET: "replace-with-a-secret-at-least-32-characters-long",
        ADMIN_TOKEN: "31-characters-xxxxxxxxxxxxxxxxx",
      }),
    ).toEqual(["IP_HASH_SECRET", "ADMIN_TOKEN", "TURSO_APP_DB_URL"]);
  });

  test.each([
    ["the example's empty GITHUB_REPO", "", "better-giving/nonprofits"],
    ["GITHUB_REPO set to a fork", "a-fork/nonprofits", "a-fork/nonprofits"],
  ])(
    "with %s, the cron run dispatches that repository's import",
    async (_, repo, dispatched) => {
      quiet();
      const urls = stubGitHub();
      appDb = await appDbFixture();
      const optional = Object.fromEntries(
        Object.entries(await exampleEnv()).filter(
          ([name]) => PRODUCTION_ENV[name] === "optional",
        ),
      );
      const worker = nodeWorker();
      const { ctx, settled } = context();
      await worker.scheduled(
        {},
        {
          ...optional,
          ...COMPLETE_ENV,
          TURSO_APP_DB_URL: appDb.url,
          GITHUB_REPO: repo,
        },
        ctx,
      );
      expect(await settled()).toMatchObject([{ status: "fulfilled" }]);
      expect(urls).toContain(
        `https://api.github.com/repos/${dispatched}/actions/workflows/import.yml/dispatches`,
      );
    },
  );
});

describe(".env.example", () => {
  test("lists exactly the vars the deployed app reads", async () => {
    expect(Object.keys(await exampleEnv()).sort()).toEqual(
      Object.keys(PRODUCTION_ENV).sort(),
    );
  });

  test("holds placeholders only: a copy of it serves nothing", async () => {
    expect(missingEnv(await exampleEnv())).toEqual(NEEDED);
  });

  test("names no variable of the platform the app left", async () => {
    const names = Object.keys(await exampleEnv());
    expect(
      names.filter((name) =>
        /^(CRON_SECRET|RATE_LIMIT_SECRET|VERCEL)/.test(name),
      ),
    ).toEqual([]);
  });

  test("no module the deployment serves reads the environment past PRODUCTION_ENV", async () => {
    const allowed = new Set(Object.keys(PRODUCTION_ENV));
    // run locally or by the import job, never by the deployed app
    const unserved =
      /\.test\.ts$|^test-support\.ts$|^dev\.ts$|^migrate-cli\.ts$|^fixture\.ts$/;
    const dirs = ["src/", "../core/src/", "../db/src/"].map(
      (dir) => new URL(dir, API_ROOT),
    );
    const reads: string[] = [];
    for (const dir of dirs) {
      for (const file of await readdir(dir)) {
        if (!file.endsWith(".ts") || unserved.test(file)) continue;
        const source = await readFile(new URL(file, dir), "utf8");
        for (const [, name] of source.matchAll(/process\.env(?:\.(\w+)|\[)/g)) {
          reads.push(name ?? `${file}: process.env[...]`);
        }
      }
    }
    expect(reads.filter((name) => !allowed.has(name))).toEqual([]);
  });
});
