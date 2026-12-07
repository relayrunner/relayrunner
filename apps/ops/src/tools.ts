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
}
