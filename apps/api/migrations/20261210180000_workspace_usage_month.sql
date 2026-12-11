CREATE TABLE `workspace_usage_month` (
	`workspace_id` text NOT NULL,
	`month` text NOT NULL,
	`relays` integer NOT NULL,
	`routed_jobs` integer NOT NULL,
	`stored_jobs` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `month`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade
);
