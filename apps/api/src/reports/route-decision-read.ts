/**
 * Routing decisions counted for a report's bars: from route_decision_hour
 * (src/ingest/route-decision-hours.ts) where its hours are built and fall inside one bar, and from the
 * decisions themselves everywhere else. That is the last hour or two, an hour the window or a bar
 * starts or ends inside (time zones on a half hour), and any history still being filled. The counts
 * are the same as counting every decision.
 */
import type { MoveReason } from "@relayrunner/activity";
import type { OutcomeCounts } from "@relayrunner/api-types";
import { sql } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { outcomeOf } from "../ingest/route-decision-hours.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import type { Buckets, Window } from "./report-window.ts";

const decision = schema.routeDecision;
const hours = schema.routeDecisionHour;
const state = schema.routeDecisionHourState;

/** Decisions of one workspace that fell in one bar, counted from the origin, and ended one way. */
export interface DecisionCount {
  workspaceId: string;
  bucket: number;
  /** The step that took the job, or null when nothing fit. */
  step: string | null;
  outcome: keyof OutcomeCounts;
  reason: MoveReason | "";
  jobs: number;
}

type Stretch = [from: number, to: number];

const hourOf = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;

/** The parts of `window` the built hours can't answer: disjoint, in order, a day long at most. */
export function rawStretches(window: Window, buckets: Buckets, built: Window | null): Stretch[] {
  const { from, to } = window;
  const stretches: Stretch[] = [];
  const add = (start: number, end: number) => {
    const last = stretches.at(-1);
    const a = Math.max(start, from, last?.[1] ?? from);
    const b = Math.min(end, to);
    for (let at = a; at < b; at += DAY_MS) stretches.push([at, Math.min(at + DAY_MS, b)]);
  };
  if (!built) {
    add(from, to);
    return stretches;
  }
  add(from, built.from);
  // The hours a bar's edge, or the window's, falls inside.
  const edges = [from, to];
  for (let edge = buckets.origin; edge < to; edge += buckets.bucketMs) edges.push(edge);
  for (const edge of edges.sort((a, b) => a - b))
    if (edge !== hourOf(edge) && edge >= from && edge < built.to)
      add(hourOf(edge), hourOf(edge) + HOUR_MS);
  add(built.to, to);
  return stretches;
}

/** The decisions made in `stretches`, a group per workspace, bar, step and walk. */
export function stretchesQuery(stretches: Stretch[], buckets: Buckets, workspaceId?: string) {
  const start = sql`cast(json_extract(stretch.value, '$[0]') as bigint)`;
  const end = sql`cast(json_extract(stretch.value, '$[1]') as bigint)`;
  const own = workspaceId !== undefined ? sql`${decision.workspaceId} = ${workspaceId} and` : sql``;
  // cross join: each stretch looks its decisions up in an index, in that order.
  return sql`
    select ${decision.workspaceId} as "workspaceId",
      cast((${decision.createdAt} - ${buckets.origin}) / ${buckets.bucketMs} as integer) as bucket,
      ${decision.step} as step, ${decision.waitedAt} is not null as waited,
      ${decision.skipped} as skipped, count(*) as jobs
    from json_each(${JSON.stringify(stretches)}) as stretch cross join ${decision}
    where ${own} ${decision.createdAt} >= ${start} and ${decision.createdAt} < ${end}
    group by 1, 2, 3, 4, 5`;
}

/** The admin chart needs only the count by step. Keep both bounds in the workspace index lookup. */
export function stepCountsQuery({ from, to }: Window, buckets: Buckets, workspaceId: string) {
  return sql`
    select ${decision.workspaceId} as "workspaceId",
      cast((${decision.createdAt} - ${buckets.origin}) / ${buckets.bucketMs} as integer) as bucket,
      ${decision.step} as step, count(*) as jobs
    from ${decision}
    where ${decision.workspaceId} = ${workspaceId}
      and ${decision.createdAt} >= ${from} and ${decision.createdAt} < ${to}
    group by 1, 2, 3`;
}

/** The built hours of [from, to) that fall whole inside one bar, summed per bar. */
export function hoursQuery(
  { from, to }: Window,
  buckets: Buckets,
  workspaceId?: string,
  groupBy: "step" | "outcome" = "outcome",
) {
  const own = workspaceId !== undefined ? sql`${hours.workspaceId} = ${workspaceId} and` : sql``;
  const outcome =
    groupBy === "step" ? sql`` : sql`${hours.outcome} as outcome, ${hours.reason} as reason,`;
  const since = sql`(${hours.hour} - ${buckets.origin})`;
  return sql`
    select ${hours.workspaceId} as "workspaceId",
      cast(${since} / ${buckets.bucketMs} as integer) as bucket,
      nullif(${hours.step}, '') as step, ${outcome} sum(${hours.decisions}) as jobs
    from ${hours}
    where ${own} ${hours.hour} >= ${from} and ${hours.hour} <= ${to - HOUR_MS}
      and ${since} % ${buckets.bucketMs} <= ${buckets.bucketMs - HOUR_MS}
    group by 1, 2, 3 ${groupBy === "step" ? sql`` : sql`, 4, 5`}`;
}

// The hours the summary holds, or null before the first.
async function builtHours(db: Db): Promise<Window | null> {
  try {
    const [row] = await db.select().from(state);
    return row ? { from: row.builtFrom.getTime(), to: row.builtThrough.getTime() } : null;
  } catch (error) {
    // A deploy ahead of its migration.
    if (isMissingTable(error)) return null;
    throw error;
  }
}

/**
 * Count one workspace's decisions in the same query as its saved hours. The admin chart's bars
 * span whole numbers of hours. When they start between UTC hours, each bar splits a saved hour,
 * so keep the original range scan instead of looking up dozens of partial hours.
 */
export async function readDecisionSteps(
  db: Db,
  window: Window,
  buckets: Buckets,
  workspaceId: string,
) {
  const built = buckets.origin % HOUR_MS === 0 ? await builtHours(db) : null;
  const counts = [];
  if (built) {
    const from = Math.max(Math.ceil(window.from / HOUR_MS) * HOUR_MS, built.from);
    const to = Math.min(hourOf(window.to), built.to);
    if (from < to) {
      counts.push(hoursQuery({ from, to }, buckets, workspaceId, "step"));
      if (window.from < from)
        counts.push(stepCountsQuery({ from: window.from, to: from }, buckets, workspaceId));
      if (to < window.to)
        counts.push(stepCountsQuery({ from: to, to: window.to }, buckets, workspaceId));
    }
  }
  if (!counts.length) counts.push(stepCountsQuery(window, buckets, workspaceId));
  return db.all<Pick<DecisionCount, "bucket" | "step" | "jobs">>(
    sql.join(counts, sql` union all `),
  );
}

/**
 * The decisions made in `window` by one workspace, or by every one, counted per bar of `buckets`
 * (whose origin is at or before the window's start). Several rows can share a bar, step and outcome.
 */
export async function readDecisions(
  db: Db,
  window: Window,
  buckets: Buckets,
  workspaceId?: string,
): Promise<DecisionCount[]> {
  const built = await builtHours(db);
  const rows: DecisionCount[] = [];
  if (built) {
    const part = { from: Math.max(window.from, built.from), to: Math.min(window.to, built.to) };
    if (part.from < part.to)
      rows.push(...(await db.all<DecisionCount>(hoursQuery(part, buckets, workspaceId))));
  }
  // At most a day of decisions a read, one after another, so D1 answers other queries in between.
  let batch: Stretch[] = [];
  let length = 0;
  const batches = [batch];
  for (const stretch of rawStretches(window, buckets, built)) {
    const ms = stretch[1] - stretch[0];
    if (length + ms > DAY_MS && batch.length) {
      batches.push((batch = []));
      length = 0;
    }
    batch.push(stretch);
    length += ms;
  }
  for (const stretches of batches) {
    if (!stretches.length) continue;
    const groups = await db.all<
      Omit<DecisionCount, "outcome" | "reason"> & { waited: number; skipped: string }
    >(stretchesQuery(stretches, buckets, workspaceId));
    for (const { waited, skipped, ...group } of groups)
      rows.push({ ...group, ...outcomeOf({ step: group.step, waited, skipped }) });
  }
  return rows;
}
