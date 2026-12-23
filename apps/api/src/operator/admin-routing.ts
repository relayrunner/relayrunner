/**
 * Routing health for Admin › Routing: how relays ended across every workspace (got a runner right
 * away, queued for a full machine, or couldn't route), why they couldn't, and how long jobs waited
 * for a machine. Reads tables we already keep: route_decision (relays that got a runner, and
 * whether they waited), activity_event's `job.unroutable` (relays that failed, with or without a
 * walk down the runner order), and workflow_job (when each job on a machine's `rr-` label was
 * queued and started). Our own workspaces and test accounts' are left out, as in the operator pings.
 *
 * Database cost: D1 runs one query at a time, so a slow one here holds up webhooks. The reads run
 * one after another, each over a day or less, so others get a turn in between. The decisions are
 * read per workspace from route_decision_step_workspace_idx, and the jobs by date from
 * workflow_job_kind_created_idx.
 */
import { and, eq, gte, lt, type SQL, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { internalWorkspaceIds } from "./internal-workspaces.ts";
import { testAccounts } from "./operator-pings.ts";
import { parseGithubIds } from "./test-accounts.ts";
import type { Env } from "../env.ts";
import { AppError } from "@relayrunner/errors";
import { DAY_MS, HOUR_MS } from "../time.ts";
import { type DecisionCount, decisionsQuery } from "../routing/route-decisions.ts";
import { ROUTE_LABEL_PREFIX, ROUTE_TTL_MS } from "../routing/routing.ts";
import { leadReason } from "../reports/unroutable.ts";
import type {
  ReasonCount,
  ReasonKey,
  RoutingBucket,
  RoutingHealth,
  RoutingRange,
  RoutingWorkspace,
} from "@relayrunner/api-types";

export const ROUTING_RANGES = {
  "24h": { ms: 24 * HOUR_MS, bucketMs: HOUR_MS },
  "7d": { ms: 7 * 24 * HOUR_MS, bucketMs: 6 * HOUR_MS },
} as const satisfies Record<RoutingRange, { ms: number; bucketMs: number }>;

// Shorter than the other reads' day, since every workspace's jobs are read to find the ones on a
// machine's label.
const JOBS_SLICE_MS = 3 * HOUR_MS;

/**
 * routingHealth for a range given as a query value (24 hours by default), leaving out the test
 * accounts the operator pings ignore: Admin › Routing and the ops MCP server's routing_health.
 */
export function routingReport(env: Env, db: Db, range = "24h") {
  if (!Object.hasOwn(ROUTING_RANGES, range)) throw new AppError("INVALID_REQUEST");
  return routingHealth(db, range as RoutingRange, {
    ignoredGithubIds: parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS),
  });
}

/** Nearest-rank p95, or null for no values. */
export function p95(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1]!;
}

type Walk = { skipped?: { key: string; reason: string }[]; notInOrder?: string[] } | null;

/** The distinct reasons one failed relay gives, from its `job.unroutable` event data. */
export function unroutableReasons(data: Record<string, unknown>): ReasonKey[] {
  const walk = (data.walk ?? null) as Walk;
  const reasons = [
    ...(walk?.skipped ?? []).map((step) => ({ provider: step.key, reason: step.reason })),
    ...(walk?.notInOrder ?? []).map((key) => ({ provider: key, reason: "not_in_order" })),
  ];
  // It stopped before the runner order, for a setup problem. Nothing for an empty order.
  if (reasons.length === 0) {
    const setup = leadReason(data);
    return setup ? [setup] : [];
  }
  const seen = new Set<string>();
  return reasons
    .filter(({ provider, reason }) => {
      const key = `${provider}:${reason}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((r) => ({ kind: "routing" as const, ...r }));
}

const reasonKey = (r: ReasonKey) => `${r.kind}:${r.provider}:${r.reason}`;

/** A job on a machine's label: queued at `createdAt`, waiting until `endAt` (null: still waiting). */
interface MachineJob {
  workspaceId: string;
  createdAt: number;
  startedAt: number | null;
  endAt: number | null;
}

/** For each bucket, the most jobs waiting at once (a sweep over each job's waiting interval). */
export function peakWaiting(
  jobs: MachineJob[],
  from: number,
  bucketMs: number,
  buckets: number,
  now: number,
) {
  const peaks = Array.from({ length: buckets }, () => 0);
  const edges: [number, number][] = [];
  for (const job of jobs) {
    const end = job.endAt ?? now;
    if (end <= from || end <= job.createdAt) continue;
    edges.push([Math.max(job.createdAt, from), 1], [end, -1]);
  }
  // Ends before starts at the same instant, so back-to-back jobs don't count as overlapping.
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let waiting = 0;
  let bucket = 0;
  for (const [at, change] of edges) {
    const index = Math.min(Math.floor((at - from) / bucketMs), buckets - 1);
    // A bucket entered with jobs already waiting starts at that count.
    while (bucket < index) {
      bucket += 1;
      peaks[bucket] = Math.max(peaks[bucket]!, waiting);
    }
    waiting += change;
    peaks[index] = Math.max(peaks[index]!, waiting);
  }
  while (bucket < buckets - 1) {
    bucket += 1;
    peaks[bucket] = Math.max(peaks[bucket]!, waiting);
  }
  return peaks;
}

/**
 * The relays from `from` up to `to` that queued for a full machine, per workspace and bucket. Only
 * the machine step queues, and only its decisions' rows are looked up.
 */
export function queuedQuery(from: number, to: number, bucket: SQL) {
  const { routeDecision: decision, workspace } = schema;
  return sql`
    select ${decision.workspaceId} as workspaceId, ${bucket} as bucket, count(*) as jobs
    from ${workspace} cross join ${decision}
    where ${decision.step} = 'machine' and ${decision.workspaceId} = ${workspace.id}
      and ${decision.createdAt} >= ${from} and ${decision.createdAt} < ${to}
      and ${decision.waitedAt} is not null
    group by 1, 2`;
}

/**
 * The jobs queued from `from` up to `to` on a machine's label. By the job's own date, since re-running
 * a run's failed jobs queues new ones with no new relay decision.
 */
export function machineJobsQuery(db: Db, from: number, to: number) {
  const job = schema.workflowJob;
  return db
    .select({
      installationId: job.installationId,
      status: job.status,
      createdAt: job.githubCreatedAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
    })
    .from(job)
    .where(
      and(
        eq(job.kind, "job"),
        gte(job.githubCreatedAt, new Date(from)),
        lt(job.githubCreatedAt, new Date(to)),
        // A label of a machine's, in the labels' JSON. Few jobs have one: the rest stay in D1.
        sql`instr(${job.labels}, ${`"${ROUTE_LABEL_PREFIX}`}) > 0`,
      ),
    );
}

type QueuedCount = Omit<DecisionCount, "step">;

/** `from` to `to` in steps of `stepMs`, one read each, so other queries get a turn in between. */
function* slices(from: number, to: number, stepMs: number) {
  for (let start = from; start < to; start += stepMs)
    yield [start, Math.min(start + stepMs, to)] as const;
}

export async function routingHealth(
  db: Db,
  range: RoutingRange,
  options: { now?: Date; ignoredGithubIds?: number[] } = {},
): Promise<RoutingHealth> {
  const now = (options.now ?? new Date()).getTime();
  const { ms, bucketMs } = ROUTING_RANGES[range];
  // Buckets end on the hour, the last one holding now.
  const to = Math.ceil(now / HOUR_MS) * HOUR_MS;
  const from = to - ms;
  const bucketCount = ms / bucketMs;
  const bucketOf = (at: number) => Math.floor((at - from) / bucketMs);

  const event = schema.activityEvent;
  const [workspaces, internal, tests] = await Promise.all([
    db
      .select({
        id: schema.workspace.id,
        name: schema.workspace.name,
        slug: schema.workspace.slug,
        installationId: schema.workspace.installationId,
      })
      .from(schema.workspace),
    internalWorkspaceIds(db),
    testAccounts(db, options.ignoredGithubIds ?? []),
  ]);
  const failures = await db
    .select({ workspaceId: event.workspaceId, data: event.data, occurredAt: event.occurredAt })
    .from(event)
    .where(and(eq(event.type, "job.unroutable"), gte(event.occurredAt, new Date(from))));
  const decisions: DecisionCount[] = [];
  const waited: QueuedCount[] = [];
  const bucketSql = sql`cast((${schema.routeDecision.createdAt} - ${from}) / ${bucketMs} as integer)`;
  for (const [start, end] of slices(from, to, DAY_MS)) {
    decisions.push(
      ...(await db.all<DecisionCount>(decisionsQuery(new Date(start), new Date(end), bucketSql))),
    );
    waited.push(...(await db.all<QueuedCount>(queuedQuery(start, end, bucketSql))));
  }
  // Jobs queued up to a route's lifetime before the window can still be waiting in it.
  const jobs = [];
  for (const [start, end] of slices(from - ROUTE_TTL_MS, to, JOBS_SLICE_MS))
    jobs.push(...(await machineJobsQuery(db, start, end)));

  const counted = (id: string) => !internal.has(id) && !tests.workspaces.has(id);
  const byInstallation = new Map(workspaces.map((w) => [w.installationId, w.id]));

  const buckets: RoutingBucket[] = Array.from({ length: bucketCount }, (_, i) => ({
    start: new Date(from + i * bucketMs).toISOString(),
    routed: 0,
    queued: 0,
    unroutable: 0,
    peakWaiting: 0,
    p95WaitMs: null,
  }));
  type Tally = {
    relays: number;
    queued: number;
    unroutable: number;
    waits: number[];
    reasons: Map<string, number>;
  };
  const tallies = new Map<string, Tally>();
  const tally = (id: string) => {
    let t = tallies.get(id);
    if (!t)
      tallies.set(id, (t = { relays: 0, queued: 0, unroutable: 0, waits: [], reasons: new Map() }));
    return t;
  };

  let routed = 0;
  let queued = 0;
  for (const row of decisions) {
    // A relay that couldn't route is counted from its event below, which setup failures have too.
    if (row.step === null || !counted(row.workspaceId)) continue;
    tally(row.workspaceId).relays += row.jobs;
    routed += row.jobs;
    const bucket = buckets[row.bucket];
    if (bucket) bucket.routed += row.jobs;
  }
  // The decisions include the ones that queued: move those over.
  for (const row of waited) {
    if (!counted(row.workspaceId)) continue;
    tally(row.workspaceId).queued += row.jobs;
    queued += row.jobs;
    routed -= row.jobs;
    const bucket = buckets[row.bucket];
    if (!bucket) continue;
    bucket.queued += row.jobs;
    bucket.routed -= row.jobs;
  }

  const reasonCounts = new Map<string, ReasonCount>();
  const failedWorkspaces = new Set<string>();
  let unroutable = 0;
  for (const row of failures) {
    if (!counted(row.workspaceId)) continue;
    unroutable += 1;
    failedWorkspaces.add(row.workspaceId);
    const bucket = buckets[bucketOf(row.occurredAt.getTime())];
    if (bucket) bucket.unroutable += 1;
    const t = tally(row.workspaceId);
    t.relays += 1;
    t.unroutable += 1;
    for (const reason of unroutableReasons(row.data)) {
      const key = reasonKey(reason);
      const known = reasonCounts.get(key);
      if (known) known.count += 1;
      else reasonCounts.set(key, { ...reason, count: 1 } as ReasonCount);
      t.reasons.set(key, (t.reasons.get(key) ?? 0) + 1);
    }
  }

  const machineJobs: MachineJob[] = [];
  for (const row of jobs) {
    const workspaceId = byInstallation.get(row.installationId);
    if (!workspaceId || !counted(workspaceId)) continue;
    const createdAt = row.createdAt.getTime();
    const startedAt = row.startedAt?.getTime() ?? null;
    // A job cancelled before any runner took it stops waiting when it completes.
    const endAt =
      startedAt ?? row.completedAt?.getTime() ?? (row.status === "completed" ? createdAt : null);
    machineJobs.push({ workspaceId, createdAt, startedAt, endAt });
  }
  const waitsByBucket = Array.from({ length: bucketCount }, () => [] as number[]);
  const allWaits: number[] = [];
  let waitingNow = 0;
  let oldestWaiting: number | null = null;
  for (const j of machineJobs) {
    if (j.endAt === null && now - j.createdAt <= ROUTE_TTL_MS) {
      waitingNow += 1;
      oldestWaiting = Math.min(oldestWaiting ?? Infinity, j.createdAt);
    }
    if (j.startedAt === null || j.createdAt < from) continue;
    const wait = Math.max(0, j.startedAt - j.createdAt);
    allWaits.push(wait);
    waitsByBucket[bucketOf(j.createdAt)]?.push(wait);
    tally(j.workspaceId).waits.push(wait);
  }
  const peaks = peakWaiting(
    machineJobs.filter((j) => j.endAt !== null || now - j.createdAt <= ROUTE_TTL_MS),
    from,
    bucketMs,
    bucketCount,
    now,
  );
  buckets.forEach((bucket, i) => {
    // A bucket still to come in this hour has nothing waiting yet.
    bucket.peakWaiting = from + i * bucketMs > now ? 0 : peaks[i]!;
    bucket.p95WaitMs = p95(waitsByBucket[i]!);
  });

  const names = new Map(workspaces.map((w) => [w.id, w]));
  const rows: RoutingWorkspace[] = [];
  for (const [id, t] of tallies) {
    const workspace = names.get(id);
    if (!workspace || t.relays === 0) continue;
    const [top] = [...t.reasons].sort((a, b) => b[1] - a[1]);
    const topReason = top ? reasonCounts.get(top[0]) : undefined;
    rows.push({
      id,
      name: workspace.name,
      slug: workspace.slug,
      relays: t.relays,
      queued: t.queued,
      unroutable: t.unroutable,
      p95WaitMs: p95(t.waits),
      topReason: topReason
        ? ({
            kind: topReason.kind,
            provider: topReason.provider,
            reason: topReason.reason,
          } as RoutingWorkspace["topReason"])
        : null,
    });
  }
  rows.sort(
    (a, b) =>
      b.unroutable - a.unroutable ||
      (b.p95WaitMs ?? -1) - (a.p95WaitMs ?? -1) ||
      b.relays - a.relays,
  );

  return {
    range,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    bucketMs,
    totals: {
      relays: routed + queued + unroutable,
      routed,
      queued,
      unroutable,
      unroutableWorkspaces: failedWorkspaces.size,
      p95WaitMs: p95(allWaits),
      waitingNow,
      oldestWaitingMs: oldestWaiting === null ? null : now - oldestWaiting,
    },
    buckets,
    reasons: [...reasonCounts.values()].sort((a, b) => b.count - a.count),
    workspaces: rows,
  };
}
