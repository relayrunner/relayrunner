import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { githubUsers } from "./github-users.ts";

let env: Env;
let asked: string[] = [];

beforeAll(async () => {
  env = await testing.createTestEnv();
});

beforeEach(() => {
  asked = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const id = /^https:\/\/api\.github\.com\/user\/(\d+)$/.exec(url)?.[1];
    if (!id) return realFetch(input, init);
    asked.push(id);
    return Promise.resolve(Response.json({ id: Number(id), login: `person-${id}` }));
  });
});

afterEach(() => vi.unstubAllGlobals());

test("gives each user's GitHub id, and their login once per hour", async () => {
  const db = createDb(env.DB);
  const person = await testing.signIn(env);
  const [account] = await db.query.account.findMany({
    where: (row, { eq }) => eq(row.userId, person.user.id),
  });
  const id = Number(account!.accountId);
  const now = Date.now();

  expect(
    await githubUsers(db, [person.user.id, "no-such-user"], async () => "gho_op", now),
  ).toEqual(new Map([[person.user.id, { id, login: `person-${id}` }]]));
  await githubUsers(db, [person.user.id], async () => "gho_op", now + 1000);
  expect(asked).toEqual([String(id)]);
});

test("without a token, gives the id alone", async () => {
  const db = createDb(env.DB);
  const person = await testing.signIn(env);
  const users = await githubUsers(db, [person.user.id], async () => null);
  expect(users.get(person.user.id)).toEqual({ id: expect.any(Number), login: null });
  expect(asked).toEqual([]);
});
