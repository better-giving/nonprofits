// What either driver build needs to tell where a database is: no runtime
// import of @libsql/client, so `./node` and `./web` share it.

/**
 * Where the app database is: a `libsql://` Turso URL with a read-write token
 * scoped to that one database, or a local `file:` or loopback `http:` URL,
 * which takes none.
 */
export interface AppDbEnv {
  TURSO_APP_DB_URL?: string | undefined;
  TURSO_APP_DB_TOKEN?: string | undefined;
}

/**
 * The token every data database is read with: read-only and scoped to the
 * group, so a database the import creates next month needs no new secret.
 */
export interface DataDbEnv {
  TURSO_DATA_DB_TOKEN?: string | undefined;
}

export function isLocalUrl(url: string): boolean {
  return url.startsWith("file:") || url === ":memory:";
}

/**
 * The `createClient` config for a remote `url`: with `authToken` when set,
 * without one only for `turso dev`'s loopback server. Throws naming
 * `tokenVar` otherwise, never the token's value.
 */
export function remoteConfig(
  url: string,
  authToken: string | undefined,
  tokenVar: string,
): { url: string; authToken?: string } {
  if (authToken) return { url, authToken };
  if (isLoopbackHttp(url)) return { url };
  // the server would answer 401 on the first query instead
  throw new Error(`${tokenVar} is not set`);
}

/** `turso dev`'s server, which takes no token. */
function isLoopbackHttp(url: string): boolean {
  const { protocol, hostname } = new URL(url);
  return (
    protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(hostname)
  );
}
