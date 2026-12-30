import type { McpServer } from "@modelcontextprotocol/server";
import { AppError, describeError } from "@relayrunner/errors";
import { z } from "zod";
import type { OpsApi } from "./api.ts";
import { FEEDBACK_SOURCES } from "./events.ts";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

// API errors come back as tool errors the model can read and act on. Answers are unindented JSON:
// every byte counts against the client's tool-result cap.
async function answer(read: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await read()) }] };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { content: [{ type: "text" as const, text: describeError(error) }], isError: true };
  }
}

const query = z.string().min(2).max(200);
const workspaceId = z.string().optional().describe("Only this workspace, by id.");
const limit = z.number().int().min(1).max(100).default(20);
const feedbackStatus = z.enum(["open", "addressed", "wont_fix"]);

// Changes take two calls: the first only previews (operator/ops-actions.ts in the API).
const CHANGE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const TWO_STEP =
  " Call it first without confirm: it changes nothing and returns a preview and a confirm token. Show the person the preview, and call again with the same arguments and the token only once they agree.";
const confirm = z
  .string()
  .optional()
  .describe("The token the preview returned. Leave out to preview.");

/** The operator tools, each one GET of an /api/ops route (apps/api/src/routes/ops.ts). */
export function registerTools(server: McpServer, api: OpsApi) {
  server.registerTool(
    "ops_status",
    {
      title: "Production status",
      description:
        "Production health at a glance. Start here. level is ok, warn or bad, and notChecked names any part that couldn't be read. problems lists what's wrong now, ours to fix first, each with a stable code, a level, an owner (us or customer), its workspace, a message and what to do next; confirmed is false while it has failed too few times to alert anyone. older counts by code the ones that have been open over a day with nothing new. stuckJobs counts relay jobs no runner has claimed for over 5 minutes (blockedRelays are ones GitHub won't offer our runners) and routed jobs waiting over 30 minutes. Then webhook dead letters and routing in the last 24 hours.",
      annotations: READ_ONLY,
    },
    () => answer(() => api("/status")),
  );

  server.registerTool(
    "list_problems",
    {
      title: "Open problems",
      description:
        "Every open problem in full, including the older ones ops_status only counts (current false), in the same shape. Filter by code or workspace_id. leftOut says how many more match.",
      inputSchema: z.object({
        code: z
          .string()
          .regex(/^[A-Z][A-Z0-9_]*$/)
          .optional()
          .describe("A code from ops_status, such as RUNNER_OFFLINE."),
        workspace_id: workspaceId,
        limit,
      }),
      annotations: READ_ONLY,
    },
    ({ workspace_id, ...args }) =>
      answer(() => api("/problems", { ...args, workspace: workspace_id })),
  );

  server.registerTool(
    "stuck_jobs",
    {
      title: "Stuck jobs",
      description:
        "Jobs stuck right now, longest wait first. relays are relay jobs no runner has claimed for over 5 minutes, with how many runners were tried and whether one is waiting now. jobs are routed jobs that have waited over 30 minutes for the runner they were sent to; one may have started if GitHub's webhook got lost. Call job_trace with a job's jobId for its run.",
      inputSchema: z.object({ workspace_id: workspaceId, limit }),
      annotations: READ_ONLY,
    },
    ({ workspace_id, limit }) =>
      answer(() => api("/stuck-jobs", { workspace: workspace_id, limit })),
  );

  server.registerTool(
    "find_workspace",
    {
      title: "Find a workspace",
      description:
        "Workspaces whose id, slug, name or GitHub account login contains the query (up to 10), with their GitHub install, members, machines, recent routing and jobs, and open problems (as in list_problems).",
      inputSchema: z.object({ query }),
      annotations: READ_ONLY,
    },
    ({ query }) => answer(() => api("/workspaces", { q: query })),
  );

  server.registerTool(
    "find_user",
    {
      title: "Find a user",
      description:
        "Users whose id, email or name contains the query (up to 10), with their role, sign-up and last dashboard visit, their workspaces, and their GitHub account id and login (login null when GitHub can't say). Holds people's emails and GitHub logins: keep them out of public issues, PRs and commits.",
      inputSchema: z.object({ query }),
      annotations: READ_ONLY,
    },
    ({ query }) => answer(() => api("/users", { q: query })),
  );

  server.registerTool(
    "install_health",
    {
      title: "Broken integrations",
      description:
        "Every workspace integration broken right now (suspended Apps, rejected provider tokens, paused exports and log buckets, unreadable GitHub minutes, failing price files), by workspace.",
      annotations: READ_ONLY,
    },
    () => answer(() => api("/integrations")),
  );

  server.registerTool(
    "routing_health",
    {
      title: "Routing health",
      description:
        "Routing across every workspace over 24 hours or 7 days, as Admin › Routing shows it: totals over time, why relays couldn't route, and the workspaces with failures or long waits (up to 20 of each). waitingForMachinesNow counts only jobs sent to self-hosted runners: use stuck_jobs for the rest.",
      inputSchema: z.object({ range: z.enum(["24h", "7d"]).default("24h") }),
      annotations: READ_ONLY,
    },
    ({ range }) => answer(() => api("/routing", { range })),
  );

  server.registerTool(
    "job_trace",
    {
      title: "Trace a job",
      description:
        "One routed run, by any GitHub job id in it or by its run id: its jobs, each relay's route decision (steps skipped and why, the runner it got), machines and retries. Pass one of job_id or run_id. Runs are kept about 62 days.",
      inputSchema: z.object({
        job_id: z.number().int().positive().optional().describe("A GitHub job id in the run."),
        run_id: z.number().int().positive().optional().describe("The GitHub run id."),
      }),
      annotations: READ_ONLY,
    },
    ({ job_id, run_id }) => answer(() => api("/trace", { job: job_id, run: run_id })),
  );

  server.registerTool(
    "digest",
    {
      title: "Operator digest",
      description:
        "The operator digest the Slack channel gets each morning, for any day or the week ending that day, without posting it. Days are US Eastern.",
      inputSchema: z.object({
        kind: z.enum(["daily", "weekly"]).default("daily"),
        day: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("The day (YYYY-MM-DD) or the last day of the week. Defaults to yesterday."),
      }),
      annotations: READ_ONLY,
    },
    ({ kind, day }) => answer(() => api("/digest", { kind, day })),
  );

  server.registerTool(
    "dead_letters",
    {
      title: "Webhook dead letters",
      description:
        "GitHub webhooks that failed every retry, newest first, kept 14 days, with the event, repository and last error. Filter by event or repository; page with the returned cursor.",
      inputSchema: z.object({
        event: z.string().optional(),
        repository: z.string().optional().describe("owner/name"),
        cursor: z.string().optional(),
      }),
      annotations: READ_ONLY,
    },
    (args) => answer(() => api("/dead-letters", args)),
  );

  server.registerTool(
    "list_feedback",
    {
      title: "User feedback",
      description:
        "Feedback people sent from the dashboard, agents sent with send_feedback, Mac crash reports, and emails to the feedback inbox (source dashboard, agent, machine or email), newest first, with the sender (and their GitHub account id and login), workspace, agent or machine, and our review status (open, addressed or wont_fix) and note. Long details are cut to 600 characters. Operators' and test accounts' feedback is left out unless include_operators is true. Holds people's emails, GitHub logins and their words: keep them out of public issues, PRs and commits.",
      inputSchema: z.object({
        since: z.string().optional().describe("ISO 8601: only feedback sent at or after this."),
        until: z.string().optional().describe("ISO 8601: only feedback sent before this."),
        source: z.enum(FEEDBACK_SOURCES).optional(),
        workspace_id: z.string().optional(),
        status: feedbackStatus.optional(),
        include_operators: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(30),
      }),
      annotations: READ_ONLY,
    },
    ({ workspace_id, include_operators, ...args }) =>
      answer(() =>
        api("/feedback", { ...args, workspace: workspace_id, operators: include_operators }),
      ),
  );

  server.registerTool(
    "list_flags",
    {
      title: "Feature flags",
      description:
        "Every feature flag in Flagship: whether it's on for everyone, then its rules in order (the first that matches wins), such as on for operators or for a workspace, with workspace names and user emails. inCode says whether the code checks the flag; notInFlagship lists keys the code checks that Flagship doesn't have yet, which read as off.",
      annotations: { ...READ_ONLY, openWorldHint: true },
    },
    () => answer(() => api("/flags")),
  );

  server.registerTool(
    "audit_log",
    {
      title: "Audit log",
      description:
        "The latest changes operators confirmed with these tools, newest first, each saved before it was applied. before is what the change replaced, to put it back. status is applied, failed (nothing changed; error says why) or started, which means it was cut off or hit an error partway and may have been applied: check before trying again.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
      annotations: READ_ONLY,
    },
    ({ limit }) => answer(() => api("/audit", { limit })),
  );

  // A change tool: the API action of the same name, previewed first. Arguments go to the API with
  // their snake_case names in camelCase.
  const registerChange = (
    name: string,
    spec: {
      title: string;
      description: string;
      inputSchema: z.ZodRawShape;
      annotations?: Partial<Record<keyof typeof CHANGE, boolean>>;
    },
  ) =>
    server.registerTool(
      name,
      {
        title: spec.title,
        description: spec.description + TWO_STEP,
        inputSchema: z.object({ ...spec.inputSchema, confirm }),
        annotations: { ...CHANGE, ...spec.annotations },
      },
      ({ confirm, ...input }: { confirm?: string; [arg: string]: unknown }) => {
        const args = Object.fromEntries(
          Object.entries(input).map(([key, value]) => [
            key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
            value,
          ]),
        );
        return answer(() => api(`/actions/${name}`, {}, { args, confirm }));
      },
    );

  const deadLetterId = z.string().describe("The dead letter's id.");
  registerChange("replay_dead_letter", {
    title: "Replay a dead letter",
    description:
      "Sends one webhook dead letter back through the webhook queue, then removes it. Fix what made it fail first.",
    inputSchema: { id: deadLetterId },
  });
  registerChange("discard_dead_letter", {
    title: "Discard a dead letter",
    description: "Deletes one webhook dead letter without processing it.",
    inputSchema: { id: deadLetterId },
    annotations: { destructiveHint: true },
  });
  registerChange("rerun_install_task", {
    title: "Rerun a background task",
    description:
      "Queues one background task again: an installation's signals refresh (kind signals, installation_id), deleting what's left of an uninstalled installation (kind forget-installation, installation_id), or a provider connection's usage sync (kind provider-sync, workspace_id, provider).",
    inputSchema: {
      kind: z.enum(["signals", "forget-installation", "provider-sync"]),
      installation_id: z.number().int().positive().optional(),
      workspace_id: z.string().optional(),
      provider: z.string().optional().describe("A billing provider id, such as depot."),
    },
  });
  registerChange("set_operator", {
    title: "Grant or revoke operator",
    description:
      "Makes a user an operator (the dashboard's Admin and this server) or removes the role. You can't remove your own.",
    inputSchema: { user_id: z.string(), operator: z.boolean() },
  });
  registerChange("pause_routing", {
    title: "Pause a workspace's routing",
    description:
      "Pauses or resumes one workspace's routing. While paused, each new job runs on its GitHub-hosted label, and a job without one fails its relay saying routing is paused. Re-runs of jobs that ran on a machine still go to a machine.",
    inputSchema: {
      workspace_id: z.string(),
      paused: z.boolean(),
      reason: z.string().max(500).optional().describe("Why, for the audit log."),
    },
    annotations: { destructiveHint: true },
  });
  registerChange("set_usage_limits", {
    title: "Set a workspace's relay limits",
    description:
      "Sets how many relays one workspace may route a minute and a UTC day. Pass relays_per_minute, relays_per_day and jobs_per_month (each a number, or null for no limit), or defaults: true to go back to the limits of the workspace's plan (set_plan). Past a relay limit, its jobs run on their GitHub-hosted label until the window resets, and its owners and admins get one email that day. Past the monthly job cap, only finished jobs and runs are stored until the month ends. The preview shows the current limits and today's relays.",
    inputSchema: {
      workspace_id: z.string(),
      relays_per_minute: z.number().int().positive().nullable().optional(),
      relays_per_day: z.number().int().positive().nullable().optional(),
      jobs_per_month: z.number().int().positive().nullable().optional(),
      defaults: z.literal(true).optional(),
      reason: z.string().max(500).optional().describe("Why, for the audit log."),
    },
  });
  registerChange("set_plan", {
    title: "Set a workspace's plan",
    description:
      "Puts one workspace on a plan, which sets its relay limits and monthly job cap. plan is free or paid. Pass ends_at (ISO 8601) for a trial: after it, the workspace is back on free. Limits an operator set with set_usage_limits still win until they go back to defaults. Nothing is charged. An owner or admin can subscribe during a trial, and first pays when it ends. The preview shows the current plan and the new limits.",
    inputSchema: {
      workspace_id: z.string(),
      plan: z.string().describe("The plan's id: free or paid."),
      ends_at: z.string().optional().describe("When the plan ends, ISO 8601."),
      reason: z.string().max(500).optional().describe("Why, for the audit log."),
    },
  });
  registerChange("grant_credit", {
    title: "Grant balance credit",
    description:
      "Adds balance credit to one workspace from RelayRunner, such as funding a test workspace or making good on a bad run. It isn't a payment: nothing is charged, and the workspace's Balance page shows it as credit from RelayRunner. amount_usd is in whole cents, at most 500. The preview shows the balance before and after.",
    inputSchema: {
      workspace_id: z.string(),
      amount_usd: z.number().positive().max(500),
      reason: z.string().min(1).max(500).describe("Why, for the audit log."),
    },
  });
  registerChange("check_price_file", {
    title: "Check a provider's prices now",
    description:
      "Runs the daily price check for one provider now. Changes from its own price file apply; others wait in Admin › Prices.",
    inputSchema: { provider: z.string() },
    annotations: { openWorldHint: true },
  });
  registerChange("set_feedback_status", {
    title: "Mark feedback addressed",
    description:
      "Records where pieces of feedback (ids from list_feedback, up to 50) stand: open, addressed or wont_fix, with an optional note such as the PR that fixed it. Marking it open again clears the note. For our own records only: nothing is sent to the people who sent it.",
    inputSchema: {
      ids: z.array(z.string()).min(1).max(50),
      status: feedbackStatus,
      note: z.string().max(1000).optional(),
    },
  });
  registerChange("email_feedback_sender", {
    title: "Email someone who sent feedback",
    description:
      "Sends one email to the person who sent a piece of feedback (id from list_feedback), from the RelayRunner sending address, with replies going to the team's feedback inbox, or to reply_to when given (such as your own address). You write the message as plain text; the email quotes their feedback's summary under it. subject defaults to one naming their feedback. Anonymous crash reports can't be answered, and the same email can't be sent twice. Use it rarely, only when the person asks you to write to them. The preview shows the whole email.",
    inputSchema: {
      id: z.string(),
      message: z.string().max(5000).describe("The email's body, plain text."),
      subject: z.string().max(200).optional(),
      reply_to: z
        .string()
        .optional()
        .describe("Where replies go instead of the feedback inbox, such as your own address."),
    },
    annotations: { openWorldHint: true },
  });
  registerChange("set_flag", {
    title: "Turn a feature flag on or off",
    description:
      "Turns one feature flag (key from list_flags) on or off for one target: workspace_id (from find_workspace), user_id (from find_user), operators: true, or everyone: true. A workspace, user or operators change replaces that target's own rule and goes first, ahead of broader rules. An everyone change sets the flag's value for everyone else and keeps every rule. A key the code checks that Flagship doesn't have yet is created, off for everyone. Takes effect within about 30 seconds.",
    inputSchema: {
      key: z.string(),
      on: z.boolean(),
      workspace_id: z.string().optional(),
      user_id: z.string().optional(),
      operators: z.literal(true).optional(),
      everyone: z.literal(true).optional(),
    },
    annotations: { openWorldHint: true },
  });
  registerChange("reseal_secrets", {
    title: "Move stored secrets onto the current keys",
    description:
      "Seals stored secrets again with the newest key, after a key rotation (docs/secret-keys.md), and encrypts GitHub sign-in tokens saved before they were encrypted. Each run handles up to 200 of each kind; run it again until the preview says nothing is left.",
    inputSchema: {},
  });
}
