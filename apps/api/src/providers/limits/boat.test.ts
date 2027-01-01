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
    { publicRepos, blockedSizes: [] },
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

describe("a size the plan doesn't include", () => {
  const heldOn = (label: string, blockedSizes: string[]) =>
    boat.limitsFor({ publicRepos: null, blockedSizes }, { repo: "acme/app", label }).held;

  test("is held, with or without label options", () => {
    const held = { reason: "size_needs_plan" };
    expect(heldOn("boat-large", ["large", "xlarge"])).toEqual(held);
    expect(heldOn("boat-large/from=ci-base/debug", ["large", "xlarge"])).toEqual(held);
    expect(heldOn("boat-xlarge", ["xlarge"])).toEqual(held);
  });

  test("leaves the sizes it has alone", () => {
    expect(heldOn("boat-small", ["large", "xlarge"])).toBeUndefined();
    expect(heldOn("boat", ["large", "xlarge"])).toBeUndefined();
    expect(heldOn("boat/debug", ["large", "xlarge"])).toBeUndefined();
    expect(heldOn("boat-large", ["xlarge"])).toBeUndefined();
    expect(heldOn("boat-large", [])).toBeUndefined();
  });
});

describe("reading which sizes the account has", () => {
  const type = (name: string, available: boolean) => ({ type: name, available, reason: null });
  const read = async (limits: () => Response, teamId?: string) => {
    const urls: string[] = [];
    const account = await boat.readAccount(
      limitsContext(async (input) => {
        urls.push(String(input));
        return urls.length === 1
          ? Response.json({ installations: [{ accountLogin: "acme", teamId }] })
          : limits();
      }),
    );
    return { blocked: account.blockedSizes, url: urls[1] };
  };
  const sizes =
    (...machineTypes: object[]) =>
    () =>
      Response.json({ ok: true, machineTypes });

  test("asks about the wallet that pays for the GitHub account's jobs", async () => {
    const twenty = sizes(type("default", true), type("large", false), type("xlarge", false));
    expect(await read(twenty, "team_1")).toEqual({
      blocked: ["large", "xlarge"],
      url: "https://boat.dev/api/v1/limits?org=team_1",
    });
    expect((await read(twenty)).url).toBe("https://boat.dev/api/v1/limits?org=personal");
  });

  test("blocks no size when none can start, or when Boat doesn't say", async () => {
    expect((await read(sizes(type("default", false), type("large", false)))).blocked).toEqual([]);
    expect((await read(sizes())).blocked).toEqual([]);
    expect((await read(() => Response.json({ ok: true }))).blocked).toEqual([]);
    expect((await read(() => new Response("", { status: 503 }))).blocked).toEqual([]);
  });
});

test("reads the setting of the workspace's GitHub account", async () => {
  const urls: string[] = [];
  const read = (installations: object[]) =>
    boat.readAccount(
      limitsContext(async (input) => {
        urls.push(String(input));
        return Response.json({ installations, ok: true });
      }),
    );
  expect(await read([{ accountLogin: "Acme", allowPublicRepos: true }])).toMatchObject({
    publicRepos: { allowPublicRepos: true, publicRepoUsers: [] },
  });
  expect(urls[0]).toBe("https://boat.dev/api/v1/ci?account=acme&limit=1");
  expect(await read([])).toEqual({ publicRepos: null, blockedSizes: [] });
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
