/**
 * A self-hosted machine whose jobs keep failing in setup, such as when its disk is full. The
 * workspace's Router opens a health issue when it starts skipping the machine and clears it when a
 * job gets past setup there again (src/durable-objects/router.ts, machineJobEnded). The health
 * alert sweep then emails the workspace's owners and admins on the same schedule as a broken
 * integration (first alert, two reminders over a week, then quiet), and tells operators in Slack.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import type { HealthAlert, Outcome } from "./health-issues.ts";
import { emailWorkspaceProblem } from "./integration-issues.ts";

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

/**
 * Emails the owners and admins of each workspace whose machine alert is due (from
 * sendHealthAlerts). The Router is asked again for each machine, so one that recovered since
 * stays quiet.
 */
export async function emailMachineProblems(env: Env, db: Db, alerts: HealthAlert[]) {
  const byWorkspace = new Map<string, { machineId: string; reminder: boolean }[]>();
  for (const alert of alerts) {
    if (alert.kind !== "machine" || alert.state !== "failing") continue;
    const named = parseKey(alert.key);
    if (!named) continue;
    const list = byWorkspace.get(named.workspaceId) ?? [];
    list.push({ machineId: named.machineId, reminder: alert.reminder });
    byWorkspace.set(named.workspaceId, list);
  }
  await Promise.all(
    [...byWorkspace].map(([workspaceId, due]) => emailWorkspace(env, db, workspaceId, due)),
  );
}

async function emailWorkspace(
  env: Env,
  db: Db,
  workspaceId: string,
  due: { machineId: string; reminder: boolean }[],
) {
  const [unhealthy, [workspace], machines] = await Promise.all([
    env.ROUTER.getByName(workspaceId).unhealthyMachines(),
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
  if (!workspace) return;
  const names = new Map(machines.map((machine) => [machine.id, machine.name]));
  await Promise.all(
    due.map(({ machineId, reminder }) => {
      const health = unhealthy[machineId];
      const machine = names.get(machineId);
      if (!health || !machine) return;
      return emailWorkspaceProblem(
        env,
        db,
        workspaceId,
        {
          kind: "machine-unhealthy",
          machine,
          machineId,
          cause: health.cause,
          failures: health.failures,
          skipping: workspace.skip !== false,
        },
        reminder,
      );
    }),
  );
}
