// Holds: money set aside on a workspace's balance for one partner runner lease (schema.balanceHold).
// ProviderRunner (src/durable-objects/provider-runner.ts) places one before it asks the provider
// for a runner, keyed by the request, and only when the spendable balance covers it, so two picks
// can't spend the same money and a receipt never takes the balance below zero. The lease's receipt
// settles it and charges at most its amount; a lease that ends without a charge releases it.
// sweepHolds releases any hold still active after HOLD_SWEEP_MS, in case its lease never closed it.
import { dayOf, RATES, sellPrice } from "@relayrunner/providers";
import { and, eq, lt, sql } from "drizzle-orm";
import { type Db, schema } from "./db/index.ts";

const table = schema.balanceHold;

/** The longest lease a hold covers, in minutes: the runner's max runtime. */
export const HOLD_MINUTES = 60;
/** An active hold older than this is released by the sweep. */
export const HOLD_SWEEP_MS = 24 * 60 * 60_000;

/**
 * What to hold for a lease on `provider`: HOLD_MINUTES at its highest per-runner sell price on
 * `day`. The provider names its rate only once it accepts, so the hold covers its priciest one.
 * Null when the provider has no sell price.
 */
export function holdMicros(provider: string, day: string): number | null {
  const rates = Object.entries((RATES as Record<string, Record<string, string>>)[provider] ?? {})
    .filter(([, unit]) => unit === "runner")
    .map(([rate]) => sellPrice(provider, rate, day)?.microsPerMinute ?? null)
    .filter((micros): micros is number => micros !== null);
  return rates.length ? Math.max(...rates) * HOLD_MINUTES : null;
}

/** Active holds on the workspace, in micros. */
export async function heldMicros(db: Db, workspaceId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${table.amountMicros}), 0)` })
    .from(table)
    .where(and(eq(table.workspaceId, workspaceId), eq(table.state, "active")));
  return row?.total ?? 0;
}

// Credits minus receipts minus active holds, as one SQL expression for the workspace.
function spendableSql(workspaceId: string) {
  const credit = schema.balanceCredit;
  const receipt = schema.receipt;
  return sql<number>`(select coalesce(sum(${credit.amountMicros}), 0) from ${credit}
      where ${credit.workspaceId} = ${workspaceId})
    - (select coalesce(sum(${receipt.amountMicros}), 0) from ${receipt}
      where ${receipt.workspaceId} = ${workspaceId})
    - (select coalesce(sum(${table.amountMicros}), 0) from ${table}
      where ${table.workspaceId} = ${workspaceId} and ${table.state} = 'active')`;
}

/** The labels of the workspace's queue-time routes still holding money (src/durable-objects/provider-runner.ts). */
export async function routeHoldLabels(db: Db, workspaceId: string): Promise<string[]> {
  const rows = await db
    .select({ label: table.label })
    .from(table)
    .where(
      and(
        eq(table.workspaceId, workspaceId),
        eq(table.state, "active"),
        sql`${table.requestId} like 'route:%'`,
      ),
    );
  return rows.map((row) => row.label);
}

/** What a new lease can use: the balance minus active holds, in micros. */
export async function spendableMicros(db: Db, workspaceId: string): Promise<number> {
  const [row] = await db.all<{ spendable: number }>(
    sql`select ${spendableSql(workspaceId)} as spendable`,
  );
  return row?.spendable ?? 0;
}

export type PlaceHold =
  | { placed: true; amountMicros: number }
  | { placed: false; reason: "balance_low" | "no_price" };

/**
 * Places the lease's hold when the workspace's spendable balance covers it, in one statement so
 * two holds can't both fit the same money. Placing the same request again answers what it placed.
 */
export async function placeHold(
  db: Db,
  input: { requestId: string; workspaceId: string; provider: string; label: string; at: number },
): Promise<PlaceHold> {
  const amount = holdMicros(input.provider, dayOf(new Date(input.at)));
  if (amount === null) return { placed: false, reason: "no_price" };
  await db.run(sql`
    insert into ${table} (request_id, workspace_id, provider, label, amount_micros, state, created_at)
    select ${input.requestId}, ${input.workspaceId}, ${input.provider}, ${input.label}, ${amount},
      'active', ${input.at}
    where ${spendableSql(input.workspaceId)} >= ${amount}
    on conflict (request_id) do nothing`);
  const [row] = await db
    .select({ amountMicros: table.amountMicros })
    .from(table)
    .where(eq(table.requestId, input.requestId))
    .limit(1);
  return row
    ? { placed: true, amountMicros: row.amountMicros }
    : { placed: false, reason: "balance_low" };
}

/** The lease's hold amount, whatever its state, or null when it has none. */
export async function holdAmount(db: Db, requestId: string): Promise<number | null> {
  const [row] = await db
    .select({ amountMicros: table.amountMicros })
    .from(table)
    .where(eq(table.requestId, requestId))
    .limit(1);
  return row?.amountMicros ?? null;
}

/** Ends the lease's hold, if it's still active: settled by its receipt, or released without one. */
export async function closeHold(
  db: Db,
  requestId: string,
  state: "settled" | "released",
  at: number,
): Promise<void> {
  await closeHoldQuery(db, requestId, state, at);
}

/** closeHold as a statement, for a db.batch. Touches only an active hold, so it's safe to repeat. */
export const closeHoldQuery = (
  db: Db,
  requestId: string,
  state: "settled" | "released",
  at: number,
) =>
  db
    .update(table)
    .set({ state, closedAt: new Date(at) })
    .where(and(eq(table.requestId, requestId), eq(table.state, "active")));

/** Releases every hold still active HOLD_SWEEP_MS after it was placed. Answers how many. */
export async function sweepHolds(db: Db, now: number): Promise<number> {
  const swept = await db
    .update(table)
    .set({ state: "released", closedAt: new Date(now) })
    .where(and(eq(table.state, "active"), lt(table.createdAt, new Date(now - HOLD_SWEEP_MS))))
    .returning({ requestId: table.requestId });
  return swept.length;
}

/**
 * Whether the workspace's spendable balance covers a hold on `provider` now. A cheap check before
 * the pick mints a runner; placeHold decides for real.
 */
export async function holdFits(db: Db, workspaceId: string, provider: string, at: number) {
  const amount = holdMicros(provider, dayOf(new Date(at)));
  if (amount === null) return false;
  return (await spendableMicros(db, workspaceId)) >= amount;
}

/**
 * Moves a still-active hold to another key: a route's hold, placed at the pick, becomes the hold
 * of the request started when its job queues. False when there was no active hold to move.
 */
export async function moveHold(db: Db, from: string, to: string): Promise<boolean> {
  const moved = await db
    .update(table)
    .set({ requestId: to })
    .where(and(eq(table.requestId, from), eq(table.state, "active")))
    .returning({ requestId: table.requestId });
  return moved.length > 0;
}

/** The key of the hold a queue-time route places at the pick, before any request exists. */
export const routeHoldId = (label: string) => `route:${label}`;
