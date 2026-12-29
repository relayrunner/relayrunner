import { copyToHistory } from "../history/copy-queue.ts";
import { AppObject } from "./app-object.ts";
import { createDb } from "../db/index.ts";
import { errorMessage } from "../errors.ts";
import { workspaceInstallationToken } from "../github/workspace-token.ts";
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
import { poolLimit } from "../routing/balance-pool.ts";
import { takeoverName } from "../routing/provider-takeover.ts";
import { memoryFor, SANDBOX_TIMEOUT_MS } from "../routing/sandbox-runner.ts";
import { leaseCancelled } from "@relayrunner/provider-adapter";
import type { HostedProviderId } from "@relayrunner/providers";
import { POOL_KEY, type SandboxProviderId } from "@relayrunner/providers/sandbox";
import {
  adapterContext,
  type CancelReason,
  leaseFor,
  providerApiTerms,
  type LeaseShape,
  providerLeasePrice,
  newRequestId,
} from "../providers/compute/provider-api.ts";
import { providerConnection, type ProviderConnection } from "../providers/compute/adapters.ts";
import {
  recordRequest,
  requestPrice,
  updateRequest,
} from "../providers/compute/provider-api-store.ts";
import {
  FINAL_WITHIN_DEFAULT_SECONDS,
  boundSeconds,
  ceilSeconds,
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
// A runner that came online but whose job never reported completed is checked with the provider
// once it would have hit its max runtime, then every 30 minutes for a day.
const ONLINE_CHECK_AFTER_MS = SANDBOX_TIMEOUT_MS + 10 * 60_000;
const ONLINE_CHECK_EVERY_MS = 30 * 60_000;
const ONLINE_CHECK_FOR_MS = 24 * 60 * 60_000;
// Cancels are retried with backoff until the provider confirms (200 or 404), for at most a day.
const CANCEL_FIRST_RETRY_MS = 30_000;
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
  // The provider asked, for the balance pool's jobs, whose label names none.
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

interface State {
  job: LabelJob;
  // Oldest first. Usually one; a job that queues after the first runner was cancelled, or a
  // re-run of a job on the same label, adds another.
  requests: Request[];
  // The route (route()): the hold placed at the pick, until the first request takes it.
  routeHold?: string;
  // Jobs on the label that ended before their `queued` reached us (the webhook queue can deliver
  // a cancel's `completed` first), so the late `queued` starts nothing. For the balance pool, also
  // those that started or ended, so they're not offered to another provider. The newest few.
  ended?: number[];
  // The balance pool's jobs still looking for a provider, and when to resume one the object
  // restarted in the middle of.
  seeking?: { job: QueuedOnLabel; at: number }[];
}

const ENDED_KEPT = 20;
// A pool job between two providers is picked up again after this long if the object restarted: past
// a start's dead-man deadline, so the start it was on is settled first.
const POOL_RESUME_MS = 60_000;

/** When to try a cancel again after `tries` failed tries. */
export const cancelRetryMs = (tries: number) =>
  Math.min(CANCEL_FIRST_RETRY_MS * 2 ** Math.max(0, tries - 1), CANCEL_MAX_RETRY_MS);

/** When to read usage again, `sinceDone` after the runner was done. */
export const usageRetryMs = (sinceDone: number) =>
  sinceDone < 60 * 60_000 ? 5 * 60_000 : 60 * 60_000;

const sameName = (a: string | null | undefined, b: string) =>
  !!a && a.toLowerCase() === b.toLowerCase();

// One per label a Router picked for a Provider API provider. The pick only routes (route()): it
// holds the lease's money and keeps the label, without asking the provider. When GitHub queues a
// job on the label, it records the POST /runners in runner_request before sending it, and owns the
// runner from the provider's answer on: a runner whose job doesn't reach it by ONLINE_DEADLINE_MS
// is cancelled, and a re-run of a job on the label gets a runner of its own. It holds one alarm, for whichever of its timers is
// due first, and is idle in between. Webhooks for jobs on the label reach it through
// src/ingest/webhook-queue.ts.
export class ProviderRunner extends AppObject {
  // Jobs whose late start is under way, so a redelivered `queued` doesn't start a second runner.
  private lateStarts = new Set<number>();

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
    const pool = job.pool && (await this.poolPrice(job, job.pool, at));
    const priced = pool ?? (await this.leasePrice(job, at));
    if ("refused" in priced) return { ok: false, refused: priced.refused };
    if (pool && "order" in pool) job = { ...job, pool: pool.order };
    const routeHold = routeHoldId(job.label, at);
    const hold = await this.placeLeaseHold(
      job,
      { holdId: routeHold, requestId: null },
      priced.price,
      at,
      false,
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
    // Its job already ended (the cancel's `completed` reached us first): nothing to start.
    if (state.ended?.includes(queued.jobId)) return;
    await this.once(queued.jobId, () => this.lateStart(state, queued));
  }

  /** GitHub handed a runner on the label its job. */
  async inProgress(jobId: number, runnerName: string | null): Promise<void> {
    const request = await this.find(jobId, runnerName);
    if (request && (request.phase === "waiting" || request.phase === "starting"))
      await this.online(request, Date.now());
    const state = await this.read();
    if (!state?.job.pool || !request) return;
    // Its runner is found: the job stops looking, and a runner another provider was still starting
    // for it isn't needed.
    await this.stopSeeking(jobId);
    if (!sameName(runnerName, request.runnerName)) return;
    for (const other of state.requests)
      if (
        other.requestId !== request.requestId &&
        other.job?.jobId === jobId &&
        (other.phase === "waiting" || other.phase === "starting")
      )
        await this.endedFirst(state, other, null, Date.now());
  }

  /** A job on the label finished, or was cancelled before it started. */
  async completed(
    jobId: number,
    conclusion: string | null,
    runnerName: string | null,
    times: JobTimes = { startedAt: null, completedAt: null },
  ) {
    const state = await this.read();
    if (!state) return;
    const request = await this.find(jobId, runnerName);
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
    if (state.job.pool) await this.stopSeeking(jobId);
    if (request.phase === "done") return;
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
    await this.resumeSeeking();
    await this.arm();
  }

  // Records the request, then asks the provider. The record comes first, with a dead-man deadline,
  // so a call that never comes back (the object restarted) still gets its runner cancelled.
  private async launch(
    job: LabelJob,
    runner: MintedRunner,
    queued: QueuedOnLabel,
    runnerName: string,
    requestId: string,
  ): Promise<StartAnswer> {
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
    const spec: SandboxSpec = {
      jitConfig: runner.jitConfig,
      cpus: job.cpus,
      memoryMiB: memoryFor(job.cpus),
      timeoutMs: SANDBOX_TIMEOUT_MS,
      docker: true,
      cache: null,
      workspaceId: job.workspaceId,
      jobId: queued?.jobId ?? 0,
      repo: job.repo,
      runId: job.runId,
      runAttempt: job.runAttempt,
      runnerName,
    };
    // The lease is priced now, at the cheapest listed price in the provider's price file that fits
    // its shape, and keeps that price whatever the file says later.
    const priced = await this.leasePrice(job, startedAt);
    if ("refused" in priced) return { ok: false, refused: priced.refused };
    const { price } = priced;
    // The lease's money is set aside before anything starts, so the provider is never asked for a
    // runner the workspace can't pay for. A route's first request takes the hold its pick placed.
    const hold = await this.leaseHold(job, requestId, price, startedAt, !!queued);
    if ("refused" in hold) return { ok: false, refused: hold.refused };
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
          jobId: queued?.jobId ?? null,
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
      return {
        ok: false,
        refused: { outcome: "failed", code: "record_unavailable" },
      };
    }
    const request: Request = {
      requestId,
      ...(job.pool && { provider: job.provider }),
      runnerId: runner.runnerId,
      scope: runner.scope,
      runnerName,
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
      ...(queued && { job: queued }),
      ...(githubAccountId !== null && { githubAccountId }),
    };
    const state = (await this.read()) ?? { job, requests: [] };
    // A pool's job that ended or started while this runner was made needs no more of them.
    if (job.pool && state.ended?.includes(queued.jobId)) {
      await updateRequest(db, requestId, { state: "cancelled", cancelReason: "job_cancelled" });
      await this.releaseHold(requestId, Date.now());
      return { ok: false, refused: JOB_ENDED };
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
        late: !!queued,
        waitMs,
      });
      return { ok: true, priceKey: price.key };
    }
    const refused = startRefusal(result);
    await updateRequest(db, requestId, {
      state: "refused",
      refusal: refused.code ? `${refused.outcome}:${refused.code}` : refused.outcome,
      ...(result.refusal && { answeredAt: new Date(answeredAt) }),
    });
    await this.releaseHold(requestId, answeredAt);
    // Every answer but a 202 is followed by a DELETE, so a start the provider half made is
    // stopped; only a lease it already cancelled isn't. No answer: it may have started anyway.
    const unanswered = refused.outcome === "no_answer";
    await this.patch(requestId, () => ({
      phase: "done",
      deadlineAt: undefined,
      ...(!leaseCancelled(result) && {
        cancel: {
          reason: unanswered ? ("not_online" as const) : ("not_needed" as const),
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
      late: !!queued,
      waitMs,
    });
    return {
      ok: false,
      refused,
      retryAfterSeconds: result.refusal?.retryAfterSeconds ?? null,
    };
  }

  // The request's hold: the route's, linked to the request, when the route still has one; else a
  // new one, placed only if the balance covers it.
  private async leaseHold(
    job: LabelJob,
    requestId: string,
    price: Pick<LeasePrice, "priceUsd" | "unit">,
    at: number,
    late: boolean,
  ) {
    const state = await this.read();
    if (state?.routeHold) {
      const routeHold = state.routeHold;
      await this.write({ ...state, routeHold: undefined });
      const linked = await linkHold(
        createDb(this.env.DB),
        routeHold,
        requestId,
        job.provider,
      ).catch(() => false);
      if (linked) return { amountMicros: 0 };
    }
    return this.placeLeaseHold(job, { holdId: requestId, requestId }, price, at, late);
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
  private async placeLeaseHold(
    job: LabelJob,
    keys: { holdId: string; requestId: string | null },
    price: Pick<LeasePrice, "priceUsd" | "unit">,
    at: number,
    late: boolean,
  ): Promise<{ amountMicros: number } | { refused: ProviderRefusal }> {
    const hold = await placeHold(createDb(this.env.DB), {
      ...keys,
      workspaceId: job.workspaceId,
      provider: job.provider,
      label: job.label,
      amountMicros: holdMicros(price),
      at,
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
    log.info("provider_api.hold", "the balance can't cover a hold", {
      provider: job.provider,
      label: job.label,
      workspaceId: job.workspaceId,
      late,
    });
    return { refused: { outcome: "balance_low" } };
  }

  // A job that queued on a route, after the label's runner was cancelled, or a re-run of a job on
  // the label: asks the provider for a runner for it now. One it can't get is ended and its relay
  // re-run on the next runner in the order.
  private async lateStart(state: State, queued: QueuedOnLabel) {
    const { job } = state;
    if (job.pool) return this.seek(queued);
    const answer = await this.start(job, queued, newRequestId());
    if (answer.ok) return;
    await this.takeover(
      job,
      queued,
      `the provider refused a runner for the job (${answer.refused.outcome})`,
    );
  }

  // Offers a pool's job to its providers in turn, cheapest first, until one accepts it. It stays
  // queued on its label throughout, so only when none can take it does the job end and its relay
  // re-run on the next runner in the order. A provider already asked for the job isn't asked again.
  private async seek(queued: QueuedOnLabel) {
    const { jobId } = queued;
    let refused: ProviderRefusal = { outcome: "full", code: "pool_full" };
    for (const provider of (await this.read())?.job.pool ?? []) {
      const state = await this.read();
      if (!state || state.ended?.includes(jobId)) return this.stopSeeking(jobId);
      if (state.requests.some((r) => r.job?.jobId === jobId && r.provider === provider)) continue;
      const others = (state.seeking ?? []).filter((each) => each.job.jobId !== jobId);
      const at = Date.now() + POOL_RESUME_MS;
      await this.write({ ...state, seeking: [...others, { job: queued, at }] });
      const requestId = newRequestId();
      const full = await this.takeSlot(provider, requestId, state.job.workspaceId, true);
      if (full) {
        refused = full;
        continue;
      }
      const answer = await this.start({ ...state.job, provider }, queued, requestId);
      if (answer.ok) return this.foundRunner(jobId);
      refused = answer.refused;
    }
    const state = await this.read();
    if (!state || state.ended?.includes(jobId)) return this.stopSeeking(jobId);
    log.warn("provider_api.pool_exhausted", "no provider in the balance pool took the job", {
      label: state.job.label,
      workspaceId: state.job.workspaceId,
      pool: state.job.pool,
      jobId,
      outcome: refused.outcome,
      code: refused.code,
    });
    await this.takeover(
      state.job,
      queued,
      `no provider in the balance pool could run the job (${refused.outcome})`,
    );
    await this.foundRunner(jobId);
  }

  // A provider accepted the pool's job, or a takeover has it: nothing to resume.
  private async foundRunner(jobId: number) {
    const state = await this.read();
    if (!state?.seeking) return;
    const seeking = state.seeking.filter((each) => each.job.jobId !== jobId);
    await this.write({ ...state, seeking: seeking.length ? seeking : undefined });
  }

  // The pool's job started or ended: no other provider is asked for it, now or later.
  private async stopSeeking(jobId: number) {
    const state = await this.read();
    if (!state) return;
    const seeking = (state.seeking ?? []).filter((each) => each.job.jobId !== jobId);
    const ended = state.ended?.includes(jobId)
      ? state.ended
      : [...(state.ended ?? []), jobId].slice(-ENDED_KEPT);
    await this.write({ ...state, ended, seeking: seeking.length ? seeking : undefined });
  }

  // Goes on with the pool's jobs that still have no provider after the object restarted.
  private async resumeSeeking() {
    const state = await this.read();
    const now = Date.now();
    for (const { job } of state?.seeking?.filter((each) => due(each.at, now)) ?? []) {
      if (!this.lateStarts.has(job.jobId)) {
        await this.once(job.jobId, () => this.seek(job));
        continue;
      }
      // Still under way, on a slow call: look again later.
      const current = await this.read();
      if (current?.seeking)
        await this.write({
          ...current,
          seeking: current.seeking.map((each) =>
            each.job.jobId === job.jobId ? { ...each, at: now + POOL_RESUME_MS } : each,
          ),
        });
    }
  }

  // Runs one start for a job at a time.
  private async once(jobId: number, start: () => Promise<void>) {
    if (this.lateStarts.has(jobId)) return;
    this.lateStarts.add(jobId);
    try {
      await start();
    } finally {
      this.lateStarts.delete(jobId);
    }
  }

  // Mints a runner for the job and asks `job.provider` to start it. A refusal removes the runner.
  private async start(
    job: LabelJob,
    queued: QueuedOnLabel,
    requestId: string,
  ): Promise<StartAnswer> {
    const db = createDb(this.env.DB);
    // A lease outside the pool uses the same account, so it's counted there too, but never refused.
    if (!job.pool) await this.takeSlot(job.provider, requestId, job.workspaceId, false);
    // A route's first runner takes the label's own name; a later one gets a numbered one.
    const asked = (await this.read())?.requests.length ?? 0;
    const name = asked ? `${job.label}-${asked + 1}` : job.label;
    let token: string | undefined;
    let runner: MintedRunner | undefined;
    let answer: StartAnswer;
    try {
      token = await this.token(job);
      runner = await mintLabelRunner(db, token, job, name);
      answer = await this.launch(job, runner, queued, name, requestId);
      await this.tellAnswer(job, answer);
    } catch (error) {
      answer = {
        ok: false,
        refused: { outcome: "failed", code: "runner_unavailable" },
      };
      log.warn("provider_api.start", "couldn't start a runner for a late job", {
        provider: job.provider,
        label: job.label,
        jobId: queued.jobId,
        error: errorMessage(error),
      });
    }
    if (answer.ok) return answer;
    if (token && runner)
      await deleteRunner(token, runner.scope, runner.runnerId).catch(() => undefined);
    // One that was never asked has no request to give its slot back.
    if (!(await this.request(requestId))) await this.freeSlot(job.provider, requestId);
    return answer;
  }

  // Tells the Router's backoff, or the pool's, what the provider answered, so the next pick skips a
  // failing one. The pool counts a success only once a runner comes online (online()).
  private async tellAnswer(job: LabelJob, answer: StartAnswer) {
    if (job.pool) {
      if (!answer.ok && answer.refused.outcome !== "balance_low" && answer.refused !== JOB_ENDED)
        await this.poolAnswered(job.provider, answer.refused, answer.retryAfterSeconds);
      return;
    }
    await this.env.ROUTER.getByName(job.workspaceId)
      .providerAnswered(
        job.provider,
        answer.ok ? null : answer.refused,
        answer.ok ? null : answer.retryAfterSeconds,
      )
      .catch(() => undefined);
  }

  // The pool's count and backoff (src/durable-objects/provider-pool.ts). It can't be reached: the
  // provider's own limit still holds, and a refusal moves the job on, so nothing waits for it.
  private pool() {
    return this.env.PROVIDER_POOL?.getByName(POOL_KEY);
  }

  private async poolAnswered(
    provider: string,
    refused: ProviderRefusal | null,
    retryAfterSeconds?: number | null,
  ) {
    await this.pool()
      ?.answered(provider, refused, retryAfterSeconds)
      .catch(() => undefined);
  }

  // Counts a machine against its provider's limit, or says why it can't have one. Not `limited`:
  // counts it whatever the limit.
  private async takeSlot(
    provider: string,
    requestId: string,
    workspaceId: string,
    limited: boolean,
  ): Promise<ProviderRefusal | null> {
    if (poolLimit(provider) === null) return null;
    try {
      return (await this.pool()?.take({ provider, requestId, workspaceId, limited })) ?? null;
    } catch (error) {
      log.warn("provider_api.pool_unavailable", "couldn't count a machine in the balance pool", {
        provider,
        requestId,
        error: errorMessage(error),
      });
      return null;
    }
  }

  // Gives a machine's slot back. One that fails is dropped once the machine can't still be running.
  private async freeSlot(provider: string, requestId: string) {
    if (poolLimit(provider) === null) return;
    await this.pool()
      ?.free(requestId)
      .catch(() => undefined);
  }

  // What a pool's job costs at each of its providers that has a machine that fits: the providers,
  // cheapest first, and the dearest one's price, so the route's hold covers whichever takes it.
  private async poolPrice(
    job: LabelJob,
    pool: string[],
    at: number,
  ): Promise<{ order: string[]; price: MachinePrice } | { refused: ProviderRefusal }> {
    const priced = await Promise.all(
      pool.map(async (provider) => ({
        provider,
        lease: await this.leasePrice({ ...job, provider }, at),
      })),
    );
    const fits = priced
      .flatMap(({ provider, lease }) =>
        "price" in lease ? [{ provider, price: lease.price, micros: holdMicros(lease.price) }] : [],
      )
      .sort((a, b) => a.micros - b.micros);
    const dearest = fits.at(-1);
    if (!dearest) {
      const refusals = priced.flatMap(({ lease }) => ("refused" in lease ? [lease.refused] : []));
      return {
        refused: refusals[0] ?? { outcome: "failed", code: "no_price" },
      };
    }
    const order = fits.map(({ provider }) => provider);
    // With every one full or failing, the job goes to the next step rather than queue to be refused.
    const closed = await this.pool()
      ?.closed(order)
      .catch(() => null);
    if (closed) return { refused: closed };
    return { order, price: dearest.price };
  }

  // The start call never came back: settle it as unanswered.
  private async deadman(job: LabelJob, request: Request, now: number) {
    await this.dropGithubRunner(job, request);
    await updateRequest(createDb(this.env.DB), request.requestId, {
      state: "refused",
      refusal: "no_answer",
    });
    await this.releaseHold(request.requestId, now);
    await this.patch(request.requestId, (current) =>
      current.phase === "starting"
        ? {
            phase: "done",
            deadlineAt: undefined,
            cancel: {
              reason: "not_online",
              firstAt: now,
              nextAt: now,
              tries: 0,
              unanswered: true,
            },
          }
        : {},
    );
  }

  // The online deadline: a runner GitHub lists busy counts as online (a late webhook). Otherwise
  // it's cancelled: with its job ended and the relay re-run when one queued (`not_online`), or
  // with the label left open for a later job when none did (`not_needed`).
  private async deadline(job: LabelJob, request: Request, now: number) {
    const busy = await this.token(job)
      .then((token) => runnerBusy(token, request.scope, request.runnerId))
      .catch(() => null);
    // A webhook may have moved it on while GitHub answered.
    const current = await this.request(request.requestId);
    if (!current || current.phase !== "waiting") return;
    if (busy) return this.online(current, now);
    if (busy === null && (current.busyTries ?? 0) < BUSY_RETRIES)
      return this.patch(current.requestId, () => ({
        busyTries: (current.busyTries ?? 0) + 1,
        deadlineAt: now + BUSY_RETRY_MS,
      }));
    const reason: CancelReason = current.job ? "not_online" : "not_needed";
    await this.dropGithubRunner(job, current);
    await updateRequest(createDb(this.env.DB), current.requestId, {
      state: "cancelled",
      cancelReason: reason,
    });
    await this.releaseHold(current.requestId, now);
    if (current.job) {
      log.warn("provider_api.not_online", "provider runner didn't come online in time", {
        ...ids(job, current),
        jobId: current.job.jobId,
      });
      if (job.pool)
        await this.poolAnswered(job.provider, { outcome: "failed", code: "not_online" });
      else
        await this.takeover(
          job,
          current.job,
          "the provider's runner didn't come online in 3 minutes",
        );
    } else log.info("provider_api.cancel", "no job queued on the label in time", ids(job, current));
    await this.patch(current.requestId, () => ({
      phase: "done",
      deadlineAt: undefined,
      cancel: { reason, firstAt: now, nextAt: now, tries: 0 },
      usage: { doneAt: now, nextAt: now + USAGE_FIRST_MS, tries: 0 },
    }));
    if (job.pool && current.job) await this.seekAgain(job, current.job);
  }

  // The runner a pool's job was given never came online: offers it to the next provider, unless
  // GitHub says the job isn't waiting any more.
  private async seekAgain(job: LabelJob, queued: QueuedOnLabel) {
    const found = await this.token(job)
      .then((token) => workflowJobRunner(token, job.repo, queued.jobId))
      .catch(() => null);
    if (found && found.status !== "queued") return this.stopSeeking(queued.jobId);
    await this.once(queued.jobId, () => this.seek(queued));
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

  private async online(request: Request, now: number) {
    if (request.provider) await this.poolAnswered(request.provider, null);
    await updateRequest(createDb(this.env.DB), request.requestId, {
      state: "online",
      onlineAt: new Date(now),
    });
    await this.patch(request.requestId, () => ({
      phase: "online",
      deadlineAt: undefined,
      checkAt: (request.acceptedAt ?? now) + ONLINE_CHECK_AFTER_MS,
    }));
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
      cancel: { ...cancel, tries, nextAt: now + cancelRetryMs(tries) },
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

  private async takeover(job: LabelJob, queued: QueuedOnLabel, failed: string) {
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
        // A Provider API provider, a hosted one leased through the balance, or the pool.
        key: job.provider as SandboxProviderId | HostedProviderId | typeof POOL_KEY,
        label: job.label,
        queuedAt: queued.queuedAt,
        failed,
      })
      .catch((error: unknown) =>
        log.error("provider_api.not_online", "couldn't hand the job to a takeover", {
          provider: job.provider,
          label: job.label,
          jobId: queued.jobId,
          error: errorMessage(error),
        }),
      );
  }

  // The request a webhook is about: by its job, else by the runner GitHub named. A pool's job can
  // have had several: the one GitHub named, else the one still under way, else the last.
  private async find(jobId: number, runnerName: string | null) {
    const requests = (await this.read())?.requests ?? [];
    const named = (r: Request) => sameName(runnerName, r.runnerName);
    const asked = requests.filter((r) => r.job?.jobId === jobId);
    return (
      asked.find(named) ??
      asked.find((r) => r.phase !== "done") ??
      asked.at(-1) ??
      requests.find(named) ??
      null
    );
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
    // The machine is gone, or on its way out with nothing left to ask for: its slot is free.
    const before = state.requests.find((r) => r.requestId === requestId);
    const after = requests.find((r) => r.requestId === requestId);
    if (before && after && !gone(before) && gone(after))
      await this.freeSlot(after.provider ?? state.job.provider, requestId);
  }

  // One alarm, for whichever timer is due first; none once nothing is. The state stays, so a late
  // webhook or a repeated call does nothing.
  private async arm(state?: State | null) {
    const current = state === undefined ? await this.read() : state;
    const due = (current?.requests ?? []).flatMap((r) =>
      [
        r.phase === "starting" || r.phase === "waiting" ? r.deadlineAt : undefined,
        r.phase === "online" ? r.checkAt : undefined,
        r.cancel?.nextAt,
        r.release?.nextAt,
        r.usage?.nextAt,
        r.receipt?.nextAt,
      ].filter((at): at is number => at !== undefined),
    );
    due.push(...(current?.seeking ?? []).map(({ at }) => at));
    if (due.length > 0) await this.ctx.storage.setAlarm(Math.min(...due));
    else await this.ctx.storage.deleteAlarm();
  }

  private async dropGithubRunner(job: LabelJob, request: Request) {
    await this.token(job)
      .then((token) => deleteRunner(token, request.scope, request.runnerId))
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

// A pool's job that ended before a runner was asked for: no provider refused it.
const JOB_ENDED: ProviderRefusal = { outcome: "failed", code: "job_ended" };

// Whether the provider has no machine for the request any more, as far as RelayRunner can tell.
const gone = (request: Request) => request.phase === "done" && !request.cancel && !request.release;

// The job as its request's provider was asked for it: a pool's label names no provider.
const leaseJob = (job: LabelJob, request: Pick<Request, "provider">): LabelJob =>
  request.provider ? { ...job, provider: request.provider } : job;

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
