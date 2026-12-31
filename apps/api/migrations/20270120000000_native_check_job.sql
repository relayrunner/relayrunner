-- The jobs RelayRunner answered as native checks, so a stuck job's re-run doesn't take one for a relay whose decision is missing.
CREATE TABLE `native_check_job` (
	`job_id` integer PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `native_check_job_created_idx` ON `native_check_job` (`created_at`);
