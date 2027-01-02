// Property tests for the waiting line helpers the Router uses.
import { describe, expect, test } from "vitest";
import {
  ROUTE_TTL_MS,
  waitingLine,
  waitsForMachine,
  type RouteDecision,
} from "../../src/routing/routing.ts";
import { checkProperty, pick, type Rng } from "../lib/shrink.ts";

const SEED = 20270102;

interface LineWorld {
  now: number;
  jobs: { id: string; queuedAt: number; repositoryId: number; runId: number }[];
}

function generateLine(rand: Rng): LineWorld {
  const now = 100_000;
  const count = Math.floor(rand() * 6);
  return {
    now,
    jobs: Array.from({ length: count }, (_, i) => ({
      id: `j${i}`,
      queuedAt: now - Math.floor(rand() * (ROUTE_TTL_MS + 5_000)),
      repositoryId: 1,
      runId: i + 1,
    })),
  };
}

function checkLine(world: LineWorld): string | null {
  const got = waitingLine(world.jobs, world.now);
  if (got.some((job) => world.now - job.queuedAt > ROUTE_TTL_MS))
    return "kept a job past ROUTE_TTL_MS";
  for (let i = 1; i < got.length; i++)
    if (got[i]!.queuedAt < got[i - 1]!.queuedAt) return "put a later job ahead of an earlier one";
  const live = world.jobs.filter((job) => world.now - job.queuedAt <= ROUTE_TTL_MS);
  if (got.length !== live.length) return "dropped a live job or kept an expired one";
  return null;
}

describe("waiting line properties", () => {
  test("waitingLine keeps live jobs oldest first", async () => {
    await checkProperty({
      seed: SEED,
      runs: 60,
      generate: generateLine,
      check: checkLine,
      shrink: (world) => (world.jobs.length ? [{ ...world, jobs: world.jobs.slice(0, -1) }] : []),
    });
  });

  test("waitsForMachine only when a failed pick skipped a full machine", async () => {
    await checkProperty({
      seed: SEED,
      runs: 40,
      generate: (rand) => ({
        runner: rand() < 0.5 ? null : "ubuntu-latest",
        full: rand() < 0.5,
      }),
      check: ({ runner, full }) => {
        const decision = (
          runner === null
            ? {
                runner: null,
                reason: "none",
                skipped: full ? [{ key: "machine", reason: "machine_full" }] : [],
                notInOrder: [],
              }
            : {
                runner,
                step: "github",
                skipped: full ? [{ key: "machine", reason: "machine_full" }] : [],
                notInOrder: [],
              }
        ) as RouteDecision;
        const waits = waitsForMachine(decision);
        const should = runner === null && full;
        return waits === should ? null : `waitsForMachine=${waits}, expected ${should}`;
      },
      shrink: (world) => [
        ...(world.full ? [{ ...world, full: false }] : []),
        ...(world.runner === null ? [{ ...world, runner: "ubuntu-latest" }] : []),
      ],
    });
  });

  test("a wait check that ignores machine_full fails with a shrunk counterexample", async () => {
    await expect(
      checkProperty({
        seed: SEED,
        runs: 20,
        generate: (rand) => ({ runner: null as string | null, full: pick(rand, [true, false]) }),
        check: ({ runner, full }) => {
          const decision = {
            runner: null,
            reason: "none",
            skipped: full ? [{ key: "machine", reason: "machine_full" }] : [],
            notInOrder: [],
          } as RouteDecision;
          // Broken rule: wait whenever the pick failed.
          if (runner === null && waitsForMachine(decision) !== true)
            return "broken wait rule disagrees with waitsForMachine";
          return waitsForMachine(decision) === (runner === null && full)
            ? null
            : "waitsForMachine drifted";
        },
        shrink: (world) => (world.full ? [{ ...world, full: false }] : []),
      }),
    ).rejects.toThrow(/shrunk:/);
  });
});
