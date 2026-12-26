/**
 * A provider whose usage syncs (src/providers/connections/provider-sync.ts) fail the same way for
 * most of its connections: a bug in our adapter, or a change in the provider's API. A sync records
 * its failure on the connection instead of throwing, so its queued task never counts as failing.
 *
 * The hourly cron reads the connections as the last hour's syncs left them and keeps one health
 * issue per provider (src/operator/health-issues.ts), told to operators once it has failed three
 * checks in a row. One account's own problem stays quiet, and so does a refused token, which its
 * workspace hears about (src/operator/integration-issues.ts).
 */
import { and, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { recordOutcomes } from "./health-issues.ts";

const KIND = "provider-sync";
/** The fewest connections that have to fail alike: one alone may be that account's own problem. */
const MIN_FAILING = 2;

/** What an error starts with, such as "400 from usejog.com", without the details of one answer. */
const errorStart = (error: string) => error.split(":")[0]!.trim().slice(0, 100);

/** Each provider most of whose connections fail alike, and what operators read about it. */
export async function findFailingProviderSyncs(db: Db) {
  const c = schema.providerConnection;
  const rows = await db
    .select({ provider: c.provider, failure: c.failure, error: c.error })
    .from(c)
    .where(
      or(
        // One that hasn't synced yet says nothing either way.
        and(isNull(c.failure), isNotNull(c.lastSyncedAt)),
        ne(c.failure, "token_rejected"),
      ),
    );
  const providers = new Map<string, { total: number; errors: Map<string, number> }>();
  for (const row of rows) {
    const provider = providers.get(row.provider) ?? { total: 0, errors: new Map() };
    provider.total++;
    if (row.failure) {
      const error = errorStart(row.error ?? "unknown error");
      provider.errors.set(error, (provider.errors.get(error) ?? 0) + 1);
    }
    providers.set(row.provider, provider);
  }
  return [...providers].flatMap(([provider, { total, errors }]) => {
    const [worst] = [...errors].sort((a, b) => b[1] - a[1]);
    if (!worst) return [];
    const [error, failing] = worst;
    if (failing < MIN_FAILING || failing * 2 <= total) return [];
    return [{ key: `${KIND}:${provider}`, summary: `${error} (${failing} of ${total} accounts)` }];
  });
}

/** The hourly check: counts a failure for each such provider, and clears the ones that recovered. */
export async function checkProviderSyncs(db: Db, now = new Date()) {
  const issue = schema.healthIssue;
  const [failing, open] = await Promise.all([
    findFailingProviderSyncs(db),
    db
      .select({ key: issue.key })
      .from(issue)
      .where(and(eq(issue.kind, KIND), isNull(issue.clearedAt))),
  ]);
  const current = new Set(failing.map(({ key }) => key));
  await recordOutcomes(
    db,
    [
      ...failing.map(({ key, summary }) => ({ key, kind: KIND, error: summary }) as const),
      ...open
        .filter(({ key }) => !current.has(key))
        .map(({ key }) => ({ key, kind: KIND }) as const),
    ],
    now,
  );
}
