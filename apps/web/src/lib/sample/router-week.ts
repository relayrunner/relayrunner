// The Router page's week for the dev preview (lib/sample/answers.ts), like GET
// /api/workspaces/:id/router-week.
import type { RouterWeek } from "@relayrunner/api-types";
import { WEEK_DAYS } from "../router-week.ts";
import { startOfDay, zoneParts } from "../time-zone.ts";
import {
  groupLanes,
  REPOSITORIES,
  routedBy,
  routerOf,
  sampleLanes,
  spread,
  sum,
  tally,
  workflowOf,
} from "./ledger.ts";
import { sampleDefault, sampleLinks } from "./router.ts";
import { sampleAutoJobs } from "./router-setup.ts";
import { sampleUnroutable } from "./unroutable.ts";

/** How busy each day of the week is, from Sunday. */
const BUSY = [0.25, 1, 1.05, 1.2, 1.1, 0.95, 0.3];

/** Dev preview: a week of the sample's jobs (ledger.ts) on one order. */
export function sampleRouterWeek(
  repo: string | null,
  router: string | null,
  now = Date.now(),
): RouterWeek {
  const starts = Array.from({ length: WEEK_DAYS }, (_, i) => startOfDay(now, i + 1 - WEEK_DAYS));
  const busy = starts.map((start) => {
    const { year, month, day } = zoneParts(start);
    return BUSY[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] ?? 1;
  });
  const links = sampleLinks();
  const name = router ?? (repo ? null : sampleDefault());
  const lanes = sampleLanes(WEEK_DAYS).filter(
    (lane) =>
      routedBy(lane, { repo, router: name, links }) ||
      (name === sampleDefault() && routedBy(lane, { repo, router: null, links })),
  );
  const providers = groupLanes(lanes, ({ runner }) => runner.provider).map(([provider, each]) => {
    const { runs, cost } = tally(each);
    return {
      provider,
      jobs: runs,
      costMicros: Math.round(cost * 1e6),
      bars: spread(runs, busy),
    };
  });
  const reasons =
    name && name !== sampleDefault()
      ? []
      : sampleUnroutable(now).reasons.filter(({ latest }) => !repo || latest.repository === repo);
  const { jobs: autoJobs } = sampleAutoJobs();
  const uses = groupLanes(lanes, workflowOf).map(([, rows]) => {
    const { repository, workflow } = rows[0]!;
    const repositoryId = REPOSITORIES[repository];
    const inWorkflow = autoJobs.filter(
      (job) => job.repositoryId === repositoryId && job.workflow === workflow,
    );
    const jobs = groupLanes(rows, (lane) => lane.job).map(([job, each]) => {
      const auto = inWorkflow.find(({ relayJob }) => relayJob === `relay-${job}`);
      return {
        name: job,
        shown: job,
        autoJobId: auto?.id ?? null,
        runs: tally(each).runs,
        lastAt: auto?.lastSeenAt ?? now,
        ...(name && routerOf(each[0]!) !== name && { unnamed: true as const }),
      };
    });
    return {
      repositoryId,
      repository,
      workflow,
      file: inWorkflow[0]?.workflowPath.split("/").at(-1) ?? null,
      jobs,
      runs: sum(jobs, ({ runs }) => runs),
      lastAt: Math.max(...jobs.map(({ lastAt }) => lastAt)),
    };
  });
  return {
    from: starts[0]!,
    to: now,
    starts,
    jobs: sum(providers, ({ jobs }) => jobs),
    costMicros: providers.length ? sum(providers, ({ costMicros }) => costMicros) : null,
    providers,
    failed: sum(reasons, ({ count }) => count),
    reasons,
    uses: uses.toSorted((a, b) => b.lastAt - a.lastAt),
  };
}
