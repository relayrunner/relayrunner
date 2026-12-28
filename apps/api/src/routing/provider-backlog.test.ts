import { describe, expect, test } from "vitest";
import { backlogOn, type QueuedOnProvider } from "./provider-backlog.ts";

const NOW = 1_000_000_000_000;
const waited = (label: string, ...minutes: number[]): QueuedOnProvider[] =>
  minutes.map((m) => ({ label, queuedAt: NOW - m * 60_000 }));

describe("backlogOn", () => {
  test("needs three jobs past the wait", () => {
    const two = waited("ubuntu-latest", 9, 11, 12);
    expect(backlogOn(two, "github", "ubuntu-latest", 10, NOW)).toBeNull();
    const three = [...two, ...waited("windows-latest", 10)];
    expect(backlogOn(three, "github", "ubuntu-latest", 10, NOW)).toEqual({ jobs: 3, minutes: 10 });
  });

  test("a job stops counting an hour past the wait, so a lost webhook can't block a step", () => {
    const old = waited("ubuntu-latest", 71, 80, 110);
    expect(backlogOn(old, "github", "ubuntu-latest", 10, NOW)).toBeNull();
    expect(
      backlogOn(waited("ubuntu-latest", 70, 69, 20), "github", "ubuntu-latest", 10, NOW),
    ).toEqual({ jobs: 3, minutes: 10 });
  });

  test("counts one provider's jobs, any size, and leaves out the others'", () => {
    const queued = [
      ...waited("depot-ubuntu-24.04", 20, 20),
      ...waited("Depot-ubuntu-24.04-8", 20),
      ...waited("ubuntu-latest", 20, 20),
    ];
    expect(backlogOn(queued, "depot", "depot-ubuntu-24.04", 10, NOW)?.jobs).toBe(3);
    expect(backlogOn(queued, "github", "ubuntu-latest", 10, NOW)).toBeNull();
  });

  test("keeps macOS apart from the rest", () => {
    const queued = waited("macos-latest", 20, 20, 20);
    expect(backlogOn(queued, "github", "ubuntu-latest", 10, NOW)).toBeNull();
    expect(backlogOn(queued, "github", "macos-15", 10, NOW)?.jobs).toBe(3);
    const xcode = waited("xcode-27", 20, 20, 20);
    expect(backlogOn(xcode, "github", "ubuntu-latest", 10, NOW)).toBeNull();
  });

  test("a larger GitHub runner's own name only counts its own jobs", () => {
    const queued = waited("big-linux", 20, 20, 20);
    expect(backlogOn(queued, "github", "big-linux", 10, NOW)?.jobs).toBe(3);
    expect(backlogOn(queued, "github", "ubuntu-latest", 10, NOW)).toBeNull();
    const standard = waited("ubuntu-latest", 20, 20, 20);
    expect(backlogOn(standard, "github", "big-linux", 10, NOW)).toBeNull();
  });
});
