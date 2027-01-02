// Property tests for takeHold: generated holds, slots and running counts.
import { describe, expect, test } from "vitest";
import { takeHold, type MachineHold, ROUTE_HOLD_MS } from "../../src/routing/routing.ts";
import { checkProperty, pick, type Rng } from "../lib/shrink.ts";

const SEED = 20270102;

interface HoldWorld {
  slots: number;
  running: number;
  now: number;
  holds: MachineHold[];
  routeId: string;
}

function generate(rand: Rng): HoldWorld {
  const slots = 1 + Math.floor(rand() * 3);
  const count = Math.floor(rand() * 4);
  return {
    slots,
    running: Math.floor(rand() * (slots + 1)),
    now: 5_000,
    routeId: pick(rand, ["r1", "r2", "r3"]),
    holds: Array.from({ length: count }, (_, i) => ({
      routeId: `h${i}`,
      workspaceId: "w1",
      until: rand() < 0.3 ? 4_000 : 9_000,
    })),
  };
}

function live(world: HoldWorld) {
  return world.holds.filter((hold) => world.now < hold.until);
}

function checkHolds(world: HoldWorld): string | null {
  const got = takeHold(
    world.holds,
    { routeId: world.routeId, workspaceId: "w2" },
    world,
    world.now,
  );
  const current = live(world);
  const renews = current.some((hold) => hold.routeId === world.routeId);
  const full = current.length + world.running >= world.slots;
  if (!renews && full) return got === null ? null : "granted a hold on a full machine";
  if (got === null) return "refused a hold the spec grants";
  if (got.until !== world.now + ROUTE_HOLD_MS) return "hold until is not ROUTE_HOLD_MS from now";
  return null;
}

function shrinkHolds(world: HoldWorld): HoldWorld[] {
  const out: HoldWorld[] = [];
  if (world.holds.length) out.push({ ...world, holds: world.holds.slice(0, -1) });
  if (world.slots > 1) out.push({ ...world, slots: world.slots - 1 });
  if (world.running > 0) out.push({ ...world, running: world.running - 1 });
  return out;
}

describe("machine slot properties", () => {
  test("takeHold matches the spec on generated holds", async () => {
    await checkProperty({
      seed: SEED,
      runs: 80,
      generate,
      check: checkHolds,
      shrink: shrinkHolds,
    });
  });

  test("a hold that ignores running jobs fails with a shrunk counterexample", async () => {
    const broken = (world: HoldWorld) => {
      const current = live(world);
      const renews = current.some((hold) => hold.routeId === world.routeId);
      // Deliberate mismatch: ignore jobs the machine is already running.
      const granted = renews || current.length < world.slots;
      const specGrant = (() => {
        const full = current.length + world.running >= world.slots;
        return renews || !full;
      })();
      return granted === specGrant ? null : "broken takeHold ignores running jobs";
    };
    await expect(
      checkProperty({
        seed: SEED,
        runs: 40,
        generate,
        check: broken,
        shrink: shrinkHolds,
      }),
    ).rejects.toThrow(/shrunk:/);
  });
});
