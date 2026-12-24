-- The day of the month a provider's free minutes and spend limits reset on, where someone picked one.
CREATE TABLE `provider_reset_day` (
	`installation_id` integer NOT NULL,
	`provider` text NOT NULL,
	`day` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`installation_id`, `provider`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- The day a connected provider says its billing month starts on, which counts without a pick. It goes
-- with the connection.
CREATE TABLE `provider_reported_day` (
	`workspace_id` text NOT NULL,
	`provider` text NOT NULL,
	`day` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `provider`),
	FOREIGN KEY (`workspace_id`, `provider`) REFERENCES `provider_connection`(`workspace_id`, `provider`) ON UPDATE no action ON DELETE cascade
);
