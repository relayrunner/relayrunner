import { testRoute } from "./testing-route.ts";
import { describe, expect, test, vi } from "vitest";
import { stepMethod, providerCatalog, type ProviderRow } from "@relayrunner/providers/catalog";
import { relayInputs, type RunnerOrder } from "@relayrunner/runner-order";
import { noRunnerReason } from "./routing.ts";

const LABEL = "blacksmith-2vcpu-ubuntu-2404";

const row = (id: string, methods: Partial<ProviderRow>): ProviderRow => ({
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
  ...methods,
});

test("each step's method", () => {
  expect(stepMethod("blacksmith")).toBe("subscription");
  expect(stepMethod("modal")).toBe("byok");
  expect(stepMethod("balance")).toBeNull();
  expect(stepMethod("github")).toBeNull();
  expect(stepMethod("machine")).toBeNull();
});

describe("decideRoute with a method turned off", () => {
  const job = { ...relayInputs({ blacksmith: [LABEL], github: ["ubuntu-latest"] }), private: true };
  const order: RunnerOrder = { steps: [{ key: "blacksmith" }, { key: "github" }] };

  test("the provider's step passes the job on", async () => {
    const catalog = providerCatalog([row("blacksmith", { subscriptionMethodEnabled: false })]);
    const decision = await testRoute(order, job, { catalog });
    expect(decision).toMatchObject({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [{ key: "blacksmith", reason: "method_disabled" }],
    });
  });

  test("with nowhere else to go, the job fails with why", async () => {
    const catalog = providerCatalog([row("blacksmith", { subscriptionMethodEnabled: false })]);
    const only: RunnerOrder = { steps: [{ key: "blacksmith" }] };
    const decision = await testRoute(only, job, { catalog });
    expect(decision.runner).toBeNull();
    expect(noRunnerReason(job, decision.skipped)).toContain(
      "Blacksmith isn't available through RelayRunner right now",
    );
  });

  test("a default or re-enabled method takes the job", async () => {
    for (const catalog of [
      providerCatalog([]),
      providerCatalog([row("blacksmith", { subscriptionMethodEnabled: true })]),
    ])
      expect(await testRoute(order, job, { catalog })).toMatchObject({
        runner: LABEL,
        skipped: [],
      });
  });
});

// Only the Balance step spends the balance, so a provider's own step never leases a machine.
describe("a hosted provider with its Balance method on", () => {
  const job = {
    ...relayInputs({ groundbox: ["groundbox-4vcpu"], github: ["ubuntu-latest"] }),
    private: true,
    size: 4,
  };
  const order: RunnerOrder = { steps: [{ key: "groundbox" }, { key: "github" }] };
  const decide = async (row: ProviderRow) => {
    const lease = vi.fn(async () => "relayrunner-groundbox-4cpu-0123456789ab");
    const decision = await testRoute(order, job, {
      catalog: providerCatalog([row]),
      access: async () => ({ cause: "not_installed" as const }),
      sandbox: lease,
    });
    expect(lease).not.toHaveBeenCalled();
    return decision;
  };

  test("is skipped when the org hasn't installed its GitHub App", async () => {
    expect(await decide(row("groundbox", { balanceMethodEnabled: true }))).toMatchObject({
      step: "github",
      skipped: [{ key: "groundbox", reason: "provider_no_access" }],
    });
  });

  test("is skipped when its subscription method is off", async () => {
    const off = { balanceMethodEnabled: true, subscriptionMethodEnabled: false };
    expect(await decide(row("groundbox", off))).toMatchObject({
      step: "github",
      skipped: [{ key: "groundbox", reason: "method_disabled" }],
    });
  });
});
