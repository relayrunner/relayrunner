import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  findInstallationAndWorkspace,
  forgetRecentInstallations,
  installationRunnerScope,
  recentInstallationAndWorkspace,
} from "./installations.ts";
import * as testing from "../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

describe("installationRunnerScope", () => {
  test("reads the account type: a personal install gets a repo runner, an org an org runner", async () => {
    const db = createDb(env.DB);
    await db.insert(schema.githubInstallation).values([
      { id: 9101, accountId: 9101, accountLogin: "atticoos", accountType: "User" },
      { id: 9102, accountId: 9102, accountLogin: "relayrunner", accountType: "Organization" },
    ]);
    expect(await installationRunnerScope(db, 9101, "atticoos/side-project")).toEqual({
      kind: "repo",
      repo: "atticoos/side-project",
    });
    expect(await installationRunnerScope(db, 9102, "relayrunner/relayrunner")).toEqual({
      kind: "org",
      org: "relayrunner",
    });
  });

  test("an installation RelayRunner hasn't recorded is treated as an org", async () => {
    expect(await installationRunnerScope(createDb(env.DB), 9199, "acme/app")).toEqual({
      kind: "org",
      org: "acme",
    });
  });
});

describe("findInstallationAndWorkspace", () => {
  test("reads the installation and its workspace together, or neither", async () => {
    const db = createDb(env.DB);
    await db.insert(schema.githubInstallation).values([
      { id: 9201, accountId: 9201, accountLogin: "acme", accountType: "Organization" },
      { id: 9202, accountId: 9202, accountLogin: "nobody", accountType: "Organization" },
    ]);
    await db.insert(schema.workspace).values({
      id: "w-9201",
      installationId: 9201,
      name: "acme",
      slug: "acme-9201",
    });
    const both = await findInstallationAndWorkspace(db, 9201);
    expect(both.installation?.accountLogin).toBe("acme");
    expect(both.workspaceId).toBe("w-9201");
    const noWorkspace = await findInstallationAndWorkspace(db, 9202);
    expect(noWorkspace.installation?.accountLogin).toBe("nobody");
    expect(noWorkspace.workspaceId).toBeNull();
    expect(await findInstallationAndWorkspace(db, 9299)).toEqual({
      installation: null,
      workspaceId: null,
    });
  });
});

describe("recentInstallationAndWorkspace", () => {
  test("reuses a found workspace until told to read again", async () => {
    const db = createDb(env.DB);
    const { githubInstallation, workspace } = schema;
    // Neither is there yet, so the answer isn't kept.
    expect((await recentInstallationAndWorkspace(db, 9301)).installation).toBeNull();
    await db
      .insert(githubInstallation)
      .values({ id: 9301, accountId: 9301, accountLogin: "acme", accountType: "Organization" });
    expect((await recentInstallationAndWorkspace(db, 9301)).workspaceId).toBeNull();
    await db
      .insert(workspace)
      .values({ id: "w-9301", installationId: 9301, name: "acme", slug: "acme-9301" });
    expect((await recentInstallationAndWorkspace(db, 9301)).workspaceId).toBe("w-9301");

    await db.delete(githubInstallation).where(eq(githubInstallation.id, 9301));
    expect((await recentInstallationAndWorkspace(db, 9301)).workspaceId).toBe("w-9301");
    // A retried delivery reads again, and what it finds replaces the kept answer.
    const gone = { installation: null, workspaceId: null };
    expect(await recentInstallationAndWorkspace(db, 9301, { fresh: true })).toEqual(gone);
    expect(await recentInstallationAndWorkspace(db, 9301)).toEqual(gone);
  });

  test("forgets an installation that was uninstalled", async () => {
    const db = createDb(env.DB);
    const { githubInstallation, workspace } = schema;
    await db
      .insert(githubInstallation)
      .values({ id: 9302, accountId: 9302, accountLogin: "acme", accountType: "Organization" });
    await db
      .insert(workspace)
      .values({ id: "w-9302", installationId: 9302, name: "acme", slug: "acme-9302" });
    await recentInstallationAndWorkspace(db, 9302);
    await db.delete(githubInstallation).where(eq(githubInstallation.id, 9302));
    forgetRecentInstallations(9302);
    expect((await recentInstallationAndWorkspace(db, 9302)).workspaceId).toBeNull();
  });
});
