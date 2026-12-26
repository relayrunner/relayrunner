import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestD1, overloadedD1 } from "../testing-d1.ts";
import { isOverloaded, isRetryable } from "./errors.ts";
import {
  outlastOverload,
  retryOverloadedReads,
  retryRepeatable,
  retryObjectCall,
  withoutOutlasting,
} from "./retry.ts";

const OVERLOADED = new Error("D1 DB is overloaded. Requests queued for too long.");

// A test D1 whose statements fail with `error` the first `failures` times they run.
function flakyD1(failures: number, error = OVERLOADED) {
  const d1 = createTestD1();
  let left = failures;
  const prepare = d1.prepare.bind(d1);
  d1.prepare = (sql) => {
    const statement = prepare(sql);
    const bind = statement.bind.bind(statement);
    statement.bind = (...values) => {
      const bound = bind(...values);
      const all = bound.all.bind(bound);
      bound.all = (() => (left-- > 0 ? Promise.reject(error) : all())) as typeof bound.all;
      return bound;
    };
    return statement;
  };
  return d1;
}

describe("retryOverloadedReads", () => {
  afterEach(() => vi.useRealTimers());

  async function read(d1: D1Database) {
    vi.useFakeTimers();
    const result = retryOverloadedReads(d1).prepare("select ? as n").bind(1).all();
    const settled = result.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.runAllTimersAsync();
    return settled;
  }

  it("retries a read D1 turned away until it lands", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const outcome = await read(flakyD1(2));
    expect(outcome).toMatchObject({ value: { results: [{ n: 1 }] } });
  });

  it("gives up after the last retry", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await read(flakyD1(3))).toEqual({ error: OVERLOADED });
  });

  it("retries D1's transient internal errors too", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const internal = new Error("D1_ERROR: internal error; reference = abc123");
    const outcome = await read(flakyD1(1, internal));
    expect(outcome).toMatchObject({ value: { results: [{ n: 1 }] } });
  });

  it("doesn't retry other errors", async () => {
    const other = new Error("D1_ERROR: no such table: nope");
    expect(await read(flakyD1(1, other))).toEqual({ error: other });
  });

  it("leaves writes alone", async () => {
    const d1 = flakyD1(1);
    const write = retryOverloadedReads(d1).prepare("insert into nope values (?)").bind(1).all();
    await expect(write).rejects.toBe(OVERLOADED);
  });

  it("keeps statements batchable", async () => {
    const d1 = retryOverloadedReads(createTestD1());
    const [first] = await d1.batch([d1.prepare("select ? as n").bind(7)]);
    expect(first!.results).toEqual([{ n: 7 }]);
  });
});

describe("outlastOverload", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.useRealTimers());

  // One read while D1 is overloaded for `ms`.
  async function read(ms: number, until?: number) {
    const endsAt = Date.now() + ms;
    const d1 = retryOverloadedReads(overloadedD1(createTestD1(), () => endsAt));
    const result = outlastOverload(() => d1.prepare("select ? as n").bind(1).all(), until).catch(
      (error: Error) => error.message,
    );
    await vi.runAllTimersAsync();
    return result;
  }

  it("waits out an overload longer than a read's own retries", async () => {
    expect(await read(30_000)).toMatchObject({ results: [{ n: 1 }] });
  });

  it("gives up after 8 minutes, or at the caller's deadline", async () => {
    const startedAt = Date.now();
    expect(await read(Infinity)).toContain("overloaded");
    const tookMs = Date.now() - startedAt;
    expect(tookMs).toBeGreaterThan(7.9 * 60_000);
    expect(tookMs).toBeLessThan(8.5 * 60_000);
    expect(await read(30_000, Date.now() + 5000)).toContain("overloaded");
  });

  it("keeps the short retries for a read the caller can do without", async () => {
    const endsAt = Date.now() + 30_000;
    const d1 = retryOverloadedReads(overloadedD1(createTestD1(), () => endsAt));
    const startedAt = Date.now();
    const result = outlastOverload(() =>
      withoutOutlasting(() => d1.prepare("select 1").all()).catch(() => Date.now() - startedAt),
    );
    await vi.runAllTimersAsync();
    expect(await result).toBeLessThan(5000);
  });

  it("retries a repeatable write too", async () => {
    const write = vi.fn().mockRejectedValueOnce(OVERLOADED).mockResolvedValueOnce("saved");
    const saved = retryRepeatable<string>(write, "auto_job");
    await vi.runAllTimersAsync();
    expect(await saved).toBe("saved");
  });
});

describe("retryObjectCall", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.useRealTimers());

  async function call(error: unknown) {
    const object = vi.fn().mockRejectedValueOnce(error).mockResolvedValue("answer");
    const outcome = retryObjectCall<string>(object, "Router").catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    return { outcome: await outcome, calls: object.mock.calls.length };
  }

  it("calls again after a failure on Cloudflare's side, and says so", async () => {
    for (const error of [
      new Error("internal error; reference = abc123"),
      Object.assign(new Error("something new"), { retryable: true }),
    ])
      expect(await call(error)).toEqual({ outcome: "answer", calls: 2 });
  });

  it("stops at the deadline, with no short retries after it", async () => {
    const object = vi.fn().mockRejectedValue(new Error("internal error; reference = abc123"));
    const outcome = outlastOverload(() => retryObjectCall(object, "Router"), Date.now() - 1);
    await expect(outcome).rejects.toThrow("internal error");
    expect(object).toHaveBeenCalledTimes(1);
  });

  it("doesn't call an overloaded object again, or one that threw a bug", async () => {
    for (const error of [
      Object.assign(new Error("Durable Object is overloaded. Too many requests queued."), {
        retryable: true,
        overloaded: true,
      }),
      new TypeError("x is not a function"),
    ])
      expect(await call(error)).toEqual({ outcome: error, calls: 1 });
  });
});

describe("isOverloaded", () => {
  it("finds the overload under Drizzle's wrapper", () => {
    expect(isOverloaded(new Error("Failed query: select 1", { cause: OVERLOADED }))).toBe(true);
    expect(isOverloaded(new Error("D1_ERROR: no such table: nope"))).toBe(false);
  });
});

describe("isRetryable", () => {
  it("covers overloads and D1's transient errors, not query mistakes", () => {
    const internal = new Error("D1_ERROR: internal error; reference = abc123");
    expect(isRetryable(new Error("Failed query: select 1", { cause: internal }))).toBe(true);
    expect(isRetryable(OVERLOADED)).toBe(true);
    expect(isRetryable(new Error("D1_ERROR: Network connection lost."))).toBe(true);
    expect(isRetryable(new Error("D1_ERROR: no such table: nope"))).toBe(false);
    expect(isOverloaded(internal)).toBe(false);
  });

  it("covers Postgres going away, as pg and Hyperdrive say it", () => {
    // What Node throws when every address of a host refuses: no message, and no cause.
    const refused = Object.assign(new AggregateError([]), { code: "ECONNREFUSED" });
    for (const error of [
      refused,
      new Error("Connection terminated unexpectedly"),
      new Error("terminating connection due to administrator command"),
      new Error("the database system is starting up"),
      new Error("cannot execute UPDATE in a read-only transaction"),
      new Error("Failed to acquire a connection from the pool."),
    ])
      expect(isRetryable(error), String(error)).toBe(true);
    expect(isRetryable(new Error('relation "nope" does not exist'))).toBe(false);
  });
});
