import { createHash } from "node:crypto";
import type { Client, InStatement } from "@libsql/client";
import type { OrgSearchResponse } from "@nonprofits/core";
import { switchServedDatabase } from "@nonprofits/db";
import { dataDbFixture, type LocalDb } from "@nonprofits/db/fixture";
import { afterEach, describe, expect, test, vi } from "vitest";
import { POINTER_TTL_MS } from "./data-db.ts";
import { SEARCH_RECORD_VERSION } from "./org-searcher.ts";
import {
  memorySearchCache,
  type WorkersCache,
  workersSearchCache,
} from "./search-cache.ts";
import {
  freshClient,
  insertKey,
  seedUsage,
  type TestApi,
  type TestApiOptions,
  testApi,
} from "./test-support.ts";

let api: TestApi;
const extra: LocalDb[] = [];
/** Name searches run on any data database the app opened. */
let searchesRun = 0;

const sqlOf = (statement: InStatement) =>
  typeof statement === "string" ? statement : statement.sql;

/** `db`, counting each batch that ranks names on it. */
function countingSearches(db: Client): Client {
  return new Proxy(db, {
    get(target, property) {
      if (property === "batch") {
        return (statements: InStatement[], mode?: "read" | "write") => {
          if (statements.some((s) => sqlOf(s).includes("orgs_fts MATCH"))) {
            searchesRun += 1;
          }
          return target.batch(statements, mode);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function start(options: TestApiOptions = {}) {
  searchesRun = 0;
  api = await testApi({ dataDbAs: countingSearches, ...options });
  return api;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await api.dispose();
  for (const db of extra.splice(0)) await db.dispose();
});

/** The requests `key_usage` counts for `subject` on the test clock's first day. */
async function countedToday(subject: string): Promise<number> {
  const rows = await api.appDb.client.execute({
    sql: "SELECT requests FROM key_usage WHERE subject = ?1 AND day = '2026-10-05'",
    args: [subject],
  });
  return Number(rows.rows[0]?.requests ?? 0);
}

function searchAs(authorization: string, query = "q=red%20cross") {
  return api.app.request(`/v1/search?${query}`, {
    headers: { ...freshClient(), authorization },
  });
}

describe("a repeated search", () => {
  test("is answered without ranking again, and still counts against the key's daily quota", async () => {
    await start();
    const { id, key } = await insertKey(api);
    await seedUsage(api, id, "2026-10-05", 48);

    const first = await searchAs(`Bearer ${key}`);
    const second = await searchAs(`Bearer ${key}`);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toStrictEqual(await first.json());
    expect(searchesRun).toBe(1);
    expect(await countedToday(id)).toBe(50);
    expect((await searchAs(`Bearer ${key}`)).status).toBe(429);
  });

  test("from a bad key is 401 though a good key's identical search is cached", async () => {
    await start();
    const { key } = await insertKey(api);
    expect((await searchAs(`Bearer ${key}`)).status).toBe(200);

    const response = await searchAs(`Bearer npk_${"Q".repeat(64)}`);

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "invalid_api_key" });
    expect(searchesRun).toBe(1);
  });

  test("after the pointer switches to a new build ranks again on it", async () => {
    await start();
    const { key } = await insertKey(api);
    expect((await searchAs(`Bearer ${key}`)).status).toBe(200);
    const next = await dataDbFixture("20261010T030000Z");
    extra.push(next);
    await switchServedDatabase(api.appDb.client, {
      expected: "nonprofits-fixture",
      to: { name: "nonprofits-next", url: next.url },
      buildId: "20261010T030000Z",
    });
    api.clock.advance(POINTER_TTL_MS);

    const response = await searchAs(`Bearer ${key}`);

    expect(response.status).toBe(200);
    expect(searchesRun).toBe(2);
  });

  test("an hour later ranks again", async () => {
    await start();
    const { key } = await insertKey(api);
    expect((await searchAs(`Bearer ${key}`)).status).toBe(200);
    api.clock.advance(60 * 60 * 1000 - 1);
    expect((await searchAs(`Bearer ${key}`)).status).toBe(200);
    expect(searchesRun).toBe(1);

    api.clock.advance(1);

    expect((await searchAs(`Bearer ${key}`)).status).toBe(200);
    expect(searchesRun).toBe(2);
  });

  test("in other letter case is answered from the cache, at another page size ranks again", async () => {
    await start();
    const { key } = await insertKey(api);
    expect((await searchAs(`Bearer ${key}`, "q=red%20cross")).status).toBe(200);

    expect((await searchAs(`Bearer ${key}`, "q=RED%20Cross")).status).toBe(200);
    expect(searchesRun).toBe(1);
    const fewer = await searchAs(`Bearer ${key}`, "q=red%20cross&limit=1");

    expect(fewer.status).toBe(200);
    expect(searchesRun).toBe(2);
    expect((await fewer.json()) as OrgSearchResponse).toMatchObject({
      limit: 1,
      results: [{ ein: "530196605" }],
    });
  });
});

describe("a search cached by the release before revocation in search", () => {
  /** The record that release wrote: no `revocation`. */
  const staleRecords = [
    {
      ein: "530196605",
      name: "AMERICAN NATIONAL RED CROSS",
      city: "WASHINGTON",
      state: "DC",
      bmf: null,
      pub78: null,
    },
  ];
  const keyAt = (version: number) =>
    JSON.stringify([version, "20260910T030000Z", 10, ["red", "cross"]]);

  test("is not served: the search ranks again and answers revoked", async () => {
    const cache = memorySearchCache(() => new Date());
    await cache.set(keyAt(SEARCH_RECORD_VERSION - 1), staleRecords, {
      ttl: 3600,
    });
    await start({ searchCache: cache });
    const { key } = await insertKey(api);

    const response = await searchAs(`Bearer ${key}`);

    expect(response.status).toBe(200);
    expect(searchesRun).toBe(1);
    expect((await response.json()) as OrgSearchResponse).toMatchObject({
      results: [{ ein: "530196605", is501c3: true, revoked: false }],
    });
  });

  test("the same record under the current version's key is served from the cache", async () => {
    const cache = memorySearchCache(() => new Date());
    await cache.set(
      keyAt(SEARCH_RECORD_VERSION),
      staleRecords.map((record) => ({ ...record, revocation: null })),
      { ttl: 3600 },
    );
    await start({ searchCache: cache });
    const { key } = await insertKey(api);

    const response = await searchAs(`Bearer ${key}`);

    expect(response.status).toBe(200);
    expect(searchesRun).toBe(0);
    expect((await response.json()) as OrgSearchResponse).toMatchObject({
      results: [{ ein: "530196605" }],
    });
  });
});

describe("a search cache that fails", () => {
  test("is a miss: the search is ranked and answered", async () => {
    const unreachable = async () => {
      throw new Error("runtime cache unreachable");
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await start({ searchCache: { get: unreachable, set: unreachable } });
    const { key } = await insertKey(api);

    const response = await searchAs(`Bearer ${key}`);

    expect(response.status).toBe(200);
    expect((await response.json()) as OrgSearchResponse).toMatchObject({
      results: [{ ein: "530196605" }],
    });
    expect(searchesRun).toBe(1);
    expect(
      logged.mock.calls.map(([line]) => JSON.parse(String(line)).event),
    ).toStrictEqual(["search_cache_unavailable", "search_cache_unavailable"]);
  });
});

/** A `Cache` holding what `put` is given by URL, as the Cache API does, and recording each put. */
function stubWorkersCache() {
  const entries = new Map<string, Response>();
  const puts: Request[] = [];
  const cache: WorkersCache = {
    async match(request) {
      return entries.get(request.url)?.clone();
    },
    async put(request, response) {
      puts.push(request);
      entries.set(request.url, response);
    },
  };
  return { cache, entries, puts };
}

describe("the Workers Cache API search cache", () => {
  test("returns what was set, and null for a key never set", async () => {
    const { cache } = stubWorkersCache();
    const searchCache = workersSearchCache(cache);

    await searchCache.set("a key", [{ ein: "530196605" }], { ttl: 60 });

    expect(await searchCache.get("a key")).toStrictEqual([
      { ein: "530196605" },
    ]);
    expect(await searchCache.get("another key")).toBeNull();
  });

  test("stores a public JSON response for the TTL under a synthetic HTTPS URL made from the key's SHA-256", async () => {
    const { cache, entries, puts } = stubWorkersCache();

    await workersSearchCache(cache).set("zyzf qeij", ["first"], { ttl: 3600 });

    const digest = createHash("sha256").update("zyzf qeij").digest("hex");
    expect(puts.map((request) => request.url)).toStrictEqual([
      `https://org-search.cache.invalid/${digest}`,
    ]);
    const stored = entries.get(puts[0]?.url ?? "");
    expect(stored?.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(stored?.headers.get("content-type")).toBe("application/json");
  });

  test("keeps apart keys that differ only in case or length", async () => {
    const { cache } = stubWorkersCache();
    const searchCache = workersSearchCache(cache);

    await searchCache.set("Red Cross", ["upper"], { ttl: 60 });
    await searchCache.set("red cross", ["lower"], { ttl: 60 });
    await searchCache.set("x".repeat(5000), ["long"], { ttl: 60 });

    expect(await searchCache.get("Red Cross")).toStrictEqual(["upper"]);
    expect(await searchCache.get("red cross")).toStrictEqual(["lower"]);
    expect(await searchCache.get("x".repeat(5000))).toStrictEqual(["long"]);
  });

  test("where the runtime has no Cache API, get and set reject, which a search reads as a miss", async () => {
    // under Node `caches` is absent, so no default cache is found
    const absent = workersSearchCache();

    await expect(absent.get("k")).rejects.toThrow("Cache API is unavailable");
    await expect(absent.set("k", 1, { ttl: 1 })).rejects.toThrow(
      "Cache API is unavailable",
    );
  });

  test("a search over a runtime with no Cache API is ranked and answered, the miss logged", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await start({ searchCache: workersSearchCache() });
    const { key } = await insertKey(api);

    const response = await searchAs(`Bearer ${key}`);

    expect(response.status).toBe(200);
    expect(searchesRun).toBe(1);
    expect(
      logged.mock.calls.map(([line]) => JSON.parse(String(line)).event),
    ).toStrictEqual(["search_cache_unavailable", "search_cache_unavailable"]);
  });
});
