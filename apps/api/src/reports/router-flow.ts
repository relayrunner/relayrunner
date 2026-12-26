// The Usage page's flow chart: each repo's jobs, by how the router placed them and the provider and
// runner size that ran them, in jobs, billed minutes and estimated cost.
//
// A job went through the router when a pick routed it (src/reports/job-sql.ts); that pick says
// whether it took the first step that fit, moved down the order (and why, as on the Router page's
// outcomes), or queued for a machine. Every other job that ran skipped the router: its labels named
// a runner directly. Picks are left out, as on the rest of the page.
//
// Cost is estimated as the provider pages do: the services at list price, GitHub's runners at its
// rates in private repos, self-hosted runners and machines free.
//
// Database cost: a job_report_day row per finished day (saved-days.ts). The rest of the window (all of
// it when filtered) is a range of job_timing_installation_idx, a day at a time for a busy workspace
// (day-reads.ts), each job looking up its run attempt's picks by route_decision_pick_idx, grouped by
// what prices a job, the repo and the pick's outcome. Then a lookup of each repo for whether it's
// public, and one read of the machines that ran the jobs for their VM sizes. Saved days go when
// job_timing's do, so the window keeps to RAW_RETENTION_DAYS.
import {
  type FlowLink,
  type FlowRoute,
  hasRunFilters,
  type RouterFlow,
  type RunFilters,
} from "@relayrunner/api-types";
import { providerOfEnvironment } from "@relayrunner/providers";
import { type SQL, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { DAY_MS, RAW_RETENTION_DAYS } from "../time.ts";
import { readJobsByDay } from "./day-reads.ts";
import { d1Source } from "./job-source.ts";
import { readSavedDays, type SavedReport } from "./saved-days.ts";
import { environmentFor, MACHINE, nameMachines } from "./environments.ts";
import { billedMinutesReader } from "./billed-minutes.ts";
import {
  BILLED_MINUTES,
  DURATION_MS,
  jobRoutingPick,
  type JobOwner,
  windowWhere,
} from "./job-sql.ts";
import { jobPerMinute } from "./minute-rates.ts";
import type { Environment } from "./job-times.ts";
import type { Window } from "./report-window.ts";
import { moveReason } from "../ingest/route-decision-hours.ts";
import { cents, pricePeriods, tenths } from "./runner-rates.ts";
import { repoPrivacy } from "./repo-privacy.ts";
import { jobFilterSql } from "./run-filters.ts";

const job = schema.jobTiming;
const decision = schema.routeDecision;

/** A row of flowQuery. */
interface FlowRow {
  period: number;
  labels: string;
  runner_group_name: string | null;
  machine_id: string | null;
  repository_id: number;
  repository: string;
  /** The pick's skips as JSON, or null when the jobs skipped the router. */
  skipped: string | null;
  waited: number | null;
  jobs: number;
  billed: number;
  run_ms: number;
}

/** How a pick placed its job, from its skips and whether it queued. */
export function flowRoute(skipped: string | null, waited: boolean): FlowRoute {
  if (skipped === null) return "direct";
  if (waited) return "waited";
  return moveReason(JSON.parse(skipped) as { reason: string }[]) ?? "first";
}

/**
 * The owner's jobs in a stretch of time, summed. `period` splits them where prices changed
 * (pricePeriods).
 */
const flowQuery = (
  owner: JobOwner,
  { from, to }: Window,
  period: SQL = sql`0`,
  filters: RunFilters = {},
) => sql`
  with jobs as (
    select ${period} as period, ${job.labels} as labels,
      ${job.runnerGroupName} as runner_group_name, ${job.machineId} as machine_id,
      ${job.repositoryId} as repository_id, ${job.repositoryFullName} as repository,
      ${BILLED_MINUTES} as billed, ${DURATION_MS} as run_ms, ${jobRoutingPick} as pick
    from ${job}
    where ${windowWhere(owner, new Date(from), to)} and ${jobFilterSql(filters)}
  )
  select jobs.period, jobs.labels, jobs.runner_group_name, jobs.machine_id, jobs.repository_id,
    jobs.repository, ${decision.skipped} as skipped, ${decision.waitedAt} is not null as waited,
    count(*) as jobs, sum(jobs.billed) as billed, sum(jobs.run_ms) as run_ms
  from jobs left join ${decision} on ${decision.id} = jobs.pick
  group by 1, 2, 3, 4, 5, 6, 7, 8`;

/** A finished day. Its rows' period is the report's to fill in, since prices can change later. */
export const savedFlow: SavedReport<FlowRow[]> = {
  report: "router-flow",
  version: 2,
  days: RAW_RETENTION_DAYS,
  read: (db, installationId, day) => db.all<FlowRow>(flowQuery(installationId, day)),
};

export async function routerFlow(
  db: Db,
  workspaceId: string,
  window: Window,
  filters: RunFilters = {},
  now = Date.now(),
): Promise<RouterFlow> {
  const to = window.to;
  const from = Math.max(window.from, to - RAW_RETENTION_DAYS * DAY_MS);
  const book = await loadWorkspacePriceBook(db, { workspaceId }, now);
  const prices = pricePeriods(book, job.completedAt, from, to);
  const read = (stretch: Window) =>
    readJobsByDay(d1Source(db, workspaceId), stretch, (part) =>
      db.all<FlowRow>(flowQuery(workspaceId, part, prices.period, filters)),
    );
  const ofDay = (rows: FlowRow[], day: number) => {
    const period = prices.of(day);
    // A day whose prices changed partway is read again, split where they did.
    if (period !== prices.of(day + DAY_MS - 1)) return null;
    return rows.map((row) => ({ ...row, period }));
  };
  // Saved days are summed over every run, so a filter reads the whole window.
  const days = hasRunFilters(filters)
    ? await read({ from, to })
    : await readSavedDays(db, workspaceId, savedFlow, { from, to }, { ofDay, read });
  const rows = days.flat();
  const privacy = await repoPrivacy(
    db,
    rows.map((row) => row.repository_id),
  );

  // Label sets repeat across repos, periods and routes: read each once.
  const runners = new Map<string, { labels: string[]; env: Environment; provider: string }>();
  const runnerOf = (row: FlowRow) => {
    const key = `${row.labels}\0${row.runner_group_name ?? ""}\0${row.machine_id ?? ""}`;
    let runner = runners.get(key);
    if (!runner) {
      const labels = JSON.parse(row.labels) as string[];
      const env = environmentFor(labels, row.runner_group_name, row.machine_id);
      runner = { labels, env, provider: providerOfEnvironment(env.key, isCatalogProvider) };
      runners.set(key, runner);
    }
    return runner;
  };

  for (const row of rows) runnerOf(row);
  // A machine's size is its VM's, from its row.
  const machines = new Map<string, Environment>();
  for (const { env } of runners.values())
    if (env.key.startsWith(MACHINE)) machines.set(env.key, env);
  await nameMachines(db, workspaceId, machines);

  const links = new Map<string, FlowLink>();
  let unpricedJobs = 0;
  const billedOn = billedMinutesReader();
  for (const row of rows) {
    const { labels, env, provider } = runnerOf(row);
    const vcpus = env.size?.vcpus ?? null;
    const route = flowRoute(row.skipped, Boolean(Number(row.waited)));
    const jobs = Number(row.jobs);
    const minutes = billedOn(labels, row.runner_group_name, Number(row.run_ms), Number(row.billed));
    const perMinute = jobPerMinute(
      book,
      provider,
      env,
      labels,
      row.runner_group_name,
      prices.at(Number(row.period)),
      privacy.get(row.repository_id) === false,
    );
    if (perMinute === null) unpricedJobs += jobs;
    const key = `${row.repository}\0${route}\0${provider}\0${vcpus}`;
    const link = links.get(key) ?? {
      repository: row.repository,
      route,
      provider,
      vcpus,
      jobs: 0,
      minutes: 0,
      cost: 0,
    };
    link.jobs += jobs;
    link.minutes += minutes;
    link.cost += minutes * (perMinute ?? 0);
    links.set(key, link);
  }

  return {
    from,
    to,
    links: [...links.values()]
      .map((link) => ({ ...link, minutes: tenths(link.minutes), cost: cents(link.cost) }))
      .sort((a, b) => b.jobs - a.jobs),
    unpricedJobs,
  };
}
