-- What a workspace's finished jobs cost, per UTC day (src/ingest/cost-days.ts). A new, empty
-- table: filled as job_timing rolls up, and before an installation is deleted. Never purged, and
-- no foreign key, so it outlives an uninstall like receipt does.
CREATE TABLE `cost_day` (
	`installation_id` integer NOT NULL,
	`github_account_id` integer NOT NULL,
	`day` integer NOT NULL,
	`usage_type` integer NOT NULL,
	`provider` text NOT NULL,
	`repository_id` integer NOT NULL,
	`jobs` integer NOT NULL,
	`cost_micros` integer NOT NULL,
	`included_micros` integer NOT NULL,
	PRIMARY KEY(`installation_id`, `day`, `usage_type`, `provider`, `repository_id`)
);
--> statement-breakpoint
CREATE INDEX `cost_day_github_account_id_day_idx` ON `cost_day` (`github_account_id`,`day`);
