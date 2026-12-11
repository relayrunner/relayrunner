import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { privateRepos } from "./repositories.ts";
import * as testing from "../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

describe("privateRepos", () => {
  test("lists the most recently pushed first, unread and archived repos last", async () => {
    const db = createDb(env.DB);
    await db
      .insert(schema.githubInstallation)
      .values({ id: 9301, accountId: 9301, accountLogin: "deifos", accountType: "User" });
    const at = (day: number) => new Date(Date.UTC(2026, 11, day));
    const repo = (id: number, name: string, extra: object) => ({
      id,
      installationId: 9301,
      fullName: `deifos/${name}`,
      private: true,
      githubStateAt: at(1),
      ...extra,
    });
    await db
      .insert(schema.githubRepository)
      .values([
        repo(9311, "a-old", { pushedAt: at(1), archived: false }),
        repo(9312, "b-unread", {}),
        repo(9313, "c-busy", { pushedAt: at(3), archived: false }),
        repo(9314, "d-archived", { pushedAt: at(4), archived: true }),
        { ...repo(9315, "e-public", { pushedAt: at(4), archived: false }), private: false },
      ]);
    const names = (await privateRepos(db, 9301)).map((row) => row.fullName);
    expect(names).toEqual([
      "deifos/c-busy",
      "deifos/a-old",
      "deifos/b-unread",
      "deifos/d-archived",
    ]);
  });
});
