import { AppObject } from "./app-object.ts";
import { isAutoRelay, relayInputs } from "@relayrunner/runner-order";
import { autoPick, relayJobOf, touchPinnedJob } from "../routing/auto-jobs.ts";
import type { Env } from "../env.ts";
import { runAttemptTriggeringActor, workflowJobState } from "../github/actions-api.ts";
import { workspaceInstallationToken } from "../github/workspace-token.ts";
import { createCheckRun } from "../github/repos-api.ts";
import { DEFAULT_RUNNER_GROUP_ID, deleteRunner, type RunnerScope } from "../github/runners-api.ts";
import { fetchOneGroupAccess, groupBlocksRepo } from "../github/github-runners.ts";
import { blockedReason, pickAccessCheckRun } from "../routing/pick-access.ts";
import { mintRepoFirst } from "../routing/repo-runner.ts";
import {
  type ClaimedJob,
  CompletionError,
  type Conclusion,
  latestRunnerVersion,
  RunnerClient,
  decodeJitConfig,
  waitForJob,
} from "../routing/runner-protocol.ts";
import { RELAYRUNNER_LABEL } from "../routing/labels.ts";
import { and, eq } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import {
  type BatchEntry,
  batchSize,
  batchRunners,
  legName,
  relayBatch,
} from "../routing/relay-batch.ts";
import { isOverloaded } from "../db/errors.ts";
import { outlastOverload, retryDeadline, retryObjectCall } from "../db/retry.ts";
import { isTransient } from "../transient.ts";
import { recordPick, recordPicks, type PickRecord } from "../routing/route-decisions.ts";
import { type Handoff, handOff, newHandoff, nextTry } from "../routing/pick-handoff.ts";
import { evaluationRunner } from "../reports/evaluations.ts";
import { findInstallationAndWorkspace, installationRunnerScope } from "../github/installations.ts";
import { findRepo } from "../github/repositories.ts";
import { retryOf } from "../routing/retries.ts";
import { recordJobStateFromGitHub, startedJobStatus } from "../ingest/jobs.ts";
import {
  type JobContext,
  jobContext,
  newRouteId,
  NO_RUNNER,
  noRunnerPage,
  type RouteDecision,
  sameLogin,
  type SkippedStep,
} from "../routing/routing.ts";
import {
  type FixLink,
  jobStepLogs,
  noRunnerLogs,
  type StepLog,
  uploadJobLogs,
} from "../reports/job-logs.ts";
import {
  type CheckResult,
  jobSteps,
  nativeFreeCheck,
  nativeJob,
  nativeVerdict,
} from "../checks/native-checks.ts";
import { recordRepoCheck } from "../checks/free-checks.ts";
import { recordNativeCheckJob } from "../routing/native-check-jobs.ts";
import { annotate, traced } from "../tracing.ts";
import { dashboardUrl } from "../email.ts";
import {
  clearNoRouteChecks,
  hadUnroutableAttempt,
  noRouteCheckRun,
  type RunAttempt,
  routeCheckTarget,
} from "../routing/route-check.ts";
import {
  afterAttempt,
  MAX_ATTEMPTS,
  MAX_TRANSIENT_RETRIES,
  RECHECK_AFTER_MS,
  pickRunnerName,
  RUN_STALE_MS,
  transientRetryDelayMs,
  WAIT_FOR_JOB_MS,
  claimedJobId,
} from "../routing/pick-attempts.ts";
import { log, withLogContext } from "../log.ts";
import type { PickedJob } from "./router.ts";
import {
  MAX_RATE_LIMIT_HOLDS,
  rateLimitHoldDelayMs,
  rateLimitWaitMs,
} from "../github/rate-limit-wait.ts";

export interface PickWork {
  jobId: number;
  installationId: number;
  // owner/repo. An org install's runner registers in the owner org; a personal install's
  // registers on this repo (see runnerScope).
  repo: string;
  // When GitHub queued the job (epoch ms), so each pick can say how long the relay has waited.
  // Missing on work stored before this field existed.
  queuedAt?: number;
  // The job's workspace, whose Router holds the installation token every pick reuses. Missing on
  // work stored before this field existed.
  workspaceId?: string;
}

/**
 * The step a pick runner was on when it failed, for grouping failures in Grafana without matching
 * on error text: an installation token, the replacement's status check, registering the JIT
 * runner, the runner version lookup, opening the session, waiting for a job, claiming it, or
 * answering it (route or native check).
 */
export type PickStage =
  | "token"
  | "status"
  | "register"
  | "runner_version"
  | "session"
  | "wait"
  | "claim"
  | "answer";

/**
 * Whether a pick that GitHub's rate limit stopped at `stage` waits for the reset. Only before its
 * runner claims the job: once claimed, the job is no longer queued, and holding it would keep a
 * started job waiting for up to an hour.
 */
export function holdsForRateLimit(stage: PickStage) {
  return stage !== "claim" && stage !== "answer";
}

/**
 * What the sweep's rescue found: a runner started, one already active, a job GitHub will never offer
 * our runners (`blocked`), or a job an earlier runner found no longer queued on GitHub (`settled`),
 * whatever our row still says.
 */
export type RescueResult = "rescued" | "active" | "blocked" | "settled";

/**
 * A pick as it stands: a runner is running, the next one is scheduled (a retry, or a hold for GitHub's
 * rate limit), or nothing is until the next sweep (`idle`). `blocked` and `settled` as in RescueResult.
 */
type PickState = "running" | "scheduled" | "idle" | "blocked" | "settled";

// A handoff's storage key, followed by its relay job's id: a runner that took another job than its
// own is followed by one more, so an object can have several.
const HANDOFF = "handoff:";

interface Claimed {
  work: PickWork;
  client: RunnerClient;
  job: ClaimedJob;
  claimedId: number | null;
  startedAt: Date;
  token: string;
}

function isRunning(since: unknown) {
  return typeof since === "number" && Date.now() - since < RUN_STALE_MS;
}

type Claim = "own" | "other" | "unknown";
type RelayPick = { picks: PickRecord[]; repo?: string } & (
  | (Extract<RouteDecision, { runner: string }> & { runners?: string })
  | { runner: string; runners: string }
  | { runner: null; reason: string; skipped?: SkippedStep[]; errored?: true }
);
type Outcome =
  | { result: "no-job" }
  | {
      result: "error";
      stage: PickStage;
      error: string;
      transient?: true;
      d1Overloaded?: true;
      unanswered?: true;
      claimed?: Claim;
    }
  | ({ claimed: Claim; claimedJob: string; runnerLabels: string[] } & (
      | { result: "routed"; runner: string }
      | { result: "no_runner"; runner: null }
      | { result: "check_passed" | "check_failed" }
    ));

type NextStep = "rearm" | "retry" | "held" | "done" | "give_up" | undefined;

interface ScheduledPick {
  work: PickWork;
  attempt: number;
  started?: true;
  rateLimitHolds?: number;
  transientRetries?: number;
}

// Each queued relay gets a JIT runner. GitHub can hand it another job in the
// installation, so route the repo and run in the claimed message. A native check
// completes here without a route. If the original job is still queued, it needs
// a replacement. The sweep rescues picks interrupted by a deploy.
//
// GitHub can queue downstream jobs as soon as it receives the answer. Save the
// handoff first so a restart can still record the decision and watch those jobs.
// One alarm wakes for whichever comes first, a replacement or a handoff retry.
export class PickRunner extends AppObject {
  // Idempotent: a redelivered or retried `queued` webhook for the same job does nothing.
  async start(work: PickWork): Promise<void> {
    if (await this.ctx.storage.get("started")) return;
    await this.schedule({ started: true, work, attempt: 1 }, Date.now());
  }

  /** Whether a runner for this job is waiting to start or still running. */
  async active(): Promise<boolean> {
    const saved = await this.ctx.storage.get(["work", "runningSince"]);
    return saved.has("work") || isRunning(saved.get("runningSince"));
  }

  /** Where this job's pick stands and how many runners it has had, for operators. Changes nothing. */
  async pickState(): Promise<{ state: PickState; runners: number }> {
    const saved = await this.ctx.storage.get([
      "attempt",
      "settled",
      "blocked",
      "work",
      "runningSince",
    ]);
    const runners = Number(saved.get("attempt") ?? 0);
    if (saved.get("settled")) return { state: "settled", runners };
    if (saved.get("blocked")) return { state: "blocked", runners };
    if (saved.get("work")) return { state: "scheduled", runners };
    return { state: isRunning(saved.get("runningSince")) ? "running" : "idle", runners };
  }

  /**
   * Starts another runner for a relay the sweep found still queued, unless one is already active or
   * GitHub will never offer it the job. The runner checks the job is still queued before registering.
   * A job past MAX_ATTEMPTS gets one runner per sweep: GitHub can leave a job waiting for longer than
   * its first runners last, and hands it to a later one once it recovers.
   */
  async rescue(work: PickWork): Promise<RescueResult> {
    const { state, runners } = await this.pickState();
    if (state === "blocked" || state === "settled") return state;
    if (state !== "idle") return "active";
    const attempt = Math.max(1, runners) + 1;
    await this.ctx.storage.delete("runningSince");
    await this.schedule({ started: true, work, attempt }, Date.now());
    return "rescued";
  }

  async alarm() {
    const now = Date.now();
    const handoffs = await this.handoffs();
    const workAt = (await this.ctx.storage.get<number>("workAt")) ?? 0;
    // Woken for a handoff, the next runner may not be due yet.
    const early = handoffs.size > 0 && workAt > now;
    try {
      await Promise.all([
        ...[...handoffs]
          .filter(([, handoff]) => handoff.retryAt <= now)
          .map(([key, handoff]) => this.finishHandoff(key, handoff)),
        early ? null : this.runWork(),
      ]);
    } finally {
      await this.wake();
    }
  }

  private handoffs(): Promise<Map<string, Handoff>> {
    return this.ctx.storage.list<Handoff>({ prefix: HANDOFF });
  }

  // Stores what the next runner needs, and wakes for it at `at`, or before when a handoff is due.
  private async schedule(next: ScheduledPick, at: number) {
    await this.ctx.storage.put({ ...next, workAt: at });
    await this.wake();
  }

  // Sets the alarm for whatever is due first, or none.
  private async wake() {
    const saved = await this.ctx.storage.get<unknown>(["work", "workAt"]);
    const due = [...(await this.handoffs()).values()].map((handoff) => handoff.retryAt);
    if (saved.get("work")) due.push(Number(saved.get("workAt") ?? Date.now()));
    if (due.length) await this.ctx.storage.setAlarm(Math.min(...due));
    else await this.ctx.storage.deleteAlarm();
  }

  // Tries a handoff, and stores it for a later try when it isn't done. A null `key` wasn't stored.
  private async finishHandoff(key: string | null, handoff: Handoff) {
    const { repo, runId, relayJobId, tries } = handoff;
    const ids = { repo, runId, relayJobId, tries };
    let failure: { error?: unknown } = {};
    try {
      const { result, watched } = await handOff(this.env, handoff);
      if (result !== "waiting") {
        if (key) await this.ctx.storage.delete(key);
        if (watched || tries || result !== "done")
          log.info("pick.handed_off", "pick handed off", { ...ids, result, watched });
        return;
      }
    } catch (error) {
      failure = { error };
    }
    const next = key && nextTry(handoff, rateLimitWaitMs(failure.error) ?? 0);
    if (next) {
      await this.ctx.storage.put(key, next);
      log.warn("pick.handoff_retrying", "pick's decision not handed off yet; trying again", {
        ...ids,
        ...failure,
      });
      return;
    }
    if (key) await this.ctx.storage.delete(key);
    log.error("pick.not_recorded", "pick not recorded", { ...ids, ...failure });
  }

  private async runWork() {
    const work = await this.ctx.storage.get<PickWork>("work");
    if (!work) return;
    const counts = await this.ctx.storage.get<number>([
      "attempt",
      "transientRetries",
      "rateLimitHolds",
    ]);
    const attempt = counts.get("attempt") ?? 1;
    const retries = counts.get("transientRetries") ?? 0;
    const held = (counts.get("rateLimitHolds") ?? 0) > 0;
    await this.ctx.storage.delete("work");
    await this.ctx.storage.put("runningSince", Date.now());
    try {
      await withLogContext(
        {
          jobId: work.jobId,
          installationId: work.installationId,
          repo: work.repo,
          attempt,
        },
        () =>
          traced(
            "pick.run",
            {
              "github.job_id": work.jobId,
              "github.installation_id": work.installationId,
              "github.repository": work.repo,
              "relayrunner.pick.attempt": attempt,
            },
            () => this.run(work, attempt, retries, held),
          ),
      );
    } finally {
      await this.ctx.storage.delete("runningSince");
    }
  }

  // `retries` counts the earlier runners that failed on GitHub's side: they don't use up `attempt`.
  // `held` says an earlier run waited out GitHub's rate limit, so the job may have moved on since.
  private async run(work: PickWork, attempt: number, retries: number, held: boolean) {
    const startedAt = Date.now();
    let outcome: Outcome = { result: "no-job" };
    let token: string | undefined;
    let removeRunner: (() => Promise<void>) | undefined;
    let client: RunnerClient | undefined;
    let stage: PickStage = "token";
    // Set when GitHub answered the pick with its rate limit: every call is refused until it resets.
    let rateLimitWait: number | null = null;
    // Whether the runner claimed the job it was made for. Unset until it claims one.
    let claimed: Claim | undefined;
    let timing: { id: number | null; at: number } | undefined;
    try {
      const [access, scope] = await Promise.all([
        workspaceInstallationToken(this.env, work.workspaceId, work.installationId),
        installationRunnerScope(createDb(this.env.DB), work.installationId, work.repo),
      ]);
      token = access;
      stage = "status";
      // A replacement runner first makes sure its job still needs one.
      const status = held || attempt + retries > 1 ? await this.jobStatus(token, work) : "queued";
      if (status !== "queued") {
        // Our row can stay queued when GitHub never sent the job's later webhooks: remember the
        // answer, so the sweep stops rescuing it and doesn't count it as unclaimed.
        await this.ctx.storage.put("settled", true);
        log.info("pick.finished", "pick finished", {
          result: "not_needed",
          githubStatus: status,
          durationMs: Date.now() - startedAt,
          ...queuedFor(work),
        });
        return;
      }
      stage = "register";
      // The runner version can load during registration. A blocked job won't await it.
      const versionRead = latestRunnerVersion({ db: createDb(this.env.DB) });
      versionRead.catch(() => {});
      const minted = await this.register(work, attempt, retries, token, scope);
      if (!minted) return;
      const { jit } = minted;
      removeRunner = () => deleteRunner(access, minted.scope, jit.runnerId);

      stage = "runner_version";
      const version = await versionRead;
      stage = "session";
      client = new RunnerClient(decodeJitConfig(jit.encodedJitConfig), version);
      await client.openSession();
      stage = "wait";
      const request = await waitForJob(client, WAIT_FOR_JOB_MS);
      stage = "claim";
      const job = request ? await client.claim(request) : null;
      if (job) {
        // GitHub hands a job over once, and only this run can answer it. Whatever goes wrong while
        // working out the answer has to end the job as failed, or it stays in progress.
        stage = "answer";
        const claimedId = claimedJobId(job.message.contextData);
        claimed = claimedId === null ? "unknown" : claimedId === work.jobId ? "own" : "other";
        timing = { id: claimedId, at: job.claimedAt };
        const claim = { work, client, job, claimedId, startedAt: new Date(), token };
        const answer = (await this.check(claim)) ?? (await this.relay(claim));
        token = answer.token;
        outcome = {
          ...answer.outcome,
          claimedJob: job.message.jobDisplayName,
          runnerLabels: jit.labels,
          claimed,
        };
        removeRunner = undefined; // GitHub removes the runner after completion.
      }
    } catch (error) {
      if (holdsForRateLimit(stage)) rateLimitWait = rateLimitWaitMs(error);
      outcome = pickError(stage, claimed, error);
    } finally {
      await client?.closeSession().catch((error) => logCleanupError("close session", work, error));
      // Otherwise GitHub can send another job to a runner that has stopped polling.
      if (removeRunner)
        await removeRunner()
          .catch(removeRunner)
          .catch((error) => logCleanupError("delete runner", work, error));
    }
    annotate({
      "relayrunner.pick.result": outcome.result,
      "relayrunner.runner": outcome.result === "routed" ? outcome.runner : undefined,
    });
    // Measure after answering, alongside the status check for the original job.
    const [next, wait] = await Promise.all([
      this.nextStep(work, attempt, retries, token, outcome, rateLimitWait),
      timing ? claimWait(this.env, work, timing) : queuedFor(work),
    ]);
    const level = pickLevel(outcome, next);
    log[level]("pick.finished", "pick finished", {
      ...outcome,
      next,
      durationMs: Date.now() - startedAt,
      ...wait,
    });
  }

  private register(
    work: PickWork,
    attempt: number,
    retries: number,
    token: string,
    scope: RunnerScope,
  ) {
    return mintRepoFirst(
      token,
      work.repo,
      {
        name: pickRunnerName(work.jobId, attempt + retries),
        labels: [RELAYRUNNER_LABEL],
      },
      {
        fallbackScope: async () => scope,
        log: {
          msg: "relayrunner pick runner registered on the org",
          jobId: work.jobId,
          installationId: work.installationId,
          attempt,
        },
        beforeFallback: async () => {
          // The sweep's runners check too: the first one may have been cut off before it could.
          if (attempt > 1 && attempt <= MAX_ATTEMPTS) return;
          const blocked = await blockedByRunnerGroup(this.env, token, work).catch((error) => {
            logCleanupError("check runner group", work, error);
            return null;
          });
          if (blocked) throw new PickBlocked(blocked);
        },
      },
    ).catch(async (error) => {
      if (!(error instanceof PickBlocked)) throw error;
      // GitHub will never offer the job: the sweep mustn't rescue it.
      await this.ctx.storage.put("blocked", true);
      log.warn("pick.blocked", "pick blocked", {
        jobId: work.jobId,
        repo: work.repo,
        attempt,
        reason: error.reason,
      });
      await reportBlocked(this.env, token, work, error.reason);
      return null;
    });
  }

  private async check({ work, client, job, claimedId, startedAt, token }: Claimed) {
    const noted =
      claimedId !== null && nativeJob(job.message.steps)
        ? recordNativeCheckJob(createDb(this.env.DB), claimedId)
        : undefined;
    try {
      let lintLog: Record<string, unknown> | undefined;
      // What each step logged, for the job's step logs.
      let stepLines: string[] = [];
      const reports: { ok: boolean; lines: string[] }[] = [];
      const native = await nativeVerdict(job.message.steps, job.message.contextData, {
        // A lint step runs in its own LintRunner, one per job.
        // It reads the commit with the job's own token, which is passed along and never stored.
        lint: async (target, tools, paths) => {
          const {
            result,
            log: lint,
            lines,
          } = await this.env.LINT_RUNNER.getByName(`job:${work.jobId}`).lintJob(
            target,
            tools,
            paths,
            job.githubToken,
          );
          lintLog = lint;
          stepLines = lines ?? [];
          return result;
        },
        report: (step, result) => {
          reports[step] = {
            ok: result.ok,
            lines: [...stepLines, result.ok ? "Passed." : `##[error]${result.reason}`],
          };
          stepLines = [];
        },
      }).catch((error: unknown) => {
        logUnanswered(work, error);
        const reason = `RelayRunner had a problem and couldn't run this check. ${RERUN}`;
        const result: CheckResult = { ok: false, reason };
        return { checks: [], result };
      });
      if (!native) return null;
      // A native check: answer it here instead of routing it. Nothing runs on a VM.
      const { result } = native;
      const reason = result.ok ? undefined : result.reason;
      // The steps and their logs go up before the job completes, while its token still works.
      // A job without them is still answered, so a failure here is only logged.
      const logs = await sendJobLogs(
        job,
        jobStepLogs(jobSteps(job.message.steps), reports, reason),
        startedAt,
      );
      await completeJob(this.env, work, client, job, result.ok ? "succeeded" : "failed", {
        error: reason,
        annotations: result.annotations,
      });
      const outcome = {
        result: result.ok ? "check_passed" : "check_failed",
        checks: native.checks,
        reason,
        lint: lintLog,
        logs,
      } as const;
      // For the Usage and Activity savings: the job never took an Actions runner. The job is
      // already answered, so a failure here only loses the count.
      const saving = nativeFreeCheck(native.checks, result.ok, job.message.contextData);
      if (saving)
        await recordRepoCheck(createDb(this.env.DB), saving.repository, saving.check).catch(
          (error) =>
            log.error("pick.check_saving_not_recorded", "native check saving not recorded", {
              jobId: work.jobId,
              error,
            }),
        );
      return { outcome, token };
    } finally {
      // Even an unconfirmed check must not look like a missing relay when deciding to re-run.
      await noted;
    }
  }

  private async relay({ work, client, job, claimedId, startedAt, token }: Claimed) {
    const { message } = job;
    const { installationId, workspaceId } = work;
    const db = createDb(this.env.DB);
    const { picks, ...pick } = await outlastOverload(() =>
      pickRunner(this.env, token, installationId, message),
    ).catch((error: unknown): RelayPick => {
      logUnanswered(work, error);
      return {
        ...failedPick(`RelayRunner had a problem and couldn't pick one. ${RERUN}`),
        errored: true,
      };
    });
    const relay = message.jobDisplayName || null;
    let fix: FixLink | undefined;
    let logs: string | undefined;
    let handoff: Handoff | null = null;
    let key: string | null = null;
    if (pick.runner === null) {
      fix = fixPage(this.env, pick.skipped ?? []);
      logs = await sendJobLogs(
        job,
        noRunnerLogs(jobSteps(message.steps), pick.reason, fix),
        startedAt,
      );
      await completeJob(this.env, work, client, job, "failed", { error: pick.reason });
    } else {
      // GitHub may queue downstream jobs before acknowledging the answer. Save first.
      handoff = await newHandoff(db, picks, {
        name: relay,
        jobId: claimedId,
        own: claimedId === work.jobId,
        installationId,
      });
      if (handoff && message.jobId) key = await this.keepHandoff(HANDOFF + message.jobId, handoff);
      await completeJob(this.env, work, client, job, "succeeded", {
        outputs: pick.runners ? { runners: pick.runners } : { runner: pick.runner },
      });
    }
    const confirmedAt = Date.now();
    // A long completion retry can outlive the installation token.
    const fresh = await workspaceInstallationToken(this.env, workspaceId, installationId).catch(
      () => token,
    );
    const target = routeCheckTarget(message.contextData);
    if (target && !("errored" in pick))
      this.ctx.waitUntil(
        updateRouteCheck(this.env, fresh, target, pick.runner === null ? pick : null, {
          fix,
          repositoryId: picks[0]?.repositoryId ?? null,
        }).catch((error) => logCleanupError("route check", work, error)),
      );
    if (handoff) await this.finishHandoff(key, { ...handoff, confirmedAt });
    else
      await recordPicks(db, relay, picks).catch((error) =>
        log.error("pick.not_recorded", "pick not recorded", { jobId: work.jobId, error }),
      );
    const outcome =
      pick.runner === null
        ? { ...pick, logs, result: "no_runner" as const }
        : { ...pick, logs, result: "routed" as const };
    return { outcome, token: fresh };
  }

  // Returns the key it's under, or null when it couldn't be stored: the relay still gets its answer.
  private async keepHandoff(key: string, handoff: Handoff) {
    try {
      await this.ctx.storage.put(key, handoff);
      await this.wake();
      return key;
    } catch (error) {
      log.warn("pick.handoff_not_stored", "pick's handoff not stored", {
        runId: handoff.runId,
        error,
      });
      return null;
    }
  }

  // What follows this pick. GitHub's rate limit refuses every call until it resets, so a retry
  // before then is refused the same way and spends one of the job's attempts; a rate-limited pick
  // waits for the reset on the same attempt instead.
  private async nextStep(
    work: PickWork,
    attempt: number,
    retries: number,
    token: string | undefined,
    outcome: Outcome,
    rateLimitWait: number | null,
  ): Promise<NextStep> {
    if (rateLimitWait !== null && (await this.holdForRateLimit(work, attempt, rateLimitWait)))
      return "held";
    // The runner claimed its own job, so the job has started and no other runner can get it, even
    // when its answer failed: no replacement, and no 10-second recheck keeping this object awake.
    if (outcome.result !== "no-job" && outcome.claimed === "own") return "done";
    if (outcome.result === "error" && outcome.transient && retries < MAX_TRANSIENT_RETRIES)
      return this.retryTransient(work, attempt, retries + 1);
    if (!token) return undefined;
    const last = attempt >= MAX_ATTEMPTS;
    let status: string | null;
    try {
      // Before the last attempt a missing webhook can wait for the replacement's status check.
      status = last
        ? await this.jobStatus(token, work)
        : await startedJobStatus(createDb(this.env.DB), work.jobId);
    } catch (error) {
      const wait = rateLimitWaitMs(error);
      if (wait !== null && (await this.holdForRateLimit(work, attempt, wait))) return "held";
      logCleanupError("check job status", work, error);
      return;
    }
    const next = afterAttempt(last ? status : (status ?? "queued"), attempt);
    if (next === "rearm")
      await this.schedule({ work, attempt: attempt + 1 }, Date.now() + RECHECK_AFTER_MS);
    if (next === "give_up")
      log.warn("pick.gave_up", "pick gave up", {
        jobId: work.jobId,
        repo: work.repo,
        attempt,
        ...queuedFor(work),
      });
    return next;
  }

  // Stores the relay for a later alarm at GitHub's reset, without touching its attempt: its runner
  // never claimed the job, so nothing was tried. False once the relay has been held its fill.
  private async holdForRateLimit(work: PickWork, attempt: number, waitMs: number) {
    const holds = (await this.ctx.storage.get<number>("rateLimitHolds")) ?? 0;
    if (holds >= MAX_RATE_LIMIT_HOLDS) return false;
    await this.schedule(
      { work, attempt, rateLimitHolds: holds + 1 },
      Date.now() + rateLimitHoldDelayMs(waitMs),
    );
    log.warn("pick.rate_limited", "pick held while GitHub's API limit resets", {
      jobId: work.jobId,
      repo: work.repo,
      attempt,
      holds: holds + 1,
      waitMs,
    });
    return true;
  }

  // The webhooks' answer when they have one; otherwise GitHub's, saved on the job's row so a lost
  // in_progress or completed webhook doesn't leave it looking queued to every later sweep. Saving
  // costs no extra GitHub call: it's the same read.
  private async jobStatus(token: string, work: PickWork) {
    const db = createDb(this.env.DB);
    const started = await startedJobStatus(db, work.jobId);
    if (started) return started;
    const state = await workflowJobState(token, work.repo, work.jobId);
    if (state)
      await recordJobStateFromGitHub(db, work.jobId, state).catch((error) =>
        logCleanupError("save job status", work, error),
      );
    return state?.status ?? null;
  }

  // GitHub or D1 failed for a moment: try again with backoff, on the same attempt. The next runner
  // first checks the job is still queued, so this does nothing for a job already claimed.
  private async retryTransient(work: PickWork, attempt: number, retries: number) {
    await this.schedule(
      { work, attempt, transientRetries: retries },
      Date.now() + transientRetryDelayMs(retries),
    );
    return "retry" as const;
  }
}

function pickError(stage: PickStage, claimed: Claim | undefined, error: unknown): Outcome {
  return {
    result: "error",
    stage,
    error: error instanceof Error ? error.message : String(error),
    // D1 shedding load for a few seconds; the sweep picks up a job left waiting.
    ...(isOverloaded(error) ? { d1Overloaded: true } : {}),
    ...(isTransient(error) ? { transient: true } : {}),
    ...(claimed && { claimed }),
    // GitHub never confirmed the claimed job's answer, and nothing else can give it one.
    ...(error instanceof CompletionError && !error.jobGone ? { unanswered: true } : {}),
  };
}

function pickLevel(outcome: Outcome, next: NextStep) {
  if (outcome.result !== "error") return "info";
  if (outcome.unanswered || next === "give_up") return "error";
  return next || outcome.transient ? "warn" : "error";
}

// The runner can spend minutes polling before GitHub gives it a different job. Its own
// webhook says nothing about that job's wait, and the other webhook may still be on its way.
async function claimWait(env: Env, work: PickWork, { id, at }: { id: number | null; at: number }) {
  if (id === null) return {};
  let queuedAt = work.queuedAt;
  if (id !== work.jobId) {
    const job = schema.workflowJob;
    const [row] = await createDb(env.DB)
      .select({ created: job.githubCreatedAt })
      .from(job)
      .where(and(eq(job.id, id), eq(job.installationId, work.installationId)))
      .limit(1)
      .catch(() => []);
    queuedAt = row?.created.getTime();
  }
  return {
    claimedJobId: id,
    ...(queuedAt !== undefined && { queuedForMs: Math.max(0, at - queuedAt) }),
  };
}

// Before a claim, the event describes the job the runner was registered for.
function queuedFor(work: PickWork) {
  return work.queuedAt ? { queuedForMs: Math.max(0, Date.now() - work.queuedAt) } : {};
}

const RERUN = "Re-run the failed jobs to try again.";

function logUnanswered(work: PickWork, error: unknown) {
  log.error("pick.errored", "claimed job failed: no answer for it", {
    jobId: work.jobId,
    repo: work.repo,
    error,
  });
}

function logCleanupError(step: string, work: PickWork, error: unknown) {
  log.warn("pick.cleanup_failed", "pick cleanup failed", {
    step,
    jobId: work.jobId,
    repo: work.repo,
    error,
  });
}

// The waits before each look at a job whose completion went unconfirmed: GitHub can show one as in
// progress for a moment after it ended.
const CONFIRM_DELAYS_MS = [0, 2_000, 5_000];

// Completes a claimed job, and throws unless GitHub is known to have it. When a try may have got
// through with its answer lost, GitHub's own record of the job decides: nothing but this claim can
// end it as succeeded.
async function completeJob(
  env: Env,
  work: PickWork,
  client: RunnerClient,
  job: ClaimedJob,
  conclusion: Conclusion,
  options: Parameters<RunnerClient["complete"]>[2],
) {
  try {
    await client.complete(job, conclusion, options);
  } catch (error) {
    if (!(error instanceof CompletionError && error.maybeCompleted)) throw error;
    if (!(await endedAs(env, work, job, conclusion))) throw error;
    log.info("pick.completion_confirmed", "GitHub has the completion whose answer was lost", {
      jobId: work.jobId,
      repo: work.repo,
      reason: error.message,
    });
  }
}

// Whether GitHub says the claimed job completed with this conclusion.
async function endedAs(env: Env, work: PickWork, job: ClaimedJob, conclusion: Conclusion) {
  const jobId = claimedJobId(job.message.contextData);
  const repo = jobContext(job.message.contextData)?.repo;
  if (jobId === null || !repo) return false;
  for (const delay of CONFIRM_DELAYS_MS) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const token = await workspaceInstallationToken(env, work.workspaceId, work.installationId);
      const state = await workflowJobState(token, repo, jobId);
      if (state?.status === "completed")
        return state.conclusion === (conclusion === "succeeded" ? "success" : "failure");
    } catch (error) {
      logCleanupError("confirm completion", work, error);
    }
  }
  return false;
}

// The claimed job supplies the repo and run. The webhook only establishes the installation.
async function pickRunner(
  env: Env,
  token: string,
  installationId: number,
  message: ClaimedJob["message"],
): Promise<RelayPick> {
  const { contextData, jobDisplayName, jobId } = message;
  const parsed = jobContext(contextData);
  if (!parsed) return failedPick("RelayRunner couldn't read this job's repository and run.");
  const db = createDb(env.DB);
  const [context, { installation, workspaceId }] = await Promise.all([
    resolveTriggeredBy(token, parsed),
    findInstallationAndWorkspace(db, installationId),
  ]);
  const { repo, runId, runAttempt } = context;
  if (!installation || !workspaceId)
    return failedPick(
      "RelayRunner hasn't set up a workspace for this GitHub App installation yet.",
      repo,
    );
  if (installation.suspendedAt)
    return failedPick("this GitHub App installation is suspended.", repo);

  const repository = await findRepo(db, installationId, repo);
  const relay = { jobName: jobDisplayName || null, pickJobId: jobId || null };
  const refused = (why: string, repositoryId: number | null) => {
    const failure = failedPick(why, repo);
    const pick = {
      ...relay,
      workspaceId,
      repositoryId,
      context,
      decision: null,
      reason: failure.reason,
    };
    return { ...failure, picks: [pick] };
  };
  if (!repository) return refused(`RelayRunner doesn't have access to ${repo}.`, null);
  const batch = relayBatch(contextData);
  const { id: repositoryId, private: isPrivate } = repository;
  if (batch && "error" in batch) return refused(`${batch.error}.`, repositoryId);
  const run = { repo, runId, runAttempt, private: isPrivate };
  // Evaluation jobs bypass normal routing and don't count towards retries or usage.
  const evaluation = await evaluationRunner(db, repositoryId, context);
  if (evaluation) {
    const { evaluationId, provider: step, label: runner } = evaluation;
    log.info("pick.evaluation", "evaluation pick", {
      evaluationId,
      repo,
      runId,
      runAttempt,
      label: runner,
    });
    const runners = batch
      ? batchRunners(batch.entries, Array<string>(batchSize(batch.entries)).fill(runner))
      : undefined;
    return {
      ...run,
      ...relayInputs(context),
      step,
      runner,
      runners,
      skipped: [],
      notInOrder: [],
      picks: [],
    };
  }

  const retry = await retryOf(db, repositoryId, runId, runAttempt);
  const starters = {
    startedBy: context.startedBy,
    triggeredBy: retry ? retry.triggeredBy : context.triggeredBy,
  };
  const picks: RoutedPick[] = [];
  // A single relay is one unnamed entry. Size once per entry, then route each leg in
  // order so it sees all earlier holds. Only the first leg counts as a relay.
  const routeEntry = async (entry: BatchEntry | null) => {
    const own = entry ? (jobContext(contextData, entry.inputs) ?? context) : context;
    const request = {
      workspaceId,
      repositoryId,
      private: isPrivate,
      context: { ...own, ...starters },
      relayJob: entry ? `relay-${entry.name}` : relayJobOf(jobDisplayName),
    };
    const auto = isAutoRelay(own, own.shape) ? await autoPick(db, request) : null;
    const routed = auto ? { ...request.context, ...auto.inputs } : request.context;
    const inputs = relayInputs(routed);
    const pinned = auto
      ? null
      : touchPinnedJob(db, { ...request, inputs }).catch((error) =>
          log.warn("pick.pinned_job", "couldn't list a pinned job", { repo, error: String(error) }),
        );
    const { size, first, platform } = auto ?? {};
    const base: PickedJob = {
      ...run,
      ...starters,
      ...inputs,
      workspaceId,
      installationId,
      repositoryId,
      retry,
      size,
      first,
      platform,
      cpus: routed.shape?.cpus,
      ...(routed.router && { router: routed.router }),
      ...(entry && { batch: true }),
    };
    for (let leg = 0; leg < (entry?.count ?? 1); leg++) {
      const job: PickedJob = {
        ...base,
        ...(picks.length > 0 && { uncounted: true }),
        // Allocate outside the retry so a lost response never takes a second slot.
        routeId: newRouteId(),
      };
      const decision = await retryObjectCall<RouteDecision>(
        async () => env.ROUTER.getByName(workspaceId).route(job, retryDeadline()),
        "Router",
      );
      const jobName = entry
        ? legName(entry.name, entry.count === undefined ? undefined : leg)
        : relay.jobName;
      picks.push({
        workspaceId,
        repositoryId,
        context: routed,
        decision,
        jobName,
        pickJobId: entry && jobId ? `${jobId}:${jobName}` : relay.pickJobId,
        reason: decision.runner === null ? decision.reason : null,
      });
    }
    await pinned;
  };
  for (const entry of batch?.entries ?? [null]) await routeEntry(entry);
  if (!batch) {
    const [single] = picks;
    return { ...run, ...relayInputs(single.context), ...single.decision, picks };
  }
  return { ...run, ...batchResult(batch.entries, picks) };
}

type RoutedPick = PickRecord & { decision: RouteDecision };

function batchResult(entries: BatchEntry[], picks: RoutedPick[]) {
  const jobs = picks.map(({ jobName: name, decision }) => ({
    name,
    step: decision.runner === null ? null : decision.step,
  }));
  const shared = { batch: true, jobs, picks };
  const errors: string[] = [];
  const skipped: SkippedStep[] = [];
  const labels: string[] = [];
  for (const { jobName, decision } of picks) {
    if (decision.runner !== null) labels.push(decision.runner);
    else {
      errors.push(`${jobName} (${decision.reason.replace(`${NO_RUNNER}: `, "")})`);
      skipped.push(...decision.skipped);
    }
  }
  if (errors.length)
    return { ...shared, runner: null, reason: `${NO_RUNNER} for ${errors.join("; ")}`, skipped };
  return {
    ...shared,
    runner: `${labels.length} runners`,
    runners: batchRunners(entries, labels),
  };
}

function failedPick(why: string, repo?: string) {
  return { runner: null, reason: `${NO_RUNNER}: ${why}`, repo, picks: [] };
}

/**
 * Fills in the id of a re-runner who isn't the run's actor: the `github` context names them only by
 * login. Costs one GitHub call, only on those re-runs. On a failure the id stays null, so the
 * attempt matches no member.
 */
async function resolveTriggeredBy(token: string, context: JobContext): Promise<JobContext> {
  const { triggeredBy } = context;
  if (!triggeredBy || triggeredBy.id !== null) return context;
  try {
    const actor = await runAttemptTriggeringActor(
      token,
      context.repo,
      context.runId,
      context.runAttempt,
    );
    if (actor && sameLogin(actor.login, triggeredBy.login))
      return { ...context, triggeredBy: actor };
  } catch (error) {
    log.warn("pick.actor_not_found", "pick triggering actor not found", {
      repo: context.repo,
      runId: context.runId,
      runAttempt: context.runAttempt,
      error,
    });
  }
  return context;
}

/** Stops the fallback to the org when its runner group would never deliver the job. */
class PickBlocked extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/**
 * Why the org's Default runner group won't deliver this job to a pick runner, or null when it will.
 * A repo RelayRunner hasn't recorded is left to the claimed job's own checks.
 */
async function blockedByRunnerGroup(env: Env, token: string, work: PickWork) {
  const [repo, access] = await Promise.all([
    findRepo(createDb(env.DB), work.installationId, work.repo),
    fetchOneGroupAccess(token, work.repo.split("/")[0], DEFAULT_RUNNER_GROUP_ID),
  ]);
  const block = repo && groupBlocksRepo(access, repo);
  return block ? blockedReason(block, access, work.repo) : null;
}

/**
 * Puts a blocked relay's reason where people look: the Activity page (as a run that couldn't run)
 * and a failed check run on the commit. Either can fail without the other; both are only logged.
 */
async function reportBlocked(env: Env, token: string, work: PickWork, reason: string) {
  const db = createDb(env.DB);
  const [row] = await db
    .select({
      runId: schema.workflowJob.runId,
      runAttempt: schema.workflowJob.runAttempt,
      workflow: schema.workflowJob.workflowName,
      name: schema.workflowJob.name,
      headSha: schema.workflowJob.headSha,
      workspaceId: schema.workspace.id,
    })
    .from(schema.workflowJob)
    .innerJoin(
      schema.workspace,
      eq(schema.workspace.installationId, schema.workflowJob.installationId),
    )
    .where(eq(schema.workflowJob.id, work.jobId))
    .limit(1);
  if (!row) return;
  const runUrl = `https://github.com/${work.repo}/actions/runs/${row.runId}`;
  await Promise.all([
    row.workspaceId &&
      recordPick(db, {
        workspaceId: row.workspaceId,
        repositoryId: null,
        context: {
          repo: work.repo,
          runId: row.runId,
          runAttempt: row.runAttempt,
          workflow: row.workflow,
          workflowPath: null,
          ...relayInputs({}),
          startedBy: null,
          triggeredBy: null,
        },
        jobName: row.name,
        pickJobId: null,
        decision: null,
        reason: `${NO_RUNNER}: ${reason}`,
      }).catch((error) => logCleanupError("record blocked pick", work, error)),
    createCheckRun(token, work.repo, pickAccessCheckRun(row.headSha, runUrl, reason)).catch(
      (error) => logCleanupError("post blocked check run", work, error),
    ),
  ]);
}

/** Posts the failed route check, or clears an earlier attempt's once the run routes. */
async function updateRouteCheck(
  env: Env,
  token: string,
  run: RunAttempt,
  failed: { reason: string } | null,
  { fix, repositoryId }: { fix?: FixLink; repositoryId: number | null },
) {
  if (failed) await createCheckRun(token, run.repo, noRouteCheckRun(run, failed.reason, fix));
  else if (
    repositoryId !== null &&
    (await hadUnroutableAttempt(createDb(env.DB), { ...run, repositoryId }))
  )
    await clearNoRouteChecks(token, run);
}

/** The dashboard page that fixes a pick with no runner, or none when the walk didn't run. */
function fixPage(env: Env, skipped: SkippedStep[]): FixLink | undefined {
  if (!skipped.length) return undefined;
  const page = noRunnerPage(skipped);
  return { name: PAGE_NAMES[page], url: `${dashboardUrl(env)}/${page}` };
}

const PAGE_NAMES = {
  usage: "Usage",
  runners: "Runners",
  router: "Router",
} as const;

// How long a job waits on its logs before it completes without them.
const JOB_LOGS_TIMEOUT_MS = 5_000;

// Sends a native job's steps and logs. Returns "sent", or why not, for the job's log line.
async function sendJobLogs(job: ClaimedJob, steps: StepLog[], startedAt: Date) {
  if (!job.resultsUrl) return "no results endpoint";
  if (steps.length === 0) return "no steps";
  try {
    await uploadJobLogs(
      {
        resultsUrl: job.resultsUrl,
        token: job.token,
        planId: job.message.plan.planId,
        jobId: job.message.jobId,
      },
      steps,
      { startedAt, completedAt: new Date() },
      AbortSignal.timeout(JOB_LOGS_TIMEOUT_MS),
    );
    return "sent";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
