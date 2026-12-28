// What a workspace's provider jobs cost in a UTC month, by provider and how they were paid for:
// the balance (a partner runner on RelayRunner's account), the workspace's own key, or its own
// subscription through the provider's labels. For Billing › Spend. job_timing holds the recent
// days and cost_day the ones rolled up out of it (src/ingest/cost-days.ts), so the month is the
// two added together; a rolled-up job is never in both.
import type { SpendMonth, SpendRow } from "@relayrunner/api-types";
import type { UsageMethod } from "@relayrunner/providers/catalog";
import type { Db } from "./db/index.ts";
import { USAGE_TYPE } from "./ingest/job-cost.ts";

const METHOD_OF: Record<number, UsageMethod> = {
  [USAGE_TYPE.credits]: "balance",
  [USAGE_TYPE.byok]: "byok",
  [USAGE_TYPE.subscription]: "subscription",
};
const TYPES = Object.keys(METHOD_OF).join(", ");

const SPEND_SQL = `
  select usage_type, provider, sum(jobs) as jobs, sum(cost) as cost from (
    select usage_type, coalesce(provider, '') as provider, count(*) as jobs,
      sum(coalesce(cost_micros, 0)) as cost
    from job_timing
    where installation_id = ?1 and completed_at >= ?2 and completed_at < ?3
      and usage_type in (${TYPES})
    group by usage_type, coalesce(provider, '')
    union all
    select usage_type, provider, sum(jobs), sum(cost_micros)
    from cost_day
    where installation_id = ?1 and day >= ?2 and day < ?3 and usage_type in (${TYPES})
    group by usage_type, provider
  )
  group by usage_type, provider`;

/** How many months back the tab offers, this one included. */
export const SPEND_MONTHS = 3;

const monthKey = (date: Date) => date.toISOString().slice(0, 7);

/** This UTC month and the ones before it the tab offers, newest first. */
export function spendMonths(now = new Date()): string[] {
  return Array.from({ length: SPEND_MONTHS }, (_, back) =>
    monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))),
  );
}

/** The spend of the installation's provider jobs that finished in `month` (YYYY-MM). */
export async function readSpend(
  db: Db,
  installationId: number,
  month: string,
  now = new Date(),
): Promise<SpendMonth> {
  const [year, m] = month.split("-").map(Number);
  const start = Date.UTC(year!, m! - 1, 1);
  const end = Date.UTC(year!, m!, 1);
  const { results } = await db.$client
    .prepare(SPEND_SQL)
    .bind(installationId, start, end)
    .all<{ usage_type: number; provider: string; jobs: number; cost: number }>();
  const totals: Record<UsageMethod, number> = { balance: 0, byok: 0, subscription: 0 };
  const rows: SpendRow[] = [];
  for (const row of results) {
    const method = METHOD_OF[row.usage_type];
    if (!method || !row.provider) continue;
    totals[method] += row.cost;
    rows.push({ provider: row.provider, method, jobs: row.jobs, costMicros: row.cost });
  }
  rows.sort((a, b) => b.costMicros - a.costMicros || b.jobs - a.jobs);
  return { month, months: spendMonths(now), totals, rows };
}
