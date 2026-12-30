/**
 * Why a run's jobs failed, for agents (the MCP server's get_run_failures): each failed job's
 * first failed step, whether its runner failed it before any step ran, GitHub's annotations, and
 * a short excerpt of its log around the last error; and one job's, for its panel in History. Logs
 * and annotations come from GitHub when asked, a few calls per failed job, and never more than
 * MAX_JOBS jobs a call. Only someone who can read the repo on GitHub sees them, nothing is stored,
 * and reads stop while the installation is low on API calls. GitHub masks secrets in logs before
 * it stores them.
 */
import { environmentFor } from "./environments.ts";
import { type AskElsewhere, hostedPlatform, troubleElsewhere } from "./elsewhere.ts";
import { inWorkspace, NOT_PICKED_UP, PICK } from "./job-sql.ts";
import { and, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { AppError } from "@relayrunner/errors";
import { SHAPE_PLATFORM_NAMES } from "@relayrunner/providers";
import { jobAnnotations, jobLogTail } from "../github/actions-api.ts";
import { appInstallationToken, rateLimits } from "../github/github-app.ts";
import { userCanReadRepo } from "../github/repos-api.ts";
import { FAILED_CONCLUSIONS } from "../ingest/job-counts.ts";
import { Recent } from "../recent.ts";
import { userGitHubId } from "../github/memberships.ts";
import { DAY_MS } from "../time.ts";
import { failureCauseOf } from "../ai/failure-cause.ts";
import type { JobFailure, NoRunner, RunFailures } from "@relayrunner/api-types";

const timing = schema.jobTiming;

// Failed jobs read per call: each costs a log and an annotations request to GitHub.
export const MAX_JOBS = 5;
// Bytes of each log read from its end, then the excerpt's own limits.
const TAIL_BYTES = 256 * 1024;
export const MAX_LINES = 50;
export const MAX_EXCERPT_CHARS = 8 * 1024;
const MAX_LINE_CHARS = 500;
const MAX_ANNOTATIONS = 10;

// Colour codes: ESC, then "[...m".
// oxlint-disable-next-line no-control-regex
export const ANSI = /\u001b\[[0-9;]*m/g;
export const TIMESTAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/;

/**
 * The part of a log worth reading: up to MAX_LINES lines ending at its last `##[error]` line (or
 * its end, when nothing is marked), without timestamps or colour codes, and no more than
 * MAX_EXCERPT_CHARS. The first line can be cut short, since the log is read from its end.
 */
export function logExcerpt(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(TIMESTAMP, "").replace(ANSI, "").slice(0, MAX_LINE_CHARS));
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  const lastError = lines.findLastIndex((line) => line.includes("##[error]"));
  const end = lastError === -1 ? lines.length : lastError + 1;
  const excerpt = lines.slice(Math.max(0, end - MAX_LINES), end);
  let chars = excerpt.reduce((sum, line) => sum + line.length + 1, 0);
  while (chars > MAX_EXCERPT_CHARS && excerpt.length > 1) chars -= excerpt.shift()!.length + 1;
  return excerpt;
}

// GitHub's annotation on a job it cancelled because none of its hosted runners took it. A person or a
// concurrency group can cancel a job that waited as long, so only this says GitHub gave up.
const NOT_ACQUIRED = /not acquired by runner of type hosted/i;
// Its notice that it's short of a kind of runner. Jobs that got one after a wait can have it too.
const CAPACITY = /due to capacity constraints/i;

const UNCLAIMED = and(eq(timing.conclusion, "cancelled"), NOT_PICKED_UP);

// The workspace's failed jobs that match `where`, with what readFailure needs. GitHub calls a job it
// found no runner for cancelled, so the cancelled ones no runner took are here too; whether GitHub
// gave up on them is only known once their annotations are read (gaveUp).
// `scope` limits the rows to a workspace's (inWorkspace) or a machine's (eq on machineId).
function failedJobs(db: Db, scope: SQL, ...where: SQL[]) {
  return db
    .select({
      id: timing.id,
      installationId: timing.installationId,
      repositoryId: timing.repositoryId,
      repositoryFullName: timing.repositoryFullName,
      name: timing.name,
      conclusion: timing.conclusion,
      labels: timing.labels,
      runnerGroupName: timing.runnerGroupName,
      queuedAt: timing.queuedAt,
      startedAt: timing.startedAt,
      completedAt: timing.completedAt,
      runnerName: timing.runnerName,
      ranSteps: timing.ranSteps,
      failedStep: timing.failedStep,
    })
    .from(timing)
    .where(and(...where, or(inArray(timing.conclusion, FAILED_CONCLUSIONS), UNCLAIMED), scope));
}
type FailedRow = Awaited<ReturnType<typeof failedJobs>>[number];

// What was read lately, reused so opening the same failed job again doesn't ask GitHub again.
// Held in this isolate's memory only, never written anywhere.
const RECENT_MS = 10 * 60_000;
const access = new Recent<string, boolean>(500);
// Without what changes after the read: the model's cause, and how other workspaces are doing.
type StoredFailure = Omit<JobFailure, "cause" | "noRunner"> & {
  noRunner: Omit<NoRunner, "elsewherePercent"> | null;
};
const failures = new Recent<number, StoredFailure | null | undefined>(200);

/** Forgets every read kept above, for tests. */
export function forgetRecentFailures() {
  access.clear();
  failures.clear();
}

// Of the installation's hourly API calls, the share log reads leave for routing.
const RESERVE = 0.1;

/**
 * GitHub for one installation, each asked at most once per request: its token, and whether it has
 * calls to spare. Spare means more than RESERVE of its hourly calls left, so reading logs for
 * people never spends what routing needs (GitHub doesn't count calls to /rate_limit).
 */
function installation(env: Env, installationId: number) {
  let token: Promise<string> | undefined;
  let headroom: Promise<void> | undefined;
  const tokenOnce = () => (token ??= appInstallationToken(env, installationId));
  return {
    token: tokenOnce,
    headroom: () =>
      (headroom ??= (async () => {
        const { core } = await rateLimits(await tokenOnce());
        if (core && core.remaining < core.limit * RESERVE)
          throw new AppError("GITHUB_RATE_LIMITED", {
            retryAfter: Math.max(1, Math.ceil((core.reset.getTime() - Date.now()) / 1000)),
          });
      })()),
  };
}
type Installation = ReturnType<typeof installation>;

/**
 * Throws FORBIDDEN unless the signed-in user can read the repo on GitHub themselves: a workspace
 * member isn't always a collaborator on every repo, and a log can hold anything the job printed.
 */
async function requireRepoAccess(db: Db, userId: string, row: FailedRow, github: Installation) {
  const key = `${row.installationId}:${row.repositoryId}:${userId}`;
  const allowed = await access.get(key, RECENT_MS, async () => {
    const githubId = await userGitHubId(db, userId);
    return (
      githubId !== null && userCanReadRepo(await github.token(), row.repositoryFullName, githubId)
    );
  });
  if (!allowed) throw new AppError("FORBIDDEN");
}

// GitHub's notices about runner images, such as "The ubuntu-latest label will migrate to Ubuntu
// 24.04", show on every job with the label and say nothing about why one failed.
const IMAGE_NOTICE = /\b(?:ubuntu|windows|macos)-latest\b.*\b(?:migrat|redirect)/i;

// Whether no runner took the job, so it has no log to read.
const unclaimed = (row: FailedRow) => row.conclusion === "cancelled" && !row.runnerName;

const platformNames: Record<string, string> = SHAPE_PLATFORM_NAMES;

/** Why GitHub gave up on a job no runner took, or null when its annotations don't say it did. */
function gaveUp(row: FailedRow, annotations: string[]): StoredFailure["noRunner"] {
  if (!annotations.some((message) => NOT_ACQUIRED.test(message))) return null;
  const { queuedAt, completedAt } = row;
  return {
    waitedMs: queuedAt && completedAt ? completedAt.getTime() - queuedAt.getTime() : null,
    capacity: annotations.some((message) => CAPACITY.test(message)),
    platform: platformNames[hostedPlatform(row.labels)?.platform ?? ""] ?? null,
  };
}

/**
 * One failed job with what GitHub says about it. A log GitHub no longer has is null. Null for a
 * cancelled job that GitHub didn't give up on (a person or a concurrency group ended it), and
 * undefined when GitHub couldn't be asked.
 */
async function readFailure(github: Installation, row: FailedRow) {
  const job = { id: row.id, name: row.name, conclusion: row.conclusion! };
  if (unclaimed(row)) return readUnclaimed(github, row, job);
  await github.headroom();
  const details = await failureDetails(await github.token(), row.repositoryFullName, row.id);
  const where = row.startedAt ? environmentFor(row.labels, row.runnerGroupName, null) : null;
  return {
    ...job,
    runner: where?.label ?? null,
    runnerFailed: row.ranSteps === false,
    failedStep: row.failedStep,
    ...details,
    noRunner: null,
  };
}

// GitHub only gives up on its own runners. A label no provider is known by can be one of those.
const onGitHub = (row: FailedRow) =>
  (hostedPlatform(row.labels)?.provider ?? "github") === "github";

async function readUnclaimed(
  github: Installation,
  row: FailedRow,
  job: Pick<JobFailure, "id" | "name" | "conclusion">,
): Promise<StoredFailure | null | undefined> {
  if (!onGitHub(row)) return null;
  await github.headroom();
  const token = await github.token();
  const read = await jobAnnotations(token, row.repositoryFullName, row.id).catch(() => undefined);
  if (!read) return undefined;
  const noRunner = gaveUp(row, read);
  if (!noRunner) return null;
  return {
    ...job,
    runner: environmentFor(row.labels, row.runnerGroupName, null).label,
    runnerFailed: false,
    failedStep: null,
    annotations: usefulAnnotations(read),
    log: [],
    noRunner,
  };
}

const usefulAnnotations = (annotations: string[]) =>
  annotations
    .filter((message) => !IMAGE_NOTICE.test(message))
    .slice(0, MAX_ANNOTATIONS)
    .map((message) => message.slice(0, MAX_LINE_CHARS));

/** A failed job's annotations and log excerpt from GitHub. A log GitHub no longer has is null. */
export async function failureDetails(token: string, repo: string, jobId: number) {
  const [annotations, log] = await Promise.all([
    jobAnnotations(token, repo, jobId).catch(() => []),
    jobLogTail(token, repo, jobId, TAIL_BYTES).catch(() => null),
  ]);
  return {
    annotations: usefulAnnotations(annotations),
    log: log === null ? null : logExcerpt(log),
  };
}

// A read that came back without its log may have hit a passing error, so it isn't kept. The cause
// is asked for after, since ai_cache already keeps answers and AI can be turned off meanwhile.
async function failureRead(
  ask: AskElsewhere,
  env: Env,
  workspaceId: string | null,
  github: Installation,
  row: FailedRow,
): Promise<JobFailure | null> {
  const failure = await failures.get(
    row.id,
    RECENT_MS,
    () => readFailure(github, row),
    (read) => read !== undefined && read?.log !== null,
  );
  if (!failure) return null;
  if (failure.noRunner) {
    const elsewherePercent = await notPickedUpElsewhere(ask, row);
    return { ...failure, cause: null, noRunner: { ...failure.noRunner, elsewherePercent } };
  }
  const cause = workspaceId ? await failureCauseOf(env, workspaceId, failure) : null;
  return { ...failure, noRunner: null, cause };
}

// How other workspaces' jobs on the same runners are doing. That's about the last day, so it says
// nothing about a job from before it.
async function notPickedUpElsewhere(ask: AskElsewhere, row: FailedRow) {
  const on = hostedPlatform(row.labels);
  if (!on || !row.completedAt || Date.now() - row.completedAt.getTime() > DAY_MS) return null;
  return ask(on, row.installationId, "gave-up");
}

/** The failed jobs of one of the workspace's run attempts, with what GitHub says about each. */
export async function runFailures(
  db: Db,
  env: Env,
  workspaceId: string,
  userId: string,
  run: { repositoryId: number; runId: number; runAttempt: number },
): Promise<RunFailures> {
  const rows = await failedJobs(
    db,
    inWorkspace(workspaceId),
    eq(timing.runId, run.runId),
    eq(timing.runAttempt, run.runAttempt),
    eq(timing.repositoryId, run.repositoryId),
    sql`not ${PICK}`,
  ).orderBy(timing.completedAt);
  // Jobs no runner took come last, so ones that were only cancelled don't take a failed job's place.
  const failed = rows.filter((row) => !unclaimed(row));
  const cancelled = rows.filter((row) => unclaimed(row) && onGitHub(row));
  const read = [...failed, ...cancelled].slice(0, MAX_JOBS);
  if (read.length === 0) return { jobs: [], more: 0 };
  const github = installation(env, read[0]!.installationId);
  const ask = troubleElsewhere(db);
  const reads = requireRepoAccess(db, userId, read[0]!, github).then(() =>
    Promise.all(read.map((row) => failureRead(ask, env, workspaceId, github, row))),
  );
  // When nothing failed, not being able to ask about the cancelled jobs isn't an error.
  const answers = await (failed.length ? reads : reads.catch(() => []));
  const jobs = answers.filter((job) => job !== null);
  // The cancelled jobs left out only count when GitHub gave up on one that was read.
  const listed = jobs.some((job) => job.noRunner)
    ? failed.length + cancelled.length
    : failed.length;
  return { jobs, more: Math.max(0, listed - read.length) };
}

/**
 * Why one of the workspace's jobs failed, for its panel in History. Null when the job isn't the
 * workspace's, didn't fail, or was cancelled for another reason than GitHub finding no runner.
 */
export async function jobFailure(
  db: Db,
  env: Env,
  workspaceId: string,
  userId: string,
  jobId: number,
): Promise<JobFailure | null> {
  const [row] = await failedJobs(db, inWorkspace(workspaceId), eq(timing.id, jobId)).limit(1);
  if (!row) return null;
  const github = installation(env, row.installationId);
  await requireRepoAccess(db, userId, row, github);
  return failureRead(troubleElsewhere(db), env, workspaceId, github, row);
}

/**
 * Why a job that ran on `machineId` failed, for RelayRunner for Mac, which asks with the machine's
 * own token. The machine ran the job, so its logs already passed through it: no repo check here.
 * The cause is asked for in `workspaceId`, the machine's workspace for the job's installation, or
 * left out when there's none. Null when the job didn't run there or didn't fail.
 */
export async function machineJobFailure(
  db: Db,
  env: Env,
  machineId: string,
  jobId: number,
  workspaceId: string | null,
): Promise<JobFailure | null> {
  const [row] = await failedJobs(db, eq(timing.machineId, machineId), eq(timing.id, jobId)).limit(
    1,
  );
  if (!row) return null;
  return failureRead(
    troubleElsewhere(db),
    env,
    workspaceId,
    installation(env, row.installationId),
    row,
  );
}
