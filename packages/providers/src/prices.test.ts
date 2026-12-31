import { describe, expect, test } from "vitest";
import {
  BASE_PRICES,
  githubLargerRate,
  githubMatch,
  isRate,
  labelRate,
  billedJobSeconds,
  listRate,
  priceBook,
  RATES,
  withRunnerShapes,
} from "./prices.ts";

// These tests check which rate a label is priced at, never the price itself: prices change through
// price files and Admin › Prices without a code change, and the tests shouldn't need one either.

describe("labelRate", () => {
  test.each([
    ["blacksmith", "blacksmith-4vcpu-ubuntu-2404", "linux", 4],
    ["blacksmith", "blacksmith-2vcpu-ubuntu-2404-arm", "arm", 2],
    ["blacksmith", "blacksmith-8vcpu-windows-2025", "windows", 8],
    ["depot", "depot-ubuntu-24.04", "linux", 2],
    ["depot", "depot-ubuntu-24.04-arm-8", "arm", 8],
    ["depot", "depot-windows-2025", "windows", 2],
    ["depot", "depot-macos-15", "macos", 8],
    ["warpbuild", "warp-ubuntu-latest-x64-4x", "linux", 4],
    ["warpbuild", "warp-ubuntu-latest-arm64-2x", "arm", 2],
    ["warpbuild", "warp-macos-15-arm64-6x", "macos", 6],
    ["warpbuild", "warp-ubuntu-2604-arm64-12x-xfast", "xfast", 12],
    ["groundbox", "groundbox-macos-6vcpu", "macos-6vcpu", 6],
    ["groundbox", "groundbox-8vcpu-ubuntu-2604", "groundbox-8vcpu", 8],
    ["groundbox", "groundbox-4vcpu-ubuntu-2604-arm", "groundbox-4vcpu-arm", 4],
    ["lizard", "lizard-big-ubuntu-2404", "lizard-big", 16],
    ["warpbuild", "warp-ubuntu-latest-x64-4x-xfast", "xfast-x64-4x", 8],
    ["warpbuild", "warp-ubuntu-latest-x64-16x-xfast", "xfast-x64-16x", 26],
    ["luxor", "luxor-macos-26-small", "macos-half", 9],
    ["luxor", "tenki-macos-latest-full", "macos-full", 18],
    // New Ubicloud accounts run x64 on premium by default, whatever the label says.
    ["ubicloud", "ubicloud", "premium", 2],
    ["ubicloud", "ubicloud-standard-4", "premium", 4],
    ["ubicloud", "ubicloud-standard-8-arm", "standard", 8],
    ["runloft", "runloft-windows-2025", "windows", 2],
    ["runloft", "runloft-ubuntu-24.04-arm-8cpu", "arm", 8],
    ["boat", "boat", "boat", 4],
    ["boat", "boat-large/debug", "boat-large", 8],
    ["groundbox", "groundbox-macos", "macos", 12],
    ["tuist", "tuist-macos", "tuist-macos", 8],
    ["tuist", "tuist-linux", "tuist-linux", 2],
    ["beam", "beam-32vcpu-ubuntu-2404", "linux", 32],
    ["instabox", "instabox-macos", "instabox-macos", 6],
    ["instabox", "instabox-macos-large", "instabox-macos-large", 12],
    ["groundbox", "groundbox-windows", "groundbox-windows-4vcpu", 4],
    ["groundbox", "groundbox-windows-16vcpu", "groundbox-windows-16vcpu", 16],
    ["groundbox", "groundbox-arm", "groundbox-4vcpu-arm", 4],
    ["groundbox", "groundbox-8vcpu-ubuntu-2404-arm", "groundbox-8vcpu-arm", 8],
    ["jog", "jog", "jog-2vcpu", 2],
    ["jog", "jog-8vcpu", "jog-8vcpu", 8],
    ["jog", "jog-max", "jog-max-2vcpu", 2],
    ["jog", "jog-max-32vcpu", "jog-max-32vcpu", 32],
    // Namespace counts unit minutes: the larger of vCPUs and half the memory in GB.
    ["namespace", "nscloud-ubuntu-24.04-amd64-4x8", "linux", 4],
    ["namespace", "nscloud-ubuntu-24.04-amd64-4x16", "linux", 8],
    ["namespace", "nscloud-ubuntu-24.04-arm64-8x16", "arm", 8],
    ["namespace", "nscloud-ubuntu-24.04-amd64-64x128", "linux", 80],
    ["namespace", "nscloud-windows-2022-amd64-4x8", "windows", 4],
    ["namespace", "nscloud-macos-sequoia-arm64-6x14", "macos", 6],
    ["namespace", "nscloud-macos-sequoia-arm64-12x56", "macos", 18],
    ["bead", "bead-small", "linux", 2],
    ["bead", "bead", "linux", 4],
    ["bead", "bead-xlarge", "linux", 16],
    ["bead", "bead-small-snapshot-ci-compiler", "linux", 2],
    ["bead", "bead-snapshot-ci-tools", "linux", 4],
    ["quietrobot", "quietrobot", "eco-2cpu", 2],
    ["quietrobot", "quietrobot-8cpu", "eco-8cpu", 8],
    ["quietrobot", "quietrobot-full-4cpu", "eco-4cpu", 4],
    ["quietrobot", "quietrobot-performance-4cpu-disk32gb", "performance-4cpu", 4],
    ["quietrobot", "quietrobot-full-performance-4cpu", "performance-4cpu", 4],
    ["quietrobot", "quietrobot-kvm-8cpu", "performance-8cpu", 8],
    ["quietrobot", "quietrobot-ultra", "ultra-4cpu", 4],
    ["quietrobot", "quietrobot-ultra-disk32gb", "ultra-4cpu", 4],
    ["zipline", "zipline", "linux", 2],
    ["zipline", "zipline-28vcpu", "linux", 28],
    ["zipline", "zipline-64vcpu-ubuntu-2204", "linux", 64],
    ["house", "house-small", "small", 2],
    ["house", "house/debug", "default", 4],
    ["house", "house-large/from=ci-base/debug", "large", 8],
    ["house", "house-xlarge", "xlarge", 16],
  ] as const)("%s %s is priced at %s, %d vCPU", (provider, label, rate, vcpus) => {
    expect(labelRate(provider, label)).toEqual({ rate, vcpus });
  });

  test("labels that don't say their size have no rate", () => {
    expect(labelRate("namespace", "namespace-profile-default")).toBeNull();
    expect(labelRate("runs-on", "2cpu-linux-x64")).toBeNull();
    expect(labelRate("ubicloud", "ubicloud-gpu")).toBeNull();
    expect(labelRate("groundbox", "groundbox")).toBeNull();
    expect(labelRate("jog", "jog-64vcpu")).toBeNull();
    expect(labelRate("beam", "beam-64vcpu-ubuntu-2404")).toBeNull();
    // A profile the account made can be any size.
    expect(labelRate("tuist", "tuist-linux-large")).toBeNull();
    expect(labelRate("bead", "bead-medium")).toBeNull();
    expect(labelRate("zipline", "zipline-6vcpu")).toBeNull();
    expect(labelRate("house", "house-tiny")).toBeNull();
    expect(labelRate("house", "house/size=large")).toBeNull();
    expect(labelRate("bead", "bead-medium-snapshot-ci-x")).toBeNull();
    // Past the sizes it lists, and a class it lists no price for.
    expect(labelRate("quietrobot", "quietrobot-16cpu")).toBeNull();
    expect(labelRate("quietrobot", "quietrobot-ultra-8cpu")).toBeNull();
    expect(labelRate("quietrobot", "quietrobot-highmem-4cpu")).toBeNull();
  });
});

test("a per-vCPU rate is multiplied by the label's vCPUs, a per-runner rate isn't", () => {
  const book = priceBook([
    { provider: "depot", rate: "linux", usd: 0.001, from: "2026-01-01" },
    { provider: "boat", rate: "boat-large", usd: 0.01, from: "2026-01-01" },
  ]);
  expect(listRate(book, "depot", "depot-ubuntu-24.04-8")).toBeCloseTo(0.008, 6);
  expect(listRate(book, "boat", "boat-large")).toBeCloseTo(0.01, 6);
  expect(listRate(book, "depot", "depot-macos-15")).toBeNull();
});

test("a Namespace profile is priced from the shape its connection reports", () => {
  const base = priceBook([{ provider: "namespace", rate: "macos", usd: 0.01, from: "2026-01-01" }]);
  const book = withRunnerShapes(
    base,
    new Map([
      ["namespace-profile-ios", { platform: "macos", vcpus: 6, memoryGb: 14 }],
      ["namespace-profile-linux", { platform: "linux", vcpus: 4, memoryGb: 8 }],
    ] as const),
  );
  expect(listRate(base, "namespace", "namespace-profile-ios")).toBeNull();
  expect(listRate(book, "namespace", "Namespace-Profile-iOS")).toBeCloseTo(0.06, 6);
  // No Linux price in this book.
  expect(listRate(book, "namespace", "namespace-profile-linux")).toBeNull();
  // Only Namespace reads profile shapes.
  expect(listRate(book, "depot", "namespace-profile-ios")).toBeNull();
});

describe("every provider", () => {
  const rates = Object.entries(RATES).flatMap(([provider, each]) =>
    Object.keys(each).map((rate) => `${provider} ${rate}`),
  );
  const priced = new Set(BASE_PRICES.map((row) => `${row.provider} ${row.rate}`));

  test("has a base price for each of its rates", () => {
    expect(rates.filter((rate) => !priced.has(rate))).toEqual([]);
  });

  test("prices only rates it has", () => {
    const unknown = BASE_PRICES.filter((row) => !isRate(row.provider, row.rate));
    expect(unknown.map((row) => `${row.provider} ${row.rate}`)).toEqual([]);
  });
});

describe("githubLargerRate", () => {
  test.each([
    ["macos-latest-xlarge", "macos-xl"],
    ["macos-15-large", "macos-l"],
    ["ubuntu-24.04-16core", "linux-16-core"],
    ["linux-arm-8-cores", "linux-arm-8-core"],
    ["windows-2025-32core", "windows-32-core"],
    ["gpu-4core", "linux-4-core-gpu"],
    ["ubuntu-latest", null],
    ["macos-latest", null],
    ["ubuntu-24.04-6core", null],
    ["my-runner", null],
  ])("%s", (label, rate) => {
    expect(githubLargerRate(label)).toBe(rate);
  });
});

describe("Groundbox 32 vCPU", () => {
  test("prices standard Linux x64 and arm64 at 32 vCPU, but not flex or Windows", () => {
    expect(labelRate("groundbox", "groundbox-32vcpu-ubuntu-2404")).toEqual({
      rate: "groundbox-32vcpu",
      vcpus: 32,
    });
    expect(labelRate("groundbox", "groundbox-32vcpu-arm")?.rate).toBe("groundbox-32vcpu-arm");
    expect(labelRate("groundbox", "groundbox-flex-32vcpu")).toBeNull();
    expect(labelRate("groundbox", "groundbox-windows-32vcpu")).toBeNull();
    expect(isRate("groundbox", "groundbox-32vcpu")).toBe(true);
    expect(isRate("groundbox", "groundbox-32vcpu-arm")).toBe(true);
  });
});

describe("githubMatch", () => {
  test("picks the smallest GitHub runner of the same system with enough vCPUs", () => {
    expect(githubMatch("linux", 2)).toBe("linux-2-core");
    expect(githubMatch("linux", 6)).toBe("linux-8-core");
    expect(githubMatch("arm", 4)).toBe("linux-arm-4-core");
    expect(githubMatch("macos", 3)).toBe("macos");
    expect(githubMatch("windows", 2)).toBe("windows-2-core");
  });

  test("has no match past GitHub's biggest runner", () => {
    expect(githubMatch("arm", 96)).toBeNull();
  });
});

describe("billedJobSeconds", () => {
  test("counts seconds, rounded up, for a provider that bills by the second", () => {
    expect(billedJobSeconds("checklane", "checklane-2vcpu", 20_000)).toBe(20);
    expect(billedJobSeconds("jog", "jog-4vcpu", 61_200)).toBe(62);
  });

  test("counts whole minutes for a provider that doesn't", () => {
    expect(billedJobSeconds("blacksmith", "blacksmith-2vcpu-ubuntu-2404", 20_000)).toBe(60);
    expect(billedJobSeconds("ubicloud", "ubicloud-standard-2", 61_000)).toBe(120);
  });

  test("counts whole minutes on the platforms a per-second provider bills by the minute", () => {
    expect(billedJobSeconds("instabox", "instabox-small", 62_000)).toBe(62);
    expect(billedJobSeconds("instabox", "instabox-macos", 62_000)).toBe(120);
  });

  test("a job whose times run backwards bills no seconds", () => {
    expect(billedJobSeconds("checklane", "checklane-2vcpu", -5_000)).toBe(0);
  });
});
