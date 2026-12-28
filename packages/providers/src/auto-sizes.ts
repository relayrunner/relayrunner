// The label each provider uses for a runner of a platform (Linux x64, Linux Arm, Windows, macOS)
// and size, so a relay can ask for a shape (`os`, `arch`, `cpus`, or an input of `auto`) rather
// than a provider's own label. A size the provider doesn't sell rounds up to its next one: the size
// is "at least N vCPUs".
import { CATALOG, CATALOG_IDS } from "@relayrunner/provider-catalog";
import type { ProviderId } from "./index.ts";

/** The relay's `os` input values. */
export const SHAPE_OSES = ["linux", "macos", "windows"] as const;
export type ShapeOs = (typeof SHAPE_OSES)[number];

/** The relay's `arch` input values. */
export const SHAPE_ARCHES = ["x64", "arm64"] as const;
export type ShapeArch = (typeof SHAPE_ARCHES)[number];

/** A system a hosted runner runs, as a relay's `os` and `arch` pick it. */
export type ShapePlatform = "linux" | "arm" | "windows" | "windows-arm" | "macos" | "macos-intel";

/** Each platform's name, for the Activity page: "Blacksmith has no macOS runner". */
export const SHAPE_PLATFORM_NAMES: Record<ShapePlatform, string> = {
  linux: "Linux x64",
  arm: "Linux Arm",
  windows: "Windows",
  "windows-arm": "Windows Arm",
  macos: "macOS",
  "macos-intel": "Intel macOS",
};

/**
 * The platform hosted providers run a job of this OS and arch on. No OS is Linux. No arch is the
 * OS's standard one: x64 for Linux and Windows, Apple silicon for macOS.
 */
export function shapePlatform(os: ShapeOs = "linux", arch?: ShapeArch): ShapePlatform {
  if (os === "macos") return arch === "x64" ? "macos-intel" : "macos";
  if (os === "windows") return arch === "arm64" ? "windows-arm" : "windows";
  return arch === "arm64" ? "arm" : "linux";
}

/** The sizes the dashboard offers for a job, in vCPUs. */
export const AUTO_SIZES = [2, 4, 8, 16, 32] as const;
export type AutoSize = (typeof AUTO_SIZES)[number];

export const isAutoSize = (size: number): size is AutoSize =>
  (AUTO_SIZES as readonly number[]).includes(size);

/** What a schema says when a size isn't one of AUTO_SIZES. */
export const AUTO_SIZE_MESSAGE = `Pick a size of ${AUTO_SIZES.join(", ")} vCPU.`;

/** What a job gets when nobody set a size for it or its workspace. */
export const DEFAULT_AUTO_SIZE: AutoSize = 2;

interface Sized {
  sizes: number[];
  label: (vcpus: number, runId: number) => string;
}

const one = (vcpus: number, label: string): Sized => ({ sizes: [vcpus], label: () => label });

// Each provider's Linux x64 sizes, smallest first, and the label for one. The runner clouds' come
// from the `auto` sizes in their runners.json, below; GitHub's are here.
const LABELS: Partial<Record<ProviderId, Sized>> = {
  // GitHub's standard runners. Bigger ones are larger runners each org names itself. Pinned to
  // Ubuntu 24.04 like the other providers: ubuntu-latest moved to 26.04 in November 2026, and a job
  // shouldn't change image when it moves between providers.
  github: {
    sizes: [1, 2],
    label: (n) => (n === 1 ? "ubuntu-slim" : "ubuntu-24.04"),
  },
};

// The other platforms' sizes. GitHub is the only one that sells Windows Arm and Intel macOS to
// every account: without it a relay that asks for either has no hosted runner at all, only a
// machine.
const OTHER_LABELS: Partial<Record<ShapePlatform, Partial<Record<ProviderId, Sized>>>> = {
  arm: { github: one(2, "ubuntu-24.04-arm") },
  windows: { github: one(2, "windows-latest") },
  macos: { github: one(3, "macos-latest") },
  "windows-arm": { github: one(2, "windows-11-arm") },
  "macos-intel": { github: one(4, "macos-15-intel") },
};

// GitHub gives public repos bigger standard runners: 4 vCPU on Linux, Linux Arm and Windows (x64
// and Arm).
const GITHUB_PUBLIC: Partial<Record<ShapePlatform, Sized>> = {
  linux: { sizes: [1, 4], label: (n) => (n === 1 ? "ubuntu-slim" : "ubuntu-24.04") },
  arm: one(4, "ubuntu-24.04-arm"),
  windows: one(4, "windows-latest"),
  "windows-arm": one(4, "windows-11-arm"),
};

/** The vCPUs of GitHub's standard runner of a platform in a public repo, or null when it's no bigger. */
export const githubPublicVcpus = (platform: ShapePlatform) =>
  GITHUB_PUBLIC[platform]?.sizes.at(-1) ?? null;

// The runner clouds' sizes, from the `auto` sizes in their runners.json. `{runId}` in a label
// (RunsOn's) stands for the run's id.
for (const id of CATALOG_IDS)
  for (const [platform, labels] of Object.entries(CATALOG[id].runners.auto)) {
    const sizes = Object.keys(labels)
      .map(Number)
      .sort((a, b) => a - b);
    const sized: Sized = {
      sizes,
      label: (n, runId) => labels[String(n)]!.replace("{runId}", String(runId)),
    };
    if (platform === "linux") LABELS[id] = sized;
    else (OTHER_LABELS[platform as ShapePlatform] ??= {})[id] = sized;
  }

function sizedFor(provider: string, platform: ShapePlatform, publicRepo: boolean) {
  if (provider === "github" && publicRepo && GITHUB_PUBLIC[platform])
    return GITHUB_PUBLIC[platform];
  const table = platform === "linux" ? LABELS : OTHER_LABELS[platform];
  return table?.[provider as ProviderId];
}

/** Whether a provider sells runners of a platform, at any size. */
export const sellsPlatform = (provider: string, platform: ShapePlatform) =>
  sizedFor(provider, platform, false) !== undefined;

/**
 * The label that gets a provider's smallest runner of a platform with at least `vcpus` vCPUs, or
 * null when it has none that big. `runId` is the run's id, which RunsOn labels carry. A public
 * repo counts GitHub's bigger standard runners.
 */
export function labelForShape(
  provider: string,
  platform: ShapePlatform,
  vcpus: number,
  { runId, publicRepo = false }: { runId: number; publicRepo?: boolean },
): string | null {
  const sized = sizedFor(provider, platform, publicRepo);
  const size = sized?.sizes.find((each) => each >= vcpus);
  return sized && size !== undefined ? sized.label(size, runId) : null;
}

/** The Linux x64 label for a provider's smallest runner with at least `vcpus` vCPUs, or null. */
export const labelForSize = (provider: string, vcpus: number, runId: number) =>
  labelForShape(provider, "linux", vcpus, { runId });
