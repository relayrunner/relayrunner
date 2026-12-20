import { describe, expect, test } from "vitest";
import { providerCatalog, type ProviderRow } from "@relayrunner/providers/catalog";
import { relayInputs, type RunnerOrder } from "@relayrunner/runner-order";
import { stepMethod, methodDisabledOrder } from "./provider-methods.ts";
import { decideRoute, noRunnerReason } from "./routing.ts";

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
  expect(stepMethod("mock")).toBe("balance");
  expect(stepMethod("github")).toBeNull();
  expect(stepMethod("machine")).toBeNull();
});

describe("decideRoute with a method turned off", () => {
  const job = { ...relayInputs({ blacksmith: [LABEL], github: ["ubuntu-latest"] }), private: true };
  const order: RunnerOrder = { steps: [{ key: "blacksmith" }, { key: "github" }] };

  test("the provider's step passes the job on", async () => {
    const catalog = providerCatalog([row("blacksmith", { subscriptionMethodEnabled: false })]);
    const decision = await decideRoute(methodDisabledOrder(order, catalog), job, async () => null);
    expect(decision).toMatchObject({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [{ key: "blacksmith", reason: "method_disabled" }],
    });
  });

  test("with nowhere else to go, the job fails with why", async () => {
    const catalog = providerCatalog([row("blacksmith", { subscriptionMethodEnabled: false })]);
    const only = methodDisabledOrder({ steps: [{ key: "blacksmith" }] }, catalog);
    const decision = await decideRoute(only, job, async () => null);
    expect(decision.runner).toBeNull();
    expect(noRunnerReason(job, decision.skipped)).toContain(
      "Blacksmith isn't available through RelayRunner right now",
    );
  });

  test("an order with every method on is left as it is", () => {
    expect(methodDisabledOrder(order, providerCatalog([]))).toBe(order);
    // Turned back on by an operator.
    const on = providerCatalog([row("blacksmith", { subscriptionMethodEnabled: true })]);
    expect(methodDisabledOrder(order, on)).toBe(order);
  });
});

describe("a hosted provider through the balance", () => {
  const LEASED = "relayrunner-groundbox-4cpu-0123456789ab";
  const job = {
    ...relayInputs({ groundbox: ["groundbox-4vcpu"], github: ["ubuntu-latest"] }),
    private: true,
    size: 4,
  };
  const order: RunnerOrder = { steps: [{ key: "groundbox" }, { key: "github" }] };
  const balanceOn = providerCatalog([row("groundbox", { balanceMethodEnabled: true })]);
  const leases = (answer: string | null = LEASED) => {
    const asked: [string, number][] = [];
    const pick = async (key: string, cpus: number) => {
      asked.push([key, cpus]);
      return answer;
    };
    return { asked, pick };
  };
  const decide = (walk: RunnerOrder, request: typeof job, lease = leases(), installed = false) =>
    decideRoute(
      walk,
      request,
      async () => null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => (installed ? null : { cause: "not_installed" as const }),
      lease.pick,
    );

  test("marks the steps of a provider with an adapter and its balance on", () => {
    expect(methodDisabledOrder(order, balanceOn).steps[0]).toEqual({
      key: "groundbox",
      balance: true,
    });
    const subOff = providerCatalog([
      row("groundbox", { balanceMethodEnabled: true, subscriptionMethodEnabled: false }),
    ]);
    expect(methodDisabledOrder(order, subOff).steps[0]).toEqual({
      key: "groundbox",
      balance: true,
      subscriptionOff: true,
    });
    // Balance stays off until an operator turns it on, and a provider without an adapter has none.
    expect(methodDisabledOrder(order, providerCatalog([]))).toBe(order);
    const blacksmith = providerCatalog([row("blacksmith", { balanceMethodEnabled: true })]);
    const walk: RunnerOrder = { steps: [{ key: "blacksmith" }] };
    expect(methodDisabledOrder(walk, blacksmith)).toBe(walk);
  });

  test("leases a machine when the org hasn't installed the provider's GitHub App", async () => {
    const lease = leases();
    expect(await decide(methodDisabledOrder(order, balanceOn), job, lease)).toMatchObject({
      runner: LEASED,
      step: "groundbox",
      skipped: [],
    });
    expect(lease.asked).toEqual([["groundbox", 4]]);
  });

  test("uses the subscription when the app is installed", async () => {
    const lease = leases();
    const decision = await decide(methodDisabledOrder(order, balanceOn), job, lease, true);
    expect(decision).toMatchObject({ runner: "groundbox-4vcpu", step: "groundbox" });
    expect(lease.asked).toEqual([]);
  });

  test("leases even with the app installed when the subscription method is off", async () => {
    const subOff = providerCatalog([
      row("groundbox", { balanceMethodEnabled: true, subscriptionMethodEnabled: false }),
    ]);
    const decision = await decide(methodDisabledOrder(order, subOff), job, leases(), true);
    expect(decision).toMatchObject({ runner: LEASED, step: "groundbox" });
  });

  test("passes the job on when it can't lease", async () => {
    const walk = methodDisabledOrder(order, balanceOn);
    expect(await decide(walk, job, leases(null))).toMatchObject({
      step: "github",
      skipped: [{ key: "groundbox", reason: "not_configured" }],
    });
    expect(await decide(walk, { ...job, private: false })).toMatchObject({
      step: "github",
      skipped: [{ key: "groundbox", reason: "public_repo" }],
    });
    const refusing = (outcome: "full" | "balance_low") =>
      ({ asked: [], pick: async () => ({ refused: { outcome } }) }) as never;
    expect(await decide(walk, job, refusing("full"))).toMatchObject({
      step: "github",
      skipped: [{ key: "groundbox", reason: "provider_refused", refused: { outcome: "full" } }],
    });
    // An empty balance keeps the missing app as the reason.
    expect(await decide(walk, job, refusing("balance_low"))).toMatchObject({
      step: "github",
      skipped: [{ key: "groundbox", reason: "provider_no_access" }],
    });
  });

  test("without the balance on, a missing app still skips the step", async () => {
    expect(await decide(order, job)).toMatchObject({
      step: "github",
      skipped: [{ key: "groundbox", reason: "provider_no_access" }],
    });
  });
});
