/**
 * The hourly summary of routing decisions (route_decision_hour in src/db/schema.ts): how many of a
 * workspace's decisions in each UTC hour ended at which step, how, and why they moved on.
 *
 * The 15-minute cron builds every workspace's rows an hour at a time, up to HOURS_PER_RUN a run: first
 * the hours that ended since the last run, then further back from the oldest hour built, so the
 * history fills newest first over about a day. The hours built are always one unbroken stretch,
 * [built_from, built_through) in route_decision_hour_state.
 *
 * An hour is built once. A decision is written when its pick answers and never changes, so an hour
 * holds the same ones for good SETTLE_MS after it ends.
 */
import { MOVE_REASONS, type MoveReason, type SkipReason } from "@relayrunner/activity";
import type { OutcomeCounts } from "@relayrunner/api-types";
import { sql } from "drizzle-orm";
import { type Db, isMissingTable, prepare, schema } from "../db/index.ts";
import { DAY_MS, HOUR_MS, JOB_TIMING_RETENTION_DAYS, utcDay } from "../time.ts";

const decision = schema.routeDecision;
const hours = schema.routeDecisionHour;
const state = schema.routeDecisionHourState;

/** Hours one run builds, each a read of its own, so D1 answers other queries in between. */
export const HOURS_PER_RUN = 24;
/** How long after an hour ends it's built. A decision is dated just before it's written. */
export const SETTLE_MS = 10 * 60_000;
const STATE_ID = 1;

/**
 * The first skip that moved a run on, or null when every skip was down to how the job is set up.
 * Steps from a last resort on didn't: that step took the job.
 */
export function moveReason(skipped: { reason: string; lastResort?: boolean }[]): MoveReason | null {
  for (const step of skipped) {
    if (step.lastResort) return null;
    const reason = MOVE_REASONS[step.reason as SkipReason];
    if (reason) return reason;
  }
  return null;
}

/** A route_decision_hour row, with its hour in epoch ms. */
interface DecisionHour {
  workspaceId: string;
  hour: number;
  step: string;
  outcome: keyof OutcomeCounts;
  reason: MoveReason | "";
  decisions: number;
}

interface Group {
  workspaceId: string;
  hour: number;
  step: string | null;
  waited: number;
  skipped: string;
  decisions: number;
}

/** How a decision ended, and why it moved on. */
export function outcomeOf(
  group: Pick<Group, "step" | "waited" | "skipped">,
): Pick<DecisionHour, "outcome" | "reason"> {
  if (group.step === null) return { outcome: "failed", reason: "" };
  if (group.waited) return { outcome: "waited", reason: "" };
  const reason = moveReason(JSON.parse(group.skipped) as { reason: string }[]);
  return reason ? { outcome: "movedOn", reason } : { outcome: "first", reason: "" };
}

/**
 * Every workspace's decisions made in [from, to), a group per hour, step and walk, so walks many
 * decisions share come back once. Reads route_decision_created_idx and each decision's row.
 */
export function decisionGroupsQuery(from: number, to: number) {
  return sql`
    select ${decision.workspaceId} as "workspaceId",
      ${decision.createdAt} - ${decision.createdAt} % ${sql.raw(String(HOUR_MS))} as hour,
      ${decision.step} as step, ${decision.waitedAt} is not null as waited,
      ${decision.skipped} as skipped, count(*) as decisions
    from ${decision}
    where ${decision.createdAt} >= ${from} and ${decision.createdAt} < ${to}
    group by 1, 2, 3, 4, 5`;
}

/** Every workspace's decisions made in [from, to), counted as route_decision_hour keeps them. */
async function countDecisions(db: Db, from: number, to: number): Promise<DecisionHour[]> {
  const groups = await db.all<Group>(decisionGroupsQuery(from, to));
  const rows = new Map<string, DecisionHour>();
  for (const group of groups) {
    const { workspaceId, hour, step } = group;
    const { outcome, reason } = outcomeOf(group);
    const key = JSON.stringify([workspaceId, hour, step, outcome, reason]);
    const row = rows.get(key);
    if (row) row.decisions += group.decisions;
    else
      rows.set(key, {
        workspaceId,
        hour,
        step: step ?? "",
        outcome,
        reason,
        decisions: group.decisions,
      });
  }
  return [...rows.values()];
}

/**
 * Builds one hour, and widens the built stretch over it in the same batch, so readers never see the
 * hour marked built without its rows.
 */
async function buildHour(db: Db, hour: number) {
  const rows = await countDecisions(db, hour, hour + HOUR_MS);
  await db.$client.batch([
    prepare(db, db.delete(hours).where(sql`${hours.hour} = ${hour}`)),
    // One statement however many rows. A workspace deleted since the read is left out.
    db.$client
      .prepare(
        `insert into route_decision_hour (workspace_id, hour, step, outcome, reason, decisions)
        select value ->> 'workspaceId', cast(value ->> 'hour' as bigint), value ->> 'step',
          value ->> 'outcome', value ->> 'reason', cast(value ->> 'decisions' as bigint)
        from json_each(?1) where value ->> 'workspaceId' in (select id from workspace)`,
      )
      .bind(JSON.stringify(rows)),
    prepare(
      db,
      db
        .insert(state)
        .values({
          id: STATE_ID,
          builtFrom: new Date(hour),
          builtThrough: new Date(hour + HOUR_MS),
        })
        .onConflictDoUpdate({
          target: state.id,
          set: {
            builtFrom: sql`min(${state.builtFrom}, excluded.built_from)`,
            builtThrough: sql`max(${state.builtThrough}, excluded.built_through)`,
          },
        }),
    ),
  ]);
}

/** One cron run (see the top of the file). Returns how many hours it built. */
export async function buildRouteDecisionHours(db: Db, now = Date.now()): Promise<number> {
  try {
    const [built] = await db.select().from(state);
    const settled = Math.floor((now - SETTLE_MS) / HOUR_MS) * HOUR_MS;
    // The oldest day whose decisions the hourly cleanup hasn't started on.
    const floor = utcDay(now - JOB_TIMING_RETENTION_DAYS * DAY_MS) + DAY_MS;
    let from = built?.builtFrom.getTime() ?? settled;
    let through = built?.builtThrough.getTime() ?? settled;
    let count = 0;
    for (; count < HOURS_PER_RUN && through < settled; count += 1) {
      await buildHour(db, through);
      through += HOUR_MS;
    }
    for (; count < HOURS_PER_RUN && from > floor; count += 1) {
      from -= HOUR_MS;
      await buildHour(db, from);
    }
    return count;
  } catch (error) {
    // A deploy ahead of its migration: there's nowhere to build yet.
    if (isMissingTable(error)) return 0;
    throw error;
  }
}
