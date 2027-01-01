import { describe, expect, it } from "vitest";
import {
  renderDeadLetterAlertEmail,
  renderFeedbackEmail,
  renderFeedbackReplyEmail,
  renderHealthAlertEmail,
  renderWorkspaceProblemEmail,
  renderPriceCheckEmail,
  renderMachineConnectedEmail,
  renderAutoTopUpFailedEmail,
  renderConfirmEmailEmail,
  renderMachineTakenOverEmail,
  renderWelcomeEmail,
  renderWeeklyDigestEmail,
  weeklyDigestText,
  type WeeklyDigestInput,
} from "./index.ts";
import { compact, limitText, usd } from "./weekly-digest.ts";

describe("templates", () => {
  it("an auto top-up failure says it's off and why, escaped", () => {
    const declined = renderAutoTopUpFailedEmail({
      workspace: "<acme>",
      kind: "declined",
      message: "Your card has insufficient funds.",
      balanceUrl: "https://app.example/settings/balance?workspace=acme",
    });
    expect(declined.subject).toBe("Auto top-up is off for <acme>");
    expect(declined.html).not.toContain("<acme>");
    expect(declined.text).toContain("The charge was declined: Your card has insufficient funds.");
    expect(declined.text).toContain("https://app.example/settings/balance?workspace=acme");
    const confirm = renderAutoTopUpFailedEmail({
      workspace: "acme",
      kind: "action_required",
      message: "",
      balanceUrl: "https://app.example/settings/balance",
    });
    expect(confirm.text).toContain("Your bank wants you to confirm the payment yourself");
  });

  it("an address confirmation names the account that asked and links to the confirm page", () => {
    const email = renderConfirmEmailEmail({
      account: "<me>@example.com",
      confirmUrl: "https://app.example/api/confirm-email/token",
    });
    expect(email.html).not.toContain("<me>");
    expect(email.text).toContain("The RelayRunner account <me>@example.com wants");
    expect(email.text).toContain("Confirm address: https://app.example/api/confirm-email/token");
  });

  it("a reply to feedback shows the operator's message and quotes the feedback, escaped", () => {
    const email = renderFeedbackReplyEmail({
      subject: "About your feedback",
      message: "Fixed in <b>1.2</b>.\nThanks!",
      feedback: { summary: "Jobs wait <forever>", sentAt: new Date("2026-12-10T12:00:00Z") },
    });
    expect(email.subject).toBe("About your feedback");
    expect(email.html).toContain("Fixed in &lt;b&gt;1.2&lt;/b&gt;.");
    expect(email.html).not.toContain("<forever>");
    expect(email.text).toContain('On December 10, 2026 you wrote: "Jobs wait <forever>"');
    expect(email.text).toContain("Reply to this email to reach the RelayRunner team.");
  });

  it("feedback from an agent names who sent it and escapes every agent-written field", () => {
    const email = renderFeedbackEmail({
      id: "f1",
      category: "bug",
      summary: "<img src=x onerror=alert(1)>",
      details: "line one\n<script>bad()</script>",
      tool: "list_runs",
      redacted: 2,
      user: { name: "Ada", email: "ada@example.com" },
      workspaceName: "Acme & Co",
      agent: { name: "Claude" },
      sentAt: new Date("2026-11-11T00:00:00Z"),
    });
    expect(email.subject).toBe("[feedback] bug: <img src=x onerror=alert(1)>");
    expect(email.html.match(/<img\b[^>]*>/g)).toEqual([
      expect.stringContaining('src="https://relayrunner.dev/favicon.png"'),
    ]);
    expect(email.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(email.html).not.toContain("<script>");
    expect(email.text).toContain("From: Ada <ada@example.com>");
    expect(email.text).toContain("Redacted: 2 secret-like value(s)");
    expect(email.text).toContain("line one\n<script>bad()</script>");
  });

  it("feedback from the dashboard leaves out the agent fields and names the page", () => {
    const email = renderFeedbackEmail({
      id: "f2",
      category: null,
      summary: "The router page is great",
      details: "The router page is great",
      page: "/router",
      redacted: 0,
      user: { name: "Ada", email: "ada@example.com" },
      workspaceName: "Acme",
      agent: null,
      sentAt: new Date("2026-11-11T00:00:00Z"),
    });
    expect(email.subject).toBe("[feedback] The router page is great");
    expect(email.text).toContain("Page: /router");
    expect(email.text).not.toContain("Agent:");
    expect(email.text).not.toContain("Category:");
    expect(email.text.trimEnd().endsWith("The router page is great")).toBe(true);
  });

  it("welcome links the dashboard in both bodies", () => {
    const email = renderWelcomeEmail({ name: "Ada", dashboardUrl: "https://app.example/" });
    expect(email.subject).toBe("Welcome to RelayRunner");
    expect(email.text).toContain("Hi Ada,");
    expect(email.text).toContain("Dashboard: https://app.example");
    expect(email.html).toContain('href="https://app.example"');
  });

  it("machine-taken-over names both places and escapes the machine name", () => {
    const email = renderMachineTakenOverEmail({
      machineName: "<b>mbp</b>",
      was: { ip: "198.51.100.1", country: "US", city: "Boston" },
      now: { ip: "203.0.113.9", country: "PT", city: null },
      at: new Date("2026-11-10T00:00:00Z"),
      machinesUrl: "https://app.example/runners",
    });
    expect(email.subject).toBe("<b>mbp</b> connected from another address");
    expect(email.html).not.toContain("<b>mbp</b>");
    expect(email.text).toContain("online from Boston, US when a new connection from PT took over");
    expect(email.text).toContain("(198.51.100.1 → 203.0.113.9)");
    expect(email.text).toContain("https://app.example/runners");
  });

  it("machine-connected lists every workspace and escapes user-chosen names in HTML", () => {
    const email = renderMachineConnectedEmail({
      machineName: "<script>alert(1)</script>",
      os: "macos",
      arch: "arm64",
      workspaceNames: ["Acme & Co", "atticoos"],
      connectedAt: new Date("2026-11-05T00:00:00Z"),
      machinesUrl: "https://app.example/runners",
      settingsUrl: "https://app.example/settings/notifications",
    });
    expect(email.subject).toBe("New machine connected to Acme & Co and atticoos");
    expect(email.html).not.toContain("<script>alert(1)</script>");
    expect(email.html).toContain("&lt;script&gt;");
    expect(email.html).toContain("Acme &amp; Co</strong> and <strong");
    expect(email.text).toContain("(macos arm64)");
    expect(email.text).toContain("It can now run CI jobs in Acme & Co and atticoos");
    expect(email.text).toContain("Not you? Revoke it: https://app.example/runners");
    expect(email.text).toContain(
      "Turn off these emails: https://app.example/settings/notifications",
    );
  });

  it("machine-connected still reads right with no workspace yet", () => {
    const email = renderMachineConnectedEmail({
      machineName: "mbp",
      workspaceNames: [],
      connectedAt: new Date("2026-11-05T00:00:00Z"),
      machinesUrl: "https://app.example/runners",
      settingsUrl: "https://app.example/settings/notifications",
    });
    expect(email.subject).toBe("New machine connected to RelayRunner");
    expect(email.text).toContain("once you install RelayRunner on a GitHub account");
  });

  it("dead-letter alert counts deliveries", () => {
    const email = renderDeadLetterAlertEmail({
      count: 12,
      threshold: 10,
      inspectorUrl: "https://app.example/admin/webhooks",
    });
    expect(email.subject).toBe("[webhooks] 12 deliveries dead-lettered in the past hour");
    expect(email.text).toContain("https://app.example/admin/webhooks");
  });

  const cronLine = (text: string) => ({
    key: "cron:syncRunnerReleases",
    name: "The syncRunnerReleases cron task",
    text,
  });

  it("health alert names one failing thing and shows its line", () => {
    const email = renderHealthAlertEmail({
      lines: [
        cronLine("The syncRunnerReleases cron task failed 3 times in a row over 30 minutes: 403"),
      ],
    });
    expect(email.subject).toBe("[health] The syncRunnerReleases cron task keeps failing");
    expect(email.text).toContain("syncRunnerReleases cron task failed 3 times in a row");
    expect(email.headers).toEqual({
      References: "<health.cron.syncRunnerReleases@relayrunner.dev>",
    });
  });

  const stuckRelays = (text: string) => ({
    key: "relays:unclaimed",
    name: "Claiming relay jobs",
    text,
    stuckRelays: true as const,
  });

  it("health alert for stuck relay jobs doesn't blame our own work", () => {
    const failing = renderHealthAlertEmail({ lines: [stuckRelays("Stuck for 15 minutes")] });
    expect(failing.subject).toBe("[health] Relay jobs are stuck");
    expect(failing.text).toContain("Stuck for 15 minutes");
    expect(failing.text).not.toContain("Our own background work");
    const back = renderHealthAlertEmail({ cleared: stuckRelays("Claimed again") });
    expect(back.subject).toBe(`Re: ${failing.subject}`);
    expect(back.html).toContain("Relay jobs are starting again");
  });

  it("health alert counts several failing things", () => {
    const email = renderHealthAlertEmail({
      lines: [cronLine("The cron failed"), stuckRelays("Relay jobs have been stuck")],
    });
    expect(email.subject).toBe("[health] 2 things keep failing");
    // Only the cron is our own work failing.
    expect(email.text).toMatch(
      /Relay jobs have been stuck[^]*Our own background[^]*The cron failed/,
    );
    expect(email.headers?.References).toContain("<health.relays.unclaimed@relayrunner.dev>");
  });

  it("health alert answers the failing email when it works again", () => {
    const failing = renderHealthAlertEmail({ lines: [cronLine("failed")] });
    const back = renderHealthAlertEmail({
      cleared: cronLine("The syncRunnerReleases cron task works again, after 2 hours of failures."),
    });
    expect(back.subject).toBe(`Re: ${failing.subject}`);
    expect(back.text).toContain("works again, after 2 hours");
    expect(back.headers).toEqual({
      "In-Reply-To": "<health.cron.syncRunnerReleases@relayrunner.dev>",
      References: "<health.cron.syncRunnerReleases@relayrunner.dev>",
    });
  });

  it("integration problem names the provider and links to its fix, escaping the workspace", () => {
    const email = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "provider-token",
          providerName: "Depot",
        },
      ],
      workspace: "<Acme>",
      dashboardUrl: "https://app.example",
    });
    expect(email.subject).toBe("Depot rejected its API token (<Acme>)");
    expect(email.text).toContain("https://app.example/settings/providers");
    expect(email.html).not.toContain("<Acme>");
    const reminder = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "telemetry-paused",
        },
      ],
      workspace: "Acme",
      dashboardUrl: "https://app.example",
      reminder: true,
    });
    expect(reminder.subject).toBe("Reminder: Your telemetry export paused (Acme)");
  });

  it("integration problem says a GitHub minutes limit can't be checked and what fixes it", () => {
    const email = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "github-minutes-unread",
          account: "acme",
          accountType: "Organization",
          reason: "missing_permission",
        },
      ],
      workspace: "Acme",
      dashboardUrl: "https://app.example",
    });
    expect(email.subject).toBe("Your GitHub minutes limit can't be checked (Acme)");
    expect(email.text).toContain("Install the RelayRunner Spend App on acme to share its billing.");
    expect(email.text).toContain("https://app.example/settings/github");
  });

  it("machine problem says why jobs skip it and links to its runner panel", () => {
    const email = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "machine-unhealthy",
          machine: "build-box",
          machineId: "m1",
          cause: "disk_full",
          failures: 1,
          skipping: true,
        },
      ],
      workspace: "Acme",
      dashboardUrl: "https://app.example",
    });
    expect(email.subject).toBe("build-box's disk is full (Acme)");
    expect(email.text).toContain("sending its jobs to the next runner in your order");
    expect(email.text).toContain("https://app.example/runners?runner=machine%3Am1");
    const off = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "machine-unhealthy",
          machine: "build-box",
          machineId: "m1",
          cause: "setup_failed",
          failures: 3,
          skipping: false,
        },
      ],
      workspace: "Acme",
      dashboardUrl: "https://app.example",
    });
    expect(off.subject).toBe("Jobs keep failing in setup on build-box (Acme)");
    expect(off.text).toContain("build-box's last 3 jobs failed");
    expect(off.text).toContain("jobs keep going to it");
    const again = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "machine-unhealthy",
          machine: "build-box",
          machineId: "m1",
          cause: "disk_full",
          failures: 1,
          skipping: true,
          repeated: { times: 4, since: new Date(Date.now() - 50 * 3_600_000) },
        },
      ],
      reminder: true,
      workspace: "Acme",
      dashboardUrl: "https://app.example",
    });
    expect(again.subject).toBe("Reminder: build-box's disk is full (Acme)");
    expect(again.text).toContain("Jobs there started failing 4 times in the last 2 days");
  });

  it("runner problems batch into one email per workspace, with a one-click unsubscribe", () => {
    const now = Date.now();
    const one = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "runner-offline",
          machine: "build-box",
          machineId: "m1",
          since: new Date(now - 40 * 60_000),
        },
      ],
      workspace: "Acme",
      slug: "acme",
      dashboardUrl: "https://app.example",
      unsubscribeUrl: "https://app.example/api/unsubscribe/t",
    });
    expect(one.subject).toBe("build-box is offline (Acme)");
    expect(one.text).toContain("offline for 40 minutes");
    expect(one.text).toContain("https://app.example/runners?runner=machine%3Am1&workspace=acme");
    expect(one.headers?.["List-Unsubscribe"]).toBe("<https://app.example/api/unsubscribe/t>");

    const many = renderWorkspaceProblemEmail({
      problems: [
        { kind: "runner-low-disk", machine: "build-box", machineId: "m1", freeGb: 3.2 },
        { kind: "runner-removed", machine: "old-box", machineId: "m2" },
      ],
      workspace: "Acme",
      dashboardUrl: "http://localhost:5173",
      unsubscribeUrl: "http://localhost:5173/api/unsubscribe/t",
    });
    expect(many.subject).toBe("2 things need a look (Acme)");
    expect(many.text).toContain("build-box has 3.2 GB of disk left");
    expect(many.text).toContain("GitHub no longer lists old-box");
    // Email Sending only takes https unsubscribe links.
    expect(many.headers).toBeUndefined();
  });

  it("a passed relay limit asks for Feedback, or offers a plan that would raise it", () => {
    const limited = { kind: "usage-limited", window: "day", limit: 10_000 } as const;
    const render = (
      problem: Parameters<typeof renderWorkspaceProblemEmail>[0]["problems"][number],
    ) =>
      renderWorkspaceProblemEmail({
        problems: [problem],
        workspace: "Acme",
        dashboardUrl: "https://app.example",
      }).text;
    const plain = render(limited);
    expect(plain).toContain("tell us with Feedback in the dashboard");
    expect(plain).not.toContain("upgrade");
    const offer = render({ ...limited, upgrade: { name: "Paid", relaysPerDay: 25_000 } });
    expect(offer).toContain(
      "The Paid plan includes 25,000 relays a day, and you can upgrade from the Plan page.",
    );
    expect(offer).toContain("https://app.example/settings/plan");
    expect(offer).not.toContain("Feedback");
  });

  it("a provider that isn't starting jobs says what the Router does about it", () => {
    const render = (labels: string[], skipping = true, elsewhereOver?: number) =>
      renderWorkspaceProblemEmail({
        problems: [
          {
            kind: "provider-stalled",
            providerName: "Depot",
            labels,
            misses: 4,
            skipping,
            elsewhereOver,
          },
        ],
        workspace: "Acme",
        slug: "acme",
        dashboardUrl: "https://app.example",
      });
    const one = render(["depot-ubuntu-24.04"]);
    expect(one.subject).toBe("Depot isn't starting your jobs (Acme)");
    expect(one.text).toContain("The last 4 jobs sent to depot-ubuntu-24.04 waited over 10 minutes");
    expect(one.text).toContain("sends new jobs to the next runner in your order");
    expect(one.text).toContain("https://app.example/router?workspace=acme");
    expect(one.text).not.toContain("just you");
    expect(render(["depot-ubuntu-24.04"], true, 20).text).toContain(
      "across RelayRunner, more than 20% of jobs on the same kind of Depot runner",
    );
    const three = render(["a", "b", "c"], false).text;
    expect(three).toContain("The last few jobs sent to each of a, b and c waited");
    expect(three).toContain("turned off, so jobs keep going to Depot");
  });

  describe("jobs waiting a long time", () => {
    type Waiting = Extract<
      Parameters<typeof renderWorkspaceProblemEmail>[0]["problems"][number],
      { kind: "jobs-waiting" }
    >;
    const render = (waitingFor: Waiting["waitingFor"], rest: Partial<Waiting> = {}) =>
      renderWorkspaceProblemEmail({
        problems: [
          {
            kind: "jobs-waiting",
            count: 12,
            waitedMs: 3 * 3_600_000,
            repos: ["acme/api"],
            others: 0,
            waitingFor,
            ...rest,
          },
        ],
        workspace: "Acme",
        dashboardUrl: "https://app.example",
      });
    const box = (machine: string, set = {}) => ({
      machine,
      machineId: machine,
      state: "busy" as const,
      update: false,
      app: false,
      ...set,
    });

    it("one job on one busy machine reads as one", () => {
      const email = render({ kind: "machines", machines: [box("mac")], passed: [] }, { count: 1 });
      expect(email.subject).toBe("mac is busy, so 1 job has waited 3 hours (Acme)");
      expect(email.text).toContain("The job is in acme/api.");
      expect(email.text).toContain("https://app.example/router");
    });

    it("says how to restart each kind of stuck machine", () => {
      const text = (set: object) =>
        render({ kind: "machines", machines: [box("mac", { state: "stuck", ...set })] }).text;
      expect(text({})).toContain('Restart "relayrunner connect" there');
      expect(text({ update: true })).toContain("Update relayrunner there");
      expect(text({ app: true })).toContain("Quit and reopen the RelayRunner app there");
      expect(text({ app: true, update: true })).toContain("Update the RelayRunner app there");
      const two = render({
        kind: "machines",
        machines: [box("a", { state: "stuck" }), box("b", { state: "stuck", app: true }), box("c")],
      });
      expect(two.subject).toBe("a and b may be stuck, so 12 jobs have waited up to 3 hours (Acme)");
      expect(two.text).toContain('Restart "relayrunner connect" on a');
      expect(two.text).toContain("the RelayRunner app on b");
    });

    it("counts machines when there are many, and doesn't guess at reasons it can't see", () => {
      const email = render({ kind: "machines", machines: ["a", "b", "c"].map((id) => box(id)) });
      expect(email.subject).toBe(
        "3 machines are busy, so 12 jobs have waited up to 3 hours (Acme)",
      );
      expect(email.text).not.toContain("Nothing else in your runner order");
    });

    it("a runner no step knows gets no advice about steps", () => {
      const email = render({ kind: "provider", name: null, startedByUs: false }, { others: 2 });
      expect(email.subject).toBe("12 jobs have waited up to 3 hours for a runner (Acme)");
      expect(email.text).toContain("Another 2 jobs are waiting for other runners.");
      expect(email.text).not.toContain("Skip when jobs wait");
    });
  });

  it("unroutable jobs link to the Router page", () => {
    const email = renderWorkspaceProblemEmail({
      problems: [{ kind: "jobs-unroutable", count: 4 }],
      workspace: "Acme",
      dashboardUrl: "https://app.example",
    });
    expect(email.subject).toBe("4 jobs couldn't be routed (Acme)");
    expect(email.text).toContain("https://app.example/router");
  });

  it("unroutable jobs name their repos and most common reason", () => {
    const email = renderWorkspaceProblemEmail({
      problems: [
        {
          kind: "jobs-unroutable",
          count: 4,
          repos: ["acme/api", "acme/web"],
          reason: "Blacksmith's free minutes are used up",
          cause: { text: "Blacksmith was over its minutes limit", count: 3 },
        },
      ],
      workspace: "Acme",
      dashboardUrl: "https://app.example",
    });
    expect(email.subject).toBe(
      "Blacksmith was over its minutes limit, so 3 jobs couldn't run (Acme)",
    );
    expect(email.text).toContain(
      "In the last hour, 4 jobs found no runner in your order they could use, mostly in acme/api and acme/web. The most common reason was: Blacksmith's free minutes are used up. The Router page shows every reason.",
    );
  });

  it("unroutable jobs that piled up count from the last email", () => {
    const email = renderWorkspaceProblemEmail({
      problems: [{ kind: "jobs-unroutable", count: 126, more: true }],
      workspace: "Acme",
      dashboardUrl: "https://app.example",
    });
    expect(email.subject).toBe("126 more jobs couldn't be routed (Acme)");
    expect(email.text).toContain("Since our last email, 126 more jobs found no runner");
  });

  const failure = {
    name: "Acme",
    id: "acme",
    url: "https://acme.example/.well-known/runner-prices.json",
    error: "answered 404",
    lastRead: "2026-12-10 06:30 UTC",
    consoleUrl: "https://app.example/provider/acme/pricing",
  };

  it("price check lists changes and unreadable pages", () => {
    const email = renderPriceCheckEmail({
      held: [],
      drift: [{ name: "Depot linux", price: "$0.0035/min", from: "2026-11-20" }],
      failures: [failure],
      pricesUrl: "https://app.example/admin/prices",
    });
    expect(email.subject).toBe("[prices] 1 price to look at");
    expect(email.text).toContain("Depot linux: $0.0035/min from 2026-11-20");
    expect(email.text).toContain("fix our copy (providers/catalog/<id>/prices.json) with a PR");
    expect(email.text).toContain("Acme (acme) couldn't be read: answered 404");
    expect(email.text).toContain("https://app.example/admin/prices");
  });

  it("price check lists the labels a provider's price file doesn't price", () => {
    const email = renderPriceCheckEmail({
      held: [],
      drift: [],
      failures: [],
      unpriced: [{ name: "Groundbox", labels: ["groundbox-16vcpu", "groundbox-gpu"] }],
      pricesUrl: "https://app.example/admin/prices",
    });
    expect(email.subject).toBe("[prices] 2 labels without a listed price");
    expect(email.text).toContain("Groundbox: groundbox-16vcpu, groundbox-gpu");
  });

  it("price check gives what to act on for a page that stopped reading", () => {
    const email = renderPriceCheckEmail({
      held: [],
      drift: [],
      failures: [failure],
      pricesUrl: "https://app.example/admin/prices",
    });
    expect(email.subject).toBe("[prices] Acme's prices stopped reading");
    expect(email.text).toContain("Checked: https://acme.example/.well-known/runner-prices.json");
    expect(email.text).toContain("Last read: 2026-12-10 06:30 UTC");
    expect(email.html).toContain("https://app.example/provider/acme/pricing");
    expect(email.html).toContain("Open Acme pricing");
  });

  it("price check answers a page that reads again in its stopped-reading conversation", () => {
    const failed = renderPriceCheckEmail({
      held: [],
      drift: [],
      failures: [failure],
      pricesUrl: "https://app.example/admin/prices",
    });
    const back = renderPriceCheckEmail({
      recovered: { name: "Acme", id: "acme", consoleUrl: failure.consoleUrl },
    });
    expect(back.subject).toBe(`Re: ${failed.subject}`);
    expect(back.text).toContain("reads Acme's prices again");
    expect(back.html).toContain("Open Acme pricing");
    expect(failed.headers).toEqual({ References: "<price-check.acme@relayrunner.dev>" });
    expect(back.headers).toEqual({
      "In-Reply-To": "<price-check.acme@relayrunner.dev>",
      References: "<price-check.acme@relayrunner.dev>",
    });
  });

  it("price check separates held reads waiting for approval from prices that only differ", () => {
    const email = renderPriceCheckEmail({
      held: [{ name: "Mock linux-x64-2cpu-8gib", price: "$0.04/min", from: "2026-12-20" }],
      drift: [],
      failures: [],
      pricesUrl: "https://app.example/admin/prices",
    });
    expect(email.subject).toBe("[prices] 1 price to look at");
    expect(email.text).toContain("waits for your approval");
    expect(email.text).not.toContain("fix our copy");
  });

  describe("weekly digest", () => {
    const digest: WeeklyDigestInput = {
      workspace: "Acme <&> Co",
      period: "Nov 23 – 29",
      minutes: 12_400,
      runs: 1284,
      passed: 94,
      spend: 35,
      prior: { minutes: 10_900, runs: 1211, passed: 96, spend: 58 },
      dayLabels: ["M", "T", "W", "T", "F", "S", "S"],
      providers: [
        {
          id: "machine",
          name: "Your machines",
          minutes: 6900,
          perDay: [1150, 1240, 1310, 1190, 1080, 420, 510],
          spend: 0,
        },
        {
          id: "blacksmith",
          name: "Blacksmith",
          minutes: 2200,
          perDay: [380, 410, 430, 400, 360, 100, 120],
          spend: 35,
        },
      ],
      allowances: [
        { name: "GitHub", used: 10_000, included: 50_000, billed: false },
        { name: "Blacksmith", used: 3_150, included: 3_000, billed: true },
      ],
      unreadMinutes: [],
      limits: [{ name: "Blacksmith", kind: "minutes", jobs: 42 }],
      changes: [
        {
          lead: "e2e fails more often.",
          detail: "31 failed jobs, up from 9.",
          url: "https://app.example/history",
        },
      ],
      workflows: [{ name: "ci", repository: "acme/web", minutes: 4100 }],
      usageUrl: "https://app.example/usage?workspace=acme",
      settingsUrl: "https://app.example/settings/notifications",
      unsubscribeUrl: "https://app.example/api/unsubscribe/t",
    };

    it("leads with the numbers and what changed, escaping the workspace name", () => {
      const email = renderWeeklyDigestEmail(digest);
      expect(email.subject).toBe("Your CI, Nov 23 – 29: 12.4K minutes, 94% passed (Acme <&> Co)");
      expect(email.html).toContain("Acme &lt;&amp;&gt; Co · Nov 23 – 29");
      expect(email.html).not.toContain("Acme <&> Co");
      expect(email.html).toContain("+14%");
      expect(email.html).toContain("was $58");
      expect(email.html).toContain("Minutes by day");
      expect(email.text).toContain("- e2e fails more often. 31 failed jobs, up from 9.");
      expect(email.html).toContain("Included minutes this month");
      expect(email.text).toContain(
        "GitHub: 10K of 50K min\nBlacksmith: 3,150 of 3,000 min, billed now",
      );
      expect(email.html).toContain("Billed now");
      expect(email.text).toContain(
        "Blacksmith hit its minutes limit, so 42 jobs went to the next runner.",
      );
      expect(email.text).toContain(
        "Unsubscribe from this workspace's digest: https://app.example/api/unsubscribe/t",
      );
      expect(email.headers).toEqual({
        "List-Unsubscribe": "<https://app.example/api/unsubscribe/t>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      });
    });

    it("says the same to a chat, under the workspace's name and without an unsubscribe link", () => {
      const { text } = renderWeeklyDigestEmail(digest);
      const chat = weeklyDigestText(digest);
      const [first, ...rest] = chat.split("\n");
      expect(first).toBe("[Acme <&> Co] Your CI last week, Nov 23 – 29");
      expect(rest.join("\n")).toBe(
        text.slice(text.indexOf("\n") + 1, text.indexOf("\n\nUnsubscribe")),
      );
      expect(rest.at(-1)).toBe("Open usage: https://app.example/usage?workspace=acme");
      expect(chat).toContain("12.4K CI minutes, 1,284 runs, 94% passed, $35 spend at list prices.");
      // Short enough for Discord, which takes the least.
      expect(chat.length).toBeLessThan(1_000);
    });

    it("hides empty sections and leaves the headers off a local http link", () => {
      const email = renderWeeklyDigestEmail({
        ...digest,
        prior: null,
        allowances: [],
        limits: [],
        changes: [],
        unsubscribeUrl: "http://localhost:5173/api/unsubscribe/t",
      });
      expect(email.html).not.toContain("What changed");
      expect(email.html).not.toContain("Included minutes");
      expect(email.html).not.toContain("Limits reached");
      expect(email.html).not.toContain("was $");
      expect(email.headers).toBeUndefined();
    });

    it("says when a GitHub minutes limit couldn't be checked, and how to fix it", () => {
      const email = renderWeeklyDigestEmail({
        ...digest,
        allowances: [],
        unreadMinutes: [{ account: "octo", accountType: "User", reason: "sign_in_needed" }],
      });
      expect(email.html).toContain("Included minutes this month");
      expect(email.text).toContain(
        "octo's GitHub minutes couldn't be read, so the GitHub step's minutes limit couldn't be checked. GitHub only shows a personal account's minutes to its owner, so octo needs to sign in to RelayRunner again.",
      );
    });

    it("keeps numbers short", () => {
      expect([950, 1000, 12_400, 999_999, 1_250_000].map(compact)).toEqual([
        "950",
        "1K",
        "12.4K",
        "1M",
        "1.3M",
      ]);
      expect([0, 3.4, 35.2, 1234].map(usd)).toEqual(["$0", "$3.40", "$35", "$1.2K"]);
      expect(limitText({ name: "GitHub", kind: "spend", jobs: 1 })).toBe(
        "GitHub hit its spend limit, so 1 job went to the next runner.",
      );
      expect(limitText({ name: "Blacksmith", kind: "starts", jobs: 3 })).toBe(
        "Blacksmith had no job starts left on its plan, so 3 jobs went to the next runner.",
      );
    });
  });
});
