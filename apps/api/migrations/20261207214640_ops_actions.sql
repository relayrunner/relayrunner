CREATE TABLE `ops_audit` (
	`id` text PRIMARY KEY NOT NULL,
	`operator_id` text,
	`action` text NOT NULL,
	`args` text NOT NULL,
	`summary` text NOT NULL,
	`at` integer NOT NULL,
	FOREIGN KEY (`operator_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `ops_audit_at_idx` ON `ops_audit` (`at`);--> statement-breakpoint
CREATE TABLE `workspace_routing_pause` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`operator_id` text,
	`reason` text,
	`paused_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`operator_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
