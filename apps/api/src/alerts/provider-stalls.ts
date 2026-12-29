/**
 * Hosted runner types that stopped starting a workspace's jobs. The 15-minute sweep hands each
 * workspace's recent jobs to its Router, which decides which types are stalled
 * (src/routing/provider-health.ts), and keeps one health issue per workspace and type
 * (src/operator/health-issues.ts). The health alert sweep then tells the workspace's owners and
 * admins (src/alerts/workspace-alerts.ts), one problem per provider.
 */
import { providerName } from "@relayrunner/providers";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { valuesOf } from "../db/values.ts";
import {
  type HealthAlert,
  recordOutcomes,
  recordSweep,
  sharedReminder,
  type WorkspaceAlert,
} from "../operator/health-issues.ts";
import type { StalledRunner } from "../routing/provider-health.ts";

const KIND = "provider-stalled";
const PREFIX = `${KIND}:`;

// Providers whose jobs often wait for a reason the account can fix.
const HINTS: Record<string, string> = {
  runloft:
    "A low Runloft balance is a likely cause: before Runloft starts a job, your free minutes and credit have to cover 6 hours of it ($1.08 on 2 vCPU, $2.16 on 4 vCPU) on top of what running jobs set aside. Add credit there, or connect Runloft on its provider page so the Router sends those jobs to the next runner.",
};

const stallKey = (workspaceId: string, { key, label }: { key: string; label: string }) =>
  `${PREFIX}${workspaceId}:${key}:${label.toLowerCase()}`;

// The workspace, provider and runner label a stall issue's key names.
function parseKey(key: string) {
  const [workspaceId = "", provider = "", ...label] = key.slice(PREFIX.length).split(":");
  return { workspaceId, provider, label: label.join(":") };
}

/** The open stall issues' keys, by workspace. */
export async function openStalls(db: Db) {
  const issue = schema.healthIssue;
  const rows = await db
    .select({ key: issue.key })
    .from(issue)
    .where(and(eq(issue.kind, KIND), isNull(issue.clearedAt)));
  return Map.groupBy(
    rows.map((row) => row.key),
    (key) => parseKey(key).workspaceId,
  );
}

/**
 * Opens an issue for each stalled runner type and clears the rest, leaving the ones in `unread` (their
 * Router couldn't be asked) as they are.
 */
export async function recordStalls(
  db: Db,
  stalled: { workspaceId: string; runner: StalledRunner }[],
  unread: Set<string>,
  now: Date,
) {
  await recordSweep(
    db,
    [KIND],
    stalled.map(({ workspaceId, runner }) => ({
      key: stallKey(workspaceId, runner),
      kind: KIND,
      error: String(runner.misses),
    })),
    unread,
    now,
  );
}

/** Clears a runner type's issue when someone has the Router try it again now. */
export const clearStall = (db: Db, workspaceId: string, runner: { key: string; label: string }) =>
  recordOutcomes(db, [{ key: stallKey(workspaceId, runner), kind: KIND }]);

/** The stalled providers due to be told (from sendHealthAlerts), each with its runner types. */
export async function stallAlerts(db: Db, alerts: HealthAlert[]): Promise<WorkspaceAlert[]> {
  const due = alerts.flatMap((alert) =>
    alert.kind === KIND && alert.state === "failing" ? [{ ...alert, ...parseKey(alert.key) }] : [],
  );
  if (!due.length) return [];
  const w = schema.workspace;
  const workspaces = await db
    .select({ id: w.id, skip: w.skipUnhealthyRunners })
    .from(w)
    .where(inArray(w.id, valuesOf(due.map((alert) => alert.workspaceId))));
  const skips = new Map(workspaces.map(({ id, skip }) => [id, skip !== false]));
  const byProvider = Map.groupBy(due, ({ workspaceId, provider }) => `${workspaceId}:${provider}`);
  return [...byProvider.values()].flatMap((stalls) => {
    const { workspaceId, provider } = stalls[0]!;
    const skipping = skips.get(workspaceId);
    if (skipping === undefined) return [];
    return [
      {
        workspaceId,
        reminder: sharedReminder(stalls),
        since: new Date(Math.min(...stalls.map((stall) => stall.since.getTime()))),
        problem: {
          kind: KIND,
          providerName: providerName(provider),
          labels: stalls.map((stall) => stall.label).toSorted(),
          misses: Math.max(...stalls.map((stall) => Number(stall.error) || 0)),
          skipping,
          ...(HINTS[provider] && { hint: HINTS[provider] }),
        },
      },
    ];
  });
}
