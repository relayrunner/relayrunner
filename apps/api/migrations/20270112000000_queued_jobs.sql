CREATE INDEX `workflow_job_queued_idx` ON `workflow_job` (`kind`, `github_created_at`) WHERE `status` = 'queued';
