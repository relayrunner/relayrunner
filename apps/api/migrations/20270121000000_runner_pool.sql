CREATE TABLE `runner_pool` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`slots` integer NOT NULL,
	`runner_group_id` integer,
	`repository_id` integer,
	`token_hash` text NOT NULL,
	`link_generation` text,
	`observed_at` text,
	`sampled_at` text,
	`status` text,
	`reported_slots` integer,
	`assigned` integer,
	`running` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `runner_pool_token_hash_unique` ON `runner_pool` (`token_hash`);
--> statement-breakpoint
CREATE INDEX `runner_pool_workspace_idx` ON `runner_pool` (`workspace_id`);
--> statement-breakpoint
CREATE TABLE `runner_pool_hold` (
	`pool_id` text NOT NULL,
	`route_id` text NOT NULL,
	`run_id` integer NOT NULL,
	`run_attempt` integer NOT NULL,
	`expires_at` integer NOT NULL,
	PRIMARY KEY(`pool_id`, `route_id`),
	FOREIGN KEY (`pool_id`) REFERENCES `runner_pool`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `runner_pool_hold_expiry_idx` ON `runner_pool_hold` (`pool_id`,`expires_at`);
--> statement-breakpoint
CREATE INDEX `runner_pool_hold_run_idx` ON `runner_pool_hold` (`run_id`,`run_attempt`);
