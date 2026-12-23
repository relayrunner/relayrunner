// How many jobs waited long on each provider lately, so the Router page can suggest a running limit
// (`maxRunning`) on a step whose jobs keep waiting. Counted as each wait happens and kept in the
// workspace's Router, so showing it reads no jobs from D1.
//
// A routed job counts when its `in_progress` webhook says it started after waiting over
// SLOW_START_MS, whoever took it: the provider's runner, or the takeover that ended it for waiting
// that long (provider-takeover.ts).

import type { LongWait } from "@relayrunner/api-types";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { type HostedProviderId, hostedProviderOf } from "@relayrunner/providers";
import { eq } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { isGitHubHostedLabel } from "../providers/catalog/cloud-providers.ts";
import { DAY_MS } from "../time.ts";
import { isMac } from "./provider-backlog.ts";
import { SLOW_START_MS } from "./provider-takeover.ts";
import { pickedLabel } from "./route-decisions.ts";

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

// macOS runners have a limit of their own on most providers, and a step's one number would hold back
// its Linux jobs too, so their waits say nothing about it.
function providerOf(label: string) {
  if (isMac(label)) return null;
  return isGitHubHostedLabel(label.toLowerCase()) ? "github" : hostedProviderOf(label);
}

/**
 * The provider a routed job that just started had waited over SLOW_START_MS on, or null. The job's
 * stored row must still say `queued`, so this comes before the delivery is stored, and a redelivery
 * doesn't count twice. The row was last written when the job queued, so time spent on an approval or
 * a concurrency group isn't in it.
 */
async function waitedOn(db: Db, { action, job, repository }: JobMessage) {
  const [label] = job.labels;
  if (action !== "in_progress" || !label || job.labels.length !== 1) return null;
  const startedAt = Date.parse(job.startedAt ?? "");
  // Most jobs start soon after GitHub made them, and need no read.
  if (!(startedAt - Date.parse(job.createdAt) > SLOW_START_MS)) return null;
  const key = providerOf(label);
  if (!key) return null;
  const t = schema.workflowJob;
  const [row] = await db
    .select({ status: t.status, queuedAt: t.updatedAt })
    .from(t)
    .where(eq(t.id, job.id))
    .limit(1);
  if (row?.status !== "queued" || startedAt - row.queuedAt.getTime() <= SLOW_START_MS) return null;
  // A job that names the label itself, beside a relay's, goes there whatever the order says.
  const routed = await pickedLabel(db, { repositoryId: repository.id, runId: job.runId, label });
  return routed ? key : null;
}

/** Counts a routed job's long wait. Never throws: the count is only a hint. */
export async function noteLongWait(
  env: Env,
  db: Db,
  message: JobMessage,
  workspaceId: string | null,
): Promise<void> {
  if (!workspaceId) return;
  try {
    const key = await waitedOn(db, message);
    if (key) await env.ROUTER.getByName(workspaceId).jobWaited(key);
  } catch (error) {
    log.warn("provider.wait_not_counted", "a job's long wait wasn't counted", {
      jobId: message.job.id,
      error,
    });
  }
}
