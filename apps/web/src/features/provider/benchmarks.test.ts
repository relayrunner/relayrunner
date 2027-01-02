import { describe, expect, it } from "vitest";
import { scoreText } from "@/lib/benchmark-score";
import { providerBenchmarks } from "./benchmarks";
import data from "./benchmarks.json";

describe("providerBenchmarks", () => {
  it("compares a provider's median day with GitHub's on the same system", () => {
    const linux = providerBenchmarks("luxor")!.systems.find((s) => s.platform === "x64")!;
    const ci = linux.results.find((r) => r.metric === "ci_job")!;
    const median = (provider: string) => {
      const runner = data.runners.find((r) => r.provider === provider && r.platform === "x64")!;
      const days = (runner.series.ci_job ?? []).filter((v) => v !== null).sort((a, b) => a - b);
      return (days[(days.length - 1) >> 1]! + days[days.length >> 1]!) / 2;
    };
    expect(ci.ours).toBeCloseTo(median("luxor"));
    expect(ci.github).toBeCloseTo(median("github"));
  });

  it("starts each chart on the first day the test ran, with a value a day for both", () => {
    for (const { provider } of data.runners)
      for (const { results } of providerBenchmarks(provider)?.systems ?? [])
        for (const { starts, line, githubLine } of results) {
          expect(line[0]).not.toBeNull();
          expect(line).toHaveLength(starts.length);
          expect(githubLine).toHaveLength(starts.length);
        }
  });

  it("leaves Docker out on a Mac", () => {
    const mac = providerBenchmarks("luxor")!.systems.find((s) => s.platform === "macos")!;
    expect(mac.results.map((r) => r.metric)).not.toContain("docker_cached");
  });

  it("has nothing for GitHub, or for a provider RunnersBench hasn't measured", () => {
    expect(providerBenchmarks("github")).toBeNull();
    expect(providerBenchmarks("lizard")).toBeNull();
  });
});

describe("scoreText", () => {
  it("says which way the difference goes", () => {
    expect(scoreText(2.14, false)).toEqual({ number: "2.1×", word: "faster", better: true });
    expect(scoreText(0.5, false)).toEqual({ number: "2.0×", word: "slower", better: false });
    expect(scoreText(3, true)).toEqual({ number: "3.0×", word: "cheaper", better: true });
    expect(scoreText(0.4, true)).toEqual({ number: "2.5×", word: "more", better: false });
  });

  it("calls a few percent the same", () => {
    expect(scoreText(1.04, false).number).toBe("Same");
    expect(scoreText(0.97, false).number).toBe("Same");
  });
});
