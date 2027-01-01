import { eq } from "drizzle-orm";
import { describe, expect, test, vi } from "vitest";
import { app } from "../../app.ts";
import { createDb, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { upsertRepositories } from "../../github/repositories.ts";
import { presentPool, savePoolStatus } from "../../runner-pools/store.ts";
import { installTestLink } from "../../runner-pools/test-link.ts";
import { newPoolToken } from "../../runner-pools/token.ts";
import { call, createTestEnv, createWorkspace, signIn } from "../../testing.ts";

const root = "/runner-pools";
const ready = { status: "ready", capacity: { slots: 6, assigned: 3, running: 2 } } as const;

async function register(env: Env, slug = "pool") {
  const user = await signIn(env);
  const { cookie } = await createWorkspace(env, user.cookie, slug, slug);
  const response = await call(env, root, cookie, { name: "Linux", slots: 5 });
  expect(response.status).toBe(201);
  const { id, token } = (await response.json()) as { id: string; token: string };
  return { cookie, id, token };
}

function put(env: Env, id: string, token: string, body: unknown) {
  return app.request(
    `/api${root}/${id}/status`,
    {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    env,
  );
}

async function linkedPool() {
  const env = await createTestEnv();
  const restart = installTestLink(env);
  const db = createDb(env.DB);
  const { cookie, workspace } = await createWorkspace(
    env,
    (await signIn(env)).cookie,
    "Acme",
    "acme",
  );
  const repo = { id: 501, fullName: "acme/api", private: true };
  await upsertRepositories(db, workspace.installationId, [repo], new Date());
  const routing = { repositoryId: repo.id, runnerGroupId: 71 };
  const pool = { name: "Builds", slots: 5, coordination: "link", routing };
  const response = await call(env, root, cookie, pool);
  expect(response.status).toBe(201);
  const { id, token, ...rest } = (await response.json()) as { id: string; token: string };
  const details = { ...pool, routing: { ...routing, label: `rr-scale-${id}` } };
  expect(rest).toEqual(details);
  async function list() {
    const view = await call(env, root, cookie);
    expect(view.status).toBe(200);
    return ((await view.json()) as { pools: unknown[] }).pools;
  }
  async function registration() {
    const [row] = await db.select().from(schema.runnerPool).where(eq(schema.runnerPool.id, id));
    const { linkGeneration, status, observedAt, sampledAt, reportedSlots, assigned, running } = row;
    if (!linkGeneration) throw new Error("Missing link generation");
    return { linkGeneration, status, observedAt, sampledAt, reportedSlots, assigned, running };
  }
  return { env, id, token, details, cookie, workspace, restart, list, registration };
}

describe("linked runner pools", () => {
  test("a replay survives a restart without extending freshness or mirroring reports in SQL", async () => {
    const { env, id, token, details, list, registration, restart } = await linkedPool();
    const now = Date.now();
    const stamp = (ms: number) => new Date(ms).toISOString().replace("Z", "000000Z");
    const body = { ...ready, observedAt: stamp(now), sampledAt: stamp(now - 30_000) };
    expect((await put(env, id, token, body)).status).toBe(204);
    restart();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 59_999);
    try {
      for (const conflict of [
        { ...body, observedAt: stamp(now - 1) },
        { observedAt: body.observedAt, status: "unavailable" },
      ]) {
        const result = await put(env, id, token, conflict);
        expect(result.status).toBe(409);
        expect(await result.json()).toMatchObject({
          error: { code: "RUNNER_POOL_STATUS_CONFLICT" },
        });
      }
      expect((await put(env, id, token, body)).status).toBe(204);
      expect(await list()).toEqual([
        {
          id,
          ...details,
          ...body,
          capacity: { ...ready.capacity, slots: 5 },
          held: 0,
          available: 2,
        },
      ]);
      clock.mockReturnValue(now + 60_000);
      expect((await put(env, id, token, body)).status).toBe(400);
      expect(await list()).toMatchObject([{ id, status: "unknown", capacity: null, available: 0 }]);
    } finally {
      clock.mockRestore();
    }
    expect(await registration()).toMatchObject({
      status: null,
      observedAt: null,
      sampledAt: null,
      reportedSlots: null,
      assigned: null,
      running: null,
    });
  });

  test("rotation revokes in-flight reports, preserves holds and requires a new report", async () => {
    const { env, id, token, details, cookie, workspace, list, registration } = await linkedPool();
    const body = { ...ready, observedAt: new Date().toISOString().replace("Z", "000000Z") };
    expect((await put(env, id, token, body)).status).toBe(204);
    const link = env.RUNNER_POOL_LINK.getByName(id);
    const { linkGeneration: original } = await registration();
    expect(
      await link.reserve(original, {
        workspaceId: workspace.id,
        installationId: workspace.installationId,
        poolId: id,
        repositoryId: details.routing.repositoryId,
        runnerGroupId: details.routing.runnerGroupId,
        routeId: "first",
        runId: 42,
        runAttempt: 1,
      }),
    ).toBe(true);
    // Rotate after token authentication and before the report reaches the link.
    let replacement = "";
    env.AUTH_LIMITER = {
      async limit() {
        const rotated = await call(env, `${root}/${id}/token`, cookie, {});
        expect(rotated.status).toBe(200);
        const { token: next, ...extra } = (await rotated.json()) as { token: string };
        expect(extra).toEqual({});
        replacement = next;
        return { success: true };
      },
    };
    const inFlight = await put(env, id, token, body);
    delete env.AUTH_LIMITER;
    expect(inFlight.status).toBe(401);
    expect(await inFlight.json()).toMatchObject({ error: { code: "INVALID_TOKEN" } });
    const { linkGeneration: current } = await registration();
    expect(original !== current).toBe(true);
    expect((await put(env, id, token, body)).status).toBe(401);
    expect(await link.report(id, original, body)).toBe("revoked");
    expect(await list()).toMatchObject([{ id, status: "unknown", held: 1, available: 0 }]);
    expect((await put(env, id, replacement, body)).status).toBe(204);
    expect(await list()).toMatchObject([{ id, status: "ready", held: 1, available: 1 }]);
    expect((await call(env, `${root}/${id}`, cookie, undefined, "DELETE")).status).toBe(204);
    expect(await list()).toEqual([]);
    expect((await put(env, id, replacement, body)).status).toBe(401);
    expect(await link.report(id, current, body)).toBe("revoked");
    expect(await link.status(current)).toEqual({ report: null, held: 0 });
  });

  test("linked and default pools keep their tokens and workspace access separate", async () => {
    const { env, id, token, list, registration } = await linkedPool();
    const other = await register(env, "other");
    const body = { ...ready, observedAt: new Date().toISOString() };
    const { linkGeneration } = await registration();
    const wrongLink = env.RUNNER_POOL_LINK.getByName(other.id);
    expect(await wrongLink.report(id, linkGeneration, body)).toBe("revoked");
    expect((await put(env, id, other.token, body)).status).toBe(404);
    expect((await put(env, other.id, token, body)).status).toBe(404);
    expect((await call(env, `${root}/${id}/token`, other.cookie, {})).status).toBe(404);
    expect((await call(env, `${root}/${id}`, other.cookie, undefined, "DELETE")).status).toBe(404);
    expect((await put(env, other.id, other.token, body)).status).toBe(204);
    const view = await call(env, root, other.cookie);
    const { pools } = (await view.json()) as { pools: unknown[] };
    expect(pools).toMatchObject([{ id: other.id, status: "ready" }]);
    expect(pools[0]).not.toHaveProperty("coordination");
    const pool = schema.runnerPool;
    const rows = await createDb(env.DB)
      .select({ generation: pool.linkGeneration, status: pool.status })
      .from(pool)
      .where(eq(pool.id, other.id));
    expect(rows).toEqual([{ generation: null, status: "ready" }]);
    expect(await list()).toMatchObject([{ id, status: "unknown" }]);
    expect((await put(env, id, token, body)).status).toBe(204);
  });
});

describe("connector status reports", () => {
  test("accepts idle, starting, unavailable and unknown pool reports", async () => {
    const env = await createTestEnv();
    const { id, token } = await register(env);
    const start = Date.now() - 1000;
    const reports = [
      { status: "ready", capacity: { slots: 6, assigned: 0, running: 0 } },
      { status: "ready", capacity: { slots: 6, assigned: 3, running: 0 } },
      { status: "unavailable" },
      { status: "unknown" },
    ];
    for (const [index, report] of reports.entries()) {
      const result = await put(env, id, token, {
        ...report,
        observedAt: new Date(start + index),
        sampledAt: report.capacity && new Date(start + index - 8000),
      });
      expect(result.status).toBe(204);
    }
  });

  test("honors the workspace ceiling, including zero workers, and expires a replay", async () => {
    const env = await createTestEnv();
    const { id, token, cookie } = await register(env);
    const now = Date.now();
    const sampledAt = new Date(now - 30_000).toISOString();
    const body = { ...ready, observedAt: new Date(now).toISOString(), sampledAt };
    const response = await put(env, id, token, body);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect((await put(env, id, token, body)).status).toBe(204);
    const view = await call(env, root, cookie);
    expect(await view.json()).toMatchObject({
      pools: [
        { id, status: "ready", capacity: { slots: 5, assigned: 3, running: 2 }, available: 2 },
      ],
    });
    const [row] = await createDb(env.DB).select().from(schema.runnerPool);
    expect(presentPool(row, now + 59_999).available).toBe(2);
    expect(presentPool(row, now + 60_000)).toMatchObject({
      status: "unknown",
      capacity: null,
      available: 0,
    });

    for (const [index, status] of ["unavailable", "ready", "unknown"].entries()) {
      const report = {
        observedAt: new Date(now + index + 1).toISOString(),
        status,
        ...(status === "ready" && { capacity: { slots: 4, assigned: 0, running: 0 } }),
      };
      expect((await put(env, id, token, report)).status).toBe(204);
      const list = await call(env, root, cookie);
      expect(await list.json()).toMatchObject({
        pools: [
          { status, available: status === "ready" ? 4 : 0, capacity: report.capacity ?? null },
        ],
      });
    }
  });

  test("orders concurrent reports within a millisecond and rejects conflicting replays", async () => {
    const env = await createTestEnv();
    const { id, token } = await register(env);
    const instant = new Date(Date.now() - 1000).toISOString().slice(0, -1);
    const oldest = { ...ready, observedAt: instant + "000001Z" };
    const latest = { status: "unavailable", observedAt: instant + "000002Z" };
    const [a, b] = await Promise.all([put(env, id, token, latest), put(env, id, token, oldest)]);
    expect(a.status).toBe(204);
    expect([204, 409]).toContain(b.status);
    expect((await put(env, id, token, oldest)).status).toBe(409);
    expect((await put(env, id, token, { ...ready, observedAt: latest.observedAt })).status).toBe(
      409,
    );
    expect((await put(env, id, token, latest)).status).toBe(204);
    const [row] = await createDb(env.DB).select().from(schema.runnerPool);
    expect(presentPool(row, Date.now())).toMatchObject({ ...latest, available: 0, capacity: null });
  });

  test("only the matching pool token can write, including during rotation", async () => {
    const env = await createTestEnv();
    const a = await register(env, "first");
    const b = await register(env, "second");
    const body = { ...ready, observedAt: new Date().toISOString() };
    const path = `/api${root}/${a.id}/status`;
    expect((await put(env, a.id, b.token, body)).status).toBe(404);
    expect((await put(env, a.id, (await newPoolToken()).token, body)).status).toBe(401);
    expect((await call(env, root + "/" + a.id + "/status", a.cookie, body, "PUT")).status).toBe(
      401,
    );
    expect((await app.request(path, {}, env)).status).toBe(405);
    const db = createDb(env.DB);
    const [row] = await db.select().from(schema.runnerPool).where(eq(schema.runnerPool.id, a.id));
    const rotated = await call(env, root + "/" + a.id + "/token", a.cookie, {});
    expect(rotated.status).toBe(200);
    await expect(savePoolStatus(db, a.id, row.tokenHash, body)).rejects.toMatchObject({
      code: "INVALID_TOKEN",
    });
    expect((await put(env, a.id, a.token, body)).status).toBe(401);
    const rows = await db.select({ status: schema.runnerPool.status }).from(schema.runnerPool);
    expect(rows.every((pool) => pool.status === null)).toBe(true);
  });

  test("limits writes per authenticated pool without charging other pools", async () => {
    const env = await createTestEnv();
    const a = await register(env, "limited");
    const b = await register(env, "other");
    const keys = new Set<string>();
    env.AUTH_LIMITER = {
      async limit({ key }) {
        const success = !keys.has(key);
        keys.add(key);
        return { success };
      },
    };
    const body = { ...ready, observedAt: new Date().toISOString() };
    expect((await put(env, a.id, b.token, body)).status).toBe(404);
    expect(keys.size).toBe(0);
    expect((await put(env, a.id, a.token, body)).status).toBe(204);
    const limited = await put(env, a.id, a.token, body);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await put(env, b.id, b.token, body)).status).toBe(204);
  });

  test("rejects malformed and over-limit reports without disturbing the last status", async () => {
    const env = await createTestEnv();
    const { id, token } = await register(env);
    const body = { ...ready, observedAt: new Date().toISOString() };
    expect((await put(env, id, token, body)).status).toBe(204);
    for (const [type, input, code] of [
      ["text/plain", JSON.stringify(body), 415],
      ["application/json", " ".repeat(4097), 413],
      ["application/json", JSON.stringify({ ...body, workspaceId: "another" }), 400],
      ["application/json", JSON.stringify({ ...body, status: "unknown" }), 400],
    ] as const) {
      const result = await app.request(
        `/api${root}/${id}/status`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": type },
          body: input,
        },
        env,
      );
      expect(result.status).toBe(code);
    }
    expect((await put(env, id, token, body)).status).toBe(204);
  });

  test("fails closed before the migration", async () => {
    const env = await createTestEnv({ before: "20270121000000_runner_pool.sql" });
    const response = await put(env, "test", (await newPoolToken()).token, {});
    expect(response.status).toBe(503);
  });
});
