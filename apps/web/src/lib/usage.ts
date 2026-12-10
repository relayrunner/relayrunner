import { api } from "@/lib/api";
import { rangeQuery, reportQuery, type TimeRange } from "@/lib/time-range";
import type {
  FreeCheckSavings,
  PlanUsage,
  RunFilters,
  UsageReport,
  UsageRow,
} from "@relayrunner/api-types";
export type { FreeCheckSavings, PlanUsage, UsageReport, UsageRow };

/** The workspace's finished jobs in a range, with the range before it for trends. */
export function getUsage(range: TimeRange, filters: RunFilters = {}) {
  return api<UsageReport>(`/usage?${reportQuery(range, { ...filters })}`);
}

/** The free checks' savings in a range. */
export function getCheckSavings(range: TimeRange) {
  return api<FreeCheckSavings>(`/usage/checks?${rangeQuery(range)}`);
}

/** "$0.074" under a dollar (a minute can cost $0.002), "$12.40" above. */
export function money(usd: number) {
  return usd > 0 && usd < 1 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}

/** "142" or "1,204" minutes. */
export function minutes(value: number) {
  return Math.round(value).toLocaleString();
}

/** The workspace's plan, its limits and what it used this month. */
export function getPlanUsage() {
  return api<PlanUsage>("/usage/plan");
}
