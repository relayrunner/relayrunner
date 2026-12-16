// Ubicloud's billing API with a personal access token, for one project:
// GET /project/{id}/billing/invoice/current, from https://api.ubicloud.com (schema in
// openapi/openapi.yml in the ubicloud/ubicloud repo). An invoice lists what the project used this
// month, by GitHub installation (or repository) and runner size, with minutes and USD, but
// nothing per job or per day. So a sync keeps one row per month: its runner minutes and what
// they cost so far.
//
// A self-hosted Ubicloud has no billing: its billing routes answer 501 BillingNotEnabled.
import { MONTH_TOTAL_UNIT } from "@relayrunner/providers";
import {
  type AdapterContext,
  type BillingAdapter,
  type DailyUsage,
  date,
  num,
  ProviderApiError,
  ProviderAuthError,
  responseError,
  text,
  utcDay,
  type UsageWindow,
} from "./types.ts";

const BASE = "https://api.ubicloud.com";
const TIMEOUT_MS = 20_000;
// Every project gets this much runner credit a month, taken off runner minutes first.
const MONTHLY_RUNNER_CREDIT_USD = 2.5;

interface InvoiceItem {
  resource_type?: string;
  amount?: number;
  cost?: number;
}

export interface UbicloudInvoice {
  id?: string;
  status?: string;
  begin_time?: string;
  end_time?: string;
  items?: InvoiceItem[];
}

async function get<T>(ctx: AdapterContext, path: string): Promise<T> {
  const project = ctx.options.project;
  if (!project) throw new ProviderApiError("Add the Ubicloud project ID.");
  // Called unbound: as `ctx.fetch(...)` the Workers runtime's fetch throws "Illegal invocation".
  const send = ctx.fetch;
  const response = await send(`${BASE}/project/${project}${path}`, {
    headers: { authorization: `Bearer ${ctx.token}`, accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.ok) return (await response.json()) as T;
  // Ubicloud answers an unknown or expired token with 419.
  if (response.status === 419)
    throw new ProviderAuthError(`419 from api.ubicloud.com: invalid token`);
  if (response.status === 501)
    throw new ProviderApiError("Billing isn't enabled on this Ubicloud, as on a self-hosted one.");
  throw await responseError(response);
}

/** A month's runner minutes and what they cost after the monthly runner credit. */
export function ubicloudMonth(invoice: UbicloudInvoice): DailyUsage | null {
  const begin = date(invoice.begin_time);
  if (!begin) return null;
  const items = invoice.items ?? [];
  const runner = items.filter((item) => item.resource_type === "GitHubRunnerMinutes");
  const minutes = runner.reduce((sum, item) => sum + (num(item.amount) ?? 0), 0);
  const minutesCost = runner.reduce((sum, item) => sum + (num(item.cost) ?? 0), 0);
  // Concurrency and cache storage are part of the CI bill too.
  const otherCost = items
    .filter((item) => item.resource_type?.startsWith("GitHub") && !runner.includes(item))
    .reduce((sum, item) => sum + (num(item.cost) ?? 0), 0);
  const credit = Math.min(MONTHLY_RUNNER_CREDIT_USD, minutesCost);
  return {
    day: utcDay(begin),
    unit: MONTH_TOTAL_UNIT,
    quantity: Math.round(minutes),
    costUsd: Math.round((minutesCost - credit + otherCost) * 1000) / 1000,
  };
}

/** The finished invoices for months the window reaches into before the current one. */
async function earlierInvoices(ctx: AdapterContext, window: UsageWindow, before: Date) {
  if (window.start >= before) return [];
  const { items } = await get<{ items?: UbicloudInvoice[] }>(ctx, "/billing/invoice");
  const wanted = (items ?? []).filter((invoice) => {
    const begin = date(invoice.begin_time);
    const end = date(invoice.end_time);
    return text(invoice.id) && begin && end && begin < before && end > window.start;
  });
  // The list has no line items: each invoice is read on its own.
  return Promise.all(
    wanted.map((invoice) => get<UbicloudInvoice>(ctx, `/billing/invoice/${invoice.id}`)),
  );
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

  async usage(ctx, window: UsageWindow) {
    const current = await get<UbicloudInvoice>(ctx, "/billing/invoice/current");
    const begin = date(current.begin_time) ?? window.end;
    const invoices = [...(await earlierInvoices(ctx, window, begin)), current];
    return { jobs: [], days: invoices.flatMap((invoice) => ubicloudMonth(invoice) ?? []) };
  },
};
