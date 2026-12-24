import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import {
  AGENT_REPORT_MAX_MS,
  AGENT_REPORT_WAIT_MS,
  AGENT_REPORTS_AT_ONCE,
  AgentReports,
} from "./agent-reports.ts";
import { memoryState } from "./test-state.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const open = () => new AgentReports(memoryState().ctx as never, {} as Env);

/** Asks for a turn for a report that runs until `end`. */
function ask(turns: AgentReports) {
  const ended = Promise.withResolvers<void>();
  const report = vi.fn(() => ended.promise);
  return { report, end: ended.resolve, fail: ended.reject, took: turns.take(report) };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

test("runs a few reports at once, and the rest in the order they were asked for", async () => {
  const turns = open();
  const first = Array.from({ length: AGENT_REPORTS_AT_ONCE }, () => ask(turns));
  const fifth = ask(turns);
  const sixth = ask(turns);
  await settle();
  for (const { report } of first) expect(report).toHaveBeenCalledOnce();
  expect(fifth.report).not.toHaveBeenCalled();

  first[0]!.end();
  await settle();
  expect(fifth.report).toHaveBeenCalledOnce();
  expect(sixth.report).not.toHaveBeenCalled();

  // A report that fails, as when its caller went away, gives its turn back too.
  first[1]!.fail(new Error("disconnected"));
  await expect(first[1]!.took).rejects.toThrow("disconnected");
  await settle();
  expect(sixth.report).toHaveBeenCalledOnce();
  expect(await first[0]!.took).toBe(true);
});

test("gives up on a turn that doesn't come, without losing it for later reports", async () => {
  const turns = open();
  const running = Array.from({ length: AGENT_REPORTS_AT_ONCE }, () => ask(turns));
  const late = ask(turns);
  await vi.advanceTimersByTimeAsync(AGENT_REPORT_WAIT_MS);
  expect(await late.took).toBe(false);
  expect(late.report).not.toHaveBeenCalled();

  for (const { end } of running) end();
  await settle();
  const next = Array.from({ length: AGENT_REPORTS_AT_ONCE + 1 }, () => ask(turns));
  await settle();
  expect(next.map(({ report }) => report.mock.calls.length)).toEqual([1, 1, 1, 1, 0]);
});

test("takes a turn back from a report whose end is never heard", async () => {
  const turns = open();
  for (let i = 0; i < AGENT_REPORTS_AT_ONCE; i += 1) void ask(turns);
  await vi.advanceTimersByTimeAsync(AGENT_REPORT_MAX_MS);
  const next = ask(turns);
  await settle();
  expect(next.report).toHaveBeenCalledOnce();
});
