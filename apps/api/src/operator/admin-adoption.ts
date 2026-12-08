/**
 * How far each workspace got with RelayRunner, for Admin › Workspaces: when each setup step first
 * happened. Reads tables we already keep, so there is no migration. The first machine and first
 * job on a machine survive the Activity purge (src/ingest/retention.ts).
 */
import { eq, inArray, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";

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
