// Jobs the Router sent to a hosted provider that never picked them up. A provider's GitHub App
// only sees the repos it's installed on: one installed on "Selected repositories" without this
// repo, or not installed at all, leaves the job queued on its label for GitHub's 24 hours, and
// GitHub won't say which repos another App can see. So a routed job still queued on a provider's
// label a minute after it queued is taken over (ProviderTakeover): a one-job runner of ours on the
// same label claims it and ends it with the reason, the Router skips that provider for the repo
// (Router.providerMissed), and once the run finishes its relay is re-run, so the pick goes to the
// next provider in the order. Nobody has to notice or press anything.
//
// A provider that ran a job of the repo lately can see it, so a job still queued there after a
// minute is a slow start (a burst of jobs, a cold pool), not a missing App: the takeover waits up
// to SLOW_START_MS for it before ending it, and only then skips the provider for the repo. That
// skip is a slow one: the provider still sees the repo (its next job gets the slow-start wait
// too), and its runners starting jobs that queued before it don't end it, since a provider working
// through a backlog one job at a time starts some jobs while others wait. Only a job sent after the
// miss (the trial, or one that names the label itself) starting there does.
//
// A provider that's only full isn't stuck: it's starting or running the account's other jobs, and this
// one is in line. Ending it is worth it only when the relay re-run then moves it, and when our
// runner can't be handed someone else's job, since GitHub offers it any job waiting on the label.
// Otherwise the job stays in line (leaveInLine in provider-line.ts), checked now and then in case the provider stops,
// and only new jobs skip the provider.
//
// Before a job ever goes there, the Router also skips a provider whose GitHub App isn't installed
// on the job's account at all (Router.checkAccess).

import { RUNNER_LABELS } from "@relayrunner/runner-order";
import type { HostedProviderId } from "@relayrunner/providers";
import { LEASED_HOSTED_IDS, type SandboxProviderId } from "@relayrunner/providers/sandbox";
import type { ProviderAccess } from "@relayrunner/activity";
import { FIRST_BACKOFF_MS, MAX_BACKOFF_MS, TRIAL_TIMEOUT_MS } from "./provider-health.ts";

// How long a routed job may wait on a provider's label before it's taken over.
export const TAKEOVER_AFTER_MS = 60_000;
// How long a job may wait on a provider that ran a job of the repo within SEEN_TTL_MS, checked
// every SLOW_CHECK_MS, before it's taken over all the same.
export const SLOW_START_MS = 10 * 60_000;
export const SLOW_CHECK_MS = 60_000;
export const SEEN_TTL_MS = 14 * 24 * 60 * 60_000;
// How long the takeover's runner waits for GitHub to offer it the job.
export const TAKEOVER_WAIT_MS = 2 * 60_000;
// How often the takeover asks whether the run finished, so its relay can be re-run, and for how
// long. GitHub refuses a re-run while any job of the run is still going.
export const RERUN_POLL_MS = 30_000;
export const RERUN_GIVE_UP_MS = 6 * 60 * 60_000;
// How many times a takeover's runner may be offered another job before the takeover stops.
export const MAX_TAKEOVER_TRIES = 3;
// A run is re-run this many times at most for missed jobs, so a provider that never picks up
// can't loop it.
export const MAX_TAKEOVER_ATTEMPT = 3;
// How long a provider's GitHub App installations are trusted for an account.
export const APPS_TTL_MS = 5 * 60_000;
// The providers whose GitHub App the Router checks is installed before sending a job there: the
// ones whose slug APP_SLUG_PATTERNS is known to match from a real install, and every hosted
// provider with an adapter, since a missing App is what sends its jobs to the balance instead
// (routing.ts). A pattern that missed a provider's real slug would skip its App for every job,
// so providers without an adapter are left to the takeover until their slug is confirmed.
export const APP_CHECKED: readonly HostedProviderId[] = [
  ...new Set<HostedProviderId>([
    "blacksmith",
    "groundbox",
    ...(LEASED_HOSTED_IDS as readonly HostedProviderId[]),
  ]),
];

// What RelayRunner does next with a job it ended: re-run the run's relay itself, or, when it can't
// (it can't tell which relay routed the job, or the run was re-run too often), say how to.
const nextStep = (rerun: boolean) =>
  rerun
    ? "so RelayRunner ended it and is re-running the relay to pick another runner."
    : 'so RelayRunner ended it. Use "Re-run all jobs" so the relay picks another runner.';

/**
 * The error the taken-over job shows on its run. `slow`: the provider can see the repo. `rerun`:
 * RelayRunner re-runs the relay once the run finishes.
 */
export function takeoverMessage(key: HostedProviderId, slow: boolean, rerun: boolean): string {
  const name = RUNNER_LABELS[key];
  if (slow)
    return `${name} didn't start this job within ${SLOW_START_MS / 60_000} minutes, ${nextStep(rerun)}`;
  return `${name} didn't pick up this job within a minute, ${nextStep(rerun)} ${name}'s GitHub App may not have access to this repository: check the repositories it can access in your GitHub settings.`;
}

/**
 * The error on a job a takeover's runner was offered in place of the one it came for. `rerun`: it's
 * re-run once the run finishes, a routed job by its relay when that can be told, any other by itself
 * or with the run's other failed jobs. False on a run that was re-run too often.
 */
export function takenByMistakeMessage(
  key: HostedProviderId | SandboxProviderId,
  rerun: boolean,
): string {
  const took = `RelayRunner took this job by mistake while moving a stuck job off ${RUNNER_LABELS[key]}`;
  return rerun
    ? `${took}, and re-runs it once the run finishes.`
    : `${took}. This run was already re-run several times, so use "Re-run all jobs" to run it again.`;
}

/** The error on a job whose sandbox provider couldn't start a sandbox for it. */
export function sandboxFailedMessage(key: SandboxProviderId, reason: string, rerun = true): string {
  return `${RUNNER_LABELS[key]} couldn't start a sandbox for this job (${reason}), ${nextStep(rerun)}`;
}

/** The ProviderTakeover for a job. One per job, so a redelivered webhook can't take it twice. */
export const takeoverName = (jobId: number) => `takeover:${jobId}`;

/** The Router's storage id for a provider's misses in one repo. */
export const missId = (key: string, repositoryId: number) => `${key}:${repositoryId}`;

/** The Router's storage id for when a provider last picked up a job of one repo. */
export const seenId = (key: string, repositoryId: number) => `${key}:${repositoryId}`;

/** A provider that missed a job of one repo: skipped there until `retryAt`, then one trial. */
export interface RepoMiss {
  missedAt: number;
  // It could see the repo but didn't start the job within SLOW_START_MS. Absent before Dec 2026.
  slow?: boolean;
  retryAt: number;
  backoffMs: number;
  // When the trial job went, or null while none is out.
  trialAt: number | null;
  // The runs whose jobs it missed, newest last. Absent before Dec 2026.
  runIds?: number[];
}

// How many of a miss's runs are kept: enough for the ones still being re-run.
const MISSED_RUNS = 50;

/**
 * The state after a miss by a job that queued at `queuedAt`: the first starts the backoff, a missed
 * trial doubles it. A slow miss by a job that queued before the last one is from the same backlog,
 * so it only adds its run.
 */
export function missed(
  state: RepoMiss | undefined,
  now: number,
  slow: boolean,
  queuedAt: number,
  runId: number,
): RepoMiss {
  const before = state?.runIds ?? [];
  const runIds = before.includes(runId) ? before : [...before, runId].slice(-MISSED_RUNS);
  if (state && slow && !pickupEnds(state, queuedAt)) return { ...state, runIds };
  const backoffMs = state ? Math.min(state.backoffMs * 2, MAX_BACKOFF_MS) : FIRST_BACKOFF_MS;
  return { missedAt: now, slow, retryAt: now + backoffMs, backoffMs, trialAt: null, runIds };
}

/**
 * Whether a runner picking up a job of the repo that queued at `queuedAt` ends a miss: always for
 * one where the provider couldn't see the repo, but for a slow one only a job queued since.
 */
export const pickupEnds = (state: RepoMiss, queuedAt: number) =>
  !state.slow || queuedAt >= state.missedAt;

/**
 * What a pick does with a provider for a repo: take it, take it as the trial, or skip it. A `peek`
 * never answers a trial: one that's due still reads as skipped.
 */
export function missGate(
  state: RepoMiss | undefined,
  now: number,
  peek = false,
): "ok" | "trial" | ProviderAccess {
  if (!state) return "ok";
  if (
    !peek &&
    now >= state.retryAt &&
    (state.trialAt === null || now - state.trialAt >= TRIAL_TIMEOUT_MS)
  )
    return "trial";
  return { cause: state.slow ? "slow" : "missed", retryAt: state.retryAt };
}
