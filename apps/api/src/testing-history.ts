import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

const migrationsFolder = fileURLToPath(new URL("../migrations-history", import.meta.url));

/**
 * A history database for tests: Postgres compiled to WebAssembly, in this process, answering on a
 * local port, so the app reaches it with the same driver as Hyperdrive. Starting one takes a second
 * or two, so share it across a file's tests. It takes one connection at a time.
 */
export async function createTestHistory({ migrated = true } = {}) {
  const postgres = await PGlite.create();
  if (migrated) await migrate(drizzle(postgres), { migrationsFolder });
  const server = new PGLiteSocketServer({ db: postgres, host: "127.0.0.1", port: 0 });
  await server.start();
  return {
    connectionString: `postgres://postgres:postgres@${server.getServerConn()}/postgres`,
    close: async () => {
      await server.stop();
      await postgres.close();
    },
  };
}
