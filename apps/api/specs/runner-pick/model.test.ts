// Model-checks RunnerPick.tla (runner-pick.md): MCRunnerPick.cfg must keep every property, and
// each mutation must break the property it names.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { beforeAll, describe, expect, test } from "vitest";

const everystate = (await import(
  createRequire(import.meta.url).resolve("everystate")
)) as typeof import("everystate");

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const modules = { RunnerPick: read("RunnerPick.tla"), MCRunnerPick: read("MCRunnerPick.tla") };
const check = (config: string) =>
  everystate.check({ root: "MCRunnerPick", modules, config: read(config) }).result;

beforeAll(async () => {
  await everystate.init();
});

describe("runner pick model", () => {
  test("keeps every property in every state", () => {
    const result = check("MCRunnerPick.cfg");
    expect(result.message ?? result.status).toBe("ok");
    expect(result.distinct).toBe(2984);
  });

  test.each([
    ["LargestSize.cfg", "SmallestThatFits"],
    ["IgnoreCpus.cfg", "EnoughCpus"],
    ["IgnoreDown.cfg", "RealAndUp"],
  ])("mutations/%s breaks %s", (config, property) => {
    const result = check(`mutations/${config}`);
    expect(result.status).toBe("invariant");
    expect(result.name).toBe(property);
  });
});
