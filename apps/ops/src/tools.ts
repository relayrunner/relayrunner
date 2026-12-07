import type { McpServer } from "@modelcontextprotocol/server";
import { AppError, describeError } from "@relayrunner/errors";
import { z } from "zod";
import type { OpsApi } from "./api.ts";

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
        "Production health at a glance: open health issues (failing crons and tasks, broken integrations, skipped runners), webhook dead letters in the last 24 hours, and routing in the last 24 hours. Start here.",
      annotations: READ_ONLY,
    },
    () => answer(() => api("/status")),
  );

  server.registerTool(
    "find_workspace",
    {
      title: "Find a workspace",
      description:
        "Workspaces whose id, slug, name or GitHub account login contains the query (up to 10), with their GitHub install, members, machines, recent routing and jobs, and open health issues.",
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
        "Users whose id, email or name contains the query (up to 10), with their role, sign-up and last dashboard visit, and their workspaces.",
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
        "Routing across every workspace over 24 hours or 7 days, as Admin › Routing shows it: totals over time, why relays couldn't route, and the workspaces with failures or long waits.",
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
    "audit_log",
    {
      title: "Audit log",
      description: "The latest changes operators applied with these tools, newest first.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
      annotations: READ_ONLY,
    },
    ({ limit }) => answer(() => api("/audit", { limit })),
  );

  const change = (
    action: string,
    { confirm, ...args }: { confirm?: string; [arg: string]: unknown },
  ) => answer(() => api(`/actions/${action}`, {}, { args, confirm }));

  server.registerTool(
    "replay_dead_letter",
    {
      title: "Replay a dead letter",
      description:
        "Sends one webhook dead letter back through the webhook queue, then removes it. Fix what made it fail first." +
        TWO_STEP,
      inputSchema: z.object({ id: z.string().describe("The dead letter's id."), confirm }),
      annotations: CHANGE,
    },
    (args) => change("replay_dead_letter", args),
  );

  server.registerTool(
    "discard_dead_letter",
    {
      title: "Discard a dead letter",
      description: "Deletes one webhook dead letter without processing it." + TWO_STEP,
      inputSchema: z.object({ id: z.string().describe("The dead letter's id."), confirm }),
      annotations: { ...CHANGE, destructiveHint: true },
    },
    (args) => change("discard_dead_letter", args),
  );

  server.registerTool(
    "rerun_install_task",
    {
      title: "Rerun a background task",
      description:
        "Queues one background task again: an installation's signals refresh (kind signals, installation_id), or a provider connection's usage sync (kind provider-sync, workspace_id, provider)." +
        TWO_STEP,
      inputSchema: z.object({
        kind: z.enum(["signals", "provider-sync"]),
        installation_id: z.number().int().positive().optional(),
        workspace_id: z.string().optional(),
        provider: z.string().optional().describe("A billing provider id, such as depot."),
        confirm,
      }),
      annotations: CHANGE,
    },
    ({ installation_id, workspace_id, ...args }) =>
      change("rerun_install_task", {
        ...args,
        installationId: installation_id,
        workspaceId: workspace_id,
      }),
  );

  server.registerTool(
    "set_operator",
    {
      title: "Grant or revoke operator",
      description:
        "Makes a user an operator (the dashboard's Admin and this server) or removes the role. You can't remove your own." +
        TWO_STEP,
      inputSchema: z.object({ user_id: z.string(), operator: z.boolean(), confirm }),
      annotations: CHANGE,
    },
    ({ user_id, ...args }) => change("set_operator", { ...args, userId: user_id }),
  );

  server.registerTool(
    "pause_routing",
    {
      title: "Pause a workspace's routing",
      description:
        "Pauses or resumes one workspace's routing. While paused, each of its jobs runs on its GitHub-hosted label, and a job without one fails its relay saying routing is paused." +
        TWO_STEP,
      inputSchema: z.object({
        workspace_id: z.string(),
        paused: z.boolean(),
        reason: z.string().max(500).optional().describe("Why, for the audit log."),
        confirm,
      }),
      annotations: { ...CHANGE, destructiveHint: true },
    },
    ({ workspace_id, ...args }) => change("pause_routing", { ...args, workspaceId: workspace_id }),
  );

  server.registerTool(
    "check_price_file",
    {
      title: "Check a provider's prices now",
      description:
        "Runs the daily price check for one provider now. Changes from its own price file apply; others wait in Admin › Prices." +
        TWO_STEP,
      inputSchema: z.object({ provider: z.string(), confirm }),
      annotations: { ...CHANGE, openWorldHint: true },
    },
    (args) => change("check_price_file", args),
  );
}
