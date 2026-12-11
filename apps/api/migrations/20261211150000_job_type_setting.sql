CREATE TABLE `job_type_setting` (
	`workspace_id` text NOT NULL,
	`repository_id` integer NOT NULL,
	`source` text NOT NULL,
	`workflow` text NOT NULL,
	`job` text NOT NULL,
	`type` text NOT NULL,
	`set_by` text,
	`set_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `repository_id`, `source`, `workflow`, `job`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`set_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
