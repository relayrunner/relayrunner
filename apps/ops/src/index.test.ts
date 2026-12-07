import { AppError } from "@relayrunner/errors";
import { describe, expect, test } from "vitest";
import { accessEnv, accessJwt } from "../../api/src/testing-access.ts";
import type { Env } from "./env.ts";
import worker from "./index.ts";

const URL_ = "https://ops.relayrunner.dev/mcp";

// relayrunner-api as the ops Worker sees it: canned answers by path, recording what was asked and
// with which JWT.
function fakeEnv(answers: Record<string, unknown> = {}, configured = true) {
  const asked: { path: string; jwt: string | null }[] = [];
  const env = {
    ...accessEnv,
    ...(configured ? {} : { ACCESS_AUD: "" }),
    API: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        asked.push({
          path: url.pathname + url.search,
          jwt: new Headers(init?.headers).get("Cf-Access-Jwt-Assertion"),
        });
        const found = answers[url.pathname];
        return found === undefined
          ? Response.json(new AppError("FORBIDDEN"), { status: 403 })
          : Response.json(found);
      },
    },
  } as unknown as Env;
  return { env, asked };
}

async function rpc(env: Env, body: unknown, jwt: string | null) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  if (jwt) headers["Cf-Access-Jwt-Assertion"] = jwt;
  return worker.fetch(
    new Request(URL_, { method: "POST", headers, body: JSON.stringify(body) }),
    env,
  );
}

const call = (name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});

type ToolResult = { result: { content: { text: string }[]; isError?: boolean } };

describe("ops MCP server", () => {
  test("needs a person's Access JWT", async () => {
    const { env, asked } = fakeEnv();
    expect((await rpc(env, call("ops_status"), null)).status).toBe(403);
    expect((await rpc(env, call("ops_status"), await accessJwt())).status).toBe(403);
    expect((await rpc(fakeEnv({}, false).env, call("ops_status"), null)).status).toBe(404);
    expect(asked).toEqual([]);
  });

  test("lists its tools", async () => {
    const { env } = fakeEnv();
    const response = await rpc(
      env,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      await accessJwt({ email: "op@example.com" }),
    );
    const { result } = (await response.json()) as { result: { tools: { name: string }[] } };
    expect(result.tools.map((tool) => tool.name)).toEqual([
      "ops_status",
      "find_workspace",
      "find_user",
      "install_health",
      "routing_health",
      "job_trace",
      "digest",
    ]);
  });

  test("forwards the JWT to the API and answers its JSON", async () => {
    const { env, asked } = fakeEnv({ "/api/ops/workspaces": { workspaces: [{ id: "w1" }] } });
    const jwt = await accessJwt({ email: "op@example.com" });
    const response = await rpc(env, call("find_workspace", { query: "acme" }), jwt);
    const { result } = (await response.json()) as ToolResult;
    expect(JSON.parse(result.content[0]!.text)).toEqual({ workspaces: [{ id: "w1" }] });
    expect(asked).toEqual([{ path: "/api/ops/workspaces?q=acme", jwt }]);
  });

  test("answers API refusals and bad arguments as tool errors", async () => {
    const { env, asked } = fakeEnv();
    const jwt = await accessJwt({ email: "op@example.com" });
    const refused = (await (await rpc(env, call("ops_status"), jwt)).json()) as ToolResult;
    expect(refused.result.isError).toBe(true);
    const both = (await (
      await rpc(env, call("job_trace", { job_id: 1, run_id: 2 }), jwt)
    ).json()) as ToolResult;
    expect(both.result).toMatchObject({ isError: true });
    expect(asked.map((a) => a.path)).toEqual(["/api/ops/status"]);
  });
});
