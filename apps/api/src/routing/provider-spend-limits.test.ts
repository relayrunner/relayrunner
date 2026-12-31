import { describe, expect, test } from "vitest";
import { relayInputs, type RunnerOrder } from "@relayrunner/runner-order";
import {
  refusesForSpend,
  spendLimitedOrder,
  spendLimitProvider,
  spendLimitRefused,
} from "./provider-spend-limits.ts";
import { decideRoute, noRunnerReason } from "./routing.ts";

const LABEL = "blacksmith-2vcpu-ubuntu-2404";

describe("spendLimitProvider", () => {
  test("a job on one label of a provider with spend limits", () => {
    expect(spendLimitProvider([LABEL])).toBe("blacksmith");
    expect(refusesForSpend("blacksmith")).toBe(true);
  });

  test("not other providers, GitHub, machines, or several labels", () => {
    expect(spendLimitProvider(["depot-ubuntu-24.04"])).toBeNull();
    expect(spendLimitProvider(["ubuntu-latest"])).toBeNull();
    expect(spendLimitProvider(["self-hosted", "linux"])).toBeNull();
    expect(spendLimitProvider([LABEL, "linux"])).toBeNull();
    expect(refusesForSpend("github")).toBe(false);
  });
});

test("spendLimitRefused reads the provider's refusal, and nothing else", () => {
  expect(
    spendLimitRefused("blacksmith", [
      "##[error]Blacksmith didn't run this job because Blacksmith services are paused.",
    ]),
  ).toBe(true);
  expect(spendLimitRefused("blacksmith", ["Not run: spend limit reached"])).toBe(true);
  expect(spendLimitRefused("blacksmith", ["Your organization's Spend Limit was reached."])).toBe(
    true,
  );
  expect(spendLimitRefused("blacksmith", ["Process completed with exit code 1."])).toBe(false);
  expect(spendLimitRefused("depot", ["spend limit reached"])).toBe(false);
});

describe("decideRoute while a provider refuses jobs at its spend limit", () => {
  const job = {
    ...relayInputs({ blacksmith: [LABEL], github: ["ubuntu-latest"] }),
    private: true,
  };
  const window = { at: 1, retryAt: 2 };
  const order: RunnerOrder = { steps: [{ key: "blacksmith" }, { key: "github" }] };
  const limited = spendLimitedOrder(order, new Map([["blacksmith", window]]));

  test("the provider's steps pass the job to the next step", async () => {
    const decision = await decideRoute(limited, job, async () => null);
    expect(decision).toMatchObject({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [{ key: "blacksmith", reason: "provider_spend_limit", providerSpendLimit: window }],
    });
  });

  test("with nowhere else to go, the job fails with why instead of going back", async () => {
    const only = spendLimitedOrder(
      { steps: [{ key: "blacksmith" }] },
      new Map([["blacksmith", window]]),
    );
    const decision = await decideRoute(only, job, async () => null);
    expect(decision.runner).toBeNull();
    expect(noRunnerReason(job, decision.skipped)).toContain(
      "Blacksmith is refusing this account's jobs, usually because its spend limit was reached",
    );
  });

  test("an order with no limited provider is left as it is", () => {
    expect(spendLimitedOrder(order, new Map())).toBe(order);
  });
});
