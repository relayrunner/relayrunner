// Runloft's API with a read-only account token. Its API tokens page says a token works on every
// endpoint the account's dashboard uses; the answers below are what the dashboard reads.
import {
  type AdapterContext,
  type BillingAdapter,
  date,
  num,
  ProviderApiError,
  requestJson,
  text,
} from "./types.ts";

const BASE = "https://runloft.dev/api/accounts";

export interface RunloftBalance {
  /** Credit before what's set aside for running jobs. Negative when the account owes some. */
  creditUsd: number;
  /** What's left of the month's free minutes, in minutes on 2 vCPU. */
  freeMinutes: number;
  /** Set aside for what's running. */
  heldUsd: number;
  /** Jobs waiting for credit, by size. */
  waiting: { vcpus: number; jobs: number }[];
  /** Why the account's new jobs wait, when they do. */
  blocked: string | null;
}

export interface RunloftJob {
  /** The GitHub account the job's repo is in. */
  owner: string | null;
  runId: number | null;
  label: string;
  queuedAt: Date;
  /** Waiting, with no reason given yet. The balance doesn't count such a job. */
  unread: boolean;
}

const get = <T>(ctx: AdapterContext, path: string) =>
  requestJson<T>(ctx, `${BASE}/${encodeURIComponent(ctx.options.account ?? "")}${path}`);

export async function runloftBalance(
  ctx: AdapterContext,
  now = new Date(),
): Promise<RunloftBalance> {
  const body = await get<{
    creditCents?: unknown;
    freeMinutesLeft?: unknown;
    heldCents?: unknown;
    waitingJobs2?: unknown;
    waitingJobs4?: unknown;
    blockedReason?: unknown;
  }>(ctx, `/overview?month=${now.toISOString().slice(0, 7)}`);
  const creditCents = num(body.creditCents);
  const freeMinutes = num(body.freeMinutesLeft);
  const heldCents = num(body.heldCents);
  if (creditCents === null || freeMinutes === null || heldCents === null)
    throw new ProviderApiError("Runloft's answer had no balance");
  return {
    creditUsd: creditCents / 100,
    freeMinutes,
    heldUsd: heldCents / 100,
    waiting: [
      { vcpus: 2, jobs: num(body.waitingJobs2) ?? 0 },
      { vcpus: 4, jobs: num(body.waitingJobs4) ?? 0 },
    ],
    blocked: text(body.blockedReason),
  };
}

/** The account's latest jobs, one page of them. */
export async function runloftJobs(ctx: AdapterContext): Promise<RunloftJob[]> {
  const body = await get<{
    items?: {
      repo?: unknown;
      label?: unknown;
      status?: unknown;
      blockedReason?: unknown;
      queuedAt?: unknown;
      htmlUrl?: unknown;
    }[];
  }>(ctx, "/jobs?cursor=&status=");
  if (!Array.isArray(body.items)) throw new ProviderApiError("Runloft's answer had no jobs");
  return body.items.flatMap((job) => {
    const label = text(job.label);
    const queuedAt = date(job.queuedAt);
    if (!label || !queuedAt) return [];
    return [
      {
        owner: text(job.repo)?.split("/")[0] ?? null,
        runId: num(/\/actions\/runs\/(\d+)/.exec(text(job.htmlUrl) ?? "")?.[1]),
        label,
        queuedAt,
        unread: job.status === "queued" && !text(job.blockedReason),
      },
    ];
  });
}

export const runloft: BillingAdapter = {
  async verify(ctx) {
    const [jobs] = await Promise.all([runloftJobs(ctx), runloftBalance(ctx)]);
    // Only its jobs name the account, so it has no name until the first one.
    return { accountName: jobs[0]?.owner ?? null };
  },

  async usage() {
    return { jobs: [], days: [] };
  },
};
