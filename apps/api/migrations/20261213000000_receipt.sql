-- What a workspace paid for a partner runner that took its job (src/receipts.ts). One row per
-- runner, keyed by its request so a retried write charges once. Append-only: a row is never updated
-- or deleted, and the balance is a workspace's credits minus its receipts, read when needed.
-- workspace_id has no foreign key on purpose, like balance_credit: a charge outlives an uninstalled
-- or deleted workspace, and an operator finds it again by github_account_id.
CREATE TABLE `receipt` (
	`request_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`github_account_id` integer NOT NULL,
	`provider` text NOT NULL,
	`rate` text NOT NULL,
	`billed_seconds` integer NOT NULL CHECK (`billed_seconds` >= 0),
	`micros_per_minute` integer NOT NULL CHECK (`micros_per_minute` >= 0),
	`amount_micros` integer NOT NULL CHECK (`amount_micros` >= 0),
	`usage_started_at` integer,
	`usage_ended_at` integer,
	`job_id` integer,
	`job_started_at` integer,
	`job_completed_at` integer,
	`accepted_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `receipt_workspace_id_created_at_idx` ON `receipt` (`workspace_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `receipt_github_account_id_idx` ON `receipt` (`github_account_id`);
