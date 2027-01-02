// The routers New router offers to start from, grouped by what they're for.
//
// The notes compare each runner with GitHub's for that kind of job. They're medians of RunnersBench's
// daily runs from Dec 14, 2026 to Jan 1, 2027 (https://runnersbench.com, MIT licensed): 4 vCPU on
// Linux and the smallest Mac each provider has. Runners are in the order of those results.
import { HOSTED_PROVIDER_IDS, type HostedProviderId } from "@relayrunner/providers";
import type { RunnerStep } from "@relayrunner/runner-order";
import { providerInfo } from "@/lib/provider-catalog";

export const PRESET_GROUPS = ["Cost", "Stack", "Platform", "Job"] as const;

export type RouterPreset = {
  name: string;
  line: string;
  group: (typeof PRESET_GROUPS)[number];
  /** What its runners do best, when there's a number for it. */
  best?: string;
  steps: RunnerStep[];
  /** Each step's RunnersBench result, by its runner. */
  notes?: Partial<Record<RunnerStep["key"], string>>;
  /** Its notes are for Macs, which RunnersBench doesn't test at 4 vCPU like the rest. */
  mac?: true;
};

const MACHINE: RunnerStep = { key: "machine" };
const GITHUB: RunnerStep = { key: "github" };
const GITHUB_INCLUDED: RunnerStep = { key: "github", limit: { percent: 100 } };

/** Runners with no limit of their own. */
const uncapped = (...keys: HostedProviderId[]) => keys.map((key) => ({ key }) as RunnerStep);

/** Each runner up to `usd` a month. */
const upTo = (usd: number, ...keys: HostedProviderId[]) =>
  keys.map((key) => ({ key, spendLimit: { usd } }) as RunnerStep);

// Skipped while its usage can't be read, so a job can't run past the free minutes unseen.
const freeMinutes = (
  key: "github" | "blacksmith" | "checklane" | "groundbox" | "avrea",
): RunnerStep => ({
  key,
  limit: { percent: 100, strict: true },
});

export const ROUTER_PRESETS: RouterPreset[] = [
  {
    name: "free-minutes",
    line: "Every plan's free minutes",
    group: "Cost",
    best: "19,000 extra minutes",
    steps: [
      MACHINE,
      freeMinutes("github"),
      freeMinutes("blacksmith"),
      freeMinutes("checklane"),
      freeMinutes("groundbox"),
      freeMinutes("avrea"),
      // These can't count minutes, so each stops at about what its free ones cost at list price.
      ...upTo(9, "runloft"),
      ...upTo(6, "tuist"),
      ...upTo(2, "ubicloud"),
      // Its free plan stops on its own, so this only holds back a paid one. Last, as jobs wait once
      // the free hours are gone.
      ...upTo(1, "homemade"),
    ],
  },
  {
    name: "lowest-cost",
    line: "The smallest bill",
    group: "Cost",
    best: "Up to 58× cheaper",
    steps: [
      MACHINE,
      freeMinutes("github"),
      ...uncapped("heaven", "homemade", "instabox", "celesto", "jog"),
      GITHUB,
    ],
    notes: {
      heaven: "58× cheaper",
      homemade: "35× cheaper",
      instabox: "28× cheaper",
      celesto: "13× cheaper",
      jog: "12× cheaper",
    },
  },
  {
    name: "best-value",
    line: "Fast and cheap",
    group: "Cost",
    best: "2× faster, 7× cheaper",
    steps: [MACHINE, ...uncapped("heaven", "checklane", "jog"), GITHUB],
    notes: {
      heaven: "2.1× faster, 58× cheaper",
      checklane: "2.0× faster, 7.5× cheaper",
      jog: "1.8× faster, 12× cheaper",
    },
  },
  {
    name: "budget",
    line: "Stops at $30 a month",
    group: "Cost",
    best: "Up to 58× cheaper",
    steps: [MACHINE, freeMinutes("github"), ...upTo(10, "heaven", "celesto", "tuist")],
    notes: { heaven: "58× cheaper", celesto: "13× cheaper", tuist: "7× cheaper" },
  },
  {
    name: "node",
    line: "TypeScript, tests and linting",
    group: "Stack",
    best: "Up to 2.1× faster",
    steps: [MACHINE, ...uncapped("namespace", "starsling", "avrea", "luxor"), GITHUB],
    notes: {
      namespace: "2.1× faster",
      starsling: "2.0× faster",
      avrea: "2.0× faster",
      luxor: "1.9× faster",
    },
  },
  {
    name: "python",
    line: "Type checks, Ruff and pytest",
    group: "Stack",
    best: "Up to 2.5× faster",
    steps: [MACHINE, ...uncapped("avrea", "namespace", "checklane", "luxor"), GITHUB],
    notes: {
      avrea: "2.5× faster",
      namespace: "2.4× faster",
      checklane: "2.2× faster",
      luxor: "2.1× faster",
    },
  },
  {
    name: "docker",
    line: "Image builds",
    group: "Stack",
    best: "Up to 3× faster",
    steps: [...uncapped("blacksmith", "luxor", "avrea", "checklane"), GITHUB],
    notes: {
      blacksmith: "3.0× faster",
      luxor: "2.9× faster",
      avrea: "2.8× faster",
      checklane: "2.4× faster",
    },
  },
  {
    name: "native",
    line: "Rust, C and C++",
    group: "Stack",
    best: "Up to 2.6× faster",
    steps: [MACHINE, ...uncapped("namespace", "starsling", "luxor", "avrea"), GITHUB],
    notes: {
      namespace: "2.6× faster",
      starsling: "2.6× faster",
      luxor: "2.5× faster",
      avrea: "2.5× faster",
    },
  },
  {
    name: "macos",
    line: "iOS and Mac builds",
    group: "Platform",
    best: "Up to 5.7× faster",
    mac: true,
    // By what a run costs, as they're about as fast as each other.
    steps: [MACHINE, ...uncapped("groundbox", "tuist", "instabox", "avrea"), GITHUB],
    notes: {
      groundbox: "5.7× faster",
      tuist: "5.0× faster",
      instabox: "5.1× faster",
      avrea: "5.0× faster",
    },
  },
  {
    name: "arm",
    line: "Arm servers and images",
    group: "Platform",
    best: "Up to 1.7× faster",
    steps: [...uncapped("warpbuild", "depot", "flamewill"), GITHUB],
    notes: { warpbuild: "1.7× faster", depot: "1.4× faster", flamewill: "1.3× faster" },
  },
  {
    name: "agents",
    line: "Coding agents' pull requests",
    group: "Job",
    best: "Up to 7.5× cheaper",
    steps: [MACHINE, GITHUB_INCLUDED, ...uncapped("boat", "checklane", "ubicloud")],
    notes: { boat: "7.4× cheaper", checklane: "7.5× cheaper", ubicloud: "4.5× cheaper" },
  },
  {
    name: "release",
    line: "Deploys that can't wait",
    group: "Job",
    steps: [GITHUB_INCLUDED, ...uncapped("blacksmith")],
  },
  {
    name: "lite",
    line: "Checks that stay free",
    group: "Job",
    steps: [MACHINE, GITHUB_INCLUDED],
  },
];

/** Whether everyone can add the preset's runners: each provider is Live (Admin › Providers). */
export const isOffered = ({ steps }: { steps: RunnerStep[] }) =>
  steps.every(
    ({ key }) =>
      !HOSTED_PROVIDER_IDS.some((id) => id === key) ||
      providerInfo(key as HostedProviderId).status === "live",
  );
