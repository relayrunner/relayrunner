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
// skip is a slow one: the provider still sees the repo, and its runners starting jobs that queued
// before it don't end it, since a provider working through a backlog one job at a time starts some
// jobs while others wait. Only a job sent after the miss (the trial, or one that names the label
// itself) starting there does.
//
// A provider that hasn't run any job of the repo since such a miss may have stopped for good, so the
// jobs sent after it get only the minute (stillMissing), as long as the relay's re-run has another
// runner to go to. Otherwise ending one early would only fail it.
//
// A provider that's only full isn't stuck: it's starting or running the account's other jobs, and this
// one is in line. Ending it is worth it only when the relay re-run then moves it, and when our
// runner can't be handed someone else's job, since GitHub offers it any job waiting on the label.
// Otherwise the job stays in line (leaveInLine in provider-line.ts), checked now and then in case the provider stops,
// and only new jobs skip the provider.
//
// A job can also name the provider's label itself, beside one the relay sent there. No re-run of the
// relay would move it, so it isn't ours to end: it's left alone when it queued before the run's
// relays started (direct-jobs.ts). Otherwise only its own message tells, once it's
// claimed (Sender.direct): then it's re-run by itself, the provider isn't counted as missing it, and
// later attempts leave it alone.
//
// Before a job ever goes there, the Router also skips a provider whose GitHub App isn't installed
// on the job's account at all (Router.checkAccess).

import { RUNNER_LABELS } from "@relayrunner/runner-order";
import type { HostedProviderId } from "@relayrunner/providers";
import { type SandboxProviderId } from "@relayrunner/providers/sandbox";
import type { ProviderAccess } from "@relayrunner/activity";
import { FIRST_BACKOFF_MS, MAX_BACKOFF_MS, TRIAL_TIMEOUT_MS } from "./backoff.ts";

// How long a routed job may wait on a provider's label before it's taken over.
export const TAKEOVER_AFTER_MS = 60_000;
// How long a job may wait on a provider that ran a job of the repo within SEEN_TTL_MS, checked
// every SLOW_CHECK_MS, before it's taken over all the same. Not after a miss (stillMissing).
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
// ones whose slug APP_SLUG_PATTERNS is known to match, from a real install or from the App's page at
// github.com/apps/<slug>. A pattern that missed a provider's real slug would skip it for every job, so
// a provider isn't added before its slug is confirmed. Left to the takeover: Lizard, whose slug isn't
// known; RunsOn, whose App each customer creates and names; and InstaBox, whose App only wakes a
// paused runner.
export const APP_CHECKED: readonly HostedProviderId[] = [
  "avrea",
  "bead",
  "beam",
  "berrybox",
  "blacksmith",
  "boat",
  "celesto",
  "checklane",
  "depot",
  "flamewill",
  "groundbox",
  "heaven",
  "homemade",
  "house",
  "jog",
  "latchkey",
  "luxor",
  "monkci",
  "namespace",
  "quietrobot",
  "runloft",
  "starsling",
  "tuist",
  "ubicloud",
  "warpbuild",
  "zipline",
];

// What RelayRunner does next with a job it ended: re-run the run's relay itself, or, when it can't
// (it can't tell which relay routed the job, or the run was re-run too often), say how to.
const nextStep = (rerun: boolean) =>
  rerun
    ? "so RelayRunner ended it and is re-running the relay to pick another runner."
    : 'so RelayRunner ended it. Use "Re-run all jobs" so the relay picks another runner.';

/**
 * Why a job is taken over: the provider may not see the repo ("unseen"), it does but didn't start
 * the job within SLOW_START_MS ("slow"), or it has run nothing in the repo since a slow miss
 * ("still_missing").
 */
export type TakeoverCause = "unseen" | "slow" | "still_missing";

/**
 * The error the taken-over job shows on its run. `rerun`: RelayRunner re-runs the relay once the run
 * finishes.
 */
export function takeoverMessage(
  key: HostedProviderId,
  cause: TakeoverCause,
  rerun: boolean,
): string {
  const name = RUNNER_LABELS[key];
  if (cause === "still_missing")
    return `${name} didn't start this job within a minute, and hasn't run a job in this repository since it last missed one, ${nextStep(rerun)}`;
  if (cause === "slow")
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

const TOOK_DIRECT = "RelayRunner took this job by mistake. Its runs-on names";
const RERUN_DIRECT = "so RelayRunner ended it. Re-run the job to try again.";

/**
 * The error on a job a takeover claimed that names the provider's label itself, with no relay.
 * `rerun`: it's re-run by itself once the run finishes. False on a run that was re-run too often.
 */
export function takenDirectMessage(
  key: HostedProviderId | SandboxProviderId,
  rerun: boolean,
): string {
  const took = `${TOOK_DIRECT} ${RUNNER_LABELS[key]} directly, so no relay can move it`;
  return rerun
    ? `${took}. RelayRunner re-runs it once the run finishes.`
    : `${took}. This run was already re-run several times, so use "Re-run all jobs" to run it again.`;
}

/** Whether GitHub's annotations on a job say a takeover ended it and that no relay routed it. */
export const endedDirectJob = (messages: string[]) =>
  messages.some((message) => message.startsWith(TOOK_DIRECT) || message.endsWith(RERUN_DIRECT));

/**
 * The error on a job whose sandbox provider couldn't start a sandbox for it. `direct`: the job names
 * the provider's label itself, so there's no relay to pick another runner.
 */
export function sandboxFailedMessage(
  key: SandboxProviderId,
  reason: string,
  { rerun, direct }: { rerun: boolean; direct: boolean },
): string {
  const next = direct ? RERUN_DIRECT : nextStep(rerun);
  return `${RUNNER_LABELS[key]} couldn't start a sandbox for this job (${reason}), ${next}`;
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
  // The first miss since the provider last recovered. Absent before Dec 31, 2026.
  since?: number;
  // It could see the repo but didn't start the job within SLOW_START_MS. Absent before Dec 2026.
  slow?: boolean;
  retryAt: number;
  backoffMs: number;
  // When the trial job went, or null while none is out.
  trialAt: number | null;
}

/**
 * The state after a miss by a job that queued at `queuedAt`: the first starts the backoff, a missed
 * trial doubles it. A slow miss by a job that queued before the last one is from the same backlog,
 * so it changes nothing.
 */
export function missed(
  state: RepoMiss | undefined,
  now: number,
  slow: boolean,
  queuedAt: number,
): RepoMiss {
  if (state && slow && !pickupEnds(state, queuedAt)) return state;
  const backoffMs = state ? Math.min(state.backoffMs * 2, MAX_BACKOFF_MS) : FIRST_BACKOFF_MS;
  const since = state ? (state.since ?? state.missedAt) : now;
  return { missedAt: now, since, slow, retryAt: now + backoffMs, backoffMs, trialAt: null };
}

/**
 * Whether the provider has run no job of the repo since its last miss, for a job that queued at
 * `queuedAt`. `seenAt`: when it last picked one up. A job that queued before the first miss is from
 * the backlog that missed, so it keeps the slow-start wait. The first miss counts rather than the
 * last, so a trial's jobs that queued together all get the minute.
 */
export const stillMissing = (
  state: RepoMiss | undefined,
  seenAt: number | undefined,
  queuedAt: number,
) =>
  state !== undefined &&
  queuedAt >= (state.since ?? state.missedAt) &&
  (seenAt === undefined || seenAt <= state.missedAt);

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
