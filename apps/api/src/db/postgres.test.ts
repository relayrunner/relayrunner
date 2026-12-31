import { beforeEach, describe, expect, test, vi } from "vitest";
import { placeHold, spendableMicros } from "../holds.ts";
import { connect, connectAgain } from "../testing-postgres.ts";
import { createTestEnv, onPostgres } from "../testing.ts";
import { createDb, schema } from "./index.ts";
import { toPostgresSql } from "./postgres.ts";

// The layer itself is tested by running the API's tests on Postgres (docs/postgres.md).
test.each([
  ["placeholders in order", "a = ? and b = ?", "a = $1 and b = $2"],
  ["numbered placeholders", "a = ?1 and b = ?12", "a = $1 and b = $12"],
  ["Drizzle's quotes", "select `id` from `user`", 'select "id" from "user"'],
  ["question marks in text and comments", "'it''s ?' || ? -- why?\n", "'it''s ?' || $1 -- why?\n"],
  [
    "an upsert's target without its table",
    'on conflict ("job"."run", "job"."id") do update set "n" = "job"."n" + ?',
    'on conflict ("run", "id") do update set "n" = "job"."n" + $1',
  ],
  [
    "ids the database picks, in every row",
    'insert into "event" ("id", "type") values (null, ?), (null, ?)',
    'insert into "event" ("id", "type") values (default, $1), (default, $2)',
  ],
  [
    "SQLite's own row ids and index hints",
    "select rowid from job indexed by job_idx where rowid > ?",
    "select ctid from job where ctid > $1",
  ],
])("translates %s", (_, sqlite, postgres) => {
  expect(toPostgresSql(sqlite)).toBe(postgres);
});

// D1 runs one query at a time. Postgres runs them side by side, one for each connection.
describe.skipIf(!onPostgres)("requests at the same time", () => {
  test("two holds never fit the same money", async () => {
    const db = createDb((await createTestEnv()).DB);
    // Several, since one race can end well by luck.
    const workspaces = ["a", "b", "c", "d", "e", "f", "g", "h"];
    await db.insert(schema.balanceCredit).values(
      workspaces.map((id) => ({
        id,
        workspaceId: id,
        githubAccountId: 77,
        amountMicros: 3_000,
        source: "stripe" as const,
        idempotencyKey: id,
        createdAt: new Date(0),
      })),
    );
    const connections = await Promise.all(Array.from({ length: 10 }, connectAgain));
    for (const workspaceId of workspaces) {
      const holds = await Promise.all(
        connections.map((connection, n) =>
          placeHold(createDb(connection), {
            holdId: `${workspaceId}-${n}`,
            requestId: null,
            workspaceId,
            provider: "mock",
            label: "label",
            amountMicros: 1_000,
            vcpus: 2,
            at: 0,
          }),
        ),
      );
      expect(holds.filter((hold) => hold.placed)).toHaveLength(3);
      expect(await spendableMicros(db, workspaceId)).toBe(0);
    }
  });
});

describe.skipIf(!onPostgres)("picks at the same time", () => {
  test.each([{ vcpus: 16 }, { jobs: 4 }, { startsPerHour: 4 }])(
    "never pass %o, across workspaces",
    async (limits) => {
      await createTestEnv();
      const connections = await Promise.all(Array.from({ length: 10 }, connectAgain));
      const holds = await Promise.all(
        connections.map((connection, n) =>
          placeHold(createDb(connection), {
            holdId: `h-${n}`,
            requestId: null,
            workspaceId: `w-${n}`,
            provider: "mock",
            label: "label",
            amountMicros: 0,
            vcpus: 4,
            at: 0,
            limits,
          }),
        ),
      );
      expect(holds.filter((hold) => hold.placed)).toHaveLength(4);
    },
  );
});

// What the layer gives pg for each trip (one-trip.ts).
type Sent = { queries: { text: string }[]; callback: (error: Error | null) => void };

describe.skipIf(!onPostgres)("a connection that drops", () => {
  beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));

  // A row to count with, and a database whose first connection drops at the first write or, with
  // `atRead`, the first read: before Postgres gets it, after it has saved it but before it can
  // answer, or by Postgres itself, as when it shuts down.
  async function drops(when: "before" | "after" | "refused", atRead = false) {
    const env = await createTestEnv();
    await env.DB.prepare("insert into runner_release values ('1', 0)").run();
    let dropped = false;
    const { $client } = createDb(
      connectAgain(async (url) => {
        const client = await connect(url);
        const query = client.query.bind(client) as (sent: unknown) => unknown;
        return Object.assign(client, {
          query: (sent: Sent) => {
            if (dropped || (sent.queries.length === 1) !== atRead) return query(sent);
            dropped = true;
            const { stream } = client.connection;
            if (when === "refused")
              sent.queries[1]!.text = "select pg_terminate_backend(pg_backend_pid())";
            if (when === "before") return void stream.destroy().once("close", () => query(sent));
            if (when === "after") {
              const answer = sent.callback;
              sent.callback = () => {
                stream.destroy();
                answer(new Error("Connection terminated unexpectedly"));
              };
            }
            return query(sent);
          },
        });
      }),
    );
    return {
      count: () => $client.prepare("select published_at as n from runner_release").first("n"),
      add: () => $client.prepare("update runner_release set published_at = published_at + 1"),
      batch: $client.batch,
    };
  }

  test("a read runs again on a new one", async () => {
    const { count } = await drops("before", true);
    expect(await count()).toBe(0);
  });

  test("a write that never reached Postgres runs again, once", async () => {
    const { batch, add, count } = await drops("before");
    await batch([add(), add()]);
    expect(await count()).toBe(2);
  });

  test("a write Postgres shut down on runs again, once", async () => {
    const { add, count } = await drops("refused");
    await add().run();
    expect(await count()).toBe(1);
  });

  test("a write the old primary refuses runs on the new one", async () => {
    const env = await createTestEnv();
    await env.DB.prepare("insert into runner_release values ('1', 0)").run();
    let opened = 0;
    const { $client } = createDb(
      connectAgain(async (url) => {
        const client = await connect(url);
        if ((opened += 1) === 1) await client.query("set default_transaction_read_only = on");
        return client;
      }),
    );
    await $client.prepare("update runner_release set published_at = 1").run();
    expect(opened).toBe(2);
  });

  test("a write that may have been committed doesn't", async () => {
    const { add, count } = await drops("after");
    await expect(add().run()).rejects.toThrow(/connection terminated/i);
    expect(await count()).toBe(1);
  });
});

describe.skipIf(!onPostgres)("a connection nothing uses", () => {
  test("closes, and the next query opens another", async () => {
    await createTestEnv();
    const clients: { closed: boolean }[] = [];
    const db = connectAgain(async (url) => {
      const client = await connect(url);
      const seen = { closed: false };
      clients.push(seen);
      return client.on("end", () => (seen.closed = true));
    }, 50);
    const query = () => db.prepare("select pg_sleep(?) is null as n").bind(0.1).first("n");
    // Longer than the wait, so a query that's still running keeps them open.
    await Promise.all([query(), query()]);
    expect(clients).toEqual([{ closed: false }, { closed: false }]);
    await vi.waitFor(() => expect(clients).toEqual([{ closed: true }, { closed: true }]));
    await query();
    expect(clients.at(-1)).toEqual({ closed: false });
    expect(clients).toHaveLength(3);
  });
});

describe.skipIf(!onPostgres)("trips to Postgres", () => {
  // Each trip's statements by their first word, for a table with one row to count with.
  async function watched() {
    const env = await createTestEnv();
    await env.DB.prepare("insert into runner_release values ('1', 0)").run();
    const trips: string[] = [];
    let opened = 0;
    const db = connectAgain(async (url) => {
      const client = await connect(url);
      const query = client.query.bind(client) as (sent: unknown) => unknown;
      opened += 1;
      return Object.assign(client, {
        query: (sent: Sent | string) => {
          const texts = typeof sent === "string" ? [sent] : sent.queries.map(({ text }) => text);
          trips.push(texts.map((text) => text.split(" ")[0]).join(" "));
          return query(sent);
        },
      });
    });
    const change = (set: string) => db.prepare(`update runner_release set published_at = ${set}`);
    return {
      trips,
      opened: () => opened,
      batch: (statements: D1PreparedStatement[]) => db.batch(statements),
      count: () => db.prepare("select published_at as n from runner_release").first("n"),
      add: () => change("published_at + 1"),
      addSlowly: () => change("published_at + 1 where pg_sleep(0.2) is not null"),
      addAgain: () => db.prepare("insert into runner_release values ('1', 0)"),
    };
  }

  test("a write takes one, and so does a batch", async () => {
    const { trips, batch, add, count } = await watched();
    await add().run();
    const [first, second] = await batch([add(), add()]);
    expect([first!.meta.changes, second!.meta.changes]).toEqual([1, 1]);
    expect(await count()).toBe(3);
    expect(trips).toEqual(["begin update commit", "begin update update commit", "select"]);
  });

  test("a batch that fails halfway keeps nothing, and says what failed", async () => {
    const { batch, add, addAgain, count } = await watched();
    await expect(batch([add(), addAgain(), add()])).rejects.toThrow(/duplicate key/);
    expect(await count()).toBe(0);
    await add().run();
    expect(await count()).toBe(1);
  });

  test("queries go out side by side, and a slow one holds up no other", async () => {
    const { opened, addSlowly, count } = await watched();
    const done: string[] = [];
    await Promise.all([
      addSlowly()
        .run()
        .then(() => done.push("write")),
      Promise.all([count(), count()]).then(() => done.push("reads")),
    ]);
    expect(done).toEqual(["reads", "write"]);
    expect(opened()).toBe(3);
  });

  test("writes to the same row that go out together all count", async () => {
    const { opened, add, count } = await watched();
    await Promise.all(Array.from({ length: 30 }, () => add().run()));
    expect(await count()).toBe(30);
    expect(opened()).toBe(5);
  });
});
