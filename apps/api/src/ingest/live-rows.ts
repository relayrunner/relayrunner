/**
 * Which deliveries store a job or run while it is still going. Most jobs RelayRunner sees run in
 * runs with no relay: other runners' CI in a connected repo. Every report reads them only once they
 * finish, and the `completed` delivery carries the whole job (queued, started, runner) and the whole
 * run, so storing them on `queued`, `in_progress` and `requested` too only buys the Runs page a live
 * view of CI that RelayRunner doesn't touch, at about twice the writes. Those wait for `completed`.
 *
 * Kept live: picks and every job in a run with a pick (Activity, the Router, provider takeovers),
 * jobs on RelayRunner's own labels, jobs on runners added from GitHub (their Runners page card),
 * and runs of workflows that routed lately.
 */
import { sandboxOfLabels } from "@relayrunner/providers/sandbox";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { and, eq, gte, isNull } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { routingLabelFromLabels } from "../github/github-runners.ts";
import { Recent } from "../recent.ts";
import { runHasPick } from "./jobs.ts";
import { GITHUB_HOSTED_GROUP } from "../reports/runner-rates.ts";
import { usesContainerRunner } from "../routing/container-runner.ts";
import { routeIdFromLabels } from "../routing/routing.ts";
import { DAY_MS } from "../time.ts";

type JobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;
type RunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

// How long a workflow counts as routed after its last pick.
const ROUTED_WORKFLOW_DAYS = 7;
// How long this isolate reuses an installation's added runners and routed workflows.
const CACHE_MS = 5 * 60_000;
const addedRunners = new Recent<number, Set<string>>(10_000);
const routedWorkflows = new Recent<number, Set<string>>(10_000);

/**
 * Whether a job's delivery before `completed` is stored. `routed`: it's a pick, or its run has one.
 */
export async function storesLiveJob(
  db: Db,
  message: JobMessage,
  routed: boolean,
): Promise<boolean> {
  const { job, installationId } = message;
  if (routed || ownLabels(job.labels)) return true;
  if (!installationId || !job.runnerName || job.runnerGroupName === GITHUB_HOSTED_GROUP)
    return false;
  const names = await addedRunners.get(installationId, CACHE_MS, async () => {
    const m = schema.machine;
    const rows = await db
      .select({ name: m.name })
      .from(m)
      .where(
        and(eq(m.installationId, installationId), eq(m.source, "github"), isNull(m.revokedAt)),
      );
    return new Set(rows.map((row) => row.name));
  });
  return names.has(job.runnerName);
}

/**
 * Whether a workflow_run delivery is stored. Before `completed`, only for a workflow that routed in
 * the last week, since a run's own pick comes after its `requested`, or a re-run of a routed run. A finished run that GitHub
 * skipped whole (no job ran) is stored only to finish a row that's already there.
 */
export async function storesRun(db: Db, message: RunMessage, now = Date.now()): Promise<boolean> {
  const { run, repository, installationId } = message;
  if (!installationId) return false;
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
  // A re-run of a routed run reuses its pick.
  if (await runHasPick(db, run.id)) return true;
  const workflows = await routedWorkflows.get(installationId, CACHE_MS, async () => {
    const j = schema.workflowJob;
    const rows = await db
      .selectDistinct({ repositoryId: j.repositoryId, workflowName: j.workflowName })
      .from(j)
      .where(
        and(
          eq(j.installationId, installationId),
          eq(j.kind, "pick"),
          gte(j.githubCreatedAt, new Date(now - ROUTED_WORKFLOW_DAYS * DAY_MS)),
        ),
      );
    return new Set(rows.map((row) => workflowKey(row.repositoryId, row.workflowName)));
  });
  return workflows.has(workflowKey(repository.id, run.workflowName));
}

/** Forgets what this isolate read, for tests. */
export function forgetLiveRows() {
  addedRunners.clear();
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

const workflowKey = (repositoryId: number, workflowName: string | null) =>
  `${repositoryId}:${workflowName ?? ""}`;
