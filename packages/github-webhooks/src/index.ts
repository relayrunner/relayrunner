export { verifyGitHubSignature } from "./signature.ts";
export {
  ranSteps,
  toWebhookMessage,
  type WebhookMessage,
  type WorkflowJob,
  type JobStep,
  type WorkflowRun,
  type InstallationRepo,
  type InstallationSummary,
  type PullRequest,
  type CheckSuite,
  type WebhookApp,
  type WebhookEnterprise,
  type WebhookSender,
} from "./message.ts";
export const WEBHOOK_QUEUE = "relayrunner-github-webhooks";
export const WEBHOOK_DLQ = "relayrunner-github-webhooks-dlq";

/** A batch's queue by its production name, which staging's queues put `staging-` in (docs/staging.md). */
export const queueName = (queue: string) => queue.replace(/^relayrunner-staging-/, "relayrunner-");
