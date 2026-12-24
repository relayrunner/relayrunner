// Job types people set themselves: a `job-types` map in the repo's relayrunner.yml, or a pick on
// Performance › Job types. Both win over the name rules and the model, and the repo file wins
// over the dashboard for the jobs it names. A type is one of the built-in ids or any other name,
// which is a custom type: it shows under its own name on Job types and counts as `other`
// wherever a built-in type is needed (builtInType).
import { and, eq, gte, isNull, lt, sql } from "drizzle-orm";
import type { JobTypeSource } from "@relayrunner/api-types";
import { createDb, createReplicaDb, type Db, isMissingTable, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { loadRepoConfigs } from "../checks/repo-config.ts";
import { readDays } from "../reports/day-reads.ts";
import type { Window } from "../reports/report-window.ts";
import { DAY_MS, utcDay } from "../time.ts";
import { z } from "zod";
import { jobTypeNameSchema } from "./job-type-names.ts";

// Repo rows match a job in any of the repo's workflows.
const ANY_WORKFLOW = "*";

type SettingRow = {
  repositoryId: number;
  source: string;
  workflow: string;
  job: string;
  type: string;
};

/** The workspace's set types; none before the table's migration has run. */
export async function readJobTypeSettings(db: Db, workspaceId: string): Promise<SettingRow[]> {
  const table = schema.jobTypeSetting;
  try {
    return await db
      .select({
        repositoryId: table.repositoryId,
        source: table.source,
        workflow: table.workflow,
        job: table.job,
        type: table.type,
      })
      .from(table)
      .where(eq(table.workspaceId, workspaceId));
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

/** A `*` pattern as a whole-name, case-blind match. */
const pattern = (glob: string) =>
  new RegExp(
    `^${glob
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
    "i",
  );

type Found = { type: string; by: Extract<JobTypeSource, "repo" | "dashboard"> };

/**
 * A lookup of the set type for a job, by its repo, its workflow's stable name and its name without
 * a matrix leg's "(…)": the repo file's first, then the dashboard's, else null. In the repo file
 * an exact name beats a pattern, and a longer pattern beats a shorter one. Names match without case.
 */
export function settingLookup(rows: SettingRow[]) {
  const key = (...parts: (number | string)[]) => parts.join("\0").toLowerCase();
  const repoExact = new Map<string, string>();
  const repoPatterns = new Map<number, { test: RegExp; type: string; length: number }[]>();
  const dashboard = new Map<string, string>();
  for (const row of rows) {
    if (row.source === "dashboard") {
      dashboard.set(key(row.repositoryId, row.workflow, row.job), row.type);
    } else if (row.job.includes("*")) {
      const list = repoPatterns.get(row.repositoryId) ?? [];
      list.push({ test: pattern(row.job), type: row.type, length: row.job.length });
      repoPatterns.set(row.repositoryId, list);
    } else {
      repoExact.set(key(row.repositoryId, row.job), row.type);
    }
  }
  for (const list of repoPatterns.values()) list.sort((a, b) => b.length - a.length);

  return (repositoryId: number, workflow: string, job: string): Found | null => {
    const repo =
      repoExact.get(key(repositoryId, job)) ??
      repoPatterns.get(repositoryId)?.find((entry) => entry.test.test(job))?.type;
    if (repo) return { type: repo, by: "repo" };
    const picked = dashboard.get(key(repositoryId, workflow, job));
    return picked ? { type: picked, by: "dashboard" } : null;
  };
}

/** A dashboard pick: the job as the report names it, and its type or null to clear it. */
export const jobTypeSettingSchema = z.object({
  repositoryId: z.number().int().positive(),
  workflow: z.string().max(500).nullable(),
  job: z.string().min(1).max(500),
  type: jobTypeNameSchema.nullable(),
});

type DashboardJob = { repositoryId: number; workflow: string; job: string };

const dashboardRow = (workspaceId: string, job: DashboardJob) => {
  const table = schema.jobTypeSetting;
  return and(
    eq(table.workspaceId, workspaceId),
    eq(table.repositoryId, job.repositoryId),
    eq(table.source, "dashboard"),
    eq(table.workflow, job.workflow),
    eq(table.job, job.job),
  );
};

/** The type picked for one job in the dashboard, or null. The workflow is its stable name. */
export async function dashboardJobType(db: Db, workspaceId: string, job: DashboardJob) {
  const [row] = await db
    .select({ type: schema.jobTypeSetting.type })
    .from(schema.jobTypeSetting)
    .where(dashboardRow(workspaceId, job));
  return row?.type ?? null;
}

/** Sets or clears (type null) one job's type from the dashboard. */
export async function setDashboardJobType(
  db: Db,
  workspaceId: string,
  job: DashboardJob,
  type: string | null,
  userId: string,
  now = Date.now(),
) {
  const table = schema.jobTypeSetting;
  if (type === null) {
    await db.delete(table).where(dashboardRow(workspaceId, job));
    return;
  }
  const values = { type, setBy: userId, setAt: new Date(now) };
  await db
    .insert(table)
    .values({ workspaceId, source: "dashboard", ...job, ...values })
    .onConflictDoUpdate({
      target: [table.workspaceId, table.repositoryId, table.source, table.workflow, table.job],
      set: values,
    });
}

// The repos whose files are read: the ones with jobs this recently, the busiest first. Each
// costs up to two GitHub reads (most repos have no file), so an installation's are read every
// few hours rather than every hour.
const ACTIVE_DAYS = 7;
const MAX_REPOS = 50;
const EVERY_HOURS = 4;

/** Whether the hourly task reads the installation's relayrunner.yml files this hour. */
export const repoJobTypesHour = (installationId: number, now = Date.now()) =>
  new Date(now).getUTCHours() % EVERY_HOURS === installationId % EVERY_HOURS;

/**
 * Copies the `job-types` map from each active repo's relayrunner.yml into job_type_setting, so
 * reports read it without GitHub. A repo with no file, or a file without the map, loses its rows;
 * a file that doesn't parse keeps the last good ones. Writes only what changed, and answers how
 * many repos changed.
 */
export async function syncRepoJobTypes(env: Env, installationId: number, now = Date.now()) {
  const replica = createReplicaDb(env.DB);
  const [workspace] = await replica
    .select({ id: schema.workspace.id })
    .from(schema.workspace)
    .where(eq(schema.workspace.installationId, installationId));
  if (!workspace) return 0;

  const [active, saved] = await Promise.all([
    activeRepos(replica, installationId, now),
    readJobTypeSettings(replica, workspace.id),
  ]);
  if (!active.length) return 0;

  const savedByRepo = new Map<number, Record<string, string>>();
  for (const row of saved) {
    if (row.source !== "repo") continue;
    const types = savedByRepo.get(row.repositoryId) ?? {};
    types[row.job] = row.type;
    savedByRepo.set(row.repositoryId, types);
  }
  const token = await appInstallationToken(env, installationId);
  const configs = await loadRepoConfigs(
    token,
    active.map((row) => row.fullName),
  );
  const changed = active.flatMap((row, index) => {
    const config = configs[index]!;
    if (config.kind === "invalid") return [];
    const next = config.kind === "config" ? config.jobTypes : {};
    return sameMap(savedByRepo.get(row.id) ?? {}, next) ? [] : [{ repositoryId: row.id, next }];
  });
  if (changed.length) await replaceRepoRows(createDb(env.DB), workspace.id, changed, now);
  return changed.length;
}

/**
 * The installation's repos that ran jobs in the last ACTIVE_DAYS, the busiest first. Jobs are counted
 * a day at a time (day-reads.ts), and only the days that changed since the last read: a busy
 * workspace's week in one query held up D1 for seconds.
 */
async function activeRepos(db: Db, installationId: number, now: number) {
  const timing = schema.jobTiming;
  const repo = schema.githubRepository;
  const origin = utcDay(now) - ACTIVE_DAYS * DAY_MS;
  const window = { from: origin, to: now + DAY_MS };
  const inWindow = ({ from, to }: Window) =>
    and(
      eq(timing.installationId, installationId),
      gte(timing.completedAt, new Date(from)),
      lt(timing.completedAt, new Date(to)),
    );
  const day = sql<number>`cast((${timing.completedAt} - ${origin}) / ${DAY_MS} as integer)`;
  const [counts, repos] = await Promise.all([
    db
      .select({ day, rows: sql<number>`count(*)` })
      .from(timing)
      .where(inWindow(window))
      .groupBy(sql`1`),
    db
      .select({ id: repo.id, fullName: repo.fullName })
      .from(repo)
      .where(and(eq(repo.installationId, installationId), isNull(repo.removedAt))),
  ]);
  const days = await readDays(["active-repos", installationId], window, origin, counts, (part) =>
    db
      .select({ id: timing.repositoryId, jobs: sql<number>`count(*)` })
      .from(timing)
      .where(inWindow(part))
      .groupBy(timing.repositoryId),
  );
  const jobs = new Map<number, number>();
  for (const row of days.flat()) jobs.set(row.id, (jobs.get(row.id) ?? 0) + row.jobs);
  return repos
    .filter(({ id }) => jobs.has(id))
    .sort((a, b) => jobs.get(b.id)! - jobs.get(a.id)!)
    .slice(0, MAX_REPOS);
}

const sameMap = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([key, value]) => b[key] === value);

/** Replaces the repo rows of each changed repo, in one batch. */
async function replaceRepoRows(
  db: Db,
  workspaceId: string,
  repos: { repositoryId: number; next: Record<string, string> }[],
  now: number,
) {
  const table = schema.jobTypeSetting;
  const [first, ...rest] = repos.flatMap(({ repositoryId, next }) => {
    const rows = Object.entries(next).map(([job, type]) => ({
      workspaceId,
      repositoryId,
      source: "repo",
      workflow: ANY_WORKFLOW,
      job,
      type,
      setBy: null,
      setAt: new Date(now),
    }));
    const remove = db
      .delete(table)
      .where(
        and(
          eq(table.workspaceId, workspaceId),
          eq(table.repositoryId, repositoryId),
          eq(table.source, "repo"),
        ),
      );
    return rows.length ? [remove, db.insert(table).values(rows)] : [remove];
  });
  await db.batch([first!, ...rest]);
}
