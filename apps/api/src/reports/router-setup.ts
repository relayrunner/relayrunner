// What the Router page shows about setup: each workflow that ran in the workspace's repos lately,
// whether its runs went through a relay, and its jobs; the repos the App can see; and the hosted
// provider labels the workspace's jobs ran on. The page's "Use this router" panel steps through one
// repo at a time from this.
//
// Database cost: a job_report_day row per finished day (saved-days.ts). For the rest of the window, a
// count per day from job_timing_installation_idx alone, then ranges of that index; a busy workspace's
// are read a day at a time, and days read before are kept (day-reads.ts). Then a lookup of
// github_repository_installation_idx. None is a scan.
import { finishedIn, inWorkspace, matrixName, PICK } from "./job-sql.ts";
import { DAY_MS, utcDay } from "../time.ts";
import { type DayCount, readDays } from "./day-reads.ts";
import type { Window } from "./report-window.ts";
import { readSavedDays, type SavedReport } from "./saved-days.ts";
import { hostedProviderOf } from "@relayrunner/providers";
import { type SQL, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { installationSettingsUrl } from "../github/github.ts";
import { withGithubIds } from "../github/installation-ids.ts";
import { DEFAULT_DAYS } from "./job-times.ts";
import type { LabelUse, RouterSetup, SetupJob } from "@relayrunner/api-types";

const table = schema.jobTiming;
const repo = schema.githubRepository;

export async function routerSetup(
  db: Db,
  workspaceId: string,
  now = Date.now(),
): Promise<RouterSetup> {
  const since = now - DEFAULT_DAYS * DAY_MS;
  const [days, repos, installation] = await Promise.all([
    readSavedDays(db, workspaceId, savedSetup, sinceThen(since), {
      read: (window) =>
        readJobDays("router-setup", db, workspaceId, window, (part, owner) =>
          readSetup(db, owner, part),
        ),
    }),
    db
      .select({
        id: repo.id,
        fullName: repo.fullName,
        private: repo.private,
        pushedAt: repo.pushedAt,
        archived: repo.archived,
        fork: repo.fork,
      })
      .from(repo)
      .where(sql`${inWorkspace(workspaceId, repo.installationId)} and ${repo.removedAt} is null`),
    db
      .select({
        id: schema.githubInstallation.id,
        accountLogin: schema.githubInstallation.accountLogin,
        accountType: schema.githubInstallation.accountType,
      })
      .from(schema.githubInstallation)
      .where(inWorkspace(workspaceId, schema.githubInstallation.id))
      .get(),
  ]);

  const [onGithub] = await withGithubIds(db, installation ? [installation] : []);
  const workflows = countRuns(days.flatMap(({ runs }) => runs));
  const labels = labelUse(days.flatMap((day) => day.labels));
  const jobsByWorkflow = Map.groupBy(sumJobs(days.flatMap(({ jobs }) => jobs)), workflowKey);

  return {
    days: DEFAULT_DAYS,
    workflows: workflows
      .map((row) => ({
        repositoryId: row.repository_id,
        repository: row.repository,
        workflow: row.workflow,
        runs: row.runs,
        routedRuns: row.routedRuns,
        jobs: setupJobs(jobsByWorkflow.get(workflowKey(row)) ?? []),
      }))
      // Not routed first: those are what's left to set up. Then the busiest.
      .sort(
        (a, b) =>
          Number(a.routedRuns > 0) - Number(b.routedRuns > 0) ||
          b.runs - a.runs ||
          a.repository.localeCompare(b.repository) ||
          a.workflow.localeCompare(b.workflow),
      ),
    labels,
    repos: repos
      .sort((a, b) => a.fullName.localeCompare(b.fullName))
      .map((row) => ({ ...row, pushedAt: row.pushedAt?.toISOString() ?? null })),
    accessUrl: onGithub ? installationSettingsUrl(onGithub) : null,
  };
}

/**
 * The hosted provider labels the workspace's jobs ran on since `since` (epoch ms), busiest first.
 * Only jobs that asked for one label, as a relay's pick does.
 */
export async function hostedLabelUse(db: Db, workspaceId: string, since: number) {
  const days = await readSavedDays(db, workspaceId, savedSetup, sinceThen(since), {
    // The days between only need their labels read.
    read: async (window) => {
      const days = await readJobDays("hosted-labels", db, workspaceId, window, (part, owner) =>
        db.all<LabelRow>(labelsQuery(finishedIn(owner, part))),
      );
      return days.map((labels) => ({ runs: [], jobs: [], labels }));
    },
  });
  return labelUse(days.flatMap((day) => day.labels));
}

const sinceThen = (from: number): Window => ({ from, to: Number.MAX_SAFE_INTEGER });

/** Reads the workspace's jobs that finished in `window`, through readDays by UTC day. */
async function readJobDays<T>(
  name: string,
  db: Db,
  workspaceId: string,
  window: Window,
  read: (window: Window, installationId: number) => Promise<T>,
) {
  const origin = utcDay(window.from);
  // The installation comes with the counts, so days kept for one the workspace has left aren't used.
  const counts = await db.all<DayCount & { installation: number }>(sql`
    select ${table.installationId} as installation,
      cast((${table.completedAt} - ${origin}) / ${DAY_MS} as integer) as day, count(*) as rows
    from ${table}
    where ${finishedIn(workspaceId, window)}
    group by 1, 2`);
  const installation = counts[0]?.installation;
  return readDays([name, installation], window, origin, counts, (part) =>
    read(part, installation!),
  );
}

/** What the report reads of a stretch of its window. */
interface SetupRows {
  runs: RunsRow[];
  jobs: JobRow[];
  labels: LabelRow[];
}

// One after another, for the same reason as the days (day-reads.ts).
async function readSetup(db: Db, installationId: number, window: Window): Promise<SetupRows> {
  const where = finishedIn(installationId, window);
  return {
    runs: await db.all<RunsRow>(runsQuery(where)),
    jobs: await db.all<JobRow>(jobsQuery(where)),
    labels: await db.all<LabelRow>(labelsQuery(where)),
  };
}

/** A finished day, kept as long as hostedLabelUse looks back. */
export const savedSetup: SavedReport<SetupRows> = {
  report: "router-setup",
  version: 1,
  days: 31,
  read: readSetup,
};

interface RunsRow {
  repository_id: number;
  repository: string;
  workflow: string;
  routed: number;
  /** Its run attempts, as `run:attempt`, comma separated. */
  attempts: string;
}

// Lists run attempts instead of counting them: one whose jobs finish on both sides of midnight is
// in two days, and counts once.
const runsQuery = (where: SQL) => sql`
  with runs as (
    select ${table.repositoryId} as repository_id,
      min(${table.repositoryFullName}) as repository,
      min(${table.workflowName}) as workflow,
      max(${PICK}) as routed,
      ${table.runId} || ':' || ${table.runAttempt} as attempt
    from ${table}
    where ${where} and ${table.workflowName} is not null
    group by ${table.repositoryId}, ${table.runId}, ${table.runAttempt})
  select repository_id, repository, workflow, routed, group_concat(attempt) as attempts
  from runs
  group by repository_id, repository, workflow, routed`;

interface JobRow {
  repository_id: number;
  workflow: string;
  name: string;
  label: string;
  runs: number;
  /** Its successful runs with a start time, and their time in all. */
  timed: number;
  ms: number;
}

const jobsQuery = (where: SQL) => sql`
  select repository_id, workflow, name, max(labels) as label, count(*) as runs, count(ms) as timed,
    coalesce(sum(ms), 0) as ms
  from (
    select ${table.repositoryId} as repository_id, ${table.workflowName} as workflow,
      ${table.name} as name, ${table.labels} as labels,
      case when ${table.conclusion} = 'success'
        then ${table.completedAt} - ${table.startedAt} end as ms
    from ${table}
    where ${where} and ${table.workflowName} is not null and not ${PICK}
      and coalesce(${table.conclusion}, '') <> 'skipped')
  group by repository_id, workflow, name`;

interface LabelRow {
  labels: string;
  jobs: number;
}

const labelsQuery = (where: SQL) => sql`
  select ${table.labels} as labels, count(*) as jobs
  from ${table}
  where ${where} and json_array_length(${table.labels}) = 1
    and coalesce(${table.conclusion}, '') <> 'skipped'
  group by ${table.labels}`;

const workflowKey = (row: { repository_id: number; workflow: string }) =>
  `${row.repository_id}:${row.workflow}`;
const least = (a: string, b: string) => (b < a ? b : a);

/** Each workflow's run attempts across the days, and how many of them had a relay. */
function countRuns(rows: RunsRow[]) {
  const counts = [];
  for (const [repository_id, parts] of Map.groupBy(rows, (row) => row.repository_id)) {
    // Only an attempt spanning two days needs a row of its own.
    const attempts = new Map<string, Omit<RunsRow, "attempts">>();
    for (const row of parts) {
      for (const attempt of row.attempts.split(",")) {
        const seen = attempts.get(attempt);
        attempts.set(
          attempt,
          seen
            ? {
                repository_id,
                repository: least(seen.repository, row.repository),
                workflow: least(seen.workflow, row.workflow),
                routed: Math.max(seen.routed, row.routed),
              }
            : row,
        );
      }
    }
    const workflows = new Map<string, { repository: string; runs: number; routedRuns: number }>();
    for (const { workflow, repository, routed } of attempts.values()) {
      const count = workflows.get(workflow) ?? { repository, runs: 0, routedRuns: 0 };
      count.repository = least(count.repository, repository);
      count.runs++;
      if (routed) count.routedRuns++;
      workflows.set(workflow, count);
    }
    for (const [workflow, count] of workflows) counts.push({ repository_id, workflow, ...count });
  }
  return counts;
}

/** Each job's runs and times summed across the days, by name, so a matrix's legs keep one order. */
function sumJobs(rows: JobRow[]) {
  const jobs = new Map<string, JobRow>();
  for (const row of rows) {
    const id = JSON.stringify([row.repository_id, row.workflow, row.name]);
    const seen = jobs.get(id);
    if (!seen) {
      jobs.set(id, { ...row });
      continue;
    }
    if (row.label > seen.label) seen.label = row.label;
    seen.runs += row.runs;
    seen.timed += row.timed;
    seen.ms += row.ms;
  }
  return [...jobs.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function labelUse(rows: LabelRow[]): LabelUse[] {
  const jobs = new Map<string, number>();
  for (const row of rows) jobs.set(row.labels, (jobs.get(row.labels) ?? 0) + row.jobs);
  return [...jobs]
    .flatMap(([labels, count]) => {
      const [label] = JSON.parse(labels) as string[];
      const key = hostedProviderOf(label);
      return key && label ? [{ key, label, jobs: count }] : [];
    })
    .sort((a, b) => b.jobs - a.jobs || a.label.localeCompare(b.label));
}

function setupJobs(rows: JobRow[]): SetupJob[] {
  // A matrix's legs (`test (18)`, `test (20)`) are one job in the workflow file.
  const merged = new Map<string, Omit<SetupJob, "minutes"> & { ms: number | null }>();
  for (const row of rows) {
    const name = matrixName(row.name) ?? row.name;
    const ms = row.timed === 0 ? null : row.ms / row.timed;
    const seen = merged.get(name);
    if (!seen) {
      const labels = JSON.parse(row.label) as string[];
      merged.set(name, {
        name,
        legs: 1,
        label: labels.length === 1 ? (labels[0] ?? null) : null,
        runs: row.runs,
        ms,
      });
      continue;
    }
    // Legs run side by side, so the job's runs are its busiest leg's, its time the slowest leg's.
    seen.legs += 1;
    seen.runs = Math.max(seen.runs, row.runs);
    if (ms !== null) seen.ms = Math.max(seen.ms ?? 0, ms);
  }
  return [...merged.values()]
    .map(({ ms, ...job }) => ({
      ...job,
      minutes: ms === null ? null : Math.max(1, Math.round(ms / 60_000)),
    }))
    .sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
}
