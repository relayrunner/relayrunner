import { withPgClient } from "../db/pg-client.ts";
import type { Bindings } from "../env.ts";
import { finishCopy } from "./finish.ts";
import { finishCopyBack } from "./finish-back.ts";
import { PACE, type Pace } from "./run.ts";
import { ToD1 } from "./to-d1.ts";
import { ToPostgres } from "./to-postgres.ts";

/** Nothing else uses D1 once the app is on Postgres or waits for it, so copying needn't leave it room. */
const FAST: Partial<Pace> = { restFactor: 0.5, pageMs: 100, slowMs: 5_000 };

/**
 * Copies for up to a minute from the database the app is on to the other one (docs/postgres.md).
 * Answers what's left, or null when another run is at it.
 */
export async function copyAppDatabase(bindings: Bindings, pace: Partial<Pace> = {}) {
  const { APP_DATABASE: database, APP_DATABASE_COPY: mode } = bindings;
  // Until the copy to the app's new database is finished the app waits, so that goes on first.
  const isBack =
    database === "postgres"
      ? await finishCopy(bindings)
      : database === "d1" && !(await finishCopyBack(bindings));
  const Run = isBack ? ToD1 : ToPostgres;
  const isD1Free = isBack || database === "postgres";
  // Nothing to say about a dropped connection: the next query fails, and that ends the run.
  return withPgClient(
    bindings.APP_DB!,
    () => {},
    (client) =>
      new Run(
        bindings.DB as D1Database,
        client,
        { ...PACE, ...(isD1Free && FAST), ...pace },
        isD1Free || mode === "closing",
      ).run(),
  );
}
