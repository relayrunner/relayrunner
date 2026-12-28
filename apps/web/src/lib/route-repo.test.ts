import { expect, test } from "vitest";
import {
  defaultPicks,
  firstRouted,
  pickedJobs,
  repoProgress,
  routeAllPrompt,
  routePrompt,
  sizable,
} from "./route-repo.ts";
import type { RouterSetup } from "./router-setup.ts";

// Two repos routed, three with workflows left to route, and one with no recent runs.
function routerSetup(): RouterSetup {
  const job = (name: string, runs: number, minutes: number, legs = 1) => ({
    name,
    legs,
    label: "ubuntu-latest",
    runs,
    minutes,
  });
  const workflow = (
    repositoryId: number,
    repository: string,
    name: string,
    jobs: ReturnType<typeof job>[],
    routedRuns = 0,
  ) => ({
    repositoryId,
    repository,
    workflow: name,
    runs: Math.max(...jobs.map((j) => j.runs)),
    routedRuns,
    jobs,
  });
  return {
    days: 14,
    workflows: [
      workflow(3, "acme/api", "CI", [
        job("test", 420, 6),
        job("lint", 420, 1),
        job("e2e", 410, 9, 3),
      ]),
      workflow(3, "acme/api", "Release", [job("publish", 12, 3)]),
      workflow(4, "acme/web", "CI", [job("build", 310, 4), job("test", 310, 3)]),
      workflow(4, "acme/web", "Preview", [job("deploy-preview", 290, 2)]),
      workflow(5, "acme/docs", "Build", [job("build", 60, 2)]),
      workflow(1, "acme/app", "CI", [job("lint", 212, 1), job("test", 212, 7)], 208),
      workflow(2, "acme/site", "Preview", [job("build", 63, 3)], 63),
    ],
    labels: [
      { key: "blacksmith", label: "blacksmith-2vcpu-ubuntu-2404", jobs: 1_180 },
      { key: "blacksmith", label: "blacksmith-4vcpu-ubuntu-2404", jobs: 640 },
    ],
    repos: [
      { id: 3, fullName: "acme/api", private: true },
      { id: 1, fullName: "acme/app", private: true },
      { id: 5, fullName: "acme/docs", private: false },
      { id: 2, fullName: "acme/site", private: true },
      { id: 4, fullName: "acme/web", private: true },
      { id: 6, fullName: "acme/worker", private: true },
    ],
    accessUrl: "https://github.com/organizations/acme/settings/installations/1",
  };
}

test("lists repos left to route, busiest first, and counts the routed ones", () => {
  const progress = repoProgress(routerSetup());
  expect(progress.left.map((repo) => [repo.name, repo.private])).toEqual([
    ["acme/api", true],
    ["acme/web", true],
    ["acme/docs", false],
  ]);
  expect(progress.quiet.map((repo) => repo.name)).toEqual(["acme/worker"]);
  expect([progress.routed, progress.active]).toEqual([2, 5]);
});

test("counts a repo as routed once any workflow routes, and still offers what's left", () => {
  const setup = routerSetup();
  // acme/api's CI goes through a relay; its Release stays on GitHub.
  setup.workflows = setup.workflows.map((w) =>
    w.repository === "acme/api" && w.workflow === "CI" ? { ...w, routedRuns: 400 } : w,
  );
  const progress = repoProgress(setup);
  expect([progress.routed, progress.active]).toEqual([3, 5]);
  expect(progress.left.find((repo) => repo.name === "acme/api")?.workflows).toHaveLength(1);
});

test("starts with jobs that ship something unchecked", () => {
  const [api] = repoProgress(routerSetup()).left;
  if (!api) throw new Error("no repo left");
  expect(pickedJobs(api, defaultPicks(api))).toEqual([
    { workflow: "CI", job: "test" },
    { workflow: "CI", job: "lint" },
    { workflow: "CI", job: "e2e" },
  ]);
});

test("names the picked jobs in the prompt, and passes --exact when auto is off", () => {
  const jobs = [{ workflow: "CI", job: "test" }];
  const prompt = routePrompt("acme/api", jobs, true);
  expect(prompt).toContain("- CI / test");
  expect(prompt).toContain("--apply <those job ids> --json");
  expect(routePrompt("acme/api", jobs, false)).toContain("--apply <those job ids> --exact --json");
  expect(routePrompt("acme/worker", null, false)).toContain("--apply all");
  expect(prompt).toContain("suggest `npx skills add relayrunner/relayrunner`");
  expect(prompt).toContain("offer to add .github/relayrunner.yml");
});

test("routes several repos with one PR each, checking the first", () => {
  const prompt = routeAllPrompt(
    [
      { name: "acme/web", jobs: [{ workflow: "CI", job: "build" }] },
      { name: "acme/docs", jobs: [{ workflow: "Build", job: "build" }] },
    ],
    false,
  );
  expect(prompt).toContain("- acme/web: CI / build\n- acme/docs: Build / build");
  expect(prompt).toContain("wait for my OK");
});

test("sizes only jobs the Router can size and init can name", () => {
  const job = { name: "test", legs: 1, label: "ubuntu-latest", runs: 3, minutes: 2 };
  expect(sizable(job)).toBe(true);
  expect(sizable({ ...job, name: "Unit tests" })).toBe(false);
  expect(sizable({ ...job, legs: 3 })).toBe(false);
  expect(sizable({ ...job, label: "macos-15" })).toBe(false);
  expect(sizable({ ...job, label: "ubuntu-24.04-arm" })).toBe(false);
  expect(sizable({ ...job, label: null })).toBe(false);
});

test("spots a repo's first routed run in the workflows it routed", () => {
  const progress = repoProgress(routerSetup());
  // acme/app (1) is routed; acme/api (3) isn't yet.
  expect(firstRouted(progress, 1, null)).not.toBeNull();
  expect(firstRouted(progress, 1, ["Nope"])).toBeNull();
  expect(firstRouted(progress, 3, ["CI"])).toBeNull();
});
