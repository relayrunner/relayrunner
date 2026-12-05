CREATE TABLE `routed_job_day` (
	`installation_id` integer NOT NULL,
	`day` integer NOT NULL,
	`jobs` integer DEFAULT 0 NOT NULL,
	`billed_minutes` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`installation_id`, `day`),
	FOREIGN KEY (`installation_id`) REFERENCES `github_installation`(`id`) ON UPDATE no action ON DELETE cascade
);
