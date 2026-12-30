// Whether a bead organization can start a job now. bead sets aside a job's full time limit from the
// organization's credit before it starts it, and leaves the job queued when the credit doesn't cover
// that or no machine of its size is free. After 30 minutes it gives up on the job, which GitHub keeps
// queued (https://docs.bead.run/use-cases/ci-cd). Any part bead doesn't answer limits nothing: a
// missing number shouldn't stall CI.
import type { Backlog } from "@relayrunner/activity";
import type { AccountRoom } from "../../routing/running-limits.ts";
import {
  type BeadBalance,
  beadBalance,
  beadConnectionFor,
  beadConnections,
  beadFullSizes,
  type BeadJob,
  beadJobs,
  type BeadLabel,
} from "../connections/billing/bead.ts";
import type { AccountLimits, ProviderLimits } from "./types.ts";

// The time bead sets credit aside for, whatever the job's own timeout: 6 h 15 min.
const RESERVED_MINUTES = 375;
// How long a job waits at bead before the ones after it go elsewhere.
const STUCK_MINUTES = 1;

/** What bead says about the account. A part it didn't answer is null. */
export interface BeadAccount {
  suspended: boolean;
  labels: BeadLabel[];
  balance: BeadBalance | null;
  /** Machine sizes with none free. */
  fullSizes: string[] | null;
  jobs: BeadJob[] | null;
}

export const bead: ProviderLimits<BeadAccount | null> = {
  // Short, since credit and machines free up as jobs finish.
  reuseMs: 10_000,

  async readAccount(ctx) {
    const github = await beadConnections(ctx);
    const own = beadConnectionFor(github.connections, ctx.options.organization);
    // Another bead organization runs this account's jobs, so this one's credit says nothing of them.
    if (!own) return null;
    const [balance, fullSizes, jobs] = await Promise.all([
      ctx.optional(beadBalance(ctx)),
      ctx.optional(beadFullSizes(ctx)),
      ctx.optional(beadJobs(ctx, own.installationId)),
    ]);
    return { suspended: own.suspended, labels: github.labels, balance, fullSizes, jobs };
  },

  limitsFor(account, { label }) {
    if (!account) return {};
    if (account.suspended) return { held: { reason: "app_suspended" } };
    return {
      busy: busyFor(account, label),
      rooms: account.balance ? [creditRoom(account, account.balance)] : [],
      seen: (account.jobs ?? []).flatMap(({ runId, label, createdAt, waiting }) =>
        runId === null ? [] : [{ runId, label, seenAt: createdAt.getTime(), done: !waiting }],
      ),
    };
  },
};

// A job started from a snapshot runs on the size before `-snapshot-`.
const labelOf = (labels: BeadLabel[], label: string) => {
  const name = label.toLowerCase().replace(/-snapshot-.+$/, "");
  return labels.find((each) => each.label === name);
};

function busyFor({ labels, fullSizes, jobs }: BeadAccount, label: string): AccountLimits["busy"] {
  const size = labelOf(labels, label)?.size;
  if (size && fullSizes?.includes(size)) return { room: { cause: "size" } };
  const backlog = stuckJobs(jobs ?? [], label);
  return backlog && { backlog };
}

/** The jobs on `label` bead has left waiting. One waiting for credit counts in creditRoom instead. */
function stuckJobs(jobs: BeadJob[], label: string): Backlog | undefined {
  const stuck = jobs.filter(
    (job) =>
      job.waiting &&
      job.label === label &&
      job.reason !== null &&
      job.reason !== "insufficient_funds" &&
      Date.now() - job.createdAt.getTime() > STUCK_MINUTES * 60_000,
  );
  return stuck.length > 0 ? { jobs: stuck.length, minutes: STUCK_MINUTES } : undefined;
}

function creditRoom({ labels, jobs }: BeadAccount, balance: BeadBalance): AccountRoom {
  const needsUsd = (label: string) =>
    (labelOf(labels, label)?.usdPerMinute ?? 0) * RESERVED_MINUTES;
  // bead has set nothing aside yet for the jobs it has waiting.
  const waitingUsd = (jobs ?? [])
    .filter((job) => job.waiting)
    .reduce((sum, job) => sum + needsUsd(job.label), 0);
  return {
    unit: "usd",
    freeUsd: balance.freeUsd - waitingUsd,
    totalUsd: balance.freeUsd + balance.reservedUsd,
    needsUsd,
  };
}
