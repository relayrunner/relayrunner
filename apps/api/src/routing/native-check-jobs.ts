// Which `runs-on: relayrunner` jobs were native checks (src/checks/native-checks.ts). A webhook can't
// tell one from a relay, since only the claimed job's message lists its steps, so both are stored as
// 'pick' jobs. A check has no routing decision, and without this it reads as a relay whose decision
// was lost, which stops the run's stuck and failed jobs from being re-run (retries.ts).
import { and, eq } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { outlastOverload, retryRepeatable } from "../db/retry.ts";
import { log } from "../log.ts";

const table = schema.nativeCheckJob;

// How long a mark keeps trying to save while the database is overloaded, as a pick's decision does.
const SAVE_FOR_MS = 30_000;

/**
 * Notes that a claimed job is a native check. Never throws: a check that isn't noted counts as a
 * relay with no decision, so nothing is re-run on a guess.
 */
export async function recordNativeCheckJob(db: Db, jobId: number): Promise<void> {
  const insert = () => db.insert(table).values({ jobId }).onConflictDoNothing();
  try {
    await outlastOverload(
      () => retryRepeatable(insert, "native_check_job"),
      Date.now() + SAVE_FOR_MS,
    );
  } catch (error) {
    log.warn("pick.native_check_not_recorded", "native check not recorded", { jobId, error });
  }
}

/** The run's jobs that were native checks, in any attempt. */
export async function nativeCheckJobs(db: Db, repositoryId: number, runId: number) {
  const { workflowJob } = schema;
  try {
    return await db
      .select({
        id: workflowJob.id,
        name: workflowJob.name,
        runnerName: workflowJob.runnerName,
      })
      .from(workflowJob)
      .innerJoin(table, eq(table.jobId, workflowJob.id))
      .where(
        and(
          eq(workflowJob.repositoryId, repositoryId),
          eq(workflowJob.runId, runId),
          eq(workflowJob.kind, "pick"),
        ),
      );
  } catch (error) {
    // Until the table's migration has run.
    if (isMissingTable(error)) return [];
    throw error;
  }
}
