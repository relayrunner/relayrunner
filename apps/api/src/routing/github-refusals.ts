// GitHub-hosted jobs GitHub refuses to start. Once an account has used its included Actions
// minutes and its payment or budget won't cover more (a Free org with no payment method, a failed
// payment, a budget set to stop usage), GitHub ends every GitHub-hosted job of the account at once
// with "recent account payments have failed or your spending limit needs to be increased". The
// minutes limit (minutes-rule.ts) is opt-in and billing lags, so the Router also watches for the
// refusal itself: one refused job skips the GitHub step for that account (Router.githubRefused),
// a trial job goes through after a wait that doubles while GitHub keeps refusing, and a new billing
// month starts clean.

import type { WalkOrder } from "./routing.ts";

// What GitHub's annotation on a refused job says.
const REFUSAL = /spending limit needs to be increased|recent account payments have failed/i;

/** Whether a job's annotations say GitHub refused to start it for the account's billing. */
export const billingRefused = (messages: string[]) => messages.some((m) => REFUSAL.test(m));

// The first wait before a trial job, doubled after each refused trial up to MAX_REFUSAL_BACKOFF_MS.
export const FIRST_REFUSAL_BACKOFF_MS = 15 * 60_000;
export const MAX_REFUSAL_BACKOFF_MS = 2 * 60 * 60_000;
// A trial job GitHub hasn't refused after this long means GitHub takes jobs again. Refusals come
// seconds after a job queues.
export const REFUSAL_TRIAL_MS = 10 * 60_000;

/** An account GitHub refuses jobs for, in its workspace's Router. */
export interface GitHubRefusal {
  // The account's GitHub App installation.
  installationId: number;
  // When GitHub first refused a job, after the last time it took them.
  at: number;
  // When the next trial job may go.
  retryAt: number;
  backoffMs: number;
  // When the trial job went, or null while none is out.
  trialAt: number | null;
}

/** The state after GitHub refused a job that queued at `queuedAt`. */
export function noteRefusal(
  state: GitHubRefusal | undefined,
  installationId: number,
  queuedAt: number,
  now: number,
): GitHubRefusal {
  if (!state)
    return {
      installationId,
      at: now,
      retryAt: now + FIRST_REFUSAL_BACKOFF_MS,
      backoffMs: FIRST_REFUSAL_BACKOFF_MS,
      trialAt: null,
    };
  // The trial was refused too: wait longer. Other refusals are jobs from before the skip.
  if (state.trialAt !== null && queuedAt >= state.trialAt) {
    const backoffMs = Math.min(state.backoffMs * 2, MAX_REFUSAL_BACKOFF_MS);
    return { ...state, backoffMs, retryAt: now + backoffMs, trialAt: null };
  }
  return state;
}

/** What a pick does with the GitHub step: take the job, take it as the trial, forget, or skip. */
export type RefusalGate = "ok" | "trial" | "clear" | { at: number; retryAt: number };

export function refusalGate(
  state: GitHubRefusal | undefined,
  now: number,
  cycleStart: number,
): RefusalGate {
  if (!state) return "ok";
  // A new billing month brings new included minutes.
  if (state.at < cycleStart) return "clear";
  if (now < state.retryAt) return { at: state.at, retryAt: state.retryAt };
  if (state.trialAt === null) return "trial";
  if (now - state.trialAt < REFUSAL_TRIAL_MS)
    return { at: state.at, retryAt: state.trialAt + REFUSAL_TRIAL_MS };
  return "clear";
}

/** The order with its GitHub steps skipping the job, while GitHub refuses the account's jobs. */
export function refusedOrder(
  order: WalkOrder,
  refused: { at: number; retryAt: number },
): WalkOrder {
  return {
    ...order,
    steps: order.steps.map((step) =>
      step.key === "github" ? { ...step, githubRefused: refused } : step,
    ),
  };
}
