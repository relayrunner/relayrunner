// Reads every repo an installation can see from GET /installation/repositories, with what the
// webhooks leave out: when each was last pushed, and whether it's archived or a fork. An account
// with hundreds of repos needs these to put the ones in use first: the install's run history
// import (src/ingest/run-history.ts) takes the most recently pushed, and the dashboard's repo lists
// sort by them.
//
// GitHub cost: one call per 100 repos. Runs when the App is installed, before the history import,
// and again when the Router page's setup is read and the last read is older than STALE_MS.
//
// It also reconciles the list. A repo GitHub no longer lists is marked removed, stamped with when
// the read started, so a webhook received after it still wins (src/github/repositories.ts).
import { and, eq, isNull } from "drizzle-orm";
import type { InstallationRepo } from "@relayrunner/github-webhooks";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { appInstallationToken } from "./github-app.ts";
import { listAll } from "./github-api.ts";
import { removeRepositories, upsertRepositories } from "./repositories.ts";

/** How old the last read may be before the Router page's setup reads again. */
export const STALE_MS = 60 * 60 * 1000;
/** Repos read at most: 50 pages. Past it the list isn't whole, so nothing is marked removed. */
export const MAX_SYNCED = 5000;

interface GitHubRepo {
  id: number;
  full_name: string;
  private: boolean;
  pushed_at: string | null;
  archived: boolean;
  fork: boolean;
}

/** Reads the installation's repos from GitHub and stores them. Answers how many it read. */
export async function syncRepositories(
  env: Env,
  db: Db,
  installationId: number,
  now = Date.now(),
): Promise<number> {
  const observedAt = new Date(now);
  const token = await appInstallationToken(env, installationId);
  const listed = await listAll<GitHubRepo>(token, "/installation/repositories", "repositories", {
    cache: false,
    max: MAX_SYNCED,
  });
  const repos: InstallationRepo[] = listed.map((repo) => ({
    id: repo.id,
    fullName: repo.full_name,
    private: repo.private === true,
    pushedAt: repo.pushed_at,
    archived: repo.archived === true,
    fork: repo.fork === true,
  }));
  await upsertRepositories(db, installationId, repos, observedAt);
  if (listed.length < MAX_SYNCED) {
    // Compared here rather than in SQL: D1 binds at most 100 parameters a statement.
    const table = schema.githubRepository;
    const seen = new Set(repos.map((repo) => repo.id));
    const stored = await db
      .select({ id: table.id, fullName: table.fullName, private: table.private })
      .from(table)
      .where(and(eq(table.installationId, installationId), isNull(table.removedAt)));
    await removeRepositories(
      db,
      installationId,
      stored.filter((repo) => !seen.has(repo.id)),
      observedAt,
    );
  }
  await db
    .update(schema.githubInstallation)
    .set({ reposSyncedAt: observedAt })
    .where(eq(schema.githubInstallation.id, installationId));
  return repos.length;
}

/** syncRepositories, logged instead of thrown: callers carry on with the repos already stored. */
export async function trySyncRepositories(
  env: Env,
  db: Db,
  installationId: number,
  now = Date.now(),
) {
  try {
    return await syncRepositories(env, db, installationId, now);
  } catch (error) {
    log.warn("github.repo_sync_failed", "reading the installation's repos failed", {
      installationId,
      error,
    });
    return null;
  }
}

/** Whether the installation's repos were never read, or not within STALE_MS. */
export async function reposStale(db: Db, installationId: number, now = Date.now()) {
  const row = await db
    .select({ syncedAt: schema.githubInstallation.reposSyncedAt })
    .from(schema.githubInstallation)
    .where(eq(schema.githubInstallation.id, installationId))
    .get();
  return !!row && (!row.syncedAt || now - row.syncedAt.getTime() > STALE_MS);
}
