CREATE TABLE `modal_connection` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`token_id` text NOT NULL,
	`token_secret` text NOT NULL,
	`environment` text,
	`max_sandboxes` integer NOT NULL,
	`connected_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connected_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
