import { expect, test, vi } from "vitest";
import { createDb } from "../db/index.ts";
import {
  alertLine,
  type HealthAlert,
  type HealthIssueKind,
  lastedFor,
  operatorAudience,
  recordOutcomes,
  runCronTasks,
  sendHealthAlerts,
  takeHealthAlerts,
} from "./health-issues.ts";
import { createTestEnv } from "../testing.ts";
import type { Env } from "../env.ts";

const HOUR = 60 * 60_000;
const at = (hours: number) => new Date(Date.UTC(2026, 10, 20) + hours * HOUR);

async function setup(key: string, kind: HealthIssueKind) {
  const db = createDb((await createTestEnv()).DB);
  return {
    db,
    fail: (hour: number, error: unknown = "boom") =>
      recordOutcomes(db, [{ key, kind, error }], at(hour)),
    pass: (hour: number) => recordOutcomes(db, [{ key, kind }], at(hour)),
  };
}

test("a cron task alerts on its third failure, reminds twice over a week, and once when it clears", async () => {
  const { db, fail, pass } = await setup("cron:sync", "cron");
  await fail(0, new Error("Status 403."));
  await fail(1, new Error("Status 403."));
  expect(await takeHealthAlerts(db, at(1))).toEqual([]);
  await fail(2, new Error("Status 403."));
  const [alert] = await takeHealthAlerts(db, at(2));
  expect(alert).toMatchObject({ key: "cron:sync", state: "failing", reminder: false, failures: 3 });
  expect(alertLine(alert!, undefined, at(2))).toBe(
    "cron:sync failed 3 times in a row over 2 hours: Status 403.",
  );
  // First reminder 2 days on, the last 4 days after that, then nothing however long it stays broken.
  await fail(3);
  expect(await takeHealthAlerts(db, at(49))).toEqual([]);
  const [reminder] = await takeHealthAlerts(db, at(50));
  expect(reminder).toMatchObject({ reminder: true, failures: 4 });
  expect(alertLine(reminder!)).toMatch(/^Still broken: cron:sync failed 4 times/);
  expect(await takeHealthAlerts(db, at(50 + 95))).toEqual([]);
  expect(await takeHealthAlerts(db, at(50 + 96))).toMatchObject([{ reminder: "last" }]);
  await fail(200);
  expect(await takeHealthAlerts(db, at(1000))).toEqual([]);
  await pass(1001);
  const [cleared] = await takeHealthAlerts(db, at(1001));
  expect(cleared).toMatchObject({ state: "cleared", until: at(1001) });
  expect(alertLine(cleared!, { name: "The sync cron task" })).toBe(
    "The sync cron task works again, after 41 days of failures.",
  );
  // Cleared and told: gone.
  expect(await takeHealthAlerts(db, at(1002))).toEqual([]);
});

test("a failure that clears before its threshold stays quiet and starts over", async () => {
  const { db, fail, pass } = await setup("task:signals:1", "task");
  for (const hour of [0, 0, 1]) await fail(hour);
  await pass(2);
  await fail(3);
  expect(await takeHealthAlerts(db, at(3))).toEqual([]);
  for (const hour of [3, 4, 4]) await fail(hour);
  expect(await takeHealthAlerts(db, at(4))).toMatchObject([{ failures: 4, since: at(3) }]);
});

test("an integration is told at once, and from the start again if it breaks after clearing", async () => {
  const { db, fail, pass } = await setup("integration:app-suspended:w", "integration");
  await fail(0, "the App is suspended on GitHub");
  expect(await takeHealthAlerts(db, at(0))).toMatchObject([{ state: "failing" }]);
  expect(await takeHealthAlerts(db, at(48))).toMatchObject([{ reminder: true }]);
  // Cleared and broken again before the cron told it cleared: a new run, told as new.
  await pass(49);
  await fail(49);
  expect(await takeHealthAlerts(db, at(49))).toMatchObject([
    { state: "failing", reminder: false, failures: 1 },
  ]);
});

test("cron tasks each record their own outcome and the first failure still throws", async () => {
  const db = createDb((await createTestEnv()).DB);
  for (let run = 0; run < 3; run++)
    await expect(
      runCronTasks(db, {
        good: () => Promise.resolve(),
        bad: () => Promise.reject(new Error("nope")),
      }),
    ).rejects.toThrow("nope");
  expect(await takeHealthAlerts(db)).toMatchObject([{ key: "cron:bad", error: "nope" }]);
});

test("how long something lasted reads in minutes, then hours, then days", () => {
  expect(lastedFor(at(0), at(0))).toBe("1 minute");
  expect(lastedFor(at(0), at(1.5))).toBe("90 minutes");
  expect(lastedFor(at(0), at(2))).toBe("2 hours");
  expect(lastedFor(at(0), at(49))).toBe("2 days");
});

test("operators get email only for our own work, failing or working again", () => {
  const alert = (kind: HealthIssueKind, state: HealthAlert["state"]): HealthAlert => ({
    key: kind,
    kind,
    state,
    reminder: false,
    failures: 1,
    since: at(0),
    error: "boom",
  });
  for (const kind of ["cron", "task", "relays", "lost"] as const) {
    expect(operatorAudience(alert(kind, "failing"))).toEqual({ slack: true, email: true });
    expect(operatorAudience(alert(kind, "cleared"))).toEqual({ slack: true, email: true });
  }
  // A workspace's own integration or machine: its owners were emailed.
  expect(operatorAudience(alert("offline", "failing"))).toEqual({ slack: false, email: false });
  for (const kind of ["integration", "machine"] as const) {
    expect(operatorAudience(alert(kind, "failing"))).toEqual({ slack: true, email: false });
    expect(operatorAudience(alert(kind, "cleared"))).toEqual({ slack: false, email: false });
  }
});

test("our own work that works again is emailed as a reply to its failing email", async () => {
  const send = vi.fn();
  const base = await createTestEnv();
  const env = {
    ...base,
    OPERATOR_ALERT_EMAIL: "ops@example.com",
    EMAIL: { send } as unknown as SendEmail,
  } as Env;
  const db = createDb(env.DB);
  for (const hour of [0, 1, 2])
    await recordOutcomes(db, [{ key: "cron:sync", kind: "cron", error: "boom" }], at(hour));
  await sendHealthAlerts(env, at(2));
  await recordOutcomes(db, [{ key: "cron:sync", kind: "cron" }], at(5));
  await sendHealthAlerts(env, at(5));
  expect(send.mock.calls.map(([email]) => email.subject)).toEqual([
    "[health] The sync cron task keeps failing",
    "Re: [health] The sync cron task keeps failing",
  ]);
  expect(send.mock.calls[1]![0].headers["In-Reply-To"]).toBe(
    send.mock.calls[0]![0].headers.References,
  );
});
