// Moves the jobs GitHub refused for the account's billing (github-refusals.ts) to another runner.
// GitHub ends such a job seconds after it queues, so once the run finishes its relay is re-run and
// picks again with GitHub last, retries on or off. The Router skips GitHub by then.
//
// GitHub re-runs one job at a time, or the whole run, and only once every job is done. So when
// nothing in the run got to run, the whole run is re-run, which moves every refused job at once.
// Otherwise one relay is re-run, and the next one when that attempt finishes, so jobs that already
// ran don't run again.
//
// A job no other runner could take is left as GitHub ended it, with GitHub's reason: re-running its
// relay would only fail again.

import { BALANCE_KEY, type HostedProviderId } from "@relayrunner/providers";
import { isSandboxProvider } from "@relayrunner/providers/sandbox";
import { relayJobFor, type RunnerOrder } from "@relayrunner/runner-order";
import type { SkipReason } from "@relayrunner/activity";
import { and, eq, lte } from "drizzle-orm";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  type AttemptJob,
  attemptJobs,
  jobAnnotations,
  rerunJob,
  rerunRun,
} from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { log } from "../log.ts";
import { isGitHubHostedLabel } from "../providers/catalog/cloud-providers.ts";
import { usesRelayRunner } from "./labels.ts";
import { billingRefused } from "./github-refusals.ts";
import {
  isBatchPick,
  requestRetry,
  SKIPPED_RUNNER_MAX,
  underCaps,
  type WorkflowRunMessage,
} from "./retries.ts";
import { relayNameOf } from "./route-decisions.ts";
import { jobRunnerOrder } from "./runner-orders.ts";

const table = schema.jobRetry;

// A run with many relays is re-run this many times at most.
const MAX_RERUNS = 10;
// Refused jobs whose annotations are read per run. GitHub refuses all of an account's jobs alike.
const ANNOTATED_JOBS = 3;

// Why a step passed a job on that time may have fixed, or that the job can wait out there. Any
// other step that passed on the job would again.
const MAY_HAVE_ROOM: readonly string[] = [
  "machine_full",
  "sandbox_full",
  "backed_up",
  "running_limit",
  "provider_full",
] satisfies SkipReason[];

/** What a pick that sent its job to GitHub knew: the relay's inputs and the steps it passed. */
interface GitHubPick {
  skipped: { key: string; reason: string }[];
  machine: string[];
  hosted: Partial<Record<HostedProviderId, string[]>>;
}

/** Whether a step besides GitHub's could take a job that a pick sent to GitHub. */
export function movesOffGitHub(order: RunnerOrder, pick: GitHubPick): boolean {
  return order.steps.some((step) => {
    if (step.key === "github" || step.skipped) return false;
    const passed = pick.skipped.filter(({ key }) => key === step.key);
    if (passed.length > 0) return passed.some(({ reason }) => MAY_HAVE_ROOM.includes(reason));
    // Otherwise the step is after GitHub, so the pick never got to it. Balance needs no input, and
    // the pick doesn't keep whether the relay set up a sandbox.
    if (step.key === BALANCE_KEY || isSandboxProvider(step.key)) return true;
    const labels = step.key === "machine" ? pick.machine : pick.hosted[step.key];
    return (labels?.length ?? 0) > 0;
  });
}

/** A GitHub-hosted job that failed with no runner, as one GitHub refuses does. */
export const neverTaken = (job: AttemptJob) =>
  job.conclusion === "failure" &&
  !job.runner_name &&
  job.labels.length > 0 &&
  job.labels.every((label) => isGitHubHostedLabel(label.toLowerCase()));

/** A relay whose newest pick sent its one job to a GitHub-hosted label. */
export interface GitHubRelay {
  name: string;
  label: string;
}

/**
 * What to re-run so refused jobs move: the whole run when nothing else in it ran, or else the relay
 * of one refused job. Null when it can't be told which relay sent a refused job, since re-running
 * the wrong one would run a finished job again. `jobs` are the run's jobs without its relays, and
 * `several` says whether those relays routed more than one job.
 */
export function rerunFor(
  jobs: AttemptJob[],
  relays: GitHubRelay[],
  several: boolean,
): { whole: true } | { relay: GitHubRelay } | null {
  const refused = jobs.filter(neverTaken);
  const ran = jobs.some(
    (job) =>
      !neverTaken(job) &&
      job.conclusion !== "skipped" &&
      !(job.conclusion === "cancelled" && !job.runner_name),
  );
  if (!ran && several) return { whole: true };
  const on = (job: AttemptJob, label: string) =>
    job.labels.length === 1 && job.labels[0]!.toLowerCase() === label.toLowerCase();
  for (const job of refused) {
    const name = relayNameFor(job.name);
    const relay = relays.find((each) => each.name === name && on(job, each.label));
    if (relay) return { relay };
  }
  // By label: safe only when GitHub refused every job on it, so whichever relay it is sent one.
  const relay = relays.find(({ label }) => {
    const there = jobs.filter((job) => on(job, label) && job.conclusion !== "skipped");
    return there.length > 0 && there.every(neverTaken);
  });
  return relay ? { relay } : null;
}

// The relay `relayrunner init` gives a job, from the name GitHub shows: `ci / relay-test` for
// `ci / test (18)`.
function relayNameFor(jobName: string): string | null {
  const plain = jobName.replace(/ \([^()]*\)$/, "");
  const [, caller = "", job = plain] = /^(.* \/ )?(.*)$/.exec(plain) ?? [];
  const relay = relayJobFor(job);
  return relay && caller + relay;
}

/**
 * On a run's `completed` webhook: re-runs what it takes to move a job GitHub refused for billing.
 * Answers whether GitHub refused any, so the retry rules (retryFailedRun) leave the run alone.
 */
export async function retryRefusedRun(env: Env, message: WorkflowRunMessage): Promise<boolean> {
  const { run, repository, installationId } = message;
  if (message.action !== "completed" || run.conclusion !== "failure" || !installationId)
    return false;
  const db = createDb(env.DB);
  const [[workspace], picks] = await Promise.all([
    db
      .select({ id: schema.workspace.id })
      .from(schema.workspace)
      .where(eq(schema.workspace.installationId, installationId))
      .limit(1),
    runDecisions(db, repository.id, run.id, run.runAttempt),
  ]);
  if (!workspace || !picks.some((pick) => pick.step === "github")) return false;

  const token = await appInstallationToken(env, installationId);
  const repo = repository.fullName;
  const listed = await attemptJobs(token, repo, run.id, run.runAttempt);
  // GitHub lists the jobs a re-run left alone too, under new ids.
  const relays = listed.filter(isRelay);
  const jobs = listed.filter((job) => !isRelay(job));
  const refused = jobs.filter(neverTaken);
  if (refused.length === 0) return false;

  const earlier = await db
    .select({ kind: table.kind, runAttempt: table.runAttempt, status: table.status })
    .from(table)
    .where(and(eq(table.repositoryId, repository.id), eq(table.runId, run.id)));
  const moving = earlier.filter(
    (retry) => retry.kind === "github_refused" && retry.status === "requested",
  );
  const fresh = await refusedForBilling(token, repo, refused);
  // The jobs a re-run left alone lose their annotations, so the run's earlier refusal stands.
  if (!fresh && moving.length === 0) return false;
  // Before the re-run, so its pick skips GitHub even if the job's own webhook hasn't come yet.
  if (fresh)
    await env.ROUTER.getByName(workspace.id).githubRefused(
      installationId,
      Date.parse(fresh.started_at ?? fresh.completed_at ?? "") || Date.now(),
    );

  const ids = { repo, runId: run.id, runAttempt: run.runAttempt };
  const stop = (result: string) => {
    log.info("retry.refused_job_left", "job GitHub refused not moved", { ...ids, result });
    return true;
  };
  const ours = moving.some((retry) => retry.runAttempt === run.runAttempt - 1);
  if (ours && picks.some((pick) => pick.runAttempt === run.runAttempt && pick.runner === null))
    return stop("no_runner");

  const names = new Set(relays.map((job) => relayNameOf(job.name, null)));
  const movable: GitHubRelay[] = [];
  let batch = false;
  for (const pick of newestPerRelay(picks)) {
    if (pick.step !== "github" || !pick.runner) continue;
    const resolved = await jobRunnerOrder(db, workspace.id, repository.id, pick.router);
    if ("missing" in resolved || !movesOffGitHub(resolved.order, pick)) continue;
    // Re-running a relay that routed several jobs runs all of them again, so those only move when
    // the whole run does.
    if (isBatchPick(pick)) batch = true;
    else {
      const name = pick.relay ?? (names.size === 1 ? [...names][0] : null);
      if (name) movable.push({ name, label: pick.runner });
    }
  }
  if (movable.length === 0 && !batch) return stop("no_other_runner");
  const plan = rerunFor(jobs, movable, batch || names.size > 1);
  if (!plan) return stop("relay_unknown");

  const whole = "whole" in plan;
  const relayJob = whole
    ? relays[0]
    : relays.find((job) => relayNameOf(job.name, null) === plan.relay.name);
  if (!relayJob) return stop("relay_unknown");
  const max = whole
    ? SKIPPED_RUNNER_MAX
    : Math.min(Math.max(SKIPPED_RUNNER_MAX, names.size), MAX_RERUNS);
  if (!(await underCaps(db, workspace.id, repository.id, run.id, max))) return stop("cap_reached");

  const job = refused.find((each) => whole || each.labels[0] === plan.relay.label) ?? refused[0]!;
  await requestRetry(db, workspace.id, message, {
    job: { id: job.id, name: job.name, machineId: null },
    kind: "github_refused",
    relayJobId: relayJob.id,
    runner: "other",
    failedStep: "github",
    label: job.labels[0]!,
    rerun: () => (whole ? rerunRun(token, repo, run.id) : rerunJob(token, repo, relayJob.id)),
  });
  return true;
}

const isRelay = (job: AttemptJob) => usesRelayRunner(job.labels);

type Decision = Awaited<ReturnType<typeof runDecisions>>[number];

// The run's picks, of every attempt up to `runAttempt`, oldest first.
function runDecisions(db: Db, repositoryId: number, runId: number, runAttempt: number) {
  const pick = schema.routeDecision;
  return db
    .select({
      step: pick.step,
      runner: pick.runner,
      runAttempt: pick.runAttempt,
      pickJobId: pick.pickJobId,
      router: pick.router,
      skipped: pick.skipped,
      machine: pick.machine,
      hosted: pick.hosted,
      // The relay it was for (relayNameOf). Null when that wasn't kept.
      relay: schema.routeDecisionRelay.job,
    })
    .from(pick)
    .leftJoin(schema.routeDecisionRelay, eq(schema.routeDecisionRelay.decisionId, pick.id))
    .where(
      and(
        eq(pick.repositoryId, repositoryId),
        eq(pick.runId, runId),
        lte(pick.runAttempt, runAttempt),
      ),
    )
    .orderBy(pick.id);
}

// Each relay's picks in the newest attempt it ran in, since re-running one leaves the others' in an
// earlier attempt.
function newestPerRelay(picks: Decision[]): Decision[] {
  const newest = new Map(picks.map((pick) => [pick.relay, pick.runAttempt]));
  return picks.filter((pick) => pick.runAttempt === newest.get(pick.relay));
}

// The first of the jobs whose annotations say GitHub refused it for billing.
async function refusedForBilling(token: string, repo: string, jobs: AttemptJob[]) {
  for (const job of jobs.slice(0, ANNOTATED_JOBS)) {
    const messages = await jobAnnotations(token, repo, job.id).catch((error: unknown) => {
      log.warn("github.refusal_not_checked", "GitHub refusal not checked", {
        jobId: job.id,
        error,
      });
      return [];
    });
    if (billingRefused(messages)) return job;
  }
  return null;
}
