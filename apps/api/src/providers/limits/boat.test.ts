import { describe, expect, test } from "vitest";
import { parseCi } from "../connections/billing/boat.ts";
import { boat, type BoatAccount } from "./boat.ts";
import { limitsContext } from "./testing.ts";

const actor = (login: string) => ({ login, id: null });
const takes = (
  publicRepos: BoatAccount["publicRepos"],
  startedBy: string | null,
  triggeredBy: string | null = null,
) =>
  boat.limitsFor(
    { publicRepos },
    {
      repo: "acme/app",
      label: "boat",
      starters: {
        startedBy: startedBy === null ? null : actor(startedBy),
        triggeredBy: triggeredBy === null ? null : actor(triggeredBy),
      },
    },
  ).takesPublicRepos;

describe("a public repo's job", () => {
  test("never runs without a setting, or with public repos off", () => {
    expect(takes(null, "octocat")).toBe(false);
    expect(takes({ allowPublicRepos: false, publicRepoUsers: [] }, "octocat")).toBe(false);
  });

  test("runs for anyone with an empty list", () => {
    expect(takes({ allowPublicRepos: true, publicRepoUsers: [] }, "someone")).toBe(true);
  });

  test("needs both the run's author and whoever started the attempt on a list, ignoring case", () => {
    const setting = { allowPublicRepos: true, publicRepoUsers: ["Octocat", "teammate"] };
    expect(takes(setting, "octocat")).toBe(true);
    expect(takes(setting, "octocat", "TEAMMATE")).toBe(true);
    expect(takes(setting, "outsider", "octocat")).toBe(false);
    expect(takes(setting, "octocat", "outsider")).toBe(false);
    expect(takes(setting, null, "octocat")).toBe(false);
  });
});

test("reads the setting of the workspace's GitHub account", async () => {
  const urls: string[] = [];
  const read = (installations: object[]) =>
    boat.readAccount(
      limitsContext(async (input) => {
        urls.push(String(input));
        return Response.json({ installations });
      }),
    );
  expect(await read([{ accountLogin: "Acme", allowPublicRepos: true }])).toMatchObject({
    publicRepos: { allowPublicRepos: true, publicRepoUsers: [] },
  });
  expect(urls).toEqual(["https://boat.dev/api/v1/ci?account=acme&limit=1"]);
  expect(await read([])).toEqual({ publicRepos: null });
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
