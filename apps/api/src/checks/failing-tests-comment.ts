// One comment on a pull request that lists its failing tests, posted by the main App once a run on
// it fails a test and edited as later runs finish: new failures are added, fixed ones move to a
// struck-through list, and it says when everything passes. Green pull requests never get one.
// It needs Pull requests write; installations that haven't granted it are skipped. A repo turns
// it off with `comments: { failing-tests: false }` in relayrunner.yml.

import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { and, eq } from "drizzle-orm";
import { type Db, createDb, isMissingTable, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { attemptJobs, jobAnnotationList, jobLogTail } from "../github/actions-api.ts";
import { appInstallationToken, rateLimits } from "../github/github-app.ts";
import { writeIssueComment } from "../github/repos-api.ts";
import { FAILED_CONCLUSIONS } from "../ingest/job-counts.ts";
import { log } from "../log.ts";
import {
  type FailingTest,
  type WorkflowFailures,
  failedTests,
  failingTestsComment,
  isNewerRun,
  nextWorkflowState,
} from "./failing-tests.ts";
import { loadRepoConfig } from "./repo-config.ts";

type RunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

// Failed jobs read per run, each a log and an annotations request.
const MAX_JOBS = 10;
const TAIL_BYTES = 256 * 1024;
// Of the installation's hourly API calls, the share these reads leave for routing.
const RESERVE = 0.2;
// Installations that refused a comment lately (no Pull requests write), so their failed runs
// don't spend calls reading logs for a comment that can't be posted.
const REFUSED_MS = 60 * 60_000;
const refusedUntil = new Map<number, number>();

const failures = schema.pullRequestTestFailures;
const comments = schema.pullRequestTestComment;

const isFailed = (conclusion: string | null) =>
  conclusion !== null && FAILED_CONCLUSIONS.includes(conclusion);

/** The failing tests of a run's failed jobs, read from GitHub. */
async function readFailingTests(token: string, repo: string, run: RunMessage["run"]) {
  const jobs = await attemptJobs(token, repo, run.id, run.runAttempt);
  const failed = jobs.filter((job) => isFailed(job.conclusion));
  const read = await Promise.all(
    failed.slice(0, MAX_JOBS).map(async (job): Promise<FailingTest[]> => {
      const [annotations, logText] = await Promise.all([
        jobAnnotationList(token, repo, job.id).catch(() => []),
        jobLogTail(token, repo, job.id, TAIL_BYTES).catch(() => null),
      ]);
      const url = `https://github.com/${repo}/actions/runs/${run.id}/job/${job.id}`;
      return failedTests(annotations, logText).map((name) => ({ name, job: job.name, url }));
    }),
  );
  return read.flat();
}

/** Keep the comment on a pull request current after one of its runs finished. Never throws. */
export async function updateFailingTestsComment(env: Env, message: RunMessage) {
  const { run, installationId } = message;
  const pullRequest = run.pullRequestNumber;
  if (message.action !== "completed" || !installationId || !pullRequest || !run.headSha) return;
  try {
    await update(env, createDb(env.DB), message, installationId, pullRequest);
  } catch (error) {
    // Before the migration runs there's nowhere to keep state: wait for it quietly.
    if (isMissingTable(error)) return;
    log.warn("checks.failing_tests_failed", "failing tests comment not updated", {
      repo: message.repository.fullName,
      pullRequest,
      error: String(error),
    });
  }
}

async function update(
  env: Env,
  db: Db,
  { run, repository }: RunMessage,
  installationId: number,
  pullRequest: number,
) {
  const repo = repository.fullName;
  const onPullRequest = and(
    eq(failures.repositoryId, repository.id),
    eq(failures.pullRequestNumber, pullRequest),
  );
  const [rows, [comment]] = await Promise.all([
    db.select().from(failures).where(onPullRequest),
    db
      .select()
      .from(comments)
      .where(
        and(eq(comments.repositoryId, repository.id), eq(comments.pullRequestNumber, pullRequest)),
      ),
  ]);
  // Someone deleted the comment: leave this pull request alone.
  if (comment?.dismissedAt) return;
  const workflow = String(run.workflowId ?? run.workflowName ?? "");
  const previous = rows.find((row) => row.workflow === workflow) ?? null;
  // A delivery that arrives after a newer run of the same workflow says nothing new.
  if (previous && !isNewerRun({ runId: run.id, runAttempt: run.runAttempt }, previous)) return;
  const failed = isFailed(run.conclusion);
  // Nothing has failed on this pull request yet, and this run didn't either.
  if (!rows.length && !failed) return;
  if ((refusedUntil.get(installationId) ?? 0) > Date.now()) return;

  const token = await appInstallationToken(env, installationId);
  let failing: FailingTest[] = [];
  if (failed) {
    const { core } = await rateLimits(token);
    if (core && core.remaining < core.limit * RESERVE) return;
    failing = await readFailingTests(token, repo, run);
  }
  // A failure that names no test (a build or lint step) doesn't start a comment.
  if (!rows.length && !failing.length) return;

  const state = nextWorkflowState(previous, failing);
  const row = {
    installationId,
    repositoryId: repository.id,
    pullRequestNumber: pullRequest,
    workflow,
    headSha: run.headSha,
    runId: run.id,
    runAttempt: run.runAttempt,
    ...state,
  };
  await db
    .insert(failures)
    .values(row)
    .onConflictDoUpdate({
      target: [failures.repositoryId, failures.pullRequestNumber, failures.workflow],
      set: { ...row, updatedAt: new Date() },
    });

  const workflows: WorkflowFailures[] = [
    ...rows.filter((other) => other.workflow !== workflow),
    row,
  ];
  const body = failingTestsComment(workflows);
  if (!body) return;
  // Only a failing test starts a comment: one that would open with "All tests pass" waits.
  const mayPost = workflows.some((w) => w.failing.length);
  const target = { installationId, repositoryId: repository.id, repo, pullRequest };
  await writeComment(db, target, comment ?? null, body, token, mayPost);
}

interface CommentTarget {
  installationId: number;
  repositoryId: number;
  repo: string;
  pullRequest: number;
}

/** Post the comment, or edit the one already there when its body changed. */
async function writeComment(
  db: Db,
  target: CommentTarget,
  existing: typeof comments.$inferSelect | null,
  body: string,
  token: string,
  mayPost: boolean,
) {
  if (existing?.body === body) return;
  if (!existing?.commentId) {
    if (!mayPost) return;
    const config = await loadRepoConfig(token, target.repo);
    if (config.kind === "config" && !config.failingTestsComment) return;
  }
  const result = await writeIssueComment(
    token,
    target.repo,
    existing?.commentId ? { commentId: existing.commentId } : { issue: target.pullRequest },
    body,
  );
  if (!result.ok && result.status === 403) {
    refusedUntil.set(target.installationId, Date.now() + REFUSED_MS);
    log.info("checks.failing_tests_comment", "failing tests comment refused", {
      repo: target.repo,
      pullRequest: target.pullRequest,
      result: "no_permission",
    });
    return;
  }
  const values = result.ok
    ? { commentId: result.id, body, dismissedAt: null }
    : // Someone deleted it: leave the pull request alone from now on.
      { dismissedAt: new Date() };
  await db
    .insert(comments)
    .values({
      installationId: target.installationId,
      repositoryId: target.repositoryId,
      pullRequestNumber: target.pullRequest,
      ...values,
    })
    .onConflictDoUpdate({
      target: [comments.repositoryId, comments.pullRequestNumber],
      set: { ...values, updatedAt: new Date() },
    });
  log.info("checks.failing_tests_comment", "failing tests comment written", {
    repo: target.repo,
    pullRequest: target.pullRequest,
    result: !result.ok ? "dismissed" : existing?.commentId ? "edited" : "posted",
  });
}

/** Forgets which installations refused a comment, for tests. */
export function forgetRefusedComments() {
  refusedUntil.clear();
}
