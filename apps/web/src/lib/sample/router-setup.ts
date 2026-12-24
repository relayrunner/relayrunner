import type { AccountUsage } from "../actions-usage.ts";
import type { AutoJob, AutoJobs } from "../auto-jobs.ts";
import type { RouterSetup, RunnerGroupCheck } from "../router-setup.ts";
import {
  groupLanes,
  isRouted,
  PUBLIC_REPO,
  REPOSITORIES,
  sampleLanes,
  tally,
  workflowOf,
  workflowRuns,
} from "./ledger.ts";
import { ADA } from "./people.ts";

/** Example GitHub accounts for the Router page's `VITE_AUTH_DISABLED=true` dev preview and tests. */
export function sampleRouterAccounts(
  kind: "team" | "enterprise" | "enterprise-shared" | "enterprise-trial" | "personal" = "team",
): AccountUsage[] {
  const cycleStart = new Date(
    Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
  ).toISOString();
  const base = {
    installationId: 1,
    accountLogin: "acme",
    accountType: "Organization",
    grossAmount: 0,
    netAmount: 0,
    overageAmount: 0,
    burnRatePerHour: 14,
    budget: null,
    cycleStart,
    readAt: new Date().toISOString(),
    spendApp: true,
    enterprise: null,
  };
  if (kind === "enterprise")
    return [
      {
        ...base,
        status: "not_available",
        reason: "enterprise",
        plan: "enterprise",
        quotaMinutes: null,
        usedMinutes: 31_400,
      },
    ];
  if (kind === "enterprise-shared" || kind === "enterprise-trial")
    return [
      {
        ...base,
        status: "ok",
        reason: null,
        plan: "enterprise",
        quotaMinutes: kind === "enterprise-trial" ? 3000 : 50_000,
        usedMinutes: 2180,
        enterprise: "acme-ent",
        includedMinutes: { plan: "enterprise:9", default: 50_000, own: null },
        enterpriseTrialEndsAt:
          kind === "enterprise-trial" ? new Date(Date.now() + 22 * 86_400_000).toISOString() : null,
        orgUsedMinutes: 1640,
      },
    ];
  if (kind === "personal")
    return [
      {
        ...base,
        accountLogin: ADA.login,
        accountType: "User",
        spendApp: null,
        status: "not_available",
        reason: "sign_in_needed",
        plan: null,
        quotaMinutes: null,
        usedMinutes: 0,
      },
    ];
  return [
    {
      ...base,
      status: "ok",
      reason: null,
      plan: "team",
      quotaMinutes: 3000,
      usedMinutes: 2520,
      // Larger runners bill from the first minute, so a team under its included minutes still pays.
      netAmount: 18.4,
      overageAmount: 18.4,
    },
  ];
}

/** The sample's repos and the workflows in them (ledger.ts), routed or not. */
export function sampleRouterSetup(): RouterSetup {
  const days = 14;
  const lanes = sampleLanes(days);
  return {
    days,
    workflows: groupLanes(lanes, workflowOf).map(([, rows]) => {
      const { repository, workflow } = rows[0]!;
      const jobs = groupLanes(rows, (lane) => lane.job).map(([name, each]) => ({
        name,
        legs: 1,
        label: each.some(isRouted) ? "ubuntu-latest" : each[0]!.runner.label,
        runs: tally(each).runs,
        minutes: Math.max(1, Math.round(each[0]!.seconds / 60)),
      }));
      const runs = workflowRuns(rows);
      return {
        repositoryId: REPOSITORIES[repository],
        repository,
        workflow,
        runs,
        routedRuns: rows.some(isRouted) ? runs : 0,
        jobs,
      };
    }),
    labels: groupLanes(
      lanes.filter((lane) => lane.runner.provider === "blacksmith"),
      (lane) => lane.runner.label,
    ).map(([label, rows]) => ({ key: "blacksmith", label, jobs: tally(rows).runs })),
    repos: Object.entries(REPOSITORIES)
      .map(([fullName, id]) => ({ id, fullName, private: fullName !== PUBLIC_REPO }))
      .toSorted((a, b) => a.fullName.localeCompare(b.fullName)),
    accessUrl: "https://github.com/organizations/acme/settings/installations/1",
  };
}

/** A Default runner group that leaves acme/infra out, for the dev preview's "Route a repo" sheet. */
export function sampleRunnerGroupCheck(): RunnerGroupCheck {
  return {
    groupName: "Default",
    settingsUrl: "https://github.com/organizations/acme/settings/actions/runner-groups/1",
    blocked: [{ repositoryId: REPOSITORIES["acme/infra"], block: "not_selected" }],
  };
}

/** Example auto jobs for the Router page's `VITE_AUTH_DISABLED=true` dev preview. */
export function sampleAutoJobs(): AutoJobs {
  const now = Date.now();
  const job = (id: number, relayJob: string, fields: Partial<AutoJob> = {}): AutoJob => ({
    id,
    repositoryId: 1,
    repository: "acme/app",
    workflowPath: ".github/workflows/ci.yml",
    workflow: "CI",
    relayJob,
    size: null,
    cpus: null,
    first: null,
    pinned: null,
    updatedAt: null,
    lastSeenAt: now - 3_600_000,
    canEdit: true,
    ...fields,
  });
  return {
    size: 2,
    jobs: [
      job(1, "relay-lint"),
      job(2, "relay-typecheck"),
      job(3, "relay-test", { size: 4, updatedAt: now - 2 * 86_400_000 }),
      job(4, "relay-build", { size: 4, first: "blacksmith" }),
      job(5, "relay-e2e", {
        workflowPath: ".github/workflows/e2e.yml",
        workflow: "E2E",
        cpus: 16,
        first: "blacksmith",
        unstarted: { count: 4, runId: 88, runAttempt: 1 },
      }),
      job(6, "relay-build-simulator", {
        repositoryId: REPOSITORIES["acme/ios"],
        repository: "acme/ios",
        pinned: ["depot"],
      }),
      job(7, "relay-image", {
        repositoryId: REPOSITORIES["acme/api"],
        repository: "acme/api",
        workflowPath: ".github/workflows/docker.yml",
        workflow: "Docker",
        pinned: ["blacksmith"],
      }),
    ],
  };
}
