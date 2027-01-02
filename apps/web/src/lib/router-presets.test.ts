import { runnerOrderSchema, routerNameOf } from "@relayrunner/runner-order";
import { expect, test } from "vitest";
import { ROUTER_PRESETS } from "./router-presets";

test.each(ROUTER_PRESETS)("$name can be saved under its own name", ({ name, steps, notes }) => {
  expect(routerNameOf(name)).toBe(name);
  expect(runnerOrderSchema.safeParse({ steps }).error).toBeUndefined();
  // A note for a runner that isn't in the order would never show.
  const keys: string[] = steps.map(({ key }) => key);
  expect(Object.keys(notes ?? {}).filter((key) => !keys.includes(key))).toEqual([]);
});

test("each preset has a name of its own", () => {
  expect(new Set(ROUTER_PRESETS.map(({ name }) => name)).size).toBe(ROUTER_PRESETS.length);
});
