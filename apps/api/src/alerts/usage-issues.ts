/**
 * A workspace that passed its relay limit (src/routing/usage-limits.ts). Its Router opens one
 * health issue per workspace with the day's first relay past a limit, and clears it with the first
 * relay of a later day within its limits. The health alert sweep tells the workspace's owners and
 * admins (src/alerts/workspace-alerts.ts) once, then reminds them on the usual schedule while it
 * keeps happening.
 */
import { UsageOver } from "@relayrunner/activity";
import type { HealthAlert, Outcome, WorkspaceAlert } from "../operator/health-issues.ts";

const PREFIX = "usage-limit:";

/** The workspace's usage issue: failing with the limit it passed, or clearing with null. */
export function usageLimitOutcome(workspaceId: string, over: UsageOver | null): Outcome {
  return {
    key: PREFIX + workspaceId,
    kind: "usage-limit",
    ...(over && { error: JSON.stringify(over) }),
  };
}

/** The usage-limit problems due to be told (from sendHealthAlerts). */
export function usageLimitAlerts(alerts: HealthAlert[]): WorkspaceAlert[] {
  return alerts.flatMap((alert) => {
    if (alert.kind !== "usage-limit" || alert.state !== "failing") return [];
    const over = parseOver(alert.error);
    if (!over) return [];
    return [
      {
        workspaceId: alert.key.slice(PREFIX.length),
        reminder: alert.reminder,
        problem: { kind: "usage-limited" as const, ...over },
      },
    ];
  });
}

function parseOver(error: string) {
  try {
    const parsed = UsageOver.safeParse(JSON.parse(error));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
