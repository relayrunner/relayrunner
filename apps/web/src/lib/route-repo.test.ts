import type { AutoJob, RouterUse } from "@relayrunner/api-types";
import { expect, test } from "vitest";
import {
  changeText,
  defaultPicks,
  openRepos,
  pickedFrom,
  renamePrompt,
  routePrompt,
  routerPrompt,
  workflowChange,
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

const relay = (repositoryId: number, workflow: string, job: string) =>
  ({ repositoryId, workflow, relayJob: `relay-${job}` }) as AutoJob;
// acme/app's CI and acme/site's Preview have relays.
const RELAYS = [relay(1, "CI", "lint"), relay(1, "CI", "test"), relay(2, "Preview", "build")];

const use = (repositoryId: number, workflow: string, name: string, shown = name): RouterUse => ({
  repositoryId,
  repository: "",
  workflow,
  file: null,
  jobs: [{ name, shown, autoJobId: null, runs: 1, lastAt: 1 }],
  runs: 1,
  lastAt: 1,
});
const names = (repos: ReturnType<typeof openRepos>) => repos.map((repo) => repo.name);

test("offers only jobs without a relay for the order jobs walk anyway", () => {
  const repos = openRepos(routerSetup(), RELAYS, [], undefined);
  expect(names(repos)).toEqual(["acme/api", "acme/web", "acme/docs", "acme/worker"]);
  expect(repos[0]?.workflows.map((w) => w.workflow)).toEqual(["CI", "Release"]);
  expect(repos.at(-1)?.workflows).toEqual([]);
});

test("offers every job that isn't on a named router yet", () => {
  const uses = [use(1, "CI", "lint"), use(3, "CI", "end-to-end", "e2e")];
  const repos = openRepos(routerSetup(), RELAYS, uses, "lite");
  expect(names(repos)).toContain("acme/site");
  const app = repos.find((repo) => repo.id === 1);
  expect(app?.workflows).toEqual([
    { workflow: "CI", jobs: [{ name: "test", label: null, routed: true, matrix: false }] },
  ]);
  // Found by its name on GitHub, which isn't its id in the file.
  const api = repos.find((repo) => repo.id === 3);
  expect(api?.workflows[0]?.jobs.map((job) => job.name)).toEqual(["test", "lint"]);
});

test("offers a job that's on the router only through its repo", () => {
  const linked = use(1, "CI", "lint");
  linked.jobs[0]!.unnamed = true;
  const repos = openRepos(routerSetup(), RELAYS, [linked], "lite");
  const app = repos.find((repo) => repo.id === 1);
  expect(app?.workflows[0]?.jobs.map((job) => job.name)).toContain("lint");
});

test("starts with jobs that ship something unchecked, and one workflow for a named router", () => {
  const setup = routerSetup();
  setup.workflows.push({
    ...setup.workflows[1]!,
    workflow: "Nightly",
    jobs: [{ name: "load", legs: 1, label: null, runs: 3, minutes: 1 }],
  });
  const [api] = openRepos(setup, RELAYS, [], undefined);
  const picked = (router?: string) =>
    pickedFrom(api!, defaultPicks(api!, router)).map((w) => [w.workflow, w.jobs.length]);
  expect(picked()).toEqual([
    ["CI", 3],
    ["Nightly", 1],
  ]);
  expect(picked("lite")).toEqual([["CI", 3]]);
});

test("names the picked jobs in the prompts", () => {
  const jobs = [{ workflow: "CI", job: "test" }];
  const prompt = routePrompt("acme/api", jobs, true);
  expect(prompt).toContain("- CI / test");
  expect(prompt).toContain("--apply <those job ids> --json");
  expect(prompt).toContain("suggest `npx skills add relayrunner/relayrunner`");
  expect(prompt).toContain("offer to add .github/relayrunner.yml");
  expect(routePrompt("acme/worker", null, false)).toContain("--apply all --exact");
  const named = routerPrompt("acme/api", jobs, "lite");
  expect(named).toContain('to the RelayRunner router "lite":\n- CI / test');
  expect(named).toContain("`router: lite` under `with:`");
  expect(routerPrompt("acme/worker", null, "lite")).toContain("ask me which jobs");
});

test("names the workflows to change in the rename prompt", () => {
  const ci = { repository: "acme/api", workflow: "CI", file: "ci.yml" };
  const prompt = renamePrompt([ci, { ...ci, workflow: "Nightly", file: null }], "lite", "cheap");
  expect(prompt).toContain("- acme/api: ci.yml\n- acme/api: Nightly");
  expect(prompt).toContain("`router: lite` to `router: cheap`");
});

test("writes a relay for a job without one, and only the router for one with", () => {
  const job = (name: string, label: string | null, routed = false) => ({
    name,
    label,
    routed,
    matrix: false,
  });
  const change = workflowChange(
    [{ workflow: "CI", jobs: [job("build", "macos-15"), job("lint", null, true)] }],
    "macos",
  );
  expect(change.filter(({ kind }) => kind === "-")).toEqual([
    { kind: "-", text: "    runs-on: macos-15" },
  ]);
  expect(changeText(change)).toBe(`# CI
jobs:
  relay-build:
    uses: relayrunner/actions/.github/workflows/relay.yml@v1
    with:
      os: macos
      router: macos

  build:
    needs: relay-build
    runs-on: \${{ needs.relay-build.outputs.runner }}

  relay-lint:
    uses: relayrunner/actions/.github/workflows/relay.yml@v1
    with:
      router: macos`);
});

test("points a matrix without a relay to its docs, since its legs can't share one", () => {
  const api = openRepos(routerSetup(), RELAYS, [], undefined)[0]!;
  const change = workflowChange(pickedFrom(api, new Set(['["CI","e2e"]'])));
  expect(change.every(({ kind }) => kind === " ")).toBe(true);
  expect(changeText(change)).toContain("# e2e is a matrix: https://relayrunner.dev/docs/");
});

test("keeps the arch and size a job's old label asked for", () => {
  const shape = (label: string) =>
    workflowChange([
      { workflow: "CI", jobs: [{ name: "test", label, routed: false, matrix: false }] },
    ])
      .map(({ text }) => text.trim())
      .filter((text) => /^(os|arch|cpus|router):/.test(text));
  expect(shape("ubuntu-latest")).toEqual(["os: linux"]);
  expect(shape("ubuntu-24.04-arm")).toEqual(["os: linux", "arch: arm64"]);
  expect(shape("blacksmith-8vcpu-ubuntu-2404-arm")).toEqual([
    "os: linux",
    "arch: arm64",
    "cpus: 8",
  ]);
  expect(shape("windows-latest")).toEqual(["os: windows"]);
  expect(shape("macos-15-intel")).toEqual(["os: macos", "arch: x64"]);
});
