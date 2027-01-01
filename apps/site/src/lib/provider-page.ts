// Integration detail pages use the shared runner catalog and the RunnersBench snapshot.
import { providerPlans, type ProviderPlan } from "@relayrunner/providers";
import {
  cellKey,
  minuteText,
  RUNNER_TABLE_ROWS,
  TABLE_SIZES,
  type RunnerCell,
  type TablePlatform,
} from "@relayrunner/providers/runner-table";
import bench from "../data/runnersbench.json";
import type { IntegrationId } from "./integrations";

/** When the benchmark snapshot was taken, as the page says it. */
export const BENCH_AS_OF = "November 30, 2026";
export const BENCH_URL = bench.source;

type Metric = "apt_install" | "cache_restore" | "redis_build" | "docker_cold" | "seq_write";
type BenchRunner = (typeof bench.runners)[number];

const runnerOf = (provider: string, platform: "x64" | "macos"): BenchRunner | undefined =>
  bench.runners.find((runner) => runner.provider === provider && runner.platform === platform);

const value = (runner: BenchRunner | undefined, key: Metric | "redis_cost") =>
  (runner?.medians as Record<string, number | null> | undefined)?.[key] ?? null;

function buildCost(runner: BenchRunner, github: BenchRunner) {
  const ours = value(runner, "redis_cost");
  const theirs = value(github, "redis_cost");
  return ours === null || theirs === null ? "" : ` · $${ours} vs $${theirs} per build`;
}

export interface BenchRow {
  label: string;
  /** The machines compared, such as "linux x64 · 4 vCPU". */
  tag: string;
  provider: number;
  github: number;
  unit: "s" | "MB/s";
  /** Higher is better (throughput) rather than lower (seconds). */
  higher: boolean;
  /** How many times better or worse, at least 1. */
  ratio: number;
  better: boolean;
}

const TIME_ROWS: { key: Metric; label: string }[] = [
  { key: "redis_build", label: "Compile Redis" },
  { key: "docker_cold", label: "Docker build, cold cache" },
  { key: "cache_restore", label: "Restore actions/cache" },
  { key: "apt_install", label: "apt-get install" },
];

/** Providers whose page also shows sequential writes, because it's what they're known for. */
const WRITE_ROWS = new Set<IntegrationId>(["ubicloud"]);

function benchRow(
  label: string,
  tag: string,
  provider: number,
  github: number,
  unit: BenchRow["unit"],
): BenchRow {
  const higher = unit !== "s";
  const better = higher ? provider > github : provider < github;
  const ratio = higher ? provider / github : github / provider;
  return {
    label,
    tag,
    provider,
    github,
    unit,
    higher,
    ratio: better ? ratio : 1 / ratio,
    better,
  };
}

/** The provider's RunnersBench results next to GitHub-hosted's, with build cost when available. Empty when it wasn't benched. */
export function benchRows(id: IntegrationId): {
  time: BenchRow[];
  throughput: BenchRow[];
} {
  const empty = { time: [], throughput: [] };
  if (id === "github") return empty;
  const ours = runnerOf(id, "x64");
  const github = runnerOf("github", "x64")!;
  const time: BenchRow[] = [];
  if (ours) {
    const tag =
      ours.vcpus === github.vcpus
        ? `Linux x64 · ${ours.vcpus} vCPU each`
        : `Linux x64 · ${ours.vcpus} vs ${github.vcpus} vCPU`;
    for (const { key, label } of TIME_ROWS) {
      const a = value(ours, key);
      const b = value(github, key);
      if (a !== null && b !== null)
        time.push(
          benchRow(label, tag + (key === "redis_build" ? buildCost(ours, github) : ""), a, b, "s"),
        );
    }
  }
  const mac = runnerOf(id, "macos");
  const githubMac = runnerOf("github", "macos")!;
  const macA = value(mac, "redis_build");
  const macB = value(githubMac, "redis_build");
  if (mac && macA !== null && macB !== null) {
    time.push(
      benchRow(
        "Compile Redis · macOS",
        `macOS · ${mac.vcpus} vs ${githubMac.vcpus} vCPU` + buildCost(mac, githubMac),
        macA,
        macB,
        "s",
      ),
    );
  }
  const throughput: BenchRow[] = [];
  const writeA = value(ours, "seq_write");
  const writeB = value(github, "seq_write");
  if (ours && WRITE_ROWS.has(id) && writeA !== null && writeB !== null) {
    throughput.push(
      benchRow("Sequential write", `linux x64 · ${ours.vcpus} vCPU`, writeA, writeB, "MB/s"),
    );
  }
  return { time, throughput };
}

const rowOf = (id: string) => RUNNER_TABLE_ROWS.find((row) => row.id === id);

function cellOf(
  id: string,
  platform: TablePlatform,
  vcpus: 2 | 4 | 8 | 16,
): RunnerCell | undefined {
  return rowOf(id)?.cells[cellKey(platform, vcpus)];
}

const PLATFORM_WORDS: Record<TablePlatform, string> = {
  linux: "Linux x64",
  arm: "Linux Arm",
  windows: "Windows",
  macos: "macOS",
};

export interface MachineRow {
  platform: string;
  /** One cell per size in TABLE_SIZES, or a single runner for macOS. */
  cells: (RunnerCell | null)[] | RunnerCell;
}

/** Every runner the price list has for the provider, by platform and size. */
export function machineRows(id: IntegrationId): MachineRow[] {
  const row = rowOf(id);
  if (!row) return [];
  const rows: MachineRow[] = [];
  for (const platform of ["linux", "arm", "windows"] as const) {
    const cells = TABLE_SIZES.map((size) => row.cells[cellKey(platform, size)] ?? null);
    if (cells.some(Boolean)) rows.push({ platform: PLATFORM_WORDS[platform], cells });
  }
  const mac = row.cells[cellKey("macos", 2)];
  if (mac) rows.push({ platform: PLATFORM_WORDS.macos, cells: mac });
  return rows;
}

/** Use the machine table's rates. Some providers only publish a single base rate. */
export function runnerPrices(id: IntegrationId, machines: MachineRow[]) {
  const plans = providerPlans(id);
  const choices = machines.flatMap(({ platform, cells }) =>
    (Array.isArray(cells) ? cells : [cells]).flatMap((cell) => {
      if (!cell) return [];
      const { vcpus, usd } = cell;
      // The larger House and Boat sizes require a higher subscription.
      const plan =
        id === "house"
          ? plans?.plans.find((p) => p.feeUsd === (vcpus >= 16 ? 250 : vcpus >= 8 ? 100 : 20))
          : undefined;
      const needs = plan
        ? `The minimum plan for this runner costs $${plan.feeUsd} per month and includes ${plan.included}. Organizations pay per member.`
        : id === "boat" && vcpus >= 16
          ? "Needs Boat's $100 plan or higher"
          : NEEDS_FIRST[id];
      return [
        {
          runner: `${vcpus} vCPU · ${platform}`,
          platform,
          vcpus,
          usd,
          price: minuteText(usd),
          needs,
        },
      ];
    }),
  );
  if (choices.length) return choices;
  const rate = plans?.perMinute;
  return [
    {
      runner: rate ? "2 vCPU · Linux x64" : "",
      price: rate ? minuteText(rate) : null,
      platform: "Linux x64",
      vcpus: 2,
      usd: rate ?? null,
      needs: NEEDS_FIRST[id],
    },
  ];
}

export interface PlanCard {
  name?: string;
  fee: string;
  per?: string;
  included: string;
  bullets: string[];
  tag?: string;
}

const feeOf = (plan: ProviderPlan) =>
  plan.feeUsd === null
    ? { fee: "Custom", per: "contact sales" }
    : plan.feeUsd
      ? { fee: `$${plan.feeUsd.toLocaleString("en-US")}`, per: "a month" }
      : plan.feeUsd === 0
        ? { fee: "$0", per: "a month" }
        : { fee: "Included", per: undefined };

/** The provider's plans as cards, or none when it sells only one. */
export function planCards(id: IntegrationId): {
  cards: PlanCard[];
  note?: string;
} {
  const plans = providerPlans(id);
  if (!plans || plans.plans.length < 2 || id === "github") return { cards: [] };
  const entry = plans.plans.find((plan) => !plan.trial) ?? plans.plans[0]!;
  const tagEntry = (entry.feeUsd ?? 0) > 0 || plans.plans[0] !== entry;
  const cards = plans.plans.map((plan) => {
    const { fee, per } = feeOf(plan);
    const bullets = plan.limits
      ? [plans.limitsLabel ? `${plans.limitsLabel}: ${plan.limits}` : plan.limits]
      : [];
    return {
      // "$20 plan" says no more than its price does.
      name: plan.name.startsWith("$") || plan.name === String(plan.feeUsd) ? undefined : plan.name,
      fee,
      per,
      included: plan.included,
      bullets,
      tag: plan === entry && tagEntry ? "Minimum for CI" : plan.trial ? "Trial" : undefined,
    };
  });
  return { cards, note: plans.note };
}

/** What the YAML diff asks the relay for, and which of the provider's runners that gets. */
export function shapeExample(id: IntegrationId) {
  const linux = cellOf(id, "linux", 4) ?? cellOf(id, "linux", 2);
  if (linux)
    return {
      inputs: ["os: linux", `cpus: ${linux.vcpus}`],
      label: linux.label,
    };
  const arm = cellOf(id, "arm", 4) ?? cellOf(id, "arm", 2);
  if (arm) return { inputs: ["arch: arm64", `cpus: ${arm.vcpus}`], label: arm.label };
  return { inputs: ["os: linux", "cpus: 4"], label: null };
}

/** Where the provider stops taking jobs on its own, in its own words. */
export const LIMITS: Partial<Record<IntegrationId, { alone: string }>> = {
  boat: {
    alone: "The $20 plan runs 100 sandboxes at once, and the rest wait their turn.",
  },
  groundbox: {
    alone: "The Free plan runs 20 jobs at once, and the rest wait their turn.",
  },
  luxor: {
    alone: "The free Starter plan runs 5 jobs at once, and the rest wait their turn.",
  },
  beam: {
    alone: "The Developer plan runs up to 30 vCPUs at once, and the rest wait their turn.",
  },
  checklane: {
    alone: "An organization runs up to 64 vCPUs at once, and the rest wait their turn.",
  },
};

/** What the provider needs before it runs a job, at the foot of the price card. */
const NEEDS_FIRST: Partial<Record<IntegrationId, string>> = {
  "runs-on": "Runner costs depend on your AWS usage.",
  boat: "Needs Boat's $20 plan or higher",
  ubicloud: "Needs a card on file with Ubicloud",
  flamewill: "Needs a GitHub organization and $10 of credit",
  starsling: "Needs a GitHub organization",
  monkci: "Needs a GitHub organization",
  latchkey: "Needs a GitHub organization",
  lizard: "Needs a GitHub organization",
  homemade: "Needs a GitHub organization",
  heaven: "Needs funds in your Heaven balance",
  tuist: "Needs a GitHub organization",
  beam: "Needs Beam's $20 plan or higher",
  berrybox: "Needs a GitHub organization and a private repo",
  jog: "Needs prepaid credit and a private repo",
  bead: "Needs prepaid credit",
  zipline: "Needs a GitHub organization",
};
