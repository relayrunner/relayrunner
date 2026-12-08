CREATE TABLE `workspace_usage_limit` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`relays_per_minute` integer,
	`relays_per_day` integer,
	`jobs_per_month` integer,
	`operator_id` text,
	`reason` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`operator_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
