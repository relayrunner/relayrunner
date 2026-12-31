// What RelayRunner asked Provider API providers for: runner_request, one row per runner, kept
// current as it goes. See src/providers/compute/provider-api.ts for the calls themselves.
import type { LeasePrice, MachinePrice } from "@relayrunner/providers";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { errorMessage } from "../../errors.ts";
import { log } from "../../log.ts";

type RequestRow = typeof schema.runnerRequest.$inferInsert;
export type RunnerRequestState = RequestRow["state"];

/**
 * A listed price's id: a hash of the provider and the price as the file wrote it, keys sorted, so
 * the same price read again is the same id and a changed price is a new one.
 */
export async function listedPriceId(provider: string, entry: Record<string, unknown>) {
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
  return `lpr_${[...digest].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Records a runner RelayRunner is about to ask for, with the listed price it's priced at: the price
 * is kept (once, however many leases use it) and linked to the request, all in one batch. Returns
 * the listed price's id.
 */
export async function recordRequest(
  db: Db,
  row: Omit<RequestRow, "updatedAt">,
  price: MachinePrice,
): Promise<string> {
  const at = new Date();
  const id = await listedPriceId(row.provider, price.entry);
  await db.batch([
    db.insert(schema.runnerRequest).values({ ...row, updatedAt: at }),
    db
      .insert(schema.providerListedPrice)
      .values({
        id,
        provider: row.provider,
        priceKey: price.key,
        item: price.item,
        basis: price.basis,
        unit: price.unit,
        priceUsd: price.priceUsd,
        minimumSeconds: price.minimumSeconds,
        incrementSeconds: price.incrementSeconds,
        tier: price.tier,
        from: price.from,
        entry: price.entry,
        firstReadAt: at,
      })
      .onConflictDoNothing(),
    db
      .insert(schema.leasePrice)
      .values({ requestId: row.requestId, item: price.item, listedPriceId: id }),
  ]);
  return id;
}

// A lease's machine price: the listed price its machine link points at.
const listed = schema.providerListedPrice;
const chargedAt = {
  listedPriceId: listed.id,
  key: listed.priceKey,
  priceUsd: listed.priceUsd,
  unit: listed.unit,
  minimumSeconds: listed.minimumSeconds,
  incrementSeconds: listed.incrementSeconds,
};
type ChargedAt = { [K in keyof typeof chargedAt]: (typeof chargedAt)[K]["_"]["data"] };

function leasePrice(row: ChargedAt | undefined): LeasePrice | null {
  if (!row || (row.unit !== "machine_minute" && row.unit !== "machine_second")) return null;
  return { ...row, unit: row.unit };
}

/** The machine price a lease is charged at, or null when it has none. */
export async function requestPrice(db: Db, requestId: string): Promise<LeasePrice | null> {
  const [row] = await db
    .select(chargedAt)
    .from(schema.leasePrice)
    .innerJoin(listed, eq(listed.id, schema.leasePrice.listedPriceId))
    .where(and(eq(schema.leasePrice.requestId, requestId), eq(schema.leasePrice.item, "machine")))
    .limit(1);
  return leasePrice(row);
}

/** The machine price of the latest lease from `provider` on a job's labels, or null without one. */
export async function labelPrice(
  db: Db,
  labels: string[],
  provider: string,
): Promise<LeasePrice | null> {
  const [row] = await db
    .select(chargedAt)
    .from(schema.runnerRequest)
    .innerJoin(
      schema.leasePrice,
      and(
        eq(schema.leasePrice.requestId, schema.runnerRequest.requestId),
        eq(schema.leasePrice.item, "machine"),
      ),
    )
    .innerJoin(listed, eq(listed.id, schema.leasePrice.listedPriceId))
    .where(
      and(inArray(schema.runnerRequest.label, labels), eq(schema.runnerRequest.provider, provider)),
    )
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
  const { state } = schema.runnerRequest;
  try {
    await db
      .update(schema.runnerRequest)
      .set({
        ...change,
        // GitHub can report a start or completion before the provider answers the start. Record
        // the answer without moving an online, ended or cancelled request backwards.
        ...(change.state === "accepted" && {
          state: sql`case when ${state} = 'requested' then 'accepted' else ${state} end`,
        }),
        ...(change.state === "refused" && {
          state: sql`case when ${state} in ('requested', 'accepted') then 'refused' else ${state} end`,
        }),
        // A refused start is cancelled again, which isn't why its job's runner was.
        ...(change.cancelReason && {
          cancelReason: sql`coalesce(${schema.runnerRequest.cancelReason}, ${change.cancelReason})`,
        }),
        updatedAt: new Date(),
      })
      .where(eq(schema.runnerRequest.requestId, requestId));
  } catch (error) {
    log.warn("provider_api.record_failed", "couldn't update a runner request", {
      requestId,
      error: errorMessage(error),
    });
  }
}
