import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
  DEFAULT_RUNNER_ORDER,
  isAutoRelay,
  noSizeText,
  orderMachineRunners,
  preferFirst,
  readRunnerOrder,
  rejectUnsupportedStepFields,
  relayInputs,
  resolveAutoInputs,
  type RunnerOrder,
  runnerOrderSchema,
  withProviderAfterGitHub,
} from "./index.ts";

describe("runnerOrderSchema", () => {
  test("accepts the providers in any order, or one alone", () => {
    for (const steps of [
      [{ key: "blacksmith" }, { key: "machine" }, { key: "github" }],
      [{ key: "machine" }, { key: "blacksmith" }],
      [{ key: "blacksmith" }],
      [{ key: "machine" }, { key: "github" }],
      [{ key: "github" }, { key: "machine" }],
      [{ key: "github" }],
      [{ key: "machine" }],
    ]) {
      expect(runnerOrderSchema.safeParse({ steps }).success).toBe(true);
    }
  });

  test("rejects an empty order", () => {
    const result = runnerOrderSchema.safeParse({ steps: [] });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe("Add at least one provider.");
  });

  test("a step can be turned off, as long as one stays on", () => {
    const off = { steps: [{ key: "machine", skipped: true }, { key: "github" }] };
    expect(runnerOrderSchema.parse(off)).toEqual(off);
    const allOff = runnerOrderSchema.safeParse({ steps: [{ key: "github", skipped: true }] });
    expect(allOff.error?.issues[0]?.message).toBe("Keep at least one step turned on.");
  });

  test("rejects Self-hosted listed twice", () => {
    const result = runnerOrderSchema.safeParse({
      steps: [{ key: "machine" }, { key: "github" }, { key: "machine" }],
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]).toMatchObject({
      path: ["steps", 2, "key"],
      message: "Self-hosted is already in the order.",
    });
  });

  test("personal and shared runners may be separate steps, each once", () => {
    const split = {
      steps: [
        { key: "machine", runners: "personal" },
        { key: "github" },
        { key: "machine", runners: "shared" },
      ],
    };
    expect(runnerOrderSchema.parse(split)).toEqual(split);
    const overlap = runnerOrderSchema.safeParse({
      steps: [{ key: "machine" }, { key: "machine", runners: "shared" }],
    });
    expect(overlap.error?.issues[0]?.message).toBe("Shared runners are already in the order.");
  });

  test("orderMachineRunners says which one kind of machine the order takes", () => {
    expect(orderMachineRunners({ steps: [{ key: "machine" }] })).toBeUndefined();
    expect(orderMachineRunners({ steps: [{ key: "machine", runners: "shared" }] })).toBe("shared");
    expect(
      orderMachineRunners({
        steps: [
          { key: "machine", runners: "shared", skipped: true },
          { key: "machine", runners: "personal" },
        ],
      }),
    ).toBe("personal");
    expect(
      orderMachineRunners({
        steps: [
          { key: "machine", runners: "shared" },
          { key: "machine", runners: "personal" },
        ],
      }),
    ).toBeUndefined();
  });

  test("a hosted provider may come back any number of times, with any cap", () => {
    const steps = [
      { key: "blacksmith", limit: { percent: 50 } },
      { key: "github", limit: { percent: 80 } },
      { key: "blacksmith", limit: { percent: 90 } },
      { key: "github", spendLimit: { usd: 100 } },
      { key: "depot", spendLimit: { usd: 20 } },
      { key: "depot", spendLimit: { usd: 50 } },
      { key: "github" },
      { key: "github" },
    ];
    expect(runnerOrderSchema.parse({ steps })).toEqual({ steps });
  });

  test("GitHub-hosted takes a spend cap, from its own billing", () => {
    const steps = [{ key: "github", spendLimit: { usd: 100 } }];
    expect(runnerOrderSchema.parse({ steps })).toEqual({ steps });
  });

  test("a step takes a minutes limit or a spend limit, not both", () => {
    const steps = [{ key: "blacksmith", limit: { percent: 80 }, spendLimit: { usd: 50 } }];
    const result = runnerOrderSchema.safeParse({ steps });
    expect(result.error?.issues[0]?.message).toBe(
      "Pick a minutes limit or a spend limit, not both.",
    );
  });

  test("only GitHub-hosted and Blacksmith take a minutes limit", () => {
    const parsed = runnerOrderSchema.parse({ steps: [{ key: "depot", limit: { percent: 80 } }] });
    expect(parsed).toEqual({ steps: [{ key: "depot" }] });
  });

  test("an order sent to be saved can't carry what its provider doesn't take", () => {
    const input = z.unknown().superRefine(rejectUnsupportedStepFields).pipe(runnerOrderSchema);
    const issues = (steps: unknown[]) =>
      input.safeParse({ steps }).error?.issues.map(({ path, message }) => ({ path, message }));
    expect(issues([{ key: "depot", limit: { percent: 80 } }])).toEqual([
      { path: ["steps", 0, "limit"], message: "Depot doesn't take a minutes limit." },
    ]);
    expect(issues([{ key: "github" }, { key: "machine", spendLimit: { usd: 5 } }])).toEqual([
      { path: ["steps", 1, "spendLimit"], message: "Self-hosted doesn't take a spend limit." },
    ]);
    expect(issues([{ key: "github", runners: "personal" }])).toEqual([
      { path: ["steps", 0, "runners"], message: "Only Self-hosted steps take runners." },
    ]);
    expect(
      issues([
        { key: "machine", runners: "shared" },
        { key: "blacksmith", limit: { percent: 50 } },
        { key: "depot", spendLimit: { usd: 5 } },
      ]),
    ).toBeUndefined();
  });

  test("a limit is a whole percent from 1 to 100", () => {
    for (const percent of [0, 101, 80.5]) {
      const steps = [{ key: "github", limit: { percent } }];
      expect(runnerOrderSchema.safeParse({ steps }).success).toBe(false);
    }
    const steps = [{ key: "github", limit: { percent: 100 } }];
    expect(runnerOrderSchema.safeParse({ steps }).success).toBe(true);
  });

  test("rejects unknown keys and labels on steps", () => {
    expect(runnerOrderSchema.safeParse({ steps: [{ key: "buildkite" }] }).success).toBe(false);
    const labelled = runnerOrderSchema.parse({ steps: [{ key: "github", label: "macos" }] });
    expect(labelled).toEqual({ steps: [{ key: "github" }] });
  });
});

describe("readRunnerOrder", () => {
  test("a workspace without an order gets machine then github", () => {
    expect(readRunnerOrder(null)).toEqual(DEFAULT_RUNNER_ORDER);
    expect(DEFAULT_RUNNER_ORDER.steps.map((step) => step.key)).toEqual(["machine", "github"]);
  });

  test("a stored order reads back", () => {
    expect(readRunnerOrder('{"steps":[{"key":"github"}]}')).toEqual({ steps: [{ key: "github" }] });
  });

  test("an unreadable value falls back to the default", () => {
    expect(readRunnerOrder("not json")).toEqual(DEFAULT_RUNNER_ORDER);
    expect(readRunnerOrder('{"steps":[]}')).toEqual(DEFAULT_RUNNER_ORDER);
  });
});

describe("auto relays", () => {
  const label = (key: string) => (key === "github" ? null : `${key}-8`);

  test("a relay with no inputs hands every provider to the Router", () => {
    const inputs = relayInputs({});
    expect(isAutoRelay(inputs)).toBe(true);
    const resolved = resolveAutoInputs(inputs, label);
    expect(resolved.machine).toEqual(["self-hosted"]);
    expect(resolved.blacksmith).toEqual(["blacksmith-8"]);
    // GitHub has no runner that big here, so it stays auto and the Router skips it.
    expect(resolved.github).toEqual(["auto"]);
  });

  test("only the providers set to auto get a label", () => {
    const inputs = relayInputs({ blacksmith: ["Auto"], github: ["ubuntu-latest"] });
    expect(isAutoRelay(inputs)).toBe(true);
    const resolved = resolveAutoInputs(inputs, label);
    expect(resolved.blacksmith).toEqual(["blacksmith-8"]);
    expect(resolved.github).toEqual(["ubuntu-latest"]);
    expect(resolved.depot).toEqual([]);
    expect(resolved.machine).toEqual([]);
  });

  test("a relay that names its labels runs as written", () => {
    expect(isAutoRelay(relayInputs({ github: ["ubuntu-latest"] }))).toBe(false);
  });

  test("a shape makes a relay auto, every provider it doesn't name included", () => {
    const inputs = relayInputs({ github: ["my-org-linux-16core"] });
    const shape = { cpus: 8 };
    expect(isAutoRelay(inputs, shape)).toBe(true);
    const resolved = resolveAutoInputs(inputs, label, shape);
    expect(resolved.github).toEqual(["my-org-linux-16core"]);
    expect(resolved.blacksmith).toEqual(["blacksmith-8"]);
    expect(resolved.machine).toEqual(["self-hosted", "Linux"]);
  });

  test("a shape's OS and arch narrow the machines", () => {
    const resolved = resolveAutoInputs(relayInputs({}), label, { os: "macos", arch: "arm64" });
    expect(resolved.machine).toEqual(["self-hosted", "macOS", "ARM64"]);
  });

  test("a named machine keeps its labels and adds only the OS and arch the shape says", () => {
    const named = relayInputs({ machine: ["self-hosted", "gpu"] });
    expect(resolveAutoInputs(named, label, { cpus: 4 }).machine).toEqual(["self-hosted", "gpu"]);
    expect(resolveAutoInputs(named, label, { arch: "arm64" }).machine).toEqual([
      "self-hosted",
      "gpu",
      "ARM64",
    ]);
    const linux = relayInputs({ machine: ["self-hosted", "linux"] });
    expect(resolveAutoInputs(linux, label, { os: "linux" }).machine).toEqual([
      "self-hosted",
      "linux",
    ]);
  });

  test("no shape leaves a relay as it was", () => {
    expect(isAutoRelay(relayInputs({ github: ["ubuntu-latest"] }), {})).toBe(false);
    expect(resolveAutoInputs(relayInputs({}), label, {}).machine).toEqual(["self-hosted"]);
  });

  test("noSizeText names the platform when the relay set a shape", () => {
    expect(noSizeText("blacksmith", 8, "macos")).toBe(
      "Blacksmith has no macOS runner with 8 vCPU or more",
    );
    expect(noSizeText("ubicloud", undefined, "macos")).toBe("Ubicloud has no macOS runner");
    expect(noSizeText("github", 4)).toBe("GitHub-hosted has no runner with 4 vCPU or more");
  });

  test("preferFirst moves a provider to the top", () => {
    const order = {
      steps: [{ key: "machine" as const }, { key: "github" as const }, { key: "depot" as const }],
    };
    expect(preferFirst(order, "depot").steps.map((s) => s.key)).toEqual([
      "depot",
      "machine",
      "github",
    ]);
    expect(preferFirst(order, null)).toBe(order);
    expect(preferFirst(order, "machine")).toBe(order);
    expect(preferFirst(order, "namespace")).toBe(order);
  });

  test("preferFirst moves the first step that's on, not one turned off", () => {
    const order: RunnerOrder = {
      steps: [
        { key: "blacksmith", limit: { percent: 80 }, skipped: true },
        { key: "github" },
        { key: "blacksmith" },
      ],
    };
    expect(preferFirst(order, "blacksmith").steps).toEqual([
      { key: "blacksmith" },
      { key: "blacksmith", limit: { percent: 80 }, skipped: true },
      { key: "github" },
    ]);
  });

  test("preferFirst moves only a repeated provider's first step", () => {
    const order: RunnerOrder = {
      steps: [
        { key: "machine" },
        { key: "blacksmith", limit: { percent: 100 } },
        { key: "github" },
        { key: "blacksmith" },
      ],
    };
    expect(preferFirst(order, "blacksmith").steps).toEqual([
      { key: "blacksmith", limit: { percent: 100 } },
      { key: "machine" },
      { key: "github" },
      { key: "blacksmith" },
    ]);
  });
});

describe("withProviderAfterGitHub", () => {
  test("puts the provider after GitHub's free minutes, with GitHub as the catch-all", () => {
    expect(withProviderAfterGitHub(DEFAULT_RUNNER_ORDER, "boat")).toEqual({
      steps: [
        { key: "machine" },
        { key: "github", limit: { percent: 80 } },
        { key: "boat" },
        { key: "github" },
      ],
    });
  });

  test("keeps GitHub's own cap and an existing catch-all", () => {
    const order: RunnerOrder = {
      steps: [
        { key: "github", limit: { percent: 50 } },
        { key: "blacksmith", limit: { percent: 90 } },
        { key: "github" },
      ],
    };
    expect(withProviderAfterGitHub(order, "depot")?.steps).toEqual([
      { key: "github", limit: { percent: 50 } },
      { key: "depot" },
      { key: "blacksmith", limit: { percent: 90 } },
      { key: "github" },
    ]);
  });

  test("adds a catch-all when the only later GitHub step is capped", () => {
    const order: RunnerOrder = {
      steps: [{ key: "github", spendLimit: { usd: 50 } }],
    };
    expect(withProviderAfterGitHub(order, "boat")?.steps).toEqual([
      { key: "github", spendLimit: { usd: 50 } },
      { key: "boat" },
      { key: "github" },
    ]);
  });

  test("puts the provider last in an order without GitHub", () => {
    expect(withProviderAfterGitHub({ steps: [{ key: "machine" }] }, "boat")?.steps).toEqual([
      { key: "machine" },
      { key: "boat" },
    ]);
  });

  test("leaves an order that has the provider, or a provider that isn't hosted", () => {
    const order: RunnerOrder = { steps: [{ key: "boat" }, { key: "github" }] };
    expect(withProviderAfterGitHub(order, "boat")).toBeNull();
    expect(withProviderAfterGitHub(DEFAULT_RUNNER_ORDER, "machine")).toBeNull();
  });

  test("answers an order the schema takes", () => {
    const next = withProviderAfterGitHub(DEFAULT_RUNNER_ORDER, "groundbox");
    expect(runnerOrderSchema.safeParse(next).success).toBe(true);
  });
});
