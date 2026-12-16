// Provider evaluations: try a hosted provider on one of a workspace's workflows without touching
// its Router.
//
// 1. startEvaluation writes an `evaluation` row, then dispatches the workflow on the repo's default
//    branch with the App's Actions write permission. GitHub answers with the run's id, which the
//    row keeps.
// 2. Every relay job in that run asks the gateway where to go as usual; the pick
//    (evaluationRunner) sees the run is an evaluation's and answers the evaluation's label instead
//    of walking the runner order. The pick isn't kept as a route decision, so evaluation runs stay
//    out of the Router's numbers and automatic retries.
// 3. When an attempt finishes, advanceEvaluation re-runs every job of the run as the next attempt,
//    until it has `runs` of them. Every attempt runs the same commit, one after another: the first
//    shows a cold cache, the rest a warm one.
// 4. evaluationReport compares the attempts with the workflow's recent passing runs on the
//    default branch (the baseline), for the whole workflow and per job, split into waiting for a
//    runner and running.
//
// Workflows change only by hand: a workflow needs `workflow_dispatch` and relay jobs before it can
// be evaluated, and the dashboard shows what to add. An evaluation whose workflow lacks
// workflow_dispatch waits, and the next push that runs the workflow dispatches it again
// (resumeWaitingEvaluations).
//
// A repo that doesn't route the workflow on its default branch is evaluated on a branch instead:
// `relayrunner benchmark` commits the relay jobs and a push trigger for that branch, starts the
// evaluation with the branch and commit, then pushes. Step 1 then waits for that push's run
// rather than dispatching, and adopts it as attempt 1 from whichever comes first: the run's
// `requested` event (resumeWaitingEvaluations), its first relay job (evaluationRunner), or GitHub's
// run list when it started before the evaluation (startEvaluation). Steps 2 to 4 are the same.

import { minuteRate } from "./provider-report.ts";
import { billedMinutes } from "./runner-rates.ts";
import { inWorkspace, PICK } from "./job-sql.ts";
import {
  HOSTED_PROVIDER_IDS,
  labelForSize,
  listRate,
  type HostedProviderId,
  type PriceBook,
  providerPlans,
  runnerSize,
} from "@relayrunner/providers";
import { AppError } from "@relayrunner/errors";
import type { RelayInputs } from "@relayrunner/runner-order";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { and, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  cancelRun,
  dispatchWorkflow,
  findDispatchedRun,
  findPushRun,
  rerunRun,
} from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { repoDefaultBranch, userCanReadRepo } from "../github/repos-api.ts";
import { inWorkspace as machineInWorkspace } from "../machines/machines.ts";
import { loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { hostedRunner } from "../ingest/runner-waits.ts";
import { DAY_MS } from "../time.ts";
import type { JobContext } from "../routing/routing.ts";
import { log } from "../log.ts";
import { cached } from "../report-cache.ts";
import { errorMessage } from "../errors.ts";
import { enqueueOperatorPing } from "../operator/ping-queue.ts";
import {
  ACTIVE_STATES,
  EVALUATION_RUNS,
  RECENT_DAYS,
  type AttemptJob,
  type BaselineFrom,
  type Attempt,
  type EvaluationReport,
  type EvaluationState,
  type EvaluationWorkflow,
  type RecentEvaluation,
  type Split,
} from "@relayrunner/api-types";

const table = schema.evaluation;

type WorkflowRunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;
const runs = schema.workflowRun;
const jobs = schema.jobTiming;

/** How far back the workflow list and the baseline look. */
export const BASELINE_DAYS = 14;
/** How many recent passing runs make the baseline. */
export const BASELINE_RUNS = 20;
/** How long the workflow list's baseline medians are kept. */
const BASELINE_KEPT_MS = 10 * 60_000;

// A label like RunsOn's carries the run id, which isn't known before the dispatch, and GitHub's own
// runners aren't something to evaluate against themselves.
export const EVALUABLE_PROVIDERS: readonly HostedProviderId[] = HOSTED_PROVIDER_IDS.filter(
  (id) => id !== "runs-on" && labelForSize(id, 2, 0) !== null,
);

export const isEvaluable = (provider: string): provider is HostedProviderId =>
  (EVALUABLE_PROVIDERS as readonly string[]).includes(provider);

/**
 * The `provider` of an evaluation that runs on one of its starter's own connected machines rather
 * than a hosted provider. Its jobs go to that machine through the Router (Router.route with
 * `evaluationMachineId`), and its runs cost nothing.
 */
export const MACHINE = "machine";

// ---- Workflows to pick from ----------------------------------------------------------------------

/** The workspace's workflows that ran lately, busiest first. */
export async function evaluationWorkflows(
  db: Db,
  workspaceId: string,
  now = Date.now(),
): Promise<EvaluationWorkflow[]> {
  const since = now - BASELINE_DAYS * DAY_MS;
  const rows = await db.all<{
    repository_id: number;
    repository: string;
    workflow: string | null;
    path: string;
    runs: number;
    baseline_runs: number;
    pull_request_runs: number;
    dispatched: number;
    relayed: number;
    private: number | null;
  }>(sql`
    select ${runs.repositoryId} as repository_id, max(${runs.repositoryFullName}) as repository,
      max(${runs.workflowName}) as workflow, ${runs.workflowPath} as path,
      sum(${runs.runAttempt} = 1) as runs,
      sum(${runs.conclusion} = 'success' and ${runs.headBranch} = ${runs.defaultBranch}
        and ${runs.event} <> 'workflow_dispatch') as baseline_runs,
      sum(${runs.conclusion} = 'success' and ${runs.event} = 'pull_request') as pull_request_runs,
      max(${runs.event} = 'workflow_dispatch') as dispatched,
      max(exists (select 1 from ${jobs} where ${jobs.runId} = ${runs.id}
        and ${jobs.runAttempt} = ${runs.runAttempt} and ${PICK})
        -- An evaluation's own run says nothing about how the workflow runs day to day: a branch
        -- evaluation's push run has relay jobs that the default branch doesn't.
        and not exists (select 1 from ${table} where ${table.repositoryId} = ${runs.repositoryId}
          and ${table.runId} = ${runs.id})) as relayed,
      (select ${schema.githubRepository.private} from ${schema.githubRepository}
        where ${schema.githubRepository.id} = ${runs.repositoryId}) as private
    from ${runs}
    where ${inWorkspace(workspaceId, runs.installationId)} and ${runs.runStartedAt} >= ${since}
      and ${runs.workflowPath} is not null
    group by ${runs.repositoryId}, ${runs.workflowPath}`);
  // Every workflow's baseline in two reads, however many workflows the workspace has, kept a few
  // minutes since a typical run time barely moves between visits.
  const medians = new Map(
    await cached(`evaluation-baselines:${workspaceId}`, BASELINE_KEPT_MS, async () => [
      ...(await baselineMedians(db, await baselineRuns(db, workspaceId, now))),
    ]),
  );
  return rows
    .map((row) => ({
      repositoryId: row.repository_id,
      repository: row.repository,
      workflow: row.workflow,
      path: row.path,
      runs: Number(row.runs),
      baselineRuns: Number(row.baseline_runs) || Number(row.pull_request_runs),
      medianMs: medians.get(workflowKey(row.repository_id, row.path)) ?? null,
      relayed: Boolean(row.relayed),
      dispatched: Boolean(row.dispatched),
      private: Boolean(row.private),
    }))
    .sort((a, b) => b.runs - a.runs || a.path.localeCompare(b.path));
}

// ---- Starting and stopping -----------------------------------------------------------------------

export interface StartRequest {
  workspaceId: string;
  installationId: number;
  userId: string | null;
  repositoryId: number;
  workflowPath: string;
  provider: string;
  vcpus: number;
  /** The workflow's name, when the dashboard knows it from GitHub rather than from runs. */
  workflowName?: string | null;
  /** The machine to run on, with provider MACHINE: one the starter connected themselves. */
  machineId?: string | null;
  /**
   * A branch and the commit about to be pushed to it, from `relayrunner benchmark`: attempt 1 is
   * that push's run instead of a dispatch on the default branch.
   */
  push?: { branch: string; sha: string };
}

/**
 * Writes the evaluation, then dispatches its workflow. The row exists before GitHub can queue the
 * run, so the run's first relay job finds it (evaluationRunner waits for the run id briefly).
 */
export async function startEvaluation(env: Env, db: Db, request: StartRequest) {
  const onMachine = request.provider === MACHINE;
  if (!onMachine && !isEvaluable(request.provider))
    throw new AppError("INVALID_REQUEST", { message: "That provider can't be evaluated." });
  // A machine's jobs get their label from the Router when they're picked.
  const label = onMachine ? "" : labelForSize(request.provider, request.vcpus, 0);
  if (label === null)
    throw new AppError("INVALID_REQUEST", { message: "That size isn't offered." });
  const repo = await db
    .select({
      fullName: schema.githubRepository.fullName,
      private: schema.githubRepository.private,
    })
    .from(schema.githubRepository)
    .where(
      and(
        eq(schema.githubRepository.id, request.repositoryId),
        eq(schema.githubRepository.installationId, request.installationId),
        isNull(schema.githubRepository.removedAt),
      ),
    )
    .get();
  if (!repo) throw new AppError("NOT_FOUND", { message: "RelayRunner can't see that repo." });
  // Anyone who can open a pull request could run code on a machine through a public repo.
  if (onMachine && !repo.private) throw new AppError("EVALUATION_MACHINE_PUBLIC_REPO");
  await expirePushWaits(db, request.repositoryId, request.workflowPath);
  const active = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.repositoryId, request.repositoryId),
        eq(table.workflowPath, request.workflowPath),
        inArray(table.state, ACTIVE_STATES),
      ),
    )
    .get();
  if (active) throw new AppError("EVALUATION_ACTIVE");

  const token = await appInstallationToken(env, request.installationId);
  const machine = onMachine ? await evaluatedMachine(env, db, request, token, repo.fullName) : null;
  const ref = request.push?.branch ?? (await repoDefaultBranch(token, repo.fullName));
  const latestName = await db
    .select({ name: runs.workflowName })
    .from(runs)
    .where(
      and(eq(runs.repositoryId, request.repositoryId), eq(runs.workflowPath, request.workflowPath)),
    )
    .orderBy(desc(runs.githubUpdatedAt))
    .get();
  const id = crypto.randomUUID();
  await db.insert(table).values({
    id,
    workspaceId: request.workspaceId,
    installationId: request.installationId,
    repositoryId: request.repositoryId,
    repositoryFullName: repo.fullName,
    workflowPath: request.workflowPath,
    workflowName: latestName?.name ?? request.workflowName ?? null,
    provider: request.provider,
    vcpus: machine?.cpus ?? request.vcpus,
    label,
    machineId: machine?.id ?? null,
    ref,
    headSha: request.push?.sha ?? null,
    runs: EVALUATION_RUNS,
    state: request.push ? "waiting" : "dispatching",
    startedById: request.userId,
  });
  await Promise.all([
    enqueueOperatorPing({ kind: "evaluation", evaluationId: id }),
    startEvaluationWorkflow(env, id),
  ]);

  if (request.push) await lookForPushRun(env, db, id);
  else await dispatch(env, db, id);
  return id;
}

/**
 * The machine a MACHINE evaluation runs on, checked before anything is dispatched: one the starter
 * connected themselves, in this workspace, not paused and online now, whose owner can read the
 * repo. Its runs are started by the App, so the machine's sharing setting can't vouch for them the
 * way it does for its owner's own runs; this check stands in for it.
 */
async function evaluatedMachine(
  env: Env,
  db: Db,
  request: StartRequest,
  token: string,
  repo: string,
) {
  if (!request.machineId || !request.userId) throw new AppError("INVALID_REQUEST");
  const row = await db
    .select({
      id: schema.machine.id,
      userId: schema.machine.userId,
      pausedAt: schema.machine.pausedAt,
      cpuCores: schema.machine.cpuCores,
      githubId: schema.account.accountId,
    })
    .from(schema.machine)
    .leftJoin(
      schema.account,
      and(
        eq(schema.account.userId, schema.machine.userId),
        eq(schema.account.providerId, "github"),
      ),
    )
    .where(
      and(
        eq(schema.machine.id, request.machineId),
        eq(schema.machine.source, "connect"),
        isNull(schema.machine.revokedAt),
        machineInWorkspace(db, request.workspaceId),
      ),
    )
    .get();
  if (!row)
    throw new AppError("NOT_FOUND", { message: "There's no such machine in this workspace." });
  if (row.userId !== request.userId) throw new AppError("EVALUATION_MACHINE_NOT_YOURS");
  if (row.pausedAt) throw new AppError("EVALUATION_MACHINE_PAUSED");
  const githubId = Number(row.githubId);
  if (!Number.isSafeInteger(githubId) || !(await userCanReadRepo(token, repo, githubId)))
    throw new AppError("EVALUATION_MACHINE_NO_ACCESS");
  const status = await env.MACHINE_LINK.getByName(row.id).status();
  if (!status.online) throw new AppError("EVALUATION_MACHINE_OFFLINE");
  return { id: row.id, cpus: row.cpuCores ?? 0 };
}

export interface EvaluableMachine {
  id: string;
  name: string;
  os: string | null;
  arch: string | null;
  /** The OS of its VM for isolated jobs, such as a Mac's Linux VM, or null without one. */
  isolatedOs: string | null;
  cpuCores: number | null;
  paused: boolean;
  online: boolean;
  slots: number;
  running: number;
}

/** A person's own connected machines in a workspace, for picking one to benchmark. */
export async function evaluableMachines(
  env: Env,
  db: Db,
  workspaceId: string,
  userId: string,
): Promise<EvaluableMachine[]> {
  const rows = await db
    .select({
      id: schema.machine.id,
      name: schema.machine.name,
      os: schema.machine.os,
      arch: schema.machine.arch,
      isolatedOs: schema.machine.isolatedOs,
      cpuCores: schema.machine.cpuCores,
      pausedAt: schema.machine.pausedAt,
    })
    .from(schema.machine)
    .where(
      and(
        eq(schema.machine.userId, userId),
        eq(schema.machine.source, "connect"),
        isNull(schema.machine.revokedAt),
        sql`${schema.machine.tokenHash} is not null`,
        machineInWorkspace(db, workspaceId),
      ),
    )
    .orderBy(schema.machine.name);
  return Promise.all(
    rows.map(async ({ pausedAt, ...row }) => {
      const status = await env.MACHINE_LINK.getByName(row.id).status();
      return {
        ...row,
        paused: pausedAt !== null,
        online: status.online,
        slots: status.slots,
        running: status.running,
      };
    }),
  );
}

// Why an evaluation that never got its run ended: a branch evaluation's push never ran the
// workflow, or the workflow never got its workflow_dispatch trigger.
const PUSH_NEVER_RAN = "The push never started the workflow.";
const NO_DISPATCH = "workflow_dispatch was never added.";

/** How long a branch evaluation waits for its push's run before it gives up. */
const PUSH_WAIT_MS = 15 * 60 * 1000;

/**
 * Makes `runId` attempt 1 of the branch evaluation waiting for the push of `sha`, if one is.
 * Claiming only a row with no run yet means the run event, the relay job and the run list can
 * race, and the first one wins.
 */
async function adoptPushRun(
  db: Db,
  repositoryId: number,
  workflowPath: string,
  sha: string,
  runId: number,
) {
  const [row] = await db
    .update(table)
    .set({ runId, state: "running", attempt: 1, error: null })
    .where(
      and(
        eq(table.repositoryId, repositoryId),
        eq(table.workflowPath, workflowPath),
        eq(table.headSha, sha.toLowerCase()),
        eq(table.state, "waiting"),
        isNull(table.runId),
      ),
    )
    .returning({
      id: table.id,
      provider: table.provider,
      label: table.label,
      machineId: table.machineId,
    });
  return row ?? null;
}

/** For a branch evaluation started after its push: adopt the run GitHub already lists. */
async function lookForPushRun(env: Env, db: Db, id: string) {
  const row = await db.select().from(table).where(eq(table.id, id)).get();
  if (!row?.headSha || row.state !== "waiting") return;
  const token = await appInstallationToken(env, row.installationId);
  const runId = await findPushRun(
    token,
    row.repositoryFullName,
    row.workflowPath,
    row.ref,
    row.headSha,
  ).catch(() => null);
  if (runId) await adoptPushRun(db, row.repositoryId, row.workflowPath, row.headSha, runId);
}

/** Fails a workflow's branch evaluations whose push never ran it, so a new one can start. */
async function expirePushWaits(
  db: Db,
  repositoryId: number,
  workflowPath: string,
  now = Date.now(),
) {
  await db
    .update(table)
    .set({
      state: "failed",
      error: PUSH_NEVER_RAN,
      finishedAt: new Date(now),
    })
    .where(
      and(
        eq(table.repositoryId, repositoryId),
        eq(table.workflowPath, workflowPath),
        eq(table.state, "waiting"),
        sql`${table.headSha} is not null`,
        lt(table.createdAt, new Date(now - PUSH_WAIT_MS)),
      ),
    );
}

/** How long a waiting evaluation keeps looking for its workflow_dispatch trigger. */
const WAITING_MS = DAY_MS;

/**
 * Dispatches an evaluation's workflow and keeps its run id. A workflow without workflow_dispatch
 * leaves it waiting (no_dispatch) for someone to add the trigger; any other refusal fails it.
 */
export async function dispatch(env: Env, db: Db, id: string) {
  const row = await db.select().from(table).where(eq(table.id, id)).get();
  if (!row || (row.state !== "dispatching" && row.state !== "waiting")) return;
  // A branch evaluation's attempt 1 is its push's run, never a dispatch.
  if (row.headSha) return;
  await db.update(table).set({ state: "dispatching", error: null }).where(eq(table.id, id));
  const token = await appInstallationToken(env, row.installationId);
  const dispatchedAt = Date.now();
  const result = await dispatchWorkflow(token, row.repositoryFullName, row.workflowPath, row.ref);
  if (!result.ok) {
    if (result.status === 422 && /workflow_dispatch/i.test(result.message)) {
      await db
        .update(table)
        .set({ state: "waiting", error: "no_dispatch" })
        .where(eq(table.id, id));
      return;
    }
    await finish(db, id, "failed", result.message);
    throw new AppError("EVALUATION_NOT_STARTED");
  }
  const runId =
    result.runId ??
    (await findDispatchedRun(
      token,
      row.repositoryFullName,
      row.workflowPath,
      row.ref,
      dispatchedAt,
    ));
  if (!runId) {
    await finish(db, id, "failed", "GitHub didn't say which run it started.");
    throw new AppError("EVALUATION_NOT_STARTED");
  }
  await db.update(table).set({ runId, state: "running" }).where(eq(table.id, id));
}

/** Tries a waiting evaluation again, from the dashboard. */
export async function retryEvaluation(env: Env, db: Db, workspaceId: string, id: string) {
  const row = await db
    .select({ state: table.state })
    .from(table)
    .where(and(eq(table.id, id), eq(table.workspaceId, workspaceId)))
    .get();
  if (!row) throw new AppError("NOT_FOUND");
  if (row.state !== "waiting") return;
  await dispatch(env, db, id);
  await lookForPushRun(env, db, id);
}

/**
 * A push ran a waiting evaluation's workflow. A branch evaluation waiting for that commit adopts
 * the run as attempt 1. Otherwise, on the evaluation's branch, the push may have added
 * workflow_dispatch, so dispatch again; evaluations waiting longer than WAITING_MS give up.
 */
export async function resumeWaitingEvaluations(env: Env, db: Db, message: WorkflowRunMessage) {
  const { run, repository } = message;
  if (message.action !== "requested" || run.event !== "push" || !run.workflowPath) return;
  if (run.headSha && (await adoptPushRun(db, repository.id, run.workflowPath, run.headSha, run.id)))
    return;
  const waiting = await db
    .select({ id: table.id, ref: table.ref, createdAt: table.createdAt })
    .from(table)
    .where(
      and(
        eq(table.repositoryId, repository.id),
        eq(table.workflowPath, run.workflowPath),
        eq(table.state, "waiting"),
        isNull(table.headSha),
      ),
    );
  for (const row of waiting) {
    if (Date.now() - row.createdAt.getTime() > WAITING_MS) {
      await finish(db, row.id, "failed", NO_DISPATCH);
      continue;
    }
    if (row.ref === run.headBranch) await dispatch(env, db, row.id).catch(() => undefined);
  }
}

/**
 * Stops an evaluation: no more attempts, and the one running is cancelled. The attempts that
 * finished stay in its comparison (evaluationReport), so stopping early still has results.
 */
export async function cancelEvaluation(env: Env, db: Db, workspaceId: string, id: string) {
  const row = await db
    .select()
    .from(table)
    .where(and(eq(table.id, id), eq(table.workspaceId, workspaceId)))
    .get();
  if (!row) throw new AppError("NOT_FOUND");
  if (!ACTIVE_STATES.includes(row.state)) return;
  await finish(db, id, "cancelled", null);
  await Promise.all([stopEvaluationWorkflow(env, id), cancelEvaluationRun(env, row)]);
}

async function cancelEvaluationRun(env: Env, row: typeof table.$inferSelect) {
  if (!row.runId) return;
  const token = await appInstallationToken(env, row.installationId);
  const error = await cancelRun(token, row.repositoryFullName, row.runId);
  if (error)
    log.warn("evaluation.cancel_failed", "evaluation cancel failed", { id: row.id, error });
}

/** Stops a cancelled evaluation's Workflow; one already stopped, or never started, is fine. */
async function stopEvaluationWorkflow(env: Env, id: string) {
  if (!env.EVALUATIONS) return;
  await env.EVALUATIONS.get(id)
    .then((instance) => instance.terminate())
    .catch((error: unknown) => {
      if (!/not[ _]found/i.test(errorMessage(error)))
        log.warn("evaluation.workflow_not_stopped", "evaluation workflow not stopped", {
          id,
          error,
        });
    });
}

function finish(db: Db, id: string, state: EvaluationState, error: string | null) {
  return db
    .update(table)
    .set({ state, error, finishedAt: new Date() })
    .where(and(eq(table.id, id), inArray(table.state, ACTIVE_STATES)));
}

// ---- The pick ------------------------------------------------------------------------------------

// How long a relay job of a run our App dispatched waits for its evaluation's run id, and how often
// it looks. GitHub can queue the run's first job before its dispatch answer reaches us.
const RUN_ID_WAIT_MS = 10_000;
const RUN_ID_POLL_MS = 1_000;

export type EvaluationPick =
  | { evaluationId: string; provider: HostedProviderId; label: string; machineId?: undefined }
  /** A MACHINE evaluation's: the Router gives its jobs a route on the machine. */
  | { evaluationId: string; provider: typeof MACHINE; machineId: string; label?: undefined };

/**
 * The evaluation whose run this relay job belongs to, or null for any other run. A first attempt
 * whose commit a branch evaluation is waiting for adopts the run here, since its relay job can
 * come before the run's own event. Only a run an App started with workflow_dispatch, while one of
 * its workflow's evaluations is still waiting for its run id, waits at all; every other job is
 * answered at once.
 */
export async function evaluationRunner(
  db: Db,
  repositoryId: number,
  context: Pick<JobContext, "runId" | "runAttempt" | "workflowPath" | "startedBy" | "sha">,
  { waitMs = RUN_ID_WAIT_MS, pollMs = RUN_ID_POLL_MS, sleep = defaultSleep } = {},
): Promise<EvaluationPick | null> {
  const deadline = Date.now() + waitMs;
  // The evaluation that has this run, or undefined when none has it yet.
  const byRun = async (): Promise<EvaluationPick | null | undefined> => {
    const row = await db
      .select({
        id: table.id,
        provider: table.provider,
        label: table.label,
        machineId: table.machineId,
        state: table.state,
      })
      .from(table)
      .where(and(eq(table.repositoryId, repositoryId), eq(table.runId, context.runId)))
      .get();
    if (!row) return undefined;
    if (row.state !== "running") return null;
    if (row.provider === MACHINE)
      return row.machineId
        ? { evaluationId: row.id, provider: MACHINE, machineId: row.machineId }
        : null;
    return isEvaluable(row.provider)
      ? { evaluationId: row.id, provider: row.provider, label: row.label }
      : null;
  };
  for (;;) {
    const found = await byRun();
    if (found !== undefined) return found;
    if (context.sha && context.workflowPath && context.runAttempt === 1) {
      const adopted = await adoptPushRun(
        db,
        repositoryId,
        context.workflowPath,
        context.sha,
        context.runId,
      );
      if (adopted?.provider === MACHINE && adopted.machineId)
        return { evaluationId: adopted.id, provider: MACHINE, machineId: adopted.machineId };
      if (adopted && isEvaluable(adopted.provider))
        return { evaluationId: adopted.id, provider: adopted.provider, label: adopted.label };
      // A run's relay jobs ask at once: another of them can adopt the run between the lookup
      // above and this job's try, so look again before routing it as usual.
      const now = await byRun();
      if (now !== undefined) return now;
    }
    if (!startedByApp(context) || !context.workflowPath || Date.now() >= deadline) return null;
    const waiting = await db
      .select({ id: table.id })
      .from(table)
      .where(
        and(
          eq(table.repositoryId, repositoryId),
          eq(table.workflowPath, context.workflowPath),
          eq(table.state, "dispatching"),
        ),
      )
      .get();
    if (!waiting) return null;
    await sleep(pollMs);
  }
}

const startedByApp = (context: Pick<JobContext, "startedBy">) =>
  context.startedBy?.login.endsWith("[bot]") ?? false;

const defaultSleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The labels a MACHINE evaluation's job asks its machine for: the relay's own `machine` input when
 * it has one, else the OS its other labels name (`ubuntu-latest` is Linux), so a Linux job on a Mac
 * runs in the Mac's Linux VM or waits for one.
 */
export function evaluationMachineLabels(inputs: RelayInputs): string[] {
  if (inputs.machine.length > 0) return inputs.machine;
  const named = Object.entries(inputs)
    .filter(([key]) => key !== "machine")
    .flatMap(([, labels]) => labels)
    .map((label) => label.toLowerCase());
  if (named.some((label) => label.includes("macos"))) return ["self-hosted", "macOS"];
  if (named.some((label) => label.includes("windows"))) return ["self-hosted", "Windows"];
  if (named.some((label) => label.includes("ubuntu") || label.includes("linux")))
    return named.some((label) => label.includes("arm"))
      ? ["self-hosted", "Linux", "ARM64"]
      : ["self-hosted", "Linux"];
  return ["self-hosted"];
}

// ---- The next attempt ----------------------------------------------------------------------------

/**
 * On an evaluation run's `completed`: re-run it as the next attempt, or finish. Only the attempt
 * running now counts. An evaluation with a Workflow (src/workflows/evaluation.ts) gets the event
 * and moves on there; one started before it existed moves on here.
 */
export async function advanceEvaluation(env: Env, db: Db, message: WorkflowRunMessage) {
  const { run, repository } = message;
  if (message.action !== "completed") return;
  const row = await db
    .select({ id: table.id, state: table.state, attempt: table.attempt })
    .from(table)
    .where(and(eq(table.repositoryId, repository.id), eq(table.runId, run.id)))
    .get();
  if (!row || row.state !== "running" || row.attempt !== run.runAttempt) return;
  const finished: FinishedAttempt = { runAttempt: run.runAttempt, conclusion: run.conclusion };
  const workflow = await evaluationWorkflow(env, row.id);
  if (workflow) {
    await workflow.sendEvent({ type: ATTEMPT_FINISHED, payload: finished });
    return;
  }
  // TODO: remove this path once evaluations started before the Workflow have all ended (they
  // give up within a day of their last event, so by mid-December 2026).
  if ((await settleAttempt(db, row.id, finished)) !== "rerun") return;
  try {
    await rerunAttempt(env, db, row.id);
  } catch (error) {
    await failRerun(db, row.id, run.runAttempt + 1, errorMessage(error));
  }
}

/** The event an evaluation's Workflow waits for when one of its attempts finishes. */
export const ATTEMPT_FINISHED = "attempt_finished";

/** How an evaluation's attempt ended, from its run's `completed` event. */
export interface FinishedAttempt {
  runAttempt: number;
  conclusion: string | null;
}

/**
 * The running Workflow instance for an evaluation, or null for one started before evaluations had
 * a Workflow, or whose instance stopped. Any other error throws, so the webhook is retried.
 */
async function evaluationWorkflow(env: Env, id: string) {
  if (!env.EVALUATIONS) return null;
  try {
    const instance = await env.EVALUATIONS.get(id);
    const { status } = await instance.status();
    return status === "errored" || status === "terminated" || status === "complete"
      ? null
      : instance;
  } catch (error) {
    if (/not[ _]found/i.test(errorMessage(error))) return null;
    throw error;
  }
}

/**
 * Starts the Workflow that sees a new evaluation through. Without one, the webhooks move it on as
 * before, so a failure here only logs.
 */
async function startEvaluationWorkflow(env: Env, id: string) {
  if (!env.EVALUATIONS) return;
  await env.EVALUATIONS.create({ id, params: { evaluationId: id } }).catch((error: unknown) =>
    log.error("evaluation.workflow_not_started", "evaluation workflow not started", {
      id,
      error,
    }),
  );
}

/**
 * After an attempt finished: ends the evaluation on a failed attempt or its last one, or claims the
 * next attempt by raising `attempt` ("rerun": call rerunAttempt next). "stale" means the event
 * was for an attempt that isn't running now, such as a redelivered one.
 */
export async function settleAttempt(
  db: Db,
  id: string,
  { runAttempt, conclusion }: FinishedAttempt,
): Promise<"rerun" | "ended" | "stale"> {
  const row = await db
    .select({ state: table.state, attempt: table.attempt, runs: table.runs, runId: table.runId })
    .from(table)
    .where(eq(table.id, id))
    .get();
  if (!row?.runId || row.state !== "running" || row.attempt !== runAttempt) return "stale";
  if (conclusion !== "success") {
    await finish(db, id, "failed", await failedRunText(db, row.runId, runAttempt, conclusion));
    return "ended";
  }
  if (runAttempt >= row.runs) {
    await finish(db, id, "done", null);
    return "ended";
  }
  const claimed = await db
    .update(table)
    .set({ attempt: runAttempt + 1 })
    .where(and(eq(table.id, id), eq(table.attempt, runAttempt), eq(table.state, "running")))
    .returning({ id: table.id });
  return claimed.length ? "rerun" : "stale";
}

/** Asks GitHub to re-run an evaluation's run as its next attempt. Throws when GitHub refuses. */
export async function rerunAttempt(env: Env, db: Db, id: string) {
  const row = await db.select().from(table).where(eq(table.id, id)).get();
  if (!row?.runId || row.state !== "running") return;
  const token = await appInstallationToken(env, row.installationId);
  const error = await rerunRun(token, row.repositoryFullName, row.runId);
  if (error) throw new Error(error);
}

/** Ends an evaluation whose next attempt GitHub wouldn't start. */
export async function failRerun(db: Db, id: string, attempt: number, error: string) {
  await finish(db, id, "failed", `GitHub didn't start run ${attempt}: ${error}`);
}

/**
 * Where an evaluation without its run yet stands, for its Workflow: still waiting with `msLeft`
 * before it gives up, running, or ended. A branch evaluation waits PUSH_WAIT_MS for its push's
 * run; one waiting for workflow_dispatch waits WAITING_MS.
 */
export async function waitingState(
  db: Db,
  id: string,
  now = Date.now(),
): Promise<
  { state: "waiting"; msLeft: number; reason: string } | { state: "running" } | { state: "ended" }
> {
  const row = await db
    .select({ state: table.state, headSha: table.headSha, createdAt: table.createdAt })
    .from(table)
    .where(eq(table.id, id))
    .get();
  if (!row || !ACTIVE_STATES.includes(row.state)) return { state: "ended" };
  if (row.state === "running") return { state: "running" };
  const [waitMs, reason] = row.headSha ? [PUSH_WAIT_MS, PUSH_NEVER_RAN] : [WAITING_MS, NO_DISPATCH];
  return { state: "waiting", msLeft: row.createdAt.getTime() + waitMs - now, reason };
}

/** Ends an evaluation that never got its run, saying why (waitingState's `reason`). */
export async function giveUpWaiting(db: Db, id: string, reason: string) {
  await finish(db, id, "failed", reason);
}

/** Ends a running evaluation whose attempt never finished. */
export async function giveUpAttempt(db: Db, id: string) {
  const row = await db
    .select({ state: table.state, attempt: table.attempt })
    .from(table)
    .where(eq(table.id, id))
    .get();
  if (row?.state !== "running") return;
  await finish(db, id, "failed", `Run ${row.attempt} didn't finish within a day.`);
}

/**
 * Why an attempt ended, for the evaluation's `error`: its first failed job and the step it failed
 * at, such as "Run 1 failed: Test failed at Set up runner." Jobs' own events usually land before
 * the run's `completed`; when none has yet, it says only how the run ended.
 */
const ENDED: Record<string, string> = {
  failure: "failed",
  cancelled: "was cancelled",
  timed_out: "timed out",
};

export async function failedRunText(
  db: Db,
  runId: number,
  runAttempt: number,
  conclusion: string | null,
) {
  const failed = await db
    .select({ name: jobs.name, failedStep: jobs.failedStep })
    .from(jobs)
    .where(
      and(
        eq(jobs.runId, runId),
        eq(jobs.runAttempt, runAttempt),
        inArray(jobs.conclusion, ["failure", "timed_out"]),
      ),
    )
    .orderBy(jobs.completedAt)
    .all();
  const first = failed[0];
  if (!first) return `Run ${runAttempt} ${ENDED[conclusion ?? ""] ?? "ended"}.`;
  const step = first.failedStep?.replace(/^\d+\. /, "");
  const more = failed.length > 1 ? ` (and ${failed.length - 1} more)` : "";
  return `Run ${runAttempt} failed: ${first.name}${more} failed${step ? ` at ${step}` : ""}.`;
}

// ---- The comparison ------------------------------------------------------------------------------

type JobRow = Pick<
  typeof jobs.$inferSelect,
  | "id"
  | "name"
  | "failedStep"
  | "labels"
  | "runnerGroupName"
  | "conclusion"
  | "queuedAt"
  | "startedAt"
  | "completedAt"
  | "runAttempt"
  | "machineId"
>;

const jobColumns = {
  id: jobs.id,
  name: jobs.name,
  failedStep: jobs.failedStep,
  labels: jobs.labels,
  runnerGroupName: jobs.runnerGroupName,
  conclusion: jobs.conclusion,
  queuedAt: jobs.queuedAt,
  startedAt: jobs.startedAt,
  completedAt: jobs.completedAt,
  runAttempt: jobs.runAttempt,
  machineId: jobs.machineId,
};

/** The workspace's recent evaluations, newest first, optionally of one provider. */
export async function listEvaluations(db: Db, workspaceId: string, provider?: string) {
  const rows = await db
    .select()
    .from(table)
    .where(
      provider
        ? and(eq(table.workspaceId, workspaceId), eq(table.provider, provider))
        : eq(table.workspaceId, workspaceId),
    )
    .orderBy(desc(table.createdAt))
    .limit(20);
  return rows.map((row) => ({
    id: row.id,
    state: row.state,
    provider: row.provider,
    repository: row.repositoryFullName,
    workflow: row.workflowName,
    workflowPath: row.workflowPath,
    attempt: row.attempt,
    runs: row.runs,
    createdAt: row.createdAt.getTime(),
  }));
}

/**
 * A provider's evaluations from the last RECENT_DAYS days, and any still going, newest first, each
 * with its headline numbers. Reads each one's report, so it's kept to a few.
 */
export async function recentEvaluations(
  db: Db,
  workspaceId: string,
  provider: string,
  now = Date.now(),
  /** For MACHINE: only this machine's. */
  machineId?: string,
): Promise<RecentEvaluation[]> {
  const rows = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.workspaceId, workspaceId),
        eq(table.provider, provider),
        machineId ? eq(table.machineId, machineId) : undefined,
        sql`(${table.createdAt} >= ${now - RECENT_DAYS * DAY_MS} or ${inArray(table.state, ACTIVE_STATES)})`,
      ),
    )
    .orderBy(desc(table.createdAt))
    .limit(RECENT_LIMIT);
  return headlines(db, workspaceId, rows);
}

/**
 * Every evaluation of a provider, newest first, a page at a time: the ones started before `before`
 * (ms), when given. `more` says whether an older page follows.
 */
export async function allEvaluations(
  db: Db,
  workspaceId: string,
  provider: string,
  before?: number,
): Promise<{ evaluations: RecentEvaluation[]; more: boolean }> {
  const rows = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.workspaceId, workspaceId),
        eq(table.provider, provider),
        before === undefined ? undefined : lt(table.createdAt, new Date(before)),
      ),
    )
    .orderBy(desc(table.createdAt), desc(table.id))
    .limit(ALL_PAGE + 1);
  return {
    evaluations: await headlines(db, workspaceId, rows.slice(0, ALL_PAGE)),
    more: rows.length > ALL_PAGE,
  };
}

/** Each evaluation's headline numbers, read from its report. */
async function headlines(
  db: Db,
  workspaceId: string,
  rows: { id: string }[],
): Promise<RecentEvaluation[]> {
  const reports = await Promise.all(rows.map((row) => evaluationReport(db, workspaceId, row.id)));
  return reports.map((report) => {
    const finished = report.attempts.filter((attempt) => attempt.status === "done").length;
    const side = report.warm.ms !== null ? report.warm : report.cold;
    return {
      id: report.id,
      state: report.state,
      provider: report.provider,
      repositoryId: report.repositoryId,
      repository: report.repository,
      workflow: report.workflow,
      workflowPath: report.workflowPath,
      vcpus: report.vcpus,
      attempt: Math.min(
        report.attempts.find((a) => a.status !== "done")?.attempt ?? finished,
        report.runs,
      ),
      runs: report.runs,
      createdAt: report.createdAt,
      finished,
      ms: side.ms,
      usd: side.usd,
      baselineMs: report.baseline.medianMs,
      baselineUsd: report.baseline.usd,
      routedRuns: report.routedRuns,
    };
  });
}

/** Most evaluations recentEvaluations lists. */
export const RECENT_LIMIT = 10;
/** Evaluations a page of a provider's full list holds; each reads its report. */
export const ALL_PAGE = 20;
/** Most jobs routedRunsSince reads; past this the count is a floor, which is plenty to say "adopted". */
const ROUTED_JOB_LIMIT = 2000;

/**
 * How many runs of a workflow ran a job on `provider` since `since`, leaving out every evaluation's
 * runs: the evaluation's workflow in real CI. Reads job_timing_job_idx (repository, workflow).
 */
export async function routedRunsSince(
  db: Db,
  workspaceId: string,
  ref: {
    repositoryId: number;
    workflow: string | null;
    provider: string;
    since: Date;
    /** For a MACHINE evaluation: its machine, whose jobs count instead of a provider's. */
    machineId?: string | null;
  },
): Promise<number> {
  const [rows, evaluated] = await Promise.all([
    db
      .select({
        runId: jobs.runId,
        labels: jobs.labels,
        runnerGroupName: jobs.runnerGroupName,
        machineId: jobs.machineId,
      })
      .from(jobs)
      .where(
        and(
          eq(jobs.repositoryId, ref.repositoryId),
          ref.workflow === null
            ? sql`${jobs.workflowName} is null`
            : eq(jobs.workflowName, ref.workflow),
          gte(jobs.completedAt, ref.since),
          inWorkspace(workspaceId),
          sql`${jobs.startedAt} is not null and not ${PICK}`,
        ),
      )
      .limit(ROUTED_JOB_LIMIT),
    db
      .select({ runId: table.runId })
      .from(table)
      .where(and(eq(table.workspaceId, workspaceId), eq(table.repositoryId, ref.repositoryId))),
  ]);
  const skip = new Set(evaluated.map((row) => row.runId));
  const runIds = new Set<number>();
  for (const row of rows)
    if (
      !skip.has(row.runId) &&
      (ref.provider === MACHINE
        ? ref.machineId != null && row.machineId === ref.machineId
        : hostedRunner(row.labels, row.runnerGroupName)?.provider === ref.provider)
    )
      runIds.add(row.runId);
  return runIds.size;
}

export async function evaluationReport(
  db: Db,
  workspaceId: string,
  id: string,
): Promise<EvaluationReport> {
  const row = await db
    .select()
    .from(table)
    .where(and(eq(table.id, id), eq(table.workspaceId, workspaceId)))
    .get();
  if (!row) throw new AppError("NOT_FOUND");

  const onMachine = row.provider === MACHINE;
  const [
    ownJobs,
    { spans: baseline, from: baselineFrom },
    book,
    routedRuns,
    machine,
    runsPerMonth,
  ] = await Promise.all([
    row.runId
      ? db
          .select(jobColumns)
          .from(jobs)
          .where(and(eq(jobs.repositoryId, row.repositoryId), eq(jobs.runId, row.runId)))
      : Promise.resolve([] as JobRow[]),
    baselineSpans(db, workspaceId, row.repositoryId, row.workflowPath, row.createdAt.getTime()),
    loadWorkspacePriceBook(db, { workspaceId }),
    routedRunsSince(db, workspaceId, {
      repositoryId: row.repositoryId,
      workflow: row.workflowName,
      provider: row.provider,
      since: row.createdAt,
      machineId: row.machineId,
    }),
    onMachine && row.machineId
      ? db
          .select({
            id: schema.machine.id,
            name: schema.machine.name,
            cpuCores: schema.machine.cpuCores,
          })
          .from(schema.machine)
          .where(eq(schema.machine.id, row.machineId))
          .get()
      : Promise.resolve(undefined),
    onMachine
      ? workflowRunsPerMonth(db, row.repositoryId, row.workflowPath, row.createdAt.getTime())
      : Promise.resolve(null),
  ]);
  // Priced at each runner's charge rate even where it costs nothing today (GitHub's included
  // minutes, or a public repo), so the comparison is like for like.
  const usdOf = (rows: JobRow[]) => runUsd(book, rows, true);
  const real = (rows: JobRow[]) => rows.filter((job) => !isPick(job));
  const byAttempt = Map.groupBy(real(ownJobs), (job) => job.runAttempt);
  // A machine's jobs carry a route's label, which names no machine: the route set the job's machine.
  const providerJob = (job: JobRow) =>
    onMachine
      ? job.machineId !== null && job.machineId === row.machineId
      : job.labels.includes(row.label);
  const others =
    onMachine && row.machineId && row.runId
      ? await machineJobsSince(db, row.machineId, row.runId, row.createdAt)
      : [];

  const attempts: Attempt[] = Array.from({ length: row.runs }, (_, i) => {
    const attempt = i + 1;
    // Stopping cancels the attempt going then: it never finished, so it counts as not run, and
    // the comparison keeps only the attempts before it.
    const stoppedMidway =
      row.state === "cancelled" &&
      attempt === row.attempt &&
      runConclusion(byAttempt.get(attempt) ?? []) !== "success";
    const attemptJobs = stoppedMidway ? [] : (byAttempt.get(attempt) ?? []);
    const done =
      attemptJobs.length > 0 &&
      attemptJobs.every((job) => job.completedAt) &&
      (attempt < row.attempt || row.state !== "running");
    return {
      attempt,
      status: done ? "done" : attemptJobs.length > 0 ? "running" : "waiting",
      conclusion: done ? runConclusion(attemptJobs) : null,
      ms: done ? spanMs(attemptJobs) : null,
      usd: done ? usdOf(attemptJobs) : null,
      busy: sharedMachine(attemptJobs.filter(providerJob), others),
      jobs: attemptJobs
        .map((job) => ({
          id: job.id,
          name: job.name,
          status: job.completedAt ? "done" : job.startedAt ? "running" : "queued",
          conclusion: job.conclusion,
          failedStep: job.failedStep,
          split: splitOf(job),
          usd: job.completedAt ? usdOf([job]) : null,
          onProvider: providerJob(job),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)) as AttemptJob[],
    };
  });

  // Only passing attempts are compared: a failed one stopped partway, so its time says nothing.
  const finished = attempts.filter(
    (attempt) => attempt.status === "done" && attempt.conclusion === "success",
  );
  const cold = finished.filter((attempt) => attempt.attempt === 1);
  const warm = finished.filter((attempt) => attempt.attempt > 1);
  const ownUsd = (list: Attempt[], name: string) =>
    medianUsd(
      list.flatMap((attempt) =>
        attempt.jobs.flatMap((job) =>
          job.name === name && job.split && job.conclusion === "success" ? [job.usd] : [],
        ),
      ),
    );
  const ownSplits = (list: Attempt[], name: string) =>
    list.flatMap((attempt) =>
      attempt.jobs.flatMap((job) =>
        job.name === name && job.split && job.conclusion === "success" ? [job.split] : [],
      ),
    );

  const baselineJobs = Map.groupBy(
    baseline.flatMap((span) => span.jobs).filter((job) => job.conclusion === "success"),
    (job) => job.name,
  );
  const names = [
    ...new Set([
      ...attempts.flatMap((attempt) => attempt.jobs.map((job) => job.name)),
      ...baselineJobs.keys(),
    ]),
  ].sort();

  return {
    id: row.id,
    state: row.state,
    error: row.error,
    provider: row.provider,
    vcpus: row.vcpus,
    label: row.label,
    repositoryId: row.repositoryId,
    repository: row.repositoryFullName,
    workflow: row.workflowName,
    workflowPath: row.workflowPath,
    ref: row.ref,
    headSha: row.headSha,
    runs: row.runs,
    runId: row.runId,
    createdAt: row.createdAt.getTime(),
    finishedAt: row.finishedAt?.getTime() ?? null,
    attempts,
    baseline: {
      from: baselineFrom,
      runs: baseline.length,
      medianMs: median(baseline.map((span) => span.ms)),
      waitMs: median(
        baseline.flatMap((span) => span.jobs.flatMap((job) => splitOf(job)?.waitMs ?? [])),
      ),
      usd: medianUsd(baseline.map((span) => usdOf(span.jobs))),
    },
    cold: summary(cold),
    warm: summary(warm),
    jobs: names.map((name) => ({
      name,
      baseline: medianSplit((baselineJobs.get(name) ?? []).flatMap((job) => splitOf(job) ?? [])),
      cold: medianSplit(ownSplits(cold, name)),
      warm: medianSplit(ownSplits(warm, name)),
      usd: {
        baseline: medianUsd((baselineJobs.get(name) ?? []).map((job) => usdOf([job]))),
        cold: ownUsd(cold, name),
        warm: ownUsd(warm, name),
      },
      onProvider: attempts.some((attempt) =>
        attempt.jobs.some((job) => job.name === name && job.onProvider),
      ),
    })),
    routedRuns,
    machine: machine ?? null,
    runsPerMonth,
  };
}

/** Most other jobs machineJobsSince reads: plenty for five runs. */
const MACHINE_JOB_LIMIT = 500;

/** The jobs of other runs a machine ran since `since`, or is running, for sharedMachine. */
function machineJobsSince(db: Db, machineId: string, runId: number, since: Date) {
  return db
    .select({ startedAt: jobs.startedAt, completedAt: jobs.completedAt })
    .from(jobs)
    .where(
      and(
        eq(jobs.machineId, machineId),
        sql`(${jobs.completedAt} is null or ${jobs.completedAt} >= ${since.getTime()})`,
        sql`${jobs.runId} <> ${runId}`,
        sql`${jobs.startedAt} is not null`,
      ),
    )
    .limit(MACHINE_JOB_LIMIT);
}

/** Whether any of `others` ran on the machine at the same time as one of `ours`. */
export function sharedMachine(
  ours: Pick<JobRow, "startedAt" | "completedAt">[],
  others: Pick<JobRow, "startedAt" | "completedAt">[],
  now = Date.now(),
) {
  const end = (job: Pick<JobRow, "completedAt">) => job.completedAt?.getTime() ?? now;
  return ours.some(
    (job) =>
      job.startedAt !== null &&
      others.some(
        (other) =>
          other.startedAt !== null &&
          other.startedAt.getTime() < end(job) &&
          end(other) > job.startedAt!.getTime(),
      ),
  );
}

/**
 * How many times a month a workflow ran, from its first attempts in the BASELINE_DAYS before
 * `before`, evaluations' dispatches left out. Scaled from those days to 30.
 */
async function workflowRunsPerMonth(
  db: Db,
  repositoryId: number,
  workflowPath: string,
  before: number,
): Promise<number> {
  const row = await db
    .select({ count: sql<number>`count(*)` })
    .from(runs)
    .where(
      and(
        eq(runs.repositoryId, repositoryId),
        eq(runs.workflowPath, workflowPath),
        eq(runs.runAttempt, 1),
        sql`${runs.event} <> 'workflow_dispatch'`,
        gte(runs.runStartedAt, new Date(before - BASELINE_DAYS * DAY_MS)),
        lt(runs.runStartedAt, new Date(before)),
      ),
    )
    .get();
  return Math.round((Number(row?.count ?? 0) * 30) / BASELINE_DAYS);
}

function summary(attempts: Attempt[]) {
  return {
    ms: median(attempts.flatMap((attempt) => attempt.ms ?? [])),
    waitMs: median(
      attempts.flatMap((attempt) => attempt.jobs.flatMap((job) => job.split?.waitMs ?? [])),
    ),
    usd: medianUsd(attempts.map((attempt) => attempt.usd)),
  };
}

// ---- Cost ----------------------------------------------------------------------------------------

/**
 * What a run's jobs cost at list prices, in USD: each job's billed minutes (run time rounded up,
 * as GitHub bills) times its runner's per-minute price on the day it ran. GitHub's runners follow
 * the job-times rules (free in public repos, self-hosted runners and machines free); a hosted
 * provider's runner takes its list price, or its plan's 2 vCPU minute scaled by size when the price
 * list has none. Null when any job ran somewhere without a price. Free minutes, plan fees and
 * discounts aren't counted, so this is what a minute lists at, not what the bill says.
 */
export function runUsd(
  book: PriceBook,
  rows: JobRow[],
  isPrivate: boolean | null | undefined,
): number | null {
  let usd = 0;
  for (const job of rows) {
    if (!job.startedAt || !job.completedAt) continue;
    const at = job.completedAt.getTime();
    const minutes = billedMinutes(at - job.startedAt.getTime());
    const rate = jobRate(book, job, isPrivate, at);
    if (rate === null) return null;
    usd += minutes * rate;
  }
  return usd;
}

/** A job's runner's list price per minute on the day `at`, as runUsd prices it, or null. */
export function jobRate(
  book: PriceBook,
  job: Pick<JobRow, "labels" | "runnerGroupName">,
  isPrivate: boolean | null | undefined,
  at: number,
): number | null {
  const hosted = hostedRunner(job.labels, job.runnerGroupName);
  return hosted && hosted.provider !== "github"
    ? providerRate(book, hosted.provider, hosted.label.toLowerCase(), at)
    : minuteRate(book, job.labels, job.runnerGroupName, isPrivate, at);
}

function providerRate(book: PriceBook, provider: string, label: string, at: number) {
  const listed = listRate(book, provider as HostedProviderId, label, at);
  if (listed !== null) return listed;
  const perMinute = providerPlans(provider)?.perMinute;
  const vcpus = runnerSize(provider, label)?.vcpus;
  return perMinute && vcpus ? (perMinute / 2) * vcpus : null;
}

function medianUsd(values: (number | null)[]): number | null {
  const known = values.filter((usd): usd is number => usd !== null);
  if (known.length === 0) return null;
  const sorted = known.sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface Span {
  ms: number;
  jobs: JobRow[];
}

interface BaselineRun {
  id: number;
  runAttempt: number;
  repositoryId: number;
  path: string;
  from: BaselineFrom;
}

const workflowKey = (repositoryId: number, path: string) => `${repositoryId}:${path}`;

/**
 * Each workflow's last BASELINE_RUNS passing runs on its default branch over BASELINE_DAYS before
 * `before`, newest first. Dispatched runs are left out, which leaves out every dispatched
 * evaluation's. A workflow with none on the default branch gets its passing pull request runs
 * instead, which leaves out a branch evaluation's push runs. One read for every workflow in the
 * workspace, or for `only`.
 */
async function baselineRuns(
  db: Db,
  workspaceId: string,
  before: number,
  only?: { repositoryId: number; workflowPath: string },
): Promise<BaselineRun[]> {
  const rows = await db.all<{
    id: number;
    run_attempt: number;
    repository_id: number;
    path: string;
    kind: 0 | 1;
  }>(sql`
    with candidates as (
      select ${runs.id} as id, ${runs.runAttempt} as run_attempt,
        ${runs.repositoryId} as repository_id, ${runs.workflowPath} as path,
        ${runs.runStartedAt} as started,
        case when ${runs.headBranch} = ${runs.defaultBranch}
            and ${runs.event} <> 'workflow_dispatch' then 0
          when ${runs.event} = 'pull_request' then 1 end as kind
      from ${runs}
      where ${inWorkspace(workspaceId, runs.installationId)} and ${runs.conclusion} = 'success'
        and ${runs.runStartedAt} >= ${before - BASELINE_DAYS * DAY_MS}
        and ${runs.runStartedAt} < ${before}
        and ${
          only
            ? sql`${runs.repositoryId} = ${only.repositoryId} and ${runs.workflowPath} = ${only.workflowPath}`
            : sql`${runs.workflowPath} is not null`
        }
    ), ranked as (
      select *, row_number() over (partition by repository_id, path, kind order by started desc) as rank,
        min(kind) over (partition by repository_id, path) as best
      from candidates
      where kind is not null
    )
    select id, run_attempt, repository_id, path, kind from ranked
    where kind = best and rank <= ${BASELINE_RUNS}
    order by started desc`);
  return rows.map((row) => ({
    id: row.id,
    runAttempt: row.run_attempt,
    repositoryId: row.repository_id,
    path: row.path,
    from: row.kind === 0 ? "default_branch" : "pull_request",
  }));
}

/** Each workflow's median baseline span (first queued to last finished), by workflowKey. */
async function baselineMedians(db: Db, baseline: BaselineRun[]) {
  if (baseline.length === 0) return new Map<string, number | null>();
  // One bound value for every run: D1 takes at most 100.
  const keys = JSON.stringify(baseline.map((run) => [run.id, run.runAttempt]));
  const spans = await db.all<{ run_id: number; run_attempt: number; ms: number | null }>(sql`
    select ${jobs.runId} as run_id, ${jobs.runAttempt} as run_attempt,
      max(${jobs.completedAt}) - min(coalesce(${jobs.queuedAt}, ${jobs.startedAt})) as ms
    from ${jobs}
    where (${jobs.runId}, ${jobs.runAttempt}) in (select value ->> 0, value ->> 1 from json_each(${keys}))
    group by ${jobs.runId}, ${jobs.runAttempt}`);
  const spanOf = new Map(spans.map((span) => [`${span.run_id}:${span.run_attempt}`, span.ms]));
  const byWorkflow = Map.groupBy(baseline, (run) => workflowKey(run.repositoryId, run.path));
  return new Map(
    Array.from(byWorkflow, ([key, group]) => [
      key,
      median(group.flatMap((run) => spanOf.get(`${run.id}:${run.runAttempt}`) ?? [])),
    ]),
  );
}

/** One workflow's baseline runs (baselineRuns), each as its jobs and their span. */
async function baselineSpans(
  db: Db,
  workspaceId: string,
  repositoryId: number,
  workflowPath: string,
  before: number,
): Promise<{ from: BaselineFrom; spans: Span[] }> {
  const recent = await baselineRuns(db, workspaceId, before, { repositoryId, workflowPath });
  if (recent.length === 0) return { from: "default_branch", spans: [] };
  const from = recent[0]!.from;
  const rows = await db
    .select({ ...jobColumns, runId: jobs.runId })
    .from(jobs)
    .where(
      and(
        eq(jobs.repositoryId, repositoryId),
        inArray(
          jobs.runId,
          recent.map((run) => run.id),
        ),
      ),
    );
  const attemptOf = new Map(recent.map((run) => [run.id, run.runAttempt]));
  const byRun = Map.groupBy(
    rows.filter((job) => attemptOf.get(job.runId) === job.runAttempt),
    (job) => job.runId,
  );
  return {
    from,
    spans: recent.flatMap((run) => {
      const runJobs = byRun.get(run.id) ?? [];
      const ms = spanMs(runJobs);
      return ms === null ? [] : [{ ms, jobs: runJobs.filter((job) => !isPick(job)) }];
    }),
  };
}

const isPick = (job: Pick<JobRow, "labels">) =>
  job.labels.some((label) => label.toLowerCase() === "relayrunner");

function splitOf(job: JobRow): Split | null {
  if (!job.startedAt || !job.completedAt) return null;
  const queued = job.queuedAt ?? job.startedAt;
  return {
    waitMs: Math.max(0, job.startedAt.getTime() - queued.getTime()),
    runMs: Math.max(0, job.completedAt.getTime() - job.startedAt.getTime()),
  };
}

function spanMs(rows: JobRow[]): number | null {
  const starts = rows.flatMap((job) => (job.queuedAt ?? job.startedAt)?.getTime() ?? []);
  const ends = rows.flatMap((job) => job.completedAt?.getTime() ?? []);
  if (starts.length === 0 || ends.length === 0) return null;
  return Math.max(...ends) - Math.min(...starts);
}

function runConclusion(rows: JobRow[]) {
  const conclusions = rows.map((job) => job.conclusion);
  if (conclusions.some((c) => c === "failure" || c === "timed_out")) return "failure";
  if (conclusions.some((c) => c === "cancelled")) return "cancelled";
  return "success";
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function medianSplit(splits: Split[]): Split | null {
  if (splits.length === 0) return null;
  return {
    waitMs: median(splits.map((split) => split.waitMs))!,
    runMs: median(splits.map((split) => split.runMs))!,
  };
}
