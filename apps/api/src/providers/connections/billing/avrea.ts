// Avrea's billing API with an organization service token (avt_) that has only the billing_usage
// read grant (`avr service-token create --billing-usage`, added to Avrea's CLI on 2026-12-08; adding
// the grant needs billing management in the organization).
//
// A service token is bound to one organization, and every route takes the organization's ID
// (org-…), never its slug: GET /service-tokens/self says which. Then
// GET /orgs/{id}/billing/current-usage gives the billing period so far as totals: no jobs and no
// days. So a sync keeps one row per month, like Ubicloud's. Avrea answers 404, not 403, for
// anything the token can't reach, so a 404 there means the token lacks the billing_usage grant.
//
// Neither route is in Avrea's published OpenAPI (api.avrea.com/openapi.json) yet: /service-tokens/self
// is in their CLI (github.com/avrea-com/cli, client/token.go). Both answers were checked against a
// real token on 2026-12-16, but only on an organization with no usage, so the shape of a usage
// line is still a guess.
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

const BASE = "https://api.avrea.com";

interface AvreaTokenSelf {
  organization_id?: string;
  grants?: { resource_type?: string; access_level?: string }[];
}

interface AvreaUsageLine {
  description?: string;
  unit?: string;
  quantity?: number | string;
  minutes?: number | string;
  amount_cents?: number | string;
}

interface AvreaCurrentUsage {
  period_start?: string;
  period_end?: string;
  total_cents?: number | string;
  subtotal_cents?: number | string;
  credit_cents?: number | string;
  tax_cents?: number | string;
  usage_lines?: AvreaUsageLine[];
  free_tier_minutes_total?: number | string;
  free_tier_minutes_remaining?: number | string;
  free_tier_cents_total?: number | string;
  free_tier_cents_remaining?: number | string;
}

const BILLING_GRANT = "billing_usage";

/** The organization the token is bound to. */
async function organizationId(ctx: AdapterContext) {
  const self = await requestJson<AvreaTokenSelf>(ctx, `${BASE}/service-tokens/self`, {
    // Only a service token can read itself: a personal API key gets 403.
    statusError: (status) =>
      status === 403
        ? new ProviderAuthError(
            "Avrea needs an organization service token (avt_), not a personal key.",
          )
        : undefined,
  });
  const id = text(self.organization_id);
  if (!id) throw new ProviderApiError("Avrea didn't say which organization the token is for.");
  // Older API revisions answer without grants; then current-usage's own answer says.
  if (self.grants && !self.grants.some((grant) => grant.resource_type === BILLING_GRANT))
    throw new ProviderAuthError(
      "This Avrea token doesn't have the billing usage grant. Make one with --billing-usage.",
    );
  return id;
}

async function currentUsage(ctx: AdapterContext) {
  const id = await organizationId(ctx);
  const body = await requestJson<AvreaCurrentUsage | { data?: AvreaCurrentUsage }>(
    ctx,
    `${BASE}/orgs/${encodeURIComponent(id)}/billing/current-usage`,
    {
      statusError: (status) =>
        status === 404
          ? new ProviderAuthError(
              "Avrea won't show this token the billing usage. Make one with --billing-usage.",
            )
          : undefined,
    },
  );
  // Avrea's billing routes wrap their record in `data`.
  return ("data" in body && body.data ? body.data : body) as AvreaCurrentUsage;
}

const isMinutes = (unit: string | undefined) => /min/i.test(unit ?? "");

/**
 * Runner minutes in the period: from the usage lines that count minutes, and at least the free-tier
 * minutes used, which covers usage Avrea doesn't bill and so lists no line for.
 */
function periodMinutes(usage: AvreaCurrentUsage) {
  let minutes = 0;
  for (const line of usage.usage_lines ?? []) {
    const counted = num(line.minutes) ?? (isMinutes(line.unit) ? num(line.quantity) : null);
    minutes += counted ?? 0;
  }
  const total = num(usage.free_tier_minutes_total);
  const left = num(usage.free_tier_minutes_remaining);
  return Math.max(minutes, total !== null && left !== null ? Math.max(0, total - left) : 0);
}

/**
 * The billing period so far as one row: runner minutes, and what Avrea will charge for it after the
 * free tier and credits, before tax. A token reads one organization, which is the workspace's own
 * account, so the same row counts toward its spend limits.
 */
function avreaMonth(usage: AvreaCurrentUsage): DailyUsage[] {
  const start = date(usage.period_start);
  if (!start) return [];
  const subtotal = num(usage.subtotal_cents);
  const cents =
    subtotal !== null
      ? Math.max(0, subtotal - Math.abs(num(usage.credit_cents) ?? 0))
      : Math.max(0, (num(usage.total_cents) ?? 0) - (num(usage.tax_cents) ?? 0));
  const row = (unit: string) => ({
    day: utcDay(start),
    unit,
    quantity: Math.round(periodMinutes(usage)),
    costUsd: Math.round(cents * 10) / 1000,
  });
  return [row(MONTH_TOTAL_UNIT), row(ACCOUNT_MONTH_UNIT)];
}

/** Avrea's free-tier minutes this billing period, as its connection reports them. */
export interface AvreaFreeMinutes {
  total: number;
  used: number;
  periodStart: string | null;
}

/**
 * What one free minute is worth: a minute of Avrea's 2-vCPU Linux x86 runner, $0.004
 * (https://avrea.com/pricing, checked 2026-12-18). Avrea's free tier is $12 of monthly credit,
 * which current-usage also reports as 3,000 minutes, the credit at this rate.
 */
const FREE_MINUTE_CENTS = 0.4;

/**
 * The free tier in an Avrea usage answer, in 2-vCPU minutes, or null when it doesn't say. The tier
 * is credit, spent by any usage at its own rate (a bigger runner, macOS, Git Mirroring), so the
 * credit left (free_tier_cents_*) is what counts; the minutes fields are only read without it.
 */
export function freeMinutesOf(usage: AvreaCurrentUsage): AvreaFreeMinutes | null {
  const cents = num(usage.free_tier_cents_total);
  const centsLeft = num(usage.free_tier_cents_remaining);
  const [total, left] =
    cents !== null && centsLeft !== null && cents > 0
      ? [cents / FREE_MINUTE_CENTS, centsLeft / FREE_MINUTE_CENTS]
      : [num(usage.free_tier_minutes_total), num(usage.free_tier_minutes_remaining)];
  if (total === null || left === null || total <= 0) return null;
  const start = date(usage.period_start);
  return {
    total: Math.round(total),
    used: Math.round(Math.min(total, Math.max(0, total - left))),
    periodStart: start ? start.toISOString() : null,
  };
}

/** Avrea's free-tier minutes right now, read live, for the Router's Avrea step. */
export async function avreaFreeMinutes(ctx: AdapterContext) {
  return freeMinutesOf(await currentUsage(ctx));
}

export const avrea: BillingAdapter = {
  async verify(ctx) {
    // Reading the usage proves the token has the grant. Avrea names no account to a service token.
    await currentUsage(ctx);
    return { accountName: null };
  },

  // Only this period: the dashboard shows nothing older, and Avrea's route has nothing older.
  async usage(ctx) {
    const current = await currentUsage(ctx);
    return {
      jobs: [],
      days: avreaMonth(current),
      resetDay: reportedResetDay(date(current.period_start), date(current.period_end)),
    };
  },
};
