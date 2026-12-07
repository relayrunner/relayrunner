/**
 * The operator MCP server, at https://ops.relayrunner.dev/mcp: production health, workspaces,
 * users, routing and single-job traces for RelayRunner operators (tools.ts). It's a separate Worker
 * from the public server (apps/agents), so nothing operator-only ships there.
 *
 * Cloudflare Access in front of the hostname does the sign-in (MCP OAuth through Access). This
 * Worker checks the Access JWT itself, so a missing or misconfigured Access app fails closed, and
 * forwards it to relayrunner-api's /api/ops routes, which check it again and require the person to
 * be an operator on every call. Stateless and holds no secrets.
 */
import {
  createMcpHandler,
  isLegacyRequest,
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { ACCESS_JWT_HEADER, gateAdmin } from "@relayrunner/access";
import { AppError } from "@relayrunner/errors";
import { opsApi } from "./api.ts";
import type { Env } from "./env.ts";
import { registerTools } from "./tools.ts";

const MCP_PATH = "/mcp";
const VERSION = "0.1.0";

const INSTRUCTIONS =
  "Operator tools for RelayRunner production. Start with ops_status for overall health. find_workspace and find_user look up accounts, install_health lists broken integrations, routing_health shows routing across workspaces, job_trace follows one job from its pick to where it ran, and digest gives the operator digest for any day. Answers can hold people's emails and workspace names: keep them out of public issues, PRs and commits.";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== MCP_PATH) return errorResponse(new AppError("NOT_FOUND"));
    // Stateless: no sessions to resume or end, and no server-initiated stream.
    if (request.method !== "POST") {
      return errorResponse(new AppError("METHOD_NOT_ALLOWED"), { allow: "POST" });
    }
    const gate = await gateAdmin(request, env);
    if ("response" in gate) return gate.response;
    if (gate.identity.kind !== "user") {
      return errorResponse(
        new AppError("FORBIDDEN", { message: "Sign in to Cloudflare Access as a person." }),
      );
    }

    const api = opsApi(env, request.headers.get(ACCESS_JWT_HEADER)!);
    const createServer = () => {
      const server = new McpServer(
        { name: "relayrunner-ops", version: VERSION },
        { instructions: INSTRUCTIONS },
      );
      registerTools(server, api);
      return server;
    };
    // 2025-era clients: the stateless JSON transport, as apps/agents does.
    if (await isLegacyRequest(request)) {
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await createServer().connect(transport);
      return transport.handleRequest(request);
    }
    return createMcpHandler(createServer, { legacy: "reject" }).fetch(request);
  },
} satisfies ExportedHandler<Env>;

function errorResponse(error: AppError, headers?: HeadersInit) {
  return Response.json(error.toJSON(), { status: error.status, headers });
}
