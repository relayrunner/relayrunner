// The plans each provider sells for GitHub Actions: what a month costs, what it includes and how
// the plans differ. The dashboard lists runner clouds by their cheapest plan for real CI and shows every plan
// on the provider's page, next to its machine prices. Nothing tells RelayRunner which plan a
// workspace is on, so jobs are still priced from the price list (prices.ts), and the per-minute
// price shown beside a plan is read from it too. A plan's allowances (what it includes each month)
// come off that price on the Overview, where includedAllowances can tell which plan applies.
//
// These live in code only as a small starting point. They will move to the database, so plans can
// be edited without a deploy and a workspace's own plan can be saved against them.
import { BASE_BOOK, listRate } from "./prices.ts";
import {
  CATALOG,
  type CatalogId,
  isCatalogId,
  type PlansManifest,
} from "@relayrunner/provider-catalog";
import { PROVIDER_IDS } from "./ids.ts";
import type { ProviderId } from "./index.ts";

export const PLATFORMS = ["x64", "arm", "mac", "win"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** What a plan includes each month, as numbers: minutes, or a dollar credit (`usd`). */
export interface Allowance {
  minutes?: number;
  usd?: number;
  /**
   * How a job uses the minutes: one per minute of job time, 2 vCPU minutes (a 4 vCPU minute uses
   * 2), or in proportion to its price at the 2 vCPU Linux runner's.
   */
  unit?: "minute" | "vcpu" | "price";
  /** The systems it covers, when not every one. */
  platforms?: readonly Platform[];
  /** Systems whose minutes use it faster than `unit` counts, and by how much. */
  multipliers?: Partial<Record<Platform, number>>;
}

export interface ProviderPlan {
  /** The plan's name, as the provider calls it. */
  name: string;
  /**
   * USD a month before any usage. Null when the provider prices it on request; left out where the
   * plan isn't bought for CI (GitHub's).
   */
  feeUsd?: number | null;
  /** What it includes for CI each month, in the provider's terms ("3,000 min", "$10 credit"). */
  included: string;
  /** `included` as numbers, for what RelayRunner counts. Several when systems have their own. */
  allowances?: readonly Allowance[];
  /** What sets it apart from the provider's other plans (job-start limits, sizes), when anything. */
  limits?: string;
  /**
   * A free trial, or a free tier too small for real CI (one machine at a time), so the list's
   * Starts at skips it and shows the plan people need.
   */
  trial?: boolean;
}

export interface ProviderPlans {
  /** Cheapest first. The first is the one the list shows. */
  plans: readonly ProviderPlan[];
  /** What the limits column means for this provider, such as "Job starts". */
  limitsLabel?: string;
  /** A line under the plans: what's true of all of them. */
  note?: string;
  platforms: readonly Platform[];
  /** Where to sign up and connect the provider's GitHub App. */
  connectUrl?: string;
  /** USD for a 2 vCPU Linux minute, for providers the price list doesn't have. */
  perMinute?: number;
  /**
   * What you get without paying anything, recurring or once ("3,000 min a month", "$10 once, at
   * sign-up"). Left out when there's nothing free beyond a trial.
   */
  free?: string;
  /** Days of free trial on a paid plan, when there is one. */
  trialDays?: number;
  /** The page these were read from, and when. */
  source: string;
  checked: string;
}

/**
 * Plans for the third-party runner clouds you add by connecting their GitHub App and using their
 * label, plus GitHub's own. Read from each provider's pricing page on `checked`.
 */
// GitHub's own. The runner clouds' come from their plans.json.
const CODE_PLANS: Partial<Record<Exclude<ProviderId, CatalogId>, ProviderPlans>> = {
  github: {
    plans: [
      { name: "Free", included: "$12 a month, about 2,000 Linux min" },
      { name: "Pro", included: "$18 a month, about 3,000 Linux min" },
      { name: "Team", included: "$18 a month, about 3,000 Linux min" },
      { name: "Enterprise Cloud", included: "$300 a month, about 50,000 Linux min" },
    ],
    note: "Each plan includes a dollar amount of runner time in private repositories, reset every billing cycle. Standard runners are free in public repositories.",
    platforms: ["x64", "arm", "mac", "win"],
    free: "2,000 min a month",
    source: "https://docs.github.com/en/billing/concepts/product-billing/github-actions",
    checked: "2026-11-29",
  },
};

function withoutSchema(manifest: PlansManifest | undefined): ProviderPlans | undefined {
  if (!manifest) return undefined;
  const { $schema: _, ...plans } = manifest;
  return plans;
}

export const PLANS = Object.fromEntries(
  PROVIDER_IDS.flatMap((id) => {
    const plans = isCatalogId(id) ? withoutSchema(CATALOG[id].plans) : CODE_PLANS[id];
    return plans ? [[id, plans]] : [];
  }),
) as Partial<Record<ProviderId, ProviderPlans>>;

/** The runner clouds the Providers page offers to add: GitHub's own runners need no adding. */
export const RUNNER_CLOUD_IDS = (Object.keys(PLANS) as ProviderId[]).filter(
  (id) => id !== "github",
);

export const providerPlans = (provider: string): ProviderPlans | undefined =>
  Object.hasOwn(PLANS, provider) ? PLANS[provider as ProviderId] : undefined;

/**
 * What a provider's plan includes each month: the named plan's, or when no plan is named, the first
 * plan's as long as no plan costs a fee, so every account is on it. None for a paid plan nothing
 * names, or for GitHub, whose minutes depend on the account's plan (actions-billing.ts).
 */
export function includedAllowances(provider: string, plan?: string | null): readonly Allowance[] {
  const plans = providerPlans(provider)?.plans;
  if (!plans || provider === "github") return [];
  const named = plan ? plans.find((p) => p.name.toLowerCase() === plan.toLowerCase()) : undefined;
  if (named) return named.allowances ?? [];
  if (plan || plans.some((p) => (p.feeUsd ?? 0) > 0)) return [];
  return plans[0]!.allowances ?? [];
}

/** USD for a 2 vCPU Linux minute at list price, or null when unknown. */
export function twoVcpuMinute(provider: string): number | null {
  // The 2 vCPU Linux runner a runner cloud's per-minute price is quoted for.
  const label = isCatalogId(provider) ? CATALOG[provider].runners.quote : undefined;
  if (label) return listRate(BASE_BOOK, provider as ProviderId, label);
  return providerPlans(provider)?.perMinute ?? null;
}

/**
 * What the cheapest plan you can run real CI on costs a month: "$20/mo", or "Pay as you go" when
 * usage is all you pay. Trials and one-machine free tiers don't count.
 */
export function startsAt({ plans }: ProviderPlans): string {
  const fee = (plans.find((plan) => !plan.trial) ?? plans[0]!).feeUsd;
  return fee ? `$${fee.toLocaleString("en-US")}/mo` : "Pay as you go";
}
