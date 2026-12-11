import { afterEach, describe, expect, test, vi } from "vitest";
import { ROWS_WRITTEN } from "./quota.ts";
import {
  failingDb,
  freshClient,
  insertKey,
  rowsWrittenBy,
  type TestApi,
  type TestApiOptions,
  testApi,
  usageRows,
} from "./test-support.ts";
import {
  bindingRateLimiter,
  type Limiters,
  RATE_LIMIT_BINDINGS,
  type RateLimitBinding,
  workersLimiters,
} from "./workers-limiter.ts";

let api: TestApi;

async function start(options?: TestApiOptions) {
  api = await testApi(options);
  return api;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await api.dispose();
});

type Verdict = { success: boolean } | Error | undefined;

/**
 * An `env` of Workers Rate Limiting bindings that answer each with its
 * verdict in `verdicts` (a pass when absent), and record every key asked.
 */
function stubBindings(verdicts: Partial<Record<keyof Limiters, Verdict>>) {
  const checks: { binding: string; key: string }[] = [];
  const env: Record<string, RateLimitBinding> = {};
  for (const limiter of Object.keys(
    RATE_LIMIT_BINDINGS,
  ) as (keyof Limiters)[]) {
    const binding = RATE_LIMIT_BINDINGS[limiter];
    env[binding] = {
      async limit({ key }) {
        checks.push({ binding, key });
        const verdict =
          limiter in verdicts ? verdicts[limiter] : { success: true };
        if (verdict instanceof Error) throw verdict;
        return verdict as { success: boolean };
      },
    };
  }
  return { limiters: workersLimiters(env), checks };
}

function lookup(headers: Record<string, string>) {
  return api.app.request("/v1/orgs/530196605", { headers });
}

function mcpInitialize(headers: Record<string, string>) {
  return api.app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "rate-limit-test", version: "1.0.0" },
      },
    }),
  });
}

/** A request with a key no other request sends, and that key's id. */
async function keyedLookup(api: TestApi) {
  const { id, key } = await insertKey(api);
  const response = await lookup({
    ...freshClient(),
    authorization: `Bearer ${key}`,
  });
  return { response, keyId: id };
}

/**
 * Each limiter, a request that reaches it with every limiter before it
 * passing, and what its binding is asked to count that request against: the
 * key's id, or the client's `ip:` subject.
 */
const LIMITED: {
  limiter: keyof Limiters;
  send: (api: TestApi) => Promise<{ response: Response; keyId?: string }>;
  bucket: "key" | "client";
  detail: string;
}[] = [
  {
    limiter: "keylessBurst",
    send: async () => ({ response: await lookup(freshClient()) }),
    bucket: "client",
    detail:
      "Requests without an API key are limited to 1 request per minute per IP address. Retry in 60 seconds. An API key lifts this limit: ask the operator for one.",
  },
  {
    limiter: "keyBurst",
    send: keyedLookup,
    bucket: "key",
    detail:
      "This key's limit of 10 requests per minute is reached. Retry in 60 seconds.",
  },
  {
    limiter: "keyedRequests",
    send: keyedLookup,
    bucket: "client",
    detail:
      "Requests with an API key from one client are limited to 600 requests per minute. Retry in 60 seconds.",
  },
  {
    limiter: "keylessMcpRequests",
    send: async () => ({ response: await mcpInitialize(freshClient()) }),
    bucket: "client",
    detail:
      "HTTP requests to /mcp without an API key are limited to 60 per minute per IP address, whatever MCP messages each carries. Retry in 60 seconds. An API key lifts this limit: ask the operator for one.",
  },
];

describe("the per-minute limiters on Workers Rate Limiting bindings, the bindings stubbed", () => {
  test.each(LIMITED)(
    "$limiter refused: the request is a 429 with the in-memory limiter's code, message and Retry-After, counted nowhere",
    async ({ limiter, send, bucket, detail }) => {
      const bindings = stubBindings({ [limiter]: { success: false } });
      await start({ limiters: bindings.limiters });

      const { response, keyId } = await send(api);

      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("60");
      expect(await response.json()).toStrictEqual({
        type: "about:blank",
        title: "Too Many Requests",
        status: 429,
        code: "per_minute_limit_exceeded",
        detail,
      });
      const asked = bindings.checks.find(
        (c) => c.binding === RATE_LIMIT_BINDINGS[limiter],
      );
      if (bucket === "key") expect(asked?.key).toBe(keyId);
      else expect(asked?.key).toMatch(/^ip:/);
      expect(await usageRows(api)).toBe(0);
    },
  );

  test("a client over the keyed-request binding is refused before its key is read", async () => {
    const bindings = stubBindings({ keyedRequests: { success: false } });
    await start({
      limiters: bindings.limiters,
      appDbAs: (db) => failingDb(db, /apikey/),
    });

    const response = await lookup({
      ...freshClient(),
      authorization: `Bearer npk_${"Q".repeat(64)}`,
    });

    expect(response.status).toBe(429);
    expect(bindings.checks.map((c) => c.binding)).toStrictEqual([
      RATE_LIMIT_BINDINGS.keyedRequests,
    ]);
  });

  test("a served request writes the rows it writes over the in-memory limiters", async () => {
    await start({ limiters: stubBindings({}).limiters });

    const keyless = await rowsWrittenBy(api, () => lookup(freshClient()));
    const { key } = await insertKey(api);
    const keyed = await rowsWrittenBy(api, () =>
      lookup({ ...freshClient(), authorization: `Bearer ${key}` }),
    );

    expect([keyless, keyed]).toStrictEqual([
      ROWS_WRITTEN.metered,
      ROWS_WRITTEN.metered,
    ]);
  });
});

describe("a limiter that can't answer fails closed", () => {
  test.each(LIMITED)(
    "$limiter, when its binding call fails: a 503 auth_unavailable problem, never a pass, counted nowhere",
    async ({ limiter, send }) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      await start({
        limiters: stubBindings({ [limiter]: new Error("binding unreachable") })
          .limiters,
      });

      const { response } = await send(api);

      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBeNull();
      expect(await response.json()).toMatchObject({ code: "auth_unavailable" });
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining('"event":"auth_unavailable"'),
      );
      expect(await usageRows(api)).toBe(0);
    },
  );

  test.each(LIMITED)(
    "$limiter, when the Worker has no such binding: a 503 auth_unavailable problem",
    async ({ limiter, send }) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { [RATE_LIMIT_BINDINGS[limiter]]: _, ...rest } = Object.fromEntries(
        Object.values(RATE_LIMIT_BINDINGS).map((name) => [
          name,
          { limit: async () => ({ success: true }) },
        ]),
      );
      await start({ limiters: workersLimiters(rest) });

      const { response } = await send(api);

      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "auth_unavailable" });
      expect(await usageRows(api)).toBe(0);
    },
  );
});

describe("bindingRateLimiter", () => {
  test("passes the key to the binding and reports its success", async () => {
    const asked: string[] = [];
    const limiter = bindingRateLimiter("KEY_BURST", {
      async limit({ key }) {
        asked.push(key);
        return { success: key === "ip:ok" };
      },
    });

    expect(await limiter.limit({ key: "ip:ok" })).toStrictEqual({
      success: true,
    });
    expect(await limiter.limit({ key: "ip:over" })).toStrictEqual({
      success: false,
    });
    expect(asked).toStrictEqual(["ip:ok", "ip:over"]);
  });

  test.each([
    ["no answer", undefined],
    ["an answer without success", {}],
    ["a success that isn't true", { success: "yes" }],
  ])("%s refuses the request", async (_, answer) => {
    const limiter = bindingRateLimiter("KEY_BURST", {
      limit: async () => answer as { success: boolean },
    });

    expect(await limiter.limit({ key: "ip:x" })).toStrictEqual({
      success: false,
    });
  });

  test("a call that throws rejects, and an absent binding rejects naming it", async () => {
    await expect(
      bindingRateLimiter("KEY_BURST", {
        limit: async () => {
          throw new Error("down");
        },
      }).limit({ key: "ip:x" }),
    ).rejects.toThrow("down");
    await expect(
      bindingRateLimiter("KEY_BURST", undefined).limit({ key: "ip:x" }),
    ).rejects.toThrow("rate limit KEY_BURST: no such binding");
  });
});
