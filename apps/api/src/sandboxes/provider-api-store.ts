// What RelayRunner asked Provider API providers for: runner_request, one row per runner, kept
// current as it goes. See src/sandboxes/provider-api.ts for the calls themselves.
import { eq } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { errorMessage } from "../errors.ts";
import { log } from "../log.ts";

type RequestRow = typeof schema.runnerRequest.$inferInsert;
export type RunnerRequestState = RequestRow["state"];

/** Records a runner RelayRunner is about to ask for. */
export async function recordRequest(db: Db, row: Omit<RequestRow, "updatedAt">) {
  await db.insert(schema.runnerRequest).values({ ...row, updatedAt: new Date() });
}

/** Moves a request along. Never fails the caller: the request row is a record, not a lock. */
export async function updateRequest(
  db: Db,
  requestId: string,
  change: Partial<Omit<RequestRow, "requestId" | "updatedAt">>,
) {
  try {
    await db
      .update(schema.runnerRequest)
      .set({ ...change, updatedAt: new Date() })
      .where(eq(schema.runnerRequest.requestId, requestId));
  } catch (error) {
    log.warn("provider_api.record_failed", "couldn't update a runner request", {
      requestId,
      error: errorMessage(error),
    });
  }
}

export async function readRequest(db: Db, requestId: string) {
  const [row] = await db
    .select()
    .from(schema.runnerRequest)
    .where(eq(schema.runnerRequest.requestId, requestId));
  return row ?? null;
}
