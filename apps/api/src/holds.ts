// Holds: money set aside on a workspace's balance for one partner runner lease (schema.balanceHold).
// ProviderRunner (src/durable-objects/provider-runner.ts) places one at the pick, under a hold id of
// its own, and only when the spendable balance covers it, so two picks can't spend the same money
// and a receipt never takes the balance below zero. The hold is linked to its lease's request once
// GitHub queues the job; the lease's receipt settles it and charges at most its amount; a lease
// that ends without a charge releases it. sweepHolds releases holds whose lease never closed them.
import { dayOf, RATES, sellPrice } from "@relayrunner/providers";
import { and, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { type Db, schema } from "./db/index.ts";

const table = schema.balanceHold;

/** The longest lease a hold covers, in minutes: the runner's max runtime. */
export const HOLD_MINUTES = 60;
/** An active route hold (no request yet) older than this is released by the sweep. */
export const HOLD_SWEEP_MS = 24 * 60 * 60_000;
/** How long after a runner ends ProviderRunner keeps reading its usage until it's final. */
export const USAGE_FOR_MS = 7 * 24 * 60 * 60_000;
/**
 * An active hold linked to a request older than this is released by the sweep. It outlasts the
 * lease's usage reads (its 60-minute runtime plus USAGE_FOR_MS), so a late final usage report
 * still finds its hold to settle and cap against.
 */
export const LEASE_HOLD_SWEEP_MS = USAGE_FOR_MS + 24 * 60 * 60_000;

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
      and(eq(table.workspaceId, workspaceId), eq(table.state, "active"), isNull(table.requestId)),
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
 * Places a hold when the workspace's spendable balance covers it, in one statement so two holds
 * can't both fit the same money. Placing the same hold id again answers what it placed. A hold
 * placed with its lease names the request; a route's hold names none until linkHold.
 */
export async function placeHold(
  db: Db,
  input: {
    holdId: string;
    requestId: string | null;
    workspaceId: string;
    provider: string;
    label: string;
    at: number;
  },
): Promise<PlaceHold> {
  const amount = holdMicros(input.provider, dayOf(new Date(input.at)));
  if (amount === null) return { placed: false, reason: "no_price" };
  await db.run(sql`
    insert into ${table}
      (hold_id, request_id, workspace_id, provider, label, amount_micros, state, created_at)
    select ${input.holdId}, ${input.requestId}, ${input.workspaceId}, ${input.provider},
      ${input.label}, ${amount}, 'active', ${input.at}
    where ${spendableSql(input.workspaceId)} >= ${amount}
    on conflict (hold_id) do nothing`);
  const [row] = await db
    .select({ amountMicros: table.amountMicros })
    .from(table)
    .where(eq(table.holdId, input.holdId))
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

/**
 * Ends a hold, if it's still active: settled by its receipt, or released without one. `id` is the
 * lease's request id, or a route hold's own id before any request is linked; the two never clash
 * (route hold ids start with `route:`).
 */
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
    .where(
      and(
        or(eq(table.requestId, requestId), eq(table.holdId, requestId)),
        eq(table.state, "active"),
      ),
    );

/**
 * Releases holds their lease never closed: a route's hold (no request yet) HOLD_SWEEP_MS after it
 * was placed, a lease's hold only after LEASE_HOLD_SWEEP_MS, once its usage can't turn final any
 * more. Answers how many.
 */
export async function sweepHolds(db: Db, now: number): Promise<number> {
  const before = (ms: number) => lt(table.createdAt, new Date(now - ms));
  const swept = await db
    .update(table)
    .set({ state: "released", closedAt: new Date(now) })
    .where(
      and(
        eq(table.state, "active"),
        or(
          and(isNull(table.requestId), before(HOLD_SWEEP_MS)),
          and(isNotNull(table.requestId), before(LEASE_HOLD_SWEEP_MS)),
        ),
      ),
    )
    .returning({ holdId: table.holdId });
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
 * Links a still-active route hold, placed at the pick, to the request started when its job
 * queues. The hold keeps its id. False when there was no active, unlinked hold to link.
 */
export async function linkHold(db: Db, holdId: string, requestId: string): Promise<boolean> {
  const linked = await db
    .update(table)
    .set({ requestId })
    .where(and(eq(table.holdId, holdId), eq(table.state, "active"), isNull(table.requestId)))
    .returning({ holdId: table.holdId });
  return linked.length > 0;
}

/**
 * The id of the hold a queue-time route places at the pick, before any request exists. Unique to
 * the placement, so a later route on the same label gets a hold of its own.
 */
export const routeHoldId = (label: string, at: number) => `route:${label}:${at}`;
