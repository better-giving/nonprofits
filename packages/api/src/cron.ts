import { type FreshnessDeps, guardFreshness } from "./freshness.ts";
import { pruneUsage } from "./quota.ts";

export interface CronDeps extends FreshnessDeps {
  now: () => Date;
}

/**
 * The daily maintenance the Worker's Cron Trigger runs: prune old usage rows,
 * then see that the served data is fresh. The freshness guard runs even when
 * the prune throws, and the prune's error still reaches the caller.
 */
export async function runDaily(deps: CronDeps): Promise<void> {
  try {
    await pruneUsage(deps.appDb, deps.now());
  } finally {
    await guardFreshness(deps);
  }
}
