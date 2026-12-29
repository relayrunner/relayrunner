import type {
  ActivityJob,
  ActivityOptions,
  ActivityPage,
  ActivityQuery,
} from "@relayrunner/activity";
import { parseActivityCursor } from "@relayrunner/activity";
import { api } from "@/lib/api";
import { elapsed } from "@/lib/utils";

export type {
  ActivityFilter,
  ActivityItem,
  ActivityJob,
  ActivityOptions,
  ActivityPage,
  ActivityQuery,
  ActivityResult,
  ActivityRunner,
  ActivityStarter,
  ActivityStarters,
} from "@relayrunner/activity";
import { formatDate } from "@/lib/time-zone";

/** A page of the workspace's Activity log, newest first, narrowed on the server by `query`. */
export function getActivity(query: ActivityQuery & { before?: string } = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    if (value !== undefined) params.set(key, String(value));
  const qs = params.toString();
  return api<ActivityPage>(qs ? `/activity?${qs}` : "/activity");
}

/** The repos and machines the Activity filters can pick from. */
export function getActivityOptions() {
  return api<ActivityOptions>("/activity/options");
}

/** "3m ago", "2h ago", or a date for anything older than a day. */
export function timeAgo(date: string | number, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - new Date(date).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return formatDate(date);
}

/** "45s", "3m 12s", or null when the job hasn't started. Runs to now while it's in progress. */
export function duration(job: Pick<ActivityJob, "startedAt" | "completedAt">, now = Date.now()) {
  if (!job.startedAt) return null;
  const end = job.completedAt ? Date.parse(job.completedAt) : now;
  return elapsed(end - Date.parse(job.startedAt));
}

/**
 * The list the Activity page shows. `nextBefore` is where the next older page starts, and
 * `extended` is set once older entries are wanted, so a refresh keeps the rows on screen.
 */
export type ActivityLog = ActivityPage & { filters: string; extended: boolean };

/** The list after a refresh brings `page`, the newest page for `filters`. */
export function refreshActivityLog(
  log: ActivityLog,
  page: ActivityPage,
  filters: string,
): ActivityLog {
  const fresh = { ...page, filters, extended: false };
  const end = page.nextBefore === null ? null : parseActivityCursor(page.nextBefore);
  if (!log.extended || log.filters !== filters || !end) return fresh;
  const kept = log.items.filter((item) => {
    const at = Date.parse(item.occurredAt);
    return at < end.at || (at === end.at && item.id < end.id);
  });
  // The page stops short of every loaded row: there may be entries in between, so start over.
  if (kept.length === log.items.length) return fresh;
  return { ...log, items: [...page.items, ...kept] };
}

/** The list with `page` added, the answer to asking for `filters`' entries before `before`. */
export function appendOlderActivity(
  log: ActivityLog,
  page: ActivityPage,
  filters: string,
  before: string,
): ActivityLog {
  // The filters changed or the list started over while the page was on its way.
  if (log.filters !== filters || log.nextBefore !== before) return log;
  const seen = new Set(log.items.map((item) => item.id));
  return {
    ...log,
    items: [...log.items, ...page.items.filter((item) => !seen.has(item.id))],
    nextBefore: page.nextBefore,
  };
}
