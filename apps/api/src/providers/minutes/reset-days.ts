// The day of the month each provider's month starts over on a GitHub account, for its monthly spend
// limit and the free minutes RelayRunner counts: the day an owner or admin picked, else the day the
// provider's connection reports (Groundbox, Avrea, Depot and Ubicloud, read by the hourly sync), else the
// 1st. setResetDay and setReportedDay (src/providers/prices/provider-spend.ts) change them. GitHub's
// own minutes aren't here: GitHub says when those reset. Nor are Groundbox's, Avrea's and a connected
// Jog's free minutes, which are read live and follow the provider's own dates whatever is picked.
import type { HostedProviderId } from "@relayrunner/providers";
import { DEFAULT_RESET_DAY } from "@relayrunner/runner-order";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../../db/index.ts";

const picks = schema.providerResetDay;
const reports = schema.providerReportedDay;

export type ResetDays = Partial<Record<HostedProviderId, number>>;

/** The GitHub account a workspace is on, for a query to find itself. */
export const installationOf = (workspaceId: string): SQL =>
  sql`(select ${schema.workspace.installationId} from ${schema.workspace}
    where ${schema.workspace.id} = ${workspaceId})`;

/** A provider's days on a GitHub account: the one picked and the one its connection reports. */
export interface ProviderDays {
  picked?: number;
  reported?: number;
}

/** The day that counts: the one picked, else the provider's own, else the 1st. */
export const dayThatCounts = ({ picked, reported }: ProviderDays) =>
  picked ?? reported ?? DEFAULT_RESET_DAY;

/** The days on a GitHub account, by its installation id or SQL that finds it, for one provider or all. */
async function readDays(
  db: Db,
  installationId: number | SQL,
  provider?: string,
): Promise<Map<string, ProviderDays>> {
  const days = new Map<string, ProviderDays>();
  try {
    const [picked, reported] = await Promise.all([
      db
        .select({ provider: picks.provider, picked: picks.day })
        .from(picks)
        .where(
          and(
            eq(picks.installationId, installationId),
            provider ? eq(picks.provider, provider) : undefined,
          ),
        ),
      db
        .select({ provider: reports.provider, reported: reports.day })
        .from(reports)
        .innerJoin(schema.workspace, eq(schema.workspace.id, reports.workspaceId))
        .where(
          and(
            eq(schema.workspace.installationId, installationId),
            provider ? eq(reports.provider, provider) : undefined,
          ),
        ),
    ]);
    for (const { provider: id, ...day } of [...picked, ...reported])
      days.set(id, { ...days.get(id), ...day });
  } catch (error) {
    // Routing reads this, and can deploy before the migration.
    if (!isMissingTable(error)) throw error;
  }
  return days;
}

/**
 * The days that count on a GitHub account, by provider (one left out resets on the 1st), and the
 * days its connected providers report.
 */
export async function resetDays(
  db: Db,
  installationId: number,
): Promise<{ resetDays: ResetDays; reportedDays: ResetDays }> {
  const resetDays: ResetDays = {};
  const reportedDays: ResetDays = {};
  for (const [id, days] of await readDays(db, installationId)) {
    const provider = id as HostedProviderId;
    const day = dayThatCounts(days);
    if (day !== DEFAULT_RESET_DAY) resetDays[provider] = day;
    if (days.reported) reportedDays[provider] = days.reported;
  }
  return { resetDays, reportedDays };
}

/** One provider's days on a GitHub account. */
export const providerDays = async (
  db: Db,
  installationId: number | SQL,
  provider: string,
): Promise<ProviderDays> => (await readDays(db, installationId, provider)).get(provider) ?? {};

/** The day that counts for one provider on a GitHub account. */
export const resetDay = async (db: Db, installationId: number | SQL, provider: string) =>
  dayThatCounts(await providerDays(db, installationId, provider));
