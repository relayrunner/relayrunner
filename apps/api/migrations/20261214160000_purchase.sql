-- What RelayRunner owes a partner provider for one runner lease (src/purchases.ts). One row per
-- runner it asked for, keyed by its request so a retried write records once, written whether or
-- not the runner took a job. Append-only: a row is never updated or deleted. workspace_id has no
-- foreign key on purpose, like receipt: a purchase outlives an uninstalled or deleted workspace.
CREATE TABLE `purchase` (
	`request_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`github_account_id` integer NOT NULL,
	`provider` text NOT NULL,
	`rate` text NOT NULL,
	`billed_seconds` integer NOT NULL CHECK (`billed_seconds` >= 0),
	`micros_per_minute` integer NOT NULL CHECK (`micros_per_minute` >= 0),
	`amount_micros` integer NOT NULL CHECK (`amount_micros` >= 0),
	`took_job` integer NOT NULL,
	`usage_started_at` integer,
	`usage_ended_at` integer,
	`accepted_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `purchase_provider_created_at_idx` ON `purchase` (`provider`,`created_at`);
--> statement-breakpoint
CREATE INDEX `purchase_workspace_id_created_at_idx` ON `purchase` (`workspace_id`,`created_at`);
