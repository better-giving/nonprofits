// Workers entry: clients over `@libsql/client/web`, which speaks Turso's HTTP
// and WebSocket protocols with `fetch`, so no native libSQL binding is bundled
// into a Worker. It opens no local `file:` database: `./node` does, for
// the import job, the cli, local dev and the tests.
import { type Client, createClient } from "@libsql/client/web";
import {
  type AppDbEnv,
  type DataDbEnv,
  isLocalUrl,
  isLoopbackHttp,
} from "./endpoint.ts";

export type { AppDbEnv, DataDbEnv } from "./endpoint.ts";

function connect(
  url: string,
  authToken: string | undefined,
  tokenVar: string,
): Client {
  if (isLocalUrl(url)) {
    throw new Error(`${url} is a local database, which a Worker can't open`);
  }
  if (authToken) return createClient({ url, authToken });
  if (isLoopbackHttp(url)) return createClient({ url });
  // the server would answer 401 on the first query instead
  throw new Error(`${tokenVar} is not set`);
}

/** A client on the app database `env` names: auth, usage, and the served-database pointer. */
export function appDbClient(env: AppDbEnv): Client {
  // no local default here: a deploy missing the url fails, not serves an empty file
  if (!env.TURSO_APP_DB_URL) throw new Error("TURSO_APP_DB_URL is not set");
  return connect(
    env.TURSO_APP_DB_URL,
    env.TURSO_APP_DB_TOKEN,
    "TURSO_APP_DB_TOKEN",
  );
}

/** A client on the data database at `url`, the pointer's `database_url`. */
export function dataDbClient(url: string, env: DataDbEnv): Client {
  return connect(url, env.TURSO_DATA_DB_TOKEN, "TURSO_DATA_DB_TOKEN");
}
