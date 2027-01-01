import { describe, expect, test } from "vitest";
import snapshot from "../data/runnersbench.json";
import { benchRows, benchmarkScore } from "./benchmarks";
import { CARD_FACES, NEEDS, STRENGTH_CARDS } from "./strengths";

describe("RunnersBench comparisons", () => {
  test("uses GitHub's runner on each platform and attaches CI costs only to totals", () => {
    for (const [platform, key] of [
      ["x64", "ci"],
      ["arm64", "arm"],
      ["macos", "mac"],
    ] as const) {
      const github = snapshot.runners.find(
        (r) => r.provider === "github" && r.platform === platform,
      )!;
      const rows = benchRows("avrea");
      const total = rows.find((row) => row.key === key)!;
      expect(total.github).toBe(github.medians.ci_job);
      expect(total.tag).toContain(`$${github.medians.ci_cost.toFixed(4)} per CI run`);
      expect(total.ratio).toBeCloseTo(total.github / total.provider);
      expect(rows.find((row) => row.key === "compile")!.tag).not.toContain("$");
    }
  });

  test("separates cold and cached builds and reverses the comparison for throughput", () => {
    const runner = snapshot.runners.find((r) => r.provider === "jog" && r.platform === "x64")!;
    const rows = benchRows("jog");
    expect(rows.find((row) => row.key === "docker")!.provider).toBe(runner.medians.docker_build);
    expect(rows.find((row) => row.key === "cached")!.provider).toBe(runner.medians.docker_cached);
    const disk = rows.find((row) => row.key === "disk")!;
    expect(benchmarkScore("jog", "disk")).toBeCloseTo(disk.provider / disk.github);
  });

  test("keeps the AWS-only RunsOn estimate out of the cost ranking", () => {
    expect(benchRows("runs-on")[0].tag).toContain("AWS only");
    expect(CARD_FACES.cost.some(({ id }) => id === "runs-on")).toBe(false);
  });

  test("omits missing platforms and self-comparisons", () => {
    expect(benchRows("flamewill").map(({ key }) => key)).toEqual(["arm"]);
    expect(benchRows("github")).toEqual([]);
  });

  test("each category has working cards and the top CI scores use the right baseline", () => {
    for (const { id } of NEEDS) {
      expect(CARD_FACES[id].length).toBeGreaterThan(0);
      for (const face of CARD_FACES[id]) {
        expect(STRENGTH_CARDS.some((card) => card.id === face.id)).toBe(true);
      }
    }
    const linux = snapshot.runners.filter((r) => r.platform === "x64");
    for (const [key, metric] of [
      ["ci", "ci_job"],
      ["cost", "ci_cost"],
    ] as const) {
      const github = linux.find((r) => r.provider === "github")!;
      const fastest = linux
        .filter((r) => key !== "cost" || r.provider !== "runs-on")
        .sort((a, b) => a.medians[metric] - b.medians[metric])[0];
      expect(CARD_FACES[key][0]).toMatchObject({ id: fastest.provider, star: true });
      expect(Number.parseFloat(CARD_FACES[key][0].title)).toBeCloseTo(
        github.medians[metric] / fastest.medians[metric],
        0,
      );
    }
  });
});
