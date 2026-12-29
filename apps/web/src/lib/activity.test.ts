import { activityCursor } from "@relayrunner/activity";
import { describe, expect, test } from "vitest";
import {
  type ActivityItem,
  type ActivityLog,
  appendOlderActivity,
  refreshActivityLog,
} from "@/lib/activity";

const entry = (id: number, name = "Ada") =>
  ({ id, occurredAt: new Date(id * 1000).toISOString(), data: { name } }) as ActivityItem;
// Entries `newest` down to `oldest`, with more to read after them.
const page = (newest: number, oldest: number) => {
  const items = Array.from({ length: newest - oldest + 1 }, (_, i) => entry(newest - i));
  return { items, nextBefore: activityCursor(items.at(-1)!) };
};
const ids = (log: ActivityLog) => log.items.map((item) => item.id);
const log = (extended: boolean): ActivityLog => ({ ...page(9, 4), filters: "all", extended });

describe("refreshActivityLog", () => {
  test("shows just the newest page while nothing older is loaded", () => {
    const next = refreshActivityLog(log(false), page(11, 7), "all");
    expect(ids(next)).toEqual([11, 10, 9, 8, 7]);
    expect(next.nextBefore).toBe(page(11, 7).nextBefore);
  });

  test("keeps the rows a new page pushes off once something older is loaded", () => {
    const newest = page(11, 7);
    newest.items[2] = entry(9, "Grace");
    const next = refreshActivityLog(log(true), newest, "all");
    expect(ids(next)).toEqual([11, 10, 9, 8, 7, 6, 5, 4]);
    expect(next.items[2]).toEqual(entry(9, "Grace"));
    expect(next.nextBefore).toBe(page(9, 4).nextBefore);
  });

  test("starts over when the new page no longer reaches the loaded rows", () => {
    const next = refreshActivityLog(log(true), page(20, 15), "all");
    expect(next).toEqual({ ...page(20, 15), filters: "all", extended: false });
  });
});

describe("appendOlderActivity", () => {
  const before = page(9, 4).nextBefore;

  test("adds the older page and moves on to its cursor", () => {
    const next = appendOlderActivity(log(true), page(3, 1), "all", before);
    expect(ids(next)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(next.nextBefore).toBe(page(3, 1).nextBefore);
  });

  test("ignores an answer asked for under other filters", () => {
    expect(appendOlderActivity(log(true), page(3, 1), "repo", before)).toEqual(log(true));
  });

  test("ignores an answer once the list has started over", () => {
    const fresh = refreshActivityLog(log(true), page(20, 15), "all");
    expect(appendOlderActivity(fresh, page(3, 1), "all", before)).toEqual(fresh);
  });
});
