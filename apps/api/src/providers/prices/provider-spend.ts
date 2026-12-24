/**
 * Spend limits on hosted provider steps. Each GitHub account's spend on each priced provider this
 * UTC month, or since the day it resets on (src/providers/minutes/reset-days.ts), is kept in
 * provider_spend_month at list prices (the seconds billedJobSeconds says the provider bills, times
 * the runner's price), counted when job_timing first records a job finished. A step with a spend
 * limit passes a job on once the job's account has spent its limit, judged per account like the
 * GitHub minutes limit (src/routing/minutes-rule.ts). Jobs still running aren't counted until they
 * finish, so a busy month can go a little past the limit.
 *
 * With `pastFree`, a provider's monthly free minutes don't count toward the limit (accountSpend's
 * `freeMinutes`), so it caps what the account pays past them.
 *
 * A limit set as a one-time limit (`once`) counts provider_spend_total instead: every dollar the
 * account has spent on the provider since someone last reset it, never starting over.
 */
import {
  billedJobSeconds,
  hasListPrices,
  type HostedProviderId,
  listRate,
  twoVcpuMinute,
  type PriceBook,
} from "@relayrunner/providers";
import {
  DEFAULT_RESET_DAY,
  FREE_MINUTES_PROVIDERS,
  type FreeMinutesProvider,
  paidUsd,
  periodStart,
} from "@relayrunner/runner-order";
import { and, eq, gte, isNotNull, ne, not, or, sql, sum } from "drizzle-orm";
import { cycleStart } from "../minutes/actions-billing.ts";
import { providerDays, type ResetDays, resetDay } from "../minutes/reset-days.ts";
import { type Db, isMissingTable, schema } from "../../db/index.ts";
import { type HostedRunner, hostedRunner } from "../../ingest/runner-waits.ts";
import { finishedIn, PICK } from "../../reports/job-sql.ts";
import { DAY_MS } from "../../time.ts";
import { ACCOUNT_MONTH_UNIT, JOG_CHARGED_UNIT } from "../connections/billing/types.ts";
import { loadPriceBook, loadWorkspacePriceBook } from "./prices.ts";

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
  const day = await resetDay(db, installationId, provider);
  // The calendar month is always counted, so going back to the 1st needs no recount.
  const starts = [monthOf(at), ...(day === DEFAULT_RESET_DAY ? [] : [periodStart(at, day)])];
  const month = db
    .insert(table)
    .values(starts.map((start) => ({ installationId, month: start, provider, usdMicros, jobs: 1 })))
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

/**
 * Picks the day a provider resets on for a GitHub account. Picking the day it would reset on anyway,
 * the one the provider reports or else the 1st, clears the pick.
 */
export async function setResetDay(
  db: Db,
  book: PriceBook,
  installationId: number,
  provider: HostedProviderId,
  day: number,
  now = Date.now(),
) {
  const picks = schema.providerResetDay;
  const { reported } = await providerDays(db, installationId, provider);
  const recount = await recountPeriod(db, book, installationId, provider, day, now);
  await db.batch([
    day === (reported ?? DEFAULT_RESET_DAY)
      ? db
          .delete(picks)
          .where(and(eq(picks.installationId, installationId), eq(picks.provider, provider)))
      : db
          .insert(picks)
          .values({ installationId, provider, day })
          .onConflictDoUpdate({ target: [picks.installationId, picks.provider], set: { day } }),
    ...recount,
  ]);
}

/**
 * Keeps the day a provider's connection reports, which its month follows unless someone picked
 * another. Does nothing while it stays the same, as on almost every hourly sync.
 */
export async function setReportedDay(
  db: Db,
  workspaceId: string,
  provider: HostedProviderId,
  day: number,
  now = Date.now(),
) {
  const reports = schema.providerReportedDay;
  const picks = schema.providerResetDay;
  const [workspace] = await db
    .select({ installationId: schema.workspace.installationId })
    .from(schema.workspace)
    .where(eq(schema.workspace.id, workspaceId))
    .limit(1);
  if (!workspace) return;
  const { installationId } = workspace;
  const { picked, reported } = await providerDays(db, installationId, provider);
  if (reported === day) return;
  const book = await loadWorkspacePriceBook(db, { workspaceId });
  const recount = await recountPeriod(db, book, installationId, provider, day, now);
  try {
    await db.batch([
      db
        .insert(reports)
        .values({ workspaceId, provider, day })
        .onConflictDoUpdate({ target: [reports.workspaceId, reports.provider], set: { day } }),
      // A pick the provider's day had come to match was shown as following it, so it moves along.
      ...(picked !== undefined && picked === reported
        ? [
            db
              .delete(picks)
              .where(
                and(
                  eq(picks.installationId, installationId),
                  eq(picks.provider, provider),
                  eq(picks.day, picked),
                ),
              ),
          ]
        : []),
      ...recount,
    ]);
  } catch (error) {
    // Before the migration has run: the next sync keeps it.
    if (!isMissingTable(error)) throw error;
  }
}

/**
 * Counts the period `day` started again from the account's finished jobs, as the write that saves it,
 * so the step's limits read right as soon as that day counts. Today's jobs are read last, right before
 * the write, so at most a job finishing in that moment is missed or counted twice: fine for a soft
 * cap. The calendar month is always counted, so the 1st needs nothing.
 */
async function recountPeriod(
  db: Db,
  book: PriceBook,
  installationId: number,
  provider: HostedProviderId,
  day: number,
  now: number,
) {
  if (day === DEFAULT_RESET_DAY) return [];
  const month = periodStart(now, day);
  const spent = await countSpend(db, book, installationId, provider, month.getTime(), now);
  return [
    db
      .insert(table)
      .values({ installationId, month, provider, ...spent })
      .onConflictDoUpdate({
        target: [table.installationId, table.month, table.provider],
        set: spent,
      }),
  ];
}

// An account's spend on a provider from its finished jobs since `from`. Read a day at a time, so a
// busy account's month never holds the database for long.
async function countSpend(
  db: Db,
  book: PriceBook,
  installationId: number,
  provider: HostedProviderId,
  from: number,
  now: number,
) {
  const timing = schema.jobTiming;
  const runMs = sql<number>`${timing.completedAt} - ${timing.startedAt}`;
  const spent = { usdMicros: 0, jobs: 0 };
  for (let day = from; day <= now; day += DAY_MS) {
    const groups = await db
      .select({
        labels: timing.labels,
        runnerGroupName: timing.runnerGroupName,
        runMs,
        completedAt: sql<number>`max(${timing.completedAt})`,
        jobs: sql<number>`count(*)`,
      })
      .from(timing)
      .where(
        and(
          finishedIn(installationId, { from: day, to: day + DAY_MS }),
          isNotNull(timing.startedAt),
          not(PICK),
        ),
      )
      .groupBy(timing.labels, timing.runnerGroupName, runMs);
    for (const group of groups) {
      const runner = hostedRunner(group.labels, group.runnerGroupName);
      if (runner?.provider !== provider) continue;
      const usdMicros = jobSpendMicros(book, {
        runner,
        startedAt: new Date(group.completedAt - group.runMs),
        completedAt: new Date(group.completedAt),
      });
      if (usdMicros === null) continue;
      spent.usdMicros += usdMicros * group.jobs;
      spent.jobs += group.jobs;
    }
  }
  return spent;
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
 * What a GitHub account has spent on a provider this month, in dollars, with its login. The month
 * starts on the provider's reset day, and what the provider's `freeMinutes` are worth is left out.
 * With `once`, what it has spent against its one-time limit since it was last reset.
 */
export async function accountSpend(
  db: Db,
  installationId: number,
  provider: HostedProviderId,
  now = Date.now(),
  once = false,
  freeMinutes = 0,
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
  const [day, book] = await Promise.all([
    resetDay(db, installationId, provider),
    freeMinutes ? loadPriceBook(db) : null,
  ]);
  const start = periodStart(now, day);
  const { account, spentUsd, billedUsd } = await spendSince(db, installationId, provider, start);
  const minuteUsd = book ? (twoVcpuMinute(provider, book, now) ?? 0) : 0;
  return { account, spentUsd: paidUsd(spentUsd, freeMinutes, minuteUsd, billedUsd) };
}

/** What one of each provider's free minutes is worth at list price, in dollars. */
export const freeMinuteUsd = (book: PriceBook, now = Date.now()) =>
  Object.fromEntries(
    FREE_MINUTES_PROVIDERS.map((id) => [id, twoVcpuMinute(id, book, now) ?? 0]),
  ) as Record<FreeMinutesProvider, number>;

/**
 * What a GitHub account has spent on a provider since its month began at `start`, as accountSpend,
 * and what the provider itself billed it, 0 when its connection doesn't say.
 */
export async function spendSince(
  db: Db,
  installationId: number,
  provider: HostedProviderId,
  start: Date,
): Promise<{ account: string; spentUsd: number; billedUsd: number }> {
  const installation = schema.githubInstallation;
  // What the provider billed the account since then, when its connection reports that: the larger
  // of the two counts.
  const [[row], [bill]] = await Promise.all([
    db
      .select({ account: installation.accountLogin, usdMicros: table.usdMicros })
      .from(installation)
      .leftJoin(
        table,
        and(
          eq(table.installationId, installation.id),
          eq(table.month, start),
          eq(table.provider, provider),
        ),
      )
      .where(eq(installation.id, installationId))
      .limit(1),
    db
      .select({ usd: sum(billed.costUsd).mapWith(Number) })
      .from(billed)
      .innerJoin(schema.workspace, eq(billed.workspaceId, schema.workspace.id))
      .where(
        and(
          eq(schema.workspace.installationId, installationId),
          eq(billed.provider, provider),
          gte(billed.day, start),
          accountBill,
        ),
      ),
  ]);
  const counted = (row?.usdMicros ?? 0) / MICROS;
  const billedUsd = bill?.usd ?? 0;
  return { account: row?.account ?? "", spentUsd: Math.max(counted, billedUsd), billedUsd };
}

const billed = schema.providerDailyUsage;

// The rows holding what a provider billed a workspace's GitHub account: Jog's charges by day, or
// the bill so far (Ubicloud's and Avrea's ACCOUNT_MONTH_UNIT row), dated by the day it starts. A
// bill counts toward the period it starts in, never one that started later.
const accountBill = or(
  and(eq(billed.provider, "jog"), eq(billed.unit, JOG_CHARGED_UNIT)),
  and(ne(billed.provider, "jog"), eq(billed.unit, ACCOUNT_MONTH_UNIT)),
);

/**
 * Everything a workspace's GitHub account has spent on each priced provider this month, in
 * dollars, for the Router's spend bars, with each provider's month starting on its reset day. A
 * provider with no jobs this month is left out.
 *
 * What a connected provider billed the account counts when it's the larger: the bill also holds
 * jobs RelayRunner never routed, but lags by up to the hourly sync. `billed` has just the bills.
 */
export async function workspaceSpend(
  db: Db,
  installationId: number,
  days: ResetDays,
  now = Date.now(),
): Promise<Record<"spend" | "billed", Partial<Record<HostedProviderId, number>>>> {
  const sinceStart = (row: { provider: string; start: Date }) => {
    const start = periodStart(now, days[row.provider as HostedProviderId]).getTime();
    return row.start.getTime() - start;
  };
  // The longest a period runs, so every provider's current one is read.
  const earliest = new Date(now - 31 * DAY_MS);
  const [counted, bills] = await Promise.all([
    db
      .select({ provider: table.provider, start: table.month, usdMicros: table.usdMicros })
      .from(table)
      .where(and(eq(table.installationId, installationId), gte(table.month, earliest))),
    db
      .select({ provider: billed.provider, start: billed.day, usd: billed.costUsd })
      .from(billed)
      .innerJoin(schema.workspace, eq(billed.workspaceId, schema.workspace.id))
      .where(
        and(
          eq(schema.workspace.installationId, installationId),
          gte(billed.day, earliest),
          accountBill,
        ),
      ),
  ]);
  const billedUsd: Partial<Record<HostedProviderId, number>> = {};
  for (const row of bills) {
    if (sinceStart(row) < 0) continue;
    const id = row.provider as HostedProviderId;
    billedUsd[id] = (billedUsd[id] ?? 0) + (row.usd ?? 0);
  }
  const spend = { ...billedUsd };
  for (const row of counted) {
    if (sinceStart(row) !== 0) continue;
    const id = row.provider as HostedProviderId;
    spend[id] = Math.max(row.usdMicros / MICROS, spend[id] ?? 0);
  }
  return { spend, billed: billedUsd };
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
