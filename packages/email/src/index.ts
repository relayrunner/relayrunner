export {
  code,
  escapeHtml,
  link,
  renderEmailCard,
  strong,
  type EmailCardInput,
  type RenderedEmail,
} from "./card.ts";
export { renderAutoTopUpFailedEmail } from "./auto-top-up-failed.ts";
export { renderConfirmEmailEmail } from "./confirm-email.ts";
export { renderFeedbackEmail } from "./feedback.ts";
export { renderFeedbackReplyEmail } from "./feedback-reply.ts";
export { renderDeadLetterAlertEmail } from "./dead-letter-alert.ts";
export { renderHealthAlertEmail, type HealthLine } from "./health-alert.ts";
export {
  dashboardPage,
  describeProblem,
  githubMinutesFix,
  isUnreadReason,
  renderWorkspaceProblemEmail,
  UNREAD_REASONS,
  type UnhealthyMachineProblem,
  type UnreadGitHubMinutes,
  type WorkspaceProblem,
  type WorkspaceProblemEmailInput,
  type WaitedMachine,
} from "./workspace-problem.ts";
export { renderMachineConnectedEmail } from "./machine-connected.ts";
export { renderMachineTakenOverEmail, type ConnectionPlace } from "./machine-taken-over.ts";
export {
  renderPriceCheckEmail,
  type PriceFailure,
  type PriceRecovery,
  type UnpricedLabelsNews,
} from "./price-check.ts";
export { renderWelcomeEmail } from "./welcome.ts";
export {
  renderWeeklyDigestEmail,
  weeklyDigestText,
  type DigestAllowance,
  type DigestChange,
  type DigestLimit,
  type DigestProvider,
  type WeeklyDigestInput,
} from "./weekly-digest.ts";
