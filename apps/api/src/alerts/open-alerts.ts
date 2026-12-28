/**
 * A workspace's open alerts, in the words of their emails (src/alerts/workspace-alerts.ts), for its
 * agents: the MCP server's `list_alerts` and the CLI's `relayrunner alerts`. An agent that already
 * reads the workspace can then notice a problem nobody has opened the email about.
 *
 * Reads only D1, so an agent asking often never reaches the Router or GitHub. A problem is as fresh
 * as its last check: 15 minutes for most, an hour for integrations.
 */
import type { OpenAlert } from "@relayrunner/api-types";
import { dashboardPage, describeProblem } from "@relayrunner/email";
import { and, eq, isNull, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { dashboardUrl } from "../email.ts";
import type { Env } from "../env.ts";
import {
  HEALTH_ISSUE_KINDS,
  type HealthAlert,
  type OwnerIssueKind,
  type WorkspaceAlert,
} from "../operator/health-issues.ts";
import { INTEGRATION_KEYS, integrationAlerts } from "../operator/integration-issues.ts";
import { openMachineAlerts } from "../operator/machine-issues.ts";
import { openLongWait } from "./long-waits.ts";
import { stallAlerts } from "./provider-stalls.ts";
import { unroutableAlerts } from "./routing-issues.ts";
import { runnerAlerts } from "./runner-issues.ts";
import { openUsageLimits } from "./usage-issues.ts";

type Builder = (
  db: Db,
  alerts: HealthAlert[],
  workspaceId: string,
  now: Date,
) => Promise<WorkspaceAlert[]>;

// What turns each kind of issue the owners and admins hear about into its problems. Long waits are
// worded in openAlerts instead, because their email asks GitHub and the Router first.
const BUILDERS: Record<Exclude<OwnerIssueKind, "long-waits">, Builder> = {
  integration: (db, alerts, workspaceId) => integrationAlerts(db, alerts, [workspaceId]),
  machine: openMachineAlerts,
  offline: runnerAlerts,
  "low-disk": runnerAlerts,
  removed: runnerAlerts,
  unroutable: (db, alerts, _workspaceId, now) => unroutableAlerts(db, alerts, now),
  "usage-limit": async (_db, alerts, _workspaceId, now) => openUsageLimits(alerts, now),
  "provider-stalled": stallAlerts,
};

// Every key starts with its kind (an integration's with what broke too), then the workspace's id.
const KEY_STARTS = [
  ...Object.keys(BUILDERS).filter((kind) => kind !== "integration"),
  ...INTEGRATION_KEYS,
  "long-waits",
];

/** The workspace's open issues: one short range of the primary key per kind, never a scan. */
export const openIssues = (db: Db, workspaceId: string) => {
  const issue = schema.healthIssue;
  const starts = JSON.stringify(KEY_STARTS.map((start) => `${start}:${workspaceId}`));
  // The key is the start alone or goes on after a ":", and ";" is the next character after ":".
  // The cross join has SQLite begin with the list, whatever its statistics say.
  return db
    .select({
      key: issue.key,
      kind: issue.kind,
      failures: issue.failures,
      since: issue.firstFailedAt,
      error: issue.error,
    })
    .from(sql`json_each(${starts}) as start`)
    .crossJoin(issue)
    .where(
      and(
        sql`${issue.key} >= start.value and ${issue.key} < start.value || ';'`,
        isNull(issue.clearedAt),
      ),
    );
};

/** What's wrong in the workspace now, the longest first. */
export async function openAlerts(
  env: Env,
  db: Db,
  workspaceId: string,
  now = new Date(),
): Promise<OpenAlert[]> {
  const rows = await openIssues(db, workspaceId);
  const open = rows.flatMap((row): HealthAlert[] => {
    const kind = row.kind as OwnerIssueKind;
    if (row.failures < HEALTH_ISSUE_KINDS[kind].threshold) return [];
    return [{ ...row, kind, state: "failing", reminder: false }];
  });
  if (!open.length) return [];
  const [[workspace], ...built] = await Promise.all([
    db
      .select({ slug: schema.workspace.slug })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, workspaceId)),
    ...[...Map.groupBy(open, ({ kind }) => kind)].map(([kind, alerts]) =>
      kind === "long-waits"
        ? []
        : BUILDERS[kind as keyof typeof BUILDERS](db, alerts, workspaceId, now),
    ),
  ]);
  const links = { dashboardUrl: dashboardUrl(env), slug: workspace?.slug };
  const alerts = built.flat().map(({ problem, since }) => {
    const { title, body, url } = describeProblem(problem, links);
    return { kind: problem.kind as string, title, detail: body, since, url };
  });
  for (const { kind, error, since } of open) {
    if (kind !== "long-waits") continue;
    const { title, body } = openLongWait(error);
    const url = dashboardPage(links, "/router");
    alerts.push({ kind: "jobs-waiting", title, detail: body, since, url });
  }
  return alerts
    .toSorted((a, b) => a.since.getTime() - b.since.getTime())
    .map((alert) => ({ ...alert, since: alert.since.toISOString() }));
}
