import type { OrgSearchRecord } from "@nonprofits/core";
import type { ServedData } from "./data-db.ts";
import { logFailure } from "./log.ts";
import { SEARCH_RECORD_VERSION, searchNames } from "./org-searcher.ts";

/** A build's names never change, so its results only age out; a new build is a new key. */
const TTL_SECONDS = 60 * 60;

/** Where repeated searches are answered from. */
export interface SearchCache {
  /** The value set under `key`, or null once it has expired or was never set. */
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, options: { ttl: number }): Promise<void>;
}

/**
 * The searcher's records for `words` at `limit` on the served build, from
 * `cache` when the same search set them within the hour: a word in most names
 * ranks up to 1,000 candidates, each 3 Turso rows read. The cache failing
 * to answer is a miss, and failing to store is logged: either way the search
 * is answered.
 */
export async function cachedSearch(
  cache: SearchCache,
  { client, buildId }: ServedData,
  words: string[],
  limit: number,
): Promise<OrgSearchRecord[]> {
  // FTS matches words case-insensitively, so their case is not part of the key
  const key = JSON.stringify([
    SEARCH_RECORD_VERSION,
    buildId,
    limit,
    words.map((word) => word.toLowerCase()),
  ]);
  const hit = await cache.get(key).catch((error: unknown) => {
    logFailure("search_cache_unavailable", error);
    return null;
  });
  // only `set` below writes a key holding this version
  if (hit !== null) return hit as OrgSearchRecord[];
  const records = await searchNames(client, words, limit);
  await cache
    .set(key, records, { ttl: TTL_SECONDS })
    .catch((error: unknown) => logFailure("search_cache_unavailable", error));
  return records;
}

/**
 * A cache held in this process's memory, on `now`'s clock. Every instance
 * caches on its own and keeps each entry until it is read past its TTL: for
 * local dev and tests, not a deployment.
 */
export function memorySearchCache(now: () => Date): SearchCache {
  const entries = new Map<string, { value: unknown; expiresAt: number }>();
  return {
    async get(key) {
      const entry = entries.get(key);
      if (entry === undefined) return null;
      if (now().getTime() >= entry.expiresAt) {
        entries.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(key, value, { ttl }) {
      entries.set(key, { value, expiresAt: now().getTime() + ttl * 1000 });
    },
  };
}

/** The part of a Workers `Cache` that `workersSearchCache` uses. */
export interface WorkersCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

/** `caches.default` where the runtime has the Cache API, else undefined. */
function defaultWorkersCache(): WorkersCache | undefined {
  return (globalThis as { caches?: { default?: WorkersCache } }).caches
    ?.default;
}

/** The Cache API keys on a request URL; nothing is ever fetched from this one. */
const SYNTHETIC_ORIGIN = "https://org-search.cache.invalid/";

/** SHA-256 of `key`, in hex: any length of key fits in a URL path, and distinct searches don't collide. */
async function keyUrl(key: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${SYNTHETIC_ORIGIN}${hex}`;
}

/**
 * The Workers Cache API (`caches.default`): each entry is a JSON response held
 * for its TTL under a synthetic HTTPS URL made from the key's SHA-256, shared
 * by every Worker instance in the data centre that served the search. Where the
 * runtime has no Cache API, or a call fails, `get` and `set` reject: the caller
 * reads that as a miss and logs it.
 */
export function workersSearchCache(
  cache: WorkersCache | undefined = defaultWorkersCache(),
): SearchCache {
  const cacheApi = () => {
    if (cache === undefined) throw new Error("the Cache API is unavailable");
    return cache;
  };
  return {
    async get(key) {
      const hit = await cacheApi().match(new Request(await keyUrl(key)));
      return hit === undefined ? null : hit.json();
    },
    async set(key, value, { ttl }) {
      await cacheApi().put(
        new Request(await keyUrl(key)),
        new Response(JSON.stringify(value), {
          headers: {
            "content-type": "application/json",
            "cache-control": `public, max-age=${ttl}`,
          },
        }),
      );
    },
  };
}
