// Ubicloud's billing API with a personal access token, for one project:
// GET /project/{id}/billing/invoice/current, from https://api.ubicloud.com (schema in
// openapi/openapi.yml in the ubicloud/ubicloud repo). An invoice lists what the project used this
// month, by GitHub installation (or repository) and runner size, with minutes and USD, but
// nothing per job or per day. So a sync keeps one row per month: its runner minutes and what
// they cost so far.
//
// A self-hosted Ubicloud has no billing: its billing routes answer 501 BillingNotEnabled.
import {
  type AdapterContext,
  type BillingAdapter,
  type DailyUsage,
  date,
  MONTH_TOTAL_UNIT,
  num,
  ProviderApiError,
  ProviderAuthError,
  requestJson,
  text,
  utcDay,
} from "./types.ts";

const BASE = "https://api.ubicloud.com";
// Every project gets this much runner credit a month, taken off runner minutes first.
const MONTHLY_RUNNER_CREDIT_USD = 2.5;

interface UbicloudInvoice {
  begin_time?: string;
  items?: { resource_type?: string; amount?: number; cost?: number }[];
}

function statusError(status: number) {
  // Ubicloud answers an unknown or expired token with 419.
  if (status === 419) return new ProviderAuthError("419 from api.ubicloud.com: invalid token");
  if (status === 501)
    return new ProviderApiError("Billing isn't enabled on this Ubicloud, as on a self-hosted one.");
  return undefined;
}

function get<T>(ctx: AdapterContext, path: string) {
  const project = ctx.options.project;
  if (!project) throw new ProviderApiError("Add the Ubicloud project ID.");
  return requestJson<T>(ctx, `${BASE}/project/${project}${path}`, { statusError });
}

/** A month's runner minutes and what CI cost, after the monthly runner credit. */
function ubicloudMonth(invoice: UbicloudInvoice): DailyUsage | null {
  const begin = date(invoice.begin_time);
  if (!begin) return null;
  let minutes = 0;
  let minutesCost = 0;
  // Concurrency and cache storage are part of the CI bill too.
  let otherCost = 0;
  for (const item of invoice.items ?? []) {
    const cost = num(item.cost) ?? 0;
    if (item.resource_type === "GitHubRunnerMinutes") {
      minutes += num(item.amount) ?? 0;
      minutesCost += cost;
    } else if (item.resource_type?.startsWith("GitHub")) otherCost += cost;
  }
  const credit = Math.min(MONTHLY_RUNNER_CREDIT_USD, minutesCost);
  return {
    day: utcDay(begin),
    unit: MONTH_TOTAL_UNIT,
    quantity: Math.round(minutes),
    costUsd: Math.round((minutesCost - credit + otherCost) * 1000) / 1000,
  };
}

export const ubicloud: BillingAdapter = {
  async verify(ctx) {
    // The project names the account; listing invoices proves the token can see billing.
    const [project] = await Promise.all([
      get<{ name?: string }>(ctx, ""),
      get<unknown>(ctx, "/billing/invoice"),
    ]);
    return { accountName: text(project.name) };
  },

  // Only this month: the dashboard shows nothing older, and a finished month never changes.
  async usage(ctx) {
    const current = await get<UbicloudInvoice>(ctx, "/billing/invoice/current");
    return { jobs: [], days: [ubicloudMonth(current)].flatMap((month) => month ?? []) };
  },
};
