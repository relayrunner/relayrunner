// How full the workspace's Beam account is, for the Router's Beam step. Beam leaves a job queued
// while the account is at its vCPU or runner limit, out of credit or paused, so the step passes the
// job on instead (https://docs.beam.cloud/v2/vm/github-runners).
//
// It's read with the workspace's Beam connection right before the step takes a job, and reused for
// BEAM_TTL_MS; the jobs the Router sends to Beam meanwhile are held (RunningRoom). Without a
// connection, with a key Beam refuses, or for any part Beam doesn't answer, the step takes the job:
// a missing number shouldn't stall CI.
import type { ProviderHeld, RunningLimit } from "@relayrunner/activity";
import { isProviderLabel } from "@relayrunner/providers";
import { and, eq } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { errorMessage } from "../../errors.ts";
import { log } from "../../log.ts";
import { labelVcpus, type SeenJob } from "../../routing/running-limits.ts";
import {
  type BeamJob,
  beamJobs,
  beamOutOfCredit,
  beamRunners,
  type BeamRunners,
  beamVcpuLimit,
  beamContainers,
  beamWorkspace,
} from "./billing/beam.ts";
import { ProviderAuthError } from "./billing/index.ts";
import { openToken, type TokenKeys } from "./provider-tokens.ts";

// How long a reading is reused. Short, since room frees up as jobs finish.
export const BEAM_TTL_MS = 10_000;

/** What Beam says about the account. A part it didn't answer is null. */
export interface BeamReading {
  runners: BeamRunners | null;
  /** vCPUs in use or waited for, and the most that can be in use. */
  vcpus: { used: number; limit: number } | null;
  outOfCredit: boolean | null;
  jobs: SeenJob[];
}

/** Read the workspace's Beam account with its connection, or null when it can't be. Never throws. */
export async function readBeamAccount(
  env: TokenKeys,
  db: Db,
  workspaceId: string,
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<BeamReading | null> {
  const connections = schema.providerConnection;
  const key = and(eq(connections.workspaceId, workspaceId), eq(connections.provider, "beam"));
  const unreadable = (error: unknown) => {
    log.warn("provider.beam_unreadable", "beam account unreadable", { workspaceId, error });
    return null;
  };
  try {
    const [connection] = await db
      .select({ token: connections.token, failure: connections.failure })
      .from(connections)
      .where(key)
      .limit(1);
    // A refused key stays refused until someone pastes a new one, which clears the failure.
    if (!connection || connection.failure === "token_rejected") return null;
    const token = await openToken(env, workspaceId, "beam", connection.token);
    const ctx = { token, options: {}, fetch: fetcher };
    const workspace = await beamWorkspace(ctx);
    const [runners, jobs, limit, containers, outOfCredit] = await Promise.all([
      beamRunners(ctx, workspace).catch(unreadable),
      beamJobs(ctx, workspace).catch(unreadable),
      beamVcpuLimit(ctx, workspace).catch(unreadable),
      beamContainers(ctx, workspace).catch(unreadable),
      beamOutOfCredit(ctx).catch(unreadable),
    ]);
    return {
      runners,
      vcpus: jobs && containers && limit ? { used: vcpusUsed(containers, jobs), limit } : null,
      outOfCredit,
      jobs: (jobs ?? []).map(({ runId, label, createdAt, done }) => ({
        runId,
        label,
        seenAt: createdAt.getTime(),
        done,
      })),
    };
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

/**
 * The vCPUs of the running containers and of the jobs with none yet. Beam doesn't say which
 * container is a job's, and lists it before it says the job's VM is up, so containers and
 * unfinished jobs of one size are taken to be the same ones.
 */
export function vcpusUsed(containers: number[], jobs: Pick<BeamJob, "label" | "done">[]): number {
  const count = (sizes: number[]) => {
    const counts = new Map<number, number>();
    for (const size of sizes) counts.set(size, (counts.get(size) ?? 0) + 1);
    return counts;
  };
  const running = count(containers);
  const open = count(jobs.flatMap(({ label, done }) => (done ? [] : [labelVcpus("beam", label)])));
  return [...new Set([...running.keys(), ...open.keys()])].reduce(
    (sum, size) => sum + size * Math.max(running.get(size) ?? 0, open.get(size) ?? 0),
    0,
  );
}

/** Whether Beam would leave any job queued for now, or null when it wouldn't (or can't be told). */
export function beamHeld(reading: BeamReading | null): ProviderHeld | null {
  if (reading?.runners?.paused) return { reason: "paused" };
  return reading?.outOfCredit ? { reason: "no_credit" } : null;
}

/**
 * What stops a job on `label` from starting under the account's own limits, or null when it fits.
 * `held` are the labels of jobs sent since the reading, to any provider.
 */
export function beamFull(
  { vcpus, runners }: Pick<BeamReading, "vcpus" | "runners">,
  held: string[],
  label: string,
): RunningLimit | null {
  const sent = held.filter((other) => isProviderLabel("beam", other));
  if (vcpus) {
    const used = sent.reduce((sum, other) => sum + labelVcpus("beam", other), vcpus.used);
    const needs = labelVcpus("beam", label);
    if (used + needs > vcpus.limit)
      return { used, needs, limit: vcpus.limit, unit: "vcpus", plan: true };
  }
  if (runners?.limit && runners.running !== null) {
    const used = runners.running + sent.length;
    if (used >= runners.limit)
      return { used, needs: 1, limit: runners.limit, unit: "jobs", plan: true };
  }
  return null;
}
