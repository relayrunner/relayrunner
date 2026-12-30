/**
 * A workspace that passed its relay limit (src/routing/usage-limits.ts). Its Router opens one
 * health issue per workspace with the day's first relay past a limit, and clears it with the first
 * relay of a later day within its limits. The health alert sweep tells the workspace's owners and
 * admins (src/alerts/workspace-alerts.ts) once, then reminds them on the usual schedule while it
 * keeps happening.
 */
import { UsageOver } from "@relayrunner/activity";
import { z } from "zod";
import type { Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { isWorkspaceFlagOn } from "../flags.ts";
import { limitsSource, upgradeFor } from "../routing/usage-limits.ts";
import { log } from "../log.ts";
import { utcDayKey } from "../time.ts";
import type { HealthAlert, Outcome, WorkspaceAlert } from "../operator/health-issues.ts";

const PREFIX = "usage-limit:";
const MINUTE_MS = 60_000;

// The limit, and when the day's first relay passed it.
const Passed = UsageOver.extend({ at: z.number().optional() });

/** The workspace's usage issue: failing with the limit it passed, or clearing with null. */
export function usageLimitOutcome(
  workspaceId: string,
  over: UsageOver | null,
  now = Date.now(),
): Outcome {
  return {
    key: PREFIX + workspaceId,
    kind: "usage-limit",
    ...(over && { error: JSON.stringify({ ...over, at: now }) }),
  };
}

/** The usage-limit problems due to be told (from sendHealthAlerts). */
export function usageLimitAlerts(alerts: HealthAlert[]): WorkspaceAlert[] {
  return alerts.flatMap((alert) => {
    if (alert.kind !== "usage-limit" || alert.state !== "failing") return [];
    const over = parseOver(alert.error);
    if (!over) return [];
    const { window, limit } = over;
    return [
      {
        workspaceId: alert.key.slice(PREFIX.length),
        reminder: alert.reminder,
        since: alert.since,
        problem: { kind: "usage-limited" as const, window, limit },
      },
    ];
  });
}

/**
 * The same for limits still in force. An issue stays open until a later day's first relay within
 * the limits, long after its minute or UTC day ended.
 */
export const openUsageLimits = (alerts: HealthAlert[], now: Date) =>
  usageLimitAlerts(
    alerts.filter(({ error, since }) =>
      parseOver(error)?.window === "minute"
        ? now.getTime() - passedAt(error, since) < MINUTE_MS
        : wasLimitPassedToday(error, since, now),
    ),
  );

const passedAt = (error: string, since: Date) => parseOver(error)?.at ?? since.getTime();

/**
 * Whether a usage-limit issue's limit was passed this UTC day. The issue names only the day's first
 * limit, so after a minute's limit the day's may hold jobs back too.
 */
export const wasLimitPassedToday = (error: string, since: Date, now: Date) =>
  utcDayKey(passedAt(error, since)) === utcDayKey(now.getTime());

/**
 * The alerts, with the paid plan offered to each workspace past its daily limit that it would help
 * and that can buy it (the `billing` flag). A workspace that can't be checked is told without it, so
 * its email and the rest of the sweep's still go out.
 */
export function offerUpgrades(
  env: Env,
  db: Db,
  alerts: WorkspaceAlert[],
): Promise<WorkspaceAlert[]> {
  return Promise.all(
    alerts.map(async (alert) => {
      const { problem, workspaceId } = alert;
      if (problem.kind !== "usage-limited" || problem.window !== "day") return alert;
      try {
        if (!(await isWorkspaceFlagOn(env, "billing", workspaceId))) return alert;
        const plan = upgradeFor(await limitsSource(db, workspaceId));
        const relaysPerDay = plan?.limits.relaysPerDay;
        if (!plan || !relaysPerDay) return alert;
        return { ...alert, problem: { ...problem, upgrade: { name: plan.name, relaysPerDay } } };
      } catch (error) {
        log.warn("usage.upgrade_unchecked", "paid plan not offered", { workspaceId, error });
        return alert;
      }
    }),
  );
}

function parseOver(error: string) {
  try {
    const parsed = Passed.safeParse(JSON.parse(error));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
