import { bindings, defineConfig, triggers } from "cf/config";
import { PRODUCTION_ENV } from "./src/production.ts";
import {
  BURST_PERIOD_SECONDS,
  DEFAULT_LIMITS,
  KEYED_REQUESTS_PER_MINUTE,
  KEYLESS_LIMITS,
  KEYLESS_MCP_REQUESTS_PER_MINUTE,
} from "./src/quota.ts";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };
import { RATE_LIMIT_BINDINGS } from "./src/workers-limiter.ts";

/** A binding counted over `quota.ts`'s per-minute window: `limit` requests per key. */
const perMinute = (namespace: string, limit: number) =>
  bindings.rateLimit({
    namespace,
    simple: { limit, period: BURST_PERIOD_SECONDS as 60 },
  });

/**
 * Every `PRODUCTION_ENV` var that isn't optional is declared here as a secret;
 * its value is set on the Worker (`cf workers secrets update`), never here.
 * An optional var is set the same way when wanted, with no declaration.
 */
const secrets = Object.fromEntries(
  Object.entries(PRODUCTION_ENV)
    .filter(([, need]) => need !== "optional")
    .map(([name]) => [name, bindings.secret()]),
);

export default defineConfig(({ isPreview }) => ({
  worker: {
    name: "nonprofits-api",
    entrypoint,
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    previewUrls: true,
    // A preview upload is rejected outright when the build output carries
    // `triggers`, and Cloudflare runs Cron Triggers on production anyway, so
    // the daily run is declared for every build but a preview's.
    triggers: isPreview ? [] : [triggers.scheduled({ schedule: "17 3 * * *" })],
    env: {
      ...secrets,
      [RATE_LIMIT_BINDINGS.keylessBurst]: perMinute(
        "1001",
        KEYLESS_LIMITS.perMinute,
      ),
      [RATE_LIMIT_BINDINGS.keyBurst]: perMinute(
        "1002",
        DEFAULT_LIMITS.perMinute,
      ),
      [RATE_LIMIT_BINDINGS.keyedRequests]: perMinute(
        "1003",
        KEYED_REQUESTS_PER_MINUTE,
      ),
      [RATE_LIMIT_BINDINGS.keylessMcpRequests]: perMinute(
        "1004",
        KEYLESS_MCP_REQUESTS_PER_MINUTE,
      ),
    },
  },
}));
