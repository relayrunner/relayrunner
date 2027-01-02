// Property tests: generated walks against the real decideRoute, and generated
// shapes against labelForShape. Failures shrink and print the seed.
import { labelForShape } from "@relayrunner/providers";
import { describe, expect, test } from "vitest";
import { bool, checkProperty, pick, shuffle, type Rng } from "../lib/shrink.ts";
import {
  oracle,
  runWalk,
  shrinkWorld,
  WALK_KEYS,
  type GithubAns,
  type HostedAns,
  type MachineAns,
  type WalkKey,
  type WalkWorld,
} from "./oracle.ts";

const SEED = 20270102;
const MACHINE: MachineAns[] = ["route", "full", "none", "unhealthy"];
const GITHUB: GithubAns[] = ["ok", "limit", "busy"];
const HOSTED: HostedAns[] = ["ok", "limit", "no_access", "unhealthy", "busy"];

function generateWorld(rand: Rng): WalkWorld {
  const count = 1 + Math.floor(rand() * WALK_KEYS.length);
  return {
    order: shuffle(rand, WALK_KEYS).slice(0, count),
    configured: WALK_KEYS.filter(() => rand() < 0.7),
    private: bool(rand),
    machine: pick(rand, MACHINE),
    machineOpen: bool(rand),
    github: pick(rand, GITHUB),
    blacksmith: pick(rand, HOSTED),
    boat: pick(rand, HOSTED),
  };
}

async function walkMatches(world: WalkWorld): Promise<string | null> {
  if (world.order.length === 0) return null;
  const expected = oracle(world);
  const decision = await runWalk(world);
  if (expected.step === null)
    return decision.runner === null
      ? null
      : `expected no runner, got ${"step" in decision ? decision.step : "unknown"}`;
  if (decision.runner === null)
    return `expected ${expected.step} via ${expected.via}, got no runner`;
  if (decision.step !== expected.step)
    return `expected ${expected.step} via ${expected.via}, got ${decision.step}`;
  const last = decision.skipped.some((step) => "lastResort" in step && step.lastResort);
  if (expected.via === "fallback" && !last) return `expected last resort on ${expected.step}`;
  if (expected.via !== "fallback" && last) return `unexpected last resort on ${decision.step}`;
  if (!world.private && (decision.step === "machine" || decision.step === "boat"))
    return `public repo reached ${decision.step}`;
  if (!world.order.includes(decision.step as WalkKey))
    return `${decision.step} is not in the order`;
  return null;
}

describe("runner pick properties", () => {
  test("decideRoute matches the spec on generated walks", async () => {
    await checkProperty({
      seed: SEED,
      runs: 80,
      generate: generateWorld,
      check: walkMatches,
      shrink: shrinkWorld,
    });
  });

  test("an unhealthy provider takes the job when nothing else can", async () => {
    const world: WalkWorld = {
      order: ["blacksmith", "github"],
      configured: ["blacksmith"],
      private: true,
      machine: "none",
      machineOpen: false,
      github: "ok",
      blacksmith: "unhealthy",
      boat: "ok",
    };
    expect(oracle(world)).toEqual({ step: "blacksmith", via: "fallback" });
    expect(await walkMatches(world)).toBeNull();
  });

  test("the published last-resort rule disagrees with failing when only an unhealthy provider remains", async () => {
    const world: WalkWorld = {
      order: ["blacksmith"],
      configured: ["blacksmith"],
      private: true,
      machine: "none",
      machineOpen: false,
      github: "ok",
      blacksmith: "unhealthy",
      boat: "ok",
    };
    const decision = await runWalk(world);
    expect(decision.runner).not.toBeNull();
    expect(decision.runner !== null && decision.step).toBe("blacksmith");
    // The reported local contract says this job should fail. The code and the
    // published docs send it to Blacksmith. See docs/specs/conflicts.md.
    expect(oracle(world).via).toBe("fallback");
  });

  test("a picker that takes the last fit fails with a shrunk counterexample", async () => {
    const lastFit = async (world: WalkWorld) => {
      const fitting = world.order.filter((key) => {
        if (!world.configured.includes(key)) return false;
        if (key === "machine") return world.private && world.machine === "route";
        if (key === "github") return world.github === "ok";
        if (!world.private && key === "boat") return false;
        return world[key] === "ok";
      });
      const expected = oracle(world);
      const last = fitting.at(-1) ?? null;
      if (expected.via === "pick" && last !== expected.step)
        return `last-fit picked ${last}, spec picked ${expected.step}`;
      return walkMatches(world);
    };
    await expect(
      checkProperty({
        seed: SEED,
        runs: 40,
        generate: generateWorld,
        check: lastFit,
        shrink: shrinkWorld,
      }),
    ).rejects.toThrow(/shrunk:/);
  });

  test("labelForShape returns a size that still fits when the job asks for fewer CPUs", async () => {
    await checkProperty({
      seed: SEED,
      runs: 40,
      generate: (rand) => ({
        provider: pick(rand, ["github", "blacksmith", "depot"] as const),
        platform: pick(rand, ["linux", "arm", "macos"] as const),
        cpus: 1 + Math.floor(rand() * 16),
      }),
      check: ({ provider, platform, cpus }) => {
        const label = labelForShape(provider, platform, cpus, { runId: 1 });
        if (label === null) return null;
        const smaller = labelForShape(provider, platform, Math.max(1, cpus - 1), { runId: 1 });
        if (smaller === null) return `${provider} sold ${label} for ${cpus} but nothing smaller`;
        return null;
      },
      shrink: ({ provider, platform, cpus }) =>
        cpus > 1 ? [{ provider, platform, cpus: cpus - 1 }] : [],
    });
  });
});
