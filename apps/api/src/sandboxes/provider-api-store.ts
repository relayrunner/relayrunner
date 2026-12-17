// What RelayRunner asked Provider API providers for: runner_request, one row per runner, kept
// current as it goes. See src/sandboxes/provider-api.ts for the calls themselves.
import type { LeaseRow } from "@relayrunner/providers";
import { eq } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { errorMessage } from "../errors.ts";
import { log } from "../log.ts";

type RequestRow = typeof schema.runnerRequest.$inferInsert;
export type RunnerRequestState = RequestRow["state"];

/**
 * A price row's id: a hash of the provider and the row as the file wrote it, keys sorted, so the
 * same row read again is the same id and a changed row is a new one.
 */
export async function priceRowId(provider: string, entry: Record<string, unknown>) {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sorted)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, sorted((v as Record<string, unknown>)[k])]),
          )
        : v;
  const bytes = new TextEncoder().encode(JSON.stringify([provider, sorted(entry)]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `prw_${[...digest].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Records a runner RelayRunner is about to ask for, with the price row it's priced at: the row is
 * kept (once, however many leases use it) and linked to the request, all in one batch.
 */
export async function recordRequest(db: Db, row: Omit<RequestRow, "updatedAt">, price: LeaseRow) {
  const at = new Date();
  const id = await priceRowId(row.provider, price.entry);
  await db.batch([
    db.insert(schema.runnerRequest).values({ ...row, updatedAt: at }),
    db
      .insert(schema.priceRow)
      .values({
        id,
        provider: row.provider,
        rate: price.rate,
        item: price.item,
        basis: price.basis,
        unit: price.unit,
        priceUsd: price.priceUsd,
        minimumSeconds: price.minimumSeconds,
        incrementSeconds: price.incrementSeconds,
        from: price.from,
        entry: price.entry,
        firstSeenAt: at,
      })
      .onConflictDoNothing(),
    db
      .insert(schema.leasePrice)
      .values({ requestId: row.requestId, item: price.item, priceRowId: id }),
  ]);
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
