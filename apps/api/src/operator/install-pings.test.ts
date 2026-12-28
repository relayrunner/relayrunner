import { eq, sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { toWebhookMessage } from "@relayrunner/github-webhooks";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { histogramOf } from "../ingest/job-histogram.ts";
import { processWebhook } from "../ingest/webhook-queue.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import { MAX_HOLD_MS, recentUsage } from "./install-pings.ts";
import { handleOperatorPingBatch } from "./operator-pings.ts";
import { queueInstallPing } from "./install-ping-queue.ts";
import type { OperatorPingMessage } from "./ping-queue.ts";

// The bindings ensureWorkspace and the pings read at module scope.
const { workerEnv } = vi.hoisted(() => ({ workerEnv: {} as Record<string, unknown> }));
vi.mock("cloudflare:workers", async (original) => ({
  ...(await original<object>()),
  env: workerEnv,
}));

const MINUTE = 60_000;
const octo = { id: 501, login: "octo", type: "User" };
const acme = { id: 71, slug: "acme-corp", name: "Acme <Corp>" };

let env: Env;
let db: Db;
let queued: { message: OperatorPingMessage; delaySeconds?: number }[] = [];
let posted: string[] = [];
let slackStatus = 200;
let nextId = 7_000;

beforeAll(async () => {
  env = {
    ...(await testing.createTestEnv()),
    OPERATOR_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x",
    // Forgetting an installation purges its Router.
    ROUTER: { getByName: () => ({ purge: async () => {} }) } as unknown as Env["ROUTER"],
  };
  db = createDb(env.DB);
});

beforeEach(async () => {
  queued = [];
  posted = [];
  slackStatus = 200;
  workerEnv.OPERATOR_PINGS = {
    send: async (message: OperatorPingMessage, options?: { delaySeconds?: number }) => {
      queued.push({ message, delaySeconds: options?.delaySeconds });
    },
  };
  await db.delete(schema.operatorInstallPing);
});

afterEach(() => {
  vi.useRealTimers();
  delete workerEnv.OPERATOR_PINGS;
});

function org(login: string) {
  nextId += 1;
  return {
    id: nextId,
    account: { id: nextId, login, type: "Organization" },
    repository_selection: "all",
  };
}

async function webhook(action: string, installation: object, rest: object = {}) {
  const message = toWebhookMessage("installation", crypto.randomUUID(), {
    action,
    installation,
    repositories: [],
    ...rest,
  });
  await processWebhook(env, message!);
}

/** Installs the App on an org `days` ago, with its install ping out of the way. */
async function installed(login: string, days = 18) {
  const installation = org(login);
  await webhook("created", installation, { sender: octo });
  await db
    .update(schema.workspace)
    .set({ createdAt: new Date(Date.now() - days * DAY_MS - MINUTE) })
    .where(eq(schema.workspace.installationId, installation.id));
  await db.delete(schema.operatorInstallPing);
  queued = [];
  return installation;
}

/** The queue delivers `messages`, all of them so far when left out. Returns the ones retried. */
async function deliver(messages = queued.map(({ message }) => message), now = Date.now()) {
  const retried: OperatorPingMessage[] = [];
  const batch = {
    queue: "relayrunner-operator-pings",
    messages: messages.map((body) => ({
      attempts: 1,
      body,
      ack() {},
      retry: () => retried.push(body),
    })),
  } as unknown as MessageBatch<OperatorPingMessage>;
  const fetcher = async (_url: unknown, init?: RequestInit) => {
    if (slackStatus === 200) posted.push((JSON.parse(String(init!.body)) as { text: string }).text);
    return new Response("", { status: slackStatus });
  };
  await handleOperatorPingBatch(batch, env, now, fetcher as typeof fetch);
  return retried;
}

const link = (login: string) => `*<https://github.com/${login}|${login}>*`;

async function rollup(
  installationId: number,
  step: string,
  jobs: number,
  waitMs: number,
  ago = HOUR_MS,
) {
  const hour = new Date(Math.floor((Date.now() - ago) / HOUR_MS) * HOUR_MS);
  await db.insert(schema.jobRollupHour).values({
    installationId,
    hour,
    runner: "machine:m1",
    provider: "",
    usageType: 0,
    public: 0,
    step,
    ran: 1,
    labels: "[]",
    runnerGroupName: "",
    jobs,
    waitHist: histogramOf(Array.from({ length: jobs }, () => waitMs)),
  });
  await db
    .insert(schema.jobRollupState)
    .values({ installationId, builtThrough: new Date() })
    .onConflictDoNothing();
}

describe("install and uninstall pings", () => {
  test("an enterprise's uninstalls post as one, with who did it and the last week", async () => {
    const orgs = [await installed("ent-a"), await installed("ent-b"), await installed("ent-c")];
    await rollup(orgs[0]!.id, "machine", 2_600, 90 * MINUTE);
    await rollup(orgs[1]!.id, "github", 400, 5_000);
    await rollup(orgs[2]!.id, "", 50, 5_000);
    for (const installation of orgs)
      await webhook("deleted", installation, { sender: octo, enterprise: acme });
    expect(queued.map(({ delaySeconds }) => delaySeconds)).toEqual([120, 120, 120]);
    expect(await deliver()).toEqual([]);
    expect(posted).toEqual([
      expect.stringMatching(
        /^:wastebasket: App uninstalled from \*3 orgs\* after 18 days by .+\n> Last 7 days: 3K routed jobs\. The slowest 5% in ent-a waited about \d+ min or longer to start$/,
      ),
    ]);
    expect(posted[0]).toContain(
      `by ${link("octo")} (Acme &lt;Corp&gt; enterprise): ${link("ent-a")}, ${link("ent-b")}, ${link("ent-c")}`,
    );
    expect(await db.select().from(schema.operatorInstallPing)).toEqual([]);
  });

  test("without an enterprise, the same person's uninstalls post as one and others' don't", async () => {
    const mine = [await installed("solo-a", 3), await installed("solo-b", 20)];
    const theirs = await installed("other-org", 1);
    await webhook("deleted", mine[0]!, { sender: octo });
    await webhook("deleted", theirs, { sender: { id: 502, login: "hubot" } });
    await webhook("deleted", mine[1]!, { sender: octo });
    await deliver();
    expect(posted).toEqual([
      `:wastebasket: App uninstalled from the org ${link("other-org")} after 1 day by ${link("hubot")}`,
      `:wastebasket: App uninstalled from *2 orgs* after 3 to 20 days by ${link("octo")}: ${link("solo-a")}, ${link("solo-b")}`,
    ]);
  });

  test("names an enterprise or a person only beside the accounts they're true of", async () => {
    const [inside, outside] = [await installed("mix-in"), await installed("mix-out")];
    await rollup(inside.id, "machine", 10, 5_000);
    await webhook("deleted", inside, { sender: octo, enterprise: acme });
    await webhook("deleted", outside, { sender: octo });
    await deliver();
    // The one with no rollup is left out of the usage, and the line says so.
    expect(posted).toEqual([
      `:wastebasket: App uninstalled from *2 orgs* after 18 days by ${link("octo")}: ${link("mix-in")} (Acme &lt;Corp&gt; enterprise), ${link("mix-out")}\n> Last 7 days in 1 of the 2: 10 routed jobs`,
    ]);
  });

  test("a ping the queue refuses doesn't take its group with it", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const orgs = [await installed("refused-a"), await installed("refused-b")];
    await webhook("deleted", orgs[0]!, { sender: octo });
    workerEnv.OPERATOR_PINGS = {
      send: async () => {
        throw new Error("queue down");
      },
    };
    await webhook("deleted", orgs[1]!, { sender: octo });
    await deliver();
    expect(posted).toEqual([expect.stringContaining(link("refused-a"))]);
    error.mockRestore();
  });

  test("accounts that stand in for many people group nothing", async () => {
    const orgs = [await installed("ghosted-a"), await installed("ghosted-b")];
    for (const installation of orgs)
      await webhook("deleted", installation, { sender: { id: 10137, login: "ghost" } });
    await deliver();
    expect(posted).toHaveLength(2);
    expect(posted.join()).not.toContain("|ghost>");
  });

  test("an older one waits for the newest, but not past the longest hold", async () => {
    const orgs = [await installed("wait-a"), await installed("wait-b")];
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    await webhook("deleted", orgs[0]!, { sender: octo });
    vi.setSystemTime(start + MINUTE);
    await webhook("deleted", orgs[1]!, { sender: octo });
    const [first, second] = queued.map(({ message }) => message);
    await deliver([first!], start + 2 * MINUTE);
    expect(posted).toEqual([]);
    await deliver([first!], start + MAX_HOLD_MS);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("*2 orgs*");
    await deliver([second!], start + MAX_HOLD_MS);
    expect(posted).toHaveLength(1);
  });

  test("a failed post keeps the group for the retry, and a redelivered webhook posts nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const orgs = [await installed("retry-a"), await installed("retry-b")];
    for (const installation of orgs) await webhook("deleted", installation, { sender: octo });
    const held = await db.select().from(schema.operatorInstallPing);
    slackStatus = 500;
    const retried = await deliver();
    expect(retried).toEqual([queued[1]!.message]);
    slackStatus = 200;
    await deliver(retried);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("*2 orgs*");
    // Delivered again before the uninstall was recorded as done.
    const [{ data }] = held as [(typeof held)[number]];
    await queueInstallPing(db, data);
    await deliver();
    expect(posted).toHaveLength(1);
    error.mockRestore();
  });

  test("installs group too, and keep who installed it when the Setup URL got there first", async () => {
    const [first, second] = [org("new-a"), org("new-b")];
    // Any event but `created` makes the workspace without saying who installed it.
    await webhook("new_permissions_accepted", first, { sender: { id: 503, login: "someone" } });
    await webhook("created", first, { sender: octo, enterprise: acme });
    await webhook("created", second, { sender: octo, enterprise: acme });
    await webhook("suspend", second, { sender: octo });
    await deliver();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatch(
      /^:electric_plug: App installed on \*2 orgs\* by .+ \(Acme &lt;Corp&gt; enterprise\): \S+ \(all repos, <\S+\|admin page>\), /,
    );
    expect(posted[0]).toContain(link("octo"));
    // An event soon after doesn't announce it again.
    await webhook("unsuspend", second, { sender: octo });
    await deliver();
    expect(posted).toHaveLength(1);
  });

  test("pings one at a time when they can't be held", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const gone = await installed("early-a");
    await db.run(sql`alter table operator_install_ping rename to held_away`);
    try {
      await webhook("deleted", gone, { sender: octo });
      await webhook("created", org("early-b"), { sender: octo });
      expect(queued.map(({ message }) => message.kind)).toEqual(["text", "install"]);
      await deliver();
      expect(posted).toHaveLength(2);
    } finally {
      await db.run(sql`alter table held_away rename to operator_install_ping`);
      warn.mockRestore();
    }
  });
});

describe("recent usage", () => {
  test("counts the week's routed jobs, and needs enough of them to call waits slow", async () => {
    const { id } = await installed("usage-a");
    expect(await recentUsage(db, id)).toBeNull();
    await rollup(id, "machine", 5, MINUTE);
    await rollup(id, "machine", 100, MINUTE, 8 * DAY_MS);
    expect(await recentUsage(db, id)).toEqual({ routedJobs: 5, slowWaitMs: null });
    await rollup(id, "github", 30, MINUTE);
    const usage = await recentUsage(db, id);
    expect(usage!.routedJobs).toBe(35);
    expect(usage!.slowWaitMs! / MINUTE).toBeCloseTo(1, 0);
    // A rollup too far behind isn't made up for by scanning days of jobs.
    await db
      .update(schema.jobRollupState)
      .set({ builtThrough: new Date(Date.now() - 3 * DAY_MS) })
      .where(eq(schema.jobRollupState.installationId, id));
    expect(await recentUsage(db, id)).toBeNull();
  });
});
