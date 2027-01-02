// The API of the dev preview (VITE_AUTH_DISABLED) and the public demo (docs/demo.md): what each GET
// answers with sample data instead of the gateway. lib/api.ts imports this only in those modes, so
// none of it ships in the real dashboard. The demo shows it all in public: real people, machines and
// repos stay out, and so do claims about real providers beyond their list prices.
import type { HostedProviderId } from "@relayrunner/providers";
import { BASE_BOOK, HOSTED_PROVIDER_IDS, ratePrices } from "@relayrunner/providers";
import type { ActivityFilter, ActivityResult } from "@/lib/activity";
import type { RoutingRange } from "@/lib/admin-routing";
import { EVALUATION_RUNS } from "@/lib/evaluations";
import { BASE_CATALOG, type CatalogProvider, NO_COMPLIANCE } from "@relayrunner/providers/catalog";
import {
  type FreeMinutesProvider,
  type RunnerOrder,
  type RetrySettings,
} from "@relayrunner/runner-order";
import { allFlags } from "@/lib/flags";
import { DAY_MS } from "@/lib/job-times";
import { DEMO_FLAGS, SIGN_UP_URL } from "@/lib/demo";
import type { ProviderHealth } from "@/lib/provider-health";
import type { ChartPer } from "@/lib/providers";
import type { RunJob } from "@/lib/runs";
import { FILTER_KEYS, type SignalFilter, type SignalId } from "@/lib/signals";
import type { AutoJob } from "@/lib/auto-jobs";
import type { MachineSharing } from "@/lib/machines";
import { sampleActionsUsage, setSampleIncludedMinutes } from "./actions-usage";
import { sampleRoutingHealth } from "./admin-routing";
import { sampleAdminWorkspaces, sampleRoutedJobs } from "./admin-workspaces";
import {
  sampleAdminWorkspace,
  sampleWorkspaceJobs,
  sampleWorkspaceRateLimit,
} from "./admin-workspace";
import type { WorkspaceRange } from "@/lib/admin-workspace";
import {
  SAMPLE_HISTORY_WORKFLOWS,
  SAMPLE_WORKFLOWS,
  sampleEvaluation,
  sampleFailedEvaluation,
} from "./evaluations";
import { sampleJobTimes } from "./job-times";
import { sampleJobTypeTimes, setSampleJobType } from "./job-types";
import { sampleLiveJobs, sampleSiteLiveJobs } from "./live-jobs";
import {
  addSampleRunners,
  removeSampleMachine,
  sampleGithubRunners,
  sampleMachines,
  sampleOtherMachines,
  pauseSampleMachine,
  shareSampleMachine,
  failingMachine,
} from "./machines";
import { sampleProviderTrends } from "./provider-trends";
import { sampleProviderReport, sampleProvidersOverview } from "./providers";
import { sampleJobEstimates } from "./job-estimates";
import { sampleRouterWeek } from "./router-week";
import { sampleRecentUnroutable, sampleUnroutable } from "./unroutable";
import { sampleRouterFlow } from "./router-flow";
import { sampleRunnerReport } from "./runner-report";
import {
  sampleFilterOptions,
  sampleJobFailure,
  sampleJobs,
  sampleJobSteps,
  sampleMatches,
  sampleRunJobs,
  sampleRuns,
} from "./runs";
import { sampleNewOverview, sampleNewSignals, sampleStage } from "./new-account";
import { sampleOverview } from "./overview";
import {
  deleteSampleAiAnswers,
  disconnectSampleAgent,
  sampleAgents,
  sampleAi,
  sampleAutoJobSettings,
  pickSampleSendTo,
  sampleNotifications,
  sampleSendTo,
  sampleRetries,
  sampleSkipping,
  setSampleAgentChanges,
  setSampleAi,
  setSampleAutoJob,
  setSampleAutoSize,
  setSampleNotification,
  setSampleRetries,
  setSampleSkipping,
} from "./settings";
import { sampleSignalRuns, sampleSignals } from "./signals";
import { sampleChatChannels } from "./chat-channels";
import { sampleLogBucket, sampleTelemetry } from "./telemetry";
import { sampleActivityOptions, sampleActivityPage } from "./activity";
import { sampleJobRuns } from "./job-runs";
import { samplePullRequests } from "./pull-requests";
import { sampleAutoTopUp, sampleBalance, sampleLedgerPage, sampleSpend } from "./balance";
import { sampleCheckSavings, samplePlanUsage, sampleUsageReport } from "./usage";
import {
  sampleProviderSpend,
  sampleRouterConnections,
  sampleRouterFreeMinutes,
  makeSampleDefault,
  renameSampleRouter,
  setSampleResetDay,
  sampleRunnerOrder,
  saveSampleOrder,
} from "./router";
import { sampleRouterSetup, sampleRunnerGroupCheck } from "./router-setup";
import { sampleBreakdown } from "./breakdown";
import { sampleParam } from "./param";
import { sampleRepoChecks } from "./repo-checks";
import { sampleWorkflowReport } from "./workflow";

// A few providers labelled the way operators would, so lists show seals and pages show labels.
const SAMPLE_TRUST: Record<string, Pick<CatalogProvider, "trust" | "compliance">> = {
  blacksmith: {
    trust: "verified",
    compliance: {
      ...NO_COMPLIANCE,
      operatingSince: "2023-01",
      soc2: "type_2",
      zeroDataRetention: "yes",
      region: "us",
      privacyPolicyUrl: "https://example.com/privacy",
      termsUrl: "https://example.com/terms",
    },
  },
  depot: { trust: "verified", compliance: { ...NO_COMPLIANCE, operatingSince: "2022-06" } },
  github: { trust: "verified", compliance: NO_COMPLIANCE },
  ubicloud: { trust: "verified", compliance: NO_COMPLIANCE },
  latchkey: {
    trust: "community",
    compliance: { ...NO_COMPLIANCE, operatingSince: "2026-08", region: "eu" },
  },
};
// The demo keeps the catalog's own values, since these say things about real providers.
// Read while this file loads, which tests do without a page.
const BALANCE_SAMPLE =
  typeof window !== "undefined" && ["balance", "low-balance"].includes(sampleParam() ?? "");
const SAMPLE_LIVE = new Set<string>([
  "modal",
  // The runners New router's presets start with.
  "avrea",
  "checklane",
  "flamewill",
  "groundbox",
  "heaven",
  "homemade",
  "jog",
  "luxor",
  "tuist",
]);
const SAMPLE_CATALOG = import.meta.env.DEMO
  ? BASE_CATALOG
  : BASE_CATALOG.map((p) => ({
      ...p,
      ...SAMPLE_TRUST[p.id],
      // These are live in the sample workspace's catalog, as an operator sets them.
      ...(SAMPLE_LIVE.has(p.id) ? { status: "live" as const } : {}),
      // The mock provider's balance method is off, as an operator turns off an adapter still in the works.
      // `?sample=balance` keeps it on, for the Balance step.
      ...(p.id === "mock" && !BALANCE_SAMPLE
        ? { methods: { balance: false }, methodOverrides: { balance: false } }
        : {}),
      // Groundbox and Boat take the balance too, as an operator turns on a finished adapter.
      ...(p.id === "groundbox" || p.id === "boat"
        ? { methods: { ...p.methods, balance: true }, methodOverrides: { balance: true } }
        : {}),
    }));

type Answer = (match: RegExpMatchArray, query: URLSearchParams) => unknown;

// The window a report query asks for: `days` back from now, or `from` to `to`.
function windowOf(query: URLSearchParams, now = Date.now()) {
  const days = Number(query.get("days"));
  if (days > 0) return { from: now - days * DAY_MS, to: now };
  return { from: Number(query.get("from")), to: Number(query.get("to")) || now };
}

const daysOf = (query: URLSearchParams) => {
  const { from, to } = windowOf(query);
  return Math.max(1, Math.round((to - from) / DAY_MS));
};

// The jobs of the last run the sample listed, so a job's steps can follow its times.
const listedJobs = new Map<number, RunJob>();
// A job running now, which only the Overview and Runners pages list.
const runningJob = (id: number) => {
  const job = sampleLiveJobs().running.find((each) => each.id === id);
  return job && { startedAt: job.startedAt, completedAt: null, conclusion: null };
};

// The dev switcher's enterprise. The id has no enterprise, so GitHub serves a generated avatar.
const ACME_ENTERPRISE = {
  slug: "acme",
  avatar: "https://avatars.githubusercontent.com/b/999999999?v=4",
};

// The provider console speaks for Groundbox, with a price file read 3 hours ago and one change held
// for review.
function sampleProviderAccount(fields: Record<string, unknown> = {}, id = "groundbox") {
  const provider =
    BASE_CATALOG.find((p) => p.id === id) ?? BASE_CATALOG.find((p) => p.id === "groundbox")!;
  return {
    provider: {
      ...provider,
      priceUrl: "https://groundbox.dev/.well-known/runner-prices.json",
      compliance: {
        dataPolicyUrl: "https://groundbox.dev/legal/data",
        privacyPolicyUrl: "https://groundbox.dev/legal/privacy",
        termsUrl: "https://groundbox.dev/legal/terms",
        zeroDataRetention: "yes",
        soc2: "in_progress",
        region: "other",
        regionOther: "US and EU",
        subprocessors: "Amazon Web Services (compute, US)\nCloudflare (network)\nStripe (billing)",
      },
      ...fields,
    },
    check: { checkedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(), error: null },
    prices: ratePrices(BASE_BOOK, provider.id),
    waiting: [{ rate: "groundbox-windows-4vcpu", usd: 0.024, from: "2026-12-15" }],
  };
}

const ANSWERS: [RegExp, Answer][] = [
  [/^\/provider-account$/, () => sampleProviderAccount()],
  [/^\/admin\/provider-account\/([^/]+)$/, ([, id]) => sampleProviderAccount({}, id)],
  // How RelayRunner calls the provider: a saved URL (Provider API providers only), and which key
  // (never the key itself). Groundbox and PC Place have their own adapters; PC Place has no key yet.
  [
    /^(\/admin)?\/provider-account(\/[^/]+)?\/api$/,
    ([, , id]) =>
      id === "/pcplace"
        ? { kind: "adapter", baseUrl: null, keyHint: null, updatedAt: null }
        : id === "/groundbox"
          ? {
              kind: "adapter",
              baseUrl: null,
              keyHint: "3f9a",
              updatedAt: Date.now() - 2 * 86_400_000,
            }
          : {
              kind: "api",
              baseUrl: "https://api.example.com/v1/partners/relayrunner",
              keyHint: "3f9a",
              updatedAt: Date.now() - 2 * 86_400_000,
            },
  ],
  [
    /^\/me\/deletion$/,
    () => ({
      deleted: [{ id: "sample-personal", name: "ada" }],
      lastMember: [{ id: "sample-labs", name: "ada-labs", canDelete: true }],
      kept: [{ id: "sample-acme", name: "Acme" }],
      renewing: sampleParam() === "renewing" ? [{ id: "sample-labs", name: "ada-labs" }] : [],
      machines: 2,
    }),
  ],
  [
    /^\/overview$/,
    (_, q) => {
      const stage = sampleStage();
      return stage ? sampleNewOverview(stage, windowOf(q)) : sampleOverview(windowOf(q));
    },
  ],
  [/^\/usage$/, (_, q) => sampleUsageReport(daysOf(q))],
  [/^\/usage\/checks$/, (_, q) => sampleCheckSavings(daysOf(q))],
  [/^\/usage\/plan$/, () => samplePlanUsage()],
  [/^\/balance$/, () => sampleBalance()],
  [/^\/balance\/ledger$/, (_, q) => sampleLedgerPage(q.get("before"))],
  [/^\/balance\/spend$/, (_, q) => sampleSpend(q.get("month"))],
  [/^\/usage\/breakdown$/, (_, q) => sampleBreakdown(q, windowOf(q))],
  [/^\/usage\/flow$/, (_, q) => sampleRouterFlow(windowOf(q))],
  [/^\/usage\/pull-requests$/, (_, q) => samplePullRequests(windowOf(q), q)],
  [
    /^\/activity$/,
    (_, q) =>
      sampleActivityPage({
        filter: (q.get("filter") ?? undefined) as ActivityFilter | undefined,
        since: q.has("since") ? Number(q.get("since")) : undefined,
        repository: q.get("repository") ?? undefined,
        result: (q.get("result") ?? undefined) as ActivityResult | undefined,
        machine: q.get("machine") ?? undefined,
      }),
  ],
  [/^\/activity\/options$/, () => sampleActivityOptions()],
  [/^\/usage\/actions$/, () => sampleActionsUsage()],
  // The dev switcher's orgs (components/workspace-menu.tsx), two of them in one enterprise.
  [
    /^\/workspaces\/enterprises$/,
    () => ({
      workspaces: [
        { id: "dev", enterprise: null },
        { id: "dev-org", enterprise: ACME_ENTERPRISE },
        { id: "dev-org-2", enterprise: ACME_ENTERPRISE },
      ],
    }),
  ],
  [
    /^\/admin\/providers$/,
    () => ({
      providers: SAMPLE_CATALOG,
      workspaces: {},
      balanceLimits: {
        ubicloud: { vcpus: 32 },
        groundbox: { jobs: 20 },
        boat: { startsPerHour: 60 },
        pcplace: { vcpus: 8 },
        mock: {},
      },
    }),
  ],
  [/^\/admin\/prices$/, () => sampleAdminPrices()],
  [/^\/admin\/workspaces$/, () => sampleAdminWorkspaces()],
  [
    /^\/admin\/workspaces\/routed$/,
    (_, q) => sampleRoutedJobs((q.get("range") ?? "7d") as WorkspaceRange),
  ],
  [
    /^\/admin\/workspaces\/([^/]+)\/jobs$/,
    (_, q) => sampleWorkspaceJobs(q.get("range") as WorkspaceRange),
  ],
  [/^\/admin\/workspaces\/([^/]+)\/rate-limit$/, () => sampleWorkspaceRateLimit()],
  [/^\/admin\/workspaces\/([^/]+)\/plan$/, () => samplePlanUsage()],
  [/^\/admin\/workspaces\/([^/]+)\/balance$/, () => sampleAdminBalance()],
  [/^\/admin\/workspaces\/([^/]+)$/, ([, id]) => sampleAdminWorkspace(id!)],
  [
    /^\/admin\/workspaces\/([^/]+)\/jobs$/,
    (_, q) => sampleWorkspaceJobs((q.get("range") ?? "7d") as WorkspaceRange),
  ],
  [/^\/admin\/workspaces\/([^/]+)\/rate-limit$/, () => sampleWorkspaceRateLimit()],
  [/^\/admin\/workspaces\/([^/]+)$/, ([, id]) => sampleAdminWorkspace(id!)],
  [/^\/admin\/routing$/, (_, q) => sampleRoutingHealth(q.get("range") as RoutingRange)],
  // `?sample=history`: a new installation whose run history is still being read.
  [
    /^\/evaluations\/workflows$/,
    () => ({
      workflows: sampleParam() === "history" ? SAMPLE_HISTORY_WORKFLOWS : SAMPLE_WORKFLOWS,
    }),
  ],
  [
    /^\/evaluations\/history$/,
    () => ({ history: sampleParam() === "history" ? { state: "running", runs: 142 } : null }),
  ],
  [/^\/evaluations$/, () => ({ evaluations: [] })],
  [/^\/evaluations\/([^/]+)$/, ([, id]) => sampleEvaluationById(decodeURIComponent(id!))],
  [/^\/providers\/catalog$/, () => ({ providers: SAMPLE_CATALOG })],
  [/^\/providers\/connections$/, () => sampleRouterConnections()],
  [/^\/providers\/spend$/, () => sampleProviderSpend()],
  [
    /^\/providers\/(blacksmith|groundbox|checklane|jog|avrea)\/minutes$/,
    ([, provider]) => sampleRouterFreeMinutes(provider as FreeMinutesProvider),
  ],
  [
    /^\/providers\/([^/]+)\/trends$/,
    ([, provider], q) => {
      const days = daysOf(q);
      return sampleProviderTrends(sampleProviderReport(provider!, days).runners, days);
    },
  ],
  [/^\/providers\/([^/]+)$/, ([, provider], q) => sampleProviderReport(provider!, daysOf(q))],
  [
    /^\/providers$/,
    (_, q) => {
      const report = sampleProvidersOverview(daysOf(q), {
        per: (q.get("per") ?? "day") as ChartPer,
      });
      if (sampleParam() === "new") report.providers = [];
      if (q.get("view") !== "minutes") return report;
      const { bucketMs, buckets, pricesChecked, providers } = report;
      return {
        bucketMs,
        buckets,
        pricesChecked,
        providers: providers.map(({ provider, billedMinutes }) => ({ provider, billedMinutes })),
      };
    },
  ],
  [/^\/job-times$/, (_, q) => sampleJobTimes(daysOf(q))],
  [
    /^\/job-times\/runs$/,
    (_, q) =>
      sampleJobRuns(
        daysOf(q),
        Number(q.get("repositoryId")),
        q.get("workflow"),
        q.get("name") ?? "",
      ),
  ],
  [
    /^\/job-times\/workflow$/,
    (_, q) => sampleWorkflowReport(daysOf(q), Number(q.get("repositoryId")), q.get("workflow")),
  ],
  [/^\/job-times\/machines$/, (_, q) => ({ days: daysOf(q), machines: {} })],
  [/^\/job-times\/types$/, (_, q) => sampleJobTypeTimes(daysOf(q))],
  [/^\/job-times\/runner$/, (_, q) => sampleRunnerReport(q.get("key") ?? "", windowOf(q))],
  // The site's screenshots leave out build-01, a one-slot GitHub runner.
  // ?sample=other-machine: none here yet, but the user runs the Mac app in another workspace.
  [
    /^\/machines$/,
    () => ({
      machines: ["new", "other-machine"].includes(sampleParam() ?? "") ? [] : siteMachines(),
      others: sampleParam() === "other-machine" ? sampleOtherMachines() : [],
      usedMacApp: sampleParam() !== "new",
    }),
  ],
  // Two more on GitHub to add, and build-01, added already.
  [/^\/machines\/github-runners$/, () => ({ orgs: [sampleGithubRunners()] })],
  [/^\/machines\/[^/]+\/access$/, () => ({ access: "Default group · all private repos" })],
  [/^\/github\/installations\/\d+\/rate-limit$/, () => sampleWorkspaceRateLimit(640)],
  [/^\/machines\/mine$/, () => ({ machines: sampleMachines() })],
  [
    /^\/workspaces\/current\/setup$/,
    () => ({
      runners: sampleParam() !== "new" && sampleMachines().length > 0,
      routed: sampleParam() !== "new",
    }),
  ],
  [
    /^\/runs$/,
    (_, q) => {
      // The sample is the last few days: keep the runs the window holds, as the API would.
      const { from, to } = windowOf(q);
      const repo = q.get("repo");
      const workflow = q.get("workflow");
      const sample = sampleRuns();
      const runs = sample.runs.filter(
        (run) =>
          run.updatedAt >= from &&
          run.updatedAt < to &&
          (!repo || (run.repository === repo && run.workflow === workflow)) &&
          sampleMatches(run, q),
      );
      return { ...sample, runs };
    },
  ],
  [/^\/runs\/filters$/, () => sampleFilterOptions()],
  [/^\/runs\/live$/, () => (sampleParam() === "site" ? sampleSiteLiveJobs() : sampleLiveJobs())],
  [
    /^\/runs\/jobs$/,
    (_, q) => {
      const sample = sampleJobs(daysOf(q));
      return { ...sample, jobs: sample.jobs.filter((job) => sampleMatches(job, q)) };
    },
  ],
  [/^\/runs\/jobs\/(\d+)\/failure$/, ([, id]) => sampleJobFailure(Number(id))],
  [
    /^\/runs\/jobs\/(\d+)\/steps$/,
    ([, id]) => {
      const job = listedJobs.get(Number(id)) ?? runningJob(Number(id));
      return { steps: job ? sampleJobSteps(job) : null };
    },
  ],
  [
    /^\/runs\/\d+\/(\d+)\/\d+\/jobs$/,
    ([, runId]) => {
      const answer = sampleRunJobs({ runId: Number(runId) });
      listedJobs.clear();
      for (const job of answer.jobs) listedJobs.set(job.id, job);
      return answer;
    },
  ],
  [
    /^\/signals$/,
    (_, q) => {
      const stage = sampleStage();
      const report = sampleSignals(daysOf(q), filterOf(q));
      const answer = stage ? sampleNewSignals(stage, report) : report;
      if (q.get("breakdown") !== "0") return answer;
      const { breakdown: _breakdown, ...summary } = answer;
      return summary;
    },
  ],
  [
    /^\/signals\/runs$/,
    (_, q) =>
      sampleSignalRuns(
        {
          signal: q.get("signal") as SignalId,
          repository: q.get("in") ?? "",
          subject: q.get("subject") ?? "",
        },
        daysOf(q),
      ),
  ],
  [/^\/telemetry$/, () => sampleTelemetry()],
  [/^\/chat-channels$/, () => ({ channels: sampleChatChannels() })],
  [
    /^\/modal$/,
    // `?sample=modal-connect`: no token saved yet.
    () => ({
      connected: sampleParam() !== "modal-connect",
      tokenId: sampleParam() === "modal-connect" ? null : "ak-sample1234",
      secretHint: sampleParam() === "modal-connect" ? null : "9f3a",
      environment: null,
      image: sampleParam() === "modal-connect" ? null : "acme-ci:v3",
      imageSource: sampleParam() === "modal-connect" ? null : "modal",
      maxSandboxes: 5,
    }),
  ],
  [
    /^\/modal\/environments$/,
    () => ({
      items: [
        { name: "main", default: true },
        { name: "ci", default: false },
      ],
    }),
  ],
  [
    /^\/modal\/images$/,
    () => ({
      items: [
        { name: "acme-ci:v3", updatedAt: Date.now() / 1000 - 3600 },
        { name: "acme-ci:v2", updatedAt: Date.now() / 1000 - 9 * 86400 },
      ],
    }),
  ],
  [/^\/log-bucket$/, () => sampleLogBucket()],
  [
    /^\/workspaces\/[^/]+\/runner-order$/,
    (_, q) => sampleRunnerOrder(q.get("repo"), q.get("router")),
  ],
  // Boat's Evaluate page: `?sample=boat-connect` not connected yet, `?sample=boat-trial` connected
  // on the free trial, `?sample=boat-app` on a plan without Boat's GitHub App; otherwise ready.
  [/^\/providers\/boat\/readiness$/, () => sampleBoatReadiness(sampleParam())],
  // On a provider's Evaluate page, `?sample=connect`: its GitHub App isn't installed yet;
  // `?sample=personal`: a personal account, where GitHub can't tell, so the person confirms it.
  [
    /^\/workspaces\/[^/]+\/provider-apps$/,
    () => ({
      installed:
        sampleParam() === "connect"
          ? []
          : sampleParam() === "personal"
            ? null
            : // A few left out, so the Providers page shows some runner clouds not connected.
              HOSTED_PROVIDER_IDS.filter(
                (id) => !["latchkey", "monkci", "starsling", "warpbuild", "celesto"].includes(id),
              ),
    }),
  ],
  // A provider page's Disconnect dialog: in the runner order and one repo's own, with a job that
  // tries it first and one whose relay names only its labels.
  [
    /^\/workspaces\/[^/]+\/providers\/([a-z0-9-]+)\/disconnect$/,
    (match) => ({
      provider: match[1],
      orders: [
        { repository: null, steps: 1, lastOn: false },
        { repository: "acme/api", steps: 1, lastOn: false },
      ],
      firstJobs: 1,
      pinnedJobs: [{ repository: "acme/api", workflow: "Docker", job: "relay-image", only: true }],
      account: true,
    }),
  ],
  [
    /^\/workspaces\/[^/]+\/job-estimates$/,
    (_, q) => sampleJobEstimates(q.get("repo"), q.get("router")),
  ],
  [
    /^\/workspaces\/[^/]+\/router-week$/,
    (_, q) => sampleRouterWeek(q.get("repo"), q.get("router")),
  ],
  [
    /^\/workspaces\/[^/]+\/unroutable$/,
    (_, q) => {
      const { from, to } = windowOf(q);
      return to - from > DAY_MS ? sampleUnroutable() : sampleRecentUnroutable();
    },
  ],
  [/^\/workspaces\/[^/]+\/router-setup$/, () => sampleRouterSetup()],
  [/^\/workspaces\/[^/]+\/public-repos$/, () => ({ repositories: ["acme/docs"] })],
  [/^\/workspaces\/[^/]+\/repo-checks$/, () => sampleRepoChecks()],
  [/^\/workspaces\/[^/]+\/runner-group-check$/, () => ({ check: sampleRunnerGroupCheck() })],
  [/^\/workspaces\/[^/]+\/auto-jobs$/, () => sampleAutoJobSettings()],
  [/^\/workspaces\/[^/]+\/retry-settings$/, () => sampleRetries()],
  [/^\/workspaces\/[^/]+\/ai$/, () => sampleAi()],
  [/^\/workspaces\/[^/]+\/provider-health$/, () => sampleHealth()],
  // Every flag on, to show what's behind them, or only the released ones in the demo.
  [
    /^\/flags$/,
    () =>
      import.meta.env.DEMO
        ? { ...allFlags(false), ...Object.fromEntries(DEMO_FLAGS.map((key) => [key, true])) }
        : allFlags(true),
  ],
  [
    /^\/me\/notifications$/,
    () => ({ notifications: sampleNotifications(), sendTo: sampleSendTo() }),
  ],
  [/^\/agents$/, () => sampleAgents()],
  // `localStorage["rr-status-preview"] = "degraded"` (or downtime, maintenance) previews the banner,
  // and "github" previews an upstream GitHub Actions outage.
  [/^\/status$/, () => sampleServiceStatus()],
];

// What a change answers, from the body it sent and the parts of its path in brackets. Changes not listed go nowhere: the page keeps what
// it shows.
type Change = (
  body: Record<string, unknown>,
  query: URLSearchParams,
  method: string,
  parts: string[],
) => unknown;
const CHANGES: [RegExp, Change][] = [
  // Changes that reach something outside the sample: a provider or service's own account, or an
  // agent platform. The page shows why nothing happened.
  [
    /^\/(providers\/[^/]+\/connection|workspaces\/[^/]+\/providers\/[^/]+\/disconnect|telemetry|chat-channels|log-bucket|agents\/platforms|usage\/actions\/refresh)(\/|$)/,
    () => {
      throw new Error("This workspace is made up. Set up your own to do this.");
    },
  ],
  [
    /^\/workspaces\/[^/]+\/runner-order$/,
    ({ steps, name, makeDefault }, q, method) =>
      makeDefault
        ? makeSampleDefault(q.get("router") ?? "")
        : method === "PATCH"
          ? renameSampleRouter(q.get("router") ?? "", String(name))
          : saveSampleOrder(
              q.get("repo"),
              q.get("router"),
              method === "DELETE" ? null : ({ steps } as RunnerOrder),
            ),
  ],
  [/^\/machines\/github-runners$/, ({ runnerIds }) => addSampleRunners(runnerIds as number[])],
  [
    /^\/machines\/([^/]+)(?:\/workspace)?$/,
    (_body, _query, method, [id]) => (method === "DELETE" ? removeSampleMachine(id!) : {}),
  ],
  [
    /^\/machines\/([^/]+)\/(pause|resume)$/,
    (_body, _query, _method, [id, action]) => pauseSampleMachine(id!, action === "pause"),
  ],
  [
    /^\/machines\/([^/]+)\/sharing$/,
    ({ sharing }, _query, _method, [id]) => shareSampleMachine(id!, sharing as MachineSharing),
  ],
  [
    /^\/agents\/([^/]+)$/,
    (_body, _query, method, [id]) => (method === "DELETE" ? disconnectSampleAgent(id!) : {}),
  ],
  [
    /^\/agents\/([^/]+)\/changes$/,
    ({ enabled }, _query, _method, [id]) => setSampleAgentChanges(id!, enabled as boolean),
  ],
  [
    /^\/me\/notification-emails\/([^/]+)$/,
    ({ email }, _query, _method, [id]) => pickSampleSendTo(id!, email as string | null),
  ],
  [
    /^\/me\/notifications\/([^/]+)$/,
    ({ enabled, workspaceId }, _query, _method, [type]) =>
      setSampleNotification(
        decodeURIComponent(type!),
        enabled as boolean,
        workspaceId as string | undefined,
      ),
  ],
  [
    /^\/workspaces\/[^/]+\/retry-settings$/,
    (body) => setSampleRetries(body as unknown as RetrySettings),
  ],
  [/^\/workspaces\/[^/]+\/ai$/, ({ enabled }) => setSampleAi(enabled as boolean)],
  [/^\/workspaces\/[^/]+\/ai\/answers$/, () => deleteSampleAiAnswers()],
  [
    /^\/workspaces\/[^/]+\/provider-health$/,
    ({ enabled }) => setSampleSkipping(enabled as boolean),
  ],
  [
    /^\/workspaces\/[^/]+\/included-minutes$/,
    ({ minutes }) => setSampleIncludedMinutes(minutes as number | null),
  ],
  [
    /^\/workspaces\/[^/]+\/reset-days\/([^/]+)$/,
    ({ day }, _query, _method, [provider]) =>
      setSampleResetDay(provider as HostedProviderId, day as number),
  ],
  [/^\/workspaces\/[^/]+\/auto-size$/, ({ size }) => setSampleAutoSize(size as number)],
  [
    /^\/workspaces\/[^/]+\/auto-jobs\/(\d+)$/,
    (body, _query, _method, [id]) =>
      setSampleAutoJob(Number(id), body as Pick<AutoJob, "size" | "first">),
  ],
  [
    /^\/workspaces\/[^/]+\/job-types$/,
    ({ repositoryId, workflow, job, type }) =>
      setSampleJobType([repositoryId, workflow, job].join(), type as string | null),
  ],
  // Plans open Stripe, for a workspace of your own.
  [/^\/billing\/(checkout|portal)$/, () => ({ url: SIGN_UP_URL })],
  // A top-up comes back to the Balance page instead of opening Stripe.
  [/^\/balance\/top-up$/, () => ({ url: `${import.meta.env.BASE_URL}billing` })],
  [/^\/balance\/confirm$/, () => ({ credited: false })],
  // Auto top-up comes back as asked; saving a card comes back to the Balance page.
  [/^\/balance\/auto-top-up$/, (body) => ({ ...sampleAutoTopUp(), ...body, failure: null })],
  [
    /^\/balance\/card$/,
    (_body, _query, method) =>
      method === "DELETE"
        ? { ...sampleAutoTopUp(), enabled: false, card: null }
        : { url: `${import.meta.env.BASE_URL}billing` },
  ],
  // A new evaluation opens the running sample.
  [/^\/evaluations$/, (body) => ({ id: `sample:${body.provider}` })],
  // A listing or price file edit comes back saved.
  [/^\/provider-account$/, (body) => sampleProviderAccount(body)],
  // Saving the Modal token or its sandbox settings comes back saved (never with the secret).
  [
    /^\/modal$/,
    (body) =>
      body.tokenId
        ? {
            connected: true,
            tokenId: body.tokenId,
            secretHint: null,
            environment: body.environment ?? null,
            image: body.image ?? null,
            imageSource: body.imageSource ?? null,
            maxSandboxes: body.maxSandboxes ?? 5,
          }
        : {
            connected: false,
            tokenId: null,
            secretHint: null,
            environment: null,
            image: null,
            imageSource: null,
            maxSandboxes: 5,
          },
  ],
  [/^\/provider-account\/check$/, () => sampleProviderAccount()],
  [
    /^\/admin\/workspaces\/[^/]+\/credits$/,
    (body) => {
      const usd = Number(body.amountUsd);
      return body.confirm
        ? { applied: `Granted $${usd.toFixed(2)} of balance credit.` }
        : {
            preview: `Grant $${usd.toFixed(2)} of balance credit to Acme Robotics (balance $3.42 → $${(3.42 + usd).toFixed(2)}), because: ${String(body.reason)}. Nothing is charged; the workspace's Balance page shows it as credit from RelayRunner.`,
            confirm: "sample",
          };
    },
  ],
  [
    /^(\/admin)?\/provider-account(\/[^/]+)?\/api$/,
    (body) => ({
      kind: body.baseUrl === undefined ? "adapter" : "api",
      baseUrl: body.baseUrl === undefined ? null : String(body.baseUrl).replace(/\/+$/, ""),
      keyHint: body.apiKey ? String(body.apiKey).slice(-4) : "3f9a",
      updatedAt: Date.now(),
    }),
  ],
  [/^\/provider-account\/compliance$/, (body) => sampleProviderAccount({ compliance: body })],
];

// A workspace that paid twice, ran some partner runners, and got one grant.
function sampleAdminBalance() {
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  return {
    balanceMicros: 3_420_000,
    heldMicros: 1_200_000,
    spendableMicros: 2_220_000,
    credits: [
      { id: "c3", amountMicros: 5_000_000, source: "grant", createdAt: ago(2), by: "Sam Rivera" },
      { id: "c2", amountMicros: 10_000_000, source: "auto_top_up", createdAt: ago(6), by: null },
      { id: "c1", amountMicros: 25_000_000, source: "stripe", createdAt: ago(12), by: "Jo Park" },
    ],
  };
}

// An Evaluate page's `?id=sample:<provider>` runs 2 of 5; `sample:<provider>:waiting`, `:starting`,
// `:first` (run 1 going), `:done` and `:stopped-<n>` (stopped after n runs) show the other states.
function sampleEvaluationById(id: string) {
  const [, provider = "blacksmith", state] = id.split(":");
  if (state === "waiting") return sampleEvaluation(provider, 0, "waiting");
  if (state === "done") return sampleEvaluation(provider, EVALUATION_RUNS);
  if (state === "old")
    return {
      ...sampleEvaluation(provider, EVALUATION_RUNS),
      createdAt: Date.now() - 41 * 86_400_000,
      routedRuns: sampleParam() === "unused" ? 0 : 128,
    };
  if (state === "first") return sampleEvaluation(provider, 0);
  // `:mixed` has a job without a relay, which keeps its own runner.
  if (state === "mixed") {
    const report = sampleEvaluation(provider, EVALUATION_RUNS);
    const own = (job: { name: string }) => job.name === "e2e smoke";
    return {
      ...report,
      attempts: report.attempts.map((a) => ({
        ...a,
        jobs: a.jobs.map((job) => (own(job) ? { ...job, onProvider: false } : job)),
      })),
      jobs: report.jobs.map((job) => (own(job) ? { ...job, onProvider: false } : job)),
    };
  }
  // `:failed-<n>` fails after n passing runs; `:refused-<n>` has the provider refuse the job.
  if (state?.startsWith("failed-") || state?.startsWith("refused-"))
    return sampleFailedEvaluation(
      provider,
      Number(state.split("-")[1]) || 0,
      state.startsWith("refused-"),
    );
  if (state?.startsWith("stopped-"))
    return sampleEvaluation(provider, Number(state.slice(8)) || 0, undefined, true);
  if (state === "starting") {
    const report = sampleEvaluation(provider, 0);
    return {
      ...report,
      attempts: report.attempts.map((a) => ({ ...a, status: "waiting" as const, jobs: [] })),
    };
  }
  return sampleEvaluation(provider, 2);
}

// `?sample=unhealthy` on the page shows one runner type the Router skips, and `?sample=waiting` jobs
// that keep waiting on two providers.
function sampleHealth(): ProviderHealth {
  const sample = sampleParam();
  const retryAt = Date.now() + 8 * 60_000;
  return {
    enabled: sampleSkipping(),
    unhealthy:
      sample === "unhealthy"
        ? [{ key: "depot", label: "depot-ubuntu-24.04", misses: 3, retryAt }]
        : [],
    waits:
      sample === "waiting"
        ? [
            { key: "github", jobs: 1204 },
            { key: "blacksmith", jobs: 38 },
          ]
        : [],
  };
}

function filterOf(query: URLSearchParams): SignalFilter {
  return Object.fromEntries(
    FILTER_KEYS.flatMap((key) => (query.has(key) ? [[key, query.get(key)!]] : [])),
  );
}

/** The sample answer to an API call, as the gateway would send it. */
// Admin › Prices: a few providers' rates from our copies, one price file read the 2x guard held and
// one price a page shows that differs from ours.
function sampleAdminPrices() {
  const now = Date.now();
  const checkedAt = new Date(now - 3 * 3_600_000).toISOString();
  const rates = ["blacksmith", "depot", "ubicloud", "warpbuild"].flatMap((provider) =>
    ratePrices(BASE_BOOK, provider).map(({ rate, per, history }) => ({
      provider,
      rate,
      per,
      current: BASE_BOOK.usd(provider, rate, now),
      rows: history.map(({ usd, from }) => ({
        id: null,
        usd,
        from,
        source: null,
        createdBy: null,
      })),
    })),
  );
  const today = new Date(now).toISOString().slice(0, 10);
  return {
    rates,
    pending: [
      {
        id: "held-1",
        provider: "mock",
        rate: "linux-x64-2cpu-8gib",
        per: "runner",
        usd: 0.04,
        from: today,
        source: "https://mock.example/.well-known/runner-prices.json",
        current: 0.004,
        held: true,
      },
      {
        id: "drift-1",
        provider: "depot",
        rate: "linux",
        per: "vcpu",
        usd: 0.0035,
        from: today,
        source: "https://depot.dev/docs/github-actions/runner-types",
        current: 0.003,
        held: false,
      },
    ],
    checks: ["blacksmith", "depot", "ubicloud", "warpbuild"].map((provider) => ({
      provider,
      checkedAt,
      error: null,
    })),
  };
}

export function sampleAnswer(path: string, init?: RequestInit): unknown {
  const url = new URL(path, "http://sample");
  if (init?.method && init.method !== "GET") {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    for (const [pattern, change] of CHANGES) {
      const match = url.pathname.match(pattern);
      if (match) return change(body, url.searchParams, init.method, match.slice(1));
    }
    return {};
  }
  for (const [pattern, answer] of ANSWERS) {
    const match = url.pathname.match(pattern);
    if (match) return structuredClone(answer(match, url.searchParams));
  }
  // Logged too, since some callers carry on without an answer. The demo's check fails on it
  // (scripts/demo-check.mjs).
  const missing = `No sample data for GET ${url.pathname}`;
  console.error(missing);
  throw new Error(missing);
}

const SAMPLE_INCIDENTS: Record<string, string> = {
  degraded: "Delayed job routing",
  downtime: "Jobs are not being routed",
  maintenance: "Database maintenance until 10:30 AM",
};

function sampleServiceStatus() {
  const state = localStorage.getItem("rr-status-preview");
  if (state === "github") {
    return {
      state: "operational",
      incident: null,
      upstream: [{ name: "GitHub Actions", state: "downtime" }],
    };
  }
  if (!state || !(state in SAMPLE_INCIDENTS)) {
    return { state: "operational", incident: null, upstream: [] };
  }
  return { state, incident: SAMPLE_INCIDENTS[state], upstream: [] };
}

function sampleBoatReadiness(sample: string | null) {
  const connected = sample !== "boat-connect";
  const runsCi = connected && sample !== "boat-trial";
  const installed = runsCi && sample !== "boat-app";
  return {
    signIn: true,
    connected,
    rejected: false,
    accountName: connected ? "acme-dev" : null,
    githubAccount: "acme",
    plan: connected
      ? {
          key: runsCi ? "box_20" : "trial",
          dollars: runsCi ? 20 : 0,
          runsCi,
          blockedReason: null,
        }
      : null,
    install: installed
      ? {
          manageUrl: "https://github.com/organizations/acme/settings/installations/1",
          repositories: [
            { fullName: "acme/api", private: true, status: "ok" },
            { fullName: "acme/app", private: true, status: "ok" },
          ],
          allowPublicRepos: false,
        }
      : null,
    unreachable: false,
    ready: runsCi && installed,
  };
}

// `?sample=full-disk` shows a machine skipped for a full disk that keeps filling up, and
// `?sample=recovered` the same one while jobs get through again.
function siteMachines() {
  const sample = sampleParam();
  if (sample === "full-disk" || sample === "recovered")
    return sampleMachines().map((machine, i) =>
      i === 0 ? failingMachine(machine, sample === "full-disk") : machine,
    );
  return sample === "site"
    ? sampleMachines().filter((machine) => machine.name !== "build-01")
    : sampleMachines();
}
