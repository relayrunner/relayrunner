// GitHub-hosted jobs GitHub refuses to start. Once an account has used its included Actions
// minutes and its payment or budget won't cover more (a Free org with no payment method, a failed
// payment, a budget set to stop usage), GitHub ends every GitHub-hosted job of the account at once
// with "recent account payments have failed or your spending limit needs to be increased". The
// minutes limit (minutes-rule.ts) is opt-in and billing lags, so the Router also watches for the
// refusal itself: one refused job skips the GitHub step for that account (Router.githubRefused),
// a trial job goes through after the same waits as an unhealthy hosted runner type
// (provider-health.ts), and a new billing month starts clean. Standard runners cost public repos
// nothing, so a public repo's job on one never waits out, or uses up the trial of, a refusal.
//
// When GitHub's billing already says the account can't pay for more (budgetSpent), the GitHub step
// passes jobs on before one is refused. That count can be wrong (GitHub doesn't say how many minutes
// a plan includes), so GitHub still takes a job no other step can.

import { FIRST_BACKOFF_MS, MAX_BACKOFF_MS, trialDue } from "./backoff.ts";
import { isStandardGitHubLabel } from "../providers/catalog/cloud-providers.ts";
import type { AccountUsage } from "@relayrunner/api-types";
import type { GitHubBudget } from "@relayrunner/activity";
import type { RouteRequest, WalkOrder } from "./routing.ts";

// What GitHub's annotation on a refused job says.
const REFUSAL = /spending limit needs to be increased|recent account payments have failed/i;

/** Whether a job's annotations say GitHub refused to start it for the account's billing. */
export const billingRefused = (messages: string[]) => messages.some((m) => REFUSAL.test(m));

/** Whether GitHub runs the job for free, whatever the account's billing: a public repo's standard runner. */
export const freeOnGitHub = (job: Pick<RouteRequest, "private" | "github">) =>
  !job.private &&
  job.github.length > 0 &&
  job.github.every((label) => isStandardGitHubLabel(label.toLowerCase()));

// A trial job GitHub hasn't refused after this long means GitHub takes jobs again. Refusals come
// seconds after a job queues.
export const REFUSAL_TRIAL_MS = 10 * 60_000;

/**
 * Jobs refused for billing, in a workspace's Router: an account GitHub refuses jobs for (by
 * installation id), or a hosted provider refusing them at the spend limit set there
 * (provider-spend-limits.ts).
 */
export interface Refusal {
  // When the first job was refused, after the last time jobs went through.
  at: number;
  // When the next trial job may go.
  retryAt: number;
  backoffMs: number;
  // When the trial job went, or null while none is out.
  trialAt: number | null;
}

/** How long GitHub steps skip the account's jobs: since when, and when the next trial goes. */
export type RefusedWindow = Pick<Refusal, "at" | "retryAt">;

/** The state after a job that queued at `queuedAt` was refused. */
export function noteRefusal(state: Refusal | undefined, queuedAt: number, now: number): Refusal {
  if (!state)
    return { at: now, retryAt: now + FIRST_BACKOFF_MS, backoffMs: FIRST_BACKOFF_MS, trialAt: null };
  // The trial was refused too: wait longer. Other refusals are jobs from before the skip.
  if (state.trialAt !== null && queuedAt >= state.trialAt) {
    const backoffMs = Math.min(state.backoffMs * 2, MAX_BACKOFF_MS);
    return { ...state, backoffMs, retryAt: now + backoffMs, trialAt: null };
  }
  return state;
}

/**
 * What a pick does with a refusing step: take the job, take it as the trial, or skip it. `forget`:
 * a trial went through unrefused, or (with `cycleStart`, GitHub's) a new billing month brought new
 * included minutes.
 */
export type RefusalGate = "ok" | "forget" | "trial" | RefusedWindow;

export function refusalGate(
  state: Refusal | undefined,
  now: number,
  cycleStart?: number,
): RefusalGate {
  if (!state) return "ok";
  if (cycleStart !== undefined && state.at < cycleStart) return "forget";
  if (state.trialAt !== null && now - state.trialAt >= REFUSAL_TRIAL_MS) return "forget";
  if (state.trialAt === null && trialDue(state, now)) return "trial";
  const retryAt = state.trialAt === null ? state.retryAt : state.trialAt + REFUSAL_TRIAL_MS;
  return { at: state.at, retryAt };
}

/** The order with its GitHub steps skipping the job, while GitHub refuses the account's jobs. */
export function refusedOrder(order: WalkOrder, refused: RefusedWindow): WalkOrder {
  return {
    ...order,
    steps: order.steps.map((step) =>
      step.key === "github" ? { ...step, githubRefused: refused } : step,
    ),
  };
}

/**
 * The account's minutes and budget once both are used up and the budget stops more usage, so GitHub
 * refuses its next job. Null when GitHub may still run it, or its usage isn't known. A personal
 * account has no budget we can read, so it's always null there.
 */
export function budgetSpent(usage: AccountUsage | null): GitHubBudget | null {
  if (usage?.status !== "ok" || !usage.quotaMinutes || !usage.budget?.preventFurtherUsage)
    return null;
  const { accountLogin: account, usedMinutes, quotaMinutes, netAmount, budget } = usage;
  if (usedMinutes < quotaMinutes || netAmount < budget.amountUsd) return null;
  return { account, usedMinutes, quotaMinutes, budgetUsd: budget.amountUsd };
}

/** The order with its GitHub steps passing jobs on while another step can take them. */
export function budgetSpentOrder(order: WalkOrder, githubBudget: GitHubBudget): WalkOrder {
  return {
    ...order,
    steps: order.steps.map((step) => (step.key === "github" ? { ...step, githubBudget } : step)),
  };
}
