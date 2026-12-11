import { Hono } from "hono";
import { createApp } from "./app.ts";
import { runDaily } from "./cron.ts";
import { logFailure } from "./log.ts";
import { problem } from "./problem.ts";
import { missingEnv, type Platform, productionDeps } from "./production.ts";

/** A Worker's `env`: its vars and secrets as strings, its bindings as objects. */
export type WorkerEnv = Readonly<Record<string, unknown>>;

/** What the Worker uses of the runtime's `ExecutionContext`. */
export interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** What a request or a Cron Trigger serves with, built from one `env`. */
interface Serving {
  fetch: (request: Request) => Response | Promise<Response>;
  daily: () => Promise<void>;
}

function describeMissing(missing: string[]): string {
  return `Set ${missing.join(", ")} as the Worker's secrets or variables, then redeploy.`;
}

/**
 * Answers every request with a 503 `detail`, and fails every daily run with
 * `failure`. Opens no database.
 */
function unservable(detail: string, failure: unknown): Serving {
  const app = new Hono().all("*", () =>
    problem(503, "server_misconfigured", detail),
  );
  return {
    fetch: (request) => app.fetch(request),
    daily: async () => {
      throw failure;
    },
  };
}

// the cause is logged, not answered: a driver's error can echo a database url
const UNBUILDABLE =
  "The Worker could not start from its secrets and variables; its logs name the cause. Correct them, then redeploy.";

/** The vars of `env`: its strings, leaving the bindings out. */
function varsOf(env: WorkerEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/**
 * The Worker's two entry points over `platform`, the drivers and bindings a
 * Worker brings: `fetch` serves the app, and `scheduled` runs the daily
 * maintenance. Either answers a misconfigured `env`, or one the app can't be
 * built from, without opening a database. The app is built once per `env`,
 * which a Worker keeps across requests.
 */
export function createWorker(platform: (env: WorkerEnv) => Platform) {
  const built = new WeakMap<object, Serving>();

  function servingOf(env: WorkerEnv): Serving {
    const cached = built.get(env);
    if (cached !== undefined) return cached;
    const vars = varsOf(env);
    const missing = missingEnv(vars);
    let serving: Serving;
    if (missing.length > 0) {
      const detail = describeMissing(missing);
      logFailure("server_misconfigured", detail);
      serving = unservable(
        detail,
        new Error(`server_misconfigured: ${detail}`),
      );
    } else {
      try {
        // throws on a malformed or local database url, which `missingEnv` passes
        const deps = productionDeps(vars, platform(env));
        const app = createApp(deps);
        serving = {
          fetch: (request) => app.fetch(request),
          daily: () => runDaily(deps),
        };
      } catch (error) {
        logFailure("server_misconfigured", error);
        serving = unservable(UNBUILDABLE, error);
      }
    }
    built.set(env, serving);
    return serving;
  }

  return {
    fetch(request: Request, env: WorkerEnv): Response | Promise<Response> {
      return servingOf(env).fetch(request);
    },

    /** The Cron Trigger: the run is held open past this call with `waitUntil`. */
    async scheduled(
      _controller: unknown,
      env: WorkerEnv,
      ctx: WorkerContext,
    ): Promise<void> {
      ctx.waitUntil(
        Promise.resolve()
          .then(() => servingOf(env).daily())
          .catch((error: unknown) => {
            logFailure("daily_failed", error);
            throw error;
          }),
      );
    },
  };
}
