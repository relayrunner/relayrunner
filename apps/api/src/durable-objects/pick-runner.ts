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
import { eq } from "drizzle-orm";
import { createDb, type Db, schema } from "../db/index.ts";
import {
  batchSize,
  batchRunners,
  type BatchEntry,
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

// One per queued `pick` job, addressed by job id. Acts as a one-job runner: registers a JIT runner
// on the `relayrunner` label, claims a job, and reports the route as its `runner` output without
// running any steps. GitHub hands a runner any pending job with its label, so the job it claims
// may be another repo's in the same org. A personal account has no org runners, so its runner
// registers on the job's own repo and can only claim that repo's jobs. The route is for the
// claimed job's own repo and run.
// A claimed job whose steps are RelayRunner checks (src/checks/native-checks.ts) is answered here instead:
// the check runs in this object and the job completes as passed or failed, with no route.
//
// Because the runner can take another job, or time out, the job it was made for could be left with
// no runner at all. So when a runner is done, it asks GitHub whether its own job is still queued and,
// if so, starts a replacement (afterAttempt). A job GitHub will never offer it, because the Default
// runner group leaves the repo out (src/routing/pick-access.ts), gets no runner at all: the reason goes to
// Activity and to a failed check run on the commit, and the object stops trying. The 15-minute sweep
// (src/routing/pick-sweep.ts) catches runs a deploy cut off, gives a job that used up its
// replacements one more runner each time, and removes pick runners left registered on GitHub.
//
// A relay it answered with a runner leaves a handoff (src/routing/pick-handoff.ts): its decision still
// has to be kept, and the jobs it sent to a hosted provider watched. That's stored before the answer
// and tried again until it's done. The object has one alarm for that and its next runner (`wake`).
export class PickRunner extends AppObject {
  // Idempotent: a redelivered or retried `queued` webhook for the same job does nothing.
  async start(work: PickWork): Promise<void> {
    if (await this.ctx.storage.get("started")) return;
    await this.schedule({ started: true, work, attempt: 1 }, Date.now());
  }

  /** Whether a runner for this job is waiting to start or still running. */
  async active(): Promise<boolean> {
    if (await this.ctx.storage.get("work")) return true;
    const runningSince = await this.ctx.storage.get<number>("runningSince");
    return runningSince !== undefined && Date.now() - runningSince < RUN_STALE_MS;
  }

  /** Where this job's pick stands and how many runners it has had, for operators. Changes nothing. */
  async pickState(): Promise<{ state: PickState; runners: number }> {
    const saved = await this.ctx.storage.get(["attempt", "settled", "blocked", "work"]);
    const runners = Number(saved.get("attempt") ?? 0);
    if (saved.get("settled")) return { state: "settled", runners };
    if (saved.get("blocked")) return { state: "blocked", runners };
    if (saved.get("work")) return { state: "scheduled", runners };
    return { state: (await this.active()) ? "running" : "idle", runners };
  }

  /**
   * Starts another runner for a relay the sweep found still queued, unless one is already active or
   * GitHub will never offer it the job. The runner checks the job is still queued before registering.
   * A job past MAX_ATTEMPTS gets one runner per sweep: GitHub can leave a job waiting for longer than
   * its first runners last, and hands it to a later one once it recovers.
   */
  async rescue(work: PickWork): Promise<RescueResult> {
    if (await this.ctx.storage.get("settled")) return "settled";
    if (await this.ctx.storage.get("blocked")) return "blocked";
    if (await this.active()) return "active";
    const attempt = ((await this.ctx.storage.get<number>("attempt")) ?? 1) + 1;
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
  private async schedule(next: { work: PickWork } & Record<string, unknown>, at: number) {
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
    const attempt = (await this.ctx.storage.get<number>("attempt")) ?? 1;
    const retries = (await this.ctx.storage.get<number>("transientRetries")) ?? 0;
    // A pick held for GitHub's rate limit may have waited up to an hour: check its job first.
    const held = ((await this.ctx.storage.get<number>("rateLimitHolds")) ?? 0) > 0;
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
  private async run(work: PickWork, attempt: number, retries = 0, held = false) {
    const startedAt = Date.now();
    let outcome: Record<string, unknown> = { result: "no-job" };
    let token: string | undefined;
    let scope: RunnerScope | undefined;
    let runnerId: number | undefined;
    let client: RunnerClient | undefined;
    // The note that the claimed job is a native check, while it saves.
    let noted: Promise<void> | undefined;
    let stage: PickStage = "token";
    // Set when GitHub answered the pick with its rate limit: every call is refused until it resets.
    let rateLimitWait: number | null = null;
    // Whether the runner claimed the job it was made for. Unset until it claims one.
    let claimed: "own" | "other" | "unknown" | undefined;
    try {
      [token, scope] = await Promise.all([
        workspaceInstallationToken(this.env, work.workspaceId, work.installationId),
        installationRunnerScope(createDb(this.env.DB), work.installationId, work.repo),
      ]);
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
      // The runner registers on the job's own repo, so no org runner group can keep the job from
      // it, and it can't take another repo's relay job. When GitHub refuses the repo, it falls
      // back to the org's Default group. A runner GitHub will never hand this job to would wait 4
      // minutes for nothing, so before that fallback the first runner, and any the sweep starts past
      // MAX_ATTEMPTS, checks that the group allows the repo, and says why when it doesn't.
      stage = "register";
      // Read while the runner registers, which it doesn't depend on. A failure is the pick's only
      // once it's awaited below, so until then it mustn't count as unhandled.
      const versionRead = latestRunnerVersion({ db: createDb(this.env.DB) });
      versionRead.catch(() => {});
      const minted = await mintRepoFirst(
        token,
        work.repo,
        {
          name: pickRunnerName(work.jobId, attempt + retries),
          labels: [RELAYRUNNER_LABEL],
        },
        {
          fallbackScope: async () => scope!,
          log: {
            msg: "relayrunner pick runner registered on the org",
            jobId: work.jobId,
            installationId: work.installationId,
            attempt,
          },
          beforeFallback: async () => {
            // The sweep's runners check too: the first one may have been cut off before it could.
            if (attempt > 1 && attempt <= MAX_ATTEMPTS) return;
            const blocked = await blockedByRunnerGroup(this.env, token!, work).catch((error) => {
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
        await reportBlocked(this.env, token!, work, error.reason);
        return null;
      });
      if (!minted) return;
      const { jit } = minted;
      scope = minted.scope;
      runnerId = jit.runnerId;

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
        const startedAt = new Date();
        // While the check runs, so it's known by the time the run finishes or another of its jobs
        // gets stuck.
        if (claimedId !== null && nativeJob(job.message.steps))
          noted = recordNativeCheckJob(createDb(this.env.DB), claimedId);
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
        if (native) {
          // A native check: answer it here instead of routing it. Nothing runs on a VM.
          const { result } = native;
          // The steps and their logs go up before the job completes, while its token still works.
          // A job without them is still answered, so a failure here is only logged.
          const logs = await sendJobLogs(
            job,
            jobStepLogs(
              jobSteps(job.message.steps),
              reports,
              result.ok ? undefined : result.reason,
            ),
            startedAt,
          );
          await completeJob(this.env, work, client, job, result.ok ? "succeeded" : "failed", {
            error: result.ok ? undefined : result.reason,
            annotations: result.annotations,
          });
          outcome = {
            result: result.ok ? "check_passed" : "check_failed",
            checks: native.checks,
            reason: result.ok ? undefined : result.reason,
            lint: lintLog,
            logs,
          };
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
        } else {
          const picked = await outlastOverload(() =>
            pickRunner(
              this.env,
              token!,
              work.installationId,
              job.message.contextData,
              job.message.jobDisplayName,
            ),
          ).catch((error: unknown) => {
            logUnanswered(work, error);
            return {
              runner: null,
              reason: `${NO_RUNNER}: RelayRunner had a problem and couldn't pick one. ${RERUN}`,
              errored: true,
            };
          });
          // A relay with `jobs` keeps a decision per job it routed (src/routing/relay-batch.ts).
          const { record, records, ...pick } = {
            record: undefined,
            records: undefined,
            ...picked,
          };
          // Fail fast without a runner: the job that needs the relay doesn't start. Its log and the
          // run's summary say why, since no step of its own ran to print anything.
          let fix: FixLink | undefined;
          let logs: string | undefined;
          if (pick.runner === null) {
            fix = fixPage(this.env, "skipped" in pick ? pick.skipped : []);
            const steps = noRunnerLogs(jobSteps(job.message.steps), pick.reason, fix);
            logs = await sendJobLogs(job, steps, startedAt);
          }
          const relay = job.message.jobDisplayName || null;
          const picks = record
            ? [{ ...record, jobName: relay, pickJobId: job.message.jobId || null }]
            : (records ?? []).map(({ name, record }) => ({
                ...record,
                jobName: name,
                // One decision per routed job, apart from each other and from a relay of its own.
                pickJobId: job.message.jobId ? `${job.message.jobId}:${name}` : null,
              }));
          // Stored before the answer, since GitHub queues the routed jobs right after it.
          const handoff = pick.runner
            ? await newHandoff(createDb(this.env.DB), picks, {
                name: relay,
                jobId: claimedId,
                own: claimed === "own",
                installationId: work.installationId,
              })
            : null;
          const handoffKey =
            handoff && job.message.jobId
              ? await this.keepHandoff(`${HANDOFF}${job.message.jobId}`, handoff)
              : null;
          // When this throws, GitHub may still have taken the answer: the stored handoff asks it.
          await completeJob(
            this.env,
            work,
            client,
            job,
            pick.runner ? "succeeded" : "failed",
            pick.runner
              ? {
                  outputs:
                    "runners" in pick && pick.runners
                      ? { runners: pick.runners }
                      : { runner: pick.runner },
                }
              : { error: pick.reason },
          );
          const confirmedAt = Date.now();
          outcome = {
            result: pick.runner ? "routed" : "no_runner",
            ...pick,
            logs,
          };
          // The answer may have taken minutes, and the token it started with may be about to expire.
          token = await workspaceInstallationToken(
            this.env,
            work.workspaceId,
            work.installationId,
          ).catch(() => token!);
          // The pull request's checks list says why too, and a re-run that routes clears it. It runs
          // after the pick is done, and a failure only loses the check. Not for a pick that errored:
          // it has no recorded decision, so a re-run wouldn't know there's a check to clear.
          const target = routeCheckTarget(job.message.contextData);
          if (target && !("errored" in pick))
            this.ctx.waitUntil(
              updateRouteCheck(this.env, token, target, pick.runner === null ? pick : null, {
                fix,
                repositoryId: (record ?? records?.[0]?.record)?.repositoryId ?? null,
              }).catch((error) => logCleanupError("route check", work, error)),
            );
          // The relay is already answered. A failed relay sent no job anywhere, so losing its decision
          // only loses the Activity page's explanation.
          if (handoff) await this.finishHandoff(handoffKey, { ...handoff, confirmedAt });
          else
            await recordPicks(createDb(this.env.DB), relay, picks).catch((error) =>
              log.error("pick.not_recorded", "pick not recorded", { jobId: work.jobId, error }),
            );
        }
        outcome = {
          ...outcome,
          claimedJob: job.message.jobDisplayName,
          runnerLabels: jit.labels,
          claimed,
        };
        runnerId = undefined; // GitHub removes a JIT runner once its job is done.
      }
    } catch (error) {
      if (holdsForRateLimit(stage)) rateLimitWait = rateLimitWaitMs(error);
      outcome = {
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
    } finally {
      // Also when GitHub never confirmed the check's answer: it's still a check.
      await noted;
      await client?.closeSession().catch((error) => logCleanupError("close session", work, error));
      // A runner left registered shows as idle on GitHub, and GitHub can hand it a job nobody will
      // take. Try twice; the sweep removes any that are still left.
      if (token && scope && runnerId !== undefined) {
        const id = runnerId;
        const at = scope;
        const remove = () => deleteRunner(token!, at, id);
        await remove()
          .catch(remove)
          .catch((error) => logCleanupError("delete runner", work, error));
      }
    }
    annotate({
      "relayrunner.pick.result": String(outcome.result),
      "relayrunner.runner": typeof outcome.runner === "string" ? outcome.runner : undefined,
    });
    const next = await this.nextStep(work, attempt, retries, token, outcome, rateLimitWait);
    // The pick's wide event: one per pick runner, with how it ended and whether a replacement
    // runner follows (`next`).
    // An error is only an error once nothing follows it. A replacement runner (`rearm`) tries the
    // job again and a finished job (`done`) needs nothing more; after a transient failure (GitHub
    // 5xx, D1 overloaded) the sweep picks up a job left waiting. Those are warnings. Giving up on
    // the job is the error, and so is a claimed job whose answer didn't get through.
    const recovers =
      !outcome.unanswered &&
      (next === "rearm" ||
        next === "retry" ||
        next === "held" ||
        next === "done" ||
        (next !== "give_up" && outcome.transient === true));
    const level = outcome.result !== "error" ? log.info : recovers ? log.warn : log.error;
    level("pick.finished", "pick finished", {
      ...outcome,
      next,
      durationMs: Date.now() - startedAt,
      ...queuedFor(work),
    });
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
    outcome: Record<string, unknown>,
    rateLimitWait: number | null,
  ): Promise<"rearm" | "retry" | "held" | "done" | "give_up" | undefined> {
    if (rateLimitWait !== null && (await this.holdForRateLimit(work, attempt, rateLimitWait)))
      return "held";
    // The runner claimed its own job, so the job has started and no other runner can get it, even
    // when its answer failed: no replacement, and no 10-second recheck keeping this object awake.
    if (outcome.claimed === "own") return "done";
    if (outcome.transient === true && retries < MAX_TRANSIENT_RETRIES)
      return this.retryTransient(work, attempt, retries + 1);
    if (!token) return undefined;
    try {
      return await this.rearmIfQueued(work, attempt, token);
    } catch (error) {
      // The last attempt checks the job with GitHub, which the limit refused. The job stays where
      // GitHub has it, so nothing else starts a runner for it.
      const wait = rateLimitWaitMs(error);
      if (wait === null) throw error;
      if (await this.holdForRateLimit(work, attempt, wait)) return "held";
      logCleanupError("check job status", work, error);
      return undefined;
    }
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

  // The job's status: from its webhooks once they say it started, else from GitHub.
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

  // The runner may have taken another job, or none: if its own job is still queued, nothing else
  // will come for it, so start a replacement. Usually the job's own webhook has already said it
  // started. When it hasn't, the replacement starts after RECHECK_AFTER_MS and checks again first,
  // by which time the webhook has usually arrived, so GitHub is rarely asked.
  private async rearmIfQueued(
    work: PickWork,
    attempt: number,
    token: string,
  ): Promise<"rearm" | "done" | "give_up" | undefined> {
    let status: string | null;
    try {
      // After the last attempt nothing checks again, so GitHub decides whether to give up.
      status =
        attempt >= MAX_ATTEMPTS
          ? await this.jobStatus(token, work)
          : await startedJobStatus(createDb(this.env.DB), work.jobId);
    } catch (error) {
      // A spent limit is not the job's answer: the caller holds the relay until it resets.
      if (rateLimitWaitMs(error) !== null) throw error;
      logCleanupError("check job status", work, error);
      return;
    }
    // Null before the last attempt: no webhook has said it started yet.
    const next =
      status === null && attempt < MAX_ATTEMPTS ? "rearm" : afterAttempt(status, attempt);
    if (next === "done") return next;
    if (next === "give_up") {
      log.warn("pick.gave_up", "pick gave up", {
        jobId: work.jobId,
        repo: work.repo,
        attempt,
        ...queuedFor(work),
      });
      return next;
    }
    await this.schedule({ work, attempt: attempt + 1 }, Date.now() + RECHECK_AFTER_MS);
    return next;
  }
}

// How long the relay has been queued on GitHub, for time-to-claim and stuck-relay panels.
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

type PickInfo = Omit<PickRecord, "jobName" | "pickJobId">;

// Where the claimed pick job's run goes. Only a repo of a workspace's installation reaches the
// workspace's Router, which walks the runner order. Anything we can't place gets no runner and a
// reason, and the relay fails. `record` is what the Activity page keeps (no workspace, no record).
async function pickRunner(
  env: Env,
  token: string,
  installationId: number,
  contextData: unknown,
  jobDisplayName?: string | null,
) {
  const parsed = jobContext(contextData);
  if (!parsed)
    return {
      runner: null,
      reason: `${NO_RUNNER}: RelayRunner couldn't read this job's repository and run.`,
    };
  const db = createDb(env.DB);
  // The GitHub lookup and the installation read don't depend on each other.
  let [context, { installation, workspaceId }] = await Promise.all([
    resolveTriggeredBy(token, parsed),
    findInstallationAndWorkspace(db, installationId),
  ]);
  if (!installation || !workspaceId)
    return {
      runner: null,
      reason: `${NO_RUNNER}: RelayRunner hasn't set up a workspace for this GitHub App installation yet.`,
      repo: context.repo,
    };
  // A suspended installation keeps its workspace but takes no jobs.
  if (installation.suspendedAt)
    return {
      runner: null,
      reason: `${NO_RUNNER}: this GitHub App installation is suspended.`,
      repo: context.repo,
    };
  const repo = await findRepo(db, installationId, context.repo);
  if (!repo) {
    const reason = `${NO_RUNNER}: RelayRunner doesn't have access to ${context.repo}.`;
    return {
      runner: null,
      reason,
      repo: context.repo,
      record: {
        workspaceId,
        repositoryId: null,
        context,
        decision: null,
        reason,
      } satisfies PickInfo,
    };
  }
  // A relay that routes several jobs (its `jobs` input) and can't be read fails with the reason.
  const batch = relayBatch(contextData);
  if (batch && "error" in batch) {
    const reason = `${NO_RUNNER}: ${batch.error}.`;
    return {
      runner: null,
      reason,
      repo: context.repo,
      record: {
        workspaceId,
        repositoryId: repo.id,
        context,
        decision: null,
        reason,
      } satisfies PickInfo,
    };
  }
  // An evaluation's run (src/reports/evaluations.ts) goes to the evaluated provider, whatever the runner
  // order says. It keeps no route decision, so it stays out of the Router's numbers and retries.
  const evaluation = await evaluationRunner(db, repo.id, context);
  if (evaluation) {
    log.info("pick.evaluation", "evaluation pick", {
      evaluationId: evaluation.evaluationId,
      repo: context.repo,
      runId: context.runId,
      runAttempt: context.runAttempt,
      label: evaluation.label,
    });
    return {
      runner: evaluation.label,
      ...(batch && {
        runners: batchRunners(
          batch.entries,
          Array.from({ length: batchSize(batch.entries) }, () => evaluation.label),
        ),
      }),
      step: evaluation.provider,
      skipped: [],
      notInOrder: [],
      repo: context.repo,
      runId: context.runId,
      runAttempt: context.runAttempt,
      private: repo.private,
      ...relayInputs(context),
    };
  }
  // An automatic retry's attempt is credited to the App, so it keeps the starter of the attempt it
  // retried, for Activity and for whose machines go first. "Only me" machines take it either way:
  // it's a re-run of a run their owner started.
  const retry = await retryOf(db, repo.id, context.runId, context.runAttempt);
  if (retry) context = { ...context, triggeredBy: retry.triggeredBy };
  const job = { env, db, workspaceId, installationId, repo, retry };
  if (!batch) {
    const { decision, context: routed } = await routeJob(job, context, relayJobOf(jobDisplayName));
    return {
      ...decision,
      repo: routed.repo,
      runId: routed.runId,
      runAttempt: routed.runAttempt,
      private: repo.private,
      ...relayInputs(routed),
      record: {
        workspaceId,
        repositoryId: repo.id,
        context: routed,
        decision,
        reason: decision.runner === null ? decision.reason : null,
      } satisfies PickInfo,
    };
  }
  return routeBatch(job, context, contextData, batch.entries);
}

interface PickJob {
  env: Env;
  db: Db;
  workspaceId: string;
  installationId: number;
  repo: { id: number; private: boolean };
  retry: Awaited<ReturnType<typeof retryOf>>;
}

// Walks the runner order for one job: a relay's own, or one entry of its `jobs` (`batch`). An auto
// relay's `auto` inputs become labels of the job's size first, so the walk shows what it got.
// `legs` routes that many runners with one size lookup, for an entry's matrix legs.
async function routeJob(
  { env, db, workspaceId, installationId, repo, retry }: PickJob,
  context: JobContext,
  relayJob: string,
  { batch = false, legs = 1, counted = true } = {},
): Promise<{ decision: RouteDecision; decisions: RouteDecision[]; context: JobContext }> {
  const auto = isAutoRelay(context, context.shape)
    ? await autoPick(db, {
        workspaceId,
        repositoryId: repo.id,
        context,
        relayJob,
        private: repo.private,
      })
    : null;
  if (auto) context = { ...context, ...auto.inputs };
  // A relay that names labels runs on them; its row only lists it on the Router page as pinned.
  // Written alongside the route, and a failed write never fails the pick.
  const pinned = auto
    ? null
    : touchPinnedJob(db, {
        workspaceId,
        repositoryId: repo.id,
        context,
        relayJob,
        inputs: relayInputs(context),
      }).catch((error: unknown) =>
        log.warn("pick.pinned_job", "couldn't list a pinned job", {
          repo: context.repo,
          error: String(error),
        }),
      );
  const decisions: RouteDecision[] = [];
  // One at a time, so each leg sees the slots and caps the one before it took.
  for (let leg = 0; leg < legs; leg++) {
    // Only a relay's first leg counts toward the workspace's relay limits.
    const counts = counted && leg === 0;
    const job: PickedJob = {
      workspaceId,
      installationId,
      repositoryId: repo.id,
      repo: context.repo,
      runId: context.runId,
      ...relayInputs(context),
      private: repo.private,
      startedBy: context.startedBy,
      triggeredBy: context.triggeredBy,
      runAttempt: context.runAttempt,
      retry,
      size: auto?.size,
      first: auto?.first,
      platform: auto?.platform,
      cpus: context.shape?.cpus,
      ...(context.router && { router: context.router }),
      ...(batch && { batch: true as const }),
      ...(!counts && { uncounted: true as const }),
      // The same for every try, so the Router routes the job once even when its answer got lost.
      routeId: newRouteId(),
    };
    decisions.push(
      await retryObjectCall<RouteDecision>(
        async () => env.ROUTER.getByName(workspaceId).route(job, retryDeadline()),
        "Router",
      ),
    );
  }
  await pinned;
  return { decision: decisions[0]!, decisions, context };
}

// A relay with `jobs`: each entry walks the runner order like a relay of its own, under the name
// `relay-<entry>` on the Router page, where `relayrunner init` would put its relay. The relay passes
// with every runner in its `runners` output, or fails naming each entry that got none.
async function routeBatch(
  job: PickJob,
  context: JobContext,
  contextData: unknown,
  entries: BatchEntry[],
) {
  const legs: { name: string; decision: RouteDecision; context: JobContext }[] = [];
  for (const [i, entry] of entries.entries()) {
    const own = jobContext(contextData, entry.inputs) ?? context;
    const { decisions, context: routed } = await routeJob(
      job,
      { ...own, startedBy: context.startedBy, triggeredBy: context.triggeredBy },
      `relay-${entry.name}`,
      { batch: true, legs: entry.count ?? 1, counted: i === 0 },
    );
    decisions.forEach((decision, leg) =>
      legs.push({
        name: legName(entry.name, entry.count === undefined ? undefined : leg),
        decision,
        context: routed,
      }),
    );
  }
  const failed = legs.flatMap(({ name, decision }) =>
    decision.runner === null ? [{ name, reason: decision.reason, skipped: decision.skipped }] : [],
  );
  const shared = {
    batch: true as const,
    repo: context.repo,
    runId: context.runId,
    runAttempt: context.runAttempt,
    private: job.repo.private,
    jobs: legs.map(({ name, decision }) => ({
      name,
      step: decision.runner ? decision.step : null,
    })),
  };
  const outcome = failed.length
    ? {
        runner: null,
        reason: `${NO_RUNNER} for ${failed
          .map(({ name, reason }) => `${name} (${reason.replace(`${NO_RUNNER}: `, "")})`)
          .join("; ")}`,
        skipped: failed.flatMap(({ skipped }) => skipped),
      }
    : {
        runner: `${legs.length} runners`,
        runners: batchRunners(
          entries,
          legs.map(({ decision }) => decision.runner!),
        ),
      };
  return {
    ...outcome,
    ...shared,
    records: legs.map(({ name, decision, context: routed }) => ({
      name,
      record: {
        workspaceId: job.workspaceId,
        repositoryId: job.repo.id,
        context: routed,
        decision,
        reason: decision.runner === null ? decision.reason : null,
      } satisfies PickInfo,
    })),
  };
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
