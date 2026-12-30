import { routeLabel } from "../routing/labels.ts";
import { AppObject } from "./app-object.ts";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { deleteRunner } from "../github/runners-api.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { mintRepoFirst } from "../routing/repo-runner.ts";
import {
  decodeJitConfig,
  latestRunnerVersion,
  RunnerClient,
  waitForJob,
} from "../routing/runner-protocol.ts";
import {
  endReason,
  jobStillQueued,
  MAX_END_TRIES,
  STRANDED_MESSAGES,
  strandedRunnerName,
  type StrandedReason,
} from "../routing/stranded-jobs.ts";
import { traced } from "../tracing.ts";
import { log } from "../log.ts";

export interface StrandedWork {
  routeId: string;
  jobId: number;
  installationId: number;
  repo: string;
  reason: StrandedReason;
  // The label the job is queued on, when it isn't the route's own `rr-<id>`: an added
  // runner's `rr-runner-` label.
  label?: string;
}

// How long the runner waits for GitHub to offer it the job.
const WAIT_FOR_JOB_MS = 2 * 60_000;
// How long after a try that didn't end the job the next one goes.
const RETRY_MS = 60_000;

// One per route whose job no machine can take (src/routing/stranded-jobs.ts), addressed by route id. Acts
// as a one-job runner on the route's label: claims the job and fails it with the reason, so the
// run finishes now instead of sitting queued for 24 hours, and automatic retries can pick again.
export class StrandedJob extends AppObject {
  // Idempotent: the job is only ended once. True when this call started it.
  async start(work: StrandedWork): Promise<boolean> {
    if (await this.ctx.storage.get("started")) return false;
    await this.ctx.storage.put({ started: true, work });
    await this.ctx.storage.setAlarm(Date.now());
    return true;
  }

  async alarm() {
    const work = await this.ctx.storage.get<StrandedWork>("work");
    if (!work) return;
    // The Router tries an added runner's job again itself (Router.checkAddedJob).
    const limit = work.label && work.reason !== "paused" ? 1 : MAX_END_TRIES;
    // Counted before trying, so a try cut off by a reset counts too.
    const tries = ((await this.ctx.storage.get<number>("tries")) ?? 0) + 1;
    if (tries > limit) {
      await this.ctx.storage.delete("work");
      return;
    }
    await this.ctx.storage.put("tries", tries);
    let outcome: Outcome;
    try {
      outcome = await traced(
        "stranded.end",
        {
          "relayrunner.route_id": work.routeId,
          "github.job_id": work.jobId,
          "github.repository": work.repo,
        },
        () => endJob(this.env, work),
      );
    } catch (error) {
      outcome = { result: "error" };
      log.error("stranded.not_ended", "stranded job not ended", { ...work, error });
    }
    const { result } = outcome;
    if ((result === "error" || result === "no_job") && tries < limit)
      await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
    else await this.ctx.storage.delete("work");
    log.info("stranded.ended", "stranded job", { ...work, ...outcome, tries });
  }
}

// How a try went, and for an ended job the reason its message gave.
type Outcome = { result: string; reason?: StrandedReason };

async function endJob(env: Env, work: StrandedWork): Promise<Outcome> {
  const db = createDb(env.DB);
  const token = await appInstallationToken(env, work.installationId);
  if (!(await jobStillQueued(db, async () => token, work.repo, work.jobId)))
    return { result: "not_queued" };
  const [{ jit, scope }, version] = await Promise.all([
    mintRepoFirst(
      token,
      work.repo,
      {
        // A try cut off by a reset leaves its runner registered, and GitHub refuses a second
        // one with the same name.
        name: `${strandedRunnerName(work.routeId)}-${Date.now().toString(36)}`,
        labels: [work.label ?? routeLabel(work.routeId)],
      },
      {
        fallbackScope: () => installationRunnerScope(db, work.installationId, work.repo),
        log: { msg: "relayrunner stranded runner registered on the org", ...work },
      },
    ),
    latestRunnerVersion({ db }),
  ]);
  // GitHub removes a JIT runner once its job is done; until then, this one is ours to remove.
  let registered = true;
  const client = new RunnerClient(decodeJitConfig(jit.encodedJitConfig), version);
  try {
    await client.openSession();
    const request = await waitForJob(client, WAIT_FOR_JOB_MS);
    if (!request) return { result: "no_job" };
    const job = await client.claim(request);
    registered = false;
    // The job is claimed, so it has to end even when its run can't be read.
    const reason = await endReason(db, work).catch(() => work.reason);
    await client.complete(job, "failed", { error: STRANDED_MESSAGES[reason] });
    return { result: "ended", reason };
  } finally {
    await client.closeSession().catch((error) => logCleanup("close session", work, error));
    // A runner left registered could take a job nobody answers, so try twice.
    if (registered) {
      const remove = () => deleteRunner(token, scope, jit.runnerId);
      await remove()
        .catch(remove)
        .catch((error) => logCleanup("delete runner", work, error));
    }
  }
}

function logCleanup(step: string, work: StrandedWork, error: unknown) {
  log.warn("stranded.cleanup_failed", "stranded cleanup failed", {
    step,
    routeId: work.routeId,
    error,
  });
}
