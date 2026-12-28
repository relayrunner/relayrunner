-- The shared job rollup (src/ingest/job-rollup.ts): finished jobs summed per installation, UTC hour
-- (or day, past 90 days), runner, route step and whether a runner ran them, and how far each
-- installation is built. job_rollup_day has no foreign key: it outlives an uninstall, like cost_day.
CREATE TABLE `job_rollup_hour` (
	`installation_id` integer NOT NULL,
	`labels` text NOT NULL,
	`runner_group_name` text NOT NULL,
	`machine_id` text NOT NULL,
	`provider` text NOT NULL,
	`usage_type` integer NOT NULL,
	`public` integer NOT NULL,
	`step` text NOT NULL,
	`ran` integer NOT NULL,
	`hour` integer NOT NULL,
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
	`ok_run_hist` text DEFAULT '{}' NOT NULL,
	`other_run_hist` text DEFAULT '{}' NOT NULL,
	`wait_hist` text DEFAULT '{}' NOT NULL,
	PRIMARY KEY(`installation_id`, `hour`, `labels`, `runner_group_name`, `machine_id`, `provider`, `usage_type`, `public`, `step`, `ran`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `job_rollup_day` (
	`installation_id` integer NOT NULL,
	`github_account_id` integer NOT NULL,
	`labels` text NOT NULL,
	`runner_group_name` text NOT NULL,
	`machine_id` text NOT NULL,
	`provider` text NOT NULL,
	`usage_type` integer NOT NULL,
	`public` integer NOT NULL,
	`step` text NOT NULL,
	`ran` integer NOT NULL,
	`day` integer NOT NULL,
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
	`ok_run_hist` text DEFAULT '{}' NOT NULL,
	`other_run_hist` text DEFAULT '{}' NOT NULL,
	`wait_hist` text DEFAULT '{}' NOT NULL,
	PRIMARY KEY(`installation_id`, `day`, `labels`, `runner_group_name`, `machine_id`, `provider`, `usage_type`, `public`, `step`, `ran`)
);
--> statement-breakpoint
CREATE INDEX `job_rollup_day_account_idx` ON `job_rollup_day` (`github_account_id`,`day`);
--> statement-breakpoint
CREATE TABLE `job_rollup_state` (
	`installation_id` integer PRIMARY KEY NOT NULL,
	`built_through` integer NOT NULL,
	`dirty_days` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
