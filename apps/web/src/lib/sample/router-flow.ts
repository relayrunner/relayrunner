// Where jobs went for the dev preview (lib/sample/answers.ts), like GET /api/usage/flow.
import { DAY_MS } from "../job-times.ts";
import type { RouterFlow } from "../router-flow";
import { groupLanes, sampleLanes, tally } from "./ledger.ts";

/** Where the sample's jobs (ledger.ts) went over a window, epoch ms. */
export function sampleRouterFlow({ from, to }: { from: number; to: number }): RouterFlow {
  const days = Math.max(1, Math.round((to - from) / DAY_MS));
  const links = groupLanes(sampleLanes(days), ({ repository, route, runner }) =>
    [repository, route, runner.provider, runner.vcpus].join(),
  ).map(([, lanes]) => {
    const { repository, route, runner } = lanes[0]!;
    const { runs, minutes, cost } = tally(lanes);
    return {
      repository,
      route,
      provider: runner.provider,
      vcpus: runner.vcpus,
      jobs: runs,
      minutes,
      cost: Math.round(cost * 100) / 100,
    };
  });
  return { from, to, links, unpricedJobs: 0 };
}
