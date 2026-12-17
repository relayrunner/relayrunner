import {
  CLIENT_CAPABILITIES_META_KEY,
  type ClientCapabilities,
  inputRequired,
  inputResponse,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { ProviderSetup, ProviderSetupStatus } from "@relayrunner/api-types";
import { AppError } from "@relayrunner/errors";
import { RUNNER_KEYS } from "@relayrunner/runner-order";
import { z } from "zod";
import { answer, type ToolContext, workspaceArg } from "./context.ts";

// Setting up a runner cloud: its GitHub App, the account RelayRunner reads its billing and limits
// through, and a step in the runner order. An agent adds the step itself (set_runner_order); the
// app and the account need the person in a browser, and the account's token must never pass through
// the chat. So connect_provider hands the person the provider's page in the dashboard, where they
// sign in as themselves and finish there. Clients that can show a link to open (MCP URL-mode
// elicitation, 2026-07-28 revision) show it; every other client, and sessions where nobody sees
// prompts, gets the link in the answer to pass on. Either way the agent checks get_provider_setup
// after the person says they're done.

const CLOUD_KEYS = z.enum(RUNNER_KEYS).exclude(["machine", "github"]);

const SETUP_FIELDS =
  "app (its GitHub App: installed, false, or null when GitHub can't say, as for a personal account), account (connected, rejected when the provider stopped accepting the token, or none), steps (its places in the workspace's runner order), repoOrders (repositories whose own order has it), todo (what's left: install_app, connect_account, add_step) and url (the dashboard page where the person installs the app and links the account).";

const LINK_ONLY =
  "Give the person the url: they open it, sign in, install the app or link the account there, and tell you when they're done. Then call get_provider_setup to check.";

/** Whether the client can show the person a link to open (URL-mode elicitation). */
function canOpenLinks(ctx: ServerContext) {
  // The SDK types the envelope as {}, though it carries these keys.
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const declared = envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  return !!declared?.elicitation?.url;
}

export function registerSetupTools(server: McpServer, context: ToolContext) {
  const { request, workspacePath: route } = context;
  const read = (workspace: string | undefined, provider?: string) =>
    request<ProviderSetup>(route(workspace, "provider-setup"), { query: { provider } });

  server.registerTool(
    "get_provider_setup",
    {
      title: "Provider setup",
      description: `How far the workspace has set up each runner cloud (hosted runner providers and sandbox providers such as Modal): with no provider, every one with any part set up; with provider, that one. Each answers ${SETUP_FIELDS} add_step you can do with set_runner_order; the others need the person (connect_provider).`,
      inputSchema: z.object({
        workspace: workspaceArg,
        provider: CLOUD_KEYS.optional().describe("One provider's id, such as depot."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ workspace, provider }) => answer(() => read(workspace, provider)),
  );

  server.registerTool(
    "connect_provider",
    {
      title: "Connect a provider",
      description: `Sends the person to the dashboard to install a runner cloud's GitHub App or link its account (a token they paste, or the provider's own sign-in), which only they can do: you never see the token. Where your client can show a link to open, it asks the person to open it; otherwise, or with link_only, it answers the link for you to pass on. Pass link_only: true when nobody sees your client's prompts, such as in a cloud or background session. Answers the provider's setup as get_provider_setup does, and what to do next. Adding it to the runner order is yours to do with set_runner_order; the dashboard page needs an owner or admin for the account.`,
      inputSchema: z.object({
        workspace: workspaceArg,
        provider: CLOUD_KEYS.describe("The provider's id, such as depot."),
        link_only: z
          .boolean()
          .optional()
          .describe("true answers the link without asking your client to show it."),
      }),
      // It changes nothing itself: the person makes the change in the dashboard.
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    ({ workspace, provider, link_only }, ctx) =>
      answer(async () => {
        const status = await one(read(workspace, provider));
        if (!status.todo.some((step) => step !== "add_step")) {
          return {
            ...status,
            next: status.todo.length
              ? "Nothing to do in the dashboard. Add it to the runner order with set_runner_order."
              : "It's set up.",
          };
        }
        if (link_only || !canOpenLinks(ctx)) return { ...status, next: LINK_ONLY };
        const reply = inputResponse(ctx.mcpReq.inputResponses, "connect");
        if (reply.kind === "missing") {
          return inputRequired({
            inputRequests: {
              connect: inputRequired.elicitUrl({
                message: `Open RelayRunner to finish setting up ${status.name}: ${steps(status)}.`,
                url: status.url,
              }),
            },
          });
        }
        // The page may be done already; read it again.
        const now = await one(read(workspace, provider));
        if (reply.kind === "elicit" && reply.action === "accept") {
          return {
            ...now,
            next: "The person is opening the page. When they say they're done, call get_provider_setup to check.",
          };
        }
        return { ...now, next: `The person didn't open the page. ${LINK_ONLY}` };
      }),
  );
}

async function one(setup: Promise<ProviderSetup>): Promise<ProviderSetupStatus> {
  const [status] = (await setup).providers;
  if (!status) throw new AppError("PROVIDER_UNKNOWN");
  return status;
}

/** "install its GitHub App and link its account", for the person's prompt. */
function steps({ todo }: ProviderSetupStatus) {
  const parts = [
    todo.includes("install_app") && "install its GitHub App",
    todo.includes("connect_account") && "link its account",
  ].filter(Boolean);
  return parts.join(" and ");
}
