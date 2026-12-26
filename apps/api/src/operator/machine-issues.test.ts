import { expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { alertLine, recordOutcomes, takeHealthAlerts } from "./health-issues.ts";
import { alertWorkspaces } from "../alerts/workspace-alerts.ts";
import {
  machineIssue,
  openMachineAlerts,
  recentMachineFailures,
  shownFailures,
} from "./machine-issues.ts";
import { HOUR_MS } from "../time.ts";
import * as testing from "../testing.ts";

test("emails a workspace's owners while the Router skips one of its machines, and not once it's back", async () => {
  const base = await testing.createTestEnv();
  const send = vi.fn(async (_message: { to: string; subject: string; text: string }) => ({
    messageId: "m",
  }));
  const unhealthyMachines = vi.fn(async (): Promise<Record<string, unknown>> => ({
    m1: { cause: "disk_full", failures: 1, retryAt: 0 },
  }));
  const env = {
    ...base,
    EMAIL: { send } as unknown as SendEmail,
    ROUTER: { getByName: () => ({ unhealthyMachines }) },
  } as unknown as Env;
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Acme", "acme-machine");
  await env.DB.prepare(
    "insert into machine (id, workspace_id, name, os, arch, source, sharing, created_at, updated_at) values ('m1', ?1, 'build-box', 'linux', 'x64', 'connect', 'anyone', ?2, ?2)",
  )
    .bind(workspace.id, Date.now())
    .run();
  const db = createDb(env.DB);
  send.mockClear(); // The welcome email.

  const at = new Date(Date.UTC(2026, 11, 3));
  await recordOutcomes(db, [machineIssue(workspace.id, "m1", "its disk is full")], at);
  const alerts = await takeHealthAlerts(db, at);
  expect(alerts).toMatchObject([{ key: `machine:${workspace.id}:m1`, state: "failing" }]);
  await alertWorkspaces(env, db, alerts);
  expect(send).toHaveBeenCalledTimes(1);
  const [message] = send.mock.calls[0]!;
  expect(message.subject).toBe("build-box's disk is full (Acme)");

  // Recovered by the time the reminder is due: nothing goes out.
  unhealthyMachines.mockResolvedValue({});
  const later = new Date(at.getTime() + 2 * 86_400_000);
  await alertWorkspaces(env, db, await takeHealthAlerts(db, later));
  expect(send).toHaveBeenCalledTimes(1);

  await recordOutcomes(db, [machineIssue(workspace.id, "m1")], later);
  expect(await takeHealthAlerts(db, later)).toEqual([]);

  // That reminder never went out, so the next full disk sends it.
  unhealthyMachines.mockResolvedValue({ m1: { cause: "disk_full", failures: 1, retryAt: 0 } });
  const again = new Date(later.getTime() + HOUR_MS);
  await recordOutcomes(db, [machineIssue(workspace.id, "m1", "its disk is full")], again);
  await alertWorkspaces(env, db, await takeHealthAlerts(db, again));
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]![0].subject).toBe("Reminder: build-box's disk is full (Acme)");

  const last = new Date(again.getTime() + 4 * 86_400_000);
  await alertWorkspaces(env, db, await takeHealthAlerts(db, last));
  expect(send.mock.calls[2]![0].subject).toBe("Last reminder: build-box's disk is full (Acme)");
  expect(send.mock.calls[2]![0].text).toContain("This is the last email about this.");
});

test("a machine that keeps clearing and tripping again is one problem until it's fine for 3 days", async () => {
  const db = createDb((await testing.createTestEnv()).DB);
  const start = Date.UTC(2026, 11, 3);
  const at = (hours: number) => new Date(start + hours * HOUR_MS);
  const trip = async (hours: number) => {
    await recordOutcomes(db, [machineIssue("ws", "m1", "its disk is full")], at(hours));
    return takeHealthAlerts(db, at(hours));
  };
  const recover = async (hours: number) => {
    await recordOutcomes(db, [machineIssue("ws", "m1")], at(hours));
    return takeHealthAlerts(db, at(hours));
  };

  expect(await trip(0)).toMatchObject([{ reminder: false, failures: 1 }]);
  // A small job gets through, then the disk fills up again, three times that day.
  for (const hour of [1, 3, 5]) {
    expect(await recover(hour)).toEqual([]);
    expect(await trip(hour + 1)).toEqual([]);
  }
  // Two days after the first alert, a reminder counts every time since the start.
  expect(await recover(47)).toEqual([]);
  const [reminder] = await trip(48);
  expect(reminder).toMatchObject({ reminder: true, failures: 5, since: at(0) });
  expect(alertLine(reminder!, { name: "build-box" }, at(48))).toBe(
    "Still broken: build-box is skipped because its disk is full. Its jobs started failing 5 times in 2 days. Its owners and admins were emailed.",
  );
  // Four days later the last one, then quiet however often it goes on.
  expect(await recover(49)).toEqual([]);
  expect(await trip(50)).toEqual([]);
  expect(await recover(100)).toEqual([]);
  expect(await trip(144)).toMatchObject([{ reminder: "last", failures: 7 }]);
  expect(await recover(200)).toEqual([]);
  expect(await trip(250)).toEqual([]);
  // Fine for 3 days, whether or not a sweep ran since, so the next full disk is a new problem.
  await recordOutcomes(db, [machineIssue("ws", "m1")], at(251));
  expect(await trip(251 + 72)).toMatchObject([
    { reminder: false, failures: 1, since: at(251 + 72) },
  ]);
  expect(await recover(330)).toEqual([]);
  expect(await takeHealthAlerts(db, at(330 + 72))).toEqual([]);
  expect(await db.select().from(schema.healthIssue)).toEqual([]);
});

test("the reminder for a machine that keeps failing says how often it happened", async () => {
  const db = createDb((await testing.createTestEnv()).DB);
  const now = new Date();
  await db.insert(schema.workspace).values({ id: "ws", name: "Acme", slug: "acme" } as never);
  await db
    .insert(schema.machine)
    .values({ id: "m1", workspaceId: "ws", name: "build-box" } as never);
  const alert = {
    key: "machine:ws:m1",
    kind: "machine" as const,
    state: "failing" as const,
    error: "its disk is full",
    since: now,
  };
  const problems = await Promise.all(
    [1, 4].map((failures) => openMachineAlerts(db, [{ ...alert, reminder: true, failures }])),
  );
  expect(problems.flat().map(({ problem }) => problem)).toEqual([
    expect.not.objectContaining({ repeated: expect.anything() }),
    expect.objectContaining({ repeated: { times: 4, since: now } }),
  ]);
});

test("how often a machine failed is kept until it's been fine for 3 days, per workspace", async () => {
  const db = createDb((await testing.createTestEnv()).DB);
  const at = (hours: number) => new Date(Date.UTC(2026, 11, 3) + hours * HOUR_MS);
  const full = (hours: number) =>
    recordOutcomes(db, [machineIssue("ws", "m1", "its disk is full")], at(hours));
  await full(0);
  await recordOutcomes(db, [machineIssue("ws", "m1")], at(1));
  await full(2);
  await recordOutcomes(db, [machineIssue("ws-other", "m2", "its last 3 jobs failed in setup")]);
  const m1 = { cause: "disk_full", times: 2, since: at(0).getTime(), recoveredAt: null };
  expect(await recentMachineFailures(db, "ws", at(3))).toEqual({ m1 });

  await recordOutcomes(db, [machineIssue("ws", "m1")], at(4));
  expect(await recentMachineFailures(db, "ws", at(70))).toEqual({
    m1: { ...m1, recoveredAt: at(4).getTime() },
  });
  expect(await recentMachineFailures(db, "ws", at(76))).toEqual({});
});

test("an open issue on a machine the Router doesn't skip isn't shown", () => {
  const open = { cause: "disk_full" as const, times: 2, since: 0, recoveredAt: null };
  expect(shownFailures(open, true)).toBe(open);
  expect(shownFailures(open, false)).toBeNull();
  const recovered = { ...open, recoveredAt: 1 };
  expect(shownFailures(recovered, false)).toBe(recovered);
  expect(shownFailures(undefined, true)).toBeNull();
});
