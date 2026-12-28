import { describe, expect, test } from "vitest";
import { batchRunners, batchSize, legName, relayBatch } from "./relay-batch.ts";
import { jobContext } from "./routing.ts";

// A claimed job's contextData with the relay's `jobs` input, as the runner protocol encodes it.
const withJobs = (jobs: string) => ({
  github: {
    t: 2,
    d: [
      { k: "repository", v: "acme/app" },
      { k: "run_id", v: "7" },
    ],
  },
  inputs: { t: 2, d: [{ k: "jobs", v: jobs }] },
});

describe("relayBatch", () => {
  test("is null for a relay without `jobs`", () => {
    expect(relayBatch({ inputs: { t: 2, d: [{ k: "github", v: "ubuntu-latest" }] } })).toBeNull();
    expect(relayBatch(withJobs("  "))).toBeNull();
  });

  test("reads auto, inputs, lists of labels and matrix counts", () => {
    const batch = relayBatch(
      withJobs(
        [
          "test: auto",
          "lint:",
          "e2e: { os: linux, cpus: 8 }",
          "mac: { github: macos-latest, blacksmith: [blacksmith-6vcpu-macos-15] }",
          "shards: { github: ubuntu-latest, count: 3 }",
        ].join("\n"),
      ),
    );
    if (!batch || "error" in batch) throw new Error("expected entries");
    expect(batch.entries.map(({ name, count }) => [name, count])).toEqual([
      ["test", undefined],
      ["lint", undefined],
      ["e2e", undefined],
      ["mac", undefined],
      ["shards", 3],
    ]);
    expect(batchSize(batch.entries)).toBe(7);
    const [test, , e2e, mac] = batch.entries;
    expect(test!.inputs.size).toBe(0);
    // Each entry routes as a relay of its own with those inputs.
    const ctx = withJobs("x");
    expect(jobContext(ctx, e2e!.inputs)?.shape).toEqual({ os: "linux", cpus: 8 });
    expect(jobContext(ctx, mac!.inputs)).toMatchObject({
      github: ["macos-latest"],
      blacksmith: ["blacksmith-6vcpu-macos-15"],
      machine: [],
    });
    expect(jobContext(ctx, test!.inputs)).toMatchObject({ github: [], machine: [] });
  });

  test("an entry uses its relay's router config unless it names its own", () => {
    const ctx = {
      ...withJobs("x"),
      inputs: {
        t: 2,
        d: [
          { k: "jobs", v: "x" },
          { k: "router", v: " Lite " },
        ],
      },
    };
    const batch = relayBatch(withJobs("test: auto\nbig: { router: standard }"));
    if (!batch || "error" in batch) throw new Error("expected entries");
    const [test, big] = batch.entries;
    expect(jobContext(ctx, test!.inputs)?.router).toBe("Lite");
    expect(jobContext(ctx, big!.inputs)?.router).toBe("standard");
    expect(jobContext(withJobs("x"), test!.inputs)?.router).toBeUndefined();
  });

  test("says what's wrong with `jobs` it can't use", () => {
    const error = (jobs: string) => {
      const batch = relayBatch(withJobs(jobs));
      return batch && "error" in batch ? batch.error : null;
    };
    expect(error("test: [")).toMatch(/^`jobs` isn't valid YAML/);
    expect(error("- test")).toMatch(/should map each job's name/);
    expect(error("my job: auto")).toMatch(/should be a job id/);
    expect(error("test: fast")).toMatch(/should be `auto` or a map/);
    expect(error("test: { gpu: true }")).toMatch(/sets `gpu`, which isn't a relay input/);
    expect(error("test: { github: ubuntu-latest, count: 0 }")).toMatch(/whole number/);
    expect(error("test: { github: ubuntu-latest, count: 300 }")).toMatch(/at most 256/);
  });
});

describe("batchRunners", () => {
  test("puts each entry's runner under its name, and a list for an entry with count", () => {
    const entries = [
      { name: "test", inputs: new Map() },
      { name: "shards", inputs: new Map(), count: 2 },
      { name: "lint", inputs: new Map() },
    ];
    expect(JSON.parse(batchRunners(entries, ["a", "b", "c", "d"]))).toEqual({
      test: "a",
      shards: ["b", "c"],
      lint: "d",
    });
  });

  test("names matrix legs from 1", () => {
    expect(legName("test", undefined)).toBe("test");
    expect(legName("shards", 0)).toBe("shards (1)");
  });
});
