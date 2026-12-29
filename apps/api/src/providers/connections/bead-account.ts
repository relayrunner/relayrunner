// Whether the workspace's bead organization can start a job now, for the Router's bead step. bead
// sets aside a job's full time limit from the organization's credit before it starts it, and leaves
// the job queued when the credit doesn't cover that or no machine of its size is free. After 30
// minutes it gives up on the job, which GitHub keeps queued (https://docs.bead.run/use-cases/ci-cd).
// So the step passes such a job on instead.
//
// It's read with the workspace's bead connection right before the step takes a job, and reused for
// BEAD_TTL_MS; the jobs the Router sends to bead meanwhile are held (RunningRoom). Without a
// connection, with a key bead refuses, or for any part bead doesn't answer, the step takes the job:
// a missing number shouldn't stall CI.
import type { Backlog, ProviderHeld, ProviderRoom } from "@relayrunner/activity";
import { isProviderLabel } from "@relayrunner/providers";
import { and, eq } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { errorMessage } from "../../errors.ts";
import { log } from "../../log.ts";
import type { SeenJob } from "../../routing/running-limits.ts";
import {
  type BeadBalance,
  beadBalance,
  beadConnectionFor,
  beadConnections,
  beadFullSizes,
  type BeadJob,
  beadJobs,
  type BeadLabel,
} from "./billing/bead.ts";
import { ProviderAuthError } from "./billing/index.ts";
import { openToken, type TokenKeys } from "./provider-tokens.ts";

// How long a reading is reused. Short, since credit and machines free up as jobs finish.
export const BEAD_TTL_MS = 10_000;
// The time bead sets credit aside for, whatever the job's own timeout: 6 h 15 min.
const RESERVED_MINUTES = 375;
// How long a job waits at bead before the ones after it go elsewhere.
const STUCK_MINUTES = 1;

/** What bead says about the account. A part it didn't answer is null. */
export interface BeadReading {
  suspended: boolean;
  labels: BeadLabel[];
  balance: BeadBalance | null;
  /** Machine sizes with none free. */
  fullSizes: string[] | null;
  jobs: BeadJob[] | null;
}

/** Read the workspace's bead account with its connection, or null when it can't be. Never throws. */
export async function readBeadAccount(
  env: TokenKeys,
  db: Db,
  workspaceId: string,
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<BeadReading | null> {
  const connections = schema.providerConnection;
  const key = and(eq(connections.workspaceId, workspaceId), eq(connections.provider, "bead"));
  const unreadable = (error: unknown) => {
    log.warn("provider.bead_unreadable", "bead account unreadable", { workspaceId, error });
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
    // A refused key stays refused until someone pastes a new one, which clears the failure.
    if (!connection || connection.failure === "token_rejected") return null;
    const token = await openToken(env, workspaceId, "bead", connection.token);
    const ctx = { token, options: connection.options, fetch: fetcher };
    const github = await beadConnections(ctx);
    const own = beadConnectionFor(github.connections, connection.options.organization);
    // Another bead organization runs this account's jobs, so this one's credit says nothing of them.
    if (!own) return null;
    const [balance, fullSizes, jobs] = await Promise.all([
      beadBalance(ctx).catch(unreadable),
      beadFullSizes(ctx).catch(unreadable),
      beadJobs(ctx, own.installationId).catch(unreadable),
    ]);
    return { suspended: own.suspended, labels: github.labels, balance, fullSizes, jobs };
  } catch (error) {
    // The provider page's Connection tab then says the key stopped working.
    if (error instanceof ProviderAuthError)
      await db
        .update(connections)
        .set({ failure: "token_rejected", error: errorMessage(error).slice(0, 500), failedAt: now })
        .where(key)
        .catch(unreadable);
    return unreadable(error);
  }
}

/** Whether bead would start no job at all for now, or null when it would (or can't be told). */
export const beadHeld = (reading: BeadReading | null): ProviderHeld | null =>
  reading?.suspended ? { reason: "app_suspended" } : null;

// A job started from a snapshot runs on the size before `-snapshot-`.
const labelOf = (labels: BeadLabel[], label: string) => {
  const name = label.toLowerCase().replace(/-snapshot-.+$/, "");
  return labels.find((each) => each.label === name);
};

/** Whether bead has no machine of the label's size free, or null when it has (or can't be told). */
export function beadSizeFull(
  { labels, fullSizes }: Pick<BeadReading, "labels" | "fullSizes">,
  label: string,
): ProviderRoom | null {
  const size = labelOf(labels, label)?.size;
  return size && fullSizes?.includes(size) ? { cause: "size" } : null;
}

/**
 * The jobs on `label` bead has left waiting, or null when none are. One waiting for credit counts
 * in beadCredit instead.
 */
export function beadStuck(
  { jobs }: Pick<BeadReading, "jobs">,
  label: string,
  now = Date.now(),
): Backlog | null {
  const stuck = (jobs ?? []).filter(
    (job) =>
      job.waiting &&
      job.label === label &&
      job.reason !== null &&
      job.reason !== "insufficient_funds" &&
      now - job.createdAt.getTime() > STUCK_MINUTES * 60_000,
  );
  return stuck.length > 0 ? { jobs: stuck.length, minutes: STUCK_MINUTES } : null;
}

/** The jobs bead knows of, which settle the holds on the ones the Router sent. */
export const beadSeen = ({ jobs }: Pick<BeadReading, "jobs">): SeenJob[] =>
  (jobs ?? []).flatMap(({ runId, label, createdAt, waiting }) =>
    runId === null ? [] : [{ runId, label, seenAt: createdAt.getTime(), done: !waiting }],
  );

/**
 * What a job on `label` is short of when the credit doesn't cover it, or null when it does. `held`
 * are the labels of jobs sent since the reading, to any provider.
 */
export function beadCredit(
  { labels, balance, jobs }: Pick<BeadReading, "labels" | "balance" | "jobs">,
  held: string[],
  label: string,
): ProviderRoom | null {
  const reserve = (of: string) => (labelOf(labels, of)?.usdPerMinute ?? 0) * RESERVED_MINUTES;
  const needsUsd = reserve(label);
  if (!balance || !needsUsd) return null;
  // bead has set nothing aside yet for the jobs it has waiting and the ones just sent.
  const ahead = [
    ...(jobs ?? []).filter((job) => job.waiting).map((job) => job.label),
    ...held.filter((other) => isProviderLabel("bead", other)),
  ].reduce((sum, other) => sum + reserve(other), 0);
  const freeUsd = Math.max(0, balance.freeUsd - ahead);
  // Rounded, so adding up decimals can't leave a job a fraction of a cent short.
  if (Math.round((freeUsd - needsUsd) * 1e6) >= 0) return null;
  return { cause: "credit", needsUsd, freeUsd, totalUsd: balance.freeUsd + balance.reservedUsd };
}
