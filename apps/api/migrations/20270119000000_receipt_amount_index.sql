CREATE INDEX `receipt_workspace_created_amount_idx` ON `receipt` (`workspace_id`,`created_at`,`amount_micros`);--> statement-breakpoint
DROP INDEX `receipt_workspace_id_created_at_idx`;
