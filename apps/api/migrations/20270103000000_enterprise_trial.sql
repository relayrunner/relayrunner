-- Orgs whose enterprise is on a GitHub Enterprise Cloud trial, which includes fewer Actions minutes.
CREATE TABLE `enterprise_trial` (
	`installation_id` integer PRIMARY KEY NOT NULL,
	`ends_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
