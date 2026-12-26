// Jog's API (https://usejog.com/docs/api.md) with an account owner's token made with billing
// access. Every route is under https://usejog.com/api/orgs/{org}, where {org} is the account's
// GitHub login: the workspace's own (BILLING_PROVIDERS.jog.githubOrganization).
// - `GET /billing/balance` (Jog-Route-Version 1) gives the credit available and this UTC month's
//   free minutes. The Router reads it before a Jog step takes a job
//   (src/providers/connections/jog-account.ts): out of credit, Jog fails a job at start.
// - `GET /billing/days` (Jog-Route-Version 1) gives what each day was charged, after free minutes,
//   and how many jobs, up to 93 days a read. Jog can hear of a job late, so a day can still change:
//   each sync reads this month and last month again.
// - `GET /advice/runs` (Jog-Route-Version 5) lists each run by GitHub's job id with its billed
//   seconds. Its cost is before free minutes, so it isn't kept as what the job cost. Jog asks GitHub
//   who may read the runs, so it can answer 429 `github_limit` while the days still work: the sync
//   keeps the days and asks for the runs again.
// Money is in micro-dollars. A token made without billing, or a member's, gets 403.
import {
  type AdapterContext,
  type BillingAdapter,
  type DailyUsage,
  date,
  JOG_CHARGED_UNIT,
  type JobUsage,
  MAX_PAGES,
  num,
  ProviderApiError,
  ProviderAuthError,
  requestJson,
  text,
  type UsageWindow,
  utcDay,
} from "./types.ts";

const BASE = "https://usejog.com/api/orgs";
const MICROS = 1_000_000;
const DAY_MS = 86_400_000;
// The most days one /billing/days read covers.
const MAX_DAYS = 93;

/** What the Router and the dashboard use of Jog's /billing/balance answer, in dollars. */
export interface JogBalance {
  // What can still be spent: the balance less running jobs and holds.
  availableUsd: number | null;
  // How far below $0 Jog lets the account go, or 0 without a credit line.
  creditLineUsd: number;
  // This UTC month's free minutes, in 2 vCPU minutes, with any that never reset (`pocket`).
  freeMinutes: { month: number; used: number; left: number; pocketLeft: number } | null;
}

type Raw = Record<string, unknown> | null | undefined;
const obj = (value: unknown): Raw =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : null;
const usd = (micros: unknown) => {
  const value = num(micros);
  return value === null ? null : value / MICROS;
};

/** Jog's /billing/balance answer, read defensively: a field it leaves out is null and never blocks. */
export function parseBalance(body: unknown): JogBalance {
  const root = obj(body);
  const free = obj(root?.freeMinutes);
  const month = num(free?.month);
  const used = num(free?.used);
  return {
    availableUsd: usd(root?.available),
    creditLineUsd: Math.abs(usd(root?.creditLine) ?? 0),
    freeMinutes:
      month !== null && used !== null
        ? {
            month,
            used,
            left: num(free?.left) ?? Math.max(0, month - used),
            pocketLeft: num(obj(free?.pocket)?.left) ?? 0,
          }
        : null,
  };
}

/** The account a connection reads: the workspace's GitHub login, kept as its organization. */
function orgPath(ctx: AdapterContext) {
  const org = ctx.options.organization ?? ctx.account;
  if (!org) throw new ProviderApiError("No GitHub account to read Jog's billing for");
  return `${BASE}/${encodeURIComponent(org)}`;
}

const version = (v: number) => ({ headers: { "jog-route-version": String(v) } });

export async function jogBalance(ctx: AdapterContext): Promise<JogBalance> {
  return parseBalance(
    await requestJson<unknown>(ctx, `${orgPath(ctx)}/billing/balance`, version(1)),
  );
}

const isoDay = (at: Date) => at.toISOString().slice(0, 10);
/** A time to the second: Jog answers 400 to one with milliseconds. */
const isoSecond = (at: Date) => `${at.toISOString().slice(0, 19)}Z`;

/** The charged days from `from` through `to`, UTC, as Jog reports them in reads of 93 days. */
async function chargedDays(ctx: AdapterContext, from: Date, to: Date): Promise<DailyUsage[]> {
  const rows: DailyUsage[] = [];
  for (let start = utcDay(from); start <= to;) {
    const end = new Date(Math.min(start.getTime() + (MAX_DAYS - 1) * DAY_MS, utcDay(to).getTime()));
    const query = new URLSearchParams({ from: isoDay(start), to: isoDay(end), tz: "UTC" });
    const body = await requestJson<{
      days?: { day?: string; charged?: unknown; jobs?: unknown }[];
    }>(ctx, `${orgPath(ctx)}/billing/days?${query}`, version(1));
    for (const row of body.days ?? []) {
      const day = date(`${row.day}T00:00:00Z`);
      if (!day) continue;
      rows.push({
        day,
        unit: JOG_CHARGED_UNIT,
        quantity: num(row.jobs) ?? 0,
        costUsd: usd(row.charged) ?? 0,
      });
    }
    start = new Date(end.getTime() + DAY_MS);
  }
  return rows;
}

interface Run {
  jobId?: unknown;
  job?: { repo?: unknown; name?: unknown } | null;
  at?: unknown;
  size?: unknown;
  seconds?: unknown;
}

/**
 * Runs charged in the window, newest first from Jog, as jobs keyed by GitHub's job id. When a page
 * fails, the jobs on the pages before it and why it failed.
 */
async function runs(
  ctx: AdapterContext,
  window: UsageWindow,
): Promise<{ jobs: JobUsage[]; incomplete?: Error }> {
  const jobs: JobUsage[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    // The first page names the window's end; the cursor carries it after that.
    const query = new URLSearchParams(after ? { after } : { until: isoSecond(window.end) });
    let body: { runs?: Run[]; next?: string | null };
    try {
      body = await requestJson(ctx, `${orgPath(ctx)}/advice/runs?${query}`, version(5));
    } catch (error) {
      if (error instanceof ProviderAuthError) throw error;
      return { jobs, incomplete: error as Error };
    }
    const data = body.runs ?? [];
    for (const run of data) {
      const at = date(run.at);
      const jobId = num(run.jobId);
      if (!at || jobId === null || at < window.start || at > window.end) continue;
      jobs.push({
        jobId: String(jobId),
        runId: null,
        repository: text(run.job?.repo),
        jobName: text(run.job?.name),
        runnerLabel: text(run.size),
        startedAt: null,
        finishedAt: at,
        billableSeconds: num(run.seconds),
        queueSeconds: null,
        // Jog's cost here is before free minutes; what was charged is on the days.
        costUsd: null,
      });
    }
    after = body.next ?? null;
    // Newest first: once a page ends before the window, the rest is older still.
    const last = date(data.at(-1)?.at);
    if (!after || data.length === 0 || (last && last < window.start)) break;
  }
  return { jobs };
}

export const jog: BillingAdapter = {
  async verify(ctx) {
    // The balance needs a billing token: a member's or an advice-only one is refused here, with
    // Jog's own reason, rather than at the first sync.
    await jogBalance(ctx);
    return { accountName: ctx.options.organization ?? null };
  },

  async usage(ctx, window) {
    // Jog can hear of a job late: read last month and this one again on each sync.
    const lastMonth = new Date(
      Date.UTC(window.end.getUTCFullYear(), window.end.getUTCMonth() - 1, 1),
    );
    const from = new Date(Math.min(utcDay(window.start).getTime(), lastMonth.getTime()));
    const [days, { jobs, incomplete }] = await Promise.all([
      chargedDays(ctx, from, window.end),
      runs(ctx, { start: utcDay(window.start), end: window.end }),
    ]);
    return { jobs, days, incomplete };
  },
};
