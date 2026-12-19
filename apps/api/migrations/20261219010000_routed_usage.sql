-- What RelayRunner routed, per installation, UTC hour, runner order step and runner size
-- (src/ingest/routed-usage.ts), and the same per UTC day once rows are older than 90 days.
CREATE TABLE `routed_usage_hour` (
	`installation_id` integer NOT NULL,
	`step` text NOT NULL,
	`platform` text NOT NULL,
	`vcpus` integer NOT NULL,
	`hour` integer NOT NULL,
	`jobs` integer DEFAULT 0 NOT NULL,
	`succeeded` integer DEFAULT 0 NOT NULL,
	`failed` integer DEFAULT 0 NOT NULL,
	`cancelled` integer DEFAULT 0 NOT NULL,
	`run_ms` integer DEFAULT 0 NOT NULL,
	`rounded_minutes` integer DEFAULT 0 NOT NULL,
	`wait_ms` integer DEFAULT 0 NOT NULL,
	`waited_jobs` integer DEFAULT 0 NOT NULL,
	`cost_micros` integer DEFAULT 0 NOT NULL,
	`included_micros` integer DEFAULT 0 NOT NULL,
	`costed_jobs` integer DEFAULT 0 NOT NULL,
	`estimated_jobs` integer DEFAULT 0 NOT NULL,
	`sent_at` integer,
	PRIMARY KEY(`installation_id`, `hour`, `step`, `platform`, `vcpus`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `routed_usage_hour_hour_idx` ON `routed_usage_hour` (`hour`);
--> statement-breakpoint
CREATE INDEX `routed_usage_hour_unsent_idx` ON `routed_usage_hour` (`hour`) WHERE "routed_usage_hour"."sent_at" is null;
--> statement-breakpoint
CREATE TABLE `routed_usage_day` (
	`installation_id` integer NOT NULL,
	`step` text NOT NULL,
	`platform` text NOT NULL,
	`vcpus` integer NOT NULL,
	`day` integer NOT NULL,
	`jobs` integer DEFAULT 0 NOT NULL,
	`succeeded` integer DEFAULT 0 NOT NULL,
	`failed` integer DEFAULT 0 NOT NULL,
	`cancelled` integer DEFAULT 0 NOT NULL,
	`run_ms` integer DEFAULT 0 NOT NULL,
	`rounded_minutes` integer DEFAULT 0 NOT NULL,
	`wait_ms` integer DEFAULT 0 NOT NULL,
	`waited_jobs` integer DEFAULT 0 NOT NULL,
	`cost_micros` integer DEFAULT 0 NOT NULL,
	`included_micros` integer DEFAULT 0 NOT NULL,
	`costed_jobs` integer DEFAULT 0 NOT NULL,
	`estimated_jobs` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`installation_id`, `day`, `step`, `platform`, `vcpus`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `routed_usage_day_day_idx` ON `routed_usage_day` (`day`);
