import { copyToHistory } from "../history/copy-queue.ts";
import { recordEvent } from "../ingest/activity-log.ts";
import { type GithubActor, RouteWalk } from "@relayrunner/activity";
import { HOSTED_PROVIDER_IDS } from "@relayrunner/providers";
import { relayInputs } from "@relayrunner/runner-order";
import { and, asc, desc, eq, inArray, isNotNull, lt, lte, max, ne, sql } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { outlastOverload, retryRepeatable } from "../db/retry.ts";
import { enqueueOperatorPing } from "../operator/ping-queue.ts";
import type { JobContext, RouteDecision } from "./routing.ts";

const table = schema.routeDecision;

/**
 * The router config a pick's relay named, for a re-run to ask for again. Null for one its repository
 * was linked to (`ownOrder`): that re-run takes what the repository uses now.
 */
export const askedRouter = sql<
  string | null
>`case when ${table.ownOrder} then null else ${table.router} end`;

// How long a decision keeps trying to save while the database is overloaded, which lasts seconds.
const SAVE_FOR_MS = 30_000;

// What a pick knew when it answered, for the Activity page.
export interface PickRecord {
  workspaceId: string;
  // GitHub's repository id, or null when RelayRunner can't see the repo.
  repositoryId: number | null;
  context: JobContext;
  // The relay job's name, e.g. "relay".
  jobName: string | null;
  // The relay job's id in the runner protocol (the claimed job message's jobId), which keys its
  // decision: each relay of an attempt keeps its own row. Null when unknown.
  pickJobId: string | null;
  // The Router's walk down the order, or null when the pick stopped before it.
  decision: RouteDecision | null;
  // Set when the relay failed: the message it failed with.
  reason: string | null;
}

// Whether no run of the workspace but `runId` has a decision on this step (read from
// route_decision_step_workspace_idx). A run's own relays and attempts all count as its first.
async function firstRunOnStep(db: Db, workspaceId: string, step: string, runId: number) {
  const [other] = await db
    .select({ runId: table.runId })
    .from(table)
    .where(and(eq(table.step, step), eq(table.workspaceId, workspaceId), ne(table.runId, runId)))
    .limit(1);
  return !other;
}

// Runs a decision's insert again when the database turns it away: without its decision a job has no
// route to show, and a re-run of it on a machine can't be routed again. Only with the relay job's id,
// which makes the row unique, so an insert that was kept after all isn't doubled.
const untilSaved = <T>(pickJobId: string | null, insert: () => PromiseLike<T>) =>
  pickJobId === null
    ? Promise.resolve(insert())
    : outlastOverload(() => retryRepeatable(insert, "route_decision"), Date.now() + SAVE_FOR_MS);

/**
 * Keeps how a pick walked the runner order, so the run's jobs can say why they went where they did,
 * and logs a `job.unroutable` event when the relay failed. Each relay job of a run attempt keeps its
 * own decision; a redelivered pick for the same relay job keeps the first. Answers the kept decision's
 * id, for recordRelays, or null when there's none to keep.
 */
export async function recordPick(db: Db, pick: PickRecord) {
  const { context, decision, repositoryId } = pick;
  // A run on a machine may be the workspace's first, which operators hear about. So may a run on a
  // cloud provider other than GitHub, for that provider. Queued only while no other run of the
  // workspace went to that step, so every later run doesn't queue a ping the consumer drops.
  const step = decision?.runner != null && pick.repositoryId !== null ? decision.step : null;
  const pingable =
    step === "machine" || (HOSTED_PROVIDER_IDS as readonly string[]).includes(step ?? "");
  const [kept, first] = await Promise.all([
    decision && repositoryId !== null
      ? untilSaved(pick.pickJobId, () =>
          db
            .insert(table)
            .values({
              workspaceId: pick.workspaceId,
              repositoryId,
              runId: context.runId,
              runAttempt: context.runAttempt,
              pickJobId: pick.pickJobId,
              step: decision.runner === null ? null : decision.step,
              runner: decision.runner,
              skipped: decision.skipped,
              notInOrder: decision.notInOrder,
              ownOrder: Boolean(decision.ownOrder),
              // Left out when the relay asked for no router config, so a pick before the column's
              // migration still saves.
              ...(decision.router && { router: decision.router }),
              machine: context.machine,
              github: context.github,
              hosted: hostedInputs(context),
              reason: decision.runner === null ? decision.reason : null,
              waitedAt: decision.runner !== null && decision.waited ? new Date() : null,
              startedById: context.startedBy?.id ?? null,
              startedByLogin: context.startedBy?.login ?? null,
              triggeredById: context.triggeredBy?.id ?? null,
              triggeredByLogin: context.triggeredBy?.login ?? null,
            })
            .onConflictDoNothing()
            .returning({ id: table.id }),
        ).then((rows) => {
          // Before anything below can fail.
          copyToHistory({ routeDecision: rows.map((row) => row.id) });
          return rows;
        })
      : null,
    step && pingable ? firstRunOnStep(db, pick.workspaceId, step, context.runId) : false,
  ]);
  if (step && first)
    await enqueueOperatorPing(
      step === "machine"
        ? { kind: "first_machine_run", workspaceId: pick.workspaceId }
        : { kind: "first_cloud_run", workspaceId: pick.workspaceId, provider: step },
    );
  if (pick.reason !== null)
    await recordEvent(db, {
      workspaceId: pick.workspaceId,
      type: "job.unroutable",
      data: {
        repository: context.repo,
        runId: context.runId,
        runAttempt: context.runAttempt,
        workflow: context.workflow,
        job: pick.jobName,
        reason: pick.reason,
        walk: decision ? walkOf(decision, context) : null,
        startedBy: context.startedBy,
        triggeredBy: context.triggeredBy,
      },
    });
  if (!kept) return null;
  return kept[0]?.id ?? keptId(db, pick);
}

// The decision an earlier try kept: its insert can land without the answer reaching us.
async function keptId(db: Db, { context, repositoryId, pickJobId }: PickRecord) {
  if (repositoryId === null || pickJobId === null) return null;
  const [row] = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.repositoryId, repositoryId),
        eq(table.runId, context.runId),
        eq(table.runAttempt, context.runAttempt),
        eq(table.pickJobId, pickJobId),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/**
 * recordPick for each job one relay routed, and which relay that was (its name on GitHub). Keeps what
 * it can, then throws if any part failed.
 */
export async function recordPicks(db: Db, relay: string | null, picks: PickRecord[]) {
  const results = await Promise.allSettled(picks.map((pick) => recordPick(db, pick)));
  const kept = results.flatMap((result, i) =>
    result.status === "fulfilled" && result.value !== null
      ? [{ id: result.value, pickJobId: picks[i]!.pickJobId }]
      : [],
  );
  await recordRelays(db, relay, kept);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

/**
 * The relay's job in the workflow, from the name GitHub shows for it: `relay-test` from
 * "relay-test / RelayRunner", and `ci / relay-test` in a workflow that job `ci` calls. One of the jobs
 * of a relay that routes several (named in the pick's id, `<job id>:<job name>`) has the name a relay
 * of its own would.
 */
export function relayNameOf(displayName: string | null, pickJobId: string | null) {
  const relay = displayName?.replace(/ \/ [^/]*$/, "") || null;
  const [, entry] = pickJobId?.split(":") ?? [];
  if (!entry) return relay;
  const caller = relay?.match(/^.* \/ /)?.[0] ?? "";
  return `${caller}relay-${entry}`;
}

/**
 * Keeps which relay the decisions of one pick runner were for, in one statement however many jobs
 * the relay routed. The job estimates and missedRelay (retries.ts) read it; the picks themselves are recorded first.
 * A decision that has its relay keeps it.
 */
export async function recordRelays(
  db: Db,
  displayName: string | null,
  decisions: { id: number; pickJobId: string | null }[],
) {
  const rows = decisions.flatMap(({ id, pickJobId }) => {
    const job = relayNameOf(displayName, pickJobId);
    return job ? [{ id, job }] : [];
  });
  if (rows.length === 0) return;
  try {
    await db.run(sql`insert into ${schema.routeDecisionRelay} (decision_id, job)
      select cast(value ->> 'id' as bigint), value ->> 'job' from json_each(${JSON.stringify(rows)})
      where true on conflict do nothing`);
    copyToHistory({ routeDecision: rows.map((row) => row.id) });
  } catch (error) {
    // Until the table's migration has run.
    if (!isMissingTable(error)) throw error;
  }
}

/**
 * Whether the relay that sent a job to `label` could send it to another runner: one its inputs name,
 * in the order, that the pick wasn't already skipping. Only a hint, since the steps after the one
 * that took the job weren't tried.
 */
export async function hasOtherRunner(
  db: Db,
  { repositoryId, runId, key, label }: Omit<JobKey, "runAttempt"> & { key: string; label: string },
): Promise<boolean> {
  const [pick] = await db
    .select({
      skipped: table.skipped,
      notInOrder: table.notInOrder,
      machine: table.machine,
      github: table.github,
      hosted: table.hosted,
    })
    .from(table)
    .where(
      and(eq(table.repositoryId, repositoryId), eq(table.runId, runId), eq(table.runner, label)),
    )
    .orderBy(desc(table.id))
    .limit(1);
  if (!pick) return false;
  const out = new Set([key, ...pick.notInOrder, ...pick.skipped.map((step) => step.key)]);
  const named = Object.entries({ machine: pick.machine, github: pick.github, ...pick.hosted });
  return named.some(([step, labels]) => labels.length > 0 && !out.has(step));
}

// The walk as the Activity page reads it.
function walkOf(decision: RouteDecision, context: JobContext): RouteWalk {
  return {
    step: decision.runner === null ? null : decision.step,
    skipped: decision.skipped,
    notInOrder: decision.notInOrder,
    ...(decision.ownOrder && { ownOrder: true }),
    ...(decision.router && { router: decision.router }),
    ...relayInputs(context),
  };
}

// The hosted providers' inputs the relay set, for the route_decision `hosted` column.
function hostedInputs(context: JobContext) {
  return Object.fromEntries(
    HOSTED_PROVIDER_IDS.filter((id) => context[id].length > 0).map((id) => [id, context[id]]),
  );
}

type JobKey = { repositoryId: number; runId: number; runAttempt: number };

// A job to find the pick for. With `id` and `labels` (a workflow_job row), the pick is the one
// that answered one of the job's labels; without them (a run), the attempt's first pick.
// A labelled job no pick answered gets no walk.
type PickJob = JobKey & { id?: number; labels?: string[] };

/** What a job's run kept from its pick: the walk, and who started the run and the pick's attempt. */
export interface JobPick {
  walk: RouteWalk | null;
  // The attempt that picked, at or before the job's own.
  runAttempt: number;
  startedBy: GithubActor | null;
  triggeredBy: GithubActor | null;
}

/**
 * The pick behind each job: the newest decision for the job's repo and run at or before the job's
 * attempt (a re-run of failed jobs reuses the earlier attempt's pick). A run attempt can have
 * several picks, each answering its own job, so a job given with its labels takes the one whose
 * runner is among them. A run takes the attempt's first. A job no pick answered gets no walk, since
 * the first pick's may be another job's, but keeps who started the run. Keyed by `pickKey(job)`.
 */
export async function picksForJobs(db: Db, jobs: PickJob[]): Promise<Map<string, JobPick>> {
  const picks = new Map<string, JobPick>();
  // Asks by repo and run, so route_decision_pick_idx (repository_id, run_id, ...) answers it. Each
  // query takes up to 50 runs, which keeps it under D1's 100 bound values.
  const runs = [...new Map(jobs.map((job) => [`${job.repositoryId}:${job.runId}`, job])).values()];
  if (runs.length === 0) return picks;
  const chunks = await Promise.all(
    Array.from({ length: Math.ceil(runs.length / 50) }, (_, i) => {
      const chunk = runs.slice(i * 50, i * 50 + 50);
      return db
        .select()
        .from(table)
        .where(
          and(
            inArray(table.repositoryId, [...new Set(chunk.map((job) => job.repositoryId))]),
            inArray(table.runId, [...new Set(chunk.map((job) => job.runId))]),
          ),
        );
    }),
  );
  // Oldest first, so the first row of an attempt is its first pick.
  const rows = chunks.flat().sort((a, b) => a.id - b.id);
  for (const job of jobs) {
    const labels = new Set((job.labels ?? []).map((label) => label.toLowerCase()));
    let best: (typeof rows)[number] | undefined;
    let bestMatches = false;
    for (const row of rows) {
      if (row.repositoryId !== job.repositoryId || row.runId !== job.runId) continue;
      if (row.runAttempt > job.runAttempt) continue;
      const matches = row.runner !== null && labels.has(row.runner.toLowerCase());
      // A pick that answered the job's label wins over any other; then the newest attempt, then
      // the attempt's first pick.
      if (
        !best ||
        (matches && !bestMatches) ||
        (matches === bestMatches && row.runAttempt > best.runAttempt)
      ) {
        best = row;
        bestMatches = matches;
      }
    }
    if (!best) continue;
    const answered = bestMatches || job.labels === undefined;
    const parsed = RouteWalk.safeParse({
      step: best.step,
      skipped: best.skipped,
      notInOrder: best.notInOrder,
      ...(best.ownOrder && { ownOrder: true }),
      ...(best.router && { router: best.router }),
      machine: best.machine,
      github: best.github,
      ...best.hosted,
    });
    picks.set(pickKey(job), {
      walk: answered && parsed.success ? parsed.data : null,
      runAttempt: best.runAttempt,
      startedBy: actor(best.startedById, best.startedByLogin),
      triggeredBy: actor(best.triggeredById, best.triggeredByLogin),
    });
  }
  return picks;
}

export function actor(id: number | null, login: string | null): GithubActor | null {
  return login ? { id, login } : null;
}

export const jobKey = (job: JobKey) => `${job.repositoryId}:${job.runId}:${job.runAttempt}`;

/** picksForJobs' key: the job's run attempt, and the job itself when it's given by id. */
export const pickKey = (job: PickJob) =>
  job.id === undefined ? jobKey(job) : `${jobKey(job)}:${job.id}`;

/**
 * The pick that answered `label` for a job's repo and run in an earlier attempt, or null when no
 * pick of that run did (the label was copied by hand, or from another run). "Re-run failed jobs"
 * doesn't re-run the relay, so a re-run job comes back on that earlier pick's label.
 */
export async function earlierPick(db: Db, job: JobKey & { label: string }) {
  const [row] = await db
    .select({
      runAttempt: table.runAttempt,
      machine: table.machine,
      github: table.github,
      hosted: table.hosted,
      startedById: table.startedById,
      startedByLogin: table.startedByLogin,
      triggeredById: table.triggeredById,
      triggeredByLogin: table.triggeredByLogin,
      router: askedRouter,
    })
    .from(table)
    .where(
      and(
        eq(table.repositoryId, job.repositoryId),
        eq(table.runId, job.runId),
        lt(table.runAttempt, job.runAttempt),
        eq(table.runner, job.label),
      ),
    )
    .orderBy(desc(table.runAttempt))
    .limit(1);
  if (!row) return null;
  return {
    runAttempt: row.runAttempt,
    inputs: relayInputs({ machine: row.machine, github: row.github, ...row.hosted }),
    startedBy: actor(row.startedById, row.startedByLogin),
    triggeredBy: actor(row.triggeredById, row.triggeredByLogin),
    router: row.router,
  };
}

/**
 * Whether a pick of this repo's run, in any attempt, answered `label`: the label is one our relay
 * made for this run, not one copied by hand or from another run.
 */
export async function pickedLabel(
  db: Db,
  job: { repositoryId: number; runId: number; label: string },
): Promise<boolean> {
  const [row] = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.repositoryId, job.repositoryId),
        eq(table.runId, job.runId),
        eq(table.runner, job.label),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The Router step that sent a job where it ran (`machine`, `github`, a provider key), or null when
 * no pick routed it. As jobRoutingPick (src/reports/job-sql.ts), the routed jobs the Router and
 * Usage pages count: the first pick of the latest attempt with picks, at or before the job's, that
 * answered one of the job's labels.
 */
export async function routedStep(
  db: Db,
  job: JobKey & { labels: string[] },
): Promise<string | null> {
  if (job.labels.length === 0) return null;
  const sameRun = and(eq(table.repositoryId, job.repositoryId), eq(table.runId, job.runId));
  const latest = db
    .select({ attempt: max(table.runAttempt) })
    .from(table)
    .where(and(sameRun, lte(table.runAttempt, job.runAttempt)));
  const [row] = await db
    .select({ step: table.step })
    .from(table)
    .where(
      and(
        sameRun,
        isNotNull(table.runner),
        eq(table.runAttempt, sql`(${latest})`),
        inArray(
          sql`lower(${table.runner})`,
          job.labels.map((label) => label.toLowerCase()),
        ),
      ),
    )
    .orderBy(asc(table.id))
    .limit(1);
  return row?.step ?? null;
}
