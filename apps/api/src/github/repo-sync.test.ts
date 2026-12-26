import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createDb, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { reposStale, STALE_MS, syncRepositories, trySyncRepositories } from "./repo-sync.ts";
import { upsertRepositories } from "./repositories.ts";

vi.mock("./github-app.ts", async (original) => ({
  ...(await original<typeof import("./github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));

let env: Env;
let db: Db;
const NOW = Date.parse("2026-12-04T12:00:00Z");

beforeEach(async () => {
  env = await testing.createTestEnv();
  db = createDb(env.DB);
  for (const statement of [
    "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (8, 11, 'octo', 'User', ?1, ?1)",
    // From the install event: no push time. `octo/gone` isn't on GitHub's list any more.
    "insert into github_repository (id, installation_id, full_name, private, github_state_at, created_at, updated_at) values (1, 8, 'octo/app', 1, ?1, ?1, ?1)",
    "insert into github_repository (id, installation_id, full_name, private, github_state_at, created_at, updated_at) values (2, 8, 'octo/gone', 1, ?1, ?1, ?1)",
  ])
    await env.DB.prepare(statement)
      .bind(NOW - 60_000)
      .run();
});

afterEach(() => vi.unstubAllGlobals());

function listing(repos: unknown[]) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/installation/repositories"))
        return Response.json({ total_count: repos.length, repositories: repos });
      return new Response("not found", { status: 404 });
    }),
  );
  return calls;
}

const rows = async () =>
  (
    await env.DB.prepare(
      "select id, full_name, pushed_at, archived, fork, removed_at is not null as removed from github_repository order by id",
    ).all()
  ).results;

test("stores each repo's last push, archived and fork, and marks repos GitHub no longer lists", async () => {
  const calls = listing([
    {
      id: 1,
      full_name: "octo/app",
      private: true,
      pushed_at: "2026-12-03T09:00:00Z",
      archived: false,
      fork: false,
    },
    { id: 3, full_name: "octo/fork", private: false, pushed_at: null, archived: true, fork: true },
  ]);
  expect(await reposStale(db, 8, NOW)).toBe(true);
  expect(await syncRepositories(env, db, 8, NOW)).toBe(2);
  expect(calls).toHaveLength(1);
  expect(await rows()).toEqual([
    {
      id: 1,
      full_name: "octo/app",
      pushed_at: Date.parse("2026-12-03T09:00:00Z"),
      archived: 0,
      fork: 0,
      removed: 0,
    },
    { id: 2, full_name: "octo/gone", pushed_at: null, archived: null, fork: null, removed: 1 },
    { id: 3, full_name: "octo/fork", pushed_at: null, archived: 1, fork: 1, removed: 0 },
  ]);
  expect(await reposStale(db, 8, NOW + STALE_MS - 1)).toBe(false);
  expect(await reposStale(db, 8, NOW + STALE_MS + 1)).toBe(true);
});

test("a later install event keeps the push time it doesn't carry", async () => {
  listing([{ id: 1, full_name: "octo/app", private: true, pushed_at: "2026-12-03T09:00:00Z" }]);
  await syncRepositories(env, db, 8, NOW);
  await upsertRepositories(
    db,
    8,
    [{ id: 1, fullName: "octo/app-renamed", private: true }],
    new Date(NOW + 1000),
  );
  const [app] = await rows();
  expect(app).toMatchObject({
    full_name: "octo/app-renamed",
    pushed_at: Date.parse("2026-12-03T09:00:00Z"),
  });
});

test("a repo a webhook added after the read started isn't marked removed", async () => {
  listing([]);
  await upsertRepositories(
    db,
    8,
    [{ id: 4, fullName: "octo/new", private: true }],
    new Date(NOW + 5),
  );
  await syncRepositories(env, db, 8, NOW);
  const removed = (await rows()).filter((row) => row.removed).map((row) => row.full_name);
  expect(removed).toEqual(["octo/app", "octo/gone"]);
});

test("a GitHub failure is logged, and the stored repos stay as they were", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("boom", { status: 500 })),
  );
  expect(await trySyncRepositories(env, db, 8, NOW)).toBeNull();
  expect((await rows()).every((row) => !row.removed)).toBe(true);
  expect(await reposStale(db, 8, NOW)).toBe(true);
});
