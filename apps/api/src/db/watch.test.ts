import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withLogContext } from "../log.ts";
import { createTestD1, overloadedD1 } from "../testing-d1.ts";
import { traced } from "../tracing.ts";
import { retryOverloadedReads } from "./retry.ts";

const lines: Record<string, unknown>[] = [];
let hours = 0;
const send = vi.fn(async () => {});

beforeEach(() => {
  lines.length = 0;
  send.mockClear();
  // Test files share modules, so an earlier test may have pinged already: start past its quiet time.
  vi.useFakeTimers({ now: Date.now() + ++hours * 60 * 60_000 });
  (env as unknown as Record<string, unknown>).OPERATOR_PINGS = { send };
  vi.spyOn(console, "warn").mockImplementation((line: string) => {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed.event === "d1.slow_query") lines.push(parsed);
  });
});

afterEach(() => {
  delete (env as unknown as Record<string, unknown>).OPERATOR_PINGS;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A test D1 whose queries each take `ms`. */
function slowD1(ms: number) {
  const d1 = createTestD1();
  const slow = (statement: D1PreparedStatement) => {
    const bind = statement.bind.bind(statement);
    statement.bind = (...values) => slow(bind(...values));
    const all = statement.all.bind(statement);
    statement.all = (async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return all();
    }) as typeof statement.all;
    return statement;
  };
  return { ...d1, prepare: (sql: string) => slow(d1.prepare(sql)) } as D1Database;
}

async function settle(work: Promise<unknown>) {
  const done = work.catch(() => {});
  await vi.runAllTimersAsync();
  await done;
}

it("logs a slow query with what ran it, and leaves quick ones out", async () => {
  const read = (ms: number) =>
    withLogContext({ work: "task:signals" }, () =>
      retryOverloadedReads(slowD1(ms)).prepare("select ? as n\n from (select 1)").bind(7).all(),
    );
  await settle(read(900));
  expect(lines).toEqual([]);
  await settle(read(2500));
  expect(lines).toMatchObject([
    {
      work: "task:signals",
      result: "ok",
      durationMs: 2500,
      session: false,
      query: "select ? as n from (select 1)",
    },
  ]);
  expect(JSON.stringify(lines)).not.toContain("7,");
  expect(send).not.toHaveBeenCalled();
});

it("logs reads, writes and batches D1 turned away, and pings operators once", async () => {
  const until = Date.now() + 60_000;
  const broken = overloadedD1(createTestD1(), () => until);
  const batch = () => Promise.reject(new Error("D1_ERROR: D1 DB is overloaded."));
  const d1 = retryOverloadedReads({ ...broken, batch } as unknown as D1Database);
  await settle(d1.prepare("select 1 from machine").all());
  await settle(d1.prepare("insert into user values (?)").bind(1).run());
  await settle(d1.batch([d1.prepare("update workspace set name = ?").bind("a")]));
  // The read's own two retries, then the write and the batch, which aren't retried.
  expect(lines.map((line) => [line.table, line.result, line.statements])).toEqual([
    ["machine", "overloaded", undefined],
    ["machine", "overloaded", undefined],
    ["machine", "overloaded", undefined],
    ["user", "overloaded", undefined],
    ["workspace", "overloaded", 1],
  ]);
  expect(lines.at(-1)).toMatchObject({ reason: "D1_ERROR: D1 DB is overloaded." });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: "d1_overload" }), {
    delaySeconds: 60,
  });
});

it("tries the ping again when the queue refused it", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  send.mockRejectedValueOnce(new Error("queue down"));
  const d1 = retryOverloadedReads(overloadedD1(createTestD1(), () => Infinity));
  await settle(d1.prepare("insert into user values (1)").run());
  await settle(d1.prepare("insert into user values (1)").run());
  await settle(d1.prepare("insert into user values (1)").run());
  expect(send).toHaveBeenCalledTimes(2);
});

it("says when a read replica may have run the query", async () => {
  const session = slowD1(1500);
  await settle(
    retryOverloadedReads({ ...session, getBookmark: () => null } as unknown as D1Database)
      .prepare("select 1")
      .all(),
  );
  expect(lines).toMatchObject([{ session: true }]);
});

it("names the work after the span around it, unless its entry point did", async () => {
  const run = () =>
    traced("pick.run", {}, () => retryOverloadedReads(slowD1(1500)).prepare("select 1").all());
  await settle(run());
  await settle(withLogContext({ work: "cron:sweepPicks" }, run));
  expect(lines.map((line) => line.work)).toEqual(["pick.run", "cron:sweepPicks"]);
});
