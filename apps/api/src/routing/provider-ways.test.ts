import { describe, expect, test } from "vitest";
import { providerCatalog, type ProviderRow } from "@relayrunner/providers/catalog";
import { relayInputs, type RunnerOrder } from "@relayrunner/runner-order";
import { stepWay, wayOffOrder } from "./provider-ways.ts";
import { decideRoute, noRunnerReason } from "./routing.ts";

const LABEL = "blacksmith-2vcpu-ubuntu-2404";

const row = (id: string, ways: Partial<ProviderRow>): ProviderRow => ({
  id,
  name: "Blacksmith",
  summary: "Hosted runners.",
  labels: "blacksmith-*",
  prefixes: [],
  example: null,
  setup: null,
  dashboardUrl: null,
  docsUrl: null,
  logoUrl: null,
  priceUrl: null,
  status: "live",
  featured: null,
  updatedBy: "op@example.com",
  updatedAt: "2026-12-19T00:00:00.000Z",
  ...ways,
});

test("each step's way", () => {
  expect(stepWay("blacksmith")).toBe("subscription");
  expect(stepWay("modal")).toBe("key");
  expect(stepWay("mock")).toBe("balance");
  expect(stepWay("github")).toBeNull();
  expect(stepWay("machine")).toBeNull();
});

describe("decideRoute with a way turned off", () => {
  const job = { ...relayInputs({ blacksmith: [LABEL], github: ["ubuntu-latest"] }), private: true };
  const order: RunnerOrder = { steps: [{ key: "blacksmith" }, { key: "github" }] };

  test("the provider's step passes the job on", async () => {
    const catalog = providerCatalog([row("blacksmith", { waySubscription: false })]);
    const decision = await decideRoute(wayOffOrder(order, catalog), job, async () => null);
    expect(decision).toMatchObject({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [{ key: "blacksmith", reason: "way_off" }],
    });
  });

  test("with nowhere else to go, the job fails with why", async () => {
    const catalog = providerCatalog([row("blacksmith", { waySubscription: false })]);
    const only = wayOffOrder({ steps: [{ key: "blacksmith" }] }, catalog);
    const decision = await decideRoute(only, job, async () => null);
    expect(decision.runner).toBeNull();
    expect(noRunnerReason(job, decision.skipped)).toContain(
      "Blacksmith isn't available through RelayRunner right now",
    );
  });

  test("an order with every way on is left as it is", () => {
    expect(wayOffOrder(order, providerCatalog([]))).toBe(order);
    // Turned back on by an operator.
    const on = providerCatalog([row("blacksmith", { waySubscription: true })]);
    expect(wayOffOrder(order, on)).toBe(order);
  });
});
