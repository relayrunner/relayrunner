-- How far each installation's routed rows of job_rollup_hour went to PostHog
-- (src/operator/routed-usage-events.ts).
ALTER TABLE `job_rollup_state` ADD `usage_sent_through` integer;
