import { escapeHtml, renderEmailCard, type RenderedEmail } from "./card.ts";

/**
 * A workspace integration that stopped working (apps/api/src/operator/integration-issues.ts), or a
 * self-hosted machine whose jobs keep failing in setup (apps/api/src/operator/machine-issues.ts).
 */
export type WorkspaceProblem =
  | { kind: "app-suspended"; account: string; settingsUrl: string }
  | { kind: "provider-token"; providerName: string }
  | { kind: "telemetry-paused" }
  | { kind: "log-bucket-paused" }
  | ({ kind: "github-minutes-unread" } & UnreadGitHubMinutes)
  | ({ kind: "machine-unhealthy" } & UnhealthyMachineProblem);

/**
 * A machine the Router stopped sending jobs to because they kept failing before they got going.
 * `skipping` is false when the workspace turned off skipping runners that aren't working.
 */
export type UnhealthyMachineProblem = {
  machine: string;
  machineId: string;
  cause: "disk_full" | "setup_failed";
  failures: number;
  skipping: boolean;
};

/**
 * A GitHub account whose minutes can't be read for a reason someone has to fix, while a GitHub
 * step has a minutes limit: the Router can't judge the limit, so it lets jobs through.
 */
export type UnreadGitHubMinutes = {
  account: string;
  accountType: string;
  reason: UnreadReason;
};

/**
 * Why an account's minutes can't be read that someone has to fix. The billing poll backs these
 * off too (REFUSALS in apps/api/src/providers/actions-billing.ts). The dashboard words the same
 * three in apps/web/src/lib/actions-usage.ts (unavailableText).
 */
export const UNREAD_REASONS = [
  "sign_in_needed",
  "missing_permission",
  "enterprise_permission",
] as const;
export type UnreadReason = (typeof UNREAD_REASONS)[number];
export const isUnreadReason = (reason: string | null | undefined): reason is UnreadReason =>
  (UNREAD_REASONS as readonly (string | null | undefined)[]).includes(reason);

/** What fixes an account's unreadable GitHub minutes, as one sentence. */
export function githubMinutesFix({ account, accountType, reason }: UnreadGitHubMinutes) {
  switch (reason) {
    case "sign_in_needed":
      return `GitHub only shows a personal account's minutes to its owner, so ${account} needs to sign in to RelayRunner again.`;
    case "missing_permission":
      return accountType === "Organization"
        ? `Install the RelayRunner Spend App on ${account} to share its billing.`
        : `${account} needs to sign out of RelayRunner and sign in again to approve the App's Plan permission.`;
    case "enterprise_permission":
      return "An enterprise owner needs to accept RelayRunner's enterprise billing permission.";
  }
}

/** To a workspace's owners and admins when one of its integrations stops working. */
export function renderIntegrationProblemEmail(
  ctx: WorkspaceProblem & { workspace: string; dashboardUrl: string; reminder?: boolean },
): RenderedEmail {
  const { title, body, url, label } = copy(ctx);
  return renderEmailCard({
    subject: `${ctx.reminder ? "Reminder: " : ""}${title} (${ctx.workspace})`,
    preheader: body,
    eyebrow: ctx.workspace,
    title,
    bodyHtml: escapeHtml(body),
    text: [body, "", `${label}: ${url}`].join("\n"),
    cta: { url, label: `${label} →` },
    footNoteHtml: `You're an owner or admin of ${escapeHtml(ctx.workspace)} on RelayRunner. While it stays broken we remind you at most twice. Turn these emails off in Account settings › Email.`,
  });
}

function copy(ctx: Parameters<typeof renderIntegrationProblemEmail>[0]) {
  const dashboard = ctx.dashboardUrl;
  switch (ctx.kind) {
    case "app-suspended":
      return {
        title: "RelayRunner is paused on GitHub",
        body: `Someone with access to ${ctx.account} paused the RelayRunner app in its GitHub settings (GitHub calls this "suspend"). Until it's turned back on, jobs aren't routed and CI history stops updating.`,
        url: ctx.settingsUrl,
        label: "Turn it back on in GitHub",
      };
    case "provider-token":
      return {
        title: `${ctx.providerName} rejected its API token`,
        body: `${ctx.providerName} refused the API token saved for this workspace, so its usage stopped syncing. Add a new token to pick up where it left off.`,
        url: `${dashboard}/settings/providers`,
        label: "Update the token",
      };
    case "telemetry-paused":
      return {
        title: "Your telemetry export paused",
        body: "Your OpenTelemetry endpoint refused every send for days, so RelayRunner paused the export. Fix the endpoint or its headers, then turn the export back on.",
        url: `${dashboard}/settings/telemetry`,
        label: "Open Telemetry settings",
      };
    case "github-minutes-unread":
      return {
        title: "Your GitHub minutes limit isn't being applied",
        body: `${ctx.account}'s GitHub minutes can't be read, so the GitHub step's minutes limit is off for now and its jobs keep going to GitHub-hosted runners however many included minutes are left. ${githubMinutesFix(ctx)}`,
        url: `${dashboard}/settings/github`,
        label: "Open GitHub settings",
      };
    case "machine-unhealthy": {
      const { title, failing, fix } =
        ctx.cause === "disk_full"
          ? {
              title: `${ctx.machine}'s disk is full`,
              failing: `Jobs on ${ctx.machine} are failing because its disk is full.`,
              fix: "Free up space on it",
            }
          : {
              title: `Jobs keep failing in setup on ${ctx.machine}`,
              failing: `${ctx.machine}'s last ${ctx.failures} jobs failed before they got going, in GitHub's "Set up job" step.`,
              fix: "Check the runner on that machine",
            };
      const next = ctx.skipping
        ? "RelayRunner is sending its jobs to the next runner in your order until one gets past setup there."
        : "Skipping runners that aren't working is turned off, so jobs keep going to it.";
      return {
        title,
        body: `${failing} ${next} ${fix}, then press Try again now on the Runners page.`,
        url: `${dashboard}/runners?runner=${encodeURIComponent(`machine:${ctx.machineId}`)}`,
        label: "Open the runner",
      };
    }
    case "log-bucket-paused":
      return {
        title: "Your log archive paused",
        body: "Your log bucket refused every upload for days, so RelayRunner paused the archive. Check the bucket and its keys, then turn it back on.",
        url: `${dashboard}/settings/telemetry`,
        label: "Open Telemetry settings",
      };
  }
}
