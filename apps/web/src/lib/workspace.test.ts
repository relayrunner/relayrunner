import { afterEach, expect, test, vi } from "vitest";
import { takeDashboard } from "./workspace";

afterEach(() => vi.unstubAllGlobals());

const current = { workspace: { id: "w1" }, role: "owner" };
const dashboard = { userId: "u1", flags: { beta: true } };

function preload(body: unknown) {
  const marker = {
    removeAttribute: () => {
      link = null;
    },
  };
  let link: typeof marker | null = marker;
  vi.stubGlobal("document", { getElementById: () => link });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body)));
}

test("the initial workspace and flags are consumed only once", async () => {
  preload({ ...current, dashboard });
  expect(await takeDashboard("u1", "w1")).toEqual({ current, flags: dashboard.flags });
  expect(takeDashboard("u1", "w1")).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("ignore a preload for a different user, workspace or an older API", async () => {
  preload({ ...current, dashboard });
  expect(await takeDashboard("u2", "w1")).toBeNull();
  preload({ ...current, dashboard });
  expect(await takeDashboard("u1", "w2")).toBeNull();
  preload(current);
  expect(await takeDashboard("u1", "w1")).toBeNull();
});
