/**
 * Spend limits on hosted provider steps. Each GitHub account's spend on each priced provider this
 * UTC month is kept in provider_spend_month at list prices (the seconds billedJobSeconds
 * says the provider bills, times the runner's price), counted when job_timing first records a job
 * finished. A step with a spend limit passes a job on once the job's account has spent its limit,
 * judged per account like the GitHub minutes limit (src/routing/minutes-rule.ts). Jobs still
 * running aren't counted until they finish, so a busy month can go a little past the limit.
 *
 * A limit set as a one-time limit (`once`) counts provider_spend_total instead: every dollar the
 * account has spent on the provider since someone last reset it, never starting over.
 */
import {
  billedJobSeconds,
  hasListPrices,
  type HostedProviderId,
  listRate,
  type PriceBook,
} from "@relayrunner/providers";
import { and, eq, sql } from "drizzle-orm";
import { cycleStart } from "../minutes/actions-billing.ts";
import { type Db, isMissingTable, schema } from "../../db/index.ts";
import type { HostedRunner } from "../../ingest/runner-waits.ts";
import { ACCOUNT_MONTH_UNIT } from "../connections/billing/types.ts";

const table = schema.providerSpendMonth;
const totals = schema.providerSpendTotal;
const MICROS = 1_000_000;

/** The UTC midnight starting `at`'s month: the same month the GitHub minutes limit counts. */
export const monthOf = (at: number) => cycleStart(new Date(at));

/** A job that just finished, as its spend reads it. */
export interface FinishedJob {
  installationId: number;
  runner: HostedRunner | null;
  startedAt: Date | null;
  completedAt: Date;
}

/**
 * What a finished job cost at its provider's list price, in millionths of a dollar, or null for a
 * job that never started or that nothing prices.
 */
export function jobSpendMicros(
  book: PriceBook,
  { runner, startedAt, completedAt }: Omit<FinishedJob, "installationId">,
): number | null {
  if (!runner || !startedAt || !hasListPrices(runner.provider)) return null;
  const provider = runner.provider as HostedProviderId;
  const label = runner.label.toLowerCase();
  const at = completedAt.getTime();
  const rate = listRate(book, provider, label, at);
  if (!rate) return null;
  const seconds = billedJobSeconds(provider, label, at - startedAt.getTime());
  return Math.round((seconds / 60) * rate * MICROS);
}

/** Adds a finished job to its account's month on its provider. Does nothing without a price. */
export async function addProviderSpend(db: Db, book: PriceBook, job: FinishedJob) {
  const { installationId, runner, completedAt } = job;
  const usdMicros = jobSpendMicros(book, job);
  if (!runner || usdMicros === null) return;
  const { provider } = runner;
  const at = completedAt.getTime();
  const month = db
    .insert(table)
    .values({ installationId, month: monthOf(at), provider, usdMicros, jobs: 1 })
    .onConflictDoUpdate({
      target: [table.installationId, table.month, table.provider],
      set: { usdMicros: sql`${table.usdMicros} + ${usdMicros}`, jobs: sql`${table.jobs} + 1` },
    });
  const total = db
    .insert(totals)
    .values({ installationId, provider, usdMicros })
    .onConflictDoUpdate({
      target: [totals.installationId, totals.provider],
      set: { usdMicros: sql`${totals.usdMicros} + ${usdMicros}` },
    });
  try {
    await db.batch([month, total]);
  } catch (error) {
    // Before the provider_spend_total migration has run: keep counting the month.
    if (!isMissingTable(error)) throw error;
    await month;
  }
}

const totalColumns = { usdMicros: totals.usdMicros, resetMicros: totals.resetMicros };

/** A one-time limit's spend, in dollars: everything since it was last reset. */
const totalUsd = (row: { usdMicros: number | null; resetMicros: number | null } | undefined) =>
  Math.max(0, (row?.usdMicros ?? 0) - (row?.resetMicros ?? 0)) / MICROS;

/**
 * Starts a workspace's one-time limit on a provider over: what its GitHub account has spent so
 * far stops counting. Answers what had been spent, in dollars.
 */
export async function resetProviderSpend(
  db: Db,
  installationId: number,
  provider: HostedProviderId,
): Promise<{ previousUsd: number }> {
  const [[before]] = await db.batch([
    db
      .select(totalColumns)
      .from(totals)
      .where(and(eq(totals.installationId, installationId), eq(totals.provider, provider)))
      .limit(1),
    db
      .insert(totals)
      .values({ installationId, provider })
      .onConflictDoUpdate({
        target: [totals.installationId, totals.provider],
        set: { resetMicros: sql`${totals.usdMicros}` },
      }),
  ]);
  return { previousUsd: totalUsd(before) };
}

/**
 * What a GitHub account has spent on a provider this month, in dollars, with its login. With
 * `once`, what it has spent against its one-time limit since it was last reset.
 */
export async function accountSpend(
  db: Db,
  installationId: number,
  provider: HostedProviderId,
  now = Date.now(),
  once = false,
): Promise<{ account: string; spentUsd: number }> {
  const installation = schema.githubInstallation;
  if (once) {
    try {
      const [row] = await db
        .select({ account: installation.accountLogin, ...totalColumns })
        .from(installation)
        .leftJoin(
          totals,
          and(eq(totals.installationId, installation.id), eq(totals.provider, provider)),
        )
        .where(eq(installation.id, installationId))
        .limit(1);
      return { account: row?.account ?? "", spentUsd: totalUsd(row) };
    } catch (error) {
      // Before the provider_spend_total migration has run, nothing counts yet.
      if (!isMissingTable(error)) throw error;
      return { account: "", spentUsd: 0 };
    }
  }
  const days = schema.providerDailyUsage;
  // What the provider billed the account this month, when its connection reports that
  // (billedThisMonth): the larger of the two counts.
  const [row] = await db
    .select({
      account: installation.accountLogin,
      usdMicros: table.usdMicros,
      billedUsd: days.costUsd,
    })
    .from(installation)
    .leftJoin(
      table,
      and(
        eq(table.installationId, installation.id),
        eq(table.month, monthOf(now)),
        eq(table.provider, provider),
      ),
    )
    .leftJoin(schema.workspace, eq(schema.workspace.installationId, installation.id))
    .leftJoin(days, and(billedRow(now), eq(days.provider, provider)))
    .where(eq(installation.id, installationId))
    .limit(1);
  const counted = (row?.usdMicros ?? 0) / MICROS;
  return { account: row?.account ?? "", spentUsd: Math.max(counted, row?.billedUsd ?? 0) };
}

// A workspace's month-to-date bill row, from a provider whose bill names each GitHub account
// (Ubicloud's ACCOUNT_MONTH_UNIT row).
const billedRow = (now: number) =>
  and(
    eq(schema.providerDailyUsage.workspaceId, schema.workspace.id),
    eq(schema.providerDailyUsage.unit, ACCOUNT_MONTH_UNIT),
    eq(schema.providerDailyUsage.day, monthOf(now)),
  );

/**
 * What the account's connected providers billed it this month so far, in dollars. A monthly
 * limit counts the larger of this and RelayRunner's own count at list prices: the bill also
 * holds jobs RelayRunner never routed, but lags by up to the hourly sync.
 */
async function billedThisMonth(db: Db, installationId: number, now: number) {
  const days = schema.providerDailyUsage;
  const rows = await db
    .select({ provider: days.provider, costUsd: days.costUsd })
    .from(days)
    .innerJoin(schema.workspace, billedRow(now))
    .where(eq(schema.workspace.installationId, installationId));
  return rows.map((row) => ({ provider: row.provider as HostedProviderId, usd: row.costUsd ?? 0 }));
}

/**
 * Everything a workspace's GitHub account has spent on each priced provider this month, in
 * dollars, for the Router's spend bars. A provider with no jobs this month is left out.
 */
export async function workspaceSpend(
  db: Db,
  installationId: number,
  now = Date.now(),
): Promise<Partial<Record<HostedProviderId, number>>> {
  const [rows, billed] = await Promise.all([
    db
      .select({ provider: table.provider, usdMicros: table.usdMicros })
      .from(table)
      .where(and(eq(table.installationId, installationId), eq(table.month, monthOf(now)))),
    billedThisMonth(db, installationId, now),
  ]);
  const spend: Partial<Record<HostedProviderId, number>> = {};
  const add = (provider: HostedProviderId, usd: number) => {
    spend[provider] = Math.max(usd, spend[provider] ?? 0);
  };
  for (const row of rows) add(row.provider as HostedProviderId, row.usdMicros / MICROS);
  for (const row of billed) add(row.provider, row.usd);
  return spend;
}

/**
 * What a workspace's GitHub account has spent against a one-time limit on each priced provider,
 * in dollars, for the Router's one-time limit bars. Providers it never used are left out.
 */
export async function workspaceSpendTotals(
  db: Db,
  installationId: number,
): Promise<Partial<Record<HostedProviderId, number>>> {
  try {
    const rows = await db
      .select({ provider: totals.provider, ...totalColumns })
      .from(totals)
      .where(eq(totals.installationId, installationId));
    return Object.fromEntries(rows.map((row) => [row.provider, totalUsd(row)]));
  } catch (error) {
    if (isMissingTable(error)) return {};
    throw error;
  }
}
