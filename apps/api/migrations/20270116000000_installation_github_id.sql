-- The ids GitHub gave an account's installation when the App was installed there again. The one it had
-- first stays the key of everything stored under it (src/github/installation-ids.ts).
CREATE TABLE `installation_github_id` (
	`github_id` integer PRIMARY KEY NOT NULL,
	`installation_id` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `installation_github_id_installation_idx` ON `installation_github_id` (`installation_id`);
