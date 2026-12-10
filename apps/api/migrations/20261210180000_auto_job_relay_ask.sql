ALTER TABLE `auto_job` ADD `relay` text;
--> statement-breakpoint
ALTER TABLE `auto_job` ADD `dead_end_left` integer DEFAULT false NOT NULL;
