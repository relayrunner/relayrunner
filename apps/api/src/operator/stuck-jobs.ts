/**
 * Jobs that are stuck now, for operators: relay jobs no runner has claimed (the ones
 * routing/pick-sweep.ts keeps trying), and routed jobs that have waited a long time for the runner
 * they were sent to (the ones alerts/long-waits.ts emails owners about). A webhook GitHub never
 * delivered can leave a job here that has long started, so each relay says what its pick runner
 * last found.
 */
import { eq, inArray } from "drizzle-orm";
import { waitingJobs } from "../alerts/long-waits.ts";
import { type Db, schema } from "../db/index.ts";
import { numbersIn } from "../db/values.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { MAX_RESCUES, stuckRelays } from "../routing/pick-sweep.ts";
import { firstOf } from "./first-of.ts";

/** How many relays' pick runners are asked, longest wait first. */
const MAX_ASKED = 50;

/** What was tried for each state a relay's pick runner is in. */
const TRIED = {
  running: "A runner is waiting for GitHub to hand it the job.",
  scheduled: "The next runner is scheduled: a retry, or a wait for GitHub's rate limit to reset.",
  idle: "No runner is waiting now. The next 15-minute sweep starts one.",
  blocked: "GitHub won't offer it to our runners: the org's runner group leaves the repo out.",
  not_checked: "Its pick runner didn't answer, or 50 older relays were asked first.",
};

export async function stuckJobs(env: Env, db: Db, workspaceId?: string, now = Date.now()) {
  const w = schema.workspace;
  const only = workspaceId ? await installationOf(db, workspaceId) : undefined;
  const [relays, waiting] = await Promise.all([
    only === null ? [] : stuckRelays(db, now, { installationId: only, oldestFirst: true }),
    waitingJobs(db, now),
  ]);
  const jobs = workspaceId ? (waiting.get(workspaceId) ?? []) : [...waiting.values()].flat();
  const installationIds = [...new Set([...relays, ...jobs].map((job) => job.installationId))];
  const [workspaces, asked] = await Promise.all([
    installationIds.length
      ? db
          .select({ id: w.id, name: w.name, installationId: w.installationId })
          .from(w)
          .where(inArray(w.installationId, numbersIn(JSON.stringify(installationIds))))
      : [],
    Promise.all(
      relays.map(async (relay, index) => ({
        relay,
        ...(index < MAX_ASKED ? await pickState(env, relay.id) : NOT_CHECKED),
      })),
    ),
  ]);
  const byInstallation = new Map(
    workspaces.map(({ installationId, ...workspace }) => [installationId, workspace]),
  );
  const minutes = (since: number) => Math.floor((now - since) / 60_000);

  return {
    // Only the oldest MAX_RESCUES were read.
    relaysAtLeast: relays.length === MAX_RESCUES,
    relays: asked.flatMap(({ relay, state, runners }) => {
      // Its runner found it already started or gone on GitHub.
      if (state === "settled") return [];
      return {
        jobId: relay.id,
        runId: relay.runId,
        repo: relay.repo,
        workspace: byInstallation.get(relay.installationId) ?? null,
        waitedMinutes: minutes(relay.queuedAt.getTime()),
        state,
        runnersTried: runners,
        tried: TRIED[state],
      };
    }),
    jobs: jobs
      .toSorted((a, b) => a.since - b.since)
      .map((job) => ({
        jobId: job.id,
        repo: job.repo,
        workspace: byInstallation.get(job.installationId) ?? null,
        waitedMinutes: minutes(job.since),
        waitingFor: job.step,
        label: job.label,
        machineId: job.machineId,
      })),
  };
}

async function installationOf(db: Db, workspaceId: string) {
  const w = schema.workspace;
  const [row] = await db.select({ id: w.installationId }).from(w).where(eq(w.id, workspaceId));
  return row?.id ?? null;
}

const NOT_CHECKED = { state: "not_checked", runners: null } as const;

async function pickState(env: Env, jobId: number) {
  try {
    return await env.PICK_RUNNER.getByName(String(jobId)).pickState();
  } catch (error) {
    log.warn("ops.pick_state_not_read", "pick runner not asked", { jobId, error });
    return NOT_CHECKED;
  }
}

/** The first `limit` of each list, and how many that left out. */
export function trimStuckJobs(stuck: Awaited<ReturnType<typeof stuckJobs>>, limit: number) {
  const relays = firstOf(stuck.relays, limit);
  const jobs = firstOf(stuck.jobs, limit);
  return {
    relays: relays.rows,
    relaysLeftOut: relays.leftOut,
    relaysAtLeast: stuck.relaysAtLeast,
    jobs: jobs.rows,
    jobsLeftOut: jobs.leftOut,
    next: "Call job_trace with a job's jobId to see its run.",
  };
}
