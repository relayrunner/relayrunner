// Holds: money set aside on a workspace's balance for one partner runner lease (schema.balanceHold).
// ProviderRunner (src/durable-objects/provider-runner.ts) places one at the pick, under a hold id of
// its own, and only when the spendable balance covers it, so two picks can't spend the same money
// and a receipt never takes the balance below zero. The hold is linked to its lease's request once
// GitHub queues the job, and grows while a long job runs (growHold); the lease's receipt settles it
// and charges at most its amount; a lease that ends without a charge releases it. sweepHolds releases holds whose lease never closed them.
//
// The active holds are also every Balance job picked or running, in all workspaces, so placing a
// pick's hold is where a provider's room is checked.
import type { ProviderLimits } from "@relayrunner/provider-adapter";
import { type LeasePrice, leaseCostMicros, sellMicros } from "@relayrunner/providers";
import { and, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { type Db, schema } from "./db/index.ts";

const table = schema.balanceHold;

/** What a hold covers at first, and how much it grows by, in minutes. Most jobs end within it. */
export const HOLD_MINUTES = 15;
// The most a hold covers: the runner's max runtime.
const HOLD_MAX_MINUTES = 60;
// A hold grows this long before the job reaches the end of what it covers.
const GROW_BEFORE_MINUTES = 5;
/** How often a hold the balance couldn't grow is tried again. */
export const GROW_RETRY_MS = 5 * 60_000;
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

/** What to hold for a lease: `minutes` at the sell price of the row it's priced at. */
export const holdMicros = (price: Pick<LeasePrice, "priceUsd" | "unit">, minutes = HOLD_MINUTES) =>
  sellMicros(leaseCostMicros(String(minutes * 60), price));

/**
 * The minutes the hold of a lease that has run for `ranMs` should cover, and after how long a run it
 * has to grow again: null once it covers the longest run.
 */
export function holdCover(ranMs: number): { minutes: number; growAfterMs: number | null } {
  const steps = Math.floor((ranMs / 60_000 + GROW_BEFORE_MINUTES) / HOLD_MINUTES) + 1;
  const minutes = Math.min(steps * HOLD_MINUTES, HOLD_MAX_MINUTES);
  return {
    minutes,
    growAfterMs: minutes < HOLD_MAX_MINUTES ? (minutes - GROW_BEFORE_MINUTES) * 60_000 : null,
  };
}

// Holds whose job is picked or running. A lease that's over keeps its hold until its usage is final,
// which can take days, but its machine is gone.
const inUse = sql`${table.state} = 'active' and not exists (
  select 1 from ${schema.runnerRequest}
  where ${schema.runnerRequest.requestId} = ${table.requestId}
    and ${schema.runnerRequest.state} in ('refused', 'ended', 'cancelled'))`;

const providerVcpusSql = (provider: string) =>
  sql<number>`(select coalesce(sum(${table.vcpus}), 0) from ${table}
    where ${table.provider} = ${provider} and ${inUse})`;

const providerJobsSql = (provider: string) =>
  sql<number>`(select count(*) from ${table}
    where ${table.provider} = ${provider} and ${inUse})`;

// Machines started in the hour before `at`, and picks about to start one. A pick whose job never
// queued started nothing, and neither did a refused request. Every state is named so the query can
// use the index on state and created_at.
const providerStartsSql = (provider: string, at: number) =>
  sql<number>`(select count(*) from ${table}
    where ${table.provider} = ${provider}
      and ${table.state} in ('active', 'settled', 'released')
      and ${table.createdAt} > ${at - 60 * 60_000}
      and not (${table.state} = 'released' and ${table.requestId} is null)
      and not exists (
        select 1 from ${schema.runnerRequest}
        where ${schema.runnerRequest.requestId} = ${table.requestId}
          and ${schema.runnerRequest.state} = 'refused'))`;

/** Active holds on the workspace, in micros. */
export async function heldMicros(db: Db, workspaceId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${table.amountMicros}), 0)` })
    .from(table)
    .where(and(eq(table.workspaceId, workspaceId), eq(table.state, "active")));
  return row?.total ?? 0;
}

// Credits minus receipts plus adjustments minus active holds, as one SQL expression for the
// workspace.
function spendableSql(workspaceId: string) {
  const credit = schema.balanceCredit;
  const receipt = schema.receipt;
  const adjustment = schema.balanceAdjustment;
  return sql<number>`(select coalesce(sum(${credit.amountMicros}), 0) from ${credit}
      where ${credit.workspaceId} = ${workspaceId})
    + (select coalesce(sum(${adjustment.amountMicros}), 0) from ${adjustment}
      where ${adjustment.workspaceId} = ${workspaceId})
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
  | { placed: false; why: "balance_low" | "provider_full" };

/**
 * Places a hold when the workspace's spendable balance covers it and the provider has room, in one
 * statement so two holds can't both fit the same money or the same room. Placing the same hold id
 * again answers what it placed. A hold placed with its lease names the request; a route's hold names
 * none until linkHold.
 */
export async function placeHold(
  db: Db,
  input: {
    holdId: string;
    requestId: string | null;
    workspaceId: string;
    provider: string;
    label: string;
    amountMicros: number;
    vcpus: number;
    at: number;
    /**
     * What the provider allows, for all workspaces together. Left out when there's no limit, or
     * GitHub already queued the job on the label: it can't take another step any more.
     */
    limits?: ProviderLimits;
  },
): Promise<PlaceHold> {
  const amount = input.amountMicros;
  const { provider, limits = {} } = input;
  const room = [
    limits.vcpus !== undefined &&
      sql`${providerVcpusSql(provider)} + ${input.vcpus} <= ${limits.vcpus}`,
    limits.jobs !== undefined && sql`${providerJobsSql(provider)} < ${limits.jobs}`,
    limits.startsPerHour !== undefined &&
      sql`${providerStartsSql(provider, input.at)} < ${limits.startsPerHour}`,
  ].filter((check) => check !== false);
  const fits = [sql`${spendableSql(input.workspaceId)} >= ${amount}`, ...room];
  await db.run(sql`
    insert into ${table}
      (hold_id, request_id, workspace_id, provider, label, amount_micros, vcpus, state,
        created_at)
    select ${input.holdId}, ${input.requestId}, ${input.workspaceId}, ${input.provider},
      ${input.label}, ${amount}, ${input.vcpus}, 'active', ${input.at}
    where ${sql.join(fits, sql` and `)}
    on conflict (hold_id) do nothing`);
  const [row] = await db
    .select({ amountMicros: table.amountMicros })
    .from(table)
    .where(eq(table.holdId, input.holdId))
    .limit(1);
  if (row) return { placed: true, amountMicros: row.amountMicros };
  if (!room.length) return { placed: false, why: "balance_low" };
  const broke = (await spendableMicros(db, input.workspaceId)) < amount;
  return { placed: false, why: broke ? "balance_low" : "provider_full" };
}

/**
 * Grows a lease's active hold to `amountMicros` when the spendable balance covers the difference, in
 * one statement like placeHold. A hold already that big stays as it is. Null when the lease has no
 * active hold.
 */
export async function growHold(
  db: Db,
  input: { requestId: string; workspaceId: string; amountMicros: number },
): Promise<"held" | "balance_low" | null> {
  const { requestId, workspaceId, amountMicros } = input;
  const active = and(eq(table.requestId, requestId), eq(table.state, "active"));
  await db
    .update(table)
    .set({ amountMicros })
    .where(
      and(
        active,
        lt(table.amountMicros, amountMicros),
        sql`${spendableSql(workspaceId)} + ${table.amountMicros} >= ${amountMicros}`,
      ),
    );
  const [row] = await db
    .select({ amountMicros: table.amountMicros })
    .from(table)
    .where(active)
    .limit(1);
  if (!row) return null;
  return row.amountMicros >= amountMicros ? "held" : "balance_low";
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
 * Whether the workspace has any spendable balance. A cheap check before the pick wakes the label's
 * ProviderRunner, which prices the lease from the provider's price file and places the hold for real.
 */
export async function holdFits(db: Db, workspaceId: string) {
  return (await spendableMicros(db, workspaceId)) > 0;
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
