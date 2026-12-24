// The day of the month each provider's free minutes and monthly spend limit start over on a GitHub
// account, when an owner or admin set one other than the 1st. setResetDay
// (src/providers/prices/provider-spend.ts) changes it. GitHub's own minutes aren't here: GitHub
// says when those reset. Nor are Groundbox's, Avrea's and a connected Jog's free minutes, which are read
// live and follow the provider's own dates; the day set here still moves those providers' spend limits.
import type { HostedProviderId } from "@relayrunner/providers";
import { DEFAULT_RESET_DAY } from "@relayrunner/runner-order";
import { and, eq, type SQL } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../../db/index.ts";

const table = schema.providerResetDay;

export type ResetDays = Partial<Record<HostedProviderId, number>>;

/** The days set on a GitHub account, by provider. One left out resets on the 1st. */
export async function resetDays(db: Db, installationId: number): Promise<ResetDays> {
  try {
    const rows = await db
      .select({ provider: table.provider, day: table.day })
      .from(table)
      .where(eq(table.installationId, installationId));
    return Object.fromEntries(rows.map(({ provider, day }) => [provider, day]));
  } catch (error) {
    // Routing reads this, and can deploy before the migration.
    if (isMissingTable(error)) return {};
    throw error;
  }
}

/** One provider's reset day on a GitHub account, by its installation id or SQL that finds it. */
export async function resetDay(
  db: Db,
  installationId: number | SQL,
  provider: string,
): Promise<number> {
  try {
    const [row] = await db
      .select({ day: table.day })
      .from(table)
      .where(and(eq(table.installationId, installationId), eq(table.provider, provider)));
    return row?.day ?? DEFAULT_RESET_DAY;
  } catch (error) {
    if (isMissingTable(error)) return DEFAULT_RESET_DAY;
    throw error;
  }
}
