/**
 * The operator MCP server, at https://agents.relayrunner.dev/ops: production health, workspaces,
 * users, routing and single-job traces for RelayRunner operators (tools.ts). It shares a host with
 * the public server (apps/agents, /mcp) but is its own Worker on zone routes, so nothing
 * operator-only ships in the public one.
 *
 * Operators sign in with the same OAuth as the public server, for this server's own resource
 * (MCP_URL). Only operators get such a token, and relayrunner-api's /api/ops routes check the
 * token and the operator role again on every call (apps/api/src/middleware/ops.ts). This Worker
 * holds no state and no secrets.
 */
import {
  createMcpHandler,
  isLegacyRequest,
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { AppError } from "@relayrunner/errors";
import { opsApi } from "./api.ts";
import type { Env } from "./env.ts";
import { registerEvents } from "./events.ts";
import { registerTools } from "./tools.ts";

const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
const VERSION = "0.1.0";

const INSTRUCTIONS =
  "Operator tools for RelayRunner production. Start with ops_status for overall health. find_workspace and find_user look up accounts, install_health lists broken integrations, routing_health shows routing across workspaces, job_trace follows one run from its pick to where it ran, digest gives the operator digest for any day, and dead_letters lists failed webhooks. The tools that change something (replay_dead_letter, discard_dead_letter, rerun_install_task, set_operator, pause_routing, set_usage_limits, set_plan, check_price_file, reseal_secrets) take two calls: the first only previews and returns a confirm token; show the person the preview and pass the token only once they agree. Applied changes are listed by audit_log. Answers hold people's emails and workspace names: keep them out of public issues, PRs and commits.";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const mcpPath = new URL(env.MCP_URL).pathname;
    // This server's URL on the host the client used (agents.relayrunner.dev, or the old .app host):
    // clients expect the metadata to name the URL they connected to, and the API accepts tokens
    // for either.
    const resource = new URL(mcpPath, url).href;
    // The zone routes also match paths that only start with these (/opsfoo).
    if (url.pathname === `${RESOURCE_METADATA_PATH}${mcpPath}`)
      return resourceMetadata(resource, env);
    if (url.pathname !== mcpPath) return errorResponse(new AppError("NOT_FOUND"));
    // Stateless: no sessions to resume or end, and no server-initiated stream.
    if (request.method !== "POST") {
      return errorResponse(new AppError("METHOD_NOT_ALLOWED"), { allow: "POST" });
    }
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!token) return unauthorized(resource);
    const api = opsApi(env, token);
    // Checks the token and the role before the MCP request runs, so a client with a bad or
    // expired token is sent to sign in again instead of getting tool errors.
    let operator: { userId: string };
    try {
      operator = await api("/me");
    } catch (error) {
      if (error instanceof AppError && error.status === 401) return unauthorized(resource, true);
      if (error instanceof AppError) return errorResponse(error);
      throw error;
    }
    const { success } = await env.LIMITER.limit({ key: operator.userId });
    if (!success) return jsonRpcError(429, "Rate limited. Try again in a minute.");

    const createServer = () => {
      const server = new McpServer(
        { name: "relayrunner-ops", version: VERSION },
        { instructions: INSTRUCTIONS },
      );
      registerTools(server, api);
      registerEvents(server, api);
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

// RFC 9728: where MCP clients learn which authorization server to sign in with.
function resourceMetadata(resource: string, env: Env) {
  return Response.json(
    {
      resource,
      authorization_servers: [env.AUTH_ISSUER],
      bearer_methods_supported: ["header"],
      resource_name: "RelayRunner ops (operators only)",
    },
    { headers: { "cache-control": "public, max-age=3600" } },
  );
}

// A 401 that points MCP clients at the resource metadata, so they start (or redo) sign-in.
function unauthorized(resource: string, invalid = false) {
  const metadata = new URL(`${RESOURCE_METADATA_PATH}${new URL(resource).pathname}`, resource);
  const challenge = [
    `Bearer resource_metadata="${metadata}"`,
    ...(invalid ? ['error="invalid_token"'] : []),
  ].join(", ");
  return jsonRpcError(401, "Sign in to RelayRunner as an operator to use this server.", {
    "www-authenticate": challenge,
  });
}

function jsonRpcError(status: number, message: string, headers: HeadersInit = {}) {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message }, id: null },
    { status, headers },
  );
}

function errorResponse(error: AppError, headers?: HeadersInit) {
  return Response.json(error.toJSON(), { status: error.status, headers });
}
