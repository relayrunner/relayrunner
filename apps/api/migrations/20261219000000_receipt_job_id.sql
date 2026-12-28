-- A Credits job's cost reads its receipt by job id (src/ingest/job-cost.ts).
CREATE INDEX `receipt_job_id_idx` ON `receipt` (`job_id`);
