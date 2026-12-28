-- How many runs a row counts, each on its first job. Null on days built before it, which refill a few at a time.
ALTER TABLE `job_detail_day` ADD `runs` integer;
--> statement-breakpoint
-- Every built day of job_detail_day from this one on has its runs. Null until the refill starts.
ALTER TABLE `job_rollup_state` ADD `detail_runs_from` integer;
