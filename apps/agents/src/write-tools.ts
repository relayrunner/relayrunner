import type { McpServer } from "@modelcontextprotocol/server";
import { MACHINE_SHARING } from "@relayrunner/activity";
import { NOTIFICATION_TYPES } from "@relayrunner/email/catalog";
import { AppError } from "@relayrunner/errors";
import { AUTO_SIZE_MESSAGE, isAutoSize } from "@relayrunner/providers";
import {
  RETRY_RUNNERS,
  RUNNER_KEYS,
  type RetrySettings,
  runnerStepSchema,
  SPEND_LIMIT_PROVIDERS,
} from "@relayrunner/runner-order";
import { z } from "zod";
import {
  answer,
  cloudArg,
  findNamed,
  routerNameArg,
  repositoryArg,
  type ToolContext,
  workspaceArg,
} from "./context.ts";

// Tools that change a workspace's routing settings, each through the same API route the dashboard
// uses, so the API checks the person's role and logs the change in Activity with the agent's name.
// They work only where the person turned on Allow changes for this agent in Settings →
// Agents (apps/api/src/auth/agent-auth.ts); elsewhere the API answers AGENT_CHANGES_OFF. Each answers
// the new value and the one it replaced (`previous`), so a change can be undone. The server
// instructions have the agent confirm each change with the person in the chat, and CHANGES has the
// client ask before running the tool. The server doesn't ask itself (MCP elicitation): it can't
// tell whether anyone is there to answer, and in cloud or background sessions nobody is.

// Clients ask before running a tool that isn't read-only or is destructive.
const CHANGES = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

// "machine-connected: When you connect a new machine with the CLI. …", for get_notifications.
const EMAIL_LIST = Object.entries(NOTIFICATION_TYPES)
  .filter(([, email]) => !email.operator)
  .map(([type, email]) => `${type}: ${email.description}`)
  .join(" ");

const sizeArg = z.number().int().refine(isAutoSize, { message: AUTO_SIZE_MESSAGE });

const ALLOW_CHANGES =
  "Needs Allow changes for this agent in the workspace (see list_workspaces' canWrite), and works only where the person could make the change in the dashboard.";

export function registerWriteTools(server: McpServer, context: ToolContext) {
  const { request, workspaceId, workspacePath: route } = context;
  const put = <T>(
    workspace: string | undefined,
    path: string,
    body: unknown,
    query?: Record<string, string | undefined>,
  ) => request<T>(route(workspace, path), { method: "PUT", body, query });
  // The person's own emails, with no workspace header: they belong to the person.
  const notifications = async () => {
    const body = await request<{ notifications: Notification[] }>("/me/notifications");
    return {
      notifications: body.notifications.map(({ workspaces, ...setting }) => ({
        ...setting,
        ...(workspaces && {
          workspaces: workspaces.map(({ id, name, enabled }) => ({ id, name, enabled })),
        }),
      })),
    };
  };

  server.registerTool(
    "get_router_settings",
    {
      title: "Router settings",
      description:
        "The workspace's settings beside the runner order: the default size (vCPUs) for auto jobs, each auto job (a relay that lets RelayRunner pick its runner) with its own size, the provider it tries first (null is the default) and whether you may change it (canEdit), automatic retries of jobs a runner failed, whether AI features are on, whether the Router skips hosted runner types that stop picking up jobs (skipStalled), and what each provider's one-time limit has used since it was last reset, in dollars (totals: counts against a spendLimit with once), and the day of the month each provider's free minutes and monthly spendLimit reset on (resetDays, UTC; a provider left out resets on the 1st), with the day a connected Groundbox, Avrea, Depot or Ubicloud reports for its own month (reportedDays), which resetDays follows unless someone picked another.",
      inputSchema: z.object({ workspace: workspaceArg }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ workspace }) =>
      answer(async () => {
        const [auto, retries, ai, health, spend, reset] = await Promise.all([
          request<{ size: number; jobs: unknown[] }>(route(workspace, "auto-jobs")),
          request<RetrySettings>(route(workspace, "retry-settings")),
          request<{ offAt: string | null }>(route(workspace, "ai")),
          request<{ enabled: boolean }>(route(workspace, "provider-health")),
          request<{ totals: Record<string, number> }>(route(workspace, "spend-totals")),
          request<{ resetDays: Record<string, number>; reportedDays: Record<string, number> }>(
            route(workspace, "reset-days"),
          ),
        ]);
        return {
          defaultSize: auto.size,
          jobs: auto.jobs,
          retries,
          ai: { enabled: !ai.offAt },
          skipStalled: health.enabled,
          totals: spend.totals,
          resetDays: reset.resetDays,
          reportedDays: reset.reportedDays,
        };
      }),
  );

  server.registerTool(
    "set_runner_order",
    {
      title: "Set runner order",
      description: `Replaces the default router's order (defaultRouter in get_runner_order) with \`steps\`, top to bottom, or with \`router\` adds or replaces that router config's order, which relays ask for with \`router: <name>\`. To give one repository another order, save a router config and set \`router: <name>\` on its relays. \`repository\` only changes the router config that repository is already linked to (ownOrders in get_runner_order), for every repository on it, and fails for any other. Read it first with get_runner_order (with the same \`repository\` or \`router\`) and pass its \`version\`, or 'new' for a router config that doesn't exist yet: if someone changed it since, this fails and you read it again. A provider left out never gets jobs. Answers the new order, its version and the previous order. Owners and admins. ${ALLOW_CHANGES}`,
      inputSchema: z.object({
        workspace: workspaceArg,
        repository: repositoryArg,
        router: routerNameArg,
        version: z
          .string()
          .describe("The version get_runner_order answered, or 'new' for a new router config."),
        steps: z
          .array(runnerStepSchema)
          .min(1)
          .describe(
            "A provider may come back with different caps, such as 'blacksmith' with a limit (percent of its included or free minutes, or minutes for a number of them, which never goes past them), then 'github', then 'blacksmith' without one. A limit with strict: true also passes jobs on while its usage was never read or was last read over 6 hours ago; without it, unknown usage lets jobs through. 'machine' (self-hosted) takes personal and shared runners together, or runners: 'personal' (machines connected with the Mac app or CLI that take only their owner's jobs) or 'shared' (every other machine, including runners added from GitHub) narrows it to one kind; each kind comes once, so personal and shared can be separate steps or one is left out. spendLimit (whole dollars a month, from the provider's reset day: the one it reports or set_provider_reset_day sets, else the 1st) only for 'github' and hosted providers with list prices, where a provider's free minutes count at list price unless pastFree: true (only for providers with monthly free minutes; Groundbox's and Avrea's come off only while connected; 'github' always counts what it bills past the included minutes). Keep pastFree as it is on a limit you aren't changing, since adding it lets the step spend more; with once: true it's a one-time limit instead, such as for a provider's sign-up credit: spend, free minutes included, counts from its last reset (reset_provider_spend) and never starts over by itself. maxWait (minutes, 1 to 60) on 'github' or a hosted provider sends new jobs to the next step while 3 or more of the GitHub account's jobs have waited longer than that there; when no later step can take a job, it goes there anyway, and jobs already waiting stay. Use under 10 on hosted providers other than 'github', where the Router moves a waiting job after 10 minutes anyway. It's off unless set, so ask before adding one. maxRunning ({ vcpus: 32 } or { jobs: 20 }, one of the two) on 'github' or a hosted provider sends a new job to the next step when the account's unfinished jobs there leave no room for it. It's off unless set, because RelayRunner usually can't tell what a plan allows and a number that's too low sends jobs on while there's still room. Suggest it when jobs keep waiting on a provider and a later step could take them: set it to the provider plan's own limit, and ask the person for that number instead of guessing. A job no later step can take goes there anyway. skipped: true turns a step off for now: it keeps its place and limits, and gets no jobs until it's left out again. At least one step must be on.",
          ),
      }),
      annotations: CHANGES,
    },
    ({ workspace, repository, router, version, steps }) =>
      answer(async () => {
        return put(workspace, "runner-order", { steps, version }, { repo: repository, router });
      }),
  );

  server.registerTool(
    "remove_router_config",
    {
      title: "Remove a router config",
      description: `Removes one of the workspace's router configs. Relays that ask for it with \`router: <name>\` fail from then on, until it's added again (set_runner_order with \`router\`). Refused for the default router and the one the workspace started with (defaultRouter and firstRouter in get_runner_order), and while repositories are linked to it (ownOrders). Read it first with get_runner_order and tell the person. Owners and admins. Answers the order that went. ${ALLOW_CHANGES}`,
      inputSchema: z.object({
        workspace: workspaceArg,
        router: z.string().describe("The router config's name, such as 'lite'."),
      }),
      annotations: CHANGES,
    },
    ({ workspace, router }) =>
      answer(async () => {
        return request(route(workspace, "runner-order"), { method: "DELETE", query: { router } });
      }),
  );

  server.registerTool(
    "reset_provider_spend",
    {
      title: "Reset a one-time limit",
      description: `Starts a hosted provider's one-time limit (a spendLimit with once) over at $0: what the workspace's GitHub account has spent there so far stops counting, so a step that reached its limit takes jobs again. For a new sign-up credit from the provider, or after topping one up. Owners and admins. Answers what had been spent (previousUsd); it can't be undone. ${ALLOW_CHANGES}`,
      inputSchema: z.object({
        workspace: workspaceArg,
        provider: z
          .enum(SPEND_LIMIT_PROVIDERS)
          .describe("The provider's id, as in the runner order."),
      }),
      annotations: CHANGES,
    },
    ({ workspace, provider }) =>
      answer(async () => {
        return request(route(workspace, `spend-totals/${provider}/reset`), { method: "POST" });
      }),
  );

  server.registerTool(
    "set_provider_reset_day",
    {
      title: "Set a provider's reset day",
      description: `Sets the day of the month (UTC) a hosted provider's month starts over in RelayRunner, for a provider whose billing period doesn't start on the 1st: its monthly spendLimit and the free minutes RelayRunner counts for it reset on that day, in every order and report. A month without that day resets on its last. 1 goes back to the calendar month. A connected Groundbox, Avrea, Depot or Ubicloud reports its own day (reportedDays in get_router_settings), which the spendLimit already follows, so set one there only when the person wants a different day; setting the reported day goes back to following it. Spend since the new day started is counted again at once, so a step can start or stop taking jobs. Groundbox's, Avrea's and a connected Jog's free minutes already follow the dates those providers use, so there it only moves the spendLimit. Not for 'github', which reports its own billing. Ask the person for the day, or have them check the provider's billing page. Owners and admins. Answers the day, the previous one and when it resets next (resetsAt). ${ALLOW_CHANGES}`,
      inputSchema: z.object({
        workspace: workspaceArg,
        provider: z
          .enum(SPEND_LIMIT_PROVIDERS)
          .describe("The provider's id, as in the runner order."),
        day: z.number().int().min(1).max(31).describe("The day of the month, 1 to 31."),
      }),
      annotations: CHANGES,
    },
    ({ workspace, provider, day }) =>
      answer(async () => {
        return put(workspace, `reset-days/${provider}`, { day });
      }),
  );

  server.registerTool(
    "disconnect_provider",
    {
      title: "Disconnect a provider",
      description: `Disconnects a runner cloud the workspace no longer uses: its steps leave the workspace's runner order and every router config, auto jobs set to try it first go back to the order as it is, and the token or sign-in kept for it is deleted. Past jobs, reports and synced usage stay. Jobs whose relay names its labels stop going there (pinnedJobs; with only: true the job can't route until its relay changes). Its GitHub App stays installed until someone uninstalls it on GitHub, so jobs that name its labels in runs-on directly still run there. Refused (PROVIDER_LAST_STEP) while it's the only step turned on in an order. Call with preview: true first to see what would change, and tell the person. Owners and admins. A token has to be connected again in the dashboard to undo. ${ALLOW_CHANGES}`,
      inputSchema: z.object({
        workspace: workspaceArg,
        provider: cloudArg.describe(
          "The provider's id, as in the runner order. Not 'machine' or 'github'.",
        ),
        preview: z
          .boolean()
          .optional()
          .describe("true answers what would change and changes nothing."),
      }),
      annotations: CHANGES,
    },
    ({ workspace, provider, preview }) =>
      answer(async () => {
        const path = route(workspace, `providers/${provider}/disconnect`);
        return preview ? request(path) : request(path, { method: "POST" });
      }),
  );

  server.registerTool(
    "use_workspace_order",
    {
      title: "Use the workspace order",
      description: `Takes a repository off the router config it's linked to: its jobs walk the default router's order again, unless their relay names a router config. It can't be linked again, so tell the person first. Answers the order it walks now and the one it had. Owners, admins and anyone who can push to the repository. ${ALLOW_CHANGES}`,
      inputSchema: z.object({
        workspace: workspaceArg,
        repository: z.string().describe("The repository, as owner/name."),
      }),
      annotations: CHANGES,
    },
    ({ workspace, repository }) =>
      answer(async () => {
        return request(route(workspace, "runner-order"), {
          method: "DELETE",
          query: { repo: repository },
        });
      }),
  );

  server.registerTool(
    "set_default_size",
    {
      title: "Set default size",
      description: `Sets the size, in vCPUs, that auto jobs run at unless they have their own (set_job_size). ${ALLOW_CHANGES}`,
      inputSchema: z.object({ workspace: workspaceArg, size: sizeArg.describe("vCPUs.") }),
      annotations: CHANGES,
    },
    ({ workspace, size }) =>
      answer(async () => {
        return put(workspace, "auto-size", { size });
      }),
  );

  server.registerTool(
    "set_job_size",
    {
      title: "Set job size",
      description: `Sets one auto job's size and the provider it tries first, by its id from get_router_settings. Leave one out to keep it; null puts it back on the default. Works for owners and admins, and for anyone who can push to the job's repo. ${ALLOW_CHANGES}`,
      inputSchema: z.object({
        workspace: workspaceArg,
        job: z.number().int().describe("The auto job's id."),
        size: sizeArg.nullable().optional().describe("vCPUs, or null for the default size."),
        first: z
          .enum(RUNNER_KEYS)
          .nullable()
          .optional()
          .describe("The provider to try first, or null to follow the runner order."),
      }),
      annotations: CHANGES,
    },
    // The API keeps what's left out.
    ({ workspace, job, size, first }) =>
      answer(async () => {
        return put(workspace, `auto-jobs/${job}`, { size, first });
      }),
  );

  server.registerTool(
    "set_retries",
    {
      title: "Set automatic retries",
      description: `Turns automatic retries on or off: a job is re-run once its run finishes when its runner failed it, such as a machine going offline mid-job, but not when the job's own steps failed. Leave runner or max out to keep them. ${ALLOW_CHANGES}`,
      inputSchema: z.object({
        workspace: workspaceArg,
        enabled: z.boolean(),
        runner: z
          .enum(RETRY_RUNNERS)
          .optional()
          .describe("Where the retry goes: any runner, the same one, or another one."),
        max: z.number().int().min(1).max(2).optional().describe("Retries per run, 1 or 2."),
      }),
      annotations: CHANGES,
    },
    ({ workspace, ...settings }) =>
      answer(async () => {
        return put(workspace, "retry-settings", settings);
      }),
  );

  server.registerTool(
    "set_ai",
    {
      title: "Turn AI on or off",
      description: `Turns the workspace's AI labels on or off (job types, failure causes, smart retries). Turning them off hides saved labels but keeps them. ${ALLOW_CHANGES}`,
      inputSchema: z.object({ workspace: workspaceArg, enabled: z.boolean() }),
      annotations: CHANGES,
    },
    ({ workspace, enabled }) =>
      answer(async () => {
        return put(workspace, "ai", { enabled });
      }),
  );

  server.registerTool(
    "set_skip_stalled",
    {
      title: "Skip stalled runners",
      description: `Turns on or off whether the Router skips a hosted runner type (a provider's size and OS) that stops picking up jobs, moving its jobs down the runner order until one job gets through again. On by default. ${ALLOW_CHANGES}`,
      inputSchema: z.object({ workspace: workspaceArg, enabled: z.boolean() }),
      annotations: CHANGES,
    },
    ({ workspace, enabled }) =>
      answer(async () => {
        return put(workspace, "provider-health", { enabled });
      }),
  );

  // Pausing is global: every workspace stops routing to the machine. Only its owner may pause a
  // connected machine; owners and admins may pause a runner added from GitHub.
  const runnerArg = z.object({
    workspace: workspaceArg,
    runner: z.string().describe("The runner's id or name, from list_runners."),
  });
  // The runner a call names, from the workspace's runners.
  const findRunner = async (id: string, runner: string) => {
    const { machines } = await request<{ machines: { id: string; name: string }[] }>("/machines", {
      workspaceId: id,
    });
    return findNamed(machines, runner, { noun: "runner", listTool: "list_runners" });
  };
  const setPaused =
    (action: "pause" | "resume") =>
    ({ workspace, runner }: z.infer<typeof runnerArg>) =>
      answer(async () => {
        const id = workspaceId(workspace);
        const named = await findRunner(id, runner);
        const { machine } = await request<{ machine: Record<string, unknown> }>(
          `/machines/${encodeURIComponent(named.id)}/${action}`,
          { workspaceId: id, body: {} },
        );
        return { runner: { id: machine.id, name: machine.name, paused: machine.paused } };
      });

  server.registerTool(
    "pause_runner",
    {
      title: "Pause runner",
      description: `Pauses a runner: it stays connected, but no job routes to it, in any workspace, until it's resumed. A job it's running carries on. Only its owner can pause a connected machine; owners and admins can pause a runner added from GitHub. ${ALLOW_CHANGES}`,
      inputSchema: runnerArg,
      annotations: CHANGES,
    },
    setPaused("pause"),
  );

  server.registerTool(
    "resume_runner",
    {
      title: "Resume runner",
      description: `Resumes a paused runner, so jobs route to it again. ${ALLOW_CHANGES}`,
      inputSchema: runnerArg,
      annotations: CHANGES,
    },
    setPaused("resume"),
  );

  server.registerTool(
    "set_runner_sharing",
    {
      title: "Set whose jobs a runner takes",
      description: `Sets whose jobs a machine connected with the Mac app or CLI takes, in every workspace it's in: only_me (a personal runner: only jobs of runs its owner started) or anyone (shared: any job from the workspace's private repos). Only the machine's owner. Answers the runner with its new sharing; list_runners has the current one. ${ALLOW_CHANGES}`,
      inputSchema: runnerArg.extend({ sharing: z.enum(MACHINE_SHARING) }),
      annotations: CHANGES,
    },
    ({ workspace, runner, sharing }) =>
      answer(async () => {
        const id = workspaceId(workspace);
        const named = await findRunner(id, runner);
        const { machine } = await request<{ machine: Record<string, unknown> }>(
          `/machines/${encodeURIComponent(named.id)}/sharing`,
          { workspaceId: id, method: "PUT", body: { sharing } },
        );
        return { runner: { id: machine.id, name: machine.name, sharing: machine.sharing } };
      }),
  );

  server.registerTool(
    "get_notifications",
    {
      title: "Your emails",
      description: `The emails RelayRunner sends you, the person this connection acts for, and whether each is on. ${EMAIL_LIST} Emails about a workspace list each of this connection's workspaces you own or admin, with whether it's on there. Operators also see their alert types.`,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    () => answer(() => notifications()),
  );

  server.registerTool(
    "set_notification",
    {
      title: "Turn an email on or off",
      description: `Turns one of your own emails on or off, by its type from get_notifications. An email about a workspace changes for one workspace at a time (\`workspace\`, one you own or admin); others are yours alone and take no workspace. Answers the new choice and the previous one. Changes only your own emails, never anyone else's. Needs Allow changes for this agent in that workspace, or in any of its workspaces for an email about none (see list_workspaces' canWrite).`,
      inputSchema: z.object({
        workspace: workspaceArg,
        type: z.string().describe("The email's type, such as weekly-digest."),
        enabled: z.boolean(),
      }),
      annotations: CHANGES,
    },
    ({ workspace, type, enabled }) =>
      answer(async () => {
        const setting = (await notifications()).notifications.find((n) => n.type === type);
        if (!setting) {
          throw new AppError("NOT_FOUND", {
            message: `No email "${type}". See get_notifications.`,
          });
        }
        // An email about a workspace changes for the one the call names; any other is the person's.
        const id = setting.workspaces && workspaceId(workspace);
        const here = id ? setting.workspaces?.find((w) => w.id === id) : undefined;
        if (id && !here) {
          throw new AppError("NOT_FOUND", {
            message: `You get ${type} emails only for workspaces you own or admin.`,
          });
        }
        await request(`/me/notifications/${encodeURIComponent(type)}`, {
          method: "PUT",
          body: { enabled, workspaceId: id },
        });
        return {
          type,
          ...(here && { workspace: here.name }),
          enabled,
          previous: (here ?? setting).enabled,
        };
      }),
  );
}

/** One email the person can choose (GET /api/me/notifications), minus the dashboard's slug. */
interface Notification {
  type: string;
  enabled: boolean;
  workspaces?: { id: string; name: string; enabled: boolean }[];
}
