/**
 * Spend limits on hosted provider steps. Each GitHub account's spend on each priced provider this
 * UTC month is kept in provider_spend_month at list prices (billed whole minutes times the
 * runner's per-minute price), counted when job_timing first records a job finished. A step with a
 * spend limit passes a job on once the job's account has spent its limit, judged per account like
 * the GitHub minutes limit (src/routing/minutes-rule.ts). Jobs still running aren't counted until they
 * finish, so a busy month can go a little past the limit.
 *
 * A limit set as a one-time credit (`once`) counts provider_spend_total instead: every dollar the
 * account has spent on the provider since someone last reset the credit, never starting over.
 */
import { billedMinutes } from "../../reports/runner-rates.ts";
import { hasListPrices, type HostedProviderId, listRate } from "@relayrunner/providers";
import { and, eq, sql } from "drizzle-orm";
import { cycleStart } from "../minutes/actions-billing.ts";
import { type Db, isMissingTable, schema } from "../../db/index.ts";
import { loadPriceBook } from "./prices.ts";
import type { HostedRunner } from "../../ingest/runner-waits.ts";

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

/** Adds a finished job to its account's month on its provider. Does nothing without a price. */
export async function addProviderSpend(db: Db, job: FinishedJob) {
  const { runner, startedAt } = job;
  if (!runner || !startedAt || !hasListPrices(runner.provider)) return;
  const at = job.completedAt.getTime();
  const book = await loadPriceBook(db);
  const rate = listRate(book, runner.provider as HostedProviderId, runner.label.toLowerCase(), at);
  if (!rate) return;
  const usdMicros = Math.round(billedMinutes(at - startedAt.getTime()) * rate * MICROS);
  const { installationId } = job;
  const provider = runner.provider;
  const month = db
    .insert(table)
    .values({ installationId, month: monthOf(at), provider, usdMicros, jobs: 1 })
    .onConflictDoUpdate({
      target: [table.installationId, table.month, table.provider],
      set: { usdMicros: sql`${table.usdMicros} + ${usdMicros}`, jobs: sql`${table.jobs} + 1` },
    });
  const total = db
    .insert(totals)
    .values({ installationId, provider, usdMicros, jobs: 1 })
    .onConflictDoUpdate({
      target: [totals.installationId, totals.provider],
      set: { usdMicros: sql`${totals.usdMicros} + ${usdMicros}`, jobs: sql`${totals.jobs} + 1` },
    });
  try {
    await db.batch([month, total]);
  } catch (error) {
    // Before the provider_spend_total migration has run: keep counting the month.
    if (!isMissingTable(error)) throw error;
    await month;
  }
}

/** A credit's spend, in dollars: everything since it was last reset. */
const creditUsd = (row: { usdMicros: number; resetMicros: number } | undefined) =>
  row ? Math.max(0, row.usdMicros - row.resetMicros) / MICROS : 0;

/**
 * What a GitHub account has spent on a provider since its one-time credit was last reset, in
 * dollars. 0 before the provider_spend_total migration has run.
 */
async function creditSpend(db: Db, installationId: number, provider: HostedProviderId) {
  try {
    const [row] = await db
      .select({ usdMicros: totals.usdMicros, resetMicros: totals.resetMicros })
      .from(totals)
      .where(and(eq(totals.installationId, installationId), eq(totals.provider, provider)))
      .limit(1);
    return creditUsd(row);
  } catch (error) {
    if (isMissingTable(error)) return 0;
    throw error;
  }
}

/**
 * Starts a workspace's one-time credit on a provider over: what its GitHub account has spent so
 * far stops counting. Answers what the credit had used, in dollars.
 */
export async function resetCreditSpend(
  db: Db,
  installationId: number,
  provider: HostedProviderId,
  now = Date.now(),
): Promise<{ previousUsd: number }> {
  const [before] = await db
    .select({ usdMicros: totals.usdMicros, resetMicros: totals.resetMicros })
    .from(totals)
    .where(and(eq(totals.installationId, installationId), eq(totals.provider, provider)))
    .limit(1);
  await db
    .insert(totals)
    .values({ installationId, provider, resetAt: new Date(now) })
    .onConflictDoUpdate({
      target: [totals.installationId, totals.provider],
      set: { resetMicros: sql`${totals.usdMicros}`, resetAt: new Date(now) },
    });
  return { previousUsd: creditUsd(before) };
}

/**
 * What a GitHub account has spent on a provider this month, in dollars, with its login. With
 * `once`, what it has spent against its one-time credit instead (creditSpend).
 */
export async function accountSpend(
  db: Db,
  installationId: number,
  provider: HostedProviderId,
  now = Date.now(),
  once = false,
): Promise<{ account: string; spentUsd: number }> {
  const installation = schema.githubInstallation;
  const [row] = await db
    .select({ account: installation.accountLogin, usdMicros: table.usdMicros })
    .from(installation)
    .leftJoin(
      table,
      and(
        eq(table.installationId, installation.id),
        eq(table.month, monthOf(now)),
        eq(table.provider, provider),
      ),
    )
    .where(eq(installation.id, installationId))
    .limit(1);
  const spentUsd = once
    ? await creditSpend(db, installationId, provider)
    : (row?.usdMicros ?? 0) / MICROS;
  return { account: row?.account ?? "", spentUsd };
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
  const rows = await db
    .select({ provider: table.provider, usdMicros: table.usdMicros })
    .from(table)
    .where(and(eq(table.installationId, installationId), eq(table.month, monthOf(now))));
  return Object.fromEntries(rows.map((row) => [row.provider, row.usdMicros / MICROS]));
}

/**
 * What a workspace's GitHub account has spent against a one-time credit on each priced provider,
 * in dollars, for the Router's credit bars. Providers it never used are left out.
 */
export async function workspaceCreditSpend(
  db: Db,
  installationId: number,
): Promise<Partial<Record<HostedProviderId, number>>> {
  try {
    const rows = await db
      .select({
        provider: totals.provider,
        usdMicros: totals.usdMicros,
        resetMicros: totals.resetMicros,
      })
      .from(totals)
      .where(eq(totals.installationId, installationId));
    return Object.fromEntries(rows.map((row) => [row.provider, creditUsd(row)]));
  } catch (error) {
    if (isMissingTable(error)) return {};
    throw error;
  }
}
