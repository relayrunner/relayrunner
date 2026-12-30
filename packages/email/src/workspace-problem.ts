import { sinceText } from "./since-text.ts";
import { escapeHtml, renderEmailCard, type RenderedEmail, withUnsubscribe } from "./card.ts";
import { joinNames } from "./machine-connected.ts";

/**
 * Something in a workspace that needs one of its owners or admins (apps/api/src/alerts): an
 * integration that stopped working (including a provider's own price file that can't be read), a runner that's offline, low on disk, removed on GitHub or
 * failing jobs in setup, jobs that couldn't be routed, jobs waiting a long time for a runner, or a
 * hosted provider that stopped starting jobs.
 */
export type WorkspaceProblem =
  | { kind: "app-suspended"; account: string; settingsUrl: string }
  | { kind: "provider-token"; providerName: string }
  | { kind: "price-file"; providerName: string; error: string }
  | { kind: "telemetry-paused" }
  | { kind: "log-bucket-paused" }
  | { kind: "chat-paused"; chat: string }
  | ({ kind: "github-minutes-unread" } & UnreadGitHubMinutes)
  | ({ kind: "machine-unhealthy" } & UnhealthyMachineProblem)
  | { kind: "runner-offline"; machine: string; machineId: string; since: Date }
  | { kind: "runner-low-disk"; machine: string; machineId: string; freeGb: number }
  | { kind: "runner-removed"; machine: string; machineId: string }
  | {
      kind: "jobs-unroutable";
      count: number;
      /** `count` is the jobs since the last email about this, not the last hour's. */
      more?: boolean;
      /** The repos most of them came from, most first. */
      repos?: string[];
      /** Their most common reason, such as "Blacksmith's free minutes are used up". */
      reason?: string;
      /** What went wrong, to start the title: "build-mac was paused", and how many jobs it hit. */
      cause?: { text: string; count: number };
    }
  | {
      kind: "usage-limited";
      window: "minute" | "day";
      limit: number;
      /** The paid plan the workspace can buy to raise this limit, when there is one. */
      upgrade?: { name: string; relaysPerDay: number };
    }
  | {
      kind: "provider-stalled";
      providerName: string;
      /** The runner types that aren't starting jobs, by label. */
      labels: string[];
      /** How many jobs in a row didn't start, on the one with the most. */
      misses: number;
      /** False when the workspace turned off skipping runners that aren't working. */
      skipping: boolean;
      /** A likely cause at this provider and what fixes it, in full sentences. */
      hint?: string;
      /** About what percentage of other workspaces' jobs there didn't start in the last 24 hours. */
      elsewherePercent?: number;
    }
  | ({ kind: "jobs-waiting" } & WaitingJobsProblem);

/** Routed jobs that have waited a long time for the same runners. */
export type WaitingJobsProblem = {
  count: number;
  /** How long the one waiting longest has. */
  waitedMs: number;
  /** The repos most of them are in, most first. */
  repos: string[];
  /** Jobs that have waited as long for other runners. */
  others: number;
  waitingFor:
    | {
        kind: "machines";
        /** The full machines, when they're known. */
        machines: WaitedMachine[];
        /**
         * Why the rest of the runner order couldn't take the jobs, a sentence each without its
         * period. Empty when there's nothing else in it for them, left out when that's unknown.
         */
        passed?: string[];
      }
    /**
     * `name` as the runner order shows it, or null for a runner it doesn't know. `startedByUs`: we
     * start a runner there per job, instead of the provider picking the job up by its label.
     */
    | { kind: "provider"; name: string | null; startedByUs: boolean };
};

export type WaitedMachine = {
  machine: string;
  machineId: string;
  /**
   * All are full. `stuck`: no job has run on it for a while. `quiet`: the same, but it reconnected
   * lately, so it may only be getting going.
   */
  state: "busy" | "quiet" | "stuck";
  /** Its version can't clear stuck jobs by itself, and a newer one can. */
  update: boolean;
  /** The Mac app runs its CLI. */
  app: boolean;
};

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
  /** How often it started failing again, when it got a job through in between. */
  repeated?: { times: number; since: Date };
};

/**
 * A GitHub account whose minutes can't be read for a reason someone has to fix, while a GitHub
 * step has a minutes limit: the Router can't judge the limit, so it lets jobs through,
 * or passes them on if the limit is strict.
 */
export type UnreadGitHubMinutes = {
  account: string;
  accountType: string;
  reason: UnreadReason;
};

/**
 * Why an account's minutes can't be read that someone has to fix. The billing poll backs these
 * off too (REFUSALS in apps/api/src/providers/minutes/actions-billing.ts). The dashboard words the same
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

export type WorkspaceProblemEmailInput = {
  workspace: string;
  /** Opens the links in this workspace, whichever one the reader had open last. */
  slug?: string;
  /** One email holds every problem of one kind of email that's due for the workspace at once. */
  problems: WorkspaceProblem[];
  /** Every problem in it was told before, and "last" when none of them will be told again. */
  reminder?: boolean | "last";
  dashboardUrl: string;
  settingsUrl?: string;
  /** Turns this kind of email off for this workspace. */
  unsubscribeUrl?: string;
};

/** To a workspace's owners and admins when something in it needs one of them. */
export function renderWorkspaceProblemEmail(input: WorkspaceProblemEmailInput): RenderedEmail {
  const items = input.problems.map((problem) => describeProblem(problem, input));
  const [first] = items;
  if (!first) throw new Error("no problems to tell");
  const linkStyle = 'style="color:inherit;text-decoration:underline;"';
  const listed =
    items.length === 1
      ? {
          title: first.title,
          preheader: first.body,
          bodyHtml: escapeHtml(first.body),
          text: [first.body, "", `${first.label}: ${first.url}`],
          cta: { url: first.url, label: `${first.label} →` },
        }
      : {
          title: `${items.length} things need a look`,
          preheader: items.map((item) => item.title).join(" · "),
          bodyHtml: items
            .map(
              (item) =>
                `<p style="margin:0 0 16px;"><strong>${escapeHtml(item.title)}</strong><br>${escapeHtml(item.body)} <a href="${escapeHtml(item.url)}" ${linkStyle}>${escapeHtml(item.label)}</a></p>`,
            )
            .join(""),
          text: items.flatMap((item) => [item.title, item.body, `${item.label}: ${item.url}`, ""]),
          cta: { url: dashboardPage(input, "/runners"), label: "Open RelayRunner →" },
        };
  const last = input.reminder === "last";
  const them = items.length === 1 ? "this" : "these";
  const lastNote = `This is the last email about ${them}. If it's fixed and comes back later, we'll email you again.`;
  const settings = input.settingsUrl ?? `${input.dashboardUrl}/settings/notifications`;
  const unsubscribe = input.unsubscribeUrl;
  const email = renderEmailCard({
    ...listed,
    bodyHtml: last ? `${listed.bodyHtml}<br><br>${lastNote}` : listed.bodyHtml,
    subject: `${last ? "Last reminder: " : input.reminder ? "Reminder: " : ""}${listed.title} (${input.workspace})`,
    eyebrow: input.workspace,
    text: [
      ...listed.text,
      ...(last ? ["", lastNote] : []),
      ...(unsubscribe ? ["", `Unsubscribe from these for this workspace: ${unsubscribe}`] : []),
    ].join("\n"),
    footNoteHtml: `You're an owner or admin of ${escapeHtml(input.workspace)} on RelayRunner. ${last ? "" : "While a problem lasts we remind you at most twice. "}${
      unsubscribe
        ? `<a href="${escapeHtml(unsubscribe)}" ${linkStyle}>Unsubscribe from these for this workspace</a> · `
        : ""
    }<a href="${escapeHtml(settings)}" ${linkStyle}>Email settings</a>`,
  });
  return withUnsubscribe(email, unsubscribe);
}

/** A dashboard page, opened in the email's workspace. */
export function dashboardPage(
  input: { dashboardUrl: string; slug?: string },
  path: string,
  query = "",
) {
  const params = [query, input.slug ? `workspace=${encodeURIComponent(input.slug)}` : ""]
    .filter(Boolean)
    .join("&");
  return `${input.dashboardUrl}${path}${params ? `?${params}` : ""}`;
}

// The link to a runner's panel on the Runners page.
const runnerLink = (input: { dashboardUrl: string; slug?: string; machineId: string }) => ({
  url: dashboardPage(
    input,
    "/runners",
    `runner=${encodeURIComponent(`machine:${input.machineId}`)}`,
  ),
  label: "Open the runner",
});

/** A problem in words: what's wrong, what it does and how to fix it, and the page that helps. */
export type ProblemCopy = { title: string; body: string; url: string; label: string };

/**
 * What a problem reads as in its email, and in the open alerts agents read
 * (apps/api/src/alerts/open-alerts.ts). `slug` opens its link in that workspace.
 */
export const describeProblem = (
  problem: WorkspaceProblem,
  { dashboardUrl, slug }: { dashboardUrl: string; slug?: string },
): ProblemCopy => copy({ ...problem, dashboardUrl, slug });

function copy(ctx: WorkspaceProblem & { dashboardUrl: string; slug?: string }): ProblemCopy {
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
        url: dashboardPage(ctx, "/settings/providers"),
        label: "Update the token",
      };
    case "price-file":
      return {
        title: `${ctx.providerName}'s price file can't be read`,
        body: `The daily price check couldn't read ${ctx.providerName}'s price file: ${ctx.error}. Prices stay as they were until it reads again. Fix the file, then press Check now on the Provider page.`,
        url: dashboardPage(ctx, "/provider"),
        label: "Open the Provider page",
      };
    case "telemetry-paused":
      return {
        title: "Your telemetry export paused",
        body: "Your OpenTelemetry endpoint refused every send for days, so RelayRunner paused the export. Fix the endpoint or its headers, then turn the export back on.",
        url: dashboardPage(ctx, "/settings/telemetry"),
        label: "Open Telemetry settings",
      };
    case "chat-paused":
      return {
        title: `Alerts to ${ctx.chat} paused`,
        body: `${ctx.chat} hasn't taken any of this workspace's alerts for 3 days or more, so RelayRunner stopped posting there. Check the bot or webhook in ${ctx.chat}, then send a test to start again, or remove the chat.`,
        url: dashboardPage(ctx, "/settings/notifications"),
        label: "Open Notifications settings",
      };
    case "github-minutes-unread":
      return {
        title: "Your GitHub minutes limit can't be checked",
        body: `${ctx.account}'s GitHub minutes can't be read, so the GitHub step's minutes limit can't be checked. Its jobs keep going to GitHub-hosted runners however many included minutes are left, unless the limit is strict: then they skip the step. ${githubMinutesFix(ctx)}`,
        url: dashboardPage(ctx, "/settings/github"),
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
      const again = ctx.repeated
        ? ` Jobs there started failing ${ctx.repeated.times} times in the last ${sinceText(ctx.repeated.since)}, with some getting through in between.`
        : "";
      return {
        title,
        body: `${failing}${again} ${next} ${fix}, then press Try again now on the Runners page.`,
        ...runnerLink(ctx),
      };
    }
    case "runner-offline":
      return {
        title: `${ctx.machine} is offline`,
        body: `${ctx.machine} has been offline for ${sinceText(ctx.since)}, so RelayRunner isn't sending it jobs. Start it again, or remove it if it's gone for good.`,
        ...runnerLink(ctx),
      };
    case "runner-low-disk":
      return {
        title: `${ctx.machine} is low on disk`,
        body: `${ctx.machine} has ${ctx.freeGb} GB of disk left, and jobs start failing when it fills up. Free up space on it.`,
        ...runnerLink(ctx),
      };
    case "runner-removed":
      return {
        title: `${ctx.machine} was removed on GitHub`,
        body: `GitHub no longer lists ${ctx.machine}, so RelayRunner can't send it jobs. Add it again, or remove it from RelayRunner.`,
        ...runnerLink(ctx),
      };
    case "jobs-unroutable":
      return {
        title: ctx.cause
          ? `${ctx.cause.text}, so ${ctx.cause.count} ${ctx.more ? "more " : ""}${ctx.cause.count === 1 ? "job" : "jobs"} couldn't run`
          : `${ctx.count} ${ctx.more ? "more " : ""}jobs couldn't be routed`,
        body: [
          `${ctx.more ? "Since our last email" : "In the last hour"}, ${ctx.count} ${ctx.more ? "more " : ""}jobs found no runner in your order they could use${
            ctx.repos?.length ? `, mostly in ${ctx.repos.join(" and ")}` : ""
          }.`,
          ctx.reason ? `The most common reason was: ${ctx.reason}.` : "",
          "The Router page shows every reason.",
        ]
          .filter(Boolean)
          .join(" "),
        url: dashboardPage(ctx, "/router"),
        label: "Open the Router",
      };
    case "jobs-waiting":
      return waitingCopy(ctx);
    case "provider-stalled": {
      const { providerName: name, labels } = ctx;
      const jobs =
        labels.length === 1
          ? `The last ${ctx.misses} jobs sent to ${labels[0]}`
          : `The last few jobs sent to each of ${joinNames(labels)}`;
      return {
        title: `${name} isn't starting your jobs`,
        body: [
          `${jobs} waited over 10 minutes without a runner or failed before their first step.`,
          ctx.elsewherePercent
            ? `It's not just you: in the last 24 hours, about ${ctx.elsewherePercent}% of other workspaces' jobs on the same kind of ${name} runner didn't start either.`
            : "",
          ctx.skipping
            ? `RelayRunner sends new jobs to the next runner in your order and tries ${name} again with one job at a time. A job that nothing else can take still goes to ${name}.`
            : `Skipping runners that aren't working is turned off, so jobs keep going to ${name}.`,
          ctx.hint ?? "",
          `Check ${name}'s status page, and your plan limits and billing there. If it goes on, turn its step off on the Router page or add another provider after it.`,
        ]
          .filter(Boolean)
          .join(" "),
        url: dashboardPage(ctx, "/router"),
        label: "Open the Router",
      };
    }
    case "usage-limited": {
      const limit = ctx.limit.toLocaleString("en-US");
      const per = ctx.window === "day" ? "a day" : "a minute";
      const until = ctx.window === "day" ? "midnight UTC" : "the next minute";
      const { upgrade } = ctx;
      const more = upgrade
        ? `The ${upgrade.name} plan includes ${upgrade.relaysPerDay.toLocaleString("en-US")} relays a day, and you can upgrade from the Plan page.`
        : "If your workflows need a higher limit, tell us with Feedback in the dashboard.";
      return {
        title: `Your workspace passed its limit of ${limit} relays ${per}`,
        body: `Until ${until}, only a GitHub-hosted step in your runner order takes your relay jobs. Without one, they can't be routed until then. Run details show which jobs it affected. ${more}`,
        url: dashboardPage(ctx, upgrade ? "/settings/plan" : "/router"),
        label: upgrade ? "See your plan" : "Open the Router",
      };
    }
    case "log-bucket-paused":
      return {
        title: "Your log archive paused",
        body: "Your log bucket refused every upload for days, so RelayRunner paused the archive. Check the bucket and its keys, then turn it back on.",
        url: dashboardPage(ctx, "/settings/telemetry"),
        label: "Open Telemetry settings",
      };
  }
}

function waitingCopy(
  ctx: WaitingJobsProblem & { dashboardUrl: string; slug?: string },
): ProblemCopy {
  const { count, waitingFor, others } = ctx;
  const time = sinceText(new Date(0), new Date(ctx.waitedMs));
  const waited =
    count === 1 ? `1 job has waited ${time}` : `${count} jobs have waited up to ${time}`;
  const where = ctx.repos.length
    ? `${count === 1 ? "The job is" : "The jobs are"}${count > 1 && ctx.repos.length > 1 ? " mostly" : ""} in ${ctx.repos.join(" and ")}.`
    : "";
  const more = others
    ? `Another ${others === 1 ? "job is" : `${others} jobs are`} waiting for other runners.`
    : "";
  const body = (...sentences: string[]) => [...sentences, where, more].filter(Boolean).join(" ");
  const router = { url: dashboardPage(ctx, "/router"), label: "Open the Router" };

  return waitingFor.kind === "provider"
    ? { ...providerWaitCopy(waitingFor, count, waited, body), ...router }
    : { ...router, ...machineWaitCopy(waitingFor, ctx, waited, body) };
}

type WaitingFor<K> = Extract<WaitingJobsProblem["waitingFor"], { kind: K }>;
type Body = (...sentences: string[]) => string;

function providerWaitCopy(
  { name, startedByUs }: WaitingFor<"provider">,
  count: number,
  waited: string,
  body: Body,
) {
  const it = count === 1 ? "it" : "them";
  if (!name)
    return {
      title: `${waited} for a runner`,
      body: body(
        `No runner has taken ${it} yet. Check that a runner with the label ${count === 1 ? "it asks" : "they ask"} for is online.`,
      ),
    };
  if (startedByUs)
    return {
      title: `${waited} for ${name}`,
      body: body(
        `${name} hasn't started a runner for ${it} yet. It may be full, or at a limit on the account.`,
        `To send ${it} through your runner order again, cancel the run and choose "Re-run all jobs" on GitHub.`,
      ),
    };
  return {
    title: `${waited} for ${name} runners`,
    body: body(
      `${name === "GitHub-hosted" ? "GitHub" : name} hasn't started ${it} yet. Most accounts can only run so many jobs at once, so ${count === 1 ? "it" : "they"} may be in line behind your other jobs.`,
      `To send new jobs to the next step in your runner order when this happens, pick a time under "Skip when jobs wait" in the ${name} step's menu on the Router page.`,
    ),
  };
}

function machineWaitCopy(
  { machines, passed }: WaitingFor<"machines">,
  ctx: { dashboardUrl: string; slug?: string },
  waited: string,
  body: Body,
) {
  const stuck = machines.filter(({ state }) => state === "stuck");
  if (stuck.length > 0) {
    const names = machineNames(stuck);
    const one = stuck.length === 1;
    const fixes = [...new Set(stuck.map((machine) => restartText(machine, one)))];
    return {
      title: `${names} may be stuck, so ${waited}`,
      body: body(
        `${names} ${one ? "says it's" : "say they're"} full, but no job has run there in the last 30 minutes.`,
        ...fixes,
      ),
      ...(one
        ? runnerLink({ ...ctx, machineId: stuck[0]!.machineId })
        : { url: dashboardPage(ctx, "/runners"), label: "Open Runners" }),
    };
  }

  const are = `${machineNames(machines)} ${machines.length === 1 ? "is" : "are"}`;
  const quiet = machines.filter(({ state }) => state === "quiet");
  return {
    title: machines.length ? `${are} busy, so ${waited}` : `${waited} for a self-hosted runner`,
    body: body(
      machines.length ? `${are} full.` : "",
      ...quiet.map(
        (machine) =>
          `No job has run on ${machine.machine} in the last 30 minutes, though it reconnected a short time ago. If that goes on, it may be stuck: ${restartText(machine, true)}`,
      ),
      ...(passed?.length
        ? [
            "The other steps in your runner order couldn't take these jobs.",
            ...passed.map((reason) => `${reason}.`),
            "Fix one of those and new jobs can go there while your machines are busy, or connect another machine.",
          ]
        : [
            passed ? "Nothing else in your runner order could take these jobs." : "",
            "Connect another machine, or add another provider to your runner order for new jobs to use while your machines are busy.",
          ]),
    ),
  };
}

/** "build-mac", "build-mac and build-linux", or "3 machines". */
const machineNames = (machines: WaitedMachine[]) =>
  machines.length > 2
    ? `${machines.length} machines`
    : machines.map(({ machine }) => machine).join(" and ");

/** How to get a stuck machine going again. Restarting clears the jobs it still counts. */
function restartText({ machine, update, app }: WaitedMachine, one: boolean) {
  const there = one ? "there" : `on ${machine}`;
  if (app)
    return update
      ? `Update the RelayRunner app ${there}, then quit and reopen it to clear the stuck jobs.`
      : `Quit and reopen the RelayRunner app ${there} to clear the stuck jobs.`;
  return update
    ? `Update relayrunner ${there} to the latest version, then restart "relayrunner connect" to clear the stuck jobs.`
    : `Restart "relayrunner connect" ${there} to clear the stuck jobs.`;
}
