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

/** The operator tools, each one GET of an /api/ops route (apps/api/src/routes/ops.ts). */
export function registerTools(server: McpServer, api: OpsApi) {
  server.registerTool(
    "ops_status",
    {
      title: "Production status",
      description:
        "Production health at a glance: open health issues (failing crons and queued tasks, broken workspace integrations, runners the Router skips), webhook deliveries dead-lettered in the last 24 hours by event, and routing over the last 24 hours (relays, unroutable, p95 wait, jobs waiting now, top reasons and workspaces that couldn't route).",
      annotations: READ_ONLY,
    },
    () => answer(() => api("/status")),
  );

  server.registerTool(
    "find_workspace",
    {
      title: "Find a workspace",
      description:
        "Workspaces whose id, slug, name or GitHub account login contains the query (up to 10, newest first). Each has its GitHub install (account, type, whether it's suspended), members with roles and emails, machines, Router decisions in the last 24 hours by the step that took the job, jobs in the last 7 days and the last job, open health issues, and whether it's one of ours.",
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
        "Users whose id, email or name contains the query (up to 10, newest first), with their role (operator or not), sign-up date, when they agreed to the terms, when they last used the dashboard, and their workspaces with their role in each.",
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
        "Every workspace integration that is broken right now: suspended GitHub Apps, provider tokens the provider rejected, paused telemetry exports and log buckets, GitHub minutes the App can't read, and provider price files that stopped reading. Each names its workspace.",
      annotations: READ_ONLY,
    },
    () => answer(() => api("/integrations")),
  );

  server.registerTool(
    "routing_health",
    {
      title: "Routing health",
      description:
        "Routing across every workspace over the last 24 hours or 7 days, as Admin › Routing shows it: totals, buckets over time, why relays couldn't route (most common first), and workspaces with relays, failures first and then the longest waits.",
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
        "One routed run, found by the GitHub job id of any job in it or by its run id: every job with its labels, status, runner and machine, each relay's route decision (the steps skipped and why, the runner it got, whether it waited for a slot, who triggered it), the machines involved, and automatic retries. Only runs that went through the Router are kept, for about 62 days.",
      inputSchema: z.object({
        job_id: z.number().int().positive().optional().describe("A GitHub job id in the run."),
        run_id: z.number().int().positive().optional().describe("The GitHub run id."),
      }),
      annotations: READ_ONLY,
    },
    ({ job_id, run_id }) =>
      answer(async () => {
        if ((job_id === undefined) === (run_id === undefined)) {
          throw new AppError("INVALID_REQUEST", { message: "Pass job_id or run_id, not both." });
        }
        return api("/trace", { job: job_id, run: run_id });
      }),
  );

  server.registerTool(
    "digest",
    {
      title: "Operator digest",
      description:
        "The operator digest the Slack channel gets each morning, for any day or for the week ending that day, without posting it: signups, installs, Mac app first uses, workspaces routing, jobs routed by provider, unroutable jobs, machines and machine minutes, each against the period before. Days are US Eastern, the digest's own zone.",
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
}
