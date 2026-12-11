import { afterEach, describe, expect, test, vi } from "vitest";
import { appDbClient, dataDbClient } from "./web.ts";

const TOKEN = "test-only-turso-token-0123456789abcdef";
const LOCAL = "is a local database, which a Worker can't open";

/** Stubs the global fetch, which a client would reach the network with. */
function stubFetch() {
  const fetch = vi.fn(async () => {
    throw new Error("no network in tests");
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("appDbClient", () => {
  test("refuses an env without the app database url", () => {
    expect(() => appDbClient({})).toThrow("TURSO_APP_DB_URL is not set");
  });

  test("refuses a local database, never naming the token", () => {
    for (const url of ["file:app.db", "file::memory:", ":memory:"]) {
      expect(() =>
        appDbClient({ TURSO_APP_DB_URL: url, TURSO_APP_DB_TOKEN: TOKEN }),
      ).toThrow(new Error(`${url} ${LOCAL}`));
    }
  });

  test("refuses a remote url without its token, or with a blank one", () => {
    for (const token of [undefined, ""]) {
      expect(() =>
        appDbClient({
          TURSO_APP_DB_URL: "libsql://app-org.turso.io",
          TURSO_APP_DB_TOKEN: token,
        }),
      ).toThrow(new Error("TURSO_APP_DB_TOKEN is not set"));
    }
  });

  test("refuses a non-loopback http url without a token", () => {
    expect(() =>
      appDbClient({ TURSO_APP_DB_URL: "http://app.example.test:8080" }),
    ).toThrow("TURSO_APP_DB_TOKEN is not set");
  });

  test("opens a remote url with its token without a request", () => {
    const fetch = stubFetch();
    appDbClient({
      TURSO_APP_DB_URL: "libsql://app-org.turso.io",
      TURSO_APP_DB_TOKEN: TOKEN,
    }).close();
    expect(fetch).not.toHaveBeenCalled();
  });

  test("accepts a loopback http url (turso dev) without a token", () => {
    const fetch = stubFetch();
    for (const url of ["http://127.0.0.1:8080", "http://localhost:8080"]) {
      appDbClient({ TURSO_APP_DB_URL: url }).close();
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("dataDbClient", () => {
  test("refuses a local database the pointer names", () => {
    const url = "file:data.db";
    expect(() => dataDbClient(url, { TURSO_DATA_DB_TOKEN: TOKEN })).toThrow(
      new Error(`${url} ${LOCAL}`),
    );
  });

  test("refuses a remote url without the group token, or a blank one", () => {
    for (const token of [undefined, ""]) {
      expect(() =>
        dataDbClient("libsql://data-org.turso.io", {
          TURSO_DATA_DB_TOKEN: token,
        }),
      ).toThrow(new Error("TURSO_DATA_DB_TOKEN is not set"));
    }
  });

  test("opens a remote url with the group token without a request", () => {
    const fetch = stubFetch();
    dataDbClient("libsql://data-org.turso.io", {
      TURSO_DATA_DB_TOKEN: TOKEN,
    }).close();
    expect(fetch).not.toHaveBeenCalled();
  });
});
