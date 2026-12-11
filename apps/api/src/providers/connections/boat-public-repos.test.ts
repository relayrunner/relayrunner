import { describe, expect, test } from "vitest";
import { boatTakesPublicRun } from "./boat-public-repos.ts";
import { parseCi } from "./billing/boat.ts";

const actor = (login: string) => ({ login });

describe("boatTakesPublicRun", () => {
  test("never without a setting, or with public repos off", () => {
    const starters = { startedBy: actor("octocat"), triggeredBy: actor("octocat") };
    expect(boatTakesPublicRun(null, starters)).toBe(false);
    expect(boatTakesPublicRun({ allow: false, users: [] }, starters)).toBe(false);
  });

  test("an empty list lets anyone's run through", () => {
    const starters = { startedBy: actor("someone"), triggeredBy: null };
    expect(boatTakesPublicRun({ allow: true, users: [] }, starters)).toBe(true);
  });

  test("a list needs both the run's author and whoever started the attempt, ignoring case", () => {
    const setting = { allow: true, users: ["Octocat", "teammate"] };
    const run = (startedBy: string, triggeredBy: string | null) =>
      boatTakesPublicRun(setting, {
        startedBy: actor(startedBy),
        triggeredBy: triggeredBy === null ? null : actor(triggeredBy),
      });
    expect(run("octocat", null)).toBe(true);
    expect(run("octocat", "TEAMMATE")).toBe(true);
    expect(run("outsider", "octocat")).toBe(false);
    expect(run("octocat", "outsider")).toBe(false);
    expect(boatTakesPublicRun(setting, { startedBy: null, triggeredBy: actor("octocat") })).toBe(
      false,
    );
  });
});

describe("parseCi", () => {
  test("reads each install's public-repo setting, off when Boat leaves it out", () => {
    const [on, off] = parseCi({
      installations: [
        { accountLogin: "acme", allowPublicRepos: true, publicRepoUsers: ["octocat", 7, ""] },
        { accountLogin: "other" },
      ],
    });
    expect(on).toMatchObject({ allowPublicRepos: true, publicRepoUsers: ["octocat"] });
    expect(off).toMatchObject({ allowPublicRepos: false, publicRepoUsers: [] });
  });
});
