import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { RunloftBalance, RunloftJob } from "../connections/billing/runloft.ts";
import { ProviderAuthError } from "../connections/billing/types.ts";
import { runloft, type RunloftAccount } from "./runloft.ts";
import { limitsContext, noRoomFor } from "./testing.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const SMALL = "runloft-ubuntu-24.04";
const LARGE = "runloft-ubuntu-24.04-4cpu";

const account = (
  balance: Partial<RunloftBalance> = {},
  jobs: RunloftJob[] = [],
): RunloftAccount => ({
  balance: { creditUsd: 5, freeMinutes: 0, heldUsd: 0, waiting: [], blocked: null, ...balance },
  jobs,
});
const limitsFor = (balance: Partial<RunloftBalance> = {}, jobs: RunloftJob[] = []) =>
  runloft.limitsFor(account(balance, jobs), { repo: "acme/app", label: SMALL });
const noRoom = (balance: Partial<RunloftBalance>, sent: string[], label: string) =>
  noRoomFor("runloft", runloft, account(balance), sent, label);

/** How many jobs on `label` fit at once. */
function fits(label: string, balance: Partial<RunloftBalance>) {
  const sent: string[] = [];
  while (!noRoom(balance, sent, label)) sent.push(label);
  return sent.length;
}

describe("the balance it has", () => {
  test("as many jobs fit as Runloft's limits page says", () => {
    expect(fits(SMALL, { creditUsd: 0, freeMinutes: 3000 })).toBe(8);
    expect(fits(LARGE, { creditUsd: 0, freeMinutes: 3000 })).toBe(4);
    expect(fits(SMALL, { creditUsd: 5 })).toBe(4);
    expect(fits(LARGE, { creditUsd: 5 })).toBe(2);
    expect(fits(LARGE, { creditUsd: 2.16 })).toBe(1);
  });

  test("the short labels cost what the full ones do", () => {
    expect(fits("runloft-2cpu", { creditUsd: 5 })).toBe(4);
    expect(fits("runloft-4cpu", { creditUsd: 5 })).toBe(2);
  });

  test("running, waiting and just-sent jobs come first", () => {
    expect(noRoom({ heldUsd: 2.16 }, [], LARGE)).toBeNull();
    expect(noRoom({ heldUsd: 2.16 }, [SMALL], LARGE)).toEqual({
      cause: "credit",
      needsUsd: 2.16,
      freeUsd: expect.closeTo(1.76),
    });
    const waiting = [
      { vcpus: 2, jobs: 1 },
      { vcpus: 4, jobs: 1 },
    ];
    expect(noRoom({ waiting }, [], SMALL)).toBeNull();
    expect(noRoom({ waiting }, [], LARGE)).toMatchObject({
      freeUsd: expect.closeTo(1.76),
    });
    // Jobs sent to other providers don't use Runloft's balance.
    expect(noRoom({ heldUsd: 2.16 }, ["depot-ubuntu-24.04-4"], LARGE)).toBeNull();
  });
});

test("says when nothing starts at all", () => {
  expect(limitsFor().held).toBeUndefined();
  // A balance too low for one job is the job's to say, by its size.
  expect(limitsFor({ creditUsd: 0.5, blocked: "insufficient_balance" }).held).toBeUndefined();
  expect(limitsFor({ creditUsd: 0 }).held).toEqual({ reason: "out_of_credit" });
  // An unpaid balance comes off the free minutes.
  expect(limitsFor({ creditUsd: -1, freeMinutes: 100 }).held).toEqual({ reason: "out_of_credit" });
  expect(limitsFor({ blocked: "spend_limit_reached" }).held).toEqual({ reason: "spend_cap" });
  expect(limitsFor({ blocked: "banned" }).held).toEqual({ reason: "account_suspended" });
});

test("leaves out jobs the balance doesn't count yet", () => {
  const job = { owner: "acme", runId: 1, label: SMALL, queuedAt: new Date(5), unread: false };
  expect(limitsFor({}, [job, { ...job, unread: true }, { ...job, runId: null }]).seen).toEqual([
    { runId: 1, label: SMALL, seenAt: 5, done: false },
  ]);
});

describe("readAccount", () => {
  let answer: () => Response;
  const fetcher = vi.fn(async (input: RequestInfo | URL) =>
    new URL(String(input)).pathname.endsWith("/jobs") ? json({ items: [] }) : answer(),
  );
  const read = () =>
    runloft.readAccount(limitsContext(fetcher, { account: "42", organization: "acme" }));

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-29T12:00:00Z"), toFake: ["Date"] });
    fetcher.mockClear();
    answer = () => json({ creditCents: 450, freeMinutesLeft: 20, heldCents: 108 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("reads the account's balance and jobs", async () => {
    expect(await read()).toMatchObject({
      balance: { creditUsd: 4.5, freeMinutes: 20, heldUsd: 1.08 },
      jobs: [],
    });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      "https://runloft.dev/api/accounts/42/overview?month=2026-12",
      "https://runloft.dev/api/accounts/42/jobs?cursor=&status=",
    ]);
  });

  test("an outage, an answer without a balance or a refused token fails the read", async () => {
    answer = () => json({}, 500);
    await expect(read()).rejects.toThrow();
    answer = () => json({ creditCents: 450 });
    await expect(read()).rejects.not.toThrow(ProviderAuthError);
    answer = () => json({ error: "unauthorized", message: "Sign in required" }, 401);
    await expect(read()).rejects.toThrow(ProviderAuthError);
  });
});
