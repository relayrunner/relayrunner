CREATE TABLE `pull_request_test_comment` (
	`installation_id` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`pull_request_number` integer NOT NULL,
	`comment_id` integer,
	`body` text,
	`dismissed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`repository_id`, `pull_request_number`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `pull_request_test_comment_installation_idx` ON `pull_request_test_comment` (`installation_id`);--> statement-breakpoint
CREATE TABLE `pull_request_test_failures` (
	`installation_id` integer NOT NULL,
	`repository_id` integer NOT NULL,
	`pull_request_number` integer NOT NULL,
	`workflow` text NOT NULL,
	`head_sha` text NOT NULL,
	`run_id` integer NOT NULL,
	`run_attempt` integer NOT NULL,
	`failing` text NOT NULL,
	`fixed` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`repository_id`, `pull_request_number`, `workflow`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `pull_request_test_failures_installation_idx` ON `pull_request_test_failures` (`installation_id`);