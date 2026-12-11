import type { AppDeps } from "./app.ts";
import type { RateLimiter } from "./limiter.ts";

/** The app's per-minute limiters. */
export type Limiters = Pick<
  AppDeps,
  "keylessBurst" | "keyBurst" | "keyedRequests" | "keylessMcpRequests"
>;

/**
 * The binding name of each limiter in `cloudflare.config.ts`. A binding's
 * window and request limit are set there, not here: 60 seconds, and the limit
 * `quota.ts` names for that limiter.
 */
export const RATE_LIMIT_BINDINGS = {
  keylessBurst: "KEYLESS_BURST",
  keyBurst: "KEY_BURST",
  keyedRequests: "KEYED_REQUESTS",
  keylessMcpRequests: "KEYLESS_MCP_REQUESTS",
} as const satisfies Record<keyof Limiters, string>;

/** A Workers Rate Limiting binding, as the runtime hands it to a Worker. */
export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * A limiter counted by the Workers Rate Limiting binding `name`, bucketed by
 * the `key` it is given. A binding the Worker wasn't given, a failed call, or
 * an answer that isn't `success: true` refuses the request: the caller
 * answers a throw with `auth_unavailable`, never a pass.
 */
export function bindingRateLimiter(
  name: string,
  binding: RateLimitBinding | undefined,
): RateLimiter {
  return {
    async limit({ key }) {
      if (typeof binding?.limit !== "function") {
        throw new Error(`rate limit ${name}: no such binding`);
      }
      const outcome = await binding.limit({ key });
      return { success: outcome?.success === true };
    },
  };
}

/** The four limiters a Worker serves with, each on its own binding of `env`. */
export function workersLimiters(
  env: Readonly<Record<string, unknown>>,
): Limiters {
  const on = (limiter: keyof Limiters) =>
    bindingRateLimiter(
      RATE_LIMIT_BINDINGS[limiter],
      env[RATE_LIMIT_BINDINGS[limiter]] as RateLimitBinding | undefined,
    );
  return {
    keylessBurst: on("keylessBurst"),
    keyBurst: on("keyBurst"),
    keyedRequests: on("keyedRequests"),
    keylessMcpRequests: on("keylessMcpRequests"),
  };
}
