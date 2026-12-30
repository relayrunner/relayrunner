/**
 * Open health issues as the operator MCP server answers them (operator/ops-lookups.ts): each with a
 * code that stays the same while its message is reworded, how bad it is, whether we or the customer
 * has to fix it, and what to do next. Repeats in one workspace are one problem. The rules for when
 * an issue opens and who is alerted are in health-issues.ts.
 */
import { providerName } from "@relayrunner/providers";
import { asc, isNull } from "drizzle-orm";
import { waitedRunners } from "../alerts/long-waits.ts";
import { wasLimitPassedToday } from "../alerts/usage-issues.ts";
import { type Db, schema } from "../db/index.ts";
import { DAY_MS } from "../time.ts";
import { type AlertSubject, alertSubjects } from "./alert-subjects.ts";
import { HEALTH_ISSUE_KINDS, type HealthIssueKind } from "./health-issues.ts";
import type { IntegrationId } from "./integration-issues.ts";
import { firstOf } from "./first-of.ts";
import { listed } from "./notify.ts";

type Level = "warn" | "bad";

type Spec = {
  level: Level;
  /** Who has to fix it. */
  owner: "us" | "customer";
  /** The tool to call or the step to take. */
  next: string;
  /**
   * It can stay open for weeks with nothing new, such as a runner someone removed, so after
   * CURRENT_MS it's only counted. Every other problem is current for as long as it's open.
   */
  lingers?: true;
  /** What's wrong with `names`, already joined. `errors` are the issues' own, newest first. */
  message: (names: string, errors: string[]) => string;
};

/** How long a problem that lingers counts as current. */
const CURRENT_MS = DAY_MS;

const ASK_OWNER = "The workspace's owners and admins were told. find_workspace lists them.";
const RUNS = "job_trace shows a run's route decisions, and routing_health the reasons.";

const PROBLEMS = {
  RELAY_JOBS_UNCLAIMED: {
    level: "bad",
    owner: "us",
    next: "Call stuck_jobs to see which ones.",
    message: (_names, [error]) => error!,
  },
  CRON_FAILING: {
    level: "bad",
    owner: "us",
    next: "Look for the error in the relayrunner-api logs.",
    message: (names, [error]) => `${names} keeps failing: ${error}`,
  },
  TASK_FAILING: {
    level: "warn",
    owner: "us",
    next: "Fix the error. For a signals task, rerun_install_task then queues it again.",
    message: (names, [error]) => `${names} keeps failing: ${error}`,
  },
  TASK_LOST: {
    level: "bad",
    owner: "us",
    lingers: true,
    next: "Nothing runs it again by itself. For forget-installation, call rerun_install_task.",
    message: (names, [error]) => `${names} ran out of tries: ${error}`,
  },
  PROVIDER_SYNC_FAILING: {
    level: "warn",
    owner: "us",
    next: "Fix the error, then rerun_install_task with kind provider-sync to check one connection.",
    message: (names, [error]) => `${names} keeps failing for most connections: ${error}`,
  },
  JOBS_UNROUTABLE: {
    level: "warn",
    owner: "customer",
    next: RUNS,
    message: (_names, [error]) => `${error} jobs found no runner in an hour`,
  },
  JOBS_WAITING_LONG: {
    level: "warn",
    owner: "customer",
    next: "Call stuck_jobs with this workspace_id to see which ones.",
    message: (_names, [step]) => `jobs have waited over 30 minutes for ${waitedRunners(step!)}`,
  },
  PROVIDER_NOT_STARTING_JOBS: {
    level: "warn",
    owner: "customer",
    next: `Check the provider's status page. ${ASK_OWNER}`,
    message: (names, errors) =>
      `${names} stopped starting jobs (${Math.max(...errors.map((error) => Number(error) || 0))} in a row)`,
  },
  RELAY_LIMIT_REACHED: {
    level: "warn",
    owner: "customer",
    next: "set_usage_limits shows the limits in its preview, and changes them.",
    message: () => "passed its relay limit today",
  },
  RUNNER_OFFLINE: {
    level: "warn",
    owner: "customer",
    lingers: true,
    next: ASK_OWNER,
    message: (names) => `offline: ${names}`,
  },
  RUNNER_REMOVED: {
    level: "warn",
    owner: "customer",
    lingers: true,
    next: ASK_OWNER,
    message: (names) => `removed on GitHub: ${names}`,
  },
  RUNNER_LOW_DISK: {
    level: "warn",
    owner: "customer",
    lingers: true,
    next: ASK_OWNER,
    message: (names, [error]) => `low on disk (${error}): ${names}`,
  },
  // Current while it's open: one that clears and trips again keeps the date it first tripped.
  RUNNER_SKIPPED: {
    level: "warn",
    owner: "customer",
    next: ASK_OWNER,
    message: (names, errors) => `skipped because ${[...new Set(errors)].join(", or ")}: ${names}`,
  },
  APP_SUSPENDED: integration("The owner has to resume the App on GitHub."),
  PROVIDER_TOKEN_REJECTED: integration("The owner has to connect the provider again."),
  PRICE_FILE_UNREADABLE: integration("Fix the file, then call check_price_file."),
  TELEMETRY_EXPORT_PAUSED: integration(ASK_OWNER),
  LOG_ARCHIVE_PAUSED: integration(ASK_OWNER),
  CHAT_ALERTS_PAUSED: integration(ASK_OWNER),
  GITHUB_MINUTES_UNREADABLE: integration("The owner has to accept the App's new permissions."),
  UNKNOWN_PROBLEM: {
    level: "warn",
    owner: "us",
    next: "Give this kind of health issue a code in apps/api/src/operator/problems.ts.",
    message: (names, [error]) => `${names}: ${error}`,
  },
} as const satisfies Record<string, Spec>;

export type ProblemCode = keyof typeof PROBLEMS;

export const PROBLEM_CODES = Object.keys(PROBLEMS) as [ProblemCode, ...ProblemCode[]];

const specOf = (code: ProblemCode): Spec => PROBLEMS[code];

function integration(next: string) {
  return {
    level: "warn",
    owner: "customer",
    lingers: true,
    next,
    message: (_names: string, errors: string[]) => [...new Set(errors)].join(", "),
  } as const;
}

const CODES: Record<Exclude<HealthIssueKind, "integration">, ProblemCode> = {
  relays: "RELAY_JOBS_UNCLAIMED",
  cron: "CRON_FAILING",
  task: "TASK_FAILING",
  lost: "TASK_LOST",
  "provider-sync": "PROVIDER_SYNC_FAILING",
  unroutable: "JOBS_UNROUTABLE",
  "long-waits": "JOBS_WAITING_LONG",
  "provider-stalled": "PROVIDER_NOT_STARTING_JOBS",
  "usage-limit": "RELAY_LIMIT_REACHED",
  offline: "RUNNER_OFFLINE",
  removed: "RUNNER_REMOVED",
  "low-disk": "RUNNER_LOW_DISK",
  machine: "RUNNER_SKIPPED",
};

/** By what an integration issue's key names after "integration:" (integration-issues.ts). */
const INTEGRATION_CODES: Record<IntegrationId, ProblemCode> = {
  "app-suspended": "APP_SUSPENDED",
  "provider-token": "PROVIDER_TOKEN_REJECTED",
  "price-file": "PRICE_FILE_UNREADABLE",
  "telemetry-paused": "TELEMETRY_EXPORT_PAUSED",
  "log-bucket-paused": "LOG_ARCHIVE_PAUSED",
  "chat-paused": "CHAT_ALERTS_PAUSED",
  "github-minutes": "GITHUB_MINUTES_UNREADABLE",
};

/** The code of a health issue, from its kind and, for an integration, its key. */
export function problemCode({ key, kind }: { key: string; kind: string }): ProblemCode {
  const code =
    kind === "integration"
      ? INTEGRATION_CODES[key.split(":")[1] as IntegrationId]
      : CODES[kind as keyof typeof CODES];
  return code ?? "UNKNOWN_PROBLEM";
}

export type Problem = {
  code: ProblemCode;
  level: Level;
  owner: "us" | "customer";
  workspace: { id: string; name: string } | null;
  message: string;
  /** How many runners, tasks or runner types it covers. */
  count: number;
  /** When the first of them broke, and the latest. */
  since: string;
  latest: string;
  /** False while it has failed fewer times in a row than it takes to alert anyone. */
  confirmed: boolean;
  current: boolean;
  next: string;
};

/** The most names one message lists. */
const MAX_NAMES = 5;

type Row = typeof schema.healthIssue.$inferSelect;

function problemOf(rows: Row[], subjects: Map<string, AlertSubject>, now: Date): Problem {
  const code = problemCode(rows[0]!);
  const spec = specOf(code);
  const newest = rows.toSorted((a, b) => b.firstFailedAt.getTime() - a.firstFailedAt.getTime());
  const latest = newest[0]!.firstFailedAt;
  const workspace = subjects.get(newest[0]!.key)?.workspace;
  const confirmed = newest.some(
    (row) => row.failures >= (HEALTH_ISSUE_KINDS[row.kind as HealthIssueKind]?.threshold ?? 1),
  );
  // An installation's task that has no workspace any more: what broke is gone, so it can't recover.
  const leftover = code === "TASK_FAILING" && !workspace;
  return {
    code,
    level: confirmed ? spec.level : "warn",
    owner: spec.owner,
    workspace: workspace ? { id: workspace.id, name: workspace.name } : null,
    message: spec.message(
      listed(
        newest.map((row) => subjects.get(row.key)?.name ?? row.key),
        MAX_NAMES,
      ),
      newest.map((row) => row.error),
    ),
    count: rows.length,
    since: newest.at(-1)!.firstFailedAt.toISOString(),
    latest: latest.toISOString(),
    confirmed,
    current: !(spec.lingers || leftover) || now.getTime() - latest.getTime() < CURRENT_MS,
    next: spec.next,
  };
}

/** Every open problem, or every one with `code`: ours first, then the bad ones, then the newest. */
export async function openProblems(
  db: Db,
  { code: wanted, now = new Date() }: { code?: ProblemCode; now?: Date } = {},
): Promise<Problem[]> {
  const issue = schema.healthIssue;
  const open = await db.select().from(issue).where(isNull(issue.clearedAt)).orderBy(asc(issue.key));
  // A relay limit's issue stays open long after its day ended.
  const rows = open.filter(
    (row) =>
      (!wanted || problemCode(row) === wanted) &&
      (row.kind !== "usage-limit" || wasLimitPassedToday(row.error, row.firstFailedAt, now)),
  );
  const subjects = await alertSubjects(db, rows, providerName);
  const groups = Map.groupBy(rows, (row) => {
    // Our own failures each have their own cause, so they stay apart.
    const code = problemCode(row);
    const workspaceId = subjects.get(row.key)?.workspace?.id;
    return specOf(code).owner === "us" ? row.key : `${code}:${workspaceId ?? row.key}`;
  });
  return [...groups.values()]
    .map((group) => problemOf(group, subjects, now))
    .toSorted(
      (a, b) =>
        Number(b.owner === "us") - Number(a.owner === "us") ||
        Number(b.level === "bad") - Number(a.level === "bad") ||
        b.latest.localeCompare(a.latest),
    );
}

/** The most problems one answer lists. */
export const MAX_PROBLEMS = 20;

/** The current problems, and only a count by code of the ones that have been open for longer. */
export function summarizeProblems(problems: Problem[]) {
  const current = problems.filter((problem) => problem.current);
  const older = Map.groupBy(
    problems.filter((problem) => !problem.current),
    (problem) => problem.code,
  );
  const { rows, leftOut } = firstOf(current, MAX_PROBLEMS);
  return {
    problems: rows.map(({ current: _current, ...problem }) => problem),
    problemsLeftOut: leftOut,
    older: [...older]
      .map(([code, list]) => ({
        code,
        count: list.reduce((sum, problem) => sum + problem.count, 0),
        workspaces: new Set(list.flatMap(({ workspace }) => workspace?.id ?? [])).size,
        since: list.map((problem) => problem.since).toSorted()[0]!,
      }))
      .toSorted((a, b) => b.count - a.count),
  };
}

/** Problems in full, older ones too, for list_problems. */
export async function listProblems(
  db: Db,
  { code, workspaceId, limit }: { code?: ProblemCode; workspaceId?: string; limit: number },
  now = new Date(),
) {
  const open = await openProblems(db, { code, now });
  const { rows, leftOut } = firstOf(
    open.filter(({ workspace }) => !workspaceId || workspace?.id === workspaceId),
    limit,
  );
  return { problems: rows, leftOut };
}
