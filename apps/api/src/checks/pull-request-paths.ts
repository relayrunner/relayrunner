/**
 * The parts of a repo each pull request changes, for the Signals page: which areas (top folders)
 * use the most CI minutes, and whether a pull request that only changed docs still ran CI.
 *
 * Before each hourly signals rollup (src/github/installation-tasks.ts), the installation reads the files
 * of its pull requests that ran lately and that have no row yet, or whose newest run is for a
 * commit other than the one read. Newest first, at most MAX_READS a run, so a new installation's 30
 * days of pull requests catch up over a few days instead of spending its rate limit at once. Only
 * names are kept, folded into areas: never a file's contents.
 */
import { DAY_MS, HOUR_MS, LIVE_DAYS } from "../time.ts";
import { and, desc, eq, gt, gte, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { GitHubAccessError, GitHubRateLimitError } from "../github/github-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { pullRequestFiles } from "../github/repos-api.ts";
import { log } from "../log.ts";

const run = schema.workflowRun;
const paths = schema.pullRequestPaths;

// Pull requests read per installation and run, and at once.
const MAX_READS = 60;
const PARALLEL_READS = 4;
// How far back every run looks: a few runs' worth, so a skipped or failed hour is still covered.
const RECENT_MS = 3 * HOUR_MS;
// Areas kept per pull request.
const MAX_AREAS = 50;

// The area of files at the root of the repo.
const ROOT_AREA = "/";

// Folders that hold one project per subfolder, so apps/web is an area and not all of apps.
const CONTAINERS = new Set([
  "apps",
  "packages",
  "services",
  "libs",
  "lib",
  "crates",
  "modules",
  "projects",
  "plugins",
  "cmd",
  "internal",
]);

/** The area a file belongs to: its top folder, or two levels down inside a folder of projects. */
export function areaOf(file: string) {
  const parts = file.split("/");
  if (parts.length === 1) return ROOT_AREA;
  const depth = CONTAINERS.has(parts[0]!) && parts.length > 2 ? 2 : 1;
  return parts.slice(0, depth).join("/");
}

const DOCS_FILE = /\.(md|mdx|markdown|rst|adoc|txt)$/i;
const DOCS_FOLDER = /(^|\/)docs?\//i;
const LICENSE = /(^|\/)(license|licence|copying)(\.[a-z]+)?$/i;

/** Whether a file is documentation: prose files, anything under a docs folder, or a license. */
export function isDocs(file: string) {
  return DOCS_FILE.test(file) || DOCS_FOLDER.test(file) || LICENSE.test(file);
}

/**
 * What a pull request's files say about it. Null names (too many to list, or a pull request that
 * is gone) give no areas.
 */
export function summarize(names: string[] | null) {
  if (names === null) return { areas: [], docsOnly: false };
  return {
    areas: [...new Set(names.map(areaOf))].sort().slice(0, MAX_AREAS),
    docsOnly: names.length > 0 && names.every(isDocs),
  };
}

type DuePullRequest = Awaited<ReturnType<typeof duePullRequests>>[number];

/**
 * The installation's pull requests with a run updated in [from, to] that have no files stored, or
 * whose newest run there is for another commit. With `sinceRead`, only when that run was updated
 * after the files were read: a past day's newest run can be for a commit older than the one read.
 */
function duePullRequests(
  db: Db,
  installationId: number,
  from: number,
  to: number,
  sinceRead = false,
) {
  // Each pull request's newest run, with the greatest of its values that have their times in front:
  // every time has 13 digits.
  const newestOf = (column: SQLiteColumn) =>
    sql<string>`substr(max(${run.githubUpdatedAt} || ${column}), 14)`;
  const newest = db
    .select({
      repositoryId: run.repositoryId,
      repository: newestOf(run.repositoryFullName).as("newest_name"),
      pullRequestNumber: run.pullRequestNumber,
      headSha: newestOf(run.headSha).as("newest_sha"),
      at: sql<number>`max(${run.githubUpdatedAt})`.as("at"),
    })
    .from(run)
    .where(
      and(
        eq(run.installationId, installationId),
        gte(run.githubUpdatedAt, new Date(from)),
        lte(run.githubUpdatedAt, new Date(to)),
        isNotNull(run.pullRequestNumber),
      ),
    )
    .groupBy(run.repositoryId, run.pullRequestNumber)
    .as("newest");
  const newCommit = sql`${paths.headSha} != ${newest.headSha}`;
  return db
    .select({
      repositoryId: newest.repositoryId,
      repository: newest.repository,
      pullRequestNumber: newest.pullRequestNumber,
      headSha: newest.headSha,
    })
    .from(newest)
    .leftJoin(
      paths,
      and(
        eq(paths.repositoryId, newest.repositoryId),
        eq(paths.pullRequestNumber, newest.pullRequestNumber),
      ),
    )
    .where(
      or(
        isNull(paths.headSha),
        sinceRead ? and(newCommit, gt(newest.at, paths.readAt)) : newCommit,
      ),
    )
    .orderBy(desc(newest.at))
    .limit(MAX_READS);
}

/**
 * Reads the files of the installation's recently run pull requests that have none stored, or
 * whose newest run is for another commit. Stops at the first refusal or rate limit: the next
 * hour tries again. Returns how many were read.
 */
export async function syncPullRequestPaths(
  env: Env,
  db: Db,
  installationId: number,
  now = Date.now(),
) {
  const recent = await duePullRequests(db, installationId, now - RECENT_MS, now);
  // Then one of the last LIVE_DAYS days, a different one each hour, for what the recent runs miss: a
  // new installation's history, and what a full or stopped run left. Each day is looked at again
  // after about LIVE_DAYS hours. Reading all of them at once held D1 up for seconds.
  const day = Math.floor(now / HOUR_MS) % LIVE_DAYS;
  const older = await duePullRequests(
    db,
    installationId,
    now - (day + 1) * DAY_MS,
    now - day * DAY_MS,
    true,
  );
  const keyOf = (row: DuePullRequest) => `${row.repositoryId}:${row.pullRequestNumber}`;
  const seen = new Set(recent.map(keyOf));
  const due = [...recent, ...older.filter((row) => !seen.has(keyOf(row)))].slice(0, MAX_READS);
  if (!due.length) return 0;

  const token = await appInstallationToken(env, installationId);
  const rows: (typeof paths.$inferInsert)[] = [];
  let stopped = false;
  async function worker() {
    for (let next = due.shift(); next && !stopped; next = due.shift()) {
      const pullRequestNumber = next.pullRequestNumber!;
      let names: string[] | null;
      try {
        const files = await pullRequestFiles(token, next.repository, pullRequestNumber, {
          cache: false,
        });
        names = files && files.map((file) => file.filename);
      } catch (error) {
        // A missing pull request (deleted, or the repo left the installation) is stored without
        // areas, so it waits for a new commit; a refusal or rate limit stops the run.
        if (!(error instanceof GitHubAccessError || error instanceof GitHubRateLimitError))
          throw error;
        if (!(error instanceof GitHubAccessError && error.status === 404)) {
          stopped = true;
          log.warn("checks.pr_files_stopped", "pull request files stopped", {
            installationId,
            error,
          });
          return;
        }
        names = null;
      }
      rows.push({
        installationId,
        repositoryId: next.repositoryId,
        pullRequestNumber,
        headSha: next.headSha,
        ...summarize(names),
        readAt: new Date(now),
      });
    }
  }
  await Promise.all(Array.from({ length: PARALLEL_READS }, worker));
  // Written together once the reads are done: what was read before a stop still goes in.
  const [first, ...rest] = rows.map((row) =>
    db
      .insert(paths)
      .values(row)
      .onConflictDoUpdate({ target: [paths.repositoryId, paths.pullRequestNumber], set: row }),
  );
  if (first) await db.batch([first, ...rest]);
  return rows.length;
}
