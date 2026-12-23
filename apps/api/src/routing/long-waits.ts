// How many jobs waited long on each provider lately, so the Router page can suggest a running limit
// (`maxRunning`) on a step whose jobs keep waiting. Counted as each wait happens and kept in the
// workspace's Router, so showing it reads no jobs from D1.
//
// A job on a hosted provider counts when its takeover finds it still waiting after SLOW_START_MS
// while the provider runs the account's other jobs (Router.staysInLine). A provider that runs none
// is stuck rather than full, and a limit wouldn't help. GitHub-hosted jobs have no takeover, so they
// count when they start, from their `in_progress` webhook.

import type { LongWait } from "@relayrunner/api-types";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import type { HostedProviderId } from "@relayrunner/providers";
import { eq } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { isGitHubHostedLabel } from "../providers/catalog/cloud-providers.ts";
import { DAY_MS } from "../time.ts";
import { isMac } from "./provider-backlog.ts";
import { SLOW_START_MS } from "./provider-takeover.ts";

type JobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;

// How many UTC days count, today included.
const COUNTED_DAYS = 7;

/** One provider's long waits, by UTC day (days since the epoch). */
export type WaitDays = Record<number, number>;

const dayOf = (now: number) => Math.floor(now / DAY_MS);

const counted = (days: WaitDays, now: number) =>
  Object.entries(days).filter(([day]) => Number(day) > dayOf(now) - COUNTED_DAYS);

/** The days with one more wait today, without those too old to count. */
export function addWait(days: WaitDays, now: number): WaitDays {
  const kept: WaitDays = Object.fromEntries(counted(days, now));
  kept[dayOf(now)] = (kept[dayOf(now)] ?? 0) + 1;
  return kept;
}

/** The providers with long waits that still count, and how many. */
export function longWaits(
  stored: Iterable<readonly [HostedProviderId | "github", WaitDays]>,
  now: number,
): LongWait[] {
  return [...stored].flatMap(([key, days]) => {
    const jobs = counted(days, now).reduce((sum, [, count]) => sum + count, 0);
    return jobs > 0 ? [{ key, jobs }] : [];
  });
}

/**
 * Whether a wait on the label says anything about a running limit. macOS runners have a limit of
 * their own on most providers, and a step's one number would hold back its Linux jobs too.
 */
export const countsWait = (label: string) => !isMac(label);

/**
 * Whether a routed GitHub-hosted job that just started had waited over SLOW_START_MS for its
 * runner. Its stored row must still say `queued`, so this comes before the delivery is stored, and
 * a redelivery doesn't count twice. The row was last written when the job queued, so time spent on
 * an approval or a concurrency group isn't in it.
 */
export async function waitedOnGitHub(db: Db, { action, job }: JobMessage): Promise<boolean> {
  const [label] = job.labels;
  if (action !== "in_progress" || !label || job.labels.length !== 1) return false;
  if (!isGitHubHostedLabel(label.toLowerCase()) || !countsWait(label)) return false;
  const startedAt = Date.parse(job.startedAt ?? "");
  // Most jobs start soon after GitHub made them, and need no read.
  if (!(startedAt - Date.parse(job.createdAt) > SLOW_START_MS)) return false;
  const t = schema.workflowJob;
  const [row] = await db
    .select({ status: t.status, queuedAt: t.updatedAt })
    .from(t)
    .where(eq(t.id, job.id))
    .limit(1);
  return row?.status === "queued" && startedAt - row.queuedAt.getTime() > SLOW_START_MS;
}

/** Counts a routed job's long wait on GitHub. Never throws: the count is only a hint. */
export async function noteGitHubWait(
  env: Env,
  db: Db,
  message: JobMessage,
  workspaceId: string | null,
): Promise<void> {
  if (!workspaceId) return;
  try {
    if (await waitedOnGitHub(db, message))
      await env.ROUTER.getByName(workspaceId).jobWaited("github");
  } catch (error) {
    log.warn("github.wait_not_counted", "a long wait on GitHub wasn't counted", {
      jobId: message.job.id,
      error,
    });
  }
}
