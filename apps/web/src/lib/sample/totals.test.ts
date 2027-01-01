import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { ActionsUsage } from "../actions-usage.ts";
import type { OverviewReport, PullRequestReport } from "@relayrunner/api-types";
import type { ActivityPage } from "../activity.ts";
import type { JobTimesReport } from "../job-times.ts";
import type { JobTypeTimes } from "../job-types.ts";
import type { Machine } from "../machines.ts";
import type { ProviderTrends } from "../provider-trends.ts";
import type { ProviderReport, ProvidersOverview } from "../providers.ts";
import type { RouterFlow } from "../router-flow.ts";
import type { RunnerReport } from "../runner-report.ts";
import type { SignalsReport } from "../signals.ts";
import type { UsageReport } from "../usage.ts";
import { sampleAnswer } from "./answers.ts";
import { SAMPLE_WORKFLOWS } from "./evaluations.ts";
import { INCLUDED_MINUTES, includedUsed, REPOSITORIES, sum } from "./ledger.ts";

// The sample reads `?sample=` and `?stage=` from the page.
beforeAll(() => {
  vi.stubGlobal("window", { location: { search: "" } });
  vi.stubGlobal("sessionStorage", { getItem: () => null });
});
afterAll(() => vi.unstubAllGlobals());

const get = <T>(path: string) => sampleAnswer(path) as T;
const change = (method: string, path: string, body?: unknown) =>
  sampleAnswer(path, { method, body: JSON.stringify(body) });

test.each([7, 14, 22, 30, 60])("every page counts the same jobs over %i days", (days) => {
  const overview = get<OverviewReport>(`/overview?days=${days}`);
  const { jobs, minutes } = overview.totals;
  const cost = sum(overview.providers, (p) => p.cost + p.includedCost);
  const machine = overview.providers.find((p) => p.provider === "machine")!;

  const usage = get<UsageReport>(`/usage?days=${days}`);
  expect([usage.totals.jobs, usage.totals.billedMinutes]).toEqual([jobs, minutes]);
  expect(usage.totals.cost).toBeCloseTo(cost, 0);

  const { links } = get<RouterFlow>(`/usage/flow?days=${days}`);
  expect(sum(links, (link) => link.jobs)).toBe(jobs);
  const routed = links.filter((link) => link.route !== "direct");
  expect(sum(routed, (link) => link.jobs)).toBe(usage.routed.jobs);

  const { providers } = get<ProvidersOverview>(`/providers?days=${days}`);
  expect(sum(providers, (p) => p.jobs) + machine.jobs).toBe(jobs);
  expect(sum(providers, (p) => p.cost)).toBeCloseTo(cost, 0);

  const signals = get<SignalsReport>(`/signals?days=${days}`);
  expect([signals.totals.jobs, signals.totals.minutes]).toEqual([jobs, minutes]);
  for (const by of ["repository", "workflow"] as const)
    expect(sum(signals.breakdown[by].rows, (row) => row.minutes)).toBe(minutes);

  const times = get<JobTimesReport>(`/job-times?days=${days}`);
  expect(sum(times.environments, (each) => each.stat.runs)).toBe(jobs);
  const types = get<JobTypeTimes>(`/job-times/types?days=${days}`);
  expect(sum(types.jobs, (job) => job.runs)).toBe(jobs);

  for (const by of ["os", "provider", "job_type", "repository"]) {
    const { total } = get<{ total: { jobs: number; minutes: number } }>(
      `/usage/breakdown?by=${by}&days=${days}`,
    );
    expect([total.jobs, total.minutes]).toEqual([jobs, minutes]);
  }
});

test("a runner's chart, a provider's trends and pull requests add up to the same jobs", () => {
  const { environments } = get<JobTimesReport>("/job-times?days=30");
  for (const { key, stat } of environments) {
    const report = get<RunnerReport>(`/job-times/runner?key=${key}&days=30`);
    expect(sum(report.buckets, (bucket) => bucket.jobs)).toBe(stat.runs);
  }
  const { runners } = get<ProviderReport>("/providers/blacksmith?days=30");
  const trends = get<ProviderTrends>("/providers/blacksmith/trends?days=30");
  for (const { key, points } of trends.runners)
    expect(sum(points, (point) => point.jobs)).toBe(runners.find((r) => r.key === key)!.jobs);

  const { rows } = get<{ rows: { key: string; cost: number }[] }>(
    "/usage/breakdown?by=repository&days=30",
  );
  for (const { key, cost } of rows) {
    const report = get<PullRequestReport>(`/usage/pull-requests?repo=${key}&days=30&limit=500`);
    expect(sum(report.pullRequests, (pr) => pr.cost ?? 0)).toBeLessThanOrEqual(cost);
  }
  const { routed } = get<UsageReport>("/usage?days=90");
  expect(routed.kept!.jobs).toBeGreaterThanOrEqual(routed.jobs);
});

test("included minutes never go past the plan, or below what a short window used", () => {
  expect(includedUsed("blacksmith", 31).minutes).toBeLessThanOrEqual(INCLUDED_MINUTES.blacksmith);
  const { comparison } = get<OverviewReport>("/overview?days=1");
  expect(Math.min(...comparison.systems.map((each) => each.githubCost))).toBeGreaterThanOrEqual(0);

  change("PUT", "/workspaces/dev/included-minutes", { minutes: 1 });
  const [account] = get<ActionsUsage>("/usage/actions").accounts;
  expect(account!.projection).toMatchObject({ outlook: "over", runsOutAt: null });
  change("PUT", "/workspaces/dev/included-minutes", { minutes: null });
});

test("links from one page to another find what they name", () => {
  const { environments, workflows } = get<JobTimesReport>("/job-times?days=30");
  const { signals } = get<SignalsReport>("/signals?days=30");
  const keys = signals.flatMap(({ rows }) => rows.flatMap((row) => row.runnerKey ?? []));
  expect(environments.map(({ key }) => key)).toEqual(expect.arrayContaining(keys));
  for (const { repositoryId, repository, workflow } of SAMPLE_WORKFLOWS) {
    expect(REPOSITORIES[repository as keyof typeof REPOSITORIES]).toBe(repositoryId);
    expect(workflows).toContainEqual(expect.objectContaining({ repositoryId, workflow }));
  }
});

test("no hosted runner looks faster than another of its size", () => {
  const { environments } = get<JobTimesReport>("/job-times?days=30");
  const medians = new Map<string, Set<number | null>>();
  for (const { key, size, stat } of environments) {
    if (!size || key.startsWith("machine:") || key.includes("arm")) continue;
    if (key.includes("windows") || key.includes("macos") || key.includes("gpu")) continue;
    medians.set(`${size.vcpus}`, (medians.get(`${size.vcpus}`) ?? new Set()).add(stat.medianMs));
  }
  expect([...medians.values()].map((each) => each.size)).toEqual([...medians].map(() => 1));
});

test("an idle runner pool has all slots available without exposing credentials", () => {
  expect(get("/runner-pools")).toEqual({
    pools: [
      {
        id: expect.any(String),
        name: expect.any(String),
        slots: 6,
        status: "ready",
        observedAt: expect.any(String),
        sampledAt: null,
        capacity: { slots: 6, assigned: 0, running: 0 },
        held: 0,
        available: 6,
      },
    ],
  });
});

test("pausing and sharing a machine shows until a reload, on Runners and in the log", () => {
  const box = () =>
    get<{ machines: Machine[] }>("/machines").machines.find(({ name }) => name === "ci-box")!;
  const newest = () => get<ActivityPage>("/activity?filter=machine&machine=sample-linux").items;
  change("POST", "/machines/sample-linux/pause");
  expect(box().paused?.by).toBe("Ada");
  change("PUT", "/machines/sample-linux/sharing", { sharing: "only_me" });
  expect(box().sharing).toBe("only_me");
  change("POST", "/machines/sample-linux/resume");
  expect(box().paused).toBeNull();
  expect(newest().map(({ type }) => type)).toEqual(
    expect.arrayContaining(["machine.paused", "machine.resumed", "machine.sharing_changed"]),
  );
});

test("settings keep what was chosen", () => {
  change("PUT", "/workspaces/dev/retry-settings", { enabled: true, runner: "other", max: 2 });
  expect(get("/workspaces/dev/retry-settings")).toEqual({ enabled: true, runner: "other", max: 2 });
  change("PUT", "/workspaces/dev/ai", { enabled: false });
  expect(get<{ offAt: string | null }>("/workspaces/dev/ai").offAt).not.toBeNull();
  change("PUT", "/agents/sample-codex/changes", { enabled: true });
  const { agents } = get<{ agents: { canWrite: boolean }[] }>("/agents");
  expect(agents.every(({ canWrite }) => canWrite)).toBe(true);
  change("PUT", "/workspaces/dev/job-types", {
    repositoryId: 3,
    workflow: "Nightly",
    job: "benchmarks",
    type: "test",
  });
  const { jobs } = get<JobTypeTimes>("/job-times/types?days=30");
  expect(jobs.find(({ job }) => job === "benchmarks")).toMatchObject({
    type: "test",
    typeBy: "dashboard",
  });
});
