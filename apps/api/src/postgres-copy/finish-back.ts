import type { Client } from "pg";
import { withPgClient } from "../db/pg-client.ts";
import type { Bindings } from "../env.ts";
import { log } from "../log.ts";
import {
  CHANGES_AT_ONCE,
  FINISH_LEASE_MS,
  FINISH_PACE,
  finishHolder,
  IS_USED,
  OLD_WORKERS_MS,
  Superseded,
  TURN,
} from "./run.ts";
import { copyingTo } from "./state.ts";
import { LET_POSTGRES_GO, STOP_POSTGRES } from "./tables.ts";
import { ToD1 } from "./to-d1.ts";

/**
 * Finishes the copy back to D1 and turns it around, for the app to wait for before its first query
 * on D1 (docs/postgres.md). Answers whether the app can go on there. Every request may call this:
 * one does the work, and the others wait for it.
 */
export async function finishCopyBack(bindings: Bindings) {
  return withPgClient(
    bindings.APP_DB!,
    () => {},
    (client) => new FinishBack(bindings.DB as D1Database, client).finishOrWait(),
  );
}

class FinishBack extends ToD1 {
  readonly holder = finishHolder();
  protected readonly leaseMs = FINISH_LEASE_MS;

  constructor(d1: D1Database, client: Client) {
    super(d1, client, FINISH_PACE, true);
  }

  async finishOrWait() {
    // Without a copier D1 has none of Postgres's rows, which is only right when there are none.
    if (!(await copyingTo(this.client)) && (await this.client.query(IS_USED)).rows[0].used) {
      this.refuse("nothing was ever copied to D1");
      return false;
    }
    return this.oneFinishes(async () => {
      // Asked before taking the lease, so the copier can go on until it's ready.
      const reason = await this.unready();
      if (reason) return this.refuse(reason);
      return (await this.takeOver()) && this.finishNow();
    });
  }

  private refuse(reason: string) {
    log.warn("postgres_copy.unready", "the app can't go back to D1 yet", { reason });
    return "unready" as const;
  }

  private async finishNow() {
    const started = Date.now();
    try {
      await this.recogniseD1();
      // Most of them before Postgres stops, so Workers from before wait only for the last few.
      while ((await this.copyChanges()) === CHANGES_AT_ONCE);
      await this.transaction(() =>
        this.client.query(`set local lock_timeout = '5s'; ${STOP_POSTGRES}`),
      );
      while (await this.copyChanges());
      // Rows that point at each other can need another try.
      for (let tries = 0; tries < 3; tries += 1) await this.retryLeftovers();
      const problem = await this.unready();
      if (problem) throw new Error(`The copy to D1 can't be finished: ${problem}`);
      await this.moveSequences();
      await this.turn();
    } catch (error) {
      await this.letPostgresGo();
      throw error;
    } finally {
      await this.release();
    }
    log.info("postgres_copy.finished", "the app goes on in D1", {
      ...this.total,
      durationMs: Date.now() - started,
    });
    return true;
  }

  /**
   * Why the copy can't be finished within seconds, if it can't. In the first minutes after the switch
   * no table has been compared yet, and D1 still refuses writes.
   */
  private async unready() {
    const { tablesLeft, leftovers, missed } = await this.status();
    if (tablesLeft.length || leftovers.length || missed.length)
      return JSON.stringify({ tablesLeft, leftovers, missed });
    if (await this.countOldColumns()) return "a table got a new column";
    if ((await this.unwatched()).length) return "not every change to Postgres was listed";
    return undefined;
  }

  /**
   * D1 has every row by now, so from here the copy can go the other way. It can't have foreign keys
   * for that, and the next switch adds them again. Postgres refuses writes until the copier starts,
   * so that waits for the Workers from before.
   */
  private async turn() {
    await this.transaction(async () => {
      await this.client.query(`
        set local lock_timeout = '5s';
        delete from app_migrations.foreign_key;
        insert into app_migrations.foreign_key (sql)
          select format('alter table %s add constraint %I %s not valid', conrelid::regclass, conname,
              regexp_replace(pg_get_constraintdef(oid), ' NOT VALID$', ''))
            from pg_constraint where contype = 'f' and connamespace = current_schema()::regnamespace;
        do $$ declare key record; begin
          for key in select conrelid::regclass as name, conname from pg_constraint
            where contype = 'f' and connamespace = current_schema()::regnamespace
          loop execute format('alter table %s drop constraint %I', key.name, key.conname); end loop;
        end $$`);
      await this.client.query(TURN, ["postgres"]);
      await this.client.query(
        "update d1_copy.state set holder = null, held_until = 0, paused_until = $1",
        [Date.now() + OLD_WORKERS_MS],
      );
    });
  }

  /**
   * Postgres takes writes again after a failure, unless the copy did turn around and only the answer
   * was lost, or another request took over: then this one no longer has the lease. If this fails too,
   * the copier's next run does it.
   */
  private async letPostgresGo() {
    try {
      await this.transaction(() => this.client.query(LET_POSTGRES_GO));
    } catch (error) {
      if (error instanceof Superseded) return;
      log.warn("postgres_copy.still_stopped", "Postgres may still refuse the app's writes", {
        error,
      });
    }
  }
}
