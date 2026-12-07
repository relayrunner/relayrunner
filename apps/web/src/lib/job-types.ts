import { api } from "@/lib/api";
import { addInside, addParts, emptyInside, type Inside } from "./job-phases.ts";
import { DAY_MS, JOB_TYPE_LABELS, type JobType } from "./job-times.ts";
import { zoneOffset } from "./time-zone.ts";
import { reportQuery, type TimeRange } from "./time-range.ts";
import type { JobTypeTime, JobTypeTimes } from "@relayrunner/api-types";
export type { JobTypeTime, JobTypeTimes };

export function getJobTypeTimes(range: TimeRange) {
  const query = reportQuery(range, { utcOffset: String(zoneOffset(Date.now())) });
  return api<JobTypeTimes>(`/job-times/types?${query}`);
}

/** A type, or "none" for jobs not sorted yet. */
export type TypeKey = JobType | "none";

// Every type's label, in the order types stack and list in, which their colors were checked for.
const TYPE_LABELS = {
  test: JOB_TYPE_LABELS.test,
  build: JOB_TYPE_LABELS.build,
  lint: JOB_TYPE_LABELS.lint,
  e2e: JOB_TYPE_LABELS.e2e,
  deploy: JOB_TYPE_LABELS.deploy,
  other: JOB_TYPE_LABELS.other,
  none: "Not sorted",
} satisfies Record<TypeKey, string>;

export const TYPE_ORDER = Object.keys(TYPE_LABELS) as TypeKey[];

export const typeLabel = (key: TypeKey) => TYPE_LABELS[key];

export const typeColor = (key: TypeKey) => `var(--job-${key})`;

export type TypeTotal = {
  key: TypeKey;
  ms: number;
  runs: number;
  /** Null when the window before isn't known. */
  priorMs: number | null;
  /** Its jobs with runs, the most time first. */
  jobs: JobTypeTime[];
  stepped: number;
  inside: Inside;
};

export type TypeSummary = {
  ms: number;
  runs: number;
  stepped: number;
  inside: Inside;
  /** Types with time in the window, in TYPE_ORDER. */
  types: TypeTotal[];
  /** Each day's local midnight, its run time by type and in all. */
  days: { start: number; ms: Partial<Record<TypeKey, number>>; total: number }[];
};

/** Adds the report's jobs up by type, for one repo or all of them. */
export function summarize(report: JobTypeTimes, repository = "all"): TypeSummary {
  const totals = new Map<TypeKey, TypeTotal>();
  const days = Array.from({ length: report.days }, (_, i) => ({
    start: report.start + i * DAY_MS,
    ms: {} as Partial<Record<TypeKey, number>>,
    total: 0,
  }));
  for (const job of report.jobs) {
    if (repository !== "all" && job.repository !== repository) continue;
    const key = job.type ?? "none";
    let total = totals.get(key);
    if (!total) {
      total = {
        key,
        ms: 0,
        runs: 0,
        priorMs: report.compare ? 0 : null,
        jobs: [],
        stepped: 0,
        inside: emptyInside(),
      };
      totals.set(key, total);
    }
    total.ms += job.ms;
    total.runs += job.runs;
    total.stepped += job.stepped;
    addParts(total.inside, job.parts, job.cached);
    if (total.priorMs !== null) total.priorMs += job.priorMs ?? 0;
    if (job.runs > 0) total.jobs.push(job);
    job.byDay.forEach((ms, i) => {
      const day = days[i];
      if (!ms || !day) return;
      day.ms[key] = (day.ms[key] ?? 0) + ms;
      day.total += ms;
    });
  }
  const types = TYPE_ORDER.flatMap((key) => {
    const total = totals.get(key);
    return total && total.ms > 0 ? [total] : [];
  });
  return {
    ms: types.reduce((sum, type) => sum + type.ms, 0),
    runs: types.reduce((sum, type) => sum + type.runs, 0),
    stepped: types.reduce((sum, type) => sum + type.stepped, 0),
    inside: types.reduce((sum, type) => addInside(sum, type.inside), emptyInside()),
    types,
    days,
  };
}

/** The change from the window before as a whole percent, or null when there's nothing to compare. */
export function change(total: TypeTotal) {
  if (total.priorMs === null || total.priorMs < 60_000) return null;
  return Math.round(((total.ms - total.priorMs) / total.priorMs) * 100);
}
