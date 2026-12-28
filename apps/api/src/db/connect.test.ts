import { expect, test } from "vitest";
import type { Env } from "../env.ts";
import { AppObject } from "../durable-objects/app-object.ts";
import { appDatabaseKey, withAppDatabase } from "./connect.ts";

const APP_DB = { connectionString: "postgres://localhost:1/nothing" } as Hyperdrive;
const DB = {} as D1Database;
const d1 = { DB, APP_DB } as Env;
const postgres = { ...d1, APP_DATABASE: "postgres" };

test("the app stays on D1 until it's told to use Postgres", () => {
  expect(withAppDatabase(d1)).toBe(d1);
  expect(withAppDatabase(postgres).DB).not.toBe(DB);
});

test("without the Postgres binding it stops, and doesn't go back to D1", () => {
  expect(() => withAppDatabase({ ...postgres, APP_DB: undefined })).toThrow("no APP_DB");
});

test("a Durable Object gets the same database", () => {
  class Example extends AppObject {
    database = () => this.env.DB;
  }
  const on = (env: Env) => new Example({} as DurableObjectState, env).database();
  expect(on(d1)).toBe(DB);
  expect(on(postgres)).not.toBe(DB);
});

test("a cache's key outlives the connection of one request", () => {
  expect(appDatabaseKey(withAppDatabase(postgres))).toBe(appDatabaseKey(withAppDatabase(postgres)));
  expect(appDatabaseKey(d1)).toBe(DB);
});
