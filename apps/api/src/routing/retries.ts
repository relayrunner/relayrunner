// Automatic retries of jobs whose runner failed them, and, with the retry_decision AI feature on,
// of jobs the model is sure were flaky (decideWithAi).
//
// When a run that RelayRunner routed finishes as failed, each of its routed jobs that failed is
// checked for a runner failure: the runner never got the job's steps going, the connected machine
// went offline mid-job, or GitHub reports it lost the runner. A failing step never counts. If one
// did and the workspace (or the repo's relayrunner.yml) turned retries on, the run's relay job is
// re-run through GitHub's API. That re-runs the failed job with it, and the relay picks again, so
// the retry can go to the same runner or another one (RetryRunner).
//
// GitHub refuses any re-run while a job of the run is still going, which is why this waits for
// the `workflow_run` `completed` event rather than the job's own.
//
// "Re-run failed jobs" reuses the relay's earlier pick, so a job goes straight back to the runner
// it had. When that runner failed it in setup and the Router skips it (a runner added from GitHub
// whose disk is full or whose jobs keep failing setup, or a hosted provider that isn't starting
// jobs), the relay is re-run so the job picks again, with retries on or off
// (rerunOffSkippedRunner). That holds for a relay that routed several jobs (`jobs`) too, though
// re-running it re-runs every job it routed: "Re-run all jobs" would do the same.
//
// A job its runner refused because the account is capped there (GitHub, Blacksmith) moves to another
// runner before any of this, in refused-retries.ts.

import { routeIdFromLabels } from "./labels.ts";
import { context, dictionary, isRecord, scalar } from "./pipeline-context.ts";
import { recordEvent } from "../ingest/activity-log.ts";
import { DAY_MS } from "../time.ts";
import { type GithubActor, type RetryKind } from "@relayrunner/activity";
import { readRetrySettings, type RetryRunner, type RetrySettings } from "@relayrunner/runner-order";
import { ranSteps, type WebhookMessage } from "@relayrunner/github-webhooks";
import { and, count, eq, gte, inArray, lte } from "drizzle-orm";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { failureCauseOf } from "../ai/failure-cause.ts";
import { aiAccess } from "../ai/settings.ts";
import { type AttemptJob, attemptJobs, jobAnnotations, rerunJob } from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { failureDetails } from "../reports/job-failures.ts";
import { loadRepoConfig } from "../checks/repo-config.ts";
import { actor, relayNameOf } from "./route-decisions.ts";
import { routingLabelFromLabels } from "../github/github-runners.ts";
import { diskFull } from "./machine-health.ts";
import { nativeCheckJobs } from "./native-check-jobs.ts";
import { endedDirectJob } from "./provider-takeover.ts";
import { runnerAtFault, strandedReason } from "./stranded-jobs.ts";
import { hostedProviderOf } from "@relayrunner/providers";

import { failedStep } from "../ingest/job-timings.ts";
import { errorMessage } from "../errors.ts";
import { log } from "../log.ts";

export type WorkflowRunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

const table = schema.jobRetry;

// A workspace retries at most this many runs a day, however its settings read, so a broken
// provider can't turn every failure into a second bill.
const DAILY_RETRY_CAP = 100;
// A machine that went offline this soon after its job ended still counts as having dropped it:
// GitHub can mark the job failed before the socket's close reaches us.
const DISCONNECT_SLACK_MS = 2 * 60_000;

// Failed jobs the model is asked about per run: each costs GitHub a log and an annotations read.
const AI_JOBS = 3;

// A run is re-run off a skipped runner, or one refusing the account's jobs, this many times at most
// when retries are off.
export const SKIPPED_RUNNER_MAX = 2;

// What GitHub writes on a job whose runner went away mid-job.
const LOST_RUNNER = [/lost communication with the server/i, /received a shutdown signal/i];

/** A routed job that failed, with what's needed to judge whether its runner failed it. */
export interface FailedJob {
  id: number;
  name: string;
  ranSteps: boolean | null;
  // "3. Run tests", or null when no step failed.
  failedStep: string | null;
  machineId: string | null;
  // The job ran on a runner added from GitHub, by its `rr-runner-` label.
  added?: boolean;
  // The pick's step and label the job ran on, when it ran on one (not a machine's route).
  leg?: Leg;
  startedAt: Date | null;
  completedAt: Date | null;
}

/**
 * Why a job's runner failed it, from what RelayRunner already knows, or null when that can't say:
 * the job ended in GitHub's setup (`runner_start`), or the machine running it went offline while it
 * ran (`machine_lost`). `disconnectedAt` lists the job's machine's disconnects.
 */
export function classifyFailure(job: FailedJob, disconnectedAt: Date[]): RetryKind | null {
  if (job.ranSteps === false) return "runner_start";
  if (job.machineId && job.startedAt) {
    const from = job.startedAt.getTime();
    const to = (job.completedAt?.getTime() ?? from) + DISCONNECT_SLACK_MS;
    if (disconnectedAt.some((at) => at.getTime() >= from && at.getTime() <= to))
      return "machine_lost";
  }
  return null;
}

/** Whether GitHub's annotations on a job say its runner went away. */
export const lostRunner = (messages: string[]) =>
  messages.some((message) => LOST_RUNNER.some((pattern) => pattern.test(message)));

/**
 * The settings that apply to a repo: its relayrunner.yml `retry:` when it has one, else the
 * workspace's.
 */
export function effectiveSettings(
  workspace: RetrySettings,
  repo: Partial<RetrySettings> | false | null,
): RetrySettings {
  if (repo === false) return { ...workspace, enabled: false };
  if (!repo) return workspace;
  return { ...workspace, enabled: true, ...repo };
}

/**
 * On a routed run's `completed` webhook: retries its first routed job whose runner failed it, when
 * retries are on for the repo and the run is under its cap. Writes the retry record before asking
 * GitHub, so a redelivered webhook never retries twice.
 */
export async function retryFailedRun(env: Env, message: WorkflowRunMessage): Promise<void> {
  const { run, repository, installationId } = message;
  if (message.action !== "completed" || run.conclusion !== "failure" || !installationId) return;
  const db = createDb(env.DB);
  const [[workspace], routed] = await Promise.all([
    db
      .select({
        id: schema.workspace.id,
        retrySettings: schema.workspace.retrySettings,
        skipUnhealthy: schema.workspace.skipUnhealthyRunners,
      })
      .from(schema.workspace)
      .where(eq(schema.workspace.installationId, installationId))
      .limit(1),
    routedRun(db, repository.id, run.id, run.runAttempt),
  ]);
  if (!workspace || !routed) return;
  const ids = { repo: repository.fullName, runId: run.id, runAttempt: run.runAttempt };

  // Retries can be on for the repo even when the workspace leaves them off, so read its file.
  const token = await appInstallationToken(env, installationId);
  const config = await loadRepoConfig(token, repository.fullName);
  const settings = effectiveSettings(
    readRetrySettings(workspace.retrySettings),
    config.kind === "config" ? config.retry : null,
  );
  // A re-run that reused an earlier attempt's relay: its jobs skipped the pick.
  const bypassed = routed.relay.runAttempt < run.runAttempt && workspace.skipUnhealthy !== false;
  // A relay that routed several jobs is only re-run to move a job off a runner the Router skips.
  const enabled = settings.enabled && !routed.batch;
  const [first] = routed.legs;
  if (!enabled && !bypassed) return;

  const listed = await attemptJobs(token, repository.fullName, run.id, run.runAttempt);
  const failed = await failedRoutedJobs(db, listed, run.runAttempt, routed.legs);
  const read = await annotationsOf(token, repository.fullName, failed);
  // A takeover ended these, and they name the relay's label themselves: the relay didn't send them
  // there, so its re-run wouldn't run them again.
  const direct = read.map((messages) => messages !== null && endedDirectJob(messages));
  const jobs = failed.filter((_, index) => !direct[index]);
  const annotations = read.filter((_, index) => !direct[index]);
  let skipped: Found = null;
  if (bypassed)
    skipped = await rerunOffSkippedRunner(env, workspace.id, repository.id, jobs, annotations);
  const found =
    skipped ??
    (enabled
      ? await decideWithAi(
          env,
          db,
          token,
          workspace.id,
          repository.fullName,
          jobs,
          await findRunnerFailure(db, workspace.id, jobs, annotations),
          ids,
        )
      : null);
  if (!found) return;
  // A full disk fails the retry too if it goes back to the same machine, and so does a runner
  // the Router skips. A job no runner took waits there again, as in ProviderTakeover.rerun.
  const stranded = strandedReason(annotations[jobs.indexOf(found.job)] ?? []);
  const leaves =
    skipped || found.kind === "disk_full" || (stranded !== null && runnerAtFault(stranded));
  const runner = leaves ? "other" : settings.runner;
  const max = enabled ? settings.max : SKIPPED_RUNNER_MAX;
  // The pick that sent the job where it failed: in a relay that routed several jobs, its own.
  const leg = found.job.leg ?? first;
  if (!(await underCaps(db, workspace.id, repository.id, run.id, max))) {
    log.info("retry.cap_reached", "retry skipped: cap reached", ids);
    return;
  }

  await requestRetry(db, workspace.id, message, {
    job: found.job,
    kind: found.kind,
    relayJobId: routed.relay.id,
    runner,
    failedStep: leg.step,
    label: leg.label,
    rerun: () => rerunEarlierJob(token, repository.fullName, run.runAttempt, routed.relay, listed),
  });
}

/** A job to re-run, as the attempt that ran it listed it. */
export type EarlierJob = Pick<AttemptJob, "id" | "name"> & {
  runAttempt: number;
  runnerName: string | null;
};

/**
 * Re-runs a job that the run's current attempt (`runAttempt`) or an earlier one ran. GitHub refuses
 * a job id of an earlier attempt, and lists a job a re-run left alone again under a new id, with the
 * runner it had. Several jobs can share a name, so without one clear match the earlier id goes to
 * GitHub, which refuses it, rather than another job's. `listed`: the current attempt's jobs.
 */
export async function rerunEarlierJob(
  token: string,
  repo: string,
  runAttempt: number,
  job: EarlierJob,
  listed: AttemptJob[],
): Promise<string | null> {
  if (job.runAttempt === runAttempt) return rerunJob(token, repo, job.id);
  const named = listed.filter((each) => each.name === job.name);
  const same = named.filter((each) => (each.runner_name || null) === job.runnerName);
  const [current, ...others] = named.length > 1 ? same : named;
  return rerunJob(token, repo, current && others.length === 0 ? current.id : job.id);
}

/** A relay by its job id, or null when it isn't stored. */
export async function relayJob(db: Db, id: number): Promise<EarlierJob | null> {
  const { workflowJob } = schema;
  const [relay] = await db
    .select({
      id: workflowJob.id,
      name: workflowJob.name,
      runAttempt: workflowJob.runAttempt,
      runnerName: workflowJob.runnerName,
    })
    .from(workflowJob)
    .where(eq(workflowJob.id, id))
    .limit(1);
  return relay ?? null;
}

/** A retry to ask GitHub for: the job that failed, where it ran, and the relay to pick again. */
interface RetryRequest {
  job: Pick<FailedJob, "id" | "name" | "machineId">;
  kind: RetryKind;
  relayJobId: number;
  runner: RetryRunner;
  failedStep: string | null;
  // The label the job failed on.
  label: string;
  // Asks GitHub, and answers its message when it refused.
  rerun: () => Promise<string | null>;
}

/**
 * Records a retry of a finished run and asks GitHub for it. The record comes first, so a
 * redelivered webhook never retries twice.
 */
export async function requestRetry(
  db: Db,
  workspaceId: string,
  { run, repository }: WorkflowRunMessage,
  { job, kind, relayJobId, runner, failedStep, label, rerun }: RetryRequest,
): Promise<void> {
  // A retry's own attempt is credited to the App: keep the starter of the attempt it retried.
  const triggeredBy =
    (await retryOf(db, repository.id, run.id, run.runAttempt))?.triggeredBy ?? run.triggeredBy;
  const [record] = await db
    .insert(table)
    .values({
      workspaceId,
      repositoryId: repository.id,
      runId: run.id,
      runAttempt: run.runAttempt,
      jobId: job.id,
      relayJobId,
      kind,
      runner,
      failedStep,
      failedMachineId: job.machineId,
      triggeredById: triggeredBy?.id ?? null,
      triggeredByLogin: triggeredBy?.login ?? null,
      status: "pending",
    })
    .onConflictDoNothing()
    .returning({ id: table.id });
  // Another delivery of this webhook already handled the attempt.
  if (!record) return;

  let error: string | null;
  try {
    error = await rerun();
  } catch (caught) {
    error = errorMessage(caught);
  }
  await db
    .update(table)
    .set({ status: error ? "failed" : "requested", error })
    .where(eq(table.id, record.id));
  log.info("retry.requested", error ? "retry refused" : "retry requested", {
    repo: repository.fullName,
    runId: run.id,
    runAttempt: run.runAttempt,
    workspaceId,
    jobId: job.id,
    kind,
    runner,
    result: error ? "refused" : "requested",
    error: error ?? undefined,
  });
  if (error) return;
  await recordEvent(db, {
    workspaceId,
    type: "job.retried",
    data: {
      repository: repository.fullName,
      runId: run.id,
      runAttempt: run.runAttempt,
      workflow: run.workflowName,
      job: job.name,
      kind,
      runner,
      failedOn: await failedOn(db, job.machineId, label),
    },
  });
}

/**
 * The run's relays and decisions, of every attempt at or before `runAttempt`. The relays are its pick
 * jobs without the native checks, which route nothing and never have a decision.
 */
async function runPicks(db: Db, repositoryId: number, runId: number, runAttempt: number) {
  const [picks, checks, decisions] = await Promise.all([
    db
      .select({
        id: schema.workflowJob.id,
        runAttempt: schema.workflowJob.runAttempt,
        conclusion: schema.workflowJob.conclusion,
        name: schema.workflowJob.name,
        runnerName: schema.workflowJob.runnerName,
      })
      .from(schema.workflowJob)
      .where(
        and(
          eq(schema.workflowJob.repositoryId, repositoryId),
          eq(schema.workflowJob.runId, runId),
          eq(schema.workflowJob.kind, "pick"),
          lte(schema.workflowJob.runAttempt, runAttempt),
        ),
      ),
    nativeCheckJobs(db, repositoryId, runId),
    db
      .select({
        step: schema.routeDecision.step,
        runner: schema.routeDecision.runner,
        runAttempt: schema.routeDecision.runAttempt,
        pickJobId: schema.routeDecision.pickJobId,
        // The relay it was for (relayNameOf). Null when that wasn't kept.
        relay: schema.routeDecisionRelay.job,
      })
      .from(schema.routeDecision)
      .leftJoin(
        schema.routeDecisionRelay,
        eq(schema.routeDecisionRelay.decisionId, schema.routeDecision.id),
      )
      .where(
        and(
          eq(schema.routeDecision.repositoryId, repositoryId),
          eq(schema.routeDecision.runId, runId),
          lte(schema.routeDecision.runAttempt, runAttempt),
        ),
      )
      .orderBy(schema.routeDecision.id),
  ]);
  const checkIds = new Set(checks.map((check) => check.id));
  return { relays: picks.filter((job) => !checkIds.has(job.id)), decisions };
}

/**
 * The newest attempt's relays and decisions: "Re-run failed jobs" reuses an earlier attempt's
 * relays.
 */
function newestPicks({ relays, decisions }: Picks): Picks {
  const newest = Math.max(...relays.map((job) => job.runAttempt));
  return {
    relays: relays.filter((job) => job.runAttempt === newest),
    decisions: decisions.filter((pick) => pick.runAttempt === newest),
  };
}

// A relay that routes several jobs (`jobs`, src/routing/relay-batch.ts) records one decision per
// job, named `<job id>:<job name>` (pick-runner.ts). Re-running it re-runs every job it routed, so
// its jobs are only re-run off a runner the Router skips, after "Re-run failed jobs" sent one back.
export const isBatchPick = (pick: { pickJobId: string | null }) => !!pick.pickJobId?.includes(":");

type Picks = Awaited<ReturnType<typeof runPicks>>;

/** Where a pick sent a job: its runner order step and label. */
interface Leg {
  step: string | null;
  label: string;
}

/** A relay to re-run, and where its pick sent each job: one leg, or one per job of a batch. */
interface RoutedRun {
  relay: Picks["relays"][number];
  legs: [Leg, ...Leg[]];
  batch: boolean;
}

// A run with one relay: that relay, when it routed one job. A second decision in the attempt means
// it routed several.
function singleRelay({ relays, decisions }: Picks): RoutedRun | null {
  const [decision] = decisions;
  if (relays.length !== 1 || decisions.length !== 1 || !decision?.runner) return null;
  return {
    relay: relays[0]!,
    legs: [{ step: decision.step, label: decision.runner }],
    batch: false,
  };
}

// A run with one relay that routed several jobs, when `runAttempt` reused it ("Re-run failed
// jobs"): that relay, with where it sent each job.
function reusedBatch({ relays, decisions }: Picks, runAttempt: number): RoutedRun | null {
  const [relay] = relays;
  if (relays.length !== 1 || relay!.runAttempt >= runAttempt || !decisions.every(isBatchPick))
    return null;
  const [first, ...rest] = decisions.flatMap((pick) =>
    pick.runner ? [{ step: pick.step, label: pick.runner }] : [],
  );
  return first ? { relay: relay!, legs: [first, ...rest], batch: true } : null;
}

/**
 * The relay job to re-run and where its pick sent the run's jobs. Null when there's nothing to
 * retry: no pick, more than one (each would need its own retry), or one that routed several jobs
 * in this same attempt.
 */
async function routedRun(db: Db, repositoryId: number, runId: number, runAttempt: number) {
  const picks = newestPicks(await runPicks(db, repositoryId, runId, runAttempt));
  return singleRelay(picks) ?? reusedBatch(picks, runAttempt);
}

/** What a job's own message says of the relay that sent it, once one of our runners claimed it. */
export interface Sender {
  // The job's name as GitHub lists it: `ci / test` in a workflow that job `ci` calls.
  job: string;
  // The jobs it needs that answered its label, by their ids in its workflow.
  needs: string[];
  // Its message shows it names the label itself: nothing it was given holds the label. False when
  // the message doesn't say.
  direct: boolean;
}

/** The Sender of a claimed job, from its message's `needs` context. */
export function senderOf(contextData: unknown, job: string, label: string): Sender {
  const answered = (need: unknown) =>
    [...(dictionary(dictionary(need)?.get("outputs"))?.values() ?? [])].some(
      (output) => String(scalar(output)).toLowerCase() === label.toLowerCase(),
    );
  const needs = [...(context(contextData, "needs") ?? [])];
  return {
    job,
    needs: needs.flatMap(([id, need]) => (answered(need) ? [id] : [])),
    direct: namesLabel(contextData, job, label),
  };
}

// A dictionary of a message, or null when it's missing or unreadable. GitHub leaves `d` out of an
// empty one.
const entriesOf = (value: unknown) =>
  isRecord(value) && value.t === 2 && value.d === undefined
    ? new Map<string, unknown>()
    : dictionary(value);

// Whether a claimed job's message shows that no relay gave it its label. A job reads a relay's answer
// from the outputs of the jobs it needs, on its own or inside JSON (`runners`). In a called workflow
// it only sees that workflow's needs, and the caller passes the answer as an input. So a missing
// context says nothing, and neither does an input with the label, which could be the relay's answer.
function namesLabel(contextData: unknown, job: string, label: string) {
  if (!isRecord(contextData)) return false;
  const holds = (value: unknown) =>
    JSON.stringify(value).toLowerCase().includes(label.toLowerCase());
  const needs = entriesOf(contextData.needs);
  if (!needs) return false;
  for (const need of needs.values()) {
    const outputs = entriesOf(entriesOf(need)?.get("outputs"));
    if (!outputs || holds([...outputs.values()])) return false;
  }
  const inputs = entriesOf(contextData.inputs);
  if (inputs) return !holds([...inputs.values()]);
  return !callerOf(job);
}

// The caller of a called workflow's job, from the name GitHub lists: `ci / ` of `ci / test (a / b)`.
const callerOf = (job: string) => /^.* \/ /.exec(job.replace(/ \([^()]*\)$/, ""))?.[0] ?? "";

// Whether a relay (relayNameOf) is the job the sender needs. GitHub shows a job that needs it under
// the same caller, and a relay in a matrix or a workflow of its own with more after its id. A relay
// can have a name that hides its id, so when the sender needs several, none can be ruled out.
function sentBy(relay: string, { job, needs }: Sender) {
  if (needs.length !== 1) return false;
  const name = callerOf(job) + needs[0]!;
  return relay === name || [" / ", " ("].some((more) => relay.startsWith(name + more));
}

/**
 * The relay that sent a job to `label` in a run with several: the only one whose newest pick
 * answered it. Each relay is followed by its name, since re-running one leaves the others' picks in
 * an earlier attempt. When two relays sent jobs there, `sender` tells them apart. Null when it doesn't,
 * or the relay that did routed several jobs (`jobs`), whose re-run would re-run all of them.
 */
function relayByName({ relays, decisions }: Picks, label: string, sender?: Sender) {
  // A relay that answered without its pick being kept could be the one that sent the job.
  const last = new Map<string, Picks["relays"][number]>();
  for (const job of relays)
    if (job.runAttempt >= (last.get(job.name)?.runAttempt ?? 0)) last.set(job.name, job);
  const kept = (job: Picks["relays"][number]) =>
    decisions.some(
      (pick) => pick.runAttempt === job.runAttempt && pick.relay === relayNameOf(job.name, null),
    );
  if ([...last.values()].some((job) => job.conclusion === "success" && !kept(job))) return null;
  // Oldest first, so a relay's newest attempt is the one left.
  const newest = new Map(decisions.map((pick) => [pick.relay, pick.runAttempt]));
  const sent = decisions.filter(
    (pick) =>
      pick.runAttempt === newest.get(pick.relay) &&
      pick.runner?.toLowerCase() === label.toLowerCase(),
  );
  const [pick, ...rest] =
    sent.length > 1 && sender ? sent.filter(({ relay }) => sentBy(relay!, sender)) : sent;
  if (!pick || rest.length > 0 || isBatchPick(pick)) return null;
  const [relay, ...others] = relays.filter(
    (job) => job.runAttempt === pick.runAttempt && relayNameOf(job.name, null) === pick.relay,
  );
  return relay && others.length === 0 ? relay : null;
}

/**
 * The relay whose pick sent a job to `label`, for a run whose job a provider missed
 * (ProviderTakeover). A run with one relay is routedRun's, and one with several goes by the relays'
 * names (relayByName). Without the names, there's still one to re-run when only one of the attempt's
 * relays answered with a runner and its pick sent jobs to `label`: the others failed, so nothing
 * else could have routed the job. A relay that routed several jobs (`jobs`) is re-run only in an
 * attempt that reused it ("Re-run failed jobs"), since its re-run re-runs all of them. `sender` tells
 * apart relays that sent jobs to the same label. Null when that can't be told, or when `sender` says
 * the job names the label itself.
 */
export async function missedRelay(
  db: Db,
  repositoryId: number,
  runId: number,
  runAttempt: number,
  label: string,
  sender?: Sender,
): Promise<EarlierJob | null> {
  if (sender?.direct) return null;
  const all = await runPicks(db, repositoryId, runId, runAttempt);
  const several = new Set(all.relays.map((job) => job.name)).size > 1;
  if (several && all.decisions.every((pick) => pick.relay !== null))
    return relayByName(all, label, sender);
  const picks = newestPicks(all);
  const single = singleRelay(picks);
  // A job can also name a runner's label itself, in a run whose relay sent another job elsewhere.
  if (single)
    return single.legs[0].label.toLowerCase() === label.toLowerCase() ? single.relay : null;
  const batch = reusedBatch(picks, runAttempt);
  if (batch) return batch.legs.some((leg) => leg.label === label) ? batch.relay : null;
  const answered = picks.relays.filter((job) => job.conclusion === "success");
  const routed = picks.decisions.filter((pick) => pick.runner !== null);
  if (answered.length !== 1 || routed.length !== 1 || routed[0]!.runner !== label) return null;
  if (picks.decisions.some(isBatchPick)) return null;
  return answered[0]!;
}

/**
 * The attempt's failed jobs that the pick placed, as GitHub lists them: the run's `completed` webhook
 * can be handled before the failed job's own, so the jobs table may not have it yet. A job on a
 * machine's route carries its `rr-` label; the machine comes from the jobs table, which has it
 * since the job started.
 */
async function failedRoutedJobs(
  db: Db,
  listed: AttemptJob[],
  runAttempt: number,
  legs: Leg[],
): Promise<FailedJob[]> {
  const legOf = (labels: string[]) => legs.find((leg) => labels.includes(leg.label));
  const failed = listed.filter(
    (job) =>
      job.run_attempt === runAttempt &&
      job.conclusion === "failure" &&
      (legOf(job.labels) !== undefined || routeIdFromLabels(job.labels) !== null),
  );
  if (failed.length === 0) return [];
  const labels = new Map(failed.map((job) => [job.id, routingLabelFromLabels(job.labels)]));
  const addedLabels = [...new Set([...labels.values()].filter((label) => label !== null))];
  const [machines, added] = await Promise.all([
    db
      .select({ id: schema.workflowJob.id, machineId: schema.workflowJob.machineId })
      .from(schema.workflowJob)
      .where(
        inArray(
          schema.workflowJob.id,
          failed.map((job) => job.id),
        ),
      ),
    // A job a re-run sent straight to an added runner never claimed a route, so the jobs table
    // has no machine for it: the runner's label names it.
    addedLabels.length > 0
      ? db
          .select({ id: schema.machine.id, label: schema.machine.routingLabel })
          .from(schema.machine)
          .where(inArray(schema.machine.routingLabel, addedLabels))
      : [],
  ]);
  const date = (at: string | null) => (at ? new Date(at) : null);
  return failed.map((job) => {
    const label = labels.get(job.id);
    const leg = legOf(job.labels);
    return {
      id: job.id,
      name: job.name,
      ranSteps: ranSteps(job.steps),
      failedStep: failedStep(job.steps),
      machineId:
        machines.find((row) => row.id === job.id)?.machineId ??
        added.find((row) => row.label === label)?.id ??
        null,
      ...(label ? { added: true } : {}),
      ...(leg ? { leg } : {}),
      startedAt: date(job.started_at),
      completedAt: date(job.completed_at),
    };
  });
}

// GitHub's annotations on each job, asked for all at once; null where GitHub didn't answer.
function annotationsOf(token: string, repo: string, jobs: FailedJob[]) {
  return Promise.all(
    jobs.map((job) =>
      jobAnnotations(token, repo, job.id).catch((error: unknown) => {
        log.warn("retry.annotations_unavailable", "job annotations unavailable", {
          jobId: job.id,
          error,
        });
        return null;
      }),
    ),
  );
}

// The first job a re-run sent straight back to a runner that failed it in setup and that the
// Router now skips: an added runner, or a hosted provider's runner type. A full disk trips an added
// runner on that one job, so it counts even if the Router hasn't heard of the job yet (the job's
// own webhook can come after the run's).
async function rerunOffSkippedRunner(
  env: Env,
  workspaceId: string,
  repositoryId: number,
  jobs: FailedJob[],
  annotations: (string[] | null)[],
): Promise<Found> {
  const added = jobs.filter((job) => job.added && job.machineId);
  const full = added.find((job) => diskFull(annotations[jobs.indexOf(job)] ?? []));
  if (full) return { job: full, kind: "disk_full" };
  const addedSetup = added.filter((job) => job.ranSteps === false);
  const hosted = jobs.flatMap((job) => {
    const key =
      job.ranSteps === false && !job.machineId && job.leg && hostedProviderOf(job.leg.label);
    return key ? [{ job, key, label: job.leg!.label }] : [];
  });
  if (addedSetup.length === 0 && hosted.length === 0) return null;
  const router = env.ROUTER.getByName(workspaceId);
  const [unhealthy, skips] = await Promise.all([
    addedSetup.length > 0 ? router.unhealthyMachines() : ({} as Record<string, unknown>),
    Promise.all(hosted.map(({ key, label }) => router.skipsProvider(key, label, repositoryId))),
  ]);
  const skipped =
    addedSetup.find((job) => unhealthy[job.machineId!]) ??
    hosted.find((_, index) => skips[index])?.job;
  return skipped ? { job: skipped, kind: "runner_start" } : null;
}

// The first job whose runner failed it. A full disk comes first, since its retry must leave the
// machine (it fails jobs in any step), then what RelayRunner knows, then GitHub's other annotations.
async function findRunnerFailure(
  db: Db,
  workspaceId: string,
  jobs: FailedJob[],
  annotations: (string[] | null)[],
) {
  // The disconnects of every machine the failed jobs ran on, from the first one's start.
  const machineIds = [...new Set(jobs.flatMap((job) => (job.machineId ? [job.machineId] : [])))];
  const starts = jobs.flatMap((job) => (job.machineId && job.startedAt ? [job.startedAt] : []));
  const disconnects =
    starts.length > 0
      ? await db
          .select({
            machineId: schema.activityEvent.machineId,
            at: schema.activityEvent.occurredAt,
          })
          .from(schema.activityEvent)
          .where(
            and(
              eq(schema.activityEvent.workspaceId, workspaceId),
              eq(schema.activityEvent.type, "machine.disconnected"),
              gte(schema.activityEvent.occurredAt, new Date(Math.min(...starts.map(Number)))),
              inArray(schema.activityEvent.machineId, machineIds),
            ),
          )
      : [];
  const full = annotations.findIndex((messages) => messages && diskFull(messages));
  if (full !== -1) return { job: jobs[full]!, kind: "disk_full" as const };
  for (const job of jobs) {
    const at = disconnects.flatMap((row) => (row.machineId === job.machineId ? [row.at] : []));
    const kind = classifyFailure(job, at);
    if (kind) return { job, kind };
  }
  // The first in order wins. A job ended because no machine could take it
  // (src/routing/stranded-jobs.ts) never started, like a runner that failed setup.
  const kinds = annotations.map((messages): RetryKind | null => {
    if (!messages) return null;
    if (strandedReason(messages)) return "runner_start";
    return lostRunner(messages) ? "runner_lost" : null;
  });
  const index = kinds.findIndex(Boolean);
  return index === -1 ? null : { job: jobs[index]!, kind: kinds[index]! };
}

type Found = { job: FailedJob; kind: RetryKind } | null;

/**
 * With the retry_decision AI feature on, the model's re-run verdict (src/ai/failure-cause.ts) has
 * a say. A runner that never started its job is still retried unless the model is sure a re-run
 * fails, since a bad action ref also fails in "Set up job". With no runner failure, the first job
 * the model is sure a re-run passes is retried as flaky. Off or unsure, the rules decide alone.
 * Each answer is logged.
 */
async function decideWithAi(
  env: Env,
  db: Db,
  token: string,
  workspaceId: string,
  repo: string,
  jobs: FailedJob[],
  found: Found,
  ids: object,
): Promise<Found> {
  if (found && found.kind !== "runner_start") return found;
  if (!(await aiAccess(db, workspaceId, "retry_decision"))) return found;
  const asked = found
    ? [found.job]
    : jobs.filter((job) => job.ranSteps !== false).slice(0, AI_JOBS);
  for (const job of asked) {
    const cause = await failureCauseOf(env, workspaceId, {
      name: job.name,
      failedStep: job.failedStep,
      runnerFailed: job.ranSteps === false,
      ...(await failureDetails(token, repo, job.id)),
    });
    const retry = found ? cause?.rerun !== "fails" : cause?.rerun === "passes";
    log.info("retry.decision", "retry decision", {
      ...ids,
      jobId: job.id,
      rule: found?.kind ?? null,
      cause,
      retry,
    });
    if (found) return retry ? found : null;
    if (retry) return { job, kind: "flaky" };
  }
  return null;
}

/** Whether a run is under its `max` retries and the workspace under its daily cap. */
export async function underCaps(
  db: Db,
  workspaceId: string,
  repositoryId: number,
  runId: number,
  max: number,
) {
  const [[perRun], [perDay]] = await Promise.all([
    db
      .select({ n: count() })
      .from(table)
      .where(and(eq(table.repositoryId, repositoryId), eq(table.runId, runId))),
    db
      .select({ n: count() })
      .from(table)
      .where(
        and(
          eq(table.workspaceId, workspaceId),
          gte(table.createdAt, new Date(Date.now() - DAY_MS)),
        ),
      ),
  ]);
  return (perRun?.n ?? 0) < max && (perDay?.n ?? 0) < DAILY_RETRY_CAP;
}

// The machine's name, or the label the job failed on.
async function failedOn(db: Db, machineId: string | null, label: string) {
  if (!machineId) return label;
  const [machine] = await db
    .select({ name: schema.machine.name })
    .from(schema.machine)
    .where(eq(schema.machine.id, machineId))
    .limit(1);
  return machine?.name ?? null;
}

/** What a retry's pick needs: where the retry goes, where it failed, and who started it. */
export interface RetryPick {
  kind: RetryKind;
  runner: RetryRunner;
  failedStep: string | null;
  failedMachineId: string | null;
  triggeredBy: GithubActor | null;
}

/**
 * The retry that started `runAttempt`, when RelayRunner asked GitHub for it: the record of the
 * attempt before. Null for any other attempt.
 */
export async function retryOf(
  db: Db,
  repositoryId: number,
  runId: number,
  runAttempt: number,
): Promise<RetryPick | null> {
  if (runAttempt <= 1) return null;
  const [row] = await db
    .select()
    .from(table)
    .where(
      and(
        eq(table.repositoryId, repositoryId),
        eq(table.runId, runId),
        eq(table.runAttempt, runAttempt - 1),
        eq(table.status, "requested"),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    kind: row.kind as RetryKind,
    runner: row.runner,
    failedStep: row.failedStep,
    failedMachineId: row.failedMachineId,
    triggeredBy: actor(row.triggeredById, row.triggeredByLogin),
  };
}
