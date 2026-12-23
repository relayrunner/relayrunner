// GET /api/usage/breakdown in the dev preview: a month of CI with a weekday rhythm, split by
// operating system, provider, job type or repo, enough for the share cards.
import { DAY_MS } from "@/lib/job-times";
import { FAILED, groupLanes, type Lane, sampleLanes, spread, sum, tally } from "./ledger";
import { seededRandom } from "./shared";

// What each cut reads from a job.
const CUTS: Record<string, (lane: Lane) => string> = {
  os: ({ runner }) =>
    runner.system === "macos" || runner.system === "windows" ? runner.system : "linux",
  provider: ({ runner }) => runner.provider,
  job_type: ({ type }) => type ?? "other",
  repository: ({ repository }) => repository,
};

/** The sample's jobs (ledger.ts) in a window, cut one way. */
export function sampleBreakdown(
  query: URLSearchParams,
  { from, to }: { from: number; to: number },
) {
  const by = query.get("by") ?? "repository";
  const repo = query.get("repo");
  const lanes = sampleLanes(Math.max(1, Math.round((to - from) / DAY_MS))).filter(
    (lane) => !repo || lane.repository === repo,
  );
  const random = seededRandom(7);
  const firstDay = Math.floor(from / DAY_MS);
  const days = Array.from(
    { length: Math.max(1, Math.ceil((to - from) / DAY_MS)) },
    (_, i) => (firstDay + i) * DAY_MS,
  );
  // Weekdays busy, weekends quiet.
  const weights = days.map((day) => {
    const weekday = new Date(day).getUTCDay();
    return (weekday === 0 || weekday === 6 ? 0.27 : 1) * (0.75 + random() * 0.5);
  });
  const rows = groupLanes(lanes, CUTS[by] ?? CUTS.repository!)
    .map(([key, group]) => {
      const { runs, minutes, cost } = tally(group);
      return {
        key,
        jobs: runs,
        minutes,
        cost: Math.round(cost * 100) / 100,
        failures: Math.round(runs * FAILED),
        ...(query.get("perDay") === "1" && { perDay: { minutes: spread(minutes, weights) } }),
      };
    })
    .toSorted((a, b) => b.minutes - a.minutes);
  return {
    by,
    from,
    to,
    days: days.map((day) => new Date(day).toISOString().slice(0, 10)),
    total: {
      jobs: sum(rows, (row) => row.jobs),
      minutes: sum(rows, (row) => row.minutes),
      cost: sum(rows, (row) => row.cost),
      failures: sum(rows, (row) => row.failures),
    },
    rows,
    rest: null,
    ...(by === "job_type" && { ai: true }),
  };
}
