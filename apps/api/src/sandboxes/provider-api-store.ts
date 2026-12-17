// What RelayRunner asked Provider API providers for: runner_request, one row per runner, kept
// current as it goes. See src/sandboxes/provider-api.ts for the calls themselves.
import type { LeasePrice } from "@relayrunner/providers";
import { desc, eq } from "drizzle-orm";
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

/** A lease's price as runner_request stamps it. */
export const priceColumns = (price: LeasePrice) => ({
  rate: price.rate,
  priceUsd: price.priceUsd,
  priceUnit: price.unit,
  minimumSeconds: price.minimumSeconds,
  incrementSeconds: price.incrementSeconds,
});

type PriceSelect = {
  rate: string | null;
  priceUsd: string | null;
  priceUnit: LeasePrice["unit"] | null;
  minimumSeconds: number | null;
  incrementSeconds: number | null;
};

const priceSelect = {
  rate: schema.runnerRequest.rate,
  priceUsd: schema.runnerRequest.priceUsd,
  priceUnit: schema.runnerRequest.priceUnit,
  minimumSeconds: schema.runnerRequest.minimumSeconds,
  incrementSeconds: schema.runnerRequest.incrementSeconds,
};

function leasePrice(row: PriceSelect | undefined): LeasePrice | null {
  if (!row?.rate || !row.priceUsd || !row.priceUnit) return null;
  if (row.minimumSeconds === null || row.incrementSeconds === null) return null;
  return {
    rate: row.rate,
    priceUsd: row.priceUsd,
    unit: row.priceUnit,
    minimumSeconds: row.minimumSeconds,
    incrementSeconds: row.incrementSeconds,
  };
}

/** The price a lease was stamped with, or null when it has none. */
export async function requestPrice(db: Db, requestId: string): Promise<LeasePrice | null> {
  const [row] = await db
    .select(priceSelect)
    .from(schema.runnerRequest)
    .where(eq(schema.runnerRequest.requestId, requestId))
    .limit(1);
  return leasePrice(row);
}

/** The price of the label's latest lease, or null without one. */
export async function labelPrice(db: Db, label: string): Promise<LeasePrice | null> {
  const [row] = await db
    .select(priceSelect)
    .from(schema.runnerRequest)
    .where(eq(schema.runnerRequest.label, label))
    .orderBy(desc(schema.runnerRequest.requestedAt))
    .limit(1);
  return leasePrice(row);
}
