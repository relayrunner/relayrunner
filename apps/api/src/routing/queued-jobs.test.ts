import { describe, expect, test } from "vitest";
import { claimedByQueued, type IdleAdded } from "./queued-jobs.ts";

const runner = (id: string, labels: string[], more: Partial<IdleAdded> = {}): IdleAdded => ({
  machine: { id, name: id, online: true, state: "idle", labels },
  repositoryId: null,
  ...more,
});
const anyone = () => true;

describe("claimedByQueued", () => {
  test("a queued job takes one idle runner with all its labels, whatever their case", () => {
    const idle = [runner("a", ["self-hosted", "check"]), runner("b", ["self-hosted", "check"])];
    const claimed = claimedByQueued(idle, [{ repositoryId: 1, labels: ["Check"] }], anyone);
    expect(claimed).toEqual(new Set(["a"]));
  });

  test("a runner without every label stays free", () => {
    const idle = [runner("a", ["self-hosted", "linux"])];
    expect(claimedByQueued(idle, [{ repositoryId: 1, labels: ["check"] }], anyone).size).toBe(0);
  });

  test("of the runners a queued job could take, it gets one the routed job can't use first", () => {
    const idle = [runner("gpu", ["self-hosted", "gpu"]), runner("plain", ["self-hosted"])];
    const claimed = claimedByQueued(
      idle,
      [{ repositoryId: 1, labels: ["self-hosted"] }],
      (machine) => machine.labels.includes("gpu"),
    );
    expect(claimed).toEqual(new Set(["plain"]));
  });

  test("a repo runner only counts its own repo's jobs, and a selected group only its repos", () => {
    const idle = [
      runner("repo", ["self-hosted"], { repositoryId: 2 }),
      runner("org", ["self-hosted"], {
        access: {
          groupId: 1,
          groupName: "g",
          visibility: "selected",
          restrictedToWorkflows: false,
          allowsPublicRepositories: false,
          repositoryIds: [3],
        },
      }),
    ];
    expect(claimedByQueued(idle, [{ repositoryId: 1, labels: ["self-hosted"] }], anyone).size).toBe(
      0,
    );
    expect(claimedByQueued(idle, [{ repositoryId: 3, labels: ["self-hosted"] }], anyone)).toEqual(
      new Set(["org"]),
    );
  });
});
