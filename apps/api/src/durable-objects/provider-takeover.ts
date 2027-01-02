import { recordEvent } from "../ingest/activity-log.ts";
import { Recent } from "../recent.ts";
import { AppObject } from "./app-object.ts";
import { and, eq, inArray } from "drizzle-orm";
import { type HostedProviderId } from "@relayrunner/providers";
import {
  isSandboxProvider,
  sandboxOfLabels,
  type SandboxProviderId,
} from "@relayrunner/providers/sandbox";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import {
  type AttemptJob,
  attemptJobs,
  currentRunAttempt,
  rerunFailedJobs,
  runAttemptStatus,
  runAttemptTriggeringActor,
  workflowJobRunner,
} from "../github/actions-api.ts";
import { GitHubRateLimitError } from "../github/github-api.ts";
import { workspaceInstallationToken } from "../github/workspace-token.ts";
import { deleteRunner } from "../github/runners-api.ts";
import { installationRunnerScope } from "../github/installations.ts";
import {
  isOtherTakeoverRunner,
  isTakeoverRunner,
  sameJobName,
  takeoverJobId,
  takeoverRunnerName,
} from "../routing/labels.ts";
import {
  MAX_TAKEOVER_ATTEMPT,
  MAX_TAKEOVER_TRIES,
  RERUN_GIVE_UP_MS,
  RERUN_POLL_MS,
  sandboxFailedMessage,
  SLOW_CHECK_MS,
  SLOW_START_MS,
  TAKEOVER_AFTER_MS,
  TAKEOVER_WAIT_MS,
  takenByMistakeMessage,
  type TakeoverCause,
  takenDirectMessage,
  takeoverMessage,
  takeoverName,
} from "../routing/provider-takeover.ts";
import { namedLabelItself } from "../routing/direct-jobs.ts";
import { mintRepoFirst } from "../routing/repo-runner.ts";
import { hasOtherRunner } from "../routing/route-decisions.ts";
import {
  type EarlierJob,
  missedRelay,
  relayJob,
  rerunEarlierJob,
  retryOf,
  type Sender,
  senderOf,
} from "../routing/retries.ts";
import { isStrandedRunner, runnerAtFault, type StrandedReason } from "../routing/stranded-jobs.ts";
import { jobContext } from "../routing/routing.ts";
import {
  type ClaimedJob,
  decodeJitConfig,
  latestRunnerVersion,
  RunnerClient,
  waitForJob,
} from "../routing/runner-protocol.ts";
import { traced } from "../tracing.ts";
import { isTransient } from "../transient.ts";
import { log } from "../log.ts";
import {
  MAX_RATE_LIMIT_HOLDS,
  rateLimitHoldDelayMs,
  rateLimitWaitMs,
} from "../github/rate-limit-wait.ts";

export interface TakeoverWork {
  jobId: number;
  jobName: string;
  workflow: string | null;
  installationId: number;
  workspaceId: string;
  repo: string;
  repositoryId: number;
  runId: number;
  runAttempt: number;
  // "machine" only with `moved`, which never ends a job itself.
  key: HostedProviderId | SandboxProviderId | "machine";
  label: string;
  // When GitHub queued the job (epoch ms).
  queuedAt: number;
  // A sandbox provider couldn't start the job's sandbox (src/durable-objects/sandbox-runner.ts):
  // why. The job is ended right away and its relay re-run, without waiting for a slow start.
  failed?: string;
  // The relay named this provider (balanceTestProvider), so re-running it would only ask the same one
  // again: the job stays failed with the reason.
  only?: true;
  // Another takeover's runner ended this job by mistake, and it has no takeover of its own (its
  // job names the provider's label itself, with no relay): once its run finishes, it's re-run.
  mistaken?: true;
  // With `mistaken`, the relay that sent the job, when its own message told it (senderOf). Nothing
  // else may be able to once the job has ended.
  relayId?: number;
  // With `mistaken`, the job's own message said it names its label itself (Sender.direct).
  direct?: true;
  // A StrandedJob is ending this job, which no runner took: once its run finishes, its relay is
  // re-run if it did. `machineId`: the machine that didn't start it, when one had it. `relayId`: the
  // relay, which only the claimed job's own message may tell (senderOf).
  moved?: { reason: StrandedReason; machineId: string | null; relayId?: number };
}

type Phase = "takeover" | "rerun";

type GroupResult =
  | { requestedBy: number }
  | { current: number }
  | { waitMs: number }
  | { error: string };

// A check that fails (GitHub slow or down for a moment) is tried again this many times, RETRY_MS
// apart, before the job is left as it is.
const MAX_FAILURES = 3;
const RETRY_MS = 30_000;
const MAX_ATTEMPT_POLLS = 3;
const alreadyRunning = (error: string) =>
  /^403: (?:This workflow|The workflow run) is already running\.?$/i.test(error);

// One per routed job on a hosted provider's label (src/routing/provider-takeover.ts), addressed by
// takeoverName. A minute after the job queued it asks GitHub whether a runner took it. If one did,
// the provider can see the repo. If not, and the provider ran a job of the repo lately, it asks
// again every minute up to SLOW_START_MS, unless the provider has run nothing there since a miss and
// the job has another runner to go to (movesEarly). Past that, a job in line on a full provider may
// stay there (Router.staysInLine), checked again every SLOW_START_MS. Otherwise it acts as a one-job
// runner on the job's label, claims the job and fails it with the reason, tells the Router the
// provider missed the repo, and once the run finishes re-runs its relay so the pick goes elsewhere.
export class ProviderTakeover extends AppObject {
  // Idempotent: a job is only watched once. True when this call started it. A routed job's own
  // takeover replaces one started for it as a mistake, since it re-runs the relay instead. Told of
  // a mistake after it started, it goes straight to the re-run: it may have stopped checking by
  // then, when its own runner was offered another job in turn.
  async start(work: TakeoverWork): Promise<boolean> {
    const watched = await this.ctx.storage.get<TakeoverWork>("work");
    if (work.relayId !== undefined) await this.ctx.storage.put("relay", work.relayId);
    if (work.direct) await this.ctx.storage.put("direct", true);
    if (watched && (work.mistaken || !watched.mistaken)) {
      const told = work.mistaken && !watched.mistaken;
      if (told && (await this.ctx.storage.get<Phase>("phase")) === "takeover") {
        await this.ctx.storage.put({ failures: 0, endedByAnother: true });
        await this.toRerun(watched);
      }
      return false;
    }
    if (work.mistaken || work.moved) {
      await this.ctx.storage.put({ work, phase: "rerun" satisfies Phase });
      await this.ctx.storage.setAlarm(Date.now() + RERUN_POLL_MS);
      return true;
    }
    await this.ctx.storage.put({ work, phase: "takeover" satisfies Phase });
    await this.ctx.storage.setAlarm(
      work.failed ? Date.now() : Math.max(Date.now(), work.queuedAt + TAKEOVER_AFTER_MS),
    );
    return true;
  }

  /** Whether this takeover learned that its job names its label itself, with no relay. */
  async isDirect(): Promise<boolean> {
    return (await this.ctx.storage.get<boolean>("direct")) ?? false;
  }

  // isDirect, or what's stored of the run says so (namedLabelItself). Kept, since a job stays one.
  private async knownDirect(work: TakeoverWork): Promise<boolean> {
    if (await this.isDirect()) return true;
    if (!(await namedLabelItself(this.env, work))) return false;
    await this.ctx.storage.put("direct", true);
    return true;
  }

  async alarm() {
    const work = await this.ctx.storage.get<TakeoverWork>("work");
    const phase = await this.ctx.storage.get<Phase>("phase");
    if (!work || !phase) return;
    const ids = {
      workspaceId: work.workspaceId,
      jobId: work.jobId,
      repo: work.repo,
      runId: work.runId,
      runAttempt: work.runAttempt,
      provider: work.key,
    };
    let result: string;
    try {
      result = await traced(
        `takeover.${phase}`,
        { "github.job_id": work.jobId, "github.repository": work.repo },
        () => (phase === "takeover" ? this.takeover(work) : this.rerun(work)),
      );
      await this.ctx.storage.put("failures", 0);
    } catch (error) {
      // GitHub refuses every call until its limit resets, so the 30 s retry is refused too and
      // spends one of the phase's tries. Wait out the reset instead.
      const wait = rateLimitWaitMs(error);
      const holds = (await this.ctx.storage.get<number>("rateLimitHolds")) ?? 0;
      if (wait !== null && holds < MAX_RATE_LIMIT_HOLDS) {
        result = "held";
        await this.ctx.storage.put("rateLimitHolds", holds + 1);
        await this.ctx.storage.setAlarm(Date.now() + rateLimitHoldDelayMs(wait));
        log.warn("takeover.rate_limited", "takeover held while GitHub's API limit resets", {
          phase,
          ...ids,
          holds: holds + 1,
          waitMs: wait,
        });
      } else {
        const failures = ((await this.ctx.storage.get<number>("failures")) ?? 0) + 1;
        if (failures < MAX_FAILURES) {
          result = "retrying";
          await this.ctx.storage.put("failures", failures);
          await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
          log.warn("takeover.retrying", "takeover check failed; trying again", {
            phase,
            ...ids,
            failures,
            error: errorMessage(error),
          });
        } else {
          result = "error";
          log.error("takeover.failed", "takeover failed", { phase, ...ids, error });
        }
      }
    }
    log.info("takeover.checked", "takeover checked", { phase, ...ids, result });
  }

  private async takeover(work: TakeoverWork) {
    // "Skip runners that stop picking up jobs" off: the workspace wants its jobs to wait.
    const [workspace] = await createDb(this.env.DB)
      .select({ skip: schema.workspace.skipUnhealthyRunners })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, work.workspaceId))
      .limit(1);
    if (workspace?.skip === false) return "off";
    const token = await workspaceInstallationToken(this.env, work.workspaceId, work.installationId);
    const router = this.env.ROUTER.getByName(work.workspaceId);
    const job = await workflowJobRunner(token, work.repo, work.jobId);
    if (job?.status !== "queued") {
      // Another job's takeover runner was offered this one and ended it: re-run the relay, but
      // the provider didn't miss it.
      if (job?.runnerName && isTakeoverRunner(job.runnerName)) {
        if (isOtherTakeoverRunner(job.runnerName, work.jobId))
          await this.ctx.storage.put("endedByAnother", true);
        return this.toRerun(work);
      }
      // A runner took it, so the provider can see the repo. One cancelled while queued says
      // nothing either way.
      // A machine leased through the balance says nothing about the provider's own GitHub App.
      if (job?.runnerName && !isSandboxProvider(work.key) && !sandboxOfLabels([work.label]))
        await router.providerPicked(work.key as HostedProviderId, work.repositoryId, work.queuedAt);
      return job ? "picked_up" : "gone";
    }
    const learned = () => this.ctx.storage.put("direct", true);
    if (work.failed) {
      // Nothing will run it, so it's ended even when it names the label itself.
      const direct = await this.knownDirect(work);
      const relay = direct ? null : await relayToRerun(this.env, work);
      const ended = await endJob(this.env, token, work, "unseen", { relay, direct, learned });
      return typeof ended === "string" ? ended : this.toRerun(work, ended.relay);
    }
    // Only hosted providers get here: a sandbox provider's job is only taken over once it failed.
    const key = work.key as HostedProviderId;
    // A provider that ran a job of this repo lately can see it: give it longer to start.
    const waited = Date.now() - work.queuedAt;
    const slow = await router.providerSeen(key, work.repositoryId, work.installationId);
    const early = slow && waited < SLOW_START_MS && (await this.movesEarly(router, key, work));
    if (slow && !early && waited < SLOW_START_MS) {
      await this.ctx.storage.setAlarm(
        Math.min(Date.now() + SLOW_CHECK_MS, work.queuedAt + SLOW_START_MS),
      );
      return "slow_start";
    }
    // No relay sent it here, so it isn't ours to end.
    if (await this.knownDirect(work)) return "not_routed";
    const relay = await relayToRerun(this.env, work);
    if (slow && (await router.staysInLine(key, work, relay !== null))) {
      // New jobs go elsewhere, as after any slow start.
      if (!(await this.ctx.storage.get<boolean>("inLine"))) {
        await router.providerMissed(key, work.repositoryId, slow, work.queuedAt);
        await this.ctx.storage.put("inLine", true);
      }
      // It may wait for hours, so each check gets the rate limit holds of its own.
      await this.ctx.storage.put("rateLimitHolds", 0);
      await this.ctx.storage.setAlarm(Date.now() + SLOW_START_MS);
      return "in_line";
    }
    const cause = early ? "still_missing" : slow ? "slow" : "unseen";
    const ended = await endJob(this.env, token, work, cause, { relay, direct: false, learned });
    if (ended === "took_other") {
      // Two takeovers can end each other's jobs at once. When this one was told so meanwhile (start),
      // its alarm is already set for the re-run.
      if ((await this.ctx.storage.get<Phase>("phase")) === "rerun") return "took_other";
      // GitHub offered the runner a job that queued since, not this one, and that job is re-run
      // once its run finishes (watchMistaken). Try again, a few times at most. A provider that can
      // see the repo may be busy with a burst on this label, so give it the slow-start wait again
      // rather than end more of it. One that's still missing isn't starting any of them.
      const tries = ((await this.ctx.storage.get<number>("tries")) ?? 0) + 1;
      await this.ctx.storage.put("tries", tries);
      if (tries >= MAX_TAKEOVER_TRIES) return "took_other_stopped";
      await this.ctx.storage.setAlarm(
        Date.now() + (cause === "slow" ? SLOW_START_MS : SLOW_CHECK_MS),
      );
      return "took_other";
    }
    if (typeof ended === "string") return ended;
    // Claimed by mistake: it's re-run by itself, and the provider didn't miss a job we sent it.
    if (ended.direct) return this.toRerun(work);
    // Kept first: if the Router can't be told, the alarm tries again without the job's message.
    if (ended.relay) await this.ctx.storage.put("relay", ended.relay.id);
    await router.providerMissed(key, work.repositoryId, slow, work.queuedAt);
    return this.toRerun(work, ended.relay);
  }

  // Whether the job skips the slow-start wait: the provider has run nothing in the repo since a miss,
  // and ending the job sends it to another runner instead of only failing it.
  private async movesEarly(
    router: ReturnType<Env["ROUTER"]["getByName"]>,
    key: HostedProviderId,
    work: TakeoverWork,
  ) {
    if (!(await router.providerStillMissing(key, work.repositoryId, work.queuedAt))) return false;
    if (!(await hasOtherRunner(createDb(this.env.DB), work))) return false;
    return (await relayToRerun(this.env, work)) !== null;
  }

  // `relay`: the relay the ended job's message said would be re-run (null: none), kept so the
  // re-run matches it. Left out when another job's takeover ended this one: found once the run
  // finishes.
  private async toRerun(work: TakeoverWork, relay?: { id: number } | null) {
    if (work.runAttempt >= MAX_TAKEOVER_ATTEMPT || relay === null) return "ended_no_rerun";
    if (relay) await this.ctx.storage.put("relay", relay.id);
    await this.ctx.storage.put({ phase: "rerun" satisfies Phase, endedAt: Date.now() });
    await this.ctx.storage.setAlarm(Date.now() + RERUN_POLL_MS);
    return "ended";
  }

  // Once the run's attempt finishes, re-runs its relay (GitHub re-runs the jobs that need it with
  // it). Written to job_retry first, like an automatic retry, so a retry of the same attempt can't
  // also re-run it, and the retry's pick moves the provider that missed to the end of the order.
  // A job another takeover ended by mistake is re-run even when its relay can't be: its message says
  // so. GitHub takes one re-run per attempt, so when another relay's went first, this one's waits for
  // the attempt that started (nextAttempt).
  private async rerun(work: TakeoverWork) {
    const token = await workspaceInstallationToken(this.env, work.workspaceId, work.installationId);
    // GitHub may refuse a re-run before its reads show the winning attempt. Only poll
    // for that attempt. Posting again could re-run a newer set of failed jobs.
    const polls = await this.ctx.storage.get<number>("attemptPolls");
    if (polls) {
      const current = await currentAttempt(token, work);
      if (current > work.runAttempt) return this.nextAttempt(token, work, current);
      if (polls >= MAX_ATTEMPT_POLLS) return "gave_up";
      await this.ctx.storage.put("attemptPolls", polls + 1);
      return this.nextAttempt(token, work, current);
    }
    const status = await runAttemptStatus(token, work.repo, work.runId, work.runAttempt);
    // The run was deleted, so there's nothing left to re-run.
    if (status === null) return "gone";
    // Nobody wants the run any more. Re-running one that a newer run cancelled could cancel that one.
    if (status === "cancelled") return "cancelled";
    if (status !== "completed") {
      const since = (await this.ctx.storage.get<number>("endedAt")) ?? work.queuedAt;
      if (Date.now() - since > RERUN_GIVE_UP_MS) return "gave_up";
      await this.ctx.storage.setAlarm(Date.now() + RERUN_POLL_MS);
      return "waiting";
    }
    if (work.moved) {
      // The runner may have started the job after all.
      const job = await workflowJobRunner(token, work.repo, work.jobId);
      if (!job?.runnerName || !isStrandedRunner(job.runnerName)) return "not_moved";
    }
    const endedIn = await this.ctx.storage.get<number>("endedIn");
    let listed: AttemptJob[] | undefined;
    let endedOn: string | null = null;
    if (endedIn !== undefined) {
      const [ended, jobs] = await Promise.all([
        workflowJobRunner(token, work.repo, work.jobId),
        attemptJobs(token, work.repo, work.runId, work.runAttempt),
      ]);
      // Without the runner that ended it, every job looks re-run. The alarm tries again.
      if (!ended) throw new Error(`GitHub has no job ${work.jobId}`);
      listed = jobs;
      endedOn = ended.runnerName;
      // GitHub also lists a job the attempt didn't run again: a new id, but the runner it had. Another
      // job can have its name, so only a missing copy says it ran again.
      if (!jobs.some((job) => job.name === work.jobName && (job.runner_name || null) === endedOn))
        return "already_rerun";
    }
    const kind = work.moved ? "runner_start" : "provider_missed";
    const runner = work.moved && !runnerAtFault(work.moved.reason) ? "any" : "other";
    const db = createDb(this.env.DB);
    const kept = (await this.ctx.storage.get<number>("relay")) ?? work.moved?.relayId;
    const direct = !kept && !work.mistaken && (await this.knownDirect(work));
    const relay = kept
      ? await relayJob(db, kept)
      : work.mistaken || direct
        ? null
        : await relayToRerun(this.env, work);
    // Which relay routed the job can't be told, it routed several, or none did: no relay to re-run.
    // A job whose sandbox failed was ended on purpose, unless another takeover did it.
    if (!relay)
      return work.mistaken ||
        (direct && !work.failed) ||
        (await this.ctx.storage.get<boolean>("endedByAnother"))
        ? this.rerunMistaken(token, work, endedOn, listed)
        : "no_relay";
    if (!kept) await this.ctx.storage.put("relay", relay.id);
    const table = schema.jobRetry;
    const attempt = and(
      eq(table.repositoryId, work.repositoryId),
      eq(table.runId, work.runId),
      eq(table.runAttempt, work.runAttempt),
    );
    const [other] = await db
      .select({ relayJobId: table.relayJobId, status: table.status })
      .from(table)
      .where(attempt)
      .limit(1);
    // The same relay's re-run, for another of its jobs or by an automatic retry, covers this one.
    if (other && other.status !== "failed")
      return other.relayJobId === relay.id ? "already_retried" : this.nextAttempt(token, work);
    // GitHub refused the other re-run, so the attempt is still free unless someone re-ran it since.
    if (other) {
      const current = await currentAttempt(token, work);
      if (current > work.runAttempt) return this.nextAttempt(token, work, current);
    }
    // Whoever started the attempt the job ended in: GitHub names RelayRunner on one it started.
    const startedIn = endedIn ?? work.runAttempt;
    const triggeredBy =
      (await retryOf(db, work.repositoryId, work.runId, startedIn))?.triggeredBy ??
      (await runAttemptTriggeringActor(token, work.repo, work.runId, startedIn).catch(() => null));
    const retry = {
      jobId: work.jobId,
      relayJobId: relay.id,
      kind,
      runner,
      failedStep: work.key,
      failedMachineId: work.moved?.machineId ?? null,
      triggeredById: triggeredBy?.id ?? null,
      triggeredByLogin: triggeredBy?.login ?? null,
      status: "pending",
      error: null,
    } as const;
    const [record] = other
      ? await db
          .update(table)
          .set(retry)
          .where(and(attempt, eq(table.status, "failed")))
          .returning({ id: table.id })
      : await db
          .insert(table)
          .values({
            workspaceId: work.workspaceId,
            repositoryId: work.repositoryId,
            runId: work.runId,
            runAttempt: work.runAttempt,
            ...retry,
          })
          .onConflictDoNothing()
          .returning({ id: table.id });
    // Another re-run was written a moment ago: the next check sees whose.
    if (!record) return this.nextAttempt(token, work);
    let error: string | null;
    let down = false;
    try {
      if (relay.runAttempt !== work.runAttempt)
        listed ??= await attemptJobs(token, work.repo, work.runId, work.runAttempt);
      error = await rerunEarlierJob(token, work.repo, work.runAttempt, relay, listed ?? []);
    } catch (caught) {
      error = errorMessage(caught);
      down = isTransient(caught);
    }
    await db
      .update(table)
      .set({ status: error ? "failed" : "requested", error })
      .where(eq(table.id, record.id));
    if (error) {
      // Someone's re-run, or that of a job ended by mistake, got there first.
      const current = await currentAttempt(token, work);
      if (current > work.runAttempt) return this.nextAttempt(token, work, current);
      if (down || isDown(error)) throw new Error(error);
      return this.refused(token, work, current, error);
    }
    await recordEvent(db, {
      workspaceId: work.workspaceId,
      type: "job.retried",
      data: {
        repository: work.repo,
        runId: work.runId,
        runAttempt: work.runAttempt,
        workflow: work.workflow,
        job: work.jobName,
        kind,
        runner,
        failedOn: work.moved ? null : work.label,
      },
    });
    return "rerun";
  }

  // Another re-run took the attempt's place: waits for the attempt it started, then re-runs the relay,
  // or the job itself without one, unless that attempt ran the job again (`endedIn`: the attempt the
  // job was ended in). MAX_TAKEOVER_ATTEMPT doesn't apply: the job was ended before it, and is re-run once.
  private async nextAttempt(token: string, work: TakeoverWork, current?: number) {
    const attempt = current ?? (await currentAttempt(token, work));
    if (attempt > work.runAttempt) {
      const endedIn = (await this.ctx.storage.get<number>("endedIn")) ?? work.runAttempt;
      await this.ctx.storage.put({
        work: { ...work, runAttempt: attempt },
        attemptPolls: 0,
        endedIn,
        endedAt: Date.now(),
      });
    } else {
      // GitHub hasn't started the other re-run, or refused it.
      const since = (await this.ctx.storage.get<number>("endedAt")) ?? work.queuedAt;
      if (Date.now() - since > RERUN_GIVE_UP_MS) return "gave_up";
    }
    await this.ctx.storage.setAlarm(Date.now() + RERUN_POLL_MS);
    return "waiting_turn";
  }

  private async refused(token: string, work: TakeoverWork, current: number, error: string) {
    if (!alreadyRunning(error)) return `rerun_refused: ${error}`;
    await this.ctx.storage.put("attemptPolls", 1);
    return this.nextAttempt(token, work, current);
  }

  // Several takeovers can reach the same run-wide POST together. They call one object
  // per attempt, which shares the request and remembers acceptance across restarts.
  private group = new Recent<number, GroupResult>();

  async rerunGroup(work: TakeoverWork): Promise<GroupResult> {
    return this.group.get(
      work.runAttempt,
      Infinity,
      () => this.requestGroup(work),
      (result) => "requestedBy" in result,
    );
  }

  private async requestGroup(work: TakeoverWork): Promise<GroupResult> {
    const requestedBy = await this.ctx.storage.get<number>("requestedBy");
    if (requestedBy) return { requestedBy };
    try {
      const token = await workspaceInstallationToken(
        this.env,
        work.workspaceId,
        work.installationId,
      );
      const current = await currentAttempt(token, work);
      if (current > work.runAttempt) return { current };
      const error = await rerunFailedJobs(token, work.repo, work.runId);
      if (error) return { error };
      await this.ctx.storage.put("requestedBy", work.jobId);
      return { requestedBy: work.jobId };
    } catch (error) {
      // RPC drops the error class the caller needs to wait for GitHub's reset.
      const waitMs = rateLimitWaitMs(error);
      if (waitMs !== null) return { waitMs };
      throw error;
    }
  }

  // Re-runs a job a takeover ended by mistake (another job's, or its own when the job names its label
  // itself), without a relay, on the label it had. It isn't written to job_retry, whose rows count
  // toward the workspace's own retry limits. GitHub takes one re-run per attempt, so several jobs ended
  // by another's takeover go together, with the run's other failed jobs, and the first of their
  // takeovers to get here re-runs them all.
  // `endedOn` (the runner that ended it) and `listed` (the attempt's jobs) are known once a later
  // attempt is the one to re-run.
  private async rerunMistaken(
    token: string,
    work: TakeoverWork,
    endedOn: string | null,
    listed?: AttemptJob[],
  ) {
    let current = await currentAttempt(token, work);
    if (current > work.runAttempt) return this.nextAttempt(token, work, current);
    const jobs = listed ?? (await attemptJobs(token, work.repo, work.runId, work.runAttempt));
    const mistaken = await endedByMistake(
      createDb(this.env.DB),
      jobs.filter((job) => job.run_attempt === work.runAttempt),
    );
    let error: string | null;
    if (mistaken.length > 1) {
      const result = await this.env.PROVIDER_TAKEOVER.getByName(
        `failed:${work.repositoryId}:${work.runId}:${work.runAttempt}`,
      ).rerunGroup(work);
      if ("requestedBy" in result)
        return result.requestedBy === work.jobId ? "rerun" : "already_retried";
      if ("current" in result) return this.nextAttempt(token, work, result.current);
      if ("waitMs" in result)
        throw new GitHubRateLimitError("Re-run rate limited", undefined, result.waitMs / 1000);
      error = result.error;
    } else {
      const earlier = {
        id: work.jobId,
        name: work.jobName,
        runAttempt: (await this.ctx.storage.get<number>("endedIn")) ?? work.runAttempt,
        runnerName: endedOn,
      };
      error = await rerunEarlierJob(token, work.repo, work.runAttempt, earlier, jobs);
    }
    if (!error) return "rerun";
    if (isDown(error)) throw new Error(error);
    current = await currentAttempt(token, work);
    return current > work.runAttempt
      ? this.nextAttempt(token, work, current)
      : this.refused(token, work, current, error);
  }
}

const currentAttempt = (token: string, work: TakeoverWork) =>
  currentRunAttempt(token, work.repo, work.runId);

// The jobs another job's takeover ended. A job its own takeover ended on purpose looks like one too
// once a later attempt lists it again under a new id, so the name of the job that takeover was for
// decides.
async function endedByMistake(db: Db, jobs: AttemptJob[]) {
  const others = jobs.flatMap((job) =>
    job.runner_name && isOtherTakeoverRunner(job.runner_name, job.id)
      ? [{ job, watched: takeoverJobId(job.runner_name)! }]
      : [],
  );
  if (others.length === 0) return [];
  const { id, name } = schema.workflowJob;
  const ids = others.map(({ watched }) => watched);
  const rows = await db.select({ id, name }).from(schema.workflowJob).where(inArray(id, ids));
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return others.filter(({ job, watched }) => names.get(watched) !== job.name);
}

// GitHub answered a re-run with a 5xx: it's down for a moment, so the alarm tries again.
const isDown = (error: string) => /^5\d\d:/.test(error);

// Registers a one-job runner on the job's label for the repo, and fails the job GitHub offers it.
// GitHub may offer another job on the same label instead, often one that queued a moment ago
// while the stuck one waits on a provider runner GitHub already gave it. The runner can't hand a
// claimed job back, so that one is failed too, saying so, and is re-run once its run finishes.
// The relay to re-run once the job is ended: the run's relays answered before it queued, so this
// is known now.
const relayToRerun = (env: Env, work: TakeoverWork, sender?: Sender) =>
  work.runAttempt < MAX_TAKEOVER_ATTEMPT && !work.only
    ? missedRelay(
        createDb(env.DB),
        work.repositoryId,
        work.runId,
        work.runAttempt,
        work.label,
        sender,
      )
    : Promise.resolve(null);

// A claimed job has to be ended and re-run even when its relay can't be read.
const relayOfClaimed = (env: Env, work: TakeoverWork, sender: Sender) =>
  relayToRerun(env, work, sender).catch((error) => {
    log.warn("takeover.relay_unread", "relay of a claimed job not read", {
      jobId: work.jobId,
      runId: work.runId,
      error,
    });
    return null;
  });

// What's known of the job before it's claimed: the relay to re-run (null when it can't be told until
// then), and whether it names its label itself. `learned` keeps that it does, once its message says so.
interface Known {
  relay: EarlierJob | null;
  direct: boolean;
  learned: () => Promise<void>;
}

// Answers with the relay the job's message says is re-run, or that it names its label itself.
async function endJob(
  env: Env,
  token: string,
  work: TakeoverWork,
  cause: TakeoverCause,
  known: Known,
): Promise<"no_job" | "took_other" | { relay: EarlierJob | null; direct: boolean }> {
  const db = createDb(env.DB);
  const [{ jit, scope }, version] = await Promise.all([
    mintRepoFirst(
      token,
      work.repo,
      { name: takeoverRunnerName(work.jobId), labels: [work.label] },
      {
        fallbackScope: () => installationRunnerScope(db, work.installationId, work.repo),
        log: { msg: "relayrunner takeover runner registered on the org", jobId: work.jobId },
      },
    ),
    latestRunnerVersion({ db }),
  ]);
  // GitHub removes a JIT runner once its job is done; until then, this one is ours to remove.
  let registered = true;
  const client = new RunnerClient(decodeJitConfig(jit.encodedJitConfig), version);
  try {
    await client.openSession();
    const request = await waitForJob(client, TAKEOVER_WAIT_MS);
    if (!request) return "no_job";
    const job = await client.claim(request);
    registered = false;
    if (!isJob(job, work)) {
      const { contextData, jobDisplayName } = job.message;
      const attempt = jobContext(contextData)?.runAttempt ?? 1;
      const { direct } = senderOf(contextData, jobDisplayName, work.label);
      const taken = direct ? takenDirectMessage : takenByMistakeMessage;
      await client.complete(job, "failed", {
        error: taken(
          work.key as HostedProviderId | SandboxProviderId,
          attempt < MAX_TAKEOVER_ATTEMPT,
        ),
      });
      await watchMistaken(env, token, work, job).catch((error) =>
        log.warn("takeover.mistaken_unwatched", "job taken by mistake not watched", {
          jobId: work.jobId,
          runId: jobContext(job.message.contextData)?.runId,
          error,
        }),
      );
      return "took_other";
    }
    const sender = senderOf(job.message.contextData, work.jobName, work.label);
    const direct = known.direct || sender.direct;
    // Before the job ends, so a reset right after still re-runs the job and not a relay.
    if (direct) await known.learned();
    const relay = direct ? null : (known.relay ?? (await relayOfClaimed(env, work, sender)));
    const rerun = relay !== null;
    const key = work.key as HostedProviderId;
    let error: string;
    if (work.failed)
      error = sandboxFailedMessage(work.key as SandboxProviderId, work.failed, { rerun, direct });
    else if (direct) error = takenDirectMessage(key, work.runAttempt < MAX_TAKEOVER_ATTEMPT);
    else error = takeoverMessage(key, cause, rerun);
    await client.complete(job, "failed", { error });
    return { relay, direct };
  } finally {
    await client.closeSession().catch((error) => logCleanup("close session", work, error));
    // A runner left registered could take a job nobody answers, so try twice.
    if (registered) {
      const remove = () => deleteRunner(token, scope, jit.runnerId);
      await remove()
        .catch(remove)
        .catch((error) => logCleanup("delete runner", work, error));
    }
  }
}

// Whether the claimed job is the one the takeover came for, by its run and name (a job of a
// called workflow may be named with or without its caller's "caller / " prefix). A job message
// without its github context counts as it.
function isJob(job: ClaimedJob, work: TakeoverWork) {
  const context = jobContext(job.message.contextData);
  if (!context) return true;
  return context.runId === work.runId && sameJobName(job.message.jobDisplayName, work.jobName);
}

// GitHub can list a job a moment before it names the runner that took it.
const MISTAKEN_LOOKUP_TRIES = 3;
const MISTAKEN_LOOKUP_DELAY_MS = 5_000;

// How long to wait before each new try at telling a job's takeover it was ended by mistake, when
// Cloudflare fails the call.
const START_RETRY_DELAYS_MS = [500, 2_000];

// Has the takeover of a job this one's runner ended by mistake re-run it. A routed job has its own
// takeover already (or gets one, which replaces this), and that re-runs its relay instead. A job
// that names the provider's label itself has none, so this starts one.
async function watchMistaken(env: Env, token: string, work: TakeoverWork, job: ClaimedJob) {
  const context = jobContext(job.message.contextData);
  if (!context || context.runAttempt >= MAX_TAKEOVER_ATTEMPT) return;
  const runner = takeoverRunnerName(work.jobId);
  const ended = await endedJob(token, context, runner, job.message.jobDisplayName);
  if (!ended) throw new Error(`no job of run ${context.runId} ran on ${runner}`);
  const repositoryId =
    context.repo === work.repo ? work.repositoryId : await repositoryIdOf(env, work, context.repo);
  if (repositoryId === null) throw new Error("repository not found");
  const taken: TakeoverWork = {
    ...work,
    jobId: ended.id,
    jobName: ended.name,
    workflow: context.workflow,
    repo: context.repo,
    repositoryId,
    runId: context.runId,
    runAttempt: context.runAttempt,
    queuedAt: Date.now(),
    failed: undefined,
    mistaken: true,
  };
  const sender = senderOf(job.message.contextData, ended.name, work.label);
  // A job that needs no relay named the label itself, whatever the run's relays answered.
  const relay = sender.needs.length === 1 ? await relayOfClaimed(env, taken, sender) : null;
  await startMistaken(env, {
    ...taken,
    ...(relay && { relayId: relay.id }),
    ...(sender.direct && { direct: true }),
  });
}

// Nothing else re-runs the job if this fails, and `start` is safe to call twice.
async function startMistaken(env: Env, work: TakeoverWork) {
  for (let tries = 0; ; tries++) {
    try {
      return await env.PROVIDER_TAKEOVER.getByName(takeoverName(work.jobId)).start(work);
    } catch (error) {
      const delay = START_RETRY_DELAYS_MS[tries];
      if (delay === undefined || !isTransient(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

// The job this takeover's runner ended: the one GitHub says ran on it or, while GitHub names no
// runner yet, the only one with the offered name. Looked up again a few times before giving up.
async function endedJob(
  token: string,
  context: { repo: string; runId: number; runAttempt: number },
  runner: string,
  offered: string,
) {
  for (let tries = 1; ; tries++) {
    const jobs = await attemptJobs(token, context.repo, context.runId, context.runAttempt);
    const named = jobs.filter((other) => !other.runner_name && sameJobName(offered, other.name));
    const ended =
      jobs.find((other) => other.runner_name === runner) ??
      (named.length === 1 ? named[0] : undefined);
    if (ended || tries >= MISTAKEN_LOOKUP_TRIES) return ended ?? null;
    await new Promise((resolve) => setTimeout(resolve, MISTAKEN_LOOKUP_DELAY_MS));
  }
}

// The runner may be registered on the org, so GitHub can offer it another repo's job.
async function repositoryIdOf(env: Env, work: TakeoverWork, fullName: string) {
  const table = schema.githubRepository;
  const [row] = await createDb(env.DB)
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.installationId, work.installationId), eq(table.fullName, fullName)))
    .limit(1);
  return row?.id ?? null;
}

function logCleanup(step: string, work: TakeoverWork, error: unknown) {
  log.warn("takeover.cleanup_failed", "takeover cleanup failed", {
    step,
    jobId: work.jobId,
    error,
  });
}
