ALTER TABLE `auto_job` ADD `pinned` text;--> statement-breakpoint
-- A matrix's legs were one row each ("relay-test (node 18)"); now a job is one row ("relay-test").
-- Merge them: a job row takes the latest setting of its legs where it has none, legs with a job row
-- go, and of the rest each job keeps its most recently set leg, renamed to the job.
UPDATE `auto_job` SET
  `size` = coalesce(`size`, (
    SELECT l.`size` FROM `auto_job` l
    WHERE l.`workspace_id` = `auto_job`.`workspace_id` AND l.`repository_id` = `auto_job`.`repository_id`
      AND l.`workflow_path` = `auto_job`.`workflow_path` AND instr(l.`relay_job`, ' (') > 1
      AND l.`relay_job` LIKE '%)' AND substr(l.`relay_job`, 1, instr(l.`relay_job`, ' (') - 1) = `auto_job`.`relay_job`
      AND l.`size` IS NOT NULL
    ORDER BY coalesce(l.`updated_at`, 0) DESC LIMIT 1)),
  `first` = coalesce(`first`, (
    SELECT l.`first` FROM `auto_job` l
    WHERE l.`workspace_id` = `auto_job`.`workspace_id` AND l.`repository_id` = `auto_job`.`repository_id`
      AND l.`workflow_path` = `auto_job`.`workflow_path` AND instr(l.`relay_job`, ' (') > 1
      AND l.`relay_job` LIKE '%)' AND substr(l.`relay_job`, 1, instr(l.`relay_job`, ' (') - 1) = `auto_job`.`relay_job`
      AND l.`first` IS NOT NULL
    ORDER BY coalesce(l.`updated_at`, 0) DESC LIMIT 1))
WHERE `size` IS NULL OR `first` IS NULL;
--> statement-breakpoint
DELETE FROM `auto_job`
WHERE instr(`relay_job`, ' (') > 1 AND `relay_job` LIKE '%)' AND EXISTS (
  SELECT 1 FROM `auto_job` j
  WHERE j.`workspace_id` = `auto_job`.`workspace_id` AND j.`repository_id` = `auto_job`.`repository_id`
    AND j.`workflow_path` = `auto_job`.`workflow_path`
    AND j.`relay_job` = substr(`auto_job`.`relay_job`, 1, instr(`auto_job`.`relay_job`, ' (') - 1));
--> statement-breakpoint
DELETE FROM `auto_job`
WHERE instr(`relay_job`, ' (') > 1 AND `relay_job` LIKE '%)' AND EXISTS (
  SELECT 1 FROM `auto_job` l
  WHERE l.`workspace_id` = `auto_job`.`workspace_id` AND l.`repository_id` = `auto_job`.`repository_id`
    AND l.`workflow_path` = `auto_job`.`workflow_path` AND l.`id` <> `auto_job`.`id`
    AND instr(l.`relay_job`, ' (') > 1 AND l.`relay_job` LIKE '%)'
    AND substr(l.`relay_job`, 1, instr(l.`relay_job`, ' (') - 1)
      = substr(`auto_job`.`relay_job`, 1, instr(`auto_job`.`relay_job`, ' (') - 1)
    AND (coalesce(l.`updated_at`, 0), l.`last_seen_at`, l.`id`)
      > (coalesce(`auto_job`.`updated_at`, 0), `auto_job`.`last_seen_at`, `auto_job`.`id`));
--> statement-breakpoint
UPDATE `auto_job` SET `relay_job` = substr(`relay_job`, 1, instr(`relay_job`, ' (') - 1)
WHERE instr(`relay_job`, ' (') > 1 AND `relay_job` LIKE '%)';
