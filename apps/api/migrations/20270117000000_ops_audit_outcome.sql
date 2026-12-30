-- How each operator change ended and what it replaced (src/operator/ops-actions.ts). Rows from before
-- this were only written once the change was applied, which the default says.
ALTER TABLE `ops_audit` ADD `before` text;
--> statement-breakpoint
ALTER TABLE `ops_audit` ADD `status` text DEFAULT 'applied' NOT NULL;
--> statement-breakpoint
ALTER TABLE `ops_audit` ADD `error` text;
