// GitHub gives an account's installation a new id each time the App is uninstalled and installed
// again. RelayRunner keeps the first one for good: it's the key of github_installation, and so of
// every repo, job, run and total stored under it here and in the history database. A reinstall only
// adds a row to installation_github_id, which is how a workspace comes back with its history.
//
// So the two ids have to be told apart where they meet GitHub, and only there:
//
// - What GitHub sends is turned into ours by installationIdOf: webhooks (src/ingest/webhook-queue.ts)
//   and the lists of installations. News of an installation itself goes through recognizeInstallation.
// - What asks GitHub about an installation, or links to it, needs githubIdOf: minting its token
//   (src/github/github-app.ts), reading or removing it, and its settings page.
//
// Everywhere else, `installationId` is ours.
import { and, desc, eq, gt, inArray, max, ne, sql } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { Recent } from "../recent.ts";

const table = schema.installationGithubId;
const installations = schema.githubInstallation;

// A deploy ahead of its migration: nothing was installed again yet.
const noneYet = (error: unknown): never[] => {
  if (isMissingTable(error)) return [];
  throw error;
};

/** GitHub's current ids of installations that have one other than ours. */
async function changedIds(db: Db, installationIds: number[]) {
  if (!installationIds.length) return new Map<number, number>();
  const rows = await db
    .select({ id: table.installationId, githubId: max(table.githubId) })
    .from(table)
    // D1 takes at most 100 bound values, and the table is small enough to read whole.
    .where(installationIds.length > 50 ? undefined : inArray(table.installationId, installationIds))
    .groupBy(table.installationId)
    .catch(noneYet);
  return new Map(rows.map((row) => [row.id, Number(row.githubId)]));
}

/** The id GitHub has for an installation now. */
export async function githubIdOf(db: Db, installationId: number) {
  return (await changedIds(db, [installationId])).get(installationId) ?? installationId;
}

/** Rows of installations, each with the id GitHub has for it now. */
export async function withGithubIds<T extends { id: number }>(db: Db, rows: T[]) {
  const changed = await changedIds(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({ ...row, githubId: changed.get(row.id) ?? row.id }));
}

/** Our id for each of GitHub's that differs from it, for reading a whole list of theirs. */
export async function installationIdsByGithubId(db: Db) {
  const rows = await db.select().from(table).catch(noneYet);
  return new Map(rows.map((row) => [row.githubId, row.installationId]));
}

// Which installation an id of GitHub's belongs to never changes once it's known.
// Ten minutes, for one deleted while the App stays installed.
const KNOWN_FOR_MS = 10 * 60_000;
const known = new Recent<number, number | null>(10_000);

// Our id for one of GitHub's, or null when it's of no installation we've recorded.
async function recordedId(db: Db, githubId: number): Promise<number | null> {
  const [[changed], [own]] = await Promise.all([
    db
      .select({ id: table.installationId })
      .from(table)
      .where(eq(table.githubId, githubId))
      .catch(noneYet),
    db.select({ id: installations.id }).from(installations).where(eq(installations.id, githubId)),
  ]);
  return changed?.id ?? own?.id ?? null;
}

/**
 * Our id for one of GitHub's, which is the same one until the App is installed again. One we haven't
 * recorded comes back as it is, and is looked up again next time.
 */
export const installationIdOf = async (db: Db, githubId: number) =>
  (await known.get(
    githubId,
    KNOWN_FOR_MS,
    () => recordedId(db, githubId),
    (id) => id !== null,
  )) ?? githubId;

/** Forgets the ids this isolate knows. For tests. */
export const forgetKnownInstallationIds = () => known.clear();

/**
 * Our id for an installation GitHub just told us about, taking it as the account's previous one
 * installed again when there is one with a workspace. Null when the account has a newer installation:
 * it has one at a time and GitHub's ids only go up, so this news is about one that's gone. That holds
 * also while the previous one's `deleted` webhook hasn't landed yet.
 */
export async function recognizeInstallation(
  db: Db,
  installation: { id: number; account: { id: number; type: string } },
): Promise<number | null> {
  const { id: githubId, account } = installation;
  // Enterprises have ids of their own, which can match an account's, and no workspace to bring back.
  if (account.type === "Enterprise") return githubId;
  const id = await recordedId(db, githubId);
  const ofAccount = and(
    eq(installations.accountId, account.id),
    ne(installations.accountType, "Enterprise"),
  );
  if (id !== null) {
    if ((await githubIdOf(db, id)) !== githubId) return null;
    // One whose workspace was deleted stays a while (src/operator/admin-delete.ts), and the account
    // can have a new one by then.
    const [newer] = await db
      .select({ id: installations.id })
      .from(installations)
      .where(and(ofAccount, gt(installations.id, githubId)))
      .limit(1);
    return newer ? null : id;
  }
  const [previous] = await db
    .select({ id: installations.id })
    .from(installations)
    // Without a workspace, it's one an owner deleted, on its way out.
    .innerJoin(schema.workspace, eq(schema.workspace.installationId, installations.id))
    .where(ofAccount)
    .orderBy(desc(installations.id))
    .limit(1);
  if (!previous) return githubId;
  if ((await githubIdOf(db, previous.id)) > githubId) return null;
  // Checked again with the writes: another caller may have got here first, and the App may have been
  // uninstalled once more since.
  const isNew = sql`not exists (select 1 from ${table} where ${table.installationId} = ${previous.id} and ${table.githubId} >= ${githubId})`;
  await db.batch([
    db
      .update(installations)
      .set({ uninstalledAt: null, suspendedAt: null, githubStateAt: null })
      .where(and(eq(installations.id, previous.id), isNew)),
    // So the runs it missed while uninstalled are read from GitHub (src/ingest/run-history.ts).
    db
      .delete(schema.runHistoryImport)
      .where(and(eq(schema.runHistoryImport.installationId, previous.id), isNew)),
    db.insert(table).values({ githubId, installationId: previous.id }).onConflictDoNothing(),
  ]);
  return previous.id;
}

/** The condition that an installation still has `githubId` on GitHub, or an older one. */
export const notInstalledSince = (githubId: number) =>
  sql`not exists (select 1 from ${table} where ${table.installationId} = ${installations.id} and ${table.githubId} > ${githubId})`;
