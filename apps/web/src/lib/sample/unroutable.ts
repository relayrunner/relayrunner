// Why jobs couldn't route, for the dev preview (lib/sample/answers.ts), like GET
// /api/workspaces/:id/unroutable.
import { startOfDay } from "../time-zone";
import { sampleParam } from "./param.ts";
import type { UnroutableReport } from "@relayrunner/api-types";
import { UNROUTABLE_DAYS } from "../unroutable-report.ts";

const HOUR = 3_600_000;

/** Dev preview: a week with a few jobs that found nowhere to run. */
export function sampleUnroutable(now = Date.now()): UnroutableReport {
  const latest = (hoursAgo: number, repository: string, workflow: string, job: string) => ({
    at: now - hoursAgo * HOUR,
    repository,
    runId: 9_100_000_000 + hoursAgo,
    runAttempt: 1,
    workflow,
    job,
  });
  const reasons: UnroutableReport["reasons"] = [
    {
      kind: "routing",
      provider: "machine",
      reason: "machine_paused",
      count: 9,
      latest: latest(2, "acme/app", "CI", "test"),
    },
    {
      kind: "routing",
      provider: "github",
      reason: "minutes_limit",
      count: 4,
      latest: latest(20, "acme/site", "Preview", "build"),
    },
    {
      kind: "routing",
      provider: "blacksmith",
      reason: "spend_limit",
      count: 2,
      latest: latest(30, "acme/api", "CI", "lint"),
    },
    {
      kind: "routing",
      provider: "github",
      reason: "no_size",
      count: 1,
      latest: latest(50, "acme/api", "Docker", "image"),
    },
    {
      kind: "setup",
      provider: null,
      reason: "no_repo_access",
      count: 1,
      latest: latest(80, "acme/infra", "Terraform", "plan"),
    },
  ];
  return {
    from: startOfDay(now, 1 - UNROUTABLE_DAYS),
    to: now,
    failed: reasons.reduce((n, r) => n + r.count, 0),
    cause: { text: "build-mac was paused", count: reasons[0]!.count },
    reasons,
  };
}

/**
 * The past 24 hours, for the Overview's warning: a couple of jobs, too few to warn about, or a day
 * of a limit turning jobs away with `?sample=unroutable`.
 */
export function sampleRecentUnroutable(now = Date.now()): UnroutableReport {
  const [paused, minutes] = sampleUnroutable(now).reasons;
  const limited = sampleParam() === "unroutable";
  const reasons = limited
    ? [
        { ...minutes!, count: 121, latest: { ...minutes!.latest, at: now - 40 * 60_000 } },
        { ...paused!, count: 12 },
      ]
    : [{ ...paused!, count: 2 }];
  return {
    from: now - 24 * HOUR,
    to: now,
    failed: reasons.reduce((n, r) => n + r.count, 0),
    cause: {
      text: limited ? "GitHub-hosted was over its minutes limit" : "build-mac was paused",
      count: reasons[0]!.count,
    },
    reasons,
  };
}
