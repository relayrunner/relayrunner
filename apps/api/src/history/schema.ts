// The Postgres tables that job history is moving to from D1 (docs/history-database.md, issue #1388).
// Each is a copy of the D1 table of the same name in src/db/schema.ts, which says what the columns
// mean, and history.test.ts fails when the two differ. After changing anything here, run
// `pnpm --filter @relayrunner/api history:generate` to write a new migration.
//
// What differs from D1:
// - Times stay epoch milliseconds, in a bigint, so a report's arithmetic on them carries over.
// - JSON is jsonb. It keeps no key order or spacing, so compare values and not text.
// - Workspaces, installations and machines are still in D1, so nothing here can point at them with a
//   foreign key. Deleting one has to delete its rows here as well.
import type { HostedProviderId } from "@relayrunner/providers";
import type { JobUsage } from "@relayrunner/machine-protocol";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { StepTime } from "../reports/step-phases.ts";

/** GitHub's ids outgrow a 32-bit integer. */
const id = (name: string) => bigint(name, { mode: "number" });

const time = customType<{ data: Date; driverData: number }>({
  dataType: () => "bigint",
  toDriver: (date) => date.getTime(),
  fromDriver: (ms) => new Date(Number(ms)),
});

const timestamps = {
  createdAt: time("created_at").notNull(),
  updatedAt: time("updated_at").notNull(),
};

export const workflowJob = pgTable(
  "workflow_job",
  {
    id: id("id").primaryKey(),
    installationId: id("installation_id").notNull(),
    repositoryId: id("repository_id").notNull(),
    repositoryFullName: text("repository_full_name").notNull(),
    runId: id("run_id").notNull(),
    runAttempt: integer("run_attempt").notNull(),
    kind: text("kind", { enum: ["pick", "job"] }).notNull(),
    workflowName: text("workflow_name"),
    name: text("name").notNull(),
    labels: jsonb("labels").$type<string[]>().notNull(),
    headBranch: text("head_branch"),
    headSha: text("head_sha").notNull(),
    status: text("status").notNull(),
    conclusion: text("conclusion"),
    runnerName: text("runner_name"),
    machineId: text("machine_id"),
    githubCreatedAt: time("github_created_at").notNull(),
    startedAt: time("started_at"),
    completedAt: time("completed_at"),
    ranSteps: boolean("ran_steps"),
    ...timestamps,
  },
  (table) => [
    index("workflow_job_installation_kind_idx").on(
      table.installationId,
      table.kind,
      table.githubCreatedAt,
    ),
    index("workflow_job_run_idx").on(table.runId, table.kind),
    // The hourly cleanup and comparison (src/history/copy.ts).
    index("workflow_job_created_idx").on(table.githubCreatedAt),
    // Clearing machine_id when a machine is deleted.
    index("workflow_job_machine_idx")
      .on(table.machineId)
      .where(sql`${table.machineId} is not null`),
  ],
);

export const workflowRun = pgTable(
  "workflow_run",
  {
    id: id("id").notNull(),
    runAttempt: integer("run_attempt").notNull(),
    installationId: id("installation_id").notNull(),
    repositoryId: id("repository_id").notNull(),
    repositoryFullName: text("repository_full_name").notNull(),
    workflowName: text("workflow_name"),
    workflowId: id("workflow_id"),
    workflowPath: text("workflow_path"),
    defaultBranch: text("default_branch"),
    displayTitle: text("display_title"),
    event: text("event").notNull(),
    actorLogin: text("actor_login"),
    startedById: id("started_by_id"),
    startedByLogin: text("started_by_login"),
    triggeredById: id("triggered_by_id"),
    triggeredByLogin: text("triggered_by_login"),
    headBranch: text("head_branch"),
    headSha: text("head_sha").notNull(),
    pullRequestNumber: integer("pull_request_number"),
    agent: text("agent"),
    status: text("status").notNull(),
    conclusion: text("conclusion"),
    htmlUrl: text("html_url"),
    runStartedAt: time("run_started_at"),
    githubUpdatedAt: time("github_updated_at").notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.id, table.runAttempt] }),
    index("workflow_run_installation_idx").on(table.installationId, table.githubUpdatedAt),
    index("workflow_run_updated_idx").on(table.githubUpdatedAt),
    index("workflow_run_branch_idx").on(table.repositoryId, table.headBranch, table.runStartedAt),
    index("workflow_run_sha_idx").on(table.repositoryId, table.headSha),
  ],
);

export const jobTiming = pgTable(
  "job_timing",
  {
    id: id("id").primaryKey(),
    installationId: id("installation_id").notNull(),
    repositoryId: id("repository_id").notNull(),
    repositoryFullName: text("repository_full_name").notNull(),
    runId: id("run_id").notNull(),
    runAttempt: integer("run_attempt").notNull(),
    workflowName: text("workflow_name"),
    name: text("name").notNull(),
    labels: jsonb("labels").$type<string[]>().notNull(),
    conclusion: text("conclusion"),
    runnerName: text("runner_name"),
    runnerGroupName: text("runner_group_name"),
    machineId: text("machine_id"),
    queuedAt: time("queued_at"),
    startedAt: time("started_at"),
    completedAt: time("completed_at"),
    usage: jsonb("usage").$type<JobUsage>(),
    ranSteps: boolean("ran_steps"),
    failedStep: text("failed_step"),
    steps: jsonb("steps").$type<StepTime[]>(),
    usageType: integer("usage_type"),
    provider: text("provider"),
    costMicros: bigint("cost_micros", { mode: "number" }),
    includedMicros: bigint("included_micros", { mode: "number" }),
    costBasis: integer("cost_basis"),
    requestId: text("request_id"),
    ...timestamps,
  },
  (table) => [
    index("job_timing_installation_idx").on(table.installationId, table.completedAt),
    index("job_timing_machine_idx")
      .on(table.machineId, table.completedAt)
      .where(sql`${table.machineId} is not null`),
    index("job_timing_job_idx").on(
      table.repositoryId,
      table.workflowName,
      table.name,
      table.completedAt,
    ),
    index("job_timing_completed_idx").on(table.completedAt),
    index("job_timing_run_idx").on(table.runId, table.runAttempt),
  ],
);

export const routeDecision = pgTable(
  "route_decision",
  {
    // D1 numbers these, and a copied row keeps its number.
    id: id("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    repositoryId: id("repository_id").notNull(),
    runId: id("run_id").notNull(),
    runAttempt: integer("run_attempt").notNull(),
    pickJobId: text("pick_job_id"),
    step: text("step"),
    runner: text("runner"),
    skipped: jsonb("skipped")
      .$type<{ key: string; reason: string; paused?: string[]; lastResort?: true }[]>()
      .notNull(),
    notInOrder: jsonb("not_in_order").$type<string[]>().notNull(),
    ownOrder: boolean("own_order").notNull().default(false),
    router: text("router"),
    machine: jsonb("machine").$type<string[]>().notNull(),
    github: jsonb("github").$type<string[]>().notNull(),
    hosted: jsonb("hosted")
      .$type<Partial<Record<HostedProviderId, string[]>>>()
      .notNull()
      .default({}),
    reason: text("reason"),
    waitedAt: time("waited_at"),
    startedById: id("started_by_id"),
    startedByLogin: text("started_by_login"),
    triggeredById: id("triggered_by_id"),
    triggeredByLogin: text("triggered_by_login"),
    createdAt: time("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("route_decision_pick_idx").on(
      table.repositoryId,
      table.runId,
      table.runAttempt,
      table.pickJobId,
    ),
    index("route_decision_created_idx").on(table.createdAt),
    index("route_decision_step_workspace_idx").on(table.step, table.workspaceId, table.createdAt),
    index("route_decision_workspace_idx").on(table.workspaceId, table.createdAt),
  ],
);

export const routeDecisionRelay = pgTable("route_decision_relay", {
  decisionId: id("decision_id")
    .primaryKey()
    .references(() => routeDecision.id, { onDelete: "cascade" }),
  job: text("job").notNull(),
});

export const activityEvent = pgTable(
  "activity_event",
  {
    // D1 numbers these, and a copied row keeps its number.
    id: id("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    type: text("type").notNull(),
    machineId: text("machine_id"),
    jobId: id("job_id"),
    actorUserId: text("actor_user_id"),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    occurredAt: time("occurred_at").notNull(),
  },
  (table) => [
    index("activity_event_workspace_time_idx").on(table.workspaceId, table.occurredAt),
    uniqueIndex("activity_event_job_idx").on(table.jobId, table.type),
    index("activity_event_type_idx").on(table.workspaceId, table.type, table.occurredAt),
    index("activity_event_type_time_idx").on(table.type, table.occurredAt),
    // Clearing machine_id when a machine is deleted, and a deleted user's name.
    index("activity_event_machine_idx")
      .on(table.machineId)
      .where(sql`${table.machineId} is not null`),
    index("activity_event_actor_idx")
      .on(table.actorUserId)
      .where(sql`${table.actorUserId} is not null`),
  ],
);
