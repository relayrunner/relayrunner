// CI minutes by job type for the dev preview (lib/sample/answers.ts), like GET
// /api/job-times/types.
import type { PartTimes, SetupItem } from "../job-phases.ts";
import { DAY_MS, type JobType } from "../job-times.ts";
import { hasTrend, seededRandom } from "./shared.ts";
import { startOfDay } from "../time-zone.ts";
import { isBuiltIn, type JobTypeTimes } from "../job-types.ts";
import { groupLanes, jobOf, REPOSITORIES, sampleLanes, spread, tally } from "./ledger.ts";

// Types set on the page since it loaded, by repo id, workflow and job.
const chosen = new Map<string, string>();
/** Sets a job's type, or with `null` goes back to its name or AI. */
export function setSampleJobType(key: string, type: string | null) {
  if (type === null) chosen.delete(key);
  else chosen.set(key, type);
}

/** The sample's jobs (ledger.ts) over `days`, by type. */
export function sampleJobTypeTimes(days: number): JobTypeTimes {
  const random = seededRandom(11);
  const start = startOfDay(Date.now(), 1 - days);
  const compare = hasTrend(days);
  const jobs = groupLanes(sampleLanes(days), jobOf).map(([, lanes]) => {
    const { repository, workflow, job, ...sorted } = lanes[0]!;
    const own = chosen.get([REPOSITORIES[repository], workflow, job].join());
    const type = own ?? sorted.type;
    const typeBy = own ? "dashboard" : sorted.typeBy;
    const { runs, runSeconds } = tally(lanes);
    const ms = Math.round(runSeconds * 1000);
    const byDay = spread(
      ms,
      Array.from({ length: days }, (_, i) => {
        const weekday = new Date(start + i * DAY_MS).getUTCDay();
        return (weekday === 0 || weekday === 6 ? 0.25 : 1) * (0.6 + random() * 0.8);
      }),
    );
    return {
      repositoryId: REPOSITORIES[repository],
      repository,
      workflow,
      job,
      type,
      typeBy,
      runs,
      ms,
      priorMs: compare ? Math.round(ms * (0.75 + random() * 0.5)) : null,
      byDay,
      stepped: Math.round(runs * 0.8),
      ...sampleParts(
        isBuiltIn(type ?? "none") ? (type as JobType | null) : "other",
        ms * 0.8,
        random,
      ),
    };
  });
  jobs.sort((a, b) => b.ms - a.ms);
  return { days, start, ai: true, compare, jobs };
}

// Dev preview: a made-up split of `ms` of step time by part, the work share by type.
function sampleParts(type: JobType | null, ms: number, random: () => number) {
  const work = type === "lint" || type === "other" ? 0.35 : type === "e2e" ? 0.45 : 0.55;
  const setup = {
    runner: 0.08,
    checkout: 0.06,
    tools: 0.12,
    packages: 0.3,
    cache: 0.08,
    ...(type === "e2e" ? { browsers: 0.4, system: 0.2 } : {}),
    ...(type === "build" || type === "deploy" ? { images: 0.25 } : {}),
  };
  const rest = Object.values(setup).reduce((sum, each) => sum + each, 0);
  const parts: PartTimes = {
    [type === "build" ? "build" : type === "test" || type === "e2e" ? "test" : "other"]: Math.round(
      ms * work,
    ),
  };
  for (const [item, share] of Object.entries(setup))
    parts[item as keyof typeof setup] = Math.round(
      ((ms * (1 - work) * share) / rest) * (0.7 + random() * 0.6),
    );
  // Half the jobs cache their packages.
  const cached: SetupItem[] = random() < 0.5 ? ["packages"] : [];
  return { parts, cached };
}
