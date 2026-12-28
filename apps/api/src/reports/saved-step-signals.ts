// The hourly Signals task revisits today and, just after midnight, yesterday. Keep the step
// classifier's answers for those days in job_report_day. Unlike a finished report day, this is
// only a set of jobs we've seen. A late job, an import or a job missed by a concurrent save is
// read as usual. Losing a save only costs another read.
import type { SignalId } from "@relayrunner/api-types";
import { sql } from "drizzle-orm";
import { type Db, isMissingTable, prepare, schema } from "../db/index.ts";
import { valuesOf } from "../db/values.ts";
import { pack, unpack } from "./saved-days.ts";

const saved = schema.jobReportDay;
const REPORT = "step-signals";
// Bump when stepSignals or the rules it uses in step-phases.ts change.
const VERSION = 1;
// At most two days of keys go back to the query as JSON. Leave room under D1's 2 MB per
// parameter even with two 64-bit numbers in each key. Further jobs still count.
const MAX_JOBS_PER_DAY = 16_000;

type Signals = [SignalId, number][];
type Results = { empty: string[]; hits: [string, Signals][] };

// recordJobTiming never rewrites a finished job's steps or duration. Include updated_at so
// reopening a job on a failed spend write and finishing it again also invalidates its answer.
const key = sql`(j.id || ':' || j.updated_at)`;

export async function savedStepSignals(
  db: Db,
  installationId: number,
  from: number,
  today: number,
) {
  const scope = sql`${saved.installationId} = ${installationId} and ${saved.report} = ${REPORT}`;
  const stored = await db
    .select({
      day: saved.day,
      rows: sql<string | null>`case when ${saved.day} >= ${from} and ${saved.version} = ${VERSION}
        then ${saved.rows} end`,
    })
    .from(saved)
    .where(scope)
    .catch((error: unknown) => {
      if (!isMissingTable(error)) throw error;
      return null;
    });
  if (!stored) return;

  const days = new Map<number, Results>();
  const changed = new Set<number>();
  const empty: string[] = [];
  const hits = new Map<string, Signals>();
  for (const row of stored) {
    if (!row.rows || row.day > today) continue;
    const results = unpack(row.rows) as Results;
    days.set(row.day, results);
    empty.push(...results.empty);
    for (const [job, signals] of results.hits) hits.set(job, signals);
  }

  // Skip jobs with no signals before joining their runs. Hits still need the current job and
  // run for pricing and the workflow path. Only an unseen key needs the step JSON.
  const steps = hits.size
    ? sql`case when ${key} in ${valuesOf([...hits.keys()])} then null else cast(j.steps as text) end`
    : sql`cast(j.steps as text)`;
  return {
    columns: sql`${key} as "stepKey", ${steps} as steps`,
    exclude: empty.length ? sql`and ${key} not in ${valuesOf(empty)}` : sql``,
    hits,
    remember(day: number, job: string, signals: Signals) {
      // The first build also reads older days that the hourly task won't visit again.
      if (day < from || day > today) return;
      const results = days.get(day) ?? { empty: [], hits: [] };
      if (results.empty.length + results.hits.length >= MAX_JOBS_PER_DAY) return;
      if (signals.length) results.hits.push([job, signals]);
      else results.empty.push(job);
      days.set(day, results);
      changed.add(day);
    },
    // Join the signal_day batch. An unchanged run writes nothing.
    statements() {
      const writes = [];
      if (stored.some(({ day }) => day < from))
        writes.push(prepare(db, db.delete(saved).where(sql`${scope} and ${saved.day} < ${from}`)));
      for (const day of changed) {
        const rows = pack(days.get(day));
        const upsert = db
          .insert(saved)
          .values({ installationId, report: REPORT, version: VERSION, day, rows })
          .onConflictDoUpdate({
            target: [saved.installationId, saved.report, saved.day],
            set: { version: VERSION, rows: sql`excluded.rows` },
          });
        writes.push(prepare(db, upsert));
      }
      return writes;
    },
  };
}
