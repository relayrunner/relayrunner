-- The job rollup's jobs per UTC day, repo, workflow and job (src/ingest/job-detail.ts). Starts
-- empty: each installation's job-rollup task builds it a day at a time from the oldest day
-- job_timing holds, tracked by job_rollup_state's new detail_built_through.
CREATE TABLE `job_detail_day` (
	`installation_id` integer NOT NULL,
	`day` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`workflow` text NOT NULL,
	`job` text NOT NULL,
	`runner` text NOT NULL,
	`provider` text NOT NULL,
	`usage_type` integer NOT NULL,
	`routed` integer NOT NULL,
	`repository` text NOT NULL,
	`public` integer NOT NULL,
	`labels` text NOT NULL,
	`runner_group_name` text NOT NULL,
	`jobs` integer DEFAULT 0 NOT NULL,
	`succeeded` integer DEFAULT 0 NOT NULL,
	`failed` integer DEFAULT 0 NOT NULL,
	`cancelled` integer DEFAULT 0 NOT NULL,
	`runner_failures` integer DEFAULT 0 NOT NULL,
	`short_jobs` integer DEFAULT 0 NOT NULL,
	`run_ms` integer DEFAULT 0 NOT NULL,
	`rounded_minutes` integer DEFAULT 0 NOT NULL,
	`short_rounded_minutes` integer DEFAULT 0 NOT NULL,
	`wait_ms` integer DEFAULT 0 NOT NULL,
	`waited_jobs` integer DEFAULT 0 NOT NULL,
	`cost_micros` integer DEFAULT 0 NOT NULL,
	`included_micros` integer DEFAULT 0 NOT NULL,
	`costed_jobs` integer DEFAULT 0 NOT NULL,
	`estimated_jobs` integer DEFAULT 0 NOT NULL,
	`unpriced_minutes` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`installation_id`, `day`, `repository_id`, `workflow`, `job`, `runner`, `provider`, `usage_type`, `routed`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `job_rollup_state` ADD `detail_built_through` integer;
