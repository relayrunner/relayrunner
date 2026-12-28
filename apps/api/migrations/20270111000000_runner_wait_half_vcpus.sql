-- Some runners have half a vCPU. SQLite kept a 0.5 in the integer column, but Postgres doesn't.
CREATE TABLE `__new_runner_wait_day` (
	`day` integer NOT NULL,
	`provider` text NOT NULL,
	`platform` text NOT NULL,
	`vcpus` real NOT NULL,
	`installation_id` integer NOT NULL,
	`jobs` integer DEFAULT 0 NOT NULL,
	`wait_ms` integer DEFAULT 0 NOT NULL,
	`under_10s` integer DEFAULT 0 NOT NULL,
	`under_30s` integer DEFAULT 0 NOT NULL,
	`under_1m` integer DEFAULT 0 NOT NULL,
	`under_2m` integer DEFAULT 0 NOT NULL,
	`under_5m` integer DEFAULT 0 NOT NULL,
	`under_15m` integer DEFAULT 0 NOT NULL,
	`over_15m` integer DEFAULT 0 NOT NULL,
	`runner_failures` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`day`, `provider`, `platform`, `vcpus`, `installation_id`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_runner_wait_day` SELECT `day`, `provider`, `platform`, `vcpus`, `installation_id`, `jobs`, `wait_ms`, `under_10s`, `under_30s`, `under_1m`, `under_2m`, `under_5m`, `under_15m`, `over_15m`, `runner_failures` FROM `runner_wait_day`;
--> statement-breakpoint
DROP TABLE `runner_wait_day`;
--> statement-breakpoint
ALTER TABLE `__new_runner_wait_day` RENAME TO `runner_wait_day`;
--> statement-breakpoint
CREATE INDEX `runner_wait_day_installation_idx` ON `runner_wait_day` (`installation_id`);
