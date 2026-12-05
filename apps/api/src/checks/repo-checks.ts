// Which pull request checks each of a workspace's repos turns on in its relayrunner.yml, for the
// dashboard's read-only view (Settings › GitHub). The file stays the only switch: this reads it
// from each repo's default branch, the same way the checks do.

import { and, eq, isNull, sql } from "drizzle-orm";
import { schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { findRepo } from "../github/repositories.ts";
import { containerRunnerAllowed } from "../routing/container-runner.ts";
import { loadRepoConfig, type ConfigResult, type LintConfig } from "./repo-config.ts";

// Each repo costs up to two GitHub reads, so only the most recently active ones are read, a few
// at a time. Any other repo can be looked up by name (`?repo=`).
const MAX_REPOS = 30;
const BATCH = 10;
// A repo counts as active when it had a run, a pull request, or a push this recently.
const ACTIVE_MS = 90 * 24 * 60 * 60 * 1000;
// One view per workspace is reused for this long per isolate, so reloading the page doesn't
// read every repo again.
const CACHE_MS = 60_000;

export interface RepoChecks {
  repository: string;
  // Where the file is, such as ".github/relayrunner.yml".
  path: string;
  // Why the file couldn't be read, or null. When set, the checks below are all off.
  error: string | null;
  prTitle: { types: string[] } | null;
  prDescription: { minLength: number } | null;
  lint: LintConfig | null;
  // Whether a failing run posts the comment listing failing tests (on unless the file turns it off).
  failingTestsComment: boolean;
}

export interface RepoChecksView {
  // Only repos that have a relayrunner.yml, most recently active first.
  repositories: RepoChecks[];
  // How many repos were read, and how many the installation has.
  checked: number;
  total: number;
  // Whether lint runs for this account, which is in the lint preview or not.
  lintAvailable: boolean;
}

export interface RepoLookup {
  // The repo's owner/name as GitHub has it, or null when the installation doesn't see it.
  repository: string | null;
  // Its checks, or null when it has no relayrunner.yml (or wasn't found).
  checks: RepoChecks | null;
}

const cache = new Map<string, { view: RepoChecksView; until: number }>();

/** The checks each recently active repo on the workspace's installation turns on. */
export async function repoChecks(
  env: Env,
  db: Db,
  workspaceId: string,
  installation: { id: number; login: string },
  now = Date.now(),
): Promise<RepoChecksView> {
  const cached = cache.get(workspaceId);
  if (cached && now < cached.until) return cached.view;

  const rows = await repoActivity(db, installation.id);
  const names = activeRepos(rows, now);
  const token = names.length ? await appInstallationToken(env, installation.id) : "";
  const configs: [string, ConfigResult][] = [];
  for (let i = 0; i < names.length; i += BATCH) {
    const batch = names.slice(i, i + BATCH);
    const loaded = await Promise.all(batch.map((name) => loadRepoConfig(token, name)));
    batch.forEach((name, index) => configs.push([name, loaded[index]]));
  }

  const view: RepoChecksView = {
    repositories: configs.flatMap(([repository, config]) => {
      const found = repoChecksOf(repository, config);
      return found ? [found] : [];
    }),
    checked: names.length,
    total: rows.length,
    lintAvailable: containerRunnerAllowed(env.CONTAINER_RUNNER_ORGS, installation.login),
  };
  cache.set(workspaceId, { view, until: now + CACHE_MS });
  return view;
}

/** One repo's checks, by owner/name (or just name, on the installation's account). */
export async function lookupRepoChecks(
  env: Env,
  db: Db,
  installation: { id: number; login: string },
  name: string,
): Promise<RepoLookup> {
  const fullName = name.includes("/") ? name : `${installation.login}/${name}`;
  const repo = await findRepo(db, installation.id, fullName);
  if (!repo) return { repository: null, checks: null };
  const token = await appInstallationToken(env, installation.id);
  return {
    repository: repo.fullName,
    checks: repoChecksOf(repo.fullName, await loadRepoConfig(token, repo.fullName)),
  };
}

export interface RepoActivity {
  fullName: string;
  // Null, like pushedAt, until the installation's repos were read from GitHub.
  archived: boolean | null;
  // The repo's last push on GitHub.
  pushedAt: Date | null;
  // Our latest workflow run and pull request in the repo, in ms, or null for none.
  lastRunAt: number | null;
  lastPullRequestAt: number | null;
}

/** Every repo the installation still sees, with what we know of its recent activity. */
async function repoActivity(db: Db, installationId: number): Promise<RepoActivity[]> {
  const repo = schema.githubRepository;
  const run = schema.workflowRun;
  const pr = schema.pullRequest;
  return db
    .select({
      fullName: repo.fullName,
      archived: repo.archived,
      pushedAt: repo.pushedAt,
      lastRunAt: sql<
        number | null
      >`(select max(${run.githubUpdatedAt}) from ${run} where ${run.repositoryId} = ${repo.id})`,
      lastPullRequestAt: sql<
        number | null
      >`(select max(${pr.githubUpdatedAt}) from ${pr} where ${pr.repositoryId} = ${repo.id})`,
    })
    .from(repo)
    .where(and(eq(repo.installationId, installationId), isNull(repo.removedAt)));
}

/**
 * Which repos to read, up to MAX_REPOS: the ones with a run, pull request or push in the last
 * ACTIVE_MS, most recent first. Archived repos are left out. Repos whose last push isn't known yet
 * (listed before pushed_at was stored) fill any room left, by name.
 */
export function activeRepos(rows: RepoActivity[], now: number): string[] {
  const live = rows.filter((row) => !row.archived);
  const active = live
    .map((row) => ({
      name: row.fullName,
      at: Math.max(row.pushedAt?.getTime() ?? 0, row.lastRunAt ?? 0, row.lastPullRequestAt ?? 0),
    }))
    .filter((row) => row.at > now - ACTIVE_MS)
    .sort((a, b) => b.at - a.at || a.name.localeCompare(b.name))
    .map((row) => row.name);
  const picked = new Set(active);
  const unknown = live
    .filter((row) => row.pushedAt === null && !picked.has(row.fullName))
    .map((row) => row.fullName)
    .sort((a, b) => a.localeCompare(b));
  return [...active, ...unknown].slice(0, MAX_REPOS);
}

/** One repo's row, or null when it has no relayrunner.yml. */
export function repoChecksOf(repository: string, config: ConfigResult): RepoChecks | null {
  if (config.kind === "none") return null;
  if (config.kind === "invalid")
    return {
      repository,
      path: config.path,
      error: config.error,
      prTitle: null,
      prDescription: null,
      lint: null,
      failingTestsComment: true,
    };
  const { path, prTitle, prDescription, lint, failingTestsComment } = config;
  return { repository, path, error: null, prTitle, prDescription, lint, failingTestsComment };
}
