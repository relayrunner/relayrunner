-- Keys the job rollup by runner environment (environmentFor's key) in place of the raw runs-on
-- labels, runner group and machine, which gave each machine-routed or sandbox job a row of its own.
-- Nothing reads the rollup yet, so both levels are made again empty and every installation's state
-- is cleared: the next job-rollup task builds each one again from the oldest day job_timing holds.
DROP TABLE `job_rollup_hour`;
--> statement-breakpoint
DROP TABLE `job_rollup_day`;
--> statement-breakpoint
DELETE FROM `job_rollup_state`;
--> statement-breakpoint
CREATE TABLE `job_rollup_hour` (
	`installation_id` integer NOT NULL,
	`runner` text NOT NULL,
	`provider` text NOT NULL,
	`usage_type` integer NOT NULL,
	`public` integer NOT NULL,
	`step` text NOT NULL,
	`ran` integer NOT NULL,
	`hour` integer NOT NULL,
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
	`ok_run_hist` text DEFAULT '{}' NOT NULL,
	`other_run_hist` text DEFAULT '{}' NOT NULL,
	`wait_hist` text DEFAULT '{}' NOT NULL,
	PRIMARY KEY(`installation_id`, `hour`, `runner`, `provider`, `usage_type`, `public`, `step`, `ran`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `job_rollup_day` (
	`installation_id` integer NOT NULL,
	`github_account_id` integer NOT NULL,
	`runner` text NOT NULL,
	`provider` text NOT NULL,
	`usage_type` integer NOT NULL,
	`public` integer NOT NULL,
	`step` text NOT NULL,
	`ran` integer NOT NULL,
	`day` integer NOT NULL,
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
	`ok_run_hist` text DEFAULT '{}' NOT NULL,
	`other_run_hist` text DEFAULT '{}' NOT NULL,
	`wait_hist` text DEFAULT '{}' NOT NULL,
	PRIMARY KEY(`installation_id`, `day`, `runner`, `provider`, `usage_type`, `public`, `step`, `ran`)
);
--> statement-breakpoint
CREATE INDEX `job_rollup_day_account_idx` ON `job_rollup_day` (`github_account_id`,`day`);
