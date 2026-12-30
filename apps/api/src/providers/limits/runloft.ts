// Whether a Runloft balance covers another job. Runloft sets aside the cost of 6 hours on the job's
// machine, from the month's free minutes and the credit, before it starts the job, and leaves it
// queued until the balance covers that (https://runloft.dev/docs/limits/).
import { labelVcpus } from "../../routing/running-limits.ts";
import {
  type RunloftBalance,
  runloftBalance,
  type RunloftJob,
  runloftJobs,
} from "../connections/billing/runloft.ts";
import type { ProviderLimits } from "./types.ts";

const RESERVED_MINUTES = 360;
// What Runloft counts both a job's hold and its free minutes at (https://runloft.dev/pricing/).
const USD_PER_VCPU_MINUTE = 0.0015;
const FREE_MINUTE_VCPUS = 2;

export interface RunloftAccount {
  balance: RunloftBalance;
  jobs: RunloftJob[];
}

export const runloft: ProviderLimits<RunloftAccount> = {
  // Short, since the balance frees up as jobs finish.
  reuseMs: 10_000,

  async readAccount(ctx) {
    const [balance, jobs] = await Promise.all([runloftBalance(ctx), runloftJobs(ctx)]);
    return { balance, jobs };
  },

  limitsFor({ balance, jobs }) {
    if (balance.blocked === "banned") return { held: { reason: "account_suspended" } };
    if (balance.blocked === "spend_limit_reached") return { held: { reason: "spend_cap" } };
    const leftUsd =
      balance.creditUsd + balance.freeMinutes * FREE_MINUTE_VCPUS * USD_PER_VCPU_MINUTE;
    if (leftUsd <= 0) return { held: { reason: "out_of_credit" } };
    const waitingUsd = balance.waiting.reduce(
      (sum, { vcpus, jobs }) => sum + jobs * reserveUsd(vcpus),
      0,
    );
    return {
      rooms: [
        // No `totalUsd`: Runloft's dashboard says one job at a time still runs on a balance that
        // doesn't cover it, so a job nothing else can take waits there rather than failing.
        {
          unit: "usd",
          freeUsd: leftUsd - balance.heldUsd - waitingUsd,
          needsUsd: (label) => reserveUsd(labelVcpus("runloft", label)),
        },
      ],
      // The jobs the balance already counts.
      seen: jobs.flatMap(({ runId, label, queuedAt, unread }) =>
        runId === null || unread ? [] : [{ runId, label, seenAt: queuedAt.getTime(), done: false }],
      ),
    };
  },
};

const reserveUsd = (vcpus: number) => vcpus * USD_PER_VCPU_MINUTE * RESERVED_MINUTES;
