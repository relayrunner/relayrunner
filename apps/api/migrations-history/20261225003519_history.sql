CREATE TABLE "activity_event" (
	"id" bigint PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"type" text NOT NULL,
	"machine_id" text,
	"job_id" bigint,
	"actor_user_id" text,
	"data" jsonb NOT NULL,
	"occurred_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_timing" (
	"id" bigint PRIMARY KEY NOT NULL,
	"installation_id" bigint NOT NULL,
	"repository_id" bigint NOT NULL,
	"repository_full_name" text NOT NULL,
	"run_id" bigint NOT NULL,
	"run_attempt" integer NOT NULL,
	"workflow_name" text,
	"name" text NOT NULL,
	"labels" jsonb NOT NULL,
	"conclusion" text,
	"runner_name" text,
	"runner_group_name" text,
	"machine_id" text,
	"queued_at" bigint,
	"started_at" bigint,
	"completed_at" bigint,
	"usage" jsonb,
	"ran_steps" boolean,
	"failed_step" text,
	"steps" jsonb,
	"usage_type" integer,
	"provider" text,
	"cost_micros" bigint,
	"included_micros" bigint,
	"cost_basis" integer,
	"request_id" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "route_decision" (
	"id" bigint PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"repository_id" bigint NOT NULL,
	"run_id" bigint NOT NULL,
	"run_attempt" integer NOT NULL,
	"pick_job_id" text,
	"step" text,
	"runner" text,
	"skipped" jsonb NOT NULL,
	"not_in_order" jsonb NOT NULL,
	"own_order" boolean DEFAULT false NOT NULL,
	"router" text,
	"machine" jsonb NOT NULL,
	"github" jsonb NOT NULL,
	"hosted" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reason" text,
	"waited_at" bigint,
	"started_by_id" bigint,
	"started_by_login" text,
	"triggered_by_id" bigint,
	"triggered_by_login" text,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "route_decision_relay" (
	"decision_id" bigint PRIMARY KEY NOT NULL,
	"job" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_job" (
	"id" bigint PRIMARY KEY NOT NULL,
	"installation_id" bigint NOT NULL,
	"repository_id" bigint NOT NULL,
	"repository_full_name" text NOT NULL,
	"run_id" bigint NOT NULL,
	"run_attempt" integer NOT NULL,
	"kind" text NOT NULL,
	"workflow_name" text,
	"name" text NOT NULL,
	"labels" jsonb NOT NULL,
	"head_branch" text,
	"head_sha" text NOT NULL,
	"status" text NOT NULL,
	"conclusion" text,
	"runner_name" text,
	"machine_id" text,
	"github_created_at" bigint NOT NULL,
	"started_at" bigint,
	"completed_at" bigint,
	"ran_steps" boolean,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_run" (
	"id" bigint NOT NULL,
	"run_attempt" integer NOT NULL,
	"installation_id" bigint NOT NULL,
	"repository_id" bigint NOT NULL,
	"repository_full_name" text NOT NULL,
	"workflow_name" text,
	"workflow_id" bigint,
	"workflow_path" text,
	"default_branch" text,
	"display_title" text,
	"event" text NOT NULL,
	"actor_login" text,
	"started_by_id" bigint,
	"started_by_login" text,
	"triggered_by_id" bigint,
	"triggered_by_login" text,
	"head_branch" text,
	"head_sha" text NOT NULL,
	"pull_request_number" integer,
	"agent" text,
	"status" text NOT NULL,
	"conclusion" text,
	"html_url" text,
	"run_started_at" bigint,
	"github_updated_at" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "workflow_run_id_run_attempt_pk" PRIMARY KEY("id","run_attempt")
);
--> statement-breakpoint
ALTER TABLE "route_decision_relay" ADD CONSTRAINT "route_decision_relay_decision_id_route_decision_id_fk" FOREIGN KEY ("decision_id") REFERENCES "public"."route_decision"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_event_workspace_time_idx" ON "activity_event" USING btree ("workspace_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "activity_event_job_idx" ON "activity_event" USING btree ("job_id","type");--> statement-breakpoint
CREATE INDEX "activity_event_type_idx" ON "activity_event" USING btree ("workspace_id","type","occurred_at");--> statement-breakpoint
CREATE INDEX "activity_event_type_time_idx" ON "activity_event" USING btree ("type","occurred_at");--> statement-breakpoint
CREATE INDEX "job_timing_installation_idx" ON "job_timing" USING btree ("installation_id","completed_at");--> statement-breakpoint
CREATE INDEX "job_timing_machine_idx" ON "job_timing" USING btree ("machine_id","completed_at") WHERE "job_timing"."machine_id" is not null;--> statement-breakpoint
CREATE INDEX "job_timing_job_idx" ON "job_timing" USING btree ("repository_id","workflow_name","name","completed_at");--> statement-breakpoint
CREATE INDEX "job_timing_completed_idx" ON "job_timing" USING btree ("completed_at");--> statement-breakpoint
CREATE INDEX "job_timing_run_idx" ON "job_timing" USING btree ("run_id","run_attempt");--> statement-breakpoint
CREATE UNIQUE INDEX "route_decision_pick_idx" ON "route_decision" USING btree ("repository_id","run_id","run_attempt","pick_job_id");--> statement-breakpoint
CREATE INDEX "route_decision_created_idx" ON "route_decision" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "route_decision_step_workspace_idx" ON "route_decision" USING btree ("step","workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "route_decision_workspace_idx" ON "route_decision" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "workflow_job_installation_kind_idx" ON "workflow_job" USING btree ("installation_id","kind","github_created_at");--> statement-breakpoint
CREATE INDEX "workflow_job_run_idx" ON "workflow_job" USING btree ("run_id","kind");--> statement-breakpoint
CREATE INDEX "workflow_run_installation_idx" ON "workflow_run" USING btree ("installation_id","github_updated_at");--> statement-breakpoint
CREATE INDEX "workflow_run_updated_idx" ON "workflow_run" USING btree ("github_updated_at");--> statement-breakpoint
CREATE INDEX "workflow_run_branch_idx" ON "workflow_run" USING btree ("repository_id","head_branch","run_started_at");--> statement-breakpoint
CREATE INDEX "workflow_run_sha_idx" ON "workflow_run" USING btree ("repository_id","head_sha");