import { copyToHistory } from "../history/copy-queue.ts";
import { AppObject } from "./app-object.ts";
import { createDb } from "../db/index.ts";
import { errorMessage } from "../errors.ts";
import { workspaceInstallationToken } from "../github/workspace-token.ts";
import { GitHubError } from "../github/github-api.ts";
import { workflowJobRunner } from "../github/actions-api.ts";
import { deleteRunner, runnerBusy, type RunnerScope } from "../github/runners-api.ts";
import { log } from "../log.ts";
import {
  type LabelJob,
  type MintedRunner,
  mintLabelRunner,
  type RouteAnswer,
  type StartAnswer,
  startRefusal,
} from "../routing/api-provider-pick.ts";
import type { ProviderRefusal } from "../routing/routing.ts";
import { takeoverName } from "../routing/provider-takeover.ts";
import { memoryFor, SANDBOX_TIMEOUT_MS } from "../routing/sandbox-runner.ts";
import { leaseCancelled } from "@relayrunner/provider-adapter";
import type { HostedProviderId } from "@relayrunner/providers";
import { balanceStepProviders } from "@relayrunner/providers/catalog";
import {
  leaseCpus,
  leasedRunnerName,
  type SandboxProviderId,
} from "@relayrunner/providers/sandbox";
import { loadCatalog } from "../providers/catalog/provider-catalog.ts";
import {
  adapterContext,
  type CancelReason,
  leaseFor,
  providerApiTerms,
  type LeaseShape,
  providerLeasePrice,
  newRequestId,
} from "../providers/compute/provider-api.ts";
import {
  adapterOf,
  providerConnection,
  type ProviderConnection,
} from "../providers/compute/adapters.ts";
import {
  recordRequest,
  requestPrice,
  updateRequest,
} from "../providers/compute/provider-api-store.ts";
import {
  FINAL_WITHIN_DEFAULT_SECONDS,
  boundSeconds,
  ceilSeconds,
  providerName,
  decimalUnits,
  type LeasePrice,
  type MachinePrice,
  secondsDecimal,
} from "@relayrunner/providers";
import {
  type FinalUsage,
  finalUsage,
  githubAccountOf,
  type JobEvidence,
  receiptRow,
  insertReceipt,
} from "../receipts.ts";
import { autoTopUpSoon } from "../auto-top-up.ts";
import {
  closeHold,
  closeHoldQuery,
  holdAmount,
  GROW_RETRY_MS,
  growHold,
  holdCover,
  holdMicros,
  linkHold,
  placeHold,
  routeHoldId,
} from "../holds.ts";
import { insertPurchase, purchaseRow } from "../purchases.ts";
import { receiptJobCost } from "../ingest/job-cost.ts";
import { applyMark, markJobDirty } from "../ingest/job-rollup-dirty.ts";
import type { SandboxSpec } from "../sandboxes/adapter.ts";

// A runner the provider accepted has this long to come online in GitHub with its job. A label with
// no job queued by then has its runner cancelled; a job that queues later gets a runner of its own.
export const ONLINE_DEADLINE_MS = 3 * 60_000;
// When GitHub can't say whether the runner is busy at the deadline, ask again this often, this
// many times, before treating it as not busy.
const BUSY_RETRY_MS = 30_000;
const BUSY_RETRIES = 4;
// A start whose call never came back (the object restarted mid-call) is settled after this long:
// past the 10-second answer budget, so the call can't still be running.
const START_DEADMAN_MS = 30_000;
// Waits between tries when GitHub fails (a 5xx) to register a runner. Together well inside the
// dead-man timer, which runs from before the first try.
const MINT_RETRY_DELAYS_MS = [1000, 3000];
// A queued job with no runner on its way is picked up again after this long, in case the object
// restarted. Past the dead-man timer, so a start it was on is settled first.
const RESUME_MS = 60_000;
// A runner that came online but whose job never reported completed is checked with the provider
// once it would have hit its max runtime, then every 30 minutes for a day.
const ONLINE_CHECK_AFTER_MS = SANDBOX_TIMEOUT_MS + 10 * 60_000;
const ONLINE_CHECK_EVERY_MS = 30 * 60_000;
const ONLINE_CHECK_FOR_MS = 24 * 60 * 60_000;
// Cancels are retried until the provider confirms (200 or 404), for at most a day: once after a
// second, since one sent right after a start can reach the provider before the start is done there,
// then with backoff.
const CANCEL_FIRST_RETRY_MS = 1000;
const CANCEL_BACKOFF_MS = 30_000;
const CANCEL_MAX_RETRY_MS = 60 * 60_000;
const CANCEL_FOR_MS = 24 * 60 * 60_000;
// A cancel for a start the provider never answered treats "no such runner" as final only after
// this long: past the JIT config's 5-minute expiry, so a slow start can't still land.
const UNANSWERED_SETTLES_MS = 10 * 60_000;
// Usage is read 30 s after the runner is done, every 5 minutes for an hour, then hourly, until the
// provider says it's final or its finality deadline passes (usage_final_within_seconds in its
// price file's api block, at most a day). Every runner is read, since the provider bills us for
// runners that never took a job too.
const USAGE_FIRST_MS = 30_000;
// Reads keep going this long past the deadline, for a report that was on its way.
const USAGE_GRACE_MS = 10 * 60_000;
// [CONFIRM] A lease whose usage misses the deadline settles at bound B, the most the provider may
// invoice for it. Off: it records nothing and is logged for an operator.
export const LATE_USAGE_SETTLES_AT_BOUND = true;
// The purchase and receipt are retried with the cancel's backoff until they land, and logged as an
// error for an operator once they have failed for this long.
const RECEIPT_ALERT_MS = 24 * 60 * 60_000;

/** The job GitHub queued on the label, from its webhook. */
export interface QueuedOnLabel {
  jobId: number;
  jobName: string;
  workflow: string | null;
  installationId: number;
  queuedAt: number;
}

/** When GitHub says a job started and finished, from its `completed` webhook. */
export interface JobTimes {
  startedAt: number | null;
  completedAt: number | null;
}

// One POST /runners and the runner it asked for.
interface Request {
  requestId: string;
  // The provider asked. Requests from before a job could move have none: the label's (leaseJob).
  provider?: string;
  runnerId: number;
  scope: RunnerScope;
  runnerName: string;
  // starting: POST sent. waiting: 202, the runner hasn't taken a job. online: GitHub handed it the
  // job. done: refused, finished or cancelled.
  phase: "starting" | "waiting" | "online" | "done";
  startedAt: number;
  // The listed price the lease was priced at when we asked (also linked in lease_price). Requests
  // from before listed price ids were kept here have none, or one without an id; their price is read
  // from the link.
  price?: LeasePrice;
  acceptedAt?: number;
  // The provider's own id for the machine, from its start answer, handed back on every later call
  // (a provider may stop listing a machine once it ends, but still answer for it by id).
  providerRef?: string;
  job?: QueuedOnLabel;
  // The GitHub account the receipt is kept under, read when the request was recorded.
  githubAccountId?: number;
  // The runner took its job, so the user pays for its usage. Cancelled runners never set it.
  took?: true;
  // GitHub's job id and times for the job it ran, as evidence on the receipt.
  evidence?: JobEvidence;
  // starting: when to settle a start whose call never came back. waiting: the online deadline.
  deadlineAt?: number;
  busyTries?: number;
  // online: when to ask the provider about a job that never reported completed.
  checkAt?: number;
  // online: when its hold has to grow to cover a longer run. Unset once it covers the longest.
  growAt?: number;
  cancel?: {
    reason: CancelReason;
    firstAt: number;
    nextAt: number;
    tries: number;
    unanswered?: true;
  };
  // done after its job: end the machine, for a provider whose machine outlives the runner (its
  // adapter has release()). Retried with the cancel's backoff until the provider confirms.
  release?: { firstAt: number; nextAt: number; tries: number };
  usage?: {
    doneAt: number;
    nextAt: number;
    tries: number;
    last?: string;
    // How long the provider may take to make usage final, from its price file.
    finalWithinMs?: number;
  };
  // The purchase (every runner) and receipt (a runner that took its job) to write, from the
  // provider's final usage, retried until both inserts land.
  receipt?: {
    usage: FinalUsage;
    createdAt: number;
    nextAt: number;
    tries: number;
    alerted?: true;
  };
}

// A queued job that no runner has taken yet, and the providers that couldn't run it. It's dropped
// once a runner takes the job, it ends, or no provider is left (takeover).
interface Search {
  job: QueuedOnLabel;
  tried: { provider: string; why: string }[];
  // When to go on finding a provider, unless one's runner is on its way (onItsWay).
  resumeAt: number;
  // The request being started. It may hold money before it's recorded in `requests`.
  requestId?: string;
}

interface State {
  // Its provider is the one the pick chose, which the label names. The job can move to another.
  job: LabelJob;
  // Oldest first. Usually one; a job that queues after the first runner was cancelled, or a
  // re-run of a job on the same label, adds another.
  requests: Request[];
  // How many runners were named on the label, so jobs that queue together get a runner name each.
  named?: number;
  // The route (route()): the hold placed at the pick, until the first request takes it.
  routeHold?: string;
  // Jobs on the label that ended before their `queued` reached us (the webhook queue can deliver
  // a cancel's `completed` first), so the late `queued` starts nothing. The newest few.
  ended?: number[];
  // The queued jobs still waiting for a runner to take them.
  searches?: Search[];
}

const ENDED_KEPT = 20;
// The refusal of a provider that already has as many of our jobs as it allows (ProviderLimits).
const PROVIDER_LIMIT = "provider_limit";
const RUNNER_UNAVAILABLE: ProviderRefusal = { outcome: "failed", code: "runner_unavailable" };

/** When to try a cancel again after `tries` failed tries. */
export const cancelRetryMs = (tries: number) =>
  tries <= 1
    ? CANCEL_FIRST_RETRY_MS
    : Math.min(CANCEL_BACKOFF_MS * 2 ** (tries - 2), CANCEL_MAX_RETRY_MS);

/** When to read usage again, `sinceDone` after the runner was done. */
export const usageRetryMs = (sinceDone: number) =>
  sinceDone < 60 * 60_000 ? 5 * 60_000 : 60 * 60_000;

/** The label's job, on the provider the request asked. */
const leaseJob = (job: LabelJob, request: Pick<Request, "provider">): LabelJob =>
  request.provider ? { ...job, provider: request.provider } : job;

/** The runner hasn't taken a job yet, as far as we know. */
const pending = (request: Request) => request.phase === "starting" || request.phase === "waiting";

/** Whether a provider was asked for a runner for the job and hasn't failed it. */
const onItsWay = (state: State, jobId: number) =>
  state.requests.some((r) => r.job?.jobId === jobId && r.phase !== "done");

const sameName = (a: string | null | undefined, b: string) =>
  !!a && a.toLowerCase() === b.toLowerCase();

// One per label a Router picked for a Provider API provider. The pick only routes (route()): it
// holds the lease's money and keeps the label, without asking the provider. When GitHub queues a
// job on the label, it records the POST /runners in runner_request before sending it, and owns the
// runner from the provider's answer on: a runner whose job doesn't reach it by ONLINE_DEADLINE_MS
// is cancelled. A job whose provider refuses it, or whose runner never comes online, stays queued on
// its label and goes to the Balance step's next provider (place()). A re-run of a job on the label
// gets a runner of its own. It holds one alarm, for whichever of its timers is due first, and is idle
// in between. Webhooks for jobs on the label reach it through src/ingest/webhook-queue.ts.
export class ProviderRunner extends AppObject {
  // Jobs a provider is being found for, so a redelivered `queued` doesn't start a second runner.
  private placing = new Set<number>();

  /**
   * The pick's route, for queue-time provisioning: holds the lease's money and keeps the label,
   * without asking the provider. The provider is asked once GitHub queues a job on the label. Asked
   * again for the same run before that (a pick that lost its answer), the first hold stands.
   */
  async route(job: LabelJob): Promise<RouteAnswer> {
    const state = await this.read();
    if (state) {
      const again =
        state.routeHold &&
        state.job.repositoryId === job.repositoryId &&
        state.job.runId === job.runId &&
        state.job.runAttempt === job.runAttempt;
      return again
        ? { ok: true }
        : { ok: false, refused: { outcome: "failed", code: "duplicate" } };
    }
    const at = Date.now();
    const priced = await this.leasePrice(job, at);
    if ("refused" in priced) return { ok: false, refused: priced.refused };
    const routeHold = routeHoldId(job.label, at);
    const hold = await this.placeLeaseHold(
      job,
      { holdId: routeHold, requestId: null },
      priced.price,
      at,
      true,
    );
    if ("refused" in hold) return { ok: false, refused: hold.refused };
    await this.write({ job, requests: [], routeHold });
    log.info("provider_api.route", "held a route for its job", {
      provider: job.provider,
      label: job.label,
      workspaceId: job.workspaceId,
      priceKey: priced.price.key,
      heldMicros: hold.amountMicros,
    });
    return { ok: true };
  }

  /**
   * The run the label was routed for finished. A queue-time route whose job never queued (skipped
   * by an `if:`, a failed `needs`, or a cancelled run) can't use its hold any more: released here
   * rather than waiting for the 24-hour sweep.
   */
  async runCompleted(run: { repositoryId: number; runId: number; runAttempt: number }) {
    const state = await this.read();
    if (!state?.routeHold) return false;
    const { job } = state;
    if (
      job.repositoryId !== run.repositoryId ||
      job.runId !== run.runId ||
      job.runAttempt !== run.runAttempt
    )
      return false;
    const routeHold = state.routeHold;
    await this.write({ ...state, routeHold: undefined });
    await this.releaseHold(routeHold, Date.now());
    log.info("provider_api.route_released", "the routed run ended before its job queued", {
      provider: job.provider,
      label: job.label,
      workspaceId: job.workspaceId,
      runId: job.runId,
    });
    return true;
  }

  /** GitHub queued a job on the label. */
  async queued(queued: QueuedOnLabel): Promise<void> {
    const state = await this.read();
    if (!state || state.requests.some((r) => r.job?.jobId === queued.jobId)) return;
    if (state.searches?.some((search) => search.job.jobId === queued.jobId)) return;
    // Its job already ended (the cancel's `completed` reached us first): nothing to start.
    if (state.ended?.includes(queued.jobId)) return;
    await this.startSearch(queued);
    await this.place(queued);
  }

  /** GitHub handed a runner on the label its job. */
  async inProgress(jobId: number, runnerName: string | null): Promise<void> {
    const { request, unserved } = await this.taken(jobId, runnerName);
    await this.stopSearch(jobId);
    if (request && pending(request)) await this.online(request, Date.now());
    if (unserved) {
      await this.startSearch(unserved);
      await this.place(unserved);
    }
  }

  /** A job on the label finished, or was cancelled before it started. */
  async completed(
    jobId: number,
    conclusion: string | null,
    runnerName: string | null,
    times: JobTimes = { startedAt: null, completedAt: null },
  ) {
    const { request, unserved } = await this.taken(jobId, runnerName);
    const searching = await this.stopSearch(jobId);
    await this.finished(request, jobId, conclusion, runnerName, times, searching);
    if (unserved) {
      await this.startSearch(unserved);
      await this.place(unserved);
    }
  }

  private async finished(
    request: Request | null,
    jobId: number,
    conclusion: string | null,
    runnerName: string | null,
    times: JobTimes,
    searching: boolean,
  ) {
    const state = await this.read();
    if (!state) return;
    // Its `queued` hasn't reached us yet: remember the job, so that `queued` starts nothing.
    if (!request) {
      if (runnerName || state.ended?.includes(jobId)) return;
      const ended = [...(state.ended ?? []), jobId].slice(-ENDED_KEPT);
      // A route's job that was skipped never queues: its hold can go now, not at the run's end.
      const release =
        conclusion === "skipped" && !state.requests.length ? state.routeHold : undefined;
      await this.write({
        ...state,
        ended,
        ...(release && { routeHold: undefined }),
      });
      if (release) {
        await this.releaseHold(release, Date.now());
        log.info("provider_api.route_released", "the routed job was skipped", {
          provider: state.job.provider,
          label: state.job.label,
          workspaceId: state.job.workspaceId,
          jobId,
        });
      }
      return;
    }
    if (request.phase === "done") {
      // Cancelled between two providers: a late `queued` or resume() starts nothing for it.
      if (searching && !runnerName)
        await this.write({ ...state, ended: [...(state.ended ?? []), jobId].slice(-ENDED_KEPT) });
      return;
    }
    const now = Date.now();
    const db = createDb(this.env.DB);
    const usage = { doneAt: now, nextAt: now + USAGE_FIRST_MS, tries: 0 };
    // It ran on this runner when GitHub names it, even if `in_progress` never reached us. The user
    // pays for it however the job concluded, a cancel included.
    if (request.phase === "online" || sameName(runnerName, request.runnerName)) {
      await updateRequest(db, request.requestId, {
        state: "ended",
        endedAt: new Date(now),
      });
      const release = await this.releaseAfterJob(leaseJob(state.job, request), now);
      return this.patch(request.requestId, () => ({
        phase: "done",
        deadlineAt: undefined,
        checkAt: undefined,
        took: true,
        evidence: { jobId, ...times },
        usage,
        ...(release && { release }),
      }));
    }
    await this.endedFirst(state, request, conclusion, now);
  }

  // The job ended before this runner took it (cancelled, or another runner took it): stop the runner.
  private async endedFirst(state: State, request: Request, conclusion: string | null, now: number) {
    const db = createDb(this.env.DB);
    const usage = { doneAt: now, nextAt: now + USAGE_FIRST_MS, tries: 0 };
    const reason: CancelReason = conclusion === "cancelled" ? "job_cancelled" : "job_taken";
    await this.dropGithubRunner(state.job, request);
    await updateRequest(db, request.requestId, {
      state: "cancelled",
      cancelReason: reason,
    });
    await this.releaseHold(request.requestId, now);
    log.info("provider_api.cancel", "job ended before the provider runner took it", {
      ...ids(leaseJob(state.job, request), request),
      reason,
      conclusion,
    });
    await this.patch(request.requestId, () => ({
      phase: "done",
      deadlineAt: undefined,
      cancel: { reason, firstAt: now, nextAt: now, tries: 0 },
      usage,
    }));
  }

  async alarm() {
    const state = await this.read();
    if (!state) return;
    for (const { requestId } of state.requests) {
      const now = Date.now();
      let request = await this.request(requestId);
      if (!request) continue;
      const job = leaseJob(state.job, request);
      if (request.phase === "starting" && due(request.deadlineAt, now))
        await this.deadman(job, request, now);
      else if (request.phase === "waiting" && due(request.deadlineAt, now))
        await this.deadline(job, request, now);
      else if (request.phase === "online" && due(request.checkAt, now))
        await this.check(job, request, now);
      request = await this.request(requestId);
      if (request?.phase === "online" && due(request.growAt, now))
        await this.grow(job, request, now);
      request = await this.request(requestId);
      if (request?.cancel && due(request.cancel.nextAt, now))
        await this.tryCancel(job, request, now);
      request = await this.request(requestId);
      if (request?.release && due(request.release.nextAt, now))
        await this.tryRelease(job, request, now);
      request = await this.request(requestId);
      if (request?.usage && due(request.usage.nextAt, now)) await this.readUsage(job, request, now);
      request = await this.request(requestId);
      if (request?.receipt && due(request.receipt.nextAt, now))
        await this.tryReceipt(job, request, now);
    }
    await this.resume();
    await this.arm();
  }

  // Holds the money for a runner from `job.provider`, registers it with GitHub, records the request
  // and asks the provider. The record comes before the call, with a dead-man deadline, so one that
  // never comes back (the object restarted) still gets its runner cancelled. Null when a runner took
  // the job, or it ended, in the meantime. `limited`: only while the provider has room.
  private async launch(
    job: LabelJob,
    queued: QueuedOnLabel,
    requestId: string,
    limited: boolean,
  ): Promise<StartAnswer | null> {
    const db = createDb(this.env.DB);
    const [account, githubAccountId] = await Promise.all([
      this.account(job),
      // Kept for the receipt; read again when it's written if this read fails.
      githubAccountOf(db, job.installationId).catch(() => null),
    ]);
    if (!account)
      return {
        ok: false,
        refused: { outcome: "failed", code: "not_configured" },
      };
    const startedAt = Date.now();
    // The lease is priced now, at the cheapest listed price in the provider's price file that fits
    // its shape, and keeps that price whatever the file says later.
    const priced = await this.leasePrice(job, startedAt);
    if ("refused" in priced) return { ok: false, refused: priced.refused };
    const { price } = priced;
    // The lease's money is set aside before anything starts, so the provider is never asked for a
    // runner the workspace can't pay for. A route's first request takes the hold its pick placed.
    const hold = await this.leaseHold(job, requestId, price, startedAt, limited);
    if ("refused" in hold) return { ok: false, refused: hold.refused };
    const runner = await this.mint(job, queued);
    if (!runner) {
      await this.releaseHold(requestId, Date.now());
      return { ok: false, refused: RUNNER_UNAVAILABLE };
    }
    const spec: SandboxSpec = {
      jitConfig: runner.jitConfig,
      cpus: job.cpus,
      memoryMiB: memoryFor(job.cpus),
      timeoutMs: SANDBOX_TIMEOUT_MS,
      docker: true,
      cache: null,
      workspaceId: job.workspaceId,
      jobId: queued.jobId,
      repo: job.repo,
      runId: job.runId,
      runAttempt: job.runAttempt,
      runnerName: runner.name,
    };
    let listedPriceId: string;
    try {
      listedPriceId = await recordRequest(
        db,
        {
          requestId,
          provider: job.provider,
          workspaceId: job.workspaceId,
          repositoryId: job.repositoryId,
          repo: job.repo,
          runId: job.runId,
          runAttempt: job.runAttempt,
          label: job.label,
          githubRunnerId: runner.runnerId,
          jobId: queued.jobId,
          cpus: job.cpus,
          memoryGb: Math.round(spec.memoryMiB / 1024),
          maxRuntimeSeconds: Math.floor(spec.timeoutMs / 1000),
          customer: account.customer,
          state: "requested",
          requestedAt: new Date(startedAt),
        },
        price,
      );
    } catch (error) {
      // Nothing started yet, so refusing costs nothing.
      log.warn("provider_api.record_failed", "couldn't record a runner request", {
        provider: job.provider,
        label: job.label,
        error: errorMessage(error),
      });
      await this.releaseHold(requestId, Date.now());
      await this.dropGithubRunner(job, runner);
      return {
        ok: false,
        refused: { outcome: "failed", code: "record_unavailable" },
      };
    }
    const request: Request = {
      requestId,
      provider: job.provider,
      runnerId: runner.runnerId,
      scope: runner.scope,
      runnerName: runner.name,
      phase: "starting",
      startedAt,
      // Only what the money needs: the full listed price is kept in provider_listed_price.
      price: {
        listedPriceId,
        key: price.key,
        priceUsd: price.priceUsd,
        unit: price.unit,
        minimumSeconds: price.minimumSeconds,
        incrementSeconds: price.incrementSeconds,
      },
      deadlineAt: startedAt + START_DEADMAN_MS,
      job: queued,
      ...(githubAccountId !== null && { githubAccountId }),
    };
    const state = (await this.read())!;
    // A cancellation can arrive while GitHub registers the runner or D1 records the lease, and
    // another job's runner on the label can take this one (taken()). Either ends its search.
    if (!state.searches?.some((search) => search.job.jobId === queued.jobId)) {
      const ended = state.ended?.includes(queued.jobId);
      await this.releaseHold(requestId, Date.now());
      await this.dropGithubRunner(job, runner);
      await updateRequest(db, requestId, {
        state: "cancelled",
        cancelReason: ended ? "job_cancelled" : "job_taken",
      });
      return null;
    }
    await this.write({ ...state, requests: [...state.requests, request] });

    const result = await account.adapter.start(
      adapterContext(),
      account.account,
      leaseFor(spec, requestId, account.customer),
    );
    const answeredAt = Date.now();
    const waitMs = answeredAt - startedAt;
    if (result.ok) {
      // The provider's accepted_at, kept within the call: bound B counts from it.
      const said = result.acceptedAt ? Date.parse(result.acceptedAt) : answeredAt;
      const acceptedAt = Math.min(Math.max(said, startedAt), answeredAt);
      await updateRequest(db, requestId, {
        state: "accepted",
        answeredAt: new Date(answeredAt),
      });
      const providerRef = result.providerRef ?? undefined;
      await this.patch(requestId, (current) =>
        current.phase === "starting"
          ? {
              phase: "waiting",
              acceptedAt,
              deadlineAt: answeredAt + ONLINE_DEADLINE_MS,
              busyTries: 0,
              ...(providerRef && { providerRef }),
            }
          : { ...(providerRef && { providerRef }) },
      );
      log.info("provider_api.start", "provider accepted a runner", {
        ...ids(job, request),
        priceKey: price.key,
        waitMs,
      });
      await this.tellRouter(job, null);
      return { ok: true, priceKey: price.key };
    }
    const refused = startRefusal(result);
    await updateRequest(db, requestId, {
      state: "refused",
      refusal: refused.code ? `${refused.outcome}:${refused.code}` : refused.outcome,
      ...(result.refusal && { answeredAt: new Date(answeredAt) }),
    });
    await this.releaseHold(requestId, answeredAt);
    await this.dropGithubRunner(job, runner);
    // Every answer but a 202 is followed by a DELETE, so a start the provider half made is
    // stopped; only a lease it already cancelled isn't. No answer: it may have started anyway.
    const unanswered = refused.outcome === "no_answer";
    await this.patch(requestId, (current) => ({
      phase: "done",
      deadlineAt: undefined,
      ...(!leaseCancelled(result) && {
        cancel: {
          // The job can end before the provider answers, which is then why it's cancelled.
          reason: current.cancel?.reason ?? (unanswered ? "not_online" : "not_needed"),
          firstAt: answeredAt,
          nextAt: answeredAt,
          tries: 0,
          ...(unanswered && { unanswered: true as const }),
        },
      }),
    }));
    log.info("provider_api.start", "provider refused a runner", {
      ...ids(job, request),
      answered: result.refusal !== null,
      outcome: refused.outcome,
      code: refused.code,
      waitMs,
    });
    await this.tellRouter(job, refused, result.refusal?.retryAfterSeconds ?? null);
    return { ok: false, refused };
  }

  // Tells the Router's backoff what the provider answered, so the pick skips a failing one.
  private async tellRouter(
    job: LabelJob,
    refused: ProviderRefusal | null,
    retryAfterSeconds: number | null = null,
  ) {
    await this.env.ROUTER.getByName(job.workspaceId)
      .providerAnswered(job.provider, refused, retryAfterSeconds)
      .catch(() => undefined);
  }

  // Registers a one-job runner on the label with GitHub, or null when it can't.
  private async mint(
    job: LabelJob,
    queued: QueuedOnLabel,
  ): Promise<(MintedRunner & { name: string }) | null> {
    for (let tries = 0; ; tries++) {
      // A new name each time: a failed try may still have registered its runner.
      const name = await this.runnerName(job);
      try {
        const token = await this.token(job);
        return { ...(await mintLabelRunner(createDb(this.env.DB), token, job, name)), name };
      } catch (error) {
        const delay =
          error instanceof GitHubError && error.status >= 500
            ? MINT_RETRY_DELAYS_MS[tries]
            : undefined;
        log.warn("provider_api.start", "couldn't register a runner for a queued job", {
          provider: job.provider,
          label: job.label,
          jobId: queued.jobId,
          retrying: delay !== undefined,
          error: errorMessage(error),
        });
        if (delay === undefined) return null;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  // The request's hold: the route's, linked to the request, when the route still has one; else a
  // new one, placed only if the balance covers it and, when `limited`, the provider has room. The
  // route's is for the provider the pick chose, so a job that moves on gives it back.
  private async leaseHold(
    job: LabelJob,
    requestId: string,
    price: MachinePrice,
    at: number,
    limited: boolean,
  ) {
    const state = await this.read();
    if (state?.routeHold) {
      const { routeHold } = state;
      await this.write({ ...state, routeHold: undefined });
      if (job.provider !== state.job.provider) await this.releaseHold(routeHold, at);
      else if (await linkHold(createDb(this.env.DB), routeHold, requestId).catch(() => false))
        return { amountMicros: 0 };
    }
    return this.placeLeaseHold(job, { holdId: requestId, requestId }, price, at, limited);
  }

  // The price a lease for the job gets now: the cheapest listed price in the provider's price file
  // that fits its shape. A file that can't be read, or has no price that fits, refuses the lease.
  private async leasePrice(
    job: LabelJob,
    at: number,
  ): Promise<{ price: MachinePrice } | { refused: ProviderRefusal }> {
    const want = leaseShape(job);
    const read = await providerLeasePrice(createDb(this.env.DB), job.provider, want, at).catch(
      () => null,
    );
    if (read && "price" in read) return read;
    log.warn("provider_api.no_price", "couldn't price a lease from the provider's price file", {
      provider: job.provider,
      label: job.label,
      workspaceId: job.workspaceId,
      want,
      reason: read ? "no price fits" : "price file unreadable",
    });
    return {
      refused: read
        ? { outcome: "cannot_serve", code: "no_fitting_rate" }
        : { outcome: "failed", code: "no_price" },
    };
  }

  // Places a hold for the lease, or says why it can't. A hold that can't be read is a refusal too.
  // `limited`: only while the provider has room.
  private async placeLeaseHold(
    job: LabelJob,
    keys: { holdId: string; requestId: string | null },
    price: MachinePrice,
    at: number,
    limited: boolean,
  ): Promise<{ amountMicros: number } | { refused: ProviderRefusal }> {
    const hold = await placeHold(createDb(this.env.DB), {
      ...keys,
      workspaceId: job.workspaceId,
      provider: job.provider,
      label: job.label,
      amountMicros: holdMicros(price),
      vcpus: price.shape.cpus ?? job.cpus,
      at,
      ...(limited && { limits: adapterOf(job.provider)?.limits }),
    }).catch((error: unknown) => {
      log.warn("provider_api.hold_failed", "couldn't place a hold", {
        provider: job.provider,
        label: job.label,
        error: errorMessage(error),
      });
      return null;
    });
    if (!hold) return { refused: { outcome: "failed", code: "hold_unavailable" } };
    // A hold is the only thing that lowers the spendable balance (a receipt settles one for no
    // more than it held), so placing one, or finding it doesn't fit, is when a refill may be due.
    autoTopUpSoon(this.env, (promise) => this.ctx.waitUntil(promise), job.workspaceId);
    if (hold.placed) return { amountMicros: hold.amountMicros };
    log.info("provider_api.hold", "couldn't place a hold", {
      provider: job.provider,
      label: job.label,
      workspaceId: job.workspaceId,
      why: hold.why,
      atPick: keys.requestId === null,
    });
    return {
      refused:
        hold.why === "balance_low"
          ? { outcome: "balance_low" }
          : { outcome: "full", code: PROVIDER_LIMIT },
    };
  }

  // Finds a provider for a job queued on the label: the one its pick chose, then the Balance step's
  // others in their order. GitHub gives the job to any runner on its label, so it stays queued while
  // it moves. A provider without room is left for last, since our limit can be behind what it really
  // allows. When none takes it, the job is ended and its relay re-run on the next step.
  private async place(queued: QueuedOnLabel) {
    const { jobId } = queued;
    if (this.placing.has(jobId)) return;
    this.placing.add(jobId);
    try {
      const { job } = (await this.read())!;
      const providers = await this.providers(job);
      for (const limited of [true, false])
        for (const provider of providers) {
          const search = await this.search(jobId);
          if (!search) return;
          if (search.tried.some((each) => each.provider === provider)) continue;
          if (provider !== job.provider && (await this.backingOff(job, provider))) continue;
          const requestId = newRequestId();
          await this.setSearch(jobId, { requestId, resumeAt: Date.now() + RESUME_MS });
          const answer = await this.launch({ ...job, provider }, queued, requestId, limited).catch(
            (error: unknown): StartAnswer => {
              // A request it got as far as recording is settled by the dead-man timer.
              log.warn("provider_api.start", "couldn't start a runner for a queued job", {
                provider,
                label: job.label,
                jobId,
                error: errorMessage(error),
              });
              return { ok: false, refused: { outcome: "failed", code: "start_failed" } };
            },
          );
          if (!answer) return;
          if (answer.ok) return;
          const { outcome, code } = answer.refused;
          if (limited && code === PROVIDER_LIMIT) continue;
          // Another job may have been given this request (taken()): it goes on in resume().
          const owner = (await this.request(requestId))?.job?.jobId ?? jobId;
          await this.gaveUp(
            owner,
            provider,
            `the provider refused a runner for the job (${outcome})`,
          );
          // GitHub couldn't register the runner, which another provider doesn't change.
          if (answer.refused === RUNNER_UNAVAILABLE) return await this.takeover(job, queued);
        }
      if (await this.search(jobId)) await this.takeover(job, queued);
    } finally {
      this.placing.delete(jobId);
    }
  }

  // Whether the Router skips the provider now: it said to wait, or keeps failing.
  private backingOff(job: LabelJob, provider: string) {
    return this.env.ROUTER.getByName(job.workspaceId)
      .providerBackingOff(provider)
      .catch(() => false);
  }

  // The providers a job on the label can go to, in the order they're asked: the pick's, then the
  // Balance step's others with a machine that size, unless its relay named the one to try.
  private async providers(job: LabelJob): Promise<string[]> {
    if (job.only) return [job.provider];
    const catalog = await loadCatalog(createDb(this.env.DB)).catch(() => []);
    const others = balanceStepProviders(catalog)
      .map(({ id }) => id)
      .filter((id) => id !== job.provider && leaseCpus(id, job.cpus) === job.cpus);
    return [job.provider, ...others];
  }

  private async search(jobId: number) {
    return (await this.read())?.searches?.find((search) => search.job.jobId === jobId) ?? null;
  }

  private async startSearch(job: QueuedOnLabel) {
    const state = await this.read();
    if (!state || state.searches?.some((search) => search.job.jobId === job.jobId)) return;
    await this.write({
      ...state,
      searches: [...(state.searches ?? []), { job, tried: [], resumeAt: Date.now() + RESUME_MS }],
    });
  }

  private async setSearch(jobId: number, change: Partial<Search>) {
    const state = await this.read();
    if (!state?.searches) return;
    const searches = state.searches.map((search) =>
      search.job.jobId === jobId ? { ...search, ...change } : search,
    );
    await this.write({ ...state, searches });
  }

  // A provider couldn't run the job, so it isn't asked for it again.
  private async gaveUp(jobId: number, provider: string, why: string) {
    const search = await this.search(jobId);
    if (search && !search.tried.some((each) => each.provider === provider))
      await this.setSearch(jobId, { tried: [...search.tried, { provider, why }] });
  }

  // A runner took the job, it ended, or a takeover has it: no provider is asked for it any more.
  // Whether one was still being found for it.
  private async stopSearch(jobId: number): Promise<boolean> {
    const state = await this.read();
    if (!state?.searches?.some((search) => search.job.jobId === jobId)) return false;
    const searches = state.searches.filter((search) => search.job.jobId !== jobId);
    await this.write({ ...state, searches });
    return true;
  }

  // Goes on with the jobs that have no runner on its way: the object restarted between two
  // providers, or the runner they were given failed after another job took theirs.
  private async resume() {
    const now = Date.now();
    for (const { job, requestId, resumeAt } of (await this.read())?.searches ?? []) {
      const state = (await this.read())!;
      if (!due(resumeAt, now) || onItsWay(state, job.jobId)) continue;
      // Still under way, on slow calls: look again later.
      if (this.placing.has(job.jobId)) {
        await this.setSearch(job.jobId, { resumeAt: now + RESUME_MS });
        continue;
      }
      // It may have held the money without getting as far as asking.
      if (requestId && !(await this.request(requestId))) await this.releaseHold(requestId, now);
      await this.place(job);
    }
  }

  // The label's first runner takes its name and later ones, for a re-run or a matrix whose legs share
  // the label, a numbered one. Counted before the runner is made, since GitHub refuses a second
  // runner with the same name.
  private async runnerName(job: LabelJob) {
    const state = (await this.read())!;
    const named = state.named ?? state.requests.length;
    await this.write({ ...state, named: named + 1 });
    const name = leasedRunnerName(job.label, job.provider);
    return named ? `${name}-${named + 1}` : name;
  }

  // The start call never came back: settle it as unanswered. The job goes on in resume().
  private async deadman(job: LabelJob, request: Request, now: number) {
    await this.dropGithubRunner(job, request);
    const current = await this.request(request.requestId);
    if (current?.phase !== "starting") return;
    if (current.job)
      await this.gaveUp(current.job.jobId, job.provider, "the provider didn't answer");
    await this.patch(request.requestId, () => ({
      phase: "done",
      deadlineAt: undefined,
      cancel: { reason: "not_online", firstAt: now, nextAt: now, tries: 0, unanswered: true },
    }));
    await updateRequest(createDb(this.env.DB), request.requestId, {
      state: "refused",
      refusal: "no_answer",
    });
    await this.releaseHold(request.requestId, now);
  }

  // The online deadline: a runner GitHub lists busy, or names on the job, counts as online (a late
  // webhook). Otherwise it's cancelled, and its job goes to the next provider if it's still waiting.
  private async deadline(job: LabelJob, request: Request, now: number) {
    const jobId = request.job?.jobId;
    const [busy, found] = await this.token(job)
      .then((token) =>
        Promise.all([
          runnerBusy(token, request.scope, request.runnerId).catch(() => null),
          // Undefined: GitHub can't say, so the job counts as waiting.
          jobId ? workflowJobRunner(token, job.repo, jobId).catch(() => undefined) : undefined,
        ]),
      )
      .catch(() => [null, undefined] as const);
    // A webhook may have moved it on while GitHub answered, here and below.
    const asked = await this.request(request.requestId);
    if (!asked || asked.phase !== "waiting") return;
    const named =
      found?.runnerId === asked.runnerId || sameName(found?.runnerName, asked.runnerName);
    if (busy || named) {
      if (named && jobId) await this.stopSearch(jobId);
      return this.online(asked, now);
    }
    if (busy === null && (asked.busyTries ?? 0) < BUSY_RETRIES)
      return this.patch(asked.requestId, () => ({
        busyTries: (asked.busyTries ?? 0) + 1,
        deadlineAt: now + BUSY_RETRY_MS,
      }));
    await this.dropGithubRunner(job, asked);
    const current = await this.request(request.requestId);
    if (!current || current.phase !== "waiting") return;
    // Another job may have been given this request meanwhile (taken()): `found` isn't about that one.
    const waiting =
      current.job?.jobId !== jobId || found === undefined || found?.status === "queued";
    if (current.job && !waiting) await this.stopSearch(current.job.jobId);
    // Requests from before a job could move have no provider, and no search kept for their job.
    if (current.job && waiting && !current.provider) await this.startSearch(current.job);
    const queued = current.job && (await this.search(current.job.jobId)) ? current.job : null;
    const reason: CancelReason = queued ? "not_online" : "not_needed";
    if (queued)
      await this.gaveUp(
        queued.jobId,
        job.provider,
        "the provider's runner didn't come online in 3 minutes",
      );
    // Settled here before the record, so no webhook lands in between. A restart from now on moves
    // the job in resume(), and the usage read releases the hold.
    await this.patch(current.requestId, () => ({
      phase: "done",
      deadlineAt: undefined,
      cancel: { reason, firstAt: now, nextAt: now, tries: 0 },
      usage: { doneAt: now, nextAt: now + USAGE_FIRST_MS, tries: 0 },
    }));
    await updateRequest(createDb(this.env.DB), current.requestId, {
      state: "cancelled",
      cancelReason: reason,
    });
    await this.releaseHold(current.requestId, now);
    if (!queued)
      return log.info(
        "provider_api.cancel",
        "no job queued on the label in time",
        ids(job, current),
      );
    log.warn("provider_api.not_online", "provider runner didn't come online in time", {
      ...ids(job, current),
      jobId: queued.jobId,
    });
    await this.place(queued);
  }

  // A runner online past its max runtime whose job never reported completed: the provider says
  // whether it's still running.
  private async check(job: LabelJob, request: Request, now: number) {
    const account = await this.account(job);
    const status = account
      ? await account.adapter
          .status(adapterContext(), account.account, request.requestId, request.providerRef)
          .catch(() => null)
      : null;
    const running = status === null || status === "starting" || status === "running";
    if (running && now - (request.acceptedAt ?? request.startedAt) < ONLINE_CHECK_FOR_MS)
      return this.patch(request.requestId, () => ({
        checkAt: now + ONLINE_CHECK_EVERY_MS,
      }));
    log.warn("provider_api.stale", "provider runner online with no completed job", {
      ...ids(job, request),
      status,
    });
    await updateRequest(createDb(this.env.DB), request.requestId, {
      state: "ended",
      endedAt: new Date(now),
    });
    // It was online with its job, so the user pays for what the provider reports.
    const release = await this.releaseAfterJob(job, now);
    await this.patch(request.requestId, () => ({
      phase: "done",
      checkAt: undefined,
      took: true,
      evidence: {
        jobId: request.job?.jobId ?? null,
        startedAt: null,
        completedAt: null,
      },
      usage: { doneAt: now, nextAt: now, tries: 0 },
      ...(release && { release }),
    }));
  }

  // Kept here before the record, so a deadline under way sees it.
  private async online(request: Request, now: number) {
    const from = request.acceptedAt ?? now;
    const { growAfterMs } = holdCover(0);
    await this.patch(request.requestId, () => ({
      phase: "online",
      deadlineAt: undefined,
      checkAt: from + ONLINE_CHECK_AFTER_MS,
      ...(growAfterMs !== null && { growAt: from + growAfterMs }),
    }));
    await updateRequest(createDb(this.env.DB), request.requestId, {
      state: "online",
      onlineAt: new Date(now),
    });
  }

  // The job is still running near the end of what its hold covers. When the balance can't cover more,
  // the job keeps running and the hold is tried again later: the receipt charges what's held by then.
  private async grow(job: LabelJob, request: Request, now: number) {
    const ranMs = now - (request.acceptedAt ?? request.startedAt);
    const { minutes, growAfterMs } = holdCover(ranMs);
    let outcome: Awaited<ReturnType<typeof growHold>> | "failed" = "failed";
    try {
      const price = await this.priceOf(request);
      if (price)
        outcome = await growHold(createDb(this.env.DB), {
          requestId: request.requestId,
          workspaceId: job.workspaceId,
          amountMicros: holdMicros(price, minutes),
        });
    } catch (error) {
      log.warn("provider_api.hold_failed", "couldn't grow a hold", {
        ...ids(job, request),
        error: errorMessage(error),
      });
    }
    if (outcome === "balance_low")
      log.info("provider_api.hold", "the balance can't cover a longer run", {
        ...ids(job, request),
        workspaceId: job.workspaceId,
        minutes,
      });
    autoTopUpSoon(this.env, (promise) => this.ctx.waitUntil(promise), job.workspaceId);
    const again = outcome === "balance_low" || outcome === "failed";
    let growAt: number | undefined;
    if (again && ranMs < SANDBOX_TIMEOUT_MS) growAt = now + GROW_RETRY_MS;
    else if (outcome === "held" && growAfterMs !== null) growAt = now - ranMs + growAfterMs;
    await this.patch(request.requestId, () => ({ growAt }));
  }

  private async tryCancel(job: LabelJob, request: Request, now: number) {
    const cancel = request.cancel!;
    const account = await this.account(job);
    const answer = account
      ? await account.adapter
          .cancel(
            adapterContext(),
            account.account,
            request.requestId,
            cancel.reason,
            request.providerRef,
          )
          .catch(() => false as const)
      : false;
    // A runner the provider never answered for may still be starting there: a 404 only settles it
    // once the start could no longer happen (its JIT config expired).
    const done =
      answer === "cancelled" ||
      (answer === "unknown" &&
        (!cancel.unanswered || now - cancel.firstAt >= UNANSWERED_SETTLES_MS));
    const tries = cancel.tries + 1;
    if (done) {
      await updateRequest(createDb(this.env.DB), request.requestId, {
        cancelReason: cancel.reason,
        cancelledAt: new Date(now),
      });
      log.info("provider_api.cancel", "provider confirmed a cancel", {
        ...ids(job, request),
        reason: cancel.reason,
        tries,
      });
      return this.patch(request.requestId, () => ({ cancel: undefined }));
    }
    if (now - cancel.firstAt >= CANCEL_FOR_MS) {
      log.error("provider_api.cancel", "provider never confirmed a cancel", {
        ...ids(job, request),
        reason: cancel.reason,
        tries,
      });
      return this.patch(request.requestId, () => ({ cancel: undefined }));
    }
    await this.patch(request.requestId, () => ({
      // From the provider's answer, which can take longer than the first wait.
      cancel: { ...cancel, tries, nextAt: Date.now() + cancelRetryMs(tries) },
    }));
  }

  // A release to schedule once a runner's job finished, for a provider whose machine outlives its
  // runner (its adapter has release()). One whose adapter has none ends the machine by itself.
  private async releaseAfterJob(job: LabelJob, now: number) {
    const account = await this.account(job);
    return account?.adapter.release ? { firstAt: now, nextAt: now, tries: 0 } : undefined;
  }

  // The job finished on this runner: end the machine.
  private async tryRelease(job: LabelJob, request: Request, now: number) {
    const release = request.release!;
    const account = await this.account(job);
    const done = account?.adapter.release
      ? await account.adapter
          .release(adapterContext(), account.account, request.requestId, request.providerRef)
          .catch(() => false)
      : false;
    const tries = release.tries + 1;
    if (done) {
      log.info("provider_api.release", "provider ended the machine after its job", {
        ...ids(job, request),
        tries,
      });
      return this.patch(request.requestId, () => ({ release: undefined }));
    }
    if (now - release.firstAt >= CANCEL_FOR_MS) {
      log.error("provider_api.release", "provider never confirmed ending the machine", {
        ...ids(job, request),
        tries,
      });
      return this.patch(request.requestId, () => ({ release: undefined }));
    }
    await this.patch(request.requestId, () => ({
      release: { ...release, tries, nextAt: now + cancelRetryMs(tries) },
    }));
  }

  private async readUsage(job: LabelJob, request: Request, now: number) {
    const state = request.usage!;
    const account = await this.account(job);
    const finalWithinMs =
      state.finalWithinMs ??
      ((await providerApiTerms(createDb(this.env.DB), job.provider).catch(() => null))
        ?.finalWithinSeconds ?? FINAL_WITHIN_DEFAULT_SECONDS) * 1000;
    const usage = account
      ? await account.adapter
          .usage(adapterContext(), account.account, request.requestId, request.providerRef)
          .catch(() => null)
      : null;
    const tries = state.tries + 1;
    // Saved when it changes, not on every read. runner_request.usage is a record; the charge
    // comes from the receipt below.
    const last = usage ? JSON.stringify(usage) : state.last;
    if (usage && last !== state.last)
      await updateRequest(createDb(this.env.DB), request.requestId, {
        usage: usage as unknown as Record<string, unknown>,
      });
    const final = usage?.status === "final";
    const sinceDone = now - state.doneAt;
    const charged = request.took === true;
    const price = await this.priceOf(request);
    const reported = price ? finalUsage(usage) : null;
    if (final && !reported)
      log.error("provider_api.usage", "provider's final usage can't be recorded from", {
        ...ids(job, request),
        usage,
        priced: !!price,
      });
    if (reported?.ignored)
      log.warn("provider_api.usage_ignored", "usage has lines that aren't machine time", {
        ...ids(job, request),
        ignored: reported.ignored,
      });
    const late = !reported && sinceDone >= finalWithinMs + USAGE_GRACE_MS;
    if (reported || late) {
      const bound = price ? this.bound(request, price, state.doneAt) : null;
      const facts = !price
        ? null
        : reported
          ? capAtBound(reported, bound)
          : LATE_USAGE_SETTLES_AT_BOUND && bound !== null
            ? settleAtBound(bound, request.acceptedAt ?? null, state.doneAt)
            : null;
      log.info("provider_api.usage", "provider runner usage", {
        ...ids(job, request),
        jobId: request.job?.jobId,
        priceKey: price?.key,
        usage,
        final,
        settled: facts?.settled ?? "reported",
        boundSeconds: bound,
        tries,
      });
      if (facts?.settled === "capped")
        log.warn("provider_api.over_bound", "provider reported more usage than the lease can owe", {
          ...ids(job, request),
          reportedSeconds: reported?.quantity,
          boundSeconds: bound,
        });
      if (late)
        log.error("provider_api.late_usage", "provider usage missed its finality deadline", {
          ...ids(job, request),
          charged,
          settledAtBound: facts !== null,
          usage,
        });
      if (!facts) await this.releaseHold(request.requestId, now);
      // The usage read ends here for good, so later usage can't record again. The purchase and
      // receipt wait in storage until their inserts land.
      return this.patch(request.requestId, () => ({
        usage: undefined,
        ...(facts && {
          receipt: { usage: facts, createdAt: now, nextAt: now, tries: 0 },
        }),
      }));
    }
    await this.patch(request.requestId, () => ({
      usage: {
        ...state,
        tries,
        finalWithinMs,
        nextAt: now + usageRetryMs(sinceDone),
        ...(last && { last }),
      },
    }));
  }

  // The price the lease is charged at: kept with the request, else read from its lease_price link
  // (a request from before the link was kept here). Null when neither has one.
  private async priceOf(request: Request): Promise<LeasePrice | null> {
    if (request.price?.listedPriceId) return request.price;
    return requestPrice(createDb(this.env.DB), request.requestId).catch(() => null);
  }

  // Bound B in machine-seconds for an accepted lease (null when it was never accepted), at its
  // listed price's minimum and increment. The lease ends at GitHub's completed_at for its job, else
  // when RelayRunner was done with it.
  private bound(request: Request, price: LeasePrice, doneAt: number) {
    if (request.acceptedAt === undefined) return null;
    return boundSeconds({
      terms: price,
      maxRuntimeSeconds: Math.floor(SANDBOX_TIMEOUT_MS / 1000),
      acceptedAt: request.acceptedAt,
      endRef: request.evidence?.completedAt ?? doneAt,
    });
  }

  // Writes the purchase for every runner, the receipt for a runner that took its job, and closes
  // the hold, all in one batch. Repeating it is safe (the request id is the key), so it's retried
  // with backoff until it lands, however long that takes.
  private async tryReceipt(job: LabelJob, request: Request, now: number) {
    const pending = request.receipt!;
    const db = createDb(this.env.DB);
    const charged = request.took === true;
    let problem: string;
    try {
      const githubAccountId =
        request.githubAccountId ?? (await githubAccountOf(db, job.installationId));
      const price = await this.priceOf(request);
      if (!price) throw new Error(`no listed price for ${request.requestId}`);
      const lease = {
        requestId: request.requestId,
        workspaceId: job.workspaceId,
        provider: job.provider,
        acceptedAt: request.acceptedAt ?? request.startedAt,
        createdAt: pending.createdAt,
        usage: pending.usage,
        price,
      };
      const bought =
        githubAccountId === null
          ? null
          : purchaseRow({ ...lease, githubAccountId, tookJob: charged });
      const priced =
        githubAccountId === null || !charged
          ? null
          : receiptRow({
              ...lease,
              githubAccountId,
              job: request.evidence ?? null,
            });
      // The charge never passes the lease's hold. Leases from before holds have no hold.
      const held = priced ? await holdAmount(db, request.requestId) : null;
      const sold =
        priced && held !== null && priced.amountMicros > held
          ? { ...priced, amountMicros: held, preCapMicros: priced.amountMicros }
          : priced;
      if (priced && sold && sold.amountMicros < priced.amountMicros)
        log.warn("provider_api.charge_capped", "a charge was capped at its hold", {
          ...ids(job, request),
          pricedMicros: priced.amountMicros,
          heldMicros: held,
          chargedMicros: sold.amountMicros,
        });
      if (bought && (sold || !charged)) {
        // One batch, so the purchase, the receipt, the job's cost and the hold close land together
        // or not at all.
        // Each statement is safe to repeat, so a retry after a failed batch is too.
        await db.batch([
          insertPurchase(db, bought),
          ...(sold ? [insertReceipt(db, sold)] : []),
          // The receipt is the job's final cost, in place of the estimate its `completed` wrote.
          ...(sold?.jobId != null ? [receiptJobCost(db, { ...sold, jobId: sold.jobId })] : []),
          closeHoldQuery(db, request.requestId, sold ? "settled" : "released", now),
        ]);
        // The job rollup builds the job's day again with its final cost.
        if (sold?.jobId != null) {
          await applyMark(markJobDirty(db, sold.jobId, now));
          copyToHistory({ jobTiming: [sold.jobId] });
        }
        log.info("provider_api.receipt", "recorded a provider runner", {
          ...ids(job, request),
          listedPriceId: bought.listedPriceId,
          billedSeconds: bought.billedSeconds,
          costMicros: bought.amountMicros,
          chargedMicros: sold?.amountMicros ?? 0,
          tookJob: charged,
          tries: pending.tries + 1,
        });
        return this.patch(request.requestId, () => ({ receipt: undefined }));
      }
      problem = "the workspace's GitHub installation is gone";
    } catch (error) {
      problem = errorMessage(error);
    }
    const tries = pending.tries + 1;
    const alert = !pending.alerted && now - pending.createdAt >= RECEIPT_ALERT_MS;
    const fields = { ...ids(job, request), problem, tries };
    if (alert) log.error("provider_api.receipt_failed", "a receipt has failed for a day", fields);
    else log.warn("provider_api.receipt_failed", "couldn't write a receipt", fields);
    await this.patch(request.requestId, () => ({
      receipt: {
        ...pending,
        tries,
        nextAt: now + cancelRetryMs(tries),
        ...(alert && { alerted: true as const }),
      },
    }));
  }

  // Ends a hold the lease no longer needs. One that fails stays active until sweepHolds releases it.
  private async releaseHold(requestId: string, now: number) {
    await closeHold(createDb(this.env.DB), requestId, "released", now).catch((error: unknown) =>
      log.warn("provider_api.hold_failed", "couldn't release a hold", {
        requestId,
        error: errorMessage(error),
      }),
    );
  }

  // Ends a job no provider could run, and stops looking for one.
  private async takeover(job: LabelJob, queued: QueuedOnLabel) {
    const tried = (await this.search(queued.jobId))?.tried ?? [];
    const why =
      tried.find(({ provider }) => provider === job.provider)?.why ?? "no provider took it";
    const others = tried.filter(({ provider }) => provider !== job.provider);
    const failed = others.length
      ? `${why}, and neither could ${others.map(({ provider }) => providerName(provider)).join(" or ")}`
      : why;
    if (others.length)
      log.warn("provider_api.no_provider", "no Balance provider could run the job", {
        label: job.label,
        workspaceId: job.workspaceId,
        jobId: queued.jobId,
        tried,
      });
    await this.env.PROVIDER_TAKEOVER.getByName(takeoverName(queued.jobId))
      .start({
        jobId: queued.jobId,
        jobName: queued.jobName,
        workflow: queued.workflow,
        installationId: job.installationId,
        workspaceId: job.workspaceId,
        repo: job.repo,
        repositoryId: job.repositoryId,
        runId: job.runId,
        runAttempt: job.runAttempt,
        // A Provider API provider, or a hosted one leased through the balance.
        key: job.provider as SandboxProviderId | HostedProviderId,
        label: job.label,
        queuedAt: queued.queuedAt,
        failed,
        ...(job.only && { only: true as const }),
      })
      .catch((error: unknown) =>
        log.error("provider_api.not_online", "couldn't hand the job to a takeover", {
          provider: job.provider,
          label: job.label,
          jobId: queued.jobId,
          error: errorMessage(error),
        }),
      );
    await this.stopSearch(queued.jobId);
  }

  // The request a webhook is about: the runner GitHub named, else the one started for the job, the
  // one still under way when the job moved between providers.
  // Jobs that share the label can get each other's runners, since GitHub gives a job to any runner
  // with its label. The two requests then swap jobs. When the job has no runner of its own to swap,
  // the one this runner was started for is left without: `unserved`, for the caller to start one.
  private async taken(
    jobId: number,
    runnerName: string | null,
  ): Promise<{ request: Request | null; unserved?: QueuedOnLabel }> {
    const state = await this.read();
    const started = state?.requests.filter((r) => r.job?.jobId === jobId) ?? [];
    const own = started.find((r) => r.phase !== "done") ?? started.at(-1);
    const ran = state?.requests.find((r) => sameName(runnerName, r.runnerName));
    if (!state || !ran || ran === own || !pending(ran)) return { request: ran ?? own ?? null };
    const before = ran.job;
    const swap = own && pending(own) ? own : null;
    const request = { ...ran, job: { ...(own?.job ?? before!), jobId } };
    await this.write({
      ...state,
      requests: state.requests.map((r) =>
        r === ran ? request : r === swap ? { ...r, job: before } : r,
      ),
    });
    const db = createDb(this.env.DB);
    await updateRequest(db, request.requestId, { jobId });
    if (swap) await updateRequest(db, swap.requestId, { jobId: before?.jobId ?? null });
    return { request, ...(!swap && before && { unserved: before }) };
  }

  private async read() {
    return (await this.ctx.storage.get<State>("state")) ?? null;
  }

  private async request(requestId: string) {
    return (await this.read())?.requests.find((r) => r.requestId === requestId) ?? null;
  }

  private async write(state: State) {
    await this.ctx.storage.put("state", state);
    await this.arm(state);
  }

  // Applies a change to the request as stored now, not as it was before an await, so a webhook
  // that landed in between isn't overwritten.
  private async patch(requestId: string, change: (current: Request) => Partial<Request>) {
    const state = await this.read();
    if (!state) return;
    const requests = state.requests.map((r) => {
      if (r.requestId !== requestId) return r;
      const next = { ...r, ...change(r) } as Record<string, unknown>;
      for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
      return next as unknown as Request;
    });
    await this.write({ ...state, requests });
  }

  // One alarm, for whichever timer is due first; none once nothing is. The state stays, so a late
  // webhook or a repeated call does nothing.
  private async arm(state?: State | null) {
    const current = state === undefined ? await this.read() : state;
    const due = (current?.requests ?? []).flatMap((r) =>
      [
        r.phase === "starting" || r.phase === "waiting" ? r.deadlineAt : undefined,
        r.phase === "online" ? r.checkAt : undefined,
        r.phase === "online" ? r.growAt : undefined,
        r.cancel?.nextAt,
        r.release?.nextAt,
        r.usage?.nextAt,
        r.receipt?.nextAt,
      ].filter((at): at is number => at !== undefined),
    );
    for (const { job, resumeAt } of current?.searches ?? [])
      if (!onItsWay(current!, job.jobId)) due.push(resumeAt);
    if (due.length > 0) await this.ctx.storage.setAlarm(Math.min(...due));
    else await this.ctx.storage.deleteAlarm();
  }

  private async dropGithubRunner(job: LabelJob, runner: Pick<Request, "scope" | "runnerId">) {
    await this.token(job)
      .then((token) => deleteRunner(token, runner.scope, runner.runnerId))
      .catch(() => undefined);
  }

  // The workspace's shared installation token (src/github/workspace-token.ts), not a fresh mint.
  private token(job: LabelJob) {
    return workspaceInstallationToken(this.env, job.workspaceId, job.installationId);
  }

  // The provider's adapter and the credentials to call it with.
  private account(job: LabelJob): Promise<ProviderConnection | null> {
    return providerConnection(this.env, createDb(this.env.DB), job.provider, job.workspaceId).catch(
      () => null,
    );
  }
}

const due = (at: number | undefined, now: number) => at !== undefined && at <= now;

// Reported usage above bound B isn't owed: it's recorded at the bound.
function capAtBound(usage: FinalUsage, bound: number | null): FinalUsage {
  const { ignored: _ignored, ...facts } = usage as FinalUsage & {
    ignored?: number;
  };
  if (bound === null) return facts;
  const max = decimalUnits(secondsDecimal(bound))!;
  if ((decimalUnits(facts.quantity) ?? 0n) <= max) return facts;
  return {
    ...facts,
    quantity: secondsDecimal(bound),
    billedSeconds: bound,
    settled: "capped",
  };
}

// A lease whose usage never turned final settles at bound B, at its listed price.
function settleAtBound(bound: number, acceptedAt: number | null, doneAt: number): FinalUsage {
  const quantity = secondsDecimal(bound);
  return {
    quantity,
    billedSeconds: ceilSeconds(quantity),
    usageStartedAt: acceptedAt,
    usageEndedAt: doneAt,
    settled: "bound",
  };
}

function ids(job: LabelJob, request: Pick<Request, "requestId">) {
  return {
    provider: job.provider,
    requestId: request.requestId,
    label: job.label,
    workspaceId: job.workspaceId,
  };
}

/** What a lease asks a machine for. Every relay asks for Linux x64 today. */
function leaseShape(job: LabelJob): LeaseShape {
  return {
    os: "linux",
    arch: "x64",
    cpus: job.cpus,
    memoryGib: Math.round(memoryFor(job.cpus) / 1024),
  };
}
