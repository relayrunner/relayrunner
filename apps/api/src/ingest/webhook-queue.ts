/**
 * Queue consumer for GitHub webhooks. The ingress Worker (apps/webhooks) verifies each delivery and
 * sends a compact WebhookMessage to `relayrunner-github-webhooks`; this Worker processes it.
 *
 * Each message in a batch runs at the same time and is acked or retried on its own, so one
 * failing delivery never re-runs its batchmates. Retries back off exponentially (see queue-retry.ts), so the retry budget spans
 * about half an hour: long enough to roll back a bad API deploy before anything is dead-lettered.
 *
 * After max_retries a message moves to `relayrunner-github-webhooks-dlq`. The DLQ consumer archives
 * it to R2 (src/ingest/dead-letters.ts) and acks it only once the write succeeds; a failed write leaves it
 * unacked, so the DLQ retries it rather than losing it. `/admin/webhooks` lists and replays them.
 *
 * Delivery is at least once and unordered. A redelivery or a queue retry can repeat a message, and
 * `workflow_job` `queued` can arrive after `in_progress`, so processing must be idempotent and
 * keyed on the job's state, not on arrival order.
 */
import { sendUninstallEvent } from "../operator/product-events.ts";
import { routeIdFromLabels, routeLabel, usesRelayRunner } from "../routing/labels.ts";
import { retryDelaySeconds } from "../queue-retry.ts";
import { withTimeLimit } from "../time-limit.ts";
import { rateLimitWaitMs } from "../github/rate-limit-wait.ts";
import { queueName, WEBHOOK_DLQ, type WebhookMessage } from "@relayrunner/github-webhooks";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { archiveDeadLetter, recordLastError } from "./dead-letters.ts";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { forgetInstallation } from "../operator/admin-delete.ts";
import { installActor } from "../operator/install-ping-queue.ts";
import { pingUninstall } from "../operator/install-pings.ts";
import { readUninstall } from "../operator/operator-pings.ts";
import { queueRunHistory } from "./run-history.ts";
import { routeHoldLabels } from "../holds.ts";
import { releasePoolRun } from "../runner-pools/reservations.ts";
import {
  ensureWorkspace,
  forgetRecentInstallations,
  recentInstallationAndWorkspace,
  markUninstalled,
  upsertInstallation,
  findInstallationAndWorkspace,
} from "../github/installations.ts";
import { TOKEN_CHECK_S } from "../github/github-app.ts";
import { githubIdOf, installationIdOf } from "../github/installation-ids.ts";
import { type FinishedRun, recordJobTiming, withTimeout } from "./job-timings.ts";
import { lintTarget, startLintChecks } from "../checks/lint-check.ts";
import { recordWorkflowJob, runHasPick, setJobMachine } from "./jobs.ts";
import { storesJob, storesRun } from "./live-rows.ts";
import { noteMachineJob } from "./machine-outcomes.ts";
import { noteGitHubRefusal } from "./github-refusals.ts";
import { noteProviderSpendLimit } from "./provider-spend-limits.ts";
import { containerRunnerAllowed, usesContainerRunner } from "../routing/container-runner.ts";
import { sandboxAdapter } from "../sandboxes/index.ts";
import { recordPullRequest } from "./pull-requests.ts";
import { updateFailingTestsComment } from "../checks/failing-tests-comment.ts";
import { checkPullRequest } from "../checks/pull-request-checks.ts";
import {
  recordRepositoryEvent,
  removeRepositories,
  removeUnlistedRepositories,
  upsertRepositories,
} from "../github/repositories.ts";
import { recordInstaller } from "../github/memberships.ts";
import { recordSpendInstallation } from "../github/spend-app.ts";
import { recordWorkflowRun } from "../reports/runs.ts";
import { retryRefusedRun } from "../routing/refused-retries.ts";
import { retryFailedRun } from "../routing/retries.ts";
import { noteLongWait } from "../routing/long-waits.ts";
import { noteUnstartedMatrices } from "../routing/unstarted-matrix.ts";
import { poolLabelFromLabels, routingLabelFromLabels } from "../github/github-runners.ts";
import { pickedLabel, routedStep } from "../routing/route-decisions.ts";
import { strandedJobName } from "../routing/stranded-jobs.ts";
import { hostedProviderOf } from "@relayrunner/providers";
import {
  isLeaseProvider,
  isSandboxProvider,
  sandboxOfLabels,
  type SandboxProviderId,
} from "@relayrunner/providers/sandbox";
import { takeoverName } from "../routing/provider-takeover.ts";
import { exportJob, exportRun } from "../telemetry/export.ts";
import { traced } from "../tracing.ts";
import { errorMessage } from "../errors.ts";
import { log, logDispatch, withLogContext } from "../log.ts";
import type { Fields } from "@relayrunner/log";
import { advanceEvaluation, resumeWaitingEvaluations } from "../reports/evaluations.ts";
import { forgetGitHubTokens } from "../github/user-tokens.ts";

// The main consumer's max_retries in wrangler.jsonc. From this attempt on, a failure records its
// error so the dead letter can say why it failed.
export const MAX_RETRIES = 6;

// A delivery takes seconds, or half a minute when GitHub or the database is slow. One that never ends
// would hold its batch until Cloudflare stops it after 10 minutes or more. That counts as a failed
// batch, and Cloudflare answers those by running fewer at a time, down to one: on 2026-12-27 hung
// batches stopped the whole queue for 9 minutes.
const PROCESS_LIMIT_MS = 60_000;

/**
 * Handle one batch from the webhook queue or its DLQ. Never throws. The messages run side by side,
 * since processing never depends on arrival order, so a slow one doesn't hold up the pick events
 * behind it. `repeated` when an earlier try may have processed some of them already.
 */
export async function handleWebhookBatch(
  batch: Pick<MessageBatch<WebhookMessage>, "queue" | "messages">,
  env: Env,
  { repeated = false } = {},
): Promise<void> {
  const handle = queueName(batch.queue) === WEBHOOK_DLQ ? deadLetter : processMessage;
  await Promise.all(batch.messages.map((msg) => handle(env, msg, repeated)));
}

// The Router step that sent a job that just finished, with its run time and billed minutes. Empty
// when no pick routed the job. Never throws: the job is already stored, and this is only the log.
async function routedMinutes(
  db: Db,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  finished: FinishedRun,
): Promise<Fields> {
  const { job, repository } = message;
  try {
    const step = await routedStep(db, {
      repositoryId: repository.id,
      runId: job.runId,
      runAttempt: job.runAttempt,
      labels: job.labels,
    });
    return step ? { routedStep: step, ...finished } : {};
  } catch {
    return {};
  }
}

const NOTABLE_RESULTS = new Set(["no_route", "no_machine", "ended"]);

// Process one delivery and ack it, or retry it with backoff. Either way it logs one
// `webhook.processed` line: the delivery's wide event, with what handled it and how it went.
function processMessage(env: Env, msg: Message<WebhookMessage>, repeated: boolean) {
  return withLogContext(webhookContext(msg), async () => {
    const startedAt = Date.now();
    const body = looseBody(msg);
    const fields = {
      app: body.app ?? "main",
      githubEvent: body.event,
      action: body.action,
      attempts: msg.attempts,
      lagMs: body.receivedAt ? startedAt - Date.parse(body.receivedAt) : undefined,
    };
    try {
      const outcome = await traced("webhook.process", webhookAttributes(msg), () =>
        withTimeLimit(PROCESS_LIMIT_MS, "the webhook's work", () =>
          processWebhook(env, msg.body, { retry: repeated || msg.attempts > 1 }),
        ),
      );
      msg.ack();
      // A job that asked for one of our routes but found none is processed, but worth a look.
      const write = NOTABLE_RESULTS.has(String(outcome.result)) ? log.warn : log.info;
      write("webhook.processed", "webhook processed", {
        ...fields,
        status: "processed",
        ...outcome,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      // A delivery whose own call GitHub refused for the rate limit is refused again until the
      // reset, so the retry waits at least that long instead of spending attempts on refusals.
      const resetSeconds = Math.ceil((rateLimitWaitMs(error) ?? 0) / 1000);
      const delaySeconds = Math.max(retryDelaySeconds(msg.attempts), resetSeconds);
      log.warn("webhook.processed", "webhook processing failed; retrying", {
        ...fields,
        status: "retrying",
        delaySeconds,
        error,
        durationMs: Date.now() - startedAt,
      });
      if (msg.attempts >= MAX_RETRIES) {
        await recordLastError(env.DEAD_LETTERS, msg.body.deliveryId, {
          error: errorMessage(error),
          attempts: msg.attempts,
          at: new Date().toISOString(),
        });
      }
      msg.retry({ delaySeconds });
    }
  });
}

// Archive first, then ack. If the write fails the message stays on the DLQ and comes back with the
// same backoff (the DLQ consumer's max_retries is 10, about an hour and a half). Each failure logs the full
// message, so even one that runs out of retries can be replayed from Workers Logs.
function deadLetter(env: Env, msg: Message<WebhookMessage>) {
  return withLogContext(webhookContext(msg), async () => {
    try {
      const letter = await traced("webhook.dead_letter", webhookAttributes(msg), () =>
        archiveDeadLetter(env.DEAD_LETTERS, msg.body, msg.attempts),
      );
      log.error("webhook.dead_lettered", "webhook dead-lettered", {
        deadLetterId: letter.id,
        githubEvent: letter.event,
        action: letter.action,
        attempts: letter.attempts,
        lastError: letter.lastError,
      });
      msg.ack();
    } catch (error) {
      log.error("webhook.dead_letter_not_archived", "webhook dead letter not archived; retrying", {
        attempts: msg.attempts,
        error,
        message: msg.body,
      });
      msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
    }
  });
}

// A delivery's message, read loosely: a dead letter can be a message that never had the shape its
// event promises.
function looseBody(msg: Message<WebhookMessage>) {
  return (msg.body ?? {}) as {
    app?: string;
    event?: string;
    action?: string;
    deliveryId?: string;
    installationId?: number | null;
    receivedAt?: string;
    repository?: { fullName?: string };
    job?: { id?: number; runId?: number };
  };
}

// The ids every line about a delivery carries, so its lines can be found by delivery, repo, job or
// run. The delivery id is its request id too.
function webhookContext(msg: Message<WebhookMessage>) {
  const body = looseBody(msg);
  return {
    work: `webhook:${body.event}`,
    requestId: body.deliveryId,
    deliveryId: body.deliveryId,
    installationId: body.installationId ?? undefined,
    repo: body.repository?.fullName,
    jobId: body.job?.id,
    runId: body.job?.runId,
  };
}

// What a delivery's span is tagged with, to find it by delivery, repo, job or run.
function webhookAttributes(msg: Message<WebhookMessage>) {
  const body = looseBody(msg);
  return {
    "github.app": body.app ?? "main",
    "github.event": body.event,
    "github.action": body.action,
    "github.delivery_id": body.deliveryId,
    "github.installation_id": body.installationId,
    "github.repository": body.repository?.fullName,
    "github.job_id": body.job?.id,
    "github.run_id": body.job?.runId,
    "queue.attempts": msg.attempts,
    "webhook.lag_ms": body.receivedAt ? Date.now() - Date.parse(body.receivedAt) : undefined,
  };
}

/**
 * Do the work for one delivery. Throw to retry. Returns what handled it, for the delivery's
 * `webhook.processed` line.
 */
export async function processWebhook(
  env: Env,
  message: WebhookMessage,
  // A delivery tried before, which may have been overtaken by the job's later events.
  { retry = false } = {},
): Promise<Fields> {
  // The RelayRunner Checks App (lint check runs) has its own installations and credentials, so its
  // deliveries never take the main App's paths below.
  // The RelayRunner Spend App (org billing) only sends installation events, which say which
  // accounts installed it.
  if (message.app === "spend") {
    if (message.event === "installation") await recordSpendInstallation(createDb(env.DB), message);
    return { handler: "spend_app" };
  }
  if (message.app === "checks") {
    const target = lintTarget(message);
    // Throws to retry: check runs that never open leave the pull request without its lint.
    if (target) await startLintChecks(env, target);
    return { handler: "checks_app", lint: target !== null };
  }
  // From here on the installation goes by our id. recordInstallation needs GitHub's too.
  if (
    message.installationId &&
    message.event !== "installation" &&
    message.event !== "installation_repositories"
  )
    message = {
      ...message,
      installationId: await installationIdOf(createDb(env.DB), message.installationId),
    };
  switch (message.event) {
    case "workflow_job": {
      // A job that asks for RelayRunner (`runs-on: relayrunner`) is a pick: it routes its run. The
      // run's other jobs are stored for the Activity page (they ran where the pick sent them), and
      // every other job the App sees is some other runner's, so recordWorkflowJob drops it.
      const isPick = usesRelayRunner(message.job.labels);
      const db = createDb(env.DB);
      // Read once here instead of by each step below.
      const lookup = message.installationId
        ? await recentInstallationAndWorkspace(db, message.installationId, { fresh: retry })
        : { installation: null, workspaceId: null };
      // A job that hit its timeout-minutes comes as cancelled: stored as timed out, it reads as the
      // failure it is everywhere the job shows.
      message = await withTimeout(env, db, message, lookup);
      // A pick, or a job in a run with one. Matched on run id alone, so a re-run of failed jobs (a
      // new attempt that reuses the earlier attempt's pick output) still counts as routed.
      const inRoutedRun =
        lookup.installation !== null && (isPick || (await runHasPick(db, message.job.runId)));
      // Every job's timing, ours or not, goes to job_timing too, for the usage report and every
      // other report once it finishes; before then only when live-rows.ts says so. The writes touch
      // separate tables, so they run together.
      // A finished job's spans go out alongside, for workspaces that export traces (Settings →
      // Telemetry). The export never throws.
      const [stored] = await Promise.all([
        storesJob(db, message, inRoutedRun),
        // Reads the job's stored row, so it comes before the row says the job started.
        inRoutedRun ? noteLongWait(env, db, message, lookup.workspaceId) : null,
      ]);
      const [, finished] = await Promise.all([
        recordWorkflowJob(db, message, isPick, inRoutedRun, lookup),
        stored ? recordJobTiming(db, message, lookup) : null,
        exportJob(env, db, message),
      ]);
      // A routed job's minutes, once, for the Relay overview dashboard's job minutes chart.
      const routed = finished ? await routedMinutes(db, message, finished) : {};
      const job = {
        workspaceId: lookup.workspaceId ?? undefined,
        jobName: message.job.name,
        workflow: message.job.workflowName,
        runAttempt: message.job.runAttempt,
        runnerName: message.job.runnerName ?? undefined,
        conclusion: message.job.conclusion ?? undefined,
      };
      const fields = await routeJob(env, message, lookup.workspaceId, isPick);
      // A finished job on one of the workspace's machines says whether the machine is healthy.
      // A GitHub-hosted job GitHub refused for billing turns GitHub steps off for the account,
      // and a hosted provider's job it refused for its spend limit turns that provider's steps off.
      await Promise.all([
        noteMachineJob(
          env,
          db,
          message,
          lookup.workspaceId,
          fields.machineId as string | undefined,
        ),
        noteGitHubRefusal(env, message, lookup.workspaceId),
        noteProviderSpendLimit(env, message, lookup.workspaceId),
      ]);
      return { ...job, ...routed, ...fields };
    }
    case "workflow_run":
      // The run's title, trigger and status, for the Runs page.
      const db = createDb(env.DB);
      // Before it finishes, only a run live-rows.ts says to keep live.
      const stored = await storesRun(db, message);
      // And a finished run's root span, for workspaces that export traces.
      await Promise.all([stored && recordWorkflowRun(db, message), exportRun(env, db, message)]);
      // A failed run whose runner failed one of its routed jobs gets one more go, and so do jobs
      // GitHub refused for billing.
      // And its failing tests go in the pull request's comment, which never throws.
      // And a matrix GitHub never started shows in Activity and on the Router page.
      await Promise.all([
        retryRun(env, message),
        updateFailingTestsComment(env, message),
        noteUnstartedMatrices(env, message),
      ]);
      // An evaluation's attempt finished: start the next one, or finish it. A push that ran a
      // waiting evaluation's workflow may have added workflow_dispatch: try it again.
      await Promise.all([
        advanceEvaluation(env, db, message),
        resumeWaitingEvaluations(env, db, message),
        releaseRouteHolds(env, db, message),
      ]);
      return { handler: "workflow_run" };
    case "installation":
    case "installation_repositories":
      await recordInstallation(env, message);
      return { handler: "installation" };
    case "repository":
      if (message.installationId) {
        await recordRepositoryEvent(
          createDb(env.DB),
          message.installationId,
          message.action,
          message.repository,
          new Date(message.receivedAt),
        );
      }
      return { handler: "repository" };
    case "github_app_authorization": {
      // Their tokens no longer work: forget them, so reads that need them ask for a new sign-in.
      const forgotten = await forgetGitHubTokens(createDb(env.DB), message.senderId);
      log.info("github.authorization_revoked", "GitHub App authorization revoked", {
        githubUserId: message.senderId,
        forgotten,
      });
      return { handler: "authorization_revoked" };
    }
    case "pull_request":
      // When it opened and merged, for the Usage page's Pull requests table. Throws to retry: a
      // check run that never posts leaves the PR without its check.
      await Promise.all([
        recordPullRequest(createDb(env.DB), message),
        checkPullRequest(env, message),
      ]);
      return { handler: "pull_request" };
  }
  return { handler: "ignored" };
}

// Hands a job to whatever follows it: the route its pick made, an added runner it was sent to, a
// container, a hosted provider's takeover, or a PickRunner for a pick. Returns what handled it.
async function routeJob(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  workspaceId: string | null,
  isPick: boolean,
): Promise<Fields> {
  // A `queued` can be processed after its job ended (unordered, retried or replayed).
  if (
    message.action === "queued" &&
    startsRunner(message.job.labels) &&
    (await jobEnded(createDb(env.DB), message.job.id))
  )
    return { handler: "ignored", result: "job_ended" };
  // A job on a route's `rr-<id>` label: the run's pick chose a machine for it.
  const routeId = routeIdFromLabels(message.job.labels);
  if (routeId) return dispatchRoute(env, message, routeId, workspaceId);
  // A job on an added runner's label: the pick may have chosen that runner for it.
  const routingLabel = routingLabelFromLabels(message.job.labels);
  if (routingLabel) return trackRunnerJob(env, message, routingLabel);
  // A job on a label several added runners share: it queued for whichever frees first.
  const pool = poolLabelFromLabels(message.job.labels);
  if (pool) return trackPoolJob(env, message, pool, workspaceId);
  // A job that runs in a container: boot one for it on `queued`.
  if (usesContainerRunner(message.job.labels)) return startContainerRunner(env, message);
  // A job on a sandbox provider's label (Modal): start a sandbox for it in the workspace's own
  // account on `queued`.
  const sandbox = sandboxOfLabels(message.job.labels);
  if (sandbox && isLeaseProvider(sandbox.provider))
    return trackProviderRunner(env, message, sandbox);
  if (sandbox && isSandboxProvider(sandbox.provider))
    return startSandboxRunner(env, message, workspaceId, {
      ...sandbox,
      provider: sandbox.provider,
    });
  if (!isPick) return watchProviderJob(env, message, workspaceId);
  // On `queued`, wake a PickRunner for the job, which answers it with the Router's route.
  if (message.action === "queued" && message.installationId) {
    await env.PICK_RUNNER.getByName(String(message.job.id)).start({
      jobId: message.job.id,
      installationId: message.installationId,
      repo: message.repository.fullName,
      ...queuedAtOf(message.job.createdAt),
      ...(workspaceId ? { workspaceId } : {}),
    });
  }
  return { handler: "pick", labels: message.job.labels };
}

// Whether a `queued` job with these labels gets a machine, container or sandbox from routeJob. A
// Provider API runner is left out: ProviderRunner notes ended jobs itself, and needs the `queued`.
function startsRunner(labels: string[]) {
  if (routeIdFromLabels(labels) || usesContainerRunner(labels)) return true;
  const provider = sandboxOfLabels(labels)?.provider;
  return !!provider && !isLeaseProvider(provider) && isSandboxProvider(provider);
}

// Whether the job's end is stored. job_timing has every `completed`; workflow_job only those of
// routed runs, plus ends GitHub told us of when a webhook was lost.
async function jobEnded(db: Db, jobId: number) {
  const job = schema.workflowJob;
  const timing = schema.jobTiming;
  const [jobs, timings] = await db.batch([
    db
      .select({ id: job.id })
      .from(job)
      .where(and(eq(job.id, jobId), eq(job.status, "completed"))),
    db
      .select({ id: timing.id })
      .from(timing)
      .where(and(eq(timing.id, jobId), isNotNull(timing.completedAt))),
  ]);
  return jobs.length + timings.length > 0;
}

// One re-run per finished attempt: off a runner that refused its jobs, or else by the retry rules.
async function retryRun(env: Env, message: Extract<WebhookMessage, { event: "workflow_run" }>) {
  if (!(await retryRefusedRun(env, message))) await retryFailedRun(env, message);
}

// A job the run's pick sent to a hosted provider's label: on `queued`, a ProviderTakeover checks a
// minute later that the provider picked it up, and moves it if not (src/routing/provider-takeover.ts).
// Jobs that name a provider's label themselves, in a run no relay sent there, are left alone. One
// beside a routed job on that label is watched too, and the takeover leaves it queued once it can
// tell, so only a job that's stuck costs the reads for it. A routed job can queue before its decision
// is kept, and looks like the first kind then: the pick finds it once the decision is kept
// (src/routing/pick-handoff.ts), which is why the job is stored before this looks.
async function watchProviderJob(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  workspaceId: string | null,
): Promise<Fields> {
  const handled = { handler: "provider_job", watched: false };
  const { job, repository, installationId } = message;
  if (message.action !== "queued" || !installationId || !workspaceId || job.labels.length !== 1)
    return handled;
  const [label] = job.labels;
  const key = hostedProviderOf(label);
  if (!key) return handled;
  const db = createDb(env.DB);
  if (!(await pickedLabel(db, { repositoryId: repository.id, runId: job.runId, label })))
    return { ...handled, provider: key };
  const queuedAt = Date.parse(job.createdAt);
  await env.PROVIDER_TAKEOVER.getByName(takeoverName(job.id)).start({
    jobId: job.id,
    jobName: job.name,
    workflow: job.workflowName,
    installationId,
    workspaceId,
    repo: repository.fullName,
    repositoryId: repository.id,
    runId: job.runId,
    runAttempt: job.runAttempt,
    key,
    label,
    queuedAt: Number.isFinite(queuedAt) ? queuedAt : Date.parse(message.receivedAt),
  });
  return { ...handled, provider: key, watched: true };
}

// Hands a queued route job to the route's machine. The Router only gives the route to a job from
// the same repo and run as the pick that made it, so another repo can't borrow a machine by
// copying a label; anything else gets nothing and stays queued. Other actions only follow the job.
// Either way, the job's Activity row learns which machine the route chose.
async function dispatchRoute(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  routeId: string,
  workspaceId: string | null,
): Promise<Fields> {
  const handled = { handler: "route_job", routeId };
  if (!message.installationId) return handled;
  const db = createDb(env.DB);
  const job = {
    jobId: message.job.id,
    repositoryId: message.repository.id,
    runId: message.job.runId,
  };
  if (!workspaceId) return { ...handled, result: "no_route" };
  const router = env.ROUTER.getByName(workspaceId);
  if (message.action !== "queued") {
    const [machineId] = await Promise.all([
      router.machineFor(routeId, job),
      // A job that ended while it waited for a machine, such as a cancelled run, leaves the line.
      message.action === "completed" && router.dropWaiting(routeId, job),
    ]);
    if (machineId) await setJobMachine(db, message.job.id, machineId);
    // Its runner may hang and keep the machine's slot, so the machine hears the job is over.
    const { runnerId } = message.job;
    if (machineId && runnerId && message.action === "completed")
      await env.MACHINE_LINK.getByName(machineId).jobEnded(routeId, {
        jobId: message.job.id,
        runnerId,
      });
    return { ...handled, machineId: machineId ?? undefined };
  }
  // A re-run of failed jobs comes back on the earlier attempt's label: the Router routes it again.
  const route =
    (await router.claim(routeId, job)) ??
    (await router.reroute(routeId, {
      ...job,
      runAttempt: message.job.runAttempt,
      workspaceId,
      installationId: message.installationId,
      repo: message.repository.fullName,
    }));
  // The Router has it in hand. "waiting": it sends the job once a machine has room. "already_sent":
  // GitHub queued the job again after its machine started a runner for it.
  if (typeof route === "string") return { ...handled, result: route };
  if (!route) {
    // Nothing will ever take a job on a label our relay made for this very run (a re-run the
    // Router can't route again, #661): end it with the reason instead of leaving it queued for
    // GitHub's 24 hours. A label copied by hand or from another run isn't ours to end.
    const ours = await pickedLabel(db, {
      repositoryId: message.repository.id,
      runId: message.job.runId,
      label: routeLabel(routeId),
    });
    if (!ours) return { ...handled, result: "no_route" };
    await env.STRANDED_JOB.getByName(strandedJobName(routeId, message.job.id)).start({
      routeId,
      jobId: message.job.id,
      installationId: message.installationId,
      repo: message.repository.fullName,
      reason: "not_routable",
    });
    return { ...handled, result: "ended", reason: "not_routable" };
  }
  await setJobMachine(db, message.job.id, route.machineId);
  const startedAt = Date.now();
  const result = await env.MACHINE_LINK.getByName(route.machineId).run({ route, workspaceId });
  logDispatch({
    source: "webhook",
    result,
    routeId,
    machineId: route.machineId,
    workspaceId,
    sendMs: Date.now() - startedAt,
  });
  // The machine went offline or changed after the pick chose it: the job goes back in line.
  if (result === "offline" || result === "wrong_place") {
    const { machineId, createdAt } = route;
    await router.requeue(route.id, { sentFor: { machineId, createdAt }, result });
  }
  return { ...handled, result, machineId: route.machineId };
}

// Follows a job on a runner added from GitHub. GitHub delivers it to the runner itself, so there is
// nothing to hand off: `queued` claims the route the pick made (same repo and run), and a later
// action ends it once the job started, since the runner's own busy status covers it from then on.
// Either way, the job's Activity row learns which machine ran it. A job that asked for the label
// by hand, with no route, runs all the same; it just isn't ours to track.
async function trackRunnerJob(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  routingLabel: string,
): Promise<Fields> {
  const handled = { handler: "runner_job", routingLabel };
  const db = createDb(env.DB);
  const [machine] = await db
    .select({
      id: schema.machine.id,
      workspaceId: schema.machine.workspaceId,
      pausedAt: schema.machine.pausedAt,
    })
    .from(schema.machine)
    .where(and(eq(schema.machine.routingLabel, routingLabel), isNull(schema.machine.revokedAt)))
    .limit(1);
  // Only adopted GitHub runners carry a routing label, and each belongs to one workspace.
  if (!machine?.workspaceId) return { ...handled, result: "no_machine" };
  // Pausing took the label off the runner, so nothing would take a job queued on it now: end it,
  // so automatic retries route it again (Router.runnerPaused ends the ones queued before).
  if (message.action === "queued" && machine.pausedAt && message.installationId) {
    const routeId = `paused-${message.job.id}`;
    await env.STRANDED_JOB.getByName(strandedJobName(routeId, message.job.id)).start({
      routeId,
      jobId: message.job.id,
      installationId: message.installationId,
      repo: message.repository.fullName,
      reason: "paused",
      label: routingLabel,
    });
    return { ...handled, result: "ended", reason: "paused", machineId: machine.id };
  }
  const job = {
    jobId: message.job.id,
    repositoryId: message.repository.id,
    runId: message.job.runId,
  };
  const router = env.ROUTER.getByName(machine.workspaceId);
  const route =
    message.action === "queued"
      ? await router.claimRunner(machine.id, job)
      : await router.releaseRunnerJob(machine.id, job);
  if (route) await setJobMachine(db, message.job.id, machine.id);
  return { ...handled, result: route ? "tracked" : "no_route", machineId: machine.id };
}

// Follows a job on a pool label, as trackRunnerJob does for one runner's label. Which runner took it
// comes from the job's runner name (job-timings.ts addedRunner).
async function trackPoolJob(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  label: string,
  workspaceId: string | null,
): Promise<Fields> {
  const handled = { handler: "pool_job", poolLabel: label };
  if (!workspaceId) return { ...handled, result: "no_workspace" };
  const job = {
    jobId: message.job.id,
    repositoryId: message.repository.id,
    runId: message.job.runId,
  };
  const router = env.ROUTER.getByName(workspaceId);
  const tracked =
    message.action === "queued"
      ? Boolean(await router.claimPool(label, job))
      : await router.releasePoolJob(label, job);
  return { ...handled, result: tracked ? "tracked" : "no_route" };
}

// Keeps github_installation, its workspace, and the repos it can see in step with GitHub so the
// dashboard shows each org's real status. Every action carries the installation's current state,
// so a repeat is harmless, and upsertInstallation drops anything older than what the row holds
// (the queue is unordered and retries). Any action other than `deleted` makes the installation's
// workspace if the Setup URL hasn't yet (#316). `deleted` keeps the workspace, inactive, and a stale
// event landing after that changes nothing.
async function recordInstallation(
  env: Env,
  message: Extract<WebhookMessage, { event: "installation" | "installation_repositories" }>,
) {
  const db = createDb(env.DB);
  // Uses installationId, not the summary, so a message from an ingress that predates the summary
  // still removes the org.
  if (message.event === "installation" && message.action === "deleted") {
    const githubId = message.installationId;
    if (githubId) {
      const installationId = await installationIdOf(db, githubId);
      // Installed again since: the late news is about the installation before.
      if ((await githubIdOf(db, installationId)) !== githubId) return;
      // Read once, before the delete, for the Slack ping and the PostHog event. Never throws.
      const uninstall = await readUninstall(env, db, installationId).catch((error) => {
        log.error("operator.uninstall_ping_failed", "uninstall not read", { error });
        return null;
      });
      if (uninstall) {
        await Promise.all([
          pingUninstall(env, db, installationId, uninstall, installActor(message)),
          sendUninstallEvent(env, uninstall),
        ]);
      }
      const { installation, workspaceId } = await findInstallationAndWorkspace(db, installationId);
      if (workspaceId)
        await markUninstalled(db, installationId, githubId, new Date(message.receivedAt));
      // An enterprise's installation has no workspace to keep.
      else if (installation) await forgetInstallation(env, db, installationId);
      forgetRecentInstallations(installationId);
    }
    return;
  }
  const installation = message.installation;
  if (!installation) return;
  const observedAt = new Date(message.receivedAt);
  const id = await upsertInstallation(
    db,
    {
      id: installation.id,
      account: installation.account,
      repository_selection: installation.repositorySelection,
      suspended_at: installation.suspendedAt,
      permissions: installation.permissions,
    },
    observedAt,
  );
  if (id === null) return;
  // Installed again: this isolate may still hold it as uninstalled.
  forgetRecentInstallations(id);
  const created = message.event === "installation" && message.action === "created";
  await ensureWorkspace(db, id, created ? installActor(message) : undefined);
  // Whoever installed the App owns its workspace (#317).
  if (created && message.senderId) await recordInstaller(db, id, message.senderId);
  // `created` lists every repo the installation can see; other actions carry none.
  if (message.event === "installation") {
    await upsertRepositories(db, id, message.repositories, observedAt);
    if (created) {
      if (message.repositories.length) await removeUnlistedRepositories(db, id, observedAt);
      // A new workspace's recent runs, so it has history to evaluate providers against. Installed
      // again, it waits until nobody still uses a token from before.
      await queueRunHistory(env, db, id, id === installation.id ? 0 : TOKEN_CHECK_S);
    }
    return;
  }
  await upsertRepositories(db, id, message.added, observedAt);
  await removeRepositories(db, id, message.removed, observedAt);
}

// Starts a ContainerRunner for a queued `runs-on: relayrunner-container` job from an allowed org.
async function startContainerRunner(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
): Promise<Fields> {
  const org = message.repository.fullName.split("/")[0];
  const allowed = containerRunnerAllowed(env.CONTAINER_RUNNER_ORGS, org);
  const handled = { handler: "container_job", allowed };
  if (message.action !== "queued" || !message.installationId || !allowed) return handled;
  await env.CONTAINER_RUNNER.getByName(String(message.job.id)).start({
    jobId: message.job.id,
    installationId: message.installationId,
    repo: message.repository.fullName,
  });
  return handled;
}

// Starts a SandboxRunner (src/durable-objects/sandbox-runner.ts) for a queued job on a sandbox
// provider's label (one the Router answered, carrying the size it chose), from a workspace that
// connected that provider.
async function startSandboxRunner(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  workspaceId: string | null,
  sandbox: NonNullable<ReturnType<typeof sandboxOfLabels>> & { provider: SandboxProviderId },
): Promise<Fields> {
  const namespace = env.MODAL_RUNNER;
  const connected =
    !!workspaceId &&
    !!namespace &&
    (await sandboxAdapter(sandbox.provider).connected(createDb(env.DB), workspaceId, env));
  const handled = { handler: "sandbox_job", provider: sandbox.provider, allowed: connected };
  // A routed job that's over frees its sandbox in the workspace's pool count right away, rather
  // than at its runner's next check a minute later (Router.sandboxPick).
  if (message.action === "completed" && workspaceId) {
    await env.ROUTER.getByName(workspaceId).releaseSandbox(sandbox.label);
    return handled;
  }
  if (message.action !== "queued" || !message.installationId || !connected) return handled;
  const { job, repository } = message;
  const queuedAt = Date.parse(job.createdAt);
  await namespace!.getByName(String(job.id)).start({
    provider: sandbox.provider,
    label: sandbox.label,
    labels: job.labels,
    cpus: sandbox.cpus,
    jobId: job.id,
    jobName: job.name,
    workflow: job.workflowName,
    installationId: message.installationId,
    workspaceId: workspaceId!,
    repo: repository.fullName,
    repositoryId: repository.id,
    runId: job.runId,
    runAttempt: job.runAttempt,
    queuedAt: Number.isFinite(queuedAt) ? queuedAt : Date.parse(message.receivedAt),
  });
  return handled;
}

// Tells the ProviderRunner for a Provider API runner's label (src/durable-objects/provider-runner.ts)
// what its job did. A queue-time route asks the provider for its runner when its job queues; a pick
// that already asked hands the job to that runner, and a job that queues after that runner was
// given up on gets a fresh one from the ProviderRunner.
async function trackProviderRunner(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  sandbox: NonNullable<ReturnType<typeof sandboxOfLabels>>,
): Promise<Fields> {
  const handled = { handler: "provider_api_job", provider: sandbox.provider };
  const namespace = env.PROVIDER_RUNNER;
  if (!namespace) return handled;
  const runner = namespace.getByName(sandbox.label);
  const { job } = message;
  if (message.action === "queued" && message.installationId) {
    const queuedAt = Date.parse(job.createdAt);
    await runner.queued({
      jobId: job.id,
      jobName: job.name,
      workflow: job.workflowName,
      installationId: message.installationId,
      queuedAt: Number.isFinite(queuedAt) ? queuedAt : Date.parse(message.receivedAt),
    });
  } else if (message.action === "in_progress")
    await runner.inProgress(job.id, job.runnerName ?? null);
  else if (message.action === "completed")
    await runner.completed(job.id, job.conclusion ?? null, job.runnerName ?? null, {
      startedAt: timeOf(job.startedAt),
      completedAt: timeOf(job.completedAt),
    });
  return handled;
}

// A finished attempt (including cancellation) releases its pool slots and the
// queue-time routes whose jobs never queued (ProviderRunner.runCompleted).
export async function releaseRouteHolds(
  env: Env,
  db: Db,
  message: Extract<WebhookMessage, { event: "workflow_run" }>,
) {
  if (message.action !== "completed" || !message.installationId) return;
  const run = {
    repositoryId: message.repository.id,
    runId: message.run.id,
    runAttempt: message.run.runAttempt,
  };
  await releasePoolRun(
    db,
    { ...run, installationId: message.installationId },
    env.RUNNER_POOL_LINK,
  );
  const namespace = env.PROVIDER_RUNNER;
  if (!namespace) return;
  const { workspaceId } = await recentInstallationAndWorkspace(db, message.installationId);
  if (!workspaceId) return;
  const labels = await routeHoldLabels(db, workspaceId);
  await Promise.all(labels.map((label) => namespace.getByName(label).runCompleted(run)));
}

// A time GitHub sent, as epoch ms, or null when it sent none.
function timeOf(value: string | null | undefined) {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
}

// When GitHub queued a job, for the pick's queued-age fields. Nothing when GitHub sent no date.
function queuedAtOf(createdAt: string | null | undefined) {
  const at = createdAt ? Date.parse(createdAt) : NaN;
  return Number.isFinite(at) ? { queuedAt: at } : {};
}
