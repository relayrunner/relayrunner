import { describe, expect, test } from "vitest";
import { SKIP_REASONS } from "@relayrunner/activity";
import type { FailureReason, SetupReason } from "@relayrunner/api-types";
import type { SkippedStep } from "../routing/routing.ts";
import { unroutableCause } from "./unroutable-cause.ts";

/** The cause jobs that hit these skips share, one job each, newest first. */
const cause = (skips: SkippedStep[], repos = ["acme/api"]) =>
  unroutableCause(
    { kind: "routing", provider: skips[0]!.key, reason: skips[0]!.reason },
    skips.map((skip, n) => ({ skip, repository: repos[n % repos.length]! })),
  );
const paused = (...names: string[]): SkippedStep => ({
  key: "machine",
  reason: "machine_paused",
  paused: names,
});
const spend = (limitUsd: number): SkippedStep => ({
  key: "blacksmith",
  reason: "spend_limit",
  spend: { account: "acme", spentUsd: 60, limitUsd },
});

describe("unroutableCause", () => {
  test("names one machine, and counts several", () => {
    expect(cause([paused("build-mac"), paused("build-mac")])).toBe("build-mac was paused");
    expect(cause([paused("build-mac"), paused("build-mac", "mini")])).toBe(
      "2 machines were paused",
    );
    expect(cause([{ key: "machine", reason: "machine_paused" }])).toBe(
      "Your self-hosted machines were paused",
    );
  });

  test("gives a limit or a size only when every job hit the same one", () => {
    expect(cause([spend(50), spend(50)])).toBe("Blacksmith was over the $50 limit you set");
    expect(cause([spend(50), spend(80)])).toBe("Blacksmith was over its spend limit");
    const size = (vcpus: number): SkippedStep => ({
      key: "github",
      reason: "no_size",
      vcpus,
      platform: "arm",
    });
    expect(cause([size(16), size(16)])).toBe("GitHub-hosted had no 16 vCPU Linux Arm runner");
    expect(cause([size(16), size(8)])).toBe("GitHub-hosted had no Linux Arm runner big enough");
  });

  test("says a provider has no runner on a platform only when that's why", () => {
    const noPlatform: SkippedStep = { key: "depot", reason: "no_size", platform: "macos" };
    expect(cause([noPlatform, noPlatform])).toBe("Depot had no macOS runner");
  });

  test("keeps to what every job hit when the details differ", () => {
    const refused = (outcome: "balance_low" | "no_answer"): SkippedStep => ({
      key: "depot",
      reason: "provider_refused",
      refused: { outcome },
    });
    expect(cause([refused("balance_low")])).toBe("Your balance was too low for Depot");
    expect(cause([refused("no_answer"), refused("balance_low")])).toBe(
      "Depot couldn't start a runner",
    );
  });

  test("names the repo a provider or RelayRunner can't reach", () => {
    const access = (cause: "not_installed" | "missed"): SkippedStep => ({
      key: "depot",
      reason: "provider_no_access",
      access: { cause },
    });
    expect(cause([access("not_installed")])).toBe("Depot couldn't access acme/api");
    expect(cause([access("not_installed"), access("not_installed")], ["acme/a", "acme/b"])).toBe(
      "Depot couldn't access 2 repos",
    );
    // Only that it left the jobs waiting is known.
    expect(cause([access("missed")])).toBe("Depot didn't start jobs from acme/api");
    const setup = (reason: SetupReason) =>
      unroutableCause({ kind: "setup", provider: null, reason }, [
        { skip: null, repository: "acme/infra" },
      ]);
    expect(setup("no_repo_access")).toBe("RelayRunner couldn't access acme/infra");
    expect(setup("other")).toBeNull();
  });

  test("has words for every skip, even one kept without its details", () => {
    for (const reason of SKIP_REASONS) {
      const text = cause([{ key: "depot", reason }]);
      expect(text, reason).toMatch(/^[A-Z]/);
      expect(text, reason).not.toMatch(/undefined|[.;`]/);
    }
  });

  test("says nothing about a provider it no longer knows", () => {
    const gone = { key: "gone", reason: "minutes_limit" } as unknown as SkippedStep;
    const reason: FailureReason = { kind: "routing", provider: "gone", reason: "minutes_limit" };
    expect(unroutableCause(reason, [{ skip: gone, repository: null }])).toBeNull();
  });
});
