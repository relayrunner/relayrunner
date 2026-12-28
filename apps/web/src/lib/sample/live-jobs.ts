// Live jobs for the dev preview (lib/sample/answers.ts), like GET /api/runs/live, matching
// SAMPLE_MACHINES.
import type { MachineJob } from "../machines.ts";
import type { LiveJob, LiveJobs } from "../live-jobs.ts";
import { REPOSITORIES, RUNNERS } from "./ledger.ts";

const MIN = 60_000;

/** Example live jobs for `VITE_AUTH_DISABLED=true` dev builds, matching SAMPLE_MACHINES. */
export function sampleLiveJobs(now = Date.now()): LiveJobs {
  const job = (rest: Partial<LiveJob> & Pick<LiveJob, "id" | "name" | "environment">): LiveJob => ({
    repositoryId: 1,
    repository: "acme/app",
    runId: rest.id,
    runAttempt: 1,
    workflow: "CI",
    labels: ["ubuntu-latest"],
    queuedAt: null,
    startedAt: null,
    typical: null,
    ...rest,
  });
  return {
    environments: [
      { key: RUNNERS.github2.key, label: RUNNERS.github2.label, detail: "GitHub-hosted" },
      ...[RUNNERS.adaMbp, RUNNERS.studioMini, RUNNERS.ciBox, RUNNERS.build01].map(
        ({ key, label }) => ({
          key,
          label,
          detail: "",
        }),
      ),
      { key: "self-hosted:default", label: "Self-hosted", detail: "" },
    ],
    running: [
      job({
        id: 110,
        name: "evals",
        workflow: "Nightly",
        environment: RUNNERS.build01.key,
        labels: ["self-hosted", "gpu"],
        startedAt: now - 21 * MIN - 12_000,
        typical: { medianMs: 34 * MIN, p90Ms: 41 * MIN, samples: 24 },
      }),
      job({
        id: 101,
        name: "test",
        environment: RUNNERS.adaMbp.key,
        labels: ["rr-0123456789ab"],
        startedAt: now - 4 * MIN - 57_000,
        typical: { medianMs: 6 * MIN + 20_000, p90Ms: 7 * MIN + 30_000, samples: 38 },
      }),
      job({
        id: 106,
        name: "typecheck",
        environment: RUNNERS.adaMbp.key,
        labels: ["rr-0123456789ab"],
        startedAt: now - 41_000,
        typical: { medianMs: 51_000, p90Ms: 72_000, samples: 50 },
      }),
      ...[
        { id: 107, repository: "acme/api", name: "test", seconds: 96, medianMs: 127_000 },
        { id: 108, repository: "acme/app", name: "test", seconds: 58, medianMs: 105_000 },
        { id: 109, repository: "acme/site", name: "build", seconds: 22, medianMs: 60_000 },
      ].map(({ seconds, medianMs, repository, ...rest }) =>
        job({
          ...rest,
          repository,
          repositoryId: REPOSITORIES[repository as keyof typeof REPOSITORIES],
          workflow: repository === "acme/site" ? "Preview" : "CI",
          environment: RUNNERS.ciBox.key,
          labels: ["rr-4567cdef89ab"],
          startedAt: now - seconds * 1000,
          typical: { medianMs, p90Ms: medianMs * 1.4, samples: 50 },
        }),
      ),
      job({
        id: 102,
        name: "lint",
        environment: RUNNERS.github2.key,
        startedAt: now - 73_000,
        typical: { medianMs: 41_000, p90Ms: 55_000, samples: 50 },
      }),
    ],
    queued: [
      job({
        id: 103,
        name: "build (windows)",
        workflow: "Release",
        environment: "self-hosted:default",
        labels: ["self-hosted", "windows"],
        queuedAt: now - 12 * MIN - 4_000,
      }),
      job({
        id: 111,
        name: "train",
        workflow: "Models",
        environment: "self-hosted:default",
        labels: ["self-hosted", "gpu"],
        queuedAt: now - 6 * MIN - 48_000,
      }),
      job({
        id: 104,
        repositoryId: REPOSITORIES["acme/api"],
        repository: "acme/api",
        name: "integration",
        environment: RUNNERS.studioMini.key,
        labels: ["rr-89abcdef0123"],
        queuedAt: now - 2 * MIN - 31_000,
      }),
      job({
        id: 105,
        name: "typecheck",
        environment: RUNNERS.github2.key,
        queuedAt: now - 9_000,
      }),
    ],
  };
}

/** The live jobs without build-01's, for the site's screenshots, which leave that runner out. */
export function sampleSiteLiveJobs(): LiveJobs {
  const { environments, running, queued } = sampleLiveJobs();
  return {
    environments: environments.filter((env) => env.key !== RUNNERS.build01.key),
    running: running.filter((job) => job.environment !== RUNNERS.build01.key),
    queued: queued.filter((job) => !job.labels.includes("gpu")),
  };
}

/** The jobs a sample machine is running, newest first: sampleLiveJobs' own. */
export function sampleMachineJobs(key: string): MachineJob[] {
  return sampleLiveJobs()
    .running.filter((job) => job.environment === key)
    .map((job) => ({
      repository: job.repository,
      workflow: job.workflow,
      name: job.name,
      url: `https://github.com/${job.repository}/actions/runs/${job.runId}/job/${job.id}`,
      startedAt: new Date(job.startedAt!).toISOString(),
    }))
    .toSorted((a, b) => b.startedAt.localeCompare(a.startedAt));
}
