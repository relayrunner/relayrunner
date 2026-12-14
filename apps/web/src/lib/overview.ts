// The Overview page's report (GET /api/overview, apps/api/src/reports/overview.ts).
import type { OverviewReport } from "@relayrunner/api-types";
import { api } from "@/lib/api";
import { providerInfo } from "@/lib/provider-catalog";

export type { OverviewReport };

export const OVERVIEW_DAYS = [
  { value: 7, label: "7 days" },
  { value: 30, label: "30 days" },
  { value: 90, label: "90 days" },
] as const;
export type OverviewDays = (typeof OVERVIEW_DAYS)[number]["value"];
export const DEFAULT_DAYS: OverviewDays = 30;

export function getOverview(days: OverviewDays) {
  return api<OverviewReport>(`/overview?days=${days}`);
}

const RUNNER_NAMES: Record<string, string> = {
  machine: "Your machines",
  github: "GitHub",
  "self-hosted": "Self-hosted",
  container: "Cloudflare Container",
  other: "Other",
};

/** A runner mix entry's name: "Your machines", "GitHub", or the provider's. */
export const runnerMixName = (runner: string) => RUNNER_NAMES[runner] ?? providerInfo(runner).name;
