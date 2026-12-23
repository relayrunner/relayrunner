// Why jobs couldn't route (GET /api/workspaces/:id/unroutable), for the Router page, and the
// words for each reason, which Admin › Routing shares. The Overview warns about the last day's.
import type { SkipReason } from "@relayrunner/activity";
import { RUNNER_KEYS, RUNNER_LABELS, type RunnerKey } from "@relayrunner/runner-order";
import { DOCS_URL } from "@/components/site-footer";
import { api } from "@/lib/api";
import { pageQuery } from "@/lib/query";
import { DAY_MS } from "@/lib/job-times";
import { startOfDay } from "@/lib/time-zone";

import type {
  ReasonKey,
  SetupReason,
  UnroutableReason,
  UnroutableReport,
} from "@relayrunner/api-types";
export type { UnroutableReason, UnroutableReport };

export const UNROUTABLE_DAYS = 7;

/** The last UNROUTABLE_DAYS days, today included, from the reader's midnight. */
export function getUnroutable(workspaceId: string, now = Date.now()) {
  return readUnroutable(workspaceId, startOfDay(now, 1 - UNROUTABLE_DAYS), now);
}

const readUnroutable = (workspaceId: string, from: number, to: number) =>
  api<UnroutableReport>(
    `/workspaces/${encodeURIComponent(workspaceId)}/unroutable?from=${from}&to=${to}`,
  );

/** The past 24 hours, for the Overview's warning. Not since midnight, so last night's still show. */
export const recentUnroutableQuery = (workspaceId: string) =>
  pageQuery(["unroutable", workspaceId, "24h"], () => {
    const now = Date.now();
    return readUnroutable(workspaceId, now - DAY_MS, now);
  });

const ROUTING_REASONS: Record<SkipReason | "not_in_order", string> = {
  no_machine: "no machine online and idle",
  machine_full: "every machine full",
  sandbox_full: "every sandbox in use",
  provider_refused: "provider said no",
  machine_paused: "machine paused",
  machine_not_shared: "machine only runs its owner's jobs",
  machine_unhealthy: "machine failing jobs in setup",
  github_rate_limited: "GitHub API limit reached",
  public_repo: "public repo",
  batch_relay: "relay routes several jobs",
  personal_account: "personal account",
  not_configured: "not set on the relay",
  no_size: "no runner that size",
  too_many_labels: "more than one label",
  not_provider_label: "label isn't the provider's",
  minutes_limit: "over the minutes limit",
  minutes_runway: "minutes running out",
  minutes_unknown: "minutes unknown under a strict limit",
  provider_unhealthy: "not starting jobs",
  spend_limit: "over the spend limit",
  start_limit: "out of job starts",
  provider_held: "provider would hold it",
  provider_no_access: "provider can't see the repo",
  turned_off: "turned off in the runner order",
  usage_limit: "past the workspace's relay limit",
  github_refused: "GitHub refusing jobs for billing",
  provider_spend_limit: "provider's own spend limit reached",
  method_disabled: "not available through RelayRunner right now",
  backed_up: "jobs waiting too long for a runner",
  not_in_order: "not in the runner order",
};

const SETUP_REASONS: Record<SetupReason, string> = {
  install_suspended: "GitHub App install suspended",
  no_repo_access: "No access to the repo",
  runner_group: "Runner group leaves the repo out",
  unreadable_job: "Couldn't read the job",
  other: "Other setup problem",
};

const isRunnerKey = (key: string): key is RunnerKey =>
  (RUNNER_KEYS as readonly string[]).includes(key);

const providerName = (key: string) =>
  isRunnerKey(key) ? RUNNER_LABELS[key] : key.charAt(0).toUpperCase() + key.slice(1);

/** The reason without its provider: "no machine online and idle", or a setup problem's own words. */
export const reasonAlone = (reason: ReasonKey) =>
  reason.kind === "setup"
    ? SETUP_REASONS[reason.reason]
    : (ROUTING_REASONS[reason.reason as SkipReason] ?? reason.reason.replaceAll("_", " "));

/** "Self-hosted: no machine online and idle", or a setup problem's own words. */
export const reasonText = (reason: ReasonKey) =>
  reason.kind === "setup"
    ? reasonAlone(reason)
    : `${providerName(reason.provider)}: ${reasonAlone(reason)}`;

/** The reason's code, as the API and logs spell it. */
export const reasonCode = (reason: ReasonKey) =>
  reason.kind === "setup" ? reason.reason : `${reason.provider}.${reason.reason}`;

/** Where to fix a reason: a dashboard page, the docs, or only a hint when it's fixed on this page. */
export type ReasonFix =
  | { label: string; to: "/runners" | "/usage" | "/settings/github" }
  | { label: string; to: "/providers/$provider"; provider: string }
  | { label: string; href: string }
  | { label: string };

const RELAY_DOCS = `${DOCS_URL}/reference/relay-inputs`;

export function reasonFix(reason: ReasonKey): ReasonFix | null {
  if (reason.kind === "setup") {
    if (reason.reason === "unreadable_job" || reason.reason === "other") return null;
    return { label: "Check GitHub access", to: "/settings/github" };
  }
  const { provider } = reason;
  const name = providerName(provider);
  const page = { to: "/providers/$provider" as const, provider };
  switch (reason.reason as SkipReason) {
    case "no_machine":
    case "machine_full":
    case "machine_paused":
    case "machine_not_shared":
    case "machine_unhealthy":
      return { label: "Check your runners", to: "/runners" };
    case "minutes_limit":
    case "minutes_runway":
    case "minutes_unknown":
    case "spend_limit":
    case "github_refused":
      return provider === "github"
        ? { label: "See GitHub minutes", to: "/usage" }
        : { label: `See ${name} usage`, ...page };
    case "start_limit":
    case "provider_held":
    case "provider_spend_limit":
    case "provider_unhealthy":
      return { label: `See ${name}`, ...page };
    case "provider_no_access":
      return { label: `Check the ${name} connection`, ...page };
    case "not_configured":
    case "too_many_labels":
    case "not_provider_label":
    case "batch_relay":
      return { label: "See relay inputs", href: RELAY_DOCS };
    case "no_size":
      return { label: "Pick a size it sells, or add a step that has it" };
    case "turned_off":
      return { label: "Turn it back on in the runner order" };
    default:
      return null;
  }
}

/** Jobs that couldn't run in a day before the Overview warns, the same number as the alert email's. */
const WARN_AT = 3;

/** The Overview's warning, or null while fewer than WARN_AT jobs couldn't run. */
export function unroutableWarning(report: UnroutableReport | undefined) {
  if (!report || report.failed < WARN_AT) return null;
  // Most first. None when every job met an empty runner order.
  const [main] = report.reasons;
  return {
    failed: report.failed,
    reason: main ? mainReasonText(main) : null,
    latestAt: main ? Math.max(...report.reasons.map((reason) => reason.latest.at)) : null,
    fix: main ? fixFromElsewhere(main) : ROUTER_FIX,
  };
}

const ROUTER_FIX = { label: "Check the runner order", to: "/router" } as const;

/** reasonFix for a page other than the Router, where what's fixed in the runner order needs a link. */
function fixFromElsewhere(reason: ReasonKey) {
  // The limit itself is set on its step of the runner order.
  if (reason.reason === "minutes_limit" || reason.reason === "spend_limit")
    return { label: "Check the limit", to: "/router" } as const;
  const fix = reasonFix(reason);
  if (!fix) return ROUTER_FIX;
  return "to" in fix || "href" in fix ? fix : { ...fix, to: "/router" as const };
}

/** "over the minutes limit (Blacksmith)", or a setup problem's own words, to read mid-sentence. */
function mainReasonText(reason: ReasonKey) {
  const text = reasonAlone(reason);
  if (reason.kind === "routing") return `${text} (${providerName(reason.provider)})`;
  return text.startsWith("GitHub") ? text : text.charAt(0).toLowerCase() + text.slice(1);
}
