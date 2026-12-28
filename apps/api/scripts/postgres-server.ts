import pg from "pg";

/** The PlanetScale branches, by id. */
export const BRANCHES = { staging: "91b1gj8vr0he", production: "lt3vr64b4rav" };

/** The direct Postgres URL in this environment variable, as pg can use it. */
export function serverUrl(name: string) {
  // Checked first because the error for a malformed URL would print it, password included.
  if (!URL.canParse(process.env[name] ?? "")) throw new Error(`Set ${name} to the direct URL.`);
  const url = new URL(process.env[name]!);
  // PlanetScale's URLs carry this. It means the system's certificates, which Node already uses, but
  // pg would look for a file called "system".
  if (url.searchParams.get("sslrootcert") === "system") url.searchParams.delete("sslrootcert");
  return url;
}

export const serverClient = (url: URL) =>
  new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 15_000 });

/**
 * Closes a connection. The server sometimes never closes its side, and waiting for that held up
 * production's migrations for 16 minutes, so after a few seconds this side goes.
 */
export async function endClient(client: pg.Client) {
  const giveUp = setTimeout(() => client.connection.stream.destroy(), 5_000);
  await client.end();
  clearTimeout(giveUp);
}

/**
 * Whether a client goes to this PlanetScale branch, or to a Postgres on this machine. Check it
 * before dropping anything, so a wrong URL can't wipe another branch.
 */
export function isBranch(client: pg.Client, id: string) {
  // PlanetScale's usernames are `<role>.<branch id>`, and the branch id is what picks the branch,
  // even through a tunnel on this machine. Read from the client, since a URL's query can override
  // both.
  const branch = client.user?.split(".")[1];
  return branch ? branch === id : ["localhost", "127.0.0.1"].includes(client.host);
}
