import { priceBook, runnerCatalog } from "@relayrunner/providers";
import { api } from "@/lib/api";
import {
  type RangeOptions,
  rangeQuery,
  reportQuery,
  resolveRange,
  type TimeRange,
} from "@/lib/time-range";
import { startOfDay, startOfHours, startOfWeek } from "@/lib/time-zone";
import { money } from "@/lib/usage";
import type {
  ProviderCounts,
  ProviderReport,
  ProviderRunner,
  ProvidersOverview,
  ProviderSummary,
  ProviderWorkflow,
  ShareBucket,
} from "@relayrunner/api-types";
export type {
  ProviderCounts,
  ProviderReport,
  ProviderRunner,
  ProvidersOverview,
  ProviderSummary,
  ProviderWorkflow,
  ShareBucket,
};
/** How a provider page shows its machine prices (components/machine-prices.tsx). */
export const PRICE_VIEWS = [
  { value: "grid", label: "Grid" },
  { value: "chart", label: "Chart" },
] as const;
export type PriceView = (typeof PRICE_VIEWS)[number]["value"];

/**
 * The ranges the provider pages and the Runners page's cloud table offer: as far back as the API
 * keeps each job (two months), starting on this month since that's when plans' minutes reset.
 */
export const PROVIDER_RANGES: RangeOptions = {
  presets: ["24h", "7d", "14d", "30d", "week", "lastweek", "month", "lastmonth"],
};
export const PROVIDER_DEFAULT_RANGE: TimeRange = "month";

export function getProviderReport(provider: string, range: TimeRange) {
  return api<ProviderReport>(`/providers/${provider}?${rangeQuery(range)}`);
}

/** How long each bar of the Providers page's minutes chart is. */
export type ChartPer = "hour" | "day" | "week";

/** The start of the bar `ms` falls in: the reader's hour, midnight, or start of their week. */
export const barStart = (per: ChartPer, ms: number) =>
  per === "hour" ? startOfHours(ms) : per === "week" ? startOfWeek(ms) : startOfDay(ms);

/**
 * Every provider the workspace's jobs ran on. With `chart`, also each one's minutes an hour, a day
 * or a week at a time from the reader's hour, midnight or start of their week, even for a rolling
 * range, and over the window before.
 */
export function getProvidersOverview(range: TimeRange, { chart }: { chart?: ChartPer } = {}) {
  if (!chart) return api<ProvidersOverview>(`/providers?${rangeQuery(range)}`);
  const { from } = resolveRange(range);
  const query = reportQuery(range, {
    origin: String(barStart(chart, from)),
    ...(chart !== "day" && { per: chart }),
  });
  return api<ProvidersOverview>(`/providers?${query}`);
}

/** The share of a runner type's jobs it started within a minute, or null when none had a wait. */
export const quickShare = ({ waits, quickStarts }: ProviderCounts) =>
  waits > 0 ? quickStarts / waits : null;

/** The estimated cost, or "—" when none of the jobs had a price. */
export const costText = ({ cost, jobs, unpricedJobs }: ProviderCounts) =>
  jobs > 0 && unpricedJobs === jobs ? "—" : money(cost);

export { rateName, rateText } from "@relayrunner/providers";

/** Every runner the provider sells, by system, priced from the report's list prices. */
export function reportCatalog({ provider, prices }: ProviderReport) {
  const rows = prices.flatMap(({ rate, history }) =>
    history.map(({ usd, from }) => ({ provider, rate, usd, from })),
  );
  return runnerCatalog(priceBook(rows), provider);
}
