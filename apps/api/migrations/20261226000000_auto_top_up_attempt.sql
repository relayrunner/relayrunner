-- The refill attempt that holds a workspace's auto top-up lock (src/auto-top-up.ts).
ALTER TABLE `auto_top_up` ADD `charging_attempt_id` text;--> statement-breakpoint
ALTER TABLE `auto_top_up` ADD `charging_started_at` integer;
