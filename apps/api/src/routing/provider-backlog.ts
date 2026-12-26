// Whether an account's jobs are piling up on a provider, for steps with a `maxWait`
// (packages/runner-order). Hosted providers don't say how full they are, and an account's own limits
// there (jobs at once, vCPUs, memory) aren't readable either, so the Router goes by what it can see:
// how long the account's queued jobs have waited for a runner.

import type { Backlog } from "@relayrunner/activity";
import { hostedProviderOf, type HostedProviderId } from "@relayrunner/providers";
import { BACKED_UP_JOBS, MAX_WAIT_MINUTES } from "@relayrunner/runner-order";
import { and, eq, gte, isNull } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { isGitHubHostedLabel } from "../providers/catalog/cloud-providers.ts";
import { jobOs } from "../reports/runner-rates.ts";

// A job stops counting this long after it passed the wait. GitHub sometimes never says a job
// ended, and without this a few such rows would keep a step skipped for good. In a backlog that
// long, the step gets jobs again until enough of those have waited too.
const COUNTS_FOR_MS = 60 * 60_000;
// The oldest job any `maxWait` can count.
const OLDEST_MS = MAX_WAIT_MINUTES * 60_000 + COUNTS_FOR_MS;

/** A job GitHub has queued that no runner has taken: its first label, and when it was queued. */
export interface QueuedOnProvider {
  label: string;
  queuedAt: number;
}

/**
 * The installation's queued jobs recent enough for a `maxWait` to count. Only jobs in runs with a relay are
 * stored before they finish, so other workflows' jobs aren't counted. A job waiting for approval or
 * a concurrency group has another status, so it isn't either. Once it's let through, its wait starts
 * then: a queued row was last written by its `queued` webhook, while `githubCreatedAt` stays the
 * time GitHub made the job.
 */
export async function queuedOnProviders(
  db: Db,
  installationId: number,
  now: number,
): Promise<QueuedOnProvider[]> {
  const t = schema.workflowJob;
  const rows = await db
    .select({ labels: t.labels, queuedAt: t.updatedAt })
    .from(t)
    .where(
      and(
        eq(t.installationId, installationId),
        eq(t.kind, "job"),
        gte(t.githubCreatedAt, new Date(now - OLDEST_MS)),
        eq(t.status, "queued"),
        isNull(t.runnerName),
      ),
    );
  return rows.flatMap(({ labels, queuedAt }) =>
    labels.length === 1 ? [{ label: labels[0], queuedAt: queuedAt.getTime() }] : [],
  );
}

// macOS runners have limits of their own everywhere, so a macOS backlog says nothing about Linux.
export const isMac = (label: string) => jobOs([label]) === "macos";

/** Whether a job on `other` shares the provider's limits with one the step sends to `label`. */
export function sharesLimits(key: HostedProviderId | "github", label: string, other: string) {
  const same = label.toLowerCase();
  const theirs = other.toLowerCase();
  // A larger GitHub runner has a name its owner chose, which only matches itself.
  if (theirs === same) return true;
  if (isMac(theirs) !== isMac(same)) return false;
  return key === "github"
    ? isGitHubHostedLabel(theirs) && isGitHubHostedLabel(same)
    : hostedProviderOf(theirs) === key;
}

/**
 * The jobs that have waited past `minutes` on the provider a job would go to with `label`, or null
 * when fewer than BACKED_UP_JOBS have.
 */
export function backlogOn(
  queued: QueuedOnProvider[],
  key: HostedProviderId | "github",
  label: string,
  minutes: number,
  now: number,
): Backlog | null {
  const latest = now - minutes * 60_000;
  const jobs = queued.filter(
    (job) =>
      job.queuedAt <= latest &&
      job.queuedAt >= latest - COUNTS_FOR_MS &&
      sharesLimits(key, label, job.label),
  ).length;
  return jobs >= BACKED_UP_JOBS ? { jobs, minutes } : null;
}
