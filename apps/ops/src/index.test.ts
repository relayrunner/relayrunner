import { AppError } from "@relayrunner/errors";
import { describe, expect, test } from "vitest";
import type { Env } from "./env.ts";
import worker from "./index.ts";

const MCP_URL = "https://agents.relayrunner.dev/ops";

// relayrunner-api as the ops Worker sees it: /api/ops/me for the token "good", canned answers by
// path, and every path asked with the token it carried.
function fakeEnv(answers: Record<string, unknown> = {}, { limited = false } = {}) {
  const asked: string[] = [];
  const bodies: unknown[] = [];
  const env = {
    MCP_URL,
    AUTH_ISSUER: "https://app.relayrunner.dev/api/auth",
    LIMITER: { limit: async () => ({ success: !limited }) },
    API: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        asked.push(url.pathname + url.search);
        if (init?.body) bodies.push(JSON.parse(String(init.body)));
        const auth = new Headers(init?.headers).get("authorization");
        if (auth === "Bearer member")
          return Response.json(new AppError("FORBIDDEN"), { status: 403 });
        if (auth !== "Bearer good") {
          return Response.json(new AppError("INVALID_TOKEN"), { status: 401 });
        }
        if (url.pathname === "/api/ops/me") return Response.json({ userId: "u1" });
        const found = answers[url.pathname];
        if (found === undefined)
          return Response.json(new AppError("INVALID_REQUEST"), { status: 400 });
        if (found instanceof AppError) return Response.json(found, { status: found.status });
        return Response.json(found);
      },
    },
  } as unknown as Env;
  return { env, asked, bodies };
}

function rpc(env: Env, body: unknown, token: string | null = "good") {
  return worker.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    }),
    env,
  );
}

const call = (name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});

async function toolResult(response: Response) {
  const { result } = (await response.json()) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  return result;
}

describe("ops MCP server", () => {
  test("sends clients without a valid token to sign in, and refuses non-operators", async () => {
    const { env } = fakeEnv();
    for (const token of [null, "expired"]) {
      const response = await rpc(env, call("ops_status"), token);
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain(
        'resource_metadata="https://agents.relayrunner.dev/.well-known/oauth-protected-resource/ops"',
      );
    }
    expect((await rpc(env, call("ops_status"), "member")).status).toBe(403);
    expect((await rpc(fakeEnv({}, { limited: true }).env, call("ops_status"))).status).toBe(429);
  });

  test("names its own resource and the dashboard's auth server", async () => {
    const { env } = fakeEnv();
    const response = await worker.fetch(
      new Request("https://agents.relayrunner.dev/.well-known/oauth-protected-resource/ops"),
      env,
    );
    expect(await response.json()).toMatchObject({
      resource: MCP_URL,
      authorization_servers: ["https://app.relayrunner.dev/api/auth"],
    });
    const other = await worker.fetch(new Request("https://agents.relayrunner.dev/opsfoo"), env);
    expect(other.status).toBe(404);
  });

  test("names the old host's URL when asked there", async () => {
    const { env } = fakeEnv();
    const metadata = await worker.fetch(
      new Request("https://agents.relayrunner.app/.well-known/oauth-protected-resource/ops"),
      env,
    );
    expect(await metadata.json()).toMatchObject({ resource: "https://agents.relayrunner.app/ops" });
    const unsigned = await worker.fetch(
      new Request("https://agents.relayrunner.app/ops", { method: "POST" }),
      env,
    );
    expect(unsigned.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://agents.relayrunner.app/.well-known/oauth-protected-resource/ops"',
    );
  });

  test("lists its tools", async () => {
    const { env } = fakeEnv();
    const response = await rpc(env, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const { result } = (await response.json()) as { result: { tools: { name: string }[] } };
    expect(result.tools.map((tool) => tool.name)).toEqual([
      "ops_status",
      "list_problems",
      "stuck_jobs",
      "find_workspace",
      "find_user",
      "install_health",
      "routing_health",
      "job_trace",
      "digest",
      "dead_letters",
      "list_feedback",
      "list_flags",
      "audit_log",
      "replay_dead_letter",
      "discard_dead_letter",
      "rerun_install_task",
      "set_operator",
      "pause_routing",
      "set_usage_limits",
      "set_plan",
      "grant_credit",
      "check_price_file",
      "set_feedback_status",
      "email_feedback_sender",
      "set_flag",
      "reseal_secrets",
    ]);
  });

  test("forwards each call to the API and answers its JSON, or its error as a tool error", async () => {
    const { env, asked } = fakeEnv({ "/api/ops/workspaces": { workspaces: [{ id: "w1" }] } });
    const found = await toolResult(await rpc(env, call("find_workspace", { query: "acme" })));
    expect(JSON.parse(found.content[0]!.text)).toEqual({ workspaces: [{ id: "w1" }] });
    const refused = await toolResult(await rpc(env, call("job_trace", { job_id: 1, run_id: 2 })));
    expect(refused.isError).toBe(true);
    expect(asked).toEqual([
      "/api/ops/me",
      "/api/ops/workspaces?q=acme",
      "/api/ops/me",
      "/api/ops/trace?job=1&run=2",
    ]);
  });

  test("filters problems and stuck jobs, and refuses a code that can't be one", async () => {
    const { env, asked } = fakeEnv({ "/api/ops/problems": {}, "/api/ops/stuck-jobs": {} });
    await rpc(env, call("list_problems", { code: "RUNNER_OFFLINE", workspace_id: "w1" }));
    await rpc(env, call("stuck_jobs", { limit: 5 }));
    const refused = await toolResult(await rpc(env, call("list_problems", { code: "offline" })));
    expect(refused.isError).toBe(true);
    expect(asked.filter((path) => path !== "/api/ops/me")).toEqual([
      "/api/ops/problems?code=RUNNER_OFFLINE&limit=20&workspace=w1",
      "/api/ops/stuck-jobs?limit=5",
    ]);
  });

  test("sends a change's arguments and confirm token to the API's action route", async () => {
    const { env, bodies } = fakeEnv({
      "/api/ops/actions/pause_routing": { preview: "Pause routing", confirm: "t" },
    });
    const preview = await toolResult(
      await rpc(env, call("pause_routing", { workspace_id: "w1", paused: true })),
    );
    expect(JSON.parse(preview.content[0]!.text)).toEqual({
      preview: "Pause routing",
      confirm: "t",
    });
    await rpc(env, call("pause_routing", { workspace_id: "w1", paused: true, confirm: "t" }));
    expect(bodies).toEqual([
      { args: { paused: true, workspaceId: "w1" } },
      { args: { paused: true, workspaceId: "w1" }, confirm: "t" },
    ]);
  });
});

// A 2026-07-28 request: the protocol version in a header and in the request's _meta envelope.
function modern(
  env: Env,
  method: string,
  params: Record<string, unknown> = {},
  signal?: AbortSignal,
) {
  return worker.fetch(
    new Request(MCP_URL, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof params.name === "string" && { "mcp-name": params.name }),
        authorization: "Bearer good",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {
              extensions: { "io.modelcontextprotocol/events": {} },
            },
          },
        },
      }),
    }),
    env,
  );
}

describe("feedback events", () => {
  const event = (id: string, cursor: string) => ({
    cursor,
    id,
    at: "2026-12-11T15:00:00.000Z",
    source: "agent",
    category: "bug",
    summary: `summary ${id}`,
  });

  test("advertises the events extension and the feedback event", async () => {
    const { env } = fakeEnv();
    const discover = await modern(env, "server/discover");
    const text = await discover.text();
    expect(text).toContain('"io.modelcontextprotocol/events":{}');
    const listed = await modern(env, "events/list");
    expect(await listed.text()).toContain('"name":"feedback.received"');
  });

  test("polls new feedback after the cursor", async () => {
    const { env, asked } = fakeEnv({
      "/api/ops/feedback/events": {
        events: [event("f1", "c1")],
        cursor: "c1",
        truncated: false,
        hasMore: false,
      },
    });
    const response = await modern(env, "events/poll", {
      name: "feedback.received",
      arguments: { source: "agent" },
      cursor: "c0",
    });
    const text = await response.text();
    expect(text).toContain('"eventId":"f1"');
    expect(text).toContain('"cursor":"c1"');
    expect(text).toContain('"nextPollMs":60000');
    expect(asked.at(-1)).toBe("/api/ops/feedback/events?after=c0&source=agent&limit=50");

    const unknown = await modern(env, "events/poll", { name: "nope" });
    expect(await unknown.text()).toContain("-32023");
  });

  test("pushes feedback on a stream until the client hangs up", async () => {
    const { env } = fakeEnv({
      "/api/ops/feedback/events": {
        events: [event("f1", "c1")],
        cursor: "c1",
        truncated: false,
        hasMore: false,
      },
    });
    const abort = new AbortController();
    const response = await modern(
      env,
      "events/stream",
      { name: "feedback.received", cursor: "c0" },
      abort.signal,
    );
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    let text = "";
    while (!text.includes("notifications/events/event")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    abort.abort();
    await reader.cancel();
    expect(text).toContain("notifications/events/active");
    expect(text).toContain('"io.modelcontextprotocol/subscriptionId":7');
    expect(text).toContain('"eventId":"f1"');
  });

  const delivery = { mode: "webhook", url: "https://hooks.example.com/x", secret: "whsec_abc" };

  test("subscribes and unsubscribes a webhook through the API", async () => {
    const granted = { id: "sub_1", refreshBefore: "2026-12-11T16:00:00.000Z", cursor: "c1" };
    const { env, asked, bodies } = fakeEnv({
      "/api/ops/events/subscribe": granted,
      "/api/ops/events/unsubscribe": {},
    });
    const subscribed = await modern(env, "events/subscribe", {
      name: "feedback.received",
      delivery,
      ttlMs: 60_000,
    });
    expect(await subscribed.text()).toContain('"id":"sub_1"');
    expect(bodies.at(-1)).toEqual({
      name: "feedback.received",
      arguments: {},
      url: delivery.url,
      secret: delivery.secret,
      cursor: null,
      ttlMs: 60_000,
    });
    const gone = await modern(env, "events/unsubscribe", {
      name: "feedback.received",
      delivery: { url: delivery.url },
    });
    expect(gone.status).toBe(200);
    expect(asked.at(-1)).toBe("/api/ops/events/unsubscribe");
  });

  test("answers webhook failures with the extension's error codes", async () => {
    const unreachable = fakeEnv({
      "/api/ops/events/subscribe": new AppError("EVENT_WEBHOOK_UNREACHABLE", {
        details: { reason: "challenge_failed" },
      }),
    });
    const text = await (
      await modern(unreachable.env, "events/subscribe", { name: "feedback.received", delivery })
    ).text();
    expect(text).toContain("-32027");
    expect(text).toContain('"reason":"challenge_failed"');
    const full = fakeEnv({
      "/api/ops/events/subscribe": new AppError("EVENT_SUBSCRIPTION_LIMIT"),
    });
    expect(
      await (
        await modern(full.env, "events/subscribe", { name: "feedback.received", delivery })
      ).text(),
    ).toContain("-32025");
  });
});
