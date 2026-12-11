import { api } from "@/lib/api";
import { addInside, addParts, emptyInside, type Inside } from "./job-phases.ts";
import { DAY_MS, JOB_TYPE_LABELS } from "./job-times.ts";
import { zoneOffset } from "./time-zone.ts";
import { reportQuery, type TimeRange } from "./time-range.ts";
import { JOB_TYPES, type JobTypeTime, type JobTypeTimes } from "@relayrunner/api-types";
export type { JobTypeTime, JobTypeTimes };

export function getJobTypeTimes(range: TimeRange) {
  const query = reportQuery(range, { utcOffset: String(zoneOffset(Date.now())) });
  return api<JobTypeTimes>(`/job-times/types?${query}`);
}

/** A built-in type, a custom type's name, or "none" for jobs not sorted yet. */
export type TypeKey = string;

const NOT_SORTED = "none";

const LABELS: Record<string, string> = { ...JOB_TYPE_LABELS, [NOT_SORTED]: "Not sorted" };

/** Whether a type is built in, Not sorted included, rather than a custom name. */
export const isBuiltIn = (key: TypeKey) => key in LABELS;

export const typeLabel = (key: TypeKey) => LABELS[key] ?? key;

// Custom types share these colors, picked by a hash of the name so a type keeps its color.
const CUSTOM_COLORS = 3;

export const typeColor = (key: TypeKey) => {
  if (isBuiltIn(key)) return `var(--job-${key})`;
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return `var(--job-custom-${(Math.abs(hash) % CUSTOM_COLORS) + 1})`;
};

/**
 * Types in the order they stack and list in, which the built-in colors were checked for: the
 * built-in types, custom ones by name, then Other and Not sorted.
 */
function typeOrder(keys: Iterable<TypeKey>) {
  const custom = [...keys].filter((key) => !isBuiltIn(key)).sort((a, b) => a.localeCompare(b));
  return [...JOB_TYPES.filter((type) => type !== "other"), ...custom, "other", NOT_SORTED];
}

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
  /** Types with time in the window, in typeOrder. */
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
    const key = job.type ?? NOT_SORTED;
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
  const types = typeOrder(totals.keys()).flatMap((key) => {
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

/**
 * Sets one job's type: a built-in type or any other name, or null to go back to its name or AI.
 * Owners, admins and people who can push to its repo.
 */
export async function setJobType(
  workspaceId: string,
  job: Pick<JobTypeTime, "repositoryId" | "workflow" | "job">,
  type: string | null,
) {
  await api(`/workspaces/${encodeURIComponent(workspaceId)}/job-types`, {
    method: "PUT",
    body: JSON.stringify({ ...job, type }),
  });
}
