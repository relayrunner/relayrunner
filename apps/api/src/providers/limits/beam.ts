// How full a Beam account is. Beam leaves a job queued while the account is at its vCPU or runner
// limit, out of credit or paused (https://docs.beam.cloud/v2/vm/github-runners). Any part Beam
// doesn't answer limits nothing: a missing number shouldn't stall CI.
import {
  type BeamJob,
  beamContainers,
  beamJobs,
  beamOutOfCredit,
  beamRunners,
  type BeamRunners,
  beamVcpuLimit,
  beamWorkspace,
} from "../connections/billing/beam.ts";
import { type AccountRoom, labelVcpus, type SeenJob } from "../../routing/running-limits.ts";
import type { ProviderLimits } from "./types.ts";

/** What Beam says about the account. A part it didn't answer is null. */
export interface BeamAccount {
  runners: BeamRunners | null;
  /** vCPUs in use or waited for, and the most that can be in use. */
  vcpus: { used: number; limit: number } | null;
  outOfCredit: boolean | null;
  jobs: SeenJob[];
}

export const beam: ProviderLimits<BeamAccount> = {
  // Short, since room frees up as jobs finish.
  reuseMs: 10_000,

  async readAccount(ctx) {
    const workspace = await beamWorkspace(ctx);
    const [runners, jobs, limit, containers, outOfCredit] = await Promise.all([
      ctx.optional(beamRunners(ctx, workspace)),
      ctx.optional(beamJobs(ctx, workspace)),
      ctx.optional(ctx.lasting("vcpus", () => beamVcpuLimit(ctx, workspace))),
      ctx.optional(beamContainers(ctx, workspace)),
      ctx.optional(beamOutOfCredit(ctx)),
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
  },

  limitsFor({ runners, vcpus, outOfCredit, jobs }) {
    if (runners?.paused) return { held: { reason: "paused" } };
    if (outOfCredit) return { held: { reason: "no_credit" } };
    const rooms: AccountRoom[] = [];
    if (vcpus) rooms.push({ unit: "vcpus", ...vcpus });
    if (runners?.limit && runners.running !== null)
      rooms.push({ unit: "jobs", limit: runners.limit, used: runners.running });
    return { rooms, seen: jobs };
  },
};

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
