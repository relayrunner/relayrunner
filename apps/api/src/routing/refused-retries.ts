// Moves jobs their runner refused because the account is capped there to another runner: GitHub, for
// the account's billing (github-refusals.ts), and hosted providers such as Blacksmith, for a spend
// limit or used-up minutes (provider-spend-limits.ts). REFUSERS says how each one refuses a job. Such
// a job fails within seconds, so once the run finishes its relay is re-run and picks again, retries
// on or off. The Router skips the refusing runner by then.
//
// GitHub re-runs one job at a time, or the whole run, and only once every job is done. So when
// nothing in the run got to run, the whole run is re-run, which moves every refused job at once.
// Otherwise one relay is re-run, and the next one when that attempt finishes, so jobs that already
// ran don't run again.
//
// A job no other runner could take is left as it ended, with the refusal's reason: re-running its
// relay would only fail again.

import { BALANCE_KEY, type HostedProviderId } from "@relayrunner/providers";
import { isSandboxProvider } from "@relayrunner/providers/sandbox";
import { relayJobFor, type RunnerOrder } from "@relayrunner/runner-order";
import type { RetryKind, SkipReason } from "@relayrunner/activity";
import { ranSteps } from "@relayrunner/github-webhooks";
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
  SPEND_LIMIT_PROVIDERS,
  spendLimitedJob,
  spendLimitProvider,
} from "./provider-spend-limits.ts";
import { nativeCheckJobs } from "./native-check-jobs.ts";
import {
  isBatchPick,
  requestRetry,
  SKIPPED_RUNNER_MAX,
  underCaps,
  type WorkflowRunMessage,
} from "./retries.ts";
import { askedRouter, relayNameOf } from "./route-decisions.ts";
import { jobRunnerOrder } from "./runner-orders.ts";

const table = schema.jobRetry;

// A run with many relays is re-run this many times at most.
const MAX_RERUNS = 10;
// Jobs checked for a refusal per run and step, which refuses all of an account's jobs alike.
const CHECKED_JOBS = 3;

// Why a step passed a job on that time may have fixed, or that the job can wait out there. Any
// other step that passed on the job would again.
const MAY_HAVE_ROOM: readonly string[] = [
  "machine_full",
  "sandbox_full",
  "backed_up",
  "running_limit",
  "provider_full",
] satisfies SkipReason[];

/** A runner order step that can refuse an account's jobs, by its key. */
type RefuserKey = "github" | HostedProviderId;

interface Refuser {
  /** Whether a failed job on its label ended the way a refused one does. Other causes can too. */
  looksRefused: (job: AttemptJob) => boolean;
  /** Whether what the job says confirms it. */
  confirm: (token: string, repo: string, job: AttemptJob) => Promise<boolean>;
  /** Tells the workspace's Router, so its picks skip the step. `at`: when the job queued. */
  tell: (router: ReturnType<Env["ROUTER"]["getByName"]>, account: number, at: number) => unknown;
  kind: RetryKind;
}

// GitHub never gives a refused job a runner, and says why in an annotation.
const GITHUB: Refuser = {
  looksRefused: (job) => !job.runner_name,
  confirm: async (token, repo, job) => billingRefused(await jobAnnotations(token, repo, job.id)),
  tell: (router, account, at) => router.githubRefused(account, at),
  kind: "github_refused",
};

// A provider's runner takes the job and fails it before its first step, saying why in the job's log.
const provider = (key: HostedProviderId): Refuser => ({
  looksRefused: (job) => ranSteps(job.steps) !== true,
  confirm: (token, repo, job) => spendLimitedJob(token, repo, job.id, key),
  tell: (router, _account, at) => router.providerSpendLimited(key, at),
  kind: "provider_spend_limit",
});

const REFUSERS = new Map<string, Refuser>([
  ["github", GITHUB],
  ...SPEND_LIMIT_PROVIDERS.map((key) => [key, provider(key)] as const),
]);

/** The step that may have refused a job: it failed there the way a refused job does. Else null. */
export function maybeRefusedBy(job: AttemptJob): RefuserKey | null {
  if (job.conclusion !== "failure" || job.labels.length === 0) return null;
  const key = job.labels.every((label) => isGitHubHostedLabel(label.toLowerCase()))
    ? "github"
    : spendLimitProvider(job.labels);
  return key && REFUSERS.get(key)!.looksRefused(job) ? key : null;
}

/** What a pick that sent its job to a refusing step knew: the relay's inputs and the steps it passed. */
interface RefusedPick {
  skipped: { key: string; reason: string }[];
  machine: string[];
  github: string[];
  hosted: Partial<Record<HostedProviderId, string[]>>;
}

/** Whether a step besides the `refusing` ones could take a job that a pick sent to one of them. */
export function canMove(
  order: RunnerOrder,
  pick: RefusedPick,
  refusing: ReadonlySet<string>,
): boolean {
  return order.steps.some((step) => {
    if (refusing.has(step.key) || step.skipped) return false;
    const passed = pick.skipped.filter(({ key }) => key === step.key);
    if (passed.length > 0) return passed.some(({ reason }) => MAY_HAVE_ROOM.includes(reason));
    // Otherwise the step is after the refusing one, so the pick never got to it. Balance needs no
    // input, and the pick doesn't keep whether the relay set up a sandbox.
    if (step.key === BALANCE_KEY || isSandboxProvider(step.key)) return true;
    const labels =
      step.key === "machine" || step.key === "github" ? pick[step.key] : pick.hosted[step.key];
    return (labels?.length ?? 0) > 0;
  });
}

/** A relay whose newest pick sent its one job to a label of a refusing step. */
export interface RefusedRelay {
  name: string;
  label: string;
}

/**
 * What to re-run so refused jobs move: the whole run when nothing else in it ran, or else the relay
 * of one refused job. Null when it can't be told which relay sent a refused job, since re-running
 * the wrong one would run a finished job again. `jobs` are the run's jobs without its relays,
 * `refused` the ones among them that were refused, and `several` says whether those relays routed
 * more than one job.
 */
export function rerunFor(
  jobs: AttemptJob[],
  refused: AttemptJob[],
  relays: RefusedRelay[],
  several: boolean,
): { whole: true } | { relay: RefusedRelay } | null {
  const ran = jobs.some(
    (job) =>
      !refused.includes(job) &&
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
  // By label: safe only when every job on it was refused, so whichever relay it is sent one.
  const relay = relays.find(({ label }) => {
    const there = jobs.filter((job) => on(job, label) && job.conclusion !== "skipped");
    return there.length > 0 && there.every((job) => refused.includes(job));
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
 * On a run's `completed` webhook: re-runs what it takes to move a job its runner refused.
 * Answers whether any was refused, so the retry rules (retryFailedRun) leave the run alone.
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
  if (!workspace || !picks.some((pick) => pick.step && REFUSERS.has(pick.step))) return false;

  const token = await appInstallationToken(env, installationId);
  const repo = repository.fullName;
  const listed = await attemptJobs(token, repo, run.id, run.runAttempt);
  // GitHub lists the jobs a re-run left alone too, under new ids.
  const jobs = listed.filter((job) => !onPickRunner(job));
  const suspects = Map.groupBy(jobs, maybeRefusedBy);
  suspects.delete(null);
  if (suspects.size === 0) return false;

  const earlier = await db
    .select({ kind: table.kind, runAttempt: table.runAttempt, status: table.status })
    .from(table)
    .where(and(eq(table.repositoryId, repository.id), eq(table.runId, run.id)));
  const router = env.ROUTER.getByName(workspace.id);
  const refusing = new Map<string, AttemptJob[]>();
  const moving: typeof earlier = [];
  for (const [key, failed] of suspects) {
    const refuser = REFUSERS.get(key!)!;
    const moved = earlier.filter(
      (retry) => retry.kind === refuser.kind && retry.status === "requested",
    );
    const fresh = await firstRefused(refuser, token, repo, failed);
    // The jobs a re-run left alone lose their annotations, so the run's earlier refusal stands.
    if (!fresh && moved.length === 0) continue;
    refusing.set(key!, failed);
    moving.push(...moved);
    // Before the re-run, so its pick skips the step even if the job's own webhook hasn't come yet.
    if (fresh)
      await refuser.tell(
        router,
        installationId,
        Date.parse(fresh.started_at ?? fresh.completed_at ?? "") || Date.now(),
      );
  }
  if (refusing.size === 0) return false;
  const refused = [...refusing.values()].flat();
  const keys = new Set(refusing.keys());

  const ids = { repo, runId: run.id, runAttempt: run.runAttempt };
  const stop = (result: string) => {
    log.info("retry.refused_job_left", "refused job not moved", { ...ids, result });
    return true;
  };
  const ours = moving.some((retry) => retry.runAttempt === run.runAttempt - 1);
  if (ours && picks.some((pick) => pick.runAttempt === run.runAttempt && pick.runner === null))
    return stop("no_runner");

  const checks = await nativeCheckJobs(db, repository.id, run.id);
  const relays = listed.filter((job) => onPickRunner(job) && !isOneOf(checks, job));
  const names = new Set(relays.map((job) => relayNameOf(job.name, null)));
  const movable: RefusedRelay[] = [];
  let batch = false;
  for (const pick of newestPerRelay(picks)) {
    if (!pick.step || !keys.has(pick.step) || !pick.runner) continue;
    const resolved = await jobRunnerOrder(db, workspace.id, repository.id, pick.router);
    if ("missing" in resolved || !canMove(resolved.order, pick, keys)) continue;
    // Re-running a relay that routed several jobs runs all of them again, so those only move when
    // the whole run does.
    if (isBatchPick(pick)) batch = true;
    else {
      const name = pick.relay ?? (names.size === 1 ? [...names][0] : null);
      if (name) movable.push({ name, label: pick.runner });
    }
  }
  if (movable.length === 0 && !batch) return stop("no_other_runner");
  const plan = rerunFor(jobs, refused, movable, batch || names.size > 1);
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
  const refusedBy = maybeRefusedBy(job)!;
  await requestRetry(db, workspace.id, message, {
    job: { id: job.id, name: job.name, machineId: null },
    kind: REFUSERS.get(refusedBy)!.kind,
    relayJobId: relayJob.id,
    runner: "other",
    failedStep: refusedBy,
    label: job.labels[0]!,
    rerun: () => (whole ? rerunRun(token, repo, run.id) : rerunJob(token, repo, relayJob.id)),
  });
  return true;
}

// A relay or a native check.
const onPickRunner = (job: AttemptJob) => usesRelayRunner(job.labels);

// Whether a listed job is one of the native checks. One a re-run left alone has a new id, but the
// name and the one-job runner it had.
const isOneOf = (checks: Awaited<ReturnType<typeof nativeCheckJobs>>, job: AttemptJob) =>
  checks.some(
    (check) =>
      check.id === job.id ||
      (check.runnerName !== null &&
        check.runnerName === job.runner_name &&
        check.name === job.name),
  );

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
      router: askedRouter,
      skipped: pick.skipped,
      machine: pick.machine,
      github: pick.github,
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

// The first of the jobs that the step confirms it refused.
async function firstRefused(refuser: Refuser, token: string, repo: string, jobs: AttemptJob[]) {
  for (const job of jobs.slice(0, CHECKED_JOBS)) {
    const refused = await refuser.confirm(token, repo, job).catch((error: unknown) => {
      log.warn("retry.refusal_not_checked", "job refusal not checked", { jobId: job.id, error });
      return false;
    });
    if (refused) return job;
  }
  return null;
}
