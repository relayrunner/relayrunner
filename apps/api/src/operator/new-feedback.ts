import type { Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { queueFeedbackDeliveries } from "./event-webhooks.ts";
import { feedbackRoutine } from "./feedback-routine.ts";
import { enqueueOperatorPing } from "./ping-queue.ts";

/**
 * Tells operators about feedback just saved: Slack, the triage routine and their event webhooks.
 * Each is sent once per piece of feedback, so calling this again for the same one is safe.
 * Resolves to whether the Slack message was queued.
 */
export async function announceFeedback(env: Env, db: Db, feedbackId: string) {
  const [queued] = await Promise.all([
    enqueueOperatorPing({ kind: "feedback", feedbackId }),
    feedbackRoutine(env) && enqueueOperatorPing({ kind: "feedback_triage", feedbackId }),
    queueFeedbackDeliveries(db),
  ]);
  return queued;
}
