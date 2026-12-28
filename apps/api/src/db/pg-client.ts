import { Client, types } from "pg";

/** How long to wait for a connection, and for one query, before giving up. */
const CONNECT_TIMEOUT_MS = 5_000;
const QUERY_TIMEOUT_MS = 30_000;

// pg gives a bigint as a string. Every bigint here is an id, a time or a cost, all well inside
// what a JavaScript number holds exactly, so raw SQL gets a number back like it does from D1. Set
// for all of pg, since Drizzle ignores a client's own parsers.
types.setTypeParser(types.builtins.INT8, Number);
// Postgres adds bigints up as a numeric. No column is one.
types.setTypeParser(types.builtins.NUMERIC, Number);

/**
 * Runs `work` on a connection through Hyperdrive, and closes the connection after. Hyperdrive keeps
 * the real connections open between calls, so opening one here is cheap. A Worker can't share a
 * connection between requests, so don't keep `client` past `work`.
 */
export async function withPgClient<T>(
  hyperdrive: Pick<Hyperdrive, "connectionString">,
  onLost: (error: Error) => void,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({
    connectionString: hyperdrive.connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
  });
  // A connection that drops between queries would otherwise be an uncaught error. The next query
  // on it fails, which is the error the caller sees. Workers also report the close below as one.
  let closing = false;
  client.on("error", (error) => {
    if (!closing) onLost(error);
  });
  try {
    await client.connect();
    return await work(client);
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}
