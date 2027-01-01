import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import { HOLD_MS } from "../routing/running-limits.ts";
import { createTestEnv } from "../testing.ts";
import { activeHoldCount, releasePool, releasePoolRun, reservePool } from "./reservations.ts";
import { savePoolStatus } from "./store.ts";
import { installTestLink } from "./test-link.ts";

const pool = schema.runnerPool;
const hold = schema.runnerPoolHold;
const route = {
  workspaceId: "ws",
  installationId: 1,
  repositoryId: 4_321_000_001,
  poolId: "linux",
  runnerGroupId: 8,
  routeId: "pick",
  runId: 10_000_000_001,
  runAttempt: 1,
};
const other = { ...route, routeId: "other" };
const stamp = (now: number) => new Date(now).toISOString().replace("Z", "000000Z");

async function setup(existing?: D1Database) {
  const db = createDb(existing ?? (await createTestEnv()).DB);
  const { workspaceId, installationId, poolId, repositoryId, runnerGroupId } = route;
  await db.insert(schema.githubInstallation).values({
    id: installationId,
    accountId: 12,
    accountLogin: "acme",
    accountType: "Organization",
  });
  await db.insert(schema.workspace).values({
    id: workspaceId,
    name: "Acme",
    slug: "acme",
    installationId,
  });
  await db.insert(schema.githubRepository).values({
    id: repositoryId,
    installationId,
    fullName: "acme/tools",
    private: true,
    githubStateAt: new Date(),
  });
  await db.insert(pool).values({
    id: poolId,
    workspaceId,
    repositoryId,
    runnerGroupId,
    name: "Linux",
    tokenHash: "digest",
    slots: 1,
    reportedSlots: 1,
    assigned: 0,
    running: 0,
    status: "ready",
    observedAt: stamp(Date.now()),
  });
  return db;
}

async function active(db: Db) {
  const [row] = await db
    .select({ held: activeHoldCount(Date.now()) })
    .from(pool)
    .where(eq(pool.id, route.poolId));
  return row!.held;
}

test("simultaneous picks share the registered ceiling with jobs assigned outside the router", async () => {
  const db = await setup();
  await db.update(pool).set({ slots: 3, reportedSlots: 9, assigned: 2, running: 1 });
  const picks = await Promise.all([route, other].map((pick) => reservePool(db, pick)));
  expect(picks.filter(Boolean)).toHaveLength(1);
  expect(await active(db)).toBe(1);
  await db.update(pool).set({ slots: 9, reportedSlots: 3 });
  expect(await reservePool(db, { ...route, routeId: "next" })).toBe(false);
  await db.update(pool).set({ assigned: 1 });
  expect(await reservePool(db, { ...route, routeId: "next" })).toBe(true);
});

test("retries keep one hold until its original deadline and the next pick removes expired rows", async () => {
  const db = await setup();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    expect(await Promise.all([reservePool(db, route), reservePool(db, route)])).toEqual([
      true,
      true,
    ]);
    clock.mockReturnValue(now + 10_000);
    expect(await reservePool(db, route)).toBe(true);
    expect(await reservePool(db, { ...route, runAttempt: 2 })).toBe(false);
    expect(await reservePool(db, { ...route, runId: 2 })).toBe(false);
    expect(await db.select({ expiry: hold.expiresAt }).from(hold)).toEqual([
      { expiry: new Date(now + HOLD_MS) },
    ]);
    clock.mockReturnValue(now + HOLD_MS - 1);
    await db.update(pool).set({ observedAt: stamp(Date.now()) });
    expect(await reservePool(db, other)).toBe(false);
    clock.mockReturnValue(now + HOLD_MS);
    expect(await active(db)).toBe(0);
    expect(await reservePool(db, other)).toBe(true);
    expect(await db.select({ id: hold.routeId }).from(hold)).toEqual([{ id: other.routeId }]);
  } finally {
    clock.mockRestore();
  }
});

test("a fresh observation cannot revive a stale sample or an unavailable pool", async () => {
  const db = await setup();
  const now = Date.now();
  for (const values of [
    { sampledAt: stamp(now - 90_000) },
    { observedAt: stamp(now - 90_000) },
    { observedAt: stamp(now + 60_000) },
    { sampledAt: stamp(now + 1_000) },
    { status: "unavailable" as const },
    { status: "unknown" as const },
    { status: null },
  ]) {
    await db
      .update(pool)
      .set({ status: "ready", observedAt: stamp(now), sampledAt: null, ...values });
    expect(await reservePool(db, route)).toBe(false);
  }
  expect(await active(db)).toBe(0);
});

test("the write checks the workspace, installation, runner group and private repository again", async () => {
  const db = await setup();
  for (const change of [
    { workspaceId: "different" },
    { installationId: 2 },
    { poolId: "different" },
    { runnerGroupId: 9 },
    { repositoryId: 2 },
  ])
    expect(await reservePool(db, { ...route, ...change })).toBe(false);

  await db.update(pool).set({ runnerGroupId: null, repositoryId: null });
  expect(await reservePool(db, route)).toBe(false);
  await db
    .update(pool)
    .set({ runnerGroupId: route.runnerGroupId, repositoryId: route.repositoryId });
  await db.update(schema.githubRepository).set({ private: false });
  expect(await reservePool(db, route)).toBe(false);
  await db.update(schema.githubRepository).set({ private: true, removedAt: new Date() });
  expect(await reservePool(db, route)).toBe(false);
  await db.update(schema.githubRepository).set({ removedAt: null });
  const installation = schema.githubInstallation;
  await db.update(installation).set({ suspendedAt: new Date() });
  expect(await reservePool(db, route)).toBe(false);
  await db.update(installation).set({ suspendedAt: null, uninstalledAt: new Date() });
  expect(await reservePool(db, route)).toBe(false);
  await db.update(installation).set({ uninstalledAt: null, accountType: "User" });
  expect(await reservePool(db, route)).toBe(false);
  await db.update(installation).set({ accountType: "Organization" });
  expect(await reservePool(db, route)).toBe(true);
});

test("credential rotation and the next report preserve holds until the pool is deleted", async () => {
  const db = await setup();
  expect(await reservePool(db, route)).toBe(true);
  await db.update(pool).set({
    tokenHash: "replacement",
    observedAt: null,
    status: null,
    reportedSlots: null,
    assigned: null,
    running: null,
  });
  await savePoolStatus(db, route.poolId, "replacement", {
    observedAt: stamp(Date.now()),
    status: "ready",
    capacity: { slots: 1, assigned: 0, running: 0 },
  });
  expect(await reservePool(db, other)).toBe(false);
  expect(await active(db)).toBe(1);
  await db.delete(pool);
  expect(await db.select().from(hold)).toEqual([]);
});

test("abandoning a pick releases only its own route in that workspace and pool", async () => {
  const db = await setup();
  expect(await reservePool(db, route)).toBe(true);
  await releasePool(db, { ...route, workspaceId: "different" });
  await releasePool(db, { ...route, poolId: "different" });
  await releasePool(db, other);
  expect(await active(db)).toBe(1);
  await releasePool(db, route);
  await releasePool(db, route);
  expect(await reservePool(db, other)).toBe(true);
});

test("a terminal run event releases only matching installation, repository, run and attempt", async () => {
  const db = await setup();
  await db.update(pool).set({ slots: 3, reportedSlots: 3 });
  for (const pick of [route, other, { ...route, routeId: "retry", runAttempt: 2 }])
    expect(await reservePool(db, pick)).toBe(true);
  for (const change of [
    { installationId: 2 },
    { repositoryId: 2 },
    { runId: 2 },
    { runAttempt: 3 },
  ])
    await releasePoolRun(db, { ...route, ...change });
  expect(await active(db)).toBe(3);
  await releasePoolRun(db, route);
  await releasePoolRun(db, route);
  expect(await db.select({ id: hold.routeId }).from(hold)).toEqual([{ id: "retry" }]);
});

test("before the migration a pick falls through and releases are harmless", async () => {
  const db = createDb((await createTestEnv({ before: "20270121000000_runner_pool.sql" })).DB);
  expect(await reservePool(db, route)).toBe(false);
  await releasePool(db, route);
  await releasePoolRun(db, route);
});

test("a linked hold survives simultaneous retries without extending its deadline or using SQL", async () => {
  const env = await createTestEnv();
  const db = await setup(env.DB);
  const generation = crypto.randomUUID();
  // Even a stray ready report in SQL cannot grant a slot to a linked pool.
  await db.update(pool).set({ linkGeneration: generation });
  expect(await reservePool(db, route)).toBe(false);
  installTestLink(env);
  const links = env.RUNNER_POOL_LINK;
  const link = links.getByName(route.poolId);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const report = () =>
    link.report(route.poolId, generation, {
      status: "ready",
      observedAt: stamp(Date.now()),
      capacity: { slots: 2, assigned: 0, running: 0 },
    });
  try {
    expect(await report()).toBe("ok");
    const reserve = () => link.reserve(generation, route);
    expect(await Promise.all([reserve(), reserve()])).toEqual([true, true]);
    expect(await active(db)).toBe(0);
    clock.mockReturnValue(now + 10_000);
    expect(await reserve()).toBe(true);
    expect(await link.reserve(generation, { ...route, runAttempt: 2 })).toBe(false);
    expect(await link.reserve(generation, { ...route, runId: 2 })).toBe(false);
    await releasePool(db, { ...route, workspaceId: "elsewhere" }, links);
    clock.mockReturnValue(now + HOLD_MS - 1);
    expect(await report()).toBe("ok");
    expect(await link.reserve(generation, other)).toBe(false);
    clock.mockReturnValue(now + HOLD_MS);
    expect(await link.reserve(generation, other)).toBe(true);
    await releasePool(db, route, links);
    expect((await link.status(generation)).held).toBe(1);
    await releasePool(db, other, links);
    expect((await link.status(generation)).held).toBe(0);
  } finally {
    clock.mockRestore();
  }
});
