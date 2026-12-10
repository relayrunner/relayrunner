// What the Tear models of the Durable Objects here share (pnpm test:tear): workerd's input gate,
// emulated in one process, and a D1 that answers after a turn of the event loop.
//
// Workerd runs one call of an object at a time until it awaits I/O that isn't its own storage; only
// then can another call start or another call's I/O answer. blockConcurrencyWhile holds the gate
// shut until its callback ends, so nothing outside it runs meanwhile.
import { AsyncLocalStorage } from "node:async_hooks";

/** One turn of the event loop. */
export const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export function inputGate() {
  const inside = new AsyncLocalStorage<true>();
  let lock: Promise<void> | null = null;
  /** Waits until a call outside the lock may run. */
  const open = async () => {
    while (lock && !inside.getStore()) await lock;
  };
  return {
    open,
    /** One round trip of I/O: another call may run meanwhile, unless the gate is held. */
    async io() {
      await turn();
      await open();
    },
    async blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      if (inside.getStore()) return fn();
      await open();
      let release!: () => void;
      lock = new Promise((resolve) => (release = resolve));
      try {
        return await inside.run(true, fn);
      } finally {
        lock = null;
        release();
      }
    },
  };
}

/** D1 whose every query takes one `io()` (a turn by default), so other calls can run while it's out. */
export function slowD1(db: D1Database, io: () => Promise<void> = turn): D1Database {
  const statement = (s: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(s, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        if (key === "bind")
          return (...args: unknown[]) =>
            statement(value.apply(target, args) as D1PreparedStatement);
        return async (...args: unknown[]) => {
          await io();
          return value.apply(target, args);
        };
      },
    });
  return new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (key === "prepare") return (sql: string) => statement(target.prepare(sql));
      if (key === "batch")
        return async (list: D1PreparedStatement[]) => {
          await io();
          return target.batch(list);
        };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
