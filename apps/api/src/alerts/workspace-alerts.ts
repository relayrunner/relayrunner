/**
 * Tells a workspace's owners and admins about problems in it: broken integrations, runners that
 * are offline, low on disk, gone from GitHub or failing jobs in setup, jobs that couldn't be
 * routed, jobs waiting a long time for a runner, and providers that stopped starting jobs. Each problem is a health issue
 * (src/operator/health-issues.ts), so it's told once, then reminded at most twice over the next week while it lasts, then quiet.
 *
 * Everything due for a workspace in one sweep goes out together: one email per person per kind
 * of email (PROBLEM_TYPES), each of which they can turn off for the workspace in Settings › Notifications
 * or from the email's unsubscribe link. The workspace's chats get the same alerts
 * (chat-channels.ts), whatever its people chose for their email.
 */
import { describeProblem, type WorkspaceProblem } from "@relayrunner/email";
import { inArray } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { valuesOf } from "../db/values.ts";
import { dashboardUrl, sendEmail } from "../email.ts";
import type { Env } from "../env.ts";
import type { NotificationType } from "@relayrunner/email/catalog";
import { log } from "../log.ts";
import { workspaceRecipients } from "../notifications.ts";
import {
  type HealthAlert,
  sharedReminder,
  type WorkspaceAlert,
} from "../operator/health-issues.ts";
import { integrationAlerts } from "../operator/integration-issues.ts";
import { machineAlerts } from "../operator/machine-issues.ts";
import { unsubscribeUrl } from "../unsubscribe.ts";
import { type ChatItem, postAlerts } from "./chat-channels.ts";
import { longWaitAlerts } from "./long-waits.ts";
import { stallAlerts } from "./provider-stalls.ts";
import { unroutableAlerts } from "./routing-issues.ts";
import { offerUpgrades, usageLimitAlerts } from "./usage-issues.ts";
import { runnerAlerts } from "./runner-issues.ts";

/** The email setting each problem falls under. */
const PROBLEM_TYPES = {
  "app-suspended": "integration-problem",
  "provider-token": "integration-problem",
  "price-file": "integration-problem",
  "telemetry-paused": "integration-problem",
  "log-bucket-paused": "integration-problem",
  "chat-paused": "integration-problem",
  "github-minutes-unread": "integration-problem",
  "runner-offline": "runner-offline",
  "runner-low-disk": "runner-problem",
  "runner-removed": "runner-problem",
  "machine-unhealthy": "runner-problem",
  "jobs-unroutable": "routing-problem",
  "usage-limited": "routing-problem",
  "jobs-waiting": "long-wait",
  "provider-stalled": "long-wait",
} as const satisfies Record<WorkspaceProblem["kind"], NotificationType>;

/** The health alert sweep's next step: tells each workspace what's due for it. */
export async function alertWorkspaces(env: Env, db: Db, alerts: HealthAlert[], now = new Date()) {
  const due = await Promise.all([
    integrationAlerts(db, alerts),
    machineAlerts(env, db, alerts),
    runnerAlerts(db, alerts),
    unroutableAlerts(db, alerts, now),
    longWaitAlerts(env, db, alerts, now),
    stallAlerts(db, alerts),
    offerUpgrades(env, db, usageLimitAlerts(alerts)),
  ]);
  await sendWorkspaceAlerts(env, db, due.flat());
}

/** Sends each workspace its problems, one email per person per kind of email, and to its chats. */
export async function sendWorkspaceAlerts(env: Env, db: Db, due: WorkspaceAlert[]) {
  if (!due.length) return;
  const batches = new Map<
    string,
    { workspaceId: string; type: NotificationType; alerts: WorkspaceAlert[] }
  >();
  for (const alert of due) {
    const type = PROBLEM_TYPES[alert.problem.kind];
    const key = `${alert.workspaceId}:${type}`;
    const batch = batches.get(key) ?? { workspaceId: alert.workspaceId, type, alerts: [] };
    batch.alerts.push(alert);
    batches.set(key, batch);
  }
  const ids = [...new Set(due.map((alert) => alert.workspaceId))];
  const workspaces = new Map(
    (
      await db
        .select({
          id: schema.workspace.id,
          name: schema.workspace.name,
          slug: schema.workspace.slug,
        })
        .from(schema.workspace)
        .where(inArray(schema.workspace.id, valuesOf(ids)))
    ).map((workspace) => [workspace.id, workspace]),
  );
  const chats = new Map<string, { name: string; items: ChatItem[] }>();
  for (const { workspaceId, problem, reminder } of due) {
    const workspace = workspaces.get(workspaceId);
    if (!workspace) continue;
    const copy = describeProblem(problem, {
      dashboardUrl: dashboardUrl(env),
      slug: workspace.slug,
    });
    const chat = chats.get(workspaceId) ?? { name: workspace.name, items: [] };
    chat.items.push({
      ...copy,
      alert: PROBLEM_TYPES[problem.kind],
      title: `${reminder === "last" ? "Last reminder: " : reminder ? "Reminder: " : ""}${copy.title}`,
    });
    chats.set(workspaceId, chat);
  }
  const toChats = postAlerts(env, db, chats).catch((error: unknown) =>
    log.error("chat.alerts_failed", "couldn't post alerts to workspaces' chats", { error }),
  );
  await Promise.all([
    toChats,
    ...[...batches.values()].map(async ({ workspaceId, type, alerts }) => {
      const workspace = workspaces.get(workspaceId);
      if (!workspace) return;
      const recipients = await workspaceRecipients(db, workspaceId, type);
      await Promise.all(
        recipients.map(async ({ userId, email }) =>
          sendEmail(env, {
            to: email,
            template: "workspace-problem",
            context: {
              workspace: workspace.name,
              slug: workspace.slug,
              problems: alerts.map((alert) => alert.problem),
              reminder: sharedReminder(alerts),
              unsubscribeUrl: await unsubscribeUrl(env, userId, workspaceId, type),
            },
          }),
        ),
      );
    }),
  ]);
}
