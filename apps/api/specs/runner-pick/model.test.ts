// Model-checks the shape backbone and the current walk. Mutations and the
// conflicting unhealthy-only reading must fail the property they name.
import { beforeAll, describe, expect, test } from "vitest";
import { checkSpec, formatTrace, readSpec } from "../lib/everystate.ts";

const pick = {
  RunnerPick: readSpec(import.meta.url, "RunnerPick.tla"),
  MCRunnerPick: readSpec(import.meta.url, "MCRunnerPick.tla"),
};
const walk = {
  RouterWalk: readSpec(import.meta.url, "../router-walk/RouterWalk.tla"),
};

beforeAll(async () => {
  const { initEverystate } = await import("../lib/everystate.ts");
  await initEverystate();
});

describe("runner pick shape model", () => {
  test("keeps every property in every state", async () => {
    const result = await checkSpec({
      root: "MCRunnerPick",
      modules: pick,
      config: readSpec(import.meta.url, "MCRunnerPick.cfg"),
    });
    expect(result.message ?? result.status, formatTrace(result)).toBe("ok");
    expect(result.distinct).toBe(2984);
  });

  test.each([
    ["mutations/LargestSize.cfg", "SmallestThatFits"],
    ["mutations/IgnoreCpus.cfg", "EnoughCpus"],
    ["mutations/IgnoreDown.cfg", "RealAndUp"],
  ])("%s breaks %s", async (config, property) => {
    const result = await checkSpec({
      root: "MCRunnerPick",
      modules: pick,
      config: readSpec(import.meta.url, config),
    });
    expect(result.status, formatTrace(result)).toBe("invariant");
    expect(result.name).toBe(property);
  });
});

describe("router walk model", () => {
  test("keeps every property in every state", async () => {
    const result = await checkSpec({
      root: "RouterWalk",
      modules: walk,
      config: readSpec(import.meta.url, "../router-walk/RouterWalk.cfg"),
    });
    expect(result.message ?? result.status, formatTrace(result)).toBe("ok");
    expect(result.distinct).toBeGreaterThan(1000);
  });

  test("a last resort that ignores limits breaks RespectsLimits", async () => {
    const result = await checkSpec({
      root: "RouterWalk",
      modules: walk,
      config: readSpec(import.meta.url, "../router-walk/BuggyFallback.cfg"),
    });
    expect(result.status, formatTrace(result)).toBe("invariant");
    expect(result.name).toBe("RespectsLimits");
  });

  test("failing when only an unhealthy provider remains breaks LastResortWhenUnhealthy", async () => {
    const result = await checkSpec({
      root: "RouterWalk",
      modules: walk,
      config: readSpec(import.meta.url, "../router-walk/FailWhenUnhealthyOnly.cfg"),
    });
    expect(result.status, formatTrace(result)).toBe("invariant");
    expect(result.name).toBe("LastResortWhenUnhealthy");
  });
});
