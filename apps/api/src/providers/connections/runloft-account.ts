// Whether the workspace's Runloft balance covers another job, for the Router's Runloft step. Runloft
// sets aside the cost of 6 hours on the job's machine, from the month's free minutes and the credit,
// before it starts the job, and leaves it queued until the balance covers that
// (https://runloft.dev/docs/limits/). So the step passes such a job on instead.
//
// It's read with the workspace's Runloft connection right before the step takes a job, and reused
// for RUNLOFT_TTL_MS; the jobs the Router sends to Runloft meanwhile are held (RunningRoom). Without
// a connection, with a token Runloft refuses, or when the read fails, the step takes the job: a
// missing number shouldn't stall CI.
import type { ProviderHeld, ProviderRoom } from "@relayrunner/activity";
import { isProviderLabel } from "@relayrunner/providers";
import { and, eq } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { errorMessage } from "../../errors.ts";
import { log } from "../../log.ts";
import { labelVcpus, type SeenJob } from "../../routing/running-limits.ts";
import { ProviderAuthError } from "./billing/index.ts";
import {
  type RunloftBalance,
  runloftBalance,
  type RunloftJob,
  runloftJobs,
} from "./billing/runloft.ts";
import { openToken, type TokenKeys } from "./provider-tokens.ts";

// How long a reading is reused. Short, since the balance frees up as jobs finish.
export const RUNLOFT_TTL_MS = 10_000;
const RESERVED_MINUTES = 360;
// What Runloft counts both a job's hold and its free minutes at (https://runloft.dev/pricing/).
const USD_PER_VCPU_MINUTE = 0.0015;
const FREE_MINUTE_VCPUS = 2;

export interface RunloftReading {
  balance: RunloftBalance;
  jobs: RunloftJob[];
}

/** Read the workspace's Runloft account with its connection, or null when it can't be. Never throws. */
export async function readRunloftAccount(
  env: TokenKeys,
  db: Db,
  workspaceId: string,
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<RunloftReading | null> {
  const connections = schema.providerConnection;
  const key = and(eq(connections.workspaceId, workspaceId), eq(connections.provider, "runloft"));
  const unreadable = (error: unknown) => {
    log.warn("provider.runloft_unreadable", "runloft account unreadable", { workspaceId, error });
    return null;
  };
  try {
    const [connection] = await db
      .select({
        token: connections.token,
        options: connections.options,
        failure: connections.failure,
      })
      .from(connections)
      .where(key)
      .limit(1);
    // A refused token stays refused until someone pastes a new one, which clears the failure.
    if (!connection || connection.failure === "token_rejected") return null;
    const token = await openToken(env, workspaceId, "runloft", connection.token);
    const ctx = { token, options: connection.options, fetch: fetcher };
    const [balance, jobs] = await Promise.all([runloftBalance(ctx, now), runloftJobs(ctx)]);
    return { balance, jobs };
  } catch (error) {
    // The provider page's Connection tab then says the token stopped working.
    if (error instanceof ProviderAuthError)
      await db
        .update(connections)
        .set({ failure: "token_rejected", error: errorMessage(error).slice(0, 500), failedAt: now })
        .where(key)
        .catch(unreadable);
    return unreadable(error);
  }
}

const leftUsd = ({ creditUsd, freeMinutes }: RunloftBalance) =>
  creditUsd + freeMinutes * FREE_MINUTE_VCPUS * USD_PER_VCPU_MINUTE;

/** Whether Runloft would start no job at all for now, or null when it would (or can't be told). */
export function runloftHeld(reading: RunloftReading | null): ProviderHeld | null {
  if (!reading) return null;
  if (reading.balance.blocked === "banned") return { reason: "account_suspended" };
  if (reading.balance.blocked === "spend_limit_reached") return { reason: "spend_cap" };
  return leftUsd(reading.balance) <= 0 ? { reason: "out_of_credit" } : null;
}

/** The jobs the balance already counts, which settle the holds on the ones the Router sent. */
export const runloftSeen = ({ jobs }: Pick<RunloftReading, "jobs">): SeenJob[] =>
  jobs.flatMap(({ runId, label, queuedAt, unread }) =>
    runId === null || unread ? [] : [{ runId, label, seenAt: queuedAt.getTime(), done: false }],
  );

const reserveUsd = (vcpus: number) => vcpus * USD_PER_VCPU_MINUTE * RESERVED_MINUTES;

/**
 * What a job on `label` is short of when the balance doesn't cover it, or null when it does. `held`
 * are the labels of jobs sent since the reading, to any provider.
 */
export function runloftCredit(
  { balance }: Pick<RunloftReading, "balance">,
  held: string[],
  label: string,
): ProviderRoom | null {
  const needsUsd = reserveUsd(labelVcpus("runloft", label));
  const ahead = [
    ...balance.waiting.map(({ vcpus, jobs }) => jobs * reserveUsd(vcpus)),
    ...held
      .filter((other) => isProviderLabel("runloft", other))
      .map((other) => reserveUsd(labelVcpus("runloft", other))),
  ].reduce((sum, usd) => sum + usd, 0);
  const freeUsd = Math.max(0, leftUsd(balance) - balance.heldUsd - ahead);
  // Rounded, so adding up decimals can't leave a job a fraction of a cent short.
  if (Math.round((freeUsd - needsUsd) * 1e6) >= 0) return null;
  // No `totalUsd`: Runloft's dashboard says one job at a time still runs on a balance that doesn't
  // cover it, so a job nothing else can take waits there rather than failing.
  return { cause: "credit", needsUsd, freeUsd };
}
