import type { Client } from "pg";
import { withPgClient } from "../db/pg-client.ts";
import type { Bindings } from "../env.ts";
import { log } from "../log.ts";
import { IS_USED, PACE, sleep, STATE, Superseded, TURN } from "./run.ts";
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

/** Workers from before the switch can go on this long, and D1 refuses their writes until then. */
const OLD_WORKERS_MS = 15 * 60_000;
/** How long to wait for another request that's finishing the copy. */
const WAIT_MS = 25_000;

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
  readonly holder = `finish ${crypto.randomUUID()}`;
  /** Short, because the app waits for it when a request stopped halfway. */
  protected readonly leaseMs = 20_000;

  constructor(d1: D1Database, client: Client) {
    // Nothing else can use D1's time, because the app is waiting.
    super(d1, client, { ...PACE, restFactor: 0, slowMs: Infinity }, true);
  }

  async finishOrWait() {
    const until = Date.now() + WAIT_MS;
    for (;;) {
      const to = await this.copyingTo();
      if (to === "d1") return true;
      if (!to) await this.startState();
      // D1 is left to the request that's finishing, which reads the last changes from it.
      if (!(await this.isFinishing())) {
        // After a reset there's nothing to copy.
        const isEmpty = !(await this.read(IS_USED)).rows[0]!.used;
        // Asked before taking the lease, so the copier can go on until it's ready.
        const problem = await this.unready(isEmpty);
        if (problem) return this.refuse(problem);
        if (await this.takeOver()) return this.finishNow(isEmpty);
      }
      if (Date.now() > until) return false;
      await sleep(250);
    }
  }

  private async copyingTo() {
    const { rows: made } = await this.client.query("select to_regclass('d1_copy.state') as state");
    if (!made[0].state) return null;
    const { rows } = await this.client.query("select copying_to from d1_copy.state");
    return rows[0]?.copying_to as "d1" | "postgres" | null;
  }

  /** Nothing was ever copied. One request at a time, because two can't make the same schema at once. */
  private async startState() {
    await this.client.query(
      `begin; select pg_advisory_xact_lock(hashtext('d1_copy')); ${STATE}
        update d1_copy.state set copying_to = 'postgres' where copying_to is null; commit`,
    );
  }

  /** Whether another request holds the lease. */
  private async isFinishing() {
    const { rowCount } = await this.client.query(
      "select 1 from d1_copy.state where holder like 'finish %' and held_until >= $1",
      [Date.now()],
    );
    return rowCount === 1;
  }

  /** Takes the lease from the copier, which stops at its next step, but not from another request. */
  private async takeOver() {
    const now = Date.now();
    const { rowCount } = await this.client.query(
      `update d1_copy.state set holder = $1, held_until = $2
        where copying_to = 'postgres' and (held_until < $3 or holder is null or holder not like 'finish %')`,
      [this.holder, now + this.leaseMs, now],
    );
    return rowCount === 1;
  }

  private async finishNow(isEmpty: boolean) {
    const started = Date.now();
    try {
      if (!isEmpty) {
        await this.ask(() => this.d1.prepare(stopD1(crypto.randomUUID())).run());
        while (await this.copyChanges());
        // Rows that swapped a unique value can need another try.
        for (let tries = 0; tries < 3; tries += 1) await this.retryLeftovers();
        // Again, now that nothing can change: the old copier may have found something since.
        const problem = await this.unready(isEmpty);
        if (problem) throw new Error(`The copy to Postgres can't be finished: ${problem}`);
        await this.moveSequences();
      }
      await this.turn(isEmpty);
    } catch (error) {
      await this.letD1Go(error);
      throw error;
    } finally {
      await this.release();
    }
    log.info("postgres_copy.finished", "the app goes on in Postgres", {
      ...this.total,
      durationMs: Date.now() - started,
    });
    return true;
  }

  /** Why the copy can't be finished within seconds, if it can't. */
  private async unready(isEmpty: boolean) {
    const { rows } = await this.client.query(
      "select to_regclass('app_migrations.foreign_key') as keys, closing from d1_copy.state",
    );
    if (!rows[0].keys) return "app_migrations.foreign_key is missing";
    if (isEmpty) return undefined;
    if (!rows[0].closing) return "not every table's changes are listed yet";
    const { tablesLeft, leftovers, missed } = await this.status();
    if (tablesLeft.length || leftovers.length || missed.length)
      return JSON.stringify({ tablesLeft, leftovers, missed });
    if (await this.countOldColumns()) return "a table got a new column";
    const { rows: triggers } = await this.read(
      "select name from sqlite_master where type = 'trigger' and name glob 'postgres_copy_*'",
    );
    const made = new Set(triggers.map(({ name }) => name));
    if (!TABLES.every((table) => [...triggersOf(table).keys()].every((name) => made.has(name))))
      return "not every change to D1 was listed";
    return undefined;
  }

  private refuse(reason: string) {
    log.warn("postgres_copy.unready", "the app can't go on in Postgres yet", { reason });
    return false;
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
      await this.client.query(TURN, ["d1"]);
      // Copying back starts by letting D1 take writes again, so it waits for the old Workers.
      await this.client.query(
        "update d1_copy.state set holder = null, held_until = 0, paused_until = $1",
        [isEmpty ? 0 : Date.now() + OLD_WORKERS_MS],
      );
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
