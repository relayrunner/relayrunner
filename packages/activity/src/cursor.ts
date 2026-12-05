import type { ActivityItem } from "./feed.ts";

/**
 * Where a page of the log stops: the entry's time and id. The log is newest first, by time and
 * then by id, so the next page starts just after this one.
 */
export function activityCursor(item: Pick<ActivityItem, "id" | "occurredAt">): string {
  return `${Date.parse(item.occurredAt)}_${item.id}`;
}

/** A cursor's time (ms since the epoch) and id, or null when it isn't one. */
export function parseActivityCursor(cursor: string): { at: number; id: number } | null {
  const match = /^(\d{1,16})_(-?\d{1,16})$/.exec(cursor);
  if (!match) return null;
  const at = Number(match[1]);
  const id = Number(match[2]);
  return Number.isSafeInteger(at) && Number.isSafeInteger(id) ? { at, id } : null;
}

/**
 * A routed job's id in the log: its GitHub job id moved below every logged event's (positive) id,
 * so the two never clash and a later job still sorts first.
 */
export function routedJobItemId(jobId: number): number {
  return Number.MIN_SAFE_INTEGER + jobId;
}
