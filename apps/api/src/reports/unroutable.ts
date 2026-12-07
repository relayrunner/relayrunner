// Why a workspace's jobs couldn't route, for the Router page: each relay that failed in a window,
// counted once under the reason most worth fixing (the one its failure message leads with), with
// the latest job that hit it so someone can open the run.
//
// Database cost: one statement, a range of activity_event_type_idx (the workspace, `job.unroutable`,
// the window).
import type { SkipReason } from "@relayrunner/activity";
import { and, desc, eq, gte, lt } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { topSkip } from "../routing/routing.ts";
import type { Window } from "./report-window.ts";
import type {
  FailureReason,
  SetupReason,
  UnroutableReason,
  UnroutableReport,
} from "@relayrunner/api-types";

/** Which setup problem a relay that failed before the runner order hit, from its message. */
export function setupReason(message: string): SetupReason {
  if (/installation is suspended/i.test(message)) return "install_suspended";
  if (/doesn't have access to/i.test(message)) return "no_repo_access";
  if (/runner group/i.test(message)) return "runner_group";
  if (/couldn't read this job/i.test(message)) return "unreadable_job";
  return "other";
}

type Walk = { skipped?: { key: string; reason: SkipReason }[] } | null;

/** The reason one failed relay is counted under, from its `job.unroutable` event data. */
export function leadReason(data: Record<string, unknown>): FailureReason | null {
  const walk = (data.walk ?? null) as Walk;
  if (!walk) {
    const message = typeof data.reason === "string" ? data.reason : "";
    return { kind: "setup", provider: null, reason: setupReason(message) };
  }
  const top = topSkip(walk.skipped ?? []);
  return top ? { kind: "routing", provider: top.key, reason: top.reason } : null;
}

const str = (value: unknown) => (typeof value === "string" ? value : null);
const num = (value: unknown) => (typeof value === "number" ? value : null);

export async function unroutableReport(
  db: Db,
  workspaceId: string,
  window: Window,
): Promise<UnroutableReport> {
  const event = schema.activityEvent;
  const rows = await db
    .select({ data: event.data, occurredAt: event.occurredAt })
    .from(event)
    .where(
      and(
        eq(event.workspaceId, workspaceId),
        eq(event.type, "job.unroutable"),
        gte(event.occurredAt, new Date(window.from)),
        lt(event.occurredAt, new Date(window.to)),
      ),
    )
    .orderBy(desc(event.occurredAt));

  // Newest first, so each reason's first row is its latest job.
  const reasons = new Map<string, UnroutableReason>();
  for (const { data, occurredAt } of rows) {
    const reason = leadReason(data);
    // A walk with nothing skipped: an empty runner order, which the Router page already says.
    if (!reason) continue;
    const key = `${reason.provider}:${reason.reason}`;
    const known = reasons.get(key);
    if (known) known.count += 1;
    else
      reasons.set(key, {
        ...reason,
        count: 1,
        latest: {
          at: occurredAt.getTime(),
          repository: str(data.repository),
          runId: num(data.runId),
          runAttempt: num(data.runAttempt),
          workflow: str(data.workflow),
          job: str(data.job),
        },
      });
  }

  return {
    from: window.from,
    to: window.to,
    failed: rows.length,
    reasons: [...reasons.values()].sort((a, b) => b.count - a.count),
  };
}
