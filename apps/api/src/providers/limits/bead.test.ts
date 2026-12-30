import { beforeEach, describe, expect, test, vi } from "vitest";
import { ProviderAuthError } from "../connections/billing/types.ts";
import { bead, type BeadAccount } from "./bead.ts";
import { limitsContext, noRoomFor } from "./testing.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const NOW = Date.now();

const account = (changes: Partial<BeadAccount> = {}): BeadAccount => ({
  suspended: false,
  labels: [
    { label: "bead-small", size: "small", usdPerMinute: 0.001 },
    { label: "bead", size: "medium", usdPerMinute: 0.002 },
  ],
  balance: { freeUsd: 1.5, reservedUsd: 0 },
  fullSizes: [],
  jobs: [],
  ...changes,
});
const limitsFor = (changes: Partial<BeadAccount>, label = "bead") =>
  bead.limitsFor(account(changes), { repo: "acme/app", label });
const noRoom = (changes: Partial<BeadAccount>, sent: string[], label: string) =>
  noRoomFor("bead", bead, account(changes), sent, label);

const queued = (changes: Partial<NonNullable<BeadAccount["jobs"]>[number]> = {}) => ({
  runId: 1,
  label: "bead",
  createdAt: new Date(NOW - 5 * 60_000),
  waiting: true,
  reason: null,
  ...changes,
});

describe("the credit it has", () => {
  test("a job fits until its full time limit isn't covered, counting the jobs just sent", () => {
    expect(noRoom({}, ["bead"], "bead")).toBeNull();
    // Jobs sent to other providers don't use bead's credit.
    expect(noRoom({}, ["bead", "depot-ubuntu-24.04"], "bead")).toBeNull();
    expect(noRoom({}, ["bead", "bead-small"], "bead")).toEqual({
      cause: "credit",
      needsUsd: 0.75,
      freeUsd: 0.375,
      totalUsd: 1.5,
    });
    expect(noRoom({}, ["bead", "bead-small"], "bead-small")).toBeNull();
  });

  test("jobs bead has waiting are ahead of it, and started ones are already set aside", () => {
    const jobs = [queued(), queued({ waiting: false })];
    expect(noRoom({ jobs }, [], "bead")).toBeNull();
    expect(noRoom({ jobs }, ["bead"], "bead")).toMatchObject({ freeUsd: 0 });
  });

  test("credit set aside for running jobs counts toward the total", () => {
    const balance = { freeUsd: 0, reservedUsd: 0.75 };
    expect(noRoom({ balance }, [], "bead")).toMatchObject({ totalUsd: 0.75 });
  });

  test("a snapshot's label costs what its size does", () => {
    const balance = { freeUsd: 0.5, reservedUsd: 0 };
    expect(noRoom({ balance }, [], "bead-small-snapshot-ci-rust")).toBeNull();
    expect(noRoom({ balance }, [], "bead-snapshot-ci-rust")).toMatchObject({
      needsUsd: 0.75,
    });
  });

  test("takes the job when bead didn't say", () => {
    expect(noRoom({ balance: null }, [], "bead")).toBeNull();
    expect(noRoom({ labels: [] }, [], "bead")).toBeNull();
  });
});

test("a size with no machine free is busy", () => {
  const fullSizes = ["medium"];
  expect(limitsFor({ fullSizes }).busy).toEqual({ room: { cause: "size" } });
  expect(limitsFor({ fullSizes }, "bead-small").busy).toBeUndefined();
  expect(limitsFor({ fullSizes: null }).busy).toBeUndefined();
});

test("a label with jobs left waiting for over a minute is busy", () => {
  const busy = (job: Parameters<typeof queued>[0], label = "bead") =>
    limitsFor({ jobs: [queued({ reason: "capacity", ...job })] }, label).busy;
  expect(busy({})).toEqual({ backlog: { jobs: 1, minutes: 1 } });
  expect(busy({}, "bead-small")).toBeUndefined();
  expect(busy({ createdAt: new Date(NOW - 30_000) })).toBeUndefined();
  expect(busy({ waiting: false })).toBeUndefined();
  expect(busy({ reason: null })).toBeUndefined();
  expect(busy({ reason: "insufficient_funds" })).toBeUndefined();
});

test("holds every job while suspended, and counts the jobs it can match", () => {
  expect(limitsFor({}).held).toBeUndefined();
  expect(limitsFor({ suspended: true })).toEqual({ held: { reason: "app_suspended" } });
  expect(limitsFor({ jobs: [queued(), queued({ runId: null })] }).seen).toHaveLength(1);
});

describe("readAccount", () => {
  const answers: Record<string, () => Response> = {};
  const fetcher = vi.fn(async (input: RequestInfo | URL) =>
    answers[new URL(String(input)).pathname]!(),
  );
  const read = () => bead.readAccount(limitsContext(fetcher, { organization: "acme" }));
  const connections = (account_login: string) => () =>
    json({
      connections: [{ installation_id: 70, account_login, suspended: false }],
      labels: [{ label: "bead", size: "medium", usd_per_minute: "0.002" }],
    });

  beforeEach(() => {
    fetcher.mockClear();
    Object.assign(answers, {
      "/ci/github/connections": connections("Acme"),
      "/billing/balance": () =>
        json({ tier: "funded", paid_available_usd: "4.5", reserved_usd: "0" }),
      "/pricing": () => json({ sizes: [{ id: "medium", admission_available: true }] }),
      "/ci/github/jobs": () => json({ jobs: [] }),
    });
  });

  test("reads the credit, sizes and the account's jobs", async () => {
    expect(await read()).toEqual({
      suspended: false,
      labels: [{ label: "bead", size: "medium", usdPerMinute: 0.002 }],
      balance: { freeUsd: 4.5, reservedUsd: 0 },
      fullSizes: [],
      jobs: [],
    });
  });

  test("a part bead doesn't answer leaves the others", async () => {
    answers["/pricing"] = () => json({}, 500);
    expect(await read()).toMatchObject({ fullSizes: null, balance: { freeUsd: 4.5 } });
  });

  test("an organization that doesn't run the account's jobs says nothing of them", async () => {
    answers["/ci/github/connections"] = connections("other");
    expect(await read()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(bead.limitsFor(null, { repo: "acme/app", label: "bead" })).toEqual({});
  });

  test("a refused key fails the read", async () => {
    answers["/ci/github/connections"] = () => json({ message: "Unauthorized" }, 401);
    await expect(read()).rejects.toThrow(ProviderAuthError);
  });
});
