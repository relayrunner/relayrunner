// What RelayRunner asked Provider API providers for: runner_request, one row per runner, kept
// current as it goes. See src/sandboxes/provider-api.ts for the calls themselves.
import type { LeasePrice, LeaseRow } from "@relayrunner/providers";
import { and, desc, eq } from "drizzle-orm";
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
    db.insert(schema.runnerRequest).values({ ...row, rate: price.rate, updatedAt: at }),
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

// A lease's machine price: its machine link's price row.
const machinePrice = {
  rate: schema.priceRow.rate,
  priceUsd: schema.priceRow.priceUsd,
  unit: schema.priceRow.unit,
  minimumSeconds: schema.priceRow.minimumSeconds,
  incrementSeconds: schema.priceRow.incrementSeconds,
};
type MachinePrice = { [K in keyof typeof machinePrice]: (typeof machinePrice)[K]["_"]["data"] };

function leasePrice(row: MachinePrice | undefined): LeasePrice | null {
  if (!row || (row.unit !== "machine_minute" && row.unit !== "machine_second")) return null;
  return { ...row, unit: row.unit };
}

/** The machine price a lease is charged at, or null when it has none. */
export async function requestPrice(db: Db, requestId: string): Promise<LeasePrice | null> {
  const [row] = await db
    .select(machinePrice)
    .from(schema.leasePrice)
    .innerJoin(schema.priceRow, eq(schema.priceRow.id, schema.leasePrice.priceRowId))
    .where(and(eq(schema.leasePrice.requestId, requestId), eq(schema.leasePrice.item, "machine")))
    .limit(1);
  return leasePrice(row);
}

/** The machine price of the label's latest lease, or null without one. */
export async function labelPrice(db: Db, label: string): Promise<LeasePrice | null> {
  const [row] = await db
    .select(machinePrice)
    .from(schema.runnerRequest)
    .innerJoin(
      schema.leasePrice,
      and(
        eq(schema.leasePrice.requestId, schema.runnerRequest.requestId),
        eq(schema.leasePrice.item, "machine"),
      ),
    )
    .innerJoin(schema.priceRow, eq(schema.priceRow.id, schema.leasePrice.priceRowId))
    .where(eq(schema.runnerRequest.label, label))
    .orderBy(desc(schema.runnerRequest.requestedAt))
    .limit(1);
  return leasePrice(row);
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
