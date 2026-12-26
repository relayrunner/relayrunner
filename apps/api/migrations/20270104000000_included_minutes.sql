-- The included Actions minutes a workspace says its GitHub account has, in place of its plan's usual number.
CREATE TABLE `included_minutes` (
	`installation_id` integer PRIMARY KEY NOT NULL,
	`minutes` integer NOT NULL,
	`plan` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
