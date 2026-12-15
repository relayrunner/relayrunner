-- What each finished job cost the workspace (src/ingest/job-cost.ts). Nullable ADD COLUMNs only
-- change the table definition: no row is rewritten and nothing is backfilled, so jobs finished
-- before this keep null cost. No new index.
ALTER TABLE `job_timing` ADD COLUMN `usage_type` integer;
--> statement-breakpoint
ALTER TABLE `job_timing` ADD COLUMN `provider` text;
--> statement-breakpoint
ALTER TABLE `job_timing` ADD COLUMN `cost_micros` integer;
--> statement-breakpoint
ALTER TABLE `job_timing` ADD COLUMN `included_micros` integer;
--> statement-breakpoint
ALTER TABLE `job_timing` ADD COLUMN `cost_basis` integer;
--> statement-breakpoint
ALTER TABLE `job_timing` ADD COLUMN `request_id` text;
