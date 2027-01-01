import { expect, test } from "vitest";
import { app } from "../../app.ts";
import { createDb, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { sha256Hex } from "../../sha256.ts";
import { call, createTestEnv, createWorkspace, joinWorkspace, signIn } from "../../testing.ts";
import { agentFlows } from "../../testing-agent.ts";

const path = "/runner-pools";
const pool = { name: "Linux", slots: 6 };

async function setup(before?: string) {
  const env = await createTestEnv({ before });
  const { cookie } = await signIn(env);
  return { env, ...(await createWorkspace(env, cookie, "Acme", "acme")) };
}

async function create(env: Env, cookie: string) {
  const response = await call(env, path, cookie, { ...pool, name: " Linux " });
  expect(response.status).toBe(201);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const { id, token, ...rest } = (await response.json()) as { id: string; token: string };
  expect(rest).toEqual(pool);
  expect(/^[a-f0-9-]{36}$/.test(id)).toBe(true);
  expect(/^rrp_[A-Za-z0-9_-]{43}$/.test(token)).toBe(true);
  return { id, token };
}

async function list(env: Env, cookie: string) {
  const response = await call(env, path, cookie);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return ((await response.json()) as { pools: unknown[] }).pools;
}

function report(env: Env, id: string, token: string) {
  const now = new Date().toISOString();
  return app.request(
    `/api${path}/${id}/status`,
    {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        observedAt: now,
        sampledAt: now,
        status: "ready",
        capacity: { slots: 9, assigned: 3, running: 1 },
      }),
    },
    env,
  );
}

test("owners and admins manage a pool without disclosing credentials on later reads", async () => {
  const { env, cookie, workspace } = await setup();
  const admin = await joinWorkspace(env, workspace.id, "admin");
  const { id, token } = await create(env, cookie);
  const [row] = await createDb(env.DB).select().from(schema.runnerPool);
  expect(row.tokenHash === (await sha256Hex(token))).toBe(true);
  expect(JSON.stringify(row).includes(token)).toBe(false);
  const unknown = {
    id,
    ...pool,
    status: "unknown",
    observedAt: null,
    sampledAt: null,
    capacity: null,
    held: 0,
    available: 0,
  };
  expect(await list(env, admin.cookie)).toEqual([unknown]);
  expect((await report(env, id, token)).status).toBe(204);
  expect(await list(env, cookie)).toEqual([
    {
      id,
      ...pool,
      status: "ready",
      observedAt: expect.any(String),
      sampledAt: expect.any(String),
      capacity: { slots: 6, assigned: 3, running: 1 },
      held: 0,
      available: 3,
    },
  ]);

  const rotated = await call(env, `${path}/${id}/token`, admin.cookie, {});
  expect(rotated.status).toBe(200);
  expect(rotated.headers.get("cache-control")).toBe("no-store");
  const { token: replacement, ...extra } = (await rotated.json()) as { token: string };
  expect(extra).toEqual({});
  expect(replacement !== token).toBe(true);
  expect(await list(env, cookie)).toEqual([unknown]);
  expect((await report(env, id, token)).status).toBe(401);
  expect((await report(env, id, replacement)).status).toBe(204);
  expect((await call(env, `${path}/${id}`, cookie, undefined, "DELETE")).status).toBe(204);
  expect(await list(env, admin.cookie)).toEqual([]);
  expect((await report(env, id, replacement)).status).toBe(401);
});

test("a routed pool gets its own label and only its active holds reduce available slots", async () => {
  const { env, cookie } = await setup();
  const other = await create(env, cookie);
  const routing = { repositoryId: 4_567_891_234, runnerGroupId: 14 };
  const response = await call(env, path, cookie, { ...pool, name: "Builds", routing });
  expect(response.status).toBe(201);
  const {
    id,
    token,
    routing: created,
  } = (await response.json()) as { id: string; token: string; routing: unknown };
  expect(created).toEqual({ ...routing, label: `rr-scale-${id}` });
  expect((await report(env, id, token)).status).toBe(204);
  const db = createDb(env.DB);
  const hold = { poolId: id, runId: 15, runAttempt: 1, expiresAt: new Date(Date.now() + 60_000) };
  await db.insert(schema.runnerPoolHold).values([
    { ...hold, routeId: "first" },
    { ...hold, routeId: "expired", expiresAt: new Date(0) },
  ]);
  expect(await list(env, cookie)).toMatchObject([
    { id, routing: created, held: 1, available: 2 },
    { id: other.id, held: 0 },
  ]);
  await db
    .insert(schema.runnerPoolHold)
    .values(["second", "third", "fourth"].map((routeId) => ({ ...hold, routeId })));
  expect((await list(env, cookie))[0]).toMatchObject({ id, held: 4, available: 0 });
});

test("routing requires both positive GitHub IDs and rejects caller-supplied labels", async () => {
  const { env, cookie } = await setup();
  const ids = { repositoryId: 7, runnerGroupId: 14 };
  const invalid = [0, -1, 1.2, "1", Number.MAX_SAFE_INTEGER + 1];
  for (const routing of [
    null,
    { repositoryId: 7 },
    { runnerGroupId: 14 },
    { ...ids, label: "self-hosted" },
    ...invalid.map((repositoryId) => ({ ...ids, repositoryId })),
    ...invalid.map((runnerGroupId) => ({ ...ids, runnerGroupId })),
  ]) {
    expect((await call(env, path, cookie, { ...pool, routing })).status).toBe(400);
  }
  expect(await list(env, cookie)).toEqual([]);
});

test("another workspace cannot see, rotate or delete a pool", async () => {
  const { env, cookie } = await setup();
  const { id, token } = await create(env, cookie);
  const other = await createWorkspace(env, (await signIn(env)).cookie, "Other", "other");
  expect(await list(env, other.cookie)).toEqual([]);
  expect((await call(env, `${path}/${id}/token`, other.cookie, {})).status).toBe(404);
  expect((await call(env, `${path}/${id}`, other.cookie, undefined, "DELETE")).status).toBe(404);
  expect((await report(env, id, token)).status).toBe(204);
});

test("management requires a signed-in owner or admin and excludes agent tokens", async () => {
  const { env, cookie, workspace } = await setup();
  const { id } = await create(env, cookie);
  const member = await joinWorkspace(env, workspace.id, "member");
  const { access_token } = await agentFlows(() => env).signInAgent(cookie);
  for (const [method, url] of [
    ["GET", path],
    ["POST", path],
    ["POST", `${path}/${id}/token`],
    ["DELETE", `${path}/${id}`],
  ]) {
    const body = method === "POST" ? pool : undefined;
    expect((await call(env, url, "", body, method)).status).toBe(401);
    expect((await call(env, url, member.cookie, body, method)).status).toBe(403);
    const denied = await app.request(
      `/api${url}`,
      { method, headers: { authorization: `Bearer ${access_token}` } },
      env,
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: "AGENT_NOT_ALLOWED" } });
  }
});

test("cookie-authenticated writes reject missing or foreign origins", async () => {
  const { env, cookie } = await setup();
  const { id, token } = await create(env, cookie);
  for (const origin of ["", "https://other.example.org"]) {
    for (const [method, url] of [
      ["POST", path],
      ["POST", `${path}/${id}/token`],
      ["DELETE", `${path}/${id}`],
    ]) {
      const response = await app.request(
        `/api${url}`,
        {
          method,
          headers: { cookie, "content-type": "application/json", ...(origin && { origin }) },
          ...(method === "POST" && { body: JSON.stringify(pool) }),
        },
        env,
      );
      expect(response.status).toBe(403);
    }
  }
  expect(await list(env, cookie)).toHaveLength(1);
  expect((await report(env, id, token)).status).toBe(204);
});

test("registration rejects invalid names, slot counts and coordination settings", async () => {
  const { env, cookie } = await setup();
  for (const body of [
    { ...pool, name: " " },
    { ...pool, name: "a".repeat(65) },
    { ...pool, workspaceId: "other" },
    { ...pool, coordination: "sql" },
    { ...pool, coordination: "link", linkGeneration: crypto.randomUUID() },
    ...[0, -1, 1.2, "1", 2_147_483_648].map((slots) => ({ ...pool, slots })),
  ]) {
    expect((await call(env, path, cookie, body)).status).toBe(400);
  }
  expect(await list(env, cookie)).toEqual([]);
});

test("management reports temporary unavailability before the pool table migration", async () => {
  const { env, cookie } = await setup("20270121000000_runner_pool.sql");
  const id = crypto.randomUUID();
  for (const response of [
    await call(env, path, cookie),
    await call(env, path, cookie, pool),
    await call(env, `${path}/${id}/token`, cookie, {}),
    await call(env, `${path}/${id}`, cookie, undefined, "DELETE"),
  ]) {
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "RUNNER_POOLS_UNAVAILABLE" } });
  }
});
