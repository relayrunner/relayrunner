/**
 * A self-hosted machine whose jobs keep failing in setup, such as when its disk is full. The
 * workspace's Router opens a health issue when it starts skipping the machine and clears it when a
 * job gets past setup there again (src/durable-objects/router.ts, machineJobEnded). One that keeps
 * failing and clearing is one problem until it stays clear for 3 days (fixedAfterMs). The health
 * alert sweep tells the workspace's owners and admins (src/alerts/workspace-alerts.ts) on the
 * same schedule as a broken integration (first alert, two reminders over a week, then quiet), and
 * operators in Slack.
 */
import {
  type MachineUnhealthy,
  parseUnhealthyCause,
  type RecentFailures,
} from "@relayrunner/activity";
import { and, eq, gt, gte, inArray, isNull, lt, or } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import {
  type HealthAlert,
  MACHINE_FIXED_AFTER_MS,
  type Outcome,
  putBackAlerts,
  type WorkspaceAlert,
} from "./health-issues.ts";

const PREFIX = "machine:";

/** The machine's health issue: failing with why (`cause`), or cleared when `cause` is left out. */
export const machineIssue = (workspaceId: string, machineId: string, cause?: string): Outcome => ({
  key: `${PREFIX}${workspaceId}:${machineId}`,
  kind: "machine",
  ...(cause === undefined ? {} : { error: cause }),
});

// The workspace and machine a machine issue's key names.
function parseKey(key: string) {
  const [workspaceId, machineId] = key.slice(PREFIX.length).split(":");
  return workspaceId && machineId ? { workspaceId, machineId } : null;
}

/** Says why an open machine issue fails now, for one whose cause changed while it was skipped. */
export async function updateMachineCause(db: Db, workspaceId: string, id: string, cause: string) {
  const { key } = machineIssue(workspaceId, id);
  await db
    .update(schema.healthIssue)
    .set({ error: cause })
    .where(and(eq(schema.healthIssue.key, key), isNull(schema.healthIssue.clearedAt)))
    .catch((error) =>
      log.error("operator.health_issues_not_recorded", "health issues not recorded", { error }),
    );
}

/**
 * The workspace's machines that are skipped, or were less than 3 days ago, by machine id. One short
 * range of the primary key, so it stays off the Router and never scans.
 */
export async function recentMachineFailures(
  db: Db,
  workspaceId: string,
  now = new Date(),
): Promise<Record<string, RecentFailures>> {
  const issue = schema.healthIssue;
  const start = `${PREFIX}${workspaceId}`;
  const rows = await db
    .select()
    .from(issue)
    .where(
      and(
        // ";" is the next character after ":".
        gte(issue.key, `${start}:`),
        lt(issue.key, `${start};`),
        or(
          isNull(issue.clearedAt),
          gt(issue.clearedAt, new Date(now.getTime() - MACHINE_FIXED_AFTER_MS)),
        ),
      ),
    );
  const recent: Record<string, RecentFailures> = {};
  for (const row of rows) {
    const named = parseKey(row.key);
    if (!named) continue;
    recent[named.machineId] = {
      cause: parseUnhealthyCause(row.error).cause,
      times: row.failures,
      since: row.firstFailedAt.getTime(),
      recoveredAt: row.clearedAt?.getTime() ?? null,
    };
  }
  return recent;
}

/**
 * What the Runners page shows of them. An issue that's still open while the Router sends the machine
 * jobs missed its recovery (or the Router couldn't be read), so it's left out.
 */
export const shownFailures = (recent: RecentFailures | undefined, skipped: boolean) =>
  recent && (skipped || recent.recoveredAt !== null) ? recent : null;

type Health = Pick<MachineUnhealthy, "cause" | "failures">;
type Due = HealthAlert & { machineId: string };

/**
 * The machine problems due to be told (from sendHealthAlerts). The Router is asked again for each
 * machine, so one that recovered since stays quiet, and is told if it fails again.
 */
export const machineAlerts = (env: Env, db: Db, alerts: HealthAlert[]) =>
  alertsFor(db, alerts, async (workspaceId, due) => {
    const unhealthy = await env.ROUTER.getByName(workspaceId).unhealthyMachines();
    const recovered = due.filter(({ machineId }) => !unhealthy[machineId]);
    await putBackAlerts(db, recovered);
    return unhealthy;
  });

/** The same from the issues alone, for reads that stay off the Router (src/alerts/open-alerts.ts). */
export const openMachineAlerts = (db: Db, alerts: HealthAlert[]) =>
  alertsFor(db, alerts, async (_workspaceId, due) =>
    Object.fromEntries(due.map(({ machineId, error }) => [machineId, parseUnhealthyCause(error)])),
  );

async function alertsFor(
  db: Db,
  alerts: HealthAlert[],
  readHealth: (workspaceId: string, due: Due[]) => Promise<Record<string, Health>>,
): Promise<WorkspaceAlert[]> {
  const byWorkspace = new Map<string, Due[]>();
  for (const alert of alerts) {
    if (alert.kind !== "machine" || alert.state !== "failing") continue;
    const named = parseKey(alert.key);
    if (!named) continue;
    const list = byWorkspace.get(named.workspaceId) ?? [];
    list.push({ ...alert, machineId: named.machineId });
    byWorkspace.set(named.workspaceId, list);
  }
  const found = await Promise.all(
    [...byWorkspace].map(([workspaceId, due]) =>
      workspaceAlerts(db, workspaceId, due, readHealth(workspaceId, due)),
    ),
  );
  return found.flat();
}

async function workspaceAlerts(
  db: Db,
  workspaceId: string,
  due: Due[],
  health: Promise<Record<string, Health>>,
): Promise<WorkspaceAlert[]> {
  const [unhealthy, [workspace], machines] = await Promise.all([
    health,
    db
      .select({ skip: schema.workspace.skipUnhealthyRunners })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, workspaceId)),
    db
      .select({ id: schema.machine.id, name: schema.machine.name })
      .from(schema.machine)
      .where(
        and(
          inArray(
            schema.machine.id,
            due.map((entry) => entry.machineId),
          ),
          isNull(schema.machine.revokedAt),
        ),
      ),
  ]);
  if (!workspace) return [];
  const names = new Map(machines.map((machine) => [machine.id, machine.name]));
  return due.flatMap(({ machineId, reminder, since, failures: times }) => {
    const health = unhealthy[machineId];
    const machine = names.get(machineId);
    if (!health || !machine) return [];
    return [
      {
        workspaceId,
        reminder,
        since,
        problem: {
          kind: "machine-unhealthy" as const,
          machine,
          machineId,
          cause: health.cause,
          failures: health.failures,
          ...(times > 1 && { repeated: { times, since } }),
          skipping: workspace.skip !== false,
        },
      },
    ];
  });
}
