/**
 * The operator-pings queue's messages, and how the code that writes a ping's row hands it over. A
 * message names only what happened; the consumer (handleOperatorPingBatch in operator-pings.ts)
 * reads the row back, leaves out our own and test accounts, and posts to Slack (or, for
 * `feedback_triage`, starts the triage routine; `event_delivery` POSTs to an operator's webhook).
 * Its own module so
 * the write sites (activity log, picks, installs, evaluations) don't import the pings' queries.
 */
import { env } from "cloudflare:workers";
import type { PlanId } from "@relayrunner/billing";
import type { OutsideActivity } from "@relayrunner/github-webhooks";
import type { Env } from "../env.ts";
import { log } from "../log.ts";

export const OPERATOR_PINGS_QUEUE = "relayrunner-operator-pings";

// A workspace's first machine, first machine run or install is pinged only while this fresh, so a
// machine reconnecting or a sign-in re-saving an old workspace doesn't announce it again.
export const FIRST_FRESH_MS = 2 * 60 * 60 * 1000;

/**
 * A payment's refund or dispute (src/reversals.ts). `balance` is true for a top-up's payment, whose
 * money came off the balance, and false for a plan's. `objectId` is the Refund's or Dispute's id.
 */
export interface PaymentReversal {
  reason: "refund" | "dispute" | "inquiry" | "dispute_won" | "dispute_lost";
  objectId: string;
  workspaceId: string | null;
  customerId: string | null;
  amountCents: number;
  balance: boolean;
  /** When a dispute's evidence is due, in Unix seconds. */
  dueBy: number | null;
}

/**
 * What happened to a workspace's plan subscription (src/billing.ts). `canceled` means it won't renew
 * and the plan lasts until `endsAt`; `ended` is one that stopped without that notice, such as after
 * failed payments. `at` is when we saw it, in Unix milliseconds.
 */
export interface PlanChange {
  change: "subscribed" | "canceled" | "resumed" | "ended";
  workspaceId: string;
  subscriptionId: string;
  plan: PlanId;
  /** Stripe's status for the subscription, such as `active` or `unpaid`. */
  status: string;
  /** The monthly price in cents, or null when Stripe's price has no fixed amount. */
  amountCents: number | null;
  endsAt: number | null;
  at: number;
}

/**
 * How long a workspace's routed jobs waited for a runner over a day (waiting-workspaces.ts). `jobs`
 * counts the ones a runner took and the `neverRan` that ended without one after 15 minutes, both in
 * `over15m` and `over1h` too. `step` is the runner order step most of the long waits were on.
 */
export interface LongWaits {
  jobs: number;
  over15m: number;
  over1h: number;
  neverRan: number;
  step: string;
}

export type OperatorPingMessage =
  | { kind: "signup"; userId: string }
  | { kind: "install"; workspaceId: string }
  // An install or uninstall's hold is over (install-ping-queue.ts): post it with those related to it.
  | { kind: "install_group"; key: string }
  // A machine arrived in the workspace, or a run went to a machine there: the consumer pings only
  // the workspace's first.
  | { kind: "first_machine"; workspaceId: string }
  | { kind: "first_machine_run"; workspaceId: string }
  // A run went to a cloud provider other than GitHub (Blacksmith, Boat and so on): the consumer
  // pings only the workspace's first run on each provider.
  | { kind: "first_cloud_run"; workspaceId: string; provider: string }
  | { kind: "mac_app"; userId: string }
  | { kind: "evaluation"; evaluationId: string }
  // Feedback a person, an agent or a machine sent (src/routes/feedback.ts).
  | { kind: "feedback"; feedbackId: string }
  // The same feedback, handed to the Claude Code routine that triages it (feedback-routine.ts).
  | { kind: "feedback_triage"; feedbackId: string }
  // An operator's webhook subscription to the ops MCP server's events has something to deliver
  // (event-webhooks.ts): new feedback, or a replay after it subscribed.
  | { kind: "event_delivery"; subscriptionId: string }
  // A workspace passed its relay limit (src/routing/usage-limits.ts): pinged once per UTC day, and
  // once more for a soft limit, past which its jobs keep routing.
  | {
      kind: "usage_limited";
      workspaceId: string;
      day: string;
      window: "minute" | "day";
      limit: number;
      soft?: true;
    }
  // A workspace routed a large share of every routed job in the last 24 hours
  // (src/operator/outsized-workspaces.ts): pinged once per UTC day. `jobs` counts every finished job
  // GitHub told us about, routed or not.
  | {
      kind: "outsized";
      workspaceId: string;
      day: string;
      routed: number;
      totalRouted: number;
      jobs: number;
    }
  // Many of a workspace's routed jobs waited over 15 minutes for a runner in the last 24 hours
  // (src/operator/waiting-workspaces.ts): pinged at most once a day.
  | ({ kind: "long_waits"; workspaceId: string; day: string } & LongWaits)
  // An operator granted balance credit (grant-credit.ts). Pinged for every workspace, ours too.
  | { kind: "credit_granted"; creditId: string; reason: string }
  // A paid top-up or auto top-up was credited (balance.ts writeCredit). Pinged for every workspace,
  // ours too.
  | { kind: "balance_funded"; creditId: string }
  // A payment was refunded or disputed, a top-up's or a plan's. Pinged for every workspace, ours too.
  | ({ kind: "payment_reversed" } & PaymentReversal)
  // A workspace subscribed to a plan, or its subscription is ending. Pinged for every workspace, ours too.
  | ({ kind: "plan_changed" } & PlanChange)
  // Someone outside the team opened, commented on or reviewed something on one of our repos.
  | { kind: "outside_activity"; deliveryId: string; repo: string; activity: OutsideActivity }
  // Already written, for an uninstall that couldn't be held: its workspace is gone by the time the
  // consumer runs.
  | { kind: "text"; text: string };

/**
 * Queues a ping. Never throws, so a queue hiccup can't fail the signup, pick or install that
 * called it; a ping that can't be queued is logged and skipped. Does nothing where the Worker has
 * no queue binding (tests). Returns false only when the queue refused it.
 */
export async function enqueueOperatorPing(message: OperatorPingMessage, delaySeconds?: number) {
  const queue = ((env ?? {}) as Partial<Env>).OPERATOR_PINGS;
  if (!queue) return true;
  try {
    await queue.send(message, { delaySeconds });
    return true;
  } catch (error) {
    log.error("operator.ping_not_queued", "operator ping not queued", {
      kind: message.kind,
      error,
    });
    return false;
  }
}
