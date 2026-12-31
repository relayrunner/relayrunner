import { afterEach, describe, expect, test, vi } from "vitest";
import type { generateJitConfig, RunnerScope } from "../github/runners-api.ts";
import { mintMachineRunner, registeredRunner } from "./machine-runner.ts";

const route = {
  id: "a1b2c3d4e5f6",
  machineId: "m-1",
  machineName: "zach-mbp",
  repo: "acme/app",
  installationId: 42,
};
const jit = { runnerId: 9, labels: ["rr-a1b2c3d4e5f6"], encodedJitConfig: "e30=" };
const org: RunnerScope = { kind: "org", org: "acme" };
const refused = (status: number) =>
  Object.assign(new Error(`POST failed with ${status}`), { status });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// GitHub's runners by path (`/repos/acme/app` or `/orgs/acme`), or the status it refuses with.
// Answers the runners removed. Its `name` filter also matches part of a name.
function runnersOnGitHub(places: Record<string, { id: number; name: string }[] | number>) {
  const removed: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(input);
    if (init?.method === "DELETE") {
      removed.push(pathname);
      return new Response(null, { status: 204 });
    }
    const listed = places[pathname.replace("/actions/runners", "")] ?? [];
    if (typeof listed === "number") return Response.json({}, { status: listed });
    const wanted = searchParams.get("name") ?? "";
    return Response.json({ runners: listed.filter(({ name }) => name.includes(wanted)) });
  });
  return removed;
}
const name = "zach-mbp-a1b2c3d4e5f6";

describe("mintMachineRunner", () => {
  test("registers on the job's repo, with the route label only", async () => {
    const mint = vi.fn<typeof generateJitConfig>().mockResolvedValue(jit);
    const fallback = vi.fn(async () => org);
    await expect(mintMachineRunner("ghs_x", route, fallback, mint)).resolves.toEqual({
      jit,
      scope: { kind: "repo", repo: "acme/app" },
    });
    expect(mint).toHaveBeenCalledOnce();
    expect(mint).toHaveBeenCalledWith(
      "ghs_x",
      { kind: "repo", repo: "acme/app" },
      { name: expect.stringContaining("zach-mbp"), labels: ["rr-a1b2c3d4e5f6"] },
    );
    expect(fallback).not.toHaveBeenCalled();
  });

  test("falls back to the org, and logs it, when GitHub refuses the repo endpoint", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mint = vi
      .fn<typeof generateJitConfig>()
      .mockRejectedValueOnce(refused(403))
      .mockResolvedValueOnce(jit);
    await expect(mintMachineRunner("ghs_x", route, async () => org, mint)).resolves.toEqual({
      jit,
      scope: org,
    });
    expect(mint).toHaveBeenLastCalledWith("ghs_x", org, expect.anything());
    expect(warn.mock.calls[0][0]).toContain("machine runner registered on the org");
  });

  test("replaces the runner a cut-off registration left under the name", async () => {
    const removed = runnersOnGitHub({
      "/repos/acme/app": [
        { id: 7, name: `old-${name}` },
        { id: 8, name },
      ],
    });
    const mint = vi
      .fn<typeof generateJitConfig>()
      .mockRejectedValueOnce(refused(409))
      .mockResolvedValueOnce(jit);
    await expect(mintMachineRunner("ghs_x", route, async () => org, mint)).resolves.toEqual({
      jit,
      scope: { kind: "repo", repo: "acme/app" },
    });
    expect(removed).toEqual(["/repos/acme/app/actions/runners/8"]);
  });

  test("doesn't fall back for other errors", async () => {
    const mint = vi.fn<typeof generateJitConfig>().mockRejectedValue(refused(500));
    await expect(mintMachineRunner("ghs_x", route, async () => org, mint)).rejects.toThrow("500");
    expect(mint).toHaveBeenCalledOnce();
  });

  test("a personal account's 403 is final: its scope was the repo already", async () => {
    const mint = vi.fn<typeof generateJitConfig>().mockRejectedValue(refused(403));
    const repo: RunnerScope = { kind: "repo", repo: "acme/app" };
    await expect(mintMachineRunner("ghs_x", route, async () => repo, mint)).rejects.toThrow("403");
    expect(mint).toHaveBeenCalledOnce();
  });
});

describe("registeredRunner", () => {
  const find = () => registeredRunner("ghs_x", { repo: "acme/app", name }, async () => org);

  test("finds a runner by its exact name, on the repo or the org", async () => {
    runnersOnGitHub({ "/repos/acme/app": [{ id: 8, name }] });
    expect(await find()).toEqual({ id: 8, scope: { kind: "repo", repo: "acme/app" } });
    runnersOnGitHub({
      "/repos/acme/app": [{ id: 7, name: `old-${name}` }],
      "/orgs/acme": [{ id: 9, name }],
    });
    expect(await find()).toEqual({ id: 9, scope: org });
    runnersOnGitHub({});
    expect(await find()).toBeNull();
  });

  test("a place the installation can't see has none, but GitHub failing isn't an answer", async () => {
    runnersOnGitHub({ "/repos/acme/app": 403, "/orgs/acme": 404 });
    expect(await find()).toBeNull();
    runnersOnGitHub({ "/repos/acme/app": 502 });
    await expect(find()).rejects.toThrow("502");
  });
});
