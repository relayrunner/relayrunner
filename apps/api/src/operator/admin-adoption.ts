/**
 * How far each workspace got with RelayRunner, for Admin › Workspaces: when each setup step first
 * happened, and how many jobs it routed lately. Reads tables we already keep, so there is no migration. The first machine and first
 * job on a machine survive the Activity purge (src/ingest/retention.ts).
 */
import { eq, inArray, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { type DecisionCount, decisionsQuery } from "../routing/route-decisions.ts";
import { WORKSPACE_RANGES, type WorkspaceRange } from "./admin-workspace.ts";

/** The setup steps in order. Each is when it first happened, or null when it hasn't yet. */
export type SetupSteps = {
  signedUpAt: string | null;
  installedAt: string | null;
  machineAt: string | null;
  firstMachineJobAt: string | null;
};

const iso = (ms: number | null | undefined) => (ms == null ? null : new Date(ms).toISOString());

/** Per workspace id: when a machine first joined it, and when a run was first routed to one. */
export async function machineMilestones(db: Db) {
  const [machines, machineJobs] = await Promise.all([
    db
      .select({
        workspaceId: schema.activityEvent.workspaceId,
        at: sql<number>`min(${schema.activityEvent.occurredAt})`,
      })
      .from(schema.activityEvent)
      .where(inArray(schema.activityEvent.type, ["machine.enrolled", "machine.connected"]))
      .groupBy(schema.activityEvent.workspaceId),
    db
      .select({
        workspaceId: schema.routeDecision.workspaceId,
        at: sql<number>`min(${schema.routeDecision.createdAt})`,
      })
      .from(schema.routeDecision)
      .where(eq(schema.routeDecision.step, "machine"))
      .groupBy(schema.routeDecision.workspaceId),
  ]);
  return {
    machineAt: new Map(machines.map((row) => [row.workspaceId, iso(row.at)])),
    firstMachineJobAt: new Map(machineJobs.map((row) => [row.workspaceId, iso(row.at)])),
  };
}

/** A workspace's relay jobs in a range: one per pick (route_decision row). */
export type RoutedJobs = {
  /** Jobs the Router picked a runner for. */
  routed: number;
  /** How many of those went to a machine. */
  machine: number;
  /** Relay jobs that found no runner, not counted in `routed`. */
  notRouted: number;
};

/**
 * Per workspace id: its relay jobs in the `range` ending at `now`. Workspaces with none are left out.
 *
 * Database cost: one statement that reads an index entry per relay job in the window across every
 * workspace (decisionsQuery), not job_timing, which holds every job we see.
 */
export async function routedJobs(
  db: Db,
  range: WorkspaceRange,
  now = Date.now(),
): Promise<Record<string, RoutedJobs>> {
  const rows = await db.all<DecisionCount>(
    decisionsQuery(new Date(now - WORKSPACE_RANGES[range].ms), new Date(now)),
  );
  const byWorkspace: Record<string, RoutedJobs> = {};
  for (const { workspaceId, step, jobs } of rows) {
    const counts = (byWorkspace[workspaceId] ??= { routed: 0, machine: 0, notRouted: 0 });
    if (step === null) counts.notRouted += jobs;
    else counts.routed += jobs;
    if (step === "machine") counts.machine += jobs;
  }
  return byWorkspace;
}
