import { describe, expect, test } from "vitest";
import { parseRepoConfig } from "./repo-config.ts";
import { activeRepos, repoChecksOf } from "./repo-checks.ts";

describe("repoChecksOf", () => {
  test("leaves out a repo with no relayrunner.yml", () => {
    expect(repoChecksOf("acme/app", { kind: "none" })).toBeNull();
  });

  test("lists the checks the file turns on", () => {
    const config = parseRepoConfig(
      ".github/relayrunner.yml",
      "checks:\n  pr-title: true\n  pr-description:\n    min-length: 50\n",
    );
    expect(repoChecksOf("acme/app", config)).toEqual({
      repository: "acme/app",
      path: ".github/relayrunner.yml",
      error: null,
      prTitle: { types: [] },
      prDescription: { minLength: 50 },
      lint: null,
      failingTestsComment: true,
    });
  });

  test("says when the file turns off the failing tests comment", () => {
    const config = parseRepoConfig("relayrunner.yml", "comments:\n  failing-tests: false\n");
    expect(repoChecksOf("acme/app", config)).toMatchObject({ failingTestsComment: false });
  });

  test("keeps an invalid file with its reason and every check off", () => {
    const config = parseRepoConfig("relayrunner.yml", "checks:\n  pr-titel: true\n");
    expect(repoChecksOf("acme/app", config)).toMatchObject({
      path: "relayrunner.yml",
      error: expect.stringContaining("pr-titel"),
      prTitle: null,
      prDescription: null,
      lint: null,
    });
  });
});

describe("activeRepos", () => {
  const now = Date.UTC(2026, 11, 4);
  const day = 24 * 60 * 60 * 1000;
  const repo = (
    fullName: string,
    activity: Partial<{ pushed: number; run: number; pr: number; archived: boolean }> = {},
  ) => ({
    fullName,
    archived: activity.archived ?? false,
    pushedAt: activity.pushed === undefined ? new Date(0) : new Date(now - activity.pushed * day),
    lastRunAt: activity.run === undefined ? null : now - activity.run * day,
    lastPullRequestAt: activity.pr === undefined ? null : now - activity.pr * day,
  });

  test("reads the most recently active repos first, by run, pull request or push", () => {
    expect(
      activeRepos(
        [
          repo("acme/a-pushed", { pushed: 5 }),
          repo("acme/b-run", { pushed: 40, run: 1 }),
          repo("acme/c-pr", { pr: 3 }),
          repo("acme/d-quiet", { pushed: 400 }),
        ],
        now,
      ),
    ).toEqual(["acme/b-run", "acme/c-pr", "acme/a-pushed"]);
  });

  test("leaves out archived repos, however recent", () => {
    expect(activeRepos([repo("acme/old", { run: 1, archived: true })], now)).toEqual([]);
  });

  test("repos whose last push isn't known yet fill the room left, by name", () => {
    const unknown = (fullName: string) => ({ ...repo(fullName), pushedAt: null });
    expect(
      activeRepos([unknown("acme/z"), repo("acme/live", { pushed: 1 }), unknown("acme/b")], now),
    ).toEqual(["acme/live", "acme/b", "acme/z"]);
  });

  test("reads at most 30", () => {
    const many = Array.from({ length: 358 }, (_, i) => repo(`acme/r${i}`, { pushed: i % 60 }));
    expect(activeRepos(many, now)).toHaveLength(30);
    expect(activeRepos(many, now)[0]).toBe("acme/r0");
  });
});
