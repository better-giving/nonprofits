import { appDbClient, dataDbClient } from "@nonprofits/db/web";
import { workersSearchCache } from "./search-cache.ts";
import { createWorker } from "./worker-handler.ts";
import { workersLimiters } from "./workers-limiter.ts";

/**
 * The deployed Worker, built by `cf build` from `cloudflare.config.ts`: the
 * app over Turso's web client, the rate-limit bindings and the Cache API.
 */
export default createWorker((env) => ({
  appDbClient,
  dataDbClient,
  limiters: workersLimiters(env),
  searchCache: workersSearchCache(),
}));
