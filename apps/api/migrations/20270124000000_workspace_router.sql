CREATE TABLE `workspace_router` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`default_router` text,
	`first_name` text,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade
);
