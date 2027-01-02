import { describe, expect, test } from "vitest";
import type { AccountUsage } from "./actions-usage";
import type { FreeMinutes } from "./free-minutes";
import { nextToRunOut, minutesLeft } from "./minutes-left";

const NOW = Date.UTC(2026, 11, 11);
const day = (d: number) => Date.UTC(2026, 11, d);

const free = (usedMinutes: number, over: Partial<FreeMinutes> = {}): FreeMinutes => ({
  status: "ok",
  reason: null,
  accountLogin: "acme",
  quotaMinutes: 3000,
  usedMinutes,
  burnRatePerHour: null,
  cycleStart: "2026-12-01T00:00:00.000Z",
  resetsAt: "2027-01-01T00:00:00.000Z",
  syncedAt: null,
  ...over,
});
const unread = (reason: FreeMinutes["reason"]) => free(0, { status: "not_available", reason });

const account = (accountLogin: string, over: Partial<AccountUsage> = {}) =>
  ({
    accountLogin,
    status: "ok",
    quotaMinutes: 2000,
    usedMinutes: 1800,
    cycleStart: "2026-12-01",
    projection: {
      runsOutAt: "2026-12-12T00:00:00.000Z",
      resetsAt: "2027-01-01T00:00:00.000Z",
    },
    ...over,
  }) as AccountUsage;

describe("minutesLeft", () => {
  test("shows completed reads while other providers are still loading", () => {
    const rows = minutesLeft(
      ["checklane", "jog", "blacksmith"],
      { jog: free(15), blacksmith: null },
      [],
      NOW,
    );
    expect(rows).toMatchObject([
      { key: "jog", minutes: { used: 15 } },
      { key: "blacksmith", minutes: null },
    ]);
  });

  test("lists the order's providers once each, in order, with when they run out", () => {
    const rows = minutesLeft(
      ["machine", "checklane", "github", "groundbox", "depot", "github"],
      { checklane: free(1500), groundbox: free(300), jog: free(10) },
      [account("acme")],
      NOW,
    );
    expect(rows.map(({ key, unit, minutes }) => [key, unit, minutes?.outAt])).toEqual([
      ["checklane", "2-vCPU min", day(21)],
      ["github", null, day(12)],
      ["groundbox", null, null],
    ]);
    expect(nextToRunOut(rows)).toEqual({ label: "GitHub-hosted", at: day(12) });
  });

  test("says when minutes couldn't be read, and leaves out providers with none to count", () => {
    const rows = minutesLeft(
      ["blacksmith", "groundbox", "checklane", "jog", "github"],
      {
        blacksmith: null,
        groundbox: unread("no_free_minutes"),
        checklane: unread("sync_failed"),
        jog: unread("not_connected"),
      },
      [account("acme", { status: "not_available", quotaMinutes: null })],
      NOW,
    );
    expect(rows.map(({ key, minutes }) => [key, minutes])).toEqual([
      ["blacksmith", null],
      ["checklane", null],
      ["github", null],
    ]);
    expect(nextToRunOut(rows)).toBeNull();
  });

  test("names each GitHub account when there's more than one", () => {
    const rows = minutesLeft(["github"], {}, [account("acme"), account("ada")], NOW);
    expect(rows.map((row) => row.label)).toEqual(["GitHub-hosted · acme", "GitHub-hosted · ada"]);
  });
});
