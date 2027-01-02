import { BASE_BOOK, runnerCatalog } from "@relayrunner/providers";
import { describe, expect, it } from "vitest";
import order from "../../../../providers/catalog/order.json";
import { comparisons } from "./github-comparison";
import { providerHighlights } from "./provider-highlights";

const highlights = (provider: string) =>
  providerHighlights(provider, runnerCatalog(BASE_BOOK, provider));

describe("providerHighlights", () => {
  it("says the price, what's free, how much runs at once and the systems", () => {
    const facts = highlights("blacksmith");
    expect(facts[0]).toMatch(/^From \$[\d.]+ a minute$/);
    expect(facts).toContain("3,000 free minutes a month");
    expect(facts.at(-1)).toBe("Linux, Arm, Windows, macOS");
  });

  it("gives the lowest fee where no plan is free", () => {
    expect(highlights("lizard")).toContain("Plans from $19 a month");
  });

  it("leaves out what a plan's limits depend on", () => {
    expect(highlights("checklane")).toContain("32 vCPUs at once");
    expect(highlights("celesto")).toContain("$5 trial credit");
  });

  it("never shows a plan's None or Custom as a fact", () => {
    for (const provider of order)
      for (const fact of highlights(provider)) expect(fact).not.toMatch(/^(None|Custom)$/);
  });
});

describe("comparisons", () => {
  it("prices GitHub's runner of the same system and size", () => {
    const luxor = comparisons(runnerCatalog(BASE_BOOK, "luxor"));
    const four = [...luxor.values()].find(({ memoryGb }) => memoryGb === 8);
    expect(four?.githubUsd).toBe(BASE_BOOK.usd("github", "linux-4-core", Date.now()));
  });

  it("has no GitHub price for a size it doesn't sell", () => {
    const luxor = comparisons(runnerCatalog(BASE_BOOK, "luxor"));
    const mac = [...luxor].find(([key]) => key.startsWith("macOS"));
    expect(mac?.[1].githubUsd).toBeNull();
  });
});
