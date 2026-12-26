import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import {
  AGENT_REPORT_DAYS_PER_MINUTE,
  AGENT_REPORT_MAX_MS,
  AGENT_REPORT_REST,
  AGENT_REPORT_REST_MAX_MS,
  AGENT_REPORT_WAIT_MS,
  AGENT_REPORTS_AT_ONCE,
  AgentReports,
} from "./agent-reports.ts";
import { memoryState } from "./test-state.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const open = (state = memoryState()) => new AgentReports(state.ctx as never, {} as Env);

/** Asks for a turn for a report over `days` that runs until `end`. */
function ask(turns: AgentReports, days = 1) {
  const ended = Promise.withResolvers<void>();
  const report = vi.fn(() => ended.promise);
  return { report, end: ended.resolve, fail: ended.reject, took: turns.take(days, report) };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

test("runs a few reports at once, and the rest in the order they were asked for", async () => {
  const turns = open();
  const first = Array.from({ length: AGENT_REPORTS_AT_ONCE }, () => ask(turns));
  const next = ask(turns);
  const last = ask(turns);
  await settle();
  for (const { report } of first) expect(report).toHaveBeenCalledOnce();
  expect(next.report).not.toHaveBeenCalled();

  first[0]!.end();
  await settle();
  expect(next.report).toHaveBeenCalledOnce();
  expect(last.report).not.toHaveBeenCalled();

  // A report that fails, as when its caller went away, gives its turn back too.
  first[1]!.fail(new Error("disconnected"));
  await expect(first[1]!.took).rejects.toThrow("disconnected");
  await settle();
  expect(last.report).toHaveBeenCalledOnce();
  expect(await first[0]!.took).toBe("ran");
});

test("rests a turn in proportion to its report, without holding up the answer", async () => {
  const turns = open();
  const [quick, slow] = [ask(turns), ask(turns)];
  const [second, third] = [ask(turns), ask(turns)];
  await vi.advanceTimersByTimeAsync(2_000);
  quick!.end();
  expect(await quick!.took).toBe("ran");
  await vi.advanceTimersByTimeAsync(2_000 * AGENT_REPORT_REST - 1);
  expect(second!.report).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(second!.report).toHaveBeenCalledOnce();

  // However long a report took, its turn is back within the longest rest.
  await vi.advanceTimersByTimeAsync(12_000);
  slow!.end();
  await vi.advanceTimersByTimeAsync(AGENT_REPORT_REST_MAX_MS - 1);
  expect(third!.report).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(third!.report).toHaveBeenCalledOnce();
});

test("gives up on a turn that doesn't come, without losing it for later reports", async () => {
  const turns = open();
  const running = Array.from({ length: AGENT_REPORTS_AT_ONCE }, () => ask(turns));
  const late = ask(turns);
  await vi.advanceTimersByTimeAsync(AGENT_REPORT_WAIT_MS);
  expect(await late.took).toBe("busy");
  expect(late.report).not.toHaveBeenCalled();

  for (const { end } of running) end();
  await vi.advanceTimersByTimeAsync(AGENT_REPORT_REST_MAX_MS);
  const next = Array.from({ length: AGENT_REPORTS_AT_ONCE + 1 }, () => ask(turns));
  await settle();
  expect(next.map(({ report }) => report.mock.calls.length)).toEqual([1, 1, 0]);
});

test("takes a turn back from a report whose end is never heard", async () => {
  const turns = open();
  for (let i = 0; i < AGENT_REPORTS_AT_ONCE; i += 1) void ask(turns);
  await vi.advanceTimersByTimeAsync(AGENT_REPORT_MAX_MS + AGENT_REPORT_REST_MAX_MS);
  const next = ask(turns);
  await settle();
  expect(next.report).toHaveBeenCalledOnce();
});

test("counts the days its reports cover, and starts over a minute later", async () => {
  const state = memoryState();
  const turns = open(state);
  // One day short of the limit, so one more report fits, however long.
  const first = ask(turns, AGENT_REPORT_DAYS_PER_MINUTE - 1);
  const last = ask(turns, 62);
  await settle();
  expect(last.report).toHaveBeenCalledOnce();
  const over = ask(turns);
  expect(await over.took).toBe("days-used");
  expect(over.report).not.toHaveBeenCalled();

  first.end();
  last.end();
  // Idle, the object loses its memory, but not the count.
  const reopened = open(state);
  await settle();
  expect(await ask(reopened).took).toBe("days-used");

  await vi.advanceTimersByTimeAsync(60_000);
  const next = ask(reopened);
  await settle();
  expect(next.report).toHaveBeenCalledOnce();
});

test("a report whose days are gone by its turn passes the turn on", async () => {
  const turns = open();
  const running = Array.from({ length: AGENT_REPORTS_AT_ONCE }, () => ask(turns));
  const long = ask(turns, AGENT_REPORT_DAYS_PER_MINUTE);
  const waiting = [ask(turns), ask(turns)];
  running[0]!.end();
  await settle();
  expect(long.report).toHaveBeenCalledOnce();
  running[1]!.end();
  await settle();
  expect(await Promise.all(waiting.map(({ took }) => took))).toEqual(["days-used", "days-used"]);
  for (const { report } of waiting) expect(report).not.toHaveBeenCalled();
});

test("a report whose caller went away gives its days back", async () => {
  const turns = open();
  const gone = ask(turns, AGENT_REPORT_DAYS_PER_MINUTE);
  gone.fail(new Error("disconnected"));
  await expect(gone.took).rejects.toThrow("disconnected");
  const next = ask(turns);
  await settle();
  expect(next.report).toHaveBeenCalledOnce();
});
