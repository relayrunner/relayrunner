import { DurableObject } from "cloudflare:workers";
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import type { Env } from "../env.ts";
import { createDb } from "../db/index.ts";
import { errorMessage } from "../errors.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { deleteRunner, runnerBusy } from "../github/runners-api.ts";
import { log } from "../log.ts";
import type { NoAnswer, TrackedRunner } from "../routing/api-provider-pick.ts";
import { takeoverName } from "../routing/provider-takeover.ts";
import {
  cancelRunner,
  providerApiAdapter,
  runnerUsage,
  type ProviderApiAccount,
} from "../sandboxes/provider-api.ts";
import { updateRequest } from "../sandboxes/provider-api-store.ts";

// A runner has this long from the 202 to take its job before it's cancelled.
export const ONLINE_DEADLINE_MS = 3 * 60_000;
// Cancels are retried with backoff until the provider confirms (200 or 404), for at most a day.
const CANCEL_FIRST_RETRY_MS = 30_000;
const CANCEL_MAX_RETRY_MS = 60 * 60_000;
const CANCEL_FOR_MS = 24 * 60 * 60_000;
// A cancel for a start the provider never answered treats "no such runner" as final only after
// this long: past the JIT config's 5-minute expiry, so a slow start can't still land.
const UNANSWERED_SETTLES_MS = 10 * 60_000;
// Usage is read 30 s after the runner is done, every 5 minutes for an hour, then hourly for a day,
// until the provider says it's final.
const USAGE_FIRST_MS = 30_000;
const USAGE_FOR_MS = 24 * 60 * 60_000;

type CancelReason = "not_online" | "job_cancelled" | "job_taken";

/** The job GitHub queued on the runner's label, from its webhook. */
export interface QueuedOnLabel {
  jobId: number;
  jobName: string;
  workflow: string | null;
  installationId: number;
  queuedAt: number;
}

interface Watched extends NoAnswer {
  runnerId?: number;
  scope?: TrackedRunner["scope"];
  rate?: string;
  acceptedAt?: number;
  job?: QueuedOnLabel;
  // online: GitHub handed it the job. done: the job finished or the runner was cancelled.
  phase: "waiting" | "online" | "done";
  deadlineAt?: number;
  cancel?: { reason: CancelReason; firstAt: number; nextAt: number; tries: number };
  usage?: { doneAt: number; nextAt: number; tries: number };
}

/** When to try a cancel again after `tries` failed tries. */
export const cancelRetryMs = (tries: number) =>
  Math.min(CANCEL_FIRST_RETRY_MS * 2 ** Math.max(0, tries - 1), CANCEL_MAX_RETRY_MS);

/** When to read usage again, `sinceDone` after the runner was done. */
export const usageRetryMs = (sinceDone: number) =>
  sinceDone < 60 * 60_000 ? 5 * 60_000 : 60 * 60_000;

// One per runner a Provider API provider accepted (or never answered for), keyed by its label.
// Holds the 3-minute online deadline, retries cancels for up to a day, and reads the provider's
// usage once the runner is done, keeping runner_request current as it goes. Webhooks for jobs on
// the label tell it when the job queued, started and finished (src/ingest/webhook-queue.ts).
export class ProviderRunner extends DurableObject<Env> {
  /** Starts watching a runner the provider accepted: it has ONLINE_DEADLINE_MS to take its job. */
  async track(runner: TrackedRunner): Promise<void> {
    if (await this.ctx.storage.get("watched")) return;
    const watched: Watched = {
      ...runner,
      phase: "waiting",
      deadlineAt: runner.acceptedAt + ONLINE_DEADLINE_MS,
    };
    await this.save(watched);
  }

  /** The provider never answered the start: tell it to stop whatever it may have started. */
  async cancelUnanswered(runner: NoAnswer): Promise<void> {
    if (await this.ctx.storage.get("watched")) return;
    const now = Date.now();
    await this.save({
      ...runner,
      phase: "done",
      cancel: { reason: "not_online", firstAt: now, nextAt: now, tries: 0 },
    });
  }

  /** GitHub queued a job on the label. */
  async queued(job: QueuedOnLabel): Promise<void> {
    const watched = await this.ctx.storage.get<Watched>("watched");
    if (!watched || watched.job) return;
    await this.ctx.storage.put("watched", { ...watched, job });
    await updateRequest(createDb(this.env.DB), watched.requestId, { jobId: job.jobId });
  }

  /** GitHub handed the runner its job. */
  async inProgress(): Promise<void> {
    const watched = await this.ctx.storage.get<Watched>("watched");
    if (!watched || watched.phase !== "waiting") return;
    await this.online(watched, Date.now());
  }

  /** The job on the label finished, or was cancelled before it started. */
  async completed(conclusion: string | null): Promise<void> {
    const watched = await this.ctx.storage.get<Watched>("watched");
    if (!watched || watched.phase === "done") return;
    const now = Date.now();
    const db = createDb(this.env.DB);
    if (watched.phase === "waiting") {
      // Ended before the runner took it (cancelled, or another runner took it): stop the runner.
      const reason: CancelReason = conclusion === "cancelled" ? "job_cancelled" : "job_taken";
      await this.dropGithubRunner(watched);
      await updateRequest(db, watched.requestId, { state: "cancelled", cancelReason: reason });
      log.info("provider_api.cancel", "job ended before the provider runner took it", {
        ...ids(watched),
        reason,
        conclusion,
      });
      return this.save({
        ...watched,
        phase: "done",
        deadlineAt: undefined,
        cancel: { reason, firstAt: now, nextAt: now, tries: 0 },
        usage: { doneAt: now, nextAt: now + USAGE_FIRST_MS, tries: 0 },
      });
    }
    await updateRequest(db, watched.requestId, { state: "ended", endedAt: new Date(now) });
    await this.save({
      ...watched,
      phase: "done",
      usage: { doneAt: now, nextAt: now + USAGE_FIRST_MS, tries: 0 },
    });
  }

  async alarm() {
    const watched = await this.ctx.storage.get<Watched>("watched");
    if (!watched) return;
    const now = Date.now();
    let next = watched;
    if (next.deadlineAt !== undefined && next.phase === "waiting" && next.deadlineAt <= now)
      next = await this.deadline(next, now);
    if (next.cancel && next.cancel.nextAt <= now) next = await this.tryCancel(next, now);
    if (next.usage && next.usage.nextAt <= now) next = await this.readUsage(next, now);
    await this.save(next);
  }

  // Three minutes and GitHub never handed the runner its job: unless it's busy after all (a late
  // webhook), it's cancelled and the job, if one queued, ended and its relay re-run.
  private async deadline(watched: Watched, now: number): Promise<Watched> {
    if (watched.runnerId !== undefined && watched.scope) {
      const busy = await this.token(watched.installationId)
        .then((token) => runnerBusy(token, watched.scope!, watched.runnerId!))
        .catch(() => null);
      if (busy) return this.online(watched, now, false);
    }
    await this.dropGithubRunner(watched);
    await updateRequest(createDb(this.env.DB), watched.requestId, {
      state: "cancelled",
      cancelReason: "not_online",
    });
    log.warn("provider_api.not_online", "provider runner didn't come online in time", {
      ...ids(watched),
      jobId: watched.job?.jobId,
    });
    if (watched.job)
      await this.env.PROVIDER_TAKEOVER.getByName(takeoverName(watched.job.jobId))
        .start({
          jobId: watched.job.jobId,
          jobName: watched.job.jobName,
          workflow: watched.job.workflow,
          installationId: watched.installationId,
          workspaceId: watched.workspaceId,
          repo: watched.repo,
          repositoryId: watched.repositoryId,
          runId: watched.runId,
          runAttempt: watched.runAttempt,
          key: watched.provider,
          label: watched.label,
          queuedAt: watched.job.queuedAt,
          failed: "the provider's runner didn't come online in 3 minutes",
        })
        .catch((error: unknown) =>
          log.error("provider_api.not_online", "couldn't hand the job to a takeover", {
            ...ids(watched),
            error: errorMessage(error),
          }),
        );
    return {
      ...watched,
      phase: "done",
      deadlineAt: undefined,
      cancel: { reason: "not_online", firstAt: now, nextAt: now, tries: 0 },
      usage: { doneAt: now, nextAt: now + USAGE_FIRST_MS, tries: 0 },
    };
  }

  private async online(watched: Watched, now: number, persist = true) {
    const next: Watched = { ...watched, phase: "online", deadlineAt: undefined };
    await updateRequest(createDb(this.env.DB), watched.requestId, {
      state: "online",
      onlineAt: new Date(now),
    });
    if (persist) await this.save(next);
    return next;
  }

  private async tryCancel(watched: Watched, now: number): Promise<Watched> {
    const cancel = watched.cancel!;
    const account = await this.account(watched);
    const answer = account
      ? await cancelRunner(account, watched.requestId, cancel.reason).catch(() => false as const)
      : false;
    // A runner the provider never answered for may still be starting there: a 404 only settles it
    // once the start could no longer happen (its JIT config expired).
    const done =
      answer === "cancelled" ||
      (answer === "unknown" &&
        (watched.runnerId !== undefined || now - cancel.firstAt >= UNANSWERED_SETTLES_MS));
    const tries = cancel.tries + 1;
    if (done) {
      await updateRequest(createDb(this.env.DB), watched.requestId, {
        cancelReason: cancel.reason,
        cancelledAt: new Date(now),
      });
      log.info("provider_api.cancel", "provider confirmed a cancel", {
        ...ids(watched),
        reason: cancel.reason,
        tries,
      });
      return { ...watched, cancel: undefined };
    }
    if (now - cancel.firstAt >= CANCEL_FOR_MS) {
      log.error("provider_api.cancel", "provider never confirmed a cancel", {
        ...ids(watched),
        reason: cancel.reason,
        tries,
      });
      return { ...watched, cancel: undefined };
    }
    return { ...watched, cancel: { ...cancel, tries, nextAt: now + cancelRetryMs(tries) } };
  }

  private async readUsage(watched: Watched, now: number): Promise<Watched> {
    const state = watched.usage!;
    const account = await this.account(watched);
    const usage = account ? await runnerUsage(account, watched.requestId).catch(() => null) : null;
    const tries = state.tries + 1;
    if (usage)
      await updateRequest(createDb(this.env.DB), watched.requestId, {
        usage: usage as unknown as Record<string, unknown>,
      });
    const final = usage?.status === "final";
    const sinceDone = now - state.doneAt;
    if (final || sinceDone >= USAGE_FOR_MS) {
      log.info("provider_api.usage", "provider runner usage", {
        ...ids(watched),
        jobId: watched.job?.jobId,
        quotedRate: watched.rate,
        usage,
        final,
        tries,
      });
      return { ...watched, usage: undefined };
    }
    return { ...watched, usage: { ...state, tries, nextAt: now + usageRetryMs(sinceDone) } };
  }

  // Saves the state and sets the alarm for whatever is due next; drops it all once nothing is.
  private async save(watched: Watched) {
    const due = [
      watched.phase === "waiting" ? watched.deadlineAt : undefined,
      watched.cancel?.nextAt,
      watched.usage?.nextAt,
    ].filter((at): at is number => at !== undefined);
    // `watched` stays once done, so a late webhook or a repeated track does nothing.
    await this.ctx.storage.put("watched", watched);
    if (due.length > 0) await this.ctx.storage.setAlarm(Math.min(...due));
    else await this.ctx.storage.deleteAlarm();
  }

  private async dropGithubRunner(watched: Watched) {
    if (watched.runnerId === undefined || !watched.scope) return;
    await this.token(watched.installationId)
      .then((token) => deleteRunner(token, watched.scope!, watched.runnerId!))
      .catch(() => undefined);
  }

  private token(installationId: number) {
    return appInstallationToken(this.env, installationId);
  }

  private account(watched: Watched): Promise<ProviderApiAccount | null> {
    return providerApiAdapter(watched.provider)
      .account(this.env, createDb(this.env.DB), watched.workspaceId)
      .catch(() => null);
  }
}

function ids(watched: {
  provider: SandboxProviderId;
  requestId: string;
  label: string;
  workspaceId: string;
}) {
  return {
    provider: watched.provider,
    requestId: watched.requestId,
    label: watched.label,
    workspaceId: watched.workspaceId,
  };
}
