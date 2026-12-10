import type { RunnerStep } from "@relayrunner/runner-order";
import { RUNNER_KEYS } from "@relayrunner/runner-order";
import { describe, expect, test } from "vitest";
import type { AutoJob } from "./auto-jobs.ts";
import { checkDeadEnds, deadEndText, groupDeadEnds } from "./dead-ends.ts";

const now = Date.UTC(2026, 11, 9);
const ALL = [...RUNNER_KEYS];
const SIZED = RUNNER_KEYS.filter((key) => key !== "machine");

const job = (id: number, relay: AutoJob["relay"], fields: Partial<AutoJob> = {}): AutoJob => ({
  id,
  repositoryId: 1,
  repository: "acme/app",
  workflowPath: ".github/workflows/ci.yml",
  workflow: "CI",
  relayJob: `relay-${id}`,
  size: null,
  cpus: null,
  first: null,
  pinned: null,
  relay,
  deadEndLeft: false,
  updatedAt: null,
  lastSeenAt: now - 3_600_000,
  canEdit: true,
  ...fields,
});

const check = (steps: RunnerStep[], jobs: AutoJob[], isPrivate?: (repo: string) => boolean) =>
  checkDeadEnds(steps, jobs, { defaultSize: 2, now, ...(isPrivate && { isPrivate }) });

const order: RunnerStep[] = [{ key: "machine" }, { key: "github", limit: { percent: 80 } }];

describe("checkDeadEnds", () => {
  test("a job any non-machine step can take isn't a dead end, caps or not", () => {
    const result = check(order, [job(1, { keys: ALL, sized: SIZED, platform: "linux" })]);
    expect(result).toMatchObject({ open: [], left: [], checked: 1 });
  });

  test("a relay that only names machines is one, and says so", () => {
    const result = check(order, [job(1, { keys: ["machine"], sized: [], platform: "linux" })]);
    expect(result.open).toHaveLength(1);
    expect(result.open[0]).toMatchObject({ machineOnly: true, fix: null });
    expect(deadEndText(result.open[0]!)).toContain(
      "fails whenever none of your machines is online",
    );
  });

  test("a provider the relay names but the order leaves out or turns off has a fix", () => {
    const pinned = job(1, { keys: ["warpbuild"], sized: [], platform: "linux" });
    expect(check(order, [pinned]).open[0]!.fix).toEqual({ kind: "add", key: "warpbuild" });
    const off = check([...order, { key: "warpbuild", skipped: true }], [pinned]);
    expect(off.open[0]!.fix).toEqual({ kind: "turn_on", key: "warpbuild" });
    expect(deadEndText(off.open[0]!)).toBe(
      "Its relay only names WarpBuild. WarpBuild is turned off.",
    );
  });

  test("a shape no step in the order has is one, and the fix only names a provider that has it", () => {
    const big = job(1, { keys: ALL, sized: SIZED, platform: "linux" }, { cpus: 64 });
    const result = check([{ key: "github" }], [big]);
    expect(result.open).toHaveLength(1);
    expect(deadEndText(result.open[0]!)).toBe(
      "No runner in this order has a Linux x64 runner with 64 vCPU.",
    );
  });

  test("public repos skip machines, so a machine-only job there isn't counted as machine-only", () => {
    const result = check(
      order,
      [job(1, { keys: ["machine"], sized: [], platform: "linux" })],
      () => false,
    );
    expect(result.open[0]!.machineOnly).toBe(false);
  });

  test("left jobs, old jobs and rows without an ask are kept apart", () => {
    const machineOnly = { keys: ["machine" as const], sized: [], platform: "linux" as const };
    const result = check(order, [
      job(1, machineOnly, { deadEndLeft: true }),
      job(2, machineOnly, { lastSeenAt: now - 20 * 86_400_000 }),
      job(3, null),
    ]);
    expect(result).toMatchObject({ open: [], checked: 1 });
    expect(result.left.map((each) => each.job.id)).toEqual([1]);
  });

  test("an edit that removes the only step a job can use strands it", () => {
    const jobs = [job(1, { keys: ["github"], sized: [], platform: "linux" })];
    expect(check(order, jobs).open).toHaveLength(0);
    expect(check([{ key: "machine" }], jobs).open).toHaveLength(1);
  });
});

describe("groupDeadEnds", () => {
  test("jobs stuck for the same reason share one group and one fix", () => {
    const machine = { keys: ["machine" as const], sized: [], platform: "linux" as const };
    const warp = { keys: ["warpbuild" as const], sized: [], platform: "linux" as const };
    const intel = { keys: ALL, sized: SIZED, platform: "macos-intel" as const };
    const { open } = check(order, [
      job(1, machine),
      job(2, warp),
      job(3, machine),
      job(4, intel),
      job(5, warp),
    ]);
    const groups = groupDeadEnds(open);
    expect(groups.map((group) => [group.title, group.why, group.fix, group.items.length])).toEqual([
      [
        "2 jobs only run on your machines",
        "They fail whenever none of your machines is online.",
        null,
        2,
      ],
      [
        "2 jobs only use WarpBuild",
        "WarpBuild isn't in this order.",
        { kind: "add", key: "warpbuild" },
        2,
      ],
      [
        "1 job needs an Intel macOS runner",
        "No runner in this order has one, so only your machines can take it.",
        null,
        1,
      ],
    ]);
  });

  test("a job the Router sizes names the runner that would take it", () => {
    const { open } = check(
      [{ key: "machine" }, { key: "github", skipped: true }],
      [job(1, { keys: ALL, sized: SIZED, platform: "linux" })],
    );
    expect(groupDeadEnds(open)[0]).toMatchObject({
      title: "1 job fits no step in this order",
      fix: { kind: "turn_on", key: "github" },
      why: "GitHub-hosted is turned off here.",
    });
  });
});
