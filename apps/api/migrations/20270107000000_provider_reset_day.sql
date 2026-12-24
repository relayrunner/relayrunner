-- The day of the month a provider's free minutes and spend limits reset on, where it isn't the 1st.
CREATE TABLE `provider_reset_day` (
	`installation_id` integer NOT NULL,
	`provider` text NOT NULL,
	`day` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`installation_id`, `provider`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
