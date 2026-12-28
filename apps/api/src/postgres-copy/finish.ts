import type { Client } from "pg";
import { withPgClient } from "../db/pg-client.ts";
import type { Bindings } from "../env.ts";
import { log } from "../log.ts";
import {
  FINISH_LEASE_MS,
  FINISH_PACE,
  finishHolder,
  IS_USED,
  OLD_WORKERS_MS,
  STATE,
  Superseded,
} from "./run.ts";
import { copyingTo } from "./state.ts";
import { ToPostgres } from "./to-postgres.ts";
import {
  CHANGES,
  STOP,
  stopD1,
  TABLES,
  triggersOf,
  WATCH_POSTGRES,
  watchInPostgres,
} from "./tables.ts";

/**
 * Finishes the copy to Postgres and turns it around, for the app to wait for before its first query
 * on Postgres (docs/postgres.md). Answers whether the app can go on there. Every request may call
 * this: one does the work, and the others wait for it.
 */
export async function finishCopy(bindings: Bindings) {
  return withPgClient(
    bindings.APP_DB!,
    () => {},
    (client) => new Finish(bindings.DB as D1Database, client).finishOrWait(),
  );
}

class Finish extends ToPostgres {
  readonly holder = finishHolder();
  protected readonly leaseMs = FINISH_LEASE_MS;

  constructor(d1: D1Database, client: Client) {
    super(d1, client, FINISH_PACE, true);
  }

  async finishOrWait() {
    if (!(await copyingTo(this.client))) await this.startState();
    // After a reset there's nothing to copy.
    let isEmpty = false;
    return this.oneFinishes({
      unready: async () => {
        isEmpty = !(await this.read(IS_USED)).rows[0]!.used;
        return this.unready(isEmpty);
      },
      finish: async () => {
        if (!isEmpty) {
          await this.ask(() => this.d1.prepare(stopD1(crypto.randomUUID())).run());
          await this.copyRest(() => this.unready(isEmpty));
        }
        await this.turn(isEmpty);
      },
      letGo: (reason) => this.letD1Go(reason),
    });
  }

  /** Nothing was ever copied. One request at a time, because two can't make the same schema at once. */
  private async startState() {
    await this.client.query(
      `begin; select pg_advisory_xact_lock(hashtext('d1_copy')); ${STATE}
        update d1_copy.state set copying_to = 'postgres' where copying_to is null; commit`,
    );
  }

  private async unready(isEmpty: boolean) {
    const { rows } = await this.client.query(
      "select to_regclass('app_migrations.foreign_key') as keys, closing, paused_until > $1 as paused from d1_copy.state",
      [Date.now()],
    );
    if (!rows[0].keys) return "app_migrations.foreign_key is missing";
    // Right after going back to D1, this can be a Worker from before.
    if (isEmpty) return rows[0].paused ? "copying waits" : undefined;
    if (!rows[0].closing) return "not every table's changes are listed yet";
    const unfinished = await this.unfinished();
    if (unfinished) return unfinished;
    const { rows: triggers } = await this.read(
      "select name from sqlite_master where type = 'trigger' and name glob 'postgres_copy_*'",
    );
    const made = new Set(triggers.map(({ name }) => name));
    if (!TABLES.every((table) => [...triggersOf(table).keys()].every((name) => made.has(name))))
      return "not every change to D1 was listed";
    return undefined;
  }

  /** All at once, so the app's first write to Postgres is already listed for D1. */
  private async turn(isEmpty: boolean) {
    const { rows: keys } = await this.client.query<{ sql: string }>(
      "select sql from app_migrations.foreign_key",
    );
    await this.transaction(async () => {
      await this.client.query(
        ["set local lock_timeout = '5s'", ...keys.map(({ sql }) => sql), WATCH_POSTGRES]
          .concat(TABLES.map(watchInPostgres))
          .join(";\n"),
      );
      // Copying back starts by letting D1 take writes again, so it waits for the old Workers.
      await this.handOver(isEmpty ? 0 : Date.now() + OLD_WORKERS_MS);
    });
  }

  /**
   * D1 takes writes again after a failure, unless the copy did turn around and only the answer was
   * lost, or another request took over. If this fails too, the copier's next run does it.
   */
  private async letD1Go(reason: unknown) {
    if (reason instanceof Superseded) return;
    try {
      await this.keepLease();
      const { rows } = await this.read(
        `select name from sqlite_master where type = 'trigger' and name glob '${STOP}*'`,
      );
      for (const { name } of rows)
        await this.ask(() => this.d1.prepare(`drop trigger if exists "${name}"`).run());
    } catch (error) {
      log.warn("postgres_copy.still_stopped", `${CHANGES} may still refuse D1's writes`, { error });
    }
  }
}
