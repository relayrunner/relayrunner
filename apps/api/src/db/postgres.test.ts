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
            at: 0,
          }),
        ),
      );
      expect(holds.filter((hold) => hold.placed)).toHaveLength(3);
      expect(await spendableMicros(db, workspaceId)).toBe(0);
    }
  });
});

describe.skipIf(!onPostgres)("a connection that drops", () => {
  beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));

  // A row to count with, and a database whose first connection drops at the statement that starts
  // with `text`: before Postgres gets it, after it has run it but before it can answer, or by
  // Postgres itself, as when it shuts down.
  async function dropsAt(text: string, when: "before" | "after" | "refused") {
    const env = await createTestEnv();
    await env.DB.prepare("insert into runner_release values ('1', 0)").run();
    let dropped = false;
    const { $client } = createDb(
      connectAgain(async (url) => {
        const client = await connect(url);
        const query = client.query.bind(client) as (query: unknown) => Promise<unknown>;
        return Object.assign(client, {
          query: async (statement: string | { text: string }) => {
            const sql = typeof statement === "string" ? statement : statement.text;
            if (dropped || !sql.startsWith(text)) return query(statement);
            dropped = true;
            if (when === "refused") return query("select pg_terminate_backend(pg_backend_pid())");
            if (when === "after") await query(statement);
            client.connection.stream.destroy();
            return query("select 1");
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
    const { count } = await dropsAt("select published_at", "before");
    expect(await count()).toBe(0);
  });

  test("a write that never reached Postgres runs again, once", async () => {
    const { batch, add, count } = await dropsAt("begin", "before");
    await batch([add(), add()]);
    expect(await count()).toBe(2);
  });

  test("a write Postgres shut down on runs again, once", async () => {
    for (const at of ["begin", "update"]) {
      const { add, count } = await dropsAt(at, "refused");
      await add().run();
      expect(await count()).toBe(1);
    }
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
    const { add, count } = await dropsAt("commit", "after");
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
    // Longer than the wait, so a query that's still running keeps it open.
    await Promise.all([query(), query()]);
    expect(clients).toEqual([{ closed: false }]);
    await vi.waitFor(() => expect(clients).toEqual([{ closed: true }]));
    await query();
    expect(clients).toEqual([{ closed: true }, { closed: false }]);
  });
});

describe.skipIf(!onPostgres)("trips to Postgres", () => {
  // What went out and what came back, in order, for a table with one row to count with.
  async function watched() {
    const env = await createTestEnv();
    await env.DB.prepare("insert into runner_release values ('1', 0)").run();
    const log: string[] = [];
    const db = connectAgain(async (url) => {
      const client = await connect(url);
      const query = client.query.bind(client) as (query: unknown) => Promise<unknown>;
      return Object.assign(client, {
        query: async (statement: string | { text: string }) => {
          const [verb] = (typeof statement === "string" ? statement : statement.text).split(" ");
          log.push(`${verb} sent`);
          return query(statement).finally(() => log.push(`${verb} answered`));
        },
      });
    });
    return {
      log,
      batch: (statements: D1PreparedStatement[]) => db.batch(statements),
      count: () => db.prepare("select published_at as n from runner_release").first("n"),
      add: () => db.prepare("update runner_release set published_at = published_at + 1"),
      slow: () =>
        db
          .prepare("update runner_release set version = version where pg_sleep(0.2) is not null")
          .run(),
      addAgain: () => db.prepare("insert into runner_release values ('1', 0)"),
    };
  }

  test("a write takes one, and a batch two", async () => {
    const { log, batch, add, count } = await watched();
    await add().run();
    expect(log.splice(0).join(", ")).toBe(
      "begin sent, update sent, commit sent, begin answered, update answered, commit answered",
    );
    await batch([add(), add()]);
    expect(log.join(", ")).toBe(
      "begin sent, begin answered, " +
        "update sent, update sent, commit sent, " +
        "update answered, update answered, commit answered",
    );
    expect(await count()).toBe(3);
  });

  test("a batch that fails halfway keeps nothing, and says what failed", async () => {
    const { batch, add, addAgain, count } = await watched();
    await expect(batch([add(), addAgain(), add()])).rejects.toThrow(/duplicate key/);
    expect(await count()).toBe(0);
    await add().run();
    expect(await count()).toBe(1);
  });

  test("reads share one, and don't wait for a slow write", async () => {
    const { log, slow, count } = await watched();
    const done: string[] = [];
    await Promise.all([
      slow().then(() => done.push("write")),
      Promise.all([count(), count()]).then(() => done.push("reads")),
    ]);
    expect(done).toEqual(["reads", "write"]);
    expect(log.filter((line) => line.startsWith("select")).slice(0, 2)).toEqual([
      "select sent",
      "select sent",
    ]);
  });
});
