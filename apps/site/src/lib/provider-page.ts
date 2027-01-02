// Integration detail pages use the shared runner catalog.
import {
  limitLines,
  monthlyAllowances,
  providerPlans,
  twoVcpuMinute,
  type Platform,
  type ProviderPlan,
} from "@relayrunner/providers";
import {
  cellKey,
  minuteText,
  RUNNER_TABLE_ROWS,
  TABLE_SIZES,
  type RunnerCell,
  type TablePlatform,
} from "@relayrunner/providers/runner-table";
import type { IntegrationId } from "./integrations";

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

const SYSTEMS: Record<TablePlatform, Platform> = {
  linux: "x64",
  arm: "arm",
  windows: "win",
  macos: "mac",
};

export interface MachineRow {
  system: Platform;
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
    if (cells.some(Boolean))
      rows.push({ system: SYSTEMS[platform], platform: PLATFORM_WORDS[platform], cells });
  }
  const mac = row.cells[cellKey("macos", 2)];
  if (mac) rows.push({ system: SYSTEMS.macos, platform: PLATFORM_WORDS.macos, cells: mac });
  return rows;
}

/** Use the machine table's rates. Some providers only publish a single base rate. */
export function runnerPrices(id: IntegrationId, machines: MachineRow[]) {
  const plans = providerPlans(id);
  const choices = machines.flatMap(({ platform, system, cells }) =>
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
        : id === "boat" && vcpus >= 8
          ? `Needs Boat's $${vcpus >= 16 ? 250 : 100} plan or higher`
          : NEEDS_FIRST[id];
      return [
        {
          runner: `${vcpus} vCPU · ${platform}`,
          platform,
          system,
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
      system: "x64" as const,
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
    return {
      // "$20 plan" says no more than its price does.
      name: plan.name.startsWith("$") || plan.name === String(plan.feeUsd) ? undefined : plan.name,
      fee,
      per,
      included: plan.included,
      bullets: limitLines(plan, plans.limitsLabel),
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
    alone: "The Starter plan runs up to 250 vCPUs at once, and the rest wait their turn.",
  },
  beam: {
    alone: "The Developer plan runs up to 30 vCPUs at once, and the rest wait their turn.",
  },
  checklane: {
    alone: "An organization starts with 32 vCPUs at once, and the rest wait their turn.",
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

// Convert the plan's monthly pool into minutes on this runner at build time.
// The browser only needs these numbers, not the provider price book.
export function estimatePlans(
  id: IntegrationId,
  { system, vcpus, usd }: ReturnType<typeof runnerPrices>[number],
) {
  const plans = providerPlans(id)?.plans ?? [];
  if (!usd || !plans.some((p) => monthlyAllowances(p).length)) return [];
  return plans.flatMap((plan) => {
    const hobby = id === "homemade" && plan.name === "Hobby";
    if (hobby && vcpus > 2) return [];
    if (id === "namespace" && plan.name === "Developer" && system === "win") return [];
    const capped = hobby || (id === "tuist" && plan.name === "Air");
    const allowances = monthlyAllowances(plan);
    if (!allowances.length && !(id === "namespace" && plan.name === "Developer")) return [];
    const pool = allowances.find((p) => !p.platforms || p.platforms.includes(system));
    const base = pool?.unit === "price" ? twoVcpuMinute(id) : null;
    const units =
      pool?.unit === "vcpu" || (pool?.unit === "price" && !base)
        ? vcpus / 2
        : base
          ? usd / base
          : 1;
    const covered =
      pool?.usd !== undefined
        ? pool.usd / usd
        : (pool?.minutes ?? 0) / (units * (pool?.multipliers?.[system] ?? 1));
    return [{ name: plan.name, fee: plan.feeUsd ?? 0, covered, credit: pool?.usd, capped }];
  });
}
