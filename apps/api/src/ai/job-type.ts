// What a job does: from its name when that says (job-type-rules.ts), else from the model reading
// its name, its own steps, its workflow's name and its runner labels. The first input for
// runner-size and skip advice. The hourly signals task classifies a few new jobs per workspace
// while AI is on for it (classifyJobTypes); job-times.ts adds the answer to each job's row.
import { matrixName, PICK } from "../reports/job-sql.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import type { JobType, JobTypeSource } from "@relayrunner/api-types";
import { and, eq, gte, inArray, lt, max, sql } from "drizzle-orm";
import { createReplicaDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import type { Window } from "../reports/report-window.ts";
import { partOf, type Part, type StepTime } from "../reports/step-phases.ts";
import { classify, defineClassifier } from "./classify.ts";
import { nameType } from "./job-type-rules.ts";
import { builtInType } from "./job-type-names.ts";
import { readJobTypeSettings, settingLookup } from "./job-type-settings.ts";
import { aiAccess, aiTurnedOff } from "./settings.ts";

export const JOB_TYPE_CRITERIA = {
  lint: "Static checks that don't run the code: lint, format, type checks, config validation, or security, secret and dependency scans",
  test: "Runs the project's unit or integration tests",
  e2e: "Runs the app and drives it from outside: end-to-end, browser, smoke or visual tests",
  build:
    "Compiles, bundles or packages code, or builds container or machine images, without shipping them",
  deploy:
    "Ships something: deploys, publishes packages, cuts releases, uploads to an app store, or applies infrastructure changes",
  other:
    "Anything else, such as labeling, notifications, bots, triage, reports, policy checks on a PR, deciding which jobs run, or cleanup",
} as const satisfies Record<JobType, string>;

type JobInput = { workflow: string; job: string; labels: string[]; steps: string[] };

const jobType = defineClassifier({
  feature: "job_type",
  version: 2,
  questions: {
    kind: {
      type: "choice",
      instructions:
        "What does this CI job mostly do? Judge by the job's name and its steps first. The workflow's name is only a hint, since one workflow often holds several kinds of jobs. When a job does several things, pick the main one.",
      criteria: JOB_TYPE_CRITERIA,
    },
    // Not used yet: a second, narrow question to calibrate against. After a week of answers
    // (kept in ai_cache), check whether unsure kinds are mostly jobs that do several kinds of
    // work, which would make a low confidence an honest split rather than a wrong answer.
    several: {
      type: "noul",
      instructions:
        "Does this job do more than one kind of work, such as lint and test, test and build, or build and deploy?",
    },
  },
  state: (input: JobInput) => ({
    workflow: input.workflow,
    job: input.job,
    steps: input.steps,
    runs_on: input.labels,
  }),
  // A job's name rarely changes what it does, so its answer lasts as long as the cache allows.
  cacheDays: 90,
  // The full Clef rather than Clef-flash: a job is asked about once, so the higher per-token
  // price adds up to cents, and Clef is the more precise of the two.
  model: "@cf/cloudflare/clef",
});

// Jobs seen this recently are worth classifying; at most this many per workspace an hour, so a
// big workspace fills in over a few hours instead of spending its budget at once.
const RECENT_DAYS = 7;
const PER_RUN = 25;
// Each run reads the jobs that finished lately, which holds every new job, and one older piece of
// the week, for jobs that ran once and the rest of a backlog. Each run's piece is further back than
// the last's, so the hourly runs get to every job within 34 hours: 28 pieces, and a few more for
// jobs that got older meanwhile. In one query, a busy workspace's week takes D1 seconds, which can
// make it turn away everything else.
const LATELY_MS = 3 * HOUR_MS;
const PIECE_MS = 6 * HOUR_MS;
const PIECES = (RECENT_DAYS * DAY_MS) / PIECE_MS;
// An unsure answer is asked again after this long, once the job's steps or the questions may
// have changed. The same question again is answered from the cache.
const RECHECK_DAYS = 7;
// The job's own steps the model sees: enough to tell a test job from a build, at a few tokens each.
const MAX_STEPS = 12;
const WORK = new Set<Part>(["test", "build", "other"]);

/**
 * A workflow's name with run-specific parts taken out, so workflows named per run ("Review #123
 * [ab12c]", "Update #456") share their jobs' types: numbers, short ids in brackets and
 * commit SHAs.
 */
export function stableWorkflowName(workflow: string | null) {
  return (workflow ?? "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/gi, "")
    .replace(/\d+/g, "N")
    .replace(/\s+/g, " ")
    .trim();
}

/** "repositoryId\0workflow\0job", the key job_type rows are matched by. */
export const jobTypeKey = (repositoryId: number, workflow: string | null, job: string) =>
  `${repositoryId}\0${stableWorkflowName(workflow)}\0${matrixName(job) ?? job}`;

// Confidence comes from the shape of the model's answer probabilities, not a calibrated chance
// of being right. Clef-flash's ran low even when its choice was right: on a week of jobs,
// answers from 0.5 up were nearly all right, and wrong answers gathered below that. Check these
// against Clef's answers once it has sorted a week of jobs. An answer below
// SHOWN is kept (the job isn't asked about again for a while) but not shown, and one below SURE
// is asked again after RECHECK_DAYS.
const SHOWN = 0.5;
const SURE = 0.7;

/**
 * The workspace's job types as a lookup, with where each came from: a type someone set (the
 * repo's relayrunner.yml, then the dashboard; job-type-settings.ts), else the name's own type
 * (job-type-rules.ts), else the model's, else null. Set types may be custom names. The model's
 * answers stay hidden while the workspace has AI turned off. Reports call it once per row, so
 * each job's answer is worked out once.
 */
export async function readJobTypeSources(db: Db, workspaceId: string) {
  const [off, rows, settings] = await Promise.all([
    aiTurnedOff(db, workspaceId),
    readAnswers(db, workspaceId),
    readJobTypeSettings(db, workspaceId),
  ]);
  const answers = new Map(
    (off ? [] : rows).map((row) => [
      jobTypeKey(row.repositoryId, row.workflow, row.job),
      row.confidence >= SHOWN ? (row.kind as JobType) : null,
    ]),
  );
  const set = settingLookup(settings);
  const seen = new Map<string, { type: string | null; by: JobTypeSource | null }>();
  return (repositoryId: number, workflow: string | null, job: string) => {
    const raw = `${repositoryId}\0${workflow ?? ""}\0${job}`;
    let found = seen.get(raw);
    if (found === undefined) {
      const name = matrixName(job) ?? job;
      const named = nameType(name);
      const answer = answers.get(jobTypeKey(repositoryId, workflow, job));
      found =
        set(repositoryId, stableWorkflowName(workflow), name) ??
        (named
          ? { type: named, by: "name" }
          : answer
            ? { type: answer, by: "ai" }
            : { type: null, by: null });
      seen.set(raw, found);
    }
    return found;
  };
}

/**
 * The workspace's job types as built-in types, for advice that needs one: custom types count as
 * `other`.
 */
export async function readJobTypes(db: Db, workspaceId: string) {
  const read = await readJobTypeSources(db, workspaceId);
  return (repositoryId: number, workflow: string | null, job: string) =>
    builtInType(read(repositoryId, workflow, job).type);
}

const readAnswers = (db: Db, workspaceId: string) =>
  db
    .select({
      repositoryId: schema.jobType.repositoryId,
      workflow: schema.jobType.workflow,
      job: schema.jobType.job,
      kind: schema.jobType.kind,
      confidence: schema.jobType.confidence,
      classifiedAt: schema.jobType.classifiedAt,
    })
    .from(schema.jobType)
    .where(eq(schema.jobType.workspaceId, workspaceId));

/**
 * Classifies up to PER_RUN of the installation's recent jobs that have no type yet: new jobs
 * first, then ones the model was unsure about a while ago. Jobs whose names say their type skip
 * the model. Stops early when AI says no for a reason that won't change this hour (off, budget,
 * rate limit).
 */
export async function classifyJobTypes(env: Env, installationId: number, now = Date.now()) {
  const db = createReplicaDb(env.DB);
  const [workspace] = await db
    .select({ id: schema.workspace.id })
    .from(schema.workspace)
    .where(eq(schema.workspace.installationId, installationId));
  if (!workspace || !(await aiAccess(db, workspace.id, "job_type", now))) return 0;

  const timing = schema.jobTiming;
  // Each job's latest run in the window, for its labels and steps. GitHub's ids grow with time.
  const jobsIn = ({ from, to }: Window) =>
    db
      .select({
        repositoryId: timing.repositoryId,
        workflow: timing.workflowName,
        name: timing.name,
        labels: timing.labels,
        steps: timing.steps,
      })
      .from(timing)
      .where(
        inArray(
          timing.id,
          db
            .select({ id: max(timing.id) })
            .from(timing)
            .where(
              and(
                eq(timing.installationId, installationId),
                gte(timing.completedAt, new Date(from)),
                lt(timing.completedAt, new Date(to)),
                // A pick only routes its run, and takes its workflow's name, so it reads as that work.
                sql`not ${PICK}`,
              ),
            )
            .groupBy(timing.repositoryId, timing.workflowName, timing.name),
        ),
      );
  const pieceEnd = now - (Math.floor(now / HOUR_MS) % PIECES) * PIECE_MS;
  // One after another, the latest first: a job in both keeps its latest run.
  const seen = [
    ...(await jobsIn({ from: now - LATELY_MS, to: now + DAY_MS })),
    ...(await jobsIn({ from: pieceEnd - PIECE_MS, to: pieceEnd })),
  ];
  const [answers, settings] = await Promise.all([
    readAnswers(db, workspace.id),
    readJobTypeSettings(db, workspace.id),
  ]);
  const set = settingLookup(settings);
  const known = new Map(
    answers.map((row) => [jobTypeKey(row.repositoryId, row.workflow, row.job), row]),
  );
  // New jobs first, then unsure answers that are due again.
  const todo = new Map<string, { row: (typeof seen)[number]; job: string; saved?: string }>();
  for (const row of seen) {
    const key = jobTypeKey(row.repositoryId, row.workflow, row.name);
    const job = matrixName(row.name) ?? row.name;
    if (
      todo.has(key) ||
      nameType(job) ||
      set(row.repositoryId, stableWorkflowName(row.workflow), job)
    )
      continue;
    const answer = known.get(key);
    if (
      answer &&
      (answer.confidence >= SURE || answer.classifiedAt.getTime() >= now - RECHECK_DAYS * DAY_MS)
    ) {
      continue;
    }
    todo.set(key, { row, job, saved: answer?.workflow });
  }
  const picked = [...todo.values()]
    .sort((a, b) => Number(a.saved !== undefined) - Number(b.saved !== undefined))
    .slice(0, PER_RUN);

  let classified = 0;
  for (const { row, job, saved } of picked) {
    const workflow = stableWorkflowName(row.workflow);
    const input = { workflow, job, labels: row.labels ?? [], steps: workSteps(row.steps) };
    const result = await classify(env, jobType, workspace.id, input, now);
    if (!result.ok) {
      if (result.reason === "failed") continue;
      break;
    }
    const answer = {
      kind: result.answers.kind.choice,
      confidence: result.answers.kind.confidence,
      classifiedAt: new Date(now),
    };
    await db
      .insert(schema.jobType)
      .values({
        workspaceId: workspace.id,
        repositoryId: row.repositoryId,
        // A row saved before workflow names were made stable keeps its name.
        workflow: saved ?? workflow,
        job,
        ...answer,
      })
      .onConflictDoUpdate({
        target: [
          schema.jobType.workspaceId,
          schema.jobType.repositoryId,
          schema.jobType.workflow,
          schema.jobType.job,
        ],
        set: answer,
      });
    classified += 1;
  }
  return classified;
}

/** The names of a job's own steps, setup and cleanup left out. */
function workSteps(steps: StepTime[] | null) {
  const names = new Set<string>();
  for (const [name] of steps ?? []) {
    if (names.size >= MAX_STEPS) break;
    if (WORK.has(partOf(name))) names.add(name.slice(0, 80));
  }
  return [...names];
}
