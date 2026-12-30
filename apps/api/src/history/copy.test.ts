import { env as workerEnv } from "cloudflare:workers";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { relayInputs } from "@relayrunner/runner-order";
import { getTableColumns, getTableName, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { canonicalJson } from "../canonical-json.ts";
import { createDb, type Db, schema as d1Schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import worker from "../index.ts";
import { recordEvent } from "../ingest/activity-log.ts";
import { claimRunnerJobs, purgeOldJobTimings, recordJobTiming } from "../ingest/job-timings.ts";
import { clearJobMachine, recordWorkflowJob, setJobMachine, setJobUsage } from "../ingest/jobs.ts";
import { purgeOldActivity } from "../ingest/retention.ts";
import { forgetInstallation, removeUser } from "../operator/admin-delete.ts";
import { purgeOldWorkflowRuns, recordWorkflowRun } from "../reports/runs.ts";
import { recordPick, recordRelays } from "../routing/route-decisions.ts";
import { createTestHistory, historyTables as tables, d1TableOf } from "../testing-history.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import { BACKFILL, startBackfill } from "./backfill.ts";
import { historyBackfill } from "./backfill-schema.ts";
import { copyToHistory, type HistoryMessage } from "./copy-queue.ts";
import { compareHistory, handleHistoryCopyBatch, MAX_COPY_RETRIES, tidyHistory } from "./copy.ts";
import { withHistoryDb } from "./index.ts";
import * as historySchema from "./schema.ts";

const DOWN = { connectionString: "postgres://postgres@127.0.0.1:1/postgres" } as Hyperdrive;
const NOW = Date.now();
const at = (ms: number) => new Date(ms).toISOString();

let history: Awaited<ReturnType<typeof createTestHistory>>;
let env: Env;
let db: Db;
const queued: HistoryMessage[] = [];
const send = vi.fn(async (message: HistoryMessage) => {
  // As the queue does, so nothing sent can depend on what isn't in the message.
  queued.push(structuredClone(message));
});
const bindings = workerEnv as { HISTORY_COPY?: unknown };

beforeAll(async () => {
  history = await createTestHistory();
  const purge = { getByName: () => ({ purge: async () => {} }) };
  env = {
    ...(await testing.createTestEnv()),
    HISTORY: history as unknown as Hyperdrive,
    HISTORY_COPY: {
      send: (message: HistoryMessage) => send(message),
      sendBatch: async (batch: { body: HistoryMessage }[]) => {
        for (const { body } of batch) await send(body);
      },
    },
    ROUTER: purge,
    MACHINE_LINK: purge,
  } as unknown as Env;
  db = createDb(env.DB);
});
afterAll(async () => {
  delete bindings.HISTORY_COPY;
  await history.close();
});
beforeEach(async () => {
  queued.length = 0;
  for (const table of tables) await db.delete(d1TableOf(table));
  await withHistoryDb(history, async (pg) => {
    for (const table of tables) await pg.delete(table);
    await pg.delete(historyBackfill);
  });
  bindings.HISTORY_COPY = { send };
  for (const level of ["log", "info", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
});

const asMessages = (bodies: HistoryMessage[], attempts = 1) =>
  bodies.map((body) => ({
    body,
    attempts,
    timestamp: new Date(),
    ack: vi.fn(),
    retry: vi.fn(),
  }));

/** Hands messages to the Worker as the queue would, and says what became of each. */
async function deliver(messages: HistoryMessage[], { attempts = 1, HISTORY = env.HISTORY } = {}) {
  const batch = asMessages(messages, attempts);
  await worker.queue({ queue: "relayrunner-staging-history-copy", messages: batch } as never, {
    ...env,
    HISTORY,
  });
  return batch.map(({ ack, retry }) => {
    expect(ack.mock.calls.length + retry.mock.calls.length).toBe(1);
    return ack.mock.calls.length ? "copied" : "retried";
  });
}

const drain = () => deliver(queued.splice(0));

/** Checks that every row of each table is the same in both databases, and answers them. */
async function expectSame() {
  // jsonb keeps no key order. The JSON round trip turns times into text.
  const sorted = (rows: unknown[]) =>
    rows.map((row) => canonicalJson(JSON.parse(JSON.stringify(row)))).toSorted();
  const rows: Record<string, string[]> = {};
  for (const table of tables) {
    const name = getTableName(table);
    rows[name] = sorted(await db.select().from(d1TableOf(table)));
    const copied = await withHistoryDb(history, (pg) => pg.select().from(table));
    expect(sorted(copied), name).toEqual(rows[name]);
  }
  return rows;
}

let ids = 58_000_000_000;

async function connected() {
  const n = (ids += 1);
  const signedIn = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(
    env,
    signedIn.cookie,
    `Copy ${n}`,
    `copy-${n}`,
  );
  const { installationId } = workspace;
  const machineId = `machine-${installationId}`;
  await db
    .insert(d1Schema.machine)
    .values({ id: machineId, name: "laptop", userId: signedIn.user.id });
  return { installationId, workspaceId: workspace.id, machineId, userId: signedIn.user.id };
}
type Connected = Awaited<ReturnType<typeof connected>>;

type JobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;
type RunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

function jobMessage(
  { installationId }: Connected,
  id: number,
  status: "queued" | "in_progress" | "completed",
  job: Partial<JobMessage["job"]> = {},
  start = NOW - HOUR_MS,
): JobMessage {
  return {
    event: "workflow_job",
    deliveryId: `d-${id}-${status}`,
    action: status,
    installationId,
    receivedAt: at(start),
    repository: { id: 1, fullName: "acme/app" },
    job: {
      id,
      runId: id + 1,
      runAttempt: 1,
      name: "test",
      workflowName: "CI",
      status,
      conclusion: status === "completed" ? "success" : null,
      labels: ["ubuntu-latest"],
      headBranch: "main",
      headSha: "abc",
      runnerName: status === "queued" ? null : "runner-1",
      createdAt: at(start),
      startedAt: at(start + 5_000),
      completedAt: status === "completed" ? at(start + 65_000) : null,
      ...job,
    },
  } as JobMessage;
}

async function deliverJob(on: Connected, message: JobMessage) {
  const [installation] = await db.select().from(d1Schema.githubInstallation);
  const lookup = { installation: installation!, workspaceId: on.workspaceId };
  await recordWorkflowJob(db, message, false, true, lookup);
  await recordJobTiming(db, message, lookup);
}

const runMessage = (
  { installationId }: Connected,
  id: number,
  status: string,
  updated = NOW - HOUR_MS,
) =>
  ({
    event: "workflow_run",
    deliveryId: `r-${id}`,
    action: status,
    installationId,
    receivedAt: at(updated),
    repository: { id: 1, fullName: "acme/app" },
    run: {
      id,
      runAttempt: 1,
      workflowName: "CI",
      workflowId: 5,
      workflowPath: ".github/workflows/ci.yml",
      defaultBranch: "main",
      displayTitle: "Fix the thing",
      event: "push",
      actorLogin: "someone",
      headBranch: "main",
      headSha: "abc",
      pullRequestNumber: null,
      status,
      conclusion: status === "completed" ? "success" : null,
      htmlUrl: "https://github.com/acme/app/actions/runs/1",
      runStartedAt: at(updated - 60_000),
      updatedAt: at(updated),
    },
  }) as unknown as RunMessage;

async function pick(on: Connected, runId: number) {
  const id = await recordPick(db, {
    workspaceId: on.workspaceId,
    repositoryId: 1,
    context: {
      repo: "acme/app",
      runId,
      runAttempt: 1,
      workflow: "CI",
      workflowPath: null,
      ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
      startedBy: { id: 2, login: "someone" },
      triggeredBy: null,
    },
    jobName: "relay-test / RelayRunner",
    pickJobId: "relay-a",
    decision: {
      runner: "rr-aaaaaaaaaaaa",
      step: "machine",
      skipped: [{ key: "github", reason: "off" }],
      notInOrder: [],
    } as never,
    reason: null,
  });
  await recordRelays(db, "relay-test / RelayRunner", [{ id: id!, pickJobId: "relay-a" }]);
  return id!;
}

/** What a routed run writes, start to finish. */
async function routedRun(on: Connected) {
  const id = (ids += 10);
  await pick(on, id + 1);
  await recordWorkflowRun(db, runMessage(on, id + 1, "in_progress", NOW - 2 * HOUR_MS));
  await deliverJob(on, jobMessage(on, id, "queued"));
  await setJobMachine(db, id, on.machineId);
  await recordEvent(db, {
    workspaceId: on.workspaceId,
    type: "job.routed",
    data: {},
    jobId: id,
    actorUserId: on.userId,
  });
  await deliverJob(on, jobMessage(on, id, "in_progress"));
  await deliverJob(on, jobMessage(on, id, "completed"));
  await setJobUsage(db, id, { cpuSeconds: 12.5, peakMemoryBytes: 5_000_000_000 } as never);
  await recordWorkflowRun(db, runMessage(on, id + 1, "completed"));
  return id;
}

test("everything a routed run writes is copied, whatever order the messages come in", async () => {
  const on = await connected();
  await routedRun(on);
  const messages = queued.splice(0);
  expect((await deliver(messages)).every((result) => result === "copied")).toBe(true);
  const rows = await expectSame();
  for (const table of tables) expect(rows[getTableName(table)]!.length).toBeGreaterThan(0);

  // Late, repeated and out of order.
  await deliver(messages.toReversed());
  await deliver([messages[0]!, messages[0]!]);
  await expectSame();
});

test("a later change or delete is copied too", async () => {
  const on = await connected();
  const id = await routedRun(on);
  await drain();
  await clearJobMachine(db, id, on.machineId);
  // One that was queued when it turned out to be skipped, which D1 drops.
  const skipped = (ids += 10);
  await deliverJob(on, jobMessage(on, skipped, "queued"));
  await drain();
  await deliverJob(on, jobMessage(on, skipped, "completed", { conclusion: "skipped" }));
  await claimRunnerJobs(db, {
    id: on.machineId,
    installationId: on.installationId,
    name: "runner-1",
    githubRepositoryId: null,
  });
  await drain();
  const rows = await expectSame();
  expect(rows.job_timing!.some((row) => row.includes(String(skipped)))).toBe(false);
  expect(rows.job_timing!.find((row) => row.includes(`"id":${id}`))).toContain(on.machineId);
});

test("jobs keep being saved while Postgres is down, and are copied once it's back", async () => {
  const on = await connected();
  const id = await routedRun(on);
  const messages = queued.splice(0);
  const down = await deliver(messages, { HISTORY: DOWN });
  expect(new Set(down)).toEqual(new Set(["retried"]));
  const stored = await db.select().from(d1Schema.jobTiming);
  expect(stored.some((row) => row.id === id && row.completedAt !== null)).toBe(true);
  // The queue brings the same messages back.
  expect(new Set(await deliver(messages, { attempts: 2 }))).toEqual(new Set(["copied"]));
  await expectSame();
});

test("the write goes through when the queue refuses the copy, or there's no queue", async () => {
  send.mockRejectedValueOnce(new Error("queue is down"));
  copyToHistory({ jobTiming: [1] });
  await vi.waitFor(() =>
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain(
      "history.copy_not_queued",
    ),
  );
  expect(queued).toEqual([]);
  // Production, until it has a history database.
  delete bindings.HISTORY_COPY;
  send.mockClear();
  copyToHistory({ jobTiming: [1] });
  expect(send).not.toHaveBeenCalled();
});

test("many changed rows are split into messages the queue takes", async () => {
  const runs = Array.from({ length: 1_500 }, (_, i): [number, number] => [ids + i, 1]);
  const jobTiming = Array.from({ length: 1_200 }, (_, i) => ids + i);
  copyToHistory({ workflowRun: runs, jobTiming });
  const rows = queued.map((message) => (message.kind === "rows" ? message.rows : {}));
  expect(rows.length).toBe(3);
  expect(rows.flatMap((each) => each.workflowRun ?? [])).toEqual(runs);
  expect(rows.flatMap((each) => each.jobTiming ?? [])).toEqual(jobTiming);
  for (const message of queued) expect(JSON.stringify(message).length).toBeLessThan(100_000);
});

test("a row Postgres won't take is retried alone, and reported when it runs out of retries", async () => {
  const on = await connected();
  const bad = (ids += 10);
  // Too big for its Postgres column, and D1 takes any whole number.
  const message = runMessage(on, bad, "completed");
  message.run.pullRequestNumber = 3_000_000_000;
  await recordWorkflowRun(db, message);
  const refused = queued.splice(0);
  await routedRun(on);
  const rest = queued.splice(0);
  const results = await deliver([...refused, ...rest]);
  expect(results).toEqual([...refused.map(() => "retried"), ...rest.map(() => "copied")]);

  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await deliver(refused, { attempts: MAX_COPY_RETRIES + 1 });
  expect(JSON.stringify(error.mock.calls)).toContain("history.copy_dropped");
});

// The app's own table would refuse this row too (docs/postgres.md).
test.skipIf(testing.onPostgres)(
  "a message that names a bad row is split until only that row is left",
  async () => {
    const on = await connected();
    const good = [await routedRun(on), await routedRun(on), await routedRun(on)];
    // Longer than a Postgres index entry can be, and random so it doesn't compress.
    const name = Array.from({ length: 200 }, () => crypto.randomUUID()).join("");
    const bad = (ids += 10);
    await deliverJob(on, jobMessage(on, bad, "completed", { name }));
    queued.length = 0;
    let messages: HistoryMessage[] = [
      { kind: "rows", rows: { jobTiming: [good[0]!, bad, good[1]!, good[2]!] } },
    ];
    // Each round's halves come back from the queue.
    for (let round = 0; round < 4 && messages.length; round++) {
      await deliver(messages);
      messages = queued.splice(0);
    }
    const copied = await withHistoryDb(history, (pg) => pg.select().from(historySchema.jobTiming));
    expect(copied.map((row) => row.id).toSorted()).toEqual(good.toSorted());
  },
);

test("a failed copy keeps people's names out of the logs", async () => {
  const on = await connected();
  await recordEvent(db, {
    workspaceId: on.workspaceId,
    type: "member.joined",
    data: { name: "Dana Doe", email: "dana@example.com", role: "member", via: "invite" } as never,
    actorUserId: on.userId,
  });
  await withHistoryDb(history, (pg) =>
    pg.execute("alter table activity_event rename column data to hidden"),
  );
  try {
    expect(await deliver(queued.splice(0), { attempts: MAX_COPY_RETRIES + 1 })).toEqual([
      "retried",
    ]);
  } finally {
    await withHistoryDb(history, (pg) =>
      pg.execute("alter table activity_event rename column hidden to data"),
    );
  }
  const lines = JSON.stringify(
    [console.log, console.info, console.warn, console.error].map(
      (log) => vi.mocked(log).mock.calls,
    ),
  );
  expect(lines).toContain("history.copy_dropped");
  expect(lines).toContain("does not exist");
  expect(lines).not.toContain("dana@example.com");
});

test("a redelivered webhook queues the copy again", async () => {
  const on = await connected();
  const done = jobMessage(on, (ids += 10), "completed");
  await deliverJob(on, done);
  // The Worker stopped before the first copy was sent.
  queued.length = 0;
  await deliverJob(on, done);
  await drain();
  expect((await expectSame()).job_timing).toHaveLength(1);
});

test("deletes that never arrived are repeated by the hourly cleanup", async () => {
  const gone = await connected();
  const left = await connected();
  const kept = await connected();
  for (const on of [gone, left, kept]) await routedRun(on);
  await drain();
  await tidyHistory(env, NOW);
  expect(queued).toEqual([]);
  await forgetInstallation(env, db, gone.installationId);
  await removeUser(env, db, left.userId);
  queued.length = 0;
  await tidyHistory(env, NOW);
  expect(queued.map((message) => message.kind)).toEqual(
    expect.arrayContaining(["installations_deleted", "users_deleted"]),
  );
  await drain();
  await expectSame();
  // Nothing is left to repeat.
  await tidyHistory(env, NOW);
  expect(queued).toEqual([]);
});

test("deleting an installation deletes its rows, and only its own", async () => {
  const gone = await connected();
  const kept = await connected();
  await routedRun(gone);
  const keptJob = await routedRun(kept);
  const before = queued.splice(0);
  await deliver(before);
  await forgetInstallation(env, db, gone.installationId);
  await drain();
  const rows = await expectSame();
  expect(rows.job_timing).toHaveLength(1);
  expect(rows.job_timing![0]).toContain(String(keptJob));
  // Copies still on their way when it was deleted don't bring its rows back.
  await deliver(before);
  await expectSame();
});

test("an installation that comes back under the same id keeps its new rows", async () => {
  const on = await connected();
  await routedRun(on);
  await drain();
  await forgetInstallation(env, db, on.installationId);
  const forget = queued.splice(0);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await db.insert(d1Schema.githubInstallation).values({
    id: on.installationId,
    accountId: on.installationId,
    accountLogin: "back",
    accountType: "Organization",
  });
  await deliverJob(on, jobMessage(on, (ids += 10), "queued"));
  await drain();
  // The delete arrives last.
  await deliver(forget);
  await expectSame();
});

test("deleting a user takes their name and machines off the rows that stay", async () => {
  const on = await connected();
  await routedRun(on);
  await recordEvent(db, {
    workspaceId: on.workspaceId,
    type: "member.joined",
    data: { name: "Dana Doe", email: "dana@example.com", role: "member", via: "invite" } as never,
    actorUserId: on.userId,
  });
  await drain();
  await removeUser(env, db, on.userId);
  await drain();
  const rows = await expectSame();
  expect(JSON.stringify(rows.activity_event)).not.toContain("dana@example.com");
});

test("the hourly cleanup drops what D1's drops", async () => {
  const on = await connected();
  await routedRun(on);
  for (const days of [8, 61, 63, 89, 95, 100]) {
    const start = NOW - days * DAY_MS;
    const id = (ids += 10);
    await deliverJob(on, jobMessage(on, id, "completed", {}, start));
    await recordWorkflowRun(db, runMessage(on, id + 1, "completed", start));
    // One GitHub never said finished.
    const open = (ids += 10);
    await deliverJob(on, jobMessage(on, open, "queued", {}, start));
    await env.DB.prepare("update job_timing set created_at = ? where id = ?")
      .bind(start, open)
      .run();
    const decision = await pick(on, id + 1);
    await env.DB.prepare("update route_decision set created_at = ? where id = ?")
      .bind(start, decision)
      .run();
  }
  // Events are numbered in order of time.
  for (const [days, type] of [
    [100, "machine.connected"],
    [99, "job.routed"],
    [98, "machine.connected"],
    [50, "machine.connected"],
  ] as const)
    await recordEvent(db, {
      workspaceId: (await connected()).workspaceId,
      type,
      data: type === "job.routed" ? {} : { machineName: "mini", runnerVersion: null },
      occurredAt: new Date(NOW - days * DAY_MS),
    } as never);
  await drain();
  const before = await expectSame();
  await purgeOldJobTimings(db, NOW);
  await purgeOldWorkflowRuns(db, NOW);
  await purgeOldActivity(db, NOW);
  await tidyHistory(env, NOW);
  const after = await expectSame();
  for (const table of ["job_timing", "workflow_run", "workflow_job", "route_decision"])
    expect(after[table]!.length).toBeLessThan(before[table]!.length);
});

test("the hourly comparison finds a missing row and a stale one, and copies them again", async () => {
  const on = await connected();
  const id = await routedRun(on);
  await drain();
  const compare = () =>
    withHistoryDb(history, (pg) => compareHistory(db, pg, NOW - 3 * HOUR_MS, NOW + HOUR_MS));
  expect(await compare()).toEqual({ same: true, differ: {} });
  // Changes nobody queued a copy for.
  await env.DB.prepare("update job_timing set updated_at = updated_at + 1 where id = ?")
    .bind(id)
    .run();
  await env.DB.prepare("update workflow_job set machine_id = null where id = ?").bind(id).run();
  expect(Object.keys((await compare()).differ).toSorted()).toEqual(["job_timing", "workflow_job"]);
  await env.DB.prepare("delete from workflow_run where id = ?")
    .bind(id + 1)
    .run();
  expect(Object.keys((await compare()).differ).toSorted()).toEqual([
    "job_timing",
    "workflow_job",
    "workflow_run",
  ]);
  await drain();
  await expectSame();
  expect(await compare()).toEqual({ same: true, differ: {} });
});

/** Runs the backfill to its end, as the cron and the queue would. Answers how many messages it took. */
async function backfill() {
  await startBackfill(env);
  let messages = 0;
  while (queued.length) {
    messages += queued.length;
    expect(messages).toBeLessThan(1_000);
    await drain();
  }
  return messages;
}

const progress = () =>
  withHistoryDb(history, async (pg) =>
    Object.fromEntries((await pg.select().from(historyBackfill)).map((row) => [row.step, row])),
  );

test("rows from before copying began are copied page by page, then compared", async () => {
  const on = await connected();
  for (let i = 0; i < 3; i++) await routedRun(on);
  // More than two pages, and a second attempt, which has the same id.
  await env.DB.prepare(
    `with recursive n(i) as (select 1 union all select i + 1 from n where i < 2100)
     insert into activity_event (workspace_id, type, data, occurred_at)
     select ?, 'machine.connected', '{}', cast(? as bigint) + i from n`,
  )
    .bind(on.workspaceId, NOW - 5 * DAY_MS)
    .run();
  const again = runMessage(on, ids + 1, "completed");
  await recordWorkflowRun(db, { ...again, run: { ...again.run, runAttempt: 2 } });
  queued.length = 0;

  await backfill();
  const rows = await expectSame();
  expect(rows.activity_event!.length).toBe(2_103);
  expect(await progress()).toMatchObject({
    activity_event: { total: 2_103, done: true },
    workflow_run: { total: 4, done: true },
    route_decision: { total: 3, done: true },
    compare: { total: 0, done: true },
  });
  // Once it's done, the cron has nothing to start.
  await startBackfill(env, Date.now() + HOUR_MS);
  expect(queued).toEqual([]);
});

test("a consumer from before the backfill takes its message as nothing to copy", async () => {
  const on = await connected();
  await routedRun(on);
  const messages = asMessages([BACKFILL, ...queued.splice(0)]);
  await handleHistoryCopyBatch({ messages: messages as never }, env);
  for (const { ack } of messages) expect(ack).toHaveBeenCalledOnce();
  await expectSame();
});

test("the backfill carries on from where it stopped, and only one runs", async () => {
  const on = await connected();
  await routedRun(on);
  queued.length = 0;
  await startBackfill(env);
  expect(queued).toEqual([BACKFILL]);
  await drain();
  const started = await progress();
  expect(Object.keys(started)).toEqual(["workflow_job"]);

  // Postgres goes down. The page and other changes are retried, and nothing asks for the next page.
  const change: HistoryMessage = { kind: "rows", rows: { jobTiming: [1] } };
  const page = queued.shift()!;
  expect(queued).toEqual([BACKFILL]);
  expect(await deliver([page, change, ...queued.splice(0)], { HISTORY: DOWN })).toEqual([
    "retried",
    "retried",
    "copied",
  ]);
  expect(queued).toEqual([]);
  await deliver([page, change], { attempts: 2 });
  // The cron waits until it's sure that nothing is running.
  await startBackfill(env);
  expect(queued).toEqual([]);
  await startBackfill(env, Date.now() + 11 * 60_000);
  expect(queued).toEqual([BACKFILL]);
  while (queued.length) await drain();
  await expectSame();
  expect((await progress()).workflow_job).toEqual(started.workflow_job);
});

test("a row Postgres won't take doesn't stop the backfill", async () => {
  const on = await connected();
  const id = await routedRun(on);
  await routedRun(on);
  await env.DB.prepare(
    "update workflow_run set pull_request_number = 3000000000, github_updated_at = ? where id = ?",
  )
    .bind(NOW - 2 * DAY_MS, id + 1)
    .run();
  queued.length = 0;
  await startBackfill(env);
  // While the queue refuses the page with that row, the backfill doesn't move past it.
  await drain();
  await drain();
  expect(await progress()).toMatchObject({ job_timing: { done: true } });
  send.mockRejectedValueOnce(new Error("Too Many Requests"));
  await drain();
  expect(queued).toEqual([]);
  expect((await progress()).workflow_run).toBeUndefined();

  await startBackfill(env, Date.now() + HOUR_MS);
  let refused = 0;
  for (let i = 0; queued.length; i++) {
    expect(i).toBeLessThan(1_000);
    refused += (await drain()).filter((result) => result === "retried").length;
  }
  expect(refused).toBeGreaterThan(0);
  const runs = await withHistoryDb(history, (pg) => pg.select().from(historySchema.workflowRun));
  expect(runs.length).toBe(1);
  // The comparison gives up on the hours with that row, and says so.
  expect(await progress()).toMatchObject({
    workflow_run: { done: true },
    activity_event: { done: true },
    compare: { total: 1, done: true },
  });
});

test("a large installation's rows go a batch at a time, and newer rows stay", async () => {
  const on = await connected();
  const kept = await routedRun(on);
  await drain();
  // More than one batch, all made before the delete.
  await withHistoryDb(history, async (pg) => {
    const columns = Object.values(getTableColumns(historySchema.jobTiming)).map((c) => c.name);
    const values = columns.map((name) =>
      name === "id" ? "id - n" : name === "created_at" ? "1" : `"${name}"`,
    );
    await pg.execute(
      sql.raw(`insert into job_timing (${columns.map((name) => `"${name}"`).join()})
        select ${values.join()} from job_timing cross join generate_series(1, 6000) as n`),
    );
  });
  expect(
    await deliver([
      {
        kind: "installations_deleted",
        installationIds: [on.installationId],
        workspaceIds: [],
        at: 1000,
      },
    ]),
  ).toEqual(["copied"]);
  const left = await withHistoryDb(history, (pg) =>
    pg.select({ id: historySchema.jobTiming.id }).from(historySchema.jobTiming),
  );
  expect(left).toEqual([{ id: kept }]);
});
