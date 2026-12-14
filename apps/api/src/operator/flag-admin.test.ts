import { beforeAll, describe, expect, test } from "vitest";
import { FLAG_KEYS } from "@relayrunner/api-types";
import { createDb, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import {
  applyTarget,
  type Flag,
  listFlags,
  newFlag,
  planFlagChange,
  type Rule,
  withoutTarget,
  writeFlag,
} from "./flag-admin.ts";

const operators: Rule = {
  priority: 1,
  conditions: [{ attribute: "role", operator: "equals", value: "operator" }],
  serve_variation: "on",
};
const flag = (rules: Rule[] = [operators], defaultVariation = "off"): Flag => ({
  ...newFlag("beta"),
  default_variation: defaultVariation,
  rules,
});

describe("rules", () => {
  test("a workspace turned on gets its own rule first", () => {
    const next = applyTarget(flag(), { workspaceId: "w1" }, true);
    expect(next.rules).toEqual([
      {
        priority: 1,
        conditions: [{ attribute: "workspaceId", operator: "equals", value: "w1" }],
        serve_variation: "on",
      },
      { ...operators, priority: 2 },
    ]);
  });

  test("turning it off again drops the rule, and a slug rule written by hand", () => {
    const bySlug: Rule = {
      priority: 2,
      conditions: [{ attribute: "workspaceSlug", operator: "equals", value: "acme" }],
      serve_variation: "on",
    };
    const on = applyTarget(flag([operators, bySlug]), { workspaceId: "w1" }, true, "acme");
    const off = applyTarget(on, { workspaceId: "w1" }, false, "acme");
    expect(off.rules).toEqual([operators]);
  });

  test("off for one workspace when the flag is on for everyone adds an off rule", () => {
    const next = applyTarget(flag([], "on"), { workspaceId: "w1" }, false);
    expect(next.rules[0].serve_variation).toBe("off");
  });

  test("an in list keeps its other values; rollouts and compound rules are left alone", () => {
    const list: Rule = {
      priority: 1,
      conditions: [{ attribute: "userId", operator: "in", value: ["u1", "u2"] }],
      serve_variation: "on",
    };
    const rollout: Rule = { ...list, priority: 2, rollout: { percentage: 50 } };
    expect(withoutTarget([list, rollout], { userId: ["u1"] })).toEqual([
      { ...list, conditions: [{ attribute: "userId", operator: "in", value: ["u2"] }] },
      rollout,
    ]);
  });

  test("everyone changes the default and keeps the rules", () => {
    const next = applyTarget(flag(), { everyone: true }, true);
    expect(next.default_variation).toBe("on");
    expect(next.rules).toEqual([operators]);
  });
});

// A stand-in for Flagship's REST API, holding flags in memory.
function fakeFlagship(flags: Flag[]) {
  const store = new Map(flags.map((f) => [f.key, f]));
  const writes: { method: string; body: Flag }[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    const key = decodeURIComponent(/\/flags\/?([^/]*)$/.exec(new URL(url).pathname)?.[1] ?? "");
    const method = init?.method ?? "GET";
    const ok = (result: unknown, extra = {}) =>
      Response.json({ success: true, errors: [], messages: [], result, ...extra });
    if (method === "GET" && !key) return ok([...store.values()], { result_info: { cursor: null } });
    if (method === "GET")
      return store.has(key) ? ok(store.get(key)) : new Response("", { status: 404 });
    const body = JSON.parse(String(init?.body)) as Flag;
    writes.push({ method, body });
    store.set(body.key, { ...body, type: "boolean" });
    return ok(body);
  }) as typeof fetch;
  return { fetcher, store, writes };
}

describe("set_flag and list_flags", () => {
  let env: Env;
  let db: Db;
  let workspaceId: string;

  beforeAll(async () => {
    env = await testing.createTestEnv({ env: { FLAGSHIP_API_TOKEN: "test-token" } });
    db = createDb(env.DB);
    const signedIn = await testing.signIn(env);
    workspaceId = (await testing.createWorkspace(env, signedIn.cookie, "Acme", "acme-flags"))
      .workspace.id;
  });

  test("previews in words and writes the whole flag", async () => {
    const api = fakeFlagship([flag()]);
    const plan = await planFlagChange(env, db, { key: "beta", on: true, workspaceId }, api.fetcher);
    expect(plan.preview).toContain("Turn beta on for the Acme workspace");
    expect(plan.preview).toContain(
      `It becomes: on for workspace Acme (${workspaceId}); on for operators; off for everyone else`,
    );
    await writeFlag(env, plan, api.fetcher);
    expect(api.writes).toHaveLength(1);
    expect(api.writes[0].method).toBe("PUT");
    expect(api.writes[0].body.rules).toHaveLength(2);

    const listed = await listFlags(env, db, api.fetcher);
    expect(listed.flags[0]).toMatchObject({
      key: "beta",
      everyone: "off",
      rules: [`on for workspace Acme (${workspaceId})`, "on for operators"],
    });
  });

  test("refuses a change that changes nothing", async () => {
    const api = fakeFlagship([flag()]);
    await expect(
      planFlagChange(env, db, { key: "beta", on: true, operators: true }, api.fetcher),
    ).rejects.toThrow(/already on for operators/);
  });

  test("creates a flag the code checks but Flagship doesn't have", async () => {
    const key = FLAG_KEYS[0];
    const api = fakeFlagship([]);
    const plan = await planFlagChange(env, db, { key, on: true, operators: true }, api.fetcher);
    expect(plan.create).toBe(true);
    await writeFlag(env, plan, api.fetcher);
    expect(api.writes[0].method).toBe("POST");
    expect(api.store.get(key)?.rules).toHaveLength(1);
  });

  test("refuses keys nobody knows, and answers not configured without the token", async () => {
    const api = fakeFlagship([]);
    await expect(
      planFlagChange(env, db, { key: "nope", on: true, everyone: true }, api.fetcher),
    ).rejects.toThrow(/no flag nope/);
    await expect(
      listFlags({ ...env, FLAGSHIP_API_TOKEN: undefined }, db, api.fetcher),
    ).rejects.toMatchObject({ code: "FLAGS_NOT_CONFIGURED" });
  });
});
