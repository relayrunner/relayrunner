// Why a workspace's jobs couldn't route, for the Router page: each relay that failed in a window,
// counted once under the reason most worth fixing (the one its failure message leads with), with
// the latest job that hit it so someone can open the run.
//
// Database cost: one statement, a range of activity_event_type_idx (the workspace, `job.unroutable`,
// the window).
import { and, desc, eq, gte, lt } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { type SkippedStep, topSkip } from "../routing/routing.ts";
import type { Window } from "./report-window.ts";
import type { RouterScope } from "./router-week.ts";
import { unroutableCause } from "./unroutable-cause.ts";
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

type Walk = { skipped?: SkippedStep[]; router?: string; ownOrder?: true } | null;

/** The reason one failed relay is counted under, and its skip, from its `job.unroutable` data. */
function lead(
  data: Record<string, unknown>,
): { reason: FailureReason; skip: SkippedStep | null; router?: string } | null {
  const walk = (data.walk ?? null) as Walk;
  if (!walk) {
    const message = typeof data.reason === "string" ? data.reason : "";
    return { reason: { kind: "setup", provider: null, reason: setupReason(message) }, skip: null };
  }
  const skip = topSkip(walk.skipped ?? []);
  if (skip) return { reason: { kind: "routing", provider: skip.key, reason: skip.reason }, skip };
  // No steps walked, and the config the relay asked for: there's none by that name.
  if (walk.router)
    return {
      reason: { kind: "setup", provider: null, reason: "unknown_router" },
      skip: null,
      router: walk.router,
    };
  return null;
}

export const leadReason = (data: Record<string, unknown>) => lead(data)?.reason ?? null;

const str = (value: unknown) => (typeof value === "string" ? value : null);
const num = (value: unknown) => (typeof value === "number" ? value : null);

type FailedRow = { data: Record<string, unknown>; occurredAt: Date };

/**
 * Failed relays by the reason each is counted under, most first. `rows` are newest first, so each
 * reason's first row is its latest job.
 */
export function byReason<Row extends FailedRow>(rows: Row[]) {
  const jobs = rows.flatMap((row) => {
    const found = lead(row.data);
    // A walk with nothing skipped: an empty runner order, which the Router page already says.
    return found ? [{ row, ...found }] : [];
  });
  return [...Map.groupBy(jobs, ({ reason }) => `${reason.provider}:${reason.reason}`).values()]
    .map((jobs) => ({ reason: jobs[0]!.reason, jobs }))
    .sort((a, b) => b.jobs.length - a.jobs.length);
}

/**
 * The most common reason in words that start a headline, and how many jobs it stopped, for the
 * Overview's warning and the alert email's title. Null when it stopped under half of the `failed`
 * jobs, since leading with a few of them would make the problem look smaller than it is.
 */
export function mainCause(
  [main]: ReturnType<typeof byReason>,
  failed: number,
): UnroutableReport["cause"] {
  if (!main || main.jobs.length * 2 < failed) return null;
  const text = unroutableCause(
    main.reason,
    main.jobs.map(({ row, skip, router }) => ({
      skip,
      router,
      repository: str(row.data.repository),
    })),
  );
  return text ? { text, count: main.jobs.length } : null;
}

/**
 * Whether a failed relay belongs to the scope's order, as routerWeek's jobs do. The default
 * router's also has the relays that failed before any order, and the ones that named a router the
 * workspace doesn't have.
 */
function inScope(
  data: Record<string, unknown>,
  { router, first = !router, isDefault = !router, linked = [], repo }: RouterScope,
) {
  const walk = (data.walk ?? null) as Walk;
  if (!repo && !walk?.ownOrder) {
    if (!walk || (walk.router && walk.router !== router && !walk.skipped?.length)) return isDefault;
    if (!walk.router) return first;
  }
  if (router)
    return (
      walk?.router === router ||
      (!!walk?.ownOrder && linked.some(({ fullName }) => fullName === data.repository))
    );
  if (repo) return data.repository === repo.fullName && (!walk?.router || !!walk.ownOrder);
  return false;
}

/** With `scope`, only the relays that walked that order. */
export async function unroutableReport(
  db: Db,
  workspaceId: string,
  window: Window,
  scope?: RouterScope,
): Promise<UnroutableReport> {
  const event = schema.activityEvent;
  const all = await db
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

  const rows = scope ? all.filter((row) => inScope(row.data, scope)) : all;
  const reasons = byReason(rows);
  return {
    from: window.from,
    to: window.to,
    failed: rows.length,
    cause: mainCause(reasons, rows.length),
    reasons: reasons.map(({ reason, jobs }): UnroutableReason => {
      const { data, occurredAt } = jobs[0]!.row;
      return {
        ...reason,
        count: jobs.length,
        latest: {
          at: occurredAt.getTime(),
          repository: str(data.repository),
          runId: num(data.runId),
          runAttempt: num(data.runAttempt),
          workflow: str(data.workflow),
          job: str(data.job),
        },
      };
    }),
  };
}
