import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { CliRequest, CliResponse } from "@relayrunner/blacksmith-cli/protocol";
import { blacksmith } from "./blacksmith.ts";
import { bead, beadBalance, beadConnections, beadFullSizes, beadJobs } from "./bead.ts";
import {
  beam,
  beamContainers,
  beamJobs,
  beamOutOfCredit,
  beamRunners,
  beamVcpuLimit,
} from "./beam.ts";
import { boat, boatLimits } from "./boat.ts";
import { depot } from "./depot.ts";
import { groundbox, groundboxAccount, parseAccount } from "./groundbox.ts";
import { jog, jogBalance, parseBalance } from "./jog.ts";
import { connectStream, envelope, namespace } from "./namespace.ts";
import { avrea } from "./avrea.ts";
import { type AdapterContext, ProviderApiError, ProviderAuthError } from "./types.ts";
import {
  quietrobot,
  quietRobotAccount,
  quietRobotJobs,
  quietRobotKeyEnds,
  quietRobotPools,
} from "./quietrobot.ts";
import { runloft, runloftBalance, runloftJobs } from "./runloft.ts";
import { ubicloud } from "./ubicloud.ts";
import { warpbuild } from "./warpbuild.ts";

// The fixtures follow each provider's published schema (Depot's OpenAPI spec, Namespace's protos,
// WarpBuild's API reference). None is a captured response yet: check them against a real account.
const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as unknown;

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

/** A fetch that answers each call with the next response, and records what it was asked. */
function fakeFetch(responses: (Response | (() => Response))[]) {
  const calls: Call[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = init?.body;
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof raw === "string" ? JSON.parse(raw) : raw,
    });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected call to ${String(input)}`);
    return typeof next === "function" ? next() : next;
  }) as typeof fetch;
  return { fetcher, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const ctx = (fetcher: typeof fetch, options: Record<string, string> = {}): AdapterContext => ({
  token: "tok_secret",
  options,
  fetch: fetcher,
});

const window = { start: new Date("2026-11-12T00:00:00Z"), end: new Date("2026-11-13T00:00:00Z") };

describe("Depot", () => {
  test("verify lists connections with the token as a bearer and names the GitHub account", async () => {
    const { fetcher, calls } = fakeFetch([json(fixture("depot-connections.json"))]);
    expect(await depot.verify(ctx(fetcher))).toEqual({ accountName: "acme" });
    expect(calls[0]!.url).toBe(
      "https://api.depot.dev/depot.core.v1.GithubActionsService/ListGithubActionsConnections",
    );
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
    expect(calls[0]!.headers.get("connect-protocol-version")).toBe("1");
  });

  test("usage pages through finished jobs in the window", async () => {
    const { fetcher, calls } = fakeFetch([
      json(fixture("depot-jobs-page-1.json")),
      json({ periodStart: "2026-11-09T00:00:00Z", periodEnd: "2026-12-09T00:00:00Z" }),
      json(fixture("depot-jobs-page-2.json")),
    ]);
    const usage = await depot.usage(ctx(fetcher), window);
    // No time range asks about the current billing period.
    expect(calls[1]!.url).toMatch(/\/GetGithubActionsUsageProjection$/);
    expect(calls[1]!.body).toEqual({});
    expect(usage.resetDay).toBe(9);
    expect([calls[0], calls[2]].map((call) => call!.body)).toEqual([
      {
        timeRange: { startAt: "2026-11-12T00:00:00.000Z", endAt: "2026-11-13T00:00:00.000Z" },
        statuses: ["GITHUB_ACTIONS_JOB_STATUS_FINISHED"],
        pageSize: 250,
      },
      expect.objectContaining({ pageToken: "page-2" }),
    ]);
    expect(usage.days).toEqual([]);
    // The job without a GitHub id is left out.
    expect(usage.jobs).toEqual([
      {
        jobId: "41000000001",
        runId: "18000000001",
        repository: "acme/widgets",
        jobName: "test (ubuntu)",
        runnerLabel: "depot-ubuntu-24.04-4",
        startedAt: new Date("2026-11-12T10:00:04Z"),
        finishedAt: new Date("2026-11-12T10:03:10Z"),
        billableSeconds: 186,
        queueSeconds: 4,
        costUsd: null,
      },
      expect.objectContaining({ jobId: "41000000002", billableSeconds: 38, queueSeconds: 2 }),
    ]);
  });

  test("usage keeps the jobs when Depot doesn't say its billing period", async () => {
    const { fetcher } = fakeFetch([
      json(fixture("depot-jobs-page-2.json")),
      json({ code: "internal" }, 500),
    ]);
    const usage = await depot.usage(ctx(fetcher), window);
    expect(usage.jobs).toHaveLength(1);
    expect(usage.resetDay).toBeNull();
  });

  test("a refused token is a ProviderAuthError; other failures are ProviderApiError", async () => {
    const refused = fakeFetch([json({ code: "unauthenticated" }, 401)]);
    await expect(depot.verify(ctx(refused.fetcher))).rejects.toBeInstanceOf(ProviderAuthError);
    const down = fakeFetch([new Response("bad gateway", { status: 502 })]);
    await expect(depot.verify(ctx(down.fetcher))).rejects.toBeInstanceOf(ProviderApiError);
  });
});

/** A Connect server-stream body: each message enveloped, then the end message. */
function streamBody(messages: unknown[], end: unknown = {}) {
  const parts = [
    ...messages.map((m) => envelope(0, new TextEncoder().encode(JSON.stringify(m)))),
    envelope(2, new TextEncoder().encode(JSON.stringify(end))),
  ];
  return new Blob(parts);
}

describe("Namespace", () => {
  test("verify reads today's usage from the region's Compute endpoint", async () => {
    const { fetcher, calls } = fakeFetch([json({ perDay: [] })]);
    expect(await namespace.verify(ctx(fetcher, { region: "eu" }))).toEqual({ accountName: null });
    expect(calls[0]!.url).toBe(
      "https://eu.compute.namespaceapis.com/namespace.cloud.compute.v1beta.UsageService/GetUsage",
    );
  });

  test("an unknown region falls back to us", async () => {
    const { fetcher, calls } = fakeFetch([json({ perDay: [] })]);
    await namespace.verify(ctx(fetcher, { region: "mars" }));
    expect(new URL(calls[0]!.url).host).toBe("us.compute.namespaceapis.com");
  });

  test("usage asks for each month's days on their own", async () => {
    const { fetcher, calls } = fakeFetch([
      json({ perDay: [] }),
      new Response(streamBody([])),
      json({ profiles: [] }),
      json({ perDay: [] }),
    ]);
    await namespace.usage(ctx(fetcher, { region: "us" }), {
      start: new Date("2026-11-20T00:00:00Z"),
      end: new Date("2026-12-13T21:00:00Z"),
    });
    const periods = calls.filter((call) => call.url.endsWith("/GetUsage")).map((call) => call.body);
    expect(periods).toEqual([
      {
        periodStart: { year: 2026, month: 11, day: 20 },
        periodEnd: { year: 2026, month: 11, day: 30 },
      },
      {
        periodStart: { year: 2026, month: 12, day: 1 },
        periodEnd: { year: 2026, month: 12, day: 13 },
      },
    ]);
  });

  test("usage reads unit minutes per day, each instance's GitHub job and each profile's shape", async () => {
    const { fetcher, calls } = fakeFetch([
      json(fixture("namespace-usage.json")),
      new Response(streamBody(fixture("namespace-report.json") as unknown[])),
      json(fixture("namespace-profiles.json")),
    ]);
    const usage = await namespace.usage(ctx(fetcher, { region: "us" }), window);

    expect(calls[0]!.body).toEqual({
      periodStart: { year: 2026, month: 11, day: 12 },
      periodEnd: { year: 2026, month: 11, day: 13 },
    });
    expect(calls[1]!.headers.get("content-type")).toBe("application/connect+json");

    expect(usage.days).toContainEqual({
      day: new Date("2026-11-11T00:00:00Z"),
      unit: "unit_minutes",
      quantity: 1040,
      costUsd: null,
    });
    expect(usage.days).toContainEqual({
      day: new Date("2026-11-12T00:00:00Z"),
      unit: "wall_minutes",
      quantity: 120,
      costUsd: null,
    });
    // The builder instance served no GitHub job.
    expect(usage.jobs).toEqual([
      {
        jobId: "42000000001",
        runId: "19000000001",
        repository: "acme/widgets",
        jobName: "build",
        runnerLabel: "namespace-profile-default",
        startedAt: new Date("2026-11-12T10:00:00Z"),
        finishedAt: new Date("2026-11-12T10:04:50Z"),
        // The instance ran from 09:59:55 to 10:05:00.
        billableSeconds: 305,
        queueSeconds: 20,
        costUsd: null,
      },
      expect.objectContaining({ jobId: "42000000002", billableSeconds: 120, queueSeconds: 7 }),
    ]);

    expect(calls[2]!.url).toBe(
      "https://global.namespaceapis.com/namespace.cloud.github.v1beta.ProfileService/ListProfiles",
    );
    // A profile without a shape is left out.
    expect(usage.shapes).toEqual([
      { label: "namespace-profile-default", platform: "linux", vcpus: 4, memoryGb: 16 },
      { label: "namespace-profile-ios", platform: "macos", vcpus: 6, memoryGb: 14 },
    ]);
  });

  test("usage still syncs when Namespace won't list profiles", async () => {
    const { fetcher } = fakeFetch([
      json({ perDay: [] }),
      new Response(streamBody([])),
      json({ code: "permission_denied" }, 403),
    ]);
    const usage = await namespace.usage(ctx(fetcher, { region: "us" }), window);
    expect(usage.shapes).toBeUndefined();
  });

  test("an error in the stream's end message is thrown, refused tokens as ProviderAuthError", async () => {
    const refused = fakeFetch([
      new Response(streamBody([], { error: { code: "unauthenticated", message: "bad token" } })),
    ]);
    await expect(
      connectStream(ctx(refused.fetcher), "https://us.compute.namespaceapis.com/x", {}),
    ).rejects.toBeInstanceOf(ProviderAuthError);

    const cut = fakeFetch([new Response(envelope(0, new TextEncoder().encode("{}")))]);
    await expect(
      connectStream(ctx(cut.fetcher), "https://us.compute.namespaceapis.com/x", {}),
    ).rejects.toThrow("ended without an end message");
  });
});

describe("WarpBuild", () => {
  test("verify reads a day of the CI billing report", async () => {
    const { fetcher, calls } = fakeFetch([json(fixture("warpbuild-billing.json"))]);
    expect(await warpbuild.verify(ctx(fetcher))).toEqual({ accountName: null });
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://api.warpbuild.com/api/v1/reports/billing/ci");
    expect(url.searchParams.get("per_page")).toBe("1");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
  });

  test("usage pages through billed jobs and keeps the daily chart", async () => {
    const { fetcher, calls } = fakeFetch([
      json(fixture("warpbuild-billing.json")),
      json(fixture("warpbuild-billing-page-2.json")),
    ]);
    const usage = await warpbuild.usage(ctx(fetcher), window);
    expect(calls.map((call) => new URL(call.url).searchParams.get("page"))).toEqual(["1", "2"]);
    expect(new URL(calls[0]!.url).searchParams.get("start_date")).toBe("2026-11-12T00:00:00.000Z");
    expect(usage.jobs).toEqual([
      {
        jobId: "43000000001",
        runId: "20000000001",
        repository: "acme/widgets",
        jobName: "build",
        runnerLabel: "warp-ubuntu-latest-x64-4x",
        startedAt: null,
        finishedAt: new Date("2026-11-12T10:00:00Z"),
        billableSeconds: 240,
        queueSeconds: null,
        costUsd: 0.032,
      },
      expect.objectContaining({ jobId: "43000000002", costUsd: 0.008 }),
    ]);
    expect(usage.days).toEqual([
      { day: new Date("2026-11-11T00:00:00Z"), unit: "jobs", quantity: 3, costUsd: 0.12 },
      { day: new Date("2026-11-12T00:00:00Z"), unit: "jobs", quantity: 2, costUsd: 0.06 },
    ]);
  });

  test("a refused key is a ProviderAuthError", async () => {
    const { fetcher } = fakeFetch([json({ error: "invalid api key" }, 401)]);
    await expect(warpbuild.verify(ctx(fetcher))).rejects.toBeInstanceOf(ProviderAuthError);
  });
});

describe("Ubicloud", () => {
  const project = "pjkkmx0f2vke4h36nk9cm8v8q0";
  const current = () => fixture("ubicloud-invoice-current.json");

  test("verify names the project and checks the token can see billing", async () => {
    const { fetcher, calls } = fakeFetch([
      json({ id: project, name: "acme-ci" }),
      json({ items: [] }),
    ]);
    expect(await ubicloud.verify(ctx(fetcher, { project }))).toEqual({ accountName: "acme-ci" });
    expect(calls.map((call) => call.url)).toEqual([
      `https://api.ubicloud.com/project/${project}`,
      `https://api.ubicloud.com/project/${project}/billing/invoice`,
    ]);
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
  });

  test("usage keeps this month's runner minutes and their cost after the runner credit", async () => {
    const { fetcher, calls } = fakeFetch([json(current())]);
    const usage = await ubicloud.usage(ctx(fetcher, { project }), window);
    expect(calls).toHaveLength(1);
    expect(usage).toEqual({
      jobs: [],
      // 4,000 runner minutes at $7.90, less the $2.50 credit, plus $0.40 of cache. Not the VM.
      days: [
        {
          day: new Date("2026-11-01T00:00:00Z"),
          unit: "runner_minutes_month",
          quantity: 4000,
          costUsd: 5.8,
        },
      ],
      resetDay: 1,
    });
  });

  test("usage also keeps the workspace's own GitHub account's share", async () => {
    const { fetcher } = fakeFetch([json(current())]);
    const usage = await ubicloud.usage({ ...ctx(fetcher, { project }), account: "Acme" }, window);
    // acme's 3,500 minutes cost $7.50 of the $7.90, so it gets that share of the $2.50 credit,
    // plus its repo's $0.40 of cache.
    expect(usage.days[1]).toEqual({
      day: new Date("2026-11-01T00:00:00Z"),
      unit: "account_runner_minutes_month",
      quantity: 3500,
      costUsd: Math.round((7.5 - (2.5 * 7.5) / 7.9 + 0.4) * 1000) / 1000,
    });
  });

  test("an invalid token is a ProviderAuthError", async () => {
    const { fetcher } = fakeFetch([json({ error: { code: 419 } }, 419), json({ items: [] })]);
    await expect(ubicloud.verify(ctx(fetcher, { project }))).rejects.toBeInstanceOf(
      ProviderAuthError,
    );
  });

  test("a self-hosted Ubicloud without billing says so", async () => {
    const { fetcher } = fakeFetch([json({ error: { type: "BillingNotEnabled" } }, 501)]);
    await expect(ubicloud.usage(ctx(fetcher, { project }), window)).rejects.toThrow(
      /Billing isn't enabled/,
    );
  });
});

describe("Avrea", () => {
  // Shaped like a real answer, with usage lines guessed: the captured one had none yet.
  const current = () => fixture("avrea-current-usage.json");
  const org = "org-019a0000000070008000000000000001";
  const self = (
    grants = [{ resource_type: "billing_usage", resource_id: null, access_level: "read" }],
  ) => json({ organization_id: org, api_key_id: "key-1", grants });

  test("verify finds the token's organization, then reads its current usage", async () => {
    const { fetcher, calls } = fakeFetch([self(), json(current())]);
    expect(await avrea.verify(ctx(fetcher))).toEqual({ accountName: null });
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.avrea.com/service-tokens/self",
      `https://api.avrea.com/orgs/${org}/billing/current-usage`,
    ]);
    expect(calls[1]!.headers.get("authorization")).toBe("Bearer tok_secret");
  });

  test("usage keeps the period's minutes and its cost after credits, before tax", async () => {
    const { fetcher } = fakeFetch([self(), json(current())]);
    const row = { day: new Date("2026-12-01T00:00:00Z"), quantity: 4500, costUsd: 9.5 };
    expect(await avrea.usage(ctx(fetcher), window)).toEqual({
      jobs: [],
      days: [
        { ...row, unit: "runner_minutes_month" },
        { ...row, unit: "account_runner_minutes_month" },
      ],
      resetDay: 1,
    });
  });

  test("an organization with no usage yet counts its free-tier minutes and nothing spent", async () => {
    // Captured from a real token with only the billing_usage grant, 2026-12-16.
    const { fetcher } = fakeFetch([self(), json(fixture("avrea-current-usage-empty.json"))]);
    const { days } = await avrea.usage(ctx(fetcher), window);
    expect(days[0]).toEqual({
      day: new Date("2026-12-01T00:00:00Z"),
      unit: "runner_minutes_month",
      quantity: 0,
      costUsd: 0,
    });
  });

  test("free-tier minutes used count even without a usage line", async () => {
    const body = fixture("avrea-current-usage-empty.json") as { data: Record<string, unknown> };
    const { fetcher } = fakeFetch([
      self(),
      json({ data: { ...body.data, free_tier_minutes_remaining: 2_250 } }),
    ]);
    expect((await avrea.usage(ctx(fetcher), window)).days[0]!.quantity).toBe(750);
  });

  test("a token without the billing usage grant is a ProviderAuthError", async () => {
    const { fetcher } = fakeFetch([
      self([{ resource_type: "analytics", resource_id: null, access_level: "read" }]),
    ]);
    await expect(avrea.verify(ctx(fetcher))).rejects.toBeInstanceOf(ProviderAuthError);
  });

  test("Avrea's 404 for a route the token can't reach is a ProviderAuthError", async () => {
    const { fetcher } = fakeFetch([
      json({ organization_id: org }),
      json({ error: "not found" }, 404),
    ]);
    await expect(avrea.usage(ctx(fetcher), window)).rejects.toBeInstanceOf(ProviderAuthError);
  });

  test("a personal key, which can't read /service-tokens/self, is a ProviderAuthError", async () => {
    const { fetcher } = fakeFetch([json({ error: "forbidden" }, 403)]);
    await expect(avrea.verify(ctx(fetcher))).rejects.toThrow(/service token/);
  });
});

describe("Blacksmith", () => {
  // Captured from a real organization's `blacksmith usage` and `blacksmith jobs list` output.
  const usage = fixture("blacksmith-usage.json");
  const jobs = fixture("blacksmith-jobs.json");

  function fakeCli(answer: CliResponse) {
    const requests: CliRequest[] = [];
    const cli = async (request: CliRequest) => {
      requests.push(request);
      return answer;
    };
    const noFetch = (async () => {
      throw new Error("Blacksmith reads go through its CLI");
    }) as unknown as typeof fetch;
    return {
      requests,
      ctx: (options: Record<string, string> = { organization: "relayrunner" }) => ({
        ...ctx(noFetch, options),
        cli,
      }),
    };
  }

  test("verify runs the CLI with the org token and organization, and names the installation", async () => {
    const { ctx: withCli, requests } = fakeCli({ ok: true, usage, jobPages: [] });
    expect(await blacksmith.verify(withCli())).toEqual({ accountName: "relayrunner" });
    expect(requests).toEqual([
      { kind: "verify", token: "tok_secret", organization: "relayrunner" },
    ]);
  });

  test("usage keeps billable and runtime minutes per day, and each job in the window", async () => {
    // A job from before the window, and the same job again on a second page.
    const old = { job_id: 1, created_at: "2026-11-19T10:00:00Z", billable_minutes: 2 };
    const page = jobs as { jobs: Record<string, unknown>[] };
    const { ctx: withCli, requests } = fakeCli({
      ok: true,
      usage,
      jobPages: [jobs, { jobs: [page.jobs[0], old] }],
    });
    const window = {
      start: new Date("2026-11-19T12:00:00Z"),
      end: new Date("2026-11-20T18:59:41Z"),
    };
    const result = await blacksmith.usage(withCli(), window);
    expect(requests).toEqual([
      {
        kind: "usage",
        token: "tok_secret",
        organization: "relayrunner",
        // Whole days, from the window's UTC midnight.
        start: "2026-11-19T00:00:00.000Z",
        end: "2026-11-20T18:59:41.000Z",
      },
    ]);
    expect(result.days.slice(0, 2)).toEqual([
      {
        day: new Date("2026-11-13T00:00:00Z"),
        unit: "billable_minutes",
        quantity: 8,
        costUsd: 0.016,
      },
      {
        day: new Date("2026-11-13T00:00:00Z"),
        unit: "runtime_minutes",
        quantity: 2,
        costUsd: null,
      },
    ]);
    expect(result.jobs.map((job) => job.jobId)).toHaveLength(5);
    expect(result.jobs[0]).toEqual({
      jobId: "136072852458",
      runId: "44671361640",
      repository: "relayrunner/relayrunner",
      jobName: "Apply migrations to production D1",
      runnerLabel: "blacksmith-4vcpu-ubuntu-2404",
      startedAt: new Date("2026-11-20T03:59:59Z"),
      finishedAt: new Date("2026-11-20T04:00:23Z"),
      // 24 seconds on 4 vCPU bills 4 minutes.
      billableSeconds: 240,
      queueSeconds: null,
      costUsd: null,
    });
  });

  test("a refused token is a ProviderAuthError; other failures and a missing org are ProviderApiError", async () => {
    const refused = fakeCli({ ok: false, reason: "auth", message: "401 Unauthorized" });
    await expect(blacksmith.verify(refused.ctx())).rejects.toBeInstanceOf(ProviderAuthError);
    const broken = fakeCli({ ok: false, reason: "error", message: "timed out" });
    await expect(blacksmith.verify(broken.ctx())).rejects.toBeInstanceOf(ProviderApiError);
    const noOrg = fakeCli({ ok: true, usage, jobPages: [] });
    await expect(blacksmith.verify(noOrg.ctx({}))).rejects.toBeInstanceOf(ProviderApiError);
    expect(noOrg.requests).toEqual([]);
    const noCli = { ...ctx(fetch, { organization: "relayrunner" }) };
    await expect(blacksmith.verify(noCli)).rejects.toBeInstanceOf(ProviderApiError);
  });
});

describe("bead", () => {
  const connections = (...accounts: string[]) => ({
    connections: accounts.map((account_login, i) => ({
      installation_id: 7 + i,
      account_login,
      account_type: "Organization",
      connected_at: "2026-12-28T00:00:00Z",
      suspended: false,
    })),
    labels: [
      { label: "bead", size: "medium", vcpus: 4, memory_mib: 8192, usd_per_minute: "0.002" },
    ],
  });
  const balance = {
    tier: "funded",
    paid_available_usd: "4.5",
    promotional_available_usd: "1",
    reserved_usd: "0.75",
    debt_usd: "0",
  };
  const acme = { organization: "acme" };

  test("verify reads both scopes and names the workspace's own GitHub account", async () => {
    const { fetcher, calls } = fakeFetch([json(connections("other", "Acme")), json(balance)]);
    expect(await bead.verify(ctx(fetcher, acme))).toEqual({ accountName: "Acme" });
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.bead.run/ci/github/connections",
      "https://api.bead.run/billing/balance",
    ]);
    expect(calls[0]!.headers.get("x-api-key")).toBe("tok_secret");
    expect(calls[0]!.headers.has("authorization")).toBe(false);
  });

  test("verify names another account when bead only has that one, or none before GitHub is connected", async () => {
    const other = fakeFetch([json(connections("other")), json(balance)]);
    expect(await bead.verify(ctx(other.fetcher, acme))).toEqual({ accountName: "other" });
    const none = fakeFetch([json(connections()), json(balance)]);
    expect(await bead.verify(ctx(none.fetcher, acme))).toEqual({ accountName: null });
  });

  test("a key without the billing scope is refused, and a sync stores nothing", async () => {
    const refused = { code: 403, message: "Billing read scope is not granted" };
    const { fetcher } = fakeFetch([json(connections("acme")), json(refused, 403)]);
    await expect(bead.verify(ctx(fetcher, acme))).rejects.toBeInstanceOf(ProviderAuthError);
    expect(await bead.usage(ctx(fetch), window)).toEqual({ jobs: [], days: [] });
  });

  test("reads the credit runners can use, which a locked trial's isn't", async () => {
    const { fetcher } = fakeFetch([
      json(balance),
      json({ ...balance, tier: "trial", paid_available_usd: "0", promotional_available_usd: "20" }),
    ]);
    expect(await beadBalance(ctx(fetcher))).toEqual({ freeUsd: 5.5, reservedUsd: 0.75 });
    expect(await beadBalance(ctx(fetcher))).toEqual({ freeUsd: 0, reservedUsd: 0 });
  });

  test("reads the labels, the sizes with no machine free and the latest jobs", async () => {
    const job = { repository: "acme/web", job_id: 1, run_attempt: 1, size: "medium" };
    const { fetcher, calls } = fakeFetch([
      json(connections("acme")),
      json({
        sizes: [
          { id: "small", admission_available: true },
          { id: "xlarge", admission_available: false },
        ],
      }),
      json({
        jobs: [
          {
            ...job,
            label: "bead",
            state: "queued",
            reason: "capacity",
            created_at: "2026-12-28T00:00:10Z",
            html_url: "https://github.com/acme/web/actions/runs/9002/job/1",
          },
          {
            ...job,
            label: "bead",
            state: "queued",
            machine_id: "m1",
            created_at: "2026-12-28T00:00:00Z",
          },
        ],
      }),
    ]);
    expect((await beadConnections(ctx(fetcher))).labels).toEqual([
      { label: "bead", size: "medium", usdPerMinute: 0.002 },
    ]);
    expect(await beadFullSizes(ctx(fetcher))).toEqual(["xlarge"]);
    expect(await beadJobs(ctx(fetcher), 7)).toEqual([
      {
        runId: 9002,
        label: "bead",
        createdAt: new Date("2026-12-28T00:00:10Z"),
        waiting: true,
        reason: "capacity",
      },
      {
        runId: null,
        label: "bead",
        createdAt: new Date("2026-12-28T00:00:00Z"),
        waiting: false,
        reason: null,
      },
    ]);
    expect(calls[2]!.url).toBe("https://api.bead.run/ci/github/jobs?installation_id=7");
  });
});

describe("Runloft", () => {
  const overview = {
    month: "2026-12",
    creditCents: 450,
    freeMinutesLeft: 20,
    freeMinutesTotal: 3000,
    heldCents: 216,
    activeJobs: 1,
    queuedJobs: 3,
    waitingJobs2: 1,
    waitingJobs4: 2,
    blockedReason: "insufficient_balance",
  };
  const job = {
    id: 1,
    repo: "Acme/web",
    label: "runloft-ubuntu-24.04",
    status: "queued",
    blockedReason: null,
    queuedAt: "2026-12-29T00:00:00Z",
    htmlUrl: "https://github.com/Acme/web/actions/runs/9002/job/1",
  };
  const account = { account: "42" };

  test("verify reads the jobs and the balance, and names the account its jobs are in", async () => {
    const { fetcher, calls } = fakeFetch([json({ items: [job] }), json(overview)]);
    expect(await runloft.verify(ctx(fetcher, account))).toEqual({ accountName: "Acme" });
    expect(calls[0]!.url).toBe("https://runloft.dev/api/accounts/42/jobs?cursor=&status=");
    expect(calls[1]!.url).toMatch(/\/api\/accounts\/42\/overview\?month=\d{4}-\d{2}$/);
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
    const none = fakeFetch([json({ items: [] }), json(overview)]);
    expect(await runloft.verify(ctx(none.fetcher, account))).toEqual({ accountName: null });
  });

  test("refuses a bad token, and a sync stores nothing", async () => {
    const { fetcher } = fakeFetch([json({ error: "unauthorized" }, 401), json(overview)]);
    await expect(runloft.verify(ctx(fetcher, account))).rejects.toBeInstanceOf(ProviderAuthError);
    expect(await runloft.usage(ctx(fetch), window)).toEqual({ jobs: [], days: [] });
  });

  test("reads the balance and which queued jobs it doesn't count yet", async () => {
    const { fetcher } = fakeFetch([
      json(overview),
      json({
        items: [
          job,
          { ...job, blockedReason: "insufficient_balance" },
          { ...job, status: "claimed" },
        ],
      }),
    ]);
    expect(await runloftBalance(ctx(fetcher, account))).toEqual({
      creditUsd: 4.5,
      freeMinutes: 20,
      heldUsd: 2.16,
      waiting: [
        { vcpus: 2, jobs: 1 },
        { vcpus: 4, jobs: 2 },
      ],
      blocked: "insufficient_balance",
    });
    const jobs = await runloftJobs(ctx(fetcher, account));
    expect(jobs.map(({ unread }) => unread)).toEqual([true, false, false]);
    expect(jobs[0]).toMatchObject({ owner: "Acme", runId: 9002, label: "runloft-ubuntu-24.04" });
  });
});

describe("Quiet Robot", () => {
  const usage = (limits: unknown, id = "payg") =>
    json({ organization: { id: "o1", name: "Acme" }, plan: { id, name: id }, limits });
  const credit = (status: string, ready = true) => json({ credit: { ready, status } });

  test("verify names the organization and whether it has the limits of an account without a card", async () => {
    const { fetcher, calls } = fakeFetch([
      usage({ concurrent: 1, usd: 1 }, "free"),
      credit("none"),
    ]);
    expect(await quietrobot.verify(ctx(fetcher))).toEqual({ accountName: "Acme", plan: "free" });
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.quietrobot.ai/api/v1/usage",
      "https://api.quietrobot.ai/api/v1/github-runners/setup",
    ]);
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
    const paid = fakeFetch([usage(null), credit("card")]);
    expect(await quietRobotAccount(ctx(paid.fetcher))).toEqual({
      name: "Acme",
      plan: "payg",
      limit: null,
      creditReady: true,
    });
    // One job, unless Quiet Robot says there's a card or credit.
    const silent = fakeFetch([usage(null), json({})]);
    expect(await quietRobotAccount(ctx(silent.fetcher))).toMatchObject({ plan: "free", limit: 1 });
    // Pay as you go keeps Free's limits until a card is added.
    const cardless = fakeFetch([usage(null), credit("none", false)]);
    expect(await quietRobotAccount(ctx(cardless.fetcher))).toMatchObject({
      plan: "free",
      limit: 1,
      creditReady: false,
    });
  });

  test("a refused key is a ProviderAuthError, and a sync stores nothing", async () => {
    const { fetcher } = fakeFetch([json({ error: { code: "unauthorized" } }, 401), credit("card")]);
    await expect(quietrobot.verify(ctx(fetcher))).rejects.toBeInstanceOf(ProviderAuthError);
    expect(await quietrobot.usage(ctx(fetch), window)).toEqual({ jobs: [], days: [] });
  });

  test("only a key on an account without a card ends by itself", () => {
    const saved = new Date("2026-12-29T12:00:00Z");
    expect(quietRobotKeyEnds("free", saved)).toEqual(new Date("2027-01-05T12:00:00Z"));
    expect(quietRobotKeyEnds("pro", saved)).toBeNull();
    expect(quietRobotKeyEnds(null, saved)).toBeNull();
  });

  test("reads each connection's repositories and limit", async () => {
    const pool = { owner: "Acme", repo: null, repositories: "all", maxRunners: 20, enabled: true };
    const { fetcher } = fakeFetch([
      json({
        pools: [
          pool,
          { ...pool, repositories: ["Acme/web"], enabled: false },
          { ...pool, repo: "api" },
        ],
      }),
    ]);
    expect(await quietRobotPools(ctx(fetcher))).toEqual([
      { owner: "Acme", repositories: null, maxRunners: 20, enabled: true },
      { owner: "Acme", repositories: ["web"], maxRunners: 20, enabled: false },
      { owner: "Acme", repositories: ["api"], maxRunners: 20, enabled: true },
    ]);
  });

  test("reads the latest jobs, which are finished, and why the others wait", async () => {
    const job = {
      repo: "Acme/web",
      labels: ["self-hosted", "quietrobot-4cpu"],
      status: "queued",
      queue: { reason: "plan_limit", message: "1 at once" },
      createdAt: "2026-12-29T00:00:00Z",
      githubUrl: "https://github.com/Acme/web/actions/runs/9002/job/1",
    };
    const { fetcher, calls } = fakeFetch([
      json({
        jobs: [job, { ...job, status: "running", queue: null }, { ...job, status: "idle" }],
      }),
    ]);
    const jobs = await quietRobotJobs(ctx(fetcher));
    expect(calls[0]!.url).toBe("https://api.quietrobot.ai/api/v1/github-runners/jobs?limit=200");
    expect(jobs[0]).toEqual({
      runId: 9002,
      repo: "Acme/web",
      label: "quietrobot-4cpu",
      createdAt: new Date("2026-12-29T00:00:00Z"),
      done: false,
      waitingFor: "plan_limit",
    });
    expect(jobs.map(({ done }) => done)).toEqual([false, false, true]);
  });
});

describe("Beam", () => {
  const workspace = { external_id: "ws-1", name: "acme" };

  test("verify names the GitHub account the workspace's runners are for", async () => {
    const { fetcher, calls } = fakeFetch([json(workspace), json(fixture("beam-runners.json"))]);
    expect(await beam.verify(ctx(fetcher))).toEqual({ accountName: "acme" });
    expect(calls.map((call) => call.url)).toEqual([
      "https://app.beam.cloud/api/v1/workspace/current",
      "https://app.beam.cloud/api/v1/vm/github-runners/ws-1",
    ]);
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
    // GitHub isn't connected in Beam yet: still a working key.
    const unlinked = fakeFetch([json(workspace), json({ enabled: true, installation: null })]);
    expect(await beam.verify(ctx(unlinked.fetcher))).toEqual({ accountName: null });
  });

  test("a refused key is a ProviderAuthError, and a sync stores nothing", async () => {
    const { fetcher } = fakeFetch([json({ message: "Unauthorized" }, 401)]);
    await expect(beam.verify(ctx(fetcher))).rejects.toBeInstanceOf(ProviderAuthError);
    expect(await beam.usage(ctx(fetch), window)).toEqual({ jobs: [], days: [] });
  });

  test("reads the runners in use, their limit and whether they're paused", async () => {
    const { fetcher } = fakeFetch([json(fixture("beam-runners.json"))]);
    expect(await beamRunners(ctx(fetcher), "ws-1")).toEqual({
      account: "acme",
      paused: false,
      running: 3,
      limit: 100,
    });
  });

  test("reads the latest jobs, and which are finished", async () => {
    const { fetcher } = fakeFetch([json(fixture("beam-jobs.json"))]);
    const jobs = await beamJobs(ctx(fetcher), "ws-1");
    expect(jobs.map(({ label, done }) => [label, done])).toEqual([
      ["beam-16vcpu-ubuntu-2404", false],
      ["beam-4vcpu-ubuntu-2404", false],
      ["beam-16vcpu-ubuntu-2404", false],
      ["beam-2vcpu-ubuntu-2404", true],
    ]);
    expect(jobs[0]).toMatchObject({ runId: 9002, createdAt: new Date("2026-12-27T00:00:45Z") });
  });

  test("reads the vCPU limit and what the running containers reserve", async () => {
    const { fetcher } = fakeFetch([
      json({ cpu_millicore_limit: 30_000, gpu_limit: 2 }),
      json([
        { status: "RUNNING", cpu: 16_000, reserved_cpu: 16_000 },
        { status: "RUNNING", cpu: 500 },
        { status: "STOPPING", cpu: 8_000, reserved_cpu: 8_000 },
      ]),
    ]);
    expect(await beamVcpuLimit(ctx(fetcher), "ws-1")).toBe(30);
    expect(await beamContainers(ctx(fetcher), "ws-1")).toEqual([16, 0.5]);
  });

  test("asks the MCP server's whoami for credit", async () => {
    const credit = (ok?: boolean) => json({ result: { structuredContent: { credit: { ok } } } });
    const { fetcher, calls } = fakeFetch([credit(true), credit(false), credit()]);
    expect(await beamOutOfCredit(ctx(fetcher))).toBe(false);
    expect(await beamOutOfCredit(ctx(fetcher))).toBe(true);
    expect(await beamOutOfCredit(ctx(fetcher))).toBeNull();
    expect(calls[0]).toMatchObject({
      url: "https://app.beam.cloud/api/v1/mcp?readonly=true",
      method: "POST",
      body: { method: "tools/call", params: { name: "whoami" } },
    });
    expect(calls[0]!.headers.get("accept")).toBe("application/json, text/event-stream");
  });
});

describe("Boat", () => {
  test("reads each window's starts left from /limits with the key as a bearer", async () => {
    const { fetcher, calls } = fakeFetch([json(fixture("boat-limits.json"))]);
    expect(await boatLimits(ctx(fetcher))).toEqual({
      minute: { remaining: 9, limit: 12 },
      hour: { remaining: 48, limit: 60 },
      day: { remaining: 153, limit: 200 },
    });
    expect(calls[0]!.url).toBe("https://boat.dev/api/v1/limits");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
  });

  test("an unlimited account has no windows", async () => {
    const unlimited = {
      ok: true,
      starts: { unlimited: true, minute: null, hour: null, day: null },
    };
    const { fetcher } = fakeFetch([json(unlimited), json(unlimited)]);
    expect(await boatLimits(ctx(fetcher))).toEqual({ minute: null, hour: null, day: null });
    // Still a working key.
    expect(await boat.verify(ctx(fetcher))).toEqual({ accountName: null });
  });

  test("a refused key is a ProviderAuthError, and a sync stores nothing", async () => {
    const refused = { ok: false, status: 401, code: "unauthorized", message: "Unauthorized" };
    const { fetcher } = fakeFetch([json(refused, 401)]);
    await expect(boat.verify(ctx(fetcher))).rejects.toBeInstanceOf(ProviderAuthError);
    expect(await boat.usage(ctx(fetch), window)).toEqual({ jobs: [], days: [] });
  });
});

describe("Groundbox", () => {
  test("reads the account's free minutes, spend and caps from /account with the key as a bearer", async () => {
    const { fetcher, calls } = fakeFetch([json(fixture("groundbox-account.json"))]);
    expect(await groundboxAccount(ctx(fetcher))).toEqual({
      team: "acme",
      plan: "free",
      status: "active",
      freeMinutes: {
        included: 3000,
        used: 1240.5,
        left: 1759.5,
        periodStart: "2026-11-01T00:00:00.000Z",
        resetsAt: "2026-12-01T00:00:00.000Z",
      },
      planEndsAt: null,
      balanceUsd: 5,
      ciSpentUsd: 0,
      caps: { dailyUsd: null, spentTodayUsd: 0, monthlyUsd: 20, spentThisMonthUsd: 0 },
    });
    expect(calls[0]!.url).toBe("https://api.groundbox.dev/v1/account");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
  });

  test("verify names the team after reading both /account and the ledger", async () => {
    const urls: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return String(input).includes("/billing/ledger")
        ? json({ data: [], next_cursor: null })
        : json(fixture("groundbox-account.json"));
    }) as typeof fetch;
    expect(await groundbox.verify(ctx(fetcher))).toEqual({ accountName: "acme", plan: "free" });
    expect(urls.sort()).toEqual([
      "https://api.groundbox.dev/v1/account",
      "https://api.groundbox.dev/v1/billing/ledger?limit=1",
    ]);
  });

  test("verify refuses a key without billing:read, with Groundbox's reason", async () => {
    const fetcher = (async (input: RequestInfo | URL) =>
      String(input).includes("/billing/ledger")
        ? json(
            {
              error: {
                code: "missing_scope",
                message: "This key does not have the billing:read scope",
              },
            },
            403,
          )
        : json(fixture("groundbox-account.json"))) as typeof fetch;
    const refused = groundbox.verify(ctx(fetcher));
    await expect(refused).rejects.toBeInstanceOf(ProviderAuthError);
    await expect(refused).rejects.toThrow(/billing:read/);
  });

  test("an answer missing fields reads as nothing known, never as a limit", () => {
    expect(parseAccount({ team: { name: "acme" } })).toEqual({
      team: "acme",
      plan: null,
      status: null,
      freeMinutes: null,
      planEndsAt: null,
      balanceUsd: null,
      ciSpentUsd: null,
      caps: null,
    });
  });

  test("sums the ledger's CI charges into each job's cost and each day's free minutes", async () => {
    const { fetcher, calls } = fakeFetch([
      json(fixture("groundbox-account.json")),
      json(fixture("groundbox-ledger.json")),
    ]);
    const midday = { start: new Date("2026-11-12T06:00:00Z"), end: window.end };
    const usage = await groundbox.usage(ctx(fetcher), midday);
    expect(calls[1]!.url).toBe("https://api.groundbox.dev/v1/billing/ledger?limit=200");
    expect(usage.resetDay).toBe(1);
    expect(usage.days).toEqual([
      // The sandbox charge is left out; the day is read whole despite the mid-day window.
      {
        day: new Date("2026-11-12T00:00:00Z"),
        unit: "free_minutes",
        quantity: 12.5,
        costUsd: 0.132,
      },
    ]);
    expect(usage.jobs.map((job) => [job.jobId, job.costUsd, job.billableSeconds])).toEqual([
      ["job-2", 0.132, null],
      ["job-1", 0, null],
    ]);
  });

  test("pages the ledger until a page ends before the window", async () => {
    const entry = (at: string) => ({
      kind: "usage",
      bucket: "plan",
      amount_micros: -1_000_000,
      usage: { kind: "ci", ci_job_id: `job-${at}` },
      created_at: at,
    });
    const { fetcher, calls } = fakeFetch([
      // A paid plan has no free minutes; its billing period's end gives the day.
      json({
        team: { name: "acme" },
        free_minutes: null,
        balance: { plan_expires_at: "2027-01-04T10:00:00.000Z" },
      }),
      json({ data: [entry("2026-11-12T20:00:00Z")], next_cursor: "c2" }),
      json({
        data: [entry("2026-11-12T01:00:00Z"), entry("2026-11-11T23:00:00Z")],
        next_cursor: "c3",
      }),
    ]);
    const usage = await groundbox.usage(ctx(fetcher), window);
    expect(usage.resetDay).toBe(4);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.url).toBe("https://api.groundbox.dev/v1/billing/ledger?limit=200&cursor=c2");
    expect(usage.days).toEqual([
      { day: new Date("2026-11-12T00:00:00Z"), unit: "free_minutes", quantity: 0, costUsd: 2 },
    ]);
  });
});

describe("calling fetch", () => {
  // The Workers runtime's fetch throws "Illegal invocation" when called with any `this` but the
  // global scope, as `ctx.fetch(...)` would.
  function strictFetch(this: unknown) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    return Promise.resolve(json(fixture("groundbox-account.json")));
  }

  test("every adapter calls it unbound, as Workers needs", async () => {
    const context = ctx(strictFetch as unknown as typeof fetch);
    expect(await groundbox.verify(context)).toEqual({ accountName: "acme", plan: "free" });
    // Namespace's streaming calls make their own request; the fixture isn't a stream, so the call
    // fails, but not on how fetch was called.
    await expect(connectStream(context, "https://example.test", {})).rejects.not.toThrow(
      "Illegal invocation",
    );
  });
});

describe("Jog", () => {
  const jogCtx = (fetcher: typeof fetch) => ctx(fetcher, { organization: "acme" });

  test("reads the balance for the workspace's account with the route version Jog asks for", async () => {
    const { fetcher, calls } = fakeFetch([json(fixture("jog-balance.json"))]);
    expect(await jogBalance(jogCtx(fetcher))).toEqual({
      availableUsd: 56.21,
      creditLineUsd: 0,
      freeMinutes: { month: 5000, used: 4200, left: 800, pocketLeft: 750 },
    });
    expect(calls[0]!.url).toBe("https://usejog.com/api/orgs/acme/billing/balance");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok_secret");
    expect(calls[0]!.headers.get("jog-route-version")).toBe("1");
  });

  test("keeps the days and the pages of runs it read when Jog stops partway", async () => {
    const window = {
      start: new Date("2026-12-24T00:00:00Z"),
      end: new Date("2026-12-24T21:00:00Z"),
    };
    const answer = (last: () => Response) =>
      (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/billing/days"))
          return json({ days: [{ day: "2026-12-24", charged: 1_000_000, jobs: 2 }] });
        if (url.searchParams.has("after")) return last();
        return json({
          runs: [{ jobId: 7, at: "2026-12-24T20:00:00Z", seconds: 60 }],
          next: "page-2",
        });
      }) as typeof fetch;

    // Without a Retry-After, Jog asks for a minute.
    const usage = await jog.usage(
      jogCtx(answer(() => json({ error: "github_limit" }, 429))),
      window,
    );
    expect(usage.days).toHaveLength(1);
    expect(usage.jobs.map((job) => job.jobId)).toEqual(["7"]);
    expect(usage.incomplete).toMatchObject({ retryAfterSeconds: 60 });

    // A refused token is still the connection's problem.
    await expect(
      jog.usage(jogCtx(answer(() => json({ error: "not_owner" }, 403))), window),
    ).rejects.toBeInstanceOf(ProviderAuthError);
  });

  test("a field Jog leaves out never blocks", () => {
    expect(parseBalance({})).toEqual({ availableUsd: null, creditLineUsd: 0, freeMinutes: null });
    expect(parseBalance({ available: -1_000_000, creditLine: 5_000_000 }).creditLineUsd).toBe(5);
  });

  test("verify needs a billing token and names the account", async () => {
    const { fetcher } = fakeFetch([json(fixture("jog-balance.json"))]);
    expect(await jog.verify(jogCtx(fetcher))).toEqual({ accountName: "acme" });
    const refused = fakeFetch([
      json({ error: "key_not_allowed", message: "This token can't read billing." }, 403),
    ]);
    await expect(jog.verify(jogCtx(refused.fetcher))).rejects.toBeInstanceOf(ProviderAuthError);
  });

  test("usage reads last month's and this month's days again, and each run's billed time", async () => {
    const urls: string[] = [];
    const headers: Record<string, string | null> = {};
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      headers[new URL(url).pathname] = new Headers(init?.headers).get("jog-route-version");
      return url.includes("/billing/days")
        ? json(fixture("jog-days.json"))
        : json(fixture("jog-runs.json"));
    }) as typeof fetch;
    const usage = await jog.usage(jogCtx(fetcher), window);

    const days = new URL(urls.find((u) => u.includes("/billing/days"))!);
    expect(Object.fromEntries(days.searchParams)).toEqual({
      from: "2026-10-01",
      to: "2026-11-13",
      tz: "UTC",
    });
    const runs = new URL(urls.find((u) => u.includes("/advice/runs"))!);
    expect(runs.searchParams.get("until")).toBe("2026-11-13T00:00:00Z");
    expect(headers).toEqual({
      "/api/orgs/acme/billing/days": "1",
      "/api/orgs/acme/advice/runs": "5",
    });

    expect(usage.days).toContainEqual({
      day: new Date("2026-11-01T00:00:00Z"),
      unit: "jobs",
      quantity: 212,
      costUsd: 4.18,
    });
    // Only the run charged in the window, with its billed time; its cost is before free minutes.
    expect(usage.jobs).toEqual([
      {
        jobId: "31415926535",
        runId: null,
        repository: "acme/web",
        jobName: "test",
        runnerLabel: "jog-4vcpu",
        startedAt: null,
        finishedAt: new Date("2026-11-12T16:02:10Z"),
        billableSeconds: 312,
        queueSeconds: null,
        costUsd: null,
      },
    ]);
  });
});
