/**
 * Which workflow_job and workflow_run deliveries are stored. A `completed` delivery always is: it
 * carries the whole job (queued, started, runner) or the whole run, and every report reads only
 * finished rows. Earlier ones (`queued`, `in_progress`, `requested`) only give the Runs page a live
 * view, at about twice the writes, so they're stored only for what RelayRunner acts on: picks and
 * every job in a run with one (Activity, the Router, provider takeovers), jobs on RelayRunner's own
 * labels, jobs on runners added from GitHub (their Runners page card), jobs on a provider a runner
 * order step limits with `maxRunning` (they use up the same room), and runs of workflows that routed
 * lately. Most jobs a connected repo runs are other runners' CI in runs with no relay, and
 * those wait for `completed`. Past the workspace's monthly job cap (job-cap.ts), everything does but
 * the jobs on a limited provider.
 */
import { hostedProviderOf } from "@relayrunner/providers";
import { sandboxOfLabels } from "@relayrunner/providers/sandbox";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { and, eq, gte, isNull } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { routingLabelFromLabels } from "../github/github-runners.ts";
import { isGitHubHostedLabel } from "../providers/catalog/cloud-providers.ts";
import { Recent } from "../recent.ts";
import { cached } from "../report-cache.ts";
import { GITHUB_HOSTED_GROUP } from "../reports/runner-rates.ts";
import { usesContainerRunner } from "../routing/container-runner.ts";
import { routeIdFromLabels } from "../routing/routing.ts";
import { runningLimitProviders } from "../routing/runner-orders.ts";
import { OCCUPYING_STATUSES } from "../routing/running-limits.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import { pastJobCap } from "./job-cap.ts";
import { runHasPick } from "./jobs.ts";

type JobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;
type RunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

// How long a workflow counts as routed after its last pick.
const ROUTED_WORKFLOW_DAYS = 7;
// How long this isolate reuses an installation's added runners, limited providers and routed
// workflows. Until a copy expires, a newly routed workflow's runs show on the Runs page once they
// finish.
const CACHE_MS = 5 * 60_000;
const ROUTED_CACHE_MS = 15 * 60_000;
// The week of picks behind the routed workflows is thousands of rows for a busy installation, so
// isolates share one read of it for this long, and each adds only the picks since.
const ROUTED_WEEK_CACHE_MS = 6 * HOUR_MS;
// How far before the week's read the later picks start, for webhooks that came in late.
const LATE_PICK_MS = HOUR_MS;
const addedRunners = new Recent<number, { name: string; repositoryId: number | null }[]>(10_000);
const limitedProviders = new Recent<number, Set<string>>(10_000);
const routedWorkflows = new Recent<number, Set<string>>(10_000);

/** Whether a job delivery is stored. `inRoutedRun`: it's a pick, or its run has one. */
export async function storesJob(
  db: Db,
  message: JobMessage,
  inRoutedRun: boolean,
): Promise<boolean> {
  const { installationId } = message;
  if (message.action === "completed" || installationId === null) return true;
  const live = inRoutedRun || ownLabels(message.job.labels) || (await onAddedRunner(db, message));
  if (live && !(await pastJobCap(db, installationId))) return true;
  // Even past the cap: without these rows the Router would send jobs to a full provider.
  return onLimitedProvider(db, installationId, message.job);
}

/**
 * Whether a workflow_run delivery is stored. Before `completed`, only for a workflow that routed in
 * the last week (a run's own pick comes after its `requested`) or a re-run of a routed run. A
 * finished run that GitHub skipped whole is stored only to finish a row that's already there.
 */
export async function storesRun(db: Db, message: RunMessage, now = Date.now()): Promise<boolean> {
  const { run, repository, installationId } = message;
  if (installationId === null) return true;
  if (message.action === "completed") {
    if (run.conclusion !== "skipped") return true;
    const t = schema.workflowRun;
    const [row] = await db
      .select({ id: t.id })
      .from(t)
      .where(and(eq(t.id, run.id), eq(t.runAttempt, run.runAttempt)))
      .limit(1);
    return Boolean(row);
  }
  const live =
    (await routedWorkflow(db, installationId, repository.id, run.workflowName, now)) ||
    (run.runAttempt > 1 && (await runHasPick(db, run.id)));
  return live && !(await pastJobCap(db, installationId));
}

/** Forgets what this isolate read, for tests. */
export function forgetLiveRows() {
  addedRunners.clear();
  limitedProviders.clear();
  routedWorkflows.clear();
}

// Labels RelayRunner made or acts on: a route's machine, an added runner, a container, a sandbox.
const ownLabels = (labels: string[]) =>
  Boolean(
    routeIdFromLabels(labels) ||
    routingLabelFromLabels(labels) ||
    usesContainerRunner(labels) ||
    sandboxOfLabels(labels),
  );

// Whether a runner added from GitHub took the job, matched as job-timings.ts addedRunner matches it:
// by name, and a repo-level runner only for its own repo.
async function onAddedRunner(db: Db, { installationId, job, repository }: JobMessage) {
  if (!installationId || !job.runnerName || job.runnerGroupName === GITHUB_HOSTED_GROUP)
    return false;
  const runners = await addedRunners.get(installationId, CACHE_MS, () => {
    const m = schema.machine;
    return db
      .select({ name: m.name, repositoryId: m.githubRepositoryId })
      .from(m)
      .where(
        and(eq(m.installationId, installationId), eq(m.source, "github"), isNull(m.revokedAt)),
      );
  });
  return runners.some(
    (runner) =>
      runner.name === job.runnerName &&
      (runner.repositoryId === null || runner.repositoryId === repository.id),
  );
}

// Whether the job runs on a provider some step limits with `maxRunning`: jobs that name a provider
// themselves count toward its limit too (src/routing/running-limits.ts). One held back by an approval
// or a concurrency group uses nothing yet.
async function onLimitedProvider(
  db: Db,
  installationId: number,
  { labels, status }: JobMessage["job"],
) {
  const label = labels[0]?.toLowerCase();
  if (!label || labels.length !== 1 || !OCCUPYING_STATUSES.includes(status)) return false;
  const provider = isGitHubHostedLabel(label) ? "github" : hostedProviderOf(label);
  if (!provider) return false;
  const limited = await limitedProviders.get(installationId, CACHE_MS, () =>
    runningLimitProviders(db, installationId),
  );
  return limited.has(provider);
}

async function routedWorkflow(
  db: Db,
  installationId: number,
  repositoryId: number,
  workflowName: string | null,
  now: number,
) {
  const workflows = await routedWorkflows.get(installationId, ROUTED_CACHE_MS, async () => {
    const week = await cached(
      `routed-workflows:${installationId}`,
      ROUTED_WEEK_CACHE_MS,
      async () => ({
        readAt: now,
        workflows: await workflowsRoutedSince(
          db,
          installationId,
          now - ROUTED_WORKFLOW_DAYS * DAY_MS,
        ),
      }),
    );
    // Just read here, so nothing is later.
    if (week.readAt === now) return new Set(week.workflows);
    const later = await workflowsRoutedSince(db, installationId, week.readAt - LATE_PICK_MS);
    return new Set([...week.workflows, ...later]);
  });
  return workflows.has(workflowKey(repositoryId, workflowName));
}

async function workflowsRoutedSince(db: Db, installationId: number, since: number) {
  const j = schema.workflowJob;
  const rows = await db
    .selectDistinct({ repositoryId: j.repositoryId, workflowName: j.workflowName })
    .from(j)
    .where(
      and(
        eq(j.installationId, installationId),
        eq(j.kind, "pick"),
        gte(j.githubCreatedAt, new Date(since)),
      ),
    );
  return rows.map((row) => workflowKey(row.repositoryId, row.workflowName));
}

const workflowKey = (repositoryId: number, workflowName: string | null) =>
  `${repositoryId}:${workflowName ?? ""}`;
