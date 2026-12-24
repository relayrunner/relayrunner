// Ubicloud's billing API with a personal access token, for one project:
// GET /project/{id}/billing/invoice/current, from https://api.ubicloud.com (schema in
// openapi/openapi.yml in the ubicloud/ubicloud repo). An invoice lists what the project used this
// month, by GitHub installation (or repository) and runner size, with minutes and USD, but
// nothing per job. So a sync keeps one row per month: its runner minutes and what they cost so
// far, and the same for the workspace's own GitHub account, which each line names.
//
// A self-hosted Ubicloud has no billing: its billing routes answer 501 BillingNotEnabled.
import { reportedResetDay } from "@relayrunner/runner-order";
import {
  ACCOUNT_MONTH_UNIT,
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

interface UbicloudItem {
  resource_type?: string;
  resource_name?: string;
  amount?: number;
  cost?: number;
}

interface UbicloudInvoice {
  begin_time?: string;
  // The first moment after the invoice's month.
  end_time?: string;
  items?: UbicloudItem[];
}

// The GitHub account a CI line is for. Runner minutes are named "Daily Usage <day> (<account>)",
// or "(<account>/<repo>)" on a project billed by repository; cache storage by "<account>/<repo>".
function itemAccount(name: string | undefined) {
  const named = /\(([^()]+)\)\s*$/.exec(name ?? "")?.[1] ?? name ?? "";
  return named.split("/")[0]!.toLowerCase();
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

interface Tally {
  minutes: number;
  minutesCost: number;
  // Concurrency and cache storage are part of the CI bill too.
  otherCost: number;
}

const tally = (): Tally => ({ minutes: 0, minutesCost: 0, otherCost: 0 });

/**
 * This month's runner minutes and what CI cost after the monthly runner credit: for the whole
 * project, and for `account` alone when given. The credit comes off the project's runner minutes,
 * so an account gets its share of it.
 */
function ubicloudMonth(invoice: UbicloudInvoice, account?: string): DailyUsage[] {
  const begin = date(invoice.begin_time);
  if (!begin) return [];
  const project = tally();
  const own = tally();
  const login = account?.toLowerCase();
  const add = (into: Tally, item: UbicloudItem, cost: number) => {
    if (item.resource_type === "GitHubRunnerMinutes") {
      into.minutes += num(item.amount) ?? 0;
      into.minutesCost += cost;
    } else into.otherCost += cost;
  };
  for (const item of invoice.items ?? []) {
    if (!item.resource_type?.startsWith("GitHub")) continue;
    const cost = num(item.cost) ?? 0;
    add(project, item, cost);
    if (login && itemAccount(item.resource_name) === login) add(own, item, cost);
  }
  const credit = Math.min(MONTHLY_RUNNER_CREDIT_USD, project.minutesCost);
  const row = (unit: string, { minutes, minutesCost, otherCost }: Tally, creditUsd: number) => ({
    day: utcDay(begin),
    unit,
    quantity: Math.round(minutes),
    costUsd: Math.round((minutesCost - creditUsd + otherCost) * 1000) / 1000,
  });
  if (!login) return [row(MONTH_TOTAL_UNIT, project, credit)];
  const share = project.minutesCost ? own.minutesCost / project.minutesCost : 0;
  return [row(MONTH_TOTAL_UNIT, project, credit), row(ACCOUNT_MONTH_UNIT, own, credit * share)];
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
    return {
      jobs: [],
      days: ubicloudMonth(current, ctx.account),
      resetDay: reportedResetDay(date(current.begin_time), date(current.end_time)),
    };
  },
};
