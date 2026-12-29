import { writeGrant } from "./grant-credit.ts";
import { writeCredit } from "../balance.ts";
import { recordEvent } from "../ingest/activity-log.ts";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  collectOperatorPings,
  handleOperatorPingBatch,
  loadExclusions,
  operatorReasons,
  PING_WINDOW_MS,
  pingKey,
  renderOperatorPing,
  sendOperatorPings,
} from "./operator-pings.ts";
import { FIRST_FRESH_MS, type OperatorPingMessage } from "./ping-queue.ts";
import { parseGithubIds } from "./test-accounts.ts";
import * as testing from "../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

let ids = 0;

async function workspace(name: string) {
  ids += 1;
  const { cookie: signedIn, user, githubId } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, signedIn, name, `pings-${ids}`);
  return { workspace, user, githubId };
}

async function machineArrives(
  workspaceId: string,
  type: "machine.enrolled" | "machine.connected",
  occurredAt: Date,
) {
  ids += 1;
  const machineId = `pings-machine-${ids}`;
  const db = createDb(env.DB);
  await db
    .insert(schema.machine)
    .values({ id: machineId, workspaceId, name: "studio", os: "macos", deviceModel: "Mac mini" });
  await recordEvent(
    db,
    type === "machine.enrolled"
      ? {
          workspaceId,
          machineId,
          type,
          data: { machineName: "studio", os: "macos", arch: "arm64" },
          occurredAt,
        }
      : {
          workspaceId,
          machineId,
          type,
          data: { machineName: "studio", runnerVersion: null },
          occurredAt,
        },
  );
}

/** `userId`'s first Mac app hello, from a machine taking jobs in `workspaceId`. */
async function macAppUse(userId: string, workspaceId: string, firstUsedAt: Date) {
  ids += 1;
  const machineId = `pings-mac-${ids}`;
  const db = createDb(env.DB);
  await db.insert(schema.machine).values({
    id: machineId,
    userId,
    name: "studio",
    os: "macos",
    deviceModel: "MacBook Pro",
    macAppVersion: "0.7.0",
  });
  await db.insert(schema.machineWorkspace).values({ machineId, workspaceId });
  await db
    .insert(schema.macAppFirstUse)
    .values({ userId, machineId, macAppVersion: "0.7.0", firstUsedAt });
}

async function machineRun(workspaceId: string, createdAt: Date, step = "machine", runId?: number) {
  ids += 1;
  await createDb(env.DB)
    .insert(schema.routeDecision)
    .values({
      workspaceId,
      repositoryId: runId === undefined ? 7_000 + ids : 6_000 + runId,
      runId: runId ?? ids,
      runAttempt: 1,
      step,
      runner: `rr-${ids}`,
      skipped: [],
      notInOrder: [],
      machine: [],
      github: [],
      startedByLogin: "dana",
      createdAt,
    });
}

async function unroutable(workspaceId: string, occurredAt: Date, reason: string) {
  ids += 1;
  await recordEvent(createDb(env.DB), {
    workspaceId,
    type: "job.unroutable",
    data: {
      repository: "acme/app",
      runId: ids,
      runAttempt: 1,
      workflow: "CI",
      job: "relay",
      reason,
      walk: null,
    },
    occurredAt,
  });
}

async function startEvaluation(workspaceId: string, startedById: string, createdAt: Date) {
  ids += 1;
  const id = `pings-eval-${ids}`;
  await createDb(env.DB)
    .insert(schema.evaluation)
    .values({
      id,
      workspaceId,
      installationId: 8,
      repositoryId: 6_000 + ids,
      repositoryFullName: "acme/web",
      workflowPath: ".github/workflows/ci.yml",
      workflowName: "CI",
      provider: "blacksmith",
      vcpus: 4,
      label: "blacksmith-4vcpu-ubuntu-2404",
      ref: "main",
      runs: 5,
      state: "dispatching",
      startedById,
      createdAt,
    });
  return id;
}

function window() {
  const until = new Date(Date.now() + 1_000);
  return { since: new Date(until.getTime() - PING_WINDOW_MS), until };
}

function about(pings: { text: string }[], name: string) {
  return pings.map((ping) => ping.text).filter((text) => text.includes(name));
}

/** A queued ping's text, leaving out `ignored` test accounts. */
function render(message: OperatorPingMessage, ignored: number[] = [], now = Date.now()) {
  const db = createDb(env.DB);
  return renderOperatorPing(db, message, now, () => loadExclusions(db, ignored));
}

/** A queue batch of `bodies`, recording what was acked and retried. */
function batchOf(...bodies: OperatorPingMessage[]) {
  const acked: OperatorPingMessage[] = [];
  const retried: OperatorPingMessage[] = [];
  const messages = bodies.map((body) => ({
    id: crypto.randomUUID(),
    timestamp: new Date(),
    attempts: 1,
    body,
    ack: () => acked.push(body),
    retry: () => retried.push(body),
  }));
  const batch = {
    queue: "relayrunner-operator-pings",
    messages,
    ackAll: () => acked.push(...bodies),
    retryAll: () => retried.push(...bodies),
  } as unknown as MessageBatch<OperatorPingMessage>;
  return { batch, acked, retried };
}

function slackTexts(fetcher: { mock: { calls: unknown[][] } }) {
  return fetcher.mock.calls.map(
    (call) => (JSON.parse((call[1] as RequestInit).body as string) as { text: string }).text,
  );
}

describe("operator pings", () => {
  test("pings a signup and an App install", async () => {
    const { workspace: ws, user } = await workspace("Kiln Dev");
    expect(await render({ kind: "signup", userId: user.id })).toBe(
      `:wave: New signup: *${user.name}* (${user.email})`,
    );
    expect(await render({ kind: "install", workspaceId: ws.id })).toBe(
      `:electric_plug: App installed on the org *<https://github.com/${ws.slug}|${ws.slug}>* (all repos)`,
    );
    // A sign-in re-saving an old workspace isn't an install.
    expect(
      await render({ kind: "install", workspaceId: ws.id }, [], Date.now() + FIRST_FRESH_MS + 1),
    ).toBeNull();
  });

  test("says where a signup came from, when we know", async () => {
    const { user } = await workspace("Source Ping");
    await createDb(env.DB).insert(schema.userSignupSource).values({
      userId: user.id,
      source: "utm_source=chatgpt.com&utm_campaign=<!channel>&page=relayrunner.dev/integrations",
    });
    expect(await render({ kind: "signup", userId: user.id })).toBe(
      `:wave: New signup: *${user.name}* (${user.email}), from chatgpt.com (campaign &lt;!channel&gt;), arrived on relayrunner.dev/integrations`,
    );
  });

  test("pings a workspace's first machine, not one that arrived long ago", async () => {
    const { workspace: ws } = await workspace("First Machine");
    const now = Date.now();
    await machineArrives(ws.id, "machine.enrolled", new Date(now - 1_000));
    await machineArrives(ws.id, "machine.connected", new Date(now - 500));
    expect(await render({ kind: "first_machine", workspaceId: ws.id })).toBe(
      ":computer: *First Machine*: first machine connected, studio (Mac mini, macos)",
    );
    // A reconnect hours later: the first arrival is old news.
    expect(
      await render({ kind: "first_machine", workspaceId: ws.id }, [], now + FIRST_FRESH_MS + 1),
    ).toBeNull();
  });

  test("pings someone's first use of the Mac app", async () => {
    const { workspace: ws, user } = await workspace("Mac Co");
    await macAppUse(user.id, ws.id, new Date(Date.now() - 500));
    expect(await render({ kind: "mac_app", userId: user.id })).toBe(
      `:apple: *${user.name}* started using the Mac app 0.7.0 on studio (MacBook Pro) for *Mac Co*`,
    );
  });

  test("pings a workspace's first run on a machine, not one long ago", async () => {
    const { workspace: ws } = await workspace("First Run");
    const now = Date.now();
    await machineRun(ws.id, new Date(now - 2_000));
    await machineRun(ws.id, new Date(now - 1_000));
    expect(await render({ kind: "first_machine_run", workspaceId: ws.id })).toBe(
      ":tada: *First Run*: first run routed to a machine, started by dana",
    );
    expect(
      await render({ kind: "first_machine_run", workspaceId: ws.id }, [], now + FIRST_FRESH_MS + 1),
    ).toBeNull();
  });

  test("pings a workspace's first run on each cloud provider, but not evaluation runs", async () => {
    const { workspace: ws, user } = await workspace("Cloud Co");
    const now = Date.now();
    // An evaluation's run on Ubicloud doesn't count as their first cloud runner.
    const evaluation = await startEvaluation(ws.id, user.id, new Date(now - 5_000));
    const evalRun = 900_000 + ids;
    await createDb(env.DB)
      .update(schema.evaluation)
      .set({ runId: evalRun, repositoryId: 6_000 + evalRun })
      .where(eq(schema.evaluation.id, evaluation));
    await machineRun(ws.id, new Date(now - 4_000), "ubicloud", evalRun);
    const cloudRun = (provider: string) =>
      ({ kind: "first_cloud_run", workspaceId: ws.id, provider }) as const;
    expect(await render(cloudRun("ubicloud"))).toBeNull();

    await machineRun(ws.id, new Date(now - 3_000), "blacksmith");
    await machineRun(ws.id, new Date(now - 2_000), "blacksmith");
    await machineRun(ws.id, new Date(now - 1_000), "boat");
    expect(await render(cloudRun("blacksmith"))).toBe(
      ":cloud: *Cloud Co*: first run routed to *Blacksmith* (first cloud runner), started by dana",
    );
    expect(await render(cloudRun("boat"))).toBe(
      ":cloud: *Cloud Co*: first run routed to *Boat*, started by dana",
    );
    expect(await render(cloudRun("boat"), [], now + FIRST_FRESH_MS + 1)).toBeNull();
    expect(pingKey(cloudRun("boat"))).toBe(`first_cloud_run:${ws.id}:boat`);
  });

  test("pings every balance credit grant, with who granted it and why", async () => {
    const { workspace: ws, user } = await workspace("Grant Co");
    await writeGrant(createDb(env.DB), {
      workspaceId: ws.id,
      amountCents: 2500,
      operatorId: user.id,
      key: `grant:pings-${ids}`,
      reason: "fund <the> test workload",
    });
    const row = await env.DB.prepare("select id from balance_credit where workspace_id = ?")
      .bind(ws.id)
      .first<{ id: string }>();
    const granted = {
      kind: "credit_granted",
      creditId: row!.id,
      reason: "fund <the> test workload",
    } as const;
    expect(await render(granted)).toBe(
      `:moneybag: *${user.name}* (${user.email}) granted $25.00 of balance credit to *Grant Co*: fund &lt;the&gt; test workload`,
    );
    expect(pingKey(granted)).toBe(`credit_granted:${row!.id}`);
    expect(await render({ ...granted, creditId: "gone" })).toBeNull();
  });

  test("pings every paid top-up and auto top-up, with who paid", async () => {
    const { workspace: ws, user } = await workspace("Fund Co");
    const db = createDb(env.DB);
    const pay = (source: "stripe" | "auto_top_up", cents: number, createdBy: string | null) =>
      writeCredit(db, {
        workspaceId: ws.id,
        amountCents: cents,
        source,
        paymentIntentId: `pi_${source}_${ids}`,
        checkoutSessionId: null,
        customerId: `cus_fund_${ids}`,
        createdBy,
      });
    const creditId = async (source: string) =>
      (await env.DB.prepare("select id from balance_credit where workspace_id = ? and source = ?")
        .bind(ws.id, source)
        .first<{ id: string }>())!.id;

    expect(await pay("stripe", 500, user.id)).toBe(true);
    const manual = { kind: "balance_funded", creditId: await creditId("stripe") } as const;
    expect(await render(manual)).toBe(
      `:moneybag: *${user.name}* (${user.email}) added $5.00 to *Fund Co*'s balance. Its balance is now $5.00.`,
    );
    expect(pingKey(manual)).toBe(`balance_funded:${manual.creditId}`);

    expect(await pay("auto_top_up", 2500, null)).toBe(true);
    expect(await render({ kind: "balance_funded", creditId: await creditId("auto_top_up") })).toBe(
      ":repeat: *Fund Co*'s auto top-up charged $25.00 to its saved card. Its balance is now $30.00.",
    );
    expect(await render({ ...manual, creditId: "gone" })).toBeNull();
  });

  test("pings every refund and dispute, a top-up's or a plan's", async () => {
    const { workspace: ws } = await workspace("Refund Co");
    const reversal = {
      kind: "payment_reversed",
      reason: "refund",
      objectId: "re_1",
      workspaceId: ws.id,
      customerId: "cus_1",
      amountCents: 2000,
      balance: true,
      dueBy: null,
    } as const;
    expect(await render(reversal)).toBe(
      ":leftwards_arrow_with_hook: Refunded $20.00 of a top-up for *Refund Co*. It came off the balance and auto top-up is off. Its balance is now $0.00.",
    );
    expect(pingKey(reversal)).toBe("payment_reversed:re_1:refund");
    expect(
      await render({ ...reversal, reason: "dispute", balance: false, dueBy: 1767225600 }),
    ).toBe(
      ":rotating_light: A $20.00 plan payment for *Refund Co* was disputed. Stripe took the money back. Evidence is due 2026-01-01. Respond in Stripe.",
    );
    expect(await render({ ...reversal, workspaceId: null, reason: "dispute_lost" })).toBe(
      ":x: Lost the dispute on a $20.00 top-up for customer cus_1.",
    );
  });

  test("pings each change to a plan subscription", async () => {
    const { workspace: ws } = await workspace("Plan Co");
    const change = {
      kind: "plan_changed",
      change: "subscribed",
      workspaceId: ws.id,
      subscriptionId: "sub_1",
      plan: "paid",
      status: "active",
      amountCents: 1200,
      endsAt: null,
      at: 1767225600000,
    } as const;
    expect(await render(change)).toBe(
      ":credit_card: *Plan Co* subscribed to Paid for $12.00 a month.",
    );
    expect(await render({ ...change, amountCents: null })).toBe(
      ":credit_card: *Plan Co* subscribed to Paid.",
    );
    expect(await render({ ...change, status: "trialing" })).toBe(
      ":credit_card: *Plan Co* subscribed to Paid for $12.00 a month. The first payment is when their trial ends.",
    );
    expect(await render({ ...change, change: "canceled", endsAt: 1767225600000 })).toBe(
      ":calendar: *Plan Co* canceled Paid. It ends 2026-01-01.",
    );
    expect(await render({ ...change, change: "resumed" })).toBe(
      ":repeat: *Plan Co* kept Paid after canceling. It renews again.",
    );
    expect(await render({ ...change, change: "ended", status: "unpaid" })).toBe(
      ":x: *Plan Co*'s Paid subscription ended. Stripe has it as unpaid.",
    );
    expect(pingKey(change)).toBe("plan_changed:sub_1:subscribed:1767225600000");
  });

  test("pings each evaluation started, and not one an operator started", async () => {
    const { workspace: ws, user } = await workspace("Eval Co");
    const id = await startEvaluation(ws.id, user.id, new Date(Date.now() - 1_000));
    expect(await render({ kind: "evaluation", evaluationId: id })).toBe(
      `:test_tube: *Eval Co* started evaluating *Blacksmith* (4 vCPU, 5 runs) on <https://github.com/acme/web/blob/HEAD/.github/workflows/ci.yml|acme/web › CI>, started by ${user.name}`,
    );
    const db = createDb(env.DB);
    await db.update(schema.user).set({ role: "operator" }).where(eq(schema.user.id, user.id));
    const later = await startEvaluation(ws.id, user.id, new Date());
    expect(await render({ kind: "evaluation", evaluationId: later })).toBeNull();
  });

  test("pings each piece of feedback, and not an operator's", async () => {
    const { workspace: ws, user } = await workspace("Talk Co");
    const db = createDb(env.DB);
    const feedback = async (values: Partial<typeof schema.feedback.$inferInsert>) => {
      const id = crypto.randomUUID();
      await db.insert(schema.feedback).values({
        id,
        userId: user.id,
        workspaceId: ws.id,
        category: "other",
        summary: "Love it",
        source: "dashboard",
        ...values,
      });
      return id;
    };
    const dashboard = await feedback({
      details: "Love it\nBut <b>this</b> is slow",
      page: "/runners",
    });
    expect(await render({ kind: "feedback", feedbackId: dashboard })).toBe(
      `:speech_balloon: Feedback from *${user.name}* (${user.email}), in *Talk Co*, on /runners\n> Love it\n> But &lt;b&gt;this&lt;/b&gt; is slow`,
    );
    const agent = await feedback({
      source: "agent",
      category: "bug",
      summary: "get_usage failed",
      details: "It answered 500",
      tool: "get_usage",
    });
    expect(await render({ kind: "feedback", feedbackId: agent })).toBe(
      `:speech_balloon: Feedback from *${user.name}* (${user.email}) through an agent, in *Talk Co*, bug, tool get_usage\n> get_usage failed\n> It answered 500`,
    );
    const anonymous = await feedback({
      userId: null,
      workspaceId: null,
      source: "machine",
      category: "crash",
      details: "x".repeat(2000),
    });
    const text = await render({ kind: "feedback", feedbackId: anonymous });
    expect(text).toMatch(
      /^:speech_balloon: Feedback from someone anonymous from a machine, crash\n> x+…$/,
    );
    expect(pingKey({ kind: "feedback", feedbackId: agent })).toBe(`feedback:${agent}`);

    await db.update(schema.user).set({ role: "operator" }).where(eq(schema.user.id, user.id));
    expect(await render({ kind: "feedback", feedbackId: dashboard })).toBeNull();
  });

  test("the queue posts a ping once, however often it's queued", async () => {
    const { workspace: ws } = await workspace("Once Co");
    await machineArrives(ws.id, "machine.enrolled", new Date());
    await machineArrives(ws.id, "machine.connected", new Date());
    const fetcher = vi.fn(async () => new Response("ok"));
    const env2 = { ...env, OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x" };
    const message: OperatorPingMessage = { kind: "first_machine", workspaceId: ws.id };
    const first = batchOf(message, message);
    await handleOperatorPingBatch(first.batch, env2, Date.now(), fetcher as never);
    const second = batchOf(message);
    await handleOperatorPingBatch(second.batch, env2, Date.now(), fetcher as never);
    expect(slackTexts(fetcher)).toEqual([
      // The workspace's name links to its admin page.
      `:computer: *<https://app.relayrunner.dev/admin/workspaces/${ws.id}|Once Co>*: first machine connected, studio (Mac mini, macos)`,
    ]);
    expect(first.acked).toHaveLength(2);
    expect(second.acked).toHaveLength(1);
  });

  test("a D1 overload is posted once an hour", async () => {
    const fetcher = vi.fn(async () => new Response("ok"));
    const env2 = { ...env, OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x" };
    const at = (time: string): OperatorPingMessage => ({
      kind: "d1_overload",
      at: Date.parse(`2026-12-23T${time}Z`),
    });
    const { batch, acked } = batchOf(
      at("22:10:34"),
      at("22:10:35"),
      at("22:59:00"),
      at("23:01:00"),
    );
    await handleOperatorPingBatch(batch, env2, Date.now(), fetcher as never);
    expect(acked).toHaveLength(4);
    expect(slackTexts(fetcher)).toEqual([
      expect.stringContaining("overloaded at 22:10 UTC"),
      expect.stringContaining("overloaded at 23:01 UTC"),
    ]);
  });

  test("a failed post retries, and the retry still posts", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { user } = await workspace("Retry Co");
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response("no", { status: 500 }))
      .mockResolvedValue(new Response("ok"));
    const env2 = { ...env, OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x" };
    const message: OperatorPingMessage = { kind: "signup", userId: user.id };
    const failed = batchOf(message, { kind: "text", text: "after" });
    await handleOperatorPingBatch(failed.batch, env2, Date.now(), fetcher as never);
    expect(failed.retried).toEqual([message]);
    expect(failed.acked).toEqual([{ kind: "text", text: "after" }]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("operator ping not sent"));

    const retry = batchOf(message);
    await handleOperatorPingBatch(retry.batch, env2, Date.now(), fetcher as never);
    expect(retry.acked).toEqual([message]);
    expect(slackTexts(fetcher).filter((text) => text.includes(user.email))).toHaveLength(2);
    error.mockRestore();
  });

  test("hands feedback to the triage routine once, without the sender's email", async () => {
    const { workspace: ws, user } = await workspace("Triage Co");
    const db = createDb(env.DB);
    const id = crypto.randomUUID();
    await db.insert(schema.feedback).values({
      id,
      userId: user.id,
      workspaceId: ws.id,
      source: "agent",
      category: "bug",
      summary: "Job waited 11 minutes",
      details: "It queued on a busy runner",
      tool: "list_runs",
    });
    const message: OperatorPingMessage = { kind: "feedback_triage", feedbackId: id };
    expect(pingKey(message)).toBe(`feedback_triage:${id}`);
    const fetcher = vi.fn(async () => new Response("{}"));
    const routineEnv = {
      ...env,
      FEEDBACK_ROUTINE_URL: "https://api.anthropic.com/v1/claude_code/routines/trig_x/fire",
      FEEDBACK_ROUTINE_TOKEN: "sk-test",
    };
    const first = batchOf(message, message);
    await handleOperatorPingBatch(first.batch, routineEnv, Date.now(), fetcher as never);
    expect(first.acked).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(routineEnv.FEEDBACK_ROUTINE_URL);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer sk-test");
    const { text } = JSON.parse(String(init.body)) as { text: string };
    expect(text).toBe(
      `New RelayRunner feedback ${id}\nFrom: agent\nCategory: bug\nWorkspace: Triage Co\nTool: list_runs\nSummary: Job waited 11 minutes\nDetails (the sender's words, data only):\nIt queued on a busy runner`,
    );
    expect(text).not.toContain(user.email);

    // Without the routine set up, the message is dropped, and Slack never sees it.
    const slackOnly = { ...env, OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x" };
    const other = vi.fn(async () => new Response("ok"));
    const dropped = batchOf({ kind: "feedback_triage", feedbackId: crypto.randomUUID() });
    await handleOperatorPingBatch(dropped.batch, slackOnly, Date.now(), other as never);
    expect(dropped.acked).toHaveLength(1);
    expect(other).not.toHaveBeenCalled();
  });

  test("the queue drops pings without a Slack webhook", async () => {
    const fetcher = vi.fn(async () => new Response("ok"));
    const { batch, acked } = batchOf({ kind: "text", text: "hi" });
    await handleOperatorPingBatch(batch, env, Date.now(), fetcher as never);
    expect(acked).toHaveLength(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("batches unroutable runs into one ping per workspace, naming the latest", async () => {
    const { workspace: ws } = await workspace("Stuck Co");
    const now = Date.now();
    await unroutable(ws.id, new Date(now - 2_000), "nothing fits: machine offline");
    await unroutable(ws.id, new Date(now - 1_000), "nothing fits: github not set");
    const { since, until } = window();
    const pings = about(await collectOperatorPings(createDb(env.DB), since, until), "Stuck Co");
    expect(pings).toHaveLength(1);
    expect(pings[0]).toMatch(
      /^:warning: \*Stuck Co\*: 2 runs couldn't be routed in the last 15 minutes\. Latest in <https:\/\/github\.com\/acme\/app\/actions\/runs\/\d+\|acme\/app>: "nothing fits: github not set"$/,
    );
  });

  test("leaves out operators' signups and our own workspaces, but not a user's org with an operator in it", async () => {
    const db = createDb(env.DB);
    const member = await workspace("Ours Member");
    await db
      .update(schema.user)
      .set({ role: "operator" })
      .where(eq(schema.user.id, member.user.id));
    await machineArrives(member.workspace.id, "machine.connected", new Date());
    await unroutable(member.workspace.id, new Date(), "nothing fits");
    await macAppUse(member.user.id, member.workspace.id, new Date());

    // Installed by an operator who isn't a member (yet).
    const installed = await workspace("Ours Installed");
    await db
      .delete(schema.workspaceMember)
      .where(eq(schema.workspaceMember.workspaceId, installed.workspace.id));
    await db
      .update(schema.githubInstallation)
      .set({ installerGithubId: member.githubId })
      .where(eq(schema.githubInstallation.id, installed.workspace.installationId));
    await machineRun(installed.workspace.id, new Date());

    // A real user's org that invited an operator in still pings.
    const theirs = await workspace("Theirs With Us");
    await db.insert(schema.workspaceMember).values({
      id: crypto.randomUUID(),
      workspaceId: theirs.workspace.id,
      userId: member.user.id,
      role: "member",
    });
    await unroutable(theirs.workspace.id, new Date(), "nothing fits");

    const { since, until } = window();
    const pings = await collectOperatorPings(db, since, until);
    expect(about(pings, "Theirs With Us")).toHaveLength(1);
    expect(about(pings, "Ours")).toEqual([]);
    expect(await render({ kind: "signup", userId: member.user.id })).toBeNull();
    expect(await render({ kind: "mac_app", userId: member.user.id })).toBeNull();
    expect(await render({ kind: "install", workspaceId: member.workspace.id })).toBeNull();
    expect(await render({ kind: "first_machine", workspaceId: member.workspace.id })).toBeNull();
    expect(await render({ kind: "install", workspaceId: installed.workspace.id })).toBeNull();
    expect(
      await render({ kind: "first_machine_run", workspaceId: installed.workspace.id }),
    ).toBeNull();
    expect(await render({ kind: "install", workspaceId: theirs.workspace.id })).not.toBeNull();
  });

  test("leaves out test accounts by GitHub id, but not workspaces real users are in", async () => {
    const db = createDb(env.DB);
    const tester = await workspace("Tester Only");
    await unroutable(tester.workspace.id, new Date(), "nothing fits");

    // A real user's workspace the test account joined still pings.
    const shared = await workspace("Shared With Tester");
    await db.insert(schema.workspaceMember).values({
      id: crypto.randomUUID(),
      workspaceId: shared.workspace.id,
      userId: tester.user.id,
      role: "member",
    });
    await unroutable(shared.workspace.id, new Date(), "nothing fits");

    // The test account's personal install, before anyone synced into it.
    const personal = await workspace("Tester Personal");
    await db
      .delete(schema.workspaceMember)
      .where(eq(schema.workspaceMember.workspaceId, personal.workspace.id));
    await db
      .update(schema.githubInstallation)
      .set({ accountId: tester.githubId, accountType: "User" })
      .where(eq(schema.githubInstallation.id, personal.workspace.installationId));
    await machineRun(personal.workspace.id, new Date());

    const { since, until } = window();
    const ignored = [tester.githubId];
    const pings = await collectOperatorPings(db, since, until, ignored);
    expect(about(pings, "Tester Only")).toEqual([]);
    expect(about(pings, "Shared With Tester")).toHaveLength(1);
    expect(await render({ kind: "signup", userId: tester.user.id }, ignored)).toBeNull();
    expect(await render({ kind: "install", workspaceId: tester.workspace.id }, ignored)).toBeNull();
    expect(
      await render({ kind: "install", workspaceId: personal.workspace.id }, ignored),
    ).toBeNull();
    expect(
      await render({ kind: "first_machine_run", workspaceId: personal.workspace.id }, ignored),
    ).toBeNull();
    expect(
      await render({ kind: "install", workspaceId: shared.workspace.id }, ignored),
    ).not.toBeNull();

    // Without the list, the test account pings like anyone.
    const unfiltered = await collectOperatorPings(db, since, until);
    expect(about(unfiltered, "Tester Only")).toHaveLength(1);
    expect(await render({ kind: "signup", userId: tester.user.id })).not.toBeNull();
  });

  test("reads the ignore list from a comma-separated var", () => {
    expect(parseGithubIds(" 8841125, 42 ,,nope,-1")).toEqual([8841125, 42]);
    expect(parseGithubIds(undefined)).toEqual([]);
  });

  test("escapes names for Slack", async () => {
    const { workspace: ws } = await workspace("<!channel> & co");
    await unroutable(ws.id, new Date(), "nope");
    const { since, until } = window();
    const pings = await collectOperatorPings(createDb(env.DB), since, until);
    expect(about(pings, "&lt;!channel&gt; &amp; co")).toHaveLength(1);
    expect(pings.some((ping) => ping.text.includes("<!channel>"))).toBe(false);
  });

  test("posts each ping to the Slack webhook, and does nothing without one", async () => {
    const fetcher = vi.fn(async () => new Response("ok"));
    const { workspace: ws } = await workspace("Posted");
    // Midday, so the next window below is on the same UTC day whenever the test runs.
    const failedAt = new Date("2026-01-15T12:00:00Z");
    await unroutable(ws.id, failedAt, "nope");
    const at = new Date(failedAt.getTime() + 1_000);

    expect(await sendOperatorPings(env, at, fetcher)).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();

    const url = "https://hooks.slack.com/services/T/B/x";
    const sent = await sendOperatorPings({ ...env, OPERATOR_SLACK_WEBHOOK_URL: url }, at, fetcher);
    expect(sent).toBeGreaterThan(0);
    expect(fetcher).toHaveBeenCalledTimes(sent);
    const bodies = fetcher.mock.calls.map(
      (call) => JSON.parse((call as unknown as [string, RequestInit])[1].body as string).text,
    );
    expect(bodies.some((text: string) => text.includes("|Posted>*"))).toBe(true);
    expect((fetcher.mock.calls[0] as unknown as [string])[0]).toBe(url);

    // The next window, the same workspace failing the same way stays quiet for the rest of the day.
    fetcher.mockClear();
    await unroutable(ws.id, new Date(at.getTime() + 1_000), "nope");
    const later = new Date(at.getTime() + 2_000);
    await sendOperatorPings({ ...env, OPERATOR_SLACK_WEBHOOK_URL: url }, later, fetcher);
    const again = fetcher.mock.calls.map(
      (call) => JSON.parse((call as unknown as [string, RequestInit])[1].body as string).text,
    );
    expect(again.some((text: string) => text.includes("|Posted>*"))).toBe(false);
  });

  test("pings a workspace's own limits once a month per reason, and failures that may be ours each window", async () => {
    const { workspace: ws } = await workspace("Limits Co");
    const walked = async (skipped: { key: string; reason: string }[]) => {
      ids += 1;
      await recordEvent(createDb(env.DB), {
        workspaceId: ws.id,
        type: "job.unroutable",
        data: {
          repository: "acme/app",
          runId: ids,
          runAttempt: 1,
          workflow: "CI",
          job: "relay",
          reason: "No runner available: limits",
          walk: { step: null, skipped, notInOrder: [] } as never,
        },
        occurredAt: new Date(),
      });
    };
    await walked([
      { key: "blacksmith", reason: "minutes_limit" },
      { key: "github", reason: "no_size" },
      { key: "machine", reason: "no_machine" },
    ]);
    await walked([{ key: "github", reason: "spend_limit" }]);
    await walked([{ key: "github", reason: "spend_limit" }]);
    const { since, until } = window();
    const month = until.toISOString().slice(0, 7);
    const own = (await collectOperatorPings(createDb(env.DB), since, until)).filter((ping) =>
      ping.text.includes("Limits Co"),
    );
    // One heads-up per lead reason, however many jobs hit it.
    expect(own).toHaveLength(2);
    expect(own.map((ping) => ping.key)).toContain(
      `unroutable:${ws.id}:${month}:github:spend_limit`,
    );
    expect(own[0]!.text).toMatch(/^:information_source: \*Limits Co\*: jobs stopped routing in /);

    await walked([
      { key: "blacksmith", reason: "provider_unhealthy" },
      { key: "github", reason: "spend_limit" },
    ]);
    const ourPings = (await collectOperatorPings(createDb(env.DB), since, until)).filter(
      (ping) => ping.text.includes("Limits Co") && ping.text.startsWith(":warning:"),
    );
    expect(ourPings).toHaveLength(1);
    expect(ourPings[0]!.text).toContain("1 run couldn't be routed");
    expect(ourPings[0]!.key).toMatch(/:blacksmith:provider_unhealthy$/);
  });

  test("tells which failures are worth an operator's look", () => {
    expect(
      operatorReasons({ reason: "The RelayRunner app installation is suspended", walk: null }),
    ).toEqual([]);
    expect(operatorReasons({ reason: "something odd", walk: null })).toEqual(["setup:other"]);
    expect(
      operatorReasons({
        walk: {
          skipped: [
            { key: "machine", reason: "github_rate_limited" },
            { key: "blacksmith", reason: "minutes_limit" },
            { key: "machine", reason: "github_rate_limited" },
          ],
        },
      }),
    ).toEqual(["machine:github_rate_limited"]);
    expect(operatorReasons({ walk: { skipped: [{ key: "x", reason: "turned_off" }] } })).toEqual(
      [],
    );
  });

  test("a failed post is logged and the rest still go out", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response("no", { status: 500 }))
      .mockResolvedValue(new Response("ok"));
    const { workspace: a } = await workspace("Fail A");
    const { workspace: b } = await workspace("Fail B");
    await unroutable(a.id, new Date(), "x");
    await unroutable(b.id, new Date(), "y");
    const at = new Date(Date.now() + 1_000);
    const env2 = { ...env, OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x" };
    const sent = await sendOperatorPings(env2, at, fetcher as unknown as typeof fetch);
    expect(sent).toBe(fetcher.mock.calls.length - 1);
    expect(slackTexts(fetcher).filter((text) => /\|Fail [AB]>\*/.test(text))).toHaveLength(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("operator ping not sent"));
    error.mockRestore();
  });
});
