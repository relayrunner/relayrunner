import { describe, expect, it } from "vitest";
import { formatReport } from "./report.ts";
import { run } from "./run.ts";
import { BASE, type Break, fakeProvider, KEY } from "./testing/fake-provider.ts";

async function check(breaks: Break[] = [], extra: { repo?: string; noStart?: boolean } = {}) {
  const fake = fakeProvider(breaks);
  const report = await run({
    base: BASE,
    key: KEY,
    fetch: fake.fetch,
    now: fake.now,
    sleep: fake.sleep,
    gh: fake.gh,
    ...extra,
  });
  const by = (outcome: string) =>
    report.results.filter((r) => r.outcome === outcome).map((r) => r.id);
  return { report, failed: by("fail"), warned: by("warn"), passed: by("pass") };
}

describe("a provider that follows the contract", () => {
  it("passes every rule", async () => {
    const { report, failed, warned } = await check([], { repo: "acme/ci" });
    expect(failed, formatReport(report)).toEqual([]);
    expect(warned).toEqual([]);
    expect(report.results.map((r) => r.id)).toEqual([
      "PF1",
      "PF2",
      "PF3",
      "PF4",
      "AU1",
      "AU2",
      "GT1",
      "VA1",
      "VA2",
      "VA3",
      "VA4",
      "CN1",
      "CN2",
      "CN3",
      "CN4",
      "CN5",
      "ST1",
      "ST2",
      "ST3",
      "ST4",
      "ST5",
      "US1",
      "US2",
      "US3",
      "US4",
      "US5",
      "JB0",
      "JB1",
      "JB2",
      "JU1",
      "JU2",
      "JU3",
      "JU4",
      "JU5",
      "ER1",
      "SE1",
    ]);
  });

  it("starts nothing with --no-start and skips the real job without --repo", async () => {
    const { report, failed } = await check([], { noStart: true });
    expect(failed).toEqual([]);
    expect(report.leases.length).toBe(2); // the two tombstones
    expect(report.results.filter((r) => r.outcome === "skip").map((r) => r.id)).toEqual([
      "ST1",
      "US1",
      "JB1",
    ]);
  });
});

describe("a provider that breaks a rule", () => {
  it.each<[Break, string[]]>([
    ["accepts-unknown-fields", ["VA2"]],
    ["tombstone-404", ["CN1", "CN5"]],
    ["no-key-reused", ["ST3"]],
    ["echoes-jit", ["SE1"]],
    ["usage-drops", ["US2"]],
    ["never-final", ["US3", "US4", "US5"]],
    ["error-without-outcome", ["ER1"]],
    ["slow-start", ["ST1"]],
    ["no-price-api", ["PF2"]],
  ])("%s fails %j", async (broken, rules) => {
    const { failed } = await check([broken]);
    expect(failed).toEqual(rules);
  });

  it("stops a runner it started by mistake", async () => {
    const { report } = await check(["accepts-unknown-fields"], { noStart: true });
    expect(report.leases.length).toBe(3);
  });
});
